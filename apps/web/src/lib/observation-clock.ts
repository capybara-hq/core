/** Display-only evidence. A stopped process is a separate, kernel-confirmed signal. */
interface Review {
  localStartReview?: { remainingMs: number } | undefined;
}
export type ReviewSubject = Review & ({ id: string } | { key: string });
export interface ObservationRow extends Review {
  localSendWaits?: readonly { messageId: string; remainingMs: number }[];
  id: string;
  localProcess?: { state: string; remainingMs?: number };
  localTurn?: { state: string; remainingMs?: number };
}
type Activity = { state: "running" | "idle" };
export type ReviewGroup = Review & { key: string; conversations: readonly ObservationRow[] };
type Rows = Review & { key?: string; conversations: readonly ObservationRow[] };
type Page = Rows | { groups: readonly Rows[] };
type Time = { wall: number; mono: number };
type Stamp = { id: string; activity?: Activity; start: Time; lifetime: number };
type Snapshot = ReadonlyMap<object, Stamp>;

const MAX_REVIEW = 600_000;
function reviewKey(subject: ReviewSubject) {
  return "key" in subject ? `group/${subject.key}` : `row/${subject.id}`;
}
export function reviewing(snapshot: Snapshot | undefined, subject: ReviewSubject): boolean {
  const sample = subject.localStartReview;
  if (!sample) return false;
  const stamp = snapshot?.get(sample);
  return (
    stamp?.id === reviewKey(subject) && !stamp.activity && stamp.lifetime === sample.remainingMs
  );
}
const MAX_LIFETIME = 25_000;
const MIN_REFRESH_GAP = 5_000;

function now(): Time {
  return { wall: Date.now(), mono: performance.now() };
}

function elapsed(from: Time, to: Time) {
  const wall = to.wall - from.wall;
  const mono = to.mono - from.mono;
  if (wall < 0 || mono < 0 || Math.abs(wall - mono) > 100) return NaN;
  return Math.max(wall, mono);
}

function pageGroups(page: Page): readonly Rows[] {
  return "groups" in page ? page.groups : [page];
}

function foreground() {
  return (
    typeof document !== "undefined" && document.visibilityState === "visible" && navigator.onLine
  );
}

/**
 * Use as defineQuery.keep for observed groups and their continuations.
 * Deep sharing could replace a new sample with an identical, already expired object.
 */
export function keepObservationPage(_old: unknown, next: unknown) {
  return next;
}

/** Bind evidence to its conversation, even if an optimistic edit copies the row. */
export function activityOf(snapshot: Snapshot, row: ObservationRow): Activity | undefined {
  const sample = row.localProcess ?? row.localTurn;
  if (!sample) return;
  const stamp = snapshot.get(sample);
  if (
    stamp?.id === row.id &&
    stamp.activity?.state === sample.state &&
    stamp.lifetime === sample.remainingMs
  )
    return stamp.activity;
}

/**
 * One clock per mounted account/org/filter view. Never serialize it or stamp cached,
 * prefetched or hydrated results. Wrap only a client queryFn's actual network read.
 * Call invalidate synchronously on the first page's query-cache invalidate action.
 * Foreground and reconnect rereads stay with the shell's ordinary invalidation path.
 */
export class ObservationClock {
  private epoch = 0;
  private first = 0;
  private stamps = new WeakMap<object, Stamp>();
  private readonly seen = new WeakSet<object>();
  private visible: Snapshot = new Map();
  private readonly listeners = new Set<() => void>();
  private rows: readonly ObservationRow[] = [];
  private reviews: readonly ReviewSubject[] = [];

  private refresh: (() => Promise<unknown>) | undefined;
  private timer: number | undefined;
  private due = false;
  private inFlight = false;
  private lastRead: Time | undefined;
  private detached = false;
  private offline = false;
  private suspended = false;
  private shown = true;
  private renewing = false;
  private renewal: object | undefined;
  private handoff: WeakSet<object> | undefined;

  /** Has this view started a first read during the current foreground session? */
  get started() {
    return this.first > 0;
  }

  canHoldRenewal(page: object) {
    return this.isRenewal(page) || this.handoff?.has(page) === true;
  }

  isRenewal(page: object) {
    return this.renewal === page;
  }

