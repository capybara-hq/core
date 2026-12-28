import type { ConversationEvent, ExternalConversationState } from "./conversations";
import type { ProcessEntry, ThreadEntry } from "./process";
import type { ExternalRequestItem, TimelineEntry, TimelineTool } from "./timeline";

/**
 * An external conversation's thread (local agents spec Part 2, "Conversation page"): the
 * `external_*` events of the log as timeline entries, built from the same entries a Capybara
 * agent's thread uses, so `groupProcess` and the thread draw them with the existing components.
 *
 * - `external_user_message` is a `user` entry; `external_message` is `prose` (an answer).
 * - `external_activity` is one `tools` entry (one rail row) per `activityId`; a later event with the
 *   same id updates that row in place (status, detail, duration). The activities between two
 *   messages become one process block.
 * - `external_request` is an `external-request` entry; `external_request_answered` fills its
 *   answer, `external_request_closed` the reason the target closed it without one (the first of
 *   the two stands, as in the kernel). `external_turn` settles the same run and process rows as chat.
 *
 * Nothing here is model-visible and no event has a run: the entries carry no step.
 */

const LINE = /\r?\n/;
const firstLine = (text: string): string => text.split(LINE, 1)[0] ?? "";

// The kernel can close a failed start before or after the device reports the exact failure.
// Match only the first delivery, and retain the fallback when replay lacks the correlated detail.
function redundantStartFailure(events: readonly ConversationEvent[]) {
  const first = events.find((e) => e.type === "external_user_message");
  if (first?.payload.deliverySeq !== 1) return;
  let fallback: ConversationEvent | undefined;
  let specific = false;
  for (const e of events) {
    if (e.seq <= first.seq) continue;
    if (e.type !== "external_turn" || e.payload.state !== "failed") continue;
    const { code, turnId, treeId, diagnostic } = e.payload;
    if (code === "start_failed" && !turnId && !treeId && !diagnostic) {
      if (fallback && fallback.seq !== e.seq) return;
      fallback = e;
    }
    if (
      turnId === first.payload.messageId &&
      treeId &&
      code &&
      code !== "start_failed" &&
      code !== "stopped"
    )
      specific = true;
  }
  return specific ? fallback : undefined;
}

// Before launch there is no turn id on a host approval failure. Only a complete first
// delivery can prove recovery. Stop at the next turn boundary or any competing input.
function recoveredHostApproval(events: readonly ConversationEvent[]) {
  const [first, failure] = events;
  if (
    first?.type !== "external_user_message" ||
    first.seq !== 1 ||
    first.payload.deliverySeq !== 1 ||
    !first.payload.messageId?.trim() ||
    failure?.type !== "external_turn" ||
    failure.seq !== 2 ||
    failure.conversationId !== first.conversationId
  )
    return;
  const { state, code, turnId, treeId, diagnostic } = failure.payload;
  if (
    state !== "failed" ||
    code !== "host_consent_missing" ||
    turnId !== undefined ||
    treeId !== undefined ||
    diagnostic !== undefined ||
    failure.payload.error !== undefined
  )
    return;

  let answered = false;
  for (let i = 2; i < events.length; i++) {
    const e = events[i];
    if (e?.seq !== i + 1 || e.conversationId !== first.conversationId) return;
    if (e.type === "external_notice" || e.type === "external_activity") continue;
    if (e.type === "external_message") {
      if (!e.payload.messageId?.trim() || e.payload.role !== "assistant") return;
      answered ||= e.payload.text.trim() !== "";
      continue;
    }
    if (e.type !== "external_turn" || !answered) return;
    if (
      e.payload.state === "ended" &&
      e.payload.turnId === first.payload.messageId &&
      e.payload.treeId?.trim() &&
      e.payload.code === undefined &&
      e.payload.error === undefined &&
      e.payload.diagnostic === undefined &&
      events[i + 1]?.seq !== e.seq &&
      events.findLast(
        (event) =>
          event.type === "external_turn" && event.payload.turnId === first.payload.messageId,
      ) === e
    )
      return failure;
    return;
  }
}

