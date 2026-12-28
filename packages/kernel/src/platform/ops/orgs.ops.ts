import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { AdminOrgListQuery } from "../../admin/admin.schemas.js";
import { OrgAuditActorsQuery, OrgAuditListQuery } from "../../admin/audit.schemas.js";
import { AuditLogService } from "../../admin/audit-log.service.js";
import { limitDefaults } from "../../admin/limit-defaults.js";
import { NetworkAllowanceBody, NetworkAllowanceParams } from "../../admin/org-network.schemas.js";
import { OrgNetworkAdmin } from "../../admin/org-network.service.js";
import { ApiError } from "../../errors.js";
import { AccountsService } from "../../identity/accounts.js";
import { DEPLOYMENT_SETTINGS_PATCH, SettingsService } from "../../identity/settings.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { InvitationsService } from "../../orgs/invitations.service.js";
import { MembersService } from "../../orgs/members.service.js";
import { OrgNetworkAllowances } from "../../orgs/network-allowances.service.js";
import { networkAllowanceView, OrgUpdateBody } from "../../orgs/orgs.schemas.js";
import { type Org, OrgsService } from "../../orgs/orgs.service.js";
import { defineOperation, type OperationContext } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { SealedReveals } from "../sealed-reveals.js";
import { precheckBy, viaAgent } from "./errors.js";
import { buildOrgMemberOperations } from "./orgs-members.ops.js";
import { roleOf } from "./role.js";
import { named, orElse } from "./summary.js";

export {
  INVITATION_LINK_NOTE,
  memberChangeRefusal,
  roleAboveActor,
} from "./orgs-members.ops.js";

const OrgId = z.string().min(1).max(100).describe("The org id (orgs.list).");

/** The value types of the per-org override records of `PUT /api/v1/admin/settings`. */
const OVERRIDES = DEPLOYMENT_SETTINGS_PATCH.shape;
const RunConcurrency = OVERRIDES.runConcurrencyOverrides.unwrap().valueType;
const SandboxLimits = OVERRIDES.sandboxLimitOverrides.unwrap().valueType;
const SubagentLimits = OVERRIDES.subagentLimitOverrides.unwrap().valueType;

/** The org's own limits (the overrides; a missing one follows the deployment default). */
async function limitsOf(settings: SettingsService, orgId: string) {
  const s = await settings.get();
  return {
    runConcurrency: s.runConcurrencyOverrides[orgId] ?? null,
    sandbox: s.sandboxLimitOverrides[orgId] ?? null,
    subagents: s.subagentLimitOverrides[orgId] ?? null,
  };
}

/**
 * Org operations of the `Platform` tool (spec §14.2): the super admin's view of every org (list,
 * get, the per-org limits) through their own private agent, and the conversation's org for its
 * members (read, rename, member list, the org audit log for its admins), and member management for
 * its admins (invite, revoke, role change, remove; platform web parity spec §7.2: never self, never
 * an owner, never above the actor). Creating, deleting and transferring an org stay on the web.
 */
