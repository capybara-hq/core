import { Kysely, PostgresDialect, type PostgresPool, type PostgresPoolClient } from "kysely";
import pg from "pg";

/**
 * The isolated child's `ctx.db` (plan task 3.1a): a Kysely instance on the lane's PostgreSQL
 * multiplexer socket. Its connections belong to one invocation: each is opened with a lease token
 * the kernel issues for that invocation, serves only it, and is closed when it ends (the kernel
 * closes it too). Statements are unnamed (node-postgres sends a named Parse only for a named
 * query), and the driver sets no session state: the kernel applies the org scope and the search
 * path to every transaction.
 */

/** What the driver needs of the current invocation. */
export interface DbInvocation {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface ChildDbOptions {
  /** The directory the lane socket is mounted in (`.s.PGSQL.<port>` inside). */
  host: string;
  port: number;
  user: string;
  database: string;
  /** The invocation the caller runs in; throws outside one. */
  current: () => DbInvocation;
  /** A lease token for one new connection of `invocation`. */
  lease: (invocation: DbInvocation) => Promise<string>;
  /**
   * The token the kernel sent with `invocation`'s request, taken once (#1519): its first
   * connection uses it without asking; undefined when there is none or it is stale.
   */
  preissued?: (invocation: DbInvocation) => string | undefined;
  /**
   * How long a checkout of `invocation` waited, in seconds (the lane's pg acquire metric): a
   * failed one too (a refused lease, a cancelled wait), which is what makes calls time out.
   */
  acquired?: (invocation: DbInvocation, seconds: number, ok: boolean) => void;
}

/** The lane socket refused the lease token (`invalid_authorization_specification`). */
function refusedToken(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "28000";
}

/** Connections one invocation holds at a time; more checkouts wait for one. */
export const CHILD_DB_CONNECTIONS = 2;
const CONNECT_TIMEOUT_MS = 3_000;

interface InvocationClients {
  idle: pg.Client[];
  open: number;
  waiters: ((client: pg.Client | Error) => void)[];
  ended: boolean;
}

/** The connections of each invocation, and the Kysely pool interface over them. */
class InvocationPool implements PostgresPool {
  private readonly byInvocation = new WeakMap<DbInvocation, InvocationClients>();
  private readonly live = new Set<pg.Client>();
  /** Kysely reads it for its own pool introspection; nothing here. */
  readonly options = {};

  constructor(private readonly settings: ChildDbOptions) {}

  async connect(): Promise<PostgresPoolClient> {
    const started = performance.now();
    const invocation = this.settings.current();
    invocation.signal.throwIfAborted();
    const clients = this.clientsOf(invocation);
    let client: pg.Client;
    try {
      client = await this.checkout(invocation, clients);
    } catch (error) {
      this.settings.acquired?.(invocation, (performance.now() - started) / 1000, false);
      throw error;
    }
    this.settings.acquired?.(invocation, (performance.now() - started) / 1000, true);
    let released = false;
    return {
      query: client.query.bind(client) as PostgresPoolClient["query"],
      release: () => {
        if (released) return;
        released = true;
        this.checkin(clients, client);
      },
    };
  }

  private clientsOf(invocation: DbInvocation): InvocationClients {
    let clients = this.byInvocation.get(invocation);
    if (clients) return clients;
    const created: InvocationClients = { idle: [], open: 0, waiters: [], ended: false };
    clients = created;
    this.byInvocation.set(invocation, created);
    invocation.signal.addEventListener("abort", () => this.endInvocation(created), {
      once: true,
    });
    return created;
  }

  private checkout(invocation: DbInvocation, clients: InvocationClients): Promise<pg.Client> {
    if (clients.ended) return Promise.reject(new Error("The invocation has ended"));
    const idle = clients.idle.pop();
    if (idle) return Promise.resolve(idle);
    if (clients.open < CHILD_DB_CONNECTIONS) {
      clients.open++;
      return this.open(invocation).catch((error: unknown) => {
        clients.open--;
        throw error;
      });
    }
    return new Promise<pg.Client>((resolve, reject) => {
      clients.waiters.push((client) =>
        client instanceof Error ? reject(client) : resolve(client),
      );
    });
  }

  private async open(invocation: DbInvocation): Promise<pg.Client> {
    const preissued = this.settings.preissued?.(invocation);
    if (preissued !== undefined) {
      try {
        return await this.dial(async () => preissued);
      } catch (error) {
        // only a refused token (late, spent or its call ended) asks for a new one; any other
        // connect failure is the connection's, as without a pre-issued token
        if (!refusedToken(error)) throw error;
        invocation.signal.throwIfAborted();
      }
    }
    return this.dial(() => this.settings.lease(invocation));
  }

  private async dial(password: () => Promise<string>): Promise<pg.Client> {
    const client = new pg.Client({
      host: this.settings.host,
      port: this.settings.port,
      user: this.settings.user,
      database: this.settings.database,
      password,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    client.on("error", () => {});
    this.live.add(client);
    client.once("end", () => this.live.delete(client));
    await client.connect();
    return client;
  }

  private checkin(clients: InvocationClients, client: pg.Client): void {
    if (clients.ended) {
      void client.end().catch(() => {});
      return;
    }
    const waiter = clients.waiters.shift();
    if (waiter) waiter(client);
    else clients.idle.push(client);
  }

  /** The invocation ended: its connections close, its waiters fail. */
  private endInvocation(clients: InvocationClients): void {
    clients.ended = true;
    for (const waiter of clients.waiters.splice(0)) waiter(new Error("The invocation has ended"));
    for (const client of clients.idle.splice(0)) void client.end().catch(() => {});
  }

  /** Kysely's destroy: every connection closes. */
  async end(): Promise<void> {
    await Promise.allSettled([...this.live].map((client) => client.end()));
  }
}

/** The child's database handle on its lane socket; `destroy()` closes every connection. */
export function childDb(options: ChildDbOptions): Kysely<unknown> {
  return new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new InvocationPool(options) }),
  });
}
