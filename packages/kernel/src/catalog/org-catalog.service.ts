import type { ConnectorTemplateSpec, PluginManifest } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { readFullAccessDisclosure } from "../extensions/full-access-disclosure.js";
import { templateGuideOf } from "../extensions/plugin-guides.js";
import { PluginIcons } from "../extensions/plugin-icons.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ExtensionRevisionGrants } from "../extensions/revision-grants.js";
import { ExtensionAvailability } from "../extensions/unavailable.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import { can, roleAtLeast } from "../orgs/roles.js";
import { packagePath } from "../packages/tgz.js";
import { StorageService } from "../storage/storage.service.js";
import { assertNotPlatformDefault } from "../themes/theme-usage.js";
import {
  type CatalogIcon,
  type CatalogVersionFiles,
  catalogHasIcon,
  findConnectorIn,
  type OrgCatalogAgentConnectorNeed,
  type OrgCatalogDetail,
  type OrgCatalogItem,
  type OrgInstallInput,
  type OrgInstallResult,
  orgTemplateView,
  type PluginUnavailableReason,
  readCatalogAgentTemplates,
  readCatalogIcon,
  readCatalogTemplates,
  type TemplateDeps,
  templatePluginProblem,
} from "./catalog-content.js";
import { itemView, ownerOnlyFacts, versionUsable } from "./catalog-items.js";
import { connectorTemplatesOn } from "./component-state.js";
import { orgSees, orgUsable } from "./org-intent.js";
import { ownerOf, ownersOf } from "./ownership.js";
import {
  PluginInstaller,
  type UninstallPreview,
  type UninstallReport,
  uninstallPreviewHash,
} from "./plugin-install.js";
import { schemaPathTitle } from "./schema-path.js";
import { type OrgPluginState, requestable, switchable, visibleTo } from "./scope.js";
import { ScopeWriter } from "./scope-writer.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const itemNotFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
const notOffered = () =>
  new ApiError(
    "catalog.approval_required",
    "This plugin is not offered to this organization; an org admin can request access",
  );
const pluginDisabled = () =>
  new ApiError(
    "plugin.disabled",
    "This plugin is disabled by the super admin and cannot be switched on",
  );

function connectorNeedHost(endpoint: string): string | undefined {
  const url = URL.parse(endpoint);
  if (!url?.hostname) return undefined;
  if (url.port) return url.host;
  // Parse the same authority with a different default port so an explicit default stays visible.
  const scheme = url.protocol === "http:" || url.protocol === "ws:" ? "https" : "http";
  const alternate = URL.parse(scheme + endpoint.slice(endpoint.indexOf(":")));
  const port = alternate?.hostname === url.hostname ? alternate.port : undefined;
  return port ? `${url.hostname}:${port}` : url.host;
}

/** The result of a switch: the item, or (switching off without `confirm`) the uninstall preview. */
export type SwitchResult =
  | { kind: "done"; item: OrgCatalogItem }
  | { kind: "preview"; preview: UninstallPreview; confirm: string };

/**
 * Organizations see the platform catalog with the plugin scope rules applied (plugin and component
 * management spec §5): a plugin is `all` (on in every org unless an org admin switched it off,
 * layering spec §4), `optional` (an org admin switches it on), or `named` (offered to the listed
 * orgs). Members get the list read-only; org admins switch a plugin on (an install by
 * {@link PluginInstaller}, with its dependencies; the union of the component actions of the plugins
 * it brings in is re-checked inside the org row lock) or off (an uninstall, after a preview they
 * confirm with its hash). Disabled item -> `plugin.disabled`; a
 * dependency unresolved / disabled / in a cycle -> `catalog.dependency_*`; an extension or a
 * template's connector not on the deployment -> `catalog.not_deployed`. No in-process state.
 */
