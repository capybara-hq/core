import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { GitTickets } from "./tickets.js";

/**
 * What a run's end does for the git gateway (sandbox git credentials spec §9): revokes the run's
 * tickets and writes the `git.fetch` summaries. `RunFinish` revokes in `afterCommit` of the
 * transaction that set the terminal status (a hint: `GitTickets.resolve` already refuses a run that
 * is not active, so revocation is cleanup and defense in depth), and owes the summaries in that
 * transaction as a {@link GIT_FETCH_AUDIT_JOB} outbox job, so a crash after the commit never loses
 * the audit.
 */

/** The maintenance job that writes a finished run's `git.fetch` summaries (outbox registry). */
export const GIT_FETCH_AUDIT_JOB = "git-fetch-audit";

/** One job per run (no `:`): a second owe of the same run's end is a no-op. */
export const gitFetchAuditJobId = (runId: string): string => `git-fetch-audit-${runId}`;

/** What a {@link GIT_FETCH_AUDIT_JOB} job carries. */
export interface GitFetchAuditJobData {
  runId: string;
}

/** Owes the run's fetch summaries in the caller's transaction (throws outside one). */
export function oweGitFetchAudit(
  outbox: Pick<OutboxService, "add">,
  runId: string,
  orgId: string,
): Promise<boolean> {
  return outbox.add<GitFetchAuditJobData>({
    queue: MAINTENANCE_QUEUE_NAME,
    name: GIT_FETCH_AUDIT_JOB,
    jobId: gitFetchAuditJobId(runId),
    data: { runId },
    orgId,
  });
}

/** The Redis hash of a run's fetch counters: fields `<host>/<repo>|n` and `<host>/<repo>|bytes`. */
export const gitFetchKey = (runId: string): string => `git-fetch:${runId}`;
/**
 * Counters of a run that never ends cleanly (a lost end hook) expire after this. A fetch still in
 * flight after the run ended writes a counter nobody summarises: it expires by this TTL too.
 */
export const FETCH_COUNTER_TTL_SECONDS = 24 * 60 * 60;

/** Adds one fetch request and its bytes to the run's counters (atomic, with a TTL). */
export async function recordGitFetch(
  redis: Redis,
  runId: string,
  host: string,
  repo: string,
  bytes: number,
  countRequest: boolean,
): Promise<void> {
  const key = gitFetchKey(runId);
  const field = `${host}/${repo}`;
  const m = redis.multi();
  if (countRequest) m.hincrby(key, `${field}|n`, 1);
  m.hincrby(key, `${field}|bytes`, Math.max(0, Math.round(bytes)));
  await m.expire(key, FETCH_COUNTER_TTL_SECONDS).exec();
}

@Injectable()
export class GitRunEnd {
  constructor(
    @Inject(GitTickets) private readonly tickets: Pick<GitTickets, "revokeRun">,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  /**
   * Whether the run counted any fetch, read in its terminal transaction: only then is a summary
   * owed. A failed read owes it anyway (the job finds nothing to write).
   */
  async hasFetches(runId: string): Promise<boolean> {
    try {
      return (await this.redis.exists(gitFetchKey(runId))) === 1;
    } catch {
      return true;
    }
  }

  /** Run end, after the commit: revokes the run's tickets (a hint whose loss is harmless). */
  async revokeTickets(runId: string): Promise<void> {
    try {
      await this.tickets.revokeRun(runId);
    } catch (err) {
      this.log.warn("git ticket revocation at run end failed", {
        runId,
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * The {@link GIT_FETCH_AUDIT_JOB} body, in the run's org scope: one `git.fetch` audit row per
   * repository from the run's counters, then the counters dropped. The rows commit before the
   * delete, and a run that already has summaries gets none again, so a redelivery after a crash
   * between the two writes no duplicate.
   */
  async writeFetchSummaries(runId: string): Promise<void> {
    const key = gitFetchKey(runId);
    const flat = Object.entries(await this.redis.hgetall(key));
    if (flat.length === 0) return;
    await this.insertSummaries(runId, flat);
    await this.redis.del(key);
  }

  /** The rows, committed in their own transaction before the caller drops the counters. */
  @Transactional({ propagation: "requires_new" })
  private async insertSummaries(runId: string, fields: [string, string][]): Promise<void> {
    const run = await this.db
      .selectFrom("runs")
      .innerJoin("conversations", "conversations.id", "runs.conversation_id")
      .select(["runs.conversation_id", "runs.trigger_account_id", "conversations.org_id"])
      .where("runs.id", "=", runId)
      .executeTakeFirst();
    if (run === undefined) return;
    const written = await this.db
      .selectFrom("audit_events")
      .select("id")
      .where("org_id", "=", run.org_id)
      .where("action", "=", "git.fetch")
      .where(sql<string>`detail->>'runId'`, "=", runId)
      .limit(1)
      .executeTakeFirst();
    if (written !== undefined) return;
    const perRepo = new Map<string, { count: number; bytes: number }>();
    for (const [field, value] of fields) {
      const cut = field.lastIndexOf("|");
      const target = field.slice(0, cut);
      const entry = perRepo.get(target) ?? { count: 0, bytes: 0 };
      if (field.slice(cut + 1) === "n") entry.count = Number(value);
      else entry.bytes = Number(value);
      perRepo.set(target, entry);
    }
    for (const [target, { count, bytes }] of perRepo) {
      const slash = target.indexOf("/");
      await audit(this.db.db, {
        actorAccountId: run.trigger_account_id,
        orgId: run.org_id,
        action: "git.fetch",
        target,
        detail: {
          runId,
          conversationId: run.conversation_id,
          host: target.slice(0, slash),
          repo: target.slice(slash + 1),
          count,
          bytes,
        },
      });
    }
  }
}
