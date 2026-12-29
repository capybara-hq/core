import {
  type ContentBlock,
  type ModelUsage,
  type ParamValue,
  type StopReason,
  sanitizeParams,
} from "@capybara-hq/plugin-sdk";
import type { AgentDefinition, ModelRef } from "../agents/definition.js";
import {
  effectiveDefinition,
  NO_SELECTION,
  type Selection,
  sameModel,
} from "../conversations/selection.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import type { ModelBudgetSite } from "../models/budget-admission.js";
import type { CompactionSettingsService } from "../runtime/compaction-settings.service.js";
import { estimateTokens } from "../runtime/context/tokens.js";
import type { HookRunner } from "../runtime/hook-calls.js";
import {
  consumeModelStream,
  deltaChars,
  type MediaSourceDeps,
  MediaUnavailableError,
} from "../runtime/model-call.js";
import { type ProviderRegistry, prepareModelStream } from "../runtime/providers.js";
import {
  type DriftReason,
  loadSnapshotMedia,
  reconstructRequest,
  type SubagentTemplateRef,
} from "./reconstruct.js";
import type { CaseSnapshot } from "./snapshot.js";

/**
 * 单步回放（D2 / C5）：由用例快照还原某一步的模型请求，换成候选（agent 版本 / 模型 / 参数 / 指令）重发，
 * 与快照里该步的回复（基线）比较。工具定义沿用记录（C5）；媒体按快照的组织与对话取原附件（C3）。
 * 只读快照，不写任何日志。
 */

/** 评测候选：各项都可缺省（缺省 = 沿用用例自己的）。 */
export interface EvalCandidate {
  agentVersion?: number;
  model?: ModelRef;
  modelParams?: Record<string, ParamValue>;
  instructions?: string;
}

/** 某个用例上的候选（{@link resolveCandidate}）。 */
export interface ResolvedCandidate {
  definition: AgentDefinition;
  agentVersion: number;
  model: ModelRef;
  /** 发送前再按候选模型的声明宽松处理（补默认值，见 {@link replayStep}）。 */
  params: Record<string, ParamValue>;
  /** 与用例的原版本、原定义完全相同时为 false：此时按基线还原（不改 system / 参数，漂移可比）。 */
  changed: boolean;
  /** The run used a person's model switch and the candidate's model replaces it (`model_switched`). */
  overridesSwitch: boolean;
  /**
   * A plugin template's child case: the template's current version (set by the worker), compared
   * with the logged one for `subagent_changed` when the candidate changed.
   */
  subagentTemplate?: SubagentTemplateRef;
  /**
   * A child case under another agent version: that version's own definition (with the candidate's
   * instructions), compared with the logged sub-agent for `subagent_changed`. Never rendered.
   */
  subagentVersion?: AgentDefinition;
}

/** Where a child case's sub-agent came from (`subagent_started.template.source`). */
export type SubagentSource = "general" | "inline" | "plugin" | "agent";

/** 候选一次请求的输出。 */
export interface ReplayOutput {
  content: ContentBlock[];
  stopReason: StopReason;
  usage: ModelUsage;
  provider: string;
  model: string;
  latencyMs: number;
}

export interface StepReplayDeps {
  registry: Pick<ProviderRegistry, "resolve">;
  hooks?: HookRunner;
  config: Pick<KernelConfigService, "get">;
  /** 附件来源（与运行时同一个，按组织 + 对话取）；不给时媒体一律按「不再可用」占位。 */
  media?: MediaSourceDeps;
  /**
   * The org's effective compaction settings (context compaction spec §4.9): a candidate model
   * recomputes the hard fit against the same `R` the run used. Absent: the built-in default.
   */
  compactionSettings?: Pick<CompactionSettingsService, "resolve">;
}

/** 键排序后的 JSON（比较参数是否相同）。 */
const canonical = (v: Record<string, ParamValue>) =>
  JSON.stringify(
    Object.keys(v)
      .sort()
      .map((k) => [k, v[k]]),
  );

/**
 * 候选在某个用例上所用的模型（{@link resolveCandidate} 的同一规则）：候选模型，否则候选版本的模型，否则用例原版本的
 * 模型（`baseModel`）。估算只用存好的 `base_model`，不读快照。
 * A child case (`subagent` given) keeps its logged model unless the candidate names one; only an
 * org agent child (`agent`) takes another version's model, as its dispatch would (a template's
 * tier does not follow the parent's model).
 */
