import { AsyncLocalStorage } from "node:async_hooks";
import {
  CompiledQuery,
  type ControlConnectionProvider,
  type DatabaseConnection,
  type Driver,
  type KyselyPlugin,
  PostgresDialect,
  type PostgresDialectConfig,
  type PostgresPool,
  type PostgresPoolClient,
  type PostgresQueryResult,
  type QueryCompiler,
  type QueryResult,
  type TransactionSettings,
} from "kysely";
import pg from "pg";
import { currentScope, type OrgScope, scopeKey, unscopedQueryCheck } from "./org-scope.js";
import { kernelWaitStart, publishKernelWait } from "./query-trace.js";
import { checkStandaloneQuery } from "./run-write-fence.js";

/**
 * `db.rls`: how the kernel pool carries the org scope to Postgres (RLS spec §5.2, §7).
 * - `off`: nothing is sent; the pool is a plain Kysely pool (no extra round trip).
 * - `scoped`: every transaction carries the scope, with `capybara.rls = off`, so the policies admit
 *   every row; for measuring the round-trip cost (§8) and for the unscoped-query check.
 * - `enforce`: the same with `capybara.rls = enforce`: the policies filter by the scope.
 */
export type RlsMode = "off" | "scoped" | "enforce";

type SessionMode = "off" | "enforce";

const SET_SCOPE =
  "select pg_catalog.set_config('capybara.org_id', $1, true), " +
  "pg_catalog.set_config('capybara.scope', $2, true), " +
  "pg_catalog.set_config('capybara.rls', $3, true)";

function scopeValues(
  scope: OrgScope | undefined,
  mode: SessionMode,
): [string, string, SessionMode] {
  return [scope?.kind === "org" ? scope.orgId : "", scope?.kind ?? "", mode];
}

const PREPARED_SCOPE = "capybara_set_local_scope";

/** Set the idle defaults. Each transaction reasserts its settings even after a session reset. */
function initializeScope(mode: SessionMode, prepare: boolean): string {
  const initialize =
    "select pg_catalog.set_config('capybara.org_id', '', false), " +
    "pg_catalog.set_config('capybara.scope', '', false), " +
    `pg_catalog.set_config('capybara.rls', '${mode}', false)`;
  return prepare
    ? `${initialize}; prepare ${PREPARED_SCOPE}(text, text, text) as ${SET_SCOPE}`
    : initialize;
}

function beginSql(
  scope: OrgScope | undefined,
  mode: SessionMode,
  settings: TransactionSettings,
): string {
  let sql = "begin";
  if (settings.isolationLevel) sql += ` isolation level ${settings.isolationLevel}`;
  if (settings.accessMode) sql += ` ${settings.accessMode}`;
  const [orgId, kind] = scopeValues(scope, mode);
  if (orgId.includes("\0")) throw new Error("An org scope cannot contain a NUL byte");
  return (
    `${sql}; set local capybara.rls = '${mode}'; set local capybara.scope = '${kind}'; ` +
    `set local capybara.org_id = ${pg.escapeLiteral(orgId)}`
  );
}

const STANDALONE = "/* scope transaction */ ";
const COMMIT_STANDALONE = CompiledQuery.raw(`${STANDALONE}commit`);
const ROLLBACK = CompiledQuery.raw("rollback");

type StandaloneScope = AsyncLocalStorage<{ scope: OrgScope | undefined }>;

/** Prepared reads per connection. */
const PREPARED_READS = 64;
/** Reads longer than this count against {@link LONG_READS} as well. */
const LONG_READ_CHARS = 4096;
/**
 * Long reads prepared per connection. A long read's cached plan can hold about 1 MiB of backend
 * memory (the isolated grant read: 12.6 KB of SQL, 22 subqueries), so this caps that part at
 * about 4 MiB per connection.
 */
const LONG_READS = 4;
/** Reads longer than this are never prepared. */
const MAX_READ_CHARS = 32_768;

/**
 * Reuse plans for recurring reads, on scoped and `db.rls` off pools alike. A connection prepares at most 64 statements, at most 4
 * of them long, and remembers at most 128 first sightings; query shapes seen only once never use
 * a prepared slot. PostgreSQL still chooses between custom and generic plans for the bound
 * parameters. Exported for its unit test.
 */
export class ReadPlans {
  private readonly seen = new Set<string>();
  private readonly prepared = new Map<string, string>();
  private long = 0;

