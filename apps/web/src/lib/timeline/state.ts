import type { SubagentWaitKind, ToolRowData } from "@capybara-hq/design";
import type { ConversationEvent, ModelRef, ToolInfo } from "../conversations";
import { callKey, firstLine, generatingImage, stepKey, TERMINAL, toolGroupKey } from "./helpers";
import type { RunClock } from "./run-stats";
import type {
  FileRef,
  RetryMessage,
  RunData,
  RunTokens,
  StepRef,
  SubagentLive,
  TimelineEntry,
  TimelineSubagent,
  TimelineTool,
  Waiter,
} from "./types";

export interface CallState {
  tool: TimelineTool;
  runId: string | null;
  started: number | null;
  done: boolean;
  /** The entry that holds the call (its `tools` group key). */
  group: string;
}

export interface RunState {
  /** Its working time (waits for a person left out); null before its start. */
  clock: RunClock | null;
  model: ModelRef | null;
  tokens: RunTokens | null;
  /** `run_started.trigger`: `compact` is a manual compaction (its row names itself). */
  compact: boolean;
  /** `run_started.compactOrigin: "idle"`: a compact run the idle job started (quiet). */
  idle: boolean;
}

export interface SubagentRowState {
  sub: TimelineSubagent;
  childRunId: string;
  finished: boolean;
}

export interface ForkState {
  label: string;
  dispatched: boolean;
  reported: boolean;
}

export function pushGroupEntry<T>(map: Map<string, T[]>, groupKey: string, entry: T): void {
  const list = map.get(groupKey) ?? [];
  list.push(entry);
  map.set(groupKey, list);
}

/** Mutable folding state shared across event handlers during one `buildEventTimeline` pass. */
export class TimelineBuilderState {
  readonly out: TimelineEntry[] = [];
  readonly closedRuns = new Set<string>();
  readonly models = new Map<string, ModelRef>();
  readonly stepStarted = new Map<string, number>();
  readonly calls = new Map<string, CallState>();
  readonly approvals = new Map<string, number>();
  readonly questions = new Map<string, number>();
  /** Question id -> the key of the call that asked it (the question row). */
  readonly questionCalls = new Map<string, string>();
  /** Approval / question id -> the call it holds (its row waits for a person until decided). */
  readonly waitCalls = new Map<string, CallState>();
  /** Each run's starter (`run_started.triggerAccountId`): who answers its questions and connects. */
  readonly starters = new Map<string, string>();
  readonly modelDenials = new Map<string, { plugin: string; reason: string }>();
  /** Group key -> files delivered by its calls / cards of its calls. */
  readonly groupFiles = new Map<string, { callKey: string; file: FileRef }[]>();
  readonly groupCards = new Map<string, Extract<TimelineEntry, { kind: "card" }>[]>();
  /** Group key -> the network facts of its calls. */
  readonly groupFacts = new Map<string, Extract<TimelineEntry, { kind: "network-facts" }>[]>();
  readonly groupDeviceCodes = new Map<string, Extract<TimelineEntry, { kind: "device-code" }>[]>();
  /** Group key -> the handoffs and reveals of its calls, in log order. */
  readonly groupActions = new Map<
    string,
    Extract<TimelineEntry, { kind: "handoff" | "reveal" }>[]
  >();
  /** The last user message (Retry repeats it). */
  lastUser: RetryMessage | null = null;
  /** Plain user bubbles by seq, and the fork invocations (phase D: who waits for a sub-agent). */
  readonly plainUsers: Extract<TimelineEntry, { kind: "user" }>[] = [];
  readonly forks = new Map<number, ForkState>();
  /** The highest user seq a model call took in (`model_call.request.absorbedUpToSeq`). */
  absorbed = 0;
  /** The run going at this point of the log (started, not ended), or null. */
  current: string | null = null;
  /**
   * Interjections (spec D4) not placed yet, in seq order: a person's bubble logged while
   * {@link current} was going, held until a model call takes it in or its run ends.
   */
  readonly held: Extract<TimelineEntry, { kind: "user" }>[] = [];
  // A terminal event or fork dispatch can place messages before any request covers them.
  readonly interjections: Extract<TimelineEntry, { kind: "user" }>[] = [];
  nextUncovered = 0;
  /** What the log says so far of each run (its row's model, working time and tokens). */
  readonly runs = new Map<string, RunState>();
  /** Failed runs by the user seq they would retry. */
  readonly failedBySeq = new Map<number, number>();
  /** The model the person switched to (the `from` of a fallback). */
  switched: ModelRef | null = null;
  /** A fallback divider waiting for its run's `run_started` (its `to`). */
  readonly fallbacks = new Map<string, number>();
  /** `agent` calls by (runId, callId). */
  readonly agentCalls = new Map<string, { sub: TimelineSubagent; runId: string | null }>();
  /** `agent` calls whose tool result is in the log. */
  readonly agentResults = new Set<TimelineSubagent>();
  /** Background task id -> its description (from its launch, else its finish). */
  readonly taskDescriptions = new Map<string, string>();
  /**
   * Background task id -> the launch row whose start was not confirmed (`launch_unconfirmed`),
   * shown as reconciling until the task is confirmed running or ends.
   */
  readonly reconciling = new Map<string, CallState>();
  /** Root-level sub-agent id -> the latest wait of an agent below it (agent map spec §7). */
  readonly deepWaits = new Map<string, { id: string; kind: SubagentWaitKind }>();
  /** Root-level sub-agent id -> its waits (`subagent-wait` entries) in log order. */
  readonly subagentWaits = new Map<string, Extract<TimelineEntry, { kind: "subagent-wait" }>[]>();
  /** Child runs that handed back a report: the description their end entry is named by. */
  readonly reported = new Map<string, string>();
  /** Child run -> the entry of its latest report (a completion right after it merges into it). */
  readonly reportEntries = new Map<string, Extract<TimelineEntry, { kind: "delivery" }>>();
  /** Child runs (of `reported`) whose end entry is in `out`. */
  readonly endShown = new Set<string>();
  /** Sub-agent id -> its latest dispatch's row and child run. */
  readonly subagentRows = new Map<string, SubagentRowState>();

