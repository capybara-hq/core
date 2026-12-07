import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { CapabilityAvailability } from "../../extensions/capability-availability.js";
import { CapabilityPointParams } from "../../extensions/capability-availability.schemas.js";
import { ExtensionPointDefaults } from "../../extensions/point-defaults.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { defineOperation } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { otherOrgExtensions } from "./other-orgs.js";

@Injectable()
export class CapabilityAvailabilityOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(CapabilityAvailability) private readonly availability: CapabilityAvailability,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ExtensionPointDefaults) private readonly defaults: ExtensionPointDefaults,
  ) {}

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "extensions.platform-provider-availability",
        description:
          "Read a point's platform provider switches (super admin). A registered provider can be switched off without stopping its extension. Use a versionless point name such as web-search.",
        input: CapabilityPointParams.strict(),
        example: { point: "web-search" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/capability-availability/:point"],
        confirm: "read",
        run: async ({ point }, ctx) => {
          const other = await otherOrgExtensions(this.kdb.db, ctx.orgId);
          const providers = await this.availability.listPlatform(point);
          return { providers: providers.filter(({ extension }) => !other.has(extension)) };
        },
      }),
      defineOperation({
        id: "extensions.platform-point-defaults",
        description:
          "Read the platform's default and currently eligible providers for each web point (super admin).",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extension-points"],
        confirm: "read",
        run: async (_input, ctx) => ({
          points: await this.defaults.listPlatform(
            await otherOrgExtensions(this.kdb.db, ctx.orgId),
          ),
        }),
      }),
      defineOperation({
        id: "extensions.org-provider-availability",
        description:
          "Read provider switches for points that support an org-level switch (org admins). Enabled is the org choice; effective also accounts for the platform provider switch.",
        input: CapabilityPointParams.strict(),
        example: { point: "context" },
        authz: { orgAction: "org.extensions.manage" },
        mirrors: ["GET /api/v1/orgs/:orgId/capability-availability/:point"],
        confirm: "read",
        run: async ({ point }, ctx) => ({
          providers: await this.availability.listOrg(ctx.orgId, point),
        }),
      }),
    ]);
  }
}
