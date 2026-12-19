import { Module } from "@nestjs/common";
import { CloudCredentialsModule } from "../erasure/cloud-credentials.module.js";
import { E2bCreateIntents, E2bCreateLock, E2bRouteLock } from "./e2b-create.js";
import { E2B_CREATE_BACKEND } from "./e2b-create-token.js";
import { E2bMarkersModule } from "./e2b-markers.module.js";

/**
 * The E2B create intent (spec §5.1). The extension host finds it at the time of use
 * ({@link E2B_CREATE_BACKEND}), since this module sits above the host (the credential store imports
 * the extensions module).
 */
@Module({
  imports: [CloudCredentialsModule, E2bMarkersModule],
  providers: [
    E2bCreateLock,
    E2bRouteLock,
    E2bCreateIntents,
    { provide: E2B_CREATE_BACKEND, useExisting: E2bCreateIntents },
  ],
  exports: [E2bCreateIntents, E2B_CREATE_BACKEND],
})
export class E2bCreateModule {}
