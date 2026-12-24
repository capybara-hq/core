import {
  type ContentBlock,
  type LocalizedName,
  type Logger,
  type ModelRequest,
  type ModelUsage,
  type ParamValue,
  type StopReason,
  sanitizeParams,
} from "@capybara-hq/plugin-sdk";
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
import type { HookDenial } from "../runtime/hook-calls.js";
import { consumeModelStream, deltaChars } from "../runtime/model-call.js";
import {
  type ChatRequestSite,
  type ListedModelInfo,
  ModelRequestDenied,
  ProviderListError,
  ProviderRegistry,
  prepareModelStream,
} from "../runtime/providers.js";
import { StorageService } from "../storage/storage.service.js";
import type { ModelBudgetSite } from "./budget-admission.js";
import { IMAGE_PURPOSE, imagePurposeState } from "./image-usable.js";

/**
 * 模型用途映射（C9）：内核与插件按「用途」取模型，不在代码里写死模型。
 * - 用途 = 内核用途 {@link KERNEL_PURPOSES}（目前只有评委 `eval`），或已加载插件 `permissions.models` 声明的；
 * - 映射 = 部署默认（`org_id` 为 null，超级管理员设）+ 组织覆盖（组织管理员设，`org.models.manage`）；
 *   生效的映射先取组织覆盖、再取部署默认，都没有 → `model.unconfigured`；
 * - a target's kind must equal the purpose's kind; an org's override must be enabled in the org on
 *   save (a deployment default: not disabled on the platform), and an effective target disabled in
 *   the org (by either layer) counts as unconfigured there (spec B §5.3)；参数按目标模型自己的声明严格校验；
 * - 每次都查 PG，不在进程内缓存（多副本下改映射立即生效）。`ctx.models` 仍预留，插件暂不能调用。
 */

/** The kinds a purpose can need: the callable model kinds. */
export type PurposeKind = "chat" | "embedding" | "image_generation";

/** What a purpose needs of its target model beyond its kind. */
export interface PurposeRequires {
  /** The target model must declare `capabilities.vision`. */
  vision?: true;
}

interface KernelPurpose {
  purpose: string;
  kind: PurposeKind;
  requires?: PurposeRequires;
  /** Absent when the purpose falls back or degrades safely when unset. */
  fallback?: "none";
  /** Warning shown when `fallback` is `"none"`, the purpose is unset, and selectable models exist. */
  unsetWarning?: { zh: string; en: string };
  label: { zh: string; en: string };
  description: { zh: string; en: string };
}

const SUBAGENT_DESCRIPTION = {
  zh: "按这一档派发的子智能体使用它。未设置时，沿用派发它的智能体的模型。",
  en: "Sub-agents dispatched on this tier use this model. If unset, they use the dispatching agent's model.",
};

/**
 * Purposes the kernel declares: the eval judge, and the three sub-agent model tiers (phase C,
 * spec §5.4: `fast` / `standard` / `capable` → `subagent_<tier>`; an unmapped tier runs on the
 * parent's model).
 */
