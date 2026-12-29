import { isDeepStrictEqual } from "node:util";
import {
  type EmbeddingRequestHookPayload,
  type EmbedRequest,
  type EmbedResult,
  type ImageGenerateRequest,
  type ImageGenerateResult,
  type ImageRequestHookPayload,
  type Logger,
  type ModelCallOptions,
  type ModelInfo,
  type ModelKind,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  validateModelCache,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { ModelRef } from "../agents/definition.js";
import { ApiError } from "../errors.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { inheritIsolatedPoint, isIsolatedPoint } from "../extensions/isolated/cold-start.js";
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
import {
  applyListEnablement,
  applyOrgCatalogEnablement,
  buildIsolatedModelCall,
  collectProviders,
  type ExpectedKind,
  type KernelModelInfo,
  LIST_FAILURE_TTL_SECONDS,
  LIST_MODELS_TIMEOUT,
  listErrorKindOf,
  listFailedKey,
  listModelsWithTimeout,
  MODELS_TTL_SECONDS,
  modelsKey,
  type OrgProviderState,
  type PlatformProviderState,
  type ProviderChatUsability,
  type ProviderEntry,
  type ProviderHost,
  ProviderListError,
  type ProviderStatus,
  type ProviderTarget,
  type ResolvedModelInfo,
  resolveProviderTarget,
  settledToProviderStatus,
  toChatUsability,
  unavailableTargetMessage,
  validateListedModel,
  warnDroppedModel,
} from "./provider-helpers.js";
import { RunExecution } from "./run-execution.js";

export { type ChatRequestSite, ModelRequestDenied } from "./model-request-policy.js";
export {
  type ExpectedKind,
  type KernelModelInfo,
  LIST_FAILURE_TTL_SECONDS,
  LIST_MODELS_TIMEOUT,
  type ListErrorKind,
  type ListedModelInfo,
  type OrgProviderState,
  type PlatformProviderState,
  type ProviderChatUsability,
  type ProviderHost,
  ProviderListError,
  type ProviderStatus,
  type ResolvedModelInfo,
} from "./provider-helpers.js";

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

  private providers(): ProviderEntry[] {
    return collectProviders(this.host, this.log);
  }

  private target(
    p: ProviderEntry,
    orgId: string | undefined,
    on: ReadonlySet<string> = new Set(),
  ): Promise<ProviderTarget> {
    return resolveProviderTarget(this.host, this.effective, p, orgId, on);
  }

  private models(p: ProviderEntry, t: ProviderTarget & { ok: true }): Promise<KernelModelInfo[]> {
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
    const limitMs = this.listTimeoutOverride ?? this.config.get().models.listTimeoutMs;
    let models: ModelInfo[];
    try {
      models = await listModelsWithTimeout(impl, call, limitMs);
    } catch (err) {
      throw new ProviderListError(provider, err);
    }
    const hasEmbed = typeof impl.embed === "function";
    const out: KernelModelInfo[] = [];
    for (const m of models) {
      const checked = validateListedModel(provider, hasEmbed, m);
      if (!checked.ok) {
        await warnDroppedModel(
          this.kv,
          this.log,
          provider,
          m.id,
          hash,
          checked.problem,
          checked.cause,
        );
        continue;
      }
      // An invalid cache declaration never drops the model: the kernel treats it as not caching
      // (trustedCache) and says so once per list load (idle compaction spec §9.2).
      const cacheProblem = checked.kind === "chat" ? validateModelCache(m.cache) : null;
      if (cacheProblem !== null) {
        this.log?.warn("model cache declaration invalid; treated as not caching", {
          provider,
          model: m.id,
          problem: cacheProblem,
        });
      }
      out.push({ ...m, kind: checked.kind });
    }
    return out;
  }

  /**
   * Each provider and its models (in plugin load order) for `orgId`: providers that failed to list
   * or need configuration in the org are skipped. Only enabled models (neither the platform nor the
   * org disabled them, spec B §5.3), optionally of one `kind`.
   */
  async list(
    orgId: string,
    opts: { kind?: ModelKind | "other" } = {},
  ): Promise<{ provider: string; models: KernelModelInfo[] }[]> {
    return (await this.listWithStatus(orgId)).flatMap((p) => {
      if (p.status !== "ok") return [];
      return [
        {
          provider: p.provider,
          models: opts.kind === undefined ? p.models : p.models.filter((m) => m.kind === opts.kind),
        },
      ];
    });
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
    return applyOrgCatalogEnablement(statuses, platform, org);
  }

  /**
   * Whether each provider gives an agent a model to pick in `orgId` (org readiness): the same
   * cached lists, time limit and failure markers as {@link catalog}, and the same rule as the
   * agent form's list (`list(orgId, { kind: "chat" })`: a chat model neither the platform nor the
   * org disabled). Only providers enabled in the org with a valid effective config there are
   * listed (the {@link hasProvider} gate); the others are left out, never called.
   */
  async chatUsability(orgId: string): Promise<ProviderChatUsability[]> {
    return toChatUsability(await this.catalog(orgId));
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
    return applyListEnablement(statuses, orgId, platform, org);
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
    return settled.map((r, i) => {
      const { p, available } = providers[i] as (typeof providers)[number];
      return settledToProviderStatus(p.plugin, available, r, this.log);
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
    const call = buildIsolatedModelCall(p.impl, t.call, orgId, info, () => this.config.get());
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
  ): Promise<{ p: ProviderEntry; t: ProviderTarget & { ok: true }; info: ResolvedModelInfo }> {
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
        unavailableTargetMessage(ref.provider, t.reason),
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
