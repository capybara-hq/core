import { OnWorkerEvent, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import { DelayedError, type Job, type Worker } from "bullmq";
import { z } from "zod";
import { EventCoalescer } from "../automations/events/coalesce.js";
import { TriggerDispatcher, TriggerDispatchModule } from "../automations/events/dispatcher.js";
import { AutomationFireModule, AutomationFirer } from "../automations/fire.js";
import {
  AUTOMATION_COALESCE_JOB,
  AUTOMATION_FIRE_JOB,
  AUTOMATION_SETTLE_JOB,
  type AutomationCoalesceJobData,
  type AutomationFireJobData,
  type AutomationSettleJobData,
  TRIGGER_DISPATCH_JOB,
  type TriggerDispatchJobData,
} from "../automations/job-ids.js";
import { BackgroundModule } from "../background/background.module.js";
import { BackgroundMachineRevoked } from "../background/machine-revoked.js";
import {
  BACKGROUND_MACHINE_REVOKED_JOB,
  type BackgroundMachineRevokedData,
} from "../background/machine-revoked-job.js";
import { BG_WAKE_JOB, type BgWakeJobData } from "../background/wake-rules.js";
import { CLIENT_KILL_JOB, ClientKillJob, type ClientKillJobData } from "../client/browser-kill.js";
import { ClientModule } from "../client/client.module.js";
import { EventLogModule } from "../conversations/event-log.js";
import { resolveConversationOrg, resolveRunOrg } from "../conversations/job-org.js";
import {
  ConversationNoticeDelivery,
  ConversationNoticesModule,
  NOTICE_PROMPT_TIMEOUT_MS,
} from "../device-access/conversation-notice-delivery.js";
import {
  CONVERSATION_NOTICE_JOB,
  type ConversationNoticeJobData,
} from "../device-access/conversation-notices.js";
import { ExtensionDeviceAccessModule } from "../device-access/device-access.module.js";
import {
  DEVICE_PROVIDER_OFF_JOB,
  type DeviceProviderOffJobData,
  HOST_SERVICES_STOP_JOB,
  type HostServicesStopJobData,
} from "../device-access/host-service-stop.js";
import { HostServiceAccess } from "../device-access/host-services.js";
import { RESTART_CANCEL_JOB } from "../device-access/restart/abandon.js";
import { RESTART_PREPARE_JOB, type RestartPrepareNotice } from "../device-access/restart/intent.js";
import {
  RESTART_DELIVERY_JOB,
  type RestartDeliveryNotice,
} from "../device-access/restart/proof.js";
import { RESTART_RECHECK_JOB } from "../device-access/restart/recheck.js";
import { RESTART_CONFIRM_JOB, type RestartConfirmNotice } from "../device-access/restart/review.js";
import { GrantRepair } from "../devices/grant-repair.js";
import { GrantWorker } from "../devices/grant-worker.js";
import { DialInRelayModule } from "../dial-in/relay.module.js";
import { CLOUD_SWEEP } from "../erasure/cloud-schedule.js";
import { DATA_ERASURE_JOB } from "../erasure/jobs.js";
import { ErasureWorker, ErasureWorkerModule } from "../erasure/worker.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import {
  BLOB_DELETE_JOB,
  type BlobDeleteData,
  BlobObjects,
  BlobObjectsModule,
  FILE_RELEASE_JOB,
  FILE_STAGING_DELETE_JOB,
  type FileReleaseData,
  type FileStagingDeleteData,
} from "../files/blob-objects.js";
import {
  FILE_LIBRARY_HASH_JOB,
  FILE_LIBRARY_HASH_ORG_JOB,
  FileLibraryHashJob,
  type HashOrgData,
} from "../files/hash-job.js";
import { FileLibraryJobsModule } from "../files/library-jobs.module.js";
import { GitModule } from "../git/git.module.js";
import { GIT_FETCH_AUDIT_JOB, type GitFetchAuditJobData, GitRunEnd } from "../git/run-end.js";
import { InboxItemsModule } from "../inbox/inbox-items.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { configuredProcessor } from "../infra/queue/configured-processor.js";
import { QueueModule } from "../infra/queue/queue.module.js";
import { runJob } from "../infra/queue/run-job.js";
import { KernelScheduleModule } from "../infra/schedule/schedule.module.js";
import { ScheduledRuns } from "../infra/schedule/scheduled-runs.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import type { KernelLogger } from "../log.js";
import { DIRECTORY_SYNC_JOB, DirectorySync, type SyncJobData } from "../orgs/directory-sync.js";
import { Offboarding, RUN_STOP_JOB, type RunStopJobData } from "../orgs/offboarding.js";
import { OrgsModule } from "../orgs/orgs.module.js";
import { RETENTION_JOB } from "../retention/jobs.js";
import { RetentionWorker, RetentionWorkerModule } from "../retention/worker.js";
import { E2B_CREATE_RECONCILE } from "../sandbox/e2b-create.js";
import { E2bTemplateBuilds } from "../sandbox/e2b-template/builds.js";
import {
  runSandboxDestroyFor,
  runSandboxResetFiles,
  SANDBOX_DESTROY_FOR_JOB,
  SANDBOX_RESET_FILES_JOB,
} from "../sandbox/jobs.js";
import {
  LOOPBACK_REFRESH_JOB,
  LOOPBACK_REFRESH_TIMEOUT_MS,
  type LoopbackRefreshJobData,
} from "../sandbox/loopback-grant-records.js";
import { LoopbackGrants } from "../sandbox/loopback-grants.js";
import {
  HOLDER_REVOKE,
  OPERATION_RECONCILE,
  OPERATION_REVOKE,
} from "../sandbox/operation-intents.js";
import {
  SandboxOperationReconcileJob,
  SandboxStopSweep,
} from "../sandbox/operation-reconcile.job.js";
import { PermissionCeilingWritesModule } from "../sandbox/permission-authority.module.js";
import { PERMISSION_APPROVAL_RECHECK } from "../sandbox/permission-transitions.js";
import { PrivateHostKills, PrivateHostKillsModule } from "../sandbox/private-host-kills.js";
import { PRIVATE_HOST_REVOKE_JOB, type PrivateHostRevokeData } from "../sandbox/private-hosts.js";
import { DeviceStopHost, ProviderEmergencyStop } from "../sandbox/provider-emergency-stop.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { ServiceNetworkDelivery } from "../sandbox/service-network-delivery.js";
import { ServiceNetworks, ServiceNetworksModule } from "../sandbox/service-networks.js";
import {
  PLATFORM_ICON_DELETE_JOB,
  type PlatformIconDeleteData,
  PlatformIconObjects,
  PlatformIconObjectsModule,
} from "../themes/platform-icon-objects.js";
import { type DriftConnectorJobData, ToolDrift } from "../tools/drift.js";
import { DRIFT_CONNECTOR_JOB } from "../tools/job-ids.js";
import {
  PermissionApprovalJobs,
  type PermissionRecheckData,
} from "../tools/permission-approval-jobs.js";
import { ToolsModule } from "../tools/tools.module.js";
import { IdleCompactionJob } from "./idle-compaction.js";
import { IDLE_COMPACTION_JOB, type IdleCompactionJobInput } from "./idle-compaction-jobs.js";
import { MAINTENANCE_QUEUE_NAME } from "./maintenance-queue.js";
import { RunDeletion, STOP_DELETED_ORG_JOB, type StopDeletedOrgData } from "./run-deletion.js";
import { ENSURE_RUN_JOB, type EnsureRunJobData, RunQueue } from "./run-queue.js";
import { RuntimeModule } from "./runtime.module.js";
import {
  DELIVER_TO_PARENT_JOB,
  type DeliverToParentJobData,
  processDeliverToParent,
  processStopTree,
  STOP_TREE_JOB,
  type StopTreeJobData,
} from "./subagents/tree-jobs.js";
import { WAIT_TIMEOUT_JOB, Waits, type WaitTimeoutData } from "./waits.js";

