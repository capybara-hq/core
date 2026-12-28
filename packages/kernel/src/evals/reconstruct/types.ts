import type { ModelInfo, ModelRequest, ParamValue } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition, ModelRef } from "../../agents/definition.js";
import type { ConversationEvent, EventPayload } from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import type { MediaBytes, MediaInfo, ModelCallMeta } from "../../runtime/context/build.js";
import type { AssembleModelRequestInput } from "../../runtime/model-call.js";
import type { CaseSnapshot } from "../snapshot.js";

/** Reason why a reconstructed request differs from the originally recorded request. */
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
  /** Full-run replay (T5): a tool call did not match a recording (the model received REPLAY_NO_RECORDING). */
  | "tool_unmatched";

export const DRIFT_ORDER: readonly DriftReason[] = [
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

export interface ReconstructOptions {
  /** Model used to send the request (baseline uses the original model's current info). */
  model: ModelInfo;
  /** Candidate definition overriding system instructions; defaults to the snapshot's versioned definition. */
  definition?: AgentDefinition;
  /** Candidate agent version (defaults to the run's version); used to look up the snapshot definition when `definition` is omitted. */
  agentVersion?: number;
  /** Candidate params used as-is; defaults to recorded `params` sanitized against `model` declarations (see `params_changed`). */
  params?: Record<string, ParamValue>;
  /** Attachment row info and bytes (fetched by caller via `snapshotMediaRefs`); omitted means unavailable. */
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
  /** Deduplicated in fixed `DRIFT_ORDER`. Empty for a baseline (no candidate overrides) means zero drift. */
  drift: DriftReason[];
  /** Estimated media tokens in the request (used by `estimateTokens` for fallback charging on replay failure). */
  mediaTokens: number;
}

export type ModelCallEvent = Extract<ConversationEvent, { type: "model_call" }>;
export type Recorded = ModelCallEvent["payload"]["request"];
export type SubagentStarted = EventPayload<"subagent_started">;

/** What `reconstructInputs` gathered for one recorded call. */
export interface ReconstructInputs {
  /** The `assembleModelRequest` input that rebuilds the call (its own input events). */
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

export function findCall(events: readonly ConversationEvent[], seq: number): ModelCallEvent {
  const call = events.find((e): e is ModelCallEvent => e.seq === seq && e.type === "model_call");
  if (!call) {
    throw new ApiError("eval.call_not_found", `No model_call event at seq ${seq} in the snapshot`);
  }
  return call;
}

/** Events participating in building the request: runtime sees events with seq <= `toSeq` (`model_call` is written after). */
export function inputEvents(events: readonly ConversationEvent[], call: ModelCallEvent) {
  const upTo = Math.min(call.payload.request.toSeq, call.seq - 1);
  return events.filter((e) => e.seq <= upTo);
}

/** The agent version of the request from its run's `run_started`, falling back to the snapshot's version. */
export function recordedVersion(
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
