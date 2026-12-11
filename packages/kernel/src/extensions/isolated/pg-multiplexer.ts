import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, realpath, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import pg from "pg";
import { PG_REFUSALS, type PgRefusal, sqlRefusal } from "./pg-sql-guard.js";
import {
  AUTH_CLEARTEXT,
  AUTH_OK,
  authentication,
  CANCEL_MS,
  cancelBackend,
  GateAuthError,
  type GateCredentialSource,
  type GateRefusal,
  type GateSecret,
  INVALID_PASSWORD,
  isStartup,
  loginUpstream,
  MessageReader,
  message,
  SOCKET_NAME,
  type UpstreamLogin,
} from "./pg-upstream.js";

/**
 * The isolated tier's PostgreSQL multiplexer (plan task 3.1a, C3; isolation capacity spec,
 * "PostgreSQL"). One per replica and extension login, in the kernel process, in place of the
 * per-lane gates that each held their own backend sessions.
 *
 * - **Lane sockets.** Each org lane gets its own Unix socket (`.pg-<sandbox>.<port>` in the stage
 *   directory, bound into its container as before), so the multiplexer knows the lane of every
 *   client connection.
 * - **Leases.** A client connection authenticates with a single-use lease token, issued by the
 *   kernel for one live invocation on that lane and bound to its org and signal. The connection is
 *   bound to that invocation and closed when it ends; a token from another lane, a spent one, an
 *   expired one or one whose invocation ended is refused. There is no lane-lifetime lease.
 * - **Transaction pooling.** Each client transaction borrows a backend from the login's pool
 *   (`backendsPerLogin` per replica) and returns it when the backend is idle again
 *   (`ReadyForQuery` `I` with no Sync outstanding). Before the client's first message is forwarded,
 *   the kernel runs `DISCARD ALL` and sets the org scope (`capybara.org_id`, `capybara.scope`,
 *   `capybara.rls`) and the plugin's search path at session level, from the lease, in one round
 *   trip; if that fails, the backend is destroyed, never returned. So the scope of every
 *   transaction is the kernel's, and nothing a previous borrower left survives the borrow.
 * - **Refusals.** Named statements and portals, the function call protocol, COPY, and the session
 *   state `pg-sql-guard.ts` names are refused with an SQLSTATE and an actionable message.
 * - **Watchdogs.** A transaction held beyond the login's statement timeout, or idle in a
 *   transaction beyond its idle timeout, is cancelled from the kernel (the child's own signal plays
 *   no part); a backend that does not come back idle within a second is destroyed.
 * - **Cancel.** The child gets a fake backend key; a cancel request on its lane socket cancels only
 *   the backend its connection holds. The real key never leaves the kernel.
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
  upstreamSocket: string;
  login: string;
  database: string;
  /** The extension's own schema: first on every borrow's search path. */
  schema: string;
  credential: GateCredentialSource;
  /** `db.rls` as the org scope's `capybara.rls` carries it. */
  rls: "off" | "scoped" | "enforce";
  /** Read at each borrow and backend start. */
  limits: () => PgMultiplexerLimits;
  /** A refused upstream login, for the host's warning log (the reason only, never the secret). */
  onRefusal?: (reason: GateRefusal) => void;
  signal?: AbortSignal;
}

/** One invocation's database access: its org and its life. */
export interface PgLease {
  orgId: string;
  /** Aborts when the invocation ends: its connections close then. */
  signal: AbortSignal;
}

export interface PgLaneSocket {
  socket: string;
  /**
   * A single-use token for one connection of this lane, bound to `lease`, sent by the child as its
   * password. Not a database credential: only this lane's socket accepts it, once, within
   * {@link TOKEN_TTL_MS}, while the lease is live.
   */
  lease(lease: PgLease): string;
  close(): Promise<void>;
}

export interface PgMultiplexerStats {
  backends: number;
  idle: number;
  borrowed: number;
  waiting: number;
  clients: number;
}

