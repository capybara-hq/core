import type { LocalizedName, ModelUsage, ParamValue } from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../agents/definition.js";
import { ApiError } from "../errors.js";
import type { ListedModelInfo } from "../runtime/providers.js";

/** The kinds a purpose can need: the callable model kinds. */
export type PurposeKind = "chat" | "embedding" | "image_generation";

/** What a purpose needs of its target model beyond its kind. */
export interface PurposeRequires {
  /** The target model must declare `capabilities.vision`. */
  vision?: true;
}

export interface KernelPurpose {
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
  /** Only native chats can fall back to the current chat model. */
  {
    purpose: "title",
    kind: "chat",
    label: { zh: "会话标题", en: "Conversation titles" },
    description: {
      zh: "为新会话起标题。未设置时，普通会话使用当前模型，本地智能体会话保留原有标题。",
      en: "Generates titles for new conversations. If unset, chats use their current model and local conversations keep their existing title.",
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

/** Target model and parameters mapped to a purpose. */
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

/**
 * Raised when a purpose request was sent but did not finish cleanly (error, timeout, or abort):
 * `tokens` is the estimated usage to charge against budget (estimated input + streamed chars / 4,
 * matching eval replay), and `cause` is the original error. Pre-send failures (unmapped or
 * unavailable model) are thrown as-is.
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

export interface DeclaredPurpose {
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
export function hasUnsetWarningCandidates(
  decl: Pick<DeclaredPurpose, "kind" | "requires">,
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

export const unknownPurpose = (purpose: string) =>
  new ApiError("model.purpose_unknown", `Unknown model purpose "${purpose}"`);

export const invalidPurposeTarget = (details: { path: string; message: string }[]) =>
  new ApiError("validation_failed", "Invalid purpose target", details);

export type PurposeMappingRow = {
  org_id: string | null;
  purpose: string;
  provider: string;
  model: string;
  params: unknown;
};

export const targetOf = (r: PurposeMappingRow | undefined): PurposeTarget | null =>
  r === undefined
    ? null
    : {
        model: { provider: r.provider, model: r.model },
        params: (r.params ?? {}) as Record<string, ParamValue>,
      };