@Injectable()
export class OrgsOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(OrgsService) private readonly orgs: OrgsService,
    @Inject(MembersService) private readonly members: MembersService,
    @Inject(InvitationsService) private readonly invitations: InvitationsService,
    @Inject(SealedReveals) private readonly reveals: SealedReveals,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(AuditLogService) private readonly audit: AuditLogService,
    @Inject(OrgNetworkAdmin) private readonly networkAdmin: OrgNetworkAdmin,
    @Inject(OrgNetworkAllowances) private readonly allowances: OrgNetworkAllowances,
  ) {}

  private async org(orgId: string): Promise<Org> {
    const o = await this.orgs.get(orgId);
    if (!o) throw new ApiError("org.not_found", "Organization not found");
    return o;
  }

  /** The actor as `OrgsService.update` takes it (it re-checks the role under the org lock). */
  private async actor(ctx: OperationContext) {
    const a = await this.accounts.get(ctx.actorAccountId);
    if (!a) throw new ApiError("forbidden", "Your account no longer exists");
    return a;
  }

  /** The org's allowance `id` (for a card and the remove precheck); none → the remove's 404. */
  private async allowance(orgId: string, id: string) {
    const a = (await this.networkAdmin.list(orgId)).find((x) => x.id === id);
    if (!a) {
      throw new ApiError(
        "org.network_allowance_not_found",
        "The organization has no such internal endpoint allowance",
      );
    }
    return a;
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "orgs.list",
        description:
          "List the orgs on the platform (super admin), one compact row each: id, name, slug, member count and whether it has limits of its own; newest first. q keeps the orgs whose name or slug contains it. Also returns the deployment's default limits. Paged by page number: page (1-based) and size (20, 50 or 100); the answer has items, page, size and total (capped at 10000, totalCapped true above). Details and limits of one org come from orgs.get.",
        input: AdminOrgListQuery.strict(),
        example: { page: 1, size: 50 },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/orgs"],
        confirm: "read",
        run: async (input) => {
          const [page, s] = await Promise.all([
            this.orgs.page({
              page: input.page,
              size: input.size,
              ...(input.q !== undefined && { q: input.q }),
            }),
            this.settings.get(),
          ]);
          const own = (id: string) =>
            id in s.runConcurrencyOverrides ||
            id in s.sandboxLimitOverrides ||
            id in s.subagentLimitOverrides;
          return {
            ...page,
            items: page.items.map((o) => ({
              id: o.id,
              name: o.name,
              slug: o.slug,
              memberCount: o.memberCount,
              ownLimits: own(o.id),
            })),
            limitDefaults: limitDefaults(this.config),
          };
        },
      }),
      defineOperation({
        id: "orgs.get",
        description:
          "Read one org on the platform (super admin): name, slug, member count, when it was created, its own limits (null where it follows the deployment default) and the deployment defaults.",
        input: z.object({ orgId: OrgId }).strict(),
        example: { orgId: "00000000-0000-4000-8000-000000000000" },
        authz: { superAdmin: true },
        mirrors: [],
        confirm: "read",
        errors: [
          {
            code: "org.not_found",
            next: "Look the org up with orgs.list and pass its id.",
          },
        ],
        run: async (input) => {
          const all = await this.orgs.listAll();
          const o = all.find((x) => x.id === input.orgId);
          if (!o) throw new ApiError("org.not_found", "Organization not found");
          return {
            org: o,
            limits: await limitsOf(this.settings, o.id),
            limitDefaults: limitDefaults(this.config),
          };
        },
      }),
      defineOperation({
        id: "orgs.set-limits",
        description:
          "Set an org's own limits (super admin): runConcurrency (concurrent runs), sandbox ({cpu, memoryMb} for sandboxes created from now on) and subagents ({maxDepth, maxConcurrentPerConversation, maxDispatchesPerRun, maxTokensPerRun}; 0 means no limit for the last two). Give only the limits to change; null drops the org's own value so it follows the deployment default (orgs.get shows both). A sandbox or subagents object replaces the org's whole entry.",
        input: z
          .object({
            orgId: OrgId,
            runConcurrency: RunConcurrency.optional(),
            sandbox: SandboxLimits.optional(),
            subagents: SubagentLimits.optional(),
          })
          .strict()
          .refine(
            (i) =>
              i.runConcurrency !== undefined ||
              i.sandbox !== undefined ||
              i.subagents !== undefined,
            { message: "give runConcurrency, sandbox or subagents" },
          ),
        example: { orgId: "00000000-0000-4000-8000-000000000000", runConcurrency: 8 },
        authz: { superAdmin: true },
        mirrors: ["PUT /api/v1/admin/settings"],
        // one org's entries of the three override records, keyed by orgId; the deployment-wide
        // settings are admin.update-settings
        omits: [
          "officialPublisherProof",
          "orgCreation",
          "runConcurrencyOverrides",
          "priceCurrency",
          "sandboxLimitOverrides",
          "subagentLimitOverrides",
          "customConnectors",
          "customSkills",
          "orgMarketplaceBrowse",
          "uiTheme",
          "uiArrangement",
          "clientExtensions",
          "devicesNetwork",
          "devicesAllowedProfiles",
          "devicesDefaultProvider",
          "attribution",
          "compaction",
          "loopDetection",
          "promptCache",
          "externalSharing",
          "shareMaxExpiryDays",
          "htmlRenderCdnAllowlist",
          "modelBudgets",
          "retention",
          "confirmRetentionShortening",
          "promptSuggestions",
        ],
        extras: ["orgId", "runConcurrency", "sandbox", "subagents"],
        confirm: "platform",
        errors: [
          {
            code: "org.not_found",
            next: "Look the org up with orgs.list and pass its id.",
          },
          {
            code: "validation_failed",
            next: "Fix the limits as the message says (orgs.get shows the current ones).",
          },
        ],
        precheck: (i) => precheckBy(() => this.org(i.orgId)),
        summary: async (i) => {
          const name = await orElse(async () => named((await this.org(i.orgId)).name), i.orgId);
          const parts = [
            i.runConcurrency !== undefined && `runConcurrency=${i.runConcurrency ?? "default"}`,
            i.sandbox !== undefined &&
              `sandbox=${i.sandbox === null ? "default" : JSON.stringify(i.sandbox)}`,
            i.subagents !== undefined &&
              `subagents=${i.subagents === null ? "default" : JSON.stringify(i.subagents)}`,
          ].filter((p): p is string => typeof p === "string");
          return {
            zh: `修改组织「${name}」的限额：${parts.join("，")}`,
            en: `Set the limits of org "${name}": ${parts.join(", ")}`,
          };
        },
        run: async (input, ctx) => {
          await this.org(input.orgId);
          await this.settings.update(
            {
              ...(input.runConcurrency !== undefined && {
                runConcurrencyOverrides: { [input.orgId]: input.runConcurrency },
              }),
              ...(input.sandbox !== undefined && {
                sandboxLimitOverrides: { [input.orgId]: input.sandbox },
              }),
              ...(input.subagents !== undefined && {
                subagentLimitOverrides: { [input.orgId]: input.subagents },
              }),
            },
            ctx.actorAccountId,
            undefined,
            viaAgent("orgs.set-limits", ctx),
          );
          return {
            limits: await limitsOf(this.settings, input.orgId),
            limitDefaults: limitDefaults(this.config),
          };
        },
      }),
      defineOperation({
        id: "admin.org-network-allowances",
        description:
          "List an org's internal endpoint allowances (super admin): the hosts, wildcards, IPs or CIDRs and origins the org's extension requests may reach although they resolve to private or loopback addresses, oldest first, each with its id, entry and when it was added. Add one with admin.org-network-allowance-add, remove one with admin.org-network-allowance-remove.",
        input: z.object({ orgId: OrgId }).strict(),
        example: { orgId: "00000000-0000-4000-8000-000000000000" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/orgs/:orgId/network-allowances"],
        extras: ["orgId"],
        confirm: "read",
        errors: [
          {
            code: "org.not_found",
            next: "Look the org up with orgs.list and pass its id.",
          },
        ],
        run: async (input) => ({
          allowances: (await this.networkAdmin.list(input.orgId)).map(networkAllowanceView),
        }),
      }),
      defineOperation({
        id: "admin.org-network-allowance-add",
        description:
          "Let an org's extension requests reach an internal endpoint (super admin): entry is a hostname or *.domain wildcard (https, any port), an IP address or CIDR such as 10.1.0.0/16 (IP-literal URLs only), or an origin such as http://mcp.internal:8080 (exactly that scheme, host and port; plain http allowed). Link-local (cloud metadata), loopback and unspecified addresses are never allowed. Only a person widens: through this tool the add is always refused, and the super admin adds the endpoint in the admin console on the web; listing and removing work here.",
        input: NetworkAllowanceBody.extend({ orgId: OrgId }).strict(),
        example: {
          orgId: "00000000-0000-4000-8000-000000000000",
          entry: "http://mcp.internal:8080",
        },
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/orgs/:orgId/network-allowances"],
        extras: ["orgId"],
        confirm: "platform",
        errors: [
          {
            code: "org.not_found",
            next: "Look the org up with orgs.list and pass its id.",
          },
          {
            code: "org.network_allowance_widen_not_allowed",
            next: "Add the internal endpoint yourself on the org's page in the admin console on the web.",
          },
        ],
        precheck: (i) => precheckBy(() => this.networkAdmin.checkAdd(i.orgId, i.entry, true)),
        summary: async (i) => {
          const name = await orElse(async () => named((await this.org(i.orgId)).name), i.orgId);
          const entry = named(i.entry.trim());
          return {
            zh: `允许组织「${name}」的扩展请求访问内部端点 ${entry}`,
            en: `Let the extension requests of org "${name}" reach the internal endpoint ${entry}`,
          };
        },
        run: async (input, ctx) => ({
          allowance: networkAllowanceView(
            await this.networkAdmin.add(
              input.orgId,
              input.entry,
              { accountId: ctx.actorAccountId },
              true,
              viaAgent("admin.org-network-allowance-add", ctx),
            ),
          ),
        }),
      }),
      defineOperation({
        id: "admin.org-network-allowance-remove",
        description:
          "Remove one of an org's internal endpoint allowances (super admin) by its id (admin.org-network-allowances): the org's extension requests to that endpoint are refused from the next request on. The org's audit log records it.",
        input: NetworkAllowanceParams.extend({ orgId: OrgId }).strict(),
        example: {
          orgId: "00000000-0000-4000-8000-000000000000",
          id: "00000000-0000-4000-8000-000000000001",
        },
        authz: { superAdmin: true },
        mirrors: ["DELETE /api/v1/admin/orgs/:orgId/network-allowances/:id"],
        extras: ["orgId"],
        confirm: "platform",
        errors: [
          {
            code: "org.not_found",
            next: "Look the org up with orgs.list and pass its id.",
          },
          {
            code: "org.network_allowance_not_found",
            next: "List the org's allowances again with admin.org-network-allowances and pass one of their ids.",
          },
        ],
        precheck: (i) => precheckBy(() => this.allowance(i.orgId, i.id)),
        summary: async (i) => {
          const name = await orElse(async () => named((await this.org(i.orgId)).name), i.orgId);
          const entry = await orElse(
            async () => named((await this.allowance(i.orgId, i.id)).entry),
            i.id,
          );
          return {
            zh: `移除组织「${name}」的内部端点 ${entry}，该组织的扩展请求将无法再访问它`,
            en: `Remove the internal endpoint ${entry} of org "${name}"; the org's extension requests can no longer reach it`,
          };
        },
        run: async (input, ctx) => {
          await this.networkAdmin.remove(
            input.orgId,
            input.id,
            { accountId: ctx.actorAccountId },
            viaAgent("admin.org-network-allowance-remove", ctx),
          );
          return { id: input.id, removed: true };
        },
      }),
      defineOperation({
        id: "orgs.network-allowances",
        description:
          "Read this conversation's org's internal endpoint allowances (org admins, read-only): the hosts, wildcards, IPs or CIDRs and origins a super admin lets the org's extension requests reach although they resolve to private or loopback addresses. An extension request to an internal endpoint not listed is refused; only a super admin can add one.",
        input: z.object({}).strict(),
        example: {},
        authz: { orgAction: "org.update" },
        mirrors: ["GET /api/v1/orgs/:orgId/network-allowances"],
        confirm: "read",
        run: async (_input, ctx) => ({
          allowances: (await this.allowances.list(ctx.orgId)).map(networkAllowanceView),
        }),
      }),
      defineOperation({
        id: "orgs.current",
        description:
          "Read this conversation's org: its id, name, slug, when it was created, and your role in it.",
        input: z.object({}).strict(),
        example: {},
        authz: { orgAction: "org.read" },
        mirrors: ["GET /api/v1/orgs/:orgId"],
        confirm: "read",
        run: async (_input, ctx) => ({
          org: await this.org(ctx.orgId),
          role: await roleOf(this.kdb.db, ctx.orgId, ctx.actorAccountId),
        }),
      }),
      defineOperation({
        id: "orgs.update",
        description:
          "Rename this conversation's org or change its slug (org admins). The slug is part of the org's links, so changing it breaks links people saved.",
        input: OrgUpdateBody.strict().refine((i) => i.name !== undefined || i.slug !== undefined, {
          message: "give name or slug",
        }),
        example: { name: "Acme Research" },
        authz: { orgAction: "org.update" },
        mirrors: ["PATCH /api/v1/orgs/:orgId"],
        confirm: "org",
        errors: [
          {
            code: "org.slug_taken",
            next: "Choose another slug; another org uses this one.",
          },
          {
            code: "validation_failed",
            next: "Fix the name or slug as the message says (slug: lower-case letters, digits and -).",
          },
        ],
        precheck: async (i, ctx) => {
          if (i.slug === undefined) return { ok: true };
          const taken = (await this.orgs.listAll()).find(
            (o) => o.slug === i.slug && o.id !== ctx.orgId,
          );
          return taken === undefined
            ? { ok: true }
            : { ok: false, code: "org.slug_taken", message: `The slug "${i.slug}" is taken` };
        },
        summary: async (i, ctx) => {
          const name = await orElse(async () => named((await this.org(ctx.orgId)).name), ctx.orgId);
          const parts = [
            i.name !== undefined && `name → "${named(i.name)}"`,
            i.slug !== undefined && `slug → ${named(i.slug)}`,
          ].filter((p): p is string => typeof p === "string");
          return {
            zh: `修改组织「${name}」：${parts.join("，")}`,
            en: `Update org "${name}": ${parts.join(", ")}`,
          };
        },
        run: async (input, ctx) => ({
          org: await this.orgs.update(
            ctx.orgId,
            input,
            await this.actor(ctx),
            undefined,
            viaAgent("orgs.update", ctx),
          ),
        }),
      }),
      ...buildOrgMemberOperations({
        members: this.members,
        invitations: this.invitations,
        reveals: this.reveals,
        accounts: this.accounts,
        kdb: this.kdb,
      }),
      defineOperation({
        id: "orgs.audit",
        description:
          "The audit log of this conversation's org (org admins), newest first: members and invitations, settings, agents, connectors, skills, plugins and extensions in the org, channels, automations. Each event has its id, time, actor (id, name, email; null for the kernel itself or a service token), viaToken (done with an access token), viaAgent (done through the Platform tool), action, target (an id or name), targetLabel (the target's name when known) and targetDeleted (the target no longer exists); never the event's details. Filters, combined: from / to (ISO times, from <= at < to), actor (an account id, system for the kernel itself, or token:<token id>; orgs.audit-actors lists them), action (an action name or its prefix, e.g. org.member.), q (the target's id, or a part of its name: members, agents, connectors, plugins, devices, skills, ...). Paged by page number: page (1-based) and size (20, 50 or 100); the answer has items, total (capped at 10000, totalCapped true above), asOf and newer. Pass the returned asOf with the next pages so they stay the same while new events arrive; newer counts events after asOf. Pages beyond the first 10000 events are refused: narrow the filters instead.",
        input: OrgAuditListQuery.strict(),
        example: { page: 1, size: 20, action: "org.member." },
        authz: { orgAction: "org.update" },
        mirrors: ["GET /api/v1/orgs/:orgId/audit"],
        confirm: "read",
        run: (input, ctx) => this.audit.list({ orgId: ctx.orgId }, input),
      }),
      defineOperation({
        id: "orgs.audit-actors",
        description:
          "Who acted in this conversation's org's audit log (org admins): accounts (id, name, email; name null when the account is gone) and the org's service tokens (id, name), each sorted by name, at most 200 of each (truncated true when more acted). Use an account id or token:<token id> as orgs.audit's actor filter.",
        input: OrgAuditActorsQuery.strict(),
        example: {},
        authz: { orgAction: "org.update" },
        mirrors: ["GET /api/v1/orgs/:orgId/audit/actors"],
        confirm: "read",
        run: (_input, ctx) => this.audit.actors({ orgId: ctx.orgId }),
      }),
    ]);
  }
}
