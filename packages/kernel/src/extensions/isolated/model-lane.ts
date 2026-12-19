import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ImageGenerateResult,
  Logger,
  ModelCallOptions,
  ModelInfo,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import {
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelIsolationTestSeams,
} from "../../lifecycle/tokens.js";
import { linkSignals } from "../../linked-signal.js";
import { logContext } from "../../log-context.js";
import { modelSchedulingForRun } from "../../runtime/run-execution.js";
import { untilAborted } from "../../until-aborted.js";
import type { ExtensionPackageSection } from "../package.js";
import { isolatedDeploymentSchema } from "./admission.js";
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
import { bindModelFixture } from "./codecs/model-provider.js";
import { chatRequest, resultRequest } from "./codecs/model-request.js";
import { MODEL_TRANSFERS } from "./codecs/model-transfer.js";
import { LANE_COLD_START_BUDGET_MS } from "./cold-start.js";
import { diagnosticCall, stageEnd, stageStart, timeStage } from "./diagnostics.js";
import { fairnessKey, type OrgAdmissionPolicy } from "./fair-queue.js";
import type { IsolatedExtensionQuota, IsolatedLanes, ServingRole } from "./lanes.js";
import { type ModelCredentialConfig, projectModelConfig } from "./model-credentials.js";
import { MODEL_FIXTURE_PLUGINS } from "./model-fixture-names.js";
import type { ModelGateway } from "./model-gateway.js";
import { MODEL_RESOLUTION, type ModelResolution } from "./model-resolution.js";
import { IsolatedRpcError } from "./rpc-frame.js";
import type { StreamConsumer } from "./rpc-stream.js";

type Options = ModelCallOptions & { [MODEL_RESOLUTION]?: ModelResolution };
export type Method = "listModels" | "stream" | "embed" | "generateImage";
export interface FixtureHost {
  modelGateway?: ModelGateway | undefined;
  revision: string;
  roles: readonly ServingRole[];
  quota: IsolatedExtensionQuota;
  budget: CodecSinkBudget;
  draining: AbortSignal;
  authorize(orgId?: string): Promise<IsolatedInvocationGrant | undefined>;
  config(orgId?: string): Promise<{ ok: boolean; config?: unknown; source?: string }>;
  /** Where a refused call's bounded reason is logged ({@link ModelFixtureRefusal}). */
  log?: Pick<Logger, "warn"> | undefined;
  policy?(
    orgId: string,
    signal: AbortSignal,
    deadline: number,
  ): Promise<OrgAdmissionPolicy | undefined>;
}

/**
 * Why the isolated model fixture refused a call: a fixed set, so the reason can be logged and shown
 * to a caller without carrying any request content (#1519).
 */
export type ModelRefusalReason =
  | "role"
  | "credential_source"
  | "credential_scope"
  | "model_info"
  | "resolution"
  | "transfer_limit"
  | "fixture_digest"
  | "call_shape"
  | "run_scheduling"
  | "load_member"
  | "grant"
  | "config_changed"
  | "credential_schema"
  | "media_facts"
  | "image_info"
  | "embedding_info"
  | "token_count";

/** `agent.model_unavailable` with the fixture's bounded reason, in the message and on `reason`. */
export class ModelFixtureRefusal extends ApiError {
  constructor(readonly reason: ModelRefusalReason) {
    super("agent.model_unavailable", `Model fixture unavailable (${reason})`);
  }
}

function refused(reason: ModelRefusalReason): never {
  throw new ModelFixtureRefusal(reason);
}

/** A refusal outside a dispatched call (registration or the provider methods), logged here. */
function refusedLogged(host: FixtureHost, method: string, reason: ModelRefusalReason): never {
  const refusal = new ModelFixtureRefusal(reason);
  noteRefusal(host, method, refusal);
  throw refusal;
}

/**
 * Logs a refusal's reason, where the host is known; other errors pass through unlogged. Each
 * refusal is logged once: {@link dispatch} sees only those thrown before the call starts, the call's
 * own catch only those inside it (keep it so if `dispatchCall` becomes async).
 */
function noteRefusal(host: FixtureHost, method: string, error: unknown): void {
  if (error instanceof ModelFixtureRefusal)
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
    `Model fixture unavailable: grant unconfirmed (${reason})`,
    [{ reason }],
  );
}

