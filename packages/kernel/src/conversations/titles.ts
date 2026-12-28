import {
  type ContentBlock,
  type HookScope,
  isModelError,
  type Logger,
  type ModelUsage,
} from "@capybara-hq/plugin-sdk";
import { getQueueToken } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import type { Job, Queue, Worker } from "bullmq";
import { sql } from "kysely";
import { z } from "zod";
import type { ModelRef } from "../agents/definition.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { ExtensionHost } from "../extensions/host.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { QueueModule } from "../infra/queue/queue.module.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import { ModelBudgetRefused } from "../models/budget-admission.js";
import { ModelsModule } from "../models/models.module.js";
import { ModelPurposesService, PurposeAttemptError } from "../models/purposes.js";
import {
  type AuditEntry,
  fireObserve,
  type HookDenial,
  type HookRunner,
  hookDeniedAudit,
  hookDeniedEvent,
} from "../runtime/hook-calls.js";
import { UsageReportJobs, UsageReportJobsModule } from "../runtime/usage-report-jobs.js";
import { ConversationAccess, ConversationAccessModule } from "./access.js";
import { agentIdOf } from "./conversation-agent.js";
import { type AppendEvent, EventLog, EventLogModule } from "./event-log.js";
import { type ConversationEvent, typedInvocation } from "./events.js";
import type { LocalTitleKey } from "./external/service/title-claim.js";
import { resolveConversationOrg } from "./job-org.js";
import { runLocalTitleJob } from "./local-title-runner.js";
import { LocalTitleWriter } from "./local-title-write.js";
import {
  cleanTitle,
  TITLE_MAX_OUTPUT_TOKENS,
  TITLE_PARAM_DEFAULTS,
  TITLE_PROMPT,
  TITLE_TIMEOUT_MS,
  titleExcerpt,
} from "./title-format.js";
import { LOCAL_TITLE_JOB, localTitleJobId, TITLE_QUEUE } from "./title-jobs.js";

export {
  cleanTitle,
  TITLE_EXCERPT_CHARS,
  TITLE_MAX_CHARS,
  TITLE_MAX_OUTPUT_TOKENS,
  TITLE_MAX_WIDTH,
  TITLE_PARAM_DEFAULTS,
  TITLE_PROMPT,
  TITLE_TIMEOUT_MS,
  titleExcerpt,
} from "./title-format.js";

/**
 * Model-generated conversation titles (UI refresh B, spec §5.1 "Titles").
 *
 * After a completed run, {@link TitleQueue.maybeEnqueue} queues one job on `cap-kernel-titles`
 * when the conversation is a chat with no title, has not been renamed, has fewer than
 * {@link TITLE_MAX_ATTEMPTS} attempts and the log has an assistant reply with text. The job
 * ({@link runTitleJob}) claims its attempt in PG (one execution per attempt across replicas), sends
 * a short excerpt of the first exchange to the `title` purpose (unmapped → the conversation's
 * current chat model), writes the title only while `title_source IS NULL` (a rename wins, even
 * mid-call), and logs the call's usage as a `usage` event with `purpose: "title"` and no run. The
 * call is not model-visible to the agent (no DriftReason) and replays never run it. A failure
 * leaves the title null; the next completed run enqueues the next attempt.
 */

export { localTitleJobId, TITLE_QUEUE } from "./title-jobs.js";
/** One job per attempt (no `:`: conversation ids are UUIDs). */
export const titleJobId = (conversationId: string, attempt: number): string =>
  `title-${conversationId}-${attempt}`;
/** Attempts before the conversation stays untitled. */
export const TITLE_MAX_ATTEMPTS = 3;
/** How far into the log the excerpt is looked for (events). */
const EXCERPT_SCAN_EVENTS = 2000;
const PAGE = 500;
const JOB = "title";

const textOf = (content: readonly ContentBlock[]): string =>
  content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");

/**
 * What the person typed in a user message: its first block when that is text. The blocks after it
 * are `@` resource bodies (read with the sender's credentials) and file refs, which never go to the
 * title model.
 */
const typedText = (content: readonly ContentBlock[]): string => {
  const first = content[0];
  return first?.type === "text" ? first.text : "";
};

