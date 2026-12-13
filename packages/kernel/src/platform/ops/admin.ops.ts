import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { DeploymentSettingsBody, PurposeParams } from "../../admin/admin.schemas.js";
import { AuditActorsQuery, AuditListQuery } from "../../admin/audit.schemas.js";
import { AuditLogService } from "../../admin/audit-log.service.js";
import { ExtensionUsageService } from "../../admin/extension-usage.service.js";
import { AdminHealthService } from "../../admin/health.service.js";
import {
  LoginSourceBody,
  LoginSourceParams,
  LoginSourcesOrderBody,
} from "../../admin/login-sources.schemas.js";
import {
  ExtensionUsageQuery,
  UsageCountersQuery,
  UsageQuery,
} from "../../admin/overview.schemas.js";
import { type AdminAttention, AdminOverviewService } from "../../admin/overview.service.js";
import { AdminUsageService } from "../../admin/usage.service.js";
import { UsageCountersService } from "../../admin/usage-counters.service.js";
import { ApiError } from "../../errors.js";
import { ExtensionDisplayNames } from "../../extensions/display-name.js";
import { ExtensionRegistry } from "../../extensions/registry.js";
import { LoginSourcesService } from "../../identity/login-sources.js";
import { DEPLOYMENT_SETTINGS_PATCH, SettingsService } from "../../identity/settings.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { runOutsideTransaction } from "../../infra/database/transaction-host.js";
import { ModelDisabledPatch, ModelProviderParams } from "../../models/enablement.controller.js";
import { ModelEnablement } from "../../models/enablement.js";
import { MODEL_PRICE_PUT, PricesService } from "../../models/prices.js";
import { purposeTargetOf } from "../../models/purposes.controller.js";
import { ModelPurposesService, PURPOSE_PUT, withDeclaredByNames } from "../../models/purposes.js";
import { ProviderRegistry } from "../../runtime/providers.js";
import { StorageStatusService } from "../../storage/storage.service.js";
import { ThemesService } from "../../themes/themes.service.js";
import { defineOperation } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { precheckBy, viaAgent } from "./errors.js";
import { Cursor, pageOf, startOf } from "./paging.js";
import { retentionHandoff, retentionResult } from "./retention.js";
import { localized, named } from "./summary.js";

const PAGE = 50;

/** The deployment-wide settings `admin.update-settings` changes (the per-org limits are orgs.set-limits). */
const SettingsInput = DEPLOYMENT_SETTINGS_PATCH.pick({
  orgCreation: true,
  modelBudgets: true,
  retention: true,
  priceCurrency: true,
  customConnectors: true,
  customSkills: true,
  orgMarketplaceBrowse: true,
  uiTheme: true,
  uiArrangement: true,
  clientExtensions: true,
  devicesOutsideSandbox: true,
  devicesNetwork: true,
  devicesAllowedProfiles: true,
  devicesProjectReach: true,
  devicesDefaultProvider: true,
  attribution: true,
  externalSharing: true,
  shareMaxExpiryDays: true,
  promptSuggestions: true,
  promptCache: true,
  htmlRenderCdnAllowlist: true,
}).strict();

/** `login-sources.update`: the source and the fields to change. */
const LoginSourceUpdateInput = z
  .object({ ...LoginSourceParams.shape, ...LoginSourceBody.shape })
  .strict()
  .refine((i) => Object.keys(i).length > 1, {
    message: "give at least one of enabled, signUp or trustedTenants",
  });

/** The bilingual card lines of a `login-sources.update` input. */
function loginSourceChanges(i: z.infer<typeof LoginSourceUpdateInput>): { zh: string; en: string } {
  const zh: string[] = [];
  const en: string[] = [];
  if (i.enabled !== undefined) {
    zh.push(i.enabled ? "在登录页显示" : "不在登录页显示");
    en.push(i.enabled ? "offered on the login page" : "no longer offered on the login page");
  }
  if (i.signUp !== undefined) {
    zh.push(i.signUp === "link" ? "未绑定的账号去绑定页" : "未绑定的账号自动注册新账号");
    en.push(
      i.signUp === "link"
        ? "unlinked accounts go to the link page"
        : "unlinked accounts create a new account",
    );
  }
  if (i.trustedTenants !== undefined) {
    const list = i.trustedTenants.map(named).join(", ");
    zh.push(i.trustedTenants.length === 0 ? "不信任任何租户" : `可信租户：${list}`);
    en.push(i.trustedTenants.length === 0 ? "no trusted tenants" : `trusted tenants: ${list}`);
  }
  return { zh: zh.join("；"), en: en.join("; ") };
}

const ProviderId = ModelProviderParams.shape.provider.describe(
  "The model provider (models.platform-list), e.g. the plugin name of its extension.",
);

/** `provider/model` of a purpose target, or null. */
const refOf = (t: { model: { provider: string; model: string } } | null) =>
  t === null ? null : `${t.model.provider}/${t.model.model}`;

