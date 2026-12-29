import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { asPlatform } from "../../../infra/database/org-scope.js";
import { linkSignals } from "../../../linked-signal.js";
import { IsolatedGrantUncertain, type IsolatedInvocationGrant } from "../authorization.js";
import { type ChildCallback, deviceControlFor } from "../child-protocol.js";
import type { CodecInvocation } from "../codecs/index.js";
import type { ConnectorPin } from "../connector-adapter.js";
import {
  diagnosticCall,
  publishPreflight,
  stageEnd,
  stageStamp,
  stageStart,
  timeStage,
  tracePreflight,
} from "../diagnostics.js";
import { type AdmissionIdentity, fairnessKey } from "../fair-queue.js";
import {
  type Invocation,
  type IsolatedExtensionQuota,
  type IsolatedLanes,
  IsolatedRejection,
  type ServingRole,
} from "../lanes.js";
import type { IsolationObserver } from "../metrics.js";
import { IsolatedRpcError } from "../rpc.js";
import { runDeviceInvocation } from "./device.js";
import { GatewaySettleTimeout, settleGateway } from "./gateway.js";
import {
  buildInvocationScope,
  type PreflightResult,
  prepareInvocation,
  rejectionTarget,
  requestedRoleFor,
  runPreflightWork,
} from "./preflight.js";
import type {
  Authorize,
  BindDeps,
  CodecCall,
  Effective,
  Meta,
  SendFn,
  SendOptions,
} from "./types.js";

async function executePinnedInvocation<T>(
  lanes: IsolatedLanes,
  pin: ConnectorPin,
  id: string,
  args: Parameters<SendFn>[1],
  codec: CodecInvocation<unknown, unknown> | undefined,
  config: unknown,
  scope: Invocation,
): Promise<T> {
  // a connector session lives in the child that opened it: every call runs on its lane
  const payload = typeof args === "function" ? () => args(codec as never, config) : args;
  if ("lease" in pin) return (await lanes.invokeOn(pin.lease, id, payload, scope)) as T;
  const { codec: _codec, ...admission } = scope;
  const lease = await lanes.leaseSession(admission);
  pin.open(lease);
  return (await lanes.invokeOn(lease, id, payload, scope)) as T;
}

async function executeFunctionInvocation<T>(params: {
  lanes: IsolatedLanes;
  id: string;
  args: (codec: CodecInvocation<unknown, unknown>, effectiveConfig: unknown) => readonly unknown[];
  codec: CodecInvocation<unknown, unknown> | undefined;
  config: unknown;
  scope: Invocation;
  admitted: IsolatedInvocationGrant;
  signal: AbortSignal;
  descriptorKind: ChildCallback["kind"];
  codecCall: CodecCall | undefined;
  onGatewayPending: (pending: Promise<void>) => void;
}): Promise<T> {
  const {
    lanes,
    id,
    args,
    codec,
    config,
    scope,
    admitted,
    signal,
    descriptorKind,
    codecCall,
    onGatewayPending,
  } = params;
  if (!codec) throw new IsolatedRpcError("refused");
  const pending = lanes.invoke(
    id,
    () => (scope.target ? [scope.target.request()] : args(codec, config)),
    scope,
  );
  // codec.run races cancellation, which can win before the lane releases
  // its invocation. A new gateway term must wait for that release.
  if (scope.channel?.method === "connect")
    onGatewayPending(
      pending.then(
        () => {},
        () => {},
      ),
    );
  const result = (await pending) as T;
  if (scope.localRead && (await scope.confirmLocalReadGrant?.()) !== true)
    throw new IsolatedRpcError("refused");
  if (
    (scope.target || scope.channel) &&
    (!(await admitted.confirm?.()) || signal.aborted || admitted.signal.aborted)
  )
    throw new IsolatedRpcError("refused");
  if (descriptorKind === "hook.policy") {
    if (codec.referenceCount !== 0 || signal.aborted) throw new IsolatedRpcError("refused");
    if (!(await admitted.confirm?.()) || signal.aborted || admitted.signal.aborted)
      throw new IsolatedRpcError("refused");
    codec.remainingMs();
  }
  if (codecCall?.confirmResult) {
    await asPlatform("Confirm the classified push delivery", codecCall.confirmResult);
    codec.remainingMs();
  }
  return result;
}