export { MAINTENANCE_QUEUE_NAME } from "./maintenance-queue.js";

/** The maintenance worker's concurrency (as the hand-made worker had). */
export const MAINTENANCE_CONCURRENCY = 5;

/** A queued E2B create reconcile: the intent's org and allocation (`E2bCreateIntents`). */
const createReconcileJob = z.object({ orgId: z.string().min(1), allocationId: z.uuid() });

/**
 * The one consumer of `cap-kernel-maintenance` (decision R11 of the Nest kernel spec): dispatches
 * each one-off job by name to its domain (`wait-timeout` → {@link Waits}, `sandbox-destroy-for` and
 * `sandbox-reset-files` → {@link SandboxService}, `drift-connector` → {@link ToolDrift}, `directory-sync` →
 * {@link DirectorySync}, `run-stop` → {@link Offboarding.stopRun}, `bg-wake` and `ensure-run` → {@link RunQueue.ensureRun}, `stop-tree` →
 * {@link processStopTree} and `deliver-to-parent` → {@link processDeliverToParent} (both in
 * runtime/subagents/tree-jobs.ts, over {@link Waits}), `automation-fire` and `automation-settle` → {@link AutomationFirer}, `automation-coalesce` → {@link EventCoalescer}, `blob-delete`, `file-staging-delete` and `file-release` →
 * {@link BlobObjects}, `file-library-hash`, `file-library-hash-org` → {@link FileLibraryHashJob},
 * `platform-icon-delete` →
 * {@link PlatformIconObjects}, `device-conversation-notice` → {@link ConversationNoticeDelivery},
 * `idle-compaction` → {@link IdleCompactionJob}, `device-loopback-refresh` → {@link LoopbackGrants}, `device-host-services-stop` and `device-provider-off` →
 * {@link HostServiceAccess}, `background-machine-revoked` → {@link BackgroundMachineRevoked},
 * `git-fetch-audit` → {@link GitRunEnd}, `client-kill` → {@link ClientKillJob}). The name of a periodic job (a `@LockedCron` / `@LockedInterval` job,
 * such as `sandbox-suspend-idle`) runs that job's body once ({@link ScheduledRuns.runNow}), as the
 * maintenance handlers did when those jobs were schedulers on this queue: an operator's or a
 * test's one-off run, not a second schedule (decision R23 of the Nest kernel spec). Any other
 * name fails the job (BullMQ retries it; in a rolling deploy a newer replica knows it). The producers are the domains' own (same names, ids and options).
 */