export interface TitleDeps {
  db: KernelSchemaDb;
  eventLog: Pick<
    EventLog,
    "appendInReport" | "readAfter" | "latestOfType" | "notify" | "publishChanged"
  >;
  purposes: Pick<ModelPurposesService, "chat">;
  log: Pick<Logger, "warn">;
  /**
   * Extension hooks: the title call fires `model.request` (policy, then observe; a denial skips the
   * title and uses up the attempt) and `model.response` with `purpose: "title"`, like compaction.
   */
  hooks?: HookRunner;
  /** Aborts the call (worker shutdown). */
  signal?: AbortSignal;
  /** The job's transactional writes ({@link TitleGenerator}). */
  writes: Pick<TitleGenerator, "writeResult" | "writeUsage" | "auditDenied">;
}

/** The attempt number to enqueue for this conversation, or null when no title job is due. */
// org-filter: EXISTS subquery is correlated to conversations filtered by c.org_id = orgId
export async function titleAttemptDue(
  db: KernelSchemaDb,
  orgId: string,
  conversationId: string,
): Promise<number | null> {
  const row = await db
    .selectFrom("conversations as c")
    .select("c.title_attempts")
    .where("c.id", "=", conversationId)
    .where("c.org_id", "=", orgId)
    .where("c.kind", "=", "chat")
    .where("c.title", "is", null)
    .where("c.title_source", "is", null)
    .where("c.title_attempts", "<", TITLE_MAX_ATTEMPTS)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("conversation_events as e")
          .select(sql`1`.as("one"))
          .whereRef("e.conversation_id", "=", "c.id")
          .where("e.type", "=", "assistant_message")
          .where(sql<boolean>`e.payload -> 'content' @> '[{"type":"text"}]'::jsonb`),
      ),
    )
    .executeTakeFirst();
  return row ? row.title_attempts : null;
}

/** The first user message's typed text and the first assistant reply with text after it. */
async function firstExchange(
  eventLog: TitleDeps["eventLog"],
  conversationId: string,
): Promise<{ user: string; reply: string } | null> {
  let user: string | undefined;
  let after = 0;
  for (let read = 0; read < EXCERPT_SCAN_EVENTS; ) {
    const page: ConversationEvent[] = await eventLog.readAfter(conversationId, after, PAGE);
    for (const e of page) {
      if (e.type === "user_message" && user === undefined) {
        // a skill invocation: what the person typed, never the rendered skill (content[0])
        const t =
          e.payload.skill !== undefined
            ? typedInvocation(e.payload.skill)
            : typedText(e.payload.content as ContentBlock[]);
        if (t.trim() !== "") user = t;
      } else if (e.type === "assistant_message" && user !== undefined) {
        const t = textOf(e.payload.content as ContentBlock[]);
        if (t.trim() !== "") return { user, reply: t };
      }
    }
    const last = page.at(-1);
    if (page.length < PAGE || !last) break;
    after = last.seq;
    read += page.length;
  }
  return null;
}

/**
 * One title attempt. Claims the attempt (`title_attempts = attempt` → `attempt + 1`; a second
 * execution of the same attempt finds nothing to claim and returns), calls the model, writes the
 * title only while `title_source IS NULL`, and appends the call's `usage` event (`purpose: "title"`,
 * no run, idempotent per attempt) in the same transaction. Errors are logged, not thrown.
 */