export interface PgMultiplexer {
  openLane(sandboxId: string): Promise<PgLaneSocket>;
  /** Tests and diagnostics. */
  stats(): PgMultiplexerStats;
  close(): Promise<void>;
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
const MAX_TOKENS = 32;
const MAX_PASSWORD_MESSAGE = 4 + 128;
/** One frontend or backend message relayed through the multiplexer. */
const MAX_MESSAGE = 32 * 1024 * 1024;
/** Client connections one lane socket accepts at a time. */
const MAX_LANE_CLIENTS = 64;
/** A backend's borrow preparation (DISCARD ALL and the scope) must answer within this. */
const PRELUDE_MS = 2_000;
const CANCEL_REQUEST = 80877102;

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

/** One upstream session of the login. */
class Backend {
  mode: BackendMode = "idle";
  /** Sync and simple queries forwarded and not yet answered by ReadyForQuery. */
  outstanding = 0;
  status: "I" | "T" | "E" = "I";
  client: ClientConnection | undefined;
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

interface Waiter {
  resolve(backend: Backend): void;
  reject(error: Error): void;
}

/** The backends of one login on this replica. */
class BackendPool {
  readonly backends = new Set<Backend>();
  private readonly idle: Backend[] = [];
  private readonly waiters: Waiter[] = [];
  private creating = 0;
  private closed = false;
  /** ParameterStatus messages of the first backend login: every client gets them at startup. */
  private parameters: Buffer | undefined;

  constructor(private readonly options: PgMultiplexerOptions) {}

  stats() {
    let borrowed = 0;
    for (const b of this.backends) if (b.mode === "borrowed" || b.mode === "prelude") borrowed++;
    return {
      backends: this.backends.size,
      idle: this.idle.length,
      borrowed,
      waiting: this.waiters.length,
    };
  }

  /** The server parameters a client gets at startup (from a backend login, made if needed). */
  async serverParameters(signal: AbortSignal): Promise<Buffer> {
    if (this.parameters) return this.parameters;
    const backend = await this.borrowRaw(signal);
    this.release(backend);
    return this.parameters ?? Buffer.alloc(0);
  }

  /**
   * A backend prepared for `orgId`: `DISCARD ALL` and the org scope run before anything else, and a
   * backend whose preparation fails is destroyed, never returned.
   */
  async borrow(orgId: string, signal: AbortSignal): Promise<Backend> {
    for (let attempt = 0; ; attempt++) {
      const backend = await this.borrowRaw(signal);
      try {
        await this.prelude(backend, orgId, signal);
        return backend;
      } catch (error) {
        this.destroy(backend);
        if (attempt > 0 || signal.aborted) throw error;
      }
    }
  }

  private borrowRaw(signal: AbortSignal): Promise<Backend> {
    if (this.closed) return Promise.reject(new Error("The isolated PostgreSQL pool is closed"));
    signal.throwIfAborted();
    const ready = this.idle.pop();
    if (ready) {
      clearTimeout(ready.idleTimer);
      ready.mode = "prelude";
      return Promise.resolve(ready);
    }
    if (this.backends.size + this.creating < this.options.limits().backendsPerLogin) {
      this.creating++;
      return this.create(signal).finally(() => {
        this.creating--;
      });
    }
    return new Promise<Backend>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: (backend) => {
          signal.removeEventListener("abort", abort);
          resolve(backend);
        },
        reject: (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      };
      const abort = () => {
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error("Borrow cancelled"));
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiters.push(waiter);
    });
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
    const attempt = async (secret: GateSecret, probe?: AbortSignal) => {
      try {
        return await loginUpstream(
          options.upstreamSocket,
          options.login,
          options.database,
          secret,
          probe ?? signal,
        );
      } catch (error) {
        if (!(error instanceof GateAuthError)) throw error;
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
          tried.socket.end(message("X", Buffer.alloc(0)));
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
  private prelude(backend: Backend, orgId: string, signal: AbortSignal): Promise<void> {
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
        signal.removeEventListener("abort", abort);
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
      signal.addEventListener("abort", abort, { once: true });
      backend.onMessage = (type, body) => {
        if (type === E) failed = true;
        if (type !== Z) return;
        if (failed || String.fromCharCode(body[0] ?? 0) !== "I") {
          done(new Error("The isolated PostgreSQL backend could not be prepared"));
        } else if (++ready === 2) done();
      };
      backend.write(
        Buffer.concat([
          message("Q", Buffer.from("DISCARD ALL\0", "utf8")),
          message("Q", Buffer.from(`${scope}\0`, "utf8")),
        ]),
      );
    });
  }

  /** A backend whose borrower is done with it: to the next waiter (prepared by it), or idle. */
  release(backend: Backend): void {
    backend.client = undefined;
    backend.onMessage = undefined;
    if (this.closed || backend.mode === "closed" || backend.status !== "I") {
      this.destroy(backend);
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      backend.mode = "prelude";
      waiter.resolve(backend);
      return;
    }
    backend.mode = "idle";
    this.idle.push(backend);
    backend.idleTimer = setTimeout(
      () => this.destroy(backend, true),
      this.options.limits().backendIdleMs,
    );
    backend.idleTimer.unref();
  }

