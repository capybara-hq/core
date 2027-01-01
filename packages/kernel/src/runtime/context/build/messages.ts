import type { ContentBlock, ModelInfo, ModelMessage } from "@capybara-hq/plugin-sdk";
import { renderBackgroundFinished } from "../../../background/render.js";
import {
  type AbsorbableEvent,
  type ConversationEvent,
  type EventPayload,
  isAbsorbable,
} from "../../../conversations/events.js";
import { renderSubagentDelivery } from "../../subagents/render.js";
import { OUTPUT_TRUNCATED_TEXT } from "../output-truncated.js";
import { permissionContextHistory } from "../permission-profile.js";
import { pluginContextsAfterSummary, pluginContextText } from "../plugin-context.js";
import { latestProjectRoot, projectRootText } from "../project-root.js";
import {
  automationEventBlock,
  currentRunContext,
  runContextEvents,
  runContextFullText,
  runContextText,
  scheduleHeader,
  senderLines,
} from "../run-context.js";
import { runOutcomeNotes } from "../run-outcome.js";
import {
  invokedSkillNames,
  invokedSkillsText,
  type SkillsSnapshot,
  skillsCatalogEvents,
  snapshotChangeText,
  snapshotCurrentText,
} from "../skills.js";
import { toolsChangedText } from "../tool-changes.js";
import {
  absorbedBy,
  analyzeForkReports,
  buildCallBefore,
  classifyAbsorbablePlacement,
  type ForkReportPlan,
} from "./absorption.js";
import { planMedia, readBlock } from "./media-plan.js";
import { resolveMedia } from "./media-resolve.js";
import {
  readImageLabelText,
  readImageNotIncludedText,
  readImageNoVisionText,
} from "./media-text.js";
import { summaryKeepsTail, summaryOpeners, summaryText } from "./summary.js";
import {
  asBlocks,
  type BuildModelRequestInput,
  type LogBlock,
  type MediaContext,
  type MediaOutcome,
  type MediaOutcomeEntry,
  type ReadMedia,
  resultKey,
  type SummaryEvent,
} from "./types.js";

type PermissionHistory = ReturnType<typeof permissionContextHistory>;
type SkillsCatalogEvent = ConversationEvent & { type: "skills_catalog"; payload: SkillsSnapshot };
type ForkResultEvent = ConversationEvent & { type: "skill_fork_result" };

interface MediaTracker {
  blocksOf: (content: readonly LogBlock[]) => ContentBlock[];
  readBlocks: (toolKey: string, media: readonly ReadMedia[]) => ContentBlock[];
  mediaOutcomes: Map<string, MediaOutcomeEntry>;
  getMediaTokens: () => number;
}

function createMediaTracker(
  model: ModelInfo,
  mediaCtx: MediaContext,
  mediaInfo: ReadonlyMap<string, { etag?: string | null }> | undefined,
): MediaTracker {
  let mediaTokens = 0;
  // Outcome per attachment in this request (by first appearance, recorded once per attachment).
  const mediaOutcomes = new Map<string, MediaOutcomeEntry>();

  const blocksOf = (content: readonly LogBlock[]): ContentBlock[] => {
    const hasMedia = content.some(
      (b) => b.type === "image" || b.type === "document" || b.type === "file",
    );
    if (!hasMedia) return asBlocks(content);
    const r = resolveMedia(content, model, mediaCtx);
    mediaTokens += r.tokens;
    for (const o of r.outcomes) {
      if (mediaOutcomes.has(o.attachmentId)) continue;
      const etag = o.outcome === "bytes" ? mediaInfo?.get(o.attachmentId)?.etag : undefined;
      mediaOutcomes.set(o.attachmentId, { ...o, ...(typeof etag === "string" && { etag }) });
    }
    return r.blocks;
  };

  // Blocks for Read / tool-result images (vision-read design §1.4), each preceded by its label.
  const readBlocks = (toolKey: string, media: readonly ReadMedia[]): ContentBlock[] =>
    media.flatMap((m): ContentBlock[] => {
      const id = m.attachmentId;
      const note = (text: string, outcome: MediaOutcome): ContentBlock[] => {
        if (!mediaOutcomes.has(id)) mediaOutcomes.set(id, { attachmentId: id, outcome });
        return [{ type: "text", text }];
      };
      if (!model.capabilities.vision) {
        return [
          { type: "text", text: readImageLabelText(toolKey, id) },
          ...note(readImageNoVisionText(toolKey, id), "placeholder_unsupported"),
        ];
      }
      if (mediaCtx.plan.notIncluded.has(id)) {
        return note(readImageNotIncludedText(toolKey, id), "not_included");
      }
      return [{ type: "text", text: readImageLabelText(toolKey, id) }, ...blocksOf([readBlock(m)])];
    });

  return {
    blocksOf,
    readBlocks,
    mediaOutcomes,
    getMediaTokens: () => mediaTokens,
  };
}