export async function runTitleJob(
  d: TitleDeps,
  conversationId: string,
  attempt: number,
): Promise<void> {
  // look for the excerpt first: an attempt is used up only by a call that can be made
  const exchange = await firstExchange(d.eventLog, conversationId);
  if (!exchange) return;
  if (d.signal?.aborted) return;
  // org-filter: the title processor runs in the org resolved from the job's conversation
  const claimed = await d.db
    .updateTable("conversations")
    .set({ title_attempts: attempt + 1 })
    .where("id", "=", conversationId)
    .where("title_attempts", "=", attempt)
    .where("title_source", "is", null)
    .where("kind", "=", "chat")
    .returning(["org_id", "account_id", "agent_id"])
    .executeTakeFirst();
  if (!claimed) return;
  const agentId = agentIdOf(claimed);
  const started = await d.eventLog.latestOfType(conversationId, "run_started");
  const fallback: ModelRef | undefined = started?.payload.model;
  // the processor's stop outlives the call: a linked signal with a cleared deadline
  const bounded = linkSignals([d.signal]);
  bounded.deadline(TITLE_TIMEOUT_MS);
  const signal = bounded.signal;
  const scope: HookScope = {
    orgId: claimed.org_id,
    accountId: claimed.account_id,
    agentId,
    agentVersion:
      started?.payload.agentVersion ?? (await agentVersionOf(d.db, claimed.org_id, agentId)),
    conversationId,
    runId: "",
  };
  let sent: { provider: string; model: string; at: number } | undefined;
  let out: Awaited<ReturnType<ModelPurposesService["chat"]>>;
  try {
    out = await d.purposes.chat(
      claimed.org_id,
      "title",
      {
        system: [{ text: TITLE_PROMPT, cache: false }],
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: titleExcerpt(exchange.user, exchange.reply) }],
          },
        ],
        tools: [],
        toolChoice: "none",
        maxOutputTokens: TITLE_MAX_OUTPUT_TOKENS,
      },
      signal,
      {
        ...(fallback && { fallback: { model: fallback, params: {} } }),
        // a thinking model spends the small output budget on thinking and returns no text
        paramDefaults: TITLE_PARAM_DEFAULTS,
        hooks: d.hooks,
        scope,
        onDenied: (verdict) => recordTitleDenial(d, scope, verdict),
        beforeSend: async (target) => {
          sent = { ...target, at: Date.now() };
        },
      },
    );
  } catch (err) {
    if (err instanceof TitleDenied || err instanceof ModelBudgetRefused) {
      // Request-policy and budget refusals end automatic attempts for this title.
      await d.db
        .updateTable("conversations")
        .set({ title_attempts: TITLE_MAX_ATTEMPTS })
        .where("id", "=", conversationId)
        .where("org_id", "=", claimed.org_id)
        .execute();
      return;
    }
    if (sent && d.hooks) observeTitle(d, scope, sent, null, err, lifecycleOf(d));
    // the replica is shutting down: give the attempt back unless something else took over
    if (d.signal?.aborted && !(err instanceof PurposeAttemptError)) {
      await giveBack(d.db, conversationId, attempt);
      return;
    }
    d.log.warn("conversation title call failed", { conversationId, attempt, err });
    // a sent call is billed: log its estimated usage like a successful one
    if (err instanceof PurposeAttemptError) {
      await logUsage(d, conversationId, attempt, {
        provider: err.provider,
        model: err.model,
        usage: {
          inputTokens: err.tokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      });
    }
    return;
  } finally {
    bounded.dispose();
  }
  if (sent && d.hooks) observeTitle(d, scope, sent, out, null, lifecycleOf(d));
  const title = cleanTitle(textOf(out.content));
  if (title === null) {
    d.log.warn("conversation title call returned no title", {
      conversationId,
      attempt,
      stopReason: out.stopReason,
      outputTokens: out.usage.outputTokens,
    });
  }
  const { written, usage } = await d.writes.writeResult(conversationId, attempt, out, title);
  if (usage) await d.eventLog.notify(conversationId, usage.seq);
  if (written) await d.eventLog.publishChanged(conversationId, "title");
}

/** A `model.request` policy hook denied the title call (already recorded). */
class TitleDenied extends Error {}

const usageEvent = (
  attempt: number,
  u: { provider: string; model: string; usage: ModelUsage },
): AppendEvent => ({
  type: "usage",
  idemKey: `usage_title:${attempt}`,
  payload: { step: 0, provider: u.provider, model: u.model, ...u.usage, purpose: "title" },
});

async function logUsage(
  d: TitleDeps,
  conversationId: string,
  attempt: number,
  u: { provider: string; model: string; usage: ModelUsage },
): Promise<void> {
  const ev = await d.writes.writeUsage(conversationId, attempt, u);
  if (ev) await d.eventLog.notify(conversationId, ev.seq);
}

