import { Module } from "@nestjs/common";
import { AttachmentsModule } from "../conversations/attachments.module.js";
import { DeviceProviderSelectionModule } from "../devices/device-provider-selection.module.js";
import { EvalBudgetModule } from "../evals/budget.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { LifecycleHooksModule } from "../extensions/lifecycle-hooks.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { ModelsModule } from "../models/models.module.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { ProvidersModule } from "../runtime/providers.js";
import { SkillsModule } from "../skills/skills.module.js";
import { ThemesModule } from "../themes/themes.module.js";
import { ToolsModule } from "../tools/tools.module.js";
import { AdminAgents } from "./admin-agents.js";
import { AgentLookupModule } from "./agent-lookup.js";
import { AgentProfileService } from "./agent-profile.service.js";
import { AgentsService } from "./agents.service.js";
import { AgentsFromTemplate } from "./from-template.service.js";
import { OnboardingChecklist } from "./onboarding-checklist.js";
import { OrgAgentTemplates } from "./org-templates.js";
import { PendingConnectorRequests } from "./pending-connector-requests.js";
import { PendingConnectorsService } from "./pending-connectors.service.js";
import { ReadinessService } from "./readiness.service.js";
import { AgentTemplatesService } from "./templates.js";

/**
 * Agents: the one {@link AgentsService} (definitions, versions, visibility; writes under the org
 * row lock), the agent templates (the plugin ones, and the org's own: `OrgAgentTemplates`),
 * creating agents from templates (`AgentsFromTemplate`) with its pending connector request seam
 * (`PendingConnectorRequests`, ruling P4-7), binding pending connectors
 * (`PendingConnectorsService`, P4-6) and the super admin's cross-org reads (`AdminAgents`). Reads
 * for a viewer are {@link AgentLookupModule}'s (re-exported), which the conversations and the
 * skill invoker use without this module.
 */
@Module({
  imports: [
    // invalidation hints its writers publish after their commit
    InvalidationHintsModule,
    AgentLookupModule,
    DeviceProviderSelectionModule,
    // avatar uploads
    AttachmentsModule,
    OrgLockModule,
    ProvidersModule,
    SkillsModule,
    ToolsModule,
    // cancels the deleted agent's eval runs
    EvalBudgetModule,
    // creating from a template: the extension tools and the tier purposes (rulings P4-4, P4-5)
    ExtensionsModule,
    ModelsModule,
    // the agent delete records `agent.deleted` deliveries
    LifecycleHooksModule,
    // the avatar presets of the org's default theme: avatar inputs and the random default
    ThemesModule,
  ],
  providers: [
    AgentsService,
    AdminAgents,
    AgentProfileService,
    AgentTemplatesService,
    OrgAgentTemplates,
    AgentsFromTemplate,
    PendingConnectorRequests,
    PendingConnectorsService,
    ReadinessService,
    OnboardingChecklist,
  ],
  exports: [
    AgentLookupModule,
    AgentsService,
    AdminAgents,
    AgentProfileService,
    AgentTemplatesService,
    OrgAgentTemplates,
    AgentsFromTemplate,
    PendingConnectorRequests,
    PendingConnectorsService,
    ReadinessService,
  ],
})
export class AgentsModule {}
