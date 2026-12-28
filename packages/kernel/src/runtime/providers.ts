import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  assertValidDeclarations,
  type EmbeddingRequestHookPayload,
  type EmbedRequest,
  type EmbedResult,
  type ExtensionManifest,
  type ExtensionPointRef,
  type ImageGenerateRequest,
  type ImageGenerateResult,
  type ImageRequestHookPayload,
  isModelError,
  isValidImageGenerationInfo,
  type Logger,
  type ModelCallOptions,
  type ModelEmbeddingInfo,
  ModelError,
  type ModelErrorKind,
  type ModelInfo,
  type ModelKind,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  parseExtensionPoint,
  validateModelCache,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { z } from "zod";
import type { ModelRef } from "../agents/definition.js";
import { ApiError } from "../errors.js";
import { deploymentConfigHash } from "../extensions/config-hash.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import {
  inheritIsolatedPoint,
  isIsolatedPoint,
  isolatedCallBudget,
} from "../extensions/isolated/cold-start.js";
import { MODEL_RESOLUTION, type ModelResolution } from "../extensions/isolated/model-resolution.js";
import { missingOverridable } from "../extensions/org-levels.js";
import {
  PlatformCapabilityPolicy,
  PlatformCapabilityPolicyModule,
} from "../extensions/platform-capability-policy.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ISOLATION_UNAVAILABLE_MESSAGE, ReplicaStatusStore } from "../extensions/sources.js";
import { ExtensionStateModule } from "../extensions/state.module.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { Cacheable } from "../infra/cache/cacheable.decorator.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { recordModelAttempt, recordModelTokens } from "../infra/metrics/kernel-metrics.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import { ModelBudgetAdmission, type ModelBudgetSite } from "../models/budget-admission.js";
import { ModelEnablement, ModelEnablementModule, modelKey } from "../models/enablement.js";
import { withModelStreamIdle } from "../net/idle-bound.js";
import { checkEmbeddingInput } from "./context/tokens.js";
import type { HookRunner } from "./hook-calls.js";
import { interruptibleStream } from "./interruptible-stream.js";
import {
  authorizeChat,
  authorizeModelRequest,
  type ChatRequestSite,
  type LocalTitleDispatch,
  type ModelAttempt,
} from "./model-request-policy.js";

import { RunExecution } from "./run-execution.js";

export { type ChatRequestSite, ModelRequestDenied } from "./model-request-policy.js";

/** 供应商模型列表在 Redis 中的缓存时长（秒）。 */
const MODELS_TTL_SECONDS = 600;
/**
 * Optional provider: the `listModels()` time limit (ms) instead of the config's
 * `models.listTimeoutMs` (tests).
 */
export const LIST_MODELS_TIMEOUT = Symbol("LIST_MODELS_TIMEOUT");
/**
 * 列表视图（后台模型页、组织模型页）里列模型失败的供应商在这么多秒内直接标 error、不再请求（Redis，多副本共享）。
 * 只用于列表；`resolve`（运行时）照常每次请求，失败由降级梯子重试。
 */
export const LIST_FAILURE_TTL_SECONDS = 15;
/**
 * How long the "model dropped from the list" warn is not repeated for the same (provider, model,
 * config digest): the list is re-read every {@link MODELS_TTL_SECONDS}, the warn is not.
 */
const DROPPED_WARN_TTL_SECONDS = 24 * 3600;

/**
 * The shape of a cached model list. 2: every entry carries its normalised `kind` (model platform
 * providers); a format-1 entry has none, and a kernel reading it found no chat model at all.
 */
const MODELS_CACHE_FORMAT = 2;

// A child sees the org even when it inherits platform config. Scope success, failure and
// dropped-entry markers together, including a distinct namespace for platform reads.
function catalogHash(p: ProviderEntry, orgId: string | undefined, hash: string | undefined) {
  if (!isIsolatedPoint(p.impl)) return hash;
  return (
    "isolated-" +
    createHash("sha256")
      .update(JSON.stringify([orgId ?? null, hash]))
      .digest("hex")
  );
}

/**
 * The model list's cache key (`@Cacheable` stores it as `cache:<key>`). It carries the
 * plugin version and the digest of the effective config the list was read with (see
 * {@link ProviderRegistry}): after an upgrade (the parameter declarations may have changed) or a
 * config change (models added or removed) every replica validates the new list at once instead of
 * waiting for the old entry's TTL. The digest is only a hash, never config text (no secret in the
 * key). Old keys expire by TTL. Entries without a version / digest (test doubles) use `-`.
 * `f<n>` is the shape of the cached entry ({@link MODELS_CACHE_FORMAT}): a kernel that changes what
 * it caches bumps it, so during a rolling upgrade it never reads a list an older kernel wrote.
 */
const modelsKey = (p: ProviderEntry, hash: string | undefined) =>
  `capk:models:${p.plugin}:f${MODELS_CACHE_FORMAT}:${p.version ?? "-"}:${hash ?? "-"}`;
/**
 * Why a provider's model list failed, as the views report it: the provider's `ModelError` kind
 * (`timeout` too when the kernel's `models.listTimeoutMs` passed), else `unknown`.
 */
export type ListErrorKind = ModelErrorKind | "unknown";

const MODEL_ERROR_KINDS: ReadonlySet<string> = new Set<ModelErrorKind>([
  "rate_limited",
  "overloaded",
  "server",
  "timeout",
  "network",
  "auth",
  "invalid_request",
  "context_overflow",
  "refusal",
  "aborted",
]);

