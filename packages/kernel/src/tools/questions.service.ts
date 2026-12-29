import { randomUUID } from "node:crypto";
import {
  type FormAnswer,
  type InputForm,
  type ServiceBlockedHost,
  validateAnswer,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { EventLog } from "../conversations/event-log.js";
import type { ReviewRecord } from "../conversations/events.js";
import type { QuestionsTable } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { loadPeople, type PersonRef } from "../identity/account-avatar.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { RunResume } from "../runtime/run-jobs.js";
import {
  TOOL_WATCH_JOB,
  TOOL_WATCH_QUEUE,
  TOOL_WATCH_TIMINGS,
  type ToolWatchFacts,
  type ToolWatchJobData,
  type ToolWatchTimings,
  toolWatchJobId,
  toolWatchTimings,
} from "./tool-watch-queue.js";
import { WatchedWaitsLock } from "./watched-waits-lock.js";

export type QuestionStatus = "pending" | "answered" | "skipped" | "expired" | "cancelled" | "woken";

/**
 * `questions.spec` 的内容：表单、插件 state（续跑时原样带回 `ctx.resume.state`），
 * 以及写取消结果时要用的工具 key 与步号。
 */
interface QuestionSpec {
  form: InputForm;
  state: unknown;
  toolKey: string;
  step: number;
  carried?: QuestionCarried;
  /** A watched wait (`InputRequired.watch`): the tool's watcher may settle it as `woken`. */
  watch?: true;
}

/**
 * What the round that asked collected for the call's result and is not the tool's own state: a
 * device service launch's review record and the hosts a device service reported refused
 * (`ctx.deviceAccess`, the call scope). A later round (the resume, which starts nothing) writes
 * the result with them, so they are not lost with the round that asked.
 */
export interface QuestionCarried {
  review?: ReviewRecord;
  blocked?: { deviceId: string | null; hosts: ServiceBlockedHost[]; url: string | null };
}

/** 一条输入请求（`AskUserQuestion`、插件工具的 `input_required`、MCP elicitation 共用）。 */
export interface QuestionRecord {
  id: string;
  orgId: string;
  conversationId: string;
  runId: string;
  callId: string;
  /** Tools use rounds 1..3. Round zero belongs exclusively to the run loop. */
  attempt: number;
  toolKey: string;
  step: number;
  form: InputForm;
  state: unknown;
  /** {@link QuestionCarried}, when the round that asked collected any. */
  carried?: QuestionCarried;
  /** A watched wait (`InputRequired.watch`): the tool's watcher may settle it as `woken`. */
  watch?: true;
  status: QuestionStatus;
  answer: FormAnswer | null;
  answeredBy: string | null;
  answeredAt: string | null;
  expiresAt: string;
  createdAt: string;
}

/** 新建输入请求（tools 节点在处理函数返回 `input_required` 时调用）。 */
export interface QuestionAskInput {
  orgId: string;
  conversationId: string;
  runId: string;
  step: number;
  callId: string;
  attempt: number;
  toolKey: string;
  form: InputForm;
  state: unknown;
  carried?: QuestionCarried;
  /** A checked `InputRequired.open` of a plugin tool: written to `question_asked` only. */
  open?: { plugin: string; contribution: string; item?: string };
  /**
   * A watched wait (`InputRequired.watch`, checked by the pipeline): expires after `deadlineMs`
   * bounded by `tools.approvalTimeoutHours`, and owes the first `tool-watch` poll. Counted
   * against `tools.maxWatchedWaitsPerAccount` for the run's trigger account (`accountId`).
   */
  watch?: { deadlineMs: number; accountId: string; facts: ToolWatchFacts };
}

/** A watched ask over `tools.maxWatchedWaitsPerAccount` (the pipeline turns it into model text). */
export class TooManyWatchedWaitsError extends Error {
  constructor() {
    super("too many watched waits for this account");
    this.name = "TooManyWatchedWaitsError";
  }
}

const notFound = () => new ApiError("question.not_found", "Question not found");
const notInitiator = () =>
  new ApiError("forbidden", "Only the user who started the run can answer this question");

/**
 * The web's view of an input request: without the plugin's state (the tool's own resume data)
 * and without what the round carried for the call's result ({@link QuestionCarried}).
 */
export type QuestionView = Omit<QuestionRecord, "state" | "carried"> & {
  /** Who answered (next to `answeredBy`); null while open or when the account is gone. */
  answeredByPerson: PersonRef | null;
};
const iso = (v: Date | string): string => new Date(v).toISOString();

function toRecord(r: Selectable<QuestionsTable>): QuestionRecord {
  const spec = r.spec as QuestionSpec;
  return {
    id: r.id,
    orgId: r.org_id,
    conversationId: r.conversation_id,
    runId: r.run_id,
    callId: r.call_id,
    attempt: r.attempt,
    toolKey: spec.toolKey,
    step: spec.step,
    form: spec.form,
    state: spec.state ?? null,
    ...(spec.carried !== undefined && { carried: spec.carried }),
    ...(spec.watch === true && { watch: true as const }),
    status: r.status,
    answer: (r.answer ?? null) as FormAnswer | null,
    answeredBy: r.answered_by,
    answeredAt: r.answered_at === null ? null : iso(r.answered_at),
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
  };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * 输入请求：新建（tools 节点）、回答（只有对话发起人）、超时与取消（等待机制）。
 * 状态全部在 PG：回答 / 超时 / 取消都在事务里 `SELECT … FOR UPDATE` 该行，多副本并发时恰好一个生效，
 * 只有生效的那次写 `question_answered`。HTTP 接口见 questions.controller.ts。
 *
 * An answer resumes its waiting run in the answer's transaction (`RunResume.resumeIn`, after the
 * question row: lock order conversation, question, then run; transactional outbox spec §6). It is
 * announced after the commit as the domain event `question.answered` (exactly once; no kernel
 * subscriber: the IM card update is owed by the `question_answered` append, transactional outbox
 * spec §8.1). Events are appended in the context's transaction (`EventLog.appendIn`).
 */
@Injectable()
export class QuestionsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "appendIn" | "notify">,
    @Inject(KernelEvents) private readonly events: Pick<KernelEvents, "emit">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** An answer resumes its waiting run in the answer's transaction. */
    @Inject(RunResume) private readonly resumes: Pick<RunResume, "resumeIn">,
    /** Owes a watched question's first `tool-watch` poll with its ask. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** Serializes watched asks per (org, account) for the cap check. */
    @Inject(WatchedWaitsLock) private readonly watchLock: Pick<WatchedWaitsLock, "lock">,
    /** Shorter poll timings (a kernel test seam): the first poll's delay. */
    @Optional()
    @Inject(TOOL_WATCH_TIMINGS)
    private readonly watchTimings?: Partial<ToolWatchTimings>,
  ) {}

  /**
   * 新建 pending 输入请求（`expires_at` = 现在 + `tools.approvalTimeoutHours`）并写 `question_asked`，同一事务。
   * 按 (run_id, call_id, attempt) 幂等：已存在则返回已有记录，事件按 `question_asked:<id>` 幂等。
   */
  async ask(input: QuestionAskInput): Promise<QuestionRecord> {
    if (input.attempt < 1) throw new Error("Tool question rounds must start at one");
    return this.publishQuestion(input);
  }

  /**
   * Round zero is outside the tool namespace even if a model chooses the same call id.
   * Re-read the row on recovery, including when the detector was turned off mid-wait.
   */
  async loopDecision(
    ctx: Pick<QuestionAskInput, "orgId" | "conversationId" | "runId">,
    step: number,
    form: InputForm | null,
    consumedUpToSeq: number,
  ): Promise<QuestionRecord | null> {
    const { orgId, conversationId, runId } = ctx;
    const callId = `loop-${step}`;
    const row = await this.db
      .selectFrom("questions")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .where("attempt", "=", 0)
      .executeTakeFirst();
    if (row) return toRecord(row);
    if (form === null) return null;
    return this.publishQuestion({
      orgId,
      conversationId,
      runId,
      step,
      callId,
      attempt: 0,
      form,
      toolKey: "loop_confirmation",
      state: { consumedUpToSeq },
    });
  }

  private async publishQuestion(input: QuestionAskInput): Promise<QuestionRecord> {
    const { record, toSeq } = await this.askIn(input);
    await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private async askIn(input: QuestionAskInput): Promise<{ record: QuestionRecord; toSeq: number }> {
    const tools = this.config.get().tools;
    const hours = tools.approvalTimeoutHours;
    const watch = input.watch;
    const spec: QuestionSpec = {
      form: input.form,
      state: input.state ?? null,
      toolKey: input.toolKey,
      step: input.step,
      ...(input.carried !== undefined && { carried: input.carried }),
      ...(watch !== undefined && { watch: true as const }),
    };
    const t = this.db.db;
    // the kernel's deadline: the tool's, bounded by the input timeout
    let deadlineMs: number;
    if (input.attempt === 0) {
      deadlineMs = 30 * 60_000;
    } else if (watch === undefined) {
      deadlineMs = hours * 3_600_000;
    } else {
      deadlineMs = Math.min(watch.deadlineMs, hours * 3_600_000);
    }
    if (watch !== undefined) {
      const existing = await t
        .selectFrom("questions")
        .select("id")
        .where("org_id", "=", input.orgId)
        .where("run_id", "=", input.runId)
        .where("call_id", "=", input.callId)
        .where("attempt", "=", input.attempt)
        .executeTakeFirst();
      // a retried ask finds its own row and is not counted again
      if (existing === undefined) {
        await this.watchLock.lock(input.orgId, watch.accountId);
        const pending = await t
          .selectFrom("questions as q")
          .innerJoin("runs as r", "r.id", "q.run_id")
          .select(sql<number>`count(*)::int`.as("n"))
          .where("q.org_id", "=", input.orgId)
          .where("q.status", "=", "pending")
          .where(sql<boolean>`(q.spec->>'watch')::boolean IS TRUE`)
          .where("r.trigger_account_id", "=", watch.accountId)
          .executeTakeFirstOrThrow();
        if (Number(pending.n) >= tools.maxWatchedWaitsPerAccount)
          throw new TooManyWatchedWaitsError();
      }
    }
    await t
      .insertInto("questions")
      .values({
        id: randomUUID(),
        org_id: input.orgId,
        conversation_id: input.conversationId,
        run_id: input.runId,
        call_id: input.callId,
        attempt: input.attempt,
        spec: JSON.stringify(spec),
        answer: null,
        answered_by: null,
        expires_at: sql<Date>`now() + ${deadlineMs}::bigint * interval '1 millisecond'`,
      })
      .onConflict((oc) => oc.columns(["run_id", "call_id", "attempt"]).doNothing())
      .execute();
    const row = await t
      .selectFrom("questions")
      .selectAll()
      .where("org_id", "=", input.orgId)
      .where("run_id", "=", input.runId)
      .where("call_id", "=", input.callId)
      .where("attempt", "=", input.attempt)
      .executeTakeFirstOrThrow();
    const rec = toRecord(row);
    const written = await this.eventLog.appendIn(rec.conversationId, [
      {
        type: "question_asked",
        runId: rec.runId,
        idemKey: `question_asked:${rec.id}`,
        payload: {
          step: rec.step,
          callId: rec.callId,
          questionId: rec.id,
          form: rec.form,
          ...(rec.attempt === 0 && { loopConfirmation: true as const }),
          expiresAt: rec.expiresAt,
          ...(input.open !== undefined && { open: input.open }),
          ...(rec.watch === true && { watch: true as const }),
        },
      },
    ]);
    // the first poll of a watched wait, owed with its ask (later polls re-delay the same job)
    if (rec.watch === true && rec.status === "pending") {
      await this.outbox.add<ToolWatchJobData>({
        queue: TOOL_WATCH_QUEUE,
        name: TOOL_WATCH_JOB,
        jobId: toolWatchJobId(rec.id),
        data: {
          orgId: rec.orgId,
          questionId: rec.id,
          failures: 0,
          facts: (input.watch as NonNullable<QuestionAskInput["watch"]>).facts,
        },
        runAt: new Date(Date.now() + toolWatchTimings(this.watchTimings).intervalMs),
        orgId: rec.orgId,
      });
    }
    return { record: rec, toSeq: Math.max(...written.map((e) => e.seq)) };
  }

  /**
   * 读一条输入请求（网页展示表单用）：只有该运行的发起人（其他人 → 403 `forbidden`）；
   * 不属于该组织 / 不存在 → `question.not_found`。
   */
  async get(orgId: string, questionId: string, accountId: string): Promise<QuestionView> {
    const row = await this.db
      .selectFrom("questions")
      .innerJoin("runs", "runs.id", "questions.run_id")
      .selectAll("questions")
      .select("runs.trigger_account_id")
      .where("questions.id", "=", questionId)
      .where("questions.org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) throw notFound();
    if (row.trigger_account_id !== accountId) throw notInitiator();
    return this.view(toRecord(row));
  }

  /** The web's view of a question: no plugin state, plus the answerer as a person. */
  async view({ state: _state, carried: _carried, ...rest }: QuestionRecord): Promise<QuestionView> {
    const answeredByPerson =
      rest.answeredBy === null
        ? null
        : ((await loadPeople(this.db.db, [rest.answeredBy])).get(rest.answeredBy) ?? null);
    return { ...rest, answeredByPerson };
  }

  /** 某个调用的全部输入请求（按轮次升序）。 */
  // org-filter: runId is a runtime run (the pipeline's ctx.runId, or a run id from the
  // conversation's own event log in channel outbound), never caller input
  async forCall(runId: string, callId: string): Promise<QuestionRecord[]> {
    const rows = await this.db
      .selectFrom("questions")
      .selectAll()
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .where("attempt", ">", 0)
      .orderBy("attempt")
      .execute();
    return rows.map(toRecord);
  }

  /**
   * 回答：只有该运行的发起人（其他人 → 403 `forbidden`；传 `orgId` 时别的组织的输入请求 → `question.not_found`）；非 pending 或已到期 →
   * `question.already_answered`；答案不符合表单（`validateAnswer`）→ `validation_failed`。
   * 同一事务写状态与 `question_answered`（幂等键 `question_answered:<id>`）；提交后发布事件并调用 `onAnswered`（续跑）。
   * 传 `orgId` 时还要求输入请求属于该组织（HTTP 接口用）。
   */
  async answer(
    questionId: string,
    accountId: string,
    answer: unknown,
    orgId?: string,
  ): Promise<QuestionRecord> {
    const { record, toSeq } = await this.answerIn(questionId, accountId, answer, orgId);
    await this.eventLog.notify(record.conversationId, toSeq);
    // its IM delivery is enqueued (handler failures are logged); the run resumed in the answer
    await this.events.emit("question.answered", {
      id: record.id,
      orgId: record.orgId,
      conversationId: record.conversationId,
      runId: record.runId,
      outcome: "answered",
    });
    return record;
  }

  /**
   * Locks the conversation row of question `questionId` (`SELECT … FOR UPDATE`; re-entrant with the
   * lock `EventLog.appendIn` takes later). Every write to a question row takes the conversation lock
   * first, then the question row (reply-while-question spec §8.2, D7), as the message's skip and
   * the stop of a waiting run do, so no two of them can deadlock. False: no such question (in `orgId`).
   */
  private async lockConversationOf(questionId: string, orgId?: string): Promise<boolean> {
    const t = this.db.db;
    let q = t.selectFrom("questions").select("conversation_id").where("id", "=", questionId);
    if (orgId !== undefined) q = q.where("org_id", "=", orgId);
    const row = await q.executeTakeFirst();
    if (!row) return false;
    // org-filter: the conversation of the question row read just above (org-filtered when the
    // caller passes orgId; otherwise a kernel-written question id, see expireIn)
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", row.conversation_id)
      .forUpdate()
      .executeTakeFirst();
    return true;
  }

  // its own transaction (as the legacy one was): `question.answered` is emitted only after the
  // answer committed, even when a caller has a transaction open
  @Transactional({ propagation: "requires_new" })
  private async answerIn(
    questionId: string,
    accountId: string,
    answer: unknown,
    orgId: string | undefined,
  ): Promise<{ record: QuestionRecord; toSeq: number }> {
    const t = this.db.db;
    if (!(await this.lockConversationOf(questionId, orgId))) throw notFound();
    let q = t
      .selectFrom("questions")
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .where("id", "=", questionId);
    if (orgId !== undefined) q = q.where("org_id", "=", orgId);
    const locked = await q.forUpdate().executeTakeFirst();
    if (!locked) throw notFound();
    const run = await t
      .selectFrom("runs")
      .select("trigger_account_id")
      .where("id", "=", locked.run_id)
      .executeTakeFirst();
    if (run?.trigger_account_id !== accountId) throw notInitiator();
    const before = toRecord(locked);
    if (before.status === "skipped") {
      throw new ApiError(
        "question.already_answered",
        "Question was skipped: the user sent a message instead",
      );
    }
    if (before.status !== "pending") {
      throw new ApiError("question.already_answered", "Question has already been answered");
    }
    if (locked.expired) {
      throw new ApiError("question.already_answered", "Question has expired");
    }
    const problems = isPlainObject(answer)
      ? validateAnswer(before.form, answer as FormAnswer)
      : ["answer must be an object"];
    if (problems.length > 0) {
      throw new ApiError(
        "validation_failed",
        "Answer does not match the form",
        problems.map((message) => ({ path: "answer", message })),
      );
    }
    // org-filter: by primary key of the question row locked above (in orgId when given; both
    // callers, the HTTP route and IM card actions, pass the caller's org)
    const updated = await t
      .updateTable("questions")
      .set({
        status: "answered",
        answer: JSON.stringify(answer),
        answered_by: accountId,
        answered_at: sql<Date>`now()`,
      })
      .where("id", "=", questionId)
      .returningAll()
      .executeTakeFirstOrThrow();
    const toSeq = await this.answeredEvent(before, answer as FormAnswer, accountId, "answered");
    // the run last; a still-running run is resumed by its suspend's re-check
    await this.resumes.resumeIn(before.runId, questionId);
    return { record: toRecord(updated), toSeq };
  }

  /**
   * Wakes a watched wait (the `tool-watch` job: its watcher said `settle`, or the watch can no
   * longer be polled): still pending and not yet due → `woken`, `question_answered { outcome:
   * "woken" }`, and its waiting run resumed in the same transaction (a still-running run is
   * resumed by its suspend's re-check). Anything else (answered, skipped, expired, cancelled, due,
   * gone) is a no-op: `settled`. Emits `question.answered` after the commit.
   */
  async wake(questionId: string): Promise<{ outcome: "woken" | "settled" }> {
    const r = await this.wakeIn(questionId);
    if (r.record === undefined || r.toSeq === undefined) return { outcome: "settled" };
    await this.eventLog.notify(r.record.conversationId, r.toSeq);
    await this.events.emit("question.answered", {
      id: r.record.id,
      orgId: r.record.orgId,
      conversationId: r.record.conversationId,
      runId: r.record.runId,
      outcome: "woken",
    });
    return { outcome: "woken" };
  }

  // org-filter: questionId comes from the kernel-written tool-watch job payload, not caller input
  @Transactional({ propagation: "requires_new" })
  private async wakeIn(questionId: string): Promise<{ record?: QuestionRecord; toSeq?: number }> {
    const t = this.db.db;
    if (!(await this.lockConversationOf(questionId))) return {};
    const locked = await t
      .selectFrom("questions")
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .where("id", "=", questionId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) return {};
    const before = toRecord(locked);
    // the timeout job owns a due question
    if (before.status !== "pending" || locked.expired) return {};
    const updated = await t
      .updateTable("questions")
      .set({ status: "woken", answered_at: sql<Date>`now()` })
      .where("id", "=", questionId)
      .returningAll()
      .executeTakeFirstOrThrow();
    const toSeq = await this.answeredEvent(before, null, null, "woken");
    // the run last; a still-running run is resumed by its suspend's re-check
    await this.resumes.resumeIn(before.runId, questionId);
    return { record: toRecord(updated), toSeq };
  }

  /**
   * 超时（等待机制的超时任务调用）：仍 pending 且已到期 → 置 expired、写 `question_answered{expired}`。
   * 返回 `expired`（本次生效）/ `not_due`（尚未到期）/ `settled`（已回答、已取消或不存在）。
   */
  async expire(questionId: string): Promise<{
    outcome: "expired" | "not_due" | "settled";
    record?: QuestionRecord;
  }> {
    const r = await this.expireIn(questionId);
    if ("toSeq" in r && r.toSeq !== undefined && r.record) {
      await this.eventLog.notify(r.record.conversationId, r.toSeq);
    }
    return r.record ? { outcome: r.outcome, record: r.record } : { outcome: r.outcome };
  }

  // org-filter: questionId comes from the kernel-written timeout job payload (Waits), not caller input
  @Transactional()
  private async expireIn(questionId: string): Promise<{
    outcome: "expired" | "not_due" | "settled";
    record?: QuestionRecord;
    toSeq?: number;
  }> {
    const t = this.db.db;
    if (!(await this.lockConversationOf(questionId))) return { outcome: "settled" as const };
    const locked = await t
      .selectFrom("questions")
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .where("id", "=", questionId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) return { outcome: "settled" as const };
    const before = toRecord(locked);
    if (before.status !== "pending") return { outcome: "settled" as const, record: before };
    if (!locked.expired) return { outcome: "not_due" as const, record: before };
    const updated = await t
      .updateTable("questions")
      .set({ status: "expired", answered_at: sql<Date>`now()` })
      .where("id", "=", questionId)
      .returningAll()
      .executeTakeFirstOrThrow();
    const toSeq = await this.answeredEvent(before, null, null, "expired");
    return { outcome: "expired" as const, record: toRecord(updated), toSeq };
  }

  /**
   * 在调用方的事务内（`mandatory`）取消运行的全部 pending 输入请求（运行在等待中被中止），各写
   * `question_answered{cancelled}`。返回被取消的记录；调用方提交后发布事件。
   */
  // org-filter: runId is the run the kernel is stopping or finishing (Waits, RunFinish), not caller
  // input
  @Transactional({ propagation: "mandatory" })
  async cancelPendingIn(runId: string): Promise<QuestionRecord[]> {
    const t = this.db.db;
    const rows = await t
      .selectFrom("questions")
      .selectAll()
      .where("run_id", "=", runId)
      .where("status", "=", "pending")
      .orderBy("created_at")
      .forUpdate()
      .execute();
    const out: QuestionRecord[] = [];
    for (const row of rows) {
      const updated = await t
        .updateTable("questions")
        .set({ status: "cancelled", answered_at: sql<Date>`now()` })
        .where("id", "=", row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const rec = toRecord(row);
      await this.answeredEvent(rec, null, null, "cancelled");
      out.push(toRecord(updated));
    }
    return out;
  }

  /**
   * The conversations of `orgId` holding a pending question of a run `accountId` started (only the
   * run's starter answers), read without locks: offboarding locks them, by tree root first
   * (`lockConversationTrees`), before {@link cancelPendingFor}.
   */
  async pendingConversationsFor(orgId: string, accountId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom("questions")
      .select("conversation_id")
      .distinct()
      .where("org_id", "=", orgId)
      .where("status", "=", "pending")
      .where("run_id", "in", (eb) =>
        eb.selectFrom("runs").select("id").where("trigger_account_id", "=", accountId),
      )
      .execute();
    return rows.map((r) => r.conversation_id);
  }

  /**
   * In the caller's transaction (`mandatory`; offboarding): cancels every pending question of a run
   * `accountId` started in `orgId` within `conversationIds`, the conversations the caller already
   * locked (by tree root first, `lockConversationTrees`; lock order D7: conversation, then question
   * rows), along the same path as {@link cancelPendingIn}: `cancelled`,
   * `question_answered{cancelled}`. A question asked meanwhile in another conversation waits for
   * its run's stop (offboarding owes it), so no conversation is locked after a row. Returns the
   * cancelled records and the highest seq written per conversation; the caller publishes after the
   * commit.
   */
  @Transactional({ propagation: "mandatory" })
  async cancelPendingFor(
    orgId: string,
    accountId: string,
    conversationIds: readonly string[],
  ): Promise<{ records: QuestionRecord[]; seqs: Map<string, number> }> {
    const t = this.db.db;
    const convs = [...conversationIds];
    if (convs.length === 0) return { records: [], seqs: new Map() };
    const rows = await t
      .selectFrom("questions")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("conversation_id", "in", convs)
      .where("status", "=", "pending")
      .where("run_id", "in", (eb) =>
        eb.selectFrom("runs").select("id").where("trigger_account_id", "=", accountId),
      )
      .orderBy("created_at")
      .forUpdate()
      .execute();
    const records: QuestionRecord[] = [];
    const seqs = new Map<string, number>();
    for (const row of rows) {
      const updated = await t
        .updateTable("questions")
        .set({ status: "cancelled", answered_at: sql<Date>`now()` })
        .where("id", "=", row.id)
        .where("org_id", "=", orgId)
        .returningAll()
        .executeTakeFirstOrThrow();
      const seq = await this.answeredEvent(toRecord(row), null, null, "cancelled");
      seqs.set(row.conversation_id, Math.max(seqs.get(row.conversation_id) ?? 0, seq));
      records.push(toRecord(updated));
    }
    return { records, seqs };
  }

  /**
   * Skips, in the caller's transaction (`mandatory`, the message's), every question a message by
   * `accountId` just written at `messageSeq` closes (reply-while-question spec §4.2, §8.1): pending,
   * not yet due, asked in `conversationId` (a sub-agent's question lives in the child conversation)
   * by a run of it that is `running` or `waiting` and was started by `accountId`. The caller holds
   * the conversation row lock (its `appendIn`), so only questions logged before the message are
   * seen. Each becomes `skipped` with `question_answered { outcome: "skipped", skippedBySeq }`.
   * The caller resumes their waiting runs in this transaction after it locked every row it skips
   * (`ConversationsService.skipWaitsIn`: conversations, decided rows, runs). Returns the records and
   * the highest seq written (null: none); the caller notifies and emits `question.answered` after
   * the commit.
   */
  // org-filter: conversationId is the conversation the caller just wrote the person's message in and
  // holds locked (ConversationsService, checked in its org); the rows are that conversation's
  @Transactional({ propagation: "mandatory" })
  async skipPendingIn(
    conversationId: string,
    accountId: string,
    messageSeq: number,
  ): Promise<{ records: QuestionRecord[]; toSeq: number | null }> {
    const t = this.db.db;
    const rows = await t
      .selectFrom("questions as q")
      .innerJoin("runs as r", "r.id", "q.run_id")
      .selectAll("q")
      .where("q.conversation_id", "=", conversationId)
      .where("q.status", "=", "pending")
      .where(sql<boolean>`q.expires_at > now()`)
      .where("r.status", "in", ["running", "waiting"])
      .where("r.trigger_account_id", "=", accountId)
      .orderBy("q.created_at")
      .orderBy("q.id")
      .forUpdate("q")
      .execute();
    const records: QuestionRecord[] = [];
    let toSeq: number | null = null;
    for (const row of rows) {
      const updated = await t
        .updateTable("questions")
        .set({ status: "skipped", answered_by: accountId, answered_at: sql<Date>`now()` })
        .where("id", "=", row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      toSeq = await this.answeredEvent(toRecord(row), null, accountId, "skipped", messageSeq);
      records.push(toRecord(updated));
    }
    return { records, toSeq };
  }

  /** `question_answered` in the current transaction; returns its seq. */
  private async answeredEvent(
    q: QuestionRecord,
    answer: FormAnswer | null,
    byAccountId: string | null,
    outcome: "answered" | "skipped" | "expired" | "cancelled" | "woken",
    skippedBySeq?: number,
  ): Promise<number> {
    const written = await this.eventLog.appendIn(q.conversationId, [
      {
        type: "question_answered",
        runId: q.runId,
        idemKey: `question_answered:${q.id}`,
        payload: {
          questionId: q.id,
          callId: q.callId,
          answer,
          byAccountId,
          outcome,
          ...(skippedBySeq !== undefined && { skippedBySeq }),
        },
      },
    ]);
    return Math.max(...written.map((e) => e.seq));
  }
}
