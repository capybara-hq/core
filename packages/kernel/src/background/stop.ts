import {
  isDeviceOfflineError,
  isDeviceRequestNotSent,
  isDialInAnswerTimeoutError,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import type { ResumeStopProof } from "../sandbox/operation-revoke.js";
import { isDeviceProgramRestarted } from "../sandbox/request-not-sent.js";
import { type IfRunningResult, SandboxService } from "../sandbox/sandbox.service.js";
import { type BackgroundFinish, BackgroundTaskFinisher, stoppedByOpts } from "./finish.js";
import {
  exactRefOf,
  LAST_LINES_UNAVAILABLE,
  lastLinesByRef,
  MANAGED_STOP_GRACE_MS,
  onManagedInstance,
  stopEnd,
  summaryLines,
} from "./managed.js";
import {
  type BackgroundTaskRow,
  BackgroundTaskStore,
  type CancelFailure,
  type CancelRequester,
} from "./store.js";

/**
 * The most one exact stop attempt of a managed task may take: the wait for the instance's lease,
 * the device's stop with its five-second grace, and the tail. A device that has not answered by
 * then (its machine offline or silent, a busy lease) does not hold the person, the tool or the
 * poll: the stop stays owed (`cancel-pending`) and the poller attempts it again.
 */
export const STOP_ATTEMPT_TIMEOUT_MS = 20_000;

/** The longest failure message kept on the row for the model and the logs. */
const FAILURE_DETAIL_MAX = 300;

/**
 * Whether `err` (or an error in its `cause` chain: an unknown outcome wraps the transport's error)
 * says the device's machine did not take or answer the request: not connected, gone away or
 * reconnected mid-request, its program restarted, silent past the deadline, or the request never
 * sent. Recognized by the SDK's recognizers (by name and tag, so a provider's own SDK copy
 * matches), never by `instanceof`.
 */
export function isUnreachable(err: unknown): boolean {
  for (let e = err, depth = 0; e instanceof Error && depth < 5; depth++) {
    if (
      isDeviceOfflineError(e) ||
      isDialInAnswerTimeoutError(e) ||
      isDeviceRequestNotSent(e) ||
      isDeviceProgramRestarted(e) ||
      e.name === "DialInConnectionChangedError"
    )
      return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Why one stop attempt did not settle, or undefined when the caller gave up (that says nothing
 * about the device, so the last attempt's failure is kept).
 */
export function attemptFailure(
  err: unknown,
  attemptTimedOut: boolean,
  callerAborted: boolean,
): { kind: CancelFailure; detail: string } | undefined {
  if (callerAborted) return undefined;
  const message = err instanceof Error ? err.message : String(err);
  const detail =
    message.length > FAILURE_DETAIL_MAX ? `${message.slice(0, FAILURE_DETAIL_MAX)}…` : message;
  if (attemptTimedOut)
    return {
      kind: "unreachable",
      detail: "the device did not answer within the stop attempt's time limit",
    };
  if (isUnreachable(err)) return { kind: "unreachable", detail };
  return { kind: "failed", detail };
}

/**
 * Test seam (`KernelOverride`): a shorter {@link STOP_ATTEMPT_TIMEOUT_MS}, read at every attempt.
 */
export const BACKGROUND_STOP_ATTEMPT_MS = Symbol("BACKGROUND_STOP_ATTEMPT_MS");

/**
 * Why a task is stopped. `revoked`: the cancellation a revocation owes (its finish may wake the
 * conversation, unless a stop asked for it before: that asker's rule holds).
 */
export type StopReason = "tool" | "person" | "subagent_end" | "conversation_deleted" | "revoked";

/** How a task whose sandbox is not running ends (`ifRunning`'s `not_running` status). */
export function notRunningAs(status: string): BackgroundFinish {
  return {
    status: "lost",
    lostReason: status === "suspended" ? "sandbox_suspended" : "sandbox_gone",
  };
}

/** A task found in another sandbox instance (a rebuild): its processes are gone with the old one. */
export const RECREATED: BackgroundFinish = {
  status: "lost",
  lostReason: "sandbox_recreated",
};

/**
 * Stops background tasks (spec 2026-11-05-background-bash-design §2.3, §4.3, permission runtime
 * cutover phase 8.3): a managed task by its exact ref on its exact instance only, through
 * `SandboxService.ifRunning` (it never creates or resumes a sandbox).
 */
@Injectable()
export class BackgroundTaskStopper {
  constructor(
    @Inject(BackgroundTaskStore)
    private readonly store: Pick<
      BackgroundTaskStore,
      | "get"
      | "runningOwnedBy"
      | "runningIn"
      | "claimStop"
      | "releaseStop"
      | "requestCancel"
      | "oweCancel"
      | "noteCancelAttempt"
    >,
    @Inject(BackgroundTaskFinisher) private readonly finisher: BackgroundTaskFinisher,
    @Inject(SandboxService) private readonly sandbox: Pick<SandboxService, "ifRunning">,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Optional()
    @Inject(BACKGROUND_STOP_ATTEMPT_MS)
    private readonly attemptMs: () => number = () => STOP_ATTEMPT_TIMEOUT_MS,
  ) {}

  /**
   * Stops `task` and returns its row afterwards. A task that is no longer running, or that another
   * live stop already claimed, is returned as it is now.
   *
   * The stop first claims the task (`stopping_at`), so the poller leaves it alone while the stop
   * takes effect and the stop's finish is its only one. A stop that loses the claim to another
   * live stop still records its asker on a managed task, so the later finish keeps their wake
   * rule. A managed task's stop is owed before the device is asked and never throws for
   * the device: one that cannot settle within its attempt stays owed (`cancel-pending`, why in
   * `cancelFailure`) for the poller. A malformed ref and a
   * failed write give the claim up and throw, the task staying `running`. `how.reported`: the
   * caller's own result tells the model this finish (a managed task's cancellation settled from a
   * TaskOutput read).
   */
  async stop(
    task: BackgroundTaskRow,
    why: StopReason,
    signal?: AbortSignal,
    how: { reported?: boolean } = {},
  ): Promise<BackgroundTaskRow> {
    if (!(await this.store.claimStop(task.id))) {
      // another live stop holds the claim (a poller attempt, a second click): this asker's wake
      // rule still holds for the finish whoever settles it
      if (why !== "revoked") await this.store.requestCancel(task.id, why, false);
      return (await this.store.get(task.id)) ?? task;
    }
    // read after the claim: an acknowledgement recording the ref before the claim is seen here,
    // one recording it after sees the claim (both are single-row updates of the same row)
    const cur = (await this.store.get(task.id)) ?? task;
    return this.stopManaged(cur, why, signal, how.reported);
  }

  /**
   * A managed task's stop (permission runtime cutover phase 8.3), claimed by {@link stop}: by its
   * exact ref on its exact instance only, with the five-second grace. The provider's atomically
   * claimed outcome decides the finish: `already-exited` keeps the natural exit, `stopped` is
   * stopped, `lost` is lost (the uncertainty retained), `cancel-pending` writes no finish (the
   * task stays running `cancel-pending`, the claim released, so the poller owes the exact stop
   * again). A task without its ref yet keeps the claim: its dispatch binding settles it unlaunched,
   * or its acknowledgement attaches the ref to an owed cancellation. An instance that is not
   * running (never resumed) or was replaced leaves the cancellation owed. Who asked is recorded,
   * so a later finish keeps their wake rule.
   */
  /**
   * `conversation_deleted` when the task's conversation, its tree's root (the device's
   * conversation, a sub-agent's root) or its org is deleted or gone, else null.
   */
  private async deletedConversationStop(cur: BackgroundTaskRow): Promise<CancelRequester | null> {
    const ids = [...new Set([cur.conversationId, cur.sandboxConversationId])];
    const [conversations, org] = await Promise.all([
      this.db.db
        .selectFrom("conversations")
        .select(["id", "deleted_at"])
        .where("id", "in", ids)
        .where("org_id", "=", cur.orgId)
        .execute(),
      this.db.db
        .selectFrom("orgs")
        .select("deleted_at")
        .where("id", "=", cur.orgId)
        .executeTakeFirst(),
    ]);
    const live = conversations.filter((c) => c.deleted_at === null).length;
    return live < ids.length || org === undefined || org.deleted_at !== null
      ? "conversation_deleted"
      : null;
  }

  /**
   * A managed task whose start was never confirmed (no ref) and whose exact operation revoke the
   * provider acknowledged: the operation is tombstoned and any execution it owned cancelled
   * (`revokeOperation`), a verified end. The task finishes `stopped` with its asker's wake rule,
   * instead of running until its retention expires (#765). Its record stays `cancel-pending`: a
   * ref attached later still owes the exact stop by that ref, and the retention expiry settles a
   * record that never gets one.
   */
  async settleRevokedUnconfirmed(task: BackgroundTaskRow): Promise<void> {
    const cur = (await this.store.get(task.id)) ?? task;
    if (cur.status !== "running" || cur.executionRef !== null) return;
    if (cur.launchState !== "dispatched" && cur.launchState !== "cancel-pending") return;
    await this.finishRevoked(cur, { status: "stopped" });
  }

  /** Destruction proves the execution ended, but gives no exit status or output. */
  async settleDestroyed(task: BackgroundTaskRow): Promise<void> {
    const cur = await this.store.get(task.id);
    if (cur?.status === "running")
      await this.finishRevoked(cur, { status: "lost", lostReason: "sandbox_gone" });
  }

  /** The provider already established the exact end under the pre-resume lease. */
  async settleResumeExit(
    task: BackgroundTaskRow,
    result: Extract<ResumeStopProof, { ref: object }>["result"],
  ): Promise<void> {
    if (task.status !== "running") return;
    const end = stopEnd(result);
    if (!end) throw new Error("Expected a confirmed background stop or exit");
    const by = task.cancelRequestedBy ?? (await this.deletedConversationStop(task));
    await this.finisher.finish(task, end, LAST_LINES_UNAVAILABLE, false, stoppedByOpts(by));
  }

  /** Called inside the exhausted operation's dead-letter transaction, under its row lock. */
  async settleStopUnconfirmed(task: BackgroundTaskRow): Promise<void> {
    // A reservation still pending dispatch cannot have started a process.
    if (task.status === "running" && task.launchState !== "pending")
      await this.finishRevoked(task, { status: "lost", lostReason: "stop_unconfirmed" });
  }

  private async finishRevoked(cur: BackgroundTaskRow, to: BackgroundFinish): Promise<void> {
    const by = cur.cancelRequestedBy ?? (await this.deletedConversationStop(cur));
    await this.finisher.finish(cur, to, "", false, {
      ...stoppedByOpts(by),
      keepOwed: true,
    });
  }

  private async stopManaged(
    cur: BackgroundTaskRow,
    why: StopReason,
    signal: AbortSignal | undefined,
    reportedHere: boolean | undefined,
  ): Promise<BackgroundTaskRow> {
    if (cur.status !== "running") return cur;
    const asker: CancelRequester | null = why === "revoked" ? null : why;
    // the first asker's wake rule holds for the finish, whoever applies the stop; a revocation
    // that wins the race against its conversation's deletion stop is still the deletion's (its
    // finish must never wake anything)
    const by = cur.cancelRequestedBy ?? asker ?? (await this.deletedConversationStop(cur));
    if (cur.executionRef === null) {
      if (asker !== null) await this.store.requestCancel(cur.id, asker, false);
      return (await this.store.get(cur.id)) ?? cur;
    }
    // `reportedHere`: the caller's own result tells the model this finish (a TaskOutput read)
    const reported = reportedHere ?? (by === "tool" && why === "tool");
    const opts = stoppedByOpts(by);
    const pending = async (failure: { kind: CancelFailure; detail: string } | null | undefined) => {
      await this.store.requestCancel(cur.id, asker, true, failure);
      return (await this.store.get(cur.id)) ?? cur;
    };
    try {
      exactRefOf(cur);
      // intent first: from here on the stop is owed whatever happens to this attempt (the device
      // offline or silent, this replica gone); the claim keeps the poller away while it runs
      await this.store.oweCancel(cur.id, asker);
    } catch (err) {
      // a malformed ref is never used and owes nothing (the poller skips it too); a failed write
      // recorded nothing: either way the claim is given up and the caller hears why
      await this.store
        .releaseStop(cur.id)
        .catch((e: unknown) =>
          this.log.warn("cannot release a background task stop", { taskId: cur.id, err: e }),
        );
      throw err;
    }
    const timeout = AbortSignal.timeout(this.attemptMs());
    // abort-any(rare): once per background task stop attempt
    const attempt = AbortSignal.any([...(signal ? [signal] : []), timeout]);
    let r: IfRunningResult<{ to: BackgroundFinish | null; lastLines: string }>;
    try {
      await this.store.noteCancelAttempt(cur.id);
      r = await onManagedInstance(
        this.sandbox.ifRunning.bind(this.sandbox),
        cur,
        async (bg, h, ref, sig) => {
          const to = stopEnd(
            await bg.stop(h, ref, { graceMs: MANAGED_STOP_GRACE_MS, signal: sig }),
          );
          // once the provider claimed the outcome it stands: a failed tail only loses the lines
          const lines = to === null ? "" : summaryLines(await lastLinesByRef(bg, h, ref, sig));
          return { to, lastLines: lines };
        },
        attempt,
      );
    } catch (err) {
      // the device could not take the stop now (its machine offline or silent past the attempt's
      // limit, a provider error) or the caller gave up: the stop stays owed and the claim is
      // released, so the poller attempts it again; the task's own time limit still ends it on
      // the device
      const failure = attemptFailure(
        err,
        timeout.aborted && !signal?.aborted,
        signal?.aborted === true,
      );
      this.log.warn("a background task stop did not settle; it stays owed", {
        taskId: cur.id,
        failure: failure?.kind ?? "caller_aborted",
        err,
      });
      return pending(failure);
    }
    if (r.kind === "ran") {
      // the device recorded the cancellation and applies it later: nothing failed
      if (r.value.to === null) return pending(null);
      await this.finisher.finish(cur, r.value.to, r.value.lastLines, reported, opts);
    } else if (r.kind === "not_running") {
      // never resumed for a stop: a suspended instance keeps the cancellation owed; a missing or
      // destroyed one is lost like an acknowledged task's (the uncertain record is retained)
      if (r.status === "suspended") return pending(null);
      await this.finisher.finish(cur, notRunningAs(r.status), "", reported, opts);
    } else {
      await this.finisher.finish(cur, RECREATED, "", reported, opts);
    }
    return (await this.store.get(cur.id)) ?? cur;
  }

  /**
   * After a sub-agent run ended (spec §4.3): stops the running tasks of `conversationId` when it
   * is a sub-agent's conversation; any other conversation is left alone. With `runId`, only the
   * tasks that run started (a fork child's run: a later run of the same child keeps its own when
   * an older run's end is handled late); without, all of them (a stopped background child, agent
   * map spec §6). Their finish is marked `stoppedBy: "subagent_end"`, so it never wakes the child.
   * Never throws (see {@link stopAll}).
   */
  async stopSubagentTasks(conversationId: string, runId?: string): Promise<void> {
    try {
      // org-filter: conversationId is kernel-supplied (the run that just ended), not caller input
      const conv = await this.db
        .selectFrom("conversations")
        .select("kind")
        .where("id", "=", conversationId)
        .executeTakeFirst();
      if (conv?.kind !== "subagent") return;
      const tasks = (await this.store.runningOwnedBy(conversationId)).filter(
        (t) => runId === undefined || t.runId === runId,
      );
      await this.stopAll(tasks, "subagent_end");
    } catch (err) {
      this.log.warn("cannot stop the background tasks of a finished sub-agent run", {
        conversationId,
        runId,
        err,
      });
    }
  }

  /**
   * Before a conversation is deleted: stops every running task in its sandbox (its own and its
   * sub-agents'). Never throws (see {@link stopAll}).
   */
  async stopForDeletedConversation(conversationId: string): Promise<void> {
    try {
      await this.stopAll(await this.store.runningIn(conversationId), "conversation_deleted");
    } catch (err) {
      this.log.warn("cannot stop the background tasks of a deleted conversation", {
        conversationId,
        err,
      });
    }
  }

  /**
   * Stops `tasks` side by side. A stop that fails while the sandbox runs leaves its task running
   * (logged): a managed task stays owed to the poller and ends at its own deadline at the latest;
   * a managed cancellation stays owed until its exact execution ends
   * (no deadline ends it in the kernel's view).
   */
  private async stopAll(tasks: BackgroundTaskRow[], why: StopReason): Promise<void> {
    await Promise.all(
      tasks.map(async (t) => {
        try {
          await this.stop(t, why);
        } catch (err) {
          this.log.warn("cannot stop a background task; it keeps running", { taskId: t.id, err });
        }
      }),
    );
  }
}
