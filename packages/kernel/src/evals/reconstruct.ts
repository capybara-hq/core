import {
  type ModelInfo,
  type ModelRequest,
  type ParamValue,
  sanitizeParams,
} from "@capybara-hq/plugin-sdk";
import {
  type AgentDefinition,
  AgentDefinitionSchema,
  builtinDisabled,
  canonicalDisabledSkills,
  canonicalDisabledTools,
  type ModelRef,
  normalizeStoredDefinition,
} from "../agents/definition.js";
import {
  type ConversationEvent,
  type EventPayload,
  PermissionContextMetaV1Schema,
} from "../conversations/events.js";
import { sameModel, selectionAt } from "../conversations/selection.js";
import { ApiError } from "../errors.js";
import { COMPACTION_SETTINGS } from "../identity/settings.js";
import {
  latestSummary,
  type MediaBytes,
  type MediaInfo,
  type ModelCallMeta,
  mediaRefs,
  planMedia,
  type RequestTool,
} from "../runtime/context/build.js";
import { selectCacheTtl, trustedCache } from "../runtime/context/cache-ttl.js";
import {
  applyFit,
  estimateAfterFit,
  type FitPlan,
  planFit,
  planningBounds,
  planSqueezedFit,
  sentOutputCap,
} from "../runtime/context/fit.js";
import { UNCERTAIN_COMMAND_TEXT } from "../runtime/context/pairing.js";
import {
  assertRecordedPermissionEvents,
  permissionContextHistory,
  RecordedPermissionContextError,
} from "../runtime/context/permission-profile.js";
import { estimateTokens } from "../runtime/context/tokens.js";
import {
  type AssembleModelRequestInput,
  assembleModelRequest,
  type MediaSourceDeps,
} from "../runtime/model-call.js";
import { CHILD_REMOVED_TOOLS } from "../runtime/subagents/definition.js";
import { AGENT_TOOL } from "../tools/builtin-names.js";
import { canonicalJson } from "./canonical-json.js";
import { type CaseSnapshot, toEvents } from "./snapshot.js";

/** `R` when the caller did not resolve the org's settings (the built-in platform default). */
const DEFAULT_RESERVE_TOKENS = COMPACTION_SETTINGS.parse({}).reserveTokens;

/** Two hard-fit plans trim the same messages and blocks (the recorded plan may be absent). */
function samePlan(a: FitPlan | null | undefined, b: FitPlan | undefined): boolean {
  if (a === null || a === undefined || b === undefined) return (a ?? undefined) === b;
  if (a.droppedMessageIndexes.length !== b.droppedMessageIndexes.length) return false;
  if (a.droppedMessageIndexes.some((x, i) => x !== b.droppedMessageIndexes[i])) return false;
  if (a.truncated.length !== b.truncated.length) return false;
  return a.truncated.every((t, i) => {
    const o = b.truncated[i];
    return (
      o !== undefined &&
      t.messageIndex === o.messageIndex &&
      t.block === o.block &&
      t.note === o.note
    );
  });
}

/**
 * 由用例快照还原某次模型请求（单步回放的基础，D2 / C5）。与运行时共用 {@link assembleModelRequest}，
 * 输入全部取自日志：参与构建的事件（seq ≤ 记录的 `toSeq`）、记录的 `absorbedUpToSeq` / `params` /
 * `toolChoice` / `maxOutputTokens` / `mediaBudgetBytes`，工具按记录的 specHash 从快照取（C5：工具集合不随候选变化）。
 *
 * 漂移原因：
 * - `system_hash` / `tools_changed`（只在基线判定）：system 指纹、工具序列（tools 与 catalog）与记录不同；
 * - `tool_spec_missing`：快照里缺某个工具定义（从请求里去掉）；
 * - `definition_missing`：快照里缺该 agent 版本的定义（用空指令）；
 * - `subagent_changed` (phase C, never for a baseline): a sub-agent's (child) case with a candidate
 *   whose effective definition differs from the one frozen in its `subagent_started` (see
 *   {@link subagentChanged}); the request still renders the logged definition and preamble. A child
 *   case never consults `definitions` (no `definition_missing`);
 * - `device_sandbox_changed`: the rebuilt permission context's `sandbox` block differs from the one
 *   the recorded metadata names (see {@link recordedPermissionContextDrift});
 * - `device_rules_changed`: the rebuilt owner device rules (writable directories) differ from the
 *   ones the recorded metadata names (see {@link recordedPermissionContextDrift});
 * - `params_changed`: without candidate params, sanitizing the recorded params against the model's
 *   declarations dropped a key or changed a value (another model, or its declarations changed);
 * - `media_missing`：某附件记录里不是「不再可用」，还原时却取不到；
 * - `media_changed`（只在基线判定）：其余任何媒体结果与记录不同（按附件 id 比 outcome 与 etag：预算省略、
 *   图片数 / 页数上限、对象被替换后 etag 变了等）；
 * - `context_fit` (context compaction spec §4.9, never for a baseline): the candidate model's window
 *   makes the hard fit guard plan a different trim than the recorded `model_call.request.fit` (the
 *   recorded plan is replayed for a baseline; a candidate applies its recomputed plan);
 * - `run_outcome_note`: the rebuilt run outcome notes differ from the recorded `runOutcomeSeqs`;
 * - `automation_event_block`: the rebuilt event automation blocks differ from the recorded
 *   `automationEventSeqs`.
 */

