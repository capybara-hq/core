import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { DeviceSettingsPush } from "../../dial-in/device-settings.js";
import type { DialInHandlers } from "../../dial-in/handlers.js";
import type { DialInMachines } from "../../dial-in/machines.js";
import type { DialInRelay } from "../../dial-in/relay.js";
import type { ExtensionDisplayNames } from "../../extensions/display-name.js";
import type { PluginGuides } from "../../extensions/plugin-guides.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { DeviceReports } from "../../sandbox/device-reports.js";
import type { PermissionCeilingWrites } from "../../sandbox/permission-ceiling-writes.js";
import type { PermissionConfigPublication } from "../../sandbox/permission-config-publication.js";
import type { PermissionFacts } from "../../sandbox/permission-facts.js";
import type { DeviceProviders } from "../../sandbox/providers.js";
import type { SandboxService } from "../../sandbox/sandbox.service.js";
import type { DeviceAccess } from "../access.js";
import type { DeviceProviderSelection } from "../device-provider-selection.js";
import type { DeviceView } from "./types.js";

/**
 * Live adapter exposing `DevicesService` dependencies and cross-module methods to submodules.
 * The `db` getter resolves dynamically against the active transaction context, and cross-method
 * calls route through `this` on the service instance so `@Transactional` boundaries and `vi.spyOn`
 * test seams stay intact.
 */
export interface DevicesHost {
  readonly hints: HintPublisher;
  readonly db: KernelSchemaDb;
  readonly config: Pick<KernelConfigService, "get" | "fieldSource">;
  readonly selection: Pick<
    DeviceProviderSelection,
    "onInOrg" | "isOnInOrg" | "defaultFor" | "defaultNameFor" | "provisioningPaused"
  >;
  readonly sandbox: Pick<SandboxService, "devicePolicy" | "deviceLimits" | "limitsState">;
  readonly outbox: Pick<OutboxService, "add">;
  readonly access: Pick<DeviceAccess, "usable">;
  readonly relay: Pick<DialInRelay, "online">;
  readonly providers: Pick<DeviceProviders, "forDevice">;
  readonly machines: Pick<DialInMachines, "revokeActive" | "revokeMachine" | "logOut">;
  readonly ceilings: PermissionCeilingWrites;
  readonly publication: PermissionConfigPublication;
  readonly facts: Pick<PermissionFacts, "deviceSandbox" | "deviceSandboxFacts">;
  readonly displayNames: Pick<ExtensionDisplayNames, "many">;
  readonly reports: Pick<DeviceReports, "read">;
  readonly dialIn: Pick<DialInHandlers, "onInOrg">;
  readonly guides: Pick<PluginGuides, "deviceGuides">;
  readonly settings: Pick<DeviceSettingsPush, "send">;

  get(orgId: string, accountId: string, id: string): Promise<DeviceView>;
  ensureDefault(orgId: string, accountId: string): Promise<string | null>;
  insertDefault(orgId: string, accountId: string, provider: string): Promise<string | null>;
  keepAwakeLocked(
    orgId: string,
    id: string,
    keepAwake: "off" | "while-busy" | "connected",
  ): Promise<void>;
}
