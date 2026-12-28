import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  extensionPointRefs,
  type ImageGenerateResult,
  type Logger,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCallOptions,
  type ModelEmbeddingInfo,
  type ModelInfo,
  type PluginExtensionSection,
  type StaticExtensionManifest,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import { logContext } from "../../log-context.js";
import { modelSchedulingForRun } from "../../runtime/run-execution.js";
import { untilAborted } from "../../until-aborted.js";
import type { ExtensionPackageSection } from "../package.js";
import type { RevisionIdentity } from "../revision-grants.js";
import { type IsolatedSectionGrant, isolatedDeploymentSchema } from "./admission.js";
import {
  type GrantUncertainReason,
  IsolatedGrantUncertain,
  type IsolatedInvocationGrant,
} from "./authorization.js";
import { ISOLATED_MODEL_UPLOAD_BYTES } from "./child-protocol.js";
import { CodecInvocation, type CodecSinkBudget } from "./codecs/index.js";
import { checkModelCancellation } from "./codecs/model-cancellation.js";
import { modelError, transportFailure } from "./codecs/model-events.js";
import { ModelInputs } from "./codecs/model-input.js";
import { bindModelProvider } from "./codecs/model-provider.js";
import { chatRequest, resultRequest } from "./codecs/model-request.js";
import { MODEL_TRANSFERS, REVIEWED_SHA512 } from "./codecs/model-transfer.js";
import { LANE_COLD_START_BUDGET_MS } from "./cold-start.js";
import type { WorkspaceBinding } from "./credential-broker.js";
import { diagnosticCall, stageEnd, stageStart, timeStage } from "./diagnostics.js";
import { fairnessKey, type OrgAdmissionPolicy } from "./fair-queue.js";
import type { IsolatedExtensionQuota, IsolatedLanes, ServingRole } from "./lanes.js";
import { type ModelCredentialConfig, projectModelConfig } from "./model-credentials.js";
import { type ModelGateway, ModelRouteEvidence } from "./model-gateway.js";
import { MODEL_RESOLUTION, type ModelResolution } from "./model-resolution.js";
import { IsolatedRpcError } from "./rpc-frame.js";
import type { StreamConsumer } from "./rpc-stream.js";

type Options = ModelCallOptions & { [MODEL_RESOLUTION]?: ModelResolution };
export type Method = "listModels" | "stream" | "embed" | "generateImage";
/** What the kernel side of an isolated model provider takes from its revision's host. */
export interface IsolatedModelHost {
  modelGateway?: ModelGateway | undefined;
  revision: string;
  roles: readonly ServingRole[];
  quota: IsolatedExtensionQuota;
  budget: CodecSinkBudget;
  draining: AbortSignal;
  authorize(orgId?: string): Promise<IsolatedInvocationGrant | undefined>;
  config(orgId?: string): Promise<{ ok: boolean; config?: unknown; source?: string }>;
  /** Where a refused call's bounded reason is logged ({@link IsolatedModelRefusal}). */
  log?: Pick<Logger, "warn"> | undefined;
  policy?(
    orgId: string,
    signal: AbortSignal,
    deadline: number,
  ): Promise<OrgAdmissionPolicy | undefined>;
}

/**
 * Why an isolated model provider refused a call: a fixed set, so the reason can be logged and
 * shown to a caller without carrying any request content (#1519).
 */
export type ModelRefusalReason =
  | "role"
  | "credential_source"
  | "credential_scope"
  | "model_info"
  | "resolution"
  | "transfer_limit"
  | "revision_digest"
  | "call_shape"
  | "run_scheduling"
  | "load_member"
  | "grant"
  | "config_changed"
  | "credential_schema"
  | "media_facts"
  | "image_info"
  | "embedding_info";

/** `agent.model_unavailable` with the refusal's bounded reason, in the message and on `reason`. */
export class IsolatedModelRefusal extends ApiError {
  constructor(readonly reason: ModelRefusalReason) {
    super("agent.model_unavailable", `Isolated model provider unavailable (${reason})`);
  }
}

function refused(reason: ModelRefusalReason): never {
  throw new IsolatedModelRefusal(reason);
}