/** 还原结果与原请求不一致的原因。 */
export type DriftReason =
  | "system_hash"
  | "tools_changed"
  | "tool_spec_missing"
  | "definition_missing"
  /** A child case's candidate has another effective definition than the logged one (phase C). */
  | "subagent_changed"
  /** Original bounded permission contributions or their recorded locator/hash differ. */
  | "permission_profile_changed"
  /**
   * Approval-only profiles: the snapshot rebuilds another device `sandbox` block for the request
   * than the one its recorded metadata names (`permissionContext.sandbox`). An ordinary sandbox
   * change between runs is recorded input: zero drift.
   */
  | "device_sandbox_changed"
  /**
   * Device model simplification (§6.2): the snapshot rebuilds other owner device rules (the
   * writable directories of a context whose sandbox block carries `owner`) for the request than
   * the ones its recorded metadata names (`permissionContext.rules`). An approved directory
   * between requests is recorded input: zero drift.
   */
  | "device_rules_changed"
  | "params_changed"
  /**
   * UI refresh B: a non-baseline reconstruction whose run used a person's mid-conversation model
   * switch (`model_switched`) and whose candidate model (`modelRef`) replaces it.
   */
  | "model_switched"
  | "media_missing"
  | "media_changed"
  /**
   * Context compaction spec §4.9: a candidate model whose context window makes the hard-fit guard
   * trim differently from the recorded plan (`model_call.request.fit`). The fitted request still
   * goes out against the candidate's window.
   */
  | "context_fit"
  /**
   * The rebuild renders another set of run outcome notes (`runtime/context/run-outcome.ts`) than
   * the request recorded in `model_call.request.runOutcomeSeqs`: a request sent before the note
   * existed (maintainer decision 2026-11-28). Judged for every reconstruction: the notes come from
   * the log alone, so a candidate cannot change them.
   */
  | "run_outcome_note"
  /**
   * Collaboration spec §4.6: the rebuild renders the event automation block
   * (`automationEventBlock`) for another set of messages than the request recorded in
   * `model_call.request.automationEventSeqs`: a request sent before the block was rendered.
   * Judged for every reconstruction: the block comes from the log alone.
   */
  | "automation_event_block"
  /** A marked uncertain command has different text or lost its error flag. */
  | "tool_recovery_changed"
  /** 整轮回放（T5）：有工具调用没有匹配到记录（模型收到 REPLAY_NO_RECORDING）。 */
  | "tool_unmatched";

const DRIFT_ORDER: readonly DriftReason[] = [
  "system_hash",
  "tools_changed",
  "tool_spec_missing",
  "definition_missing",
  "subagent_changed",
  "permission_profile_changed",
  "device_sandbox_changed",
  "device_rules_changed",
  "params_changed",
  "model_switched",
  "media_missing",
  "media_changed",
  "context_fit",
  "run_outcome_note",
  "automation_event_block",
  "tool_recovery_changed",
  "tool_unmatched",
];