/** The kind of a failed list (the `ProviderListError`'s cause, or a failure marker's value). */
function listErrorKindOf(cause: unknown): ListErrorKind {
  if (isModelError(cause)) return cause.kind;
  if (typeof cause === "string" && MODEL_ERROR_KINDS.has(cause)) return cause as ModelErrorKind;
  return "unknown";
}

/** 列表视图的失败标记（{@link LIST_FAILURE_TTL_SECONDS}），与模型列表同样按版本与配置摘要区分。 */
const listFailedKey = (p: ProviderEntry, hash: string | undefined) =>
  `capk:models-failed:${p.plugin}:${p.version ?? "-"}:${hash ?? "-"}`;
const droppedKey = (plugin: string, hash: string | undefined, model: string) =>
  `capk:models-dropped:${plugin}:${hash ?? "-"}:${model}`;

/**
 * The digest of an org's own copy of the config. `deploymentConfigHash` masks secrets, and a copy
 * usually differs from the platform only by its key, so the org id goes into the digest: a copy
 * never shares the platform's list (or another org's), whose key may see other models.
 */
const copyHash = (orgId: string, schema: z.ZodTypeAny | undefined, config: unknown) =>
  createHash("sha256")
    .update(`${orgId}\0${deploymentConfigHash(schema, config)}`)
    .digest("hex")
    .slice(0, 16);

interface ProviderEntry {
  plugin: string;
  impl: ModelProvider;
  version?: string | undefined;
  /** The platform config's digest (`deploymentConfigHash`), shared by every following org. */
  configHash?: string | undefined;
}

/**
 * The host view the registry needs: a subset of `ExtensionRegistry` (version, digest and
 * `current` optional, for test doubles).
 */
export interface ProviderHost {
  list(extensionPointName: string): {
    plugin: string;
    capability: ExtensionPointRef;
    impl: unknown;
    version?: string;
    configHash?: string;
  }[];
  /**
   * The running instance: its manifest (deployment schema), its platform config and that config
   * as the extension sees it (what a platform call passes).
   */
  current?(
    plugin: string,
  ): { manifest: ExtensionManifest; config: unknown; extensionConfig: unknown } | undefined;
}

const CAPABILITY = "model-provider";

/** The model kinds this kernel knows; another kind (a newer plugin) is listed as `other`. */
const KNOWN_KINDS: ReadonlySet<string> = new Set<ModelKind>([
  "chat",
  "embedding",
  "rerank",
  "image_generation",
  "video_generation",
  "speech_to_text",
  "text_to_speech",
]);

/** A listed model with its kind normalised: absent means `chat`, an unknown kind is `other`. */
export type KernelModelInfo = Omit<ModelInfo, "kind"> & { kind: ModelKind | "other" };

/**
 * A model of a view that shows disabled models too: the platform view of `listWithStatus` (`disabled`
 * = on the platform's list) and an org's `catalog` (`disabled` = on the org's list). Absent in the
 * enabled-only views.
 */
export type ListedModelInfo = KernelModelInfo & { disabled?: boolean };

/** A model `resolve` returns: only `chat`, `embedding` and `image_generation` models are callable. */
export type ResolvedModelInfo = Omit<ModelInfo, "kind"> & {
  kind: "chat" | "embedding" | "image_generation";
};

/**
 * The kind a `resolve` caller needs (default `chat`: every streaming caller); `callable` accepts
 * any callable kind (a purpose target checked against the purpose's own kind).
 */
export type ExpectedKind = "chat" | "embedding" | "image_generation" | "callable";

const localTitleOrg = Symbol("localTitleOrg");

/** Per-resolution org binding. Keep the effective config private in the closure. */
export interface BoundProvider {
  /** The registry binds an admission check to this provider's organization. */
  checkBudget?(site?: ModelBudgetSite): Promise<void>;
  readonly [localTitleOrg]?: string | undefined;
  stream(
    req: ModelRequest,
    opts: { signal: AbortSignal; localTitle?: LocalTitleDispatch },
  ): AsyncIterable<ModelStreamEvent>;
  /** Present when the provider implements `embed`. */
  embed?(req: EmbedRequest, opts: { signal: AbortSignal }): Promise<EmbedResult>;
  /** Present when the provider implements `generateImage`. */
  generateImage?(
    req: ImageGenerateRequest,
    opts: { signal: AbortSignal },
  ): Promise<ImageGenerateResult>;
}