/** Returns a claimed attempt (shutdown before the call was sent). */
// org-filter: gives back the attempt runTitleJob claimed by the kernel-written job id
async function giveBack(
  db: KernelSchemaDb,
  conversationId: string,
  attempt: number,
): Promise<void> {
  await db
    .updateTable("conversations")
    .set({ title_attempts: attempt })
    .where("id", "=", conversationId)
    .where("title_attempts", "=", attempt + 1)
    .where("title_source", "is", null)
    .execute();
}

async function agentVersionOf(db: KernelSchemaDb, orgId: string, agentId: string): Promise<number> {
  const row = await db
    .selectFrom("agents")
    .select("current_version")
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  return row?.current_version ?? 1;
}

/** Records the denial and stops automatic title retries. */
async function recordTitleDenial(
  d: TitleDeps,
  scope: HookScope,
  verdict: HookDenial,
): Promise<void> {
  const site = {
    orgId: scope.orgId,
    conversationId: scope.conversationId,
    runId: "",
    accountId: scope.accountId,
    agentId: scope.agentId,
    idemKey: "",
  };
  const entry = hookDeniedAudit(
    site,
    hookDeniedEvent(site, "model.request", verdict, { step: 0, attempt: 1 }).payload,
    verdict,
  );
  entry.detail = { ...entry.detail, purpose: "title" };
  await d.writes.auditDenied(entry);
  d.log.warn("conversation title blocked by a policy hook", {
    conversationId: scope.conversationId,
    plugin: verdict.plugin,
    cause: verdict.cause,
  });
  throw new TitleDenied();
}

const errorCodeOf = (err: unknown): string => {
  const cause = err instanceof PurposeAttemptError ? err.cause : err;
  return isModelError(cause) ? `model.${cause.kind}` : "model.unknown";
};

/** The signal the observe hooks run on: the worker stopping, or one that never aborts. */
const lifecycleOf = (d: TitleDeps): AbortSignal => d.signal ?? new AbortController().signal;

/**
 * `model.response` for a sent title call (observe only, not awaited). The hooks run on
 * `lifecycle` (the worker stopping), never on the call's own signal: after the call's time limit
 * that signal is aborted and the hooks would be skipped.
 */
function observeTitle(
  d: TitleDeps,
  scope: HookScope,
  sent: { provider: string; model: string; at: number },
  out: Awaited<ReturnType<ModelPurposesService["chat"]>> | null,
  err: unknown,
  lifecycle: AbortSignal,
): void {
  if (!d.hooks) return;
  fireObserve(
    d.hooks,
    "model.response",
    {
      ...scope,
      purpose: "title",
      step: 0,
      attempt: 1,
      provider: sent.provider,
      model: sent.model,
      outcome: out ? "ok" : "failed",
      content: out?.content ?? [],
      stopReason: out?.stopReason ?? null,
      usage: out?.usage ?? null,
      latencyMs: Date.now() - sent.at,
      ...(out === null && { errorCode: errorCodeOf(err) }),
    },
    lifecycle,
    d.log,
  );
}

const nativeJob = z.strictObject({
  conversationId: z.uuid(),
  attempt: z.int().min(0).lt(TITLE_MAX_ATTEMPTS),
});
const localJob = z.strictObject({
  orgId: z.uuid(),
  accountId: z.uuid(),
  conversationId: z.uuid(),
  turnId: z.uuid(),
});

export type TitleJob = z.infer<typeof nativeJob> | LocalTitleKey;

/**
 * One title attempt's work ({@link runTitleJob}) over the injected services, with its writes in
 * transactions of their own: the title with the call's usage event, and a policy denial's audit row.
 */
@Injectable()
export class TitleGenerator {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(EventLog) private readonly eventLog: TitleDeps["eventLog"],
    @Inject(ModelPurposesService) private readonly purposes: Pick<ModelPurposesService, "chat">,
    /** The title call fires the plugin hooks (`model.request`, `model.response`). */
    @Inject(ExtensionHost) private readonly host: { readonly hooks?: HookRunner } | undefined,
    /** The title call's `usage.report` delivery, owed with its usage event. */
    @Inject(UsageReportJobs) private readonly usage: Pick<UsageReportJobs, "oweEvents">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  /** One attempt ({@link runTitleJob}); `signal` aborts the call (the worker stopping). */
  run(conversationId: string, attempt: number, signal?: AbortSignal): Promise<void> {
    const kdb = this.kdb;
    const hooks = this.host?.hooks;
    return runTitleJob(
      {
        get db(): KernelSchemaDb {
          return kdb.db;
        },
        eventLog: this.eventLog,
        purposes: this.purposes,
        log: this.log,
        ...(hooks !== undefined && { hooks }),
        ...(signal !== undefined && { signal }),
        writes: this,
      },
      conversationId,
      attempt,
    );
  }

