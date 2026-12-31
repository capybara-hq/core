import type { ToolView } from "./conversations";
import { parseTaskList } from "./process-rail";
import { reportThreadOrder } from "./thread-order";
import type { DividerData, TimelineEntry, TimelineSubagent, TimelineTool } from "./timeline";

/**
 * Process blocks (conversation process blocks spec §1–§5): a pure pass after the timeline
 * ({@link groupProcess}) that folds a run's thinking, narration and tool calls into one `process`
 * entry per stretch of the run and routes the other entries by class ({@link classOf}), so the
 * thread reads in log order: block → blocking cards → what the run did not wait for → next block or
 * message.
 *
 * - A block opens at the first thinking, narration, tool group, process card, network fact or
 *   single synchronous sub-agent (a `subagents` entry with one row that is not in the background,
 *   spec §10.3). Its key is its first entry's step (`p<runId>:<step>`), the same for a streaming
 *   draft and the step once logged, so the block keeps its key while its first step lands.
 * - It closes at a user message, an answer (prose that is not narration), a system message
 *   (including sub-agent deliveries and background task notices), an `event` entry (files with
 *   generating image slots, an output card, a handoff, a reveal: what the run does not wait for),
 *   a sub-agent group of two or more rows or a background one, or the run's `run` entry. Fallback
 *   and compaction dividers inside an open block are `note` steps. Later steps open a new block.
 * - Every block of a run takes the run's end (`finished`, `stopped`, `failed`) from its `run` row;
 *   the run's last block also its working time. While the run goes, its latest block carries the
 *   run's working clock (`clock`, from the caller's `runStats`), so the head counts from the run's
 *   start; earlier blocks of the run carry none (they show no time).
 * - An undecided approval, question or connect, a device code and a sub-agent's wait stand outside,
 *   right after the block (the block is `waiting` while one is undecided); once decided an
 *   approval or question is a `decided` step at its place in the rail, a connect once its run
 *   ended (until then it still offers Connect), a device code once its login command ends, a sub-agent's wait once it ended (`ended`, set by the timeline).
 * - An `event` entry ends the block at its place (the block keeps its live or waiting state while
 *   the run goes on) and stands after the block's blocking cards; adjacent handoffs and reveals
 *   (no step between them) merge into one `pending` entry there. The next step opens a new block.
 * - A run that finishes (`ok`) with no answer after its last narration draws that narration again
 *   as its answer prose, right before its `run` row (it stays a narration step in the block too).
 * - `pinned` cards: the latest per (plugin, view) of a run, in first-seen order, sit on the run's
 *   latest block that wrote one (earlier versions are only their call's rail row); after a
 *   `failed` / `stopped` run they stand outside, right after that block. `process` cards stay as
 *   steps after their tools step.
 * - `taskLists`: the run's pinned cards whose `text` is a Markdown task list, up to the block's
 *   end, and the run's latest one; {@link sectionRail} sections the rail by them.
 */

type Entry<K extends TimelineEntry["kind"]> = Extract<TimelineEntry, { kind: K }>;

export type ProcessStep =
  | Entry<"thinking" | "tools" | "network-facts" | "card">
  | { kind: "narration"; key: string; text: string; streaming: boolean }
  | { kind: "subagent"; key: string; row: TimelineSubagent }
  | { kind: "note"; key: string; note: "fallback" | "compacted"; divider: DividerData }
  | { kind: "decided"; key: string; entry: Folded };

/** The blocking cards that fold into the rail once over (spec §4, #926). */
type Folded = Entry<"approval" | "question" | "connect" | "device-code" | "subagent-wait">;