function bindProvider(
  impl: ModelProvider,
  call: ModelCallOptions,
  checkBudget: BoundProvider["checkBudget"],
  assertCallable: (model: string) => Promise<void>,
  idleMs: number,
  embeddingLimit: number | undefined,
  assertTitleBinding:
    | ((check: LocalTitleDispatch["check"], signal: AbortSignal) => Promise<void>)
    | undefined,
): BoundProvider {
  const bound: BoundProvider = {
    [localTitleOrg]: call.orgId,
    ...(checkBudget && { checkBudget }),
    async *stream(req, opts) {
      // Recheck after the asynchronous availability checks. No callback crosses the
      // extension boundary and an abort here has not consumed a provider attempt.
      if (opts.localTitle) {
        if (!assertTitleBinding) throw new Error("Missing local title binding");
        await assertTitleBinding(opts.localTitle.check, opts.signal);
        opts.signal.throwIfAborted();
        opts.localTitle.start();
      } else await assertCallable(req.model);
      // Every step runs with the model's idle bound: a `ctx.net.fetch` the provider makes for this
      // stream without its own `idleTimeoutMs` waits that long (plus a margin) for the next body
      // chunk, so the idle watchdog, not the transport's 300 s default, ends a silent stream.
      const source = withModelStreamIdle(idleMs, () =>
        impl.stream(req, { signal: opts.signal, ...call }),
      )[Symbol.asyncIterator]();
      let done = false;
      try {
        for (;;) {
          let step: IteratorResult<ModelStreamEvent>;
          try {
            step = await withModelStreamIdle(idleMs, () => source.next());
          } catch (error) {
            done = true;
            throw error;
          }
          if (step.done) {
            done = true;
            return;
          }
          yield step.value;
        }
      } finally {
        if (!done) await withModelStreamIdle(idleMs, async () => source.return?.());
      }
    },
  };
  if (typeof impl.embed === "function") {
    bound.embed = async (req, opts) => {
      await assertCallable(req.model);
      checkEmbeddingInput(req, embeddingLimit);
      return (impl.embed as NonNullable<ModelProvider["embed"]>)(req, {
        signal: opts.signal,
        ...call,
      });
    };
  }
  if (typeof impl.generateImage === "function") {
    bound.generateImage = async (req, opts) => {
      await assertCallable(req.model);
      return (impl.generateImage as NonNullable<ModelProvider["generateImage"]>)(req, {
        signal: opts.signal,
        ...call,
      });
    };
  }
  if (isIsolatedPoint(impl)) {
    const stream = bound.stream;
    bound.stream = (req, opts) =>
      interruptibleStream(opts.signal, (signal) => stream(req, { ...opts, signal }));
    inheritIsolatedPoint(impl, bound);
  }
  return bound;
}

/** Opens one provider stream after the exact request has passed policy. */
export async function prepareModelStream(
  provider: BoundProvider,
  request: ModelRequest,
  site: ChatRequestSite,
  signal: AbortSignal,
  log?: Pick<Logger, "warn">,
  attempt?: ModelAttempt,
): Promise<(signal: AbortSignal) => AsyncIterable<ModelStreamEvent>> {
  await RunExecution.assertClaim();
  const { purpose } = site;
  const boundOrg = provider.checkBudget && provider[localTitleOrg];
  const authorized = await authorizeChat(site, request, signal, boundOrg, log, attempt);
  await provider.checkBudget?.(authorized.budgetSite);
  signal.throwIfAborted();
  const open = async function* (callSignal: AbortSignal) {
    await RunExecution.assertClaim();
    callSignal.throwIfAborted();
    let finish: ReturnType<typeof startModelAttempt> | undefined;
    const start = () => {
      finish = startModelAttempt("chat", purpose, callSignal);
      if (attempt) attempt.started = true;
    };
    const localTitle = authorized.check && { check: authorized.check, start };
    if (!localTitle) start();
    let complete = false;
    try {
      for await (const event of provider.stream(authorized.request, {
        signal: callSignal,
        ...(localTitle && { localTitle }),
      })) {
        if (event.type === "message_complete" && !complete) {
          complete = true;
          recordModelTokens("chat", purpose, event.usage);
          finish?.("completed");
        }
        yield event;
      }
    } finally {
      finish?.("failed");
    }
  };
  return isIsolatedPoint(provider) ? (signal) => interruptibleStream(signal, open) : open;
}

/** Settle even an aborted attempt whose provider never responds or releases its iterator. */
function startModelAttempt(
  kind: Parameters<typeof recordModelAttempt>[0],
  purpose: Parameters<typeof recordModelAttempt>[1],
  signal: AbortSignal,
) {
  const start = performance.now();
  let done = false;
  const aborted = () => finish("aborted");
  function finish(outcome: Parameters<typeof recordModelAttempt>[3]) {
    if (done) return;
    done = true;
    signal.removeEventListener("abort", aborted);
    recordModelAttempt(kind, purpose, (performance.now() - start) / 1000, outcome);
  }
  if (signal.aborted) aborted();
  else signal.addEventListener("abort", aborted, { once: true });
  return finish;
}

/** Wraps a stream for metering within the provider boundary. */
export function mapProviderStream(
  provider: BoundProvider,
  map: (
    request: ModelRequest,
    stream: () => AsyncIterable<ModelStreamEvent>,
  ) => AsyncIterable<ModelStreamEvent>,
): BoundProvider {
  return {
    ...provider,
    stream: (request, opts) => map(request, () => provider.stream(request, opts)),
  };
}

async function measuredModelCall<T extends EmbedResult | ImageGenerateResult>(
  kind: "embedding" | "image_generation",
  signal: AbortSignal,
  call: () => Promise<T>,
): Promise<T> {
  const purpose = kind === "embedding" ? "embedding" : "image";
  const finish = startModelAttempt(kind, purpose, signal);
  try {
    const result = await call();
    recordModelTokens(kind, purpose, result?.usage);
    finish("completed");
    return result;
  } finally {
    finish("failed");
  }
}

export function supportsEmbedding(provider: BoundProvider): boolean {
  return typeof provider.embed === "function";
}

/** Authorizes all input texts before the caller splits them into provider batches. */
export async function prepareEmbedding(
  provider: BoundProvider,
  payload: EmbeddingRequestHookPayload,
  hooks: HookRunner | undefined,
  signal: AbortSignal,
): Promise<NonNullable<BoundProvider["embed"]>> {
  await RunExecution.assertClaim();
  const embed = provider.embed?.bind(provider);
  if (!embed) throw new ApiError("model.unconfigured", "The model cannot embed");
  await authorizeModelRequest(hooks, () => payload, signal);
  return async (request, options) => {
    options.signal.throwIfAborted();
    await provider.checkBudget?.();
    await RunExecution.assertClaim();
    options.signal.throwIfAborted();
    return measuredModelCall("embedding", options.signal, () => embed(request, options));
  };
}