  /** Local attempts have an owner and a first turn, with no native agent or run. */
  runLocal(
    key: LocalTitleKey,
    access: ConversationAccess,
    writer: LocalTitleWriter,
    signal: AbortSignal,
  ): Promise<void> {
    return runLocalTitleJob(
      {
        db: this.kdb,
        txHost: this.txHost,
        eventLog: this.eventLog,
        access,
        purposes: this.purposes,
        hooks: this.host?.hooks,
        signal,
        log: this.log,
        writes: {
          writeLocalTitle: (claim, cost, title) => writer.writeLocalTitle(claim, cost, title),
          auditDenied: (entry) => this.auditDenied(entry),
        },
      },
      key,
    );
  }

  /**
   * Appends the call's `usage` event (owing its `usage.report` delivery) and writes the title while
   * `title_source IS NULL` (a rename wins), in one transaction.
   */
  // org-filter: the title job's kernel-written conversation id, claimed by runTitleJob
  @Transactional({ propagation: "requires_new" })
  async writeResult(
    conversationId: string,
    attempt: number,
    out: { provider: string; model: string; usage: ModelUsage },
    title: string | null,
  ): Promise<{ written: boolean; usage: ConversationEvent | undefined }> {
    // Append first: it locks the conversation row FOR UPDATE before this transaction touches it.
    // Updating the title first held the row FOR NO KEY UPDATE, which lets in another
    // transaction's foreign key check (FOR KEY SHARE, e.g. inserting an approval); the append's
    // FOR UPDATE then waited for that one while it waited for the title row: 40P01
    const ev = await this.appendUsage(conversationId, attempt, out);
    const row =
      title === null
        ? undefined
        : await this.kdb.db
            .updateTable("conversations")
            .set({ title, title_source: "generated" })
            .where("id", "=", conversationId)
            .where("title_source", "is", null)
            .returning("id")
            .executeTakeFirst();
    return { written: row !== undefined, usage: ev };
  }

  /**
   * Appends the usage event of a call that failed after it was sent (billed, so reported) and owes
   * its `usage.report` delivery, in one transaction.
   */
  @Transactional({ propagation: "requires_new" })
  async writeUsage(
    conversationId: string,
    attempt: number,
    u: { provider: string; model: string; usage: ModelUsage },
  ): Promise<ConversationEvent | undefined> {
    return this.appendUsage(conversationId, attempt, u);
  }

  /** The usage event and its owed delivery (only when this call wrote it, not on a retry's hit). */
  @Transactional({ propagation: "mandatory" })
  private async appendUsage(
    conversationId: string,
    attempt: number,
    u: { provider: string; model: string; usage: ModelUsage },
  ): Promise<ConversationEvent | undefined> {
    const { events, fresh } = await this.eventLog.appendInReport(conversationId, [
      usageEvent(attempt, u),
    ]);
    if (fresh[0]) await this.usage.oweEvents(conversationId, events);
    return events[0];
  }

  /** The `hook.denied` audit row of a denied title call. */
  @Transactional({ propagation: "requires_new" })
  async auditDenied(entry: AuditEntry): Promise<void> {
    await audit(this.kdb.db, entry);
  }
}

/**
 * The title queue: `maybeEnqueue` on any role (called by the run worker after a completed run),
 * consumed on the `worker` role by its `@Processor`. One attempt per job, no BullMQ retries: the
 * next completed run enqueues the next attempt.
 */
