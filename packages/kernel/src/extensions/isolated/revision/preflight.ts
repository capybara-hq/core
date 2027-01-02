import { randomUUID } from "node:crypto";
import type { ToolCallContext } from "@capybara-hq/plugin-sdk";
import { withoutSecrets } from "../../../config/fields.js";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { currentScope, withOrgScope } from "../../../infra/database/org-scope.js";
import { currentExternalCallCorrelation } from "../../../infra/logging/refusal-diagnostics.js";
import { linkSignals } from "../../../linked-signal.js";
import { logContext } from "../../../log-context.js";
import { platformHiddenPaths } from "../../../net/platform-routes.js";
import { withoutPaths } from "../../../push/credential-mask.js";
import { callScopeOf } from "../../../tools/call-scope.js";
import type { IsolatedInvocationGrant } from "../authorization.js";
import type { ChildCallback } from "../child-protocol.js";
import {
  CODEC_RPC_CEILING_MS,
  CodecInvocation,
  type CodecMethod,
  type CodecSinkBudget,
} from "../codecs/index.js";
import { LANE_COLD_START_BUDGET_MS } from "../cold-start.js";
import type { ConnectorPin } from "../connector-adapter.js";
import type { CredentialConfig } from "../credential-broker.js";
import {
  stageEnd,
  stageStart,
  timeGrantCheck,
  timeStage,
  traceKernelQueries,
  type tracePreflight,
} from "../diagnostics.js";
import type { AdmissionIdentity, OrgAdmissionPolicy } from "../fair-queue.js";
import type {
  Invocation,
  IsolatedConnectorCallScope,
  IsolatedLanes,
  ServingRole,
} from "../lanes.js";
import type { IsolationObserver } from "../metrics.js";
import { IsolatedRpcError, MAX_RPC_LEASE_MS } from "../rpc.js";
import { TargetExchange } from "../target-exchange.js";
import { codecRegistry } from "./registration.js";
import {
  type Authorize,
  type BindDeps,
  type CodecCall,
  type Effective,
  type Meta,
  readBoundedAdmissionPolicy,
  type SendExchange,
} from "./types.js";

export function requestedRoleFor(kind: ChildCallback["kind"]): ServingRole | undefined {
  if (kind === "queue" || kind === "service.event") return "worker";
  if (kind.startsWith("ui.") || kind === "setup.check") return "api";
  return undefined;
}

function resolveRole(
  requested: ServingRole | undefined,
  allowedRoles: readonly ServingRole[],
  codecCall: CodecCall | undefined,
): ServingRole | undefined {
  if (requested !== undefined) return requested;
  const context = logContext();
  if (context?.queue && (!codecCall || allowedRoles.includes("worker"))) return "worker";
  if (context?.reqId && allowedRoles.includes("api")) return "api";
  if (allowedRoles.includes("worker")) return "worker";
  return allowedRoles[0];
}

function resolveMaxReferences(codecCall: CodecCall | undefined): number {
  if (codecCall?.target) return 3;
  if (codecCall?.credentialOperation) return 16;
  if (codecCall?.device?.hold) return 4;
  return 1;
}

function createCodecInvocation(
  method: CodecMethod,
  mode: "deployment" | "org",
  orgId: string | undefined,
  role: ServingRole,
  revision: string,
  receivedAt: number,
  deadlineAt: number | undefined,
  codecCall: CodecCall | undefined,
  codecSinkBudget: CodecSinkBudget | undefined,
  signal: AbortSignal | undefined,
): CodecInvocation<unknown, unknown> {
  // The method limit (maxTimeoutMs) starts at the ready lane (#1519). Everything before it (the
  // preflight slot, the config and grant checks, the admission queue, a lane start) shares one
  // budget, LANE_COLD_START_BUDGET_MS from here, capped by the parent deadline: the room
  // `isolatedCallBudget` gives a caller on top of the method limit, so the whole call fits the
  // caller's own limit (at most that budget plus maxTimeoutMs).
  // The preflight and admission queues wait at most that long (admission also at most
  // maxQueueWaitMs), the bound every other isolated call already queues under; their entry and
  // per-principal limits are unchanged, so a queued codec call holds no more than one entry for
  // no longer than any other call. The extension's own work still gets only maxTimeoutMs.
  return new CodecInvocation<unknown, unknown>(
    { invocation: randomUUID(), mode, orgId, role, revision },
    {
      maxTimeoutMs: method.maxTimeoutMs,
      // a unary method within the RPC ceiling; a leased one (3.2e) within its lane start
      // budget plus its method limit; either way within the caller's own deadline
      parentDeadline: Math.min(
        codecCall?.deadline ?? Infinity,
        deadlineAt ?? Infinity,
        receivedAt +
          (method.lease ? LANE_COLD_START_BUDGET_MS + method.maxTimeoutMs : CODEC_RPC_CEILING_MS),
      ),
      // A target delivery needs person and mirror references, plus one pull handle
      // when the escaped request exceeds the inline frame budget.
      // A device stream holds its read, send and close tickets and one pull handle.
      maxReferences: resolveMaxReferences(codecCall),
      laneStartBudgetMs: LANE_COLD_START_BUDGET_MS,
      ...(codecCall?.sinkBytes !== undefined && { sinkBytes: codecCall.sinkBytes }),
      ...(codecSinkBudget && { sinkBudget: codecSinkBudget }),
      ...(codecCall?.netFetchLimit !== undefined && {
        netFetchLimit: codecCall.netFetchLimit,
      }),
      ...(signal && { signal }),
    },
  );
}