/** The attention lists as compact rows (`next`: the admin console page that fixes it). */
function attentionRows(a: AdminAttention) {
  return {
    items: [
      ...a.extensions.map((e) => ({
        kind: "extension" as const,
        id: e.name,
        name: localized(e.displayName, e.name).en,
        state: e.status,
        reason: e.reason,
        next: `Fix it on the extension's tab of its plugin in the admin console's Plugins (/admin/plugins/extensions/${encodeURIComponent(e.name)} opens it).`,
      })),
      ...a.updates.map((u) => ({
        kind: "update" as const,
        id: u.itemId,
        name: localized(u.displayName, u.name).en,
        state: "newer_in_marketplace",
        reason: `${u.version} -> ${u.marketplaceVersion}`,
        next: `Upgrade it on the plugin's page in the admin console (/admin/plugins/${u.itemId}); a newer version is never imported automatically.`,
      })),
      ...a.providers.map((p) => ({
        kind: "provider" as const,
        id: p.plugin,
        name: localized(p.displayName, p.plugin).en,
        state: p.problem === "list_failed" ? "error" : "ok",
        reason: p.problem,
        next:
          p.problem === "list_failed"
            ? `Check the provider's deployment config and connection on its extension page under Extensions (/admin/plugins/extensions/${encodeURIComponent(p.plugin)} opens it); Models (/admin/capabilities/models) shows the list.`
            : "The provider lists no chat model that is switched on: switch one on in Models (/admin/capabilities/models) or check the provider's config.",
      })),
      ...a.outbox.map((o) => ({
        kind: "outbox" as const,
        id: o.kind,
        name: "Background work that could not be queued",
        state: "dead",
        reason: `${o.count} dead outbox row(s), the oldest dead since ${o.oldestAt}`,
        next: "List them with admin.outbox-list-dead, then retry each with admin.outbox-retry or drop it with admin.outbox-discard.",
      })),
      ...a.queue.map((q) => ({
        kind: "queue" as const,
        id: q.kind,
        name: "The queue lost background jobs",
        state: "lost_jobs",
        reason: `${q.count} queued run job(s) were missing from the queue, the last at ${q.lastAt}; they were queued again`,
        next: "Redis lost data: check its persistence (AOF or snapshots) and whether it restarted or evicted keys. Nothing to do per run; the item clears a week after the last loss.",
      })),
    ],
    more: a.more,
    unavailable: a.unavailable,
  };
}

/**
 * Admin console operations of the `Platform` tool (spec §14.2): the dashboard numbers and attention lists, the platform audit log, the
 * deployment settings, and the platform's models (the model catalog with the platform's disabled
 * list, the price table, the default model per purpose). Super admin only, through their own
 * private agent. The per-org overrides of models and purposes are the org's own pages.
 */
