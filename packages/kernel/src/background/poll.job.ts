import { Inject, Injectable } from "@nestjs/common";
import type { KernelConfig } from "../config/schema.js";
import { EventLog } from "../conversations/event-log.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { sandboxBaseTimeoutMs } from "../tools/builtins/sandbox/common.js";
import { type BackgroundFinish, BackgroundTaskFinisher } from "./finish.js";
import { LAUNCH_EXEC_TIMEOUT_MS } from "./launch.js";
import {
  commandStatus,
  exactRefOf,
  lastLinesByRef,
  onManagedInstance,
  statusEnd,
  summaryLines,
} from "./managed.js";
import { BackgroundTaskStopper, notRunningAs, RECREATED } from "./stop.js";
import { type BackgroundTaskRow, BackgroundTaskStore } from "./store.js";

/** The poll of the running background tasks (`@LockedInterval`, every `pollSeconds`). */
export const BACKGROUND_POLL_JOB = "background-task-poll";
/** The daily prune of finished background tasks older than `tools.outputRetentionDays`. */
export const BACKGROUND_PRUNE_JOB = "background-task-prune";

/** The most owed managed cancellations one poll applies (each a lease and up to a 5 s grace). */
export const MANAGED_STOPS_PER_TICK = 8;

/** The least age at which a reservation counts as abandoned, whatever the config. */
const LAUNCH_ABANDONED_FLOOR_MS = 120_000;

/**
 * A pending reservation that never dispatched older than this has lost its launch. The slowest legitimate launch
 * is the pipeline's own limit for a background `Bash` call ({@link LAUNCH_EXEC_TIMEOUT_MS} plus
 * {@link sandboxBaseTimeoutMs}: the tool timeout, `sandbox.lockWaitSeconds` and the setup margin),
 * so twice that (never under 2 minutes) leaves a wide margin: only a launching process that died
 * leaves a reservation this old.
 */
export const launchAbandonedAfterMs = (cfg: KernelConfig): number =>
  Math.max(LAUNCH_ABANDONED_FLOOR_MS, 2 * (LAUNCH_EXEC_TIMEOUT_MS + sandboxBaseTimeoutMs(cfg)));

/**
 * The worker's background task jobs (spec 2026-11-05-background-bash-design §4.3), each once per
 * tick across replicas:
 * - `background-task-poll` (every `sandbox.background.pollSeconds`): every managed task by its
 *   exact ref on its exact instance (through `SandboxService.ifRunning`, which never creates or
 *   resumes an instance); ended tasks finish through {@link BackgroundTaskFinisher}. Each poll
 *   takes and releases a lease, so `last_used_at` stays fresh and an instance with running tasks
 *   is never idle-suspended;
 * - `background-task-prune` (daily): deletes finished tasks older than `tools.outputRetentionDays`.
 */
@Injectable()
export class BackgroundTaskPollJob {
  constructor(
    @Inject(BackgroundTaskStore)
    private readonly store: Pick<
      BackgroundTaskStore,
      "ownsDevice" | "runningManaged" | "owedCancels" | "pruneFinished" | "failAbandonedLaunches"
    >,
    @Inject(BackgroundTaskFinisher) private readonly finisher: BackgroundTaskFinisher,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "publishChanged">,
    @Inject(SandboxService)
    private readonly sandbox: Pick<SandboxService, "availableFor" | "providerLoaded" | "ifRunning">,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    @Inject(BackgroundTaskStopper)
    private readonly stopper: Pick<BackgroundTaskStopper, "stop">,
  ) {}

  @LockedInterval(BACKGROUND_POLL_JOB, (cfg) => cfg.sandbox.background.pollSeconds * 1000)
  async poll(signal?: AbortSignal): Promise<void> {
    await this.pollOnce(signal);
  }

  /**
   * One poll of every running task (the body of {@link poll}); returns how many tasks finished.
   * A sandbox whose poll fails (busy, a provider error) is logged and tried again next tick.
   * First, reservations abandoned by a launch that died ({@link launchAbandonedAfterMs}) are
   * failed, so they stop holding a slot of `sandbox.background.maxTasks` (not counted in the
   * result: they never started), with a `changed: "background"` frame to their conversations.
   */
  async pollOnce(signal: AbortSignal = new AbortController().signal): Promise<number> {
    const abandoned = await this.store.failAbandonedLaunches(
      new Date(Date.now() - launchAbandonedAfterMs(this.config.get())),
    );
    if (abandoned.length > 0) {
      this.log.warn("abandoned background launches failed", { count: abandoned.length });
      // a client that listed the reservation as running refreshes (the owner and, for a
      // sub-agent's task, the conversation that owns the sandbox); a failed publish only logs
      const conversations = new Set(
        abandoned.flatMap((t) => [t.conversationId, t.sandboxConversationId]),
      );
      for (const c of conversations) await this.eventLog.publishChanged(c, "background");
    }
    const finished = await this.pollManaged(signal);
    if (finished > 0) this.log.info("background tasks finished", { count: finished });
    return finished;
  }