export interface ReconstructOptions {
  /** 发送用的模型（基线为原模型的当前信息）。 */
  model: ModelInfo;
  /** 候选定义（覆盖 system 指令）；缺省用快照里该运行版本的定义。 */
  definition?: AgentDefinition;
  /** 候选 agent 版本（缺省为该运行的版本）；没给 `definition` 时按它从快照取定义。 */
  agentVersion?: number;
  /** 候选参数（原样使用）；缺省用记录的 `params`，按 `model` 的声明清洗（见 `params_changed`）。 */
  params?: Record<string, ParamValue>;
  /** 附件行信息与字节（调用方按 {@link snapshotMediaRefs} 取）；缺省表示都取不到。 */
  mediaInfo?: ReadonlyMap<string, MediaInfo>;
  media?: ReadonlyMap<string, MediaBytes | null>;
  /** The request's media byte budget; defaults to the recorded `mediaBudgetBytes` (recorded only when the request had media). */
  mediaBudgetBytes?: number;
  /**
   * The Read-image window; defaults to the recorded `readImagesPerRequest` (recorded only when the
   * request rendered an image from Read).
   */
  readImagesPerRequest?: number;
  /** The candidate's model (a non-baseline reconstruction): checked against the run's switch. */
  modelRef?: ModelRef;
  /**
   * A child case of a plugin template (phase C): the template version a new dispatch would use (the
   * eval worker reads the current one). Another version than the logged one is a candidate change
   * (`subagent_changed`).
   */
  subagentTemplate?: SubagentTemplateRef;
  /**
   * A child case under another agent version (`agentVersion` differs): that version's own
   * definition, compared with the logged sub-agent for `subagent_changed` (the candidate
   * `definition` is then the logged one with overrides). Defaults to the snapshot's definition of
   * that version.
   */
  subagentVersion?: AgentDefinition;
  /**
   * The safety reserve (`R`) the run's organization had when the call was recorded: a candidate
   * model recomputes the hard fit against `W - O - R` with it (context compaction spec §4.9).
   * Defaults to the built-in platform default; the eval worker passes the resolved settings.
   */
  reserveTokens?: number;
}

export interface ReconstructResult {
  request: ModelRequest;
  meta: ModelCallMeta;
  /** 按固定顺序、去重。基线（不传 definition / params / 不同的 agentVersion）为空 = 零漂移。 */
  drift: DriftReason[];
  /** 请求里媒体的估算 token（`estimateTokens` 用；回放失败时按估算计费）。 */
  mediaTokens: number;
}

type ModelCallEvent = Extract<ConversationEvent, { type: "model_call" }>;
type Recorded = ModelCallEvent["payload"]["request"];

function findCall(events: readonly ConversationEvent[], seq: number): ModelCallEvent {
  const call = events.find((e): e is ModelCallEvent => e.seq === seq && e.type === "model_call");
  if (!call) {
    throw new ApiError("eval.call_not_found", `No model_call event at seq ${seq} in the snapshot`);
  }
  return call;
}

/** 参与构建该请求的事件：运行时构建时手里的就是 seq ≤ `toSeq` 的事件（`model_call` 本身在其后写入）。 */
function inputEvents(events: readonly ConversationEvent[], call: ModelCallEvent) {
  const upTo = Math.min(call.payload.request.toSeq, call.seq - 1);
  return events.filter((e) => e.seq <= upTo);
}

function alteredRecovery(e: ConversationEvent): boolean {
  return (
    e.type === "tool_result" &&
    e.payload.recovery === "uncertain" &&
    (e.payload.content !== UNCERTAIN_COMMAND_TEXT || e.payload.isError !== true)
  );
}

function recoveryChanged(events: ConversationEvent[]): boolean {
  const last = events.findLast(alteredRecovery);
  return last !== undefined && last.seq > (latestSummary(events)?.payload.coversUpToSeq ?? 0);
}

/** Check the source requests of the replayed run, including history seeded from earlier runs. */
export function recordedRunRecoveryChanged(s: CaseSnapshot): boolean {
  const events = toEvents(s);
  return (
    events.some(alteredRecovery) &&
    events.some(
      (e) =>
        e.type === "model_call" && e.runId === s.runId && recoveryChanged(inputEvents(events, e)),
    )
  );
}

/**
 * A corrupt recorded permission context is the snapshot's failure: a 4xx `eval.snapshot_invalid`
 * (an `ApiError`, so the eval worker records it as a non-retryable replay error, never as
 * `run.provider_error`), checked over the whole snapshot before anything renders.
 */
export function assertSnapshotPermissionEvents(events: readonly ConversationEvent[]): void {
  try {
    assertRecordedPermissionEvents(events);
  } catch (err) {
    if (err instanceof RecordedPermissionContextError)
      throw new ApiError("eval.snapshot_invalid", err.message);
    throw err;
  }
}

/**
 * Compare only the original request range, never live state or candidate-generated history.
 * Throws `eval.snapshot_invalid` first when any recorded permission event in the snapshot
 * (inside or outside the range, covered by a summary or not) fails its strict schema.
 */