export async function prepareImageGeneration(
  provider: BoundProvider,
  payload: () => ImageRequestHookPayload,
  hooks: HookRunner | undefined,
  signal: AbortSignal,
  ref: ModelRef,
  budgetSite?: ModelBudgetSite,
): Promise<NonNullable<BoundProvider["generateImage"]>> {
  await RunExecution.assertClaim();
  const generate = provider.generateImage?.bind(provider);
  if (!generate) {
    throw new ApiError(
      "model.unconfigured",
      `Model ${ref.provider}/${ref.model} cannot generate images`,
    );
  }
  await authorizeModelRequest(hooks, payload, signal);
  await provider.checkBudget?.(budgetSite);
  signal.throwIfAborted();
  return async (request, options) => {
    await RunExecution.assertClaim();
    options.signal.throwIfAborted();
    return measuredModelCall("image_generation", options.signal, () => generate(request, options));
  };
}

export type PlatformProviderState = "ok" | "error" | "org_configured";
export type OrgProviderState = "ok" | "error" | "needs_config";

/**
 * A provider's model listing. Configuration states have no models or failure detail:
 * `org_configured` is the platform view of an org-managed connection and `needs_config` means
 * the organization's effective configuration is incomplete.
 */
export interface ProviderStatus<
  State extends PlatformProviderState | OrgProviderState = PlatformProviderState | OrgProviderState,
> {
  provider: string;
  plugin: string;
  status: State;
  /** In the platform inventory, false when this provider is paused for runtime use. */
  available?: false;
  /** The kernel's diagnostic for a failed list. */
  error?: string;
  errorKind?: ListErrorKind;
  models: ListedModelInfo[];
}

/**
 * Whether a provider gives an agent something to pick in an org ({@link ProviderRegistry.chatUsability}):
 * `usable`, at least one enabled chat model; `list_failed`, its list failed (`errorKind`);
 * `no_chat_models`, it lists but no chat model is on in the org (`orgCanEnable`: a chat model the
 * platform left on is on the org's own disabled list, so an org admin can switch one on).
 */
export type ProviderChatUsability =
  | { provider: string; state: "usable" }
  | { provider: string; state: "list_failed"; errorKind: ListErrorKind }
  | { provider: string; state: "no_chat_models"; orgCanEnable: boolean };

const positiveInt = (n: unknown): boolean => typeof n === "number" && Number.isInteger(n) && n > 0;

/**
 * Whether an embedding model's info is usable: at least one dimension, every dimension and the
 * limits positive integers, and `defaultDimensions` one of `dimensions`. A model failing this is
 * dropped from the list (every default call on it would fail validation).
 */
function isValidEmbeddingInfo(e: ModelEmbeddingInfo): boolean {
  return (
    Array.isArray(e.dimensions) &&
    e.dimensions.length > 0 &&
    e.dimensions.every(positiveInt) &&
    positiveInt(e.defaultDimensions) &&
    e.dimensions.includes(e.defaultDimensions) &&
    positiveInt(e.maxInputTokens) &&
    positiveInt(e.maxBatch)
  );
}

/**
 * 供应商的 `listModels()` 失败（上游不可用等）。仍是 `agent.model_unavailable`，HTTP 调用方照常
 * 得到该错误码；运行时（`runModelStep`）据此类型把它当作可重试的失败交给降级梯子，
 * 与「供应商未安装 / 模型不存在 / 参数声明不合规」（不可重试）区分开。
 */
export class ProviderListError extends ApiError {
  constructor(
    readonly provider: string,
    cause: unknown,
  ) {
    super("agent.model_unavailable", `Model provider ${provider} failed to list its models`);
    this.name = "ProviderListError";
    this.cause = cause;
  }
}

/** Where a provider's calls for one org (or the platform) go: the call options and list digest. */
type Target =
  | { ok: true; call: ModelCallOptions; hash: string | undefined }
  | { ok: false; reason: "org_configured" | "needs_config" | "not_enabled" };

/**
 * The model provider registry: a provider is an extension that provides `model-provider@2` (the
 * provider's name is the plugin's name).
 *
 * Org-bound (spec B §5.5, A §6): every list and call is made for an org with the provider's
 * effective config there (`EffectiveConfigs.get`), passed as `{ orgId, config }`. A provider is on
 * in an org only when the org enabled it, like every other extension (`enabledExtensionsQuery`: the
 * org's switch on, or always on: required or builtin); one not enabled there, or whose effective
 * config is not valid there, offers no models there. The admin view (no org) lists with the
 * platform config.
 *
 * Each list is validated per model (spec B §5.1): kinds are normalised (absent = `chat`, unknown =
 * `other`); a chat model failing `assertValidDeclarations`, or an `embedding` model without
 * `embedding` info or from a provider without `embed`, is dropped with a warn, the rest of the
 * provider stays usable. Only chat, embedding and image generation models resolve.
 *
 * Each list (`@2`-shaped) is cached in Redis (`@Cacheable`, key
 * `cache:capk:models:<provider>:f<format>:<plugin version>:<config digest>`, 600 s), never in
 * process memory: every replica shares it. Full-access providers share a list across orgs following
 * platform config. Isolated providers always have separate lists for the platform and each org.
 */
