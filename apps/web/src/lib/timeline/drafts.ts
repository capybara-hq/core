import type { ToolRowData } from "@capybara-hq/design";
import type { ToolInfo } from "../conversations";
import { parsePartialJson } from "../partial-json";
import { type DraftBase, type DraftTool, isSettledBase } from "../run-drafts";
import { streamingView } from "../streaming-tool-view";
import { toolLabel, toolLabelOfKey } from "../tool-label";
import {
  callKey,
  callPreview,
  keyArgOf,
  knownTool,
  QUESTION_TOOL,
  questionPreview,
  toolGroupKey,
} from "./helpers";
import type { EventTimeline, StepRef, TimelineDraft, TimelineEntry, TimelineTool } from "./types";

const isPending = (e: TimelineEntry | undefined): boolean =>
  e?.kind === "user" && e.pending === true;

/** A streaming call's row as last built: rebuilt only when its draft, tool info or locale change. */
interface StreamingRowMemo {
  at: StepRef;
  info: ToolInfo | undefined;
  locale: "zh" | "en";
  tool: TimelineTool;
}

/**
 * By draft tool object: the reducer makes a new one only when the call changed, and it applies a
 * frame's deltas at once, so a call's input is parsed at most once per animation frame (spec D5),
 * and not at all while it does not grow.
 */
const streamingRows = new WeakMap<DraftTool, StreamingRowMemo>();

/**
 * By call key: the base a streaming `Write` was diffed against, so the logged call keeps diffing
 * its complete input against it until the result (spec D8, ruling R13) once the draft (which held
 * the base) is gone. Bounded (oldest first out); client state of this page only.
 */
const lastBases = new Map<string, DraftBase>();
const LAST_BASES_MAX = 64;

/** Keeps a streaming `Write`'s base for its logged row: only an exact or a confirmed one. */
function rememberBase(key: string, base: DraftBase): void {
  if (lastBases.get(key) === base) return;
  lastBases.delete(key);
  lastBases.set(key, base);
  if (lastBases.size > LAST_BASES_MAX) lastBases.delete(lastBases.keys().next().value as string);
}

/** Returns the cached base remembered for a streaming `Write` call key, if any. */
export function getLastBase(key: string): DraftBase | undefined {
  return lastBases.get(key);
}

/** A streamed call's row (spec §6.4), keyed like the logged call that replaces it (D8). */
function streamingTool(
  at: StepRef,
  t: DraftTool,
  info: ReadonlyMap<string, ToolInfo>,
  locale: "zh" | "en",
): TimelineTool {
  const ti = knownTool(info.get(t.name));
  const memo = streamingRows.get(t);
  if (
    memo &&
    memo.at.runId === at.runId &&
    memo.at.step === at.step &&
    memo.info === ti &&
    memo.locale === locale
  )
    return memo.tool;
  const parsed = parsePartialJson(t.input);
  const input = parsed.value ?? {};
  const view = streamingView(t, parsed, ti?.inputView ?? null);
  const question = t.name === QUESTION_TOOL;
  const kind: ToolRowData["kind"] = question ? "question" : (ti?.kind ?? "tool");
  // the row shows a description instead of the key argument only for a command kind
  let keyArg = kind !== "command" ? view.description : undefined;
  keyArg ??= view.keyArg;
  if (keyArg === undefined) {
    keyArg = question ? questionPreview(input, ti) : keyArgOf(t.name, input, ti, true);
  }
  const label = ti ? toolLabel(ti, locale) : toolLabelOfKey(t.name);
  const row: ToolRowData = {
    id: callKey(at.runId, t.id),
    kind,
    name: label.name,
    status: "streaming",
    progress: view.progress,
    ...(label.tool !== undefined ? { tool: label.tool } : {}),
    ...(label.tooltip !== undefined ? { tooltip: label.tooltip } : {}),
    ...(keyArg !== undefined && keyArg !== "" ? { keyArg } : {}),
    // the key argument is the view's guessed path (a guessed base without a verdict yet)
    ...(view.keyArgGuess === true && keyArg === view.keyArg ? { keyArgGuess: true } : {}),
    ...(view.description !== undefined ? { description: view.description } : {}),
    ...(view.added !== undefined ? { added: view.added } : {}),
    ...(view.removed !== undefined ? { removed: view.removed } : {}),
    // a question row has no detail until it is answered (§6.16.9): its card is the question
    ...(view.detail !== undefined && !question ? { detail: view.detail } : {}),
  };
  // the step too: a process block draws a step's calls as one rail step, as it will once logged
  const tool: TimelineTool = {
    ...callPreview(ti, input, row),
    row,
    callId: t.id,
    toolKey: t.name,
    input,
    outputId: null,
    step: at,
  };
  streamingRows.set(t, { at, info: ti, locale, tool });
  if (isSettledBase(t.base)) rememberBase(row.id, t.base);
  return tool;
}