export function recordedPermissionContextDrift(
  events: readonly ConversationEvent[],
  call: ModelCallEvent,
): DriftReason[] {
  assertSnapshotPermissionEvents(events);
  const bounded = inputEvents(events, call);
  const rebuilt = permissionContextHistory(
    bounded,
    latestSummary(bounded)?.payload.coversUpToSeq,
  ).meta;
  const recorded = call.payload.request.permissionContext;
  if (recorded === undefined && rebuilt === undefined) return [];
  const parsed = PermissionContextMetaV1Schema.safeParse(recorded);
  if (!parsed.success || rebuilt === undefined) return ["permission_profile_changed"];
  const drift: DriftReason[] = [];
  if (parsed.data.contextSeq !== rebuilt.contextSeq || parsed.data.hash !== rebuilt.hash)
    drift.push("permission_profile_changed");
  // the sandbox block the request saw, against the one the snapshot rebuilds
  if (parsed.data.sandbox !== rebuilt.sandbox) drift.push("device_sandbox_changed");
  // the owner rules the request saw (its writable directories), against the rebuilt ones
  if (parsed.data.rules !== rebuilt.rules) drift.push("device_rules_changed");
  return drift;
}

/** 该请求的 agent 版本：所属运行的 `run_started`；没有（不应出现）时用快照运行的版本。 */
function recordedVersion(
  s: CaseSnapshot,
  events: readonly ConversationEvent[],
  call: ModelCallEvent,
) {
  const started = events.find(
    (e): e is Extract<ConversationEvent, { type: "run_started" }> =>
      e.type === "run_started" && e.runId === call.runId,
  );
  return started?.payload.agentVersion ?? s.agentVersion;
}

const sameParams = (a: Record<string, ParamValue>, b: Record<string, unknown>) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.is(a[k], b[k]));
};

const sameList = (
  a: readonly { key: string; specHash: string }[] | undefined,
  b: readonly { key: string; specHash: string }[] | undefined,
) =>
  (a ?? []).length === (b ?? []).length &&
  (a ?? []).every((x, i) => x.key === b?.[i]?.key && x.specHash === b?.[i]?.specHash);

/** What {@link reconstructInputs} gathered for one recorded call. */
export interface ReconstructInputs {
  /** The {@link assembleModelRequest} input that rebuilds the call (its own input events). */
  input: AssembleModelRequestInput;
  /** Drift found while gathering the inputs; the rest is judged after assembling. */
  drift: Set<DriftReason>;
  /** No candidate definition, params, version or template: a zero-drift baseline. */
  baseline: boolean;
  /** The recorded call. */
  call: ModelCallEvent;
  /** The snapshot's events. */
  events: ConversationEvent[];
}

/**
 * The inputs {@link reconstructRequest} hands {@link assembleModelRequest} for the `model_call` at
 * `modelCallSeq`, with the drift found on the way. One path: `reconstructRequest` builds from it,
 * and the prompt suggestion side request extends the same input with later events.
 */
