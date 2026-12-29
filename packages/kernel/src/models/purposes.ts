import { isDeepStrictEqual } from "node:util";
import { type Logger, type ModelRequest, sanitizeParams } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { ModelRef, paramIssues } from "../agents/definition.js";
import { ApiError } from "../errors.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { OrgLock } from "../orgs/org-lock.js";
import { estimateTokens } from "../runtime/context/tokens.js";
import { consumeModelStream, deltaChars } from "../runtime/model-call.js";
import type {
  ModelAttempt,
  PurposeChatOptions,
  PurposeChatResult,
} from "../runtime/model-request-policy.js";
import {
  type ChatRequestSite,
  type ListedModelInfo,
  ModelRequestDenied,
  ProviderListError,
  ProviderRegistry,
  prepareModelStream,
} from "../runtime/providers.js";
import { StorageService } from "../storage/storage.service.js";
import { IMAGE_PURPOSE, imagePurposeState } from "./image-usable.js";
import {
  type DeclaredPurpose,
  hasUnsetWarningCandidates,
  invalidPurposeTarget,
  KERNEL_PURPOSES,
  PurposeAttemptError,
  type PurposeKind,
  type PurposeMappingRow,
  type PurposeRequires,
  type PurposeTarget,
  type PurposeView,
  targetOf,
  unknownPurpose,
} from "./purpose-helpers.js";

export {
  KERNEL_PURPOSES,
  PurposeAttemptError,
  type PurposeKind,
  type PurposeListing,
  type PurposeRequires,
  type PurposeTarget,
  type PurposeView,
  withDeclaredByNames,
} from "./purpose-helpers.js";

/**
 * Kernel and plugin purposes use the org override or deployment default read from PG each time.
 * Validate model kind, parameters and enablement in the scope that owns the mapping (spec B §5.3).
 */