export function candidateModel(
  baseModel: ModelRef,
  c: EvalCandidate,
  versionDef?: AgentDefinition,
  switchedModel?: ModelRef,
  subagent?: SubagentSource,
): ModelRef {
  if (c.model !== undefined) return c.model;
  if (subagent !== undefined && subagent !== "agent") return baseModel;
  // a candidate version keeps the person's switch, as resolveCandidate replays it (a child case
  // has no switch: its model is the logged one)
  if (c.agentVersion !== undefined && versionDef !== undefined) {
    return switchedModel ?? versionDef.model;
  }
  return baseModel;
}

/**
 * 候选落到某个用例上：定义取候选版本的（`versionDef`，由调用方按 `agentVersion` 查好），否则用例自己的版本；
 * 指令、模型覆盖其上。参数：给了用候选的；没给时模型未变沿用定义的 `modelParams`，换了模型为空（原参数属于原模型）。
 * `base.definition` is the definition the run used (`caseBase`: the person's switch applied); a
 * candidate version gets the same switch (`base.selection`) unless the candidate sets a model.
 */
export function resolveCandidate(
  base: { definition: AgentDefinition; agentVersion: number; selection?: Selection },
  c: EvalCandidate,
  versionDef?: AgentDefinition,
  /** A child case: its sub-agent's source (the definition is then always the logged one). */
  subagent?: SubagentSource,
): ResolvedCandidate {
  const selection = base.selection ?? NO_SELECTION;
  const agentVersion = c.agentVersion ?? base.agentVersion;
  // a child case renders its logged effective definition; another version is only compared
  const from =
    subagent === undefined && c.agentVersion !== undefined && versionDef !== undefined
      ? effectiveDefinition(versionDef, selection)
      : base.definition;
  const model = candidateModel(
    base.definition.model,
    c,
    versionDef,
    selection.model ?? undefined,
    subagent,
  );
  // an org agent child under another version runs that version's params, as its dispatch would,
  // even when the model stayed the same
  const orgAgentVersion =
    subagent === "agent" && c.agentVersion !== undefined && versionDef !== undefined
      ? versionDef
      : undefined;
  let params: NonNullable<AgentDefinition["modelParams"]>;
  if (c.modelParams !== undefined) {
    params = c.modelParams;
  } else if (orgAgentVersion !== undefined && sameModel(model, orgAgentVersion.model)) {
    params = { ...(orgAgentVersion.modelParams ?? {}) };
  } else if (sameModel(model, from.model)) {
    params = { ...(from.modelParams ?? {}) };
  } else {
    params = {};
  }
  const definition: AgentDefinition = {
    ...withInstructions(from, c.instructions),
    model,
    modelParams: params,
  };
  const changed =
    agentVersion !== base.agentVersion ||
    !sameModel(model, base.definition.model) ||
    definition.instructions !== base.definition.instructions ||
    canonical(params) !== canonical(base.definition.modelParams ?? {});
  const overridesSwitch = selection.model !== null && !sameModel(model, selection.model);
  const otherVersion =
    subagent !== undefined && agentVersion !== base.agentVersion && versionDef !== undefined;
  return {
    definition,
    agentVersion,
    model,
    params,
    changed,
    overridesSwitch,
    ...(otherVersion && {
      subagentVersion: withInstructions(versionDef, c.instructions),
    }),
  };
}

/**
 * A candidate's `instructions` override: the prompt files it was joined from no longer describe
 * it, so they are dropped (never model-visible either way).
 */
function withInstructions(def: AgentDefinition, instructions: string | undefined): AgentDefinition {
  if (instructions === undefined) return def;
  const { instructionFiles: _files, ...rest } = def;
  return { ...rest, instructions };
}

/**
 * 候选请求已经发出、但没有正常收完（出错、超时、中止）：`tokens` 是这次尝试应计入预算的估算用量，
 * `cause` 是原始错误（调用方按它分类重试）。请求发出之前的失败（解析模型、取附件）原样抛出，不计费。
 */
export class ReplayAttemptError extends Error {
  readonly usage: ModelUsage;
  get tokens(): number {
    return this.usage.inputTokens + this.usage.outputTokens;
  }

  constructor(
    override readonly cause: unknown,
    inputTokens: number,
    outputTokens = 0,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.usage = { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 };
    this.name = "ReplayAttemptError";
  }
}

type SnapshotEvent = CaseSnapshot["events"][number];

