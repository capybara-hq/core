import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { BrowserKillExposures } from "../../client/kill-exposures.service.js";
import {
  BrowserKillReportPathParams,
  PermissionNamePathParams,
  type PermissionReviewView,
  PermissionRevokeBody,
} from "../../extensions/permissions.schemas.js";
import {
  ExtensionPermissions,
  permissionConfirmUrl,
} from "../../extensions/permissions.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { defineOperation } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { assertExtensionNotOtherOrgs, otherOrgExtensions } from "./other-orgs.js";

/**
 * Platform operations of the extension permission routes (plan task 1.4a) and the isolation
 * status (1.4j). Reading, reviewing and revoking only narrow or show; approving is a human
 * security consent: no operation, the review hands off to the web confirm page.
 */

const NameInput = PermissionNamePathParams.strict();
const EXAMPLE = { name: "model-anthropic" };

@Injectable()
export class ExtensionPermissionOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(ExtensionPermissions) private readonly permissions: ExtensionPermissions,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(BrowserKillExposures) private readonly exposures: BrowserKillExposures,
  ) {}

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "extensions.permission-inventory",
        description:
          "List every installed extension's permission state on the platform (super admin): its revision, the admission decision (granted, partially revoked, missing a grant, waiting for an acknowledged review, needs republishing with purposes...), its revision grant with the serving and withdrawn keys and full-access realms, the approved and candidate revisions, and where each replica placed it. Other orgs' own extensions are only counted.",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extension-permissions"],
        confirm: "read",
        run: async (_input, ctx) => {
          const [inventory, theirs] = await Promise.all([
            this.permissions.inventory(),
            otherOrgExtensions(this.kdb.db, ctx.orgId),
          ]);
          return {
            ...inventory,
            entries: inventory.entries.filter((e) => !theirs.has(e.plugin)),
            otherOrgExtensions: inventory.entries.filter((e) => theirs.has(e.plugin)).length,
          };
        },
      }),
      defineOperation({
        id: "extensions.permission-review",
        description:
          "Read the permission review of an installed extension's current revision (super admin): every permission with its risk and purpose, what changed since its approval, where it runs and which realms need full access, the publisher evidence, and whether approving re-consents or continues the approved grant. Approving is done by a person on the web confirm page this hands off to; this operation never approves.",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extension-permissions/:name/review"],
        // Widening is reviewed through the super admin's web session.
        omits: ["scope", "orgs"],
        confirm: "read",
        errors: [
          {
            code: "extension.not_found",
            next: "Check the extension name with extensions.permission-inventory.",
          },
          {
            code: "extension.permission_review_unavailable",
            next: "Retry shortly; if it persists, the admin console shows why the package cannot be read.",
          },
        ],
        run: async (input, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, input.name, ctx.orgId);
          return this.permissions.review(input.name);
        },
        handoff: (input, result) => {
          const review = result as PermissionReviewView | null;
          if (!review) return null;
          return {
            kind: "handoff",
            title: {
              zh: "审阅并确认扩展权限",
              en: "Review and confirm the extension's permissions",
            },
            target: { type: "link", url: permissionConfirmUrl(input.name) },
          };
        },
      }),
      defineOperation({
        id: "extensions.revoke-permissions",
        description:
          "Revoke permissions of an installed extension revision's grant on the platform (super admin): listed keys (a realm's full access is its execution.full-access:<realm> key) or the whole grant. Pass the inventory grant generation for personal storage. Echo storageCleanup from inventory with cleanupOnly=true and no keys to fence only cleanup, or with the exact private alias key to withdraw that alias. Revoking only narrows; restoring needs a new review by a person. Each replica refuses the revoked keys within 5 seconds; a revoked whole grant, or a revoked server full access the remaining grant cannot run without, unloads the extension until a new review.",
        input: z.object({ name: NameInput.shape.name, ...PermissionRevokeBody.shape }).strict(),
        example: {
          name: "model-anthropic",
          revision: { version: "1.0.0", sha512: "0".repeat(128) },
          keys: ["execution.full-access:browser"],
        },
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/extension-permissions/:name/revoke"],
        confirm: "platform",
        summary: (i) => {
          if (i.cleanupOnly) {
            return {
              zh: `仅撤回扩展 ${i.name} 的分段上传清理权限`,
              en: `Withdraw only multipart cleanup permission for ${i.name}`,
            };
          }
          if (i.keys) {
            return {
              zh: `撤回扩展 ${i.name} ${i.revision.version} 的权限：${i.keys.join("、")}`,
              en: `Revoke ${i.keys.join(", ")} from extension ${i.name} ${i.revision.version}`,
            };
          }
          return {
            zh: `撤回扩展 ${i.name} ${i.revision.version} 的全部授权`,
            en: `Revoke the whole grant of extension ${i.name} ${i.revision.version}`,
          };
        },
        errors: [
          {
            code: "extension.permission_review_stale",
            next: "Read extensions.permission-inventory and confirm the current grant generation.",
          },
          {
            code: "extension.permission_keys_unknown",
            next: "Read extensions.permission-inventory for the revision's serving keys.",
          },
          {
            code: "extension.permission_grant_not_found",
            next: "The revision has no live grant; read extensions.permission-inventory.",
          },
        ],
        run: async ({ name, ...body }, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, name, ctx.orgId);
          return this.permissions.revoke(ctx.actorAccountId, name, body);
        },
      }),
      defineOperation({
        id: "extensions.kill-exposures",
        description:
          "List browser kill exposure reports for an extension that reached this org. The full deployment report is in the super admin console.",
        input: NameInput,
        example: EXAMPLE,
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extension-permissions/:name/kills"],
        confirm: "read",
        run: async ({ name }, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, name, ctx.orgId);
          return this.exposures.list(name, { orgId: ctx.orgId });
        },
      }),
      defineOperation({
        id: "extensions.kill-exposure",
        description:
          "Read a browser kill report's exposure evidence for this org. Returns the org's affected members and shares. Use the super admin console for the full deployment report and any containment decision.",
        input: BrowserKillReportPathParams.strict(),
        example: { ...EXAMPLE, killId: "00000000-0000-4000-8000-000000000001" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extension-permissions/:name/kills/:killId"],
        confirm: "read",
        errors: [
          {
            code: "extension.not_found",
            next: "List visible reports with extensions.kill-exposures.",
          },
        ],
        run: async ({ name, killId }, ctx) => {
          await assertExtensionNotOtherOrgs(this.kdb.db, name, ctx.orgId);
          return this.exposures.detail(name, killId, { orgId: ctx.orgId });
        },
      }),
      defineOperation({
        id: "extensions.isolation-status",
        description:
          "Read the platform's extension isolation status (super admin): not configured, or each replica's isolation supervisor checks (Engine guard reachable, Engine runtime, runtime image, PostgreSQL socket) with the first failure, the plugins a failing supervisor pauses, and the private endpoints isolated plugins cannot reach. Not configured, nothing is probed.",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/extension-isolation"],
        confirm: "read",
        run: async (_input, ctx) => {
          const [status, theirs] = await Promise.all([
            this.permissions.isolationStatus(),
            otherOrgExtensions(this.kdb.db, ctx.orgId),
          ]);
          if (status.state === "not_configured") return status;
          // another org's own extensions are never named in this org's conversation
          return {
            ...status,
            paused: status.paused.filter((p) => !theirs.has(p.plugin)),
            privateEndpointGaps: status.privateEndpointGaps.filter((g) => !theirs.has(g.plugin)),
          };
        },
      }),
    ]);
  }
}
