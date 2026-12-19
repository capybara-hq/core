import { AsyncLocalStorage } from "node:async_hooks";
import { NET_IDLE_TIMEOUT_DEFAULT_MS, NET_IDLE_TIMEOUT_MAX_MS } from "@capybara-hq/plugin-sdk";

/**
 * `ctx.net.fetch`'s response body idle bound (#2295): the request's own `opts.idleTimeoutMs`, else
 * the bound of the model stream the request is made for, else {@link NET_IDLE_TIMEOUT_DEFAULT_MS}.
 * It maps to undici's per-request `bodyTimeout`, so the pooled agents keep one default.
 */

/**
 * How much longer than the model's idle watchdog the transport waits: the watchdog is the
 * authority and fails the call with its own error; the transport bound is the backstop behind it.
 */
export const MODEL_STREAM_TRANSPORT_MARGIN_MS = 5_000;

const modelStreamIdle = new AsyncLocalStorage<number>();

/** Runs `work` (one step of a model provider's stream) with that model's idle bound. */
export function withModelStreamIdle<T>(idleMs: number, work: () => T): T {
  return modelStreamIdle.run(idleMs, work);
}

/** The transport idle bound for a model stream whose watchdog waits `idleMs`. */
export function modelStreamTransportIdle(idleMs: number): number {
  return Math.min(idleMs + MODEL_STREAM_TRANSPORT_MARGIN_MS, NET_IDLE_TIMEOUT_MAX_MS);
}

/** The ambient model stream's transport idle bound, if a provider stream step is running. */
export function ambientModelStreamIdle(): number | undefined {
  const idleMs = modelStreamIdle.getStore();
  return idleMs === undefined ? undefined : modelStreamTransportIdle(idleMs);
}

/**
 * Why a stated idle bound is refused (an actionable English message), or undefined when it is
 * acceptable: an integer from 0 to {@link NET_IDLE_TIMEOUT_MAX_MS}, and 0 (no bound) only with a
 * signal the caller aborts.
 */
export function idleTimeoutRefusal(value: unknown, signalled: boolean): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > NET_IDLE_TIMEOUT_MAX_MS
  )
    return `ctx.net.fetch: opts.idleTimeoutMs must be an integer from 0 to ${NET_IDLE_TIMEOUT_MAX_MS} milliseconds (default ${NET_IDLE_TIMEOUT_DEFAULT_MS}).`;
  if (value === 0 && !signalled)
    return `ctx.net.fetch: opts.idleTimeoutMs 0 (no idle bound) needs an init.signal that aborts the request; pass one, or state a positive bound in milliseconds (default ${NET_IDLE_TIMEOUT_DEFAULT_MS}).`;
  return undefined;
}

/** The request's effective body idle bound, after {@link idleTimeoutRefusal} accepted its own. */
export function effectiveIdleTimeout(stated: number | undefined): number {
  return stated ?? ambientModelStreamIdle() ?? NET_IDLE_TIMEOUT_DEFAULT_MS;
}