/** 快照里该步的回复（`assistantSeq`）与其后同一步的第一条 usage。 */
function baselineOf(
  s: CaseSnapshot,
  call: { seq: number; step: number; assistantSeq: number },
): { content: ContentBlock[]; stopReason: StopReason; usage: ModelUsage | null } {
  const reply = s.events.find((e) => e.seq === call.assistantSeq);
  const p = (reply?.payload ?? { content: [], stopReason: "end_turn" }) as {
    content: ContentBlock[];
    stopReason: StopReason;
  };
  const usage = s.events.find(
    (e: SnapshotEvent) =>
      e.type === "usage" &&
      (e.payload as { purpose?: string }).purpose === undefined &&
      e.runId === s.runId &&
      e.seq > call.seq &&
      (e.payload as { step: number }).step === call.step,
  );
  let u: ModelUsage | null = null;
  if (usage) {
    const x = usage.payload as ModelUsage;
    u = {
      inputTokens: x.inputTokens,
      outputTokens: x.outputTokens,
      cacheReadTokens: x.cacheReadTokens,
      cacheWriteTokens: x.cacheWriteTokens,
    };
  }
  return { content: p.content, stopReason: p.stopReason, usage: u };
}

/**
 * 回放一步：基线取快照里该步的回复与用量；候选请求 = `reconstructRequest`（候选未变时按基线还原，
 * 否则带候选的定义、版本与参数——参数按候选模型的声明宽松处理，与运行时一致），用 `consumeModelStream` 收完。
 * 请求发出之前的错误原样抛出（`agent.model_unavailable`、取附件暂时失败为 `MediaUnavailableError`）；请求发出之后的
 * 错误包成 {@link ReplayAttemptError}（带估算用量，调用方计入预算后按 `cause` 分类重试）。
 * The candidate model resolves in the snapshot's org like the runtime (its effective provider
 * config and disabled lists: a model disabled there is `agent.model_unavailable`, spec B §5.3).
 * 不另设单次请求的墙钟时限：与运行时一样只有流空闲看门狗（`streamIdleTimeoutMs` / `runtime.streamIdleMs`）。
 */
export async function replayStep(
  d: StepReplayDeps,
  s: CaseSnapshot,
  call: { seq: number; step: number; assistantSeq: number },
  candidate: ResolvedCandidate,
  signal: AbortSignal,
  budgetSite?: ModelBudgetSite,
): Promise<{
  baseline: { content: ContentBlock[]; stopReason: StopReason; usage: ModelUsage | null };
  candidate: ReplayOutput;
  drift: DriftReason[];
}> {
  const baseline = baselineOf(s, call);
  const { provider, info } = await d.registry.resolve(s.orgId, candidate.model);
  // the reserve the run's hard fit guard used (a candidate recomputes the fit against its window)
  const reserveTokens =
    d.compactionSettings === undefined
      ? undefined
      : (await d.compactionSettings.resolve(s.orgId)).reserveTokens;
  let media: Awaited<ReturnType<typeof loadSnapshotMedia>> | undefined;
  if (d.media) {
    try {
      media = await loadSnapshotMedia(s, call.seq, info, d.media);
    } catch (err) {
      throw new MediaUnavailableError(err);
    }
  }
  const { request, drift, mediaTokens } = reconstructRequest(s, call.seq, {
    model: info,
    ...(reserveTokens !== undefined && { reserveTokens }),
    ...(candidate.changed && {
      definition: candidate.definition,
      agentVersion: candidate.agentVersion,
      params: sanitizeParams(info.parameters, candidate.params).value,
      modelRef: candidate.model,
      ...(candidate.subagentTemplate !== undefined && {
        subagentTemplate: candidate.subagentTemplate,
      }),
      ...(candidate.subagentVersion !== undefined && {
        subagentVersion: candidate.subagentVersion,
      }),
    }),
    ...(media !== undefined && { mediaInfo: media.mediaInfo, media: media.media }),
  });
  const idleMs = info.streamIdleTimeoutMs ?? d.config.get().runtime.streamIdleMs;
  const stream = await prepareModelStream(
    provider,
    request,
    {
      ...candidate.model,
      orgId: s.orgId,
      purpose: "eval",
      hooks: d.hooks,
      budgetSite,
      step: call.step,
      attempt: 1,
    },
    signal,
  );
  const started = Date.now();
  let streamedChars = 0;
  let out: Awaited<ReturnType<typeof consumeModelStream>>;
  try {
    out = await consumeModelStream(stream, request.model, idleMs, signal, (ev) => {
      streamedChars += deltaChars(ev);
    });
  } catch (err) {
    // 请求已发出：供应商流里不带中途用量（model-provider@2 只在 message_complete 给 usage），
    // 按估算计费——输入 = 与运行时同一个估算器，输出 = 已流出的字符数 / 4
    const input = estimateTokens(request.messages, request.system, request.tools, mediaTokens);
    throw new ReplayAttemptError(err, input, Math.ceil(streamedChars / 4));
  }
  return {
    baseline,
    candidate: {
      content: out.content,
      stopReason: out.stopReason,
      usage: out.usage,
      provider: candidate.model.provider,
      model: candidate.model.model,
      latencyMs: Date.now() - started,
    },
    drift,
  };
}
