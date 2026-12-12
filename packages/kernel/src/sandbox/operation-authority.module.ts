import { Module } from "@nestjs/common";
import { PermissionProfileStoreModule } from "../conversations/permission-profile-store.module.js";
import { DialInRelayModule } from "../dial-in/relay.module.js";
import { NetworkGrantsModule } from "./network-grants.module.js";
import { SandboxOperationAuthority } from "./operation-authority.js";
import { OperationRulesService } from "./operation-rules.js";
import { PermissionAuthorityModule } from "./permission-authority.module.js";
import { PermissionCallGrantsModule } from "./permission-call-grants.module.js";
import { PermissionFactsModule } from "./permission-facts.module.js";
@Module({
  imports: [
    DialInRelayModule,
    PermissionFactsModule,
    PermissionCallGrantsModule,
    PermissionProfileStoreModule,
    PermissionAuthorityModule,
    NetworkGrantsModule,
  ],
  providers: [SandboxOperationAuthority, OperationRulesService],
  exports: [SandboxOperationAuthority, OperationRulesService],
})
export class OperationAuthorityModule {}
