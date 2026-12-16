import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { normalizeGitRepo } from "../automations/grant-rules.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import {
  assertReadablePage,
  PAGED_TOTAL_CAP,
  PageQueryFields,
  pageOf,
  pageOffset,
} from "../infra/paging/paged-read.js";
import { PlatformOperations } from "../platform/registry.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import {
  readOrgGitPushDenials,
  readOrgToolPolicies,
  writeOrgGitPushDenial,
  writeOrgToolPolicy,
} from "../tools/org-tool-policies.js";
import { OrgToolSwitches } from "../tools/org-tool-switches.js";
import { ToolRegistry } from "../tools/registry.js";
import { OrgLock } from "./org-lock.js";
import { OrgSecurityCeilingsPatchSchema, OrgSettingsService } from "./settings.service.js";

type ToolSource = "builtin" | "connector" | "extension" | "operation" | "unavailable";

const ToolKey = z.string().min(1).max(200);
const Policy = z.enum(["allow", "ask", "deny"]);
const POLICY_RANK = { allow: 0, ask: 1, deny: 2 } as const;
const Revision = z.string().regex(/^[a-f0-9]{64}$/);
const GitTarget = z
  .string()
  .min(1)
  .max(200)
  .transform((value) => (value.trim() === "*" ? "*" : normalizeGitRepo(value)))
  .pipe(z.string());
/**
 * The ceilings and one page of the tool policies, by tool key, by page number without a snapshot
 * (table pagination spec §2.3: the tool list follows the loaded extensions and the policies are
 * edited in place).
 */
export const OrgSecurityQuerySchema = z.object({ ...PageQueryFields }).strict();

export const OrgSecurityPatchSchema = OrgSecurityCeilingsPatchSchema.extend({
  expectedRevision: Revision,
  confirmation: Revision.optional(),
  tools: z
    .array(z.object({ toolKey: ToolKey, policy: Policy, unattendedPolicy: Policy }).strict())
    .max(100)
    .optional(),
  gitPush: z
    .array(z.object({ target: GitTarget, denied: z.boolean() }).strict())
    .max(100)
    .optional(),
})
  .strict()
  .superRefine((input, ctx) => {
    if (new Set(input.tools?.map(({ toolKey }) => toolKey)).size !== (input.tools?.length ?? 0))
      ctx.addIssue({ code: "custom", path: ["tools"], message: "Each tool can be edited once" });
    if (new Set(input.gitPush?.map(({ target }) => target)).size !== (input.gitPush?.length ?? 0))
      ctx.addIssue({
        code: "custom",
        path: ["gitPush"],
        message: "Each Git target can be edited once",
      });
  });

export type OrgSecurityQuery = z.infer<typeof OrgSecurityQuerySchema>;
export type OrgSecurityPatch = z.infer<typeof OrgSecurityPatchSchema>;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

