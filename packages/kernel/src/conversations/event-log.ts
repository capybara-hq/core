import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { oweDelivery } from "../channels/deliver-job.js";
import { ApiError } from "../errors.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { recordRun } from "../infra/metrics/kernel-metrics.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import type { KernelLogger } from "../log.js";
import { recordSettledModelUsage, settledUsageBucket } from "../models/budget-counters.js";
import { readPriceSnapshots } from "../models/price-snapshot.js";
import { PushOwed, PushOwedModule } from "../push/push-owed.js";
import { currentExecutionClaim } from "../runtime/run-execution.js";
import { runPrincipalAccount } from "../runtime/run-principal.js";
import type { DeliveryScope, ScopeArtifact } from "./delivery-scope.js";
import { readStoredExternalTurn } from "./events/external.js";
import {
  type ConversationEvent,
  type ConversationEventBody,
  ConversationEventSchema,
  type ConversationEventType,
  type EventPayload,
} from "./events.js";
import { projectOutputReads } from "./output-reads.js";

/** 事件日志依赖的总线：内核 bus（命名空间 `kernel`）。 */
export interface EventBus {
  publish(topic: string, payload: unknown): Promise<void>;
}

/** 待追加的事件；`payload` 写入前按 `ConversationEventSchema` 校验。 */
export interface AppendEvent {
  type: ConversationEventType;
  runId?: string;
  /** For a run-less usage event, the persisted run whose trigger account incurred it. */
  usageAccountRunId?: string;
  /** 幂等键：同一会话内已有同键事件时返回已有事件，不分配新 seq。 */
  idemKey?: string;
  payload: unknown;
}

/**
 * The JSON stored for an event payload, with every NUL (U+0000) in a string or an object key
 * replaced by U+FFFD: PostgreSQL jsonb rejects `\u0000`, so a NUL from a tool result (a file read,
 * command output) used to fail the append and the run. No stored log can contain NUL, so replay
 * reads the same text the runtime wrote.
 */
export function payloadJson(payload: unknown): string {
  return JSON.stringify(payload, (_key, v: unknown) => {
    if (typeof v === "string") return v.includes("\0") ? v.replaceAll("\0", "\uFFFD") : v;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.some((k) => k.includes("\0"))) {
        return Object.fromEntries(
          keys.map((k) => [k.replaceAll("\0", "\uFFFD"), (v as Record<string, unknown>)[k]]),
        );
      }
    }
    return v;
  });
}

/** 新事件提交后发布到的总线主题。 */
export const conversationTopic = (conversationId: string): string => `conv.${conversationId}`;

/**
 * 会话频道上的总线消息：
 * - `events`：会话日志已推进到 `toSeq`（订阅方据此 `readAfter` 补读，消息本身不携带事件）；
 * - `delta`：运行的流式增量（文本 / 思考 / `step_reset`：丢弃该步此前推出的增量），只是草稿，
 *   最终内容以日志中的 assistant_message 为准。`offset` (text and thinking): the characters of
 *   that channel this attempt of the step streamed before the delta; a subscriber that joined midway
 *   tells by it whether it has the step's text from the start (the channel outbound only drafts
 *   complete text) and drops what a live draft already covers (spec 2026-11-07 §3.2). Streamed
 *   tool calls (streaming tool input spec §4, display only): `tool_start` (`callId`, `name`),
 *   `tool_input` (`callId`, `text`, `offset` counted per call), `tool_base` (`callId`, `text`,
 *   `sha256`: the file a streaming `Write` replaces; `guess` `{ path }` for a guessed candidate)
 *   and `tool_base_verdict` (`callId`, `confirmed`: the path closed on a guess, spec 2026-11-27
 *   §4.4);
 * - `ui`：插件经 `ctx.ui.invalidate` 告知这个会话的某个界面贡献变了（不进日志、不是模型可见内容），
 *   SSE 转发为 `event: ui`，网页据此重新取视图。
 * - `subagent_progress`: after each step of a sub-agent run, on the topic of **every ancestor**
 *   (sub-agents spec §14.2, agent map spec §8), `subagentId` the progressing agent: its step and
 *   tool call count so far, and its last tool's key. Not in any log; the SSE forwards it as
 *   `event: subagent_progress` (data without `kind`).
 * - `compaction_progress`: a compaction of a run is running (context compaction spec §4.6), on that
 *   run's own conversation's topic **only** (a child's compaction stays on the child's stream); the
 *   SSE forwards the flat data as `event: compaction`. Ephemeral, display-only, not in the log.
 * - `prompt_suggestion`: a completed run's prompt suggestion was stored (prompt suggestions spec
 *   §4, `PromptSuggestionStore`). Ephemeral, display-only, not in the log.
 * - `external_delta`: the partial text so far of an external conversation's message `messageId`
 *   (`ctx.conversations.streamExternalText`, local agents spec Part 2); the SSE forwards it as
 *   `event: external_draft`. A hint, never stored: the completed message arrives as an
 *   `external_message` event.
 */
