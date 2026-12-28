import type { ExtensionManifest, PluginManifest } from "@capybara-hq/plugin-sdk";
import { revertTemplateVersionIn, softDeleteTemplateIn } from "../../agents/templates.js";
import { syncPluginAutomations } from "../../automations/plugin-lifecycle.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { assertNotPlatformDefault } from "../../themes/theme-usage.js";
import { lockOrgForActions, requiredActions } from "../catalog-content.js";
import type { DefinitionRefs } from "../component-state.js";
import { lockConnectorRows } from "../plugin-connectors.js";
import { pluginEffectsWanted, ScopeStillWanted, wantedByScope } from "../scope-state.js";
import { installNotFound, orderByRequires, uninstallPreviewHash } from "./helpers.js";
import type { PluginInstallHost } from "./host.js";
import {
  ALL_ACTIONS,
  type Component,
  type ComponentKind,
  type InstallActorOpts,
  type UninstallCtx,
  type UninstallReport,
  UUID_RE,
} from "./types.js";

type UninstallComponentRow = {
  kind: ComponentKind;
  ref: string;
  created: boolean;
  skill_version: number | null;
};

/** Removes one component (one already gone is no error); returns whether anything changed. */
export async function removeComponentIn(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  c: Component,
  reason: string,
): Promise<boolean> {
  if (c.kind === "extension") {
    return host.orgConfigs.disableIn(orgId, c.ref, actor, reason);
  }
  const t = host.db;
  if (c.kind === "connector") {
    const live = await t
      .selectFrom("connectors")
      .select("id")
      .where("id", "=", c.ref)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!live) return false;
    await host.connectors.removeIn(orgId, c.ref, actor, undefined, reason);
    return true;
  }
  if (c.kind === "plugin") return false;
  if (c.kind === "agent_template") {
    if (c.created) return softDeleteTemplateIn(t, orgId, c.ref);
    if (c.skillVersion !== null) {
      return revertTemplateVersionIn(t, orgId, c.ref, c.skillVersion);
    }
    return false;
  }
  if (c.created) return host.skills.softDeleteIn(orgId, c.ref, actor, reason);
  if (c.skillVersion !== null) {
    return host.skills.revertVersionIn(orgId, c.ref, c.skillVersion, actor, reason);
  }
  return false;
}

export async function uninstallPluginFlow(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  installId: string,
  opts: InstallActorOpts & { via?: "scope" } = {},
  sw?: { expectHash?: string },
): Promise<UninstallReport> {
  if (!UUID_RE.test(installId)) throw installNotFound();
  return host.writeUninstall(orgId, actor, installId, opts, sw);
}

/**
 * The uninstall's one transaction; the extensions it disabled are notified once it commits. A
 * scope sync uninstall (`via: "scope"`) re-checks under the org row lock that the item is still
 * not wanted in the org and that no other live install depends on it ({@link ScopeStillWanted},
 * nothing written). Connectors recorded on the install are kept but switched off with the plugin
 * (spec §5 rule 8), whichever uninstall path leads here.
 */