/** A refusal outside a dispatched call (registration or the provider methods), logged here. */
function refusedLogged(host: IsolatedModelHost, method: string, reason: ModelRefusalReason): never {
  const refusal = new IsolatedModelRefusal(reason);
  noteRefusal(host, method, refusal);
  throw refusal;
}

/**
 * Logs a refusal's reason, where the host is known; other errors pass through unlogged. Each
 * refusal is logged once: {@link dispatch} sees only those thrown before the call starts, the call's
 * own catch only those inside it (keep it so if `dispatchCall` becomes async).
 */
function noteRefusal(host: IsolatedModelHost, method: string, error: unknown): void {
  if (error instanceof IsolatedModelRefusal)
    host.log?.warn("Isolated model provider refused a call", {
      revision: host.revision,
      method,
      reason: error.reason,
    });
}

/** A listing's own limit: finite and positive (`models.listTimeoutMs`). */
function validListingLimit(limit: number | undefined): limit is number {
  return limit !== undefined && Number.isFinite(limit) && limit > 0;
}

/**
 * The child's limit from its ready lane: a listing's own configured limit (`models.listTimeoutMs`;
 * the cold start budget covers only the lane start, #1519; a listing without one is refused, never
 * given a wider ceiling), else a streamed transfer's limit, else the unary ceiling. A listing's
 * result is itself a streamed transfer (`MODEL_TRANSFERS`), so its own limit is checked first.
 */
export function methodLimitMs(
  method: Method,
  resolution: ModelResolution,
  max: number,
  stream: boolean,
): number {
  if (method === "listModels") {
    const limit = resolution.limitMs;
    // dispatch refuses such a listing at its entry first; this guards a direct call
    if (!validListingLimit(limit)) refused("call_shape");
    return limit;
  }
  return stream ? max : 60000;
}

/** A grant that could not be confirmed is no decision, never a credential problem (#2195). */
function unconfirmed(reason: GrantUncertainReason): never {
  throw new ApiError(
    "agent.model_unavailable",
    `Isolated model provider unavailable: grant unconfirmed (${reason})`,
    [{ reason }],
  );
}