export function reconstructInputs(
  s: CaseSnapshot,
  modelCallSeq: number,
  opts: ReconstructOptions,
): ReconstructInputs {
  const all = toEvents(s);
  const call = findCall(all, modelCallSeq);
  const rec: Recorded = call.payload.request;
  const drift = new Set<DriftReason>(recordedPermissionContextDrift(all, call));

  const origVersion = recordedVersion(s, all, call);
  const version = opts.agentVersion ?? origVersion;
  const started = subagentStartedOf(all);
  const templateMoved =
    started !== undefined &&
    opts.subagentTemplate !== undefined &&
    !sameTemplate(started.template, opts.subagentTemplate);
  const baseline =
    opts.definition === undefined &&
    opts.params === undefined &&
    version === origVersion &&
    !templateMoved;
  const stored = s.definitions[String(version)];
  let agent: AgentDefinition | undefined;
  if (started !== undefined) {
    // a sub-agent's request renders the definition and preamble of its subagent_started (the
    // build reads them from the events); the candidate is only compared with them
    agent = normalizeStoredDefinition(s.subagent?.definition ?? started.definition);
    if (!baseline) {
      const sameVersion = version === origVersion;
      const candidate = sameVersion
        ? (opts.definition ?? agent)
        : (opts.subagentVersion ??
          opts.definition ??
          (stored ? normalizeStoredDefinition(stored) : undefined));
      const original = s.definitions[String(origVersion)];
      if (
        templateMoved ||
        // an instructions override reaches every child, whatever the version (batch 14 m5)
        (!sameVersion &&
          opts.definition !== undefined &&
          opts.definition.instructions !== agent.instructions) ||
        (candidate !== undefined &&
          subagentChanged(
            started,
            agent,
            candidate,
            sameVersion,
            original && normalizeStoredDefinition(original),
          ))
      ) {
        drift.add("subagent_changed");
      }
    }
  } else {
    agent = opts.definition ?? (stored && normalizeStoredDefinition(stored));
  }
  if (agent === undefined) {
    drift.add("definition_missing");
    agent = AgentDefinitionSchema.parse({
      name: "missing",
      instructions: "",
      model: { provider: call.payload.provider, model: call.payload.model },
    });
  }

  // 工具：按记录的顺序从快照取定义；取不到的从请求里去掉（基线与候选一样）
  const tools: RequestTool[] = [];
  const seen = new Set<string>();
  for (const t of [...rec.tools, ...(rec.catalog ?? [])]) {
    if (seen.has(t.key)) continue;
    seen.add(t.key);
    const spec = s.toolSpecs[t.specHash];
    if (spec === undefined) {
      drift.add("tool_spec_missing");
      continue;
    }
    tools.push({ key: t.key, spec, specHash: t.specHash });
  }

  // model_switched: the run used a person's switch (in effect at its run_started) and the
  // candidate's model replaces it
  if (!baseline && opts.modelRef !== undefined) {
    const runStart = all.find((e) => e.type === "run_started" && e.runId === call.runId);
    const sel = runStart ? selectionAt(all, runStart.seq) : null;
    if (sel?.model && !sameModel(sel.model, opts.modelRef)) drift.add("model_switched");
  }

  let params = opts.params;
  if (params === undefined) {
    const clean = sanitizeParams(opts.model.parameters, rec.params);
    params = clean.value;
    if (clean.dropped.length > 0 || !sameParams(clean.value, rec.params)) {
      drift.add("params_changed");
    }
  }
  const budget = opts.mediaBudgetBytes ?? rec.mediaBudgetBytes;
  const readWindow = opts.readImagesPerRequest ?? rec.readImagesPerRequest;
  // the prompt cache tier: a recorded transport option, not model-visible, so no DriftReason
  // either way (idle compaction spec §9.2). The baseline sends the recorded value while the model
  // still offers it (never a value the model does not offer); a candidate recomputes it for its
  // model, with the long tier on when the recording asked for one.
  const cacheTtl = baseline
    ? rec.cacheTtl !== undefined &&
      trustedCache(opts.model.cache)?.ttlOptions.includes(rec.cacheTtl)
      ? rec.cacheTtl
      : undefined
    : selectCacheTtl(opts.model.cache, rec.cacheTtl !== undefined);

  const input: AssembleModelRequestInput = {
    events: inputEvents(all, call),
    agent,
    agentVersion: version,
    model: opts.model,
    step: call.payload.step,
    absorbedUpToSeq: rec.absorbedUpToSeq,
    params,
    tools,
    toolSearch: rec.catalog !== undefined,
    ...(rec.toolChoice !== undefined && { toolChoice: rec.toolChoice }),
    ...(cacheTtl !== undefined && { cacheTtl }),
    ...(opts.mediaInfo !== undefined && { mediaInfo: opts.mediaInfo }),
    ...(opts.media !== undefined && { media: opts.media }),
    ...(budget !== undefined && { mediaBudgetBytes: budget }),
    ...(readWindow !== undefined && { readImagesPerRequest: readWindow }),
    defaultMaxOutputTokens: rec.maxOutputTokens,
    // The baseline replays the recorded output cap as sent: the runtime may have clamped it below
    // the agent's `maxOutputTokens` knob (context compaction spec §4.3), and recomputing it from the
    // knob would replay a larger cap. A candidate below recomputes the clamp and the trim instead.
    ...(baseline && { recordedMaxOutputTokens: rec.maxOutputTokens }),
    // the baseline replays the recorded trim (no reserve needed); a candidate below recomputes it
    ...(baseline && rec.fit !== undefined ? { fit: rec.fit } : {}),
  };
  if (recoveryChanged(input.events)) drift.add("tool_recovery_changed");
  return { input, drift, baseline, call, events: all };
}

export function reconstructRequest(
  s: CaseSnapshot,
  modelCallSeq: number,
  opts: ReconstructOptions,
): ReconstructResult {
  return reconstructFromInputs(s, reconstructInputs(s, modelCallSeq, opts), opts);
}

/**
 * {@link reconstructRequest} from inputs {@link reconstructInputs} already gathered (with the same
 * `s` and `opts`): assembles the request and judges the remaining drift. Leaves `gathered.input`
 * as it was, so a caller may assemble from it again.
 */