@Injectable()
export class OrgSecuritySettingsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(OrgSettingsService) private readonly settings: OrgSettingsService,
    @Inject(ToolRegistry) private readonly tools: ToolRegistry,
    @Inject(PlatformOperations) private readonly operations: PlatformOperations,
    @Inject(OrgToolSwitches) private readonly toolImpact: OrgToolSwitches,
  ) {}

  private async snapshot(orgId: string) {
    const [ceilings, policies, gitPushDenials] = await Promise.all([
      this.settings.securityCeilings(orgId),
      readOrgToolPolicies(this.db.db, orgId),
      readOrgGitPushDenials(this.db.db, orgId),
    ]);
    return {
      ...ceilings,
      policies,
      gitPushDenials,
      revision: digest([
        ceilings,
        policies.map((row) => [row.toolKey, row.rowRevision]),
        gitPushDenials,
      ]),
    };
  }

  private async toolSources(orgId: string) {
    const catalog = await this.tools.securityCatalog(orgId);
    const operations = this.operations.all();
    const sources = new Map<string, { source: ToolSource; defaultPolicy?: "allow" | "ask" }>(
      catalog.map(({ toolKey, ...tool }) => [toolKey, tool]),
    );
    for (const { id } of operations) sources.set(`Platform:${id}`, { source: "operation" });
    return sources;
  }

  async view(orgId: string, query: OrgSecurityQuery) {
    const [{ policies, ...snapshot }, sources] = await Promise.all([
      this.snapshot(orgId),
      this.toolSources(orgId),
    ]);
    const rows = new Map(policies.map((row) => [row.toolKey, row]));
    for (const { toolKey } of policies)
      if (!sources.has(toolKey)) sources.set(toolKey, { source: "unavailable" });
    assertReadablePage(query.page, query.size);
    // the list is built in memory (the registry's tools and the Platform operations), so it is
    // counted here, with the same cap as a counted query
    const keys = [...sources.keys()].sort();
    const start = pageOffset(query.page, query.size);
    const page = keys.slice(start, start + query.size);
    return {
      ...snapshot,
      ...pageOf(
        page.map((toolKey) => ({
          toolKey,
          ...(sources.get(toolKey) ?? { source: "unavailable" as const }),
          policy: rows.get(toolKey)?.policy ?? "allow",
          unattendedPolicy: rows.get(toolKey)?.unattendedPolicy ?? "allow",
        })),
        query,
        {
          count: Math.min(keys.length, PAGED_TOTAL_CAP),
          capped: keys.length > PAGED_TOTAL_CAP,
        },
      ),
    };
  }

  async update(
    orgId: string,
    patch: OrgSecurityPatch,
    actor: string,
    options: { token?: string; onlyNarrows?: boolean; auditDetail?: Record<string, unknown> },
  ) {
    return withOrderedLocks(
      () => this.lock(orgId, actor),
      () => this.updateLocked(orgId, patch, actor, options),
    );
  }

  @Transactional({ propagation: "mandatory" })
  private async lock(orgId: string, actor: string) {
    await this.orgLock.lockAndAuthorize(orgId, actor, "org.update");
    await this.ceilings.lock({ orgId }, "org");
  }

  @Transactional()
  private async updateLocked(
    orgId: string,
    patch: OrgSecurityPatch,
    actor: string,
    options: { token?: string; onlyNarrows?: boolean; auditDetail?: Record<string, unknown> },
  ) {
    await this.lock(orgId, actor);
    const before = await this.snapshot(orgId);
    if (patch.expectedRevision !== before.revision)
      throw new ApiError(
        "org.security_revision_conflict",
        "Reload the organization security settings before saving",
      );

    const rows = new Map(before.policies.map((row) => [row.toolKey, row]));
    const onlyNarrows = options.token !== undefined || options.onlyNarrows === true;
    if (
      onlyNarrows &&
      (patch.tools?.some((row) => {
        const old = rows.get(row.toolKey);
        return (
          POLICY_RANK[row.policy] < POLICY_RANK[old?.policy ?? "allow"] ||
          POLICY_RANK[row.unattendedPolicy] < POLICY_RANK[old?.unattendedPolicy ?? "allow"]
        );
      }) ||
        patch.gitPush?.some(
          ({ target, denied }) => !denied && before.gitPushDenials.includes(target),
        ))
    )
      throw new ApiError(
        "org.security_widening_not_allowed",
        "Open /settings/security on the web to widen the organization security settings",
      );

    if (patch.tools?.length) {
      const catalog = await this.toolSources(orgId);
      for (const { toolKey } of patch.tools) {
        if (!rows.has(toolKey) && !catalog.has(toolKey))
          throw new ApiError(
            "validation_failed",
            "Choose a canonical tool key from the security tool catalog",
            [{ path: "tools", toolKey }],
          );
      }
    }

    const newlyDenied =
      patch.tools?.filter(
        ({ toolKey, policy }) => policy === "deny" && rows.get(toolKey)?.policy !== "deny",
      ) ?? [];
    if (newlyDenied.length) {
      const affected = (
        await Promise.all(
          newlyDenied.map(async ({ toolKey }) => ({
            toolKey,
            agents: await this.toolImpact.affectedAgents(orgId, toolKey),
          })),
        )
      ).filter(({ agents }) => agents.length > 0);
      if (affected.length) {
        const confirmation = digest([
          orgId,
          actor,
          { ...patch, confirmation: undefined },
          affected,
        ]);
        if (patch.confirmation !== confirmation)
          throw new ApiError(
            "org.security_confirmation_required",
            "Review the affected agents before denying these tools",
            [{ confirmation, affected }],
          );
      }
    }
    await this.settings.updateSecurityCeilingsLocked(
      orgId,
      patch,
      actor,
      options.token,
      onlyNarrows,
      options.auditDetail,
    );
    for (const row of patch.tools ?? []) await writeOrgToolPolicy(this.db.db, orgId, row, actor);
    for (const { target, denied } of patch.gitPush ?? [])
      await writeOrgGitPushDenial(this.db.db, orgId, target, denied, actor);
    const after = await this.snapshot(orgId);
    if (after.revision !== before.revision) {
      await audit(this.db.db, {
        actorAccountId: actor,
        ...(options.token && { actorTokenId: options.token }),
        orgId,
        action: "org.security_updated",
        target: orgId,
        detail: {
          before: before.revision,
          after: after.revision,
          tools: patch.tools,
          gitPush: patch.gitPush,
          ...options.auditDetail,
        },
      });
    }
    return { revision: after.revision };
  }
}