@Injectable()
export class TitleQueue {
  private worker: Worker<TitleJob> | undefined;
  private closed = false;
  private readonly stopping = new AbortController();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(getQueueToken(TITLE_QUEUE)) private readonly queue: Queue<TitleJob>,
    @Inject(TitleGenerator) private readonly generator: Pick<TitleGenerator, "run" | "runLocal">,
    @Inject(ConversationAccess) private readonly access: ConversationAccess,
    @Inject(LocalTitleWriter) private readonly writer: LocalTitleWriter,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn" | "error">,
  ) {
    queue.on("error", (err) => this.log.error("title queue error", { err }));
  }

  /** Enqueues the next title attempt when one is due. Never throws (logs instead). */
  async maybeEnqueue(orgId: string, conversationId: string): Promise<void> {
    if (this.closed) return;
    try {
      const attempt = await titleAttemptDue(this.kdb.db, orgId, conversationId);
      if (attempt === null) return;
      // The previous attempt claims its number before calling the model, so a run completing
      // while that call is in flight would see the next attempt due and pay for a second title
      // call. Its job stays in the shared queue until it finishes (removeOnComplete/Fail): wait
      // for it; if it fails, the next completed run enqueues the next attempt.
      if (attempt > 0 && (await this.queue.getJob(titleJobId(conversationId, attempt - 1)))) return;
      await this.queue.add(
        JOB,
        { conversationId, attempt },
        {
          jobId: titleJobId(conversationId, attempt),
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (err) {
      this.log.warn("cannot enqueue conversation title", { conversationId, err });
    }
  }

  /** Starts consuming (worker role only): `worker` is the `@Processor` worker of {@link TITLE_QUEUE}. */
  startWorker(worker: Worker<TitleJob>): void {
    if (this.worker || this.closed) return;
    this.worker = worker;
    void worker.run().catch((err) => this.log.error("title worker error", { err }));
  }

  /** The worker's `error` event. */
  onError(err: Error): void {
    this.log.error("title worker error", { err });
  }

  /** One title job (the `@Processor` calls it). */
  async process(j: Job<TitleJob>): Promise<void> {
    if (!j.data || Object.getPrototypeOf(j.data) !== Object.prototype) return;
    if (j.name !== JOB) return;
    const parsed = nativeJob.safeParse(j.data);
    if (!parsed.success) return;
    const { conversationId, attempt } = parsed.data;
    if (j.id !== undefined && j.id !== titleJobId(conversationId, attempt)) return;
    const orgId = await resolveConversationOrg(this.kdb.db, conversationId);
    if (!orgId) return;
    await withOrgScope(orgId, () =>
      this.generator.run(conversationId, attempt, this.stopping.signal),
    );
  }

  /** The queue scope is payload-derived. Verify it independently before claiming under lock. */
  async processLocal(j: Job<TitleJob>): Promise<void> {
    try {
      if (
        j.name !== LOCAL_TITLE_JOB ||
        !j.data ||
        Object.getPrototypeOf(j.data) !== Object.prototype
      )
        return;
      const parsed = localJob.safeParse(j.data);
      if (!parsed.success || j.id !== localTitleJobId(parsed.data)) return;
      const key = parsed.data;
      const scope = currentScope();
      if (scope?.kind !== "org" || scope.orgId !== key.orgId) return;
      if ((await resolveConversationOrg(this.kdb.db, key.conversationId)) !== key.orgId) return;
      await this.generator.runLocal(key, this.access, this.writer, this.stopping.signal);
    } catch {
      // BullMQ records thrown messages and stacks. Never retain provider errors or title inputs.
      throw new Error("Local title job failed");
    }
  }

  /** Stops: no more enqueues, the call in flight is aborted, the worker closes. */
  async stop(): Promise<void> {
    this.closed = true;
    this.stopping.abort();
    const w = this.worker;
    this.worker = undefined;
    await w?.close().catch(() => {});
  }
}

/** The title queue's registration (re-exported: the admin health reads its counts). */
const TITLE_QUEUE_MODULE = QueueModule.registerQueue(TITLE_QUEUE);

/** Conversation titles: the queue and the job (consumed on the worker role). */
@Module({
  imports: [
    ConversationAccessModule,
    EventLogModule,
    ModelsModule,
    ExtensionsModule,
    UsageReportJobsModule,
    TITLE_QUEUE_MODULE,
  ],
  providers: [TitleGenerator, LocalTitleWriter, TitleQueue],
  exports: [TitleQueue, TITLE_QUEUE_MODULE],
})
export class TitlesModule {}
