import {
  DeviceAccessError,
  type DeviceAccessScope,
  deviceServiceId,
  isLoopbackGrantHost,
  type NetworkBlockLayer,
  type ServiceBlockedHost,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_ACCESS_NOT_OWNER_TEXT } from "../../extensions/isolated/codecs/device-access.js";
import { linkSignals } from "../../linked-signal.js";
import { browserDestination } from "../../sandbox/private-destination.js";
import { serviceRequestTimeout } from "../../sandbox/service-request-budget.js";
import {
  attachCallScope,
  type CallScope,
  callScopeOf,
  liveCallIdentity,
  newCallScope,
  serviceHostKey,
  strongerLayer,
} from "../../tools/call-scope.js";
import { viewerBinding } from "../../ui/viewer-binding.js";
import {
  assertCallOwner,
  assertDeclared,
  isToolCall,
  refusal,
  reportedService,
} from "./helpers.js";
import {
  type DeviceAccessCaller,
  type DeviceAccessHost,
  ROUTE_BUDGET_SPENT_TEXT,
} from "./types.js";

/** The layers a service may report a refused host with (`ServiceBlockedHost.layer`). */
const BLOCK_LAYERS: readonly NetworkBlockLayer[] = ["device", "org", "address", "unknown"];

/**
 * One request to the service's socket in the call's device. `ifRunning` (forced in a watcher's
 * call scope): only a running instance with the service running answers, else
 * `DeviceAccessError("not_running")`; nothing is resumed, started or bound.
 *
 * `at` is a tool call, or a viewer scope ({@link viewerRequest}): a plain
 * `{orgId, accountId, conversationId}` without the call's own fields.
 */
export async function requestService(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  at: ToolCallContext | DeviceAccessScope,
  req: { service: string; body: Uint8Array; timeoutMs: number; ifRunning?: boolean },
): Promise<Uint8Array> {
  assertDeclared(caller, req.service);
  serviceRequestTimeout(req.timeoutMs);
  if (!isToolCall(at)) return viewerRequest(host, caller, at, req);
  const call = at;
  const service = req.service;
  assertCallOwner(call);
  const scope = callScopeOf(call) ?? attachCallScope(call);
  const browser = caller.extension === "browser" && service === "browser";
  const identity = browser ? liveCallIdentity(call) : undefined;
  // Browser's daemon acts on the live tool call only; a panel request is a viewer scope (5.1e
  // PR 3b'), never a call object's claim of ownership.
  if (browser && !identity) throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
  const ifRunning = req.ifRunning === true || scope.watch === true || identity?.watch === true;
  const root =
    identity?.rootConversationId ??
    scope.facts?.rootConversationId ??
    (await host.rootOf(call.conversationId));
  const use = await host.callUse(call, root, scope, ifRunning);
  // from here the service may act: a timeout of this call never says nothing was sent
  scope.reached = true;
  try {
    return await host.services.request(
      use,
      deviceServiceId(caller.extension, service),
      req.body,
      req.timeoutMs,
      call.signal,
      {
        ifRunning,
        ...(identity && {
          browser: {
            orgId: use.orgId,
            deviceId: use.deviceId,
            conversationId: use.holderConversationId,
            accountId: call.accountId,
            caller,
            attended: identity.attended === true,
            activity: true,
            trusted: () =>
              use.orgId === call.orgId &&
              use.holderConversationId === call.conversationId &&
              liveCallIdentity(call) === identity,
          },
        }),
      },
    );
  } catch (e) {
    throw refusal(e, host.log);
  }
}

/**
 * A panel request (routes design, "Viewer request"; 5.1e PR 3b'): only in a unary route whose
 * verified viewer is exactly `at` (org, account, conversation, field by field), its binding live
 * and its session the account's; always `ifRunning`; the timeout cut to the route's remaining
 * device access budget. The same check in process and for a brokered isolated child: both reach
 * here with `caller.viewer` and `caller.routeDeadline` from the route. Anything else refuses
 * `not_owner`.
 */
