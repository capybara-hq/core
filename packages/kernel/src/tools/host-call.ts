import type { ToolCallContext } from "@capybara-hq/plugin-sdk";
import { callScopeOf, isLiveCall } from "./call-scope.js";

function snapshot(call: ToolCallContext, extension: string, toolKey: string) {
  const scope = callScopeOf(call);
  const f = scope?.facts;
  if (
    !f?.runId ||
    scope?.watch ||
    f.toolKey !== toolKey ||
    f.rootConversationId !== call.rootConversationId
  )
    return;
  const {
    orgId,
    accountId,
    ownerAccountId,
    conversationId,
    rootConversationId,
    callId,
    idempotencyKey,
    signal,
  } = call;
  return Object.freeze({
    extension,
    toolKey,
    runId: f.runId,
    unattended: f.unattended,
    orgId,
    accountId,
    ownerAccountId,
    conversationId,
    rootConversationId,
    callId,
    idempotencyKey,
    signal,
  });
}
const hosts = new WeakMap<ToolCallContext, NonNullable<ReturnType<typeof snapshot>>>();
/** Only the registry knows which handler actually received this call. */
export function bindHostCall(call: ToolCallContext, extension: string, toolKey: string) {
  const identity = snapshot(call, extension, toolKey);
  if (identity) hosts.set(call, identity);
}
export function hostCall(call: ToolCallContext, extension: string) {
  const identity = hosts.get(call);
  if (!identity || identity.extension !== extension || identity.signal.aborted || !isLiveCall(call))
    return;
  const now = snapshot(call, extension, identity.toolKey);
  if (
    now &&
    Object.entries(identity).every(([key, value]) => now[key as keyof typeof now] === value)
  )
    return identity;
}
