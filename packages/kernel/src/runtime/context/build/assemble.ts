import type { ModelRequest } from "@capybara-hq/plugin-sdk";
import { systemSkillsCatalog } from "../skills.js";
import { buildRequestMessages } from "./messages.js";
import { latestSummary } from "./summary.js";
import { buildSystemAndTools, hashSystem } from "./system-tools.js";
import type { BuildModelRequestInput, ModelCallMeta } from "./types.js";

/**
 * Builds a model request from the conversation event log and agent definition (pure function, no I/O).
 * - system: `BEHAVIOR_RULES + "\n\n" + agent.instructions` as one cached block (for a sub-agent,
 *   `BEHAVIOR_RULES`, its preamble and instructions from `subagent_started`); when the first
 *   `skills_catalog` snapshot precedes every `model_call`, its catalog is appended to this block
 *   (Ruling M17, see ../skills.ts); when ToolSearch is enabled, a second cached block carries the
 *   deferred tool catalog (see {@link BuildModelRequestInput.toolSearch}).
 * - Later `skills_catalog` snapshots render in place as system change notices; when covered by a
 *   compaction summary and differing from the system catalog, a full current catalog follows the
 *   summary.
 * - messages: the latest summary (if any) starts as the first user message (with any covered
 *   `openingSeqs` user messages appended inside that message), followed by post-boundary events in
 *   seq order: `user_message`, `assistant_message` (including opaque blocks and aborted replies,
 *   with media refs resolved by `resolveMedia`), `reminder`, `tools_changed`, `permission_context` /
 *   `device_paths`, `run_context`, `plugin_context`, `project_root`, `background_task_finished`,
 *   `subagent_delivery`, `skill_fork_result`, `run_aborted` / `run_failed` outcome notes, and paired
 *   `tool_result` user messages immediately after their `assistant_message` (ordered by the
 *   assistant's `tool_call` blocks, plus Read images after the results). An `assistant_message` with
 *   `stopReason: "max_tokens"` is followed by `OUTPUT_TRUNCATED_TEXT` (issue #951).
 * - Append-only: new events append to the end of `messages`; only a new compaction summary changes
 *   the prefix. `step` and `agentVersion` never enter the request payload (prompt cache stability)
 *   and are recorded by the caller on `model_call`.
 */
export function buildModelRequest(input: BuildModelRequestInput): {
  request: ModelRequest;
  meta: ModelCallMeta;
  /** Estimated tokens of the request's media blocks (base64 images / documents), for `estimateTokens`. */
  mediaTokens: number;
} {
  const { agent, model } = input;
  const events = [...input.events].sort((a, b) => a.seq - b.seq);
  const summary = latestSummary(events);
  const systemSkills = systemSkillsCatalog(events);

  const built = buildRequestMessages({
    events,
    summary,
    systemSkills,
    requestInput: input,
  });

  const { system, tools, toolDefinitions, catalog } = buildSystemAndTools({
    events,
    agent,
    systemSkills,
    tools: input.tools,
    toolSearch: input.toolSearch,
  });

  const request: ModelRequest = {
    model: model.id,
    system,
    messages: built.messages,
    tools: toolDefinitions,
    maxOutputTokens: model.maxOutputTokens,
    params: { ...input.params },
  };
  const toolChoice = tools.length > 0 ? input.toolChoice : undefined;
  if (toolChoice !== undefined) request.toolChoice = toolChoice;
  if (input.cacheTtl !== undefined) request.cacheTtl = input.cacheTtl;

  const first = events[0];
  const last = events.at(-1);
  const absorbed = input.absorbedUpToSeq;
  const meta: ModelCallMeta = {
    fromSeq: summary ? summary.payload.coversUpToSeq + 1 : (first?.seq ?? 0),
    toSeq: last?.seq ?? 0,
    summarySeq: summary?.seq ?? null,
    systemHash: hashSystem(system),
    ...(built.permissionHistory.meta !== undefined && {
      permissionContext: built.permissionHistory.meta,
    }),
    reminderSeqs: built.reminderSeqs,
    ...(built.runOutcomeSeqs.length > 0 && { runOutcomeSeqs: built.runOutcomeSeqs }),
    ...(built.automationEventSeqs.size > 0 && {
      automationEventSeqs: [...built.automationEventSeqs].sort((a, b) => a - b),
    }),
    ...(absorbed !== undefined && { absorbedUpToSeq: absorbed }),
    params: { ...request.params },
    tools: tools.map((t) => ({ key: t.key, specHash: t.specHash })),
    ...(catalog !== undefined && {
      catalog: catalog.map((t) => ({ key: t.key, specHash: t.specHash })),
    }),
    ...(toolChoice !== undefined && { toolChoice }),
    ...(input.cacheTtl !== undefined && { cacheTtl: input.cacheTtl }),
    ...(built.mediaOutcomes.size > 0 && { media: [...built.mediaOutcomes.values()] }),
    ...(built.mediaOutcomes.size > 0 &&
      input.mediaBudgetBytes !== undefined &&
      Number.isFinite(input.mediaBudgetBytes) && { mediaBudgetBytes: input.mediaBudgetBytes }),
    ...(built.hasReadImages &&
      input.readImagesPerRequest !== undefined && {
        readImagesPerRequest: input.readImagesPerRequest,
      }),
  };
  return { request, meta, mediaTokens: built.mediaTokens };
}