  readonly info: ReadonlyMap<string, ToolInfo>;
  readonly locale: "zh" | "en";
  readonly live: SubagentLive;

  constructor(
    events: readonly ConversationEvent[],
    info: ReadonlyMap<string, ToolInfo>,
    locale: "zh" | "en",
    live: SubagentLive,
  ) {
    this.info = info;
    this.locale = locale;
    this.live = live;
    for (const e of events) {
      if (TERMINAL.has(e.type) && e.runId !== null) this.closedRuns.add(e.runId);
    }
  }

  readonly modelOf = (runId: string | null, step: number): ModelRef | null =>
    runId === null
      ? null
      : (this.models.get(stepKey(runId, step)) ?? this.models.get(runId) ?? null);

  waitOn(
    runId: string | null,
    callId: string,
    what: NonNullable<ToolRowData["waiting"]>,
    id?: string,
    waiter?: Waiter,
  ): void {
    const c = this.calls.get(callKey(runId, callId));
    if (!c || c.done) return;
    c.tool.row.waiting = what;
    const who = waiter === undefined ? undefined : this.live.whoWaits?.(waiter);
    if (who === undefined) delete c.tool.row.waitingFor;
    else c.tool.row.waitingFor = who;
    if (id !== undefined) this.waitCalls.set(id, c);
  }

  waitEnded(id: string, ...what: NonNullable<ToolRowData["waiting"]>[]): void {
    const c = this.waitCalls.get(id);
    if (c && c.tool.row.waiting !== undefined && what.includes(c.tool.row.waiting)) {
      delete c.tool.row.waiting;
      delete c.tool.row.waitingFor;
    }
    this.waitCalls.delete(id);
  }

  starterOf(runId: string | null): Waiter | undefined {
    const id = runId === null ? undefined : this.starters.get(runId);
    return id === undefined ? undefined : { kind: "account", accountId: id };
  }

  /** Suppress another person's connection requests before deduplicating this viewer's cards. */
  connectionForViewer(runId: string | null): boolean {
    const starter = this.starterOf(runId);
    return starter === undefined || this.live.whoWaits?.(starter) === undefined;
  }

  /** Places the held interjections with a seq up to `upTo` (taken in there). */
  placeHeld(upTo: number): void {
    let n = 0;
    while (n < this.held.length && (this.held[n] as (typeof this.held)[number]).seq <= upTo) n++;
    if (n > 0) this.out.push(...this.held.splice(0, n));
  }