export const KERNEL_PURPOSES: readonly KernelPurpose[] = [
  {
    purpose: "eval",
    kind: "chat",
    fallback: "none",
    unsetWarning: {
      zh: "还没有设置评测评委：评测不能使用评委。",
      en: "No eval judge is set: evals cannot use a judge.",
    },
    label: { zh: "评测评委", en: "Eval judge" },
    description: {
      zh: "比较基线与候选的回复，判定是否通过。未设置时，评测不能使用评委。",
      en: "Compares the baseline and candidate replies to decide whether the evaluation passes. If unset, evaluations cannot use a judge.",
    },
  },
  {
    purpose: "loop_check",
    kind: "chat",
    label: { zh: "循环检测", en: "Loop detection" },
    description: {
      zh: "开启辅助模型检查后，根据重复模式和工具成功情况判断运行是否停滞。未设置时仅使用规则检测。",
      en: "When enabled, checks for stalled runs using repetition patterns and tool success flags. If unset, only rule-based detection runs.",
    },
  },
  /** Conversation titles (UI refresh B); unmapped → the conversation's current chat model. */
  {
    purpose: "title",
    kind: "chat",
    label: { zh: "会话标题", en: "Conversation titles" },
    description: {
      zh: "为新会话起标题。未设置时，使用会话当前的模型。",
      en: "Generates titles for new conversations. If unset, the conversation's current model is used.",
    },
  },
  /**
   * The command-review classifier (auto mode spec §5.3); unmapped → no classifier runs and an
   * `unsure` command is asked about.
   */
  {
    purpose: "review",
    kind: "chat",
    label: { zh: "命令审查", en: "Command review" },
    description: {
      zh: "判断规则拿不准的命令能否执行。未设置时，这类命令改为询问。",
      en: "Decides whether to run commands when the rules are inconclusive. If unset, those commands require confirmation.",
    },
  },
  /**
   * The `WebFetch` extraction call (web tools spec §5); unmapped → the calling conversation's
   * current chat model (a sub-agent's call: the sub-agent's).
   */
  {
    purpose: "web_fetch",
    kind: "chat",
    label: { zh: "网页提取", en: "Web page extraction" },
    description: {
      zh: "从抓取到的网页里提取需要的内容。未设置时，使用调用它的会话（或子智能体）的模型。",
      en: "Extracts the requested content from fetched web pages. If unset, the calling conversation's or sub-agent's model is used.",
    },
  },
  /**
   * The compaction summarizer (compaction model spec); unmapped → the model whose next request the
   * summary serves (the conversation's model, or the overflowed rung on the reactive path).
   */
  {
    purpose: "compaction",
    kind: "chat",
    label: { zh: "摘要压缩", en: "Compaction" },
    description: {
      zh: "为长对话写摘要。未设置时，使用会话自己的模型；设置后，对话记录会发给这个模型的服务商。建议选上下文窗口大、价格低的模型。",
      en: "Summarizes long conversations. If unset, the conversation's own model is used. If set, the conversation transcript is sent to this model's provider. Choose an inexpensive model with a large context window.",
    },
  },
  {
    purpose: "subagent_fast",
    kind: "chat",
    label: { zh: "子智能体：快速", en: "Sub-agent: fast" },
    description: SUBAGENT_DESCRIPTION,
  },
  {
    purpose: "subagent_standard",
    kind: "chat",
    label: { zh: "子智能体：标准", en: "Sub-agent: standard" },
    description: SUBAGENT_DESCRIPTION,
  },
  {
    purpose: "subagent_capable",
    kind: "chat",
    label: { zh: "子智能体：最强", en: "Sub-agent: capable" },
    description: SUBAGENT_DESCRIPTION,
  },
  /** The `GenerateImage` tool's model; no fallback: unmapped → `model.unconfigured`. */
  {
    purpose: "image",
    kind: "image_generation",
    fallback: "none",
    unsetWarning: {
      zh: "有可用的图片生成模型，但还没设置：智能体不能生成图片。",
      en: "Image generation models are available, but no model is set: agents cannot generate images.",
    },
    label: { zh: "图片生成", en: "Image generation" },
    description: {
      zh: "智能体生成图片时使用。未设置时，智能体不能生成图片。",
      en: "Used when agents generate images. If unset, agents cannot generate images.",
    },
  },
  /**
   * The model that reads an image for a model without vision; no fallback: unmapped, or a target
   * without `capabilities.vision` → `model.unconfigured`.
   */
  {
    purpose: "vision",
    kind: "chat",
    requires: { vision: true },
    fallback: "none",
    unsetWarning: {
      zh: "有模型看不了图片，还没设置识图：这些模型无法读取图片。",
      en: "Some models cannot view images, and no vision model is set: those models cannot read images.",
    },
    label: { zh: "识图", en: "Vision" },
    description: {
      zh: "替看不了图片的模型读取图片，只列出能看图片的模型。未设置时，这些模型无法读取图片。",
      en: "Reads images for models without vision. Only models with vision are listed. If unset, models without vision cannot read images.",
    },
  },
];

/** 一个用途映射到的模型与参数。 */
export interface PurposeTarget {
  model: ModelRef;
  params: Record<string, ParamValue>;
}