export async function writeUninstallFlow(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  installId: string,
  opts: InstallActorOpts & { via?: "scope" },
  sw?: { expectHash?: string },
): Promise<UninstallReport> {
  const { via, ...actorOpts } = opts;
  const report: UninstallReport = { removed: [], kept: [] };
  let itemId: string | undefined;
  if (via === "scope") {
    // A person's switch-on (or a scope change) committed after the sync's decision wins
    await host.orgLock.lock(orgId);
    const row = await host.db
      .selectFrom("plugin_installs")
      .select("item_id")
      .where("id", "=", installId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (row !== undefined && (await pluginEffectsWanted(host.db, orgId, row.item_id))) {
      throw new ScopeStillWanted(orgId, row.item_id);
    }
  }
  if (sw !== undefined) {
    // Switching off: the org lock first, then the preview is re-checked and the switch row is
    // written in this same transaction
    await host.orgLock.lock(orgId);
    const row = await host.db
      .selectFrom("plugin_installs")
      .select("item_id")
      .where("id", "=", installId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    itemId = row?.item_id;
    // The item row FOR SHARE, as a switch without an uninstall takes it: an owner's delete or
    // transfer (FOR UPDATE) decides on who uses it
    if (itemId !== undefined) {
      await host.db
        .selectFrom("catalog_items")
        .select("id")
        .where("id", "=", itemId)
        .forShare()
        .executeTakeFirst();
    }
    if (sw.expectHash !== undefined && row !== undefined) {
      const now = uninstallPreviewHash(await host.previewUninstall(orgId, installId));
      if (now !== sw.expectHash) {
        throw new ApiError(
          "plugin.switch_stale",
          "The uninstall preview changed; review it and confirm again",
        );
      }
    }
  }
  // An org's own uninstall never takes the platform default theme away from it (themes spec §7;
  // a scope sync uninstall follows a scope change or disable that was guarded already)
  if (via !== "scope") await host.assertKeepsPlatformDefault(orgId, installId);
  // Reconciliation below must see the new intent when it considers the remaining roots.
  if (itemId !== undefined) {
    await host.scopeWriter.setOrgSwitch({ kind: "plugin", id: itemId }, orgId, false, actor);
  }
  const outcome = await host.uninstallIn(orgId, actor, installId, {
    report,
    removing: new Set(),
    authorize: true,
    opts: actorOpts,
    ...(via !== undefined && { via }),
  });
  if (outcome === "missing") throw installNotFound();
  if (outcome === "kept") {
    report.kept.push({ kind: "plugin", ref: installId, reason: "used_by_other_install" });
  }
  afterCommit(async () => {
    for (const r of report.removed) {
      if (r.kind === "extension") await host.orgConfigs.afterDisable(orgId, r.ref);
    }
  });
  return report;
}

/**
 * 409 `theme.platform_default` when uninstalling `installId` would switch the platform default
 * theme off in the org (one of the plugin's `follow` themes on there through it, themes spec §7),
 * in the caller's transaction before anything is written. A missing install passes (the
 * uninstall reports it).
 */
export async function assertKeepsPlatformDefaultFlow(
  host: PluginInstallHost,
  orgId: string,
  installId: string,
): Promise<void> {
  const found = await host.db
    .selectFrom("plugin_installs")
    .select("id")
    .where("id", "=", installId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!found) return;
  const p = await host.previewUninstall(orgId, installId);
  await assertNotPlatformDefault(
    host.db,
    (p.themes ?? []).map((t) => t.id),
    () => "narrower",
  );
}

/**
 * The oldest other live install (not in `removing`) that has component `kind` / `ref`, or
 * undefined.
 */
export async function findHeirIn(
  host: PluginInstallHost,
  orgId: string,
  removing: Set<string>,
  kind: ComponentKind,
  ref: string,
): Promise<string | undefined> {
  let q = host.db
    .selectFrom("plugin_install_components as c")
    .innerJoin("plugin_installs as a", "a.id", "c.install_id")
    .select("a.id")
    .where("a.org_id", "=", orgId)
    .where("a.version", "is not", null)
    .where("c.kind", "=", kind)
    .where("c.ref", "=", ref);
  if (removing.size > 0) q = q.where("a.id", "not in", [...removing]);
  const row = await q.orderBy("a.installed_at").orderBy("a.id").executeTakeFirst();
  return row?.id;
}

/** Passes ownership of a component to `heir` (its component row becomes created=true). */
export async function handOverIn(
  host: PluginInstallHost,
  heir: string,
  kind: ComponentKind,
  ref: string,
): Promise<void> {
  await host.db
    .updateTable("plugin_install_components")
    .set({ created: true })
    .where("install_id", "=", heir)
    .where("kind", "=", kind)
    .where("ref", "=", ref)
    .execute();
}

function componentUninstallRank(
  c: { kind: ComponentKind; ref: string; created: boolean },
  extensionOrder: string[],
): number {
  if (c.kind === "skill" || c.kind === "agent_template") return 0;
  if (c.kind === "connector") return 1;
  if (c.kind === "extension") return 2 + extensionOrder.indexOf(c.ref);
  return 1000 + (c.created ? 0 : 1);
}

/** The order extensions are uninstalled in: the reverse of the install (requires) order; extensions not loaded on this replica last. */
export function orderUninstallExtensions(host: PluginInstallHost, refs: string[]): string[] {
  const loaded = new Map(host.registry.manifests().map((m) => [m.name, m]));
  const known = refs.filter((r) => loaded.has(r)).map((r) => loaded.get(r) as ExtensionManifest);
  return [...orderByRequires(known).reverse(), ...refs.filter((r) => !loaded.has(r))];
}

async function authorizeUninstall(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  installId: string,
): Promise<void> {
  const target = await host.db
    .selectFrom("plugin_installs as a")
    .innerJoin("catalog_item_versions as v", (j) =>
      j.onRef("v.item_id", "=", "a.item_id").onRef("v.version", "=", "a.version"),
    )
    .select("v.manifest")
    .where("a.id", "=", installId)
    .where("a.org_id", "=", orgId)
    .executeTakeFirst();
  await lockOrgForActions(
    host.orgLock,
    orgId,
    actor,
    target ? requiredActions(target.manifest as PluginManifest) : ALL_ACTIONS,
  );
}

async function loadSortedUninstallComponents(
  host: PluginInstallHost,
  installId: string,
  row: { item_id: string; version: string | null },
): Promise<UninstallComponentRow[]> {
  const t = host.db;
  const comps: UninstallComponentRow[] = await t
    .selectFrom("plugin_install_components")
    .select(["kind", "ref", "created", "skill_version"])
    .where("install_id", "=", installId)
    .orderBy("kind")
    .orderBy("ref")
    .execute();
  if (row.version !== null) {
    const version = await t
      .selectFrom("catalog_item_versions")
      .select("manifest")
      .where("item_id", "=", row.item_id)
      .where("version", "=", row.version)
      .executeTakeFirst();
    const manifest = version?.manifest as PluginManifest | undefined;
    if (manifest?.extension && !comps.some((component) => component.kind === "extension")) {
      comps.push({ kind: "extension", ref: manifest.name, created: true, skill_version: null });
    }
  }
  // Skills and agent templates -> connectors -> extensions (in reverse requires order: dependents
  // before providers) -> dependency installs (created ones first)
  const extensionOrder = host.uninstallExtensionOrder(
    comps.filter((c) => c.kind === "extension").map((c) => c.ref),
  );
  comps.sort(
    (a, b) => componentUninstallRank(a, extensionOrder) - componentUninstallRank(b, extensionOrder),
  );
  return comps;
}

async function recheckPluginComponent(
  t: KernelSchemaDb,
  orgId: string,
  installId: string,
  ref: string,
): Promise<{ created: boolean } | undefined> {
  // Re-read: an earlier dependency uninstall may have handed it over, or removed it
  const now = await t
    .selectFrom("plugin_install_components")
    .select("created")
    .where("install_id", "=", installId)
    .where("kind", "=", "plugin")
    .where("ref", "=", ref)
    .executeTakeFirst();
  const live = await t
    .selectFrom("plugin_installs")
    .select("id")
    .where("id", "=", ref)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!now || !live) return undefined;
  return { created: now.created };
}

interface ProcessComponentParams {
  orgId: string;
  actor: string | null;
  installId: string;
  itemId: string;
  rollbackMode: boolean;
  connectorRollback: boolean;
  ctx: UninstallCtx;
  agentRefs: DefinitionRefs;
  addRemoved: (x: UninstallReport["removed"][number]) => void;
  addKept: (x: UninstallReport["kept"][number]) => void;
}

async function processUninstallComponent(
  host: PluginInstallHost,
  c: UninstallComponentRow,
  p: ProcessComponentParams,
): Promise<void> {
  const keep = (reason: UninstallReport["kept"][number]["reason"]) =>
    p.addKept({ kind: c.kind, ref: c.ref, reason });
  let created = c.created;
  if (c.kind === "plugin") {
    const current = await recheckPluginComponent(host.db, p.orgId, p.installId, c.ref);
    if (!current) return;
    created = current.created;
  }
  const comp: Component = { kind: c.kind, ref: c.ref, created, skillVersion: c.skill_version };
  // A connector of a switch-off is kept with its endpoint and credentials but switched off
  // with the plugin (spec §5 rule 8), whether this install created it or took it back from an
  // earlier switch-off; switching the plugin back on re-enables it. A rollback keeps removing
  // what the install created (below).
  if (c.kind === "connector" && !p.connectorRollback) {
    await host.connectors.disableWithPluginIn(p.orgId, c.ref, p.itemId);
    keep("disabled_with_plugin");
    return;
  }
  // Skills and agent templates of earlier installs (org copies, now linked to the platform
  // components, phase 2) stay: the plugin's components go off in the org with the install
  if ((c.kind === "skill" || c.kind === "agent_template") && !p.rollbackMode) return;
  if (!created) {
    // Rollback cleanup: a version this install added to an existing skill is reverted; other
    // pre-existing components are kept
    if (
      p.rollbackMode &&
      (c.kind === "skill" || c.kind === "agent_template") &&
      c.skill_version !== null &&
      (await host.removeComponent(p.orgId, p.actor, comp, "plugin_install_cleanup"))
    ) {
      p.addRemoved({ kind: c.kind, ref: c.ref });
      return;
    }
    keep("pre_existing");
    return;
  }
  if (c.kind === "plugin") {
    const outcome = await host.uninstallIn(p.orgId, p.actor, c.ref, {
      ...p.ctx,
      from: p.installId,
    });
    if (outcome === "removed") p.addRemoved({ kind: "plugin", ref: c.ref });
    else if (outcome === "kept") keep("used_by_other_install");
    else if (outcome === "wanted_by_scope") keep("wanted_by_scope");
    return;
  }
  // A scope sync uninstall is a switch-off too: its connectors are disabled above with the
  // plugin, like an org admin's switch-off.
  const reason = p.rollbackMode ? "plugin_install_cleanup" : (p.ctx.reason ?? "plugin_uninstall");
  const outcome = await host.decideRemovalIn(
    p.orgId,
    p.actor,
    comp,
    p.ctx.removing,
    p.agentRefs,
    reason,
  );
  if (outcome === "removed") p.addRemoved({ kind: c.kind, ref: c.ref });
  else if (outcome !== "gone") keep(outcome);
}

/**
 * Uninstalls one install in the caller's transaction; dependency installs it created recurse.
 * Its own components' outcomes go into `ctx.report` (and its audit); the outcome of the install
 * itself is returned for the caller to report.
 */
export async function uninstallInFlow(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  installId: string,
  ctx: UninstallCtx,
): Promise<"missing" | "kept" | "removed" | "wanted_by_scope"> {
  const t = host.db;
  const { removing } = ctx;
  if (removing.has(installId)) return "removed";
  // This install's own slice of the report (its audit), also appended to the shared report
  const mine: UninstallReport = { removed: [], kept: [] };
  const addRemoved = (x: UninstallReport["removed"][number]) => {
    mine.removed.push(x);
    ctx.report.removed.push(x);
  };
  const addKept = (x: UninstallReport["kept"][number]) => {
    mine.kept.push(x);
    ctx.report.kept.push(x);
  };
  if (ctx.authorize) {
    await authorizeUninstall(host, orgId, actor, installId);
  }
  const row = await t
    .selectFrom("plugin_installs as a")
    .innerJoin("catalog_items as i", "i.id", "a.item_id")
    .select(["a.id", "a.item_id", "a.version", "a.status", "i.name"])
    .where("a.id", "=", installId)
    .where("a.org_id", "=", orgId)
    .forUpdate("a")
    .executeTakeFirst();
  if (!row) return "missing";
  // A dependency its own scope still wants on in the org stays as a standalone install (the
  // dependent's component row goes with the dependent's install row)
  if (ctx.from !== undefined && (await wantedByScope(t, orgId, row.item_id))) {
    return "wanted_by_scope";
  }
  // Another install outside this uninstall depends on it: kept (a dependency uninstall hands
  // ownership over)
  const user = await host.heir(orgId, new Set([...removing, installId]), "plugin", installId);
  if (user !== undefined) {
    if (ctx.from !== undefined) await host.handOver(user, "plugin", installId);
    return "kept";
  }
  removing.add(installId);
  const rollbackMode = row.version === null;
  // A dependency install removed by a failed install's rollback removes what it created, like
  // the rolled-back install itself: it is a rollback, not a switch-off
  const connectorRollback = rollbackMode || ctx.reason === "plugin_install_rollback";
  const comps = await loadSortedUninstallComponents(host, installId, row);
  // The connectors this uninstall switches off, locked in id order before the first is written:
  // a re-import of the deleted plugin relinks the same rows (issue #1428)
  await lockConnectorRows(t, {
    ids: comps.filter((c) => c.kind === "connector").map((c) => c.ref),
  });
  const agentRefs = await host.agentRefs(orgId);
  const params: ProcessComponentParams = {
    orgId,
    actor,
    installId,
    itemId: row.item_id,
    rollbackMode,
    connectorRollback,
    ctx,
    agentRefs,
    addRemoved,
    addKept,
  };
  for (const c of comps) {
    await processUninstallComponent(host, c, params);
  }
  await t
    .deleteFrom("plugin_installs")
    .where("id", "=", installId)
    .where("org_id", "=", orgId)
    .execute();
  // its members' automations pause, kept for a reinstall (spec §4.5)
  await syncPluginAutomations(t, host.outbox, { orgId, forceOffItem: row.item_id });
  await audit(t, {
    actorAccountId: actor,
    ...(ctx.opts.actorTokenId !== undefined && { actorTokenId: ctx.opts.actorTokenId }),
    orgId,
    action: "plugin.org_uninstalled",
    target: installId,
    detail: {
      itemId: row.item_id,
      name: row.name,
      version: row.version,
      status: row.status,
      removed: mine.removed,
      kept: mine.kept,
      ...(ctx.from !== undefined && { dependencyOf: ctx.from }),
      ...(ctx.via !== undefined && { via: ctx.via }),
      ...ctx.opts.auditDetail,
    },
  });
  return "removed";
}

/**
 * The uninstall rules for one component an install created, in the caller's transaction.
 */
export async function decideRemovalFlow(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  c: Component,
  removing: Set<string>,
  agentRefs: DefinitionRefs,
  reason: string,
): Promise<"removed" | "gone" | UninstallReport["kept"][number]["reason"]> {
  if (c.kind === "skill" && agentRefs.skills.has(c.ref)) return "used_by_agents";
  if (c.kind === "agent_template" && agentRefs.templates.has(c.ref)) return "used_by_agents";
  if (c.kind === "connector" && agentRefs.connectors.has(c.ref)) return "used_by_agents";
  if (c.kind !== "connector") {
    const heir = await host.heir(orgId, removing, c.kind, c.ref);
    if (heir !== undefined) {
      await host.handOver(heir, c.kind, c.ref);
      return "used_by_other_install";
    }
  }
  if (c.kind === "extension") {
    const kinds = host.connectorKindsOf(c.ref);
    if (kinds.length > 0) {
      const used = await host.db
        .selectFrom("connectors")
        .select("id")
        .where("org_id", "=", orgId)
        .where("deleted_at", "is", null)
        .where("connector", "in", kinds)
        .executeTakeFirst();
      if (used) return "used_by_connectors";
    }
    if ((await host.orgConfigs.enabledDependents(orgId, c.ref)).length > 0) {
      return "used_by_plugins";
    }
  }
  return (await host.removeComponent(orgId, actor, c, reason)) ? "removed" : "gone";
}
