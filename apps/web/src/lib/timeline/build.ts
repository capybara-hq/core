import type { ConversationEvent, ToolInfo } from "../conversations";
import { withDrafts } from "./drafts";
import { finalizeTimeline } from "./finalize";
import {
  applyAssistantMessage,
  applyCompactionFailed,
  applyCompactionSkipped,
  applyCompactionSummary,
  applyModelCall,
  applyModelSwitched,
  applyRunAborted,
  applyRunFailed,
  applyRunFinished,
  applyRunStarted,
  applySkillForkResult,
  applyUsage,
  applyUserMessage,
} from "./fold-messages";
import {
  applySubagentDelivery,
  applySubagentDispatched,
  applySubagentFinished,
  applySubagentWaiting,
} from "./fold-subagents";
import {
  applyArtifactCreated,
  applyBackgroundTaskFinished,
  applyDeviceCode,
  applyHookDenied,
  applyNetworkBlocked,
  applyPermissionReviewed,
  applyToolAskDecided,
  applyToolCallStarted,
  applyToolResult,
} from "./fold-tools";
import {
  applyApprovalDecided,
  applyApprovalRequested,
  applyConnectionRequired,
  applyQuestionAnswered,
  applyQuestionAsked,
} from "./fold-waits";
import { TERMINAL } from "./helpers";
import { TimelineBuilderState } from "./state";
import type { EventTimeline, SubagentLive, TimelineDraft, TimelineEntry } from "./types";

function applyEvent(state: TimelineBuilderState, e: ConversationEvent, key: string): void {
  switch (e.type) {
    case "run_started":
      applyRunStarted(state, e);
      break;
    case "model_call":
      applyModelCall(state, e);
      break;
    case "model_switched":
      applyModelSwitched(state, e, key);
      break;
    case "user_message":
      applyUserMessage(state, e, key);
      break;
    case "skill_fork_result":
      applySkillForkResult(state, e, key);
      break;
    case "assistant_message":
      applyAssistantMessage(state, e, key);
      break;
    case "tool_call_started":
      applyToolCallStarted(state, e);
      break;
    case "tool_result":
      applyToolResult(state, e, key);
      break;
    case "permission_reviewed":
      applyPermissionReviewed(state, e);
      break;
    case "tool_ask_decided":
      applyToolAskDecided(state, e);
      break;
    case "network_blocked":
      applyNetworkBlocked(state, e, key);
      break;
    case "device_code":
      applyDeviceCode(state, e, key);
      break;
    case "hook_denied":
      applyHookDenied(state, e);
      break;
    case "artifact_created":
      applyArtifactCreated(state, e, key);
      break;
    case "subagent_dispatched":
      applySubagentDispatched(state, e);
      break;
    case "subagent_finished":
      applySubagentFinished(state, e, key);
      break;
    case "subagent_waiting":
      applySubagentWaiting(state, e, key);
      break;
    case "subagent_delivery":
      applySubagentDelivery(state, e, key);
      break;
    case "approval_requested":
      applyApprovalRequested(state, e, key);
      break;
    case "approval_decided":
      applyApprovalDecided(state, e);
      break;
    case "question_asked":
      applyQuestionAsked(state, e, key);
      break;
    case "question_answered":
      applyQuestionAnswered(state, e);
      break;
    case "connection_required":
      applyConnectionRequired(state, e, key);
      break;
    case "usage":
      applyUsage(state, e);
      break;
    case "background_task_finished":
      applyBackgroundTaskFinished(state, e, key);
      break;
    case "compaction_summary":
      applyCompactionSummary(state, e, key);
      break;
    case "compaction_failed":
      applyCompactionFailed(state, e, key);
      break;
    case "compaction_skipped":
      applyCompactionSkipped(state, key);
      break;
    case "run_finished":
      applyRunFinished(state, e, key);
      break;
    case "run_aborted":
      applyRunAborted(state, e, key);
      break;
    case "run_failed":
      applyRunFailed(state, e, key);
      break;
    default:
      break;
  }
}

/** The timeline of the log (no drafts); see {@link buildTimeline}. */
export function buildEventTimeline(
  events: readonly ConversationEvent[],
  info: ReadonlyMap<string, ToolInfo>,
  locale: "zh" | "en",
  live: SubagentLive = {},
): EventTimeline {
  const state = new TimelineBuilderState(events, info, locale, live);
  for (const e of events) {
    const key = `e${e.seq}`;
    // a wait for a person stops the run's clock until it is answered
    if (e.runId !== null) state.runs.get(e.runId)?.clock?.apply(e, Date.parse(e.createdAt));
    applyEvent(state, e, key);
    if (TERMINAL.has(e.type) && e.runId !== null && e.runId === state.current) {
      // the run ended without taking them in: they stand after its row and start the next run
      state.current = null;
      state.placeAllHeld();
    }
  }
  return {
    entries: finalizeTimeline(state),
    modelOf: state.modelOf,
    info,
    locale,
  };
}

/**
 * Builds the timeline. `info` holds the tools' display metadata (title, kind, key arguments,
 * source) as far as it has been fetched; rows of unknown tools fall back to their key.
 */
export function buildTimeline(
  events: readonly ConversationEvent[],
  drafts: readonly TimelineDraft[],
  info: ReadonlyMap<string, ToolInfo>,
  locale: "zh" | "en",
  live: SubagentLive = {},
): TimelineEntry[] {
  return withDrafts(buildEventTimeline(events, info, locale, live), drafts);
}
