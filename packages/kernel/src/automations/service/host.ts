import type { Channel } from "@capybara-hq/plugin-sdk";
import type { AgentLookup, AgentView } from "../../agents/agent-lookup.js";
import type { ConversationAccess } from "../../conversations/access.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { DevicesService } from "../../devices/devices.service.js";
import type { CapabilityAvailability } from "../../extensions/capability-availability.js";
import type { ExtensionDisplayNames } from "../../extensions/display-name.js";
import type { PlatformCapabilityPolicy } from "../../extensions/platform-capability-policy.js";
import type { ExtensionPointDefaults } from "../../extensions/point-defaults.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { ProviderRegistry } from "../../runtime/providers.js";
import type { SandboxService } from "../../sandbox/sandbox.service.js";
import type { ServiceNetworks } from "../../sandbox/service-networks.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { EffectiveAutomationSettings } from "../effective-settings.js";
import type { AutomationStore } from "../store.js";
import type { Automation, AutomationGrant, AutomationMode, AutomationTrigger } from "../types.js";
import type {
  AgentToolFacts,
  AutomationActor,
  AutomationView,
  EventTriggerInput,
  GrantApprovalSource,
  GrantInput,
  TaskPick,
  TaskTarget,
} from "./types.js";

/**
 * Live adapter exposing `AutomationsService` dependencies and cross-module methods to submodules.
 * Cross-method calls route through `this` on the service instance so `@Transactional` boundaries
 * and `vi.spyOn` test seams keep working dynamically.
 */
export interface AutomationsHost {
  readonly db: KernelSchemaDb;
  readonly devices: DevicesService;
  readonly config: Pick<KernelConfigService, "get" | "fieldSource">;
  readonly store: AutomationStore;
  readonly orgLock: Pick<OrgLock, "lockAndAuthorize">;
  readonly agents: Pick<AgentLookup, "get">;
  readonly access: Pick<ConversationAccess, "isAccessible">;
  readonly tools: Pick<ToolRegistry, "forAgent">;
  readonly extensions: Pick<ExtensionRegistry, "list">;
  readonly providers: Pick<ProviderRegistry, "resolve">;
  readonly log: Pick<KernelLogger, "warn">;
  readonly networks: ServiceNetworks;
  readonly outbox: Pick<OutboxService, "add">;
  readonly sandbox: Pick<SandboxService, "ceilingLimits" | "devicePolicy">;
  readonly points: Pick<ExtensionPointDefaults, "providersFor">;
  readonly availability: Pick<CapabilityAvailability, "platformAllows">;
  readonly platformCapabilities: Pick<PlatformCapabilityPolicy, "deniedExtensions">;
  readonly displayNames: Pick<ExtensionDisplayNames, "many">;

  get(orgId: string, actor: AutomationActor, id: string): Promise<AutomationView>;
  liveRole(orgId: string, accountId: string): Promise<OrgRole>;
  lockOwn(orgId: string, accountId: string, role: OrgRole, id: string): Promise<Automation>;
  lockManaged(
    orgId: string,
    accountId: string,
    id: string,
    creatorAction: "org.read" | "automations.use",
  ): Promise<{ task: Automation; byAdmin: boolean }>;
  checkEventTrigger(
    orgId: string,
    input: EventTriggerInput,
    settings: EffectiveAutomationSettings,
  ): Promise<AutomationTrigger>;
  checkTarget(orgId: string, accountId: string, agentId: string, target: TaskTarget): Promise<void>;
  channelFeatures(plugin: string): Channel["features"] | undefined;
  checkPick(
    orgId: string,
    accountId: string,
    agent: AgentView,
    mode: AutomationMode,
    pick: TaskPick,
    deviceChanged?: boolean,
  ): Promise<void>;
  resolveGrants(
    orgId: string,
    role: OrgRole,
    agent: AgentView,
    grants: readonly GrantInput[],
    deviceId: string | null,
    source: GrantApprovalSource,
  ): Promise<AutomationGrant[]>;
  agentToolFacts(orgId: string, accountId: string, agentId: string): Promise<AgentToolFacts | null>;
  invalidateDeviceGrant(orgId: string, taskId: string, actorAccountId: string): Promise<boolean>;
  requireDelegation(orgId: string, task: Automation): Promise<void>;
  taskDeviceOf(
    orgId: string,
    task: {
      mode: AutomationMode;
      deviceId: string | null;
      conversationId: string | null;
    },
  ): Promise<string | null>;
}
