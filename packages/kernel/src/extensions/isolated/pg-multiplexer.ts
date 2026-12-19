import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, realpath, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { Duplex } from "node:stream";
import pg from "pg";
import {
  diagnosticClock,
  type IsolatedPgBorrowDiagnostic,
  type IsolatedPgConnectDiagnostic,
  isolationPgBorrowDiagnostics,
  isolationPgConnectDiagnostics,
  publishStage,
  stageStamp,
} from "./diagnostics.js";
import { PG_REFUSALS, type PgRefusal, sqlRefusal } from "./pg-sql-guard.js";
import {
  AUTH_CLEARTEXT,
  AUTH_OK,
  authentication,
  CANCEL_MS,
  cancelBackend,
  cancelTimeoutMs,
  INVALID_PASSWORD,
  isStartup,
  loginUpstream,
  MessageReader,
  message,
  PgUpstreamAuthError,
  type PgUpstreamCredentialSource,
  type PgUpstreamRefusal,
  type PgUpstreamSecret,
  SOCKET_NAME,
  type UpstreamLogin,
  type UpstreamTarget,
  upstreamIdentity,
} from "./pg-upstream.js";

/**
 * The isolated tier's PostgreSQL multiplexer (plan task 3.1a, C3; isolation capacity spec,
 * "PostgreSQL"). One per replica and extension login, in the kernel process, in place of the
 * per-lane gates that each held their own backend sessions.
 *
 * - **Upstream.** A Unix socket, or TCP with TLS and full verification for a server without one
 *   (plan task 3.1d; `pg-upstream-target.ts`). Logins, cancel requests and the credential's
 *   recovery probes all connect through `connectUpstream`.
 * - **Lane sockets.** Each org lane gets its own Unix socket (`.pg-<sandbox>.<port>` in the stage
 *   directory, `<port>` the upstream's, bound into its container as before), so the multiplexer
 *   knows the lane of every client connection. Children always connect there, whatever the upstream.
 * - **Leases.** A client connection authenticates with a single-use lease token, issued by the
 *   kernel for one live invocation on that lane and bound to its org and signal. The connection is
 *   bound to that invocation and closed when it ends; a token from another lane, a spent one, an
 *   expired one or one whose invocation ended is refused. There is no lane-lifetime lease. The
 *   kernel may issue an invocation's first token with its request frame (`preissue`, #1519),
 *   after admission and the grant: the same token, binding and lifetime, one round trip fewer.
 * - **Transaction pooling.** Each client transaction borrows a backend from the login's pool
 *   (`backendsPerLogin` per replica) and returns it when the backend is idle again
 *   (`ReadyForQuery` `I` with no Sync outstanding). Before the client's first message is forwarded,
 *   the kernel runs `DISCARD ALL` and sets the org scope (`capybara.org_id`, `capybara.scope`,
 *   `capybara.rls`) and the plugin's search path at session level, from the lease, in one round
 *   trip; if that fails, the backend is destroyed, never returned. So the scope of every
 *   transaction is the kernel's, and nothing a previous borrower left survives the borrow.
 * - **Prepare-ahead (#1519).** A clean release by a connection whose lease is live, with no
 *   borrow waiting, runs that full prelude at once, for that connection's lease: its next
 *   transaction takes the backend without the round trip on its path. The mark binds the backend
 *   to that one connection and lease; any other borrower, and that connection once it or its lease
 *   ended, gets the prelude again. Nothing is skipped, only moved off the borrow's path.
 * - **Refusals.** Named statements and portals, the function call protocol, COPY, and the session
 *   state `pg-sql-guard.ts` names are refused with an SQLSTATE and an actionable message.
 * - **Watchdogs.** A transaction held beyond the login's statement timeout, or idle in a
 *   transaction beyond its idle timeout, is cancelled from the kernel (the child's own signal plays
 *   no part); a backend that does not come back idle within the cancel time (1 s over a socket,
 *   3 s over TCP: {@link cancelTimeoutMs}) is destroyed.
 * - **Cancel.** The child gets a fake backend key; a cancel request on its lane socket cancels only
 *   the backend its connection holds. The real key never leaves the kernel. A cancelled backend
 *   goes to no one else until PostgreSQL took the cancel; an unconfirmed cancel destroys it.
 * - **Bounds.** A client's unhandled messages pause its socket past {@link PENDING_BYTES} or
 *   {@link PENDING_FRAMES}; an extended-protocol batch has a size cap and must reach its Sync or
 *   Flush within the idle-in-transaction timeout, and each message must arrive whole within
 *   {@link ASSEMBLY_MS}; the lanes' input is bounded together ({@link BufferBudget}); borrows
 *   queue per org in turn, capped.
 * - **One budget per login.** The multiplexers of one login in the process (a draining revision's
 *   and its successor's) share `backendsPerLogin`, the newest first ({@link PgLoginBudgets}).
 *
 * The org scope is the authoritative default of every transaction, not a security boundary within
 * one extension: its login owns its schema and can change its own policies (spec, "PostgreSQL").
 */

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
type BorrowTrace = Omit<IsolatedPgBorrowDiagnostic, "endedAt" | "outcome">;

