import { DeviceAccessError, type ToolCallContext } from "@capybara-hq/plugin-sdk";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { liveCallIdentity } from "../../tools/call-scope.js";
import {
  BLOCKED_HOST_LIMITS,
  type DeviceAccessReply,
  type DeviceCallIdentity,
  parseBlockedHostsReport,
  parseSiteAccessRequest,
  parseSiteGrantsRequest,
  parseSiteGrantsResult,
} from "./codecs/device-access.js";
import { encodeDeviceBrokerError } from "./codecs/device-provider-errors.js";
import type { Invocation } from "./lanes.js";
import { IsolatedRpcError } from "./rpc.js";

// The tool-scoped device access methods of an isolated child (5.1e PR 2, wiring design
// docs/superpowers/specs/2026-12-19-isolated-device-access-wiring-design.md). The child sends only
// data and the identity of the call it passed. The host runs the revision's own
// `ctx.deviceAccess` (declarations, the permission lease, owner-only backend checks) with the
// invocation's original tool call, or a scope derived from it, in place of anything the child
// sent. A call the child built itself does not match the invocation's call and is refused.

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

type Dispatch = (args: unknown[], org: string, scope: Invocation, signal: AbortSignal) => unknown;

interface LiveCall {
  call: ToolCallContext;
  identity: NonNullable<ReturnType<typeof liveCallIdentity>>;
}

/**
 * The invocation's own tool call, live, matching the identity the child passed, in the invocation's
 * org. A route, target or setup invocation has no tool call: tool-scoped methods refuse there.
 */
function liveCall(scope: Invocation, org: string, sent: DeviceCallIdentity): LiveCall {
  const call = scope.toolCall as ToolCallContext | undefined;
  if (call === undefined || call === null || typeof call !== "object") return refuse();
  const identity = liveCallIdentity(call);
  if (
    identity === undefined ||
    identity.orgId !== org ||
    call.callId !== sent.callId ||
    identity.conversationId !== sent.conversationId
  )
    return refuse();
  return { call, identity };
}

/** The remaining time of the invocation's trusted deadline (`performance.now()` clock). */
function remainingMs(scope: Invocation): number {
  const deadline = scope.deadline;
  if (deadline === undefined) return refuse();
  const left = Math.floor(deadline - performance.now());
  return left > 0 ? left : refuse();
}

/**
 * Runs one backend call under the invocation's deadline and signal. A `DeviceAccessError` crosses
 * in its fixed broker form. Every other failure, a missed deadline or an abort refuses with no
 * detail. A late answer is dropped.
 */
async function answer(
  scope: Invocation,
  signal: AbortSignal,
  run: () => Promise<unknown> | unknown,
): Promise<DeviceAccessReply> {
  const ms = remainingMs(scope);
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new IsolatedRpcError("refused")), ms);
    stop = () => reject(new IsolatedRpcError("refused"));
    signal.addEventListener("abort", stop, { once: true });
  });
  ended.catch(() => {});
  try {
    const value = await Promise.race([Promise.resolve().then(run), ended]);
    return value === undefined ? { ok: true } : { ok: true, value };
  } catch (error) {
    if (error instanceof DeviceAccessError) {
      const failure = encodeDeviceBrokerError(error);
      if (failure.kind === "access") return { ok: false, error: failure };
    }
    return refuse();
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener("abort", stop);
  }
}

/** Per invocation: the `reportBlockedHosts` frames and hosts taken so far. */
const reported = new WeakMap<Invocation, { frames: number; hosts: number }>();

/** `deviceAccess.*` broker methods for the revision's kernel ctx (merged into the dispatch table). */
export function deviceAccessDispatch(ctx: KernelExtensionContext): Record<string, Dispatch> {
  const api = () => {
    const deviceAccess = ctx.deviceAccess;
    if (!deviceAccess) return refuse();
    return deviceAccess;
  };
  return {
    "deviceAccess.reportBlockedHosts": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const report = parseBlockedHostsReport(args[0]);
      const { call, identity } = liveCall(scope, org, report.call);
      const taken = reported.get(scope) ?? { frames: 0, hosts: 0 };
      reported.set(scope, taken);
      taken.frames += 1;
      // A frame past a limit is dropped: a report is an observation, never a result or a grant.
      if (
        taken.frames > BLOCKED_HOST_LIMITS.frames ||
        taken.hosts + report.hosts.length > BLOCKED_HOST_LIMITS.hosts
      )
        return { ok: true } satisfies DeviceAccessReply;
      taken.hosts += report.hosts.length;
      // A watcher's reports reach no call result, as in process.
      if (identity.watch) return { ok: true } satisfies DeviceAccessReply;
      return answer(scope, signal, () => api().reportBlockedHosts(call, report.hosts, report.opts));
    },
    "deviceAccess.requestSiteAccess": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseSiteAccessRequest(args[0]);
      const { call, identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      return answer(scope, signal, () => api().requestSiteAccess(call, request.ask));
    },
    "deviceAccess.siteGrants": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseSiteGrantsRequest(args[0]);
      const { identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      // The acting account and the exact conversation of the live call, never the scheduling
      // owner and never a field the child sent.
      const reply = await answer(scope, signal, () =>
        api().siteGrants({
          orgId: identity.orgId,
          accountId: identity.accountId,
          conversationId: identity.conversationId,
          service: request.service,
        }),
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseSiteGrantsResult(reply.value ?? null) };
    },
  };
}
