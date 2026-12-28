import type { ContentBlock, ModelUsage, StopReason } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { AppendEvent, EventLog } from "../../conversations/event-log.js";
import {
  type AbsorbableEvent,
  type ConversationEvent,
  isAbsorbable,
} from "../../conversations/events.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ACTIVE_EVAL_STATUSES, addUsage, TOO_MANY_ERRORS } from "../budget.js";
import { type CaseSnapshot, type SnapshotEvent, toEvents } from "../snapshot.js";
import type { RunBaseline, StopDetail } from "./types.js";

const READ_PAGE = 1000;

const ZERO: ModelUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

type Ev = { seq: number; type: string; runId: string | null; payload: unknown };

/** Reason the run is no longer active or has lost its claim; null if it may continue. */
export async function stopReason(
  db: KernelSchemaDb,
  evalRunId: string,
  stillClaimed: (() => Promise<boolean>) | undefined,
): Promise<StopDetail | null> {
  const r = await db
    .selectFrom("eval_runs as r")
    .innerJoin("eval_sets as s", "s.id", "r.set_id")
    .innerJoin("agents as a", "a.id", "s.agent_id")
    .innerJoin("orgs as o", "o.id", "r.org_id")
    .select([
      "r.status",
      "r.error",
      sql<boolean>`a.deleted_at IS NOT NULL OR o.deleted_at IS NOT NULL`.as("gone"),
    ])
    .where("r.id", "=", evalRunId)
    .executeTakeFirst();
  // Run row missing, or org / agent deleted (deletion cancels active runs explicitly; fallback here)
  if (!r || r.gone) return "cancelled";
  if (r.status === "capped") return "capped";
  if (r.status === "cancelled") return "cancelled";
  if (r.status === "failed") {
    return (r.error as { code?: string } | null)?.code === TOO_MANY_ERRORS.code
      ? "too_many_errors"
      : "cancelled";
  }
  if (!(ACTIVE_EVAL_STATUSES as readonly string[]).includes(r.status)) return "cancelled";
  if (stillClaimed && !(await stillClaimed())) return "claim_lost";
  return null;
}

/** Tool call sequence, final content, stop reason, usage, and step count for one run (shared by baseline and candidate). */
export function summarize(events: readonly Ev[], runId: string): RunBaseline {
  const toolCalls: { name: string; input: unknown }[] = [];
  let usage = ZERO;
  let last: { content: ContentBlock[]; stopReason: string } | null = null;
  const steps = new Set<number>();
  for (const e of events) {
    if (e.runId !== runId) continue;
    if (e.type === "assistant_message") {
      const p = e.payload as { step: number; content: ContentBlock[]; stopReason: string };
      steps.add(p.step);
      for (const b of p.content) {
        if (b.type !== "tool_call") continue;
        toolCalls.push({ name: b.name, input: b.input });
      }
      last = { content: p.content, stopReason: p.stopReason };
    } else if (e.type === "usage") {
      const u = e.payload as Partial<ModelUsage>;
      usage = addUsage(usage, {
        inputTokens: u.inputTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        cacheReadTokens: u.cacheReadTokens ?? 0,
        cacheWriteTokens: u.cacheWriteTokens ?? 0,
      });
    }
  }
  return {
    toolCalls,
    finalContent: last?.content ?? [],
    stopReason:
      last === null || last.stopReason === "aborted" ? null : (last.stopReason as StopReason),
    usage,
    steps: steps.size,
  };
}

/** Summary of the original run from its snapshot, used as the full-run replay baseline. */
export function runBaseline(s: CaseSnapshot): RunBaseline {
  return summarize(s.events, s.runId);
}

/**
 * Where each step of the original run had taken in absorbable events (its first attempt's
 * `absorbedUpToSeq`).
 */
function absorbedByStep(s: CaseSnapshot): Map<number, number> {
  const out = new Map<number, number>();
  for (const e of toEvents(s)) {
    if (e.runId !== s.runId || e.type !== "model_call") continue;
    if (out.has(e.payload.step)) continue;
    out.set(e.payload.step, e.payload.request.absorbedUpToSeq);
  }
  return out;
}

