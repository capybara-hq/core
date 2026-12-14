import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { NoResultError } from "kysely";
import { BackgroundTaskStopper } from "../background/stop.js";
import { BackgroundTaskStore } from "../background/store.js";
import { EventLog } from "../conversations/event-log.js";
import { type OperationIntent, SandboxOperationIntents } from "./operation-intents.js";
import { killTag } from "./operation-revoke.js";
import { DeviceProviders, servesDialIn } from "./providers.js";

/** A repair job can inspect or stop the original work. It has no dispatch path. */
@Injectable()
export class SandboxOperationReconcileJob {
  constructor(
    @Inject(SandboxOperationIntents) private readonly intents: SandboxOperationIntents,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(BackgroundTaskStore)
    private readonly tasks: Pick<BackgroundTaskStore, "byOperation" | "settleOwedCancel">,
    @Inject(BackgroundTaskStopper)
    private readonly stopper: Pick<BackgroundTaskStopper, "settleStopped">,
    @Optional() @Inject(EventLog) private readonly events?: Pick<EventLog, "publishChanged">,
  ) {}
  private async lookup(id: string) {
    try {
      return await this.intents.read(id);
    } catch (error) {
      if (error instanceof NoResultError) return undefined;
      throw error;
    }
  }
  private async original(row: OperationIntent) {
    const entry = this.providers.forDevice(row.provider);
    if (
      !entry ||
      entry.plugin !== row.provider ||
      (entry.version !== row.provider_version &&
        (!row.legacy || servesDialIn(entry) || entry.impl.declarations.owner))
    )
      throw new Error("The original provider is unavailable");
    return { provider: entry.impl, handle: await this.intents.originalHandle(row) };
  }
  async reconcile(id: string) {
    await this.intents.expirePayload(id);
    const row = await this.lookup(id);
    if (!row || row.legacy) return;
    if (row.state === "revoked") return this.revoke(id, row.revoke_attempt, row.org_id);
    if (row.state !== "started-or-unknown" && row.state !== "dispatching") return;
    if (row.method === "writeFile" || row.retain_until.getTime() <= Date.now())
      return this.intents.abandon(row);
    try {
      const { provider, handle } = await this.original(row);
      const status = parseOpResult(
        "backgroundStatus",
        await provider.backgroundStatus(handle, { tag: row.tag }, AbortSignal.timeout(30000)),
      );
      if (status.state === "unknown") {
        await this.intents.settle(
          row,
          {
            $failure: { kind: "failed", message: "The command never started on the device." },
          },
          true,
        );
      } else if (status.state === "too_old") {
        await this.intents.abandon(row);
      } else if (row.method === "background") {
        // Status carries no start time. Keep the reservation time and never invent a receipt.
        await this.intents.acknowledgeBackground(row, null);
      } else if (status.state === "running") {
        await this.intents.defer(row, false);
      } else if (status.exitCode == null) {
        await this.intents.abandon(row);
      } else {
        const { state: _, ...exit } = status;
        await this.intents.settle(row, {
          ...exit,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: true,
        });
      }
    } catch {
      await this.intents.defer(row, false);
      return;
    }
    if (row.method === "background" && row.conversation_id)
      await this.events?.publishChanged(row.conversation_id, "background");
  }
  async revoke(id: string, attempt?: number, orgId?: string) {
    let row = await this.lookup(id);
    if (!row || (orgId !== undefined && row.org_id !== orgId)) return;
    if (row.method === "background" && row.state !== "revoked") {
      if (!(await this.intents.adoptOwedStop(row))) return;
      row = await this.intents.read(id);
    }
    if (row.state !== "revoked" || row.revoke_acknowledged || row.owner_acknowledged_uncertain)
      return;
    if (attempt !== undefined && attempt !== row.revoke_attempt && !row.legacy) return;
    // Enrolled legacy work is settled only by the authenticated upgrade handshake.
    if (row.legacy && (await this.intents.legacyEnrollment(row))) return;
    if (row.method === "writeFile" || row.method === null) {
      await this.intents.acknowledgeRevocation(row);
      return;
    }
    const original = row;
    try {
      const { provider, handle } = await this.original(original);
      await killTag(provider, handle, original.tag, AbortSignal.timeout(30000));
      await this.intents.acknowledgeRevocation(original, async () => {
        if (original.method !== "background") return;
        const task = await this.tasks.byOperation(id);
        if (!task) return;
        if (
          task.orgId !== original.org_id ||
          task.deviceId !== original.device_id ||
          task.instanceId !== original.instance_id ||
          task.instanceGeneration !== String(original.instance_created_at?.getTime()) ||
          task.taskTag !== original.tag
        )
          throw new Error("The task no longer matches the stopped command");
        await this.stopper.settleStopped(task);
        await this.tasks.settleOwedCancel(task.id);
      });
    } catch {
      await this.intents.defer(original, true);
    }
  }
}
