import { Module } from "@nestjs/common";
import { EventLogModule } from "../conversations/event-log.js";
import { DialInRelayModule } from "../dial-in/relay.module.js";
import { MachineConsentSigning } from "./machine-consent-signing.js";
import { SignedOpsModule } from "./signed-ops.js";
import { SigningKeys } from "./signing-keys.service.js";
import { SigningRequests } from "./signing-requests.service.js";

@Module({
  imports: [DialInRelayModule, EventLogModule, SignedOpsModule],
  providers: [SigningKeys, SigningRequests, MachineConsentSigning],
  exports: [SigningKeys, SigningRequests, MachineConsentSigning, SignedOpsModule],
})
export class SigningModule {}