function collectToolResults(
  events: readonly ConversationEvent[],
  after: number,
): Map<string, EventPayload<"tool_result">> {
  // (runId, callId) -> the call's first tool_result after the summary boundary.
  const results = new Map<string, EventPayload<"tool_result">>();
  for (const e of events) {
    if (e.seq <= after || e.type !== "tool_result") continue;
    const k = resultKey(e.runId, e.payload.callId);
    if (!results.has(k)) results.set(k, e.payload);
  }
  return results;
}

function buildSenderMap(
  events: readonly ConversationEvent[],
  after: number,
  openers: readonly (ConversationEvent & { type: "user_message" })[],
): Map<number, string> {
  // Run context spec §4: sender lines across messages after the summary boundary, prefixed by
  // any re-sent opening messages.
  const firstOpener = openers[0];
  if (firstOpener === undefined) return senderLines(events, after);
  const openerSet = new Set<ConversationEvent>(openers);
  return senderLines(
    events.filter((e) => e.seq > after || openerSet.has(e)),
    firstOpener.seq - 1,
  );
}

function buildSkillPrevMap(
  skillSnaps: readonly SkillsCatalogEvent[],
): Map<number, SkillsSnapshot | undefined> {
  const prevSnapshot = new Map<number, SkillsSnapshot | undefined>();
  skillSnaps.forEach((e, i) => {
    prevSnapshot.set(e.seq, skillSnaps[i - 1]?.payload);
  });
  return prevSnapshot;
}

function appendSummarySection(input: {
  events: ConversationEvent[];
  summary: SummaryEvent;
  after: number;
  openers: readonly (ConversationEvent & { type: "user_message" })[];
  permissionHistory: PermissionHistory;
  skillSnaps: readonly SkillsCatalogEvent[];
  systemSkills: SkillsCatalogEvent | null;
  userBlocks: (
    u: ConversationEvent & { type: "user_message" },
    withReport?: boolean,
  ) => ContentBlock[];
  messages: ModelMessage[];
}): void {
  const {
    events,
    summary,
    after,
    openers,
    permissionHistory,
    skillSnaps,
    systemSkills,
    userBlocks,
    messages,
  } = input;
  messages.push({
    role: "user",
    content: [
      {
        type: "text",
        text: summaryText(summary.payload.text, {
          openers: openers.length,
          keptTail: summaryKeepsTail(events, summary),
          ...(summary.payload.method !== undefined && { method: summary.payload.method }),
        }),
      },
      ...openers.flatMap((o) => userBlocks(o, false)),
    ],
  });
  // Run context spec §5: covered snapshots are not rendered; the context in effect at the boundary follows whole.
  if (runContextEvents(events).some((e) => e.seq <= after)) {
    messages.push({
      role: "system",
      content: runContextFullText(currentRunContext(events, after)),
    });
  }
  for (const contribution of permissionHistory.restored) {
    messages.push({ role: "system", content: contribution.text });
  }
  // Memory spec §6.1: each plugin's context in effect at the boundary follows the summary again.
  for (const text of pluginContextsAfterSummary(events, after)) {
    messages.push({ role: "system", content: text });
  }
  // Project root spec §4.5: the project in effect at the boundary outlives the summary.
  const project = latestProjectRoot(events, after);
  if (project) messages.push({ role: "system", content: projectRootText(project) });
  // Change notices covered by the summary are replaced by the full current catalog when it differs from system's.
  const covered = skillSnaps.filter((e) => e.seq <= after).at(-1);
  if (covered && covered !== systemSkills) {
    const text = snapshotCurrentText(systemSkills?.payload, covered.payload);
    if (text !== "") messages.push({ role: "system", content: text });
  }
  // Phase D: skills invoked in the summarized range, by name (from the log only).
  const invoked = invokedSkillsText(invokedSkillNames(events, after));
  if (invoked !== "") messages.push({ role: "system", content: invoked });
}

