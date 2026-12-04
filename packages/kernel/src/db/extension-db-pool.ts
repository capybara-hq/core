import pg from "pg";
import type { ExtensionDbConnection } from "./extension-db.js";
import { createPgPool, type PgPoolOptions, pgConnectOptions } from "./pool.js";

/** SQLSTATE `invalid_password`: PostgreSQL refused the password. */
const INVALID_PASSWORD = "28P01";

/** Whether connecting failed because PostgreSQL refused the password. */
export function isAuthenticationFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === INVALID_PASSWORD
  );
}

/** A live extension pool as the host's hint registry sees it. */
export interface ExtensionDbPoolControl {
  /** The revision of the password the pool opens new connections with (split mode). */
  readonly revision: number | undefined;
  /**
   * The `extension-db-login-changed` hint: when `revision` is newer than the pool's, re-read the
   * row and open new connections with its current password. Existing connections finish.
   */
  refresh(revision: number): Promise<void>;
}

/** Where a pool re-reads its credentials (`ExtensionDbIdentity.candidates` for one extension). */
export interface ExtensionDbCredentials {
  /** The current credential, then the pending one during a rotation; re-read on every call. */
  candidates(): Promise<ExtensionDbConnection[]>;
  /** Called once with the new pool; the returned function runs when the pool ends. */
  track?(pool: ExtensionDbPoolControl): () => void;
}

/**
 * The `28P01` path: re-read the row and return the first credential that authenticates, the
 * current password first, then the pending one; `undefined` when neither does.
 *
 * The seam for the bounded retry: at most one recovery per extension per replica per 30 s with
 * jitter (past the bound the extension is reported degraded), and one owed reconcile when both
 * passwords fail, belong here (plan task 4).
 */
export async function recoverExtensionCredential(
  credentials: Pick<ExtensionDbCredentials, "candidates">,
  authenticates: (connection: ExtensionDbConnection) => Promise<boolean>,
): Promise<ExtensionDbConnection | undefined> {
  for (const candidate of await credentials.candidates()) {
    if (await authenticates(candidate)) return candidate;
  }
  return undefined;
}

/**
 * A Kysely-compatible pool keyed by `(name, password revision)`: one node-postgres pool for the
 * current credential, retired pools draining after a rotation. Ending it releases every
 * checked-out client with an error, so PostgreSQL closes their sessions (the host has drained
 * its callers first).
 */
export class RotatingExtensionPool implements ExtensionDbPoolControl {
  readonly Client = pg.Client;
  private current: { connection: ExtensionDbConnection; pool: pg.Pool };
  private readonly retired = new Map<pg.Pool, Promise<void>>();
  private readonly active = new Set<pg.PoolClient>();
  private recovering: Promise<boolean> | undefined;
  private closing: Promise<void> | undefined;
  private readonly untrack: (() => void) | undefined;

  constructor(
    connection: ExtensionDbConnection,
    private readonly max: number,
    private readonly onError: (error: Error) => void,
    private readonly opts: PgPoolOptions,
    private readonly credentials?: ExtensionDbCredentials,
  ) {
    this.current = { connection, pool: this.open(connection) };
    this.untrack = credentials?.track?.(this);
  }

  get revision(): number | undefined {
    return this.current.connection.revision;
  }

  get options(): pg.PoolConfig {
    return this.current.pool.options;
  }

  async connect(): Promise<pg.PoolClient> {
    try {
      return await this.checkout();
    } catch (error) {
      if (!this.credentials || this.closing || !isAuthenticationFailure(error)) throw error;
      if (!(await this.recover())) throw error;
      // one retry on the credential that authenticated
      return this.checkout();
    }
  }

  async refresh(revision: number): Promise<void> {
    if (!this.credentials || this.closing || (this.revision ?? 0) >= revision) return;
    const [current] = await this.credentials.candidates();
    if (current && (current.revision ?? 0) > (this.revision ?? 0)) this.swap(current);
  }

  end(): Promise<void> {
    if (!this.closing) {
      this.untrack?.();
      const { pool } = this.current;
      this.closing = Promise.all([pool.end(), ...this.retired.values()]).then(() => {});
      for (const client of this.active) client.release(true);
    }
    return this.closing;
  }

  private open(connection: ExtensionDbConnection): pg.Pool {
    return createPgPool(connection.url, this.max, this.onError, this.opts);
  }

  private async checkout(): Promise<pg.PoolClient> {
    const client = await this.current.pool.connect();
    if (this.closing) {
      client.release(true);
      throw new Error("Extension database pool is closing");
    }
    const release = client.release.bind(client);
    client.release = (error) => {
      if (this.active.delete(client)) release(error);
    };
    this.active.add(client);
    return client;
  }

  /** Concurrent authentication failures of one pool share one recovery. */
  private recover(): Promise<boolean> {
    const credentials = this.credentials;
    if (!credentials) return Promise.resolve(false);
    this.recovering ??= (async () => {
      const found = await recoverExtensionCredential(credentials, (candidate) =>
        this.authenticates(candidate),
      );
      if (!found) return false;
      if (found.url !== this.current.connection.url) this.swap(found);
      return true;
    })().finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }

  private async authenticates(connection: ExtensionDbConnection): Promise<boolean> {
    const client = new pg.Client({
      connectionString: connection.url,
      ...pgConnectOptions(this.opts),
    });
    client.on("error", () => {});
    try {
      await client.connect();
      return true;
    } catch (error) {
      if (isAuthenticationFailure(error)) return false;
      throw error;
    } finally {
      await client.end().catch(() => {});
    }
  }

  /** New connections use `connection`; the old pool drains as its sessions finish. */
  private swap(connection: ExtensionDbConnection): void {
    if (this.closing) return;
    const old = this.current.pool;
    this.current = { connection, pool: this.open(connection) };
    this.retired.set(
      old,
      old
        .end()
        .catch(() => {})
        .finally(() => this.retired.delete(old)),
    );
  }
}