async function dispatchAdmittedInvocation<T>(params: {
  id: string;
  args: Parameters<SendFn>[1];
  meta: Meta;
  setupCheck: boolean;
  pin: ConnectorPin | undefined;
  codecCall: CodecCall | undefined;
  codec: CodecInvocation<unknown, unknown> | undefined;
  factsDeadline: number | undefined;
  orgId: string | undefined;
  config: unknown;
  signal: AbortSignal;
  admitted: IsolatedInvocationGrant;
  lanes: IsolatedLanes;
  scope: Invocation;
  quota: IsolatedExtensionQuota;
  deps: BindDeps;
  descriptorKind: ChildCallback["kind"];
  onGatewayPending: (pending: Promise<void>) => void;
}): Promise<T> {
  const {
    id,
    args,
    meta,
    setupCheck,
    pin,
    codecCall,
    codec,
    factsDeadline,
    orgId,
    config,
    signal,
    admitted,
    lanes,
    scope,
    quota,
    deps,
    descriptorKind,
    onGatewayPending,
  } = params;
  if (pin) return await executePinnedInvocation<T>(lanes, pin, id, args, codec, config, scope);
  // Authority and capacity reads can yield after the first barrier. No lane
  // reservation exists yet. Drop this grant on handoff and start over on B.
  if (!setupCheck && lanes.frozen)
    await lanes.beforeAdmission(signal, codec?.deadline ?? factsDeadline);
  if (codecCall?.device) {
    return await runDeviceInvocation<T>({
      id,
      device: codecCall.device,
      codec,
      orgId,
      codecSinkBudget: deps.codecSinkBudget,
      signal,
      grant: admitted,
      lanes,
      scope,
      quota,
      deviceEngines: deps.deviceEngines,
      deploymentSchema: deps.deploymentSchema,
      config,
    });
  }
  if (codecCall?.storage) {
    if (!codec) throw new IsolatedRpcError("refused");
    const storage = codecCall.storage;
    if (codecCall.method === "list" && deps.storageGate?.isProbe(meta.signal)) {
      const gate = deps.storageGate;
      scope.storageProbe = () => !signal.aborted && gate.isProbe(meta.signal);
    }
    const confirm = async () => (await admitted.confirm?.()) === true && !signal.aborted;
    const reply = await lanes.invoke(id, () => [storage.request(codec, confirm)], scope);
    // Redeem before releasing the grant. No signed result is a lane reply.
    return (await storage.redeem(codec, reply)) as T;
  }
  if (typeof args === "function") {
    return await executeFunctionInvocation<T>({
      lanes,
      id,
      args,
      codec,
      config,
      scope,
      admitted,
      signal,
      descriptorKind,
      codecCall,
      onGatewayPending,
    });
  }
  if (scope.connectionCheck) {
    if (!(await scope.connectionCheck()) || !(await admitted.confirm?.()) || signal.aborted)
      throw new IsolatedRpcError("refused");
    const result = await lanes.invoke(id, args, scope);
    if (!(await scope.connectionCheck()) || !(await admitted.confirm?.()) || signal.aborted)
      throw new IsolatedRpcError("refused");
    return result as T;
  }
  return (await lanes.invoke(id, args, scope)) as T;
}

async function runCodecEnvelope<T>(params: {
  codec: CodecInvocation<unknown, unknown>;
  codecCall: CodecCall | undefined;
  invoke: () => Promise<T>;
  finish: SendOptions<T>["finish"];
  failed: SendOptions<T>["failed"];
  getGatewaySettled: () => Promise<void> | undefined;
  getGatewayAuthority: () => AbortSignal | undefined;
}): Promise<T> {
  const { codec, codecCall, invoke, finish, failed, getGatewaySettled, getGatewayAuthority } =
    params;
  const gatewayFence = (error: unknown) => {
    const authority = getGatewayAuthority();
    const reason = authority?.aborted ? authority.reason : undefined;
    return reason instanceof IsolatedGrantUncertain && !(error instanceof GatewaySettleTimeout)
      ? reason
      : error;
  };
  try {
    try {
      // The device broker owns its codec until the last callback, including cancellation.
      if (codecCall?.device && codecCall.device.call.method !== "report") return await invoke();
      const value = await codec.run(async () => {
        let reply: T;
        try {
          reply = await invoke();
        } catch (error) {
          throw failed ? failed(error, codec) : error;
        }
        return finish ? finish(reply, codec) : reply;
      });
      codec.complete();
      return value;
    } finally {
      codecCall?.storage?.finishedCodec();
      if (codecCall?.device?.hold) codecCall.device.hold.release(() => codec.close());
      else codec.close();
      const settled = getGatewaySettled();
      if (settled) await settleGateway(settled);
    }
  } catch (error) {
    throw gatewayFence(error);
  }
}