export type ConversationBusMessage =
  | { kind: "events"; toSeq: number }
  | {
      kind: "delta";
      runId: string;
      step: number;
      delta:
        | "text"
        | "thinking"
        | "tool_start"
        | "tool_input"
        | "tool_base"
        | "tool_base_verdict"
        | "step_reset";
      text?: string;
      offset?: number;
      callId?: string;
      name?: string;
      sha256?: string;
      guess?: { path: string };
      confirmed?: boolean;
    }
  | { kind: "ui"; plugin: string; contribution: string; queries?: true }
  | { kind: "changed"; what: ConversationChange }
  | {
      kind: "subagent_progress";
      subagentId: string;
      step: number;
      toolCalls: number;
      lastToolKey?: string;
    }
  | {
      kind: "compaction_progress";
      runId: string;
      conversationId: string;
      agentId?: string;
      phase: "preparing" | "summarizing" | "writing";
      step: number;
      chunk?: number;
      chunks?: number;
      chars?: number;
      startedAt: number;
    }
  | {
      kind: "prompt_suggestion";
      conversationId: string;
      runId: string;
      afterSeq: number;
      text: string;
    }
  | { kind: "external_delta"; messageId: string; text: string };

/**
 * What changed about a conversation outside its event log (UI refresh B): the SSE stream sends it as
 * `event: changed` with `{ what }`, and the web refetches that part. Never model-visible.
 */
export const CONVERSATION_CHANGES = [
  "title",
  "queue",
  "selection",
  "files",
  "archived",
  "deleted",
  // the conversation's background tasks (or its sub-agents')
  "background",
  // the state an external conversation's target reported (`external_state`)
  "external_state",
] as const;
export type ConversationChange = (typeof CONVERSATION_CHANGES)[number];

const notFound = () => new ApiError("conversation.not_found", "Conversation not found");

interface EventRow {
  conversation_id: string;
  seq: string;
  type: string;
  run_id: string | null;
  payload: unknown;
  created_at: Date;
}

function toEvent(r: EventRow, withUsagePricing = false): ConversationEvent {
  let payload = r.payload;
  if (r.type === "external_turn") payload = readStoredExternalTurn(payload);
  if (r.type === "usage" && !withUsagePricing && payload && typeof payload === "object") {
    const { priceSnapshot: _priceSnapshot, ...usage } = payload as Record<string, unknown>;
    payload = usage;
  }
  return {
    conversationId: r.conversation_id,
    seq: Number(r.seq),
    type: r.type,
    runId: r.run_id,
    payload,
    createdAt: r.created_at,
  } as ConversationEvent;
}

const EVENT_COLUMNS = [
  "conversation_id",
  "seq",
  "type",
  "run_id",
  "payload",
  "created_at",
] as const;