function publishBorrow(trace: BorrowTrace, outcome: IsolatedPgBorrowDiagnostic["outcome"]): void {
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

export interface PgLaneSocket {
  socket: string;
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
  /** Backends a borrower holds or one is being prepared in (a prepare-ahead's prelude too). */
  borrowed: number;
  waiting: number;
  /** Prepare-ahead preludes in flight (#1519), counted in `borrowed` too. */
  preparing: number;
  /** Borrows waiting for a prepare-ahead prelude in flight to answer. */
  claims: number;
  /** Idle backends prepared ahead for a connection. */
  prepared: number;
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

const STARTUP_BYTES = 1024;
/** From accepting a client connection to its authentication. */
const AUTH_MS = 5_000;
const TOKEN_TTL_MS = 10_000;
const TOKEN_BYTES = 32;
/** Unused tokens a lane holds that its children asked for (`db.lease`). */
const MAX_TOKENS = 32;
/** Unused tokens a lane holds that went with requests, counted apart from {@link MAX_TOKENS}. */
const MAX_PREISSUED_TOKENS = 16;
const MAX_PASSWORD_MESSAGE = 4 + 128;
/** One frontend or backend message relayed through the multiplexer. */
const MAX_MESSAGE = 32 * 1024 * 1024;
/** Client connections one lane socket accepts at a time. */
const MAX_LANE_CLIENTS = 64;
/** A backend's borrow preparation (DISCARD ALL and the scope) must answer within this. */
const PRELUDE_MS = 2_000;
const CANCEL_REQUEST = 80877102;
/**
 * Messages a client sent and the multiplexer has not handled yet (they wait for a backend, or for
 * the backend to take earlier ones): past either, its socket pauses until half of it is handled.
 */
const PENDING_BYTES = 1024 * 1024;
const PENDING_FRAMES = 256;
/** One extended-protocol batch, up to its Sync or Flush: past either, the connection closes. */
const MAX_BATCH_MESSAGES = 1024;
const MAX_BATCH_BYTES = 16 * 1024 * 1024;
/**
 * Client input one lane, and one multiplexer, holds in the kernel in all (partial messages,
 * unhandled messages, open batches). Past either, every connection of the lane (or the
 * multiplexer) but one stops reading until the total is back under it; the one still reading is
 * the one assembling the largest message, so some message always completes (pausing a connection
 * on its own partial message would hold that message forever).
 */
const LANE_BUFFER_BYTES = 64 * 1024 * 1024;
const MULTIPLEXER_BUFFER_BYTES = 256 * 1024 * 1024;
/**
 * A message must arrive whole within this (or the idle-in-transaction timeout, if shorter) of its
 * first byte, so no partial message, of a budget leader or of a paused connection, holds the
 * kernel's input budget for longer.
 */
const ASSEMBLY_MS = 30_000;
/** Borrows waiting for a backend of one pool, in all and for one org. */
const MAX_WAITERS = 128;
const MAX_ORG_WAITERS = 32;
/**
 * Borrows of one principal waiting for a backend of one pool: half the org's, so a heavy
 * principal leaves room in its org's queue for a member to wait its turn (#1519).
 */
const MAX_PRINCIPAL_WAITERS = MAX_ORG_WAITERS / 2;

const Z = 90; // ReadyForQuery
const E = 69; // ErrorResponse

function cstring(body: Buffer, at: number): [string, number] {
  const end = body.indexOf(0, at);
  if (end < 0) throw new Error("unterminated string");
  return [body.toString("utf8", at, end), end + 1];
}

/** An ErrorResponse (`ERROR`, or `FATAL` before closing) with an SQLSTATE, a message and a hint. */
function clientError(
  code: string,
  text: string,
  hint?: string,
  severity: "ERROR" | "FATAL" = "ERROR",
): Buffer {
  return message(
    "E",
    Buffer.from(
      `S${severity}\0V${severity}\0C${code}\0M${text}\0${hint ? `H${hint}\0` : ""}\0`,
      "utf8",
    ),
  );
}

function refusalError(refusal: PgRefusal, severity: "ERROR" | "FATAL" = "ERROR"): Buffer {
  const { code, message: text, hint } = PG_REFUSALS[refusal];
  return clientError(code, text, hint, severity);
}

function readyForQuery(status: "I" | "T" | "E"): Buffer {
  return message("Z", Buffer.from(status, "latin1"));
}

/** The frontend message types the multiplexer relays (extended and simple query, terminate). */
const RELAYED = new Set(["P", "B", "D", "E", "C", "H", "S", "Q", "X"].map((t) => t.charCodeAt(0)));
const REFUSED_TYPES = new Map<number, PgRefusal>([
  ["F".charCodeAt(0), "function_call"],
  ["d".charCodeAt(0), "copy"],
  ["c".charCodeAt(0), "copy"],
  ["f".charCodeAt(0), "copy"],
]);

/** Why one frontend message is refused, or undefined. */
function messageRefusal(type: number, body: Buffer): PgRefusal | undefined {
  const t = String.fromCharCode(type);
  if (t === "Q") return sqlRefusal(cstring(body, 0)[0]);
  if (t === "P") {
    const [name, at] = cstring(body, 0);
    if (name !== "") return "named_statement";
    return sqlRefusal(cstring(body, at)[0]);
  }
  if (t === "B") {
    const [portal, at] = cstring(body, 0);
    const [statement] = cstring(body, at);
    if (portal !== "") return "named_portal";
    if (statement !== "") return "named_statement";
    return undefined;
  }
  if (t === "D" || t === "C") {
    const kind = String.fromCharCode(body[0] ?? 0);
    const [name] = cstring(body, 1);
    if (name === "") return undefined;
    return kind === "P" ? "named_portal" : "named_statement";
  }
  if (t === "E") return cstring(body, 0)[0] === "" ? undefined : "named_portal";
  return undefined;
}

type BackendMode = "idle" | "prelude" | "borrowed" | "abandoned" | "closed";

/** The one client connection, and the lease it is bound to, a backend was prepared ahead for. */
interface PreparedFor {
  client: ClientConnection;
  record: LeaseRecord;
}

/** A prepare-ahead prelude in flight, and the connection's borrow waiting for it, if any. */
interface AheadPrelude extends PreparedFor {
  claim: ((backend: Backend | undefined) => void) | undefined;
}

/** One upstream session of the login. */
class Backend {
  mode: BackendMode = "idle";
  /** Sync and simple queries forwarded and not yet answered by ReadyForQuery. */
  outstanding = 0;
  status: "I" | "T" | "E" = "I";
  /**
   * Extended-protocol messages forwarded after the last Sync (a Flush batch): no ReadyForQuery
   * ends them, so the session cannot be rolled back to a clean point.
   */
  unsynced = false;
  /**
   * A cancel request on its way: the backend goes to no one else until PostgreSQL took it, or it
   * could cancel the next borrower's statement.
   */
  cancelling: Promise<void> | undefined;
  client: ClientConnection | undefined;
  /**
   * Idle, its prelude already run for this connection and lease (prepare-ahead, #1519): only that
   * connection's next borrow takes it without a prelude of its own. Cleared when the backend
   * leaves idle, when another borrower takes it and when the connection closes.
   */
  preparedFor: PreparedFor | undefined;
  /** Logged in and not handed to a borrow yet: the next borrow's trace counts the login. */
  fresh = true;
  /** In the prelude mode for a prepare-ahead. */
  ahead: AheadPrelude | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  /** Receives backend messages in the prelude and abandoned modes. */
  onMessage: ((type: number, body: Buffer, raw: Buffer) => void) | undefined;
  private readonly reader = new MessageReader(MAX_MESSAGE);

  constructor(
    readonly socket: Socket,
    readonly key: Buffer | undefined,
    private readonly pool: BackendPool,
  ) {
    socket.on("data", (bytes: Buffer) => this.receive(bytes));
    socket.on("error", () => this.pool.destroy(this));
    socket.once("close", () => this.pool.destroy(this));
    socket.resume();
  }

  feed(bytes: Buffer): void {
    if (bytes.length > 0) this.receive(bytes);
  }

  private receive(bytes: Buffer): void {
    try {
      this.reader.push(bytes);
      for (let next = this.reader.next(); next; next = this.reader.next()) {
        this.dispatch(next.type, next.body, next.raw);
        if (this.mode === "closed") return;
      }
    } catch {
      this.pool.destroy(this);
    }
  }

  private dispatch(type: number, body: Buffer, raw: Buffer): void {
    const t = String.fromCharCode(type);
    // COPY is refused before it reaches a backend: a copy response means the scan was bypassed
    if (t === "G" || t === "H" || t === "W") {
      this.client?.fatal(refusalError("copy", "FATAL"));
      this.pool.destroy(this);
      return;
    }
    if (type === Z) this.status = String.fromCharCode(body[0] ?? 73) as "I" | "T" | "E";
    if (this.mode === "borrowed" && this.client) {
      this.client.fromBackend(type, raw);
      if (type === Z) {
        this.outstanding = Math.max(0, this.outstanding - 1);
        this.client.backendReady(this);
      }
      return;
    }
    if (this.onMessage) {
      this.onMessage(type, body, raw);
      return;
    }
    // idle: asynchronous notices and parameter changes only; anything else ends the session
    if (t !== "N" && t !== "S" && t !== "A") this.pool.destroy(this);
  }

  write(bytes: Buffer): boolean {
    return this.socket.write(bytes);
  }
}

export interface PgWaiter {
  orgId: string;
  /** The borrow's principal within its org ({@link PgLease.principal}). */
  principal: string;
  /** Hands it a backend; false when the borrow already ended (the backend stays the caller's). */
  resolve(backend: Backend): boolean;
  reject(error: Error): void;
}

/**
 * Borrows waiting for a backend, served one org at a time in turn and, inside an org, one
 * principal at a time in turn (#1519): a member's transaction waits at most one turn of each
 * waiting principal of its org, not behind every queued borrow of a heavy one. A borrow is one
 * transaction, so the rotation happens only at transaction boundaries: a held transaction is
 * never interrupted.
 */
export class PgBorrowQueue<W extends Pick<PgWaiter, "orgId" | "principal"> = PgWaiter> {
  /** In serving order: an org that got a backend moves to the end, a principal within its org. */
  private readonly byOrg = new Map<string, { principals: Map<string, W[]>; size: number }>();
  size = 0;

  /** Waiting borrows of `orgId`, or of its `principal` when given. */
  count(orgId: string, principal?: string): number {
    const org = this.byOrg.get(orgId);
    if (principal === undefined) return org?.size ?? 0;
    return org?.principals.get(principal)?.length ?? 0;
  }

  push(waiter: W): void {
    let org = this.byOrg.get(waiter.orgId);
    if (!org) {
      org = { principals: new Map(), size: 0 };
      this.byOrg.set(waiter.orgId, org);
    }
    const list = org.principals.get(waiter.principal);
    if (list) list.push(waiter);
    else org.principals.set(waiter.principal, [waiter]);
    org.size++;
    this.size++;
  }

  remove(waiter: W): void {
    const org = this.byOrg.get(waiter.orgId);
    const list = org?.principals.get(waiter.principal);
    const at = list?.indexOf(waiter) ?? -1;
    if (!org || !list || at < 0) return;
    list.splice(at, 1);
    if (list.length === 0) org.principals.delete(waiter.principal);
    org.size--;
    if (org.size === 0) this.byOrg.delete(waiter.orgId);
    this.size--;
  }

  shift(): W | undefined {
    const first = this.byOrg.entries().next();
    if (first.done) return undefined;
    const [orgId, org] = first.value;
    const next = org.principals.entries().next();
    if (next.done) {
      this.byOrg.delete(orgId);
      return undefined;
    }
    const [principal, list] = next.value;
    const waiter = list.shift();
    org.principals.delete(principal);
    if (list.length > 0) org.principals.set(principal, list);
    org.size--;
    this.byOrg.delete(orgId);
    if (org.size > 0) this.byOrg.set(orgId, org);
    this.size--;
    return waiter;
  }

  drain(): W[] {
    const all = [...this.byOrg.values()].flatMap((org) => [...org.principals.values()].flat());
    this.byOrg.clear();
    this.size = 0;
    return all;
  }
}

/**
 * The backend slots of one login in this process, shared by its pools: a draining revision's
 * multiplexer and its successor's open at most `backendsPerLogin` backends together, so the
 * login's connection limit stays `replicas × backendsPerLogin + 2` through an upgrade. The newest
 * pool comes first: a borrow it cannot place closes an older pool's idle backend, and an older
 * pool's backend is closed, not kept, when the newest pool waits. A slot is free once its session
 * ended (the socket closed), not when the close was asked.
 */
class LoginBudget {
  /** In start order: the last is the newest. */
  readonly pools: BackendPool[] = [];

  private limit(): number {
    return this.pools.at(-1)?.limit() ?? 0;
  }

  private used(): number {
    let used = 0;
    for (const pool of this.pools) used += pool.held();
    return used;
  }

  /** Whether `pool` may open one more backend now. */
  acquire(pool: BackendPool): boolean {
    if (this.used() < this.limit()) return true;
    if (pool !== this.pools.at(-1)) return false;
    // the newest pool's borrow frees a slot: it is served when that session has ended
    for (const older of this.pools) if (older !== pool && older.closeIdle()) break;
    return false;
  }

  /** Whether a pool newer than `pool` waits for a backend. */
  newerWaiting(pool: BackendPool): boolean {
    for (let at = this.pools.length - 1; at >= 0; at--) {
      const other = this.pools[at] as BackendPool;
      if (other === pool) return false;
      if (other.waiting() > 0) return true;
    }
    return false;
  }

  /** Free slots go to the waiting borrows, the newest pool's first. */
  freed(): void {
    for (;;) {
      if (this.used() >= this.limit()) return;
      const pool = this.pools.findLast((candidate) => candidate.waiting() > 0);
      if (!pool) return;
      pool.serveWaiter();
    }
  }
}

/** The login budgets of one process (one replica); a test may hold several. */
export class PgLoginBudgets {
  private readonly logins = new Map<string, LoginBudget>();

  /** @internal */
  join(key: string, pool: BackendPool): LoginBudget {
    let budget = this.logins.get(key);
    if (!budget) {
      budget = new LoginBudget();
      this.logins.set(key, budget);
    }
    budget.pools.push(pool);
    return budget;
  }

  /** @internal */
  leave(key: string, pool: BackendPool): void {
    const budget = this.logins.get(key);
    if (!budget) return;
    const at = budget.pools.indexOf(pool);
    if (at >= 0) budget.pools.splice(at, 1);
    if (budget.pools.length === 0) this.logins.delete(key);
    else budget.freed();
  }
}

const PROCESS_BUDGETS = new PgLoginBudgets();

/** Terminates a session and resolves once its socket closed (destroyed after {@link CANCEL_MS}). */
function endSession(socket: Socket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (socket.closed) return resolve();
    const force = setTimeout(() => socket.destroy(), CANCEL_MS);
    force.unref();
    socket.once("close", () => {
      clearTimeout(force);
      resolve();
    });
    socket.end(message("X", Buffer.alloc(0)));
  });
}

