import { Inject, Injectable, Module } from "@nestjs/common";
import { z } from "zod";
import { ConversationsModule } from "../conversations/conversations.module.js";
import { DevicesModule } from "../devices/devices.module.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { ExtensionHost } from "../extensions/host.js";
import { DeviceCleanupAllowance } from "../extensions/isolated/lanes.js";
import { BlobObjectsModule } from "../files/blob-objects.js";
import { BlobSweepModule } from "../files/blob-sweep.job.js";
import { SuperAdminLockModule } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { RetentionReportObligationsModule } from "../retention/report-obligations.js";
import { DeviceReports } from "../sandbox/device-reports.js";
import { E2bCreateModule } from "../sandbox/e2b-create.module.js";
import { E2bMaintenance } from "../sandbox/e2b-maintenance.js";
import { E2bMarkersModule } from "../sandbox/e2b-markers.module.js";
import { SandboxLeases } from "../sandbox/leases.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { AccountErasure } from "./account-worker.js";
import { CloudKeysModule } from "./cloud-keys.module.js";
import { CloudAbandonment } from "./cloud-outcomes.js";
import { CloudErasureHost, CloudRecovery } from "./cloud-recovery.js";
import { CloudSchedule } from "./cloud-schedule.js";
import { CloudStaging } from "./cloud-staging.js";
import { CloudSweep } from "./cloud-sweep.js";
import { AccountDeviceCleanup } from "./device-cleanup.js";
import { E2bCloudErasure } from "./e2b-cloud-erasure.js";
import { E2bCreateReconcile } from "./e2b-create-reconcile.js";
import { E2B_ENDPOINT_SOURCE, E2bInventory, E2bInventoryHost } from "./e2b-inventory.js";
import { ErasureModule } from "./erasure.module.js";
import { parseErasureGeneration } from "./jobs.js";
import { KubernetesCloudErasure, ProviderCloudErasure } from "./kubernetes-cloud-erasure.js";
import { DeviceKubernetesInventory } from "./kubernetes-inventory.js";
import { KubernetesObjects } from "./kubernetes-objects.js";
import { OrgErasure } from "./org-worker.js";
import { ErasureRequests } from "./requests.js";

@Injectable()
export class ErasureWorker {
  constructor(
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(CloudSweep) readonly cloud: Pick<CloudSweep, "run">,
    @Inject(E2bCreateReconcile) readonly createReconcile: Pick<E2bCreateReconcile, "run">,
    @Inject(ErasureRequests) private readonly requests: ErasureRequests,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgErasure) private readonly orgs: OrgErasure,
    @Inject(AccountErasure) private readonly accounts: AccountErasure,
  ) {}

  async run(requestId: unknown, jobId: string | undefined) {
    const settings = this.config.get().retention;
    if (!settings.erasureEnabled || !settings.destructiveEnabled) return;
    const id = z.uuid().safeParse(requestId);
    if (!id.success) return;
    const generation = parseErasureGeneration(id.data, jobId);
    if (generation === undefined) return;
    const owner = await this.requests.resolveOwner(id.data);
    if (!owner) return;
    const orgId = owner.org_id;
    const process = async () => {
      try {
        if (orgId === null) await this.accounts.run(id.data, generation);
        else await this.orgs.run(id.data, generation, orgId);
      } catch (error) {
        await this.recordFailure(id.data, generation);
        throw error;
      }
    };
    if (orgId === null) await asPlatform("process a deployment account erasure request", process);
    else await withOrgScope(orgId, process);
  }

  @Transactional()
  private async recordFailure(id: string, generation: number) {
    const work = await this.requests.claim(id, generation);
    if (!work || work.stage === "done") return;
    await this.requests.advance(
      work,
      work.stage,
      "processing-failed",
      new Date(Date.now() + 300_000),
    );
  }
}

@Module({
  imports: [
    ErasureModule,
    SuperAdminLockModule,
    DevicesModule,
    SandboxModule,
    ConversationsModule,
    BlobObjectsModule,
    BlobSweepModule,
    RetentionReportObligationsModule,
    OrgLockModule,
    StorageModule,
    CloudKeysModule,
    E2bMarkersModule,
    E2bCreateModule,
    // the kernel-owned E2B endpoint (#2312 N7); DevicesModule already reaches it: no new cycle
    ExtensionsModule,
  ],
  providers: [
    CloudStaging,
    E2bMaintenance,
    DeviceCleanupAllowance,
    CloudSchedule,
    CloudRecovery,
    KubernetesObjects,
    DeviceKubernetesInventory,
    KubernetesCloudErasure,
    E2bCloudErasure,
    { provide: CloudErasureHost, useClass: ProviderCloudErasure },
    CloudSweep,
    E2bInventory,
    E2bInventoryHost,
    E2bCreateReconcile,
    { provide: E2B_ENDPOINT_SOURCE, useExisting: ExtensionHost },
    CloudAbandonment,
    ErasureWorker,
    OrgErasure,
    AccountErasure,
    AccountDeviceCleanup,
  ],
  exports: [ErasureWorker, DeviceCleanupAllowance, E2bMaintenance],
})
export class ErasureWorkerModule {
  constructor(
    @Inject(DeviceReports) reports: DeviceReports,
    @Inject(E2bMaintenance) maintenance: E2bMaintenance,
    @Inject(SandboxLeases) leases: SandboxLeases,
  ) {
    reports.registerE2bWorker(maintenance, leases);
  }
}