export type ProcessEntry = {
  kind: "process";
  key: string;
  /** The run the block belongs to, when its entries name it (steps, tool rows, the run row). */
  runId: string | null;
  state: "running" | "waiting" | "finished" | "stopped" | "failed";
  steps: ProcessStep[];
  /** The run's pinned cards: the latest per (plugin, view), in first-seen order; empty if none. */
  pinned: Entry<"card">[];
  /** The run's working time on the run's last block once it ended (its `run` row), else null. */
  durationMs: number | null;
  /**
   * The going run's working clock on its latest block while that block is live (running or
   * waiting), else null: its working time since `run_started` (waits for a person left out) up to
   * `resumedAt`, when it last started working (null while it waits). The head's elapsed time.
   */
  clock: { workedMs: number; resumedAt: number | null } | null;
  /** Background tasks the block started that are still running. */
  backgroundRunning: number;
  /**
   * The run's task-list cards (pinned cards whose `text` is a Markdown task list) up to this
   * block's end, in log order, and the run's latest one: the rail's sections (#924).
   */
  taskLists: { cards: Entry<"card">[]; latest: Entry<"card"> | null };
  /**
   * The run is live and no step is (the model plans the next one): the rail ends in the planning
   * row (the capybara), set only on the run's latest block by {@link groupProcess}.
   */
  planning?: boolean;
};

export type PendingEntry = {
  kind: "pending";
  key: string;
  items: Entry<"handoff" | "reveal">[];
};

export type ThreadEntry =
  | Exclude<TimelineEntry, { kind: "thinking" | "tools" | "network-facts" | "handoff" | "reveal" }>
  | ProcessEntry
  | PendingEntry;

/**
 * How the thread places an entry (spec §4), decided by one property: does the run wait for it?
 * - `rail`: a step of the work (thinking, narration, tool calls, process cards, network facts, a
 *   synchronous sub-agent, fallback and compaction notes): inside the open block.
 * - `waits`: the run waits for a person (approval, question, connect, device code, sub-agent
 *   wait): right after its block, folding into the rail once decided. The run takes no step
 *   meanwhile, so log order holds.
 * - `event`: the run goes on without waiting (files, output cards, handoffs, reveals): it ends the
 *   block at its place, so a step logged after it is never drawn above it.
 * - `state`: a summary that is not time-ordered (pinned cards): pinned under the head, or after
 *   the block when the run stopped or failed.
 * - `message`: a thread message or notice (person, answer, system, run end, sub-agent group):
 *   ends the block and stands at its place.
 */
export type EntryClass = "rail" | "waits" | "event" | "state" | "message";

/** A card's class by its `placement`: a third-party card is time-ordered by default. */
export const CARD_CLASS: Record<Entry<"card">["placement"], EntryClass> = {
  output: "event",
  pinned: "state",
  process: "rail",
};

/**
 * The class of what each `tool_result.view` kind produces in the thread: `rail` when it only
 * shapes its call's row, `event` when it adds an entry the run does not wait for. The inventory
 * `check:web-ui` holds against the kernel's `ToolViewSchema` (`web-thread-classes`): a new view
 * kind needs its class here.
 */
export const TOOL_VIEW_CLASS: Record<ToolView["kind"], "rail" | "event"> = {
  command: "rail",
  edit: "rail",
  read: "rail",
  guard: "rail",
  not_loaded: "rail",
  launch_unconfirmed: "rail",
  reveal: "event",
  handoff: "event",
};

/** The class of a timeline entry (see {@link EntryClass}). */
export function classOf(e: TimelineEntry): EntryClass {
  switch (e.kind) {
    case "thinking":
    case "tools":
    case "network-facts":
      return "rail";
    case "prose":
      return e.narration ? "rail" : "message";
    case "subagents": {
      const only = e.rows.length === 1 ? e.rows[0] : undefined;
      return only !== undefined && only.row.background === false ? "rail" : "message";
    }
    case "divider":
      return e.divider === "fallback" || e.divider === "compacted" ? "rail" : "message";
    case "card":
      return CARD_CLASS[e.placement];
    case "approval":
    case "question":
    case "connect":
    case "device-code":
    case "subagent-wait":
      return "waits";
    case "files":
    case "handoff":
    case "reveal":
      return "event";
    case "background":
    case "delivery":
    case "run":
    case "user":
    case "task":
    case "skill-report":
    case "external-request":
    case "external-notice":
      return "message";
    default: {
      const never: never = e;
      return never;
    }
  }
}