/**
 * The client input the lanes of one multiplexer hold in the kernel, against
 * {@link LANE_BUFFER_BYTES} and {@link MULTIPLEXER_BUFFER_BYTES}. Over a budget, only its leader
 * reads: the connection with the most input it can complete and release (its partial message and
 * its open batch); the others pause. The leaders are chosen again only when a budget is entered
 * or left, or when a leader released input, never per chunk; a connection that joins an
 * over-budget scope pauses at once. {@link ASSEMBLY_MS} bounds how long a leader (or a paused
 * connection's partial message) can hold the others.
 */
class BufferBudget {
  total = 0;
  private over = false;
  private leader: ClientConnection | undefined;
  private readonly paused = new Set<ClientConnection>();

  constructor(
    private readonly lanes: ReadonlySet<Lane>,
    private readonly limits: { lane: number; multiplexer: number },
  ) {}

  /** `client` of `lane` holds `delta` bytes more (or fewer). */
  change(client: ClientConnection, lane: Lane, delta: number): void {
    lane.buffered += delta;
    this.total += delta;
    const over = this.total > this.limits.multiplexer;
    const laneOver = lane.buffered > this.limits.lane;
    // a leader with nothing left to complete hands over (once, not per frame it releases)
    const released =
      delta < 0 &&
      (client === this.leader || client === lane.leader) &&
      (client.closed || client.releasable() === 0);
    if (over !== this.over || laneOver !== lane.over || released) {
      this.rebalance();
      return;
    }
    // a connection new to an over-budget scope waits like the others
    const reads = this.over ? client === this.leader : !lane.over || client === lane.leader;
    if (!reads && !client.closed && !this.paused.has(client)) {
      this.paused.add(client);
      client.pauseFor("budget");
    }
  }

  forget(client: ClientConnection): void {
    this.paused.delete(client);
  }

  private rebalance(): void {
    this.over = this.total > this.limits.multiplexer;
    this.leader = undefined;
    if (this.over) {
      for (const lane of this.lanes) this.leader = largest(lane.clients, this.leader);
    }
    for (const lane of this.lanes) {
      lane.over = lane.buffered > this.limits.lane;
      lane.leader = !this.over && lane.over ? largest(lane.clients, undefined) : undefined;
      for (const client of lane.clients) {
        const reads = this.over ? client === this.leader : !lane.over || client === lane.leader;
        if (reads) {
          if (this.paused.delete(client)) client.resumeFor("budget");
        } else if (!this.paused.has(client)) {
          this.paused.add(client);
          client.pauseFor("budget");
        }
      }
    }
  }
}

/** The connection of `clients` (or `best`) with the most input it can complete and release. */
function largest(
  clients: Iterable<ClientConnection>,
  best: ClientConnection | undefined,
): ClientConnection | undefined {
  for (const client of clients) {
    if (!best || client.releasable() > best.releasable()) best = client;
  }
  return best;
}

/** The backends of one login for one multiplexer on this replica. */
class BackendPool {
  readonly backends = new Set<Backend>();
  private readonly idle: Backend[] = [];
  private readonly waiters = new PgBorrowQueue();
  private creating = 0;
  /** Backends asked to close whose sessions have not ended yet: they still hold their slots. */
  private closing = 0;
  private closed = false;
  private readonly budgets: PgLoginBudgets;
  private readonly key: string;
  private readonly budget: LoginBudget;
  /** ParameterStatus messages of the first backend login: every client gets them at startup. */
  private parameters: Buffer | undefined;

  constructor(private readonly options: PgMultiplexerOptions) {
    this.budgets = options.budgets ?? PROCESS_BUDGETS;
    this.key = JSON.stringify([
      upstreamIdentity(options.upstream),
      options.database,
      options.login,
    ]);
    this.budget = this.budgets.join(this.key, this);
  }

  limit(): number {
    return this.options.limits().backendsPerLogin;
  }

  /** The slots this pool holds in the login's budget. */
  held(): number {
    return this.backends.size + this.creating + this.closing;
  }

  waiting(): number {
    return this.waiters.size;
  }

  stats() {
    let borrowed = 0;
    let preparing = 0;
    let claims = 0;
    for (const b of this.backends) {
      if (b.mode === "borrowed" || b.mode === "prelude") borrowed++;
      if (b.ahead) preparing++;
      if (b.ahead?.claim) claims++;
    }
    return {
      backends: this.backends.size,
      idle: this.idle.length,
      borrowed,
      waiting: this.waiters.size,
      preparing,
      claims,
      prepared: this.idle.filter((b) => b.preparedFor).length,
    };
  }

  /** The server parameters a client gets at startup (from a backend login, made if needed). */
  async serverParameters(signal: AbortSignal): Promise<Buffer> {
    if (this.parameters) return this.parameters;
    const backend = await this.borrowRaw("", "service", signal);
    // the connection's handshake logged it in, not a borrow
    backend.fresh = false;
    this.release(backend);
    return this.parameters ?? Buffer.alloc(0);
  }

  /**
   * A backend prepared for `orgId`: `DISCARD ALL` and the org scope run before anything else, and a
   * backend whose preparation fails is destroyed, never returned.
   */
  async borrow(
    orgId: string,
    signal: AbortSignal,
    principal: string,
    trace?: BorrowTrace,
    /** Diagnostics only (#1519): the traced call whose borrow's own work is stamped. */
    diagnosticCallId?: string,
    /** The borrowing connection and its lease: a backend prepared ahead for exactly them. */
    owner?: PreparedFor,
  ): Promise<Backend> {
    if (owner && owner.record.lease.orgId === orgId) {
      // a prepare-ahead still in flight: its remaining time is this borrow's prelude
      if (trace) trace.assignedAt = diagnosticClock();
      const prepared = await this.takePrepared(owner, signal);
      if (prepared) {
        if (prepared.mode !== "closed" && this.preparable(owner) && !signal.aborted) {
          if (trace) {
            trace.preparedAt = diagnosticClock();
            trace.prepared = true;
          }
          return prepared;
        }
        // the lease or the connection ended while the prelude answered: never handed over
        if (prepared.mode !== "closed") this.release(prepared);
      }
    }
    for (let attempt = 0; ; attempt++) {
      const backend = await this.borrowRaw(orgId, principal, signal);
      if (backend.fresh) {
        backend.fresh = false;
        if (trace) trace.logins += 1;
      }
      // the borrow's own work: the hand-off to the prelude's write, then its answer to here
      const handOff = stageStamp(diagnosticCallId);
      if (trace) {
        trace.assignedAt = diagnosticClock();
        trace.roundTrips += 1;
      }
      try {
        const stamps = handOff === undefined ? undefined : { writtenAt: handOff, answeredAt: 0 };
        await this.prelude(backend, orgId, signal, stamps);
        if (stamps) {
          publishStage(diagnosticCallId, "multiplexer-borrow", handOff, stamps.writtenAt);
          publishStage(diagnosticCallId, "multiplexer-borrow", stamps.answeredAt);
        }
        if (trace) trace.preparedAt = diagnosticClock();
        return backend;
      } catch (error) {
        this.destroy(backend);
        if (attempt > 0 || signal.aborted) throw error;
      }
    }
  }

