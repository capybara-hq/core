import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type QueryExecutorProvider, sql } from "kysely";
import pg from "pg";
import { assertExtensionSchemaOwner, assertExtensionSession } from "./extension-db.js";
import { EXTENSION_RLS_PREDICATE } from "./extension-rls-predicate.js";
import { pgConnectOptions } from "./pool.js";
import { isStagedExpansion } from "./sql-statements.js";

/** 迁移文件名：`NNNN_<snake_desc>.sql`（其他文件忽略）。 */
export const MIGRATION_FILE_RE = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * The reviewed migration files of a package: the migrations directory relative to the package
 * root (`/`-separated, as `packagePath` normalises it) and the package's file digests (path ->
 * lowercase hex sha256), derived from bytes verified against the revision's recorded digest and
 * held outside the unpacked cache (`reviewedPackageFiles`).
 */
export interface ReviewedMigrationFiles {
  path: string;
  files: ReadonlyMap<string, string>;
}

/**
 * The migrator's owner: the target schema and the migrations directory. With `reviewed`, the
 * directory is an unpacked package cache: each SQL file is read once, checked against the reviewed
 * digests and those same bytes are executed; a file the review does not list, or one it lists that
 * is missing, refuses the run.
 */
export interface MigrationOwner {
  schema: string;
  dir: string;
  reviewed?: ReviewedMigrationFiles | undefined;
}

/** A migration file of an unpacked package does not match the reviewed package. */
export class ReviewedMigrationError extends Error {
  constructor(owner: string, detail: string, options?: ErrorOptions) {
    super(
      `Migrations of ${owner} do not match the reviewed package (${detail}); refusing to use them`,
      options,
    );
    this.name = "ReviewedMigrationError";
  }
}

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;
const num = (name: string) => Number.parseInt(name.slice(0, 4), 10);

export async function lockMigrationSchema(
  client: pg.ClientBase,
  schema: string,
  scope: "session" | "transaction",
): Promise<void> {
  const lock = scope === "session" ? "pg_advisory_lock" : "pg_advisory_xact_lock";
  await client.query(`select pg_catalog.${lock}(pg_catalog.hashtext($1))`, [
    `capybara-migrate:${schema}`,
  ]);
}

/** Releases a session-scope `lockMigrationSchema`. */
export async function unlockMigrationSchema(client: pg.ClientBase, schema: string): Promise<void> {
  await client.query("select pg_catalog.pg_advisory_unlock(pg_catalog.hashtext($1))", [
    `capybara-migrate:${schema}`,
  ]);
}