/** The going run's working clock, as `runStats` reads it from the log. */
export type RunClockState = { runId: string | null; workedMs: number; resumedAt: number | null };

/** The cards that wait for a person: outside the block, right after it. */
type Blocking = Folded;

interface OpenBlock {
  block: ProcessEntry;
  blocking: Blocking[];
}

/** The run an entry names, or null. */
function runIdOf(e: TimelineEntry): string | null {
  if ((e.kind === "thinking" || e.kind === "prose" || e.kind === "tools") && e.step)
    return e.step.runId;
  if (e.kind === "subagents" && e.step) return e.step.runId;
  if (e.kind === "reveal") return e.runId;
  return null;
}

/** The step an entry came from, as a block key part (`<runId>:<step>`), or null. */
function stepKeyOf(e: TimelineEntry): string | null {
  const at =
    e.kind === "thinking" || e.kind === "prose" || e.kind === "tools" || e.kind === "subagents"
      ? e.step
      : undefined;
  return at === undefined ? null : `${at.runId}:${at.step}`;
}

/** The tool rows of a block's steps. */
const toolsOf = (b: ProcessEntry) => b.steps.flatMap((s) => (s.kind === "tools" ? s.rows : []));

/** Whether an approval, question or connect has been decided (a connect: its call went on). */
function decided(e: Entry<"approval" | "question" | "connect">, b: ProcessEntry | null): boolean {
  if (e.kind === "approval") return e.item.decided !== null;
  if (e.kind === "question") return e.item.answered !== null;
  const call = b === null ? undefined : toolsOf(b).find((t) => t.callId === e.item.callId);
  return call !== undefined && call.row.waiting !== "connect";
}

/**
 * Whether a blocking card folds into the rail as a `decided` step: an approval or question once
 * decided; a connect only once its run ended. A connect's call goes on without waiting for the
 * person (its result says the connector is not connected), so while the run goes on the card
 * still offers Connect and stays outside: folded into a block that closes at the answer, its
 * button would vanish under the person's hand.
 */
function folds(e: Folded, b: ProcessEntry | null): boolean {
  switch (e.kind) {
    case "connect":
      return e.item.closed;
    case "device-code": {
      if (e.taskId !== undefined) return e.taskEnded === true;
      // Foreground login runs in the call itself.
      const call = b === null ? undefined : toolsOf(b).find((t) => t.callId === e.callId);
      return call !== undefined && !isLive(call.row.status);
    }
    case "subagent-wait":
      return e.ended === true;
    default:
      return decided(e, b);
  }
}

/** Entries after a block that end its stretch: the planning row then needs a block of its own. */
const ENDS_TAIL: ReadonlySet<ThreadEntry["kind"]> = new Set([
  "user",
  "prose",
  "run",
  "task",
  "skill-report",
  "subagents",
  "background",
  "delivery",
  "files",
  "card",
  "pending",
  "external-request",
  "external-notice",
]);

const isLive = (status: TimelineTool["row"]["status"]) =>
  status === "running" || status === "pending" || status === "streaming";

/** Waiting for a person: an undecided card outside, a row waiting, a device code's call running. */
function waits(o: OpenBlock): boolean {
  const rows = toolsOf(o.block);
  for (const c of o.blocking) {
    if (c.kind === "approval" || c.kind === "question" || c.kind === "connect") {
      if (!decided(c, o.block)) return true;
    } else if (c.kind === "device-code" && c.taskId === undefined) {
      const call = rows.find((t) => t.callId === c.callId);
      if (call !== undefined && isLive(call.row.status)) return true;
    }
  }
  if (rows.some((t) => t.row.waiting !== undefined)) return true;
  return o.block.steps.some((s) => s.kind === "subagent" && s.row.row.status === "waiting");
}

type CloseMode = "ended" | "live" | "notice";

type GroupContext = {
  finishedTasks: Set<string>;
  out: ThreadEntry[];
  open: OpenBlock | null;
  unsettled: ProcessEntry[];
  unanswered: Entry<"prose"> | null;
  pinnedOf: Map<string, { block: ProcessEntry; cards: Map<string, Entry<"card">> }>;
  usedKeys: Set<string>;
  ownLists: Map<ProcessEntry, Entry<"card">[]>;
};