  /**
   * The managed tasks (permission runtime cutover phase 8.3), by exact ref only: an acknowledged
   * task's status on its exact instance (one lease per instance, never resumed; an exit or a lost
   * supervision finishes it with the exact tail's last lines), and a `cancel-pending` task's owed
   * exact stop (through the stopper, so its claim, outcome and requester's wake rule hold). A
   * malformed ref is never used; an unavailable provider leaves its tasks as they are.
   */
  private async pollManaged(signal: AbortSignal): Promise<number> {
    const groups = new Map<string, BackgroundTaskRow[]>();
    const cancels: BackgroundTaskRow[] = [];
    for (const t of [...(await this.store.runningManaged()), ...(await this.store.owedCancels())]) {
      try {
        if (!(await withOrgScope(t.orgId, () => this.store.ownsDevice(t)))) continue;
        exactRefOf(t);
      } catch (err) {
        this.log.warn("a managed background task has a malformed reference; skipped", {
          taskId: t.id,
          err,
        });
        continue;
      }
      if (t.launchState === "cancel-pending") {
        cancels.push(t);
        continue;
      }
      const key = `${t.orgId} ${t.deviceId} ${t.instanceGeneration}`;
      groups.set(key, [...(groups.get(key) ?? []), t]);
    }
    let n = 0;
    for (const tasks of groups.values()) {
      if (signal.aborted) break;
      const [first] = tasks as [BackgroundTaskRow];
      try {
        n += await withOrgScope(first.orgId, async () => {
          if (!(await this.sandbox.availableFor(first.deviceId as string, first.orgId))) return 0;
          return this.pollManagedInstance(tasks, signal);
        });
      } catch (err) {
        if (signal.aborted) break;
        this.log.warn("cannot poll managed background tasks; retrying next tick", {
          deviceId: first.deviceId,
          err,
        });
      }
    }
    return n + (await this.applyOwedStops(cancels, signal));
  }

  /**
   * The owed exact stops of one tick; returns how many tasks finished. Bounded per tick: at most
   * {@link MANAGED_STOPS_PER_TICK} stops that reach a provider, least recently attempted first (an
   * attempt moves a task to the back, so one that keeps failing never holds the head); a task whose
   * provider is not loaded takes no turn, and the rest stay owed for the next ticks. Each device's
   * stops run one after another and the devices side by side, so one silent machine costs the tick
   * at most one attempt's limit and never delays another device's stops; a device that did not
   * answer (`unreachable`) gets no further attempt this tick.
   */
  private async applyOwedStops(cancels: BackgroundTaskRow[], signal: AbortSignal): Promise<number> {
    const byDevice = new Map<string, BackgroundTaskRow[]>();
    let turns = 0;
    for (const t of cancels) {
      if (turns >= MANAGED_STOPS_PER_TICK) break;
      try {
        // revocation delivery needs the provider loaded only (not on in the org)
        const loaded = await withOrgScope(t.orgId, () =>
          this.sandbox.providerLoaded(t.deviceId as string),
        );
        if (!loaded) continue;
      } catch (err) {
        this.log.warn("cannot apply an owed background task cancellation; retrying next tick", {
          taskId: t.id,
          err,
        });
        continue;
      }
      turns++;
      const key = `${t.orgId} ${t.deviceId}`;
      byDevice.set(key, [...(byDevice.get(key) ?? []), t]);
    }
    const finished = await Promise.all(
      [...byDevice.values()].map(async (tasks) => {
        let n = 0;
        for (const t of tasks) {
          if (signal.aborted) break;
          try {
            const after = await withOrgScope(t.orgId, () =>
              this.stopper.stop(t, "revoked", signal),
            );
            if (after.status !== "running") n++;
            else if (after.cancelFailure === "unreachable") break;
          } catch (err) {
            this.log.warn("cannot apply an owed background task cancellation; retrying next tick", {
              taskId: t.id,
              err,
            });
          }
        }
        return n;
      }),
    );
    return finished.reduce((a, b) => a + b, 0);
  }

  /** The exact statuses of one instance's acknowledged managed tasks; returns how many finished. */
  private async pollManagedInstance(
    tasks: BackgroundTaskRow[],
    signal: AbortSignal,
  ): Promise<number> {
    const [first] = tasks as [BackgroundTaskRow];
    const r = await onManagedInstance(
      this.sandbox.ifRunning.bind(this.sandbox),
      first,
      async (bg, h, _ref, sig) => {
        const ends = new Map<string, { to: BackgroundFinish; lastLines: string }>();
        for (const t of tasks) {
          // one task's failing status never holds back the others of its instance
          try {
            const { ref } = exactRefOf(t);
            if (ref.instanceId !== h.id)
              throw new Error("The task belongs to another device instance");
            const to = statusEnd(await commandStatus(bg, h, ref, sig));
            if (to) {
              ends.set(t.id, {
                to,
                lastLines: summaryLines(await lastLinesByRef(bg, h, ref, sig)),
              });
            }
          } catch (err) {
            sig.throwIfAborted();
            this.log.warn("cannot read a managed background task's status; retrying next tick", {
              taskId: t.id,
              err,
            });
          }
        }
        return ends;
      },
      signal,
    );
    let n = 0;
    for (const t of tasks) {
      let end: { to: BackgroundFinish; lastLines: string } | undefined;
      if (r.kind === "ran") {
        end = r.value.get(t.id);
      } else if (r.kind === "not_running") {
        end = { to: notRunningAs(r.status), lastLines: "" };
      } else {
        end = { to: RECREATED, lastLines: "" };
      }
      // a stop that claimed the task after the read above finishes it itself
      if (end && (await this.finisher.finish(t, end.to, end.lastLines, false, { unclaimed: true })))
        n++;
    }
    return n;
  }

  @LockedCron("30 3 * * *", { name: BACKGROUND_PRUNE_JOB })
  async prune(): Promise<void> {
    const days = this.config.get().tools.outputRetentionDays;
    const n = await this.store.pruneFinished(new Date(Date.now() - days * 86_400_000));
    if (n > 0) this.log.info("finished background tasks pruned", { count: n });
  }
}