@Injectable()
export class MaintenanceProcessor extends WorkerHost<Worker> {
  constructor(
    @Inject(PermissionApprovalJobs)
    private readonly permissionApprovals: Pick<PermissionApprovalJobs, "recheck">,
    @Inject(Waits)
    private readonly waits: Pick<
      Waits,
      "processTimeout" | "childFinished" | "stopChildren" | "stopDescendantsOfStopped" | "stopTree"
    >,
    @Inject(SandboxService)
    private readonly sandbox: Pick<
      SandboxService,
      "destroyDevice" | "resetFileSystem" | "revokeDeadHolder" | "reconcileNetwork"
    >,
    @Inject(ToolDrift) private readonly drift: Pick<ToolDrift, "check">,
    @Inject(DirectorySync) private readonly directory: Pick<DirectorySync, "runSyncJob">,
    @Inject(RunDeletion) private readonly deletion: Pick<RunDeletion, "stopOrg" | "stopTree">,
    @Inject(Offboarding) private readonly offboarding: Pick<Offboarding, "stopRun">,
    @Inject(RunQueue) private readonly runs: Pick<RunQueue, "ensureRun">,
    @Inject(AutomationFirer)
    private readonly automations: Pick<AutomationFirer, "fire" | "settle">,
    @Inject(ScheduledRuns) private readonly scheduled: Pick<ScheduledRuns, "runNow">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "error" | "warn">,
    @Inject(SandboxOperationReconcileJob)
    private readonly operations: Pick<SandboxOperationReconcileJob, "reconcile" | "revoke">,
    @Inject(BlobObjects)
    private readonly blobObjects: Pick<BlobObjects, "deleteBlob" | "deleteStaging" | "releaseFile">,
    @Inject(FileLibraryHashJob)
    private readonly hashing: Pick<FileLibraryHashJob, "dispatch" | "runOrgBatch">,
    @Inject(PlatformIconObjects)
    private readonly platformIcons: Pick<PlatformIconObjects, "deleteObject">,
    @Inject(ConversationNoticeDelivery)
    private readonly notices: Pick<ConversationNoticeDelivery, "attempt">,
    @Inject(TriggerDispatcher) private readonly triggers: Pick<TriggerDispatcher, "dispatch">,
    @Inject(EventCoalescer) private readonly coalescer: Pick<EventCoalescer, "flush">,
    @Inject(IdleCompactionJob) private readonly idleCompaction: Pick<IdleCompactionJob, "fire">,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(LoopbackGrants) private readonly loopback: Pick<LoopbackGrants, "refresh">,
    @Inject(HostServiceAccess)
    private readonly hostServices: Pick<
      HostServiceAccess,
      | "deliverOwedStops"
      | "announceProviderOff"
      | "retryHostIntent"
      | "announceRestartRecheck"
      | "announceRestartPreparation"
      | "announceRestartConfirmation"
      | "announceRestartDelivery"
    >,
    @Inject(RetentionWorker) private readonly retention: Pick<RetentionWorker, "run">,
    @Inject(ErasureWorker)
    private readonly erasure: Pick<ErasureWorker, "run" | "cloud" | "createReconcile">,
    @Inject(GitRunEnd) private readonly gitRunEnd: Pick<GitRunEnd, "writeFetchSummaries">,
    @Inject(ClientKillJob) private readonly clientKill: Pick<ClientKillJob, "run">,
    @Inject(PrivateHostKills) private readonly privateHostKills: Pick<PrivateHostKills, "deliver">,
    @Inject(ServiceNetworkDelivery)
    private readonly networkDelivery: Pick<ServiceNetworkDelivery, "deliver">,
    @Inject(ServiceNetworks)
    private readonly networks: Pick<ServiceNetworks, "flushAccessMinute" | "pruneHistory">,
    @Inject(GrantWorker) private readonly grants: Pick<GrantWorker, "process" | "lower">,
    @Inject(BackgroundMachineRevoked)
    private readonly machineRevoked: Pick<BackgroundMachineRevoked, "finishTasks">,
    @Inject(E2bTemplateBuilds) private readonly templates: Pick<E2bTemplateBuilds, "process">,
    @Inject(ProviderEmergencyStop) private readonly emergency?: ProviderEmergencyStop,
  ) {
    super();
  }