function noteRun(b: ProcessEntry, e: TimelineEntry): void {
  if (b.runId !== null) return;
  const runId = runIdOf(e);
  if (runId !== null) b.runId = runId;
}

function nextBlockKey(usedKeys: Set<string>, first: TimelineEntry): string {
  const base = `p${stepKeyOf(first) ?? first.key}`;
  let key = base;
  for (let n = 2; usedKeys.has(key); n++) key = `${base}:${n}`;
  usedKeys.add(key);
  return key;
}

function ensureOpenBlock(ctx: GroupContext, first: TimelineEntry): OpenBlock {
  if (ctx.open === null) {
    ctx.open = {
      block: {
        kind: "process",
        key: nextBlockKey(ctx.usedKeys, first),
        runId: null,
        state: "running",
        steps: [],
        pinned: [],
        durationMs: null,
        clock: null,
        backgroundRunning: 0,
        taskLists: { cards: [], latest: null },
      },
      blocking: [],
    };
  }
  noteRun(ctx.open.block, first);
  return ctx.open;
}

function addBlockStep(ctx: GroupContext, e: TimelineEntry, step: ProcessStep): void {
  ensureOpenBlock(ctx, e).block.steps.push(step);
}

function closedBlockState(how: CloseMode, o: OpenBlock): ProcessEntry["state"] {
  if (how !== "ended" && waits(o)) return "waiting";
  return how === "live" ? "running" : "finished";
}

function closeOpenBlock(ctx: GroupContext, how: CloseMode): void {
  const o = ctx.open;
  if (o === null) return;
  ctx.open = null;
  const b = o.block;
  b.state = closedBlockState(how, o);
  b.backgroundRunning = toolsOf(b).filter(
    (t) =>
      t.background?.taskId != null &&
      t.row.status === "done" &&
      !ctx.finishedTasks.has(t.background.taskId),
  ).length;
  ctx.out.push(b, ...o.blocking);
  ctx.unsettled.push(b);
}

function pushOutside(ctx: GroupContext, e: Blocking): void {
  if (ctx.open === null) ctx.out.push(e);
  else ctx.open.blocking.push(e);
}

function pushEventEntry(
  ctx: GroupContext,
  e: Entry<"files" | "card" | "handoff" | "reveal">,
): void {
  closeOpenBlock(ctx, "live");
  if (e.kind !== "handoff" && e.kind !== "reveal") {
    ctx.out.push(e);
    return;
  }
  const last = ctx.out.at(-1);
  if (last?.kind === "pending") last.items.push(e);
  else ctx.out.push({ kind: "pending", key: `pending:${e.key}`, items: [e] });
}

function pinCard(ctx: GroupContext, e: Entry<"card">): void {
  const b = ensureOpenBlock(ctx, e).block;
  if (parseTaskList(e.text) !== null) {
    const own = ctx.ownLists.get(b) ?? [];
    own.push(e);
    ctx.ownLists.set(b, own);
  }
  const runId = b.runId;
  if (runId === null) {
    const i = b.pinned.findIndex((c) => c.plugin === e.plugin && c.view === e.view);
    if (i < 0) b.pinned.push(e);
    else b.pinned[i] = e;
    return;
  }
  let p = ctx.pinnedOf.get(runId);
  if (p === undefined) {
    p = { block: b, cards: new Map() };
    ctx.pinnedOf.set(runId, p);
  }
  if (p.block !== b) {
    p.block.pinned = [];
    p.block = b;
  }
  // a Map keeps a key's first-seen position when its value is replaced
  p.cards.set(`${e.plugin}\u0000${e.view}`, e);
  b.pinned = [...p.cards.values()];
}

