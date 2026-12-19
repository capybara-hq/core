import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { CloudCredentialAdmin } from "../../erasure/cloud-credential-retire.js";
import { defineOperation } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { listCard } from "./list-handoff.js";

/** Retained cloud credential versions (E2B transport spec §3.4). Retiring one is human-only. */
@Injectable()
export class CloudCredentialsOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(CloudCredentialAdmin) private readonly admin: CloudCredentialAdmin,
  ) {}

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "devices.list-cloud-credentials",
        description:
          "The cloud engine keys the platform retained for cloud devices (super admin), one row per version: id, route, provider, seq (head is the version new devices get), createdAt, retiredAt, and pins by kind (liveAllocations, retiredAllocations, pendingIntents, identifiedIntents, settledIntents, recovery, lookups). A version is retired only by a super admin on the web page in the handoff card, never through this tool. Never returns a key or its fingerprint.",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/devices/cloud-credentials"],
        confirm: "read",
        run: () => this.admin.list(),
        handoff: (_input, result) =>
          listCard(result, "/admin/devices/cloud-credentials", {
            zh: "在网页上管理云设备密钥",
            en: "Manage cloud device keys on the web",
          }),
      }),
    ]);
  }
}