export interface PurposeView {
  purpose: string;
  kind: PurposeKind;
  label: { zh: string; en: string };
  description: { zh: string; en: string } | null;
  /** What the target model must support beyond its kind; absent = nothing. */
  requires?: PurposeRequires;
  /** `kernel` or the declaring extension's name. */
  declaredBy: string;
  default: PurposeTarget | null;
  override: PurposeTarget | null;
  effective: PurposeTarget | null;
  /** Warning when a no-fallback purpose is unset and selectable models exist; null otherwise. */
  unsetWarning: { zh: string; en: string } | null;
}

/**
 * A purpose as the purpose APIs return it: the view plus the declaring extension's display name
 * (`null` for a kernel purpose, or an extension without one), so a page names the extension.
 */
export interface PurposeListing extends PurposeView {
  declaredByName: LocalizedName | null;
}

/** {@link PurposeListing}s of `views`, the display names read in one call. */
export async function withDeclaredByNames(
  views: PurposeView[],
  names: { many(names: string[]): Promise<Map<string, LocalizedName | null>> },
): Promise<PurposeListing[]> {
  const plugins = views.map((v) => v.declaredBy).filter((d) => d !== "kernel");
  const found = await names.many(plugins);
  return views.map((v) => ({
    ...v,
    declaredByName: v.declaredBy === "kernel" ? null : (found.get(v.declaredBy) ?? null),
  }));
}

/** `PUT …/model-purposes/:purpose` 的 body：设映射，或 `target: null` 清除。 */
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
 * 用途请求已经发出、但没有正常收完（出错、超时、中止）：`tokens` 是应计入预算的估算用量（输入估算 + 已流出字符 / 4，
 * 与评测回放一致），`cause` 是原始错误。请求发出之前的失败（未映射、模型不可用）原样抛出。
 */
export class PurposeAttemptError extends Error {
  readonly usage: ModelUsage;
  get tokens(): number {
    return this.usage.inputTokens + this.usage.outputTokens;
  }

  constructor(
    override readonly cause: unknown,
    inputTokens: number,
    readonly provider: string,
    readonly model: string,
    outputTokens = 0,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.usage = { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 };
    this.name = "PurposeAttemptError";
  }
}

interface Declared {
  purpose: string;
  kind: PurposeKind;
  label: { zh: string; en: string };
  description: { zh: string; en: string } | null;
  requires?: PurposeRequires;
  fallback?: "none";
  unsetWarning?: { zh: string; en: string };
  declaredBy: string;
}

/** Whether enabled models exist that warrant warning about an unset no-fallback purpose. */
function hasUnsetWarningCandidates(
  decl: Pick<Declared, "kind" | "requires">,
  enabledModels: readonly ListedModelInfo[],
): boolean {
  if (decl.requires?.vision === true) {
    const hasVision = enabledModels.some(
      (m) => m.kind === decl.kind && m.capabilities.vision === true,
    );
    const hasNonVision = enabledModels.some(
      (m) => m.kind === decl.kind && m.capabilities.vision !== true,
    );
    return hasVision && hasNonVision;
  }
  return enabledModels.some((m) => m.kind === decl.kind);
}

const unknownPurpose = (purpose: string) =>
  new ApiError("model.purpose_unknown", `Unknown model purpose "${purpose}"`);

const invalid = (details: { path: string; message: string }[]) =>
  new ApiError("validation_failed", "Invalid purpose target", details);

type Row = {
  org_id: string | null;
  purpose: string;
  provider: string;
  model: string;
  params: unknown;
};

