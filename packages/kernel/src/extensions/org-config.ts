import {
  EXTENSION_POINTS,
  type ExtensionManifest,
  parseExtensionPoint,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { auditFullAccessEnabled } from "../audit/full-access.js";
import {
  cancelEnableRequestsOfProvider,
  settleEnableRequests,
} from "../catalog/enable-requests.js";
import { orgUsable } from "../catalog/org-intent.js";
import {
  assertItemInstallable,
  assertPluginSourcesInstallable,
  disabledPluginItems,
  pluginItemDisabled,
} from "../catalog/request-rules.js";
import type { PluginScope } from "../catalog/scope.js";
import { itemsSeenBy, pluginUsable } from "../catalog/scope-state.js";
import { writeComponentSwitch } from "../catalog/scope-writer.js";
import { oweTemplateConnectors } from "../catalog/template-connector-jobs.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { oweHostServicesStop } from "../device-access/host-service-stop.js";
import { revokeSiteGrantsOfExtension } from "../device-access/site-grants.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { type HintPublisher, publishCapabilities } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { OrgLock } from "../orgs/org-lock.js";
import { EffectiveConfigs } from "./effective-config.js";
import {
  alwaysOnExtensions,
  enabledExtensionsQuery,
  extensionSwitch,
  isExtensionEnabled,
  requiredExtensions,
} from "./enabled.js";
import { ExtensionHost } from "./host.js";
import { ExtensionInstalls } from "./installs.js";
import { PluginInstallLock } from "./locks.js";
import { fieldLevels } from "./org-levels.js";
import type { PermissionSet } from "./permission-set.js";
import {
  type DeploymentExtensionStatus,
  type PermissionGroup,
  permissionGroups,
} from "./permission-view.js";
import {
  type ExtensionPluginItem,
  itemLocked,
  pluginItemsOf,
  pluginPathItem,
  sourceFields,
} from "./plugin-items.js";
import { ExtensionAvailability, type ExtensionUnavailableReason } from "./unavailable.js";

/**
 * An org's view of one extension: its state in the org, never a config value (an org's config is
 * its copy of the overridable deployment fields, read through the overrides route).
 */
export interface OrgExtensionView {
  plugin: string;
  version: string;
  enabled: boolean;
  /**
   * The org can configure it: its deployment schema has at least one org-overridable field (spec
   * §5.4). False when unavailable.
   */
  configurable: boolean;
  /** 插件要用的权限，按类别分组并标出敏感项（密钥、公开路由、工具、hook）。 */
  permissions: PermissionGroup[];
  /** Reviewed defaults of the active extension tools, visible to org admins. */
  toolDefaults?: Record<string, "allow" | "ask">;
  /**
   * 插件此刻在部署上可用（已加载）。false：已安装但在部署上停用（或尚未加载），组织页显示「不可用」，
   * 组织的启用开关保留不变（不能修改），其余字段为空。
   */
  available: boolean;
  /**
   * The extension's status on the deployment, as the admin console derives it
   * (`deriveExtensionStatus`): `enabled` when it is loaded here; otherwise why not.
   */
  status: DeploymentExtensionStatus;
  /**
   * Only when unavailable: why it cannot be used (spec §14.5 item 4), e.g.
   * `needs_deployment_config`. State only, never a config value or field name.
   */
  reason?: ExtensionUnavailableReason;
  /**
   * A required bootstrap plugin: enabled in every org (`enabled` is always true) and cannot be
   * disabled here (`extension.required`); its overridable fields can still be copied. An
   * extension of a builtin plugin is enabled in every org as well (`enabled.ts`) without being
   * required: it is locked by its plugin (`switchable` false, `plugin.scope_locked`).
   */
  required: boolean;
  /** The catalog plugin the extension ships in and its scope (builtin counts as `all`); null without one. */
  catalogItem: { itemId: string; scope: PluginScope } | null;
  /** The org admin can switch it: never for a required one or a builtin plugin's. */
  switchable: boolean;
  /** Effective intent of the plugin whose switch this extension follows, or null without one. */
  pluginUsable: boolean | null;
  /**
   * The catalog item whose detail owns the extension's tab on the org's Plugins surface: its one
   * live source item the org can see (builtin included). Null without one (declared in the startup
   * config) or with several (the extension then has its own page, which each source links to).
   */
  canonicalItemId: string | null;
  /** The live source items of the extension the org can see (`extension_catalog_sources`), by id. */
  sourceItemIds: string[];
  /**
   * The two-level deployment config (spec A §5.3, §5.4): `following` the platform, a `copy` of the
   * overridable fields, or `none` (the extension has no overridable field, or is unavailable).
   */
  overrideState: "following" | "copy" | "none";
  /**
   * The org must configure the extension before it works here (spec A §6): its effective config
   * for the org is not valid. Always false when unavailable.
   */
  needsConfig: boolean;
}

/** The management list shows extensions whose bundle is usable or that are independently enabled. */
export function listedInOrg(view: Pick<OrgExtensionView, "pluginUsable" | "enabled">): boolean {
  return view.pluginUsable !== false || view.enabled;
}

/** The extension points an extension provides, from its permission list's `provides` group. */
export function providesOf(view: Pick<OrgExtensionView, "permissions">): string[] {
  return view.permissions.filter((g) => g.category === "provides").flatMap((g) => g.items);
}

/** The input of `put`: enablement only. */
export interface OrgExtensionInput {
  enabled?: boolean | undefined;
  /** Disable even when enabled dependents remain (default `extension.has_dependents`). */
  force?: boolean | undefined;
}

/** `put` 的内部选项（不来自 HTTP）。 */
export interface OrgExtensionPutOptions {
  /**
   * Enable through this platform catalog item (the extension's own item, or an app item: plugins
   * in an app follow the app item's policy, C22). When omitted, judged by every source item in
   * `extension_catalog_sources` (the strictest wins); an extension not installed through the catalog
   * is not bound by catalog policy.
   */
  viaItem?: string;
  /**
   * With `viaItem`: the item whose policy approves the enabling (a dependency's extension: the
   * plugin the org is installing; default `viaItem`).
   */
  approvedBy?: string;
  /**
   * For a plugin install: when the extension is already enabled under the org row lock, nothing is
   * written (no audit) and `skipped` is set to true. "Enabled before" and
   * "enabled now" are decided under the lock, so a concurrent enable cannot race it. A caller that
   * records the extension in the same transaction (the catalog install, `put` joins its
   * transaction) reads `skipped` after `put` returns: no concurrent uninstall fits in between.
   */
  ifDisabled?: { skipped: boolean };
  /** Merged into the audit detail (a Platform operation's `via: "agent"`). */
  auditDetail?: Record<string, unknown>;
}

/**
 * The scope part of an org view: the extension's primary plugin and whether the org can switch it.
 * With several source items, a builtin one locks the extension on (scope `all`); an `all` one does
 * not (layering spec §4).
 */
function scopeFields(
  items: readonly ExtensionPluginItem[] | undefined,
  required: boolean,
  seen?: ReadonlySet<string>,
): Pick<OrgExtensionView, "catalogItem" | "switchable" | "canonicalItemId" | "sourceItemIds"> {
  const visible = (items ?? []).filter((item) => seen === undefined || seen.has(item.id));
  const primary = visible[0];
  const locked = required || items?.some(itemLocked) === true;
  const sources = sourceFields(visible);
  if (!primary) return { catalogItem: null, switchable: !locked, ...sources };
  return {
    catalogItem: { itemId: primary.id, scope: locked ? "all" : primary.scope },
    switchable: !locked,
    ...sources,
  };
}

/**
 * Org-level extension intent and the org's view of
 * each extension. OrgOverrides manages the org's copy of overridable deployment fields.
 * EffectiveConfigs validates the config used for org-bound calls. Each replica reads enablement
 * from PostgreSQL.
 */
@Injectable()
export class OrgExtensionConfigs {
  constructor(
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionHost) private readonly host: ExtensionHost,
    /** The org row lock (orgs/org-lock.ts): joins the transaction. */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    /** Install records (any desired state): the ones not loaded are listed unavailable (T14). */
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    /** `extension.org-disabled` after a disable commits (channel connections drop at once). */
    @Inject(KernelEvents) private readonly events: KernelEvents,
    /** The effective deployment config of each org (spec A §6): read for `needsConfig`. */
    @Inject(EffectiveConfigs) private readonly effective: EffectiveConfigs,
    /** Why an installed extension is not loaded (`status` / `reason` of the unavailable ones). */
    @Inject(ExtensionAvailability) private readonly availability: ExtensionAvailability,
    /** Owes the org's template connector ensure when an extension is switched on (ruling R27). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  /** The kernel-schema handle of the current transaction. */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** After a write committed: a disabled extension's channel connections drop at once. */
  private async afterPut(orgId: string, plugin: string, enabled: boolean): Promise<void> {
    if (!enabled) await this.events.emit("extension.org-disabled", { orgId, plugin });
  }

  /**
   * The state of every loaded extension the org sees, in load order (no row: `enabled` false),
   * then the installed extensions not loaded right now (disabled on the deployment and the like)
   * as `available: false`, sorted by name. The rows are read in a `requires_new` snapshot on a
   * second pool connection: never call it inside a transaction that holds a pool connection
   * (unlike {@link get}, it does not join one).
   */
  async list(orgId: string): Promise<OrgExtensionView[]> {
    const installed = (await this.installs.list()).map((r) => ({
      name: r.name,
      version: r.version,
    }));
    const views = await this.listSnapshot(orgId, installed);
    const why = await this.availability.unavailable(
      views.filter((v) => !v.available).map((v) => v.plugin),
    );
    for (const v of views) {
      const u = why.get(v.plugin);
      if (v.available || u === undefined || u.status === null) continue;
      v.status = u.status;
      v.reason = u.reason;
    }
    return this.withLayers(orgId, views);
  }

  /**
   * Fills `overrideState` and `needsConfig` (spec A §6: the effective config alone) for the views
   * of extensions with overridable fields (the others always run with the platform's config, which
   * loaded valid). Reads the org's copy rows once and the effective config of each such extension.
   */
  private async withLayers(orgId: string, views: OrgExtensionView[]): Promise<OrgExtensionView[]> {
    const layered = views.filter((v) => v.overrideState !== "none");
    if (layered.length === 0) return views;
    const copies = new Set(
      (
        await this.db
          .selectFrom("extension_org_overrides")
          .select("plugin")
          .where("org_id", "=", orgId)
          .where(
            "plugin",
            "in",
            layered.map((v) => v.plugin),
          )
          .execute()
      ).map((r) => r.plugin),
    );
    for (const v of layered) {
      v.overrideState = copies.has(v.plugin) ? "copy" : "following";
      v.needsConfig = !(await this.effective.get(orgId, v.plugin)).ok;
    }
    return views;
  }

  /**
   * `REPEATABLE READ` read-only: the enablement rows and the plugin items come from one snapshot.
   * It is `requires_new`: it always takes a second pool connection, so never call `list` inside a
   * transaction that holds one (a locked transaction waiting on the pool can starve it; `get`
   * joins the caller's transaction instead).
   */
  @Transactional({
    propagation: "requires_new",
    isolationLevel: "repeatable read",
    accessMode: "read only",
  })
  private async listSnapshot(
    orgId: string,
    installed: { name: string; version: string }[],
  ): Promise<OrgExtensionView[]> {
    const t = this.db;
    const enabled = new Set(
      (await enabledExtensionsQuery(t, orgId).execute()).map((row) => row.plugin),
    );
    const required = await requiredExtensions(t);
    const loaded = this.host.manifests();
    const items = await pluginItemsOf(t, [
      ...loaded.map((m) => m.name),
      ...installed.map((i) => i.name),
    ]);
    const itemIds = [
      ...new Set([...items.values()].flatMap((sources) => sources.map((source) => source.id))),
    ];
    const shown = await itemsSeenBy(t, orgId, itemIds, "offered");
    const usable = new Set(
      itemIds.length === 0
        ? []
        : (
            await t
              .selectFrom("catalog_items")
              .select("id")
              .where("id", "in", itemIds)
              .where(({ ref }) => orgUsable(t, orgId, ref("id")))
              .execute()
          ).map((item) => item.id),
    );
    const followsBundle = (name: string) => {
      const path = pluginPathItem(items.get(name), required.has(name));
      return path === null ? null : usable.has(path);
    };
    const seen = (name: string) => {
      if (required.has(name)) return true;
      const sources = items.get(name);
      return (
        sources === undefined ||
        (sources.some((source) => shown.has(source.id)) &&
          (enabled.has(name) || sources.every((source) => !source.disabled)))
      );
    };
    const views = loaded
      .filter((m) => seen(m.name))
      .map((m) =>
        this.view(
          m,
          enabled.has(m.name),
          required.has(m.name),
          items.get(m.name),
          followsBundle(m.name),
          shown,
        ),
      );
    const names = new Set(loaded.map((m) => m.name));
    const unavailable = installed
      .filter((i) => !names.has(i.name) && seen(i.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(
        (i): OrgExtensionView => ({
          plugin: i.name,
          version: i.version,
          enabled: enabled.has(i.name),
          configurable: false,
          permissions: [],
          available: false,
          // filled in by `list` from the replicas' reports
          status: "converging",
          reason: "loading",
          required: required.has(i.name),
          ...scopeFields(items.get(i.name), required.has(i.name), shown),
          pluginUsable: followsBundle(i.name),
          overrideState: "none",
          needsConfig: false,
        }),
      );
    return [...views, ...unavailable];
  }

  /**
   * How an `enabled` write of this extension in the org is handled, read before the write (the
   * Platform tool's precheck; {@link put} repeats every rule under the org row lock): `direct`, a
   * write of the extension's own switch (a required bootstrap plugin keeps `extension.required`;
   * the bundle keeps its intent either way, extension switch spec 2026-12-02 §3.1), `locked` (a live
   * item is builtin and the write switches off: `plugin.scope_locked`), or `not_installed` (switching
   * on an extension whose plugin is off in the org: `extension.plugin_not_installed`).
   */
  async switchPlan(
    orgId: string,
    plugin: string,
    enabled: boolean,
  ): Promise<{ kind: "direct" } | { kind: "locked" } | { kind: "not_installed"; itemId: string }> {
    const t = this.db;
    const required = (await requiredExtensions(t)).has(plugin);
    if (required) return { kind: "direct" };
    const items = (await pluginItemsOf(t, [plugin])).get(plugin);
    if (!items) return { kind: "direct" };
    if (!enabled && items.some(itemLocked)) return { kind: "locked" };
    const itemId = pluginPathItem(items, required);
    if (!enabled || itemId === null) return { kind: "direct" };
    return (await pluginUsable(t, orgId, itemId))
      ? { kind: "direct" }
      : { kind: "not_installed", itemId };
  }

  /**
   * Writes enablement. The actor's role is re-read under the org row lock (needs
   * `org.extensions.manage`).
   * - Extension not loaded -> `extension.not_found`; `enabled: false` for a required bootstrap
   *   plugin -> `extension.required` (it stays enabled in every org).
   * - Switches the extension only, never its plugin (extension switch spec 2026-12-02 §3.1): with a
   *   plugin path ({@link pluginPathItem}) switching on needs the plugin usable in the org
   *   (`extension.plugin_not_installed`; the install itself passes `viaItem`), and switching off an
   *   extension that is off already while its plugin is not installed writes nothing.
   * - Enabling never checks a config: an extension whose effective config is not valid for the org
   *   is enabled and reported `needsConfig` (spec A §6: it gets no org-bound call until then).
   */
  async put(
    orgId: string,
    plugin: string,
    input: OrgExtensionInput,
    /** null: the kernel itself (the plugin scope sync installing a plugin), no role check. */
    actorAccountId: string | null,
    actorTokenId?: string,
    opts: OrgExtensionPutOptions = {},
  ): Promise<OrgExtensionView> {
    const manifest = this.manifest(plugin);
    const view = await this.write(
      orgId,
      plugin,
      manifest,
      input,
      actorAccountId,
      actorTokenId,
      opts,
    );
    return (await this.withLayers(orgId, [view]))[0] as OrgExtensionView;
  }

  @Transactional()
  private async write(
    orgId: string,
    plugin: string,
    manifest: ExtensionManifest,
    input: OrgExtensionInput,
    actorAccountId: string | null,
    actorTokenId: string | undefined,
    opts: OrgExtensionPutOptions,
  ): Promise<OrgExtensionView> {
    const t = this.db;
    await this.orgLock.lockFor(orgId, actorAccountId, "org.extensions.manage");
    if (opts.viaItem === undefined) await this.installLock.shared(plugin);
    const row = await extensionSwitch(t, orgId, plugin).executeTakeFirst();
    const required = (await requiredExtensions(t)).has(plugin);
    // Required and builtin extensions have no org switch. Grant coverage still governs access.
    const locked = required || (await alwaysOnExtensions(t)).has(plugin);
    const item = (await pluginItemsOf(t, [plugin])).get(plugin);
    // The answer's source fields follow the org's view, as the list's do
    const seen =
      item === undefined
        ? undefined
        : await itemsSeenBy(
            t,
            orgId,
            item.map((i) => i.id),
            "offered",
          );
    const before = await isExtensionEnabled(t, orgId, plugin);
    if (required && input.enabled === false) throw requiredError(plugin);
    if (locked && input.enabled === false) throw scopeLockedError();
    const pathItem = pluginPathItem(item, required);
    const bundleUsable = pathItem === null ? null : await pluginUsable(t, orgId, pathItem);
    const snapshot = () => this.view(manifest, before, required, item, bundleUsable, seen);
    if (opts.viaItem !== undefined) {
      // A bundle applies effects. The org's extension choice belongs to its own switch.
      if (locked || pathItem !== opts.viaItem || row?.enabled === false) {
        if (opts.ifDisabled) opts.ifDisabled.skipped = true;
        return snapshot();
      }
      await this.assertSwitchRules(t, orgId, manifest, input, before, locked, opts);
      await oweTemplateConnectors(this.outbox, t, orgId);
      return snapshot();
    }
    if (input.enabled === true && !before && (item ?? []).some((source) => source.disabled)) {
      throw pluginItemDisabled([plugin]);
    }
    if (!locked && pathItem !== null && !before && bundleUsable === false) {
      if (input.enabled === true) throw await pluginNotInstalledError(t, plugin, pathItem);
      return snapshot();
    }
    if (input.enabled === undefined || locked) return snapshot();
    await this.assertSwitchRules(t, orgId, manifest, input, before, locked, opts);
    await writeComponentSwitch(
      t,
      { kind: "extension", id: plugin },
      orgId,
      input.enabled,
      actorAccountId,
    );
    const enabled = await isExtensionEnabled(t, orgId, plugin);
    if (!enabled) {
      await revokeSiteGrantsOfExtension(t, { orgId, extensionName: plugin });
      // a model provider switched off: requests for its models need the extension first now
      if (before)
        await cancelEnableRequestsOfProvider(t, this.hints, orgId, plugin, actorAccountId);
      // its host services on the org's machines stop (local agents spec, call 5)
      await oweHostServicesStop(
        t,
        this.outbox,
        { orgId, extension: plugin },
        "an extension switched off in an org",
      );
    }
    // Switched on: it may provide the connector kind of a template whose plugin is installed in
    // the org without its connector; a worker creates the connectors it never had, once the
    // extension is loaded there (ruling R27)
    if (enabled && !before) {
      await oweTemplateConnectors(this.outbox, t, orgId);
      // the org's pending enable requests for this extension are settled with the write
      await settleEnableRequests(
        t,
        this.hints,
        orgId,
        { kind: "extension", id: plugin },
        actorAccountId,
        {
          ...(actorTokenId !== undefined && { actorTokenId }),
        },
      );
    }
    await audit(t, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.plugin_config.updated",
      target: plugin,
      detail: {
        enabled,
        ...(opts.viaItem !== undefined && { catalogItemId: opts.viaItem }),
        ...opts.auditDetail,
      },
    });
    // switched on: the full-access disclosure in the org and the deployment audit (plan task 1.4c)
    if (enabled && !before) {
      await auditFullAccessEnabled(t, {
        orgId,
        plugin,
        via: "org",
        actorAccountId,
        ...(actorTokenId !== undefined && { actorTokenId }),
      });
    }
    // the org's extension switch moved: its members' pickers refetch
    if (enabled !== before) publishCapabilities(this.hints, [orgId]);
    const view = this.view(manifest, enabled, required, item, bundleUsable, seen);
    // Only once the root transaction committed (an outer caller's too): a rolled-back write
    // disconnects nothing
    afterCommit(async () => {
      await this.afterPut(orgId, plugin, view.enabled);
    });
    return view;
  }

  /**
   * The rules of a write that switches: newly enabling an extension from the platform catalog
   * re-checks the item policy and grants (C22; one already enabled is unaffected), enabling needs
   * the dependencies enabled, disabling (without `force`) no enabled dependents.
   */
  private async assertSwitchRules(
    t: KernelSchemaDb,
    orgId: string,
    manifest: ExtensionManifest,
    input: OrgExtensionInput,
    enabledBefore: boolean,
    alwaysOn: boolean,
    opts: OrgExtensionPutOptions,
  ): Promise<void> {
    const plugin = manifest.name;
    if (input.enabled === true && !enabledBefore && !alwaysOn) {
      // Deployment disable prevents every new enable (ruling M-5).
      const killed = await disabledPluginItems(t, [plugin]);
      if (killed.length > 0) throw pluginItemDisabled(killed);
      // Bundle installs use that source's policy. Direct enables enforce every source's policy.
      if (opts.viaItem !== undefined) {
        await assertItemInstallable(t, orgId, opts.viaItem, opts.approvedBy ?? opts.viaItem);
      } else await assertPluginSourcesInstallable(t, orgId, plugin);
    }
    if (input.enabled === true) await this.assertDependenciesEnabled(t, orgId, manifest);
    else if (input.enabled === false && !input.force) {
      await this.assertNoEnabledDependents(t, orgId, manifest);
    }
  }

  /**
   * The extension's committed intent in the org; absent when it is off and has no explicit switch.
   * Inside a caller's transaction it reads in that transaction (it sees the caller's uncommitted
   * writes). The extension's config for the org is its effective config ({@link EffectiveConfigs}).
   */
  async get(orgId: string, plugin: string): Promise<{ enabled: boolean } | undefined> {
    this.manifest(plugin);
    const t = this.db;
    const enabled = await isExtensionEnabled(t, orgId, plugin);
    if (enabled) return { enabled };
    const row = await extensionSwitch(t, orgId, plugin).executeTakeFirst();
    return row === undefined ? undefined : { enabled };
  }

  /**
   * 该组织里已启用、且所 requires 的按组织启用的能力只剩这个插件提供的插件（停用它会让它们失去依赖）。
   * 在调用方事务里读（应用卸载 / 回滚前判断是否保留；`mandatory`: the caller holds the org row lock).
   */
  @Transactional({ propagation: "mandatory" })
  async enabledDependents(orgId: string, plugin: string): Promise<string[]> {
    const t = this.db;
    const manifest = this.host.manifests().find((m) => m.name === plugin);
    if (!manifest) return [];
    const provided = manifest.provides.filter((r) => this.isOrgScoped(r));
    if (provided.length === 0) return [];
    const enabled = await this.enabledSet(t, orgId);
    if (!enabled.has(plugin)) return [];
    const out = new Set<string>();
    for (const ref of provided) {
      if (this.enabledProviders(enabled, ref, plugin).length > 0) continue;
      for (const m of this.host.manifests()) {
        if (m.name === plugin || !enabled.has(m.name)) continue;
        if ((m.requires ?? []).includes(ref as never)) out.add(m.name);
      }
    }
    return [...out].sort();
  }

  /**
   * Stops the extension during bundle rollback or uninstall under the caller's org lock and
   * authorization. It keeps configuration, skips dependent checks and audits the reason.
   * The caller invokes {@link afterDisable} after commit.
   */
  @Transactional({ propagation: "mandatory" })
  async disableIn(
    orgId: string,
    plugin: string,
    actorAccountId: string | null,
    reason: string,
  ): Promise<boolean> {
    const t = this.db;
    if (await isExtensionEnabled(t, orgId, plugin)) return false;
    const row = await extensionSwitch(t, orgId, plugin).executeTakeFirst();
    if (row?.enabled === false) return false;
    await revokeSiteGrantsOfExtension(t, { orgId, extensionName: plugin });
    await oweHostServicesStop(
      t,
      this.outbox,
      { orgId, extension: plugin },
      "an extension switched off in an org",
    );
    await audit(t, {
      actorAccountId,
      orgId,
      action: "org.plugin_config.updated",
      target: plugin,
      detail: { enabled: false, reason },
    });
    publishCapabilities(this.hints, [orgId]);
    return true;
  }

  /** {@link disableIn} 的事务提交之后：通知停用（断开该插件的渠道连接等）。 */
  async afterDisable(orgId: string, plugin: string): Promise<void> {
    await this.afterPut(orgId, plugin, false);
  }

  /** 该组织已启用的插件名（只含当前已加载的插件；待批准的不算；必需的引导插件始终算启用）。 */
  private async enabledSet(t: KernelSchemaDb, orgId: string): Promise<Set<string>> {
    const rows = await enabledExtensionsQuery(t, orgId).execute();
    const loaded = new Set(this.host.manifests().map((m) => m.name));
    return new Set(rows.map((r) => r.plugin).filter((n) => loaded.has(n)));
  }

  /** 引用是否为按组织启用的能力。 */
  private isOrgScoped(ref: string): boolean {
    return EXTENSION_POINTS[parseExtensionPoint(ref).name]?.orgScoped === true;
  }

  /** 该组织内（已启用、已加载、非 `except`）提供完整引用（含主版本）的插件。 */
  private enabledProviders(enabled: ReadonlySet<string>, ref: string, except: string): string[] {
    return this.host
      .manifests()
      .filter((m) => m.name !== except && enabled.has(m.name) && m.provides.includes(ref as never))
      .map((m) => m.name);
  }

  /** 启用前：A `requires` 的每个 orgScoped 能力（按主版本），该组织须至少有一个已启用的提供方。 */
  private async assertDependenciesEnabled(
    t: KernelSchemaDb,
    orgId: string,
    manifest: ExtensionManifest,
  ): Promise<void> {
    const needed = (manifest.requires ?? []).filter((r) => this.isOrgScoped(r));
    if (needed.length === 0) return;
    const enabled = await this.enabledSet(t, orgId);
    const missing = needed.filter(
      (r) => this.enabledProviders(enabled, r, manifest.name).length === 0,
    );
    if (missing.length > 0) {
      throw new ApiError(
        "extension.dependency_missing",
        `Extension ${manifest.name} requires extension points with no enabled provider in this organization: ${missing.join(", ")}`,
        missing.map((extensionPoint) => ({ extensionPoint })),
      );
    }
  }

  /** 停用前：若停用后某个已启用的插件所 requires 的 orgScoped 能力（按主版本）再无已启用的提供方，拒绝。 */
  private async assertNoEnabledDependents(
    t: KernelSchemaDb,
    orgId: string,
    manifest: ExtensionManifest,
  ): Promise<void> {
    const provided = manifest.provides.filter((r) => this.isOrgScoped(r));
    if (provided.length === 0) return;
    const enabled = await this.enabledSet(t, orgId);
    if (!enabled.has(manifest.name)) return;
    const dependents = new Map<string, { plugin: string; extensionPoint: string }>();
    for (const ref of provided) {
      if (this.enabledProviders(enabled, ref, manifest.name).length > 0) continue;
      for (const m of this.host.manifests()) {
        if (m.name === manifest.name || !enabled.has(m.name)) continue;
        if ((m.requires ?? []).includes(ref as never)) {
          dependents.set(`${m.name}\0${ref}`, { plugin: m.name, extensionPoint: ref });
        }
      }
    }
    if (dependents.size > 0) {
      const list = [...dependents.values()];
      throw new ApiError(
        "extension.has_dependents",
        `Extension ${manifest.name} is required by enabled extensions in this organization: ${[...new Set(list.map((d) => d.plugin))].join(", ")} (pass force to disable anyway)`,
        list,
      );
    }
  }

  private manifest(plugin: string): ExtensionManifest {
    const m = this.host.manifests().find((x) => x.name === plugin);
    if (!m) throw new ApiError("extension.not_found", `Extension ${plugin} is not installed`);
    return m;
  }

  private permissionsOf(plugin: string): PermissionSet {
    const set = this.host.permissionSet(plugin);
    if (!set) throw new ApiError("extension.not_found", `Extension ${plugin} is not installed`);
    return set;
  }

  private view(
    m: ExtensionManifest,
    enabled: boolean,
    required: boolean,
    items: readonly ExtensionPluginItem[] | undefined,
    bundleUsable: boolean | null,
    seen?: ReadonlySet<string>,
  ): OrgExtensionView {
    const configurable = [...fieldLevels(m.config?.deployment).values()].includes("override");
    return {
      plugin: m.name,
      version: m.version,
      enabled,
      configurable,
      permissions: permissionGroups(this.permissionsOf(m.name)),
      ...(enabled && { toolDefaults: this.host.toolDefaultPolicies(m.name) }),
      available: true,
      status: "enabled",
      required,
      ...scopeFields(items, required, seen),
      pluginUsable: bundleUsable,
      // filled in by `withLayers` (the copy rows and the effective config)
      overrideState: configurable ? "following" : "none",
      needsConfig: false,
    };
  }
}

/**
 * Whether the org may see `plugin` (a required bootstrap plugin always; else under its catalog
 * items' visibility).
 * `db` may be a transaction.
 */
export async function extensionVisibleTo(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string,
): Promise<boolean> {
  if ((await requiredExtensions(db)).has(plugin)) return true;
  const items = (await pluginItemsOf(db, [plugin])).get(plugin);
  if (!items) return true;
  const visible = await itemsSeenBy(
    db,
    orgId,
    items.map((item) => item.id),
    "offered",
  );
  return visible.size > 0;
}

const scopeLockedError = () =>
  new ApiError(
    "plugin.scope_locked",
    "This plugin is built in: it is on for every organization and cannot be switched off here",
  );

/**
 * `extension.plugin_not_installed`: switching on an extension whose plugin is off in the
 * org. Names the plugin (details `[{ itemId, plugin }]`). `db` may be a transaction.
 */
export async function pluginNotInstalledError(
  db: KernelSchemaDb,
  extension: string,
  itemId: string,
): Promise<ApiError> {
  const item = await db
    .selectFrom("catalog_items")
    .select("name")
    .where("id", "=", itemId)
    .executeTakeFirst();
  const name = item?.name ?? extension;
  return new ApiError(
    "extension.plugin_not_installed",
    `Extension ${extension} comes with the plugin ${name}, which is off in this organization. Turn on ${name} on the Plugins page first`,
    [{ itemId, plugin: name }],
  );
}

const requiredError = (plugin: string) =>
  new ApiError(
    "extension.required",
    `Extension ${plugin} is required by this deployment (a bootstrap plugin): it is enabled in every organization and cannot be disabled`,
  );