function foldRunEntry(ctx: GroupContext, e: Entry<"run">): void {
  if (ctx.open !== null) {
    ctx.open.block.runId ??= e.runId;
    closeOpenBlock(ctx, "ended");
  }
  // every block of the run takes its end; the last one also its working time
  const mine = ctx.unsettled.filter((b) => b.runId === null || b.runId === e.runId);
  ctx.unsettled = [];
  for (const b of mine) {
    b.runId ??= e.runId;
    b.state = e.status === "ok" ? "finished" : e.status;
  }
  const last = mine.at(-1);
  if (last !== undefined) last.durationMs = e.durationMs;
  // a finished run with no answer after its last narration: that narration is its answer
  const promoted = ctx.unanswered;
  ctx.unanswered = null;
  if (
    e.status === "ok" &&
    promoted !== null &&
    (promoted.step === undefined || e.runId === null || promoted.step.runId === e.runId)
  ) {
    ctx.out.push({ ...promoted, key: `${promoted.key}:answer`, narration: false });
  }
  ctx.out.push(e);
}

function foldProseEntry(ctx: GroupContext, e: Entry<"prose">): void {
  if (e.narration) {
    addBlockStep(ctx, e, { kind: "narration", key: e.key, text: e.text, streaming: e.streaming });
    if (e.text.trim() !== "") ctx.unanswered = e;
    return;
  }
  if (e.text.trim() !== "") ctx.unanswered = null;
  if (ctx.open !== null) noteRun(ctx.open.block, e);
  closeOpenBlock(ctx, e.streaming ? "live" : "ended");
  ctx.out.push(e);
}

function foldDividerEntry(ctx: GroupContext, e: Entry<"divider">): void {
  if (ctx.open !== null && (e.divider === "fallback" || e.divider === "compacted")) {
    const { kind: _kind, key: _key, ...divider } = e;
    addBlockStep(ctx, e, { kind: "note", key: e.key, note: e.divider, divider });
    return;
  }
  if (e.divider !== "fallback" && e.divider !== "compacted") closeOpenBlock(ctx, "ended");
  ctx.out.push(e);
}

function foldSubagentsEntry(ctx: GroupContext, e: Entry<"subagents">): void {
  const only = e.rows.length === 1 ? e.rows[0] : undefined;
  if (only !== undefined && only.row.background === false) {
    addBlockStep(ctx, e, { kind: "subagent", key: e.key, row: only });
    return;
  }
  closeOpenBlock(ctx, "ended");
  ctx.out.push(e);
}

function foldTimelineEntry(ctx: GroupContext, e: TimelineEntry): void {
  switch (e.kind) {
    case "thinking":
    case "tools":
    case "network-facts":
      addBlockStep(ctx, e, e);
      return;
    case "prose":
      foldProseEntry(ctx, e);
      return;
    case "subagents":
      foldSubagentsEntry(ctx, e);
      return;
    case "divider":
      foldDividerEntry(ctx, e);
      return;
    case "card":
      if (e.placement === "process") addBlockStep(ctx, e, e);
      else if (e.placement === "pinned") pinCard(ctx, e);
      else pushEventEntry(ctx, e);
      return;
    case "approval":
    case "question":
    case "connect":
    case "device-code":
    case "subagent-wait":
      if (ctx.open !== null && folds(e, ctx.open.block)) {
        addBlockStep(ctx, e, { kind: "decided", key: e.key, entry: e });
      } else {
        pushOutside(ctx, e);
      }
      return;
    case "handoff":
    case "reveal":
    case "files":
      pushEventEntry(ctx, e);
      return;
    case "background":
    case "delivery":
      closeOpenBlock(ctx, "notice");
      ctx.out.push(e);
      return;
    case "run":
      foldRunEntry(ctx, e);
      return;
    case "user":
      closeOpenBlock(ctx, e.pending === true ? "live" : "ended");
      ctx.out.push(e);
      return;
    case "task":
    case "skill-report":
    case "external-request":
    case "external-notice":
      closeOpenBlock(ctx, "ended");
      ctx.out.push(e);
      return;
    default: {
      const never: never = e;
      ctx.out.push(never);
    }
  }
}