  process(job: Job, token?: string): Promise<void> {
    return runJob(MAINTENANCE_QUEUE_NAME, job, () => this.dispatch(job, token), {
      platform:
        job.name === "e2b-template-build"
          ? "e2b template build"
          : "maintenance job (deployment-wide sweeps)",
    });
  }

  /** Starts consuming (worker role, after the extensions loaded; built with `autorun: false`). */
  start(): void {
    void this.worker.run().catch((err) => this.error(err));
  }

  private async inOwnerScope(
    job: Pick<Job, "id" | "name">,
    lookup: Promise<string | undefined>,
    handle: (orgId: string) => Promise<unknown>,
  ): Promise<void> {
    const orgId = await lookup;
    if (orgId === undefined) {
      this.log.warn("maintenance job owner not found; skipped", { name: job.name, jobId: job.id });
      return;
    }
    await withOrgScope(orgId, () => handle(orgId));
  }

  private async recoveryOwner(data: { orgId?: string; operationId?: string; deviceId?: string }) {
    if (data.orgId) return data.orgId;
    // org-filter: deployment-wide lookup of only the owner of a queued pre-upgrade intent
    const row = await asPlatform("resolve legacy operation job scope", () =>
      data.operationId
        ? this.db
            .selectFrom("sandbox_operation_intents")
            .select("org_id")
            .where("operation_id", "=", data.operationId)
            .executeTakeFirst()
        : this.db
            .selectFrom("devices")
            .select("org_id")
            .where("id", "=", data.deviceId ?? "")
            .executeTakeFirst(),
    );
    return row?.org_id;
  }