  async read<T extends Page>(
    load: () => Promise<T>,
    signal?: AbortSignal,
    kind: "first" | "receipt" | "more" = "first",
  ): Promise<T> {
    const epoch = this.epoch;
    if (!this.active()) return load();
    const continuation = kind === "more";
    if (!continuation) this.first++;
    const first = this.first;
    const renewal = this.renewing && !continuation;
    const start = now();
    const page = await load();
    if (!this.active() || epoch !== this.epoch || first !== this.first || signal?.aborted)
      return page;
    const duration = elapsed(start, now());
    // A first page replaces every overflow cursor. Retire prior evidence even if
    // the fresh answer has no marks, and reject any old continuation in flight.
    if (!Number.isFinite(duration)) {
      this.invalidate();
      return page;
    }
    if (!continuation) this.retire(kind === "receipt");
    if (renewal && this.shown) this.renewal = page;
    for (const group of pageGroups(page)) {
      if (group.key !== undefined) this.recordReview({ ...group, key: group.key }, start, duration);
      for (const row of group.conversations) {
        this.record(row, start, duration);
        this.recordReview(row, start, duration);
        for (const wait of row.localSendWaits ?? []) {
          this.recordDeadline(wait, `send/${row.id}/${wait.messageId}`, start, duration);
        }
      }
    }
    return page;
  }

  private recordReview(subject: ReviewSubject, start: Time, duration: number) {
    const sample = subject.localStartReview;
    if (sample) this.recordDeadline(sample, reviewKey(subject), start, duration);
  }

  private recordDeadline(
    sample: { remainingMs: number },
    id: string,
    start: Time,
    duration: number,
  ) {
    if (!sample || typeof sample !== "object" || this.seen.has(sample)) return;
    this.seen.add(sample);
    const lifetime = sample.remainingMs;
    if (!Number.isInteger(lifetime) || lifetime <= duration || lifetime > MAX_REVIEW) return;
    this.stamps.set(sample, { id, start, lifetime });
  }

  private record(row: ObservationRow, start: Time, duration: number) {
    const sample = row.localProcess ?? row.localTurn;
    if (!sample || typeof sample !== "object" || this.seen.has(sample) || this.seen.has(row))
      return;
    this.seen.add(row);
    this.seen.add(sample);
    const { state, remainingMs } = sample;
    if (state !== "running" && state !== "idle") return;
    if (
      remainingMs === undefined ||
      !Number.isInteger(remainingMs) ||
      remainingMs <= duration ||
      remainingMs > MAX_LIFETIME
    )
      return;
    this.stamps.set(sample, { id: row.id, activity: { state }, start, lifetime: remainingMs });
  }

  active() {
    return !this.detached && !this.offline && !this.suspended && foreground();
  }

  invalidate = () => this.retire(false);

  private retire(receipt: boolean) {
    // The clock notifies before the query publishes its replacement first page.
    // Keep only the old menu's eligibility through that gap. Its outstanding
    // reads and evidence must retire immediately, even for a receipt.
    const renewingPages = this.renewal !== undefined || (!receipt && !!this.handoff);
    if (!receipt) this.handoff = undefined;
    else if (this.renewal) this.handoff = new WeakSet([this.renewal]);
    this.epoch++;
    this.renewal = undefined;
    this.stamps = new WeakMap();
    this.cancelTimer();
    this.due = false;
    // A delayed continuation may still hold its menu after the last mark expired.
    this.publish(new Map(), renewingPages);
  }

  private cancelTimer() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private publish(next: Snapshot, force = false) {
    if (
      !force &&
      next.size === this.visible.size &&
      [...next].every(([sample, stamp]) => this.visible.get(sample) === stamp)
    )
      return;
    this.visible = next;
    for (const notify of this.listeners) notify();
  }

