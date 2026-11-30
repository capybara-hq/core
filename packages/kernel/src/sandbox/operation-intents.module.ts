import { Module } from "@nestjs/common";
import { EventLogModule } from "../conversations/event-log.js";
import { OperationAuthorityModule } from "./operation-authority.module.js";
import { SandboxOperationIntents } from "./operation-intents.js";
import { OperationPayloads } from "./operation-payloads.js";
import { PermissionAuthorityModule } from "./permission-authority.module.js";
@Module({
  imports: [OperationAuthorityModule, PermissionAuthorityModule, EventLogModule],
  providers: [OperationPayloads, SandboxOperationIntents],
  exports: [SandboxOperationIntents],
})
export class OperationIntentsModule {}
