import { ToolError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { CatalogIdPathParams, CatalogUpdateBody } from "../../catalog/admin-catalog.schemas.js";
import { CatalogService } from "../../catalog/catalog.service.js";
import type { OrgCatalogItem, PluginUnavailableReason } from "../../catalog/catalog-content.js";
import { CatalogItemPathParams } from "../../catalog/org-catalog.schemas.js";
import { OrgCatalogService } from "../../catalog/org-catalog.service.js";
import { PluginInstaller, uninstallPreviewHash } from "../../catalog/plugin-install.js";
import { PlatformPluginUpdater } from "../../catalog/plugin-upgrade.js";
import { OrgExtensionConfigs, type OrgExtensionView } from "../../extensions/org-config.js";
import { ExtensionAvailability } from "../../extensions/unavailable.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { roleAtLeast } from "../../orgs/roles.js";
import { defineOperation, type OperationContext } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import { viaAgent } from "./errors.js";
import { assertNotOtherOrgs, otherOrgItems } from "./other-orgs.js";
import { Cursor, pageOf, startOf } from "./paging.js";
import { roleOf } from "./role.js";
import { localized } from "./summary.js";
import { roleFor, unavailableFields, unavailableMessage, unavailableNext } from "./unavailable.js";

/** An org catalog item id (`:itemId` of the org routes). */
const ItemId = CatalogItemPathParams.shape.itemId.max(100);
/** A platform catalog item id (`:id` of the admin routes), named `itemId` like the org's. */
const PlatformItemId = CatalogIdPathParams.shape.id.max(100);
const Version = CatalogUpdateBody.shape.version.max(100);
/** The switch-off confirm: the uninstall preview's hash, or `nothing-installed`. */
const Confirm = z.string().min(1).max(200);

/** Entries per page of the paged lists (the tool caps a bare list at 50). */
const PAGE = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export { OTHER_ORG } from "./other-orgs.js";

const LOCKED =
  "This plugin is on for every org (or shipped with the platform) and cannot be switched off in one org.";
/** The confirm value of switching off a plugin with nothing installed in the org. */
const NOTHING_INSTALLED = "nothing-installed";

/**
 * What `plugins.set-enabled` adds to its result when the plugin is on but its extension's
 * effective config for the org is not valid yet (switching on never waits for it, as on the web).
 */
export const needsOrgConfig = (extension: string): string =>
  `The plugin is on, but its extension ${extension} has no valid config for this org yet and gets no calls until it does: read what is missing with extensions.org-config, then fill in the org's own copy of the overridable fields with extensions.save-org-config (the person enters secrets in a secure input request). If only platform-only fields are missing, the super admin must set them.`;

/** The English name of a plugin as next steps and messages name it. */
const enName = (i: OrgCatalogItem): string => localized(i.displayName, i.name).en;

type BlockerView = ReturnType<typeof unavailableFields>;

/**
 * An org's view of a plugin (`plugins.get`): the state, and when unavailable the reason and the
 * actor's next step (spec §14.2 problem 4: one call decides it).
 */
const brief = (i: OrgCatalogItem, blocker: BlockerView | undefined) => ({
  id: i.id,
  name: i.name,
  displayName: i.displayName,
  description: i.description,
  scope: i.scope,
  state: i.state,
  ...(i.setup !== undefined && { setup: i.setup }),
  ...blocker,
  switchable: i.switchable,
  builtin: i.builtin,
  notDeployed: i.notDeployed,
  latestVersion: i.latestVersion,
  installedVersion: i.installed?.version ?? null,
  componentCounts: i.componentCounts,
  owner: i.owner,
  request: i.request,
});

/** A plugin as `plugins.list` shows it: a compact row; the rest comes from `plugins.get`. */
const row = (i: OrgCatalogItem, blocker: BlockerView | undefined) => ({
  id: i.id,
  name: i.name,
  state: i.state,
  ...(i.setup !== undefined && { setup: i.setup }),
  ...blocker,
  displayName: i.displayName,
  switchable: i.switchable,
  request: i.request,
});

/** The note for a plugin switched on whose extension's effective config is not valid, or null. */
function configStillNeeded(
  item: OrgCatalogItem,
  extensions: readonly OrgExtensionView[],
): string | null {
  const own = extensions.find((e) => e.catalogItem?.itemId === item.id);
  return own?.needsConfig === true ? needsOrgConfig(own.plugin) : null;
}

/**
 * Plugin operations of the `Platform` tool (spec §7): the org's view (list, get, switch on or off)
 * and the super admin's platform view (list, get, update with its preview). Every platform result
 * shows the admin console's data in full for platform items and the org's own (spec §14.5 item 1);
 * plugins other orgs own are only counted, and reading or updating one is refused.
 */
@Injectable()
export class PluginsOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(OrgCatalogService) private readonly orgCatalog: OrgCatalogService,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(PlatformPluginUpdater) private readonly updater: PlatformPluginUpdater,
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    @Inject(OrgExtensionConfigs) private readonly extensions: OrgExtensionConfigs,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ExtensionAvailability) private readonly availability: ExtensionAvailability,
  ) {}

  /**
   * Installed (or builtin) plugins whose extension stopped loading: the reason, keyed by plugin
   * name. Their state stays (`on` / `needs_config`) so an org admin can still switch them off;
   * the reason and next step tell why the plugin does nothing now.
   */
  private async stopped(
    items: readonly OrgCatalogItem[],
  ): Promise<Map<string, PluginUnavailableReason>> {
    const names = items
      .filter(
        (i) =>
          i.reason === undefined &&
          i.componentCounts.extension > 0 &&
          (i.installed !== null || i.builtin),
      )
      // a plugin's extension carries the plugin's name
      .map((i) => i.name);
    const out = new Map<string, PluginUnavailableReason>();
    for (const [name, u] of await this.availability.unavailable(names)) out.set(name, u.reason);
    return out;
  }

  /** Deployment blockers are visible to org admins even when the error audience differs. */
  private async readBlockers(
    items: readonly OrgCatalogItem[],
    ctx: OperationContext,
  ): Promise<Map<string, BlockerView>> {
    const orgRole = await roleOf(this.kdb.db, ctx.orgId, ctx.actorAccountId);
    const manage = orgRole !== null && roleAtLeast(orgRole, "admin");
    const [role, stopped] = manage
      ? await Promise.all([roleFor(this.kdb.db, ctx), this.stopped(items)])
      : (["member", new Map<string, PluginUnavailableReason>()] as const);
    return new Map(
      items.map((item) => {
        let reason: PluginUnavailableReason | undefined;
        if (manage) reason = item.reason ?? stopped.get(item.name);
        else if (item.reason === "plugin_disabled") reason = item.reason;

        let blocker: BlockerView = {};
        if (reason !== undefined) blocker = unavailableFields(reason, enName(item), role);
        else if (item.state === "unavailable") {
          blocker = { next: "Ask an org admin to check this plugin." };
        }
        return [item.id, blocker];
      }),
    );
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "plugins.list",
        description:
          "List the plugins this org can see, one compact row each: the state here (on, off, needs_config, unavailable, not_offered), an unavailable plugin’s next step (next), and org-admin diagnostics when its extension has stopped (reason), whether an org admin can switch it, and the org's pending request. Details come from plugins.get. Pages by 50: pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { orgAction: "catalog.read" },
        mirrors: ["GET /api/v1/orgs/:orgId/catalog"],
        extras: ["cursor"],
        confirm: "read",
        run: async (input, ctx) => {
          const items = await this.orgCatalog.list(ctx.orgId, ctx.actorAccountId);
          const blockers = await this.readBlockers(items, ctx);
          return pageOf(
            items.map((item) => row(item, blockers.get(item.id))),
            startOf(input.cursor),
            PAGE,
          );
        },
      }),
      defineOperation({
        id: "plugins.get",
        description:
          "Read one plugin as this org sees it: its state (with your next step when unavailable and the deployment blocker for org admins), extension, connector templates (presets only, never credentials), dependencies, skills and agent templates.",
        input: z.object({ itemId: ItemId }).strict(),
        example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c" },
        authz: { orgAction: "catalog.read" },
        mirrors: ["GET /api/v1/orgs/:orgId/catalog/:itemId"],
        confirm: "read",
        errors: [
          { code: "catalog.item_not_found", next: "Check the plugin id with plugins.list." },
        ],
        run: async (input, ctx) => {
          const d = await this.orgCatalog.detail(ctx.orgId, ctx.actorAccountId, input.itemId);
          const blockers = await this.readBlockers([d.item], ctx);
          return { ...d, item: brief(d.item, blockers.get(d.item.id)) };
        },
      }),
      defineOperation({
        id: "plugins.disable-preview",
        description:
          "Preview switching a plugin off in this org (org admins): what it would remove and which agents use it, and the confirm value plugins.set-enabled needs to switch it off. Show the preview to the person before switching off.",
        input: z.object({ itemId: ItemId }).strict(),
        example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c" },
        // the web previews through the switch route itself (no confirm); writes nothing here
        authz: { orgAction: "org.extensions.manage" },
        mirrors: [],
        confirm: "read",
        errors: [
          { code: "catalog.item_not_found", next: "Check the plugin id with plugins.list." },
        ],
        run: async (input, ctx) => {
          const d = await this.orgCatalog.detail(ctx.orgId, ctx.actorAccountId, input.itemId);
          if (!d.item.switchable) throw new ToolError(LOCKED);
          const live = d.item.installed;
          const preview =
            live === null
              ? await this.orgCatalog.previewContentOff(ctx.orgId, input.itemId)
              : await this.installer.previewUninstall(ctx.orgId, live.pluginInstallId);
          if (preview === null) {
            return {
              preview: null,
              confirm: NOTHING_INSTALLED,
              next: "Nothing is installed in the org, so switching off removes nothing; pass this confirm value.",
            };
          }
          return { preview, confirm: uninstallPreviewHash(preview) };
        },
      }),
      defineOperation({
        id: "plugins.set-enabled",
        description:
          "Switch a plugin on or off in this org. Switching on installs it without asking for input: each connector template on becomes a connector, and one that needs an org credential or OAuth client waits as needs_config until an org admin configures it on the connectors page. A plugin whose extension has no valid config for the org yet is switched on anyway, and the result's configNeeded says how to fill in the org's copy (extensions.save-org-config). Switching off removes what the plugin brought and needs confirm: the value plugins.disable-preview returned with the preview the person saw.",
        input: z.discriminatedUnion("enabled", [
          z.object({ itemId: ItemId, enabled: z.literal(true) }).strict(),
          z.object({ itemId: ItemId, enabled: z.literal(false), confirm: Confirm }).strict(),
        ]),
        example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c", enabled: true },
        // the route needs catalog.read; setSwitch requires an org admin (any of skills.manage,
        // connectors.manage, org.extensions.manage, all the admin role)
        authz: { orgAction: "org.extensions.manage" },
        authzNote: "service-enforced",
        mirrors: ["PUT /api/v1/orgs/:orgId/catalog/:itemId/switch"],
        // the route's inputs choose the connector templates: plugins.install takes that choice
        omits: ["inputs"],
        loosens: {
          confirm:
            "also takes `nothing-installed` (plugins.disable-preview's value when nothing is installed), which the route's hash pattern rejects; the service checks confirm only when something is installed",
        },
        confirm: "org",
        errors: [
          {
            code: "plugin.switch_stale",
            next: "The uninstall preview changed: call plugins.disable-preview again, show it, and call again with the new confirm value.",
          },
          {
            code: "plugin.scope_locked",
            next: "The plugin is on for every org and cannot be switched off in one org.",
          },
          {
            code: "plugin.disabled",
            next: {
              superAdmin:
                "The plugin is stopped on the platform: turn it back on in the admin console under Plugins, then call again.",
              orgAdmin: "The super admin stopped this plugin on the platform; ask them.",
              member:
                "The super admin stopped this plugin on the platform; tell your org admin, who can ask the super admin.",
            },
          },
          {
            code: "catalog.item_not_found",
            next: "Check the plugin id with plugins.list.",
          },
          {
            code: "catalog.approval_required",
            next: "The plugin is not offered to this org: create an access request with requests.create.",
          },
          {
            code: "catalog.not_deployed",
            next: {
              superAdmin:
                "Open the extension's page in the admin console's Plugins to see why its extension is not running (deployment config, permission approval, disabled, or failed to load); fix it, then call again.",
              orgAdmin:
                "Only the super admin can make the plugin's extension run; plugins.get shows the reason. There is no request operation for this (requests.create covers enabling and access only), so tell the super admin directly.",
              member:
                "Ask an org admin: the super admin must set up the plugin's extension on the platform first.",
            },
          },
          {
            code: "plugin.skill_conflict",
            next: "An org skill has the name of one of the plugin's skills; the person resolves it on the web.",
          },
        ],
        // what is known to fail before the card: an unknown plugin, switching off a locked one,
        // switching on one whose extension cannot run (with the role's next step naming it)
        precheck: async (i, ctx) => {
          const [item] = UUID_RE.test(i.itemId)
            ? await this.orgCatalog.list(ctx.orgId, ctx.actorAccountId, i.itemId)
            : [];
          if (item === undefined) {
            return { ok: false, code: "catalog.item_not_found", message: "Catalog item not found" };
          }
          if (!i.enabled && !item.switchable) {
            return { ok: false, code: "plugin.scope_locked", message: LOCKED };
          }
          if (i.enabled && item.state === "unavailable" && item.reason !== undefined) {
            const name = enName(item);
            return {
              ok: false,
              code: item.reason === "plugin_disabled" ? "plugin.disabled" : "catalog.not_deployed",
              message: unavailableMessage(item.reason, name),
              next: unavailableNext(item.reason, name),
            };
          }
          return { ok: true };
        },
        summary: async (i, ctx) => {
          const [item] = await this.orgCatalog.list(ctx.orgId, ctx.actorAccountId, i.itemId);
          if (item === undefined) throw new Error("no such plugin");
          const n = localized(item.displayName, item.name);
          if (i.enabled) {
            return { zh: `在本组织启用插件「${n.zh}」`, en: `Enable plugin "${n.en}" in the org` };
          }
          const live = item.installed;
          const p =
            live === null
              ? await this.orgCatalog.previewContentOff(ctx.orgId, i.itemId)
              : await this.installer.previewUninstall(ctx.orgId, live.pluginInstallId);
          if (p === null)
            return { zh: `在本组织停用插件「${n.zh}」`, en: `Disable plugin "${n.en}" in the org` };
          return {
            zh: `在本组织停用插件「${n.zh}」：移除 ${p.components.length} 个组件，${p.agents.length} 个智能体在用`,
            en: `Disable plugin "${n.en}" in the org: removes ${p.components.length} components; ${p.agents.length} agents use it`,
          };
        },
        run: async (input, ctx) => {
          const r = await this.orgCatalog.setSwitch(
            ctx.orgId,
            ctx.actorAccountId,
            input.itemId,
            input.enabled ? { enabled: true } : { enabled: false, confirm: input.confirm },
            undefined,
            viaAgent("plugins.set-enabled", ctx),
          );
          if (r.kind === "done") {
            const configNeeded = input.enabled
              ? configStillNeeded(r.item, await this.extensions.list(ctx.orgId))
              : null;
            return {
              item: brief(
                r.item,
                unavailableFields(r.item.reason, enName(r.item), await roleFor(this.kdb.db, ctx)),
              ),
              ...(configNeeded !== null && { configNeeded }),
            };
          }
          // unreachable: confirm is required when switching off
          return { preview: r.preview, confirm: r.confirm };
        },
      }),
      defineOperation({
        id: "plugins.platform-list",
        description:
          "List the platform's plugins and this org's own (super admin): scope, disabled, versions, pending confirmation and how many orgs use it. Plugins other orgs own are only counted (otherOrgItems). Pages by 50: pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/catalog/items"],
        // paged by cursor; deleted items and the pending filter are the admin console's
        omits: ["includeDeleted", "limit", "offset", "pending"],
        extras: ["cursor"],
        confirm: "read",
        run: async (input, ctx) => {
          const p = await this.catalog.page({ limit: PAGE, offset: startOf(input.cursor) });
          return {
            items: p.items.filter((i) => i.owner.kind !== "org" || i.owner.orgId === ctx.orgId),
            otherOrgItems: await otherOrgItems(this.kdb.db, ctx.orgId),
            next: p.nextOffset === null ? null : String(p.nextOffset),
          };
        },
      }),
      defineOperation({
        id: "plugins.platform-get",
        description:
          "Read one platform catalog plugin (super admin): the item, its platform version and every version with its source, and the orgs it is offered to. Another org's own plugin is refused.",
        input: z.object({ itemId: PlatformItemId }).strict(),
        example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c" },
        authz: { superAdmin: true },
        mirrors: ["GET /api/v1/admin/catalog/items/:id"],
        renames: { itemId: "id" },
        confirm: "read",
        errors: [
          {
            code: "catalog.item_not_found",
            next: "Check the plugin id with plugins.platform-list.",
          },
        ],
        run: async (input, ctx) => {
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          const d = await this.catalog.get(input.itemId);
          return {
            item: d.item,
            versions: d.versions.map((v) => ({
              version: v.version,
              source: v.source,
              sourceRef: v.sourceRef,
              sourceFormat: v.sourceFormat,
              importedAt: v.importedAt,
              ...(v.version === d.item.platformVersion && { manifest: v.manifest }),
            })),
          };
        },
      }),
      defineOperation({
        id: "plugins.update-preview",
        description:
          "Preview updating a platform plugin to another imported version (super admin): every component's change, the extension step and the org connectors it touches, with the diffHash plugins.update takes. Another org's own plugin is refused.",
        input: z.object({ itemId: PlatformItemId, version: Version }).strict(),
        example: { itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c", version: "1.2.0" },
        authz: { superAdmin: true },
        mirrors: ["POST /api/v1/admin/catalog/items/:id/update/preview"],
        renames: { itemId: "id" },
        confirm: "read",
        errors: [
          {
            code: "catalog.item_not_found",
            next: "Check the plugin id and its versions with plugins.platform-get.",
          },
        ],
        run: async (input, ctx) => {
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          return this.updater.preview(input.itemId, input.version);
        },
      }),
      defineOperation({
        id: "plugins.update",
        description:
          "Update a platform plugin to the version previewed (super admin), for every org at once: pass the version and the diffHash plugins.update-preview returned. A preview that is out of date is refused; preview again.",
        input: z
          .object({
            itemId: PlatformItemId,
            version: Version,
            diffHash: CatalogUpdateBody.shape.diffHash,
          })
          .strict(),
        example: {
          itemId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c",
          version: "1.2.0",
          diffHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        },
        authz: { superAdmin: true },
        mirrors: ["PUT /api/v1/admin/catalog/items/:id/update"],
        renames: { itemId: "id" },
        // Acknowledging full access is a human security consent: only the person's own request
        // on the web sends it, never an agent (#1512)
        omits: ["fullAccessAcknowledgement"],
        confirm: "platform",
        errors: [
          {
            code: "plugin.full_access_ack_invalid",
            next: "Open the plugin's Versions tab and confirm the update in the admin console.",
          },
          {
            code: "plugin.upgrade_stale",
            next: "Call plugins.update-preview again and use its new diffHash.",
          },
          {
            code: "plugin.install_in_progress",
            next: "Another update of this plugin is running; try again in a minute.",
          },
          {
            code: "extension.admission_refused",
            next: "This extension revision did not pass trust admission; import a verified release from the marketplace instead.",
          },
        ],
        summary: async (i, ctx) => {
          await assertNotOtherOrgs(this.kdb.db, i.itemId, ctx.orgId);
          const [{ item }, p] = await Promise.all([
            this.catalog.get(i.itemId),
            this.updater.preview(i.itemId, i.version),
          ]);
          const n = localized(item.displayName, item.name);
          const count = (...changes: string[]) =>
            p.components.filter((c) => changes.includes(c.change)).length;
          const changed = count("upgrade", "downgrade");
          const added = count("added");
          const removed = count("removed");
          // one version for every org: how many orgs it is on in
          const orgs = item.enabledOrgs;
          return {
            zh: `把平台插件「${n.zh}」从 ${p.from ?? "无"} 更新到 ${p.to}：组件 ${changed} 个更新、${added} 个新增、${removed} 个移除，影响 ${orgs} 个组织`,
            en: `Update platform plugin "${n.en}" from ${p.from ?? "none"} to ${p.to}: components ${changed} updated, ${added} added, ${removed} removed; ${orgs} orgs affected`,
          };
        },
        run: async (input, ctx) => {
          await assertNotOtherOrgs(this.kdb.db, input.itemId, ctx.orgId);
          return this.updater.update(
            ctx.actorAccountId,
            input.itemId,
            { version: input.version, diffHash: input.diffHash },
            { auditDetail: viaAgent("plugins.update", ctx) },
          );
        },
        // A revision that needs a grant waits for the super admin to review its permissions.
        handoff: (_input, result) => {
          const r = result as {
            name?: string;
            extension?: { needsApproval?: boolean } | null;
            permissionReviewPending?: boolean;
          } | null;
          return r?.name !== undefined &&
            (r.extension?.needsApproval === true || r.permissionReviewPending === true)
            ? {
                kind: "handoff",
                title: {
                  zh: "确认扩展的权限",
                  en: "Confirm the extension's permissions",
                },
                target: {
                  type: "link",
                  url: `/admin/plugins/extensions/${encodeURIComponent(r.name)}`,
                },
              }
            : null;
        },
      }),
    ]);
  }
}
