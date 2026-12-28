import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { enabledExtensionsQuery, requiredExtensions } from "../../extensions/enabled.js";
import {
  type ExtensionPluginItem,
  pluginItemsOf,
  pluginPathItem,
} from "../../extensions/plugin-items.js";
import {
  type ComponentKind,
  type ComponentRow,
  componentLocked,
  componentOffered,
  componentOn,
  componentPluginOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  switchOf,
} from "../component-state.js";
import { decodeModelId, type EnableTarget, targetKey } from "../enable-targets.js";
import { orgPluginDirectIntent, orgSees, orgUsable } from "../org-intent.js";
import { requestable } from "../scope.js";
import {
  alreadyOn,
  blocked,
  type EnableLive,
  type EnableResolution,
  extensionNotFound,
  type ModelListing,
  modelNotFound,
  pluginNotFound,
  refuse,
  UUID_RE,
} from "./types.js";

interface PluginItemRow {
  id: string;
  scope: "all" | "optional" | "named";
  builtin: boolean;
  disabled: boolean;
  shown_to_others: boolean;
  owner_org_id: string | null;
  shareable: boolean;
  namedItemId: string | null;
  usable: boolean | null;
}

function resolveOnePlugin(
  id: string,
  item: PluginItemRow | undefined,
  direct: ReadonlySet<string>,
): EnableResolution {
  if (!item) return pluginNotFound();
  if (item.disabled) return blocked("plugin");
  if (item.usable) return alreadyOn("plugin");
  if (requestable(item, item.namedItemId !== null)) {
    return refuse(
      "catalog.request_invalid",
      "This plugin is not offered to this organization; an org admin can ask the super admin for access",
    );
  }
  if (item.builtin && item.owner_org_id === null) {
    return refuse(
      "catalog.request_invalid",
      "This plugin is built in: an org admin cannot switch it",
    );
  }
  if (direct.has(id)) {
    return refuse(
      "catalog.request_invalid",
      "This plugin is switched on in this organization but a plugin it depends on is not available; ask the super admin",
    );
  }
  return { ok: true, target: { kind: "plugin", id }, bundle: null };
}

/**
 * The owning switch of plugins in the org: refused when the org cannot see one (hidden by scope,
 * an unshared plugin of another org, or disabled for a member), disabled by the super admin, not
 * offered to the org (an org admin asks the super admin for access instead), builtin, already
 * usable, or switched on with a dependency the org lacks. Two queries for any number of ids.
 */
export async function resolvePlugins(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
  isAdmin: boolean,
): Promise<Map<string, EnableResolution>> {
  const out = new Map<string, EnableResolution>();
  const valid = [...new Set(ids)].filter((id) => UUID_RE.test(id));
  const items =
    valid.length === 0
      ? []
      : await orgSees(db, orgId, isAdmin)
          .select([
            "item.id",
            "item.scope",
            "item.builtin",
            "item.disabled",
            "item.shown_to_others",
            "item.owner_org_id",
            "item.shareable",
            "named.item_id as namedItemId",
          ])
          .select((eb) => orgUsable(db, orgId, eb.ref("item.id")).as("usable"))
          .where("item.id", "in", valid)
          .execute();
  const candidates = items.filter(
    (i) => !i.disabled && !i.usable && !requestable(i, i.namedItemId !== null),
  );
  const direct = new Set(
    candidates.length === 0
      ? []
      : (
          await orgPluginDirectIntent(db, orgId)
            .select("item.id")
            .where(
              "item.id",
              "in",
              candidates.map((i) => i.id),
            )
            .execute()
        )
          .filter((r) => r.directIntent)
          .map((r) => r.id),
  );
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const id of ids) {
    out.set(id, resolveOnePlugin(id, byId.get(id), direct));
  }
  return out;
}

/** The plugin ids among `ids` that are usable in the org (one query). */
async function usablePlugins(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .selectFrom("catalog_items")
    .select("id")
    .where("id", "in", [...new Set(ids)])
    .where(({ ref }) => orgUsable(db, orgId, ref("id")))
    .execute();
  return new Set(rows.map((r) => r.id));
}

/** What the extension resolver reads once per batch. */
interface ExtensionFacts {
  items: Map<string, ExtensionPluginItem[]>;
  installed: Set<string>;
  required: Set<string>;
  enabled: Set<string>;
  /** The source items the reader's catalog view shows (a member's hides disabled ones). */
  seen: Set<string>;
  usable: Set<string>;
}

