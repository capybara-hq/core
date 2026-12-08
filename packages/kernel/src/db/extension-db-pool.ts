import pg from "pg";
import type { ExtensionDbConnection } from "./extension-db.js";
import { createPgPool, type PgPoolOptions, pgConnectOptions } from "./pool.js";

/** SQLSTATE `invalid_password`: PostgreSQL refused the password. */
const INVALID_PASSWORD = "28P01";

/** Whether connecting failed because PostgreSQL refused the password (also as a wrapped cause). */
export function isAuthenticationFailure(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    if ((current as { code?: unknown }).code === INVALID_PASSWORD) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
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

/**
 * The bounds of the `28P01` path for one extension on this replica (provisioning spec, "Replicas"):
 * at most one recovery per window, and what happens past it or when no password works.
 */
export interface ExtensionCredentialRecovery {
  /** Whether a recovery may run now; `false` past the per-replica bound. */
  admit(): boolean;
  /** {@link admit} refused: the extension is degraded on this replica (no retry loop). */
  degraded?(): void;
  /**
   * Neither the current nor the pending password authenticates (the extension may have changed
   * its own): owe the reconcile that re-asserts the verifier. Never throws.
   */
  exhausted?(): Promise<void>;
  /** A credential authenticated again. */
  recovered?(): void;
}

/**
 * The per-replica bound of the `28P01` path: one recovery per extension per 30 s plus a jitter of
 * up to a quarter of that, so replicas that lost the same hint do not retry in step. In-process
 * state on purpose: the bound is per replica by design (each replica limits its own retries), and
 * nothing else reads it.
 */
export class CredentialRecoveryBound {
  private readonly next = new Map<string, number>();

  constructor(
    private readonly windowMs = 30_000,
    private readonly now: () => number = () => Date.now(),
    private readonly random: () => number = Math.random,
  ) {}

  /** Admits one recovery of `name` and closes its window; `false` while the window is open. */
  admit(name: string): boolean {
    const at = this.now();
    const until = this.next.get(name);
    if (until !== undefined && at < until) return false;
    this.next.set(name, at + this.windowMs + Math.floor(this.random() * (this.windowMs / 4)));
    return true;
  }
}

/** Where a pool re-reads its credentials (`ExtensionDbIdentity.candidates` for one extension). */
export interface ExtensionDbCredentials {
  /** The current credential, then the pending one during a rotation; re-read on every call. */
  candidates(): Promise<ExtensionDbConnection[]>;
  /**
   * Called once, on the pool's first connection (a pool that never connects is never tracked and
   * never needs ending); the returned function runs when the pool ends.
   */
  track?(pool: ExtensionDbPoolControl): () => void;
  /** Split mode: the per-replica bound and the owed reconcile of the `28P01` path. */
  recovery?: ExtensionCredentialRecovery;
}

/**
 * The `28P01` path: re-read the row and return the first credential that authenticates, the
 * current password first, then the pending one; `undefined` when neither does.
 *
 * With `recovery` it is bounded: past the per-replica bound it tries nothing, reports the
 * extension degraded and returns `undefined` (the caller rethrows the `28P01`); when every
 * password was refused it owes the reconcile that re-asserts the verifier.
 *
 * A probe that throws is no verdict on the password: by default it ends the recovery (the error
 * propagates); with `continueOnError` the next candidate is tried. Either way a recovery with a
 * probe that erred never owes the reassert, which is only for passwords PostgreSQL refused.
 */
export async function recoverExtensionCredential(
  credentials: Pick<ExtensionDbCredentials, "candidates" | "recovery">,
  authenticates: (connection: ExtensionDbConnection) => Promise<boolean>,
  opts: { continueOnError?: boolean } = {},
): Promise<ExtensionDbConnection | undefined> {
  const { recovery } = credentials;
  if (recovery && !recovery.admit()) {
    recovery.degraded?.();
    return undefined;
  }
  let transient = false;
  for (const candidate of await credentials.candidates()) {
    let accepted: boolean;
    try {
      accepted = await authenticates(candidate);
    } catch (error) {
      if (!opts.continueOnError) throw error;
      transient = true;
      continue;
    }
    if (accepted) {
      recovery?.recovered?.();
      return candidate;
    }
  }
  if (!transient) await recovery?.exhausted?.();
  return undefined;
}

/** Whether `connection` authenticates: a short-lived client, `false` only on `28P01`. */
export async function authenticatesExtensionCredential(
  connection: ExtensionDbConnection,
  opts: { connectTimeoutMs?: number | undefined } = {},
): Promise<boolean> {
  const client = new pg.Client({
    connectionString: connection.url,
    ...pgConnectOptions(opts),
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

/**
 * Runs `work` with `first`; when PostgreSQL refuses its password (`28P01`, as the error or a
 * wrapped cause), goes through {@link recoverExtensionCredential} and runs `work` once more with
 * the credential that authenticates. Used for one-off sessions such as migrations, which fail at
 * connect before running anything. Without `candidates` (single mode) it only runs `work`.
 */
export async function withExtensionCredential<T>(
  first: ExtensionDbConnection,
  candidates: (() => Promise<ExtensionDbConnection[]>) | undefined,
  work: (connection: ExtensionDbConnection) => Promise<T>,
  opts: { connectTimeoutMs?: number | undefined; recovery?: ExtensionCredentialRecovery } = {},
): Promise<T> {
  try {
    return await work(first);
  } catch (error) {
    if (!candidates || !isAuthenticationFailure(error)) throw error;
    const found = await recoverExtensionCredential(
      { candidates, ...(opts.recovery && { recovery: opts.recovery }) },
      (candidate) => authenticatesExtensionCredential(candidate, opts),
    );
    if (!found) throw error;
    return work(found);
  }
}

/**
 * One node-postgres pool of a credential. `retire` (a newer credential replaced it, or the pool
 * ends) wakes the waits registered in `waiters`; each wait removes its own callback when it
 * settles, so nothing accumulates between rotations.
 */
interface CredentialPool {
  connection: ExtensionDbConnection;
  pool: pg.Pool;
  retired: boolean;
  waiters: Set<() => void>;
  retire(): void;
}

/**
 * A Kysely-compatible pool keyed by `(name, password revision)`: one node-postgres pool for the
 * current credential, retired pools draining after a rotation. Ending it releases every
 * checked-out client with an error, so PostgreSQL closes their sessions (the host has drained
 * its callers first).
 */
export class RotatingExtensionPool implements ExtensionDbPoolControl {
  readonly Client = pg.Client;
  private current: CredentialPool;
  private readonly retired = new Map<pg.Pool, Promise<void>>();
  private readonly active = new Set<pg.PoolClient>();
  private recovering: Promise<boolean> | undefined;
  private closing: Promise<void> | undefined;
  private untrack: (() => void) | undefined;
  private tracked = false;

  constructor(
    connection: ExtensionDbConnection,
    private readonly max: number,
    private readonly onError: (error: Error) => void,
    private readonly opts: PgPoolOptions,
    private readonly credentials?: ExtensionDbCredentials,
    private readonly trackCheckout?: () => () => void,
    private readonly acquired?: (seconds: number) => void,
  ) {
    this.current = this.open(connection);
  }

  get revision(): number | undefined {
    return this.current.connection.revision;
  }

  get options(): pg.PoolConfig {
    return this.current.pool.options;
  }

  async connect(): Promise<pg.PoolClient> {
    if (!this.tracked && !this.closing) {
      this.tracked = true;
      this.untrack = this.credentials?.track?.(this);
    }
    // Keep the caller scope through the initial checkout and its credential-recovery retry.
    const finishCheckout = this.trackCheckout?.();
    try {
      return await this.checkout();
    } catch (error) {
      if (!this.credentials || this.closing || !isAuthenticationFailure(error)) throw error;
      if (!(await this.recover())) throw error;
      // one retry on the credential that authenticated
      return await this.checkout();
    } finally {
      finishCheckout?.();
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
      this.untrack = undefined;
      const { pool } = this.current;
      // waiters of the ended pool give up instead of waiting for a client that never comes
      this.current.retire();
      this.closing = Promise.all([pool.end(), ...this.retired.values()]).then(() => {});
      for (const client of this.active) client.release(true);
    }
    return this.closing;
  }

  private open(connection: ExtensionDbConnection): CredentialPool {
    const entry: CredentialPool = {
      connection,
      pool: createPgPool(connection.url, this.max, this.onError, this.opts),
      retired: false,
      waiters: new Set(),
      retire() {
        entry.retired = true;
        const waiters = [...entry.waiters];
        entry.waiters.clear();
        for (const wake of waiters) wake();
      },
    };
    return entry;
  }

  /** Tests only: waits registered on the current credential's pool (0 when none is pending). */
  get pendingWaits(): number {
    return this.current.waiters.size;
  }

  /**
   * A wait for a client of a pool that a rotation retires is abandoned (an ended node-postgres
   * pool never serves its queued waiters) and retried once on the current pool; a client the
   * abandoned wait still yields is discarded.
   */
  private async checkout(retried = false): Promise<pg.PoolClient> {
    const entry = this.current;
    const startedAt = this.acquired === undefined ? undefined : performance.now();
    const connecting = entry.pool.connect();
    let wake = () => {};
    const retired = new Promise<undefined>((resolve) => {
      wake = () => resolve(undefined);
    });
    if (entry.retired) wake();
    else entry.waiters.add(wake);
    let outcome: { client: pg.PoolClient } | undefined;
    try {
      outcome = await Promise.race([connecting.then((client) => ({ client })), retired]);
    } finally {
      entry.waiters.delete(wake);
    }
    if (outcome === undefined) {
      connecting.then(
        (late) => late.release(true),
        () => {},
      );
      if (this.closing) throw new Error("Extension database pool is closing");
      if (retried) throw new Error("Extension database pool was replaced twice during a wait");
      return this.checkout(true);
    }
    const { client } = outcome;
    if (this.closing) {
      client.release(true);
      throw new Error("Extension database pool is closing");
    }
    const release = client.release.bind(client);
    client.release = (error) => {
      if (this.active.delete(client)) release(error);
    };
    this.active.add(client);
    if (startedAt !== undefined) {
      try {
        this.acquired?.((performance.now() - startedAt) / 1_000);
      } catch {
        // Acquiring a client still succeeds if telemetry cannot record it.
      }
    }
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

  private authenticates(connection: ExtensionDbConnection): Promise<boolean> {
    return authenticatesExtensionCredential(connection, this.opts);
  }

  /** New connections use `connection`; the old pool drains as its sessions finish. */
  private swap(connection: ExtensionDbConnection): void {
    if (this.closing) return;
    const previous = this.current;
    const old = previous.pool;
    this.current = this.open(connection);
    previous.retire();
    this.retired.set(
      old,
      old
        .end()
        .catch(() => {})
        .finally(() => this.retired.delete(old)),
    );
  }
}