const targetOf = (r: Row | undefined): PurposeTarget | null =>
  r === undefined
    ? null
    : {
        model: { provider: r.provider, model: r.model },
        params: (r.params ?? {}) as Record<string, ParamValue>,
      };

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
  private declared(): Declared[] {
    const out: Declared[] = KERNEL_PURPOSES.map((p) => ({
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

  private find(purpose: string): Declared {
    const p = this.declared().find((x) => x.purpose === purpose);
    if (!p) throw unknownPurpose(purpose);
    return p;
  }

  private async rows(purposes: string[], orgId: string | undefined): Promise<Row[]> {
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

  private async views(decl: Declared[], orgId: string | undefined): Promise<PurposeView[]> {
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
        throw invalid([{ path: "target.model", message: "model is not available" }]);
      }
      throw e;
    }
    if (info.kind !== kind) {
      throw invalid([
        {
          path: "target.model",
          message: `this purpose needs ${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} model, not ${info.kind}`,
        },
      ]);
    }
    if (requires?.vision === true && !info.capabilities.vision) {
      throw invalid([
        { path: "target.model", message: "this purpose needs a model that can view images" },
      ]);
    }
    const issues = paramIssues("target.params", info.parameters, target.params);
    if (issues.length > 0) throw invalid(issues);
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
   * 生效的映射：组织覆盖，否则部署默认；都没有 → `model.unconfigured`；用途未声明 → `model.purpose_unknown`。
   * An effective target the org cannot use counts as unconfigured there (spec B §5.3): checked in
   * the registry's org view, so a model the platform or the org disabled, a provider off or needing
   * configuration in the org, a model gone from the org's list or of another kind than the purpose
   * all give `model.unconfigured`. A provider whose list fails (`ProviderListError`) keeps the
   * mapping: the call that follows resolves the model again and fails there, retryably, so paths
   * that only read the mapping (sub-agent tiers, eval start, `ctx.models.describe`) do not fail on
   * a transient list error.
   */
  async resolve(orgId: string, purpose: string): Promise<PurposeTarget> {
    const decl = this.find(purpose);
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
   * 按用途发一次对话请求：解析映射、按目标模型的声明宽松处理参数（补默认值，与运行时一致），用 `consumeModelStream`
   * 收完（只有流空闲看门狗）。输出上限取 `min(req.maxOutputTokens, 目标模型的 maxOutputTokens)`。
   * 请求发出之前的失败原样抛出；发出之后的失败包成 {@link PurposeAttemptError}（带估算用量）。
   * `opts.fallback`: the target used when the purpose is not mapped (`model.unconfigured`).
   * `opts.beforeSend`: called with the resolved target and the final request just before sending;
   * what it throws is thrown as is (a pre-send failure, e.g. a denied `model.request` hook).
   * `opts.paramDefaults`: values for parameters the target does not set, kept only where the
   * target model declares the key and the value fits it (e.g. `thinking: "off"` for a short call).
   */
  async chat(
    orgId: string,
    purpose: ChatRequestSite["purpose"],
    req: Omit<ModelRequest, "model" | "params">,
    signal: AbortSignal,
    opts: {
      fallback?: PurposeTarget;
      hooks: ChatRequestSite["hooks"];
      scope?: ChatRequestSite["scope"];
      budgetSite?: ModelBudgetSite;
      step?: number;
      onDenied?: (verdict: HookDenial) => Promise<void>;
      beforeSend?: (target: ModelRef, request: ModelRequest) => Promise<void>;
      paramDefaults?: Record<string, ParamValue>;
    },
  ): Promise<{
    content: ContentBlock[];
    stopReason: StopReason;
    usage: ModelUsage;
    provider: string;
    model: string;
  }> {
    const target = await this.chatTarget(orgId, purpose, opts.fallback);
    const { provider, info } = await this.providers.resolve(orgId, target.model);
    const request: ModelRequest = {
      ...req,
      model: info.id,
      // undeclared or unfitting defaults are dropped like any other parameter
      params: sanitizeParams(info.parameters, { ...opts.paramDefaults, ...target.params }).value,
      // 输出上限不超过目标模型自己的上限（与运行时 assembleModelRequest 一致）
      maxOutputTokens: Math.min(req.maxOutputTokens, info.maxOutputTokens),
    };
    const idleMs = info.streamIdleTimeoutMs ?? this.config.get().runtime.streamIdleMs;
    // A persisted loop check intent can outlive a cancelled wait for the final claim.
    const attempt = purpose === "loop_check" ? { started: false } : undefined;
    const stream = await prepareModelStream(
      provider,
      request,
      {
        ...target.model,
        orgId,
        purpose,
        hooks: opts.hooks,
        scope: opts.scope,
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
    await opts.beforeSend?.(target.model, request);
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
        provider: target.model.provider,
        model: target.model.model,
      };
    } catch (err) {
      if (attempt && !attempt.started) throw err;
      const input = estimateTokens(request.messages, request.system, request.tools);
      throw new PurposeAttemptError(
        err,
        input,
        target.model.provider,
        target.model.model,
        Math.ceil(chars / 4),
      );
    }
  }
}