function requestPreflightSlot(params: {
  id: string;
  control: ReturnType<typeof deviceControlFor>;
  revision: string;
  orgId: string | undefined;
  role: ServingRole;
  setupCheck: boolean;
  admission: AdmissionIdentity | undefined;
  signal: AbortSignal | undefined;
  deadline: number | undefined;
  pin: ConnectorPin | undefined;
  quota: IsolatedExtensionQuota;
}): (() => void) | Promise<() => void> {
  const {
    id,
    control,
    revision,
    orgId,
    role,
    setupCheck,
    admission,
    signal,
    deadline,
    pin,
    quota,
  } = params;
  if (control && !orgId) throw new IsolatedRpcError("refused");
  if (control && orgId) {
    return quota.admitDevicePreflight(id, control, revision, orgId, signal, deadline);
  }
  return quota.admitPreflight(
    orgId,
    role,
    setupCheck,
    fairnessKey(orgId, admission).principal,
    signal,
    deadline,
    // a call on a session lease runs on the call budget its lease holds
    !(pin && "lease" in pin),
  );
}

function reportPreflightRejection(
  error: unknown,
  preflightTrace: ReturnType<typeof tracePreflight>,
  observer: IsolationObserver | undefined,
  setupCheck: boolean,
  control: ReturnType<typeof deviceControlFor>,
  mode: "deployment" | "org",
  role: ServingRole,
  orgId: string | undefined,
): void {
  if (!(error instanceof IsolatedRejection)) return;
  if (error.reason === "preflight_limit" && preflightTrace) {
    publishPreflight(preflightTrace, "preflight_limit");
  }
  observer?.rejected(
    rejectionTarget(setupCheck, control, mode, role, orgId),
    error.reason,
    error.limit,
    error.preflightCause,
  );
}