  /**
   * A backend whose borrower left mid-transaction or mid-query: cancel what runs, roll back, and
   * return it once it is idle; destroyed if that takes longer than {@link CANCEL_MS}.
   */
  abandon(backend: Backend): void {
    if (backend.mode === "closed") return;
    backend.mode = "abandoned";
    backend.client = undefined;
    const deadline = setTimeout(() => this.destroy(backend), CANCEL_MS);
    deadline.unref();
    let rolledBack = false;
    const settle = () => {
      if (backend.outstanding > 0) return;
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
    if (backend.outstanding > 0 && backend.key) {
      void cancelBackend(this.options.upstreamSocket, backend.key);
    }
    settle();
  }

  /** Cancels what the backend runs now (a child's cancel request, a watchdog). */
  cancel(backend: Backend): void {
    if (backend.key && backend.outstanding > 0) {
      void cancelBackend(this.options.upstreamSocket, backend.key);
    }
  }

  destroy(backend: Backend, graceful = false): void {
    if (backend.mode === "closed") return;
    const client = backend.client;
    backend.mode = "closed";
    backend.client = undefined;
    backend.onMessage = undefined;
    clearTimeout(backend.idleTimer);
    this.backends.delete(backend);
    const at = this.idle.indexOf(backend);
    if (at >= 0) this.idle.splice(at, 1);
    if (graceful) backend.socket.end(message("X", Buffer.alloc(0)));
    else backend.socket.destroy();
    client?.backendLost();
    // a slot is free: the first waiter gets a fresh backend
    const waiter = this.waiters.shift();
    if (waiter && !this.closed) {
      this.creating++;
      const create = new AbortController();
      this.create(create.signal)
        .then(waiter.resolve, waiter.reject)
        .finally(() => {
          this.creating--;
        });
    }
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error("The isolated PostgreSQL pool is closed"));
    }
    for (const backend of [...this.backends]) this.destroy(backend, true);
  }
}

interface LeaseRecord {
  lease: PgLease;
  clients: Set<ClientConnection>;
}

/** The unused tokens of one lane, by SHA-256 digest; each is accepted once. */
class LaneLeases {
  private readonly issued = new Map<Buffer, { expires: number; record: LeaseRecord }>();
  private readonly records = new Map<PgLease, LeaseRecord>();

