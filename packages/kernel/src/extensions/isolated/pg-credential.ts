import type { ExtensionDbConnection } from "../../db/extension-db.js";
import {
  type ExtensionDbCredentials,
  type ExtensionDbPoolControl,
  recoverExtensionCredential,
} from "../../db/extension-db-pool.js";
import type {
  PgUpstreamCredentialSource,
  PgUpstreamRefusal,
  PgUpstreamSecret,
} from "./pg-upstream.js";

/** At most one recovery per revision credential in this window (plus up to {@link JITTER_MS}). */
export const RECOVERY_WINDOW_MS = 30_000;
const JITTER_MS = 5_000;
/**
 * After a recovery with no verdict (its probes only erred, or the row read failed): a short
 * backoff, so errors a child can provoke (exhausting its own connection limit) do not buy an
 * unbounded stream of row reads and probes. Its jitter is a fifth of {@link JITTER_MS}.
 */
export const TRANSIENT_BACKOFF_MS = 5_000;
/** The probes of one recovery share this deadline, whichever session started it. */
const RECOVERY_DEADLINE_MS = 10_000;

/**
 * Rate-limits a revision's gate refusal warnings: at most one line per reason per
 * {@link RECOVERY_WINDOW_MS}; the next line carries how many were suppressed since the last one.
 */
export function refusalWarnings(
  warn: (reason: PgUpstreamRefusal, suppressed: number) => void,
  now: () => number = () => performance.now(),
): (reason: PgUpstreamRefusal) => void {
  const windows = new Map<PgUpstreamRefusal, { until: number; suppressed: number }>();
  return (reason) => {
    const at = now();
    const window = windows.get(reason);
    if (window && at < window.until) {
      window.suppressed++;
      return;
    }
    windows.set(reason, { until: at + RECOVERY_WINDOW_MS, suppressed: 0 });
    warn(reason, window?.suppressed ?? 0);
  };
}

function secretOf(login: string, connection: ExtensionDbConnection): PgUpstreamSecret {
  const url = URL.canParse(connection.url) ? new URL(connection.url) : undefined;
  if (!url?.password || connection.login !== login || !connection.dedicated) {
    throw new Error("The isolated extension credential is not its dedicated password login");
  }
  return { revision: connection.revision, password: decodeURIComponent(url.password) };
}

/**
 * The password of one isolated revision's dedicated login, held in the host and read only by its
 * lanes' PostgreSQL gates. The host tracks it like a `ctx.db` pool, so the
 * `extension-db-login-changed` hint pushes a promoted password here; new upstream connections
 * use it and open ones finish. Split mode passes `credentials`; without them it never rotates.
 *
 * Recovery (a refused password or a replaced verifier) runs at most once per
 * {@link RECOVERY_WINDOW_MS} with jitter: a child can make its own logins fail (it can change its
 * login's password), and every recovery reads the row and logs in upstream. Within the window a
 * failing secret gets the cached failure, without a row read or a probe. Only verdicts arm that
 * window: a recovery whose probes merely erred (connection, timeout, another server error) or
 * whose row read failed arms the short {@link TRANSIENT_BACKOFF_MS} instead.
 */
export class IsolatedDbCredential implements PgUpstreamCredentialSource, ExtensionDbPoolControl {
  private secret: PgUpstreamSecret | undefined;
  private recovering: Promise<PgUpstreamSecret | undefined> | undefined;
  private nextRecovery = Number.NEGATIVE_INFINITY;
  private untrack: (() => void) | undefined;
  private closed = false;
  /** Aborts the probes of a running recovery when the revision is disposed. */
  private readonly closing = new AbortController();

  constructor(
    readonly login: string,
    connection: ExtensionDbConnection,
    private readonly credentials?: ExtensionDbCredentials,
    // tests only: the clock and jitter of the recovery window
    private readonly clock: { now(): number; jitter(): number } = {
      now: () => performance.now(),
      jitter: () => Math.random() * JITTER_MS,
    },
  ) {
    this.secret = secretOf(login, connection);
  }

  get revision(): number | undefined {
    return this.secret?.revision;
  }

  current(): PgUpstreamSecret {
    if (!this.secret) throw new Error("The isolated extension credential is closed");
    return this.secret;
  }

  /** Starts following the rotation hint; {@link close} stops it. */
  open(): void {
    if (this.closed || this.untrack) return;
    this.untrack = this.credentials?.track?.(this);
  }

  close(): void {
    this.closed = true;
    this.secret = undefined;
    this.closing.abort();
    this.untrack?.();
    this.untrack = undefined;
  }

  async refresh(revision: number): Promise<void> {
    if (!this.credentials || this.closed || (this.revision ?? 0) >= revision) return;
    const [current] = await this.credentials.candidates();
    if (current && !this.closed && (current.revision ?? 0) > (this.revision ?? 0)) {
      this.secret = secretOf(this.login, current);
    }
  }

  /** One shared, bounded recovery at a time; a password already replaced is not retried. */
  recover(
    failed: PgUpstreamSecret,
    authenticates: (secret: PgUpstreamSecret, signal: AbortSignal) => Promise<boolean>,
  ): Promise<PgUpstreamSecret | undefined> {
    const credentials = this.credentials;
    if (!credentials || this.closed) return Promise.resolve(undefined);
    if (this.secret !== failed) return Promise.resolve(this.secret);
    if (this.recovering) return this.recovering;
    const now = this.clock.now();
    if (now < this.nextRecovery) return Promise.resolve(undefined);
    // a probe that errs (connection, timeout, another SQLSTATE) is no verdict on the password:
    // the next candidate is still tried, and only verdicts arm the full window
    let transient = false;
    // abort-any(rare): once per database password recovery
    const signal = AbortSignal.any([
      AbortSignal.timeout(RECOVERY_DEADLINE_MS),
      this.closing.signal,
    ]);
    // the probed secret objects: the one that authenticated keeps its derived keys
    const probed = new Map<ExtensionDbConnection, PgUpstreamSecret>();
    const recovering = recoverExtensionCredential(
      credentials,
      (candidate) => {
        const secret = secretOf(this.login, candidate);
        probed.set(candidate, secret);
        return authenticates(secret, signal).catch((error: unknown) => {
          transient = true;
          throw error;
        });
      },
      // an erring probe is no verdict: the next candidate is tried, and no verifier reassert is
      // owed unless every candidate was refused
      { continueOnError: true },
    )
      .then(
        (found) => {
          this.nextRecovery =
            found || !transient
              ? now + RECOVERY_WINDOW_MS + this.clock.jitter()
              : now + TRANSIENT_BACKOFF_MS + this.clock.jitter() / 5;
          return found;
        },
        (error: unknown) => {
          // the row could not be read: no verdict either
          this.nextRecovery = now + TRANSIENT_BACKOFF_MS + this.clock.jitter() / 5;
          throw error;
        },
      )
      .then((found) => {
        const secret = found && probed.get(found);
        if (!secret || this.closed) return undefined;
        // never back to an older revision than one a concurrent refresh installed; the same
        // revision re-verified replaces a secret whose verifier changed
        if ((secret.revision ?? 0) >= (this.revision ?? 0)) this.secret = secret;
        return this.secret === secret ? secret : this.secret;
      })
      .finally(() => {
        if (this.recovering === recovering) this.recovering = undefined;
      });
    this.recovering = recovering;
    return recovering;
  }
}
