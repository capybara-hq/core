import { Module } from "@nestjs/common";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { ExtensionHost } from "../extensions/host.js";
import { SuperAdminLockModule } from "../identity/super-admin.js";
import { CloudCredentialAdmin, CloudKeyProbe } from "./cloud-credential-retire.js";
import { CloudCredentials } from "./cloud-credentials.js";
import { CloudKeysModule } from "./cloud-keys.module.js";
import { E2B_ENDPOINT_SOURCE } from "./e2b-inventory.js";

/** Retained platform credential versions: the snapshot, the read-only store, the version list and
 * the human-only retire (E2B transport spec §3). */
@Module({
  imports: [SuperAdminLockModule, CloudKeysModule, ExtensionsModule],
  providers: [
    CloudCredentials,
    CloudKeyProbe,
    CloudCredentialAdmin,
    // the retire probe sends through the kernel-owned E2B endpoint (#2312 N7)
    { provide: E2B_ENDPOINT_SOURCE, useExisting: ExtensionHost },
  ],
  exports: [CloudCredentials, CloudCredentialAdmin],
})
export class CloudCredentialsModule {}
