import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import type { z } from "zod";
import { ConversationDevices } from "../devices/conversation-devices.js";
import { DeviceProjectsService } from "../devices/device-projects.service.js";
import { DevicesModule } from "../devices/devices.module.js";
import { checkProjectBinding } from "../devices/project-lookup.js";
import { ApiError } from "../errors.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { ExtensionPointDefaults } from "../extensions/point-defaults.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { deviceHasOwner } from "../sandbox/device-owner.js";
import { locationOf, locationRows } from "./conversation-lists.js";
import type { LocationReference } from "./conversations.schemas.js";
import { TARGET_POINT } from "./external/external-calls.js";

export type LocationRef = z.infer<typeof LocationReference>;
export interface DraftLocation {
  deviceId: string;
  project: { name: string; path: string } | null;
}

const changed = () =>
  new ApiError(
    "conflict",
    "This location is unavailable or changed. Choose the device and project again.",
  );

@Injectable()
export class ConversationLocations {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<ExtensionPointDefaults, "providersFor">,
    @Inject(DeviceProjectsService)
    private readonly projects: Pick<
      DeviceProjectsService,
      "instanceProjectReach" | "resolveForBinding"
    >,
    @Inject(ConversationDevices) private readonly devices: Pick<ConversationDevices, "forNew">,
  ) {}

  async scope(orgId: string, accountId: string) {
    const targets = await this.points.providersFor(orgId, TARGET_POINT);
    const { providers } = await this.points.providersFor<DeviceProvider>(orgId, "device-provider");
    return {
      orgId,
      accountId,
      serving: targets.providers.map((p) => p.extension),
      instanceProjectReach: () => this.projects.instanceProjectReach(orgId),
      deviceProviders: providers.map((p) => p.extension),
      projectProviders: providers
        .filter((p) => typeof p.impl.list === "function")
        .map((p) => p.extension),
      ownerProviders: providers.filter(deviceHasOwner).map((p) => p.extension),
    };
  }

  /** The representative pins the displayed name even when several aliases share a key. */
  async resolveLocation(
    orgId: string,
    accountId: string,
    key: string,
    conversationId?: string,
  ): Promise<DraftLocation | null> {
    const scope = await this.scope(orgId, accountId);
    const [row] = await locationRows(this.db, scope, {
      locationKey: key,
      ...(conversationId !== undefined && { conversationId }),
      archived: "all",
      limit: 1,
      perGroup: 1,
    });
    if (!row?.can_new || row.device_id === null) return null;
    const location = locationOf(row);
    return {
      deviceId: row.device_id,
      project: location.kind === "project" ? location.project : null,
    };
  }

  /** Recheck explicit picker overrides as well as the optional sidebar reference. */
  async validatePick(
    orgId: string,
    accountId: string,
    pick: {
      deviceId?: string | null;
      project?: string | undefined;
      locationRef?: LocationRef | undefined;
      projectBinding?: string | undefined;
    },
  ): Promise<DraftLocation> {
    const { deviceId, project, locationRef, projectBinding } = pick;
    if (!deviceId || (projectBinding && !project)) throw changed();
    if (locationRef) {
      const location = await this.validate(orgId, accountId, locationRef, pick);
      if (project) checkProjectBinding(deviceId, project, location.project?.path, projectBinding);
      return location;
    }
    if (!project || !projectBinding) throw changed();
    await this.devices.forNew(orgId, accountId, { deviceId });
    const current = await this.projects.resolveForBinding(orgId, deviceId, accountId, project);
    checkProjectBinding(deviceId, project, current.path, projectBinding);
    return { deviceId, project: current };
  }

  /** Run before resolving files or listing targets, then again under the device authority lock. */
  async validate(
    orgId: string,
    accountId: string,
    ref: LocationRef,
    pick?: { deviceId?: string | null; project?: string | undefined },
  ): Promise<DraftLocation> {
    const location = await this.resolveLocation(
      orgId,
      accountId,
      ref.locationKey,
      ref.conversationId,
    );
    if (
      !location ||
      (pick && (pick.deviceId !== location.deviceId || pick.project !== location.project?.name))
    )
      throw changed();
    const { deviceId, project } = location;
    await this.devices.forNew(orgId, accountId, { deviceId });
    if (project) {
      const current = await this.projects.resolveForBinding(
        orgId,
        deviceId,
        accountId,
        project.name,
      );
      if (current.name !== project.name || current.path !== project.path) throw changed();
    }
    return location;
  }
}

@Module({
  imports: [DevicesModule, ExtensionsModule],
  providers: [ConversationLocations],
  exports: [ConversationLocations],
})
export class ConversationLocationsModule {}
