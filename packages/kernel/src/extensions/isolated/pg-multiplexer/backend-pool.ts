import pg from "pg";
import { diagnosticClock, publishStage, stageStamp } from "../diagnostics.js";
import {
  CANCEL_MS,
  cancelBackend,
  cancelTimeoutMs,
  INVALID_PASSWORD,
  loginUpstream,
  MessageReader,
  message,
  PgUpstreamAuthError,
  type PgUpstreamSecret,
  type UpstreamLogin,
  upstreamIdentity,
} from "../pg-upstream.js";
import { Backend, type BackendOwner } from "./backend.js";
import { PgBorrowQueue, type PgWaiter } from "./borrow-queue.js";
import {
  type BudgetedPool,
  type LoginBudget,
  type PgLoginBudgets,
  PROCESS_BUDGETS,
} from "./login-budget.js";
import {
  type BorrowTrace,
  MAX_ORG_WAITERS,
  MAX_PRINCIPAL_WAITERS,
  MAX_WAITERS,
  type PgMultiplexerOptions,
  PgPoolBusyError,
  PRELUDE_MS,
} from "./types.js";
import { E, endSession, MAX_MESSAGE, Z } from "./wire.js";

/** The backends of one login for one multiplexer on this replica. */
export class BackendPool implements BackendOwner, BudgetedPool {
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
    for (const b of this.backends) if (b.mode === "borrowed" || b.mode === "prelude") borrowed++;
    return {
      backends: this.backends.size,
      idle: this.idle.length,
      borrowed,
      waiting: this.waiters.size,
    };
  }

  /** The server parameters a client gets at startup (from a backend login, made if needed). */
  async serverParameters(signal: AbortSignal): Promise<Buffer> {
    if (this.parameters) return this.parameters;
    const backend = await this.borrowRaw("", "service", signal);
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
  ): Promise<Backend> {
    for (let attempt = 0; ; attempt++) {
      const backend = await this.borrowRaw(orgId, principal, signal);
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

  private borrowRaw(orgId: string, principal: string, signal: AbortSignal): Promise<Backend> {
    if (this.closed) return Promise.reject(new Error("The isolated PostgreSQL pool is closed"));
    signal.throwIfAborted();
    const ready = this.idle.pop();
    if (ready) {
      clearTimeout(ready.idleTimer);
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
    signal: AbortSignal,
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

  /** A backend whose borrower is done with it: to the next waiter (prepared by it), or idle. */
  release(backend: Backend): void {
    backend.client = undefined;
    backend.onMessage = undefined;
    if (
      this.closed ||
      backend.mode === "closed" ||
      backend.status !== "I" ||
      backend.unsynced ||
      backend.outstanding > 0
    ) {
      this.destroy(backend);
      return;
    }
    if (backend.cancelling) {
      // handed over only once PostgreSQL took the cancel (or destroyed when it did not confirm)
      backend.mode = "abandoned";
      void backend.cancelling.then(() => this.release(backend));
      return;
    }
    if (this.budget.newerWaiting(this)) {
      // a newer revision's multiplexer of the login waits: the slot goes to it
      this.destroy(backend, true);
      return;
    }
    for (let waiter = this.waiters.shift(); waiter; waiter = this.waiters.shift()) {
      backend.mode = "prelude";
      if (waiter.resolve(backend)) return;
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