/** The selection is local to one registry call. No RPC input can choose the role or deployment scope. */
function servingRole(roles: readonly ServingRole[]): ServingRole {
  const context = logContext();
  let role: ServingRole | undefined;
  if (context?.queue) {
    role = "worker";
  } else if (context?.reqId) {
    role = "api";
  } else if (roles.includes("worker")) {
    role = "worker";
  } else {
    role = roles[0];
  }
  if (!role || !roles.includes(role)) refused("role");
  return role;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Projection = (config: ModelCredentialConfig) => ReturnType<typeof projectModelConfig>;

// The scope, operation and endpoint selector come from the registry and host only.
// Keep the effective snapshot on the bound invocation, never in the RPC arguments.
function credentialCall(
  method: Method,
  resolution: ModelResolution,
  snapshot: { source?: string; config?: unknown },
): ModelCredentialConfig {
  const { source, config } = snapshot;
  if (source !== "platform" && source !== "copy") refused("credential_source");
  if (resolution.scope === "platform") {
    if (method !== "listModels" || source !== "platform") refused("credential_scope");
    return { scope: "platform", source, config, operation: "model-provider.listModels" };
  }
  const orgId = resolution.orgId;
  if (method === "listModels")
    return { scope: "org", orgId, source, config, operation: "model-provider.listModels" };
  if (!resolution.info) refused("model_info");
  return {
    scope: "org",
    orgId,
    source,
    config,
    operation: `model-provider.${method}`,
    model: resolution.info.id,
    uploadBytes: ISOLATED_MODEL_UPLOAD_BYTES,
  };
}

/** {@link dispatchCall}, with a refusal before the call starts logged as well. */
function dispatch(...args: Parameters<typeof dispatchCall>): ReturnType<typeof dispatchCall> {
  try {
    return dispatchCall(...args);
  } catch (error) {
    noteRefusal(args[0], args[2], error);
    throw error;
  }
}

function validateDispatchShape(
  method: Method,
  opts: Options,
  resolution: ModelResolution,
  ambient: ReturnType<typeof currentScope>,
): AbortSignal {
  const orgId = opts.orgId;
  if (!opts.signal) refused("call_shape");
  // a listing carries its deadline and its own limit (refused here, logged by dispatch)
  if (method === "listModels") {
    if (!Number.isFinite(resolution.deadline) || !validListingLimit(resolution.limitMs))
      refused("call_shape");
  } else if (!resolution.info) {
    refused("call_shape");
  }
  if (resolution.scope === "platform") {
    if (orgId !== undefined || method !== "listModels") refused("call_shape");
  } else if (!orgId || orgId !== resolution.orgId) {
    refused("call_shape");
  }
  if (orgId !== undefined && !orgId) refused("call_shape");
  if (ambient?.kind === "org" && ambient.orgId !== orgId) refused("call_shape");
  return opts.signal;
}

async function acquireModelGrant(
  stageId: string | undefined,
  host: IsolatedModelHost,
  orgId: string | undefined,
  live: AbortSignal,
): Promise<IsolatedInvocationGrant> {
  const pending = timeStage(stageId, "grant-check", () => host.authorize(orgId));
  let grant: IsolatedInvocationGrant | undefined;
  try {
    grant = await untilAborted(pending, live);
  } catch (error) {
    void pending.then(
      (late) => late?.release(),
      () => {},
    );
    if (error instanceof IsolatedGrantUncertain) unconfirmed(error.reason);
    throw error;
  }
  if (!grant) refused("grant");
  return grant;
}

function buildConfigVerifier(
  original: IsolatedInvocationGrant,
  snapshot: unknown,
  config: () => Promise<unknown>,
  check: () => void,
  lifetime: ReturnType<typeof linkSignals>,
): (binding?: WorkspaceBinding) => Promise<void> {
  const live = lifetime.signal;
  return async (binding) => {
    try {
      check();
      const current = await untilAborted(config(), live);
      check();
      if (!isDeepStrictEqual(snapshot, current)) {
        binding?.refused("workspace_config");
        lifetime.abort(new IsolatedRpcError("cancelled"));
      } else if (
        !original.confirm ||
        !(await untilAborted(original.confirm(binding?.epoch), live))
      ) {
        check();
        binding?.refused("workspace_epoch");
        lifetime.abort(new IsolatedRpcError("cancelled"));
      }
      check();
    } catch (error) {
      if (!live.aborted) lifetime.abort(new IsolatedRpcError("cancelled"));
      checkModelCancellation(live);
      throw error;
    }
  };
}

function dispatchCall(
  host: IsolatedModelHost,
  lanes: IsolatedLanes,
  method: Method,
  opts: Options,
  project: Projection | undefined,
  plugin: string,
  readLoadMember?: () => Readonly<{ orgId: string; accountId: string }> | undefined,
) {
  const resolution = opts[MODEL_RESOLUTION] ?? refused("resolution");
  const orgId = opts.orgId;
  const ambient = currentScope();
  const max = MODEL_TRANSFERS.get(`model.${method}`) ?? refused("transfer_limit");
  const sha512 = lanes.modelDigest ?? refused("revision_digest");
  const signal = validateDispatchShape(method, opts, resolution, ambient);
  // Capture at invocation, never on a provider shared by calls or on a catalog refresh.
  const scheduling = method === "listModels" ? undefined : modelSchedulingForRun();
  // Diagnostics only (#1519): a model call has no tool dispatch, so the load harness traces it
  // under its own diagnostic call id; undefined (no read) without a stage subscriber.
  const stageId = diagnosticCall();
  if (
    scheduling &&
    (ambient?.kind !== "org" || scheduling.claim.orgId !== orgId || !scheduling.live())
  )
    refused("run_scheduling");
  // A real claim wins even when its account is absent. The load driver runs outside a claim.
  const member = !scheduling && method === "stream" ? readLoadMember?.() : undefined;
  if (member && (!member.accountId || member.orgId !== orgId || ambient?.kind !== "org"))
    refused("load_member");
  const admission =
    scheduling?.admission ?? (member && Object.freeze({ accountId: member.accountId }));
  const role = servingRole(host.roles);
  const started = performance.now();
  const deadline = Math.min(started + max, resolution.deadline ?? Infinity);
  const mode = orgId === undefined ? ("deployment" as const) : ("org" as const);
  const inputs = new ModelInputs(host.budget);
  const done = deferred<void>();
  const routeEvidence =
    method === "stream" && host.modelGateway ? new ModelRouteEvidence() : undefined;
  // Keep the issuing grant and lane reservation through codec validation. The RPC reply
  // resolves the reader, and only close() releases the lane's settlement barrier.
  let cancellation: AbortSignal | undefined;
  let authority: AbortSignal | undefined;
  let cutoff = deadline;
  let settlementError: unknown;
  let verify: ((binding?: WorkspaceBinding) => Promise<void>) | undefined;
  let settled: Promise<void> | undefined;
  const confirm = async (binding?: WorkspaceBinding) => {
    if (cancellation) checkModelCancellation(cancellation);
    if (!verify) throw modelError("aborted");
    await verify(binding);
  };
  async function send(input: unknown, signal: AbortSignal, stream?: StreamConsumer) {
    const reply = deferred<unknown>();
    const codec = new CodecInvocation(
      { invocation: randomUUID(), mode, orgId, role, revision: host.revision },
      {
        parentDeadline: deadline,
        maxTimeoutMs: methodLimitMs(method, resolution, max, !!stream),
        maxReferences: project ? 16 : 0,
        laneStartBudgetMs: LANE_COLD_START_BUDGET_MS,
      },
    );
    const lifetime = linkSignals([signal, host.draining, codec.signal]);
    const live = lifetime.signal;
    cancellation = live;
    let grant: IsolatedInvocationGrant | undefined;
    let credentialConfig: ModelCredentialConfig | undefined;
    let view: ReturnType<typeof projectModelConfig> | undefined;
    const check = () => {
      checkModelCancellation(live);
      if (scheduling && !scheduling.live()) refused("run_scheduling");
      codec.remainingMs();
    };
    const config = () => (orgId ? withOrgScope(orgId, () => host.config(orgId)) : host.config());
    async function run() {
      // the preflight's path stages, as a tool call's (revision.ts); nothing when untraced
      let preflightStage = stageStart(stageId, "preflight");
      const endPreflight = () => {
        stageEnd(preflightStage);
        preflightStage = undefined;
      };
      try {
        check();
        const slot = await host.quota.admitPreflight(
          orgId,
          role,
          false,
          fairnessKey(orgId, admission).principal,
          live,
          codec.deadline,
          true,
        );
        let orgAdmissionPolicy: OrgAdmissionPolicy | undefined;
        try {
          check();
          grant = await acquireModelGrant(stageId, host, orgId, live);
          lifetime.follow(grant.signal);
          authority = grant.authoritySignal;
          lifetime.follow(authority);
          check();
          const initial = await untilAborted(config(), live);
          check();
          if (!initial.ok || !isDeepStrictEqual(initial.config, opts.config))
            refused("config_changed");
          const snapshot = structuredClone(initial);
          if (project) {
            credentialConfig = credentialCall(method, resolution, snapshot);
            view = project(credentialConfig);
            if (method === "listModels" && opts.arkDiscovery)
              view.credentialPresent["ark-v1:ListEndpoints"] = opts.arkDiscovery.present;
            if (host.modelGateway) view.config = host.modelGateway.project(view.config);
          }
          verify = buildConfigVerifier(grant, snapshot, config, check, lifetime);
          if (orgId && host.policy) {
            const read = host.policy;
            orgAdmissionPolicy = await timeStage(stageId, "policy-read", () =>
              untilAborted(read(orgId, live, codec.deadline), live),
            );
          }
        } finally {
          slot();
          endPreflight();
        }
        check();
        if (lanes.frozen) await lanes.beforeAdmission(live, codec.deadline);
        await lanes.invoke(
          `model-provider.${method}`,
          [input, view ?? { config: {}, credentialPresent: {} }],
          {
            role,
            mode,
            orgId,
            ...(credentialConfig && { credentialConfig }),
            ...(method === "listModels" &&
              opts.arkDiscovery && { arkDiscovery: opts.arkDiscovery }),
            signal: live,
            codec,
            admission,
            ...(stageId !== undefined && { diagnosticCallId: stageId }),
            orgAdmissionPolicy,
            receivedAt: started,
            authoritySignal: grant.authoritySignal,
            grantChecked: grant.checked === true,
            ...(stream && { work: "stream", lease: { hardMs: max } }),
            model: {
              method: `model.${method}`,
              ...(routeEvidence && { routeEvidence }),
              sha512,
              ...(method === "stream" &&
                resolution.idleMs !== undefined && {
                  idleMs: resolution.info?.streamIdleTimeoutMs ?? resolution.idleMs,
                }),
              confirm,
              read: (payload) => {
                check();
                return inputs.read(payload);
              },
              ...(stream && {
                stream: {
                  ...stream,
                  async consume(value) {
                    await confirm();
                    check();
                    await stream.consume(value);
                  },
                },
              }),
              async settle(value, laneSignal) {
                lifetime.follow(laneSignal);
                check();
                cutoff = codec.deadline;
                reply.resolve(value);
                await untilAborted(done.promise, live);
                check();
                lifetime.dispose();
              },
            },
          },
        );
      } catch (error) {
        endPreflight();
        noteRefusal(host, method, error);
        try {
          checkModelCancellation(live);
          settlementError = error;
          reply.reject(error);
        } catch (reason) {
          settlementError = reason;
          reply.reject(reason);
        }
      } finally {
        verify = undefined;
        lifetime.dispose();
        grant?.release();
        codec.close();
      }
    }
    settled = run();
    return reply.promise;
  }
  return {
    diagnostic: {
      log: host.log,
      plugin,
      orgId,
      operation: (
        { stream: "chat", embed: "embed", generateImage: "image", listModels: "list" } as const
      )[method],
    },
    signal,
    inputs,
    deadline,
    send,
    confirm,
    routeDenied() {
      return (
        !!verify &&
        !cancellation?.aborted &&
        !authority?.aborted &&
        !host.draining.aborted &&
        !settlementError &&
        performance.now() < cutoff &&
        routeEvidence?.confirmed() === true
      );
    },
    async close(commit = false) {
      done.resolve();
      await settled;
      if (!commit) return;
      // The reply can already have resolved when the lane loses authority or its lease.
      if (cancellation) checkModelCancellation(cancellation);
      if (authority) checkModelCancellation(authority);
      checkModelCancellation(host.draining);
      if (settlementError) throw transportFailure(settlementError);
      if (performance.now() >= cutoff) throw modelError("timeout");
    },
  };
}

/**
 * The model lanes of an isolated revision start, or undefined when it provides no model: keyed by
 * the reviewed revision's archive sha512 (the one its grant is bound to), and only when that
 * revision is the section and module being started. Refuses a model provider without such a
 * reviewed revision or a serving role, and a module that provides the point its section does not.
 */
export function isolatedModelLanes(
  section: Pick<PluginExtensionSection, "manifest">,
  manifest: Pick<StaticExtensionManifest, "name" | "version" | "provides">,
  reviewed: RevisionIdentity | undefined,
  roles: readonly ServingRole[],
): { sha512: string; warmRole: ServingRole } | undefined {
  const declared = extensionPointRefs(section.manifest.provides).includes(
    MODEL_PROVIDER_EXTENSION_POINT_V2,
  );
  const loaded = extensionPointRefs(manifest.provides ?? []).includes(
    MODEL_PROVIDER_EXTENSION_POINT_V2,
  );
  if (!declared && !loaded) return undefined;
  const warmRole = roles.includes("worker") ? "worker" : roles[0];
  if (
    !declared ||
    !warmRole ||
    !reviewed ||
    !REVIEWED_SHA512.test(reviewed.sha512) ||
    reviewed.plugin !== section.manifest.name ||
    reviewed.version !== section.manifest.version ||
    manifest.name !== reviewed.plugin ||
    manifest.version !== reviewed.version
  )
    throw new IsolatedRpcError("refused");
  return { sha512: reviewed.sha512, warmRole };
}

/** A positive safe integer, as the listing's limits must be. */
function positiveCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/**
 * The embedding facts of a host-resolved listing, or undefined when any is missing or invalid: a
 * positive `maxInputTokens` and `maxBatch`, and a non-empty set of positive `dimensions` holding
 * `defaultDimensions`. Only the host's resolution supplies them, never the child at call time.
 */
export function validEmbeddingInfo(info: unknown): ModelEmbeddingInfo | undefined {
  if (!info || typeof info !== "object") return undefined;
  const { maxInputTokens, maxBatch, dimensions, defaultDimensions } = info as ModelEmbeddingInfo;
  if (
    !positiveCount(maxInputTokens) ||
    !positiveCount(maxBatch) ||
    !Array.isArray(dimensions) ||
    dimensions.length === 0 ||
    !dimensions.every(positiveCount) ||
    !positiveCount(defaultDimensions) ||
    !dimensions.includes(defaultDimensions)
  )
    return undefined;
  return Object.freeze({
    maxInputTokens,
    maxBatch,
    dimensions: Object.freeze([...dimensions]) as number[],
    defaultDimensions,
  });
}

/**
 * The kernel's provider for the model registration of an isolated revision. `reviewed` is the
 * revision as reviewed: its section, the archive sha512 its grant is bound to (the lanes must run
 * that archive) and the isolated admission of its grant. Public fields come from its reviewed
 * schema; the child supplies only the descriptor of its optional methods.
 *
 * `testLoadMember` is the isolation-load driver's member reader (TESTS ONLY): the host passes it
 * only from the isolation test seam (`testModelLoadMemberFor`), never from the revision.
 */
export function bindIsolatedModelProvider(
  reviewed: {
    section: ExtensionPackageSection;
    sha512: string;
    grant?: IsolatedSectionGrant | undefined;
  },
  declarations: unknown,
  lanes: IsolatedLanes,
  host: IsolatedModelHost,
  testLoadMember?: () => Readonly<{ orgId: string; accountId: string }> | undefined,
) {
  const { section, sha512 } = reviewed;
  const digest = lanes.modelDigest;
  if (!digest || digest !== sha512) refusedLogged(host, "register", "revision_digest");
  const deployment = section.configSchemas?.deployment;
  const schema = deployment === undefined ? undefined : isolatedDeploymentSchema(deployment);
  const placements = section.manifest.permissions?.credentialPlacements ?? [];
  if (placements.length && !schema) refusedLogged(host, "register", "credential_schema");
  const project: Projection | undefined = schema
    ? (call) => projectModelConfig(schema, call, placements)
    : undefined;
  // The registry resolves the model before it calls the provider: a missing resolution or one for
  // another model or kind is a kernel wiring fault, not caller input (model_unavailable).
  function resolved(opts: Options, model: string, kind: string, method: Method) {
    const info = opts[MODEL_RESOLUTION]?.info;
    if (!info || info.id !== model || info.kind !== kind) refusedLogged(host, method, "resolution");
    return info;
  }
  // bindModelProvider verifies the lanes' digest against the reviewed archive before exposing
  // these closures. The member reader stays on the host, outside the descriptor and codec.
  return bindModelProvider({ sha512, review: { section } }, reviewed.grant, declarations, {
    sha512: digest,
    async list(opts: Options = {}) {
      return (await resultRequest(
        { method: "listModels" },
        dispatch(host, lanes, "listModels", opts, project, section.name),
      )) as ModelInfo[];
    },
    chat(request, opts: Options) {
      const info = resolved(opts, request.model, "chat", "stream");
      const facts = opts[MODEL_RESOLUTION];
      if (!facts?.idleMs || facts.mediaBytes === undefined)
        refusedLogged(host, "stream", "media_facts");
      return chatRequest(
        request,
        info,
        facts.mediaBytes,
        facts.idleMs,
        dispatch(host, lanes, "stream", opts, project, section.name, testLoadMember),
      );
    },
    async image(request, opts: Options) {
      const info = resolved(
        opts,
        request.model,
        "image_generation",
        "generateImage",
      ).imageGeneration;
      if (!info) refusedLogged(host, "generateImage", "image_info");
      return (await resultRequest(
        { method: "generateImage", info, request },
        dispatch(host, lanes, "generateImage", opts, project, section.name),
      )) as ImageGenerateResult;
    },
    embedding(request, opts: Options) {
      const embedding = resolved(opts, request.model, "embedding", "embed").embedding;
      if (!positiveCount(embedding?.maxInputTokens)) throw modelError("invalid_request");
      const info = validEmbeddingInfo(embedding);
      if (!info) refusedLogged(host, "embed", "embedding_info");
      return { info, dispatch: dispatch(host, lanes, "embed", opts, project, section.name) };
    },
  });
}
