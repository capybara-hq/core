import { untilAborted } from "../../until-aborted.js";
import { CleanupFenceError, type CleanupReservation } from "../storage-cleanup-policy.js";
import type { ExchangeGuard } from "./reserved-multipart.js";

export interface CleanupSubscription {
  events: EventTarget;
  ready: Promise<void>;
  close(): Promise<void>;
}

function horizon(ms: number) {
  const now = performance.now(),
    wall = Date.now();
  return () => {
    const elapsed = performance.now() - now,
      real = Date.now() - wall;
    return elapsed < 0 || real < 0 ? 0 : ms - Math.max(elapsed, real);
  };
}

/** All revisions of one profile share the role's quota and its LISTEN connection. */
export class CleanupOwners {
  private readonly active = new Set<CleanupGuard>();
  private subscription: CleanupSubscription | undefined;
  private stopped = false;
  private clean = true;
  private stopping?: Promise<boolean>;
  constructor(
    private readonly signal: AbortSignal,
    private readonly fresh: () => void,
    private readonly limit: () => number,
    private readonly listen: () => CleanupSubscription,
  ) {
    signal.addEventListener(
      "abort",
      () => {
        void this.drain(0);
      },
      { once: true },
    );
  }
  get size() {
    return this.active.size;
  }
  assertFresh() {
    this.signal.throwIfAborted();
    this.fresh();
  }
  add(owner: CleanupGuard) {
    this.assertFresh();
    const available = Math.min(16, this.limit());
    if (this.stopped || !Number.isSafeInteger(available) || this.size >= available)
      throw new CleanupFenceError();
    if (!this.subscription) {
      const sub = this.listen();
      this.subscription = sub;
      sub.events.addEventListener(
        "lost",
        () => {
          if (this.subscription === sub) this.subscription = undefined;
          void sub.close().catch(() => {});
        },
        { once: true },
      );
    }
    this.active.add(owner);
    return this.subscription;
  }
  remove(owner: CleanupGuard, clean: boolean) {
    if (!clean) this.clean = false;
    this.active.delete(owner);
  }
  drain(ms: number) {
    this.stopped = true;
    if (ms <= 0 && this.size) {
      this.clean = false;
      for (const owner of this.active) owner.fail();
      void this.disconnect().catch(() => {});
    }
    this.stopping ??= this.stop(Math.max(0, ms));
    return this.stopping;
  }
  private async disconnect() {
    const sub = this.subscription;
    this.subscription = undefined;
    await sub?.close();
  }
  private async stop(ms: number) {
    const all = [...this.active];
    let timer: NodeJS.Timeout | undefined;
    try {
      const drained = Promise.all(all.map((o) => o.done))
        .then(async () => {
          await this.disconnect();
          return this.clean;
        })
        .catch(() => false);
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      });
      for (const o of all) o.shutdown(ms);
      const result = await Promise.race([drained, timeout]);
      if (!result) {
        for (const o of all) o.fail();
        void this.disconnect().catch(() => {});
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Synchronous local fences plus rolling, primary-only policy evidence. */
export class CleanupGuard implements ExchangeGuard {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  private readonly sub: CleanupSubscription;
  private readonly operation: () => number;
  private readonly ceiling: () => number;
  private stopRemaining?: () => number;
  private cleanup?: () => number;
  private proof: (() => number) | undefined;
  private periodic: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private revision = 0;
  private verified = -1;
  private started = false;
  private finished = false;
  private settling = false;
  private endSettlement: (() => void) | undefined;
  private complete!: () => void;
  readonly done = new Promise<void>((resolve) => {
    this.complete = resolve;
  });
  claimed = false;
  expired = false;
  get alias() {
    return this.reservation.alias;
  }
  constructor(
    private readonly owners: CleanupOwners,
    private readonly reservation: CleanupReservation,
    remaining: number,
    private readonly live: () => boolean,
    readonly event: ExchangeGuard["event"],
    private readonly onShutdown: () => void = () => {},
  ) {
    if (!Number.isFinite(remaining) || remaining <= 0) throw new CleanupFenceError();
    const ms = Math.min(60000, remaining);
    this.operation = horizon(ms);
    this.ceiling = horizon(ms + 5000);
    this.sub = owners.add(this);
    this.sub.events.addEventListener("lost", this.fail);
    this.sub.events.addEventListener("change", this.changed);
    this.arm();
  }
  private readonly changed = () => {
    this.revision++;
    if (this.cleanup) this.refresh();
  };
  readonly fail = () => {
    clearTimeout(this.timer);
    clearTimeout(this.periodic);
    this.controller.abort(new CleanupFenceError());
    this.endSettlement?.();
  };
  private left() {
    return Math.min(
      this.stopRemaining?.() ?? Infinity,
      this.cleanup ? Math.min(this.ceiling(), this.cleanup()) : this.operation(),
    );
  }
  private arm() {
    clearTimeout(this.timer);
    if (this.signal.aborted) return;
    const left = this.left();
    const ms = Math.min(left, this.proof?.() ?? Infinity);
    if (ms <= 0) {
      this.expired = left <= 0;
      this.fail();
      return;
    }
    this.timer = setTimeout(() => this.arm(), Math.ceil(ms));
  }
  private current() {
    this.signal.throwIfAborted();
    this.owners.assertFresh();
    if (this.left() <= 0 || (this.proof && this.proof() <= 0)) {
      this.expired = this.left() <= 0;
      this.fail();
      throw new CleanupFenceError();
    }
  }
  async start() {
    await untilAborted(this.sub.ready, this.signal);
    this.current();
    this.started = true;
  }
  cancel() {
    if (this.cleanup || this.finished) return;
    this.cleanup = horizon(5000);
    this.proof = horizon(100);
    this.arm();
    if (!this.started) this.fail();
    else this.refresh();
  }
  shutdown(ms: number) {
    this.stopRemaining = horizon(ms);
    this.onShutdown();
    this.arm();
  }
  private refresh() {
    if (this.settling || this.signal.aborted || this.checking) return;
    clearTimeout(this.periodic);
    const run = async () => {
      do {
        this.current();
        const version = this.revision;
        const fresh = horizon(100);
        await untilAborted(this.reservation.check(), this.signal);
        if (this.settling) return;
        this.current();
        if (fresh() <= 0) throw new CleanupFenceError();
        if (version !== this.revision) continue;
        this.verified = version;
        this.proof = fresh;
        this.arm();
        this.periodic = setTimeout(() => this.refresh(), Math.max(1, fresh() - 50));
        break;
      } while (!this.signal.aborted);
    };
    this.checking = run()
      .catch(() => {
        if (!this.settling) this.fail();
      })
      .finally(() => {
        this.checking = undefined;
        if (this.verified !== this.revision && !this.signal.aborted) this.refresh();
      });
  }
  async read() {
    this.current();
    while (this.cleanup && this.verified !== this.revision) {
      this.refresh();
      await this.checking;
      this.current();
    }
  }
  async before(method: "POST" | "DELETE", checkSocket: () => void = () => {}) {
    this.current();
    if (this.reservation.revalidate)
      await untilAborted(this.reservation.revalidate(method), this.signal);
    checkSocket();
    if (method === "POST") {
      this.ready(method);
      const version = this.revision;
      const fresh = horizon(100);
      await untilAborted(this.reservation.create(), this.signal);
      if (fresh() <= 0 || version !== this.revision) throw new CleanupFenceError();
      this.createFresh = fresh;
      this.createRevision = version;
    } else {
      await this.read();
      this.current();
      if (!this.cleanup || this.verified !== this.revision || this.claimed)
        throw new CleanupFenceError();
      checkSocket();
      this.claimRevision = this.revision;
      const fresh = horizon(100);
      await untilAborted(this.reservation.claim(), this.signal);
      this.claimed = true;
      if (fresh() <= 0 || this.claimRevision !== this.revision) throw new CleanupFenceError();
    }
    this.ready(method);
  }
  private createFresh?: () => number;
  private createRevision?: number;
  private claimRevision?: number;
  ready(method: "POST" | "DELETE") {
    this.current();
    if (!this.started) throw new CleanupFenceError();
    if (method === "POST") {
      if (
        this.cleanup ||
        !this.live() ||
        (this.createFresh && (this.createFresh() <= 0 || this.createRevision !== this.revision))
      )
        throw new CleanupFenceError();
    } else if (
      !this.cleanup ||
      !this.claimed ||
      this.claimRevision !== this.revision ||
      this.verified !== this.revision
    )
      throw new CleanupFenceError();
  }
  // After socket close no further proof can authorize I/O. Stop periodic reads
  // before deleting the attempt, but keep release within the same drain budget.
  async settle() {
    this.settling = true;
    clearTimeout(this.periodic);
    clearTimeout(this.timer);
    this.proof = undefined;
    const budget = horizon(Math.min(1000, this.left()));
    if (budget() <= 0) throw new CleanupFenceError();
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        this.endSettlement = () => reject(new CleanupFenceError());
        timer = setTimeout(this.endSettlement, Math.max(0, budget()));
      });
      await Promise.race([this.reservation.finish(), deadline]);
      // A delayed event loop can deliver the PG reply before an overdue timer.
      if (budget() <= 0 || this.left() <= 0) throw new CleanupFenceError();
    } finally {
      this.endSettlement = undefined;
      clearTimeout(timer);
    }
  }
  finish(clean: boolean) {
    if (this.finished) return;
    this.finished = true;
    this.sub.events.removeEventListener("lost", this.fail);
    this.sub.events.removeEventListener("change", this.changed);
    this.fail();
    this.owners.remove(this, clean);
    this.complete();
  }
}