  /**
   * Prepare-ahead (#1519): the backend the connection's previous borrow released, its full prelude
   * (`DISCARD ALL` and the lease's org scope) already run for this connection and lease, or
   * running. The checks of every borrow still hold (the pool open, the borrow not cancelled, the
   * lease live); only the prelude's round trip on the borrow's path is saved. Undefined when there
   * is none, so the borrow takes the usual path.
   */
  private async takePrepared(
    owner: PreparedFor,
    signal: AbortSignal,
  ): Promise<Backend | undefined> {
    if (this.closed || signal.aborted || !this.preparable(owner)) return undefined;
    for (let i = this.idle.length - 1; i >= 0; i--) {
      const backend = this.idle[i] as Backend;
      const mark = backend.preparedFor;
      if (mark?.client !== owner.client || mark.record !== owner.record) continue;
      this.idle.splice(i, 1);
      clearTimeout(backend.idleTimer);
      backend.preparedFor = undefined;
      backend.mode = "prelude";
      return backend;
    }
    for (const backend of this.backends) {
      const ahead = backend.ahead;
      if (ahead?.client !== owner.client || ahead.record !== owner.record || ahead.claim) continue;
      return new Promise<Backend | undefined>((resolve) => {
        const abort = () => {
          if (ahead.claim === claim) ahead.claim = undefined;
          resolve(undefined);
        };
        const claim = (prepared: Backend | undefined) => {
          signal.removeEventListener("abort", abort);
          resolve(prepared);
        };
        ahead.claim = claim;
        signal.addEventListener("abort", abort, { once: true });
      });
    }
    return undefined;
  }

  /** The connection is open, still bound to the lease, and the lease (its invocation) is live. */
  private preparable({ client, record }: PreparedFor): boolean {
    return (
      !this.closed && !client.closed && client.lease === record && !record.lease.signal.aborted
    );
  }

  /** Clears the prepare-ahead marks of a connection that closed: its backends are plain idle. */
  forgetPrepared(client: ClientConnection): void {
    for (const backend of this.idle) {
      if (backend.preparedFor?.client === client) backend.preparedFor = undefined;
    }
  }

