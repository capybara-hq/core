import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The current service event delivery attempt's end (`ServiceEvents.deliverOne`): aborted on its
 * timeout or a withdrawal of the host key. Kernel-internal: an in-process handler never sees it;
 * the isolated bind passes it to the child's call so the call ends with the attempt.
 */
const attempt = new AsyncLocalStorage<AbortSignal>();

export function withServiceEventAttempt<T>(signal: AbortSignal, run: () => T): T {
  return attempt.run(signal, run);
}

export function serviceEventAttemptSignal(): AbortSignal | undefined {
  return attempt.getStore();
}