export interface PreparedInvocation {
  orgId: string | undefined;
  role: ServingRole;
  receivedAt: number;
  mode: "deployment" | "org";
  method: CodecMethod | undefined;
  factsDeadline: number | undefined;
  codec: CodecInvocation<unknown, unknown> | undefined;
  admission: AdmissionIdentity | undefined;
}

export function prepareInvocation(params: {
  requested: ServingRole | undefined;
  roles: readonly ServingRole[];
  descriptorKind: ChildCallback["kind"];
  deps: BindDeps;
  meta: Meta;
  codecCall: CodecCall | undefined;
  dispatchCall: ToolCallContext | undefined;
}): PreparedInvocation {
  const { requested, roles, descriptorKind, deps, meta, codecCall, dispatchCall } = params;
  const ambient = currentScope();
  const orgId = codecCall?.deployment
    ? undefined
    : (meta.orgId ?? (ambient?.kind === "org" ? ambient.orgId : undefined));
  if (!codecCall?.deployment && ambient?.kind === "org" && orgId !== ambient.orgId) {
    throw new IsolatedRpcError("refused");
  }
  const allowedRoles = codecCall ? roles.filter((r) => codecCall.roles.includes(r)) : roles;
  const role = resolveRole(requested, allowedRoles, codecCall);
  if (!role || !allowedRoles.includes(role) || meta.signal?.aborted) {
    throw new IsolatedRpcError("refused");
  }
  const receivedAt = performance.now();
  const mode = orgId === undefined ? "deployment" : "org";
  const method: CodecMethod | undefined =
    descriptorKind === "hook.policy"
      ? { maxTimeoutMs: CODEC_RPC_CEILING_MS }
      : codecCall && codecRegistry.get(codecCall.point)?.methods[codecCall.method];
  if (codecCall && (!method || (!codecCall.deployment && orgId === undefined))) {
    throw new IsolatedRpcError("refused");
  }
  const facts = dispatchCall && callScopeOf(dispatchCall)?.facts;
  const codec = method
    ? createCodecInvocation(
        method,
        mode,
        orgId,
        role,
        deps.revision,
        receivedAt,
        facts?.deadlineAt,
        codecCall,
        deps.codecSinkBudget,
        meta.signal,
      )
    : undefined;
  // Scheduling identity comes only from trusted tool dispatch metadata, or from the kernel's own
  // codec call (an identity-source sign-in).
  const admission: AdmissionIdentity | undefined = dispatchCall
    ? {
        accountId: facts?.unattended ? dispatchCall.ownerAccountId : dispatchCall.accountId,
        conversationId: dispatchCall.rootConversationId,
      }
    : codecCall?.admission;
  return {
    orgId,
    role,
    receivedAt,
    mode,
    method,
    factsDeadline: facts?.deadlineAt,
    codec,
    admission,
  };
}

export function rejectionTarget(
  setupCheck: boolean,
  control: unknown,
  mode: "deployment" | "org",
  role: ServingRole,
  orgId: string | undefined,
): Parameters<IsolationObserver["rejected"]>[0] {
  if (setupCheck) return { laneClass: "control", mode: "setupCheck", role: "none", orgId };
  return { laneClass: control ? "control" : "standard", mode, role, orgId };
}

export interface PreflightResult {
  config: unknown;
  credentialConfig: CredentialConfig | undefined;
  orgAdmissionPolicy: OrgAdmissionPolicy | undefined;
  grant: IsolatedInvocationGrant;
}

