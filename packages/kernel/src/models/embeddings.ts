import {
  type EmbedRequest,
  type EmbedResult,
  type ExtensionEmbedRequest,
  type ExtensionEmbedResult,
  type ExtensionModelTarget,
  type ExtensionPermissions,
  type Logger,
  type ModelEmbeddingInfo,
  ModelError,
  validateEmbedResult,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import { estimateTextTokens } from "../runtime/context/tokens.js";
import { embeddingDeniedAudit, type HookRunner } from "../runtime/hook-calls.js";
import { modelDeniedText } from "../runtime/model-call.js";
import {
  ModelRequestDenied,
  ProviderRegistry,
  prepareEmbedding,
  supportsEmbedding,
} from "../runtime/providers.js";
import { UsageReportJobs } from "../runtime/usage-report-jobs.js";
import { readModelBudgetAccount } from "./budget-admission.js";
import { recordSettledModelUsage } from "./budget-counters.js";
import { readPriceSnapshot } from "./price-snapshot.js";
import { ModelPurposesService, type PurposeTarget } from "./purposes.js";

/** An extension's `permissions.models` (what it declared, as approved in its manifest). */
export type DeclaredModelPurposes = readonly NonNullable<ExtensionPermissions["models"]>[number][];

/** Most texts one `ctx.models.embed` call may carry (the kernel splits them by `maxBatch`). */
export const EMBED_MAX_INPUTS = 2048;

/**
 * The `ctx.models` broker for embeddings (model platform spec B §5.4). Every call:
 * - accepts only a purpose the calling extension declared in `permissions.models` with
 *   `kind: "embedding"` (`model.purpose_unknown` otherwise: the manifest is what was approved), for
 *   an org that enabled the extension (`extension.not_enabled`);
 * - resolves the org's effective target ({@link ModelPurposesService.resolve}: unmapped, or mapped
 *   to a model the org cannot use, is `model.unconfigured`) and the model in the org's view, enabled
 *   and of kind `embedding` ({@link ProviderRegistry.resolve}, bound to the org's effective config);
 * - fires `model.request` once (`purpose: "embedding"`, every text of the call, no conversation
 *   fields) through the host's hook registry before anything is sent; a policy denial (a deny, a
 *   hook error or timeout, a policy extension not loaded here or without a valid config in the org)
 *   writes one `hook.denied` audit row and rejects with `ApiError("model.hook_denied")` (403) whose
 *   message is the one a denied run step fails with: no provider call, no usage row. A call with no input sends nothing
 *   and fires nothing;
 * - refuses, with `ModelError("invalid_request")` before any hook or provider call, an input whose
 *   kernel token estimate (`estimateTextTokens`) is over the model's `maxInputTokens`;
 * - splits the input into batches of the model's `maxBatch`, calls the provider's `embed` once per
 *   batch in order with the extension's signal (plus the request's own `signal`), each batch
 *   limited by `models.embedTimeoutMs` (`ModelError("timeout")`), checks each result ({@link validateEmbedResult}: a
 *   wrong count, dimension or a non-finite number is a `ModelError` of kind `server`), and
 *   concatenates the vectors; no retries (an extension retries itself if it wants to);
 * - writes one `model_usage` row (the sum of the batches' input tokens) and, in the same
 *   transaction, owes its `usage.report` delivery while some plugin subscribes (`UsageReportJobs`,
 *   transactional outbox spec §8.1). A call that fails after the
 *   provider answered some batches (an invalid result, a later batch failing) still records their
 *   input tokens before the error reaches the extension; one that fails before any answer records
 *   nothing.
 * Purpose params are not sent: an `embed` request carries none (`EmbedRequest`).
 */
@Injectable()
export class ModelEmbeddings {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ModelPurposesService)
    private readonly purposes: Pick<ModelPurposesService, "resolve">,
    @Inject(ProviderRegistry) private readonly providers: Pick<ProviderRegistry, "resolve">,
    /** The row's `usage.report` delivery, owed with it. */
    @Inject(UsageReportJobs) private readonly usage: Pick<UsageReportJobs, "oweModelUsage">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn">,
    /** `models.embedTimeoutMs` (hot). */
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
  ) {}

  /** Refuses a purpose `plugin` did not declare with kind `embedding`, or an org it is off in. */
  private async admit(
    plugin: string,
    declared: DeclaredModelPurposes,
    orgId: string,
    purpose: string,
  ): Promise<void> {
    if (!declared.some((d) => d.purpose === purpose && d.kind === "embedding")) {
      throw new ApiError(
        "model.purpose_unknown",
        `Extension ${plugin} declared no embedding purpose "${purpose}" in permissions.models`,
      );
    }
    if (!(await isExtensionEnabled(this.kdb.db, orgId, plugin))) {
      throw new ApiError(
        "extension.not_enabled",
        `Extension ${plugin} is not enabled in organization ${orgId}`,
      );
    }
  }

  /** The org's target for the purpose and the model bound to the org's config. */
  private async target(orgId: string, purpose: string) {
    const target: PurposeTarget = await this.purposes.resolve(orgId, purpose);
    const { provider, info } = await this.providers.resolve(orgId, target.model, {
      kind: "embedding",
    });
    if (info.embedding === undefined || !supportsEmbedding(provider)) {
      // the registry drops such models from the list; kept as a guard
      throw new ApiError(
        "model.unconfigured",
        `The model configured for the "${purpose}" purpose cannot embed`,
      );
    }
    return {
      ref: target.model,
      info: info.embedding,
      provider,
    };
  }

  /**
   * One batch to the provider, limited by `models.embedTimeoutMs` (hot, read per call): at the limit
   * the call's signal aborts and the batch fails with `ModelError("timeout")`, even when the
   * provider ignores the signal (its late answer is dropped).
   */
  private async callWithTimeout(
    embed: (req: EmbedRequest, opts: { signal: AbortSignal }) => Promise<EmbedResult>,
    batch: EmbedRequest,
    signal: AbortSignal,
    model: { provider: string; id: string },
  ): Promise<EmbedResult> {
    const ms = this.config.get().models.embedTimeoutMs;
    const timer = new AbortController();
    // The caller's signal may outlive the batch: a linked signal, detached in the finally.
    const link = linkSignals([signal, timer.signal]);
    const both = link.signal;
    let handle: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const call = Promise.resolve().then(() => embed(batch, { signal: both }));
    call.catch(() => {});
    try {
      return await Promise.race([
        call,
        new Promise<never>((_, reject) => {
          handle = setTimeout(() => {
            const err = new ModelError(
              "timeout",
              `Model ${model.provider}/${model.id} did not answer an embed call within ${ms} ms`,
            );
            timer.abort(err);
            reject(err);
          }, ms);
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(handle);
      // ctx.signal lives as long as the instance: never leave a listener per batch on it
      if (onAbort) signal.removeEventListener("abort", onAbort);
      link.dispose();
    }
  }

  /**
   * `ctx.models.embed` for `plugin` (its declared purposes), aborted by `signal`; `hooks` is the
   * host's hook registry (`model.request`), absent only for a ctx built without a host (tests).
   */
  async embed(
    plugin: string,
    declared: DeclaredModelPurposes,
    request: ExtensionEmbedRequest,
    signal: AbortSignal,
    hooks: HookRunner | undefined,
  ): Promise<ExtensionEmbedResult> {
    checkRequest(request);
    // a copy, read once: the texts the hooks see are the texts sent, whatever the extension does
    // with its own request object meanwhile
    const req: ExtensionEmbedRequest = { ...request, input: request.input.slice() };
    return withOrgScope(req.orgId, () => this.embedInOrg(plugin, declared, req, signal, hooks));
  }

  private async embedInOrg(
    plugin: string,
    declared: DeclaredModelPurposes,
    req: ExtensionEmbedRequest,
    signal: AbortSignal,
    hooks: HookRunner | undefined,
  ): Promise<ExtensionEmbedResult> {
    await this.admit(plugin, declared, req.orgId, req.purpose);
    const t = await this.target(req.orgId, req.purpose);
    const dimensions = req.dimensions ?? t.info.defaultDimensions;
    if (!t.info.dimensions.includes(dimensions)) {
      throw new ApiError(
        "validation_failed",
        `Model ${t.ref.provider}/${t.ref.model} cannot produce ${dimensions} dimensions (it offers ${t.info.dimensions.join(", ")})`,
      );
    }
    const model = { provider: t.ref.provider, id: t.ref.model };
    if (req.input.length === 0) return { vectors: [], model, dimensions };
    // The kernel's estimate against the listing's limit, for every tier alike (an isolated
    // provider checks it again before dispatch): no hook, no provider call for an input over it.
    req.input.forEach((text, i) => {
      const tokens = estimateTextTokens(text);
      if (tokens > t.info.maxInputTokens) {
        throw new ModelError(
          "invalid_request",
          `Input ${i} is about ${tokens} tokens, over the ${t.info.maxInputTokens} input tokens model ${model.provider}/${model.id} accepts`,
        );
      }
    });
    const vectors: number[][] = [];
    /** Input tokens of the batches the provider answered (billed even if the call fails later). */
    let inputTokens = 0;
    let answered = 0;
    const size = Math.max(1, t.info.maxBatch);
    // the instance's signal (revocation) and the caller's own (e.g. its tool call aborted)
    // The instance's signal outlives the call: a linked signal, detached when the call ends.
    const link = req.signal ? linkSignals([signal, req.signal]) : undefined;
    const callSignal = link?.signal ?? signal;
    try {
      const payload = {
        purpose: "embedding" as const,
        orgId: req.orgId,
        extension: plugin,
        embeddingPurpose: req.purpose,
        provider: model.provider,
        model: model.id,
        input: req.input,
        ...(req.dimensions !== undefined && { dimensions: req.dimensions }),
        ...(req.inputType !== undefined && { inputType: req.inputType }),
      };
      const embed = await prepareEmbedding(t.provider, payload, hooks, callSignal).catch(
        async (err: unknown) => {
          if (!(err instanceof ModelRequestDenied)) throw err;
          const { verdict } = err;
          await this.recordDenial(embeddingDeniedAudit(payload, verdict));
          this.log.warn("embed call blocked by a policy hook", {
            plugin,
            orgId: req.orgId,
            hookPlugin: verdict.plugin,
            cause: verdict.cause,
          });
          throw new ApiError("model.hook_denied", modelDeniedText(verdict.plugin, verdict.reason));
        },
      );
      try {
        for (let i = 0; i < req.input.length; i += size) {
          callSignal.throwIfAborted();
          const batch: EmbedRequest = {
            model: t.ref.model,
            input: req.input.slice(i, i + size),
            ...(req.dimensions !== undefined && { dimensions: req.dimensions }),
            ...(req.inputType !== undefined && { inputType: req.inputType }),
          };
          const res = await this.callWithTimeout(embed, batch, callSignal, model);
          answered++;
          inputTokens += tokensOf(res);
          const problem = checkResult(batch, t.info, res);
          if (problem !== null) {
            throw new ModelError(
              "server",
              `Model ${model.provider}/${model.id} returned an invalid embedding: ${problem}`,
            );
          }
          for (const v of res.vectors) vectors.push(v);
        }
      } catch (err) {
        // the batches already answered were billed by the provider: recorded, then the error
        if (answered > 0) {
          await this.record(plugin, req.orgId, req.purpose, model, inputTokens).catch((e) =>
            this.log.warn("cannot record the usage of a failed embed call", {
              plugin,
              orgId: req.orgId,
              err: e,
            }),
          );
        }
        throw err;
      }
      await this.record(plugin, req.orgId, req.purpose, model, inputTokens);
      return { vectors, model, dimensions };
    } finally {
      link?.dispose();
    }
  }

  /** `ctx.models.describe` for `plugin`: null when the purpose maps to no model the org can use. */
  async describe(
    plugin: string,
    declared: DeclaredModelPurposes,
    req: { orgId: string; purpose: string },
  ): Promise<ExtensionModelTarget | null> {
    if (typeof req?.orgId !== "string" || typeof req.purpose !== "string") {
      throw new ApiError("validation_failed", "describe needs orgId and purpose strings");
    }
    await this.admit(plugin, declared, req.orgId, req.purpose);
    try {
      const t = await this.target(req.orgId, req.purpose);
      return {
        provider: t.ref.provider,
        id: t.ref.model,
        kind: "embedding",
        embedding: structuredClone(t.info),
      };
    } catch (e) {
      if (e instanceof ApiError && e.code === "model.unconfigured") return null;
      throw e;
    }
  }

  @Transactional()
  private async recordDenial(entry: ReturnType<typeof embeddingDeniedAudit>): Promise<void> {
    await audit(this.kdb.db, entry);
  }

  /** One `model_usage` row with its owed `usage.report` delivery. */
  @Transactional()
  private async record(
    plugin: string,
    orgId: string,
    purpose: string,
    model: { provider: string; id: string },
    inputTokens: number,
  ): Promise<void> {
    const ref = { provider: model.provider, model: model.id };
    const priceSnapshot = await readPriceSnapshot(this.kdb.db, ref);
    const tokens = Math.round(inputTokens);
    const row = await this.kdb.db
      .insertInto("model_usage")
      .values({
        org_id: orgId,
        price_snapshot: JSON.stringify(priceSnapshot),
        extension: plugin,
        purpose,
        provider: model.provider,
        model: model.id,
        input_tokens: tokens,
      })
      .returning(["id", "occurred_at"])
      .executeTakeFirstOrThrow();
    await recordSettledModelUsage(this.kdb.db, {
      orgId,
      accountId: await readModelBudgetAccount(this.kdb.db, orgId),
      usageSourceId: row.id,
      at: row.occurred_at,
      usage: { inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      snapshot: priceSnapshot,
    });
    await this.usage.oweModelUsage(row.id, orgId);
  }
}

/** A result's input tokens when it reports a usable number, else 0 (an invalid result). */
function tokensOf(res: unknown): number {
  const n = (res as { usage?: { inputTokens?: unknown } } | null)?.usage?.inputTokens;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** The request's shape (an extension is untyped JavaScript at run time). */
function checkRequest(req: ExtensionEmbedRequest): void {
  const bad = (why: string): never => {
    throw new ApiError("validation_failed", `Invalid embed request: ${why}`);
  };
  if (typeof req !== "object" || req === null) bad("expected an object");
  if (typeof req.orgId !== "string" || req.orgId === "") bad("orgId must be a string");
  if (typeof req.purpose !== "string" || req.purpose === "") bad("purpose must be a string");
  if (!Array.isArray(req.input) || req.input.some((t) => typeof t !== "string")) {
    bad("input must be an array of strings");
  }
  if (req.input.length > EMBED_MAX_INPUTS) bad(`at most ${EMBED_MAX_INPUTS} inputs per call`);
  if (req.dimensions !== undefined && !Number.isInteger(req.dimensions)) {
    bad("dimensions must be an integer");
  }
  if (req.signal !== undefined && !(req.signal instanceof AbortSignal)) {
    bad("signal must be an AbortSignal");
  }
  if (req.inputType !== undefined && req.inputType !== "query" && req.inputType !== "document") {
    bad('inputType must be "query" or "document"');
  }
}

/** {@link validateEmbedResult}, plus the result's own shape (a provider is untyped at run time). */
function checkResult(req: EmbedRequest, info: ModelEmbeddingInfo, res: unknown): string | null {
  const r = res as { vectors?: unknown; usage?: { inputTokens?: unknown } } | null;
  if (typeof r !== "object" || r === null || !Array.isArray(r.vectors)) return "no vectors";
  if (!r.vectors.every((v) => Array.isArray(v))) return "a vector is not an array";
  const tokens = r.usage?.inputTokens;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
    return "usage.inputTokens is not a non-negative number";
  }
  return validateEmbedResult(req, info, r as Parameters<typeof validateEmbedResult>[2]);
}