  nameFor(sql: string, parameters: ReadonlyArray<unknown>): string | undefined {
    // Avoid expanding wildcards in persistent prepared result types during rolling migrations.
    // `count(*)` expands nothing.
    if (
      !parameters.length ||
      sql.length > MAX_READ_CHARS ||
      !sql.startsWith("select ") ||
      sql.replaceAll("count(*)", "").includes("*") ||
      sql === SET_SCOPE
    )
      return undefined;
    const name = this.prepared.get(sql);
    if (name || this.prepared.size >= PREPARED_READS) return name;
    const long = sql.length > LONG_READ_CHARS;
    if (long && this.long >= LONG_READS) return undefined;
    if (this.seen.delete(sql)) {
      const prepared = `capybara_read_${this.prepared.size}`;
      this.prepared.set(sql, prepared);
      if (long) this.long += 1;
      return prepared;
    }
    if (this.seen.size === 128) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.add(sql);
    return undefined;
  }
}

/**
 * PostgreSQL executes the scope prelude and the statement in one implicit transaction when
 * both executions precede the same Sync. The server discards the local settings at Sync,
 * and skips the statement entirely if the prelude fails.
 */
function scopedStatement<R>(
  client: PostgresPoolClient,
  scope: OrgScope | undefined,
  mode: SessionMode,
  sql: string,
  parameters: ReadonlyArray<unknown>,
  name: string | undefined,
): Promise<PostgresQueryResult<R>> {
  return new Promise((resolve, reject) => {
    const config = { text: sql, values: [...parameters], queryMode: "extended", name };
    const query = new pg.Query(config, (error, results: pg.ResultBuilder | pg.ResultBuilder[]) => {
      if (error) {
        reject(error);
        return;
      }
      // The first result is the scope prelude. An empty user statement has no result.
      const result = Array.isArray(results) ? results[1] : undefined;
      resolve((result ?? { rows: [], command: "", rowCount: 0 }) as PostgresQueryResult<R>);
    });
    const submit = query.submit.bind(query);
    query.submit = (connection) => {
      connection.stream.cork();
      try {
        connection.bind(
          {
            statement: PREPARED_SCOPE,
            values: scopeValues(scope, mode),
          },
          true,
        );
        connection.describe({ type: "P" }, true);
        connection.execute(null, true);
        return submit(connection);
      } finally {
        connection.stream.uncork();
      }
    };
    // The scoped kernel pool uses node-postgres. Other Kysely-compatible pools use explicit
    // transactions through the driver without passing a node-postgres Query object.
    (client as unknown as Pick<pg.Client, "query">).query(query);
  });
}

/**
 * Initialize each physical session once, before Kysely can reserve it. `rls: off` initializes
 * nothing (`initialize` false) and only reuses read plans (#2316).
 */
