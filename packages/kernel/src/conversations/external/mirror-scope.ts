import { AsyncLocalStorage } from "node:async_hooks";
import { CtxReadError } from "@capybara-hq/plugin-sdk";

/** Trusted dispatch metadata, never accepted in an extension's arguments. */
export interface MirrorScope {
  readonly extension: string;
  readonly orgId: string;
  readonly accountId: string;
  readonly deviceId: string | null;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly check: () => void;
}

const denied = Symbol("local read");
const current = new AsyncLocalStorage<MirrorScope | typeof denied>();

/** An absent scope permits in-process writes. Keep an explicit denial in detached continuations. */
export function withoutMirrorWrites<T>(run: () => T): T {
  return current.run(denied, run);
}

export function withMirrorScope<T>(scope: MirrorScope, run: () => T): T {
  return current.getStore() === denied ? run() : current.run(scope, run);
}

export function mirrorScope(extension: string, orgId: string, conversationId: string) {
  const scope = current.getStore();
  if (scope === denied)
    throw new CtxReadError("invalid_args", "Local reads cannot write external conversations");
  if (!scope) return;
  scope.signal.throwIfAborted();
  scope.check();
  if (
    extension !== scope.extension ||
    orgId !== scope.orgId ||
    conversationId !== scope.conversationId
  )
    throw new CtxReadError("invalid_args", "Invalid external conversation binding");
  return scope;
}
