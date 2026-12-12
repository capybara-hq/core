import { randomUUID } from "node:crypto";
import {
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
} from "./child-protocol.js";
import { IsolatedRpcError } from "./rpc.js";

/**
 * The broker method a child calls to wait for its call's next request bus event: a wait, like an
 * HTTP route's write credit, counted apart from the lane's other requests.
 */
export const REQUEST_BUS_WAIT_METHOD = "broker.bus.next";
/** How long one `bus.next` waits before it answers `null` (the child asks again). */
export const REQUEST_BUS_WAIT_MS = 20_000;
/** Events one call's subscriptions may have queued before the child takes them; more are dropped. */
export const REQUEST_BUS_QUEUED_EVENTS = 64;
/** The largest event a request subscription delivers (its JSON); a larger one is dropped. */
export const REQUEST_BUS_EVENT_BYTES = 192 * 1024;
/** Bytes of queued events one lane may hold across its calls; past it, events are dropped. */
export const REQUEST_BUS_QUEUED_BYTES = 8 * 1024 * 1024;

type Unsubscribe = () => Promise<void>;

/** The call a request subscription belongs to: its bound invocation (`IsolatedLanes`). */
export interface RequestBusScope {
  readonly signal?: AbortSignal | undefined;
  readonly cleanup?: Set<() => Promise<unknown> | undefined> | undefined;
}

export interface RequestBusEvent {
  id: string;
  data: unknown;
}

interface Queued extends RequestBusEvent {
  bytes: number;
}

interface Holder {
  /** Its subscriptions; `undefined` while the kernel bus subscription is being opened. */
  readonly subscriptions: Map<string, Unsubscribe | undefined>;
  readonly queue: Queued[];
  waiter?: ((event: RequestBusEvent | null) => void) | undefined;
  dropped: boolean;
  readonly end: () => Promise<unknown>;
}

/**
 * The request bus subscriptions of one isolated lane (#1519 P3.2): `ctx.bus.subscribe` called by
 * the child inside a call. Each subscription belongs to the call that made it, and its events reach
 * only that call, on this lane, through the call's own `bus.next` waits; the kernel bus (Redis)
 * carries the publishes across replicas as for setup subscriptions.
 *
 * A subscription ends at the first of: its explicit unsubscribe, the call's end (its signal or its
 * cleanup), the lane's end ({@link close}: crash, drain, recycle, revocation). Each end removes
 * the kernel bus listener. At most `limit` subscriptions are live at once on the lane, and
 * `perCall` in one call; beyond either a subscribe is refused `overloaded`. Nothing is shared beyond this replica's lane.
 */
export class LaneRequestBus {
  private live = 0;
  private queuedBytes = 0;
  private closed = false;
  private readonly holders = new Map<RequestBusScope, Holder>();

  constructor(
    private readonly options: {
      limit?: number;
      /** At most this many per call (default {@link ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL}). */
      perCall?: number;
      /** An event was dropped (queue full or too large): once per call. */
      onDrop?: (scope: RequestBusScope) => void;
    } = {},
  ) {}

  /** Live subscriptions on the lane (those being opened included). */
  get size(): number {
    return this.live;
  }

  /**
   * Opens a subscription for `scope`'s call. `open` subscribes on the kernel bus with the delivery
   * function it is given and returns its unsubscribe.
   */
  async subscribe(
    scope: RequestBusScope,
    open: (deliver: (data: unknown) => void) => Promise<Unsubscribe>,
  ): Promise<string> {
    if (this.closed || !scope.signal || !scope.cleanup) throw new IsolatedRpcError("refused");
    if (scope.signal.aborted) throw new IsolatedRpcError("cancelled");
    if (this.live >= (this.options.limit ?? ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE))
      throw new IsolatedRpcError("overloaded");
    const held = this.holders.get(scope)?.subscriptions.size ?? 0;
    if (held >= (this.options.perCall ?? ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL))
      throw new IsolatedRpcError("overloaded");
    const holder = this.holderOf(scope);
    const id = randomUUID();
    holder.subscriptions.set(id, undefined);
    this.live++;
    let unsubscribe: Unsubscribe;
    try {
      unsubscribe = await open((data) => this.deliver(scope, holder, id, data));
    } catch (error) {
      this.remove(scope, holder, id);
      throw error;
    }
    if (!holder.subscriptions.has(id) || this.holders.get(scope) !== holder) {
      // the call, the lane or an unsubscribe ended it while the kernel bus subscribed
      await unsubscribe().catch(() => {});
      throw new IsolatedRpcError("cancelled");
    }
    holder.subscriptions.set(id, unsubscribe);
    return id;
  }