@Injectable()
export class OrgCatalogService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(PluginInstaller) private readonly pluginInstaller: PluginInstaller,
    @Inject(ScopeWriter) private readonly scopeWriter: ScopeWriter,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Why a plugin's extension cannot run (the `unavailable` state's reason). */
    @Inject(ExtensionAvailability) private readonly availability: ExtensionAvailability,
    /** The effective config of an extension for the org: a wanted plugin whose config is not valid needs input. */
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(PluginIcons) private readonly icons: PluginIcons,
    /** The approved revision's grant, for the org admins' full-access disclosure (1.4a). */
    @Inject(ExtensionRevisionGrants)
    private readonly grants: Pick<ExtensionRevisionGrants, "live">,
  ) {}

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * The org's view of the items: a `named` item without the org on its list is `not_offered` when
   * shown to other orgs and absent otherwise; disabled ones are shown to admins as `unavailable`
   * and absent for members. Each item carries the org's pending request for it.
   */
  async list(orgId: string, accountId: string, itemId?: string): Promise<OrgCatalogItem[]> {
    const isAdmin = await this.isOrgAdmin(orgId, accountId);
    const q = orgSees(this.db, orgId, isAdmin)
      .selectAll("item")
      .select("named.item_id as namedItemId")
      .select((eb) => orgUsable(this.db, orgId, eb.ref("item.id")).as("usable"))
      .orderBy("item.name")
      .orderBy("item.id");
    const items = await (itemId === undefined ? q : q.where("item.id", "=", itemId)).execute();
    if (items.length === 0) return [];
    const ids = items.map((i) => i.id);
    const [versions, pluginInstalls, requests, pendingEffectWork] = await Promise.all([
      this.db
        .selectFrom("catalog_item_versions")
        .select([
          "item_id",
          "version",
          "source",
          "source_format",
          "manifest",
          "object_prefix",
          "files",
          "applied_at",
        ])
        .where("item_id", "in", ids)
        .execute(),
      this.db
        .selectFrom("plugin_installs")
        .select(["id", "item_id", "version", "status"])
        .where("org_id", "=", orgId)
        .where("item_id", "in", ids)
        .execute(),
      this.db
        .selectFrom("catalog_requests")
        .select(["id", "item_id", "kind", "created_at"])
        .where("org_id", "=", orgId)
        .where("item_id", "in", ids)
        .where("kind", "in", ["access", "enable"])
        .where("status", "=", "pending")
        .orderBy("created_at")
        .execute(),
      this.db
        .selectFrom("plugin_effect_work")
        .select("item_id")
        .where("org_id", "=", orgId)
        .where("item_id", "in", ids)
        .where("state", "=", "pending")
        .execute(),
    ]);
    const pendingEffects = new Set(pendingEffectWork.map((work) => work.item_id));
    const pending = new Map(
      requests.map((r) => [
        r.item_id,
        { id: r.id, kind: r.kind as "access" | "enable", createdAt: r.created_at.toISOString() },
      ]),
    );
    const undeployed = await this.undeployed(
      items.flatMap((i) => {
        const v = versions.find((x) => x.item_id === i.id && x.version === i.latest_version);
        return v ? [v] : [];
      }),
    );
    const owners = await ownersOf(
      this.db,
      items.flatMap((i) => (i.owner_org_id === null ? [] : [i.owner_org_id])),
    );
    const loaded = new Map(this.registry.manifests().map((x) => [x.name, x]));
    // the extensions of the latest versions that are not loaded: why (the `unavailable` reason)
    const extensionOf = (i: (typeof items)[number]): string | undefined => {
      const v = versions.find((x) => x.item_id === i.id && x.version === i.latest_version);
      const m = v?.manifest as PluginManifest | undefined;
      return m?.extension ? m.name : undefined;
    };
    const unloaded = await this.availability.unavailable(
      items.flatMap((i) => {
        const n = extensionOf(i);
        return n === undefined ? [] : [n];
      }),
    );
    const out: OrgCatalogItem[] = [];
    for (const i of items) {
      // Another org sees only an org-owned plugin's applied version, never one its owner
      // uploaded that is pending or was rejected (ruling P3-34), nor such a version of a plugin
      // transferred to the platform since (ruling P3-52)
      const vs = versions.filter(
        (v) =>
          v.item_id === i.id &&
          (i.owner_org_id === orgId ||
            (versionUsable(v) && (i.owner_org_id === null || v.version === i.latest_version))),
      );
      const {
        installs: _installs,
        marketplaceId: _source,
        latestMarketplaceVersion: _latest,
        newerInMarketplace: _newer,
        scopeOrgs: _scopeOrgs,
        enabledOrgs: _enabledOrgs,
        offCount: _offCount,
        pending: _pending,
        shownToOthers: _shown,
        ...view
      } = itemView(i, vs, 0, undefined, ownerOnlyFacts(ownerOf(i.owner_org_id, owners)));
      const latest = vs.find((v) => v.version === i.latest_version);
      const a = pluginInstalls.find((x) => x.item_id === i.id);
      const scope = i.builtin ? "all" : i.scope;
      const extName = extensionOf(i);
      const why = extName === undefined ? undefined : unloaded.get(extName);
      const { state, reason } = await this.resolveOrgItemState(
        orgId,
        i,
        isAdmin,
        extName,
        why,
        loaded,
      );
      out.push({
        ...view,
        scope,
        builtin: i.builtin,
        state,
        ...(pendingEffects.has(i.id) && { setup: "pending" as const }),
        ...(!pendingEffects.has(i.id) &&
          a?.status === "install_failed" && { setup: "install_failed" as const }),
        ...(reason !== undefined && { reason }),
        switchable: state !== "not_offered" && switchable(i),
        notDeployed: latest !== undefined && undeployed.has(i.id),
        installed:
          a?.version != null
            ? {
                pluginInstallId: a.id,
                version: a.version,
                // no per-org upgrade: the platform update moves every org (ruling F2)
                upgradeAvailable: null,
              }
            : null,
        request: pending.get(i.id) ?? null,
      });
    }
    return out;
  }

  private async resolveOrgItemState(
    orgId: string,
    item: Parameters<typeof requestable>[0] & {
      disabled: boolean;
      usable: boolean | null;
      namedItemId: string | null;
    },
    isAdmin: boolean,
    extName: string | undefined,
    why: { reason: PluginUnavailableReason } | undefined,
    loaded: ReadonlyMap<string, unknown>,
  ): Promise<{ state: OrgPluginState; reason?: PluginUnavailableReason }> {
    if (item.disabled) return { state: "unavailable", reason: "plugin_disabled" };
    if (!item.usable && requestable(item, item.namedItemId !== null)) {
      return { state: "not_offered" };
    }
    if (why !== undefined) {
      return isAdmin ? { state: "unavailable", reason: why.reason } : { state: "unavailable" };
    }
    if (!item.usable) return { state: "off" };
    // The plugin's own `needs_config` (plugin pages spec §5.2.3): its extension, loaded here, has
    // no valid effective config for the org; connector setup shows on the connector cards
    const configInvalid =
      extName !== undefined &&
      loaded.has(extName) &&
      !(await this.effective.get(orgId, extName)).ok;
    return { state: configInvalid ? "needs_config" : "on" };
  }

  /**
   * Item detail (for the install wizard): the same view as the list (members don't see disabled
   * items, not visible means `catalog.item_not_found`), plus the latest version's extension,
   * connector templates (endpoint preset, editable paths, auth preset), dependencies, skills and
   * agent templates.
   */
  /** The account is an admin or owner of the org, independently of any platform role. */
  private async isOrgAdmin(orgId: string, accountId: string): Promise<boolean> {
    const m = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return m !== undefined && roleAtLeast(m.role, "admin");
  }

  /** The item's scope offers it to the org: `all` / `optional`, or `named` with the org listed. */
  private async scopeOffers(itemId: string, orgId: string): Promise<boolean> {
    const item = await this.db
      .selectFrom("catalog_items")
      .select("scope")
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (!item) return false;
    if (item.scope !== "named") return true;
    const listed = await this.db
      .selectFrom("catalog_item_scope_orgs")
      .select("org_id")
      .where("item_id", "=", itemId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    return listed !== undefined;
  }

  private endpointTitles(template: ConnectorTemplateSpec): Record<string, string> | undefined {
    const paths = template.editableEndpoint;
    if (!paths?.length) return undefined;
    const schema = findConnectorIn(
      this.registry,
      template.plugin,
      template.connector,
    )?.endpointSchema;
    if (!schema) return undefined;
    const entries = paths.flatMap((path) => {
      const title = schemaPathTitle(schema, path.split("."));
      return title ? [[path, title] as const] : [];
    });
    return entries.length ? Object.fromEntries(entries) : undefined;
  }

  async detail(orgId: string, accountId: string, itemId: string): Promise<OrgCatalogDetail> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    const [item] = await this.list(orgId, accountId, itemId);
    if (!item) throw itemNotFound();
    const v = await this.db
      .selectFrom("catalog_item_versions")
      .select(["manifest", "object_prefix", "files"])
      .where("item_id", "=", itemId)
      .where("version", "=", item.latestVersion)
      .executeTakeFirst();
    if (!v) throw itemNotFound();
    const m = v.manifest as PluginManifest;
    const [templates, agentTemplates] = await Promise.all([
      readCatalogTemplates(this.storage, v),
      readCatalogAgentTemplates(this.storage, v),
    ]);
    const agentConnectorNeeds: Record<string, OrgCatalogAgentConnectorNeed[]> = {};
    for (const { path, template } of agentTemplates) {
      if (!template.connectors?.length) continue;
      agentConnectorNeeds[path] = template.connectors.map((connector) => {
        if ("template" in connector) return { template: connector.template };
        const host = connectorNeedHost(connector.needs.endpoint);
        return { label: connector.needs.label, ...(host && { host }) };
      });
    }
    // Which templates are on in this org now: the install makes connectors of those, a
    // default-off one an admin switched on included
    const on = await connectorTemplatesOn(
      this.db,
      orgId,
      itemId,
      templates.map((t) => t.id),
    );
    // Where each template's page finds its setup guide (spec 2026-11-09-setup-guides-v2 §9.3)
    const guideOf = (templateId: string) => {
      const g = templateGuideOf(m, templateId);
      return g ? { itemId, guideId: g.id } : null;
    };
    // A template whose connector an earlier switch-off kept: the install reuses it
    const connected = await this.pluginInstaller.connectedTemplates(orgId, itemId);
    // Providers the install would switch on first (a refusal is the install's to report)
    const implied = await this.pluginInstaller
      .impliedProviders(orgId, m, templates, m.dependencies ?? [])
      .catch((e: unknown) => {
        if (e instanceof ApiError) return [];
        throw e;
      });
    // Each template's icon on the org's routes (its own, else the plugin's)
    const isAdmin = await this.isOrgAdmin(orgId, accountId);
    const icons = await this.icons.ofItemTemplates(
      itemId,
      templates.map((t) => t.id),
      { kind: "org", orgId, isAdmin },
    );
    // only the org's admins see it, and only for an item whose scope offers it to this org (not
    // a named item merely shown to it, whatever its displayed state)
    const fullAccessDisclosure =
      isAdmin && m.extension && (await this.scopeOffers(itemId, orgId))
        ? await readFullAccessDisclosure(this.db, this.grants, m.name)
        : null;
    const iconOf = (templateId: string) => icons.get(templateId) ?? null;
    return {
      item,
      hasIcon: m.icon !== undefined,
      extension: m.extension ? m.name : null,
      templates: templates.map((t) =>
        orgTemplateView(t.id, t.file, {
          guide: guideOf(t.id),
          on: on.has(t.id),
          connected: connected.has(t.id),
          icon: iconOf(t.id),
          editableEndpointTitles: this.endpointTitles(t.file.template),
        }),
      ),
      dependencies: [
        ...(m.dependencies ?? []).map((d) => ({ name: d.name, range: d.version })),
        ...implied.map((d) => ({ name: d.name, range: d.range, implied: true as const })),
      ],
      skills: (m.skills ?? []).map((s) => packagePath(s.path)),
      agents: (m.agents ?? []).map((a) => packagePath(a.path)),
      ...(Object.keys(agentConnectorNeeds).length > 0 && { agentConnectorNeeds }),
      fullAccessDisclosure,
    };
  }

  /**
   * The item's icon; members don't see disabled items, nobody outside its list sees a hidden
   * `named` item (-> `catalog.item_not_found`, decided before reading storage). Without `orgId`
   * (the super admin) every item.
   */
  async icon(itemId: string, isAdmin: boolean, orgId?: string): Promise<CatalogIcon> {
    return readCatalogIcon(this.db, itemId, isAdmin, orgId);
  }

  /** For the admin item detail: whether the latest version has an icon. */
  hasIcon(itemId: string): Promise<boolean> {
    return catalogHasIcon(this.db, itemId);
  }

  /**
   * The items (latest versions) this replica cannot install now: the plugin's extension is not
   * loaded, or a connector template's connector extension is not (or not at the template's
   * `pluginVersion`). Dependencies are judged at install. A template that cannot be read counts as
   * deployed here (the install reads it again).
   */
  private async undeployed(
    versions: ({ item_id: string } & CatalogVersionFiles)[],
  ): Promise<Set<string>> {
    const loaded = new Map(this.registry.manifests().map((m) => [m.name, m.version]));
    const deps: TemplateDeps = {
      findConnector: (plugin, kind) => findConnectorIn(this.registry, plugin, kind),
      pluginVersion: (n) => loaded.get(n),
    };
    const out = new Set<string>();
    await Promise.all(
      versions.map(async (v) => {
        const m = v.manifest as PluginManifest;
        if (m.extension && !loaded.has(m.name)) {
          out.add(v.item_id);
          return;
        }
        if ((m.connectorTemplates ?? []).length === 0) return;
        try {
          const templates = await readCatalogTemplates(this.storage, v);
          if (templates.some((t) => templatePluginProblem(deps, t.file.template) !== undefined)) {
            out.add(v.item_id);
          }
        } catch (e) {
          // Unreadable here: counted as deployed, the install reports it
          this.log.warn("catalog template read failed in the org list", {
            itemId: v.item_id,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }),
    );
    return out;
  }

  /**
   * Installs a plugin in the org (the old install route, an alias of switching it on): the role
   * first, then item errors (a member cannot probe a disabled item through error codes), then the
   * installer. Records the org's switch as on.
   */
  async install(
    orgId: string,
    actor: string,
    itemId: string,
    body: OrgInstallInput,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<OrgInstallResult> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    await this.assertCanInstall(orgId, actor);
    const item = await this.visibleItem(orgId, itemId);
    // The platform's version (one per deployment, ruling P2-17)
    const version = item.platform_synced_version ?? item.latest_version;
    const v = await this.db
      .selectFrom("catalog_item_versions")
      .select("version")
      .where("item_id", "=", itemId)
      .where("version", "=", version)
      .executeTakeFirst();
    if (!v)
      throw new ApiError("catalog.item_not_found", `Version ${version} of this item not found`);
    const opts = {
      switchOn: true,
      ...(actorTokenId !== undefined && { actorTokenId }),
      ...(auditDetail !== undefined && { auditDetail }),
    };
    if (item.disabled) throw pluginDisabled();
    // Dependencies resolved, extensions deployed, template connectors available
    await this.pluginInstaller.preflight(orgId, actor, itemId, version);
    const view = await this.pluginInstaller.install(orgId, actor, itemId, version, body, opts);
    return {
      status: 201,
      installed: { itemId, version, pluginInstallId: view?.id ?? null },
      install: view,
    };
  }

  /** The item when the org may see it (scope), else `catalog.item_not_found`. */
  private async visibleItem(orgId: string, itemId: string) {
    const item = await orgSees(this.db, orgId, true)
      .selectAll("item")
      .select("named.item_id as namedItemId")
      .where("item.id", "=", itemId)
      .executeTakeFirst();
    if (item === undefined) throw itemNotFound();
    if (requestable(item, item.namedItemId !== null)) throw notOffered();
    return item;
  }

  /** The org's live plugin install of the item, if any. */
  private liveInstall(orgId: string, itemId: string) {
    return this.db
      .selectFrom("plugin_installs")
      .select("id")
      .where("org_id", "=", orgId)
      .where("item_id", "=", itemId)
      .where("version", "is not", null)
      .executeTakeFirst();
  }

  /**
   * The org admin's switch of a plugin (`PUT catalog/:itemId/switch`). On: installs it (or just
   * records the switch when it is installed already). Off: refused for builtin items
   * (`plugin.scope_locked`; an `all` one may go off, layering spec §4); without `confirm` returns
   * the uninstall preview and its hash, with the hash of the current preview uninstalls (a changed
   * preview -> `plugin.switch_stale`). The switch row is written after the install / uninstall.
   */
  async setSwitch(
    orgId: string,
    actor: string,
    itemId: string,
    body: { enabled: true; inputs?: OrgInstallInput } | { enabled: false; confirm?: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<SwitchResult> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    await this.assertCanInstall(orgId, actor);
    const item = await this.visibleItem(orgId, itemId);
    const opts = {
      ...(actorTokenId !== undefined && { actorTokenId }),
      ...(auditDetail !== undefined && { auditDetail }),
    };
    if (body.enabled) {
      if (item.disabled) throw pluginDisabled();
      if ((await this.liveInstall(orgId, itemId)) !== undefined) {
        await this.recordSwitch(orgId, actor, itemId, true, opts);
      } else {
        await this.install(orgId, actor, itemId, body.inputs ?? {}, actorTokenId, auditDetail);
      }
      return { kind: "done", item: await this.itemOf(orgId, actor, itemId) };
    }
    if (!switchable(item)) {
      throw new ApiError(
        "plugin.scope_locked",
        "This plugin is built in: it is on for every organization and cannot be switched off here",
      );
    }
    const live = await this.liveInstall(orgId, itemId);
    if (live === undefined) {
      const preview = await this.previewContentOff(orgId, itemId);
      if (preview && body.confirm === undefined) {
        return { kind: "preview", preview, confirm: uninstallPreviewHash(preview) };
      }
      await this.recordSwitch(orgId, actor, itemId, false, opts, body.confirm);
      return { kind: "done", item: await this.itemOf(orgId, actor, itemId) };
    }
    // The platform default theme is locked on (themes spec §7): refused at the preview already;
    // the uninstall's transaction checks again before it writes
    await this.pluginInstaller.assertKeepsPlatformDefault(orgId, live.id);
    const preview = await this.pluginInstaller.previewUninstall(orgId, live.id);
    const confirm = uninstallPreviewHash(preview);
    if (body.confirm === undefined) return { kind: "preview", preview, confirm };
    // The hash is re-checked and the switch row written inside the uninstall's transaction
    await this.pluginInstaller.uninstall(orgId, actor, live.id, opts, { expectHash: body.confirm });
    return { kind: "done", item: await this.itemOf(orgId, actor, itemId) };
  }

  /**
   * `DELETE plugin-installs/:installId` of a catalog plugin follows the switch-off semantics: builtin
   * items are refused (`plugin.scope_locked`) unless the install is not live (failed, or
   * `installing`: the installer cleans up a stale one and refuses a fresh one). Removing a live
   * install writes the switch row false in the uninstall's transaction (an `all` item then stays
   * off in the org); removing a failed or stale one writes none.
   */
  async uninstall(
    orgId: string,
    actor: string,
    installId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (a write made through the Platform tool). */
    auditDetail?: Record<string, unknown>,
  ): Promise<UninstallReport> {
    if (!UUID_RE.test(installId))
      throw new ApiError("plugin.install_not_found", "Plugin install not found");
    const row = await this.db
      .selectFrom("plugin_installs as a")
      .innerJoin("catalog_items as i", "i.id", "a.item_id")
      .select(["i.scope", "i.builtin", "a.version"])
      .where("a.id", "=", installId)
      .where("a.org_id", "=", orgId)
      .executeTakeFirst();
    // A failed or stuck install is cleaned up whatever the scope (it is not on anyway)
    const live = row?.version != null;
    if (row !== undefined && live && !switchable(row)) {
      throw new ApiError(
        "plugin.scope_locked",
        "This plugin is built in: it is on for every organization and cannot be uninstalled here",
      );
    }
    return this.pluginInstaller.uninstall(
      orgId,
      actor,
      installId,
      {
        ...(actorTokenId !== undefined && { actorTokenId }),
        ...(auditDetail !== undefined && { auditDetail }),
      },
      // only a live install was on: removing a failed or stale one writes no switch row, so an
      // item its scope wants stays wanted and the sync installs it again
      row !== undefined && live ? {} : undefined,
    );
  }

  /** The switch-off impact even when there are no applied org resources. */
  async previewContentOff(orgId: string, itemId: string): Promise<UninstallPreview | null> {
    const preview = await this.pluginInstaller.previewContentOff(orgId, itemId);
    if (!preview) return null;
    const themes = preview.themes ?? [];
    if (themes.length > 0) {
      await assertNotPlatformDefault(
        this.db,
        themes.map((theme) => theme.id),
        () => "narrower",
      );
    }
    return preview.agents.length > 0 || themes.length > 0 ? preview : null;
  }

  private async itemOf(orgId: string, accountId: string, itemId: string): Promise<OrgCatalogItem> {
    const [item] = await this.list(orgId, accountId, itemId);
    if (!item) throw itemNotFound();
    return item;
  }

  /**
   * Writes the org's switch row of the item under the org row lock. The item row is locked FOR
   * SHARE first (exclusive with a scope change, an unshare, ruling P3-25, and an owner's delete or
   * transfer); switching on re-checks that the org may still see it; the install path re-checks the same in `assertItemInstallable`.
   */
  @Transactional()
  private async recordSwitch(
    orgId: string,
    actor: string,
    itemId: string,
    enabled: boolean,
    opts: { actorTokenId?: string; auditDetail?: Record<string, unknown> },
    confirm?: string,
  ): Promise<void> {
    await this.orgLock.lock(orgId);
    // Both directions lock the item row FOR SHARE: an owner's delete or transfer (FOR UPDATE)
    // decides on who uses it, so a switch-off racing it must not change that answer meanwhile
    const item = await this.db
      .selectFrom("catalog_items")
      .select(["scope", "builtin"])
      .where("id", "=", itemId)
      .where("deleted_at", "is", null)
      .forShare()
      .executeTakeFirst();
    if (enabled) {
      if (!item) throw itemNotFound();
      const listed = await this.db
        .selectFrom("catalog_item_scope_orgs")
        .select("item_id")
        .where("item_id", "=", itemId)
        .where("org_id", "=", orgId)
        .executeTakeFirst();
      if (!visibleTo({ scope: item.builtin ? "all" : item.scope }, listed !== undefined)) {
        throw itemNotFound();
      }
    } else {
      if (item?.builtin)
        throw new ApiError("plugin.scope_locked", "A built-in plugin cannot be switched off");
      const themes = await this.db
        .selectFrom("platform_themes")
        .select("id")
        .where("catalog_item_id", "=", itemId)
        .where("scope_mode", "=", "follow")
        .where("deleted_at", "is", null)
        .where("disabled", "=", false)
        .orderBy("id")
        .forShare()
        .execute();
      await assertNotPlatformDefault(
        this.db,
        themes.map((theme) => theme.id),
        () => "narrower",
      );
    }
    if (!enabled) {
      const preview = await this.previewContentOff(orgId, itemId);
      if (preview && uninstallPreviewHash(preview) !== confirm) {
        throw new ApiError(
          "plugin.switch_stale",
          "The switch preview changed; review it and confirm again",
        );
      }
    }
    await this.scopeWriter.setOrgSwitch(
      { kind: "plugin", id: itemId },
      orgId,
      enabled,
      actor,
      opts,
    );
    await audit(this.db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "catalog.scope_changed",
      target: itemId,
      detail: { enabled, ...opts.auditDetail },
    });
  }

  /** The actor can install something in the org (forbidden otherwise), checked before item errors. */
  @Transactional()
  private async assertCanInstall(orgId: string, actor: string): Promise<void> {
    const { role } = await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.read");
    const canAny = (["org.extensions.manage", "connectors.manage", "skills.manage"] as const).some(
      (a) => can(role, a),
    );
    if (!canAny) throw new ApiError("forbidden", "Insufficient organization role");
  }
}