/** A held two-key lock conflicts only with sessions in the same database. */
export async function assertSameMigrationDatabase(
  owner: pg.ClientBase,
  extension: pg.ClientBase,
): Promise<void> {
  const challenge = randomBytes(8);
  const keys = [challenge.readInt32BE(0), challenge.readInt32BE(4)];
  await owner.query("select pg_catalog.pg_advisory_xact_lock($1::int, $2::int)", keys);
  const {
    rows: [lock],
  } = await extension.query<{ acquired: boolean }>(
    "select pg_catalog.pg_try_advisory_xact_lock($1::int, $2::int) as acquired",
    keys,
  );
  if (lock?.acquired !== false) throw new Error("The extension URL points to another database");
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** The names of the migration files `reviewed` lists directly under its migrations directory. */
function reviewedNames({ path, files }: ReviewedMigrationFiles): string[] {
  const prefix = path === "" ? "" : `${path}/`;
  const names: string[] = [];
  for (const file of files.keys()) {
    if (!file.startsWith(prefix)) continue;
    const name = file.slice(prefix.length);
    if (MIGRATION_FILE_RE.test(name)) names.push(name);
  }
  return names.sort();
}

/**
 * The migration files in `dir` (only migration names, sorted), each read once. With `reviewed`
 * (an unpacked package cache), the directory must list exactly the reviewed migration names,
 * every file must be a regular file (no symlink, FIFO or device; opened without following links)
 * and its sha256 must match the reviewed digest; the returned content is decoded from exactly the
 * checked bytes, so a file swapped after the check is never what runs. `label` names the owner
 * in errors ({@link ReviewedMigrationError}).
 *
 * Only the directory itself (`lstat`) and each file's final path component (`O_NOFOLLOW`) are
 * checked, not the components above `dir`. That is enough because of two invariants: the names
 * read must equal the reviewed set exactly, and the bytes returned are the bytes that were hashed
 * against the reviewed digests. Whatever path the bytes came through, only reviewed content under
 * reviewed names is ever used.
 */
export async function readMigrationFiles(
  dir: string,
  label: string,
  reviewed?: ReviewedMigrationFiles,
): Promise<{ name: string; content: string }[]> {
  if (reviewed && !(await lstat(dir)).isDirectory())
    throw new ReviewedMigrationError(label, "the migrations directory is not a directory");
  const names = (await readdir(dir)).filter((file) => MIGRATION_FILE_RE.test(file)).sort();
  if (reviewed) {
    const expected = reviewedNames(reviewed);
    const extra = names.find((name) => !expected.includes(name));
    if (extra !== undefined) throw new ReviewedMigrationError(label, `${extra} is not reviewed`);
    const missing = expected.find((name) => !names.includes(name));
    if (missing !== undefined) throw new ReviewedMigrationError(label, `${missing} is missing`);
  }
  const prefix = reviewed?.path ? `${reviewed.path}/` : "";
  return Promise.all(
    names.map(async (name) => {
      if (!reviewed) return { name, content: await readFile(join(dir, name), "utf8") };
      // Read once: the digest is checked on, and the caller uses, exactly these bytes.
      const file = await open(
        join(dir, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch((cause: unknown) => {
        throw new ReviewedMigrationError(label, `${name} cannot be opened as a regular file`, {
          cause,
        });
      });
      try {
        if (!(await file.stat()).isFile())
          throw new ReviewedMigrationError(label, `${name} is not a regular file`);
        const bytes = await file.readFile();
        if (sha256(bytes) !== reviewed.files.get(`${prefix}${name}`))
          throw new ReviewedMigrationError(label, `${name} was modified`);
        return { name, content: bytes.toString("utf8") };
      } finally {
        await file.close();
      }
    }),
  );
}

async function migrationFiles(dir: string, schema: string, reviewed?: ReviewedMigrationFiles) {
  return (await readMigrationFiles(dir, schema, reviewed)).map((f) => ({
    ...f,
    checksum: sha256(f.content),
  }));
}

// Use the effective login on the actual connection, including when a URL sets a role.
// Roles are cluster-wide, so the schema owner in this database identifies a split installation.
const kernelMigrationPrivileges = `
  select pg_catalog.has_database_privilege(current_user, current_database(), 'CREATE') as can_create,
         coalesce(n.nspowner = pg_catalog.to_regrole('capybara_owner'), false) as split_identity,
         current_user = pg_catalog.pg_get_userbyid(n.nspowner) as owns_schema
    from (values ('capybara'::name)) as target(schema_name)
    left join pg_catalog.pg_namespace n on n.nspname = target.schema_name
`;

type KernelMigrationPrivileges = {
  can_create: boolean;
  split_identity: boolean;
  owns_schema: boolean | null;
};

export async function canMigrateKernel(db: QueryExecutorProvider): Promise<boolean> {
  const {
    rows: [privileges],
  } = await sql.raw<KernelMigrationPrivileges>(kernelMigrationPrivileges).execute(db);
  if (privileges === undefined) throw new Error("Could not read kernel migration privileges");
  return privileges.can_create && (privileges.owns_schema ?? true);
}

const migrateHint =
  "Run capybara migrate with CAPYBARA_DB__MIGRATION_URL set to the schema owner URL for split roles.";

/** Verify the files expected by this binary without taking a migration lock or writing the journal.
 * Extra entries are valid when a newer release has already migrated a shared database.
 * Core migrations only: it reads the files without reviewed digests, so it must never be used for
 * an extension's migrations from a package cache (those go through {@link readMigrationFiles}
 * with `reviewed`).
 */
export async function verifyMigrations(db: QueryExecutorProvider, { schema, dir }: MigrationOwner) {
  const files = await migrationFiles(dir, schema);
  const journal = sql.id(schema, "_migrations");
  let rows: { name: string; checksum: string }[];
  try {
    rows = (
      await sql<{ name: string; checksum: string }>`select name, checksum from ${journal}`.execute(
        db,
      )
    ).rows;
  } catch (cause) {
    const code = (cause as { code?: string } | undefined)?.code;
    if (code !== "42P01" && code !== "3F000" && code !== "42501") throw cause;
    throw new Error(
      `Cannot read the ${schema} migration journal. ${migrateHint} Check the runtime's journal grants.`,
      { cause },
    );
  }
  const applied = new Map(rows.map(({ name, checksum }) => [name, checksum]));
  for (const { name, checksum } of files) {
    const stored = applied.get(name);
    if (stored === undefined)
      throw new Error(`Migration ${schema}/${name} is missing. ${migrateHint}`);
    if (stored !== checksum)
      throw new Error(
        `Migration ${schema}/${name} was modified after being applied (checksum mismatch)`,
      );
  }
}

type StagedPlan = { create: Map<string, number>; index: Set<string> };

interface MigrateOptions {
  connectTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /**
   * An extension migration: the session must authenticate as this dedicated login, which owns
   * its pre-provisioned schema and cannot create schemas.
   */
  extensionLogin?: string | undefined;
  /** An older revision still serves during staged migration. */
  expandOnly?: boolean;
  /** Session `statement_timeout` in milliseconds; unset if omitted. */
  statementTimeoutMs?: number | undefined;
  /** Session `lock_timeout` in milliseconds (including schema advisory lock); unset if omitted. */
  lockTimeoutMs?: number | undefined;
}

function createAbortTerminator(
  client: pg.Client,
  newClient: () => pg.Client,
  end: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    // pg.Client records the backend pid during handshake (BackendKeyData), though untyped.
    const internals = client as unknown as {
      processID: number | null;
      connection?: { stream?: { destroy(): void } };
    };
    const pid = internals.processID;
    if (!pid) {
      // Still connecting (TCP/startup handshake incomplete, no backend to terminate): destroy the
      // underlying socket directly so connect() fails immediately without waiting for
      // connectTimeoutMs. Do not call end() first because pg ignores disconnect after end().
      internals.connection?.stream?.destroy();
      return;
    }
    const killer = newClient();
    try {
      await killer.connect();
      await killer.query("select pg_terminate_backend($1)", [pid]);
    } catch {
      // Best-effort: local session will still be closed via end() below.
    } finally {
      await killer.end().catch(() => {});
    }
    await end();
  };
}

async function prepareMigrationSession(
  client: pg.Client,
  schema: string,
  table: string,
  opts: MigrateOptions,
): Promise<Map<string, string>> {
  if (opts.extensionLogin !== undefined)
    await assertExtensionSession(client, opts.extensionLogin, schema);
  if (opts.statementTimeoutMs !== undefined) {
    await client.query(
      `set statement_timeout = ${Math.max(1, Math.floor(opts.statementTimeoutMs))}`,
    );
  }
  if (opts.lockTimeoutMs !== undefined) {
    await client.query(`set lock_timeout = ${Math.max(1, Math.floor(opts.lockTimeoutMs))}`);
  }
  await lockMigrationSchema(client, schema, "session");
  if (opts.extensionLogin !== undefined) {
    await assertExtensionSchemaOwner(client, schema, opts.extensionLogin);
  }
  if (schema === "capybara") {
    const {
      rows: [privileges],
    } = await client.query<KernelMigrationPrivileges>(kernelMigrationPrivileges);
    if (privileges?.split_identity && !privileges.owns_schema) {
      throw new Error(`The migration login must own the capybara schema. ${migrateHint}`);
    }
  }
  if (opts.extensionLogin === undefined)
    await client.query(`create schema if not exists ${ident(schema)}`);
  await client.query(`create table if not exists ${table} (
    name text primary key,
    checksum text not null,
    applied_at timestamptz not null default now()
  )`);
  const rows = (
    await client.query<{ name: string; checksum: string }>(`select name, checksum from ${table}`)
  ).rows;
  return new Map(rows.map((r) => [r.name, r.checksum]));
}

function validateAppliedHistory(
  schema: string,
  files: Awaited<ReturnType<typeof migrationFiles>>,
  done: Map<string, string>,
): void {
  for (const f of files) {
    const prev = done.get(f.name);
    if (prev !== undefined && prev !== f.checksum) {
      throw new Error(
        `Migration ${schema}/${f.name} was modified after being applied (checksum mismatch)`,
      );
    }
  }
  const highest = Math.max(-1, ...[...done.keys()].map((name) => num(name)));
  for (const f of files) {
    if (!done.has(f.name) && num(f.name) < highest) {
      throw new Error(
        `Migration ${schema}/${f.name} is out of order: a higher-numbered migration (${String(highest).padStart(4, "0")}) is already applied`,
      );
    }
  }
}

async function buildExpandPlans(
  client: pg.Client,
  schema: string,
  files: Awaited<ReturnType<typeof migrationFiles>>,
  done: Map<string, string>,
): Promise<{ plans: Map<string, StagedPlan>; indexed: Set<string> }> {
  // Check every pending file before running the first one. A packaging waiver cannot
  // authorize contracting a shared schema or executing an opaque block during overlap.
  const plans = new Map<string, StagedPlan>();
  const indexed = new Set<string>();
  // This session owns the schema migration lock. IF NOT EXISTS on an old relation
  // is a no-op and must never authorize a write-blocking index build on that relation.
  const prior = await client.query<{ relname: string }>(
    "select relname from pg_catalog.pg_class where relnamespace = pg_catalog.to_regnamespace($1)",
    [ident(schema)],
  );
  const existing = new Set(prior.rows.map((r) => r.relname));
  const created = new Set<string>();
  for (const f of files) {
    if (done.has(f.name)) continue;
    const plan: StagedPlan = { create: new Map<string, number>(), index: new Set<string>() };
    plans.set(f.name, plan);
    if (!isStagedExpansion(f.content, created, existing, plan))
      throw new Error(`Staged migration ${schema}/${f.name} must be expand-only`);
    for (const table of plan.index) indexed.add(table);
  }
  return { plans, indexed };
}

async function prepareStagedContent(
  client: pg.Client,
  schema: string,
  content: string,
  plan: StagedPlan,
  indexed: Set<string>,
  createdOids: Map<string, string>,
  oid: (name: string) => Promise<string | undefined>,
): Promise<string> {
  // The extension DDL runs here, on a different login from the later pointer
  // publication. Check identity inside this transaction before taking index locks.
  for (const name of plan.index) {
    if (plan.create.has(name)) continue;
    await client.query(`lock table ${ident(schema)}.${ident(name)} in access share mode`);
    if (!createdOids.has(name) || (await oid(name)) !== createdOids.get(name))
      throw new Error("Staged index target changed");
  }
  // Recheck absence and require an actual CREATE. Even a concurrent creator
  // between this query and the DDL must cause a rollback, never a silent no-op.
  let rewritten = content;
  for (const [name, offset] of [...plan.create].reverse()) {
    if (!indexed.has(name)) continue;
    const prefix = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+/i.exec(rewritten.slice(offset));
    if (!prefix || (await oid(name)))
      throw new Error("Staged index target already exists or is ambiguous");
    rewritten = `${rewritten.slice(0, offset)}CREATE TABLE ${rewritten.slice(offset + prefix[0].length)}`;
  }
  return rewritten;
}

async function applyMigrationFile(
  client: pg.Client,
  schema: string,
  table: string,
  f: Awaited<ReturnType<typeof migrationFiles>>[number],
  opts: {
    extensionLogin?: string | undefined;
    isFirstApplied: boolean;
    plan: StagedPlan | undefined;
    indexed: Set<string>;
    createdOids: Map<string, string>;
    oid: (name: string) => Promise<string | undefined>;
  },
): Promise<void> {
  try {
    await client.query("begin");
    await client.query(`set local search_path to ${ident(schema)}, public`);
    if (opts.extensionLogin !== undefined) {
      await client.query(`select pg_catalog.set_config('capybara.scope', 'platform', true),
        pg_catalog.set_config('capybara.org_id', '', true),
        pg_catalog.set_config('capybara.rls', 'off', true)`);
      if (opts.isFirstApplied) await client.query(EXTENSION_RLS_PREDICATE);
    }
    const content = opts.plan
      ? await prepareStagedContent(
          client,
          schema,
          f.content,
          opts.plan,
          opts.indexed,
          opts.createdOids,
          opts.oid,
        )
      : f.content;
    await client.query(content);
    if (opts.plan) {
      for (const name of opts.plan.create.keys()) {
        if (!opts.indexed.has(name)) continue;
        const id = await opts.oid(name);
        if (!id) throw new Error("Missing staged index target");
        opts.createdOids.set(name, id);
      }
    }
    await client.query(`insert into ${table} (name, checksum) values ($1, $2)`, [
      f.name,
      f.checksum,
    ]);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Migration ${schema}/${f.name} failed: ${msg}`, { cause: e });
  }
}

/**
 * Applies pending SQL migrations in `owner.dir` using a dedicated `pg.Client` (outside the pool)
 * holding a session advisory lock hashed by schema name. Always closes the session on completion.
 * Validates checksums and numbering before running each file in its own transaction.
 * When `opts.signal` aborts, terminates the backend from a separate connection (or destroys the
 * connecting socket if handshake is still in progress) and fails with `aborted`.
 */
export async function migrate(
  connectionString: string,
  owner: MigrationOwner,
  opts: MigrateOptions = {},
): Promise<{ applied: string[] }> {
  const { schema, dir, reviewed } = owner;
  const { signal } = opts;
  if (signal?.aborted) throw new Error(`Migration ${schema} aborted`);
  const files = await migrationFiles(dir, schema, reviewed);
  const table = `${ident(schema)}._migrations`;
  // Re-check after reading files (AbortSignal does not replay past aborts to new listeners).
  // No await between here and client.connect() so the listener cannot miss an abort.
  if (signal?.aborted) throw new Error(`Migration ${schema} aborted`);

  const newClient = () => {
    const c = new pg.Client({ connectionString, ...pgConnectOptions(opts) });
    c.on("error", () => {});
    return c;
  };
  const client = newClient();
  let ending: Promise<void> | undefined;
  const end = () => {
    ending ??= client.end().catch(() => {});
    return ending;
  };
  const terminate = createAbortTerminator(client, newClient, end);
  let aborting: Promise<void> | undefined;
  const onAbort = () => {
    aborting ??= terminate();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.connect();
    const done = await prepareMigrationSession(client, schema, table, opts);
    validateAppliedHistory(schema, files, done);

    const staged = opts.expandOnly
      ? await buildExpandPlans(client, schema, files, done)
      : { plans: new Map<string, StagedPlan>(), indexed: new Set<string>() };
    const createdOids = new Map<string, string>();
    const oid = async (name: string) => {
      const relation = await client.query<{ oid: string }>(
        "select pg_catalog.to_regclass($1)::oid::text as oid",
        [`${ident(schema)}.${ident(name)}`],
      );
      return relation.rows[0]?.oid;
    };
    const applied: string[] = [];

    for (const f of files) {
      if (done.has(f.name)) continue;
      await applyMigrationFile(client, schema, table, f, {
        extensionLogin: opts.extensionLogin,
        isFirstApplied: applied.length === 0,
        plan: staged.plans.get(f.name),
        indexed: staged.indexed,
        createdOids,
        oid,
      });
      applied.push(f.name);
    }
    return { applied };
  } catch (e) {
    if (signal?.aborted) throw new Error(`Migration ${schema} aborted`, { cause: e });
    throw e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await aborting;
    await end();
  }
}