export function reconstructFromInputs(
  s: CaseSnapshot,
  gathered: ReconstructInputs,
  opts: ReconstructOptions,
): ReconstructResult {
  const { input, baseline, call, events: all } = gathered;
  const drift = new Set(gathered.drift);
  const rec: Recorded = call.payload.request;
  const kept = (list: Recorded["tools"]) =>
    list.filter((t) => s.toolSpecs[t.specHash] !== undefined);
  const { request, meta, mediaTokens } = assembleModelRequest(input);

  if (!baseline) {
    // The hard fit guard against the candidate's window (spec §4.9), as the runtime runs it: plan
    // against the planning target `W - O_p - R_p` (squeezed to `W - 1 - R_p` when out of reach),
    // apply the fit the candidate would have used, then clamp the output cap from the post-fit
    // estimate keeping the reserve; report `context_fit` when the plan differs from the recorded
    // one. A forced compaction the runtime would run first is not modelled (step replay writes
    // nothing).
    const reserve = opts.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
    const estimate = estimateTokens(request.messages, request.system, request.tools, mediaTokens);
    const output = request.maxOutputTokens;
    const fitInput = {
      events: inputEvents(all, call),
      request,
      model: opts.model,
      maxOutputTokens: output,
      reserveTokens: reserve,
      estimate,
    };
    const { target } = planningBounds(opts.model.contextWindow, output, reserve);
    let recomputed = planFit(fitInput);
    if (recomputed !== null && estimateAfterFit(request, estimate, recomputed) > target) {
      recomputed = planSqueezedFit(fitInput).plan;
    }
    if (!samePlan(recomputed, rec.fit)) drift.add("context_fit");
    const after = recomputed === null ? estimate : estimateAfterFit(request, estimate, recomputed);
    request.maxOutputTokens = sentOutputCap(opts.model.contextWindow, output, after, reserve);
    if (recomputed !== null) {
      request.messages = applyFit(request, recomputed).messages;
    }
  }

  if (baseline) {
    if (meta.systemHash !== rec.systemHash) drift.add("system_hash");
    // 与记录比较时排除快照里缺定义的工具（已记 tool_spec_missing）
    if (
      !sameList(meta.tools, kept(rec.tools)) ||
      !sameList(meta.catalog, rec.catalog === undefined ? undefined : kept(rec.catalog))
    ) {
      drift.add("tools_changed");
    }
  }

  // run outcome notes: from the log alone, so only a request sent before they existed differs
  const notes = meta.runOutcomeSeqs ?? [];
  const recordedNotes = rec.runOutcomeSeqs ?? [];
  if (notes.length !== recordedNotes.length || notes.some((x, i) => x !== recordedNotes[i])) {
    drift.add("run_outcome_note");
  }
  // event automation blocks: from the log alone, so only a request sent before they existed differs
  const blocks = meta.automationEventSeqs ?? [];
  const recordedBlocks = rec.automationEventSeqs ?? [];
  if (blocks.length !== recordedBlocks.length || blocks.some((x, i) => x !== recordedBlocks[i])) {
    drift.add("automation_event_block");
  }

  // 媒体：按附件 id 与记录比较
  const recordedMedia = new Map((rec.media ?? []).map((m) => [m.attachmentId, m]));
  for (const m of meta.media ?? []) {
    const was = recordedMedia.get(m.attachmentId);
    if (m.outcome === "unavailable" && was?.outcome !== "unavailable") {
      drift.add("media_missing");
    } else if (
      baseline &&
      (was === undefined || was.outcome !== m.outcome || was.etag !== m.etag)
    ) {
      drift.add("media_changed");
    }
  }
  if (baseline) {
    const now = new Set((meta.media ?? []).map((m) => m.attachmentId));
    if ((rec.media ?? []).some((m) => !now.has(m.attachmentId))) drift.add("media_changed");
  }

  return { request, meta, drift: DRIFT_ORDER.filter((r) => drift.has(r)), mediaTokens };
}

type SubagentStarted = EventPayload<"subagent_started">;

/** The `subagent_started` of a sub-agent's (child) log, or undefined for any other conversation. */
export function subagentStartedOf(
  events: readonly ConversationEvent[],
): SubagentStarted | undefined {
  const e = events.find((x) => x.type === "subagent_started");
  return e?.type === "subagent_started" ? e.payload : undefined;
}

/**
 * A plugin template child's template as a new dispatch would use it: the selected id, the version
 * and the platform template whose content it is (absent: the org's own template; plugin scope
 * phase 2, a linked copy shares its id with both sources, whose version numbers may collide).
 */
export interface SubagentTemplateRef {
  id: string;
  version: number;
  platformTemplateId?: string;
}

const sameTemplate = (logged: SubagentStarted["template"], t: SubagentTemplateRef) =>
  logged.source !== "plugin" ||
  (logged.id === t.id &&
    logged.version === t.version &&
    (logged.platformTemplateId ?? null) === (t.platformTemplateId ?? null));

/** A definition's turned-off skills, as compared (canonical form). */
const skillsOf = (d: AgentDefinition): string =>
  canonicalJson(canonicalDisabledSkills(d.disabledSkills ?? []));