  issue(lease: PgLease, onEnd: (record: LeaseRecord) => void): string {
    if (lease.signal.aborted) throw new Error("The invocation has ended");
    this.prune();
    if (this.issued.size >= MAX_TOKENS) throw new PgLeaseLimitError();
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
    });
    return token;
  }

  /** The live lease of a presented token, spent in constant time; undefined when none. */
  consume(presented: Buffer): LeaseRecord | undefined {
    this.prune();
    const digest = createHash("sha256").update(presented).digest();
    let found: Buffer | undefined;
    for (const candidate of this.issued.keys()) {
      if (timingSafeEqual(candidate, digest)) found = candidate;
    }
    if (!found) return undefined;
    const entry = this.issued.get(found);
    this.issued.delete(found);
    return entry && !entry.record.lease.signal.aborted ? entry.record : undefined;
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
class ClientConnection {
  readonly fakeKey = Buffer.concat([randomBytes(4), randomBytes(4)]);
  private record: LeaseRecord | undefined;
  private backend: Backend | undefined;
  private readonly reader = new MessageReader(MAX_MESSAGE);
  /** Extended-protocol messages held until Sync or Flush. */
  private batch: Frame[] = [];
  private batchRefusal: PgRefusal | undefined;
  private processing: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly abort = new AbortController();
  private transactionTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly socket: Socket,
    private readonly lane: Lane,
    private readonly pool: BackendPool,
    private readonly options: PgMultiplexerOptions,
  ) {}

  get lease(): LeaseRecord | undefined {
    return this.record;
  }

  /** The startup, the lease token, then messages. */
  start(): void {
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
      const record =
        end === next.body.length - 1
          ? this.lane.leases.consume(next.body.subarray(0, end))
          : undefined;
      if (!record) {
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
      const startup = packet.subarray(0, expected);
      if (expected === 16 && startup.readUInt32BE(4) === CANCEL_REQUEST) {
        this.lane.cancel(startup.subarray(8, 16));
        return this.close();
      }
      if (used !== expected || !isStartup(startup, this.options.login, this.options.database)) {
        return this.close();
      }
      this.socket.on("data", receivePassword);
      this.socket.write(authentication(AUTH_CLEARTEXT));
    };
    this.socket.on("data", receive);
    this.socket.once("close", () => this.close());
    this.socket.on("error", () => this.close());
    this.socket.resume();
  }

  private receive(bytes: Buffer): void {
    try {
      this.reader.push(bytes);
      for (let next = this.reader.next(); next; next = this.reader.next()) {
        const frame = next;
        this.processing = this.processing.then(() => this.handle(frame));
      }
    } catch {
      this.close();
    }
  }

  private async handle(frame: Frame): Promise<void> {
    if (this.closed) return;
    clearTimeout(this.idleTimer);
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
      this.forward(raw, true);
      return;
    }
    this.batch.push(frame);
    this.batchRefusal ??= refusal;
    if (t !== "S" && t !== "H") return;
    const batch = this.batch;
    const batchRefusal = this.batchRefusal;
    this.batch = [];
    this.batchRefusal = undefined;
    if (batchRefusal) {
      // a refused pipeline is dropped up to its Sync, as the backend drops a failed one
      if (t === "S" || this.backend) return this.refuse(batchRefusal);
      return;
    }
    if (!(await this.ensureBackend())) return;
    this.forward(Buffer.concat(batch.map((f) => f.raw)), t === "S");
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
    try {
      const backend = await this.pool.borrow(record.lease.orgId, this.abort.signal);
      if (this.closed) {
        this.pool.release(backend);
        return false;
      }
      backend.mode = "borrowed";
      backend.client = this;
      this.backend = backend;
      const { statementTimeoutMs } = this.options.limits();
      this.transactionTimer = setTimeout(() => this.timedOut("statement"), statementTimeoutMs);
      this.transactionTimer.unref();
      return true;
    } catch {
      if (this.closed) return false;
      // the batch that needed it is dropped; the client may retry
      this.socket.write(
        Buffer.concat([
          clientError(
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

  private forward(bytes: Buffer, answered: boolean): void {
    const backend = this.backend;
    if (!backend) return;
    if (answered) backend.outstanding++;
    if (!backend.write(bytes)) {
      this.socket.pause();
      backend.socket.once("drain", () => this.socket.resume());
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
    if (backend.outstanding > 0) return;
    if (backend.status === "I") {
      this.endBorrow();
      this.pool.release(backend);
      return;
    }
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => this.timedOut("idle"),
      this.options.limits().idleInTransactionMs,
    );
    this.idleTimer.unref();
  }

  private endBorrow(): void {
    clearTimeout(this.transactionTimer);
    clearTimeout(this.idleTimer);
    this.backend = undefined;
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
    if (this.backend) this.pool.cancel(this.backend);
  }

  /** The backend died under this client. */
  backendLost(): void {
    this.endBorrow();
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
    this.endBorrow();
    this.record?.clients.delete(this);
    this.lane.clients.delete(this);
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
  private closing: Promise<void> | undefined;

  constructor(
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
  const name = basename(options.upstreamSocket);
  const port = Number(SOCKET_NAME.exec(name)?.[1]);
  if (
    options.signal?.aborted ||
    !isAbsolute(options.directory) ||
    !isAbsolute(options.upstreamSocket) ||
    !Number.isInteger(port) ||
    port > 65535 ||
    !options.login ||
    !options.database ||
    !options.schema ||
    /\0/.test(options.login + options.database + options.schema) ||
    Buffer.byteLength(options.login) > 63 ||
    Buffer.byteLength(options.database) > 63 ||
    !(await lstat(options.upstreamSocket)).isSocket()
  ) {
    throw new Error("invalid PostgreSQL multiplexer configuration");
  }
  const directory = await realpath(options.directory);
  const pool = new BackendPool(options);
  const lanes = new Set<Lane>();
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
      const connection = new ClientConnection(client, lane, pool, options);
      lane.clients.add(connection);
      connection.start();
    });
    server.maxConnections = MAX_LANE_CLIENTS;
    lane = new Lane(socket, server);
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
    return {
      socket,
      lease: (lease) => {
        if (stopping) throw new Error("The isolated PostgreSQL multiplexer is closed");
        return owned.leases.issue(lease, (record) => {
          for (const client of [...record.clients]) client.close();
        });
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
      for (const lane of lanes) clients += lane.clients.size;
      return { ...pool.stats(), clients };
    },
    close,
  };
}