  private async waitOwner({ kind, id, runId }: WaitTimeoutData): Promise<string | undefined> {
    if (kind === "subagents")
      return runId === undefined ? undefined : resolveRunOrg(this.db.db, runId);
    // org-filter: deployment-wide lookup of the owner of a queued approval or question timeout
    const row = await asPlatform("resolve the org of a queued wait timeout", () =>
      this.db
        .selectFrom(kind === "approval" ? "approvals" : "questions")
        .select("org_id")
        .where("id", "=", id)
        .executeTakeFirst(),
    );
    return row?.org_id;
  }

  private async dispatch(job: Job, token: string | undefined): Promise<void> {
    switch (job.name) {
      case "e2b-template-build":
        return this.templates.process(job.data);
      case CLOUD_SWEEP:
        return this.erasure.cloud.run();
      case E2B_CREATE_RECONCILE: {
        const data = createReconcileJob.safeParse(job.data);
        if (!data.success) return;
        await this.inOwnerScope(job, Promise.resolve(data.data.orgId), () =>
          this.erasure.createReconcile.run(data.data),
        );
        return;
      }
      case DATA_ERASURE_JOB:
        await this.erasure.run(job.data.requestId, job.id);
        return;
      case RETENTION_JOB:
        await this.retention.run((job.data as { workId: string }).workId, job.id);
        return;
      case PERMISSION_APPROVAL_RECHECK:
        await this.permissionApprovals.recheck(job.data as PermissionRecheckData);
        return;
      case "device-host-intent":
        await this.hostServices.retryHostIntent(job.data as { orgId: string; intentId: string });
        return;
      case "sandbox-network-apply":
        await this.sandbox.reconcileNetwork(job.data);
        return;
      case "service-network":
        await this.networkDelivery.deliver(job.data);
        return;
      case "service-access-minute":
        await this.networks.flushAccessMinute(job.data);
        return;
      case "service-network-prune":
        await this.networks.pruneHistory(job.data);
        return;
      case "device-withdraw":
      case "device-grant":
        await this.grants.process(job.data);
        return;
      case "device-lower-ceiling":
        await this.grants.lower(job.data);
        return;
      case OPERATION_RECONCILE:
      case OPERATION_REVOKE: {
        const data = job.data as { orgId?: string; operationId: string; attempt?: number };
        return this.inOwnerScope(job, this.recoveryOwner(data), (orgId) =>
          job.name === OPERATION_RECONCILE
            ? this.operations.reconcile(data.operationId, orgId)
            : this.operations.revoke(data.operationId, data.attempt, orgId),
        );
      }
      case HOLDER_REVOKE: {
        const data = job.data as { orgId?: string; deviceId: string; token: string };
        return this.inOwnerScope(job, this.recoveryOwner(data), (orgId) =>
          this.sandbox.revokeDeadHolder(data.deviceId, data.token, orgId),
        );
      }
      case STOP_DELETED_ORG_JOB:
        await this.deletion.stopOrg(job.data as StopDeletedOrgData);
        return;
      case WAIT_TIMEOUT_JOB:
        await this.inOwnerScope(job, this.waitOwner(job.data as WaitTimeoutData), () =>
          this.waits.processTimeout(job as Job<WaitTimeoutData>, token),
        );
        return;
      case SANDBOX_DESTROY_FOR_JOB:
        await runSandboxDestroyFor(this.sandbox, this.log, job);
        return;
      case SANDBOX_RESET_FILES_JOB:
        await runSandboxResetFiles(this.sandbox, job);
        return;
      case DRIFT_CONNECTOR_JOB: {
        const { orgId, connectorId, trigger } = job.data as DriftConnectorJobData;
        await this.drift.check(orgId, connectorId, trigger);
        return;
      }
      case DIRECTORY_SYNC_JOB:
        await this.directory.runSyncJob(job.data as SyncJobData);
        return;
      // a departed member's run stop, owed by the offboarding (transactional outbox spec §8.1)
      case RUN_STOP_JOB:
        try {
          const data = job.data as RunStopJobData;
          // A deleted run may already be purged. Its cancellation is a Redis signal only.
          if (data.deleted) await this.offboarding.stopRun(data);
          else
            await this.inOwnerScope(
              job,
              resolveRunOrg(this.db.db, data.runId, data.conversationId),
              () => this.offboarding.stopRun(data),
            );
        } catch (err) {
          // nothing stops the run after its last attempt: say so (the failed job is kept)
          if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
            this.log.error("a departed member's run could not be stopped", {
              jobId: job.id,
              runId: (job.data as RunStopJobData).runId,
              err,
            });
          }
          throw err;
        }
        return;
      // the end of a conversation's wake window (background Bash spec §3)
      case BG_WAKE_JOB: {
        // fired before the window ended (clock skew): it reschedules under its next retry id
        const { conversationId, retry } = job.data as BgWakeJobData;
        await this.inOwnerScope(job, resolveConversationOrg(this.db.db, conversationId), () =>
          this.runs.ensureRun(conversationId, { wakeRetry: (retry ?? 0) + 1 }),
        );
        return;
      }
      // the end of the background tasks of a revoked machine, owed by its revocation
      case BACKGROUND_MACHINE_REVOKED_JOB: {
        const data = job.data as BackgroundMachineRevokedData;
        await withOrgScope(data.orgId, () => this.machineRevoked.finishTasks(data));
        return;
      }
      // the ensure-run backstop of a message, wake or run end (transactional outbox spec §6)
      case ENSURE_RUN_JOB: {
        const { conversationId } = job.data as EnsureRunJobData;
        await this.inOwnerScope(job, resolveConversationOrg(this.db.db, conversationId), () =>
          this.runs.ensureRun(conversationId),
        );
        return;
      }
      // the stops a run's end or a root's delete owes its sub-agent tree (outbox spec §6)
      case STOP_TREE_JOB: {
        const data = job.data as StopTreeJobData;
        const owner =
          "runId" in data
            ? resolveRunOrg(this.db.db, data.runId)
            : resolveConversationOrg(this.db.db, data.conversationId);
        await this.inOwnerScope(job, owner, () => processStopTree(this.waits, data, this.deletion));
        return;
      }
      // a finished sub-agent run's delivery to its parent (transactional outbox spec §6)
      case DELIVER_TO_PARENT_JOB: {
        const data = job.data as DeliverToParentJobData;
        await this.inOwnerScope(job, resolveRunOrg(this.db.db, data.childRunId), () =>
          processDeliverToParent(this.waits, data),
        );
        return;
      }
      // one task run of an automation (scheduled tasks spec §6)
      case AUTOMATION_FIRE_JOB:
        await this.automations.fire((job.data as AutomationFireJobData).taskRunId);
        return;
      // a task run's settle check, claimed or unfired (ruling R26)
      case AUTOMATION_SETTLE_JOB:
        await this.automations.settle(job.data as AutomationSettleJobData);
        return;
      // one stored trigger event's routing to the automations it fires (collaboration spec §4.2)
      case TRIGGER_DISPATCH_JOB: {
        const data = job.data as TriggerDispatchJobData;
        const dispatch = await this.triggers.dispatch(data, {
          // A source that never answers leaves the event undelivered on the last attempt.
          finalAttempt: job.attemptsMade + 1 >= (job.opts?.attempts ?? 1),
        });
        if (dispatch !== undefined) {
          if (token === undefined)
            throw new Error("Delaying a trigger job requires its worker lock");
          if (data.waitingForIsolation !== true) {
            await job.updateData({ ...data, waitingForIsolation: true });
          }
          await job.moveToDelayed(dispatch.deferUntil, token);
          throw new DelayedError();
        }
        return;
      }
      // one coalescing window of an event automation's events for one subject (spec §4.7)
      case AUTOMATION_COALESCE_JOB:
        await this.coalescer.flush(job.data as AutomationCoalesceJobData);
        return;
      // a blob nothing points at any more, or an upload's unused staging object (file library §3)
      case BLOB_DELETE_JOB:
        await this.blobObjects.deleteBlob(job.data as BlobDeleteData);
        return;
      case FILE_STAGING_DELETE_JOB:
        await this.blobObjects.deleteStaging(job.data as FileStagingDeleteData);
        return;
      case FILE_RELEASE_JOB:
        await this.blobObjects.releaseFile(job.data as FileReleaseData);
        return;
      // the hashing of migrated blobs: the dispatcher, then one org's batch (file library §9)
      case FILE_LIBRARY_HASH_JOB:
        await this.hashing.dispatch();
        return;
      case FILE_LIBRARY_HASH_ORG_JOB:
        await this.hashing.runOrgBatch(job.data as HashOrgData);
        return;
      // a platform icon object no row names any more, or an upload's orphan check (§10.2.1)
      case PLATFORM_ICON_DELETE_JOB:
        await this.platformIcons.deleteObject(job.data as PlatformIconDeleteData);
        return;
      // a deleted conversation's notice to its device's services (close tabs on delete §4.3)
      case CONVERSATION_NOTICE_JOB: {
        const { orgId, noticeId } = job.data as ConversationNoticeJobData;
        // a short device budget: a silent machine never holds a maintenance slot for long
        await this.notices.attempt(orgId, noticeId, { timeoutMs: NOTICE_PROMPT_TIMEOUT_MS });
        return;
      }
      // a service's live loopback port set sent to it, after revoking what the device now
      // refuses (browser loopback port grants design §4)
      case LOOPBACK_REFRESH_JOB:
        await this.loopback.refresh(
          job.data as LoopbackRefreshJobData,
          AbortSignal.timeout(LOOPBACK_REFRESH_TIMEOUT_MS),
        );
        return;
      // a revoked private host: the device's commands that may hold it are killed by their exec
      // tags. A failure throws (the job is retried); once its retries are spent the row stays
      // owed and the sweep owes it again (`PrivateHostKills`)
      case PRIVATE_HOST_REVOKE_JOB: {
        const data = job.data as PrivateHostRevokeData;
        await withOrgScope(data.orgId, () => this.privateHostKills.deliver(data));
        return;
      }
      // a switched-off extension's host services on the machines that run them (local agents
      // spec, call 5)
      case HOST_SERVICES_STOP_JOB:
        await this.hostServices.deliverOwedStops(
          job.data as HostServicesStopJobData,
          this.emergency,
        );
        return;
      case RESTART_DELIVERY_JOB:
        await this.hostServices.announceRestartDelivery(job.data as RestartDeliveryNotice);
        return;
      case RESTART_RECHECK_JOB:
        await this.hostServices.announceRestartRecheck(job.data);
        return;
      case RESTART_CONFIRM_JOB:
        await this.hostServices.announceRestartConfirmation(job.data as RestartConfirmNotice);
        return;
      // Both notices carry only a snapshot pointer. The authenticated
      // gateway reads the committed phase, never a requested operation.
      case RESTART_CANCEL_JOB:
      case RESTART_PREPARE_JOB:
        await this.hostServices.announceRestartPreparation(job.data as RestartPrepareNotice);
        return;
      // a device provider switched off: every gateway closes its machines (4004)
      case DEVICE_PROVIDER_OFF_JOB:
        await this.hostServices.announceProviderOff(job.data as DeviceProviderOffJobData);
        return;
      // a large idle conversation's compaction before its prompt cache expires (idle compaction §4.3)
      case IDLE_COMPACTION_JOB: {
        const data = job.data as IdleCompactionJobInput;
        await this.inOwnerScope(
          job,
          resolveRunOrg(this.db.db, data.runId, data.conversationId),
          (orgId) => this.idleCompaction.fire({ ...data, orgId }),
        );
        return;
      }
      // a finished run's `git.fetch` summaries, owed by its terminal transaction (git spec §9)
      case GIT_FETCH_AUDIT_JOB: {
        const { runId } = job.data as GitFetchAuditJobData;
        await this.inOwnerScope(job, resolveRunOrg(this.db.db, runId), () =>
          this.gitRunEnd.writeFetchSummaries(runId),
        );
        return;
      }
      // a browser kill's fan-out to open pages, owed by the revocation (plan task 1.5b)
      case CLIENT_KILL_JOB:
        await this.clientKill.run(job.data as ClientKillJobData);
        return;
      default:
        if (await this.scheduled.runNow(job.name)) return;
        // never completed unrun: in a rolling deploy an old worker meets a job a newer replica
        // owed (its outbox row is gone once added); failing it leaves it to BullMQ's retries, so a
        // newer replica can take it within the job's attempts
        throw new Error(`unknown maintenance job "${job.name}"`);
    }
  }

  @OnWorkerEvent("failed")
  failed(job: Job | undefined, err: Error): void {
    if (err instanceof DelayedError) return;
    this.log.error("maintenance job failed", { name: job?.name, jobId: job?.id, err });
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.log.error("maintenance worker error", { err });
  }
}

