import { renderBackgroundFinished } from "../../../background/render.js";
import type { ConversationEvent, EventPayload } from "../../../conversations/events.js";
import { renderSubagentDelivery } from "../../subagents/render.js";
import { automationEventBlock, scheduleHeader, senderTranscriptLabel } from "../run-context.js";
import { toolsChangedText } from "../tool-changes.js";

function userMessageText(payload: EventPayload<"user_message">, body: string): string {
  // scheduled tasks spec §12, collaboration spec §4.6: the header or event block the request
  // shows, so the summary keeps the origin
  if (payload.schedule !== undefined) {
    return `${scheduleHeader(payload.schedule)} ${body}`;
  }
  if (payload.automationEvent !== undefined) {
    return `${automationEventBlock(payload.automationEvent)}\n${body}`;
  }
  return body;
}

export function transcriptLine(
  e: ConversationEvent,
  notes: ReadonlyMap<number, string>,
): string | null {
  switch (e.type) {
    case "user_message": {
      const body = renderBlocks(e.payload.content);
      if (!body) return null;
      const text = userMessageText(e.payload, body);
      const labels = userMessageLabels(e.payload);
      return labels.length > 0 ? `User (${labels.join("; ")}): ${text}` : `User: ${text}`;
    }
    case "assistant_message": {
      const text = renderBlocks(e.payload.content);
      return text ? `Assistant: ${text}` : null;
    }
    case "reminder":
      return `System reminder: ${e.payload.text}`;
    // a tool set change is a system message of the request (build.ts); kept in the transcript so
    // the summary does not carry an earlier "I have no such tool" forward as current
    case "tools_changed":
      return `System reminder: ${toolsChangedText(e.payload)}`;
    // a finished background task is a system message of the request (build.ts)
    case "background_task_finished":
      return `System reminder: ${renderBackgroundFinished(e.payload)}`;
    // a sub-agent's delivery is a system message of the request (build.ts)
    case "subagent_delivery":
      return `System reminder: ${renderSubagentDelivery(e.payload)}`;
    // phase D: a forked skill's report is user content of the request (build.ts), written by the
    // sub-agent that ran the skill, so its origin is labelled
    case "skill_fork_result":
      return `User (forked skill report): ${e.payload.text}`;
    // device_paths is left out too: the latest one follows the summary (build.ts)
    // project_root likewise (project root spec §4.5): the latest one follows the summary whole,
    // so the summary never carries the project's instructions in a paraphrase
    // run_context is left out: its current values follow the summary anyway (build.ts), and
    // stale names should not be summarised as current
    // a run that ended before it finished is a system message of the request (build.ts); a compact
    // run's end has no note
    case "run_aborted":
    case "run_failed": {
      const note = notes.get(e.seq);
      return note === undefined ? null : `System reminder: ${note}`;
    }
    case "tool_result":
      return `Tool result ${e.payload.toolKey}${e.payload.isError ? " (error)" : ""}: ${e.payload.content}`;
    // Every other event type is left out of the transcript: not model-visible, or re-rendered
    // after the summary (build.ts). Adding an event type fails typecheck until it is listed.
    case "model_call":
    case "run_started":
    case "loop_check":
    case "usage":
    case "device_paths":
    case "project_root":
    case "run_context":
    case "plugin_context":
    case "tool_call_started":
    case "connection_required":
    case "approval_requested":
    case "approval_decided":
    case "approval_updated":
    case "question_asked":
    case "question_answered":
    case "media_excluded":
    case "artifact_created":
    case "skills_catalog":
    case "hook_denied":
    case "network_blocked":
    case "device_code":
    case "model_switched":
    case "subagent_started":
    case "subagent_dispatched":
    case "subagent_waiting":
    case "subagent_finished":
    case "compaction_summary":
    case "compaction_failed":
    case "compaction_skipped":
    case "run_finished":
    // permission_context, like device_paths, follows the summary (the latest covered ones again,
    // build.ts); the profile change and the review record are not model-visible
    case "permission_context":
    case "permission_profile_changed":
    case "permission_reviewed":
    // an automatic decision of a person's ask is display and audit only
    case "tool_ask_decided":
    // an external conversation's mirror: such a conversation has no runs and is never compacted
    case "external_user_message":
    case "external_message":
    case "external_send_result":
    case "external_notice":
    case "external_activity":
    case "external_request":
    case "external_request_answered":
    case "external_request_closed":
    case "external_turn":
      return null;
    default: {
      const unrendered: never = e;
      void unrendered;
      return null;
    }
  }
}

/**
 * The origin labels of a user message in the transcript, so the summary keeps who wrote it (the
 * instruction names each label): the sender as logged (run context spec §5), then what wrote the
 * text when no person did: a dispatching agent's task or `SendMessage` message, a skill's content
 * (a person's invocation or a template skill the platform loaded), or the platform's notice in
 * place of an unreadable template skill. A plain person's message has none.
 */
function userMessageLabels(p: EventPayload<"user_message">): string[] {
  const labels: string[] = [];
  if (p.sender !== undefined) labels.push(senderTranscriptLabel(p.sender));
  if (p.dispatch !== undefined) {
    labels.push(
      p.dispatch.kind === "message"
        ? "message from the dispatching agent"
        : "task from the dispatching agent",
    );
  }
  if (p.skill !== undefined) {
    const name = JSON.stringify(p.skill.name);
    labels.push(
      p.skill.template === true
        ? `skill ${name} loaded by the platform`
        : `skill ${name} invoked by the user`,
    );
  }
  if (p.templateSkillNotice !== undefined) labels.push("platform notice");
  return labels;
}

/**
 * Converts content blocks to plain text; thinking blocks are omitted, and media blocks are
 * recorded as `[image: "<name>"]` / `[document: "<name>"]` (quoted with JSON.stringify, matching
 * request placeholders).
 */
function renderBlocks(blocks: EventPayload<"user_message">["content"]): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "text":
        if (b.text) out.push(b.text);
        break;
      case "tool_call":
        out.push(`[Tool call ${b.name}: ${JSON.stringify(b.input) ?? ""}]`);
        break;
      case "tool_result":
        out.push(`[Tool result${b.isError ? " (error)" : ""}: ${b.content}]`);
        break;
      case "thinking":
        break;
      case "image":
      case "document":
        out.push(`[${b.type}: ${JSON.stringify(b.name ?? "attachment")}]`);
        break;
    }
  }
  return out.join("\n");
}