export interface PreflightParams {
  ctx: KernelExtensionContext;
  lanes: IsolatedLanes;
  effective: Effective;
  authorize: Authorize;
  observer: IsolationObserver | undefined;
  deps: BindDeps;
  meta: Meta;
  orgId: string | undefined;
  setupCheck: boolean;
  orgIngress: boolean;
  codecCall: CodecCall | undefined;
  codec: CodecInvocation<unknown, unknown> | undefined;
  factsDeadline: number | undefined;
  pin: ConnectorPin | undefined;
  exchange: SendExchange | undefined;
  stageId: string | undefined;
  preflightTrace: ReturnType<typeof tracePreflight>;
  onGatewayAuthority: (signal: AbortSignal | undefined) => void;
}

async function resolveConfigForPreflight(
  params: PreflightParams,
): Promise<{ config: unknown; credentialConfig: CredentialConfig | undefined }> {
  const { meta, orgId, setupCheck, orgIngress, codecCall, codec, effective, stageId, deps } =
    params;
  if (codecCall?.credentialOperation && orgId !== undefined) {
    const resolved = await timeStage(stageId, "config-resolution", () =>
      withOrgScope(orgId, () => effective(orgId)),
    );
    codec?.remainingMs();
    if (
      !resolved.ok ||
      meta.signal?.aborted ||
      (!resolved.source && deps.manifest.permissions?.credentialPlacements?.length)
    )
      throw new IsolatedRpcError("refused");
    const config = resolved.config;
    const credentialConfig = resolved.source
      ? { operation: codecCall.credentialOperation, config, source: resolved.source }
      : undefined;
    return { config, credentialConfig };
  }
  if (orgId !== undefined && !setupCheck && !Object.hasOwn(meta, "config")) {
    // A dispatcher with a resolved snapshot supplies it, even when it is undefined.
    if (!orgIngress) throw new IsolatedRpcError("refused");
    const resolved = await timeStage(stageId, "config-resolution", () =>
      withOrgScope(orgId, () => effective(orgId)),
    );
    codec?.remainingMs();
    if (!resolved.ok || meta.signal?.aborted) throw new IsolatedRpcError("refused");
    return { config: resolved.config, credentialConfig: undefined };
  }
  return { config: meta.config, credentialConfig: undefined };
}

async function readAdmissionPolicyForPreflight(
  params: PreflightParams,
  grant: IsolatedInvocationGrant,
  orgId: string,
  readPolicy: NonNullable<BindDeps["readOrgAdmissionPolicy"]>,
): Promise<OrgAdmissionPolicy | undefined> {
  const { ctx, observer, deps, meta, codec, factsDeadline, stageId, preflightTrace } = params;
  // Capacity reads may call through to PostgreSQL when the cache is unavailable.
  const read = linkSignals([grant.signal, meta.signal, codec?.signal]);
  let policyStart: number | undefined;
  const policyStage = stageStart(stageId, "policy-read");
  try {
    return await readBoundedAdmissionPolicy(
      () => {
        if (preflightTrace) policyStart = performance.now();
        return readPolicy(orgId);
      },
      read.signal,
      codec?.deadline ?? factsDeadline,
      deps.manifest.name,
      ctx.log,
      observer,
    );
  } finally {
    read.dispose();
    stageEnd(policyStage);
    if (preflightTrace && policyStart !== undefined)
      preflightTrace.policyMs = performance.now() - policyStart;
  }
}

export async function runPreflightWork(params: PreflightParams): Promise<PreflightResult> {
  const {
    lanes,
    authorize,
    deps,
    meta,
    orgId,
    setupCheck,
    codecCall,
    codec,
    factsDeadline,
    pin,
    exchange,
    stageId,
    preflightTrace,
    onGatewayAuthority,
  } = params;
  let config = meta.config;
  let credentialConfig: CredentialConfig | undefined;
  let orgAdmissionPolicy: OrgAdmissionPolicy | undefined;
  let grant: IsolatedInvocationGrant | undefined;
  try {
    await traceKernelQueries(stageId, async () => {
      if (
        (codecCall?.credentialOperation && orgId !== undefined) ||
        (orgId !== undefined && !setupCheck && !Object.hasOwn(meta, "config"))
      ) {
        const resolved = await resolveConfigForPreflight(params);
        config = resolved.config;
        credentialConfig = resolved.credentialConfig;
      }
      if (lanes.frozen) {
        const deadline = codec?.deadline ?? factsDeadline;
        if (pin || setupCheck) await lanes.waitForDecision(meta.signal, deadline);
        else await lanes.beforeAdmission(meta.signal, deadline);
      }
      grant = await timeStage(stageId, "grant-check", () =>
        preflightTrace
          ? timeGrantCheck(preflightTrace, () =>
              authorize(orgId, codecCall?.storage ? { signal: meta.signal } : undefined),
            )
          : authorize(orgId, codecCall?.storage ? { signal: meta.signal } : undefined),
      );
      // Record it before the admission policy read: a fence during that read names itself too.
      if (grant && exchange?.channel?.method === "connect")
        onGatewayAuthority(grant.authoritySignal);
      if (grant && orgId !== undefined && !setupCheck && deps.readOrgAdmissionPolicy) {
        orgAdmissionPolicy = await readAdmissionPolicyForPreflight(
          params,
          grant,
          orgId,
          deps.readOrgAdmissionPolicy,
        );
      }
    });
  } catch (error) {
    // Dispatch takes ownership only after preflight succeeds.
    grant?.release();
    throw error;
  }
  if (!grant) throw new IsolatedRpcError("refused");
  return { config, credentialConfig, orgAdmissionPolicy, grant };
}