interface MessagePassState {
  events: ConversationEvent[];
  after: number;
  absorbed: number | undefined;
  messages: ModelMessage[];
  reminderSeqs: number[];
  runOutcomeSeqs: number[];
  outcomeNotes: Map<number, string>;
  permissionHistory: PermissionHistory;
  results: Map<string, EventPayload<"tool_result">>;
  systemSkills: SkillsCatalogEvent | null;
  prevSnapshot: Map<number, SkillsSnapshot | undefined>;
  forkPlan: ForkReportPlan;
  racedPending: ForkResultEvent[];
  media: MediaTracker;
  hasReadImages: boolean;
  emitRaced: (toSeq: number) => void;
  flush: (upTo: number) => void;
}

function appendAssistantMessage(
  e: ConversationEvent & { type: "assistant_message" },
  state: MessagePassState,
): void {
  // Skip empty messages aborted before streaming any content (providers reject empty content).
  if (e.payload.content.length > 0) {
    state.messages.push({ role: "assistant", content: state.media.blocksOf(e.payload.content) });
    const blocks: ContentBlock[] = [];
    // Images from Read (vision-read design §1.4): placed after all tool results, in call order.
    const images: ContentBlock[] = [];
    for (const b of e.payload.content) {
      if (b.type !== "tool_call") continue;
      const r = state.results.get(resultKey(e.runId, b.id));
      if (!r) continue;
      blocks.push({
        type: "tool_result",
        callId: r.callId,
        content: r.content,
        isError: r.isError,
      });
      if (r.media !== undefined && r.media.length > 0) {
        state.hasReadImages = true;
        images.push(...state.media.readBlocks(r.toolKey, r.media));
      }
    }
    if (blocks.length > 0) {
      state.messages.push({ role: "user", content: [...blocks, ...images] });
    }
  }
  // Cut off at the output token limit (issue #951): appended right after from the logged stop reason alone.
  if (e.payload.stopReason === "max_tokens") {
    state.messages.push({ role: "system", content: OUTPUT_TRUNCATED_TEXT });
  }
}

function appendForkResult(e: ForkResultEvent, state: MessagePassState): void {
  // Phase D: normally attached in userBlocks; emitted here when covered by summary or arriving late.
  if (e.payload.invokedSeq > state.after && state.forkPlan.racedReports.has(e.seq)) {
    state.racedPending.push(e);
  } else if (e.payload.invokedSeq <= state.after || state.forkPlan.lateReports.has(e.seq)) {
    state.messages.push({ role: "user", content: [{ type: "text", text: e.payload.text }] });
  }
}