  snapshot = () => this.visible;

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };

  watch(rows: readonly ObservationRow[], refresh: () => Promise<unknown>, shown = true) {
    this.shown = shown;
    this.rows = rows;
    this.refresh = refresh;
    this.update();
  }

  watchReviews(subjects: readonly ReviewSubject[]) {
    this.reviews = subjects;
    this.update();
  }

  private *samples() {
    for (const row of this.rows) {
      for (const wait of row.localSendWaits ?? []) {
        const stamp = this.stamps.get(wait);
        if (stamp?.id === `send/${row.id}/${wait.messageId}` && stamp.lifetime === wait.remainingMs)
          yield { sample: wait, stamp };
      }
      const sample = row.localProcess ?? row.localTurn;
      if (!sample) continue;
      const stamp = this.stamps.get(sample);
      if (
        stamp?.activity &&
        stamp.id === row.id &&
        stamp.activity.state === sample.state &&
        stamp.lifetime === sample.remainingMs
      )
        yield { sample, stamp };
    }
    for (const subject of this.reviews) {
      const sample = subject.localStartReview;
      if (!sample) continue;
      const stamp = this.stamps.get(sample);
      if (
        stamp &&
        !stamp.activity &&
        stamp.id === reviewKey(subject) &&
        stamp.lifetime === sample.remainingMs
      )
        yield { sample, stamp };
    }
  }

  private watching() {
    return this.rows.length > 0 || this.reviews.length > 0;
  }

  private update = () => {
    this.cancelTimer();
    if (!this.refresh || !this.active() || !this.watching()) {
      this.due = false;
      this.publish(new Map());
      return;
    }
    const next = new Map<object, Stamp>();
    const time = now();
    let delay = Infinity;
    for (const { sample, stamp } of this.samples()) {
      const left = stamp.lifetime - elapsed(stamp.start, time);
      if (!Number.isFinite(left)) return this.invalidate();
      if (left <= 0) {
        this.stamps.delete(sample);
        // Never turn an untrusted or already stale first paint into an eager fetch.
        if (this.visible.has(sample)) this.due = true;
        continue;
      }
      next.set(sample, stamp);
      delay = Math.min(delay, left);
    }
    this.publish(next);
    if (this.shown && this.due && !this.inFlight) {
      const gap = this.lastRead ? MIN_REFRESH_GAP - (time.mono - this.lastRead.mono) : 0;
      if (gap <= 0) this.reread(this.refresh, time);
      else delay = Math.min(delay, gap);
    }
    if (Number.isFinite(delay)) this.timer = window.setTimeout(this.update, Math.ceil(delay));
  };

  private reread(refresh: () => Promise<unknown>, time: Time) {
    this.due = false;
    this.inFlight = true;
    this.lastRead = time;
    const epoch = this.epoch;
    void Promise.resolve()
      .then(() => {
        if (epoch !== this.epoch || !this.refresh || !this.watching() || !this.active()) return;
        if (!this.shown) {
          this.due = true;
          return;
        }
        // Only the fetch started synchronously by this expiry callback qualifies.
        // A joined poll, a retry or a later hint must not retain overflow rows.
        this.renewing = true;
        try {
          return refresh();
        } finally {
          this.renewing = false;
        }
      })
      .catch(() => {
        // Query error handling belongs to the groups view. No automatic retry here.
      })
      .finally(() => {
        this.inFlight = false;
        if (this.due) this.update();
      });
  }

  private transition = (event: Event) => {
    if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
    if (event.type === "offline" || event.type === "online")
      this.offline = event.type === "offline";
    if (event.type === "pagehide" || event.type === "freeze") this.suspended = true;
    if (event.type === "pageshow" || event.type === "resume") this.suspended = false;
    // A foreground return may precede discovery that a detail is local. Its
    // old read cannot satisfy the mount check. The epoch rejects late replies
    // even when the next first read reuses the same sequence number.
    this.first = 0;
    this.invalidate();
  };

  connect = () => {
    // Suspense may have hidden this view across a network change or page resume.
    // foreground() checks current visibility, including a still-hidden document.
    this.detached = false;
    this.offline = !navigator.onLine;
    this.suspended = false;
    if (!this.active()) this.invalidate();
    const pageEvents = ["offline", "online", "pagehide", "pageshow"];
    const tabEvents = ["freeze", "resume", "visibilitychange"];
    for (const type of pageEvents) window.addEventListener(type, this.transition, true);
    for (const type of tabEvents) document.addEventListener(type, this.transition, true);
    return () => {
      for (const type of pageEvents) window.removeEventListener(type, this.transition, true);
      for (const type of tabEvents) document.removeEventListener(type, this.transition, true);
      this.cancelTimer();
      this.detached = true;
      // Block reads immediately. Retire the epoch after synchronous StrictMode
      // effect replay has had a chance to reconnect without losing its first read.
      queueMicrotask(() => {
        if (this.detached) this.invalidate();
      });
      this.refresh = undefined;
      this.rows = [];
      this.reviews = [];
    };
  };
}