/**
 * A sub-agent's tools without template narrowing (general and org agents), as compared: its
 * turned-off tools (tools default-on spec §4) and its key filter's allowlist and `deny` keys,
 * {@link CHILD_REMOVED_TOOLS} left out. `Agent` depends on the child's depth, not on the
 * definition (agent map spec §4.1): a `deny` of it never counts, and a turned-off `Agent` counts
 * only when the logged child had it (`keepAgent`), so a child logged without it (at the depth
 * limit, or before nesting) compares equal to a candidate that offers it.
 */
const childToolsOf = (d: AgentDefinition, keepAgent: boolean): string =>
  canonicalJson({
    disabled: canonicalDisabledTools(
      (d.disabledTools ?? []).filter(
        (r) => keepAgent || r.kind !== "builtin" || r.name !== AGENT_TOOL,
      ),
    ),
    allow: d.subagentTools?.allow ?? null,
    deny: (d.subagentTools?.deny ?? []).filter(
      (k) => !(CHILD_REMOVED_TOOLS as readonly string[]).includes(k) && k !== AGENT_TOOL,
    ),
  });

/** Does the child have `Agent` by its definition (not turned off, not removed by its filter)? */
const hasAgent = (d: AgentDefinition): boolean =>
  !builtinDisabled(d.disabledTools, AGENT_TOOL) &&
  !(d.subagentTools?.deny ?? []).includes(AGENT_TOOL) &&
  (d.subagentTools?.allow === undefined || d.subagentTools.allow.includes(AGENT_TOOL));

/**
 * The parent's selection a template child depends on: its turned-off tools and skills (every
 * `general`, `inline` and `plugin` child starts from them) and its roster entry.
 */
const parentSide = (d: AgentDefinition, started: SubagentStarted): string =>
  canonicalJson({
    disabledTools: canonicalDisabledTools(d.disabledTools ?? []),
    disabledSkills: canonicalDisabledSkills(d.disabledSkills ?? []),
    listed:
      started.template.source === "general"
        ? d.subagents?.general !== false
        : started.template.source === "inline"
          ? (d.subagents?.inline ?? []).some((x) => x.name === started.agentType)
          : (d.subagents?.templates ?? []).includes(started.template.id ?? ""),
  });

/**
 * Does a candidate change what a sub-agent (child) case would run (`subagent_changed`, spec
 * §15.1)? Pure, from the snapshot alone, comparing the model-visible parts of the effective
 * definition (instructions, turned-off skills, tools) with the logged one (`logged`, from its
 * `subagent_started`).
 * - the same agent version (`sameVersion`): the candidate is the logged definition with
 *   overrides (instructions, model, params), compared field by field;
 * - another version of the case's agent: for an org agent child (`source: "agent"`) that agent's
 *   version, as dispatch would use it (its own tools minus the child-removed ones); otherwise the
 *   parent's version: `general` takes its instructions and tools (its skills follow the parent's,
 *   `parentSide`), `inline` its template of the same name and the parent's turned-off tools and
 *   skills (`parentSide`; the template gone = changed), and a `plugin` template does not depend on the
 *   parent version (its own version is {@link ReconstructOptions.subagentTemplate}). Template
 *   narrowing that needs the database (inline and plugin tool allowlists, a plugin template's
 *   `disallowedSkills` and skill names) is not recomputed: those compare instructions only.
 * Models and params are not part of it: they are candidate axes of their own. Neither is the
 * candidate's `subagents` block as the child's own roster (allowlist, templates, limits; only a
 * template child's entry in its parent's roster counts, `parentSide`) nor whether it offers `Agent`:
 * whether a child has `Agent` follows its depth (`keepAgent` comes only from the logged child), and
 * what a nesting child dispatches is recorded as its `Agent` results, which replay reuses (agent
 * map spec §4.1, §8). A roster-only candidate therefore reports no `subagent_changed`.
 */
export function subagentChanged(
  started: SubagentStarted,
  logged: AgentDefinition,
  candidate: AgentDefinition,
  sameVersion: boolean,
  /** The parent's definition at the case's version (the snapshot's), for template children. */
  original?: AgentDefinition,
): boolean {
  const keepAgent = hasAgent(logged);
  const childTools = (d: AgentDefinition) => childToolsOf(d, keepAgent);
  const differs = (instructions: string, skills: string | null, tools: string | null): boolean =>
    instructions !== logged.instructions ||
    (skills !== null && skills !== skillsOf(logged)) ||
    (tools !== null && tools !== childTools(logged));
  if (sameVersion) {
    return differs(candidate.instructions, skillsOf(candidate), childTools(candidate));
  }
  switch (started.template.source) {
    case "agent":
      return differs(candidate.instructions, skillsOf(candidate), childTools(candidate));
    case "general":
      return (
        differs(candidate.instructions, null, childTools(candidate)) ||
        (original !== undefined && parentSide(original, started) !== parentSide(candidate, started))
      );
    case "inline": {
      const t = candidate.subagents?.inline?.find((x) => x.name === started.agentType);
      if (!t) return true;
      // the parent's turned-off tools and skills reach the child as they do a general one
      if (
        original !== undefined &&
        parentSide(original, started) !== parentSide(candidate, started)
      ) {
        return true;
      }
      // conservative: any difference of the template between the two versions counts
      const o = original?.subagents?.inline?.find((x) => x.name === started.agentType);
      if (o !== undefined) return canonicalJson(o) !== canonicalJson(t);
      return differs(t.instructions ?? candidate.instructions, null, null);
    }
    case "plugin":
      return (
        original !== undefined && parentSide(original, started) !== parentSide(candidate, started)
      );
  }
}