/**
 * The replayed run's boundary (`trigger_seq`): a wake run's recorded one (`run_started.triggerSeq`,
 * background Bash spec §3, agent map spec §5.3); otherwise the newest message after `consumed`, else the newest finish
 * after it that could have woken the run (not reported, no `stoppedBy`), else the last
 * message (old logs, as before).
 */
export function replayTrigger(started: unknown, seeds: SnapshotEvent[], consumed: number): number {
  const recorded = started as { trigger?: string; triggerSeq?: number };
  if (
    (recorded.trigger === "background_task" || recorded.trigger === "subagent") &&
    recorded.triggerSeq !== undefined
  ) {
    return recorded.triggerSeq;
  }
  const lastMessage = seeds.findLast((e) => e.type === "user_message")?.seq;
  if (lastMessage !== undefined && lastMessage > consumed) return lastMessage;
  const wake = seeds.findLast((e) => {
    if (e.type !== "background_task_finished" || e.seq <= consumed) return false;
    const p = e.payload as { reported: boolean; stoppedBy?: string };
    return !p.reported && p.stoppedBy === undefined;
  })?.seq;
  return wake ?? lastMessage ?? 0;
}

export async function readAll(
  eventLog: EventLog,
  conversationId: string,
): Promise<ConversationEvent[]> {
  const out: ConversationEvent[] = [];
  let after = 0;
  for (;;) {
    const page = await eventLog.readAfter(conversationId, after, READ_PAGE);
    out.push(...page);
    const last = page.at(-1);
    if (page.length < READ_PAGE || !last) return out;
    after = last.seq;
  }
}

/**
 * Builds the `pendingAbsorbable` callback for a full-run replay, re-injecting recorded mid-run
 * absorbable events (`user_message`, `background_task_finished`, `subagent_delivery`) at the step
 * where the original run absorbed them.
 */
export function createPendingAbsorbable(
  s: CaseSnapshot,
  eventLog: EventLog,
  conversationId: string,
  runId: string,
  runStartedSeq: number,
): {
  pendingAbsorbable: (afterSeq: number) => Promise<AbsorbableEvent[]>;
  fedSeqs: () => IterableIterator<number>;
} {
  const absorbed = absorbedByStep(s);
  const stepsInOrder = [...absorbed.keys()].sort((a, b) => a - b);
  // Maximum absorbed position up to step k (inclusive); unbounded if the original run had no model calls
  const capAt = (k: number): number => {
    const first = stepsInOrder[0];
    if (first === undefined) return Number.POSITIVE_INFINITY;
    let cap = absorbed.get(first) as number;
    for (const step of stepsInOrder)
      if (step <= k) cap = Math.max(cap, absorbed.get(step) as number);
    return cap;
  };
  const interjections = s.events
    .filter(
      (e) =>
        (e.type === "user_message" ||
          e.type === "background_task_finished" ||
          e.type === "subagent_delivery") &&
        e.seq > runStartedSeq,
    )
    .flatMap((e) => {
      const step = stepsInOrder.find((k) => (absorbed.get(k) as number) >= e.seq);
      return step === undefined ? [] : [{ event: e, step }];
    });
  // Already appended interjections: original seq -> eval conversation seq
  const fed = new Map<number, number>();
  let prepared = 0;
  const pendingAbsorbable = async (afterSeq: number): Promise<AbsorbableEvent[]> => {
    prepared++;
    // Loop steps start at 1 (matching runtime); prepare is called once per step
    const k = prepared;
    for (const x of interjections) {
      if (x.step > k || fed.has(x.event.seq)) continue;
      const [w] = await eventLog.append(conversationId, [
        {
          type: x.event.type,
          idemKey: `replay_interjection:${runId}:${x.event.seq}`,
          payload: x.event.payload,
        } as AppendEvent,
      ]);
      if (w) fed.set(x.event.seq, w.seq);
    }
    const cap = capAt(k);
    const fedSet = new Set(fed.values());
    const out: AbsorbableEvent[] = [];
    for (const e of await readAll(eventLog, conversationId)) {
      if (!isAbsorbable(e) || e.seq <= afterSeq) continue;
      if (fedSet.has(e.seq) || (e.seq < runStartedSeq && e.seq <= cap)) out.push(e);
    }
    return out;
  };
  return { pendingAbsorbable, fedSeqs: () => fed.values() };
}
