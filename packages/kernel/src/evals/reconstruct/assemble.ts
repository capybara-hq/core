import { type ModelInfo, type ModelRequest, sanitizeParams } from "@capybara-hq/plugin-sdk";
import {
  type AgentDefinition,
  AgentDefinitionSchema,
  normalizeStoredDefinition,
} from "../../agents/definition.js";
import type { ConversationEvent } from "../../conversations/events.js";
import { sameModel, selectionAt } from "../../conversations/selection.js";
import { COMPACTION_SETTINGS } from "../../identity/settings.js";
import type { ModelCallMeta, RequestTool } from "../../runtime/context/build.js";
import { selectCacheTtl, trustedCache } from "../../runtime/context/cache-ttl.js";
import {
  applyFit,
  estimateAfterFit,
  planFit,
  planningBounds,
  planSqueezedFit,
  sentOutputCap,
} from "../../runtime/context/fit.js";
import { estimateTokens } from "../../runtime/context/tokens.js";
import {
  type AssembleModelRequestInput,
  assembleModelRequest,
} from "../../runtime/model-call/request.js";
import { type CaseSnapshot, toEvents } from "../snapshot.js";
import {
  recordedPermissionContextDrift,
  recoveryChanged,
  sameList,
  sameParams,
  samePlan,
} from "./checks.js";
import { sameTemplate, subagentChanged, subagentStartedOf } from "./subagent.js";
import {
  DRIFT_ORDER,
  type DriftReason,
  findCall,
  inputEvents,
  type ModelCallEvent,
  type ReconstructInputs,
  type ReconstructOptions,
  type ReconstructResult,
  type Recorded,
  recordedVersion,
  type SubagentStarted,
} from "./types.js";

/** `R` when the caller did not resolve the org's settings (the built-in platform default). */
const DEFAULT_RESERVE_TOKENS = COMPACTION_SETTINGS.parse({}).reserveTokens;

function resolveSubagentCandidate(
  sameVersion: boolean,
  agent: AgentDefinition,
  opts: ReconstructOptions,
  stored: CaseSnapshot["definitions"][string] | undefined,
): AgentDefinition | undefined {
  if (sameVersion) return opts.definition ?? agent;
  if (opts.subagentVersion !== undefined) return opts.subagentVersion;
  if (opts.definition !== undefined) return opts.definition;
  return stored ? normalizeStoredDefinition(stored) : undefined;
}

function hasSubagentDrift(
  s: CaseSnapshot,
  started: SubagentStarted,
  agent: AgentDefinition,
  origVersion: number,
  version: number,
  opts: ReconstructOptions,
  stored: CaseSnapshot["definitions"][string] | undefined,
  templateMoved: boolean,
): boolean {
  if (templateMoved) return true;
  const sameVersion = version === origVersion;
  // An instructions override reaches every child, whatever the version (batch 14 m5)
  if (
    !sameVersion &&
    opts.definition !== undefined &&
    opts.definition.instructions !== agent.instructions
  ) {
    return true;
  }
  const candidate = resolveSubagentCandidate(sameVersion, agent, opts, stored);
  if (candidate === undefined) return false;
  const original = s.definitions[String(origVersion)];
  return subagentChanged(
    started,
    agent,
    candidate,
    sameVersion,
    original && normalizeStoredDefinition(original),
  );
}

function resolveAgentDefinition(
  s: CaseSnapshot,
  call: ModelCallEvent,
  started: SubagentStarted | undefined,
  origVersion: number,
  version: number,
  baseline: boolean,
  templateMoved: boolean,
  opts: ReconstructOptions,
  drift: Set<DriftReason>,
): AgentDefinition {
  const stored = s.definitions[String(version)];
  let agent: AgentDefinition | undefined;
  if (started !== undefined) {
    // A sub-agent's request renders the definition and preamble of its subagent_started (the
    // build reads them from the events); the candidate is only compared with them
    agent = normalizeStoredDefinition(s.subagent?.definition ?? started.definition);
    if (
      !baseline &&
      hasSubagentDrift(s, started, agent, origVersion, version, opts, stored, templateMoved)
    ) {
      drift.add("subagent_changed");
    }
  } else {
    agent = opts.definition ?? (stored && normalizeStoredDefinition(stored));
  }
  if (agent === undefined) {
    drift.add("definition_missing");
    return AgentDefinitionSchema.parse({
      name: "missing",
      instructions: "",
      model: { provider: call.payload.provider, model: call.payload.model },
    });
  }
  return agent;
}

function collectRecordedTools(
  s: CaseSnapshot,
  rec: Recorded,
  drift: Set<DriftReason>,
): RequestTool[] {
  // Fetch tool specs from the snapshot in recorded order; missing specs are omitted for both baseline and candidates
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
  return tools;
}

