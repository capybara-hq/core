import {
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
  REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE,
  REQUEST_SUBSCRIPTION_LIMIT_MESSAGE,
  REQUEST_SUBSCRIPTION_REFUSED_MESSAGE,
} from "./child-protocol.js";
import { IsolatedRpcError } from "./rpc.js";

/** The call a request subscription belongs to: the child's live invocation. */
export interface RequestBusCall {
  readonly active: boolean;
  readonly signal: AbortSignal;
}

type Handler = (data: unknown) => unknown;

/** A `bus.*` broker call made as `call` (inside its invocation). */
export type RequestBusBroker = (
  call: RequestBusCall,
  method: "subscribe" | "unsubscribe" | "next",
  args: unknown[],
) => Promise<unknown>;

interface Subscriptions {
  readonly handlers: Map<string, Handler>;
  /** Subscribes of the call still waiting for the kernel. */
  opening: number;
  pumping: boolean;
  readonly end: () => void;
}

function isEvent(value: unknown): value is { id: string; data?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === "string"
  );
}

/**
 * The child side of request subscriptions (#1519 P3.2): `ctx.bus.subscribe` inside a call. The
 * kernel holds the bus subscription for the call; one pump per call waits for its next event
 * (`bus.next`) and runs the handler of the subscription it names, in the call's context, one
 * event at a time. A subscription ends with its unsubscribe or with the call (the kernel ends its
 * side then, whatever the child does). The lane holds at most
 * {@link ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE} at once; the kernel enforces the same limit.
 */
export function createChildRequestBus(
  broker: RequestBusBroker,
  limit = ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
  perCall = ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL,
) {
  const calls = new WeakMap<RequestBusCall, Subscriptions>();
  let live = 0;

  const limitError = () => new Error(REQUEST_SUBSCRIPTION_LIMIT_MESSAGE);

  /** Forgets every subscription of `call` (it ended); the kernel ends its own side. */
  function end(call: RequestBusCall): void {
    const subscriptions = calls.get(call);
    if (!subscriptions) return;
    calls.delete(call);
    call.signal.removeEventListener("abort", subscriptions.end);
    live -= subscriptions.handlers.size;
    subscriptions.handlers.clear();
  }

  function subscriptionsOf(call: RequestBusCall): Subscriptions {
    let subscriptions = calls.get(call);
    if (!subscriptions) {
      subscriptions = { handlers: new Map(), opening: 0, pumping: false, end: () => end(call) };
      calls.set(call, subscriptions);
      call.signal.addEventListener("abort", subscriptions.end, { once: true });
    }
    return subscriptions;
  }

  async function pump(call: RequestBusCall, subscriptions: Subscriptions): Promise<void> {
    subscriptions.pumping = true;
    try {
      while (subscriptions.handlers.size > 0 && call.active && !call.signal.aborted) {
        let event: unknown;
        try {
          event = await broker(call, "next", []);
        } catch {
          // the call or the lane ended, or the kernel refused: its subscriptions stop here
          return;
        }
        if (event === null || event === undefined) continue;
        if (!isEvent(event)) return;
        const handler = subscriptions.handlers.get(event.id);
        if (!handler) continue;
        try {
          await handler(event.data);
        } catch {
          // a handler's error is its own, as on the kernel bus: the next event still arrives
        }
      }
    } finally {
      subscriptions.pumping = false;
    }
  }

  return {
    /** Live request subscriptions of the lane. */
    get size(): number {
      return live;
    },

    /** The call ended (its invocation settled or aborted): its subscriptions end with it. */
    end,

    async subscribe(
      call: RequestBusCall,
      topic: string,
      handler: Handler,
    ): Promise<() => Promise<void>> {
      if (typeof topic !== "string" || typeof handler !== "function")
        throw new Error("ctx.bus.subscribe needs a topic and a handler function");
      call.signal.throwIfAborted();
      if (!call.active) throw new Error("ctx.bus.subscribe failed: the call ended");
      const subscriptions = subscriptionsOf(call);
      if (subscriptions.handlers.size + subscriptions.opening >= perCall)
        throw new Error(REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE);
      if (live >= limit) throw limitError();
      live++;
      subscriptions.opening++;
      let id: unknown;
      try {
        id = await broker(call, "subscribe", [topic]);
      } catch (error) {
        live--;
        if (error instanceof IsolatedRpcError && error.code === "overloaded")
          throw new Error(REQUEST_SUBSCRIPTION_REFUSED_MESSAGE);
        throw error;
      } finally {
        subscriptions.opening--;
      }
      if (typeof id !== "string" || call.signal.aborted || !call.active) {
        live--;
        call.signal.throwIfAborted();
        throw new Error("ctx.bus.subscribe failed: the call ended");
      }
      subscriptions.handlers.set(id, handler);
      if (!subscriptions.pumping) void pump(call, subscriptions);
      return async () => {
        if (!subscriptions.handlers.delete(id)) return;
        live--;
        if (call.active && !call.signal.aborted)
          await broker(call, "unsubscribe", [id]).catch(() => {});
      };
    },
  };
}