  private borrowRaw(orgId: string, principal: string, signal: AbortSignal): Promise<Backend> {
    if (this.closed) return Promise.reject(new Error("The isolated PostgreSQL pool is closed"));
    signal.throwIfAborted();
    // a backend prepared ahead for another connection is taken last: it runs its prelude again
    let at = this.idle.length - 1;
    while (at > 0 && this.idle[at]?.preparedFor) at--;
    const ready = at >= 0 ? this.idle.splice(at, 1)[0] : undefined;
    if (ready) {
      clearTimeout(ready.idleTimer);
      ready.preparedFor = undefined;
      ready.mode = "prelude";
      return Promise.resolve(ready);
    }
    if (this.budget.acquire(this)) {
      this.creating++;
      return this.create(signal).finally(() => {
        this.creating--;
        this.slotFreed();
      });
    }
    if (
      this.waiters.size >= MAX_WAITERS ||
      this.waiters.count(orgId) >= MAX_ORG_WAITERS ||
      this.waiters.count(orgId, principal) >= MAX_PRINCIPAL_WAITERS
    ) {
      return Promise.reject(new PgPoolBusyError());
    }
    return new Promise<Backend>((resolve, reject) => {
      let done = false;
      const waiter: PgWaiter = {
        orgId,
        principal,
        resolve: (backend) => {
          if (done) return false;
          done = true;
          signal.removeEventListener("abort", abort);
          resolve(backend);
          return true;
        },
        reject: (error) => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      };
      const abort = () => {
        this.waiters.remove(waiter);
        waiter.reject(
          signal.reason instanceof Error ? signal.reason : new Error("Borrow cancelled"),
        );
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** The next waiting borrow gets a new backend in a slot the budget freed. */
  serveWaiter(): void {
    const waiter = this.waiters.shift();
    if (!waiter) return;
    this.creating++;
    this.create(new AbortController().signal)
      .then(
        (backend) => {
          if (!waiter.resolve(backend)) this.release(backend);
        },
        (error: unknown) =>
          waiter.reject(error instanceof Error ? error : new Error("Backend login failed")),
      )
      .finally(() => {
        this.creating--;
        this.slotFreed();
      });
  }

  /** Closes one idle backend for a newer pool of the login; false when none is idle. */
  closeIdle(): boolean {
    const backend = this.idle.shift();
    if (!backend) return false;
    this.destroy(backend, true);
    return true;
  }

  private async create(signal: AbortSignal): Promise<Backend> {
    const login = await this.login(signal);
    if (this.closed) {
      login.socket.destroy();
      throw new Error("The isolated PostgreSQL pool is closed");
    }
    if (!this.parameters) {
      const parameters: Buffer[] = [];
      const reader = new MessageReader(MAX_MESSAGE);
      reader.push(login.startup);
      for (let next = reader.next(); next; next = reader.next()) {
        if (next.type === 83) parameters.push(next.raw);
        if (next.type === Z) break;
      }
      this.parameters = Buffer.concat(parameters);
    }
    const backend = new Backend(login.socket, login.backendKey, this);
    this.backends.add(backend);
    backend.mode = "prelude";
    // bytes after the startup's ReadyForQuery (none expected) go to the backend's reader
    const reader = new MessageReader(MAX_MESSAGE);
    reader.push(login.startup);
    for (let next = reader.next(); next; next = reader.next()) if (next.type === Z) break;
    backend.feed(reader.rest());
    return backend;
  }

  /** The upstream login with the credential's recovery, as the per-lane gate did. */
  private async login(signal: AbortSignal): Promise<UpstreamLogin & { kind: "ready" }> {
    const { options } = this;
    const attempt = async (secret: PgUpstreamSecret, probe?: AbortSignal) => {
      try {
        return await loginUpstream(
          options.upstream,
          options.login,
          options.database,
          secret,
          probe ?? signal,
        );
      } catch (error) {
        if (!(error instanceof PgUpstreamAuthError)) throw error;
        options.onRefusal?.(error.reason);
        return { kind: "gate" as const, error };
      }
    };
    const first = options.credential.current();
    let result: Awaited<ReturnType<typeof attempt>>;
    try {
      result = await attempt(first);
    } catch (error) {
      // a failure that is no refusal (connection, timeout, server error): reported, never silent
      if (!signal.aborted) options.onRefusal?.("upstream_failed");
      throw error;
    }
    if (
      (result.kind === "refused" && result.code === INVALID_PASSWORD) ||
      (result.kind === "gate" && result.error.credential)
    ) {
      const fresh = await options.credential.recover(first, async (candidate, probe) => {
        const tried = await attempt(candidate, probe);
        if (tried.kind === "ready") {
          // the probe's session ends before the real login starts: both stay in this create's
          // budget slot, so a rotation needs no connection headroom
          await endSession(tried.socket);
          return true;
        }
        if (tried.kind === "refused" && tried.code === INVALID_PASSWORD) return false;
        if (tried.kind === "gate" && tried.error.credential) return false;
        throw new Error("PostgreSQL refused the upstream login");
      });
      if (fresh) result = await attempt(fresh);
    }
    if (result.kind !== "ready")
      throw new Error("The isolated PostgreSQL backend could not log in");
    return result;
  }

  /**
   * `DISCARD ALL` and the session's org scope and search path, before the borrower's first message:
   * one simple query whose answer the client never sees.
   */
  private prelude(
    backend: Backend,
    orgId: string,
    /** The borrow's; none for a prepare-ahead, which only its time limit ends. */
    signal: AbortSignal | undefined,
    stamps?: { writtenAt: number; answeredAt: number },
  ): Promise<void> {
    if (orgId.includes("\0")) return Promise.reject(new Error("An org scope cannot contain NUL"));
    const rls = this.options.rls === "enforce" ? "enforce" : "off";
    const searchPath = `"${this.options.schema.replaceAll('"', '""')}", public`;
    // Two pipelined simple queries, one round trip: DISCARD ALL refuses a multi-statement string
    // (an implicit transaction block).
    const scope =
      "SELECT " +
      `pg_catalog.set_config('capybara.org_id', ${pg.escapeLiteral(orgId)}, false), ` +
      "pg_catalog.set_config('capybara.scope', 'org', false), " +
      `pg_catalog.set_config('capybara.rls', '${rls}', false), ` +
      `pg_catalog.set_config('search_path', ${pg.escapeLiteral(searchPath)}, false)`;
    return new Promise<void>((resolve, reject) => {
      let failed = false;
      let ready = 0;
      const done = (error?: Error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        backend.onMessage = undefined;
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(
        () => done(new Error("The isolated PostgreSQL backend did not prepare in time")),
        PRELUDE_MS,
      );
      timer.unref();
      const abort = () => done(new Error("Borrow cancelled"));
      signal?.addEventListener("abort", abort, { once: true });
      backend.onMessage = (type, body) => {
        if (type === E) failed = true;
        if (type !== Z) return;
        if (failed || String.fromCharCode(body[0] ?? 0) !== "I") {
          done(new Error("The isolated PostgreSQL backend could not be prepared"));
        } else if (++ready === 2) {
          if (stamps) stamps.answeredAt = diagnosticClock();
          done();
        }
      };
      backend.write(
        Buffer.concat([
          message("Q", Buffer.from("DISCARD ALL\0", "utf8")),
          message("Q", Buffer.from(`${scope}\0`, "utf8")),
        ]),
      );
      if (stamps) stamps.writtenAt = diagnosticClock();
    });
  }

  /**
   * A backend whose borrower is done with it: to the next waiter (prepared by it), or idle. A
   * clean release by a connection still bound to a live lease, with no one waiting, prepares the
   * backend ahead for that connection: the full prelude runs now, and the connection's next borrow
   * takes it without one (#1519). True when it did.
   */
  release(backend: Backend, releasedBy?: ClientConnection): boolean {
    backend.client = undefined;
    backend.onMessage = undefined;
    backend.preparedFor = undefined;
    if (
      this.closed ||
      backend.mode === "closed" ||
      backend.status !== "I" ||
      backend.unsynced ||
      backend.outstanding > 0
    ) {
      this.destroy(backend);
      return false;
    }
    if (backend.cancelling) {
      // handed over only once PostgreSQL took the cancel (or destroyed when it did not confirm)
      backend.mode = "abandoned";
      void backend.cancelling.then(() => this.release(backend));
      return false;
    }
    if (this.handOver(backend)) return false;
    const record = releasedBy?.lease;
    if (releasedBy && record && this.preparable({ client: releasedBy, record })) {
      this.prepareAhead(backend, { client: releasedBy, record });
      return true;
    }
    this.toIdle(backend);
    return false;
  }

  /** To a newer revision's pool of the login, or to the next waiter; false when neither waits. */
  private handOver(backend: Backend): boolean {
    if (this.budget.newerWaiting(this)) {
      // a newer revision's multiplexer of the login waits: the slot goes to it
      this.destroy(backend, true);
      return true;
    }
    for (let waiter = this.waiters.shift(); waiter; waiter = this.waiters.shift()) {
      backend.mode = "prelude";
      if (waiter.resolve(backend)) return true;
    }
    return false;
  }

  private toIdle(backend: Backend, preparedFor?: PreparedFor): void {
    backend.mode = "idle";
    backend.preparedFor = preparedFor;
    this.idle.push(backend);
    backend.idleTimer = setTimeout(
      () => this.destroy(backend, true),
      this.options.limits().backendIdleMs,
    );
    backend.idleTimer.unref();
  }

  /**
   * Runs the full prelude for the connection's lease right after its borrow released the backend
   * (status `I`, nothing outstanding, no cancel), off the connection's path. Its next borrow
   * claims the backend; when the prelude answers, a claim of the same connection and lease, both
   * still live, gets it, otherwise it goes to a waiter or to idle, marked for the connection only
   * while that connection and its lease live. A failed prelude destroys the backend.
   */
  private prepareAhead(backend: Backend, owner: PreparedFor): void {
    backend.mode = "prelude";
    const ahead: AheadPrelude = { ...owner, claim: undefined };
    backend.ahead = ahead;
    const settle = (ok: boolean) => {
      if (backend.ahead !== ahead) {
        // destroyed meanwhile: the claim was answered then
        return;
      }
      backend.ahead = undefined;
      const claim = ahead.claim;
      ahead.claim = undefined;
      if (!ok || backend.mode === "closed" || this.closed) {
        this.destroy(backend);
        claim?.(undefined);
        return;
      }
      const live = this.preparable(owner);
      if (claim && live) {
        claim(backend);
        return;
      }
      claim?.(undefined);
      if (this.handOver(backend)) return;
      this.toIdle(backend, live ? owner : undefined);
    };
    // the prelude is the kernel's own, bounded by its time limit; the connection closing does not
    // cut it short (the backend would be lost), it only keeps the backend from being handed over
    this.prelude(backend, owner.record.lease.orgId, undefined).then(
      () => settle(true),
      () => settle(false),
    );
  }

  /**
   * A backend whose borrower left mid-transaction or mid-query: cancel what runs, roll back, and
   * return it once it is idle; destroyed if that takes longer than {@link cancelTimeoutMs}, if its
   * cancel is not confirmed, or if it holds an extended-protocol pipeline no Sync closed.
   */
  abandon(backend: Backend): void {
    if (backend.mode === "closed") return;
    backend.mode = "abandoned";
    backend.client = undefined;
    if (backend.unsynced) {
      this.destroy(backend);
      return;
    }
    const deadline = setTimeout(() => {
      if (backend.cancelling) this.destroyUnconfirmed(backend);
      else this.destroy(backend);
    }, cancelTimeoutMs(this.options.upstream));
    deadline.unref();
    let rolledBack = false;
    let awaitingCancel = false;
    const settle = () => {
      if (backend.mode === "closed") {
        clearTimeout(deadline);
        return;
      }
      if (backend.outstanding > 0 || awaitingCancel) return;
      if (backend.cancelling) {
        // the ROLLBACK and the next borrower are sent only after the cancel landed
        awaitingCancel = true;
        void backend.cancelling.then(() => {
          awaitingCancel = false;
          settle();
        });
        return;
      }
      if (backend.status !== "I" && !rolledBack) {
        rolledBack = true;
        backend.outstanding = 1;
        backend.write(message("Q", Buffer.from("ROLLBACK\0")));
        return;
      }
      clearTimeout(deadline);
      if (backend.status === "I") this.release(backend);
      else this.destroy(backend);
    };
    backend.onMessage = (type) => {
      if (type !== Z) return;
      backend.outstanding = Math.max(0, backend.outstanding - 1);
      settle();
    };
    if (backend.outstanding > 0) void this.cancel(backend);
    settle();
  }

  /**
   * Cancels what the backend runs now (a child's cancel request, a watchdog). Settles when
   * PostgreSQL took the request; a cancel it did not confirm in time destroys the backend.
   */
  cancel(backend: Backend): Promise<void> {
    if (backend.cancelling) return backend.cancelling;
    if (!backend.key || backend.outstanding === 0 || backend.mode === "closed") {
      return Promise.resolve();
    }
    const cancelling = cancelBackend(this.options.upstream, backend.key).then((confirmed) => {
      backend.cancelling = undefined;
      // a cancel still in flight could land on a later borrower's statement
      if (!confirmed) this.destroyUnconfirmed(backend);
    });
    backend.cancelling = cancelling;
    return cancelling;
  }

  /** Destroys a backend whose cancel PostgreSQL did not confirm in time, and counts it. */
  private destroyUnconfirmed(backend: Backend): void {
    if (backend.mode === "closed") return;
    this.options.onCancelUnconfirmed?.(this.options.upstream.kind);
    this.destroy(backend);
  }

  destroy(backend: Backend, graceful = false): void {
    if (backend.mode === "closed") return;
    const client = backend.client;
    backend.mode = "closed";
    backend.client = undefined;
    backend.onMessage = undefined;
    backend.preparedFor = undefined;
    const ahead = backend.ahead;
    backend.ahead = undefined;
    ahead?.claim?.(undefined);
    clearTimeout(backend.idleTimer);
    this.backends.delete(backend);
    const at = this.idle.indexOf(backend);
    if (at >= 0) this.idle.splice(at, 1);
    // the slot stays held until the session ended, so the login's limit holds on the server
    this.closing++;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(force);
      this.closing--;
      this.slotFreed();
    };
    let force: NodeJS.Timeout | undefined;
    backend.socket.once("close", end);
    if (graceful && !backend.socket.destroyed) {
      backend.socket.end(message("X", Buffer.alloc(0)));
      force = setTimeout(() => backend.socket.destroy(), CANCEL_MS);
      force.unref();
    } else {
      backend.socket.destroy();
    }
    if (backend.socket.closed) end();
    client?.backendLost();
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.drain()) {
      waiter.reject(new Error("The isolated PostgreSQL pool is closed"));
    }
    for (const backend of [...this.backends]) this.destroy(backend, true);
    this.slotFreed();
  }

  /** A slot this pool held is free: to a waiting borrow, or the budget's once this pool is gone. */
  private slotFreed(): void {
    if (this.closed && this.held() === 0) this.budgets.leave(this.key, this);
    else this.budget.freed();
  }
}

interface LeaseRecord {
  lease: PgLease;
  clients: Set<ClientConnection>;
}

/**
 * The unused tokens of one lane, by SHA-256 digest; each is accepted once. Tokens asked for and
 * tokens pre-issued with a request have separate caps: neither kind is refused for the other's.
 */
class LaneLeases {
  private readonly issued = new Map<
    Buffer,
    { expires: number; record: LeaseRecord; preissued: boolean; issuedAt?: number }
  >();
  private readonly records = new Map<PgLease, LeaseRecord>();

  issue(lease: PgLease, onEnd: (record: LeaseRecord) => void, preissued = false): string {
    if (lease.signal.aborted) throw new Error("The invocation has ended");
    this.prune();
    let held = 0;
    for (const entry of this.issued.values()) if (entry.preissued === preissued) held++;
    if (held >= (preissued ? MAX_PREISSUED_TOKENS : MAX_TOKENS)) throw new PgLeaseLimitError();
    let record = this.records.get(lease);
    if (!record) {
      const created: LeaseRecord = { lease, clients: new Set() };
      record = created;
      this.records.set(lease, created);
      lease.signal.addEventListener(
        "abort",
        () => {
          this.records.delete(lease);
          for (const [digest, entry] of this.issued) {
            if (entry.record === created) this.issued.delete(digest);
          }
          onEnd(created);
        },
        { once: true },
      );
    }
    const token = randomBytes(TOKEN_BYTES).toString("base64url");
    this.issued.set(createHash("sha256").update(token).digest(), {
      expires: performance.now() + TOKEN_TTL_MS,
      record,
      preissued,
      // diagnostics only (#1519): when the token was issued (asked for, or with the request)
      ...(isolationPgConnectDiagnostics.hasSubscribers && { issuedAt: diagnosticClock() }),
    });
    return token;
  }

  /**
   * The live lease of a presented token, spent in constant time, with when it was issued (when
   * traced); undefined when none.
   */
  consume(presented: Buffer): { record: LeaseRecord; issuedAt?: number | undefined } | undefined {
    this.prune();
    const digest = createHash("sha256").update(presented).digest();
    let found: Buffer | undefined;
    for (const candidate of this.issued.keys()) {
      if (timingSafeEqual(candidate, digest)) found = candidate;
    }
    if (!found) return undefined;
    const entry = this.issued.get(found);
    this.issued.delete(found);
    return entry && !entry.record.lease.signal.aborted
      ? { record: entry.record, issuedAt: entry.issuedAt }
      : undefined;
  }

  clear(): void {
    this.issued.clear();
    this.records.clear();
  }

  private prune(): void {
    const now = performance.now();
    for (const [digest, entry] of this.issued) if (entry.expires <= now) this.issued.delete(digest);
  }
}

/** A message the client sent: framed, refused or relayed in order. */
interface Frame {
  type: number;
  body: Buffer;
  raw: Buffer;
}

/** One client connection of a lane, from its startup to its close. */
type PauseReason = "pending" | "backend" | "budget";

/**
 * A client timer the kernel freezes while it does not read the connection: a paused connection
 * cannot finish its message or batch, so the time limit counts only while it can. A frozen
 * connection's bytes are within the input budget, and its invocation's lease still ends it.
 */
class ReadingTimer {
  private timer: NodeJS.Timeout | undefined;
  private remaining: number | undefined;
  private started = 0;

  constructor(private readonly fire: () => void) {}

  get active(): boolean {
    return this.remaining !== undefined;
  }

  start(ms: number, frozen: boolean): void {
    this.clear();
    this.remaining = ms;
    if (!frozen) this.run();
  }

  freeze(): void {
    if (!this.timer || this.remaining === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remaining = Math.max(0, this.remaining - (performance.now() - this.started));
  }

  thaw(): void {
    if (this.remaining !== undefined && !this.timer) this.run();
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remaining = undefined;
  }

  private run(): void {
    this.started = performance.now();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.remaining = undefined;
      this.fire();
    }, this.remaining);
    this.timer.unref();
  }
}

class ClientConnection {
  readonly fakeKey = Buffer.concat([randomBytes(4), randomBytes(4)]);
  private record: LeaseRecord | undefined;
  private backend: Backend | undefined;
  private readonly reader = new MessageReader(MAX_MESSAGE);
  /** Extended-protocol messages held until Sync or Flush. */
  private batch: Frame[] = [];
  private batchBytes = 0;
  private batchRefusal: PgRefusal | undefined;
  /** From a batch's first message to its Sync or Flush. */
  private readonly batchTimer = new ReadingTimer(() =>
    this.fatal(
      clientError(
        "08P01",
        "The extended-protocol messages were not followed by Sync or Flush in time",
        "Send Sync after each statement's messages; the kernel closes connections that hold an unfinished batch.",
        "FATAL",
      ),
    ),
  );
  private processing: Promise<void> = Promise.resolve();
  /** Received messages not handled yet: {@link PENDING_BYTES}, {@link PENDING_FRAMES}. */
  private pendingBytes = 0;
  private pendingFrames = 0;
  /** Why the socket is paused: it resumes when no reason is left. */
  private readonly pauses = new Set<PauseReason>();
  /** The bytes last reported to the {@link BufferBudget}. */
  private reported = 0;
  closed = false;
  private readonly abort = new AbortController();
  /** From the first byte of a partial message: {@link ASSEMBLY_MS}. */
  private readonly assemblyTimer = new ReadingTimer(() =>
    this.fatal(
      clientError(
        "08P01",
        "The PostgreSQL message did not arrive whole in time",
        "Send each message without pauses; the kernel closes connections that leave a message unfinished.",
        "FATAL",
      ),
    ),
  );
  private transactionTimer: NodeJS.Timeout | undefined;
  /** The current borrow's trace, only while a diagnostics subscriber listens. */
  private borrowTrace: BorrowTrace | undefined;
  /**
   * Idle in a transaction: frozen with the other client timers while the kernel does not read the
   * connection (the backend it holds stays bounded by the unfrozen statement timer).
   */
  private readonly idleTimer = new ReadingTimer(() => this.timedOut("idle"));

  constructor(
    private readonly socket: Socket,
    private readonly lane: Lane,
    private readonly pool: BackendPool,
    private readonly options: PgMultiplexerOptions,
    private readonly budget: BufferBudget,
  ) {}

  get lease(): LeaseRecord | undefined {
    return this.record;
  }

  /** The startup, the lease token, then messages. */
  start(): void {
    // Diagnostics only (#1519): the handshake's stages, published once at ready, refusal or close.
    const trace: Omit<IsolatedPgConnectDiagnostic, "outcome"> | undefined =
      isolationPgConnectDiagnostics.hasSubscribers
        ? {
            lane: this.lane.id,
            callId: null,
            issuedAt: null,
            acceptedAt: diagnosticClock(),
            startupAt: null,
            authAt: null,
            readyAt: null,
          }
        : undefined;
    let traced = false;
    const publish = (outcome: IsolatedPgConnectDiagnostic["outcome"]) => {
      if (!trace || traced) return;
      traced = true;
      isolationPgConnectDiagnostics.publish({
        ...trace,
        outcome,
      } satisfies IsolatedPgConnectDiagnostic);
    };
    const auth = setTimeout(() => this.close(), AUTH_MS);
    auth.unref();
    const packet = Buffer.alloc(STARTUP_BYTES);
    let used = 0;
    let expected: number | undefined;
    const password = new MessageReader(MAX_PASSWORD_MESSAGE);
    const receivePassword = (bytes: Buffer) => {
      let next: ReturnType<MessageReader["next"]>;
      try {
        password.push(bytes);
        next = password.next();
      } catch {
        return this.close();
      }
      if (!next) return;
      this.socket.off("data", receivePassword);
      if (next.type !== 112 || password.rest().length !== 0) return this.close();
      const end = next.body.indexOf(0);
      const spent =
        end === next.body.length - 1
          ? this.lane.leases.consume(next.body.subarray(0, end))
          : undefined;
      const record = spent?.record;
      if (!record) {
        publish("refused");
        this.socket.end(
          clientError(
            "28000",
            "The isolated PostgreSQL lane refused the lease token",
            undefined,
            "FATAL",
          ),
        );
        return;
      }
      clearTimeout(auth);
      if (trace) {
        trace.authAt = diagnosticClock();
        trace.callId = record.lease.diagnosticCallId ?? null;
        trace.issuedAt = spent.issuedAt ?? null;
      }
      this.record = record;
      record.clients.add(this);
      void this.pool
        .serverParameters(this.abort.signal)
        .then((parameters) => {
          if (this.closed) return;
          const key = message("K", this.fakeKey);
          this.socket.write(
            Buffer.concat([authentication(AUTH_OK), parameters, key, readyForQuery("I")]),
          );
          if (trace) {
            trace.readyAt = diagnosticClock();
            publish("ready");
          }
          this.socket.on("data", (bytes: Buffer) => this.receive(bytes));
        })
        .catch(() => {
          this.fatal(
            clientError("08006", "The isolated PostgreSQL pool is unavailable", undefined, "FATAL"),
          );
        });
    };
    const receive = (bytes: Buffer) => {
      if (used + bytes.length > packet.length) return this.close();
      bytes.copy(packet, used);
      used += bytes.length;
      if (expected === undefined) {
        if (used < 8) return;
        expected = packet.readUInt32BE(0);
        if (expected < 8 || expected > packet.length) return this.close();
      }
      if (used < expected) return;
      this.socket.off("data", receive);
      if (trace) trace.startupAt = diagnosticClock();
      const startup = packet.subarray(0, expected);
      if (expected === 16 && startup.readUInt32BE(4) === CANCEL_REQUEST) {
        // a cancel request is not a connection: never traced as one
        traced = true;
        this.lane.cancel(startup.subarray(8, 16));
        return this.close();
      }
      if (used !== expected || !isStartup(startup, this.options.login, this.options.database)) {
        publish("refused");
        return this.close();
      }
      this.socket.on("data", receivePassword);
      this.socket.write(authentication(AUTH_CLEARTEXT));
    };
    this.socket.on("data", receive);
    this.socket.once("close", () => {
      publish("closed");
      this.close();
    });
    this.socket.on("error", () => this.close());
    this.socket.resume();
  }

  /** Client bytes this connection holds in the kernel. */
  buffered(): number {
    return this.reader.buffered + this.pendingBytes + this.batchBytes;
  }

  private receive(bytes: Buffer): void {
    let completed = 0;
    try {
      this.reader.push(bytes);
      for (let next = this.reader.next(); next; next = this.reader.next()) {
        const frame = next;
        completed++;
        this.pendingBytes += frame.raw.length;
        this.pendingFrames++;
        this.processing = this.processing.then(async () => {
          try {
            await this.handle(frame);
          } catch {
            this.close();
          } finally {
            this.handled(frame);
          }
        });
      }
    } catch {
      this.fatal(
        clientError(
          "08P01",
          "The PostgreSQL message is malformed or larger than the isolated tier's 32 MiB limit",
          "Keep each statement and its parameters under 32 MiB.",
          "FATAL",
        ),
      );
      return;
    }
    // backpressure: a client that writes faster than its messages are handled waits for them
    // (a partial message is not counted here: pausing on it would hold it unfinished; the lane
    // and multiplexer budget counts it, and leaves its largest one reading)
    if (this.pendingBytes > PENDING_BYTES || this.pendingFrames > PENDING_FRAMES) {
      this.pause("pending");
    }
    // the partial message now buffered started after the last completed one
    if (completed > 0 || this.reader.buffered === 0) {
      this.assemblyTimer.clear();
    }
    if (this.reader.buffered > 0 && !this.assemblyTimer.active) {
      this.assemblyTimer.start(
        Math.min(ASSEMBLY_MS, this.options.limits().idleInTransactionMs),
        this.pauses.size > 0,
      );
    }
    this.account();
  }

  private handled(frame: Frame): void {
    this.pendingBytes -= frame.raw.length;
    this.pendingFrames--;
    if (this.pendingBytes <= PENDING_BYTES / 2 && this.pendingFrames <= PENDING_FRAMES / 2) {
      this.resume("pending");
    }
    this.account();
  }

  /** Input this connection can complete and release: its partial message and its open batch. */
  releasable(): number {
    return this.reader.buffered + this.batchBytes;
  }

  pauseFor(reason: "budget"): void {
    this.pause(reason);
  }

  resumeFor(reason: "budget"): void {
    this.resume(reason);
  }

  /** Reports this connection's buffered bytes to the lane and multiplexer budget. */
  private account(): void {
    const now = this.closed ? 0 : this.buffered();
    const delta = now - this.reported;
    if (delta === 0) return;
    this.reported = now;
    this.budget.change(this, this.lane, delta);
  }

  /** The kernel stops reading: the message and batch time limits stop with it. */
  private pause(reason: PauseReason): void {
    this.pauses.add(reason);
    this.socket.pause();
    this.assemblyTimer.freeze();
    this.batchTimer.freeze();
    this.idleTimer.freeze();
  }

  private resume(reason: PauseReason): void {
    if (!this.pauses.delete(reason) || this.pauses.size > 0 || this.closed) return;
    this.socket.resume();
    this.assemblyTimer.thaw();
    this.batchTimer.thaw();
    this.idleTimer.thaw();
  }

  private async handle(frame: Frame): Promise<void> {
    if (this.closed) return;
    this.idleTimer.clear();
    const { type, body, raw } = frame;
    const t = String.fromCharCode(type);
    if (t === "X") return this.close();
    const refusedType = REFUSED_TYPES.get(type);
    if (refusedType) return this.refuse(refusedType);
    if (!RELAYED.has(type)) return this.close();
    let refusal: PgRefusal | undefined;
    try {
      refusal = messageRefusal(type, body);
    } catch {
      return this.close();
    }
    if (t === "Q") {
      if (refusal) return this.refuse(refusal);
      if (!(await this.ensureBackend())) return;
      this.forward(raw, "query");
      return;
    }
    if (this.batch.length === 0) this.startBatchTimer();
    this.batch.push(frame);
    this.batchBytes += raw.length;
    this.batchRefusal ??= refusal;
    if (this.batch.length > MAX_BATCH_MESSAGES || this.batchBytes > MAX_BATCH_BYTES) {
      return this.fatal(
        clientError(
          "54000",
          `The extended-protocol messages before a Sync exceed the isolated tier's limit of ${MAX_BATCH_MESSAGES} messages or ${MAX_BATCH_BYTES / 1024 / 1024} MiB`,
          "Send Sync after each statement's messages (drivers do this unless pipelining).",
          "FATAL",
        ),
      );
    }
    if (t !== "S" && t !== "H") return;
    const batch = this.batch;
    const batchRefusal = this.batchRefusal;
    this.endBatch();
    if (batchRefusal) {
      // a refused pipeline is dropped up to its Sync, as the backend drops a failed one
      if (t === "S" || this.backend) return this.refuse(batchRefusal);
      return;
    }
    if (!(await this.ensureBackend())) return;
    this.forward(Buffer.concat(batch.map((f) => f.raw)), t === "S" ? "sync" : "flush");
  }

  /**
   * A batch must reach its Sync or Flush within the idle-in-transaction timeout, borrowed or not:
   * messages without one would otherwise stay in the kernel for the invocation's life.
   */
  private startBatchTimer(): void {
    this.batchTimer.start(this.options.limits().idleInTransactionMs, this.pauses.size > 0);
  }

  private endBatch(): void {
    this.batchTimer.clear();
    this.batch = [];
    this.batchBytes = 0;
    this.batchRefusal = undefined;
  }

  /**
   * A refused message: an ERROR and ReadyForQuery when the client holds no transaction; inside
   * one (a backend borrowed), a FATAL and the connection closes, the transaction rolled back.
   */
  private refuse(refusal: PgRefusal): void {
    if (this.backend) {
      this.fatal(refusalError(refusal, "FATAL"));
      return;
    }
    this.socket.write(Buffer.concat([refusalError(refusal), readyForQuery("I")]));
  }

  private async ensureBackend(): Promise<boolean> {
    if (this.backend) return true;
    const record = this.record;
    if (!record) return false;
    // Diagnostics only (#1519): the backend wait, the prelude and the execution of this borrow.
    const trace: BorrowTrace | undefined = isolationPgBorrowDiagnostics.hasSubscribers
      ? {
          lane: this.lane.id,
          callId: record.lease.diagnosticCallId ?? null,
          queuedAt: diagnosticClock(),
          assignedAt: null,
          preparedAt: null,
          roundTrips: 0,
          prepared: false,
          preparedAhead: false,
          logins: 0,
          busy: false,
        }
      : undefined;
    try {
      const backend = await this.pool.borrow(
        record.lease.orgId,
        this.abort.signal,
        record.lease.principal,
        trace,
        record.lease.diagnosticCallId,
        { client: this, record },
      );
      if (this.closed) {
        this.pool.release(backend);
        if (trace) publishBorrow(trace, "closed");
        return false;
      }
      this.borrowTrace = trace;
      backend.mode = "borrowed";
      backend.client = this;
      this.backend = backend;
      const { statementTimeoutMs } = this.options.limits();
      this.transactionTimer = setTimeout(() => this.timedOut("statement"), statementTimeoutMs);
      this.transactionTimer.unref();
      return true;
    } catch (error) {
      if (trace) {
        trace.busy = error instanceof PgPoolBusyError;
        publishBorrow(trace, this.closed ? "closed" : "refused");
      }
      if (this.closed) return false;
      // the batch that needed it is dropped; the client may retry
      this.socket.write(
        Buffer.concat([
          error instanceof PgPoolBusyError
            ? clientError(
                "53300",
                "Too many transactions of this extension wait for a PostgreSQL backend",
                "Retry with backoff and keep transactions short, or raise extensionHost.capacity.backendsPerLogin with the login's connection limit.",
              )
            : clientError(
                "53300",
                "The isolated PostgreSQL pool has no backend available",
                "Retry the statement.",
              ),
          readyForQuery("I"),
        ]),
      );
      return false;
    }
  }

  /** A simple query, or an extended-protocol batch ending in Sync or Flush, to the backend. */
  private forward(bytes: Buffer, kind: "query" | "sync" | "flush"): void {
    const backend = this.backend;
    if (!backend) return;
    if (kind !== "flush") backend.outstanding++;
    if (kind === "sync") backend.unsynced = false;
    else if (kind === "flush") backend.unsynced = true;
    if (!backend.write(bytes)) {
      this.pause("backend");
      backend.socket.once("drain", () => this.resume("backend"));
    }
  }

  /** A backend message for this client. */
  fromBackend(_type: number, raw: Buffer): void {
    if (this.closed) return;
    const backend = this.backend;
    if (!this.socket.write(raw) && backend) {
      backend.socket.pause();
      this.socket.once("drain", () => backend.socket.resume());
    }
  }

  /** A ReadyForQuery: the borrow ends when the backend is idle with nothing outstanding. */
  backendReady(backend: Backend): void {
    if (this.borrowTrace) this.borrowTrace.roundTrips += 1;
    if (backend.outstanding > 0) return;
    if (backend.status === "I") {
      // Diagnostics only (#1519): the release is the borrow's own work too.
      const callId = this.record?.lease.diagnosticCallId;
      const releasing = stageStamp(callId);
      const trace = this.borrowTrace;
      this.endBorrow("released", () => {
        if (this.pool.release(backend, this) && trace) trace.preparedAhead = true;
      });
      publishStage(callId, "multiplexer-borrow", releasing);
      return;
    }
    this.idleTimer.start(this.options.limits().idleInTransactionMs, this.pauses.size > 0);
  }

  /** Ends the borrow; `release` returns the backend before its trace is published. */
  private endBorrow(outcome: "released" | "lost" | "closed", release?: () => void): void {
    clearTimeout(this.transactionTimer);
    this.idleTimer.clear();
    this.backend = undefined;
    release?.();
    const trace = this.borrowTrace;
    if (trace) {
      this.borrowTrace = undefined;
      publishBorrow(trace, outcome);
    }
  }

  private timedOut(kind: "statement" | "idle"): void {
    this.fatal(
      clientError(
        kind === "statement" ? "57014" : "25P03",
        kind === "statement"
          ? "The isolated transaction ran longer than the statement timeout"
          : "The isolated transaction stayed idle longer than the idle-in-transaction timeout",
        "Keep transactions short; the kernel cancels them on the login's timeouts.",
        "FATAL",
      ),
    );
  }

  /** The child's cancel request: only the backend this connection holds. */
  cancelBackend(): void {
    if (this.backend) void this.pool.cancel(this.backend);
  }

  /** The backend died under this client. */
  backendLost(): void {
    this.endBorrow("lost");
    this.fatal(
      clientError(
        "08006",
        "The isolated PostgreSQL backend closed",
        "Retry the transaction.",
        "FATAL",
      ),
    );
  }

  /** Sends a FATAL error, then closes. */
  fatal(error: Buffer): void {
    if (this.closed) return;
    this.socket.write(error);
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    const backend = this.backend;
    this.endBorrow("closed");
    this.endBatch();
    this.assemblyTimer.clear();
    this.record?.clients.delete(this);
    this.pool.forgetPrepared(this);
    this.lane.clients.delete(this);
    this.budget.forget(this);
    this.account();
    this.socket.end();
    this.socket.destroySoon?.();
    setTimeout(() => this.socket.destroy(), CANCEL_MS).unref();
    if (backend && backend.mode === "borrowed") this.pool.abandon(backend);
  }
}

/** One lane's socket, its leases and its client connections. */
class Lane {
  readonly leases = new LaneLeases();
  readonly clients = new Set<ClientConnection>();
  /** Client input its connections hold in the kernel ({@link BufferBudget}). */
  buffered = 0;
  over = false;
  leader: ClientConnection | undefined;
  private closing: Promise<void> | undefined;

  constructor(
    /** The lane's sandbox id: its traces' lane. */
    readonly id: string,
    readonly socket: string,
    private readonly server: Server,
  ) {}

  cancel(key: Buffer): void {
    for (const client of this.clients) {
      if (client.fakeKey.length === key.length && timingSafeEqual(client.fakeKey, key)) {
        client.cancelBackend();
        return;
      }
    }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.leases.clear();
      for (const client of [...this.clients]) client.close();
      await new Promise<void>((resolve) => {
        if (this.server.listening) this.server.close(() => resolve());
        else resolve();
      });
      await rm(this.socket, { force: true });
    })();
    return this.closing;
  }
}