function withScopedConnections(
  pool: PostgresPool,
  mode: SessionMode,
  scopeStore: StandaloneScope | undefined,
  { initialize: setup = true, plans: reuse = !!scopeStore } = {},
): PostgresPool {
  const wrapped = new WeakMap<PostgresPoolClient, PostgresPoolClient>();
  const initialize = setup ? initializeScope(mode, !!scopeStore) : undefined;
  return {
    ...(pool.Client ? { Client: pool.Client } : {}),
    // read per connection: an extension pool moves to a rotated password's options
    get options() {
      return pool.options;
    },
    end: () => pool.end(),
    async connect() {
      // a traced call's checkout wait, and whether the pool opened a session for it (#2308)
      const acquireAt = kernelWaitStart();
      const client = await pool.connect().catch((error: unknown) => {
        publishKernelWait("acquire", acquireAt, false);
        throw error;
      });
      const existing = wrapped.get(client);
      publishKernelWait("acquire", acquireAt, true, existing === undefined);
      if (existing) return existing;
      try {
        if (initialize !== undefined) await client.query(initialize, []);
      } catch (error) {
        // Discard this session so a failed bootstrap cannot leave it checked out or usable.
        (client as pg.PoolClient).release(true);
        throw error;
      }
      const plans = reuse ? new ReadPlans() : undefined;
      let discard = false;
      const connection = new Proxy(client, {
        get(target, prop) {
          if (prop === "release") return () => (target as pg.PoolClient).release(discard);
          if (prop === "query") {
            return (query: unknown, parameters: ReadonlyArray<unknown> = []) => {
              const pgClient = target as unknown as pg.Client;
              // Kysely passes a cursor object to this method when streaming.
              if (typeof query !== "string") return pgClient.query(query as pg.Submittable);
              const binding = scopeStore?.getStore();
              const name = plans?.nameFor(query, parameters);
              let result: Promise<unknown>;
              if (binding) {
                result = scopedStatement(target, binding.scope, mode, query, parameters, name);
              } else if (name) {
                result = pgClient.query({ text: query, values: [...parameters], name });
              } else {
                result = target.query(query, parameters);
              }
              return result.catch((error: unknown) => {
                // A failed named execution may leave a stale plan in the session: a deallocated
                // statement (26000) or a result type changed by a migration under a live session
                // (0A000 "cached plan must not change result type"). Retire the session rather
                // than fail the read on it until the pool recycles it.
                if (
                  name !== undefined ||
                  (error instanceof pg.DatabaseError && error.code === "26000")
                )
                  discard = true;
                throw error;
              });
            };
          }
          const value: unknown = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      wrapped.set(client, connection);
      return connection;
    },
  };
}

/** Tables of the `capybara` schema with an `org_id` column (for the unscoped-query check). */
const ORG_TABLES_SQL =
  "select table_name from information_schema.columns " +
  "where table_schema = 'capybara' and column_name = 'org_id'";
const queryOrigins = new WeakMap<object, Error>();

/** Installed only for the test check. Capture the call site before pool checkout loses it. */
export const captureUnscopedQueryOrigins: KyselyPlugin = {
  transformQuery({ node, queryId }) {
    if (!currentScope()) queryOrigins.set(queryId, new Error());
    return node;
  },
  async transformResult({ result }) {
    return result;
  },
};

const TABLE_REF = /"capybara"\."([a-z0-9_]+)"|\bcapybara\.([a-z0-9_]+)/g;

/**
 * A checkout's tenant and platform values are transaction-local. Explicit transactions start
 * with the caller's scope and reset it only on a scope transition. A standalone scoped query
 * owns a short transaction. Queries on one checkout are serialized, keeping each transition
 * together with the query it applies to.
 */
class ScopedConnection implements DatabaseConnection {
  private applied: string | undefined;
  private inTransaction = false;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    readonly inner: DatabaseConnection,
    private readonly mode: SessionMode | undefined,
    private readonly kernelPool: boolean,
    private readonly standaloneScope: StandaloneScope | undefined,
    private readonly orgTables: (conn: DatabaseConnection) => Promise<ReadonlySet<string>>,
  ) {}

  // cancellation (an aborted query) goes to the inner connection, which knows the backend; the
  // kernel passes no abort signal to queries, so terminating a whole session is never asked for
  cancelQuery(provider: ControlConnectionProvider): Promise<void> {
    return this.inner.cancelQuery?.(provider) ?? Promise.resolve();
  }

  collectSessionInfo(): Promise<void> {
    return this.inner.collectSessionInfo?.() ?? Promise.resolve();
  }

  /** Runs `fn` after every earlier operation of this checkout settled. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => {});
    return run;
  }

  private async ensure(scope: OrgScope | undefined): Promise<void> {
    if (!this.mode) return;
    const key = scopeKey(scope);
    if (this.applied === key) return;
    this.applied = undefined;
    await this.inner.executeQuery(CompiledQuery.raw(SET_SCOPE, scopeValues(scope, this.mode)));
    this.applied = key;
  }

  private async check(scope: OrgScope | undefined, query: CompiledQuery): Promise<void> {
    const check = unscopedQueryCheck();
    if (!check || scope) return;
    const tables = await this.orgTables(this.inner);
    for (const m of query.sql.matchAll(TABLE_REF)) {
      const table = m[1] ?? m[2];
      if (table && tables.has(table)) check(table, query.sql, queryOrigins.get(query.queryId));
    }
  }

  executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    const scope = currentScope();
    return this.serial(async () => {
      if (!this.inTransaction && this.kernelPool) checkStandaloneQuery(query.sql);
      if (!this.mode) return this.inner.executeQuery<R>(query);
      await this.check(scope, query);
      if (this.inTransaction) {
        await this.ensure(scope);
        return this.inner.executeQuery<R>(query);
      }
      // Extended protocol parses one statement. A raw SQL batch uses an explicit transaction.
      if (this.standaloneScope && (query.parameters.length || !query.sql.includes(";"))) {
        return this.standaloneScope.run({ scope }, () => this.inner.executeQuery<R>(query));
      }
      await this.beginScoped(scope, {}, STANDALONE);
      try {
        const result = await this.inner.executeQuery<R>(query);
        await this.finish(() => this.inner.executeQuery(COMMIT_STANDALONE));
        return result;
      } catch (error) {
        await this.finish(() => this.inner.executeQuery(ROLLBACK)).catch(() => {});
        throw error;
      }
    });
  }

  /** Keep the serial lane and the local scope until the cursor is closed. */
  async *streamQuery<R>(
    query: CompiledQuery,
    chunkSize: number,
  ): AsyncIterableIterator<QueryResult<R>> {
    const scope = currentScope();
    let release = (_completed: boolean) => {};
    const held = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    let rejected = (_error: unknown) => {};
    const ready = new Promise<void>((resolve, reject) => {
      entered = resolve;
      rejected = reject;
    });
    const step = this.serial(async () => {
      const standalone = !this.inTransaction && !!this.mode;
      try {
        if (!this.inTransaction && this.kernelPool) checkStandaloneQuery(query.sql);
        if (this.mode) await this.check(scope, query);
        if (standalone) await this.beginScoped(scope, {}, STANDALONE);
        else if (this.inTransaction) await this.ensure(scope);
      } catch (error) {
        rejected(error);
        return;
      }
      entered();
      const completed = await held;
      if (standalone) {
        await this.finish(() => this.inner.executeQuery(completed ? COMMIT_STANDALONE : ROLLBACK));
      }
    });
    let completed = false;
    try {
      await ready;
      yield* this.inner.streamQuery<R>(query, chunkSize);
      completed = true;
    } finally {
      release(completed);
      await step;
    }
  }

  private async beginScoped(
    scope: OrgScope | undefined,
    settings: TransactionSettings,
    prefix = "",
  ): Promise<void> {
    if (!this.mode) throw new Error("Scope disabled");
    const sql = prefix + beginSql(scope, this.mode, settings);
    try {
      await this.inner.executeQuery(CompiledQuery.raw(sql));
    } catch (error) {
      // Kysely rolls back only a transaction whose begin resolved. A scope-setting error can
      // leave this transaction aborted, so end it before releasing the connection.
      await this.inner.executeQuery(ROLLBACK).catch(() => {});
      throw error;
    }
    this.inTransaction = true;
    this.applied = scopeKey(scope);
  }

  begin(settings: TransactionSettings, unscoped: () => Promise<void>): Promise<void> {
    if (!this.mode)
      return this.serial(async () => {
        await unscoped();
        this.inTransaction = true;
      });
    const scope = currentScope();
    return this.serial(() => this.beginScoped(scope, settings));
  }

  private async finish(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } finally {
      this.inTransaction = false;
      this.applied = undefined;
    }
  }

  end(fn: () => Promise<void>): Promise<void> {
    return this.serial(() => this.finish(fn));
  }

  /**
   * A savepoint statement, in order with the queries. A rollback to a savepoint also undoes a
   * scope set after it, so the scope on the connection is unknown again.
   */
  step(fn: () => Promise<void>, rollsBack = false): Promise<void> {
    return this.serial(async () => {
      try {
        await fn();
      } finally {
        if (rollsBack) this.applied = undefined;
      }
    });
  }
}

/**
 * Wraps Kysely's Postgres driver so every connection carries the caller's org scope
 * ({@link ScopedConnection}). Everything else (pooling, cancellation, savepoints) is the inner
 * driver's.
 */
class ScopedDriver implements Driver {
  private tables: Promise<ReadonlySet<string>> | undefined;

  constructor(
    private readonly inner: Driver,
    private readonly mode: SessionMode | undefined,
    private readonly kernelPool: boolean,
    private readonly standaloneScope: StandaloneScope | undefined,
  ) {}

  init(): Promise<void> {
    return this.inner.init();
  }

  /**
   * The org-scoped tables, read once (on the connection of the query that first needs them, so the
   * check never waits for a second pool connection).
   */
  private orgTables = (conn: DatabaseConnection): Promise<ReadonlySet<string>> => {
    this.tables ??= conn
      .executeQuery<{ table_name: string }>(CompiledQuery.raw(ORG_TABLES_SQL))
      .then((r) => new Set(r.rows.map((row) => row.table_name)));
    this.tables.catch(() => {
      this.tables = undefined;
    });
    return this.tables;
  };

  async acquireConnection(): Promise<DatabaseConnection> {
    const inner = await this.inner.acquireConnection();
    return new ScopedConnection(
      inner,
      this.mode,
      this.kernelPool,
      this.standaloneScope,
      this.orgTables,
    );
  }

  beginTransaction(conn: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    const c = scoped(conn);
    return c.begin(settings, () => this.inner.beginTransaction(c.inner, settings));
  }

  commitTransaction(conn: DatabaseConnection): Promise<void> {
    const c = scoped(conn);
    return c.end(() => this.inner.commitTransaction(c.inner));
  }

  rollbackTransaction(conn: DatabaseConnection): Promise<void> {
    const c = scoped(conn);
    return c.end(() => this.inner.rollbackTransaction(c.inner));
  }

  async savepoint(
    conn: DatabaseConnection,
    name: string,
    compile: QueryCompiler["compileQuery"],
  ): Promise<void> {
    const c = scoped(conn);
    await c.step(async () => this.inner.savepoint?.(c.inner, name, compile));
  }

  async rollbackToSavepoint(
    conn: DatabaseConnection,
    name: string,
    compile: QueryCompiler["compileQuery"],
  ): Promise<void> {
    const c = scoped(conn);
    await c.step(async () => this.inner.rollbackToSavepoint?.(c.inner, name, compile), true);
  }

  async releaseSavepoint(
    conn: DatabaseConnection,
    name: string,
    compile: QueryCompiler["compileQuery"],
  ): Promise<void> {
    const c = scoped(conn);
    await c.step(async () => this.inner.releaseSavepoint?.(c.inner, name, compile));
  }

  releaseConnection(conn: DatabaseConnection): Promise<void> {
    return this.inner.releaseConnection(scoped(conn).inner);
  }

  destroy(): Promise<void> {
    return this.inner.destroy();
  }
}

function scoped(conn: DatabaseConnection): ScopedConnection {
  if (!(conn instanceof ScopedConnection)) throw new Error("Not a scoped pool connection");
  return conn;
}

/**
 * The kernel pool's dialect: Kysely's Postgres dialect, with {@link ScopedDriver} for scoped sessions
 * and for standalone write checks on the serving pool. With `off` nothing is sent for the scope, not even a round trip; recurring reads still
 * reuse their plans with the same per-connection bounds (#2316). Like the scoped modes, this
 * assumes direct PostgreSQL sessions (no transaction-mode pooler), as the kernel's session
 * advisory locks already do.
 */
export class ScopedPostgresDialect extends PostgresDialect {
  private readonly standaloneScope: StandaloneScope | undefined;

  constructor(
    config: PostgresDialectConfig,
    private readonly rls: RlsMode,
    /**
     * The pool is node-postgres on direct sessions: standalone scoped statements pipeline their
     * prelude, and recurring reads may be prepared (in every mode). Off for other pools.
     */
    extendedProtocol = false,
    private readonly kernelPool = false,
  ) {
    const start =
      rls !== "off" && extendedProtocol
        ? new AsyncLocalStorage<{ scope: OrgScope | undefined }>()
        : undefined;
    const pool = config.pool;
    const mode = rls === "enforce" ? "enforce" : "off";
    super(
      rls === "off"
        ? {
            ...config,
            pool:
              typeof pool === "function"
                ? async (options) =>
                    withScopedConnections(await pool(options), mode, undefined, {
                      initialize: false,
                      plans: extendedProtocol,
                    })
                : withScopedConnections(pool, mode, undefined, {
                    initialize: false,
                    plans: extendedProtocol,
                  }),
          }
        : {
            ...config,
            pool:
              typeof pool === "function"
                ? async (options) => withScopedConnections(await pool(options), mode, start)
                : withScopedConnections(pool, mode, start),
          },
    );
    this.standaloneScope = start;
  }

  override createDriver(): Driver {
    const inner = super.createDriver();
    if (this.rls === "off" && !this.kernelPool) return inner;
    let rlsMode: "enforce" | "off" | undefined;
    if (this.rls !== "off") rlsMode = this.rls === "enforce" ? "enforce" : "off";
    return new ScopedDriver(inner, rlsMode, this.kernelPool, this.standaloneScope);
  }
}
