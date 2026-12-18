import type { DeviceAccessCtx, ToolCallContext } from "@capybara-hq/plugin-sdk";
import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import type { InvokeBroker } from "./child-streams.js";
import { deviceAccessInventory, deviceAccessReplyValue } from "./codecs/device-access.js";

const DEVICE_ACCESS_UNAVAILABLE = "Device access is unavailable to isolated extensions";

/** What the child knows of the invocation a device access method runs in. */
export interface DeviceAccessInvocation {
  /** The tool call identity the kernel sent with a tool invocation (`tool:*` callbacks only). */
  toolCall?: { callId: string; conversationId: string } | undefined;
  /** `reportBlockedHosts` frames still in flight; the invocation settles them before it answers. */
  reports: Promise<unknown>[];
}

/** The identity fields of a tool call the extension passed, or nothing when they are not strings. */
function identityOf(call: unknown): { callId: string; conversationId: string } | undefined {
  if (call === null || typeof call !== "object") return undefined;
  const { callId, conversationId } = call as Partial<ToolCallContext>;
  return typeof callId === "string" && typeof conversationId === "string"
    ? { callId, conversationId }
    : undefined;
}

/** The tool call identity of a `tool:*` invocation's second argument (the kernel's own meta). */
export function invocationToolCall(callback: string, args: readonly unknown[]) {
  return callback.startsWith("tool:") ? identityOf(args[1]) : undefined;
}

/**
 * The isolated child's `ctx.deviceAccess` (5.1e). The tool-scoped methods (`reportBlockedHosts`,
 * `requestSiteAccess`, tool `siteGrants`) send only data and the identity of the call the
 * extension passed; the host runs them with the invocation's own live tool call and refuses a
 * mismatch. Every other method refuses with `DeviceAccessError` `capability_missing` and no broker
 * frame, completing as the SDK method does (the third column of {@link deviceAccessInventory}).
 */
export function childDeviceAccess(
  broker: InvokeBroker,
  current: () => DeviceAccessInvocation | undefined,
): DeviceAccessCtx {
  const refusal = () => new DeviceAccessError("capability_missing", DEVICE_ACCESS_UNAVAILABLE);
  const methods: Record<string, (...args: never[]) => unknown> = {};
  for (const [method, [, , completion]] of Object.entries(deviceAccessInventory)) {
    methods[method] =
      completion === "promise"
        ? () => Promise.reject(refusal())
        : () => {
            throw refusal();
          };
  }
  const ask = async (method: string, frame: Record<string, unknown>) =>
    deviceAccessReplyValue(await broker("deviceAccess", method, [frame]));

  methods.reportBlockedHosts = ((call, hosts, opts) => {
    const state = current();
    const identity = identityOf(call);
    // Outside a tool invocation there is no call to report on: refused, as the host would.
    if (!state?.toolCall || !identity) throw refusal();
    const frame = { call: identity, hosts, ...(opts !== undefined && { opts }) };
    // Void in the SDK: the frame is ordered before the invocation's result, and its outcome is
    // never the extension's (a report is an observation, never a result or a grant).
    state.reports.push(ask("reportBlockedHosts", frame).catch(() => {}));
  }) satisfies DeviceAccessCtx["reportBlockedHosts"];

  methods.requestSiteAccess = (async (call, siteAsk) => {
    const identity = identityOf(call);
    if (!current()?.toolCall || !identity) throw refusal();
    await ask("requestSiteAccess", { call: identity, ask: siteAsk });
  }) satisfies DeviceAccessCtx["requestSiteAccess"];

  methods.siteGrants = (async (scope) => {
    const live = current()?.toolCall;
    // A route `siteGrants` arrives with plan PR 3; here only a tool invocation's own conversation.
    if (!live || scope === null || typeof scope !== "object") throw refusal();
    const call = { callId: live.callId, conversationId: scope.conversationId };
    return (await ask("siteGrants", { call, service: scope.service })) as Awaited<
      ReturnType<DeviceAccessCtx["siteGrants"]>
    >;
  }) satisfies DeviceAccessCtx["siteGrants"];

  return Object.freeze(methods) as unknown as DeviceAccessCtx;
}