  /** Ends one subscription of `scope`'s call; unknown ids are ignored (it may have ended). */
  async unsubscribe(scope: RequestBusScope, id: string): Promise<void> {
    const holder = this.holders.get(scope);
    if (!holder) return;
    await this.remove(scope, holder, id)?.().catch(() => {});
  }

  /**
   * The next event of `scope`'s subscriptions: at once if one is queued, else when one arrives;
   * `null` after {@link REQUEST_BUS_WAIT_MS}, when its last subscription ended, or when `signal`
   * aborts. One wait per call at a time.
   */
  next(scope: RequestBusScope, signal: AbortSignal): Promise<RequestBusEvent | null> {
    const holder = this.holders.get(scope);
    if (!holder || holder.waiter) return Promise.reject(new IsolatedRpcError("refused"));
    const queued = holder.queue.shift();
    if (queued) {
      this.queuedBytes -= queued.bytes;
      return Promise.resolve({ id: queued.id, data: queued.data });
    }
    if (holder.subscriptions.size === 0 || signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const settle = (event: RequestBusEvent | null) => {
        if (holder.waiter !== settle) return;
        holder.waiter = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        resolve(event);
      };
      const aborted = () => settle(null);
      const timer = setTimeout(aborted, REQUEST_BUS_WAIT_MS);
      signal.addEventListener("abort", aborted, { once: true });
      holder.waiter = settle;
    });
  }

  /** Ends every subscription of the lane (its end, for any reason); later subscribes are refused. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.holders.keys()].map((scope) => this.end(scope)));
  }

  private holderOf(scope: RequestBusScope): Holder {
    const known = this.holders.get(scope);
    if (known) return known;
    const end = () => this.end(scope);
    const holder: Holder = { subscriptions: new Map(), queue: [], dropped: false, end };
    this.holders.set(scope, holder);
    scope.cleanup?.add(end);
    scope.signal?.addEventListener("abort", end, { once: true });
    return holder;
  }

  private deliver(scope: RequestBusScope, holder: Holder, id: string, data: unknown): void {
    if (this.holders.get(scope) !== holder || !holder.subscriptions.has(id)) return;
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(data ?? null));
    } catch {
      bytes = Infinity;
    }
    if (holder.waiter) {
      if (bytes <= REQUEST_BUS_EVENT_BYTES) {
        holder.waiter({ id, data });
        return;
      }
    } else if (
      bytes <= REQUEST_BUS_EVENT_BYTES &&
      holder.queue.length < REQUEST_BUS_QUEUED_EVENTS &&
      this.queuedBytes + bytes <= REQUEST_BUS_QUEUED_BYTES
    ) {
      holder.queue.push({ id, data, bytes });
      this.queuedBytes += bytes;
      return;
    }
    if (!holder.dropped) {
      holder.dropped = true;
      this.options.onDrop?.(scope);
    }
  }

  /** Forgets one subscription; returns its kernel bus unsubscribe, if it was open. */
  private remove(scope: RequestBusScope, holder: Holder, id: string): Unsubscribe | undefined {
    if (!holder.subscriptions.has(id)) return undefined;
    const unsubscribe = holder.subscriptions.get(id);
    holder.subscriptions.delete(id);
    this.live--;
    if (holder.subscriptions.size === 0) {
      // nothing left to wait for: the child's wait answers at once and its pump stops
      holder.waiter?.(null);
      this.forget(scope, holder);
    }
    return unsubscribe;
  }

  private forget(scope: RequestBusScope, holder: Holder): void {
    if (this.holders.get(scope) !== holder) return;
    this.holders.delete(scope);
    for (const event of holder.queue.splice(0)) this.queuedBytes -= event.bytes;
    holder.waiter?.(null);
    scope.cleanup?.delete(holder.end);
    scope.signal?.removeEventListener("abort", holder.end);
  }

  private async end(scope: RequestBusScope): Promise<void> {
    const holder = this.holders.get(scope);
    if (!holder) return;
    const disposals: Promise<void>[] = [];
    for (const id of [...holder.subscriptions.keys()]) {
      const unsubscribe = this.remove(scope, holder, id);
      if (unsubscribe) disposals.push(unsubscribe().catch(() => {}));
    }
    this.forget(scope, holder);
    await Promise.all(disposals);
  }
}
