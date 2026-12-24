import type { ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../../errors.js";
import { linkSignals } from "../../../linked-signal.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import type { StreamConsumer } from "../rpc-stream.js";
import { checkModelCancellation } from "./model-cancellation.js";
import { type ModelDiagnostic, noteModelFailure } from "./model-diagnostic.js";
import {
  failure,
  MODEL_EVENTS,
  ModelSequence,
  modelError,
  transportFailure,
} from "./model-events.js";

type Completion = Extract<ModelStreamEvent, { type: "message_complete" }>;
type Delta = Exclude<ModelStreamEvent, Completion>;

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}

interface Delivery {
  routeDenied?(): boolean;
  diagnostic?: ModelDiagnostic;
  confirm?(): Promise<void>;
  close?(commit?: boolean): Promise<void>;
}
type Dispatch = (signal: AbortSignal, consumer: StreamConsumer) => Promise<unknown>;

/** A generator queues return behind next. Signal the pending read before joining that queue. */
export function modelChat(
  parent: AbortSignal,
  idleMs: number,
  dispatch: Dispatch,
  delivery?: Delivery,
) {
  const stop = new AbortController();
  const source = readChat(parent, stop.signal, idleMs, dispatch, delivery);
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => source.next(),
    return(value?: undefined) {
      stop.abort();
      return source.return(value);
    },
    throw(error: unknown) {
      stop.abort();
      return source.throw(error);
    },
  };
}

/** Bridge one outstanding delivery to the caller. Only the verified RPC reply can return usage. */
async function* readChat(
  parent: AbortSignal,
  stop: AbortSignal,
  idleMs: number,
  dispatch: Dispatch,
  delivery?: Delivery,
): AsyncGenerator<ModelStreamEvent, void> {
  if (!Number.isSafeInteger(idleMs) || idleMs <= 0 || idleMs > 2147483647)
    throw modelError("invalid_request");
  const call = linkSignals([parent, stop]);
  const diagnostic = delivery?.diagnostic;
  const sequence = new ModelSequence();
  let next = gate();
  let slot: { event: Delta; ack: ReturnType<typeof gate> } | undefined;
  let result: unknown;
  let error: unknown;
  let finished = false;
  let idleAt = performance.now() + idleMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let candidate: unknown;
  let partial = false;
  const expiry = () => call.abort(new IsolatedRpcError("deadline"));
  const arm = () => {
    clearTimeout(timer);
    idleAt = performance.now() + idleMs;
    timer = setTimeout(expiry, idleMs);
    timer.unref();
  };
  const check = () => {
    if (!call.signal.aborted && performance.now() >= idleAt) expiry();
    checkModelCancellation(call.signal);
  };
  const wake = () => {
    slot?.ack.open();
    next.open();
  };
  const consumer: StreamConsumer = {
    ...MODEL_EVENTS,
    incomplete() {
      error ??= modelError("network");
    },
    decode(value) {
      check();
      try {
        if (
          typeof value === "object" &&
          value !== null &&
          "type" in value &&
          value.type === "model_error"
        ) {
          candidate = failure.parse(value);
          return { terminal: true, value: candidate };
        }
        const event = sequence.accept(value);
        check();
        if (sequence.terminal) candidate = event;
        arm();
        return { terminal: sequence.terminal, value: event };
      } catch (cause) {
        if (diagnostic) diagnostic.stage = "decode";
        error = transportFailure(cause);
        throw error;
      }
    },
    consume(value) {
      check();
      const ack = gate();
      partial = true;
      slot = { event: value as Delta, ack };
      next.open();
      return ack.promise;
    },
  };
  const run = async () => {
    try {
      check();
      result = await dispatch(call.signal, consumer);
    } catch (cause) {
      error ??= cause instanceof ApiError ? cause : transportFailure(cause);
    } finally {
      finished = true;
      next.open();
    }
  };
  call.signal.addEventListener("abort", wake, { once: true });
  arm();
  const work = run();
  try {
    while (!finished) {
      await next.promise;
      check();
      if (error) throw error;
      next = gate();
      if (slot) {
        const current = slot;
        if (delivery?.confirm) {
          await delivery.confirm();
          check();
        }
        yield current.event;
        check();
        slot = undefined;
        current.ack.open();
      }
    }
    check();
    if (error) throw error;
    if (diagnostic) diagnostic.stage = "sequence";
    if (candidate === undefined) throw modelError("network");
    if (candidate !== result) throw modelError("server");
    const failed = failure.safeParse(result);
    if (failed.success) {
      if (diagnostic) diagnostic.stage = "child_exception";
      // Only a verified terminal network failure with no partial output or retry hint.
      // Keep incomplete RPCs, cancellation and timeout on their existing paths.
      if (
        failed.data.kind === "network" &&
        failed.data.retryAfterMs === undefined &&
        !partial &&
        delivery?.routeDenied?.()
      )
        throw modelError("auth");
      throw modelError(failed.data.kind, failed.data.retryAfterMs);
    }
    if (!sequence.terminal) throw modelError("network");
    if (diagnostic) diagnostic.stage = undefined;
    if (delivery?.confirm) {
      await delivery.confirm();
      check();
    }
    if (delivery?.close) await delivery.close(true);
    check();
    clearTimeout(timer);
    call.dispose();
    yield result as Completion;
  } catch (cause) {
    noteModelFailure(diagnostic, cause);
    throw cause;
  } finally {
    clearTimeout(timer);
    call.signal.removeEventListener("abort", wake);
    call.abort();
    wake();
    await work;
    await delivery?.close?.();
  }
}