function applyPlanningBlock(
  out: ThreadEntry[],
  entries: readonly TimelineEntry[],
  run: RunClockState | undefined,
): void {
  const at = out.findLastIndex((e) => e.kind === "process");
  const last = at < 0 ? undefined : (out[at] as ProcessEntry);
  const runId = run?.runId ?? null;
  const tail =
    last !== undefined &&
    last.state === "running" &&
    (runId === null || last.runId === null || last.runId === runId) &&
    out.slice(at + 1).every((e) => !ENDS_TAIL.has(e.kind));
  if (last !== undefined && tail) {
    last.planning = true;
    return;
  }
  let next = 0;
  for (const e of entries) {
    const step =
      e.kind === "thinking" || e.kind === "prose" || e.kind === "tools" || e.kind === "subagents"
        ? e.step
        : undefined;
    if (step !== undefined && step.runId === runId) next = Math.max(next, step.step + 1);
  }
  out.push({
    kind: "process",
    key: runId === null ? "pnext:planning" : `p${runId}:${next}`,
    runId,
    state: "running",
    steps: [],
    pinned: [],
    durationMs: null,
    clock: null,
    backgroundRunning: 0,
    taskLists: { cards: [], latest: null },
    planning: true,
  });
}

function attachRunClock(out: ThreadEntry[], run: RunClockState | undefined): void {
  if (run === undefined || run.runId === null) return;
  const last = out.findLast((e): e is ProcessEntry => e.kind === "process");
  if (
    last !== undefined &&
    (last.runId === run.runId || last.runId === null) &&
    (last.state === "running" || last.state === "waiting")
  ) {
    last.clock = { workedMs: run.workedMs, resumedAt: run.resumedAt };
  }
}

function propagateTaskLists(
  out: ThreadEntry[],
  ownLists: Map<ProcessEntry, Entry<"card">[]>,
): void {
  const runLists = new Map<string, Entry<"card">[]>();
  const blocksOut = out.filter((e): e is ProcessEntry => e.kind === "process");
  for (const b of blocksOut) {
    const own = ownLists.get(b) ?? [];
    const cards = b.runId === null ? own : [...(runLists.get(b.runId) ?? []), ...own];
    if (b.runId !== null) runLists.set(b.runId, cards);
    b.taskLists = { cards, latest: cards.at(-1) ?? null };
  }
  for (const b of blocksOut) {
    if (b.runId !== null) b.taskLists.latest = runLists.get(b.runId)?.at(-1) ?? null;
  }
}

function releaseStoppedPinned(out: ThreadEntry[]): ThreadEntry[] {
  const result: ThreadEntry[] = [];
  for (const e of out) {
    result.push(e);
    if (
      e.kind === "process" &&
      e.pinned.length > 0 &&
      (e.state === "stopped" || e.state === "failed")
    ) {
      result.push(...e.pinned);
      e.pinned = [];
    }
  }
  return result;
}

/**
 * Folds each stretch of a run into one `process` entry and orders the cards around it (spec §1–§5;
 * the rules are in this module's header). Pure: the timeline's entry objects are reused.
 */
export function groupProcess(
  entries: readonly TimelineEntry[],
  run?: RunClockState,
  planning?: boolean,
): ThreadEntry[] {
  const finishedTasks = new Set<string>();
  for (const e of entries) if (e.kind === "background") finishedTasks.add(e.taskId);

  const ctx: GroupContext = {
    finishedTasks,
    out: [],
    open: null,
    unsettled: [],
    unanswered: null,
    pinnedOf: new Map(),
    usedKeys: new Set(),
    ownLists: new Map(),
  };

  for (const e of entries) foldTimelineEntry(ctx, e);
  closeOpenBlock(ctx, "live");

  if (planning === true) applyPlanningBlock(ctx.out, entries, run);
  attachRunClock(ctx.out, run);
  propagateTaskLists(ctx.out, ctx.ownLists);

  const result = releaseStoppedPinned(ctx.out);
  reportThreadOrder(result);
  return result;
}

export {
  parseTaskList,
  type RailItem,
  type RailSection,
  railItems,
  sectionRail,
  type TaskListItem,
} from "./process-rail";
