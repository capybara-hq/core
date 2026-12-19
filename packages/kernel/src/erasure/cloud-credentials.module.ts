import { Module } from "@nestjs/common";
import { SuperAdminLockModule } from "../identity/super-admin.js";
import { CloudCredentialAdmin, CloudKeyProbe } from "./cloud-credential-retire.js";
import { CloudCredentials } from "./cloud-credentials.js";
import { CloudKeysModule } from "./cloud-keys.module.js";

/** Retained platform credential versions: the snapshot, the read-only store, the version list and
 * the human-only retire (E2B transport spec §3). */
@Module({
  imports: [SuperAdminLockModule, CloudKeysModule],
  providers: [CloudCredentials, CloudKeyProbe, CloudCredentialAdmin],
  exports: [CloudCredentials, CloudCredentialAdmin],
})
export class CloudCredentialsModule {}