async function viewerRequest(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  at: DeviceAccessScope,
  req: { service: string; body: Uint8Array; timeoutMs: number },
): Promise<Uint8Array> {
  const notOwner = () => new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
  const viewer = caller.viewer;
  const deadline = caller.routeDeadline;
  if (
    viewer == null ||
    deadline === undefined ||
    typeof at?.orgId !== "string" ||
    typeof at.accountId !== "string" ||
    typeof at.conversationId !== "string" ||
    viewer.orgId !== at.orgId ||
    viewer.accountId !== at.accountId ||
    viewer.conversationId !== at.conversationId
  )
    throw notOwner();
  const origin: DeviceAccessScope = {
    orgId: viewer.orgId,
    accountId: viewer.accountId,
    conversationId: viewer.conversationId,
  };
  const panel = await viewerBinding(host.redis, origin, caller.extension, viewer);
  if (!panel || !(await host.liveViewer(panel.sessionId, origin.accountId))) throw notOwner();
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new DeviceAccessError("not_running", ROUTE_BUDGET_SPENT_TEXT);
  const timeoutMs = Math.min(req.timeoutMs, remaining);
  const scope = newCallScope();
  const root = await host.rootOf(origin.conversationId);
  const use = await host.callUse(origin, root, scope, true);
  const browser = caller.extension === "browser" && req.service === "browser";
  // the route's own abort (the client left) and the cut timeout, whichever comes first
  const stop = linkSignals([caller.routeSignal]);
  stop.deadline(timeoutMs);
  try {
    return await host.services.request(
      use,
      deviceServiceId(caller.extension, req.service),
      req.body,
      timeoutMs,
      stop.signal,
      {
        ifRunning: true,
        ...(browser && {
          browser: {
            orgId: use.orgId,
            deviceId: use.deviceId,
            conversationId: use.holderConversationId,
            accountId: origin.accountId,
            caller,
            attended: false,
            activity: false,
            trusted: () =>
              use.orgId === origin.orgId &&
              use.holderConversationId === origin.conversationId &&
              panel.proofExp * 1000 > Date.now(),
          },
        }),
      },
    );
  } catch (e) {
    throw refusal(e, host.log);
  } finally {
    stop.dispose();
  }
}

/**
 * Records refused hosts with their layers in the call scope (synchronous: the pipeline reads it
 * once the handler returns) on the device this call's own `ctx.deviceAccess` calls resolved, if
 * any. A malformed entry (not a non-empty host with a known layer) is dropped; a host reported
 * again keeps its most restrictive layer, so a later report never makes it grantable.
 *
 * A loopback refusal (layer `address`, class `loopback`, a loopback grant host, an integer port
 * in 1–65535) of an extension declaring `permissions.deviceAccess.loopbackPorts` also lands as
 * the scope's `loopback` entry (the first such entry of the call wins), naming the service it
 * came from: `opts.service` when declared, else the extension's only declared service; with no
 * such service it does not. Every other port and class is dropped: the entry is an address host
 * like any other.
 */
export function reportBlockedHosts(
  caller: DeviceAccessCaller,
  call: ToolCallContext,
  hosts: ServiceBlockedHost[],
  opts?: { url?: string; service?: string },
): void {
  assertCallOwner(call);
  const scope = callScopeOf(call) ?? attachCallScope(call);
  // a watcher's reports reach no call result: the resumed handler reports what it sees
  if (scope.watch === true) return;
  const valid = (Array.isArray(hosts) ? hosts : []).filter(isValidBlockedHost);
  if (valid.length === 0) return;
  const url = typeof opts?.url === "string" && opts.url.length > 0 ? opts.url : null;
  if (scope.blocked === null)
    scope.blocked = { deviceId: scope.device, hosts: new Map(), url, loopback: null };
  else if (url !== null) scope.blocked.url = url;
  recordPrivateDestination(caller, scope.blocked, valid, opts?.service);
  const seen = scope.blocked.hosts;
  for (const h of valid) {
    const key = serviceHostKey(h.host);
    const had = seen.get(key);
    seen.set(key, had === undefined ? h.layer : strongerLayer(had, h.layer));
  }
  recordLoopbackRefusal(caller, scope.blocked, valid, opts?.service);
}

function isValidBlockedHost(h: ServiceBlockedHost): h is ServiceBlockedHost {
  return (
    typeof h === "object" &&
    h !== null &&
    typeof h.host === "string" &&
    h.host.length > 0 &&
    BLOCK_LAYERS.includes(h.layer)
  );
}

function recordPrivateDestination(
  caller: DeviceAccessCaller,
  blocked: NonNullable<CallScope["blocked"]>,
  valid: ServiceBlockedHost[],
  serviceOpt: string | undefined,
): void {
  if (
    caller.extension !== "browser" ||
    reportedService(caller, serviceOpt) !== "browser" ||
    blocked.privateDestination
  )
    return;
  for (const h of valid) {
    const candidate = browserDestination(h);
    if (candidate) {
      blocked.privateDestination = candidate;
      break;
    }
  }
}

function recordLoopbackRefusal(
  caller: DeviceAccessCaller,
  blocked: NonNullable<CallScope["blocked"]>,
  valid: ServiceBlockedHost[],
  serviceOpt: string | undefined,
): void {
  if (blocked.loopback !== null || !caller.loopbackPorts) return;
  const service = reportedService(caller, serviceOpt);
  if (service === null) return;
  const entry = valid.find(
    (h) =>
      h.layer === "address" &&
      h.class === "loopback" &&
      isLoopbackGrantHost(h.host) &&
      Number.isInteger(h.port) &&
      (h.port as number) >= 1 &&
      (h.port as number) <= 65535,
  );
  if (entry === undefined) return;
  blocked.loopback = {
    serviceId: deviceServiceId(caller.extension, service),
    host: entry.host,
    port: entry.port as number,
  };
}