function appendNonAbsorbableEvent(
  e: Exclude<ConversationEvent, AbsorbableEvent>,
  state: MessagePassState,
): void {
  switch (e.type) {
    case "model_call":
      state.emitRaced(e.payload.request.toSeq);
      if (state.absorbed !== undefined) state.flush(absorbedBy(e));
      break;
    case "assistant_message":
      appendAssistantMessage(e, state);
      break;
    case "reminder":
      state.messages.push({ role: "system", content: e.payload.text });
      state.reminderSeqs.push(e.seq);
      break;
    // Tool set changes since the previous request (tool naming spec §9.1); covered ones are dropped.
    case "tools_changed":
      state.messages.push({ role: "system", content: toolsChangedText(e.payload) });
      break;
    // Run context (spec §4): first snapshot whole, later ones as diffs against the preceding fold.
    case "run_context":
      state.messages.push({ role: "system", content: runContextText(state.events, e) });
      break;
    // Permission context and managed device directories (environments spec §13.1).
    case "permission_context":
    case "device_paths": {
      const contribution = state.permissionHistory.ordered.get(e.seq);
      if (contribution) state.messages.push({ role: "system", content: contribution.text });
      break;
    }
    // A context@1 provider's text (memory spec §6.1); empty text renders nothing.
    case "plugin_context": {
      const text = pluginContextText(e.payload);
      if (text !== "") state.messages.push({ role: "system", content: text });
      break;
    }
    // Bound project snapshot recorded at run start (project root spec §4.5).
    case "project_root":
      state.messages.push({ role: "system", content: projectRootText(e.payload) });
      break;
    // Phase D: late or summary-covered skill fork reports.
    case "skill_fork_result":
      appendForkResult(e, state);
      break;
    // Run ended before completion (excluding compact runs): neutral outcome note at its position.
    case "run_aborted":
    case "run_failed": {
      const note = state.outcomeNotes.get(e.seq);
      if (note !== undefined) {
        state.messages.push({ role: "system", content: note });
        state.runOutcomeSeqs.push(e.seq);
      }
      break;
    }
    case "skills_catalog":
      if (e !== state.systemSkills) {
        const text = snapshotChangeText(state.prevSnapshot.get(e.seq), e.payload);
        if (text !== "") state.messages.push({ role: "system", content: text });
      }
      break;
    // Not model-visible as standalone events: hook/network/device display records, model switches,
    // sub-agent lifecycle, tool_result (paired with assistant_message above), compaction_summary
    // (seeds the request), lifecycle/usage/approval/question/permission/external-mirror records.
    // Adding a new event type fails typecheck here until its rendering is explicitly classified.
    case "hook_denied":
    case "network_blocked":
    case "device_code":
    case "model_switched":
    case "subagent_started":
    case "subagent_dispatched":
    case "subagent_waiting":
    case "subagent_finished":
    case "tool_result":
    case "run_started":
    case "loop_check":
    case "usage":
    case "tool_call_started":
    case "connection_required":
    case "approval_requested":
    case "approval_decided":
    case "approval_updated":
    case "question_asked":
    case "question_answered":
    case "media_excluded":
    case "artifact_created":
    case "compaction_summary":
    case "compaction_failed":
    case "compaction_skipped":
    case "run_finished":
    case "permission_profile_changed":
    case "permission_reviewed":
    case "tool_ask_decided":
    case "external_user_message":
    case "external_message":
    case "external_send_result":
    case "external_notice":
    case "external_activity":
    case "external_request":
    case "external_request_answered":
    case "external_request_closed":
    case "external_turn":
      break;
    default: {
      const unrendered: never = e;
      void unrendered;
      break;
    }
  }
}

export interface RequestMessagesResult {
  messages: ModelMessage[];
  permissionHistory: PermissionHistory;
  reminderSeqs: number[];
  runOutcomeSeqs: number[];
  automationEventSeqs: Set<number>;
  mediaOutcomes: Map<string, MediaOutcomeEntry>;
  mediaTokens: number;
  hasReadImages: boolean;
}

/**
 * Replays sorted conversation events after the latest summary boundary into request `messages`
 * along with all log-derived metadata collected during message rendering.
 */
