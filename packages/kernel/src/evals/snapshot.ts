import type { ConversationSource, ToolSpec } from "@capybara-hq/plugin-sdk";
import { type AgentDefinition, normalizeStoredDefinition } from "../agents/definition.js";
import { agentIdOf } from "../conversations/conversation-agent.js";
import type {
  ConversationEvent,
  ConversationEventType,
  EventPayload,
} from "../conversations/events.js";
import type { ConversationKind, KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { childRunDefinition, type FollowUpNarrowing } from "../runtime/subagents/definition.js";
import { storedToolSpec } from "../tools/specs.js";

/**
 * 评测用例快照（C3）：复制截至某次运行终态的会话事件、这些事件引用的 agent 版本定义、请求用到的工具定义
 * （按 specHash）。回放只读快照，不改原对话的日志；媒体不复制字节，回放时按引用取原附件。
 */

/** 快照里的一条事件（`createdAt` 为 ISO 字符串，便于存成 JSON）。 */
export interface SnapshotEvent {
  seq: number;
  type: ConversationEventType;
  payload: unknown;
  runId: string | null;
  createdAt: string;
}

export interface CaseSnapshot {
  version: 1;
  orgId: string;
  conversationId: string;
  runId: string;
  agentId: string;
  agentVersion: number;
  /**
   * The original conversation's source (memory plugin spec §6.2): a full-run replay offers the
   * tools of this source. Cases taken before it was recorded have none (replayed as `web`, or as
   * `subagent` for a child case).
   */
  source?: ConversationSource;
  /** seq ≤ 该运行终态事件的 seq，按 seq 升序。 */
  events: SnapshotEvent[];
  /** 事件里各次运行（`run_started`）与本运行引用的 agent 版本 → 定义。 */
  definitions: Record<string, AgentDefinition>;
  /** 各次 `model_call` 的 `tools` / `catalog` 引用的工具定义：specHash → 定义（`tool_specs` 里没有的不在其中）。 */
  toolSpecs: Record<string, ToolSpec>;
  /**
   * A sub-agent's (child) case (phase C, spec §15.3): the effective definition and preamble of its
   * `subagent_started` (the event is in `events` too). Replay renders these; `definitions` is not
   * consulted for such a case.
   */
  subagent?: {
    definition: AgentDefinition;
    preamble: string;
    /**
     * Phase D: the forked skill a person invoked that this child ran (`subagent_started.template`;
     * case metadata only, never rendered).
     */
    invokedSkill?: { id: string; version: number; name: string };
  };
  /** A child case: the parent call that dispatched this run (for navigation only). */
  parent?: { conversationId: string; runId: string; callId: string };
}

/**
 * The follow-up narrowing of run `runId`: the one on the last sub-agent task message up to the
 * run's last event (its terminal event when it has one), if any. A task message logged after the
 * run (a later follow-up's, which a live snapshot may hold) never narrows this run's definition.
 * Without any event of the run, every event counts.
 */
export function runTaskNarrowing(
  events: readonly SnapshotEvent[],
  runId: string,
): FollowUpNarrowing | undefined {
  const end = events.findLast((e) => e.runId === runId)?.seq ?? Number.POSITIVE_INFINITY;
  const task = events.findLast(
    (e) =>
      e.seq <= end &&
      e.type === "user_message" &&
      (e.payload as { dispatch?: unknown }).dispatch !== undefined,
  );
  return (task?.payload as EventPayload<"user_message"> | undefined)?.dispatch?.narrowed;
}

const TERMINAL = new Set<ConversationEventType>(["run_finished", "run_failed", "run_aborted"]);

/** The page size when reading events. */
const PAGE = 1000;

type ModelCallEvent = Extract<ConversationEvent, { type: "model_call" }>;

type ConversationRow = { agent_id: string; kind: ConversationKind; source: ConversationSource };

/**
 * The conversation and the run's agent version; `conversation.not_found` when the conversation is
 * not in the org or the run is not the conversation's.
 */
async function conversationRun(
  db: KernelSchemaDb,
  orgId: string,
  conversationId: string,
  runId: string,
): Promise<{ conv: ConversationRow; agentVersion: number }> {
  const conv = await db
    .selectFrom("conversations")
    .select(["agent_id", "kind", "source"])
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  const run = conv
    ? await db
        .selectFrom("runs")
        .select("agent_version")
        .where("id", "=", runId)
        .where("conversation_id", "=", conversationId)
        .executeTakeFirst()
    : undefined;
  if (!conv || !run) {
    throw new ApiError("conversation.not_found", "Conversation or run not found");
  }
  // the run makes it an agent conversation (an external one has no runs)
  return { conv: { ...conv, agent_id: agentIdOf(conv) }, agentVersion: run.agent_version };
}

/**
 * The snapshot of `events`: the agent versions they reference (each `run_started` and the run's
 * own), the tool specs of every `model_call`'s `tools` / `catalog`, and a sub-agent's frozen
 * definition and parent call. Shared by {@link takeSnapshot} and {@link liveSnapshot}.
 */
async function snapshotOf(
  db: KernelSchemaDb,
  ids: { orgId: string; conversationId: string; runId: string },
  conv: ConversationRow,
  agentVersion: number,
  events: SnapshotEvent[],
): Promise<CaseSnapshot> {
  const { orgId, conversationId, runId } = ids;
  const versions = new Set<number>([agentVersion]);
  const hashes = new Set<string>();
  for (const e of events) {
    if (e.type === "run_started") {
      versions.add((e.payload as { agentVersion: number }).agentVersion);
    } else if (e.type === "model_call") {
      const req = (e.payload as ModelCallEvent["payload"]).request;
      for (const t of [...req.tools, ...(req.catalog ?? [])]) hashes.add(t.specHash);
    }
  }

  const definitions: Record<string, AgentDefinition> = {};
  const defRows = await db
    .selectFrom("agent_versions")
    .select(["version", "definition"])
    .where("agent_id", "=", conv.agent_id)
    .where("version", "in", [...versions])
    .orderBy("version")
    .execute();
  for (const r of defRows) {
    definitions[String(r.version)] = normalizeStoredDefinition(r.definition);
  }

  const toolSpecs: Record<string, ToolSpec> = {};
  if (hashes.size > 0) {
    const specRows = await db
      .selectFrom("tool_specs")
      .select(["spec_hash", "spec", "spec_text"])
      .where("spec_hash", "in", [...hashes].sort())
      .orderBy("spec_hash")
      .execute();
    // the JSON text as sent (key order kept), so the rebuilt request serializes like the original
    for (const r of specRows) toolSpecs[r.spec_hash] = storedToolSpec(r);
  }

  const started = events.find((e) => e.type === "subagent_started")?.payload as
    | EventPayload<"subagent_started">
    | undefined;
  const invokedSkill = started?.template.invokedSkill;
  const dispatch =
    conv.kind === "subagent"
      ? await db
          .selectFrom("subagent_dispatches")
          .select(["parent_conversation_id", "parent_run_id", "parent_call_id"])
          .where("child_run_id", "=", runId)
          .executeTakeFirst()
      : undefined;

  return {
    version: 1,
    orgId,
    conversationId,
    runId,
    agentId: conv.agent_id,
    agentVersion,
    source: conv.source,
    events,
    definitions,
    toolSpecs,
    ...(started !== undefined && {
      subagent: {
        // this run's definition: the frozen one with its follow-up's narrowing (final review
        // I1); the run's task message is the last one up to the run's last event
        definition: childRunDefinition(
          normalizeStoredDefinition(started.definition),
          runTaskNarrowing(events, runId),
        ),
        preamble: started.preamble,
        ...(invokedSkill !== undefined && { invokedSkill }),
      },
    }),
    ...(dispatch !== undefined && {
      parent: {
        conversationId: dispatch.parent_conversation_id,
        runId: dispatch.parent_run_id,
        callId: dispatch.parent_call_id,
      },
    }),
  };
}

/**
 * Takes a case snapshot of a run. The conversation not in the org, or the run not the
 * conversation's → `conversation.not_found`; the run without a terminal event yet →
 * `eval.run_not_finished` (409); over `maxBytes` bytes serialized → `eval.case_too_large` (413).
 * The caller passes `maxBytes` (`evals.maxCaseBytes`).
 */
export async function takeSnapshot(
  db: KernelSchemaDb,
  orgId: string,
  conversationId: string,
  runId: string,
  maxBytes: number,
): Promise<CaseSnapshot> {
  const { conv, agentVersion } = await conversationRun(db, orgId, conversationId, runId);

  // org-filter: conversationRun verified conversationId belongs to orgId above
  const end = await db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", conversationId)
    .where("run_id", "=", runId)
    .where("type", "in", [...TERMINAL])
    .orderBy("seq")
    .executeTakeFirst();
  if (!end) throw new ApiError("eval.run_not_finished", "The run has not finished yet");
  const endSeq = Number(end.seq);

  const tooLarge = () =>
    new ApiError(
      "eval.case_too_large",
      `The run's snapshot is larger than the ${maxBytes}-byte limit`,
    );
  const events: SnapshotEvent[] = [];
  /**
   * Serialized bytes of the events read so far (a lower bound of the snapshot's size): stop as
   * soon as it is over the limit, never reading a huge conversation into memory whole.
   */
  let bytes = 0;
  let after = 0;
  for (;;) {
    // org-filter: conversationRun verified conversationId belongs to orgId above
    const rows = await db
      .selectFrom("conversation_events")
      .select(["seq", "type", "run_id", "payload", "created_at"])
      .where("conversation_id", "=", conversationId)
      .where("seq", ">", String(after))
      .where("seq", "<=", String(endSeq))
      .orderBy("seq")
      .limit(PAGE)
      .execute();
    for (const r of rows) {
      const e: SnapshotEvent = {
        seq: Number(r.seq),
        type: r.type as ConversationEventType,
        payload: r.payload,
        runId: r.run_id,
        createdAt: new Date(r.created_at).toISOString(),
      };
      bytes += Buffer.byteLength(JSON.stringify(e));
      if (bytes > maxBytes) throw tooLarge();
      events.push(e);
    }
    const last = rows.at(-1);
    if (rows.length < PAGE || !last) break;
    after = Number(last.seq);
  }

  const snapshot = await snapshotOf(
    db,
    { orgId, conversationId, runId },
    conv,
    agentVersion,
    events,
  );
  if (Buffer.byteLength(JSON.stringify(snapshot)) > maxBytes) throw tooLarge();
  return snapshot;
}

/**
 * A snapshot of events the caller already holds, for a request built live rather than stored (the
 * in-context compaction summary, idle compaction spec §9.4): no terminal event is required and no
 * byte cap applies, since nothing is stored. `runId` is the run of the call the request rebuilds;
 * `conversation.not_found` as in {@link takeSnapshot}. `agentId` is the caller's check: a
 * conversation whose agent differs is not found either.
 */
export async function liveSnapshot(
  db: KernelSchemaDb,
  input: {
    orgId: string;
    conversationId: string;
    runId: string;
    agentId: string;
    events: readonly ConversationEvent[];
  },
): Promise<CaseSnapshot> {
  const { orgId, conversationId, runId } = input;
  const { conv, agentVersion } = await conversationRun(db, orgId, conversationId, runId);
  if (conv.agent_id !== input.agentId) {
    throw new ApiError("conversation.not_found", "Conversation or run not found");
  }
  const events = [...input.events]
    .sort((a, b) => a.seq - b.seq)
    .map(
      (e): SnapshotEvent => ({
        seq: e.seq,
        type: e.type,
        payload: e.payload,
        runId: e.runId,
        createdAt: new Date(e.createdAt).toISOString(),
      }),
    );
  return snapshotOf(db, { orgId, conversationId, runId }, conv, agentVersion, events);
}

/**
 * Reads a stored snapshot (`eval_cases.snapshot`): each version's definition goes through
 * `normalizeStoredDefinition` (missing turned-off lists read as empty). Other fields as they are.
 */
export function readSnapshot(raw: unknown): CaseSnapshot {
  const s = raw as CaseSnapshot;
  const definitions: Record<string, AgentDefinition> = {};
  for (const [v, d] of Object.entries(s.definitions ?? {})) {
    definitions[v] = normalizeStoredDefinition(d);
  }
  return {
    ...s,
    definitions,
    ...(s.subagent !== undefined && {
      subagent: { ...s.subagent, definition: normalizeStoredDefinition(s.subagent.definition) },
    }),
  };
}

/** 快照事件还原为日志事件（`createdAt` 转回 Date）。 */
export function toEvents(s: CaseSnapshot): ConversationEvent[] {
  return s.events.map(
    (e) =>
      ({
        conversationId: s.conversationId,
        seq: e.seq,
        type: e.type,
        payload: e.payload,
        runId: e.runId,
        createdAt: new Date(e.createdAt),
      }) as ConversationEvent,
  );
}

/**
 * 快照运行里可单步回放的模型调用：每步的最后一次尝试（含收尾调用），且该步有回复（`assistant_message`）；
 * 没有回复的步骤（尝试都失败）不在其中。按 seq 升序。
 */
export function replayableCalls(
  s: CaseSnapshot,
): { seq: number; step: number; assistantSeq: number }[] {
  const lastCall = new Map<number, number>();
  const replies = new Map<number, number[]>();
  for (const e of s.events) {
    if (e.runId !== s.runId) continue;
    if (e.type === "model_call") {
      lastCall.set((e.payload as { step: number }).step, e.seq);
    } else if (e.type === "assistant_message") {
      const step = (e.payload as { step: number }).step;
      replies.set(step, [...(replies.get(step) ?? []), e.seq]);
    }
  }
  const out: { seq: number; step: number; assistantSeq: number }[] = [];
  for (const [step, seq] of lastCall) {
    const reply = replies.get(step)?.find((r) => r > seq);
    if (reply !== undefined) out.push({ seq, step, assistantSeq: reply });
  }
  return out.sort((a, b) => a.seq - b.seq);
}