/** The timeline of an external conversation's log (no drafts, see {@link withExternalDrafts}). */
export function buildExternalTimeline(
  events: readonly ConversationEvent[],
  localAgent?: string,
): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  const notices = new Map<string, Extract<TimelineEntry, { kind: "external-notice" }>>();
  const activities = new Map<string, TimelineTool>();
  const requests = new Map<string, ExternalRequestItem>();
  // Replay and live delivery may overlap. Apply snapshots in log order, including turn boundaries.
  const ordered = events.toSorted((a, b) => a.seq - b.seq);
  const redundant = localAgent
    ? (recoveredHostApproval(ordered) ?? redundantStartFailure(ordered))
    : undefined;
  for (const e of ordered) {
    switch (e.type) {
      case "external_user_message":
        out.push({
          kind: "user",
          key: `ext-user:${e.payload.messageId}`,
          seq: e.seq,
          text: e.payload.text,
          files: [],
          attachments: [],
        });
        break;
      case "external_message":
        out.push({
          kind: "prose",
          // the key a streaming draft of the same message has: the bubble keeps its place
          key: `ext-msg:${e.payload.messageId}`,
          text: e.payload.text,
          streaming: false,
          narration: false,
          ...(e.payload.text.trim() !== "" ? { responseSeq: e.seq } : {}),
          at: Date.parse(e.createdAt),
        });
        break;
      case "external_notice": {
        const { noticeId, code } = e.payload;
        const existing = notices.get(noticeId);
        if (existing) existing.code = code;
        else {
          const entry = { kind: "external-notice" as const, key: `ext-notice:${noticeId}`, code };
          notices.set(noticeId, entry);
          out.push(entry);
        }
        break;
      }
      case "external_activity": {
        const p = e.payload;
        const at = Date.parse(e.createdAt);
        let tool = activities.get(p.activityId);
        if (tool === undefined) {
          tool = {
            row: { id: p.activityId, kind: "tool", name: p.title, status: "running" },
            callId: p.activityId,
            toolKey: "external_activity",
            input: null,
            outputId: null,
          };
          activities.set(p.activityId, tool);
          out.push({ kind: "tools", key: `ext-act:${p.activityId}`, rows: [tool] });
        }
        const row = tool.row;
        const startedAt = row.startedAt ?? at;
        row.name = p.title;
        row.status = p.status;
        row.startedAt = startedAt;
        if (p.status === "running") delete row.durationMs;
        else row.durationMs = Math.max(0, at - startedAt);
        delete row.detail;
        delete row.error;
        if (p.detail !== undefined && p.detail !== "") {
          row.detail = p.status === "failed" ? { errorText: p.detail } : { output: p.detail };
          if (p.status === "failed") row.error = firstLine(p.detail);
        }
        break;
      }
      case "external_request": {
        const item: ExternalRequestItem = {
          requestId: e.payload.requestId,
          title: e.payload.title,
          ...(e.payload.detail !== undefined ? { detail: e.payload.detail } : {}),
          options: e.payload.options,
          answered: null,
          closed: null,
        };
        requests.set(item.requestId, item);
        out.push({ kind: "external-request", key: `ext-req:${item.requestId}`, item });
        break;
      }
      case "external_request_answered": {
        const item = requests.get(e.payload.requestId);
        if (item !== undefined && item.answered === null && item.closed === null)
          item.answered = { optionId: e.payload.optionId, byAccountId: e.payload.byAccountId };
        break;
      }
      case "external_request_closed": {
        const item = requests.get(e.payload.requestId);
        if (item !== undefined && item.answered === null && item.closed === null)
          item.closed = e.payload.reason;
        break;
      }
      case "external_turn":
        // the turn is over: an activity still running never ended
        for (const t of activities.values())
          if (t.row.status === "running") t.row.status = "cancelled";
        if (e.seq === redundant?.seq) break;
        out.push({
          kind: "run",
          key: `ext-turn:${e.seq}`,
          origin: "target",
          runId: null,
          at: e.createdAt,
          model: null,
          tokens: null,
          durationMs: null,
          ...(e.payload.state === "ended"
            ? { status: "ok" as const }
            : e.payload.code === "stopped"
              ? { status: "stopped" as const, byAccountId: null, unhandled: true as const }
              : e.payload.code === undefined &&
                  e.payload.error === "The agent process stopped. Please resend the message."
                ? { status: "stopped" as const, byAccountId: null }
                : {
                    status: "failed" as const,
                    code: "conversation.target_failed",
                    ...(e.payload.code && { failureCode: e.payload.code }),
                    ...(localAgent && { localAgent }),
                    message: e.payload.code
                      ? (e.payload.diagnostic ?? "")
                      : (e.payload.error ?? ""),
                    hook: null,
                    retry: null,
                    retried: false,
                  }),
        });
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * The messages being written (`event: external_draft`) after the log's entries, each as streaming
 * prose under the key its stored message will have. A draft whose message is stored is not here
 * (the reducer drops it); the entries are returned as they are when there is none.
 */
export function withExternalDrafts(
  entries: TimelineEntry[],
  drafts: Readonly<Record<string, string>>,
): TimelineEntry[] {
  const live = Object.entries(drafts).filter(([, text]) => text !== "");
  if (live.length === 0) return entries;
  return [
    ...entries,
    ...live.map(
      ([messageId, text]): TimelineEntry => ({
        kind: "prose",
        key: `ext-msg:${messageId}`,
        text,
        streaming: true,
        narration: false,
      }),
    ),
  ];
}

/**
 * Settles the process blocks after `groupProcess` from the state the target reported: a block
 * the target is still working on (the last one, while `running`) counts up from its first
 * activity, one it waits in (`waiting`) stops the clock, every other block is finished with the
 * time its activities took (the first start to the last end), none while an activity has no end.
 */
export function settleExternalBlocks(
  entries: readonly ThreadEntry[],
  state: ExternalConversationState,
): ThreadEntry[] {
  const lastAt = entries.findLastIndex((e) => e.kind === "process");
  return entries.map((e, i): ThreadEntry => {
    if (e.kind !== "process") return e;
    const live = i === lastAt && (state === "running" || state === "waiting");
    const rows = e.steps.flatMap((s) => (s.kind === "tools" ? s.rows : []));
    const first = Math.min(...rows.map((r) => r.row.startedAt ?? Number.POSITIVE_INFINITY));
    const ended = rows.every((r) => r.row.durationMs !== undefined);
    const end = Math.max(...rows.map((r) => (r.row.startedAt ?? 0) + (r.row.durationMs ?? 0)));
    const block: ProcessEntry = { ...e };
    // The conversation state can lag the final activity event.
    if (live && (state === "waiting" || rows.some((r) => r.row.status === "running"))) {
      block.state = state === "waiting" ? "waiting" : "running";
      block.durationMs = null;
      block.clock =
        state === "running" && Number.isFinite(first) ? { workedMs: 0, resumedAt: first } : null;
    } else {
      block.state = "finished";
      block.durationMs = ended && Number.isFinite(first) ? Math.max(0, end - first) : null;
      block.clock = null;
    }
    return block;
  });
}