async function extensionFacts(
  db: KernelSchemaDb,
  orgId: string,
  names: readonly string[],
  isAdmin: boolean,
): Promise<ExtensionFacts> {
  const items = await pluginItemsOf(db, names);
  const itemIds = [...new Set([...items.values()].flat().map((i) => i.id))];
  const [installed, required, enabled, seen, usable] = await Promise.all([
    names.length === 0
      ? Promise.resolve([])
      : db.selectFrom("extension_installs").select("name").where("name", "in", names).execute(),
    requiredExtensions(db),
    enabledExtensionsQuery(db, orgId).execute(),
    itemIds.length === 0
      ? Promise.resolve([])
      : orgSees(db, orgId, isAdmin, "offered")
          .select("item.id")
          .where("item.id", "in", itemIds)
          .execute(),
    usablePlugins(db, orgId, itemIds),
  ]);
  return {
    items,
    installed: new Set(installed.map((r) => r.name)),
    required,
    enabled: new Set(enabled.map((r) => r.plugin)),
    seen: new Set(seen.map((r) => r.id)),
    usable,
  };
}

function resolveOneExtension(
  name: string,
  f: ExtensionFacts,
  isAdmin: boolean,
  loaded: ReadonlySet<string> | undefined,
): { resolution: EnableResolution } | { viaPlugin: string } {
  const items = f.items.get(name);
  const required = f.required.has(name);
  if (items === undefined && !f.installed.has(name) && loaded?.has(name) !== true) {
    return { resolution: extensionNotFound(name) };
  }
  if (!required && items !== undefined) {
    const visible = items.filter((i) => f.seen.has(i.id));
    // a member sees no disabled source at all: one disabled source hides the extension
    if (visible.length === 0 || (!isAdmin && items.some((i) => i.disabled))) {
      return { resolution: extensionNotFound(name) };
    }
  }
  if (required || f.enabled.has(name)) {
    return { resolution: alreadyOn("extension") };
  }
  if ((items ?? []).some((i) => i.disabled)) {
    return { resolution: blocked("extension's plugin") };
  }
  const pathItem = pluginPathItem(items, required);
  if (pathItem !== null && !f.usable.has(pathItem)) {
    return { viaPlugin: pathItem };
  }
  return {
    resolution: { ok: true, target: { kind: "extension", id: name }, bundle: pathItem },
  };
}

/**
 * The owning switch of extensions (by name): the extension's own switch, or its plugin when the
 * plugin it comes with is off in the org. Unknown or hidden from the reader -> `extension.not_found`
 * (a member's view hides a disabled source, as `resolvePlugins` does); required, built-in or
 * already enabled -> already on; a disabled source -> blocked (org admins).
 */
async function resolveExtensions(
  db: KernelSchemaDb,
  orgId: string,
  names: readonly string[],
  isAdmin: boolean,
  loaded?: ReadonlySet<string>,
): Promise<Map<string, EnableResolution>> {
  const out = new Map<string, EnableResolution>();
  if (names.length === 0) return out;
  const f = await extensionFacts(db, orgId, names, isAdmin);
  const viaPlugin = new Map<string, string>();
  for (const name of names) {
    const r = resolveOneExtension(name, f, isAdmin, loaded);
    if ("viaPlugin" in r) viaPlugin.set(name, r.viaPlugin);
    else out.set(name, r.resolution);
  }
  const plugins = await resolvePlugins(db, orgId, [...viaPlugin.values()], isAdmin);
  for (const [name, item] of viaPlugin) out.set(name, plugins.get(item) ?? pluginNotFound());
  return out;
}

function resolveOneComponent(
  c: ComponentRow | undefined,
  st: Awaited<ReturnType<typeof loadScopeState>>,
  orgId: string,
  kind: Exclude<ComponentKind, "theme">,
  what: string,
  isAdmin: boolean,
): { resolution: EnableResolution } | { viaPlugin: string } {
  // missing, or an org-owned component of another org that its owner does not share
  if (!c || (c.ownerOrgId !== null && c.ownerOrgId !== orgId && !c.shareable)) {
    return { resolution: refuse("component.not_found", "Component not found") };
  }
  const p = pluginFactsOf(st, c.itemId, orgId);
  const listed = listedIn(st, c.id, orgId);
  const on = componentOn(c, p, listed, switchOf(st, c.id, orgId));
  const stopped = c.disabled || (p?.live === true && p.disabled);
  const offered = componentOffered(
    { ...c, disabled: false },
    p && { ...p, disabled: false },
    listed,
  );
  if (!on && !offered) {
    return { resolution: refuse("component.not_found", "Component not found") };
  }
  if (on) return { resolution: alreadyOn(what) };
  if (stopped) {
    // disabled on the platform, a builtin plugin's too: not found for a member
    return {
      resolution: isAdmin ? blocked(what) : refuse("component.not_found", "Component not found"),
    };
  }
  if (componentLocked(c, p)) return { resolution: alreadyOn(what) };
  if (!componentPluginOn(c, p) && c.itemId !== null) return { viaPlugin: c.itemId };
  return {
    resolution: {
      ok: true,
      target: { kind, id: c.id },
      bundle: c.scopeMode === "follow" ? c.itemId : null,
    },
  };
}