export function buildInvocationScope(params: {
  admission: AdmissionIdentity | undefined;
  deadline: number | undefined;
  stageId: string | undefined;
  dispatchCall: ToolCallContext | undefined;
  scopeAt: number | undefined;
  orgAdmissionPolicy: OrgAdmissionPolicy | undefined;
  orgId: string | undefined;
  role: ServingRole;
  setupCheck: boolean;
  mode: "deployment" | "org";
  codecCall: CodecCall | undefined;
  deps: BindDeps;
  config: unknown;
  credentialConfig: CredentialConfig | undefined;
  signal: AbortSignal;
  admitted: IsolatedInvocationGrant;
  toolCall: ToolCallContext | undefined;
  watchCall: ToolCallContext | undefined;
  receivedAt: number;
  codec: CodecInvocation<unknown, unknown> | undefined;
  exchange: SendExchange | undefined;
  connectorCall: IsolatedConnectorCallScope | undefined;
  method: CodecMethod | undefined;
}): Invocation {
  const {
    admission,
    deadline,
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
  } = params;
  const refusalCorrelation = currentExternalCallCorrelation();
  return {
    admission,
    deadline,
    diagnosticCallId: stageId ?? dispatchCall?.callId,
    ...(refusalCorrelation !== undefined && { refusalCorrelation }),
    ...(scopeAt !== undefined && { diagnosticScopeAt: scopeAt }),
    orgAdmissionPolicy,
    orgId,
    role,
    mode: setupCheck ? "setupCheck" : mode,
    // the isolated tier hands an extension no secret value (3.3a): a brokered secret reaches
    // a request only through its broker; the rest of the config travels as is
    config:
      codecCall?.device || codecCall?.credentialOperation
        ? {}
        : withoutPaths(
            withoutSecrets(deps.deploymentSchema, config),
            platformHiddenPaths(deps.manifest.name, deps.manifest.permissions, true),
          ),
    ...(credentialConfig && { credentialConfig }),
    signal,
    authoritySignal: admitted.authoritySignal,
    toolCall,
    ...(watchCall !== undefined && toolCall === undefined && { watchCall }),
    receivedAt,
    grantChecked: admitted.checked === true,
    ...(codec && { codec }),
    ...(codec &&
      codecCall?.target && {
        target: new TargetExchange(
          codec,
          codecCall.target,
          deps.manifest.name,
          signal,
          deps.codecSinkBudget,
        ),
      }),
    ...(codecCall?.providerProbe && { providerProbe: true }),
    ...(codecCall?.privateSearch && { privateSearch: true }),
    ...exchange,
    ...(exchange?.localRead && {
      confirmLocalReadGrant: async () =>
        !signal.aborted &&
        (await admitted.confirm?.("sameEpoch")) === true &&
        !admitted.signal.aborted &&
        !signal.aborted,
    }),
    ...(exchange?.channel && {
      channelConfirm: async () =>
        !signal.aborted && (await admitted.confirm?.()) === true && !signal.aborted,
    }),
    ...(connectorCall && { connector: connectorCall }),
    // a leased codec method holds a stream slot under an RPC lease bounded by the codec
    // deadline (the lane renews it; the codec ends it at its deadline)
    ...(method?.lease && {
      work: "stream" as const,
      lease: {
        hardMs: Math.min(LANE_COLD_START_BUDGET_MS + method.maxTimeoutMs, MAX_RPC_LEASE_MS),
      },
    }),
  };
}