@Injectable()
export class AdminOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(ExtensionDisplayNames) private readonly displayNames: ExtensionDisplayNames,
    @Inject(ExtensionRegistry) private readonly extensionRegistry: ExtensionRegistry,
    @Inject(ModelEnablement) private readonly enablement: ModelEnablement,
    @Inject(PricesService) private readonly prices: PricesService,
    @Inject(ModelPurposesService) private readonly purposes: ModelPurposesService,
    @Inject(ThemesService) private readonly themes: ThemesService,
    @Inject(AuditLogService) private readonly audit: AuditLogService,
    @Inject(AdminOverviewService) private readonly overview: AdminOverviewService,
    @Inject(AdminHealthService) private readonly health: AdminHealthService,
    @Inject(AdminUsageService) private readonly usage: AdminUsageService,
    @Inject(ExtensionUsageService) private readonly extensionUsage: ExtensionUsageService,
    @Inject(UsageCountersService) private readonly usageCounters: UsageCountersService,
    @Inject(LoginSourcesService) private readonly loginSources: LoginSourcesService,
    @Inject(StorageStatusService) private readonly storage: StorageStatusService,
  ) {}

  private assertProvider(provider: string): void {
    if (!this.extensionRegistry.list("model-provider").some((e) => e.plugin === provider)) {
      throw new ApiError("model.provider_not_found", `Model provider ${provider} is not installed`);
    }
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "admin.overview",
        description:
          "The admin console's dashboard numbers (super admin): orgs, accounts and attentionTotal, everything waiting for a super admin (the platform inbox total plus the extensions, plugin updates and model providers admin.attention lists, every dead outbox row and the lost-jobs item of the run queue); partial is true when one of those lists could not be read right now (attentionTotal then leaves it out).",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/overview"],
        confirm: "read",
        run: () => this.overview.stats(),
      }),
      defineOperation({
        id: "admin.attention",
        description:
          "What needs the super admin besides the platform inbox (super admin), one compact row each (kind, id, name, state, reason, next step): extensions (reason config, load_failed, approval, dependency, conflict, or converging), platform plugins with a newer marketplace version (reason names both versions) model providers (reason list_failed or no_chat_model) background work the kernel could not queue (kind outbox: how many outbox rows are dead and since when) and run jobs the queue lost (kind queue: Redis lost data; the runs were queued again). Each kind lists at most 20 rows; more counts the rest per kind. unavailable names a kind that could not be read right now (try again later). The platform inbox itself is inbox.platform-list.",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/overview/attention"],
        confirm: "read",
        run: async () => attentionRows(await this.overview.attention()),
      }),
      defineOperation({
        id: "admin.health",
        description:
          'How the platform runs right now (super admin), to answer "is the worker up, is the run queue backing up": kernel.version; replicas (live kernel processes: id, roles, version, startedAt) and roles (live replicas per role: api serves requests, worker runs conversations and jobs, gateway holds channel and device connections; 0 workers means no run starts); queues (per kernel queue, e.g. cap-kernel-runs: waiting, active, delayed, failed and failedLastDay, counts only); channels (online, offline: active long connections no replica holds, webhook, disabled, error); devices (online: devices whose machine a replica holds now; dialIn: devices of providers a machine signs in to; byProvider: live devices per provider); sandboxes (running, suspended, running per provider); configFallbacks (dotted config paths of this replica whose invalid value fell back to the preset or default, empty when the config is clean). unavailable names a source that did not answer (redis or database); its numbers are then null. Failure details are in the kernel logs, not here.',
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/overview/health"],
        confirm: "read",
        run: () => this.health.read(),
      }),
      defineOperation({
        id: "admin.storage",
        description:
          "Read the object store registered on the responding replica and its extension configuration link (super admin). This checks the replica registry only and does not probe the storage backend.",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/overview/storage"],
        confirm: "read",
        errors: [
          {
            code: "storage.unavailable",
            next: "Open Extensions in the admin console and check the object store extension's status.",
          },
        ],
        run: async () => this.storage.status(),
      }),
      defineOperation({
        id: "admin.usage",
        description:
          "What the platform used over the last 7 days (super admin): today and the 6 days before, as calendar days in tz (an IANA zone such as Asia/Shanghai; use the person's own zone). days has one entry per day, oldest first: runs (every run, sub-agent and eval replay runs included), tokens (input, output, cacheRead, cacheWrite of every model call, and embedding), images generated, and cost. Each cost estimate has exact decimal amounts by recorded currency, unpricedTokens and historicalUnknownTokens. The top-level cost covers the whole week. Never add amounts in different currencies. orgs lists the 10 orgs that used the most tokens (runs, tokens, cost each); otherOrgs sums the rest (count, runs, tokens, cost). Totals only: never per account, agent or conversation. computedAt is when the report was calculated. The answer may be up to 5 minutes old. admin.usage_unavailable means the database took too long: try again later.",
        input: UsageQuery.strict(),
        example: { tz: "Asia/Shanghai" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/overview/usage"],
        confirm: "read",
        errors: [
          {
            code: "admin.usage_unavailable",
            next: "The usage numbers took too long to compute; try again in a few minutes.",
          },
        ],
        run: (input) => this.usage.week(input.tz),
      }),
      defineOperation({
        id: "admin.extension-usage",
        description:
          "Read hourly extension workload for the conversation's organization (super admin). Supply the exclusive UTC hour end for 24 complete hours. Pages show newest hours first, then plugin, with busy seconds, invocations, stream frames, network bytes and broker callbacks by family. Missing records do not imply zero usage. These counters cannot establish saturation.",
        input: ExtensionUsageQuery.omit({ orgId: true }).strict(),
        example: { to: "2025-12-13T16:00:00Z", page: 1, size: 20 },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/overview/extension-usage"],
        confirm: "read",
        errors: [
          {
            code: "admin.usage_unavailable",
            next: "The query timed out. Try again in a few minutes.",
          },
        ],
        run: (input, ctx) =>
          runOutsideTransaction(() =>
            withOrgScope(ctx.orgId, () => this.extensionUsage.read(input)),
          ),
      }),
      defineOperation({
        id: "admin.usage-counters",
        description:
          "Read extension counter observations for the conversation's organization (super admin). Supply the reporting time zone. Each source includes its status and the newest observation time. Empty and unavailable sources have no observations. These counts are separate from kernel run, token, cost and quota totals.",
        // Like the audit operation, a Platform call cannot select another organization's data.
        input: UsageCountersQuery.omit({ orgId: true }).strict(),
        example: { tz: "Asia/Shanghai" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/overview/usage-counters"],
        confirm: "read",
        run: ({ tz }, ctx) => this.usageCounters.read(ctx.orgId, tz),
      }),
      defineOperation({
        id: "admin.audit",
        description:
          "The platform-level audit log (super admin), newest first: deployment settings, accounts, marketplaces, catalog imports and scope, extensions, model prices and purposes, setup. Each event has its id, time, actor (id, name, email; null for the kernel itself or an org's service token), viaToken (done with an access token), viaAgent (done through the Platform tool), action, target (an id or name), targetLabel (the target's name when known) and targetDeleted (the target no longer exists); never the event's details, and never an org's own events (an org's log is orgs.audit, in that org). Filters, combined: from / to (ISO times, from <= at < to), actor (an account id, system for the kernel itself, or token:<token id>; admin.audit-actors lists them), action (an action name or its prefix, e.g. marketplace.), q (the target's id, or a part of its name). Paged by page number: page (1-based) and size (20, 50 or 100); the answer has items, total (capped at 10000, totalCapped true above), asOf and newer. Pass the returned asOf with the next pages so they stay the same while new events arrive; newer counts events after asOf. Pages beyond the first 10000 events are refused: narrow the filters instead.",
        // Another org's events are never read through an agent (the conversation's org: orgs.audit).
        // The route's `orgId` query field is left out; parity treats `orgId` as implicit (never an
        // operation field), so it needs no `omits` entry.
        input: AuditListQuery.omit({ orgId: true }).strict(),
        example: { page: 1, size: 20, action: "marketplace." },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/audit"],
        confirm: "read",
        run: (input) => this.audit.list({ platform: true }, input),
      }),
      defineOperation({
        id: "admin.audit-actors",
        description:
          "Who acted in the platform-level audit log (super admin): accounts (id, name, email; name null when the account is gone) and access tokens (id, name, accountId of a personal token), each sorted by name, at most 200 of each (truncated true when more acted). Use an account id or token:<token id> as admin.audit's actor filter. Never an org's own log (orgs.audit-actors, in that org).",
        // As admin.audit: the route's `orgId` (another org's log) is never an operation field.
        input: AuditActorsQuery.omit({ orgId: true }).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/audit/actors"],
        confirm: "read",
        run: () => this.audit.actors({ platform: true }),
      }),
      defineOperation({
        id: "admin.settings",
        description:
          "Read the deployment settings (super admin): who may create orgs (orgCreation), the price currency, whether orgs may create their own connectors and skills, whether org admins may browse the marketplaces, the per-org limit overrides keyed by org id (orgs.get reads one org's), the platform's device sandbox settings in effect (devicesOutsideSandbox: permission allowed or off, whether a device may be granted running a call outside its sandbox; devicesNetwork: default and ceiling, open for the public internet with private addresses closed or allowlist, the network a device gets and the widest an org or device may choose), devicesAllowedProfiles ({ value }: profiles members may choose), devicesProjectReach ({ ceiling }: workspace, paths or machine), devicesDefaultProvider (provider: the device provider extension that makes a person's default device, null for none), the platform's attribution defaults for agent-created git commits and pull requests (attribution: commit, pr, sessionUrl), file sharing (externalSharing: value allow or deny, whether orgs may turn on public links to conversation files; shareMaxExpiryDays: value, the longest expiry a share may take in days), htmlRenderCdnAllowlist (the https origins a rendered HTML file may load libraries, styles, fonts and images from) and promptSuggestions (on or off, absent meaning on: whether the composer suggests the person's next message after a completed run; an org's own promptSuggestions must be on too); the switches each with sources: env, file or nacos are set in the startup config and read-only, db chosen in the admin console, default.",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/settings"],
        confirm: "read",
        run: () => this.settings.view(),
      }),
      defineOperation({
        id: "admin.update-settings",
        description:
          "Change deployment settings (super admin); give only the keys to change: orgCreation (anyone or super_admin), priceCurrency (ISO 4217 code), customConnectors / customSkills (allow or deny: whether orgs may create their own instead of installing from the catalog), orgMarketplaceBrowse (true or false), uiTheme ({ id }: the platform default theme, a platform theme whose scope is all, or null for the built-in theme; it is what every org falls back to and what the sign-in pages show), uiArrangement ({ <slot>: { hidden, order } } for a list slot, { <slot>: { use } } for a single slot: the platform default arrangement of UI slots, with contribution keys <extension>/<contribution>; hidden ones are not listed but still open by URL; use names the contribution that replaces the built-in, null for the built-in; null for a slot removes its entry), clientExtensions ({ enabled?, disabled? }: the kill switch of plugin client code; enabled false stops every plugin's interface code in every browser, disabled is the whole list of plugins whose interface code alone is stopped while their tools keep working; read the current list from admin.settings first), devicesOutsideSandbox ({ permission }: whether a device may be granted running a call outside its sandbox, allowed or off; null clears it back to the default, allowed; through this tool it may only be turned off, never allowed, and a value set in the startup config is read-only), devicesNetwork ({ default?, ceiling? }: the device sandbox network, open or allowlist; null clears a field back to the default, open; the default may not be above the ceiling; through this tool either may only be narrowed to allowlist, never opened, and a field set in the startup config is read-only), devicesAllowedProfiles ({ value }: choose a subset including request-approval), devicesProjectReach ({ ceiling }: workspace, paths or machine); these two may only narrow through this tool, null follows the default, and startup config is read-only. A super admin decides on wider profile or project reach ceilings in the web admin settings at /admin/settings. The other settings are devicesDefaultProvider ({ provider }: the device provider extension that makes a person's default device; null clears it back to none; read-only when set in the startup config), attribution ({ commit?, pr?, sessionUrl? }: the platform's defaults for agent-created git commits and pull requests; null clears a field back to its default, an empty string turns that line off, and fields set in the startup config are read-only), externalSharing (allow or deny: whether orgs may turn on public links to conversation files; null clears it back to the default, deny; externalSharing may only be turned off through this tool, and a value set in the startup config is read-only), shareMaxExpiryDays (1 to 365: the longest expiry a share may take, in days; null clears it back to 30; through this tool it may only be lowered, never raised, and it is read-only when set in the startup config), htmlRenderCdnAllowlist (the whole list of https origins, scheme and host with an optional port and nothing else, that a rendered HTML file may load from; at most 50; through this tool origins may only be removed, never added, so read the current list from admin.settings first and send it without the ones to drop). promptSuggestions (on or off; null clears it, absent meaning on: whether the composer suggests the person's next message after a completed run; an org's own promptSuggestions must be on too) may be set either way. promptCache ({ longTtl }: true or false; whether requests use the model's prompt cache tier of at least 30 minutes, such as 1 hour, where cache writes cost more; an org may override it) may be set either way. modelBudgets replaces the monthly orgDefault, orgCeiling, memberDefault and memberCeiling policy. Each accepts tokens and spend ({ amount: decimal string, currency: ISO code }); null clears the policy. Configure budgets after all model-serving replicas have upgraded. Per-org limits are orgs.set-limits. Retention accepts partial nullable day counts for conversations, audit and usage. Shortening requires a person to confirm in web settings before future sweeps remove eligible data. platformAuditDays applies to deployment-wide audit events.",
        input: SettingsInput.refine((b) => Object.keys(b).length > 0, {
          message: "at least one setting is required",
        }),
        example: { orgCreation: "super_admin" },
        authz: { superAdmin: true },
        mirrors: ["PUT /api/v1/admin/settings"],
        // the per-org override records are orgs.set-limits (one org at a time); compaction is
        // changed in the admin console's settings page, as is the publisher trust policy
        omits: [
          "confirmRetentionShortening",
          "officialPublisherProof",
          "runConcurrencyOverrides",
          "sandboxLimitOverrides",
          "subagentLimitOverrides",
          "compaction",
        ],
        confirm: "platform",
        errors: [
          {
            code: "retention.confirmation_required",
            next: "Open the settings handoff to review the effect on the next sweep.",
          },
          {
            code: "validation_failed",
            next: "Fix the values as the message says (admin.settings shows the current ones).",
          },
          {
            code: "deployment.outside_sandbox_not_allowed",
            next: "Through this tool running outside the sandbox (devicesOutsideSandbox) may only be turned off; to allow it, ask a super admin to change it in the admin console settings on the web.",
          },
          {
            code: "deployment.network_not_allowed",
            next: "Through this tool the device network (devicesNetwork) may only be narrowed to allowlist, and its default may never be above its ceiling (admin.settings shows both); to open it, ask a super admin to change it in the admin console settings on the web.",
          },
          {
            code: "deployment.external_sharing_not_allowed",
            next: "Through this tool external sharing may only be turned off (deny); to allow it, ask a super admin to change it in the admin console settings on the web.",
          },
          {
            code: "deployment.security_widen_not_allowed",
            next: "Profile and project reach ceilings may only be narrowed through this tool. A super admin can widen them on the web at /admin/settings.",
          },
          {
            code: "deployment.sharing_widen_not_allowed",
            next: "Through this tool shareMaxExpiryDays may only be lowered and htmlRenderCdnAllowlist may only lose origins (send the current list from admin.settings minus the ones to drop); to raise the maximum or add an origin, ask a super admin to change it in the admin console settings on the web.",
          },
          {
            code: "deployment.setting_readonly",
            next: "That setting is fixed in the deployment's startup config (environment, file or Nacos; admin.settings shows the field's source); it can only be changed there, by the operator.",
          },
          {
            code: "theme.not_available",
            next: "The platform default must be a platform theme whose scope is all, not disabled, and on in every organization. When the details list orgs, the theme is off in those organizations: tell the person their names, then choose another theme (plugins.components with kind theme lists them) or have it switched on in those organizations first; { id: null } sets the built-in theme.",
          },
        ],
        precheck: async (i) => {
          const r = DeploymentSettingsBody.safeParse(i);
          if (!r.success) {
            return {
              ok: false,
              code: "validation_failed",
              message: r.error.issues[0]?.message ?? "",
            };
          }
          return precheckBy(async () => {
            if (
              i.devicesOutsideSandbox !== undefined ||
              i.devicesNetwork !== undefined ||
              i.devicesAllowedProfiles !== undefined ||
              i.devicesProjectReach !== undefined
            )
              await this.settings.checkDeviceSandbox(i, { onlyNarrows: true });
            if (i.devicesDefaultProvider !== undefined)
              this.settings.checkDefaultProvider(i.devicesDefaultProvider);
            await this.settings.checkSharing(i, { onlyNarrows: true });
          });
        },
        summary: async (i) => {
          const {
            uiTheme,
            uiArrangement,
            clientExtensions,
            devicesOutsideSandbox,
            devicesNetwork,
            devicesAllowedProfiles,
            devicesProjectReach,
            devicesDefaultProvider,
            attribution,
            htmlRenderCdnAllowlist,
            promptCache,
            ...rest
          } = i;
          const parts = Object.entries(rest).map(
            ([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`,
          );
          if (htmlRenderCdnAllowlist !== undefined) {
            parts.push(`htmlRenderCdnAllowlist=[${htmlRenderCdnAllowlist.join(", ")}]`);
          }
          if (devicesOutsideSandbox !== undefined) {
            parts.push(`devicesOutsideSandbox=${String(devicesOutsideSandbox.permission)}`);
          }
          if (devicesNetwork !== undefined) {
            for (const field of ["default", "ceiling"] as const)
              if (devicesNetwork[field] !== undefined)
                parts.push(`devicesNetwork.${field}=${String(devicesNetwork[field])}`);
          }
          if (devicesAllowedProfiles !== undefined)
            parts.push(
              `devicesAllowedProfiles=${devicesAllowedProfiles.value?.join(", ") ?? "default"}`,
            );
          if (devicesProjectReach !== undefined)
            parts.push(`devicesProjectReach=${devicesProjectReach.ceiling ?? "default"}`);
          if (devicesDefaultProvider !== undefined)
            parts.push(`devicesDefaultProvider=${String(devicesDefaultProvider.provider)}`);
          if (promptCache?.longTtl !== undefined)
            parts.push(`promptCache.longTtl=${String(promptCache.longTtl)}`);
          const zh = [...parts];
          const en = [...parts];
          if (attribution !== undefined) {
            zh.push(`署名（${Object.keys(attribution).join("、")}）`);
            en.push(`attribution (${Object.keys(attribution).join(", ")})`);
          }
          if (uiTheme !== undefined) {
            // the theme by its name (the super admin sees every theme), the built-in one by name
            const name = uiTheme.id === null ? null : await this.themes.nameOf(uiTheme.id);
            zh.push(`uiTheme=${uiTheme.id === null ? "内置主题" : (name?.zh ?? uiTheme.id)}`);
            en.push(`uiTheme=${uiTheme.id === null ? "built-in theme" : (name?.en ?? uiTheme.id)}`);
          }
          if (uiArrangement !== undefined) {
            const slots = Object.keys(uiArrangement).join(", ");
            zh.push(`uiArrangement（${slots}）`);
            en.push(`uiArrangement (${slots})`);
          }
          if (clientExtensions !== undefined) {
            const { enabled, disabled } = clientExtensions;
            if (enabled !== undefined) {
              zh.push(enabled ? "开启插件界面代码" : "停用全部插件界面代码");
              en.push(enabled ? "plugin interface code on" : "all plugin interface code stopped");
            }
            if (disabled !== undefined) {
              const list = disabled.length === 0 ? null : disabled.join(", ");
              zh.push(
                list === null ? "不再单独停用任何插件的界面代码" : `停用界面代码的插件：${list}`,
              );
              en.push(
                list === null
                  ? "no plugin's interface code stopped on its own"
                  : `interface code stopped for: ${list}`,
              );
            }
          }
          return {
            zh: `修改平台部署设置：${zh.join("，")}`,
            en: `Change the deployment settings: ${en.join(", ")}`,
          };
        },
        run: (input, ctx) =>
          retentionResult(() =>
            this.settings.update(
              input,
              ctx.actorAccountId,
              undefined,
              viaAgent("admin.update-settings", ctx),
              // a person turns the platform's auto mode on, never an agent (auto mode spec §4.3)
              { onlyNarrows: true },
            ),
          ),
        handoff: (_input, result) => retentionHandoff(result, "/admin/settings"),
      }),
      defineOperation({
        id: "login-sources.list",
        description:
          "The third-party sign-in methods of the login page (super admin): registered identity sources, the enabled ones first in login page order. Each item has plugin, label, tenant (what a tenant id is for this platform: label, pattern, placeholder, neverTrusted), enabled (offered on the login page), signUp (link: an unlinked external account goes to the link page to sign in with a password; create: it creates a new account), trustedTenants (tenants whose verified emails link to the existing account with that email), available (the extension is loaded), needsConfig (its deployment config is incomplete, so it cannot be turned on) and callbackUrl (the redirect URI to register at the identity provider; null while the deployment's public URL is unset).",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/login-sources"],
        confirm: "read",
        run: async () => ({ items: await this.loginSources.overview() }),
      }),
      defineOperation({
        id: "login-sources.update",
        description:
          "Change one third-party sign-in method (super admin); give only the fields to change: enabled (true offers it on the login page at once, placed last in the order; false removes it from the login page), signUp (link or create: what signing in with an external account nobody has linked does) and trustedTenants (the whole list of tenant ids whose verified emails link to the existing account with that email; read the current list with login-sources.list first). Returns the item as login-sources.list shows it.",
        input: LoginSourceUpdateInput,
        example: { plugin: "slack", enabled: true },
        authz: { superAdmin: true },
        mirrors: ["PUT /api/v1/admin/login-sources/:plugin"],
        confirm: "platform",
        errors: [
          {
            code: "login_sources.unknown_plugin",
            next: "Check the plugin name with login-sources.list; the extension must be installed and provide identity-source@1.",
          },
          {
            code: "login_sources.invalid_tenant",
            next: "Fix the tenant id as the message says: it must match the format in the item's tenant (login-sources.list) and not be one of its neverTrusted tenants.",
          },
          {
            code: "login_sources.needs_config",
            next: "Its deployment config is incomplete: fill in the deployment config with extensions.platform-set-config, following extensions.platform-guides, then turn it on again.",
          },
        ],
        summary: (i) => {
          const c = loginSourceChanges(i);
          return {
            zh: `修改登录方式「${named(i.plugin)}」：${c.zh}`,
            en: `Change the sign-in method "${named(i.plugin)}": ${c.en}`,
          };
        },
        run: async ({ plugin, ...patch }, ctx) => {
          await this.loginSources.update(plugin, patch, ctx.actorAccountId, {
            detail: viaAgent("login-sources.update", ctx),
          });
          return this.loginSources.view(plugin);
        },
      }),
      defineOperation({
        id: "login-sources.reorder",
        description:
          "Set the order of the sign-in buttons on the login page (super admin): plugins lists every registered, enabled sign-in method exactly once (login-sources.list shows them), first shown first.",
        input: LoginSourcesOrderBody.strict(),
        example: { plugins: ["slack", "google"] },
        authz: { superAdmin: true },
        mirrors: ["PUT /api/v1/admin/login-sources/order"],
        confirm: "platform",
        errors: [
          {
            code: "validation_failed",
            next: "List every registered, enabled sign-in method exactly once (the enabled items of login-sources.list).",
          },
        ],
        summary: (i) => {
          const list = i.plugins.map(named).join(", ");
          return { zh: `登录页的登录方式顺序：${list}`, en: `Login page sign-in order: ${list}` };
        },
        run: async (input, ctx) => {
          await this.loginSources.reorder(input.plugins, ctx.actorAccountId, {
            detail: viaAgent("login-sources.reorder", ctx),
          });
          return { items: await this.loginSources.overview() };
        },
      }),
      defineOperation({
        id: "models.platform-list",
        description:
          "The platform's model catalog (super admin). Without provider: one row per model provider with its state (ok, error with the reason, org_configured: each org configures it; check that org's status with models.catalog), available: false if the platform administrator paused it, its plugin and how many models it lists and how many the platform disabled. With provider: that provider's models, one row each (id, name, kind, disabled), paged by 50 (pass the returned next as params.cursor).",
        input: z.object({ provider: ProviderId.optional(), cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/models"],
        extras: ["provider", "cursor"],
        confirm: "read",
        errors: [
          {
            code: "model.provider_not_found",
            next: "Pick a provider from models.platform-list.",
          },
        ],
        run: async (input) => {
          const providers = await this.providers.listWithStatus();
          if (input.provider === undefined) {
            const names = await this.displayNames.many(providers.map((p) => p.plugin));
            return {
              items: providers.map((p) => ({
                id: p.provider,
                name: localized(names.get(p.plugin), p.plugin).en,
                state: p.status,
                ...(p.available === false && { available: false }),
                ...(p.error !== undefined && { reason: p.error }),
                plugin: p.plugin,
                models: p.models.length,
                disabled: p.models.filter((m) => m.disabled === true).length,
              })),
            };
          }
          const p = providers.find((x) => x.provider === input.provider);
          if (!p) {
            throw new ApiError(
              "model.provider_not_found",
              `Model provider ${input.provider} is not installed`,
            );
          }
          return pageOf(
            p.models.map((m) => ({
              id: m.id,
              name: m.displayName ?? m.id,
              kind: m.kind,
              disabled: m.disabled === true,
            })),
            startOf(input.cursor),
            PAGE,
          );
        },
      }),
      defineOperation({
        id: "models.set-platform-disabled",
        description:
          "Disable or enable models of one provider for the whole platform (super admin): disable and enable list model ids (models.platform-list with provider); ids in neither keep their state. A disabled model is invisible to every org. The result lists the agents and purposes, across orgs, that point at a newly disabled model (the disable is not refused for them).",
        input: z
          .object({
            provider: ProviderId,
            disable: ModelDisabledPatch.shape.disable,
            enable: ModelDisabledPatch.shape.enable,
          })
          .strict()
          .refine((i) => i.disable.length > 0 || i.enable.length > 0, {
            message: "give disable or enable",
          }),
        example: { provider: "model-fake", disable: ["fake-1"], enable: [] },
        authz: { superAdmin: true },
        mirrors: ["PATCH /api/v1/admin/models/:provider/disabled"],
        confirm: "platform",
        errors: [
          {
            code: "model.provider_not_found",
            next: "Pick a provider from models.platform-list.",
          },
          {
            code: "validation_failed",
            next: "Fix the lists as the message says (an id in both is refused).",
          },
        ],
        precheck: async (i) => {
          const r = await precheckBy(async () => this.assertProvider(i.provider));
          if (!r.ok) return r;
          const disable = new Set(i.disable);
          const both = i.enable.filter((m) => disable.has(m));
          return both.length === 0
            ? { ok: true }
            : {
                ok: false,
                code: "validation_failed",
                message: `Both disabled and enabled: ${both.slice(0, 5).join(", ")}`,
              };
        },
        summary: (i) => {
          const list = (ids: string[]) =>
            ids.slice(0, 5).map(named).join(", ") + (ids.length > 5 ? ` (+${ids.length - 5})` : "");
          const zh = [
            i.disable.length > 0 && `停用 ${list(i.disable)}`,
            i.enable.length > 0 && `启用 ${list(i.enable)}`,
          ].filter((p): p is string => typeof p === "string");
          const en = [
            i.disable.length > 0 && `disable ${list(i.disable)}`,
            i.enable.length > 0 && `enable ${list(i.enable)}`,
          ].filter((p): p is string => typeof p === "string");
          return {
            zh: `在全平台${zh.join("，")}（供应商 ${named(i.provider)}）`,
            en: `Platform-wide, ${en.join(" and ")} (provider ${named(i.provider)})`,
          };
        },
        run: (input, ctx) =>
          this.enablement.setPlatform(
            input.provider,
            { disable: input.disable, enable: input.enable },
            {
              accountId: ctx.actorAccountId,
              auditDetail: viaAgent("models.set-platform-disabled", ctx),
            },
          ),
      }),
      defineOperation({
        id: "models.prices",
        description:
          "The model price table (super admin): price per million tokens for input, output, cache read and cache write (including configured TTL tiers), by provider and model, in the deployment's currency. Pages by 50: pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/model-prices"],
        extras: ["cursor"],
        confirm: "read",
        run: async (input) => {
          const [prices, s] = await Promise.all([this.prices.list(), this.settings.get()]);
          return { currency: s.priceCurrency, ...pageOf(prices, startOf(input.cursor), PAGE) };
        },
      }),
      defineOperation({
        id: "models.set-price",
        description:
          "Set the price of one model per million tokens (super admin): provider, model, inputPerMTok, outputPerMTok, cacheReadPerMTok and cacheWritePerMTok (null to use the input price). Optional cacheWritePerMTokByTtl maps TTL seconds to prices; omit to keep saved tiers, or pass {} to clear them. Or pass provider, model and price: null to remove its price. Prices only estimate costs in the deployment's currency.",
        input: MODEL_PRICE_PUT,
        example: {
          provider: "model-fake",
          model: "fake-1",
          inputPerMTok: 3,
          outputPerMTok: 15,
          cacheReadPerMTok: null,
          cacheWritePerMTok: null,
        },
        authz: { superAdmin: true },
        mirrors: ["PUT /api/v1/admin/model-prices"],
        confirm: "platform",
        errors: [{ code: "validation_failed", next: "Fix the prices as the message says." }],
        summary: (i) => {
          const m = `${named(i.provider)}/${named(i.model)}`;
          return "price" in i
            ? { zh: `删除模型 ${m} 的价格`, en: `Remove the price of model ${m}` }
            : {
                zh: `设置模型 ${m} 的价格（每百万 token）：输入 ${i.inputPerMTok}，输出 ${i.outputPerMTok}`,
                en: `Set the price of model ${m} per million tokens: input ${i.inputPerMTok}, output ${i.outputPerMTok}`,
              };
        },
        run: async (input, ctx) => {
          await this.prices.put(
            input,
            ctx.actorAccountId,
            undefined,
            viaAgent("models.set-price", ctx),
          );
          const [prices, s] = await Promise.all([this.prices.list(), this.settings.get()]);
          const price = prices.find(
            (p) => p.provider === input.provider && p.model === input.model,
          );
          return { price: price ?? null, currency: s.priceCurrency };
        },
      }),
      defineOperation({
        id: "models.platform-purposes",
        description:
          "The model purposes (super admin): what the kernel and extensions use a model for (title generation, summaries, embeddings, …), one row each with its kind (chat or embedding), who declares it, and the platform's default model (provider/model, null when none). Orgs may override a purpose on their own page.",
        input: z.object({}).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/model-purposes"],
        confirm: "read",
        run: async () => {
          const list = await withDeclaredByNames(await this.purposes.list(), this.displayNames);
          return {
            items: list.map((p) => ({
              id: p.purpose,
              name: p.label.en,
              state: p.default === null ? "unconfigured" : "configured",
              kind: p.kind,
              declaredBy: p.declaredBy,
              default: refOf(p.default),
            })),
          };
        },
      }),
      defineOperation({
        id: "models.set-platform-purpose",
        description:
          "Set the platform's default model of a purpose (super admin), or clear it with target: null. target is {model: {provider, model}, params?}; the model must be a platform model of the purpose's kind (models.platform-purposes, models.platform-list) and params must fit its declared parameters.",
        input: z
          .object({ purpose: PurposeParams.shape.purpose, target: PURPOSE_PUT.shape.target })
          .strict(),
        example: {
          purpose: "title",
          target: { model: { provider: "model-fake", model: "fake-1" } },
        },
        authz: { superAdmin: true },
        mirrors: ["PUT /api/v1/admin/model-purposes/:purpose"],
        confirm: "platform",
        errors: [
          {
            code: "model.purpose_unknown",
            next: "Pick a purpose from models.platform-purposes.",
          },
          {
            code: "validation_failed",
            next: "Pick a model of the purpose's kind from models.platform-list, with params it declares.",
          },
        ],
        precheck: (i) =>
          precheckBy(() =>
            this.purposes.validate(null, i.purpose, purposeTargetOf({ target: i.target })),
          ),
        summary: (i) => {
          const target = refOf(i.target);
          return target === null
            ? {
                zh: `清除用途「${named(i.purpose)}」的平台默认模型`,
                en: `Clear the platform default model of purpose "${named(i.purpose)}"`,
              }
            : {
                zh: `把用途「${named(i.purpose)}」的平台默认模型设为 ${named(target)}`,
                en: `Set the platform default model of purpose "${named(i.purpose)}" to ${named(target)}`,
              };
        },
        run: async (input, ctx) => {
          const view = await this.purposes.setDefault(
            input.purpose,
            purposeTargetOf({ target: input.target }),
            ctx.actorAccountId,
            undefined,
            viaAgent("models.set-platform-purpose", ctx),
          );
          return {
            purpose: {
              id: view.purpose,
              kind: view.kind,
              default: refOf(view.default),
              params: view.default?.params ?? null,
            },
          };
        },
      }),
    ]);
  }
}
