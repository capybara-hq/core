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

const current = new AsyncLocalStorage<MirrorScope>();

export function withMirrorScope<T>(scope: MirrorScope, run: () => T): T {
  return current.run(scope, run);
}

export function mirrorScope(extension: string, orgId: string, conversationId: string) {
  const scope = current.getStore();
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
