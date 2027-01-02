import { Inject, Injectable } from "@nestjs/common";
import type { Selectable } from "kysely";
import { sql } from "kysely";
import type {
  BackgroundExecution,
  BackgroundLaunchState,
  BackgroundTasksTable,
} from "../db/kernel-schema.js";
import { deviceRoot } from "../devices/conversation-policy.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { OPERATION_REVOKE } from "../sandbox/operation-revoke.js";
import { BackgroundLaunchLock } from "./launch-lock.js";

export type BackgroundTaskStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "timed_out"
  | "lost";

/** The status of a task that is still live; the one filter every "running tasks" read shares. */
export const RUNNING_TASK_STATUS = "running" satisfies BackgroundTaskStatus;

/** A task as the kernel reads it: the columns of `capybara.background_tasks`, camel-cased. */
export interface BackgroundTaskRow {
  id: string;
  orgId: string;
  /** The owner: the child conversation for a sub-agent. */
  conversationId: string;
  /**
   * The root conversation of the owner's tree: `sandbox.background.maxTasks` counts per root
   * conversation.
   */
  sandboxConversationId: string;
  /**
   * The device bound to the root conversation when this task was launched.
   */
  deviceId: string | null;
  runId: string;
  callId: string;
  triggerAccountId: string;
  description: string;
  command: string;
  outputPath: string;
  status: BackgroundTaskStatus;
  lostReason: string | null;
  exitCode: number | null;
  startedAt: Date;
  finishedAt: Date | null;
  deadlineAt: Date;
  /** The sandbox instance the task started in; null until a managed start is acknowledged. */
  sandboxCreatedAt: Date | null;
  /** The bytes `TaskOutput` has already returned. */
  readOffset: number;
  /** When a stop claimed the task ({@link BackgroundTaskStore.claimStop}); null otherwise. */
  stoppingAt: Date | null;
  /** The launch's durable state. */
  launchState: BackgroundLaunchState;
  /** A managed task's stable start operation. */
  operationId: string | null;
  /** A managed task's trusted working root, persisted before dispatch. */
  workingRoot: string | null;
  /** A managed task's output retention deadline, part of its start input. */
  retainUntil: Date | null;
  /** The exact execution reference returned by the provider. */
  taskTag: string | null;
  executionRef: BackgroundExecution | null;
  /** A managed task's held instance (its handle id), bound at dispatch. */
  instanceId: string | null;
  /** A managed task's exact instance generation (its `created_at` in ms), bound at dispatch. */
  instanceGeneration: string | null;
  /** When a managed task's cancellation was asked for (a stop or a revocation). */
  cancelRequestedAt: Date | null;
  /** Who asked for it by a stop (0153); null for a revocation's cancellation or none. */
  cancelRequestedBy: CancelRequester | null;
  /**
   * Why the owed stop did not settle at its last attempt (0184): `unreachable` (the device did not
   * answer in time, or its machine is not connected), `failed` (the device or its provider failed
   * the stop); null when no attempt failed.
   */
  cancelFailure: CancelFailure | null;
  /** That failure's message, clipped; null without one. */
  cancelFailureDetail: string | null;
}

/** Why an owed stop did not settle at its last attempt. */
export type CancelFailure = "unreachable" | "failed";

/** Who asked for a managed task's stop: their wake rule holds for its later finish. */
export type CancelRequester = "tool" | "person" | "conversation_deleted" | "subagent_end";

/** A managed launch's reservation: everything known before the start is dispatched. */
export interface ManagedTaskReservation {
  id: string;
  orgId: string;
  conversationId: string;
  sandboxConversationId: string;
  deviceId: string;
  runId: string;
  callId: string;
  triggerAccountId: string;
  description: string;
  command: string;
  operationId: string;
  workingRoot: string;
  /** Absolute: `${workingRoot}/.capybara/tasks/${id}.out`. */
  outputPath: string;
  startedAt: Date;
  deadlineAt: Date;
  retainUntil: Date;
}