/**
 * The owning switch of platform skills, agent templates or connector templates of one kind: the
 * component's org switch, or its plugin while a component that follows its plugin has that plugin
 * off. One component read and one scope state read per kind.
 */
async function resolveComponents(
  db: KernelSchemaDb,
  orgId: string,
  kind: Exclude<ComponentKind, "theme">,
  ids: readonly string[],
  isAdmin: boolean,
): Promise<Map<string, EnableResolution>> {
  const out = new Map<string, EnableResolution>();
  if (ids.length === 0) return out;
  const comps = await loadComponents(db, kind, { ids: [...new Set(ids)] });
  const st = await loadScopeState(db, kind, comps, orgId);
  const byId = new Map<string, ComponentRow>(comps.map((c) => [c.id, c]));
  const what = kind.replace("_", " ");
  const viaPlugin = new Map<string, string>();
  for (const id of ids) {
    const r = resolveOneComponent(byId.get(id), st, orgId, kind, what, isAdmin);
    if ("viaPlugin" in r) viaPlugin.set(id, r.viaPlugin);
    else out.set(id, r.resolution);
  }
  const plugins = await resolvePlugins(db, orgId, [...viaPlugin.values()], isAdmin);
  for (const [id, item] of viaPlugin) out.set(id, plugins.get(item) ?? pluginNotFound());
  return out;
}

/**
 * The owning switch of org connectors: a connector a plugin switch-off disabled resolves to that
 * plugin while it is off, and counts as coming on once the plugin is usable again (its effects
 * switch it back on); any other disabled connector is its own switch. One connector read.
 */
async function resolveConnectors(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
  isAdmin: boolean,
): Promise<Map<string, EnableResolution>> {
  const out = new Map<string, EnableResolution>();
  const valid = [...new Set(ids)].filter((id) => UUID_RE.test(id));
  const rows =
    valid.length === 0
      ? []
      : await db
          .selectFrom("connectors")
          .select(["id", "status", "disabled_by_plugin_id", "catalog_item_id"])
          .where("id", "in", valid)
          .where("org_id", "=", orgId)
          .where("deleted_at", "is", null)
          .execute();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const markers = rows.flatMap((r) =>
    r.status === "disabled" && r.disabled_by_plugin_id !== null ? [r.disabled_by_plugin_id] : [],
  );
  const usable = await usablePlugins(db, orgId, markers);
  const viaPlugin = new Map<string, string>();
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) out.set(id, refuse("connector.not_found", "Connector not found"));
    else if (row.status === "active") out.set(id, alreadyOn("connector"));
    else if (row.disabled_by_plugin_id !== null) {
      if (usable.has(row.disabled_by_plugin_id)) out.set(id, alreadyOn("connector"));
      else viaPlugin.set(id, row.disabled_by_plugin_id);
    } else {
      out.set(id, {
        ok: true,
        target: { kind: "connector", id: row.id },
        bundle: row.catalog_item_id,
      });
    }
  }
  const plugins = await resolvePlugins(db, orgId, [...viaPlugin.values()], isAdmin);
  for (const [id, item] of viaPlugin) out.set(id, plugins.get(item) ?? pluginNotFound());
  return out;
}

function resolveOffProviderModel(
  ref: { provider: string; model: string },
  ext: EnableResolution | undefined,
  platformListing: ModelListing | undefined,
): EnableResolution {
  // the provider is off in the org: its switch (or its plugin's) comes first. The name is
  // checked against the platform's list of the provider (an unknown name is not found, like a
  // platform-disabled one); without a readable list the subject is recorded as the extension
  if (ext === undefined || (!ext.ok && ext.error.code === "extension.not_found")) {
    return modelNotFound();
  }
  const platform = platformListing?.get(ref.provider);
  if (platformListing !== undefined && platform?.status === "ok") {
    return platform.listed.has(ref.model) ? ext : modelNotFound();
  }
  if (platformListing !== undefined && ext.ok) {
    return { ...ext, subject: { kind: "extension", id: ref.provider } };
  }
  return ext;
}

function checkModelListing(
  ref: { provider: string; model: string },
  listing: ModelListing,
): EnableResolution | null {
  const listed = listing.get(ref.provider);
  if (listed === undefined) return modelNotFound();
  if (listed.status === "needs_config") {
    return refuse(
      "catalog.request_invalid",
      "This model's provider needs configuration in this organization first; ask an org admin to configure it",
    );
  }
  if (listed.status !== "ok") {
    return refuse(
      "catalog.request_invalid",
      "This model's provider is unavailable right now (its model list failed); try again later",
    );
  }
  if (!listed.listed.has(ref.model)) return modelNotFound();
  return null;
}