/** The entries the final pass of `buildEventTimeline` places after a group, by call. */
const GROUP_EXTRAS = new Set<TimelineEntry["kind"]>([
  "card",
  "network-facts",
  "device-code",
  "handoff",
  "reveal",
]);

/** An extra the run does not wait for: it ends its group's process block (spec §4). */
const endsGroup = (e: TimelineEntry) =>
  e.kind === "handoff" || e.kind === "reveal" || (e.kind === "card" && e.placement === "output");

/**
 * The index of the tools group a prose-less step's calls join once logged, or -1: the last entry,
 * or the last group followed only by its process or pinned cards, network facts or device codes.
 * A files entry, an output card, a handoff, a reveal or an extra with no group of its call ends
 * the group (the logged calls start a new one, `openGroup`), so the joined rows land in the
 * process block's rail step of the logged calls (same group key, same step).
 */
function joinedGroupAt(out: readonly TimelineEntry[]): number {
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i] as TimelineEntry;
    if (e.kind === "tools") {
      const calls = new Set(e.rows.map((r) => r.callId));
      for (let j = i + 1; j < out.length; j++) {
        const x = out[j] as TimelineEntry;
        if (!("callId" in x) || !calls.has(x.callId) || endsGroup(x)) return -1;
      }
      return i;
    }
    if (!GROUP_EXTRAS.has(e.kind)) return -1;
  }
  return -1;
}

/**
 * The streaming drafts after the log's entries, before the pending interjections (spec D4: a
 * message the streaming step never saw stands below it). Cheap: the page memoizes
 * `buildEventTimeline` over the events and adds the drafts on each delta frame, so a token does
 * not rebuild the timeline (final review I3); the log's entry objects stay the same.
 *
 * A draft's streamed tool calls (streaming tool input spec §6.2) are `streaming` rows after its
 * prose, grouped as the logged calls will be: one group, joining the log's last group when the
 * draft wrote no prose, under the key the logged group gets, and each row with its call's id, so
 * the logged step replaces them in place (D8). A streamed call the logged message lacks goes with
 * the draft.
 */
export function withDrafts(base: EventTimeline, drafts: readonly TimelineDraft[]): TimelineEntry[] {
  // the pending interjections are the log's last entries (buildEventTimeline puts them there)
  let tail = base.entries.length;
  while (tail > 0 && isPending(base.entries[tail - 1])) tail--;
  const out = base.entries.slice(0, tail);
  let added = false;
  for (const d of drafts) {
    if (d.text === "" && d.thinking === "" && d.tools.length === 0) continue;
    added = true;
    const calling = d.tools.length > 0;
    if (d.thinking !== "") {
      out.push({
        kind: "thinking",
        key: `d${d.runId}:${d.step}:thinking`,
        text: d.thinking,
        seconds: null,
        live: d.text === "" && !calling,
        model: base.modelOf(d.runId, d.step),
        step: { runId: d.runId, step: d.step },
      });
    }
    if (d.text !== "") {
      // the text is written once the model starts a call, and is then narration
      out.push({
        kind: "prose",
        key: `d${d.runId}:${d.step}`,
        text: d.text,
        streaming: !calling,
        narration: calling,
        step: { runId: d.runId, step: d.step },
      });
    }
    if (!calling) continue;
    const step: StepRef = { runId: d.runId, step: d.step };
    const rows = d.tools.map((t) => streamingTool(step, t, base.info, base.locale));
    const at = joinedGroupAt(out);
    const group = at >= 0 ? out[at] : undefined;
    if (group?.kind === "tools") out[at] = { ...group, rows: [...group.rows, ...rows] };
    else out.push({ kind: "tools", key: toolGroupKey(rows[0]?.row.id ?? ""), rows, step });
  }
  if (!added) return base.entries;
  for (let i = tail; i < base.entries.length; i++) out.push(base.entries[i] as TimelineEntry);
  return out;
}

/**
 * The tool keys the drafts' streamed calls name, sorted (the page asks for their tool info with the
 * log's).
 */
export function streamedToolKeys(drafts: readonly TimelineDraft[]): string[] {
  const keys = new Set<string>();
  for (const d of drafts) for (const t of d.tools) if (t.name !== "") keys.add(t.name);
  return [...keys].sort();
}
