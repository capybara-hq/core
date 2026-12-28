import type { Duplex } from "node:stream";
import type { PgLaneAttachment } from "../backend.js";
import {
  diagnosticClock,
  type IsolatedPgBorrowDiagnostic,
  isolationPgBorrowDiagnostics,
} from "../diagnostics.js";
import type {
  PgUpstreamCredentialSource,
  PgUpstreamRefusal,
  UpstreamTarget,
} from "../pg-upstream.js";
import type { PgLoginBudgets } from "./login-budget.js";

export interface PgMultiplexerLimits {
  /** Backends of this login on this replica. */
  backendsPerLogin: number;
  /** An idle backend closes after this long. */
  backendIdleMs: number;
  /** A borrowed transaction is cancelled after this long. */
  statementTimeoutMs: number;
  /** A transaction idle this long (no client message, the backend in a transaction) is cancelled. */
  idleInTransactionMs: number;
}

export interface PgMultiplexerOptions {
  /** A kernel-owned local directory at the same absolute path on the daemon host. */
  directory: string;
  /** The server: a Unix socket, or TCP with verified TLS (`pg-upstream-target.ts`). */
  upstream: UpstreamTarget;
  login: string;
  database: string;
  /** The extension's own schema: first on every borrow's search path. */
  schema: string;
  credential: PgUpstreamCredentialSource;
  /** `db.rls` as the org scope's `capybara.rls` carries it. */
  rls: "off" | "scoped" | "enforce";
  /** Read at each borrow and backend start. */
  limits: () => PgMultiplexerLimits;
  /** A refused upstream login, for the host's warning log (the reason only, never the secret). */
  onRefusal?: (reason: PgUpstreamRefusal) => void;
  /** A backend destroyed because PostgreSQL did not confirm its cancel in time (a metric). */
  onCancelUnconfirmed?: (transport: UpstreamTarget["kind"]) => void;
  /**
   * The logins' shared backend budgets: every multiplexer of one login in this process (a
   * revision's and the one of the revision it replaces) opens at most `backendsPerLogin` backends
   * together. Defaults to the process's; tests that play several replicas in one process pass
   * their own per replica.
   */
  budgets?: PgLoginBudgets;
  /** Tests only: smaller {@link LANE_BUFFER_BYTES} and {@link MULTIPLEXER_BUFFER_BYTES}. */
  bufferLimits?: { lane: number; multiplexer: number };
  signal?: AbortSignal;
}

/** A borrow being traced: its {@link IsolatedPgBorrowDiagnostic} before it ended. */
export type BorrowTrace = Omit<IsolatedPgBorrowDiagnostic, "endedAt" | "outcome">;

export function publishBorrow(
  trace: BorrowTrace,
  outcome: IsolatedPgBorrowDiagnostic["outcome"],
): void {
  isolationPgBorrowDiagnostics.publish({
    ...trace,
    endedAt: diagnosticClock(),
    outcome,
  } satisfies IsolatedPgBorrowDiagnostic);
}

/** One invocation's database access: its org and its life. */
export interface PgLease {
  orgId: string;
  /**
   * The kernel-derived fairness principal of the invocation within its org (`fairnessKey`),
   * never a child's claim. Borrows waiting for a backend rotate between an org's principals at
   * transaction boundaries (#1519); an org call without an account or connection is the org's
   * `service` principal.
   */
  principal: string;
  /** Aborts when the invocation ends: its connections close then. */
  signal: AbortSignal;
  /** The invocation's diagnostic call id: borrow traces carry it (#1519), nothing else reads it. */
  diagnosticCallId?: string | undefined;
}

/**
 * One lane of the multiplexer: its Unix socket in the stage dir is one way to reach it, and
 * {@link PgLaneAttachment.accept} serves a child connection from any other transport, with the
 * same admission and lease-token authentication.
 */
export interface PgLaneSocket extends PgLaneAttachment {
  readonly socketPath: string;
  /**
   * A single-use token for one connection of this lane, bound to `lease`, sent by the child as its
   * password. Not a database credential: only this lane's socket accepts it, once, within
   * {@link TOKEN_TTL_MS}, while the lease is live.
   */
  lease(lease: PgLease): string;
  /**
   * A token like {@link lease}'s, issued with the invocation's request frame before the child
   * asks (#1519): the same single use, lifetime and binding. Undefined when the lane holds
   * {@link MAX_PREISSUED_TOKENS} unused pre-issued tokens. They are counted apart from the tokens
   * asked for, which keep all {@link MAX_TOKENS} of theirs.
   */
  preissue(lease: PgLease): string | undefined;
  close(): Promise<void>;
}