/** {@link BackgroundTaskStore.reserveManaged}'s answer. */
export type ManagedReservation =
  | { kind: "reserved"; row: BackgroundTaskRow }
  /** The same run call reserved before (a retry): its persisted identity is reused as it is. */
  | { kind: "existing"; row: BackgroundTaskRow }
  | { kind: "full" };

const toRow = (r: Selectable<BackgroundTasksTable>): BackgroundTaskRow => ({
  id: r.id,
  orgId: r.org_id,
  conversationId: r.conversation_id,
  sandboxConversationId: r.sandbox_conversation_id,
  deviceId: r.device_id,
  runId: r.run_id,
  callId: r.call_id,
  triggerAccountId: r.trigger_account_id,
  description: r.description,
  command: r.command,
  outputPath: r.output_path,
  status: r.status,
  lostReason: r.lost_reason,
  exitCode: r.exit_code,
  startedAt: new Date(r.started_at),
  finishedAt: r.finished_at === null ? null : new Date(r.finished_at),
  deadlineAt: new Date(r.deadline_at),
  sandboxCreatedAt: r.sandbox_created_at === null ? null : new Date(r.sandbox_created_at),
  readOffset: Number(r.read_offset),
  stoppingAt: r.stopping_at === null ? null : new Date(r.stopping_at),
  launchState: r.launch_state,
  operationId: r.operation_id,
  workingRoot: r.working_root,
  retainUntil: r.retain_until === null ? null : new Date(r.retain_until),
  taskTag: r.task_tag,
  executionRef: r.execution_ref,
  instanceId: r.instance_id,
  instanceGeneration: r.instance_generation,
  cancelRequestedAt: r.cancel_requested_at === null ? null : new Date(r.cancel_requested_at),
  cancelRequestedBy: r.cancel_requested_by,
  cancelFailure: r.cancel_failure,
  cancelFailureDetail: r.cancel_failure_detail,
});

/**
 * How long a stop's claim holds: a claim older than this is abandoned (its stopper died), so the
 * poller checks the task again and another stop may claim it. Longer than any stop takes (the
 * lease wait, the SIGTERM grace, the kill and the tail).
 */
export const STOP_CLAIM_TTL_MS = 5 * 60_000;

/** A condition: the row is not claimed by a live stop. */
const unclaimed = sql<boolean>`(stopping_at IS NULL OR stopping_at < now() - ${STOP_CLAIM_TTL_MS}::integer * interval '1 millisecond')`;

/**
 * Background Bash tasks (spec §4.1): one `capybara.background_tasks` row per command started with
 * `run_in_background`. The store only reads and writes rows; the launch, the poller and the tools
 * that drive them are other providers.
 *
 * A launch reserves its managed row ({@link BackgroundTaskStore.reserveManaged}: `running`,
 * `pending`) before the start is dispatched; the operation facade then moves its durable launch
 * state. The poller fails abandoned pending reservations.
 */