/** Request body for `PUT .../model-purposes/:purpose`: set mapping or clear with `target: null`. */
export const PURPOSE_PUT = z
  .object({
    target: z
      .object({
        model: ModelRef.strict(),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type PurposePut = z.infer<typeof PURPOSE_PUT>;
/** {@link PURPOSE_PUT} as a DTO (`@ZBody(PurposePutDto)`). */
export class PurposePutDto extends createZodDto(PURPOSE_PUT, "ModelPurposePut") {}

/**
 * The model purposes (one provider). Extension-declared purposes come from the manifests in the
 * {@link ExtensionRegistry}; targets resolve through the model provider registry.
 */
@Injectable()
export class ModelPurposesService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(ExtensionRegistry) private readonly extensions: ExtensionRegistry,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ProviderRegistry)
    private readonly providers: Pick<
      ProviderRegistry,
      "resolve" | "platformInfo" | "listWithStatus"
    >,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    /** The `image` purpose's availability needs an object store (`GenerateImage` delivers there). */
    @Inject(StorageService) private readonly storage: Pick<StorageService, "available">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn">,
  ) {}

  /** All declared purposes: kernel purposes first, then extensions in load order. */
  private declared(): DeclaredPurpose[] {
    const out: DeclaredPurpose[] = KERNEL_PURPOSES.map((p) => ({
      purpose: p.purpose,
      kind: p.kind,
      label: { ...p.label },
      description: { ...p.description },
      ...(p.requires !== undefined && { requires: { ...p.requires } }),
      ...(p.fallback !== undefined && { fallback: p.fallback }),
      ...(p.unsetWarning !== undefined && { unsetWarning: { ...p.unsetWarning } }),
      declaredBy: "kernel",
    }));
    const seen = new Set(out.map((p) => p.purpose));
    for (const m of this.extensions.manifests()) {
      for (const p of m.permissions?.models ?? []) {
        if (seen.has(p.purpose)) continue;
        seen.add(p.purpose);
        out.push({
          purpose: p.purpose,
          kind: p.kind,
          label: { zh: p.label.zh, en: p.label.en },
          description:
            p.description === undefined ? null : { zh: p.description.zh, en: p.description.en },
          declaredBy: m.name,
        });
      }
    }
    return out;
  }

  private find(purpose: string): DeclaredPurpose {
    const p = this.declared().find((x) => x.purpose === purpose);
    if (!p) throw unknownPurpose(purpose);
    return p;
  }

  private async rows(purposes: string[], orgId: string | undefined): Promise<PurposeMappingRow[]> {
    if (purposes.length === 0) return [];
    return this.db
      .selectFrom("model_purpose_mappings")
      .select(["org_id", "purpose", "provider", "model", "params"])
      .where("purpose", "in", purposes)
      .where((eb) =>
        orgId === undefined
          ? eb("org_id", "is", null)
          : eb.or([eb("org_id", "is", null), eb("org_id", "=", orgId)]),
      )
      .execute();
  }

  private async enabledModels(orgId: string | undefined): Promise<ListedModelInfo[]> {
    const statuses =
      orgId === undefined
        ? await this.providers.listWithStatus()
        : await this.providers.listWithStatus(orgId);
    return statuses.flatMap((p) =>
      p.status === "ok" && p.available !== false ? p.models.filter((m) => m.disabled !== true) : [],
    );
  }

  private async views(decl: DeclaredPurpose[], orgId: string | undefined): Promise<PurposeView[]> {
    const rows = await this.rows(
      decl.map((p) => p.purpose),
      orgId,
    );
    const entries = decl.map((p) => {
      const def = targetOf(rows.find((r) => r.purpose === p.purpose && r.org_id === null));
      const ovr =
        orgId === undefined
          ? null
          : targetOf(rows.find((r) => r.purpose === p.purpose && r.org_id === orgId));
      const effective = ovr ?? def;
      const unset = (orgId === undefined ? def : effective) === null;
      return { p, def, ovr, effective, needsWarningCheck: p.fallback === "none" && unset };
    });
    const enabledModels = entries.some((e) => e.needsWarningCheck)
      ? await this.enabledModels(orgId)
      : [];
    return entries.map(({ p, def, ovr, effective, needsWarningCheck }) => ({
      purpose: p.purpose,
      kind: p.kind,
      label: p.label,
      description: p.description,
      ...(p.requires !== undefined && { requires: p.requires }),
      declaredBy: p.declaredBy,
      default: def,
      override: ovr,
      effective,
      unsetWarning:
        needsWarningCheck &&
        p.unsetWarning !== undefined &&
        hasUnsetWarningCandidates(p, enabledModels)
          ? { ...p.unsetWarning }
          : null,
    }));
  }

  /** 全部用途与映射；不给 `orgId` = 部署级视图（`override` 一律为 null）。 */
  async list(orgId?: string): Promise<PurposeView[]> {
    return this.views(this.declared(), orgId);
  }

  /**
   * Whether each purpose (kernel and extension-declared) resolves to a usable model for the org
   * now, as {@link resolve} decides, without naming the model (the agent form's gate for
   * `GenerateImage`, readable by every member). The `image` purpose reads `GenerateImage`'s own
   * predicate ({@link imagePurposeState}: an image model callable now and an object store).
   */
  async availability(orgId: string): Promise<{ purpose: string; available: boolean }[]> {
    const out: { purpose: string; available: boolean }[] = [];
    for (const d of this.declared()) {
      if (d.purpose === IMAGE_PURPOSE) {
        // `GenerateImage`'s own predicate: the form offers the tool exactly when it is listed
        const state = await imagePurposeState(
          {
            purposes: this,
            providers: this.providers,
            storage: this.storage,
            log: this.log,
            config: this.config,
          },
          orgId,
        );
        out.push({ purpose: d.purpose, available: state.usable === "usable" });
        continue;
      }
      const available = await this.resolve(orgId, d.purpose).then(
        () => true,
        (e: unknown) => {
          if (e instanceof ApiError && e.code === "model.unconfigured") return false;
          throw e;
        },
      );
      out.push({ purpose: d.purpose, available });
    }
    return out;
  }

  /**
   * 校验目标：模型可解析且启用（an org's override for the org, a deployment default in the
   * platform view）、its kind is the purpose's `kind`、参数按它的声明严格通过。
   */
  private async check(
    orgId: string | null,
    target: PurposeTarget,
    kind: PurposeKind,
    requires?: PurposeRequires,
  ): Promise<void> {
    let info: Awaited<ReturnType<ProviderRegistry["resolve"]>>["info"];
    try {
      info =
        orgId === null
          ? await this.providers.platformInfo(target.model, { kind: "callable" })
          : (await this.providers.resolve(orgId, target.model, { kind: "callable" })).info;
    } catch (e) {
      if (e instanceof ProviderListError) throw e;
      if (e instanceof ApiError && e.code === "agent.model_unavailable") {
        throw invalidPurposeTarget([{ path: "target.model", message: "model is not available" }]);
      }
      throw e;
    }
    if (info.kind !== kind) {
      throw invalidPurposeTarget([
        {
          path: "target.model",
          message: `this purpose needs ${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} model, not ${info.kind}`,
        },
      ]);
    }
    if (requires?.vision === true && !info.capabilities.vision) {
      throw invalidPurposeTarget([
        { path: "target.model", message: "this purpose needs a model that can view images" },
      ]);
    }
    const issues = paramIssues("target.params", info.parameters, target.params);
    if (issues.length > 0) throw invalidPurposeTarget(issues);
  }

  private async set(
    orgId: string | null,
    purpose: string,
    target: PurposeTarget | null,
    actor: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<PurposeView> {
    const decl = this.find(purpose);
    if (target) await this.check(orgId, target, decl.kind, decl.requires);
    await this.write(orgId, purpose, target, actor, actorTokenId, auditDetail);
    const [view] = await this.views([decl], orgId ?? undefined);
    return view as PurposeView;
  }

  /**
   * The checks {@link set} runs before writing, nothing written: an unknown purpose, and a target
   * model the scope cannot use, of another kind, or with invalid params (the Platform tool's
   * precheck, so a known failure never reaches the confirmation card).
   */
  async validate(
    orgId: string | null,
    purpose: string,
    target: PurposeTarget | null,
  ): Promise<void> {
    const decl = this.find(purpose);
    if (target) await this.check(orgId, target, decl.kind, decl.requires);
  }

  /** The mapping write of {@link set}, under the super admin or org lock. */
  @Transactional()
  private async write(
    orgId: string | null,
    purpose: string,
    target: PurposeTarget | null,
    actor: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (orgId === null) await this.adminLock.lockAndAuthorize(actor);
    else await this.orgLock.lockAndAuthorize(orgId, actor, "org.models.manage");
    if (target === null) {
      await this.db
        .deleteFrom("model_purpose_mappings")
        .where("purpose", "=", purpose)
        .where((eb) => (orgId === null ? eb("org_id", "is", null) : eb("org_id", "=", orgId)))
        .execute();
    } else {
      const values = {
        provider: target.model.provider,
        model: target.model.model,
        params: JSON.stringify(target.params),
        updated_by: actor,
      };
      await this.db
        .insertInto("model_purpose_mappings")
        .values({ org_id: orgId, purpose, ...values })
        .onConflict((oc) =>
          oc
            .constraint("model_purpose_mappings_scope_key")
            .doUpdateSet({ ...values, updated_at: new Date() }),
        )
        .execute();
    }
    await audit(this.db.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      ...(orgId !== null && { orgId }),
      action: "model.purpose_mapped",
      target: purpose,
      detail: { scope: orgId === null ? "deployment" : "org", target, ...auditDetail },
    });
  }

  /** 设置（或 `null` 清除）部署默认；只有超级管理员（事务内复核）。 */
  setDefault(
    purpose: string,
    target: PurposeTarget | null,
    actor: string,
    actorTokenId?: string,
    /** Merged into the audit detail (a write made through the Platform tool). */
    auditDetail?: Record<string, unknown>,
  ): Promise<PurposeView> {
    return this.set(null, purpose, target, actor, actorTokenId, auditDetail);
  }

  /** 设置（或 `null` 清除）组织覆盖；事务内锁组织并复核 `org.models.manage`。 */
  setOrg(
    orgId: string,
    purpose: string,
    target: PurposeTarget | null,
    actor: string,
    actorTokenId?: string,
    /** Merged into the audit detail (a write made through the Platform tool). */
    auditDetail?: Record<string, unknown>,
  ): Promise<PurposeView> {
    return this.set(orgId, purpose, target, actor, actorTokenId, auditDetail);
  }

  /**
   * Missing or unusable targets give model.unconfigured. Keep mappings on transient list
   * errors so only callers dispatching a request need to handle a retryable listing failure.
   */
  async resolve(orgId: string, purpose: string): Promise<PurposeTarget> {
    const decl = this.find(purpose);
    const effective = await this.mappedTarget(orgId, purpose);
    try {
      const { info } = await this.providers.resolve(orgId, effective.model, {
        kind: decl.kind,
      });
      if (decl.requires?.vision === true && !info.capabilities.vision) {
        throw new ApiError(
          "model.unconfigured",
          `The model configured for the "${purpose}" purpose cannot view images`,
        );
      }
    } catch (e) {
      if (e instanceof ProviderListError) return effective;
      if (e instanceof ApiError && e.code === "agent.model_unavailable") {
        throw new ApiError(
          "model.unconfigured",
          `The model configured for the "${purpose}" purpose is not available in this organization`,
        );
      }
      throw e;
    }
    return effective;
  }

  private async mappedTarget(orgId: string, purpose: string): Promise<PurposeTarget> {
    const rows = await this.rows([purpose], orgId);
    const def = targetOf(rows.find((r) => r.purpose === purpose && r.org_id === null));
    const ovr = targetOf(rows.find((r) => r.purpose === purpose && r.org_id === orgId));
    const effective = ovr ?? def;
    if (!effective) {
      throw new ApiError(
        "model.unconfigured",
        `No model is configured for the "${purpose}" purpose`,
      );
    }
    return effective;
  }

  /** The target a {@link chat} call on `purpose` uses: the mapping, else `fallback` when unmapped. */
  private async chatTarget(
    orgId: string,
    purpose: string,
    fallback: PurposeTarget | undefined,
  ): Promise<PurposeTarget> {
    try {
      return await this.resolve(orgId, purpose);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "model.unconfigured") || !fallback) throw e;
      return fallback;
    }
  }

  /**
   * The limits of the model a {@link chat} call on `purpose` would use now (the same mapping and
   * `fallback` rule): its context window and output cap, so a caller can size its request (e.g.
   * the `WebFetch` page) before the call. Fails as `chat` does before sending.
   */
  async chatLimits(
    orgId: string,
    purpose: string,
    opts: { fallback?: PurposeTarget } = {},
  ): Promise<{ contextWindow: number; maxOutputTokens: number }> {
    const target = await this.chatTarget(orgId, purpose, opts.fallback);
    const { info } = await this.providers.resolve(orgId, target.model);
    return { contextWindow: info.contextWindow, maxOutputTokens: info.maxOutputTokens };
  }

  /**
   * Apply declared parameter defaults and cap output. Errors through beforeSend pass through.
   * Only sent failures yield PurposeAttemptError. Local titles require the same explicit
   * mapping and current owner at dispatch. Other calls may use opts.fallback when unmapped.
   */
  async chat(
    orgId: string,
    purpose: ChatRequestSite["purpose"],
    req: Omit<ModelRequest, "model" | "params">,
    signal: AbortSignal,
    options: PurposeChatOptions,
  ): Promise<PurposeChatResult> {
    const opts = { ...options };
    const local = !!opts.scope && "conversationKind" in opts.scope;
    if (local && opts.fallback !== undefined)
      throw new Error("Local titles require a mapped model");
    const target = await this.chatTarget(orgId, purpose, opts.fallback);
    const ref = local ? { ...target.model } : target.model;
    // Compare the full mapping, including parameters, so an edit cannot silently change
    // the request approved by policy. Never reroute a local excerpt to a new target.
    const binding = local
      ? {
          assertTitleMapping: async () => {
            if (!isDeepStrictEqual(await this.mappedTarget(orgId, "title"), target))
              throw new ApiError("model.unconfigured", "The title mapping changed");
          },
        }
      : undefined;
    const { provider, info } = await this.providers.resolve(orgId, ref, binding);
    const request: ModelRequest = {
      ...req,
      model: info.id,
      // undeclared or unfitting defaults are dropped like any other parameter
      params: sanitizeParams(info.parameters, { ...opts.paramDefaults, ...target.params }).value,
      maxOutputTokens: Math.min(req.maxOutputTokens, info.maxOutputTokens),
    };
    const idleMs = info.streamIdleTimeoutMs ?? this.config.get().runtime.streamIdleMs;
    // A persisted loop check intent can outlive a cancelled wait for the final claim.
    const attempt: ModelAttempt | undefined =
      local || purpose === "loop_check" ? { started: false } : undefined;
    const stream = await prepareModelStream(
      provider,
      request,
      {
        ...ref,
        orgId,
        purpose,
        hooks: opts.hooks,
        scope: opts.scope,
        localTitleAccess: opts.localTitleAccess,
        budgetSite: opts.budgetSite,
        step: opts.step ?? 0,
        attempt: 1,
      },
      signal,
      this.log,
      attempt,
    ).catch(async (error: unknown) => {
      if (error instanceof ModelRequestDenied) await opts.onDenied?.(error.verdict);
      throw error;
    });
    // Keep the binding and failure estimate independent of the observer's copies.
    if (local) await opts.beforeSend?.({ ...ref }, structuredClone(request));
    else await opts.beforeSend?.(ref, request);
    let chars = 0;
    try {
      const out = await consumeModelStream(
        stream,
        request.model,
        idleMs,
        signal,
        (ev) => {
          chars += deltaChars(ev);
        },
        this.log,
      );
      return {
        content: out.content,
        stopReason: out.stopReason,
        usage: out.usage,
        provider: ref.provider,
        model: ref.model,
      };
    } catch (err) {
      if (attempt && !attempt.started) throw err;
      const input =
        attempt?.authorizedInputTokens ??
        estimateTokens(request.messages, request.system, request.tools);
      throw new PurposeAttemptError(err, input, ref.provider, ref.model, Math.ceil(chars / 4));
    }
  }
}