/**
 * `subagent_changed` for a whole child case (full-run replay): the candidate (`definition` at
 * `agentVersion`, plus a plugin template's current version) against the case's logged sub-agent.
 * False for any other case and for an unchanged candidate.
 */
export function subagentCaseChanged(
  s: CaseSnapshot,
  c: {
    changed: boolean;
    definition: AgentDefinition;
    agentVersion: number;
    subagentTemplate?: SubagentTemplateRef;
    subagentVersion?: AgentDefinition;
  },
): boolean {
  const started = subagentStartedOf(toEvents(s));
  if (started === undefined || !c.changed) return false;
  if (c.subagentTemplate !== undefined && !sameTemplate(started.template, c.subagentTemplate)) {
    return true;
  }
  const logged = normalizeStoredDefinition(s.subagent?.definition ?? started.definition);
  const sameVersion = c.agentVersion === s.agentVersion;
  const candidate = sameVersion ? c.definition : (c.subagentVersion ?? c.definition);
  // an instructions override reaches every child, whatever the version (batch 14 m5): the
  // rendered definition is the logged one with the candidate's instructions
  if (!sameVersion && c.definition.instructions !== logged.instructions) return true;
  const original = s.definitions[String(s.agentVersion)];
  return subagentChanged(
    started,
    logged,
    candidate,
    sameVersion,
    original && normalizeStoredDefinition(original),
  );
}

/** 还原该请求要查的附件 id（该模型用得到的引用，去重、按出现顺序；见 `mediaRefs`）。 */
export function snapshotMediaRefs(
  s: CaseSnapshot,
  modelCallSeq: number,
  model: ModelInfo,
): string[] {
  const all = toEvents(s);
  const call = findCall(all, modelCallSeq);
  return mediaRefs(inputEvents(all, call), model, call.payload.request.readImagesPerRequest);
}

/**
 * 按快照自己的 `orgId` / `conversationId` 取还原该请求要用的附件（C3：媒体不进快照，回放时取原附件）：
 * 先查行信息，按 `planMedia`（与运行时同一规则；预算缺省用记录的 `mediaBudgetBytes`）只取要发字节的，
 * `text/*` 只取开头。结果直接作 {@link ReconstructOptions} 的 `mediaInfo` / `media`。
 * 原对话或附件已删除 → 行不在结果里，还原时按「不再可用」占位（drift 记 `media_missing`）；
 * 暂时故障（存储不可用）由来源抛出，调用方按可重试处理。
 */
export async function loadSnapshotMedia(
  s: CaseSnapshot,
  modelCallSeq: number,
  model: ModelInfo,
  source: MediaSourceDeps,
  mediaBudgetBytes?: number,
  readImagesPerRequest?: number,
): Promise<{ mediaInfo: Map<string, MediaInfo>; media: Map<string, MediaBytes | null> }> {
  const all = toEvents(s);
  const call = findCall(all, modelCallSeq);
  const events = inputEvents(all, call);
  const readWindow = readImagesPerRequest ?? call.payload.request.readImagesPerRequest;
  const refs = mediaRefs(events, model, readWindow);
  const media = new Map<string, MediaBytes | null>();
  if (refs.length === 0) return { mediaInfo: new Map(), media };
  const mediaInfo = await source.info(s.orgId, s.conversationId, refs);
  const budget = mediaBudgetBytes ?? call.payload.request.mediaBudgetBytes;
  const plan = planMedia(events, model, mediaInfo, budget, readWindow);
  if (plan.fetch.length > 0) {
    const caps = new Map(
      plan.fetch.flatMap((id) => (plan.caps.has(id) ? [[id, plan.caps.get(id) as number]] : [])),
    );
    const got = await source.fetch(
      s.orgId,
      s.conversationId,
      plan.fetch,
      caps.size > 0 ? caps : undefined,
    );
    for (const id of plan.fetch) media.set(id, got.get(id) ?? null);
  }
  return { mediaInfo, media };
}