@Injectable()
export class ProviderRegistry {
  constructor(
    @Inject(ExtensionRegistry) private readonly host: ProviderHost,
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(CacheService) readonly cacheService: CacheService,
    @Inject(REDIS) private readonly kv: Redis,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(ModelEnablement)
    private readonly enablement: Pick<ModelEnablement, "disabled" | "enabledIn">,
    @Inject(PlatformCapabilityPolicy)
    private readonly availability: Pick<PlatformCapabilityPolicy, "allows">,
    @Inject(KERNEL_LOGGER) private readonly log?: Pick<Logger, "warn">,
    /** Overrides `models.listTimeoutMs` (tests). */
    @Optional()
    @Inject(LIST_MODELS_TIMEOUT)
    private readonly listTimeoutOverride?: number,
    @Inject(ModelBudgetAdmission) private readonly budgets?: ModelBudgetAdmission,
    @Inject(ReplicaStatusStore)
    private readonly replicas?: Pick<ReplicaStatusStore, "isolationRefusesKey">,
  ) {}

  /**
   * `listModels()` with a time limit: a timeout counts as a failure; the provider's call runs on in
   * the background and its result is dropped. An isolated provider's limit adds the lane cold start
   * budget ({@link isolatedCallBudget}).
   */
  private async listModelsWithTimeout(
    impl: ModelProvider,
    call: ModelCallOptions,
  ): Promise<ModelInfo[]> {
    // An isolated provider's first listing may wait for its lane to start: as for every
    // isolated call (#1824), the cold start is outside the configured limit (#1519).
    const limitMs = this.listTimeoutOverride ?? this.config.get().models.listTimeoutMs;
    const ms = isolatedCallBudget(impl, limitMs);
    let timer: NodeJS.Timeout | undefined;
    const controller = isIsolatedPoint(impl) ? new AbortController() : undefined;
    const options = controller
      ? {
          ...call,
          signal: controller.signal,
          [MODEL_RESOLUTION]: {
            ...(call.orgId === undefined
              ? { scope: "platform" as const }
              : { scope: "org" as const, orgId: call.orgId }),
            deadline: performance.now() + ms,
            limitMs,
          } satisfies ModelResolution,
        }
      : call;
    const call$ = Promise.resolve().then(() => impl.listModels(options));
    call$.catch(() => {});
    try {
      return await Promise.race([
        call$,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller?.abort(new DOMException("Model listing expired", "TimeoutError"));
            reject(new ModelError("timeout", `listModels timed out after ${ms}ms`));
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether a model provider is usable in `orgId` (org readiness, web-order spec §3.8,
   * `ReadinessService`), from extension state, platform policy, org switches and config: never calls
   * a vendor, so a provider whose vendor is down still counts. True when a provider loaded on this
   * replica is enabled in `orgId` with a valid effective config there.
   */
  async hasProvider(orgId: string): Promise<boolean> {
    const on = await this.enablement.enabledIn(orgId);
    for (const p of this.providers()) {
      if (
        on.has(p.plugin) &&
        (await this.platformAllows(p.plugin)) &&
        (await this.target(p, orgId, on)).ok
      )
        return true;
    }
    return false;
  }

  /** Platform item policy only. Callers also check extension admission and org eligibility. */
  platformAllows(provider: string): Promise<boolean> {
    return this.availability.allows("model-provider", provider);
  }

  /** One implementation per plugin, in the order plugins first appear; another major is ignored. */
  private providers(): ProviderEntry[] {
    const chosen = new Map<string, ProviderEntry>();
    for (const p of this.host.list(CAPABILITY)) {
      if (parseExtensionPoint(p.capability).major !== 2) {
        this.log?.warn("unsupported model-provider major version; ignored", {
          provider: p.plugin,
          capability: p.capability,
        });
        continue;
      }
      if (chosen.has(p.plugin)) continue;
      chosen.set(p.plugin, {
        plugin: p.plugin,
        impl: p.impl as ModelProvider,
        version: p.version,
        configHash: p.configHash,
      });
    }
    return [...chosen.values()];
  }

  /**
   * The call options and list digest of `p` for `orgId`, or for the platform when `orgId` is
   * undefined (the admin view). An org: its effective config (not valid -> `needs_config`); the
   * platform's digest while it follows the platform, a per-org one for its copy.
   * Isolated listings also bind the scope. The platform: its
   * own config (a required overridable field left empty -> `org_configured`). `on`: the
   * extensions enabled in the org (`ModelEnablement.enabledIn`); a provider not in it ->
   * `not_enabled`. Unused for the platform.
   */
  private async target(
    p: ProviderEntry,
    orgId: string | undefined,
    on: ReadonlySet<string> = new Set(),
  ): Promise<Target> {
    const inst = this.host.current?.(p.plugin);
    const schema = inst?.manifest.config?.deployment as z.ZodTypeAny | undefined;
    if (orgId === undefined) {
      if (schema && missingOverridable(schema, inst?.config).length > 0) {
        return { ok: false, reason: "org_configured" };
      }
      return {
        ok: true,
        call: { config: inst?.extensionConfig },
        hash: catalogHash(p, orgId, p.configHash),
      };
    }
    if (!on.has(p.plugin)) return { ok: false, reason: "not_enabled" };
    const eff = await this.effective.get(orgId, p.plugin);
    if (!eff.ok) return { ok: false, reason: "needs_config" };
    return {
      ok: true,
      call: { orgId, config: eff.config },
      hash: catalogHash(
        p,
        orgId,
        eff.source === "platform" ? p.configHash : copyHash(orgId, schema, eff.config),
      ),
    };
  }

  private models(p: ProviderEntry, t: Target & { ok: true }): Promise<KernelModelInfo[]> {
    return this.validatedModels(modelsKey(p, t.hash), p, t.call, t.hash);
  }

  /** The provider's validated model list, cached under `key` (see {@link modelsKey}). */
  @Cacheable({ key: "#{0}", ttl: MODELS_TTL_SECONDS })
  private async validatedModels(
    _key: string,
    p: ProviderEntry,
    call: ModelCallOptions,
    hash: string | undefined,
  ): Promise<KernelModelInfo[]> {
    const { plugin: provider, impl } = p;
    let models: ModelInfo[];
    try {
      models = await this.listModelsWithTimeout(impl, call);
    } catch (err) {
      throw new ProviderListError(provider, err);
    }
    const out: KernelModelInfo[] = [];
    for (const m of models) {
      const kind: ModelKind | "other" =
        m.kind === undefined ? "chat" : KNOWN_KINDS.has(m.kind) ? m.kind : "other";
      let problem: string | undefined;
      let cause: unknown;
      if (kind === "chat") {
        try {
          assertValidDeclarations(provider, m.parameters);
        } catch (err) {
          problem = "invalid parameter declarations";
          cause = err;
        }
      } else if (kind === "embedding") {
        if (!m.embedding) problem = "an embedding model without embedding info";
        else if (!isValidEmbeddingInfo(m.embedding)) problem = "malformed embedding info";
        else if (typeof impl.embed !== "function") {
          problem = "an embedding model from a provider without embed";
        }
      } else if (kind === "image_generation") {
        // absent info (or a provider without generateImage) stays listed, list-only
        if (m.imageGeneration !== undefined && !isValidImageGenerationInfo(m.imageGeneration)) {
          problem = "malformed image generation info";
        }
      }
      if (problem !== undefined) {
        await this.warnDropped(provider, m.id, hash, problem, cause);
        continue;
      }
      // an invalid cache declaration never drops the model: the kernel treats it as not caching
      // (trustedCache) and says so once per list load (idle compaction spec §9.2)
      const cacheProblem = kind === "chat" ? validateModelCache(m.cache) : null;
      if (cacheProblem !== null) {
        this.log?.warn("model cache declaration invalid; treated as not caching", {
          provider,
          model: m.id,
          problem: cacheProblem,
        });
      }
      out.push({ ...m, kind });
    }
    return out;
  }

  /** One warn per (provider, model, config digest) within {@link DROPPED_WARN_TTL_SECONDS}. */
  private async warnDropped(
    provider: string,
    model: string,
    hash: string | undefined,
    problem: string,
    cause: unknown,
  ): Promise<void> {
    const key = droppedKey(provider, hash, model);
    if ((await this.kv.get(key)) !== null) return;
    await this.kv.set(key, "1", "EX", DROPPED_WARN_TTL_SECONDS);
    this.log?.warn("model dropped from the provider's list", {
      provider,
      model,
      problem,
      ...(cause !== undefined && { err: cause }),
    });
  }

  /**
   * 每个供应商及其模型（按插件加载顺序），for `orgId`：列模型失败或在该组织需要配置的供应商跳过。Only
   * enabled models (neither the platform nor the org disabled them, spec B §5.3), optionally of
   * one `kind`.
   */
  async list(
    orgId: string,
    opts: { kind?: ModelKind | "other" } = {},
  ): Promise<{ provider: string; models: KernelModelInfo[] }[]> {
    return (await this.listWithStatus(orgId)).flatMap((p) =>
      p.status === "ok"
        ? [
            {
              provider: p.provider,
              models:
                opts.kind === undefined ? p.models : p.models.filter((m) => m.kind === opts.kind),
            },
          ]
        : [],
    );
  }

  /**
   * An org's catalog (the org settings page, spec B §5.3): every provider as in
   * {@link listWithStatus} for the org, with every model the platform left on, each carrying
   * `disabled` for the org's own list. Reads the same cached lists (no extra provider call).
   */
  async catalog(orgId: string): Promise<ProviderStatus<OrgProviderState>[]> {
    const [statuses, platform, org] = await Promise.all([
      this.statuses(orgId),
      this.enablement.disabled(null),
      this.enablement.disabled(orgId),
    ]);
    return statuses.map((p) => ({
      ...p,
      models: p.models
        .filter((m) => !platform.has(modelKey(p.provider, m.id)))
        .map((m) => ({ ...m, disabled: org.has(modelKey(p.provider, m.id)) })),
    }));
  }

  /**
   * Whether each provider gives an agent a model to pick in `orgId` (org readiness): the same
   * cached lists, time limit and failure markers as {@link catalog}, and the same rule as the
   * agent form's list (`list(orgId, { kind: "chat" })`: a chat model neither the platform nor the
   * org disabled). Only providers enabled in the org with a valid effective config there are
   * listed (the {@link hasProvider} gate); the others are left out, never called.
   */
  async chatUsability(orgId: string): Promise<ProviderChatUsability[]> {
    const out: ProviderChatUsability[] = [];
    for (const p of await this.catalog(orgId)) {
      if (p.status === "error") {
        if (p.errorKind !== undefined) {
          out.push({ provider: p.provider, state: "list_failed", errorKind: p.errorKind });
        }
        continue;
      }
      if (p.status !== "ok") continue;
      const chat = p.models.filter((m) => m.kind === "chat");
      out.push(
        chat.some((m) => !m.disabled)
          ? { provider: p.provider, state: "usable" }
          : { provider: p.provider, state: "no_chat_models", orgCanEnable: chat.length > 0 },
      );
    }
    return out;
  }

  /**
   * Every installed provider with its status (in plugin load order), for `orgId` (the providers it enabled, their enabled
   * models only), or the platform view when undefined (`/admin/capabilities/models`: every model, `disabled`
   * from the platform's list only).
   * See {@link statuses} for the statuses.
   */
  listWithStatus(): Promise<ProviderStatus<PlatformProviderState>[]>;
  listWithStatus(orgId: string): Promise<ProviderStatus<OrgProviderState>[]>;
  async listWithStatus(orgId?: string): Promise<ProviderStatus[]> {
    const [statuses, platform, org] = await Promise.all([
      this.statuses(orgId),
      this.enablement.disabled(null),
      orgId === undefined ? Promise.resolve(new Set<string>()) : this.enablement.disabled(orgId),
    ]);
    return statuses.map((p) => ({
      ...p,
      models:
        orgId === undefined
          ? p.models.map((m) => ({ ...m, disabled: platform.has(modelKey(p.provider, m.id)) }))
          : p.models.filter((m) => {
              const key = modelKey(p.provider, m.id);
              return !platform.has(key) && !org.has(key);
            }),
    }));
  }

  /**
   * Every installed provider's full list and status, for `orgId` or the platform: a provider whose
   * model listing fails (including passing `models.listTimeoutMs`) gets `error` with empty
   * `models` without affecting the others, and is not asked again for
   * {@link LIST_FAILURE_TTL_SECONDS} seconds. For an org only the providers it enabled are
   * listed, subject to platform policy; one that needs configuration there gets `needs_config`. The
   * platform view of a provider whose platform config leaves a required overridable field empty
   * gets `org_configured`. `error` is only the kernel's own English message (the upstream error
   * text is never exposed; it goes to a warn log). The platform inventory still lists a paused
   * provider's models for administration. No disabled list applied.
   */
  private statuses(orgId: string): Promise<ProviderStatus<OrgProviderState>[]>;
  private statuses(orgId: string | undefined): Promise<ProviderStatus[]>;
  private async statuses(orgId: string | undefined): Promise<ProviderStatus[]> {
    const on = orgId === undefined ? new Set<string>() : await this.enablement.enabledIn(orgId);
    const eligible = this.providers().filter((p) => orgId === undefined || on.has(p.plugin));
    const registered = await Promise.all(
      eligible.map(async (p) => ({ p, available: await this.platformAllows(p.plugin) })),
    );
    const providers = registered.filter(({ available }) => orgId === undefined || available);
    const settled = await Promise.allSettled(
      providers.map(
        async ({ p }): Promise<KernelModelInfo[] | "org_configured" | "needs_config"> => {
          const t = await this.target(p, orgId, on);
          if (!t.ok) {
            // an org's providers are filtered to the enabled ones above
            if (t.reason === "not_enabled") throw new Error(`${p.plugin} is not enabled here`);
            return t.reason;
          }
          const failed = listFailedKey(p, t.hash);
          // a provider that failed just now: mark it error for a while without waiting on it (each
          // provider has its own time limit too)
          // the marker holds the failure's kind, so the views report it while they skip the call
          const recent = await this.kv.get(failed);
          if (recent !== null) throw new ProviderListError(p.plugin, listErrorKindOf(recent));
          try {
            return await this.models(p, t);
          } catch (err) {
            if (err instanceof ProviderListError) {
              const kind = listErrorKindOf(err.cause);
              await this.kv.set(failed, kind, "EX", LIST_FAILURE_TTL_SECONDS);
            }
            throw err;
          }
        },
      ),
    );
    return settled.map((r, i): ProviderStatus => {
      const { p, available } = providers[i] as (typeof providers)[number];
      const provider = p.plugin;
      const base = {
        provider,
        plugin: provider,
        ...(available ? {} : { available: false as const }),
      };
      if (r.status === "fulfilled") {
        if (typeof r.value === "string") {
          return { ...base, status: r.value, models: [] };
        }
        return { ...base, status: "ok", models: r.value };
      }
      this.log?.warn("model provider listModels failed; skipped", { provider, err: r.reason });
      const error =
        r.reason instanceof ApiError
          ? r.reason.message
          : `Model provider ${provider} failed to list its models`;
      const errorKind = listErrorKindOf(
        r.reason instanceof ProviderListError ? r.reason.cause : r.reason,
      );
      return { ...base, status: "error", error, errorKind, models: [] };
    });
  }

  /**
   * Bind an enabled model of the requested kind to the org config. Listing failures are
   * retryable ProviderListErrors. Local titles also pin the mapping and provider instance.
   */
  async resolve(
    orgId: string,
    ref: ModelRef,
    opts: { kind?: ExpectedKind; assertTitleMapping?: () => Promise<void> } = {},
  ): Promise<{ provider: BoundProvider; info: ResolvedModelInfo }> {
    const { assertTitleMapping } = opts;
    const instance = assertTitleMapping && this.host.current?.(ref.provider);
    const { p, t, info } = await this.lookup(orgId, ref, opts.kind ?? "chat");
    const budgets = this.budgets;
    const config = isIsolatedPoint(p.impl) ? this.config.get() : undefined;
    const call = config
      ? {
          ...t.call,
          [MODEL_RESOLUTION]: {
            scope: "org",
            orgId,
            info: structuredClone(info),
            mediaBytes: config.attachments.requestMediaBytes,
            idleMs: config.runtime.streamIdleMs,
          } satisfies ModelResolution,
        }
      : t.call;
    return {
      provider: bindProvider(
        p.impl,
        call,
        budgets && ((site) => budgets.check(orgId, site)),
        async (model) => {
          // Lookup keeps paused providers out of selection and lets the runtime pick its fallback.
          // A bound provider can outlive that lookup, so check again before each invocation.
          await this.assertProviderAvailable(ref.provider);
          await this.assertModelEnabled(orgId, ref.provider, model);
        },
        info.streamIdleTimeoutMs ?? this.config.get().runtime.streamIdleMs,
        info.embedding?.maxInputTokens,
        assertTitleMapping &&
          (async (checkOwner, signal) => {
            // Listing may wait on a vendor. Recheck ownership before refreshing the binding.
            const current = await this.lookup(orgId, ref, "chat");
            await checkOwner(signal);
            const live = this.providers().find((entry) => entry.plugin === ref.provider);
            if (!live)
              throw new ApiError("agent.model_unavailable", "The title provider was removed");
            const [latest] = await Promise.all([
              this.enablement.enabledIn(orgId).then((on) => this.target(live, orgId, on)),
              assertTitleMapping(),
              this.assertProviderAvailable(ref.provider),
              this.assertModelEnabled(orgId, ref.provider, ref.model),
            ]);
            // Seal admission after the final config read. Only synchronous checks remain.
            await checkOwner(signal);
            // list() wraps implementations per call, so compare the owning instance instead.
            // Cache digests mask credentials. Compare effective config privately as well.
            if (
              !latest.ok ||
              latest.hash !== t.hash ||
              !isDeepStrictEqual(latest.call.config, t.call.config) ||
              !instance ||
              this.host.current?.(ref.provider) !== instance ||
              current.t.hash !== t.hash
            )
              throw new ApiError("agent.model_unavailable", "The title provider changed");
          }),
      ),
      info,
    };
  }

  /**
   * The model's info in the platform view (deployment-level settings such as a purpose's
   * deployment default; no call is ever made there), by {@link resolve}'s rules. A provider each
   * org configures itself has no platform list: `agent.model_unavailable`. Only the platform's
   * disabled list applies.
   */
  async platformInfo(
    ref: ModelRef,
    opts: { kind?: ExpectedKind } = {},
  ): Promise<ResolvedModelInfo> {
    return (await this.lookup(undefined, ref, opts.kind ?? "chat")).info;
  }

  private async lookup(
    orgId: string | undefined,
    ref: ModelRef,
    kind: ExpectedKind,
  ): Promise<{ p: ProviderEntry; t: Target & { ok: true }; info: ResolvedModelInfo }> {
    const unavailable = () =>
      new ApiError(
        "agent.model_unavailable",
        `Model ${ref.provider}/${ref.model} is not available`,
      );
    const p = this.providers().find((x) => x.plugin === ref.provider);
    if (!p) {
      const replicas = this.replicas;
      if (
        replicas &&
        (await replicas
          .isolationRefusesKey(ref.provider, "provides:model-provider@2", orgId)
          .catch(() => false))
      ) {
        throw new ApiError("agent.model_unavailable", ISOLATION_UNAVAILABLE_MESSAGE);
      }
      throw unavailable();
    }
    const on = orgId === undefined ? new Set<string>() : await this.enablement.enabledIn(orgId);
    const t = await this.target(p, orgId, on);
    if (!t.ok) {
      throw new ApiError(
        "agent.model_unavailable",
        t.reason === "org_configured"
          ? `Model provider ${ref.provider} is configured by each organization`
          : t.reason === "not_enabled"
            ? `Model provider ${ref.provider} is not enabled in this organization`
            : `Model provider ${ref.provider} needs configuration in this organization`,
      );
    }
    await this.assertProviderAvailable(ref.provider);
    const info = (await this.models(p, t)).find((m) => m.id === ref.model);
    if (!info) throw unavailable();
    if (info.kind === "image_generation") {
      // callable only with valid info and a provider that implements generateImage
      if (!info.imageGeneration || typeof p.impl.generateImage !== "function") throw unavailable();
    } else if (info.kind !== "chat" && info.kind !== "embedding") throw unavailable();
    if (kind !== "callable" && info.kind !== kind) {
      throw new ApiError(
        "agent.model_unavailable",
        `Model ${ref.provider}/${ref.model} is not ${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} model`,
      );
    }
    await this.assertModelEnabled(orgId, ref.provider, ref.model);
    return { p, t, info: info as ResolvedModelInfo };
  }

  private async assertProviderAvailable(provider: string): Promise<void> {
    if (!(await this.platformAllows(provider))) {
      throw new ApiError(
        "agent.model_unavailable",
        `The platform administrator turned off model provider ${provider}`,
      );
    }
  }

  private async assertModelEnabled(
    orgId: string | undefined,
    provider: string,
    model: string,
  ): Promise<void> {
    const key = modelKey(provider, model);
    const [platform, org] = await Promise.all([
      this.enablement.disabled(null),
      orgId === undefined ? Promise.resolve(new Set<string>()) : this.enablement.disabled(orgId),
    ]);
    if (platform.has(key) || org.has(key)) {
      throw new ApiError("agent.model_unavailable", `Model ${provider}/${model} is disabled`);
    }
  }
}

/** The model provider registry (one instance; the models and agents domains read it). */
@Module({
  imports: [ExtensionStateModule, ModelEnablementModule, PlatformCapabilityPolicyModule],
  providers: [ProviderRegistry, ModelBudgetAdmission],
  exports: [ProviderRegistry],
})
export class ProvidersModule {}