export function buildRequestMessages(input: {
  events: ConversationEvent[];
  summary: SummaryEvent | null;
  systemSkills: SkillsCatalogEvent | null;
  requestInput: BuildModelRequestInput;
}): RequestMessagesResult {
  const { events, summary, systemSkills, requestInput } = input;
  const { model } = requestInput;
  const mediaCtx: MediaContext = {
    info: requestInput.mediaInfo,
    bytes: requestInput.media,
    plan: planMedia(
      events,
      model,
      requestInput.mediaInfo ?? new Map(),
      requestInput.mediaBudgetBytes,
      requestInput.readImagesPerRequest,
    ),
  };
  const media = createMediaTracker(model, mediaCtx, requestInput.mediaInfo);
  const after = summary ? summary.payload.coversUpToSeq : Number.NEGATIVE_INFINITY;
  const permissionHistory = permissionContextHistory(events, summary?.payload.coversUpToSeq);
  const messages: ModelMessage[] = [];
  const reminderSeqs: number[] = [];
  const runOutcomeSeqs: number[] = [];
  const automationEventSeqs = new Set<number>();
  const absorbed = requestInput.absorbedUpToSeq;
  const callBefore = buildCallBefore(events);
  const forkPlan = analyzeForkReports(events);
  const openers = summaryOpeners(events, summary);
  const senders = buildSenderMap(events, after, openers);

  // User message blocks: sender line (when changed), schedule header or event automation block,
  // content blocks, then fork report (never for re-sent summary opening messages).
  const userBlocks = (
    u: ConversationEvent & { type: "user_message" },
    withReport = true,
  ): ContentBlock[] => {
    const report = withReport ? forkPlan.forkReports.get(u.seq) : undefined;
    const line = senders.get(u.seq);
    const schedule = u.payload.schedule;
    const event = u.payload.automationEvent;
    if (event !== undefined) automationEventSeqs.add(u.seq);
    const blocks = media.blocksOf(u.payload.content);
    return [
      ...(line === undefined ? [] : [{ type: "text" as const, text: line }]),
      ...(schedule === undefined
        ? []
        : [{ type: "text" as const, text: scheduleHeader(schedule) }]),
      ...(event === undefined
        ? []
        : [{ type: "text" as const, text: automationEventBlock(event) }]),
      ...blocks,
      ...(report === undefined ? [] : [{ type: "text" as const, text: report }]),
    ];
  };

  // Absorbable events skipped by an earlier model call (arrived mid-run), in ascending seq order.
  let deferred: AbsorbableEvent[] = [];
  const absorbableMessage = (e: AbsorbableEvent): ModelMessage => {
    switch (e.type) {
      case "user_message":
        return { role: "user", content: userBlocks(e) };
      case "background_task_finished":
        return { role: "system", content: renderBackgroundFinished(e.payload) };
      case "subagent_delivery":
        return { role: "system", content: renderSubagentDelivery(e.payload) };
    }
  };

  // Insert deferred absorbed messages (seq <= upTo) before any trailing system reminders.
  const flush = (upTo: number) => {
    const ready = deferred.filter((u) => u.seq <= upTo);
    if (ready.length === 0) return;
    deferred = deferred.filter((u) => u.seq > upTo);
    let at = messages.length;
    while (at > 0 && messages[at - 1]?.role === "system") at--;
    messages.splice(at, 0, ...ready.map(absorbableMessage));
  };

  const skillSnaps = skillsCatalogEvents(events);
  const state: MessagePassState = {
    events,
    after,
    absorbed,
    messages,
    reminderSeqs,
    runOutcomeSeqs,
    outcomeNotes: runOutcomeNotes(events),
    permissionHistory,
    results: collectToolResults(events, after),
    systemSkills,
    prevSnapshot: buildSkillPrevMap(skillSnaps),
    forkPlan,
    racedPending: [],
    media,
    hasReadImages: false,
    emitRaced: (toSeq: number) => {
      for (const r of state.racedPending.filter((x) => x.seq <= toSeq)) {
        messages.push({ role: "user", content: [{ type: "text", text: r.payload.text }] });
      }
      state.racedPending = state.racedPending.filter((x) => x.seq > toSeq);
    },
    flush,
  };

  if (summary) {
    appendSummarySection({
      events,
      summary,
      after,
      openers,
      permissionHistory,
      skillSnaps,
      systemSkills,
      userBlocks,
      messages,
    });
  }

  for (const [i, e] of events.entries()) {
    if (e.seq <= after) continue;
    if (isAbsorbable(e)) {
      const place =
        absorbed === undefined
          ? "inline"
          : classifyAbsorbablePlacement(events, callBefore, absorbed, i, e.seq);
      if (place === "inline") {
        // Flush deferred events with smaller seq absorbed by the same or an earlier call first.
        flush(e.seq - 1);
        messages.push(absorbableMessage(e));
      } else if (place === "deferred") {
        deferred.push(e);
      }
      continue;
    }
    appendNonAbsorbableEvent(e, state);
  }

  state.emitRaced(Number.POSITIVE_INFINITY);
  if (absorbed !== undefined) flush(absorbed);

  return {
    messages,
    permissionHistory,
    reminderSeqs,
    runOutcomeSeqs,
    automationEventSeqs,
    mediaOutcomes: media.mediaOutcomes,
    mediaTokens: media.getMediaTokens(),
    hasReadImages: state.hasReadImages,
  };
}