/**
 * 会话事件日志：只追加，是 agent 运行的唯一事实来源。
 * seq 由 `conversations.last_seq` 在会话行锁内连续分配（多副本并发写同一会话时串行化）；
 * 幂等键的「先查后写」也在同一把行锁内完成。
 *
 * An append to a conversation with a channel target (`channel_deliveries`, read with the row lock)
 * owes the conversation's IM delivery in the append's transaction (transactional outbox spec
 * §8.1). Replies advance the owner's read projection in that transaction. A push trigger (approval, a
 * run's end, ...: `push/triggers.ts`) owes its push fanout in the same transaction (`PushOwed`).
 */
// org-filter: EventLog is keyed by conversation id; callers resolve the conversation in its org
@Injectable()
export class EventLog {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    // Optional: the Redis-free CLI (openKernelCli redis:false) has no bus; publishes are hints whose
    // loss is harmless (readers catch up by seq), so there they are skipped.
    @Optional() @Inject(KERNEL_BUS) private readonly bus: EventBus | undefined,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Owes the push fanout of a trigger event in the append's transaction. */
    @Inject(PushOwed) private readonly push: Pick<PushOwed, "oweIn">,
    @Inject(InvalidationHints) private readonly hints?: HintPublisher,
  ) {}

  /**
   * 追加事件，返回与输入一一对应的事件（幂等命中的为已有事件）。
   * 自开一个独立事务（`requires_new`，与调用方的事务无关），提交后发布 `conv.<id>`。
   * 要在调用方的事务里追加（与其他写入一起提交），用 {@link appendIn}。
   */
  async append(conversationId: string, events: AppendEvent[]): Promise<ConversationEvent[]> {
    const bodies = events.map((e) => this.validate(e));
    const { events: out, toSeq } = await this.appendOwn(conversationId, events, bodies);
    if (toSeq !== null) await this.notify(conversationId, toSeq);
    return out;
  }

  /**
   * {@link append} inside the caller's transaction (it must hold one: `mandatory`): the events
   * commit or roll back with the caller's writes, and the caller calls {@link notify} after the
   * commit with the highest seq it wrote.
   */
  @Transactional({ propagation: "mandatory" })
  async appendIn(conversationId: string, events: AppendEvent[]): Promise<ConversationEvent[]> {
    return (await this.appendInReport(conversationId, events)).events;
  }

  /**
   * {@link appendIn} that also says, per input, whether this call wrote the event (`fresh[i]`) or
   * returned an earlier one by its idempotency key (a retried message, reply-while-question spec
   * §8.1). Same transaction contract: the caller's, `mandatory`.
   */
  @Transactional({ propagation: "mandatory" })
  async appendInReport(
    conversationId: string,
    events: AppendEvent[],
  ): Promise<{ events: ConversationEvent[]; fresh: boolean[] }> {
    const bodies = events.map((e) => this.validate(e));
    const { events: out, fresh } = await this.write(conversationId, events, bodies);
    return { events: out, fresh };
  }

  // shared admission under a run fence (`RunExecution`): an append locks only the conversation row
  // and its own rows, so the runs of one org append in parallel (a tool step's are still admitted
  // exclusively)
  @Transactional({ propagation: "requires_new", admission: "shared" })
  private async appendOwn(
    conversationId: string,
    events: AppendEvent[],
    bodies: ConversationEventBody[],
  ): Promise<{ events: ConversationEvent[]; toSeq: number | null }> {
    const { events: out, toSeq } = await this.write(conversationId, events, bodies);
    return { events: out, toSeq };
  }

  /** 发布「日志已推进到 toSeq」；发布失败只记日志（事件已提交，订阅方可按 seq 补读）。 */
  async notify(conversationId: string, toSeq: number): Promise<void> {
    if (!this.bus) return;
    const msg: ConversationBusMessage = { kind: "events", toSeq };
    try {
      await this.bus.publish(conversationTopic(conversationId), msg);
    } catch (err) {
      this.log.warn("conversation event notify failed", { conversationId, toSeq, err });
    }
  }

  /**
   * Publishes a `changed` frame on the conversation topic (rename, generated title, selection, ...).
   * A failed publish only logs: the state is in PG and the next read sees it.
   */
  async publishChanged(conversationId: string, what: ConversationChange): Promise<void> {
    if (!this.bus) return;
    const msg: ConversationBusMessage = { kind: "changed", what };
    try {
      await this.bus.publish(conversationTopic(conversationId), msg);
    } catch (err) {
      this.log.warn("conversation change publish failed", { conversationId, what, err });
    }
  }

  /** 读 `afterSeq` 之后的事件，按 seq 升序，最多 `limit` 条。 */
  async readAfter(
    conversationId: string,
    afterSeq: number,
    limit = 500,
    options?: { includeUsagePricing?: boolean },
  ): Promise<ConversationEvent[]> {
    const rows = await this.db
      .selectFrom("conversation_events")
      .select(EVENT_COLUMNS)
      .where("conversation_id", "=", conversationId)
      .where("seq", ">", String(afterSeq))
      .orderBy("seq")
      .limit(limit)
      .execute();
    return rows.map((row) => toEvent(row, options?.includeUsagePricing));
  }

  /**
   * The page of the log that ends right before `beforeSeq` (`null`: the log's end), in ascending
   * seq: the last `limit` events before it, extended back so the first event is the log's first or
   * the first one after a run's end (`run_finished` / `run_failed` / `run_aborted`), at most
   * `extend` events further back (a longer run then starts mid-run). `turnsBefore`: how many runs
   * started (distinct `run_id` of `run_started`) before the page's first event. History paging
   * spec §2.
   */
  async readTurnPageBefore(
    conversationId: string,
    beforeSeq: number | null,
    limit: number,
    extend: number,
  ): Promise<{ events: ConversationEvent[]; turnsBefore: number }> {
    let q = this.db
      .selectFrom("conversation_events")
      .select(EVENT_COLUMNS)
      .where("conversation_id", "=", conversationId);
    if (beforeSeq !== null) q = q.where("seq", "<", String(beforeSeq));
    const rows = (await q.orderBy("seq", "desc").limit(limit).execute()).reverse();
    const first = rows[0] === undefined ? null : Number(rows[0].seq);
    if (first === null) return { events: [], turnsBefore: 0 };
    let start = first;
    if (first > 1) {
      // the latest run end at or before the event just above the page, within the extension
      const end = await this.db
        .selectFrom("conversation_events")
        .select((eb) => eb.fn.max("seq").as("seq"))
        .where("conversation_id", "=", conversationId)
        .where("seq", "<", String(first))
        .where("seq", ">=", String(Math.max(1, first - 1 - extend)))
        .where("type", "in", ["run_finished", "run_failed", "run_aborted"])
        .executeTakeFirst();
      // none within reach: the page starts at the log's start when that is in reach, else mid-run
      if (end?.seq != null) start = Number(end.seq) + 1;
      else if (first - 1 <= extend) start = 1;
    }
    const head =
      start < first
        ? await this.db
            .selectFrom("conversation_events")
            .select(EVENT_COLUMNS)
            .where("conversation_id", "=", conversationId)
            .where("seq", ">=", String(start))
            .where("seq", "<", String(first))
            .orderBy("seq")
            .execute()
        : [];
    const turns =
      start > 1
        ? await this.db
            .selectFrom("conversation_events")
            .select((eb) => eb.fn.count<string>("run_id").distinct().as("n"))
            .where("conversation_id", "=", conversationId)
            .where("type", "=", "run_started")
            .where("seq", "<", String(start))
            .executeTakeFirst()
        : undefined;
    return {
      events: [...head, ...rows].map((row) => toEvent(row)),
      turnsBefore: Number(turns?.n ?? 0),
    };
  }

  /**
   * 读 `afterSeq` 之后、属于 `runIds` 中某次运行的事件，按 seq 升序，最多 `limit` 条（轨迹按运行分页用）。
   * `runIds` 为空时返回空数组。走部分索引 `conversation_events_run_idx (conversation_id, run_id, seq)`（0027）：
   * 往前翻页读较早的运行时不扫更晚运行的事件。
   */
  async readRunsAfter(
    conversationId: string,
    runIds: readonly string[],
    afterSeq: number,
    limit = 500,
    options?: { includeUsagePricing?: boolean },
  ): Promise<ConversationEvent[]> {
    if (runIds.length === 0) return [];
    const rows = await this.db
      .selectFrom("conversation_events")
      .select(EVENT_COLUMNS)
      .where("conversation_id", "=", conversationId)
      .where("run_id", "in", [...runIds])
      .where("seq", ">", String(afterSeq))
      .orderBy("seq")
      .limit(limit)
      .execute();
    return rows.map((row) => toEvent(row, options?.includeUsagePricing));
  }

  /**
   * The delivery scope of `runId` in the conversation (truthful delivery spec §2 step 2): the run's
   * `run_started` seq `S` through the run index (0 when the run has none), then one range read of
   * the `user_message`, `question_answered` and `artifact_created` events from `S` on (a
   * `user_message` carries no run id, so the run index cannot find it). The boundary is the highest
   * seq of a `user_message` or of a `question_answered` answered / skipped, else `S`; the artifacts
   * are the `artifact_created` events after it.
   */
  async readDeliveryScope(conversationId: string, runId: string): Promise<DeliveryScope> {
    const start = await this.db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", conversationId)
      .where("run_id", "=", runId)
      .where("type", "=", "run_started")
      .orderBy("seq")
      .limit(1)
      .executeTakeFirst();
    const s = start === undefined ? 0 : Number(start.seq);
    const rows = await this.db
      .selectFrom("conversation_events")
      .select(["seq", "type", "payload"])
      .where("conversation_id", "=", conversationId)
      .where("seq", ">=", String(s))
      .where("type", "in", ["user_message", "question_answered", "artifact_created"])
      .orderBy("seq")
      .execute();
    let boundary = s;
    for (const r of rows) {
      const seq = Number(r.seq);
      if (r.type === "user_message") boundary = Math.max(boundary, seq);
      else if (r.type === "question_answered") {
        const outcome = (r.payload as { outcome?: unknown }).outcome;
        if (outcome === "answered" || outcome === "skipped") boundary = Math.max(boundary, seq);
      }
    }
    const artifacts: ScopeArtifact[] = [];
    for (const r of rows) {
      const seq = Number(r.seq);
      if (r.type !== "artifact_created" || seq <= boundary) continue;
      const p = r.payload as EventPayload<"artifact_created">;
      artifacts.push({
        seq,
        artifactId: p.artifactId,
        name: p.name,
        ...(p.sha256 !== undefined && { sha256: p.sha256 }),
        sourcePath: p.sourcePath,
      });
    }
    return { boundary, artifacts };
  }

  /** 按幂等键取事件；没有 → undefined。 */
  async findByIdem(
    conversationId: string,
    idemKey: string,
  ): Promise<ConversationEvent | undefined> {
    const r = await this.db
      .selectFrom("conversation_events")
      .select(EVENT_COLUMNS)
      .where("conversation_id", "=", conversationId)
      .where("idem_key", "=", idemKey)
      .executeTakeFirst();
    return r && toEvent(r);
  }

  /**
   * The conversation's latest event of `type` (by seq); undefined without one. `skills_catalog`
   * (0025), `device_paths` (0094) and `project_root` (0133) have partial indexes that answer it
   * directly; other types scan the conversation's events backwards on the (conversation_id, seq)
   * key, the whole conversation when it has none.
   */
  async latestOfType<T extends ConversationEventType>(
    conversationId: string,
    type: T,
  ): Promise<Extract<ConversationEvent, { type: T }> | undefined> {
    const r = await this.db
      .selectFrom("conversation_events")
      .select(EVENT_COLUMNS)
      .where("conversation_id", "=", conversationId)
      .where("type", "=", type)
      .orderBy("seq", "desc")
      .limit(1)
      .executeTakeFirst();
    return r && (toEvent(r) as Extract<ConversationEvent, { type: T }>);
  }

  /**
   * The paths of the conversation's newest recorded file states (`tool_result.view.file`), one per
   * path, newest first, at most `limit`: the candidates of a guessed `Write` base (spec 2026-11-27
   * §4.2). Each path's latest state is what {@link latestFileState} returns for it.
   */
  async recentFilePaths(conversationId: string, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom("conversation_events")
      .select([
        sql<string>`payload->'view'->'file'->>'path'`.as("path"),
        sql<number>`max(seq)`.as("last"),
      ])
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "tool_result")
      .where(sql<boolean>`payload->'view'->'file'->>'path' IS NOT NULL`)
      .groupBy(sql`payload->'view'->'file'->>'path'`)
      .orderBy("last", "desc")
      .limit(limit)
      .execute();
    return rows.map((r) => r.path);
  }

  /**
   * The file state (`tool_result.view.file`) the latest `Read` / `Write` / `Edit` result of this
   * conversation recorded for `path` (a normalized sandbox path); null when none did. One index
   * probe per call: the partial index `conversation_events_file_state_idx` of migration 0063
   * (conversation_id, view.file.path, seq DESC; tool_result rows only) answers it, also for a path
   * never read (the query's predicate must keep matching that index's expression).
   */
  async latestFileState(
    conversationId: string,
    path: string,
  ): Promise<{ size: number; sha256: string } | null> {
    const r = await this.db
      .selectFrom("conversation_events")
      .select(sql<{ size: number; sha256: string }>`payload->'view'->'file'`.as("file"))
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "tool_result")
      .where(sql<boolean>`payload->'view'->'file'->>'path' = ${path}`)
      .orderBy("seq", "desc")
      .limit(1)
      .executeTakeFirst();
    return r ? { size: r.file.size, sha256: r.file.sha256 } : null;
  }

  /**
   * Whether this conversation already shows a `device_code` for `code` (auto mode spec §6, P-D13):
   * the same code printed by a second call (a background task read twice, two commands printing
   * the same prompt) must not produce a second card. Per-code, so a new code from a new login
   * still shows.
   */
  async deviceCodeShown(conversationId: string, code: string): Promise<boolean> {
    const r = await this.db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", conversationId)
      .where("type", "=", "device_code")
      .where(sql<boolean>`payload->>'code' = ${code}`)
      .limit(1)
      .executeTakeFirst();
    return r !== undefined;
  }

  private validate(e: AppendEvent): ConversationEventBody {
    const r = ConversationEventSchema.safeParse({ type: e.type, payload: e.payload });
    if (!r.success) {
      throw new TypeError(
        `invalid conversation event ${JSON.stringify(e.type)}: ${r.error.message}`,
      );
    }
    return r.data;
  }

  /** The append itself, in the context's transaction (both callers open or join one). */
  private async write(
    conversationId: string,
    events: AppendEvent[],
    bodies: ConversationEventBody[],
  ): Promise<{ events: ConversationEvent[]; toSeq: number | null; fresh: boolean[] }> {
    const t = this.db;
    // 先锁会话行：之后的幂等查询与 seq 分配都在这把锁内，并发 append 依次执行。The same statement
    // reads whether the conversation has a channel target (its primary key), under the lock that
    // `ChannelJobs.bind` takes too
    const conv = await t
      .selectFrom("conversations")
      .select((eb) => [
        "id",
        "org_id",
        "account_id",
        "parent_conversation_id",
        "deleted_at",
        "kind",
        eb
          .exists(
            eb
              .selectFrom("channel_deliveries")
              .select("channel_deliveries.conversation_id")
              .whereRef("channel_deliveries.conversation_id", "=", "conversations.id"),
          )
          .as("im"),
      ])
      .where("id", "=", conversationId)
      .forUpdate()
      .executeTakeFirst();
    if (!conv) throw notFound();

    const keys = [...new Set(events.flatMap((e) => (e.idemKey === undefined ? [] : [e.idemKey])))];
    const existing = new Map<string, ConversationEvent>();
    if (keys.length > 0) {
      const rows = await t
        .selectFrom("conversation_events")
        .select([...EVENT_COLUMNS, "idem_key"])
        .where("conversation_id", "=", conversationId)
        .where("idem_key", "in", keys)
        .execute();
      for (const r of rows) if (r.idem_key !== null) existing.set(r.idem_key, toEvent(r));
    }

    // 每个输入：幂等命中 → 已有事件；同批内重复的幂等键 → 指向同批首个；否则为新事件。
    const plan: ({ kind: "old"; event: ConversationEvent } | { kind: "new"; index: number })[] = [];
    const fresh: number[] = [];
    const batchKeys = new Map<string, number>();
    events.forEach((e, i) => {
      const k = e.idemKey;
      const hit = k === undefined ? undefined : existing.get(k);
      const prior = k === undefined ? undefined : batchKeys.get(k);
      if (hit) {
        plan.push({ kind: "old", event: hit });
      } else if (prior !== undefined) {
        plan.push({ kind: "new", index: prior });
      } else {
        if (k !== undefined) batchKeys.set(k, fresh.length);
        plan.push({ kind: "new", index: fresh.length });
        fresh.push(i);
      }
    });
    // written by this call: the first input of each new event (a repeat in the batch points to it)
    const freshSet = new Set(fresh);
    const isFresh = events.map((_, i) => freshSet.has(i));
    if (fresh.length === 0) {
      return {
        events: plan.map((p) => (p as { kind: "old"; event: ConversationEvent }).event),
        toSeq: null,
        fresh: isFresh,
      };
    }

    const n = fresh.length;
    // updated_at orders the conversation lists; an idle compact run's events leave it (idle
    // compaction spec §6: quiet). Decided in this same statement (a primary key probe on runs,
    // only for a batch of one run's events), so the append costs no extra round trip
    const runIds = new Set(fresh.map((i) => events[i]?.runId));
    const [onlyRun] = runIds;
    const updatedAt =
      runIds.size === 1 && onlyRun !== undefined
        ? sql<Date>`CASE WHEN EXISTS (SELECT 1 FROM capybara.runs ir
            WHERE ir.id = ${onlyRun} AND ir.compact_origin = 'idle')
            THEN updated_at ELSE now() END`
        : sql<Date>`now()`;
    const { last_seq } = await t
      .updateTable("conversations")
      .set({ last_seq: sql`last_seq + ${n}`, updated_at: updatedAt })
      .where("id", "=", conversationId)
      .returning("last_seq")
      .executeTakeFirstOrThrow();
    const toSeq = Number(last_seq);
    const base = toSeq - n;
    const usageModels = fresh.flatMap((i) => {
      const body = bodies[i];
      return body?.type === "usage" ? [body.payload] : [];
    });
    const priceOf =
      usageModels.length > 0 ? await readPriceSnapshots(t.db, usageModels) : undefined;
    const inserted = await t
      .insertInto("conversation_events")
      .values(
        fresh.map((i, j) => {
          const e = events[i] as AppendEvent;
          const body = bodies[i] as ConversationEventBody;
          return {
            conversation_id: conversationId,
            org_id: conv.org_id,
            seq: base + j + 1,
            type: body.type,
            run_id: e.runId ?? null,
            idem_key: e.idemKey ?? null,
            payload: payloadJson(
              body.type === "usage"
                ? { ...body.payload, priceSnapshot: priceOf?.(body.payload) }
                : body.payload,
            ),
          };
        }),
      )
      .returning(EVENT_COLUMNS)
      .execute();
    for (const row of inserted) {
      if (row.type === "run_started") afterCommit(() => recordRun("started"));
    }
    // Only the inserted rows count. Replay seeds bypass the live append, and an event
    // referencing a run of another conversation cannot settle usage for this conversation.
    const actors = new Map<string, { accountId: string | null } | undefined>();
    const freshUsage = inserted.flatMap((row) => {
      if (row.type !== "usage") return [];
      const event = toEvent(row, true);
      if (event.type !== "usage") return [];
      const inputIndex = fresh[Number(row.seq) - base - 1];
      const sourceRunId =
        event.runId ??
        (inputIndex === undefined ? undefined : events[inputIndex]?.usageAccountRunId);
      return [{ event, sourceRunId }];
    });
    // All rows share the transaction timestamp and conversation shard. Resolve member keys
    // before taking locks so appends acquire buckets and member rows in a stable order.
    const settlements = [];
    const claim = currentExecutionClaim();
    for (const { event, sourceRunId } of freshUsage) {
      let accountId: string | null;
      if (sourceRunId === undefined) {
        accountId = conv.account_id;
      } else {
        // Device review can surface its usage on the root log while a child owns the run.
        const owningConversation =
          event.payload.purpose === "review" &&
          claim?.runId === sourceRunId &&
          claim.rootId === conversationId &&
          claim.orgId === conv.org_id
            ? claim.conversationId
            : conversationId;
        const principalKey = `${owningConversation}/${sourceRunId}`;
        if (!actors.has(principalKey)) {
          const run = await t
            .selectFrom("runs")
            .select(["id", "trigger_account_id", "budget_run_id", "compact_origin"])
            .where("id", "=", sourceRunId)
            .where("conversation_id", "=", owningConversation)
            .executeTakeFirst();
          actors.set(
            principalKey,
            run && {
              accountId:
                (await runPrincipalAccount(
                  t.db,
                  run,
                  owningConversation === conversationId ? conv.kind : "subagent",
                )) ?? null,
            },
          );
        }
        const actor = actors.get(principalKey);
        if (!actor) continue;
        accountId = actor.accountId;
      }
      settlements.push({
        orgId: conv.org_id,
        accountId,
        usageSourceId: conversationId,
        at: event.createdAt,
        usage: event.payload,
        snapshot: event.payload.priceSnapshot ?? null,
      });
    }
    settlements.sort(
      (a, b) =>
        settledUsageBucket(a.snapshot).localeCompare(settledUsageBucket(b.snapshot), "en") ||
        (a.accountId ?? "").localeCompare(b.accountId ?? "", "en"),
    );
    for (const entry of settlements) await recordSettledModelUsage(t.db, entry);
    if (conv.im) await oweDelivery(this.outbox, { conversationId, orgId: conv.org_id, seq: toSeq });
    const bySeq = new Map(inserted.map((r) => [Number(r.seq), toEvent(r)]));
    await projectOutputReads(t, this.hints, conv, bySeq.values());
    await this.push.oweIn(conversationId, conv.org_id, conv.kind, [...bySeq.values()]);
    return {
      events: plan.map((p) =>
        p.kind === "old" ? p.event : (bySeq.get(base + p.index + 1) as ConversationEvent),
      ),
      toSeq,
      fresh: isFresh,
    };
  }
}

/**
 * The one {@link EventLog} (infra dependencies and the push owed module, which needs only the
 * extension registry, so every domain can import it).
 */
@Module({
  imports: [PushOwedModule, InvalidationHintsModule],
  providers: [EventLog],
  exports: [EventLog],
})
export class EventLogModule {}