  /** Places every held interjection (its run ended without taking it in: it starts the next). */
  placeAllHeld(): void {
    this.placeHeld(Number.POSITIVE_INFINITY);
  }

  runOf(runId: string): RunState {
    let r = this.runs.get(runId);
    if (r === undefined) {
      r = { clock: null, model: null, tokens: null, compact: false, idle: false };
      this.runs.set(runId, r);
    }
    return r;
  }

  runData(
    e: ConversationEvent,
  ): Pick<RunData, "runId" | "model" | "compact" | "durationMs" | "tokens" | "at"> {
    const r = e.runId === null ? undefined : this.runs.get(e.runId);
    // the run's working time, as the Turns row counts it (waits for a person left out)
    r?.clock?.end(Date.parse(e.createdAt));
    return {
      runId: e.runId,
      model: r?.model ?? null,
      ...(r?.compact ? { compact: true } : {}),
      durationMs: r?.clock == null ? null : Math.max(0, r.clock.workedMs),
      tokens: r?.tokens ?? null,
      at: e.createdAt,
    };
  }

  /** Whether the event belongs to a manual compact run (`run_started.trigger: "compact"`). */
  isCompact(e: ConversationEvent): boolean {
    return e.runId !== null && this.runs.get(e.runId)?.compact === true;
  }

  /** Whether the event belongs to an idle compact run: only its summary draws anything. */
  isIdleCompact(e: ConversationEvent): boolean {
    return e.runId !== null && this.runs.get(e.runId)?.idle === true;
  }

  /**
   * Settles a reconciling launch row: a task that ran (confirmed running, or ended after running)
   * makes it a done start, one that never ran (given up, refused) a failed call with its result.
   */
  settleLaunch(taskId: string, ran: boolean): void {
    const c = this.reconciling.get(taskId);
    if (!c) return;
    this.reconciling.delete(taskId);
    const row = c.tool.row;
    delete row.notice;
    if (ran) return;
    row.status = "failed";
    const output = row.detail?.output ?? "";
    if (row.blockedBy === undefined) row.error = firstLine(output);
    row.detail = { ...row.detail, errorText: output };
  }

  /** A child that runs again after an end (a restart or a wake): its row is going again. */
  reopenSubagent(s: SubagentRowState, childRunId: string, at: number): void {
    s.childRunId = childRunId;
    s.finished = false;
    const row = s.sub.row;
    row.status = "running";
    row.toolCalls = 0;
    delete row.waiting;
    delete row.durationMs;
    delete row.finishedAt;
    delete row.tokens;
    if (!Number.isNaN(at)) row.startedAt = at;
  }

  openSubagents(step?: StepRef): Extract<TimelineEntry, { kind: "subagents" }> {
    const last = this.out.at(-1);
    if (last?.kind === "subagents") return last;
    const g: Extract<TimelineEntry, { kind: "subagents" }> = {
      kind: "subagents",
      key: `s${this.out.length}`,
      rows: [],
      ...(step !== undefined ? { step } : {}),
    };
    this.out.push(g);
    return g;
  }

  /**
   * Whether a group's calls produced an output the run does not wait for (files, an output card, a
   * handoff, a reveal): it ends the process block there (spec §4), so a later step's calls start a
   * group of their own after it instead of joining the rows drawn above it.
   */
  private hasGroupEvent(g: Extract<TimelineEntry, { kind: "tools" }>): boolean {
    return (
      this.groupFiles.has(g.key) ||
      this.groupActions.has(g.key) ||
      (this.groupCards.get(g.key)?.some((c) => c.placement === "output") ?? false) ||
      g.rows.some(generatingImage)
    );
  }

  /** The group a call joins; a new one is keyed by its first call, as its streaming form is (D8). */
  openGroup(firstCall: string, step?: StepRef): Extract<TimelineEntry, { kind: "tools" }> {
    const last = this.out.at(-1);
    if (last?.kind === "tools" && !this.hasGroupEvent(last)) return last;
    const g: Extract<TimelineEntry, { kind: "tools" }> = {
      kind: "tools",
      key: toolGroupKey(firstCall),
      rows: [],
      ...(step !== undefined ? { step } : {}),
    };
    this.out.push(g);
    return g;
  }
}