@Injectable()
export class BackgroundTaskStore {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(BackgroundLaunchLock) private readonly launchLock: BackgroundLaunchLock,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  /**
   * Reserves a managed launch (permission runtime cutover phase 8.2) under the root conversation's
   * launch lock, before anything is dispatched: the task id, its stable operation id, the
   * working root, the absolute artifact path, the deadline and the retention deadline. A retry of
   * the same run call (same `runId` / `callId`) gets the row it reserved before, unchanged, so the
   * start input and its hash stay the same; it never takes a second slot of `maxTasks`.
   */
  @Transactional()
  async reserveManaged(row: ManagedTaskReservation, maxTasks: number): Promise<ManagedReservation> {
    await this.launchLock.lock(row.sandboxConversationId);
    // org-filter: launch reservation keyed by the launching run's run id and call id (kernel-
    // supplied by the Bash tool call)
    const previous = await this.db
      .selectFrom("background_tasks")
      .selectAll()
      .where("run_id", "=", row.runId)
      .where("call_id", "=", row.callId)
      .where("operation_id", "is not", null)
      .executeTakeFirst();
    if (previous) return { kind: "existing", row: toRow(previous) };
    if ((await this.countRunning(row.sandboxConversationId)) >= maxTasks) return { kind: "full" };
    const inserted = await this.db
      .insertInto("background_tasks")
      .values({
        id: row.id,
        org_id: row.orgId,
        conversation_id: row.conversationId,
        sandbox_conversation_id: row.sandboxConversationId,
        device_id: row.deviceId,
        run_id: row.runId,
        call_id: row.callId,
        trigger_account_id: row.triggerAccountId,
        description: row.description,
        command: row.command,
        output_path: row.outputPath,
        started_at: row.startedAt,
        deadline_at: row.deadlineAt,
        sandbox_created_at: null,
        launch_state: "pending",
        operation_id: row.operationId,
        working_root: row.workingRoot,
        retain_until: row.retainUntil,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { kind: "reserved", row: toRow(inserted) };
  }

  /**
   * Fails a managed reservation that provably never dispatched (`pending`): `failed`, `terminal`,
   * when `executionId` is still the run's current execution claim.
   * A dispatched row is never failed here: a null reference is no proof that nothing launched.
   */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async failManagedPreEffect(id: string, reason: string, executionId: string): Promise<boolean> {
    const r = await this.db
      .updateTable("background_tasks")
      .set({
        status: "failed",
        launch_state: "terminal",
        finished_at: sql<Date>`now()`,
        lost_reason: reason,
        stopping_at: null,
      })
      .where("id", "=", id)
      .where("status", "=", "running")
      .where("launch_state", "=", "pending")
      // only the run's current execution claim settles it: a stale one never fails the retry
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("runs")
            .select("runs.id")
            .whereRef("runs.id", "=", "background_tasks.run_id")
            .where("runs.execution_id", "=", executionId),
        ),
      )
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  /**
   * Claims a running task for a stop (`stopping_at`): false when it is no longer running or another
   * live stop claimed it ({@link STOP_CLAIM_TTL_MS}). While claimed the poller leaves it alone.
   */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async claimStop(id: string): Promise<boolean> {
    const r = await this.db
      .updateTable("background_tasks")
      .set({ stopping_at: sql<Date>`now()` })
      .where("id", "=", id)
      .where("status", "=", "running")
      .where(unclaimed)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }

  /** Gives up a stop's claim (the stop failed while the sandbox runs: the task keeps running). */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async releaseStop(id: string): Promise<void> {
    await this.db
      .updateTable("background_tasks")
      .set({ stopping_at: null })
      .where("id", "=", id)
      .where("status", "=", "running")
      .execute();
  }

  /**
   * Finishes as `failed` (`lost_reason` `launch_abandoned`) every reservation that started before
   * `before`, never dispatched (still pending)
   * and is not claimed by a live stop: the launch that reserved it died (a crashed replica). A
   * stop's claim older than {@link STOP_CLAIM_TTL_MS} does not hold it: a stop only claims a
   * reservation and leaves the rest to the launch, so a dead launch would keep it (and its slot of
   * `maxTasks`) forever. Conditional on `pending`, so a dispatch at that moment wins. No
   * `background_task_finished` event: the command never started and the model never saw its id.
   * Returns the rows it finished (their owner and sandbox conversations, for the caller's
   * `changed: "background"` frames).
   */
  // org-filter: deployment-wide background-task poller sweep across all orgs; each row is
  // handled in its own org
  async failAbandonedLaunches(
    before: Date,
  ): Promise<{ id: string; conversationId: string; sandboxConversationId: string }[]> {
    return asPlatform("deployment-wide background-task poller sweep across all orgs", async () => {
      const r = await this.db
        .updateTable("background_tasks")
        .set({
          status: "failed",
          finished_at: sql<Date>`now()`,
          lost_reason: "launch_abandoned",
          stopping_at: null,
          // a managed reservation that never dispatched settles; dispatch is conditional on
          // `pending`, so a launch racing this update either wins or is refused before effects
          launch_state: "terminal",
        })
        .where("status", "=", "running")
        // never a dispatched, acknowledged or cancel-pending managed task
        .where("launch_state", "=", "pending")
        .where(unclaimed)
        .where("started_at", "<", before)
        .returning(["id", "conversation_id", "sandbox_conversation_id"])
        .execute();
      return r.map((x) => ({
        id: x.id,
        conversationId: x.conversation_id,
        sandboxConversationId: x.sandbox_conversation_id,
      }));
    });
  }

  /** The managed task launched by start operation `operationId`, if its row still exists. */
  // org-filter: by start operation id read from the kernel-written operation intent
  async byOperation(operationId: string): Promise<BackgroundTaskRow | undefined> {
    const r = await this.db
      .selectFrom("background_tasks")
      .selectAll()
      .where("operation_id", "=", operationId)
      .executeTakeFirst();
    return r === undefined ? undefined : toRow(r);
  }

  /**
   * A finished managed task whose owed cancellation was later established by its exact ref (the
   * revoke worker): its record becomes `terminal`. Its finish and event stay as they were.
   */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async settleOwedCancel(id: string): Promise<void> {
    await this.db
      .updateTable("background_tasks")
      .set({ launch_state: "terminal" })
      .where("id", "=", id)
      .where("status", "<>", "running")
      .where("launch_state", "=", "cancel-pending")
      .execute();
  }

  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  async get(id: string): Promise<BackgroundTaskRow | undefined> {
    const r = await this.db
      .selectFrom("background_tasks")
      .where("operation_id", "is not", null)
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return r === undefined ? undefined : toRow(r);
  }

  /** The running tasks of one root conversation's tree, oldest first. */
  // org-filter: by conversation id the caller already resolved in its org (the tool call's
  // conversation, TasksService.scope(orgId, ...), or a kernel launch / deletion path)
  async runningIn(sandboxConversationId: string): Promise<BackgroundTaskRow[]> {
    const rows = await this.db
      .selectFrom("background_tasks")
      .where("operation_id", "is not", null)
      .selectAll()
      .where("sandbox_conversation_id", "=", sandboxConversationId)
      .where("status", "=", RUNNING_TASK_STATUS)
      .orderBy("started_at", "asc")
      .orderBy("id", "asc")
      .execute();
    return rows.map(toRow);
  }

  async ownsDevice(task: BackgroundTaskRow) {
    const root = await deviceRoot(this.db.db, task.orgId, task.conversationId);
    return (
      !!root &&
      root.id === task.sandboxConversationId &&
      root.device_policy !== "none" &&
      !!task.deviceId &&
      root.device_id === task.deviceId
    );
  }
  /**
   * Every running acknowledged managed task with no live stop claim, oldest first: what the
   * poller checks by exact status.
   */
  // org-filter: deployment-wide background-task poller sweep across all orgs; each row is
  // handled in its own org
  async runningManaged(): Promise<BackgroundTaskRow[]> {
    return asPlatform("deployment-wide background-task poller sweep across all orgs", async () => {
      const rows = await this.db
        .selectFrom("background_tasks")
        .selectAll()
        .where("status", "=", "running")
        .where("launch_state", "=", "acknowledged")
        .where("execution_ref", "is not", null)
        .where(unclaimed)
        .orderBy("started_at", "asc")
        .orderBy("id", "asc")
        .execute();
      return rows.map(toRow);
    });
  }

  /**
   * The running managed tasks that owe an exact stop (`cancel-pending` with a ref, no live stop
   * claim), least recently attempted first. A task whose recorded instance is suspended is left
   * out: a stop never resumes it, so it cannot progress there.
   */
  // org-filter: deployment-wide background-task poller sweep across all orgs; each row is
  // handled in its own org
  async owedCancels(): Promise<BackgroundTaskRow[]> {
    return asPlatform("deployment-wide background-task poller sweep across all orgs", async () => {
      const rows = await this.db
        .selectFrom("background_tasks")
        .selectAll("background_tasks")
        .leftJoin("device_instances", "device_instances.device_id", "background_tasks.device_id")
        .where("background_tasks.status", "=", "running")
        .where("background_tasks.launch_state", "=", "cancel-pending")
        .where("background_tasks.execution_ref", "is not", null)
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("sandbox_operation_intents as i")
                .select("i.operation_id")
                .whereRef("i.org_id", "=", "background_tasks.org_id")
                .whereRef("i.operation_id", "=", "background_tasks.operation_id")
                .where((eb) => eb.or([eb("i.revoke_attempt", ">", 0), eb("i.legacy", "=", true)])),
            ),
          ),
        )
        .where(
          sql<boolean>`(background_tasks.stopping_at IS NULL OR background_tasks.stopping_at < now() - ${STOP_CLAIM_TTL_MS}::integer * interval '1 millisecond')`,
        )
        .where(
          sql<boolean>`NOT (device_instances.status IS NOT DISTINCT FROM 'suspended' AND floor(extract(epoch from device_instances.created_at) * 1000)::bigint::text = background_tasks.instance_generation)`,
        )
        .orderBy(sql`background_tasks.cancel_attempted_at ASC NULLS FIRST`)
        .orderBy("background_tasks.started_at", "asc")
        .orderBy("background_tasks.id", "asc")
        .execute();
      return rows.map(toRow);
    });
  }

  /** Records that an exact stop of the task is being attempted now (its owed-stop turn moves back). */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async noteCancelAttempt(id: string): Promise<void> {
    await this.db
      .updateTable("background_tasks")
      .set({ cancel_attempted_at: sql<Date>`now()` })
      .where("id", "=", id)
      .execute();
  }

  /**
   * Records who asked for a running managed task's stop (the first asker is kept) and when, and
   * with `failure` why its last attempt did not settle (null: it did not fail). With
   * `release` (the stop could not settle now: the provider recorded a pending cancellation, or the
   * instance is not reachable) an acknowledged task becomes `cancel-pending` and the stop's claim
   * is given up, so the poller owes the exact stop; without, the claim stays (a task without its
   * ref yet: the dispatch binding or the acknowledgement turns the claim into the owed cancel).
   */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async requestCancel(
    id: string,
    by: CancelRequester | null,
    release: boolean,
    failure?: { kind: CancelFailure; detail: string } | null,
  ): Promise<void> {
    await this.db
      .updateTable("background_tasks")
      .set({
        cancel_requested_by: sql<CancelRequester | null>`COALESCE(cancel_requested_by, ${by}::text)`,
        cancel_requested_at: sql<Date>`COALESCE(cancel_requested_at, now())`,
        // undefined keeps the last attempt's failure (a caller that gave up learned nothing new)
        ...(failure !== undefined && {
          cancel_failure: failure?.kind ?? null,
          cancel_failure_detail: failure?.detail ?? null,
        }),
        ...(release && {
          stopping_at: null,
          launch_state: sql<BackgroundLaunchState>`CASE WHEN launch_state = 'acknowledged' THEN 'cancel-pending' ELSE launch_state END`,
        }),
      })
      .where("id", "=", id)
      .where("status", "=", "running")
      .where("operation_id", "is not", null)
      .execute();
  }

  /**
   * Records a running acknowledged task's stop as owed before the device is asked (intent first):
   * the asker is kept (the first one wins) and the task becomes `cancel-pending`, while the stop's
   * claim (`stopping_at`) stays. A stop that settles finishes the task; one that cannot settle now
   * releases the claim ({@link requestCancel}), and the poller delivers the owed stop. A stop
   * whose replica died leaves the same record: the claim expires and the poller delivers it.
   */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async oweCancel(id: string, by: CancelRequester | null): Promise<void> {
    const task = await this.db
      .updateTable("background_tasks")
      .set({
        cancel_requested_by: sql<CancelRequester | null>`COALESCE(cancel_requested_by, ${by}::text)`,
        cancel_requested_at: sql<Date>`COALESCE(cancel_requested_at, now())`,
        launch_state: sql<BackgroundLaunchState>`CASE WHEN launch_state IN ('acknowledged','dispatched') THEN 'cancel-pending' ELSE launch_state END`,
      })
      .where("id", "=", id)
      .where("status", "=", "running")
      .where("operation_id", "is not", null)
      .returning(["org_id", "operation_id"])
      .executeTakeFirst();
    if (!task?.operation_id) return;
    // The caller may disappear before its first attempt returns. The worker adopts the stop
    // only if the exact task still owes it; a verified finish makes this delayed job a no-op.
    const running = await this.db
      .selectFrom("sandbox_operation_intents")
      .select("operation_id")
      .where("operation_id", "=", task.operation_id)
      .where("org_id", "=", task.org_id)
      .where("state", "in", ["background-running", "dispatching", "started-or-unknown"])
      .where("legacy", "=", false)
      .executeTakeFirst();
    if (running)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: OPERATION_REVOKE,
        jobId: `${OPERATION_REVOKE}-${task.operation_id}-stop`,
        orgId: task.org_id,
        data: { orgId: task.org_id, operationId: task.operation_id, attempt: 0 },
        runAt: new Date(Date.now() + 30_000),
      });
  }

  /**
   * The running tasks whose start operation was bound to `machineId` of the device, once that
   * machine is revoked (none while it is still active), oldest first.
   */
  async runningOnRevokedMachine(
    orgId: string,
    deviceId: string,
    machineId: string,
  ): Promise<BackgroundTaskRow[]> {
    const rows = await this.db
      .selectFrom("background_tasks as t")
      .innerJoin("sandbox_operation_intents as i", (j) =>
        j.onRef("i.org_id", "=", "t.org_id").onRef("i.operation_id", "=", "t.operation_id"),
      )
      .innerJoin("device_machines as m", (j) =>
        j
          .onRef("m.org_id", "=", "t.org_id")
          .onRef("m.device_id", "=", "t.device_id")
          .onRef("m.id", "=", "i.instance_machine_id"),
      )
      .selectAll("t")
      .where("t.org_id", "=", orgId)
      .where("t.device_id", "=", deviceId)
      .where("t.status", "=", "running")
      .where("i.instance_machine_id", "=", machineId)
      .where("m.revoked_at", "is not", null)
      .orderBy("t.started_at", "asc")
      .orderBy("t.id", "asc")
      .execute();
    return rows.map(toRow);
  }

  /** The running tasks one conversation owns (not those of its sub-agents), oldest first. */
  // org-filter: by conversation id the caller already resolved in its org (the tool call's
  // conversation, TasksService.scope(orgId, ...), or a kernel launch / deletion path)
  async runningOwnedBy(conversationId: string): Promise<BackgroundTaskRow[]> {
    const rows = await this.db
      .selectFrom("background_tasks")
      .where("operation_id", "is not", null)
      .selectAll()
      .where("conversation_id", "=", conversationId)
      .where("status", "=", "running")
      .orderBy("started_at", "asc")
      .orderBy("id", "asc")
      .execute();
    return rows.map(toRow);
  }

  /**
   * The finished tasks one conversation owns (not those of its sub-agents), the most recently
   * finished first, at most `limit` of them, with how many it owns in all (`TaskList`).
   */
  // org-filter: by conversation id the caller already resolved in its org (the tool call's
  // conversation, TasksService.scope(orgId, ...), or a kernel launch / deletion path)
  async finishedOwnedBy(
    conversationId: string,
    limit: number,
  ): Promise<{ rows: BackgroundTaskRow[]; total: number }> {
    const [rows, count] = await Promise.all([
      this.db
        .selectFrom("background_tasks")
        .where("operation_id", "is not", null)
        .selectAll()
        .where("conversation_id", "=", conversationId)
        .where("status", "<>", "running")
        .orderBy("finished_at", "desc")
        .orderBy("id", "desc")
        .limit(limit)
        .execute(),
      this.db
        .selectFrom("background_tasks")
        .where("operation_id", "is not", null)
        .select((eb) => eb.fn.countAll().as("n"))
        .where("conversation_id", "=", conversationId)
        .where("status", "<>", "running")
        .executeTakeFirstOrThrow(),
    ]);
    return { rows: rows.map(toRow), total: Number(count.n) };
  }

  /** The running tasks of one root conversation's tree (what `maxTasks` limits). */
  // org-filter: by conversation id the caller already resolved in its org (the tool call's
  // conversation, TasksService.scope(orgId, ...), or a kernel launch / deletion path)
  async countRunning(sandboxConversationId: string): Promise<number> {
    const r = await this.db
      .selectFrom("background_tasks")
      .where("operation_id", "is not", null)
      .select((eb) => eb.fn.countAll().as("n"))
      .where("sandbox_conversation_id", "=", sandboxConversationId)
      .where("status", "=", "running")
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** The tasks owned by any of the conversations, newest first. */
  // org-filter: by conversation id the caller already resolved in its org (the tool call's
  // conversation, TasksService.scope(orgId, ...), or a kernel launch / deletion path)
  async listFor(conversationIds: string[]): Promise<BackgroundTaskRow[]> {
    if (conversationIds.length === 0) return [];
    const rows = await this.db
      .selectFrom("background_tasks")
      .where("operation_id", "is not", null)
      .selectAll()
      .where("conversation_id", "in", conversationIds)
      .orderBy("started_at", "desc")
      .orderBy("id", "desc")
      .execute();
    return rows.map(toRow);
  }

  /**
   * Conditional `running` to a final status; no row when the task was no longer running (another
   * path finished it first), or, with `opts.unclaimed` (the poller), when a live stop claimed it.
   * The returned requester is the one recorded when the conditional update won.
   */
  @Transactional({ propagation: "mandatory" })
  async finish(
    id: string,
    to: {
      status: Exclude<BackgroundTaskStatus, "running">;
      exitCode?: number | null;
      lostReason?: string;
    },
    opts: { unclaimed?: boolean; launchState: "terminal" | "cancel-pending" },
  ): Promise<{ cancel_requested_by: CancelRequester | null } | undefined> {
    // org-filter: by task id: callers check ownership first (ownedTask: the calling
    // conversation; TasksService.owned: org and conversation scope) or pass the id of a row
    // they already read
    let q = this.db
      .updateTable("background_tasks")
      .set({
        status: to.status,
        finished_at: sql<Date>`now()`,
        exit_code: to.exitCode ?? null,
        lost_reason: to.lostReason ?? null,
        stopping_at: null,
        // a managed task's settlement: `terminal` only on verified evidence; an uncertain end
        // (lost) keeps its owed cancellation record
        launch_state: opts.launchState,
      })
      .where("id", "=", id)
      .where("status", "=", "running");
    if (opts.unclaimed) q = q.where(unclaimed);
    return q.returning("cancel_requested_by").executeTakeFirst();
  }

  /** Moves the read offset forward only (a concurrent reader never moves it back). */
  // org-filter: by task id: callers check ownership first (ownedTask: the calling conversation;
  // TasksService.owned: org and conversation scope) or pass the id of a row they already read
  @Transactional()
  async advanceOffset(id: string, to: number): Promise<void> {
    await this.db
      .updateTable("background_tasks")
      .set({ read_offset: to })
      .where("id", "=", id)
      .where(sql<boolean>`read_offset < ${to}`)
      .execute();
  }

  /**
   * Deletes finished tasks that ended before `before`; a running one is never deleted, nor a
   * managed record whose launch or cancellation is still uncertain (only settled
   * `terminal` rows go).
   */
  // org-filter: deployment-wide retention sweep across all orgs (finished rows past their age)
  async pruneFinished(before: Date): Promise<number> {
    return asPlatform("deployment-wide retention sweep across all orgs", async () => {
      const r = await this.db
        .deleteFrom("background_tasks")
        .where("status", "<>", "running")
        .where("launch_state", "=", "terminal")
        .where("finished_at", "<", before)
        .executeTakeFirst();
      return Number(r.numDeletedRows);
    });
  }
}
