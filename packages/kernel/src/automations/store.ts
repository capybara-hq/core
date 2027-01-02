import { Injectable } from "@nestjs/common";
import type { Selectable, Updateable } from "kysely";
import { sql } from "kysely";
import type { AutomationRunsTable, AutomationsTable, KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import type {
  Automation,
  AutomationGrant,
  AutomationPrincipal,
  TaskRun,
  TaskRunStatus,
  TimedTaskRun,
} from "./types.js";

/** What a caller supplies to create a task; the counters, pause fields and timestamps default. */
export type AutomationInsert = Omit<
  Automation,
  | "deviceGrantRevision"
  | "pauseReason"
  | "pausedBy"
  | "consecutiveFailures"
  | "createdAt"
  | "updatedAt"
  | "unattendedAsk"
  | "origin"
  | "templateRef"
  | "templateUpdate"
  | "coalesceSeconds"
> & {
  /** The plugin template it is activated from (`plugin` origin only). */
  templateRef?: Automation["templateRef"];
  /** Default null (the org's window). */
  coalesceSeconds?: Automation["coalesceSeconds"];
  unattendedAsk?: Automation["unattendedAsk"];
  /** Default `person`. */
  origin?: Automation["origin"];
  /** Whom it acts as; null (the default) = the member `accountId`. */
  principal?: AutomationPrincipal | null;
};

/** The fields a task update may change (`updated_at` is always refreshed). */
export type AutomationPatch = Partial<
  Omit<
    Automation,
    "deviceGrantRevision" | "id" | "orgId" | "accountId" | "origin" | "createdAt" | "updatedAt"
  >
>;

/** The fields of a task run insert either kind of run has; it starts `pending`. */
interface TaskRunInsertBase {
  id: string;
  taskId: string;
  orgId: string;
  trial: boolean;
  /** A person's "run now" (default false: a tick of the schedule). */
  manual?: boolean;
  noComputer?: boolean;
  status?: TaskRunStatus;
  skipReason?: TaskRun["skipReason"];
  firedAt?: Date | null;
  conversationId?: string | null;
}

/** A time run: a tick of the schedule (or a person's "run now" at a moment). */
export interface TimedTaskRunInsert extends TaskRunInsertBase {
  scheduledFor: Date;
  /** Default: the tick as `Date.toISOString()`. */
  triggerKey?: string;
}

/** An event run (collaboration spec §4.7): no tick; keyed by the first event it serves. */
export interface EventTaskRunInsert extends TaskRunInsertBase {
  scheduledFor: null;
  triggerKey: string;
}

/** What a caller supplies to create a task run; it starts `pending`. */
export type TaskRunInsert = TimedTaskRunInsert | EventTaskRunInsert;

/**
 * The moment a run is ordered by in the run lists: its tick, else its claim, else when it was
 * recorded (an event run has no tick and no claim before its fire job takes it).
 */
export const runOrderMoment = sql<Date>`coalesce(scheduled_for, fired_at, created_at)`;

export type TaskRunPatch = Partial<
  Omit<TaskRun, "id" | "taskId" | "orgId" | "trial" | "manual" | "triggerKey">
>;

const NON_TERMINAL: TaskRunStatus[] = ["pending", "running"];

const date = (v: Date | string) => (v instanceof Date ? v : new Date(v));
const dateOrNull = (v: Date | string | null) => (v === null ? null : date(v));

const toTask = (r: Selectable<AutomationsTable>): Automation => ({
  id: r.id,
  orgId: r.org_id,
  accountId: r.account_id,
  agentId: r.agent_id,
  name: r.name,
  prompt: r.prompt,
  trigger: r.trigger,
  mode: r.mode,
  conversationId: r.conversation_id,
  chat: r.chat,
  model: r.model,
  effort: r.effort,
  deviceId: r.device_id,
  ...(r.no_computer && { noComputer: true as const }),
  deviceGrantRevision: r.device_grant_revision,
  unattendedAsk: r.unattended_ask,
  origin: r.origin,
  templateRef: r.template_ref,
  templateUpdate: r.template_update,
  coalesceSeconds: r.coalesce_seconds,
  status: r.status,
  pauseReason: r.pause_reason,
  pausedBy: r.paused_by,
  nextRunAt: dateOrNull(r.next_run_at),
  jitterSeconds: r.jitter_seconds,
  expiresAt: dateOrNull(r.expires_at),
  consecutiveFailures: r.consecutive_failures,
  createdAt: date(r.created_at),
  updatedAt: date(r.updated_at),
});

const toRun = (r: Selectable<AutomationRunsTable>): TaskRun => ({
  id: r.id,
  taskId: r.automation_id,
  orgId: r.org_id,
  scheduledFor: dateOrNull(r.scheduled_for),
  triggerKey: r.trigger_key,
  firedAt: dateOrNull(r.fired_at),
  trial: r.trial,
  manual: r.manual,
  conversationId: r.conversation_id,
  runId: r.run_id,
  status: r.status,
  skipReason: r.skip_reason,
  error: r.error,
  missingGrants: r.missing_grants,
});

/** A run read back from a row written with a tick (a time run). */
const toTimedRun = (r: Selectable<AutomationRunsTable>): TimedTaskRun => {
  const run = toRun(r);
  if (run.scheduledFor === null) throw new Error(`automation run ${r.id} has no tick`);
  return { ...run, scheduledFor: run.scheduledFor };
};

const json = (v: unknown) => (v === null ? null : JSON.stringify(v));

/** Maps a task patch to its columns; fields left undefined are not written. */
function taskColumns(p: AutomationPatch): Updateable<AutomationsTable> {
  const c: Updateable<AutomationsTable> = {};
  if (p.agentId !== undefined) c.agent_id = p.agentId;
  if (p.name !== undefined) c.name = p.name;
  if (p.prompt !== undefined) c.prompt = p.prompt;
  if (p.trigger !== undefined) c.trigger = JSON.stringify(p.trigger);
  if (p.mode !== undefined) c.mode = p.mode;
  if (p.conversationId !== undefined) c.conversation_id = p.conversationId;
  if (p.chat !== undefined) c.chat = json(p.chat);
  if (p.model !== undefined) c.model = json(p.model);
  if (p.effort !== undefined) c.effort = p.effort;
  if (p.deviceId !== undefined) c.device_id = p.deviceId;
  if (p.unattendedAsk !== undefined) c.unattended_ask = p.unattendedAsk;
  if (p.templateRef !== undefined) c.template_ref = json(p.templateRef);
  if (p.templateUpdate !== undefined) c.template_update = p.templateUpdate;
  if (p.coalesceSeconds !== undefined) c.coalesce_seconds = p.coalesceSeconds;
  if (p.status !== undefined) c.status = p.status;
  if (p.pauseReason !== undefined) c.pause_reason = p.pauseReason;
  if (p.pausedBy !== undefined) c.paused_by = p.pausedBy;
  if (p.nextRunAt !== undefined) c.next_run_at = p.nextRunAt;
  if (p.jitterSeconds !== undefined) c.jitter_seconds = p.jitterSeconds;
  if (p.expiresAt !== undefined) c.expires_at = p.expiresAt;
  if (p.consecutiveFailures !== undefined) c.consecutive_failures = p.consecutiveFailures;
  return c;
}

/**
 * Automations, their runs and grants (spec §4): reads and writes rows only. Every method takes
 * the database handle first so the caller decides the transaction (the scanner's `lockDue` and
 * `insertRun` run in one, under the rows' locks).
 */
@Injectable()
export class AutomationStore {
  async insertTask(t: KernelSchemaDb, task: AutomationInsert): Promise<Automation> {
    const row = await t
      .insertInto("automations")
      .values({
        id: task.id,
        org_id: task.orgId,
        account_id: task.accountId,
        agent_id: task.agentId,
        name: task.name,
        prompt: task.prompt,
        trigger: JSON.stringify(task.trigger),
        mode: task.mode,
        conversation_id: task.conversationId,
        chat: json(task.chat),
        model: json(task.model),
        effort: task.effort,
        device_id: task.deviceId,
        no_computer: task.noComputer ?? false,
        unattended_ask: task.unattendedAsk ?? null,
        origin: task.origin ?? "person",
        template_ref: task.templateRef == null ? null : JSON.stringify(task.templateRef),
        coalesce_seconds: task.coalesceSeconds ?? null,
        principal: task.principal == null ? null : JSON.stringify(task.principal),
        status: task.status,
        next_run_at: task.nextRunAt,
        jitter_seconds: task.jitterSeconds,
        expires_at: task.expiresAt,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toTask(row);
  }

  /** A live (not deleted) task of the org; null when missing, deleted or in another org. */
  async getTask(t: KernelSchemaDb, orgId: string, id: string): Promise<Automation | null> {
    const row = await t
      .selectFrom("automations")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row ? toTask(row) : null;
  }

  /**
   * {@link getTask} under `FOR UPDATE` (call it inside a transaction): a person's write holds the
   * row, so the scanner's `lockDue` skips it until the write commits.
   */
  async lockTask(t: KernelSchemaDb, orgId: string, id: string): Promise<Automation | null> {
    const row = await t
      .selectFrom("automations")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    return row ? toTask(row) : null;
  }

  /** Patches a live task; null when it is missing or deleted. */
  // org-filter: by the id of a task its caller loaded under an org filter (lockManaged / lockTask)
  // or locked in the scan's due sweep (which runs in the platform scope)
  async updateTask(
    t: KernelSchemaDb,
    id: string,
    patch: AutomationPatch,
  ): Promise<Automation | null> {
    const row = await t
      .updateTable("automations")
      .set({ ...taskColumns(patch), updated_at: sql`now()` })
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .returningAll()
      .executeTakeFirst();
    return row ? toTask(row) : null;
  }

  /** Deletes a task softly: hidden from every read and never due again. */
  // org-filter: by the id of a task its caller locked under an org filter (lockManaged)
  async softDelete(t: KernelSchemaDb, id: string): Promise<boolean> {
    const r = await t
      .updateTable("automations")
      .set({ deleted_at: sql`now()`, updated_at: sql`now()`, next_run_at: null })
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  /** A creator's live tasks, newest first. */
  async listForAccount(t: KernelSchemaDb, orgId: string, accountId: string): Promise<Automation[]> {
    const rows = await t
      .selectFrom("automations")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .orderBy("created_at", "desc")
      .orderBy("id")
      .execute();
    return rows.map(toTask);
  }

  /** Every live task of the org, newest first. */
  async listForOrg(t: KernelSchemaDb, orgId: string): Promise<Automation[]> {
    const rows = await t
      .selectFrom("automations")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .orderBy("created_at", "desc")
      .orderBy("id")
      .execute();
    return rows.map(toTask);
  }

  /**
   * The org's live tasks, newest first (then id), one creator's when `accountId` is given, those
   * posting into `conversationId` when given (a `conversation` task into it, a `chat` task into a
   * chat whose thread it is); `window` is one page of them.
   */
  async listMatching(
    t: KernelSchemaDb,
    orgId: string,
    filter: { accountId?: string; conversationId?: string },
    window: { offset: number; limit: number },
  ): Promise<Automation[]> {
    const rows = await this.matching(t, orgId, filter)
      .selectAll()
      .orderBy("created_at", "desc")
      .orderBy("id")
      .offset(window.offset)
      .limit(window.limit)
      .execute();
    return rows.map(toTask);
  }

  /** The filtered query of {@link listMatching}, for its count too. */
  matching(
    t: KernelSchemaDb,
    orgId: string,
    filter: { accountId?: string; conversationId?: string },
  ) {
    let q = t.selectFrom("automations").where("org_id", "=", orgId).where("deleted_at", "is", null);
    if (filter.accountId !== undefined) q = q.where("account_id", "=", filter.accountId);
    const conversationId = filter.conversationId;
    if (conversationId !== undefined) {
      q = q.where(
        sql<boolean>`(
          (automations.mode = 'conversation' AND automations.conversation_id = ${conversationId})
          OR (automations.mode = 'chat' AND EXISTS (
            SELECT 1 FROM capybara.channel_threads th
            JOIN capybara.channel_connections cc ON cc.id = th.connection_id
            WHERE th.conversation_id = ${conversationId} AND cc.org_id = ${orgId}
              AND th.connection_id = automations.chat->>'connectionId'
              AND th.chat_id = automations.chat->>'chatId'
          ))
        )`,
      );
    }
    return q;
  }

  /** Live tasks that count against the caps (`active` and `paused`), of the org or one creator. */
  async countActive(t: KernelSchemaDb, orgId: string, accountId?: string): Promise<number> {
    let q = t
      .selectFrom("automations")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      // acceptance automations are the kernel's (collaboration spec §4.4): they use up none of the
      // person's or the org's own limits; ones a member activated from a plugin template do
      .where("origin", "in", ["person", "plugin"])
      .where("status", "in", ["active", "paused"]);
    if (accountId !== undefined) q = q.where("account_id", "=", accountId);
    const row = await q.executeTakeFirstOrThrow();
    return Number(row.n);
  }

  /**
   * Locks up to `limit` due tasks (active, live, `next_run_at <= now`), oldest first, skipping
   * rows another transaction holds (`FOR UPDATE SKIP LOCKED`). Call it inside a transaction: the
   * locks last until it ends.
   */
  // org-filter: the scan's deployment-wide due-task sweep (LockedCron), each task fired in its own org
  async lockDue(t: KernelSchemaDb, now: Date, limit: number): Promise<Automation[]> {
    return asPlatform("deployment-wide due-task sweep", async () => {
      const rows = await t
        .selectFrom("automations")
        .selectAll()
        .where("status", "=", "active")
        .where("deleted_at", "is", null)
        .where("next_run_at", "<=", now)
        .orderBy("next_run_at")
        .orderBy("id")
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .execute();
      return rows.map(toTask);
    });
  }

  /**
   * Locks up to `limit` active live event automations past their `expires_at` (an event
   * automation has no `next_run_at`, so {@link lockDue} never selects it), skipping rows another
   * transaction holds. Call it inside a transaction: the scan ends each as it ends an expired time
   * task.
   */
  // org-filter: the scan's deployment-wide expired event automation sweep (LockedCron), each task
  // ended by its own id
  async lockExpiredEvent(t: KernelSchemaDb, now: Date, limit: number): Promise<Automation[]> {
    return asPlatform("deployment-wide expired event automation sweep", async () => {
      const rows = await t
        .selectFrom("automations")
        .selectAll()
        .where("status", "=", "active")
        .where("deleted_at", "is", null)
        .where(sql<boolean>`trigger->>'kind' = 'event'`)
        .where("expires_at", "<=", now)
        .orderBy("expires_at")
        .orderBy("id")
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .execute();
      return rows.map(toTask);
    });
  }

  /**
   * Inserts a task run; null when a non-trial run for the same trigger key (a time run's tick)
   * already exists (the exactly-once guard, `UNIQUE (automation_id, trigger_key) WHERE NOT trial`).
   */
  async insertRun(t: KernelSchemaDb, run: TimedTaskRunInsert): Promise<TimedTaskRun | null>;
  async insertRun(t: KernelSchemaDb, run: EventTaskRunInsert): Promise<TaskRun | null>;
  async insertRun(t: KernelSchemaDb, run: TaskRunInsert): Promise<TaskRun | null> {
    const row = await t
      .insertInto("automation_runs")
      .values({
        id: run.id,
        automation_id: run.taskId,
        org_id: run.orgId,
        scheduled_for: run.scheduledFor,
        trigger_key:
          run.scheduledFor === null
            ? run.triggerKey
            : (run.triggerKey ?? run.scheduledFor.toISOString()),
        trial: run.trial,
        manual: run.manual ?? false,
        no_computer: run.noComputer ?? false,
        status: run.status ?? "pending",
        skip_reason: run.skipReason ?? null,
        fired_at: run.firedAt ?? null,
        conversation_id: run.conversationId ?? null,
      })
      .onConflict((oc) =>
        oc.columns(["automation_id", "trigger_key"]).where("trial", "=", false).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (!row) return null;
    return run.scheduledFor === null ? toRun(row) : toTimedRun(row);
  }

  /** Patches a task run; null when it does not exist. */
  // org-filter: by task run id for the fire / settle jobs only; the id is the kernel-written job
  // payload or a run row the job already holds, never caller input
  async updateRun(t: KernelSchemaDb, id: string, patch: TaskRunPatch): Promise<TaskRun | null> {
    const c: Updateable<AutomationRunsTable> = {};
    if (patch.scheduledFor !== undefined) c.scheduled_for = patch.scheduledFor;
    if (patch.firedAt !== undefined) c.fired_at = patch.firedAt;
    if (patch.conversationId !== undefined) c.conversation_id = patch.conversationId;
    if (patch.runId !== undefined) c.run_id = patch.runId;
    if (patch.status !== undefined) c.status = patch.status;
    if (patch.skipReason !== undefined) c.skip_reason = patch.skipReason;
    if (patch.error !== undefined) c.error = patch.error;
    if (patch.missingGrants !== undefined) c.missing_grants = JSON.stringify(patch.missingGrants);
    if (Object.keys(c).length === 0) {
      const row = await t
        .selectFrom("automation_runs")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      return row ? toRun(row) : null;
    }
    const row = await t
      .updateTable("automation_runs")
      .set(c)
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirst();
    return row ? toRun(row) : null;
  }

  /**
   * The task's latest run still `pending` or `running` (the overlap check), other than `exceptId`
   * (the run being fired); null when none.
   */
  // org-filter: the fire job's overlap check, by the task id of the run it claimed
  async latestNonTerminalRun(
    t: KernelSchemaDb,
    taskId: string,
    exceptId?: string,
  ): Promise<TaskRun | null> {
    let q = t
      .selectFrom("automation_runs")
      .selectAll()
      .where("automation_id", "=", taskId)
      .where("status", "in", NON_TERMINAL);
    if (exceptId !== undefined) q = q.where("id", "!=", exceptId);
    const row = await q
      .orderBy(runOrderMoment, "desc")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? toRun(row) : null;
  }

  /**
   * Runs of the org's automations owned by `accountId` fired at or after `since` (the
   * `maxRunsPerHour` count, per person: collaboration spec §4.7; trial runs included, skipped runs
   * not: a run whose queued message a person removed was never run). Deleted automations count:
   * their runs were made.
   */
  async countFiredSince(
    t: KernelSchemaDb,
    orgId: string,
    accountId: string,
    since: Date,
  ): Promise<number> {
    const row = await t
      .selectFrom("automation_runs as r")
      .innerJoin("automations as a", "a.id", "r.automation_id")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("r.org_id", "=", orgId)
      .where("a.org_id", "=", orgId)
      .where("a.account_id", "=", accountId)
      .where("r.fired_at", ">=", since)
      .where("r.status", "!=", "skipped")
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  /** A task's runs, latest first (by tick, else claim, else record: {@link runOrderMoment}). */
  // org-filter: by the id of a task its caller read under an org filter (AutomationsService.get)
  async listRuns(t: KernelSchemaDb, taskId: string, limit: number): Promise<TaskRun[]> {
    const rows = await t
      .selectFrom("automation_runs")
      .selectAll()
      .where("automation_id", "=", taskId)
      .orderBy(runOrderMoment, "desc")
      .orderBy("id", "desc")
      .limit(limit)
      .execute();
    return rows.map(toRun);
  }

  /**
   * The runs of these tasks of the org with `scheduled_for` in `[from, to)`, trial included, by tick, at most
   * `limit` (the calendar; `automation_runs_automation_idx` per task).
   */
  async listRunsBetween(
    t: KernelSchemaDb,
    orgId: string,
    taskIds: readonly string[],
    from: Date,
    to: Date,
    limit: number,
  ): Promise<TimedTaskRun[]> {
    if (taskIds.length === 0) return [];
    const rows = await t
      .selectFrom("automation_runs")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("automation_id", "in", [...taskIds])
      .where("scheduled_for", ">=", from)
      .where("scheduled_for", "<", to)
      .orderBy("scheduled_for")
      .orderBy("id")
      .limit(limit)
      .execute();
    // the range admits only runs with a tick
    return rows.map(toRun).filter((r): r is TimedTaskRun => r.scheduledFor !== null);
  }

  async listGrants(t: KernelSchemaDb, taskId: string): Promise<AutomationGrant[]> {
    const rows = await t
      .selectFrom("automation_grants")
      .select(["tool_key", "spec_hash", "connector_id"])
      .where("automation_id", "=", taskId)
      .orderBy("tool_key")
      .execute();
    return rows.map((r) => ({
      toolKey: r.tool_key,
      specHash: r.spec_hash,
      connectorId: r.connector_id,
    }));
  }

  /** Adds a grant, replacing the task's grant of the same tool key. */
  async addGrant(t: KernelSchemaDb, taskId: string, grant: AutomationGrant): Promise<boolean> {
    const written = await t
      .insertInto("automation_grants")
      .values({
        automation_id: taskId,
        tool_key: grant.toolKey,
        spec_hash: grant.specHash,
        connector_id: grant.connectorId,
      })
      .onConflict((oc) =>
        oc
          .columns(["automation_id", "tool_key"])
          .doUpdateSet({
            spec_hash: grant.specHash,
            connector_id: grant.connectorId,
            created_at: sql`now()`,
          })
          .where(sql<boolean>`automation_grants.spec_hash IS DISTINCT FROM excluded.spec_hash
         OR automation_grants.connector_id IS DISTINCT FROM excluded.connector_id`),
      )
      .returning("tool_key")
      .executeTakeFirst();
    return written !== undefined;
  }

  async removeGrant(t: KernelSchemaDb, taskId: string, toolKey: string): Promise<boolean> {
    const r = await t
      .deleteFrom("automation_grants")
      .where("automation_id", "=", taskId)
      .where("tool_key", "=", toolKey)
      .executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }
}

/**
 * Whether the task holds a grant for this tool as defined now: same key, same spec hash, same
 * connector (null for plugin and builtin tools). A grant of an older definition does not count.
 * A plain function too, for the tool policy (`createDecidePolicy`), which is not a provider.
 */
export async function findTaskGrant(
  t: KernelSchemaDb,
  taskId: string,
  toolKey: string,
  specHash: string,
  connectorId: string | null,
): Promise<boolean> {
  const row = await t
    .selectFrom("automation_grants")
    .select("tool_key")
    .where("automation_id", "=", taskId)
    .where("tool_key", "=", toolKey)
    .where("spec_hash", "=", specHash)
    .where(sql<boolean>`connector_id IS NOT DISTINCT FROM ${connectorId}`)
    .executeTakeFirst();
  return row !== undefined;
}