/**
 * The owning switch of models (`["<provider>","<model>"]`): the provider extension (or its plugin)
 * while it is off in the org, else the org's own disabled list. A name the provider does not list
 * and a model the platform disabled get the same `model.not_found`. With `listing` (what the
 * providers list for the org) the provider's state is checked too: one that needs configuration
 * or failed to list is refused as unavailable; without it (a settlement inside a writer's
 * transaction) only the disabled lists decide.
 */
async function resolveModels(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
  isAdmin: boolean,
  listing: ModelListing | undefined,
  platformListing: ModelListing | undefined,
  loaded: ReadonlySet<string> | undefined,
): Promise<Map<string, EnableResolution>> {
  const out = new Map<string, EnableResolution>();
  const refs = new Map<string, { provider: string; model: string }>();
  for (const id of ids) {
    const ref = decodeModelId(id);
    if (ref === null) out.set(id, modelNotFound());
    else refs.set(id, ref);
  }
  if (refs.size === 0) return out;
  const providers = [...new Set([...refs.values()].map((r) => r.provider))];
  const [disabledRows, facts] = await Promise.all([
    db
      .selectFrom("model_disabled")
      .select(["org_id", "provider", "model"])
      .where("provider", "in", providers)
      .where((eb) => eb.or([eb("org_id", "is", null), eb("org_id", "=", orgId)]))
      .execute(),
    extensionFacts(db, orgId, providers, isAdmin),
  ]);
  const platformOff = new Set(
    disabledRows.filter((r) => r.org_id === null).map((r) => `${r.provider}\u0000${r.model}`),
  );
  const orgOff = new Set(
    disabledRows.filter((r) => r.org_id !== null).map((r) => `${r.provider}\u0000${r.model}`),
  );
  const offProviders = providers.filter((p) => !facts.enabled.has(p));
  const exts = await resolveExtensions(db, orgId, offProviders, isAdmin, loaded);
  for (const [id, ref] of refs) {
    const key = `${ref.provider}\u0000${ref.model}`;
    if (platformOff.has(key)) {
      out.set(id, modelNotFound());
      continue;
    }
    if (!facts.enabled.has(ref.provider)) {
      out.set(id, resolveOffProviderModel(ref, exts.get(ref.provider), platformListing));
      continue;
    }
    if (listing !== undefined) {
      const listingRefusal = checkModelListing(ref, listing);
      if (listingRefusal !== null) {
        out.set(id, listingRefusal);
        continue;
      }
    }
    if (!orgOff.has(key)) out.set(id, alreadyOn("model"));
    else {
      out.set(id, {
        ok: true,
        target: { kind: "model", id },
        bundle: pluginPathItem(facts.items.get(ref.provider), facts.required.has(ref.provider)),
      });
    }
  }
  return out;
}

/**
 * The owning switch of picker subjects in the org, by {@link targetKey}: one round of queries per
 * kind present, whatever the number of subjects (see the per-kind resolvers).
 */
export async function resolveSubjects(
  db: KernelSchemaDb,
  orgId: string,
  subjects: readonly EnableTarget[],
  isAdmin: boolean,
  live: EnableLive = {},
): Promise<Map<string, EnableResolution>> {
  const ids = (kind: EnableTarget["kind"]) =>
    subjects.filter((s) => s.kind === kind).map((s) => s.id);
  const parts: [EnableTarget["kind"], Promise<Map<string, EnableResolution>>][] = [
    ["plugin", resolvePlugins(db, orgId, ids("plugin"), isAdmin)],
    ["extension", resolveExtensions(db, orgId, ids("extension"), isAdmin, live.loaded)],
    ["skill", resolveComponents(db, orgId, "skill", ids("skill"), isAdmin)],
    [
      "agent_template",
      resolveComponents(db, orgId, "agent_template", ids("agent_template"), isAdmin),
    ],
    [
      "connector_template",
      resolveComponents(db, orgId, "connector_template", ids("connector_template"), isAdmin),
    ],
    ["connector", resolveConnectors(db, orgId, ids("connector"), isAdmin)],
    [
      "model",
      resolveModels(
        db,
        orgId,
        ids("model"),
        isAdmin,
        live.models,
        live.platformModels,
        live.loaded,
      ),
    ],
  ];
  const out = new Map<string, EnableResolution>();
  for (const [kind, part] of parts) {
    for (const [id, r] of await part) out.set(targetKey({ kind, id }), r);
  }
  return out;
}

/** The owning switch of one picker subject (see {@link resolveSubjects}). */
export async function resolveSubject(
  db: KernelSchemaDb,
  orgId: string,
  subject: EnableTarget,
  isAdmin: boolean,
  live: EnableLive = {},
): Promise<EnableResolution> {
  const r = (await resolveSubjects(db, orgId, [subject], isAdmin, live)).get(targetKey(subject));
  return r ?? refuse("catalog.request_invalid", "Unknown subject");
}