/**
 * The maintenance queue's consumer: {@link MaintenanceProcessor}. Imported only by the worker role
 * (`WorkerModule`), so other roles get no processor and no BullMQ worker. It never starts by
 * itself: the worker role (`WorkerRole`) starts it after the extensions loaded.
 */
@Module({
  imports: [
    InvalidationHintsModule,
    // the periodic jobs' bodies (a periodic job's name enqueued here runs it once)
    KernelScheduleModule,
    ExtensionsModule,
    // the exact stop a revoked background start owes (SandboxOperationReconcileJob)
    BackgroundModule,
    // the background list hint after reconciling a start (SandboxOperationReconcileJob)
    EventLogModule,
    RuntimeModule,
    SandboxModule,
    ToolsModule,
    OrgsModule,
    // the automation fire job and the scanner (worker-only through this module)
    AutomationFireModule,
    // the trigger event dispatch job (worker-only through this module)
    TriggerDispatchModule,
    // the file library's blob and staging object deletions
    BlobObjectsModule,
    // the file library's hashing
    FileLibraryJobsModule,
    RetentionWorkerModule,
    ErasureWorkerModule,
    DialInRelayModule,
    // the platform icon object deletion
    PlatformIconObjectsModule,
    // a deleted conversation's notice to its device's services
    ConversationNoticesModule,
    // a switched-off extension's host services stop
    ExtensionDeviceAccessModule,
    // a finished run's git fetch summaries
    GitModule,
    // a browser kill's fan-out to open pages
    ClientModule,
    // a revoked private host's owed kill
    PrivateHostKillsModule,
    PermissionCeilingWritesModule,
    ServiceNetworksModule,
    SandboxProviderRegistryModule,
    InboxItemsModule,
    QueueModule.registerQueue(MAINTENANCE_QUEUE_NAME),
  ],
  providers: [
    GrantRepair,
    GrantWorker,
    DeviceStopHost,
    ProviderEmergencyStop,
    SandboxOperationReconcileJob,
    SandboxStopSweep,
    configuredProcessor(MaintenanceProcessor, MAINTENANCE_QUEUE_NAME, {
      concurrency: MAINTENANCE_CONCURRENCY,
    }),
  ],
  exports: [MaintenanceProcessor],
})
export class MaintenanceModule {}