/** The selection is local to one registry call. No RPC input can choose the role or deployment scope. */
function servingRole(roles: readonly ServingRole[]): ServingRole {
  const context = logContext();
  const role = context?.queue
    ? "worker"
    : context?.reqId
      ? "api"
      : roles.includes("worker")
        ? "worker"
        : roles[0];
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

function dispatchCall(
  host: FixtureHost,
  lanes: IsolatedLanes,
  method: Method,
  opts: Options,
  project: Projection | undefined,
  readLoadMember?: () => Readonly<{ orgId: string; accountId: string }> | undefined,
) {
  const resolution = opts[MODEL_RESOLUTION] ?? refused("resolution");
  const orgId = opts.orgId;
  const ambient = currentScope();
  const max = MODEL_TRANSFERS.get(`model.${method}`) ?? refused("transfer_limit");
  const sha512 = lanes.modelFixtureDigest ?? refused("fixture_digest");
  if (
    !opts.signal ||
    // a listing carries its deadline and its own limit (refused here, logged by dispatch)
    (method === "listModels"
      ? !Number.isFinite(resolution.deadline) || !validListingLimit(resolution.limitMs)
      : !resolution.info) ||
    (resolution.scope === "platform"
      ? orgId !== undefined || method !== "listModels"
      : !orgId || orgId !== resolution.orgId) ||
    (orgId !== undefined && !orgId) ||
    (ambient?.kind === "org" && ambient.orgId !== orgId)
  )
    refused("call_shape");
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
  // Keep the issuing grant and lane reservation through codec validation. The RPC reply
  // resolves the reader, and only close() releases the lane's settlement barrier.
  let cancellation: AbortSignal | undefined;
  let authority: AbortSignal | undefined;
  let cutoff = deadline;
  let settlementError: unknown;
  let verify: (() => Promise<void>) | undefined;
  let settled: Promise<void> | undefined;
  const confirm = async () => {
    if (cancellation) checkModelCancellation(cancellation);
    if (!verify) throw modelError("aborted");
    await verify();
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
          const pending = timeStage(stageId, "grant-check", () => host.authorize(orgId));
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
            if (host.modelGateway) view.config = host.modelGateway.project(view.config);
          }
          const original = grant;
          verify = async () => {
            try {
              check();
              const current = await untilAborted(config(), live);
              check();
              if (
                !isDeepStrictEqual(snapshot, current) ||
                !original.confirm ||
                !(await untilAborted(original.confirm(), live))
              )
                lifetime.abort(new IsolatedRpcError("cancelled"));
              check();
            } catch (error) {
              if (!live.aborted) lifetime.abort(new IsolatedRpcError("cancelled"));
              checkModelCancellation(live);
              throw error;
            }
          };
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
    signal: opts.signal,
    inputs,
    deadline,
    send,
    confirm,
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

/** Only the pinned test archive enters here. Derive public fields from its reviewed schema. */
export function registryFixture(
  options: KernelIsolationTestSeams,
  section: ExtensionPackageSection,
  sha512: string,
  declarations: unknown,
  lanes: IsolatedLanes,
  host: FixtureHost,
) {
  const digest = lanes.modelFixtureDigest;
  if (!digest) refusedLogged(host, "register", "fixture_digest");
  const deployment = section.configSchemas?.deployment;
  const schema = deployment === undefined ? undefined : isolatedDeploymentSchema(deployment);
  const placements = section.manifest.permissions?.credentialPlacements ?? [];
  if (placements.length && !schema) refusedLogged(host, "register", "credential_schema");
  const project: Projection | undefined = schema
    ? (call) => projectModelConfig(schema, call, placements)
    : undefined;
  function resolved(opts: Options, model: string, kind: string) {
    const info = opts[MODEL_RESOLUTION]?.info;
    if (!info || info.id !== model || info.kind !== kind) throw modelError("invalid_request");
    return info;
  }
  // bindModelFixture verifies the archive digest against both the host pin and lane before
  // exposing this chat closure. The reader stays on the host, outside the descriptor and codec.
  const readLoadMember =
    section.name === MODEL_FIXTURE_PLUGINS.load
      ? options[KERNEL_ISOLATION_TEST_SEAMS]?.readModelLoadMember
      : undefined;
  return bindModelFixture(options, { sha512, review: { section } }, declarations, {
    sha512: digest,
    async list(opts: Options = {}) {
      return (await resultRequest(
        { method: "listModels" },
        () => refused("token_count"),
        dispatch(host, lanes, "listModels", opts, project),
      )) as ModelInfo[];
    },
    chat(request, opts: Options) {
      const info = resolved(opts, request.model, "chat");
      const facts = opts[MODEL_RESOLUTION];
      if (!facts?.idleMs || facts.mediaBytes === undefined)
        refusedLogged(host, "stream", "media_facts");
      return chatRequest(
        request,
        info,
        facts.mediaBytes,
        facts.idleMs,
        dispatch(host, lanes, "stream", opts, project, readLoadMember),
      );
    },
    async image(request, opts: Options) {
      const info = resolved(opts, request.model, "image_generation").imageGeneration;
      if (!info) refusedLogged(host, "generateImage", "image_info");
      return (await resultRequest(
        { method: "generateImage", info, request },
        () => refused("token_count"),
        dispatch(host, lanes, "generateImage", opts, project),
      )) as ImageGenerateResult;
    },
    embedding(opts: Options) {
      const info = resolved(opts, "emb-1", "embedding").embedding;
      if (
        info?.maxBatch !== 4 ||
        info.maxInputTokens !== 512 ||
        info.defaultDimensions !== 8 ||
        !isDeepStrictEqual(info.dimensions, [8, 16])
      )
        refusedLogged(host, "embed", "embedding_info");
      return dispatch(host, lanes, "embed", opts, project);
    },
  });
}
