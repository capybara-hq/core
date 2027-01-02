import {
  DeviceAccessError,
  type DevicePersonScope,
  DialInStreamElsewhereError,
  isDeviceOfflineError,
  isDeviceReplacementRequired,
  isDeviceRequestNotSent,
  isDialInAnswerTimeoutError,
  isFileSystemGoneError,
  isSandboxGoneError,
  isSandboxOperationOutcomeUnknownError,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { personOf } from "../../../device-access/person-handles.js";
import { ApiError } from "../../../errors.js";
import {
  logRefusal,
  type RefusalReason,
  withRelayIdCollector,
} from "../../../infra/logging/refusal-diagnostics.js";
import type { KernelLogger } from "../../../log.js";
import { SandboxProviderUnreachableError } from "../../../sandbox/unreachable.js";
import { liveCallIdentity } from "../../../tools/call-scope.js";
import { IsolatedGrantUncertain } from "../authorization.js";
import {
  type DeviceAccessReply,
  type DeviceCallIdentity,
  type DevicePersonAt,
  type DeviceRouteMethod,
  INVOCATION_PERSON,
  routeApiFailure,
  START_REVIEW_FAILURE,
} from "../codecs/device-access.js";
import { encodeDeviceBrokerError } from "../codecs/device-provider-errors.js";
import type { CodecScope } from "../codecs/index.js";
import type { Invocation } from "../lanes.js";
import { IsolatedRpcError } from "../rpc.js";

export type BrokerRefusalLogger = Pick<KernelLogger, "warn">;

export function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * Classifies, reads correlation metadata, and logs a broker refusal without ever throwing,
 * so callers can unconditionally run {@link refuse}.
 */
export function recordBrokerRefusal(
  log: BrokerRefusalLogger | undefined,
  stage: "broker.auth" | "broker.device_access",
  scope: Invocation,
  classify: () => RefusalReason | undefined,
  relayId?: string,
): void {
  if (!log) return;
  try {
    let reason: RefusalReason | undefined;
    try {
      reason = classify();
    } catch {
      reason = "CHECK_FAILED";
    }
    if (reason === undefined) return;
    logRefusal(log, {
      stage,
      reason,
      correlationId: scope.refusalCorrelation?.correlationId,
      attempt: scope.refusalCorrelation?.attempt,
      relayId,
    });
  } catch {
    // Classification, correlation lookup, and logging must never alter refusal semantics.
  }
}

function refuseAuth(
  log: BrokerRefusalLogger | undefined,
  scope: Invocation,
  reason: RefusalReason,
): never {
  recordBrokerRefusal(log, "broker.auth", scope, () => reason);
  return refuse();
}

function classifyBrokerRefusal(
  error: unknown,
  scope: Invocation,
  signal: AbortSignal,
  timedOut: boolean,
): RefusalReason | undefined {
  if (timedOut) return "TRANSPORT_UNAVAILABLE";
  if (signal.aborted) {
    return scope.authoritySignal?.aborted ? "GRANT_STALE" : undefined;
  }
  if (
    isDeviceOfflineError(error) ||
    isDialInAnswerTimeoutError(error) ||
    error instanceof DialInStreamElsewhereError ||
    isDeviceRequestNotSent(error) ||
    isSandboxOperationOutcomeUnknownError(error) ||
    error instanceof SandboxProviderUnreachableError
  ) {
    return "TRANSPORT_UNAVAILABLE";
  }
  if (error instanceof IsolatedGrantUncertain) return "GRANT_STALE";
  if (
    isSandboxGoneError(error) ||
    isFileSystemGoneError(error) ||
    isDeviceReplacementRequired(error)
  ) {
    return "IDENTITY_CHANGED";
  }
  if (error instanceof IsolatedRpcError) {
    if (error.code === "cancelled" || error.code === "closed") return undefined;
    if (error.code === "deadline" || error.code === "draining" || error.code === "overloaded") {
      return "TRANSPORT_UNAVAILABLE";
    }
    if (error.code === "refused" && scope.authoritySignal?.aborted) {
      return "GRANT_STALE";
    }
  }
  return "CHECK_FAILED";
}

export type Dispatch = (
  args: unknown[],
  org: string,
  scope: Invocation,
  signal: AbortSignal,
  requester?: CodecScope,
) => unknown;

export interface LiveCall {
  call: ToolCallContext;
  identity: NonNullable<ReturnType<typeof liveCallIdentity>>;
}

/**
 * The invocation's own tool call, live, matching the identity the child passed, in the invocation's
 * org. A route, target or setup invocation has no tool call: tool-scoped methods refuse there. A
 * watcher invocation carries its call as `watchCall`; only `request` (`watch`) accepts it.
 */
export function liveCall(
  scope: Invocation,
  org: string,
  sent: DeviceCallIdentity,
  watch: "refuse" | "accept" = "refuse",
  log?: BrokerRefusalLogger,
): LiveCall {
  const watcher = scope.toolCall === undefined && watch === "accept";
  const call = (watcher ? scope.watchCall : scope.toolCall) as ToolCallContext | undefined;
  if (call === undefined || call === null || typeof call !== "object") {
    return refuseAuth(log, scope, "IDENTITY_CHANGED");
  }
  const identity = liveCallIdentity(call);
  if (
    identity === undefined ||
    (watcher && !identity.watch) ||
    identity.orgId !== org ||
    call.callId !== sent.callId ||
    identity.conversationId !== sent.conversationId
  )
    return refuseAuth(log, scope, "IDENTITY_CHANGED");
  return { call, identity };
}

/**
 * The kernel's own person of a person invocation (5.1e PR 4p), for the reference the child sent:
 * a conversation target call's `PersonReference` (resolved in the dispatch's own lane scope, to
 * the device the dispatch restricts it to), or an org UI action's or query's handle (the child
 * names it {@link INVOCATION_PERSON}). Never in a tool, watcher or route invocation, never in
 * another org, and only while the handle is live. The backend checks the person's own device.
 */
export function personUse(
  scope: Invocation,
  org: string,
  requester: CodecScope | undefined,
  sent: DevicePersonAt,
  log?: BrokerRefusalLogger,
): DevicePersonScope {
  if (
    scope.toolCall !== undefined ||
    scope.watchCall !== undefined ||
    scope.route !== undefined ||
    scope.mode !== "org"
  )
    return refuseAuth(log, scope, "IDENTITY_CHANGED");
  let handle: DevicePersonScope["person"];
  if (scope.target !== undefined) {
    if (requester === undefined || requester.orgId !== org || scope.person !== undefined)
      return refuseAuth(log, scope, "IDENTITY_CHANGED");
    handle = scope.target.person(requester, sent.person, sent.deviceId);
  } else if (scope.person !== undefined && sent.person === INVOCATION_PERSON) {
    if (!(scope.person.deadline > performance.now()))
      return refuseAuth(log, scope, "TRANSPORT_UNAVAILABLE");
    handle = scope.person.handle;
  } else return refuseAuth(log, scope, "IDENTITY_CHANGED");
  const owner = personOf(handle);
  if (owner === null || owner.orgId !== org) return refuseAuth(log, scope, "IDENTITY_CHANGED");
  return { person: handle, deviceId: sent.deviceId };
}

/** The org and account a person invocation runs for (`personalDevices` reads only theirs). */
export function personOwner(
  scope: Invocation,
  org: string,
  requester: CodecScope | undefined,
  log?: BrokerRefusalLogger,
): { orgId: string; accountId: string } {
  if (
    scope.toolCall !== undefined ||
    scope.watchCall !== undefined ||
    scope.route !== undefined ||
    scope.mode !== "org"
  )
    return refuseAuth(log, scope, "IDENTITY_CHANGED");
  let owner: { orgId: string; accountId: string } | null;
  if (scope.target !== undefined) {
    if (requester === undefined || requester.orgId !== org || scope.person !== undefined)
      return refuseAuth(log, scope, "IDENTITY_CHANGED");
    owner = scope.target.owner(requester);
  } else if (scope.person !== undefined && scope.person.deadline > performance.now()) {
    owner = personOf(scope.person.handle);
  } else return refuseAuth(log, scope, "TRANSPORT_UNAVAILABLE");
  if (owner === null || owner.orgId !== org) return refuseAuth(log, scope, "IDENTITY_CHANGED");
  return { orgId: owner.orgId, accountId: owner.accountId };
}

/** The remaining time of the invocation's trusted deadline (`performance.now()` clock). */
export function remainingMs(scope: Invocation, log?: BrokerRefusalLogger): number {
  // a unary route's device access budget bounds it too (5.1e PR 3b), and a UI call's limit
  // (5.1e PR 4p)
  const deadline = Math.min(
    scope.deadline ?? Infinity,
    scope.route?.deadline ?? Infinity,
    scope.person?.deadline ?? Infinity,
  );
  if (!Number.isFinite(deadline)) return refuseAuth(log, scope, "CHECK_FAILED");
  const left = Math.floor(deadline - performance.now());
  return left > 0 ? left : refuseAuth(log, scope, "TRANSPORT_UNAVAILABLE");
}

/**
 * Runs one backend call under the invocation's deadline and signal. A `DeviceAccessError` crosses
 * in its fixed broker form. Every other failure, a missed deadline or an abort refuses with no
 * detail. A late answer is dropped.
 */
export async function answer(
  scope: Invocation,
  signal: AbortSignal,
  run: () => Promise<unknown> | unknown,
  method?: DeviceRouteMethod | "ensureHostService",
  log?: BrokerRefusalLogger,
): Promise<DeviceAccessReply> {
  const ms = remainingMs(scope, log);
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  let timedOut = false;
  let relayId: string | undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new IsolatedRpcError("refused"));
    }, ms);
    stop = () => reject(new IsolatedRpcError("refused"));
    signal.addEventListener("abort", stop, { once: true });
  });
  ended.catch(() => {});
  try {
    const value = await Promise.race([
      Promise.resolve().then(() =>
        withRelayIdCollector((id) => {
          relayId = id;
        }, run),
      ),
      ended,
    ]);
    return value === undefined ? { ok: true } : { ok: true, value };
  } catch (error) {
    if (error instanceof DeviceAccessError) {
      if (
        method === "ensureHostService" &&
        scope.target !== undefined &&
        error.code === "host_consent_missing" &&
        error.details === undefined &&
        error.startReviewRequested === true
      )
        return { ok: false, error: START_REVIEW_FAILURE };
      const failure = encodeDeviceBrokerError(error);
      if (failure.kind === "access") return { ok: false, error: failure };
    }
    if (method !== undefined && method !== "ensureHostService" && error instanceof ApiError) {
      const failure = routeApiFailure(method, error.code);
      if (failure) return { ok: false, error: failure };
    }
    recordBrokerRefusal(
      log,
      "broker.device_access",
      scope,
      () => classifyBrokerRefusal(error, scope, signal, timedOut),
      relayId,
    );
    return refuse();
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener("abort", stop);
  }
}