function resolveCacheTtl(
  baseline: boolean,
  model: ModelInfo,
  rec: Recorded,
): ModelRequest["cacheTtl"] {
  // The prompt cache tier: a recorded transport option, not model-visible, so no DriftReason
  // either way (idle compaction spec §9.2). The baseline sends the recorded value while the model
  // still offers it (never a value the model does not offer); a candidate recomputes it for its
  // model, with the long tier on when the recording asked for one.
  if (!baseline) return selectCacheTtl(model.cache, rec.cacheTtl !== undefined);
  if (rec.cacheTtl !== undefined && trustedCache(model.cache)?.ttlOptions.includes(rec.cacheTtl)) {
    return rec.cacheTtl;
  }
  return undefined;
}

function checkModelSwitched(
  all: readonly ConversationEvent[],
  call: ModelCallEvent,
  opts: ReconstructOptions,
  baseline: boolean,
  drift: Set<DriftReason>,
): void {
  // model_switched: the run used a person's switch (in effect at its run_started) and the
  // candidate's model replaces it
  if (baseline || opts.modelRef === undefined) return;
  const runStart = all.find((e) => e.type === "run_started" && e.runId === call.runId);
  const sel = runStart ? selectionAt(all, runStart.seq) : null;
  if (sel?.model && !sameModel(sel.model, opts.modelRef)) drift.add("model_switched");
}

function resolveRequestParams(opts: ReconstructOptions, rec: Recorded, drift: Set<DriftReason>) {
  if (opts.params !== undefined) return opts.params;
  const clean = sanitizeParams(opts.model.parameters, rec.params);
  if (clean.dropped.length > 0 || !sameParams(clean.value, rec.params)) {
    drift.add("params_changed");
  }
  return clean.value;
}

/**
 * The inputs `reconstructRequest` hands `assembleModelRequest` for the `model_call` at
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

  const agent = resolveAgentDefinition(
    s,
    call,
    started,
    origVersion,
    version,
    baseline,
    templateMoved,
    opts,
    drift,
  );
  const tools = collectRecordedTools(s, rec, drift);
  checkModelSwitched(all, call, opts, baseline, drift);
  const params = resolveRequestParams(opts, rec, drift);
  const budget = opts.mediaBudgetBytes ?? rec.mediaBudgetBytes;
  const readWindow = opts.readImagesPerRequest ?? rec.readImagesPerRequest;
  const cacheTtl = resolveCacheTtl(baseline, opts.model, rec);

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
    // The baseline replays the recorded trim (no reserve needed); a candidate below recomputes it
    ...(baseline && rec.fit !== undefined ? { fit: rec.fit } : {}),
  };
  if (recoveryChanged(input.events)) drift.add("tool_recovery_changed");
  return { input, drift, baseline, call, events: all };
}

function applyCandidateFit(
  all: readonly ConversationEvent[],
  call: ModelCallEvent,
  request: ModelRequest,
  opts: ReconstructOptions,
  mediaTokens: number,
  rec: Recorded,
  drift: Set<DriftReason>,
): void {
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

function sameSeqs(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((x, i) => x === right[i]);
}

function checkMediaDrift(
  meta: ModelCallMeta,
  rec: Recorded,
  baseline: boolean,
  drift: Set<DriftReason>,
): void {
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
}

export function reconstructRequest(
  s: CaseSnapshot,
  modelCallSeq: number,
  opts: ReconstructOptions,
): ReconstructResult {
  return reconstructFromInputs(s, reconstructInputs(s, modelCallSeq, opts), opts);
}

/**
 * `reconstructRequest` from inputs `reconstructInputs` already gathered (with the same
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
    applyCandidateFit(all, call, request, opts, mediaTokens, rec, drift);
  } else {
    if (meta.systemHash !== rec.systemHash) drift.add("system_hash");
    // Exclude tools missing from the snapshot (already flagged via `tool_spec_missing`)
    if (
      !sameList(meta.tools, kept(rec.tools)) ||
      !sameList(meta.catalog, rec.catalog === undefined ? undefined : kept(rec.catalog))
    ) {
      drift.add("tools_changed");
    }
  }

  // Run outcome notes and event automation blocks come from the log alone, so only requests sent before they existed differ
  if (!sameSeqs(meta.runOutcomeSeqs, rec.runOutcomeSeqs)) drift.add("run_outcome_note");
  if (!sameSeqs(meta.automationEventSeqs, rec.automationEventSeqs)) {
    drift.add("automation_event_block");
  }

  checkMediaDrift(meta, rec, baseline, drift);

  return { request, meta, drift: DRIFT_ORDER.filter((r) => drift.has(r)), mediaTokens };
}
