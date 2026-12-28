import { randomBytes } from "node:crypto";
import {
  diagnosticClock,
  type IsolatedPgConnectDiagnostic,
  isolationPgBorrowDiagnostics,
  isolationPgConnectDiagnostics,
  publishStage,
  stageStamp,
} from "../diagnostics.js";
import type { PgRefusal } from "../pg-sql-guard.js";
import {
  AUTH_CLEARTEXT,
  AUTH_OK,
  authentication,
  CANCEL_MS,
  isStartup,
  MessageReader,
  message,
} from "../pg-upstream.js";
import type { Backend, BackendClient } from "./backend.js";
import type { BackendPool } from "./backend-pool.js";
import { type BufferBudget, ReadingTimer } from "./buffer-budget.js";
import type { Lane, LaneClient, LeaseRecord } from "./lane.js";
import {
  ASSEMBLY_MS,
  AUTH_MS,
  type BorrowTrace,
  CANCEL_REQUEST,
  type ClientStream,
  type Frame,
  MAX_BATCH_BYTES,
  MAX_BATCH_MESSAGES,
  MAX_PASSWORD_MESSAGE,
  type PauseReason,
  PENDING_BYTES,
  PENDING_FRAMES,
  type PgMultiplexerOptions,
  PgPoolBusyError,
  publishBorrow,
  STARTUP_BYTES,
} from "./types.js";
import {
  clientError,
  MAX_MESSAGE,
  messageRefusal,
  REFUSED_TYPES,
  RELAYED,
  readyForQuery,
  refusalError,
} from "./wire.js";

export class ClientConnection implements LaneClient, BackendClient {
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
    /** A lane socket's connection, or a stream a backend accepted for the lane (paused until start). */
    private readonly socket: ClientStream,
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
        }
      : undefined;
    try {
      const backend = await this.pool.borrow(
        record.lease.orgId,
        this.abort.signal,
        record.lease.principal,
        trace,
        record.lease.diagnosticCallId,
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
      if (trace) publishBorrow(trace, this.closed ? "closed" : "refused");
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
      this.endBorrow("released");
      this.pool.release(backend);
      publishStage(callId, "multiplexer-borrow", releasing);
      return;
    }
    this.idleTimer.start(this.options.limits().idleInTransactionMs, this.pauses.size > 0);
  }

  private endBorrow(outcome: "released" | "lost" | "closed"): void {
    clearTimeout(this.transactionTimer);
    this.idleTimer.clear();
    this.backend = undefined;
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
    this.lane.clients.delete(this);
    this.budget.forget(this);
    this.account();
    this.socket.end();
    this.socket.destroySoon?.();
    setTimeout(() => this.socket.destroy(), CANCEL_MS).unref();
    if (backend && backend.mode === "borrowed") this.pool.abandon(backend);
  }
}
