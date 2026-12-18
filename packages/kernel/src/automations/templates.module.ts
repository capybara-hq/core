import { Module } from "@nestjs/common";
import { AgentsModule } from "../agents/agents.module.js";
import { AutomationsModule } from "./automations.module.js";
import { AutomationTemplatesService } from "./templates.service.js";

/** Plugin automation templates: the agents (from templates) and automations modules together. */
@Module({
  imports: [AgentsModule, AutomationsModule],
  providers: [AutomationTemplatesService],
  exports: [AutomationTemplatesService],
})
export class AutomationTemplatesModule {}
