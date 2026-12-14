import {
  type DeviceProvider,
  isDeviceRequestNotSent,
  isSandboxPermissionUnsupportedError,
  isSandboxScopeDeniedError,
  parseSandboxExecutionRef,
  parseSandboxOperationScope,
  type SandboxExecutionRef,
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { NoResultError } from "kysely";
import { MANAGED_STOP_GRACE_MS, ManagedInstanceMismatchError } from "../background/managed.js";
import { BackgroundTaskStopper } from "../background/stop.js";
import { type BackgroundTaskRow, BackgroundTaskStore } from "../background/store.js";
import { EventLog } from "../conversations/event-log.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { checkManagedStart, type ManagedStartArgs } from "./held-operations.js";
import { type OperationIntent, SandboxOperationIntents } from "./operation-intents.js";
import { MANAGED_REVOKE_ATTEMPTS, type ResumeStopProof } from "./operation-revoke.js";
import { DeviceProviders } from "./providers.js";
import { SandboxService } from "./sandbox.service.js";

/**
 * What an operation's in-sandbox time limit leaves beyond `sandbox.limits.maxCommandSeconds`
 * after its admission deadline (the margin a holder record keeps too).
 */
const OPERATION_END_MARGIN_MS = 10 * 60_000;

class StopClaimInProgress extends Error {}

/** Called only by the maintenance consumer. It has no native dispatch or lease token API. */
@Injectable()
export class SandboxOperationReconcileJob {
  constructor(
    @Inject(SandboxOperationIntents) private readonly intents: SandboxOperationIntents,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(SandboxService) private readonly sandbox: Pick<SandboxService, "ifRunning">,
    @Inject(BackgroundTaskStore)
    private readonly tasks: Pick<BackgroundTaskStore, "byOperation" | "settleOwedCancel">,
    @Inject(BackgroundTaskStopper)
    private readonly stopper: Pick<
      BackgroundTaskStopper,
      | "stop"
      | "settleRevokedUnconfirmed"
      | "settleDestroyed"
      | "settleStopUnconfirmed"
      | "settleResumeExit"
    >,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    /** Where a recovered start's refusal keeps the provider's own message (never the task's). */
    @Optional() @Inject(KERNEL_LOGGER) private readonly log?: Pick<KernelLogger, "warn">,
    /** Tells a page listing the task that reconciliation moved it (a hint, its loss harmless). */
    @Optional() @Inject(EventLog) private readonly eventLog?: Pick<EventLog, "publishChanged">,
  ) {}
  async reconcile(operationId: string): Promise<void> {
    await this.intents.expirePayload(operationId);
    const row = await this.intents.read(operationId);
    if (row.method === "backgroundStart") {
      const before = await this.tasks.byOperation(operationId);
      try {
        await this.reconcileBackground(row);
      } finally {
        await this.announceMoved(before, operationId);
      }
      return;
    }
    if (row.state === "revoked") {
      await this.revoke(operationId);
      return;
    }
    // Existing run/tool claim recovery owns continuation. A failed orphan never gets new authority.
    if (row.state === "dispatching") await this.intents.unknown(operationId);
  }
  /**
   * After reconciling a managed start (each step commits its own transaction): when the task's
   * launch or status moved (confirmed running, refused, given up), the pages listing it read the
   * list again (`changed: background`, the owner and, for a sub-agent's task, the conversation
   * that owns the sandbox), so a thread row shown as reconciling settles without a reload. A
   * failed publish only logs.
   */
  private async announceMoved(
    before: BackgroundTaskRow | undefined,
    operationId: string,
  ): Promise<void> {
    if (!before || !this.eventLog) return;
    const after = await this.tasks.byOperation(operationId);
    if (
      !after ||
      (after.status === before.status &&
        after.launchState === before.launchState &&
        (after.executionRef === null) === (before.executionRef === null))
    )
      return;
    for (const c of new Set([after.conversationId, after.sandboxConversationId]))
      await this.eventLog.publishChanged(c, "background");
  }
  /**
   * A managed start: past its retention an unresolved launch is given up (terminal task, owed
   * exact revoke); a revoked one owes its revoke; a `dispatching` one still has its dispatcher
   * (or a holder cleanup that revokes it) and is only checked again later; a `started-or-unknown`
   * one is recovered under the same identity.
   */
  private async reconcileBackground(row: OperationIntent): Promise<void> {
    if (row.retain_until.getTime() <= Date.now()) {
      await this.intents.abandonBackgroundLaunch(row.operation_id, "expired");
      const now = await this.intents.read(row.operation_id);
      if (now.state === "revoked" && !now.revoke_acknowledged)
        await this.revoke(row.operation_id, 0);
      return;
    }
    if (row.state === "revoked") {
      await this.revoke(row.operation_id, 0);
      return;
    }
    if (row.state === "dispatching") {
      await this.intents.deferBackgroundRecovery(row.operation_id);
      return;
    }
    if (row.state === "started-or-unknown") await this.recoverBackground(row.operation_id);
  }
  /**
   * Recovers a managed start whose acknowledgement was lost, under a task-specific recovery claim:
   * asks the provider about the same operation, recorded scope and recorded input on the exact
   * recorded provider, version and instance generation only (never resumed), after the same
   * artifact and runtime checks as the first dispatch. A launch that happened returns its original
   * ref; one that did not happens once. Never a new operation ID, never refreshed authority.
   */
  async recoverBackground(operationId: string): Promise<void> {
    const claimed = await this.intents.claimBackgroundRecovery(operationId);
    if (!claimed) return;
    // set by the callback: a refusal from the checks and one from the provider settle differently
    const at: { phase: "check" | "start" } = { phase: "check" };
    try {
      const input = (await this.intents.input(claimed)) as Omit<ManagedStartArgs, "signal"> | null;
      if (!input || typeof input !== "object")
        throw new SandboxOperationOutcomeUnknownError("The recorded start input has expired");
      const scope = parseSandboxOperationScope(claimed.scope);
      const generation = Number(claimed.instance_generation);
      const instance = await this.db
        .selectFrom("device_instances")
        .select("provider")
        .where("device_id", "=", claimed.device_id)
        .where("org_id", "=", claimed.org_id)
        .executeTakeFirst();
      const entry = this.providers.forDevice(claimed.provider);
      if (
        !Number.isSafeInteger(generation) ||
        instance?.provider !== claimed.provider ||
        !entry ||
        entry.version !== claimed.provider_version
      )
        throw new SandboxOperationOutcomeUnknownError(
          "The recorded provider or instance is not current; the start outcome remains unknown",
        );
      const r = await this.sandbox.ifRunning(
        claimed.device_id,
        { createdAt: new Date(generation) },
        async (p, h, signal): Promise<{ ref: SandboxExecutionRef; instanceId: string }> => {
          await checkManagedStart(p as unknown as DeviceProvider, h, scope, input, signal);
          const background = p.background;
          if (!background)
            throw new SandboxPermissionUnsupportedError("Managed background tasks are unavailable");
          at.phase = "start";
          return {
            ref: await background.start(h, scope, {
              ...input,
              instanceGeneration: claimed.instance_generation,
              signal,
            }),
            instanceId: h.id,
          };
        },
        AbortSignal.timeout(60_000),
      );
      if (r.kind !== "ran")
        throw new SandboxOperationOutcomeUnknownError(
          "The recorded instance is not running; the start outcome remains unknown",
        );
      await this.intents.acknowledgeBackground(
        operationId,
        claimed.execution_id,
        r.value.ref,
        r.value.instanceId,
      );
    } catch (error) {
      // never sent (the device's connection changed): nothing learned about the first dispatch
      if (isDeviceRequestNotSent(error)) {
        await this.intents.deferBackgroundRecovery(operationId);
        return;
      }
      if (at.phase === "check" && isSandboxScopeDeniedError(error)) {
        // The kernel will not send it again, but cannot prove the first dispatch had no effect.
        await this.intents.abandonBackgroundLaunch(operationId, "refused");
        return;
      }
      if (
        at.phase === "start" &&
        (isSandboxScopeDeniedError(error) || isSandboxPermissionUnsupportedError(error))
      ) {
        // the task keeps the kernel's reason; the provider's message stays here
        this.log?.warn("a recovered background start was refused", { operationId, err: error });
        await this.intents.settleBackgroundRefusal(operationId, claimed.execution_id, {
          // a not-sent refusal was deferred above; kept distinct should it ever reach here
          kind: isDeviceRequestNotSent(error)
            ? "not_sent"
            : isSandboxScopeDeniedError(error)
              ? "denied"
              : "unsupported",
          message: error.message,
        });
        return;
      }
      await this.intents.deferBackgroundRecovery(operationId);
    }
  }
  async revoke(operationId: string, attempt?: number, orgId?: string): Promise<void> {
    let row: OperationIntent;
    try {
      row = await this.intents.read(operationId);
    } catch (error) {
      if (error instanceof NoResultError) return;
      throw error;
    }
    if (orgId !== undefined && row.org_id !== orgId) return;
    if (row.method === "backgroundStart" && row.state === "background-running") {
      await this.intents.adoptOwedStop(row);
      row = await this.intents.read(operationId);
    }
    if (row.state !== "revoked" || row.revoke_acknowledged) return;
    try {
      if (await this.destructionRecorded(row)) {
        if (row.method === "backgroundStart") {
          const task = await this.tasks.byOperation(operationId);
          if (task) {
            if (task.orgId !== row.org_id)
              throw new SandboxOperationOutcomeUnknownError(
                "The task does not belong to the start's org",
              );
            await this.stopper.settleDestroyed(task);
            await this.tasks.settleOwedCancel(task.id);
          }
        }
        await this.intents.acknowledgeRevocation(operationId, { destroyed: true });
        return;
      }
    } catch {
      // A database/settlement failure is not a failed device attempt. Keep the original delivery
      // eligible, including proof written after the device or org was deleted.
      await this.intents.deferRevocation(operationId, { retry: attempt ?? 0 });
      return;
    }
    const managed = row.method === "backgroundStart";
    // At the limit, only the dead letter or a newly attached exact ref carries the current
    // counter. Stale jobs and launch reconciliation cannot restart the retry chain.
    if (
      managed &&
      (attempt !== undefined
        ? attempt !== row.revoke_attempt
        : row.revoke_attempt >= MANAGED_REVOKE_ATTEMPTS)
    )
      return;
    try {
      await this.revokeOnce(row);
    } catch (error) {
      if (error instanceof StopClaimInProgress) {
        await this.intents.deferRevocation(operationId, { retry: row.revoke_attempt });
        return;
      }
      await this.intents.deferRevocation(
        operationId,
        managed
          ? {
              row,
              exhausted: async () => {
                const task = await this.tasks.byOperation(operationId);
                if (task?.orgId === row.org_id) await this.stopper.settleStopUnconfirmed(task);
              },
            }
          : undefined,
      );
    }
  }

  /** A failed bookkeeping transaction retries the proof itself, without calling the device again. */
  async settleResumeProof(
    orgId: string,
    operationId: string,
    proof: ResumeStopProof,
    repair = 0,
  ): Promise<void> {
    try {
      await this.intents.applyResumeProof(orgId, operationId, proof, async () => {
        const task = await this.tasks.byOperation(operationId);
        if (!task) return;
        if (task.orgId !== orgId)
          throw new Error("Background stop proof does not match the task's org");
        if (proof.ref === null) {
          await this.stopper.settleRevokedUnconfirmed(task);
        } else {
          await this.stopper.settleResumeExit(task, proof.result);
          await this.tasks.settleOwedCancel(task.id);
        }
      });
    } catch (error) {
      this.log?.warn("could not settle a confirmed pre-resume background stop", {
        operationId,
        repair,
        err: error,
      });
      await this.intents.recordResumeProof(orgId, operationId, proof, repair + 1);
    }
  }

  private async revokeOnce(row: OperationIntent): Promise<void> {
    const operationId = row.operation_id;
    if (row.method === "backgroundStart") {
      // A known ref owes an exact stop. Without one the exact operation revoke is owed below.
      if (row.execution_ref !== null) {
        await this.revokeBackground(row);
        return;
      }
    }
    const instance = await this.db
      .selectFrom("device_instances")
      .select(["provider", "handle", "created_at"])
      .where("device_id", "=", row.device_id)
      .where("org_id", "=", row.org_id)
      .executeTakeFirst();
    // Do not use a new instance as proof that the old execution was cleaned up.
    if (
      !instance?.handle ||
      instance.provider !== row.provider ||
      String(instance.created_at.getTime()) !== row.instance_generation
    ) {
      if (row.method !== "backgroundStart" && this.foregroundTimeLimitPassed(row)) {
        await this.intents.acknowledgeRevocation(operationId);
        return;
      }
      throw new SandboxOperationOutcomeUnknownError(
        "The revoked operation's instance must be reconciled before cleanup is acknowledged",
      );
    }
    const provider = this.providers.forDevice(row.provider)?.impl;
    if (!provider?.revokeOperation)
      throw new SandboxOperationOutcomeUnknownError(
        "The operation's provider is unavailable; revocation remains owed",
      );
    await provider.revokeOperation(
      instance.handle,
      { operationId: row.operation_id, admitBeforeMs: row.deadline.getTime() },
      AbortSignal.timeout(30_000),
    );
    // a start revoked before its ref was known: the tombstone cancelled whatever it launched, so
    // its task ends now rather than at its retention expiry
    if (row.method === "backgroundStart") {
      const task = await this.tasks.byOperation(row.operation_id);
      if (task) await this.stopper.settleRevokedUnconfirmed(task);
    }
    await this.intents.acknowledgeRevocation(operationId, {
      withoutRef: row.method === "backgroundStart",
    });
  }
  /** Provider evidence is keyed by the scoped intent's globally unique device and incarnation. */
  private async destructionRecorded(row: OperationIntent): Promise<boolean> {
    const destroyed = await this.db
      .selectFrom("device_instance_destructions")
      .select("device_id")
      .where("device_id", "=", row.device_id)
      .where("provider", "=", row.provider)
      .where("instance_generation", "=", row.instance_generation)
      .where("confirmed", "=", true)
      .executeTakeFirst();
    return destroyed !== undefined;
  }
  /** A foreground command is bounded even after its instance stops serving requests. */
  private foregroundTimeLimitPassed(row: OperationIntent): boolean {
    const maxCommandMs = this.config.get().sandbox.limits.maxCommandSeconds * 1000;
    return Date.now() > row.deadline.getTime() + maxCommandMs + OPERATION_END_MARGIN_MS;
  }
  /**
   * The exact cancellation a revoked background start owes (design B3): the task's own stop by its
   * exact ref with the five-second grace, which settles and reports the task; the revocation is
   * acknowledged only on verified settlement (a stop or an exit). A pending cancellation, an
   * unreachable or replaced instance and lost supervision keep it owed. The intent alone carries
   * the obligation: a finished-lost task or a task row removed with its conversation is still
   * stopped by the intent's recorded ref on the recorded instance generation, never by a PID, a
   * tag or a newer instance.
   */
  private async revokeBackground(row: OperationIntent): Promise<void> {
    const owed = (why: string) =>
      new SandboxOperationOutcomeUnknownError(`${why}; the exact cancellation remains owed`);
    const ref = parseSandboxExecutionRef(row.execution_ref);
    const task = await this.tasks.byOperation(row.operation_id);
    if (task?.status === "running") {
      const after = await this.stopper.stop(task, "revoked", AbortSignal.timeout(30_000));
      if (after.status === "running") {
        if (after.stoppingAt !== null) throw new StopClaimInProgress();
        throw owed("The task's stop is pending");
      }
      if (after.launchState === "terminal") {
        await this.intents.acknowledgeRevocation(row.operation_id);
        return;
      }
    } else if (task?.launchState === "terminal" && task.status !== "lost") {
      // a verified end (an exit, a stop, a refusal); a `lost` task (a launch revoked or given
      // up before its ref was known) proves nothing about the process: stopped by the ref below
      await this.intents.acknowledgeRevocation(row.operation_id);
      return;
    }
    const generation = Number(row.instance_generation);
    // the ref's own generation is the provider's; the incarnation is the intent's generation
    if (!Number.isSafeInteger(generation) || ref.operationId !== row.operation_id)
      throw owed("The recorded execution reference does not match its start");
    const r = await this.sandbox.ifRunning(
      row.device_id,
      { createdAt: new Date(generation), maintenance: true },
      async (p, h, signal) => {
        if (h.id !== ref.instanceId) throw new ManagedInstanceMismatchError();
        if (!p.background)
          throw new SandboxPermissionUnsupportedError("Managed background tasks are unavailable");
        return p.background.stop(h, ref, { graceMs: MANAGED_STOP_GRACE_MS, signal });
      },
      AbortSignal.timeout(30_000),
    );
    if (r.kind !== "ran") throw owed("The recorded instance is not running");
    if (r.value.outcome !== "stopped" && r.value.outcome !== "already-exited")
      throw owed(`The device answered ${r.value.outcome}`);
    if (task) await this.tasks.settleOwedCancel(task.id);
    await this.intents.acknowledgeRevocation(row.operation_id);
  }
}
