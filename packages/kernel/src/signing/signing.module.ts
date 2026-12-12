import { Module } from "@nestjs/common";
import { EventLogModule } from "../conversations/event-log.js";
import { DialInRelayModule } from "../dial-in/relay.module.js";
import { PermissionCeilingWritesModule } from "../sandbox/permission-authority.module.js";
import { Delegations } from "./delegations.service.js";
import { MachineConsentSigning } from "./machine-consent-signing.js";
import { SignedOpsModule } from "./signed-ops.js";
import { SigningKeys } from "./signing-keys.service.js";
import { SigningRequests } from "./signing-requests.service.js";

@Module({
  imports: [DialInRelayModule, EventLogModule, SignedOpsModule, PermissionCeilingWritesModule],
  providers: [Delegations, SigningKeys, SigningRequests, MachineConsentSigning],
  exports: [Delegations, SigningKeys, SigningRequests, MachineConsentSigning, SignedOpsModule],
})
export class SigningModule {}