/** Starts the multiplexer of one login on this replica. */
export async function startPgMultiplexer(options: PgMultiplexerOptions): Promise<PgMultiplexer> {
  const { upstream } = options;
  const port = upstream.port;
  if (
    options.signal?.aborted ||
    !isAbsolute(options.directory) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    (upstream.kind === "socket"
      ? !isAbsolute(upstream.path) ||
        Number(SOCKET_NAME.exec(basename(upstream.path))?.[1]) !== port
      : !upstream.host) ||
    !options.login ||
    !options.database ||
    !options.schema ||
    /\0/.test(options.login + options.database + options.schema) ||
    Buffer.byteLength(options.login) > 63 ||
    Buffer.byteLength(options.database) > 63 ||
    (upstream.kind === "socket" && !(await lstat(upstream.path)).isSocket())
  ) {
    throw new Error("invalid PostgreSQL multiplexer configuration");
  }
  const directory = await realpath(options.directory);
  const pool = new BackendPool(options);
  const lanes = new Set<Lane>();
  const buffers = new BufferBudget(
    lanes,
    options.bufferLimits ?? { lane: LANE_BUFFER_BYTES, multiplexer: MULTIPLEXER_BUFFER_BYTES },
  );
  let stopping: Promise<void> | undefined;
  const close = () => {
    stopping ??= (async () => {
      options.signal?.removeEventListener("abort", abort);
      await Promise.all([...lanes].map((lane) => lane.close()));
      pool.close();
    })();
    return stopping;
  };
  const abort = () => {
    void close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", abort, { once: true });

  const openLane = async (sandboxId: string): Promise<PgLaneSocket> => {
    if (stopping) throw new Error("The isolated PostgreSQL multiplexer is closed");
    const socket = join(directory, `.pg-${sandboxId || randomUUID()}.${port}`);
    let lane: Lane | undefined;
    const server = createServer({ pauseOnConnect: true }, (client) => {
      if (!lane || stopping || lane.clients.size >= MAX_LANE_CLIENTS) {
        client.destroy();
        return;
      }
      const connection = new ClientConnection(client, lane, pool, options, buffers);
      lane.clients.add(connection);
      connection.start();
    });
    server.maxConnections = MAX_LANE_CLIENTS;
    lane = new Lane(sandboxId, socket, server);
    try {
      server.listen(socket);
      await once(server, "listening");
      await chmod(socket, 0o666);
    } catch {
      await lane.close().catch(() => undefined);
      throw new Error("The isolated PostgreSQL lane socket could not be prepared");
    }
    server.on("error", () => void lane?.close().catch(() => undefined));
    lanes.add(lane);
    const owned = lane;
    const endLease = (record: LeaseRecord) => {
      for (const client of [...record.clients]) client.close();
    };
    return {
      socket,
      lease: (lease) => {
        if (stopping) throw new Error("The isolated PostgreSQL multiplexer is closed");
        return owned.leases.issue(lease, endLease);
      },
      preissue: (lease) => {
        if (stopping || lease.signal.aborted) return undefined;
        try {
          return owned.leases.issue(lease, endLease, true);
        } catch {
          return undefined;
        }
      },
      close: async () => {
        lanes.delete(owned);
        await owned.close();
      },
    };
  };

  return {
    openLane,
    stats: () => {
      let clients = 0;
      let bufferedBytes = 0;
      for (const lane of lanes) {
        clients += lane.clients.size;
        for (const client of lane.clients) bufferedBytes += client.buffered();
      }
      return { ...pool.stats(), clients, bufferedBytes };
    },
    close,
  };
}

/**
 * Test seam, the `path` benchmarks only (#1519 hardware-derived expectations): one borrow's own
 * work in the real backend pool, without its I/O. A pool of one idle backend whose socket answers
 * the prelude's two simple queries at once in process (CommandComplete and ReadyForQuery each);
 * `borrow` takes it, prepares it for the org and releases it back to idle. Never used by the host.
 */
export function pgBorrowBenchmark(): { borrow(orgId: string): Promise<void>; close(): void } {
  const ready = Buffer.concat([message("Z", Buffer.from("I"))]);
  const answer = Buffer.concat([
    message("C", Buffer.from("DISCARD ALL\0")),
    ready,
    message("C", Buffer.from("SELECT 1\0")),
    ready,
  ]);
  const socket = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      this.push(answer);
      done();
    },
  });
  const limits: PgMultiplexerLimits = {
    backendsPerLogin: 1,
    backendIdleMs: 60_000,
    statementTimeoutMs: 60_000,
    idleInTransactionMs: 60_000,
  };
  const pool = new BackendPool({
    directory: "/nonexistent",
    upstream: { kind: "socket", path: "/nonexistent/.s.PGSQL.5432", port: 5432 },
    login: "path_bench",
    database: "path_bench",
    schema: "plugin_path_bench",
    credential: {
      current: () => ({ revision: 0, password: "" }),
      recover: async () => undefined,
    },
    rls: "enforce",
    limits: () => limits,
    budgets: new PgLoginBudgets(),
  });
  const backend = new Backend(socket as unknown as Socket, undefined, pool);
  pool.backends.add(backend);
  pool.release(backend);
  const signal = new AbortController().signal;
  return {
    async borrow(orgId) {
      pool.release(await pool.borrow(orgId, signal, "service"));
    },
    close() {
      clearTimeout(backend.idleTimer);
      socket.destroy();
    },
  };
}
