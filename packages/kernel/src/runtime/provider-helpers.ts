import { createHash } from "node:crypto";
import {
  assertValidDeclarations,
  type ExtensionManifest,
  type ExtensionPointRef,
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
  parseExtensionPoint,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { z } from "zod";
import { ApiError } from "../errors.js";
import { deploymentConfigHash } from "../extensions/config-hash.js";
import type { EffectiveConfigs } from "../extensions/effective-config.js";
import { isIsolatedPoint, isolatedCallBudget } from "../extensions/isolated/cold-start.js";
import { MODEL_RESOLUTION, type ModelResolution } from "../extensions/isolated/model-resolution.js";
import { missingOverridable } from "../extensions/org-levels.js";
import { modelKey } from "../models/enablement.js";

const CAPABILITY = "model-provider";

/** Redis cache TTL for a provider's model list (seconds). */
export const MODELS_TTL_SECONDS = 600;

/**
 * Optional provider: the `listModels()` time limit (ms) instead of the config's
 * `models.listTimeoutMs` (tests).
 */
export const LIST_MODELS_TIMEOUT = Symbol("LIST_MODELS_TIMEOUT");

/**
 * Seconds a provider whose `listModels()` failed is marked as error in listing views (platform and
 * org model pages) without retrying (shared in Redis across replicas). Listing views only; runtime
 * `resolve` still attempts each call and lets the fallback ladder retry failures.
 */
export const LIST_FAILURE_TTL_SECONDS = 15;

/**
 * How long the "model dropped from the list" warn is not repeated for the same (provider, model,
 * config digest): the list is re-read every {@link MODELS_TTL_SECONDS}, the warn is not.
 */
export const DROPPED_WARN_TTL_SECONDS = 24 * 3600;

/**
 * The shape of a cached model list. 2: every entry carries its normalised `kind` (model platform
 * providers); a format-1 entry has none, and a kernel reading it found no chat model at all.
 */
const MODELS_CACHE_FORMAT = 2;

export interface ProviderEntry {
  plugin: string;
  impl: ModelProvider;
  version?: string | undefined;
  /** The platform config's digest (`deploymentConfigHash`), shared by every following org. */
  configHash?: string | undefined;
}

/** Where a provider's calls for one org (or the platform) go: the call options and list digest. */
export type ProviderTarget =
  | { ok: true; call: ModelCallOptions; hash: string | undefined }
  | { ok: false; reason: "org_configured" | "needs_config" | "not_enabled" };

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

// A child sees the org even when it inherits platform config. Scope success, failure and
// dropped-entry markers together, including a distinct namespace for platform reads.
export function catalogHash(
  p: ProviderEntry,
  orgId: string | undefined,
  hash: string | undefined,
): string | undefined {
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
 * plugin version and the digest of the effective config the list was read with: after an upgrade
 * (the parameter declarations may have changed) or a config change (models added or removed) every
 * replica validates the new list at once instead of waiting for the old entry's TTL. The digest is
 * only a hash, never config text (no secret in the key). Old keys expire by TTL. Entries without a
 * version / digest (test doubles) use `-`. `f<n>` is the shape of the cached entry
 * ({@link MODELS_CACHE_FORMAT}): a kernel that changes what it caches bumps it, so during a rolling
 * upgrade it never reads a list an older kernel wrote.
 */
export const modelsKey = (p: ProviderEntry, hash: string | undefined) =>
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
export function listErrorKindOf(cause: unknown): ListErrorKind {
  if (isModelError(cause)) return cause.kind;
  if (typeof cause === "string" && MODEL_ERROR_KINDS.has(cause)) return cause as ModelErrorKind;
  return "unknown";
}

/**
 * Listing view failure marker ({@link LIST_FAILURE_TTL_SECONDS}), scoped by version and config
 * digest like the model list.
 */
export const listFailedKey = (p: ProviderEntry, hash: string | undefined) =>
  `capk:models-failed:${p.plugin}:${p.version ?? "-"}:${hash ?? "-"}`;

export const droppedKey = (plugin: string, hash: string | undefined, model: string) =>
  `capk:models-dropped:${plugin}:${hash ?? "-"}:${model}`;

/**
 * The digest of an org's own copy of the config. `deploymentConfigHash` masks secrets, and a copy
 * usually differs from the platform only by its key, so the org id goes into the digest: a copy
 * never shares the platform's list (or another org's), whose key may see other models.
 */
export const copyHash = (orgId: string, schema: z.ZodTypeAny | undefined, config: unknown) =>
  createHash("sha256")
    .update(`${orgId}\0${deploymentConfigHash(schema, config)}`)
    .digest("hex")
    .slice(0, 16);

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
 * Whether a provider gives an agent something to pick in an org: `usable`, at least one enabled
 * chat model; `list_failed`, its list failed (`errorKind`); `no_chat_models`, it lists but no chat
 * model is on in the org (`orgCanEnable`: a chat model the platform left on is on the org's own
 * disabled list, so an org admin can switch one on).
 */
export type ProviderChatUsability =
  | { provider: string; state: "usable" }
  | { provider: string; state: "list_failed"; errorKind: ListErrorKind }
  | { provider: string; state: "no_chat_models"; orgCanEnable: boolean };

/**
 * Raised when a provider's `listModels()` fails (e.g. upstream unavailable). Still carries code
 * `agent.model_unavailable` for HTTP callers; the runtime (`runModelStep`) treats this error type
 * as retryable on the fallback ladder, distinguishing it from non-retryable errors (provider not
 * installed, model missing, or invalid parameter declarations).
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

export function normalizeModelKind(kind: ModelInfo["kind"]): ModelKind | "other" {
  if (kind === undefined) return "chat";
  return KNOWN_KINDS.has(kind) ? kind : "other";
}

export type ModelValidationResult =
  | { ok: true; kind: ModelKind | "other" }
  | { ok: false; problem: string; cause?: unknown };

/** Validate a listed model's kind-specific declarations before caching. */
export function validateListedModel(
  provider: string,
  hasEmbed: boolean,
  m: ModelInfo,
): ModelValidationResult {
  const kind = normalizeModelKind(m.kind);
  if (kind === "chat") {
    try {
      assertValidDeclarations(provider, m.parameters);
    } catch (err) {
      return { ok: false, problem: "invalid parameter declarations", cause: err };
    }
    return { ok: true, kind };
  }
  if (kind === "embedding") {
    if (!m.embedding) return { ok: false, problem: "an embedding model without embedding info" };
    if (!isValidEmbeddingInfo(m.embedding)) {
      return { ok: false, problem: "malformed embedding info" };
    }
    if (!hasEmbed) {
      return { ok: false, problem: "an embedding model from a provider without embed" };
    }
    return { ok: true, kind };
  }
  if (
    kind === "image_generation" &&
    m.imageGeneration !== undefined &&
    !isValidImageGenerationInfo(m.imageGeneration)
  ) {
    // Absent info (or a provider without generateImage) stays listed, list-only.
    return { ok: false, problem: "malformed image generation info" };
  }
  return { ok: true, kind };
}

export function unavailableTargetMessage(
  provider: string,
  reason: "org_configured" | "not_enabled" | "needs_config",
): string {
  if (reason === "org_configured") {
    return `Model provider ${provider} is configured by each organization`;
  }
  if (reason === "not_enabled") {
    return `Model provider ${provider} is not enabled in this organization`;
  }
  return `Model provider ${provider} needs configuration in this organization`;
}

/**
 * `listModels()` with a time limit: a timeout counts as a failure; the provider's call runs on in
 * the background and its result is dropped. An isolated provider's limit adds the lane cold start
 * budget ({@link isolatedCallBudget}).
 */
export async function listModelsWithTimeout(
  impl: ModelProvider,
  call: ModelCallOptions,
  limitMs: number,
): Promise<ModelInfo[]> {
  // An isolated provider's first listing may wait for its lane to start: as for every
  // isolated call (#1824), the cold start is outside the configured limit (#1519).
  const ms = isolatedCallBudget(impl, limitMs);
  let timer: NodeJS.Timeout | undefined;
  const controller = isIsolatedPoint(impl) ? new AbortController() : undefined;
  let options: ModelCallOptions = call;
  if (controller) {
    const scope =
      call.orgId === undefined
        ? { scope: "platform" as const }
        : { scope: "org" as const, orgId: call.orgId };
    options = {
      ...call,
      signal: controller.signal,
      [MODEL_RESOLUTION]: {
        ...scope,
        deadline: performance.now() + ms,
        limitMs,
      } satisfies ModelResolution,
    } as ModelCallOptions;
  }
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

/** One implementation per plugin, in the order plugins first appear; another major is ignored. */
export function collectProviders(host: ProviderHost, log?: Pick<Logger, "warn">): ProviderEntry[] {
  const chosen = new Map<string, ProviderEntry>();
  for (const p of host.list(CAPABILITY)) {
    if (parseExtensionPoint(p.capability).major !== 2) {
      log?.warn("unsupported model-provider major version; ignored", {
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
export async function resolveProviderTarget(
  host: ProviderHost,
  effective: Pick<EffectiveConfigs, "get">,
  p: ProviderEntry,
  orgId: string | undefined,
  on: ReadonlySet<string> = new Set(),
): Promise<ProviderTarget> {
  const inst = host.current?.(p.plugin);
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
  const eff = await effective.get(orgId, p.plugin);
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

/** One warn per (provider, model, config digest) within {@link DROPPED_WARN_TTL_SECONDS}. */
export async function warnDroppedModel(
  kv: Redis,
  log: Pick<Logger, "warn"> | undefined,
  provider: string,
  model: string,
  hash: string | undefined,
  problem: string,
  cause: unknown,
): Promise<void> {
  const key = droppedKey(provider, hash, model);
  if ((await kv.get(key)) !== null) return;
  await kv.set(key, "1", "EX", DROPPED_WARN_TTL_SECONDS);
  log?.warn("model dropped from the provider's list", {
    provider,
    model,
    problem,
    ...(cause !== undefined && { err: cause }),
  });
}

export function applyOrgCatalogEnablement(
  statuses: ProviderStatus<OrgProviderState>[],
  platform: ReadonlySet<string>,
  org: ReadonlySet<string>,
): ProviderStatus<OrgProviderState>[] {
  return statuses.map((p) => ({
    ...p,
    models: p.models
      .filter((m) => !platform.has(modelKey(p.provider, m.id)))
      .map((m) => ({ ...m, disabled: org.has(modelKey(p.provider, m.id)) })),
  }));
}

export function applyListEnablement(
  statuses: ProviderStatus[],
  orgId: string | undefined,
  platform: ReadonlySet<string>,
  org: ReadonlySet<string>,
): ProviderStatus[] {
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

export function toChatUsability(
  catalog: ProviderStatus<OrgProviderState>[],
): ProviderChatUsability[] {
  const out: ProviderChatUsability[] = [];
  for (const p of catalog) {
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

export function settledToProviderStatus(
  provider: string,
  available: boolean,
  result: PromiseSettledResult<KernelModelInfo[] | "org_configured" | "needs_config">,
  log?: Pick<Logger, "warn">,
): ProviderStatus {
  const base = {
    provider,
    plugin: provider,
    ...(available ? {} : { available: false as const }),
  };
  if (result.status === "fulfilled") {
    if (typeof result.value === "string") {
      return { ...base, status: result.value, models: [] };
    }
    return { ...base, status: "ok", models: result.value };
  }
  log?.warn("model provider listModels failed; skipped", { provider, err: result.reason });
  const error =
    result.reason instanceof ApiError
      ? result.reason.message
      : `Model provider ${provider} failed to list its models`;
  const errorKind = listErrorKindOf(
    result.reason instanceof ProviderListError ? result.reason.cause : result.reason,
  );
  return { ...base, status: "error", error, errorKind, models: [] };
}

export function buildIsolatedModelCall(
  impl: ModelProvider,
  call: ModelCallOptions,
  orgId: string,
  info: ResolvedModelInfo,
  getConfig: () => {
    attachments: { requestMediaBytes: number };
    runtime: { streamIdleMs: number };
  },
): ModelCallOptions {
  if (!isIsolatedPoint(impl)) return call;
  const config = getConfig();
  return {
    ...call,
    [MODEL_RESOLUTION]: {
      scope: "org",
      orgId,
      info: structuredClone(info),
      mediaBytes: config.attachments.requestMediaBytes,
      idleMs: config.runtime.streamIdleMs,
    } satisfies ModelResolution,
  } as ModelCallOptions;
}