export interface PgMultiplexerStats {
  backends: number;
  idle: number;
  borrowed: number;
  waiting: number;
  clients: number;
  /** Client bytes held in the kernel: partial messages, unhandled messages and open batches. */
  bufferedBytes: number;
}

export interface PgMultiplexer {
  openLane(sandboxId: string): Promise<PgLaneSocket>;
  /** Tests and diagnostics. */
  stats(): PgMultiplexerStats;
  close(): Promise<void>;
}

/** Refused at a borrow: as many borrows wait for this pool, this org or this principal as may. */
export class PgPoolBusyError extends Error {
  constructor() {
    super("The isolated PostgreSQL pool has too many transactions waiting for a backend");
  }
}

/** Refused at the lane: it holds the most unused tokens it may. */
export class PgLeaseLimitError extends Error {
  constructor() {
    super("The isolated PostgreSQL lane has too many unused lease tokens");
  }
}

/** A message the client sent: framed, refused or relayed in order. */
export interface Frame {
  type: number;
  body: Buffer;
  raw: Buffer;
}

/** One client connection of a lane, from its startup to its close. */
export type PauseReason = "pending" | "backend" | "budget";

/** A child connection: a Unix socket's `destroySoon` flushes before it closes, if it has one. */
export type ClientStream = Duplex & { destroySoon?: () => void };

export const STARTUP_BYTES = 1024;
/** From accepting a client connection to its authentication. */
export const AUTH_MS = 5_000;
export const TOKEN_TTL_MS = 10_000;
export const TOKEN_BYTES = 32;
/** Unused tokens a lane holds that its children asked for (`db.lease`). */
export const MAX_TOKENS = 32;
/** Unused tokens a lane holds that went with requests, counted apart from {@link MAX_TOKENS}. */
export const MAX_PREISSUED_TOKENS = 16;
export const MAX_PASSWORD_MESSAGE = 4 + 128;
/** Client connections one lane socket accepts at a time. */
export const MAX_LANE_CLIENTS = 64;
/** A backend's borrow preparation (DISCARD ALL and the scope) must answer within this. */
export const PRELUDE_MS = 2_000;
export const CANCEL_REQUEST = 80877102;
/**
 * Messages a client sent and the multiplexer has not handled yet (they wait for a backend, or for
 * the backend to take earlier ones): past either, its socket pauses until half of it is handled.
 */
export const PENDING_BYTES = 1024 * 1024;
export const PENDING_FRAMES = 256;
/** One extended-protocol batch, up to its Sync or Flush: past either, the connection closes. */
export const MAX_BATCH_MESSAGES = 1024;
export const MAX_BATCH_BYTES = 16 * 1024 * 1024;
/**
 * Client input one lane, and one multiplexer, holds in the kernel in all (partial messages,
 * unhandled messages, open batches). Past either, every connection of the lane (or the
 * multiplexer) but one stops reading until the total is back under it; the one still reading is
 * the one assembling the largest message, so some message always completes (pausing a connection
 * on its own partial message would hold that message forever).
 */
export const LANE_BUFFER_BYTES = 64 * 1024 * 1024;
export const MULTIPLEXER_BUFFER_BYTES = 256 * 1024 * 1024;
/**
 * A message must arrive whole within this (or the idle-in-transaction timeout, if shorter) of its
 * first byte, so no partial message, of a budget leader or of a paused connection, holds the
 * kernel's input budget for longer.
 */
export const ASSEMBLY_MS = 30_000;
/** Borrows waiting for a backend of one pool, in all and for one org. */
export const MAX_WAITERS = 128;
export const MAX_ORG_WAITERS = 32;
/**
 * Borrows of one principal waiting for a backend of one pool: half the org's, so a heavy
 * principal leaves room in its org's queue for a member to wait its turn (#1519).
 */
export const MAX_PRINCIPAL_WAITERS = MAX_ORG_WAITERS / 2;