export function createRevisionSender(
  ctx: KernelExtensionContext,
  lanes: IsolatedLanes,
  descriptor: ChildCallback,
  effective: Effective,
  authorize: Authorize,
  roles: readonly ServingRole[],
  quota: IsolatedExtensionQuota,
  observer: IsolationObserver | undefined,
  deps: BindDeps,
): SendFn {
  const requested = requestedRoleFor(descriptor.kind);

  return async <T>(
    id: string,
    args: Parameters<SendFn>[1],
    meta: Meta = {},
    options: SendOptions<T> = {},
  ): Promise<T> => {
    const {
      setupCheck = false,
      toolCall,
      dispatchCall = toolCall,
      watchCall,
      orgIngress = false,
      codecCall,
      finish,
      failed,
      exchange,
      pin,
      connectorCall,
    } = options;
    const prepared = prepareInvocation({
      requested,
      roles,
      descriptorKind: descriptor.kind,
      deps,
      meta,
      codecCall,
      dispatchCall,
    });
    const { orgId, role, receivedAt, mode, method, factsDeadline, codec, admission } = prepared;
    let gatewaySettled: Promise<void> | undefined;
    // A gateway term's grant authority: a fence that is not a revocation names itself (#2195)
    // even when it lands before dispatch or races the term's own renewal.
    let gatewayAuthority: AbortSignal | undefined;

    const invoke = async (): Promise<T> => {
      // Reserve against the same callback quota before decrypted config or grant queries can queue.
      let releaseAdmission: () => void;
      // Diagnostics only: the preflight's total time or refusal, for the load harness.
      const preflightTrace = setupCheck ? undefined : tracePreflight(dispatchCall?.callId);
      // Diagnostics only (#1519): the preflight's path stages and the kernel's own PostgreSQL
      // round trips in it, for the load harness; nothing without a subscriber. A call without a
      // tool dispatch (a model stream) is traced under the harness's diagnostic call id.
      const stageId = setupCheck ? undefined : (dispatchCall?.callId ?? diagnosticCall());
      const preflightStage = stageStart(stageId, "preflight");
      // The host bound this device method to the invocation ticket before dispatch.
      // Neither a child descriptor nor an argument can promote ordinary work.
      const control = codecCall?.device && deviceControlFor(id);
      try {
        const slot = requestPreflightSlot({
          id,
          control,
          revision: deps.revision,
          orgId,
          role,
          setupCheck,
          admission,
          signal: meta.signal,
          deadline: codec?.deadline ?? factsDeadline,
          pin,
          quota,
        });
        releaseAdmission =
          slot instanceof Promise ? await timeStage(stageId, "preflight-slot", () => slot) : slot;
      } catch (error) {
        stageEnd(preflightStage);
        reportPreflightRejection(
          error,
          preflightTrace,
          observer,
          setupCheck,
          control,
          mode,
          role,
          orgId,
        );
        throw error;
      }
      let preflight: PreflightResult;
      try {
        preflight = await runPreflightWork({
          ctx,
          lanes,
          effective,
          authorize,
          observer,
          deps,
          meta,
          orgId,
          setupCheck,
          orgIngress,
          codecCall,
          codec,
          factsDeadline,
          pin,
          exchange,
          stageId,
          preflightTrace,
          onGatewayAuthority: (authoritySignal) => {
            gatewayAuthority = authoritySignal;
          },
        });
      } finally {
        releaseAdmission();
        stageEnd(preflightStage);
        if (preflightTrace) publishPreflight(preflightTrace, "admitted");
      }
      const { config, credentialConfig, orgAdmissionPolicy, grant: admitted } = preflight;
      // diagnostics only (#2308): the start of `invoke-scope`, published by the lanes' invoke
      const scopeAt = stageStamp(stageId);
      // The caller's signal may follow long-lived sources: a linked signal for this invocation,
      // detached when it ends. Handles it opened close with the invocation (lanes cleanup).
      // A leased codec call also ends when its revision starts to drain (replaced, upgraded or
      // unloaded): it could otherwise outlast the drain by up to its method limit (3.2e).
      const draining = method?.lease ? ctx.draining : undefined;
      const caller =
        meta.signal || draining
          ? linkSignals([
              admitted.signal,
              meta.signal,
              draining,
              codecCall?.device ? admitted.authoritySignal : undefined,
            ])
          : undefined;
      const signal = caller?.signal ?? admitted.signal;
      const detachStorage = codecCall?.storage?.watchCancellation(signal);
      try {
        codec?.remainingMs();
        // Scheduling identity comes only from trusted tool dispatch metadata. Callback
        // arguments and child frames cannot choose the account or root conversation bucket.
        const scope = buildInvocationScope({
          admission,
          deadline: codec?.deadline ?? factsDeadline,
          stageId,
          dispatchCall,
          scopeAt,
          orgAdmissionPolicy,
          orgId,
          role,
          setupCheck,
          mode,
          codecCall,
          deps,
          config,
          credentialConfig,
          signal,
          admitted,
          toolCall,
          watchCall,
          receivedAt,
          codec,
          exchange,
          connectorCall,
          method,
        });
        return await dispatchAdmittedInvocation<T>({
          id,
          args,
          meta,
          setupCheck,
          pin,
          codecCall,
          codec,
          factsDeadline,
          orgId,
          config,
          signal,
          admitted,
          lanes,
          scope,
          quota,
          deps,
          descriptorKind: descriptor.kind,
          onGatewayPending: (pending) => {
            gatewaySettled = pending;
          },
        });
      } finally {
        const end = () => {
          detachStorage?.();
          caller?.dispose();
          admitted.release();
        };
        // A held device stream keeps the grant and its signals until it closes.
        if (codecCall?.device?.hold) codecCall.device.hold.release(end);
        else end();
      }
    };

    if (!codec) return invoke();
    return runCodecEnvelope({
      codec,
      codecCall,
      invoke,
      finish,
      failed,
      getGatewaySettled: () => gatewaySettled,
      getGatewayAuthority: () => gatewayAuthority,
    });
  };
}
