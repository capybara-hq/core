import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError, type ErrorCode } from "../errors.js";
import { enabledExtensionsQuery, requiredExtensions } from "../extensions/enabled.js";
import {
  type ExtensionPluginItem,
  pluginItemsOf,
  pluginPathItem,
} from "../extensions/plugin-items.js";
import { audit } from "../identity/audit.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { can, type OrgRole } from "../orgs/roles.js";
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
} from "./component-state.js";
import { currentEnableDecision } from "./enable-decision.js";
import {
  decodeModelId,
  type EnableTarget,
  readEnableDetail,
  sameTarget,
  targetKey,
} from "./enable-targets.js";
import { orgPluginDirectIntent, orgSees, orgUsable } from "./org-intent.js";
import { publishRequestHints, type RequestHintRow } from "./request-hints.js";
import type { RequestActorOpts } from "./request-rules.js";
import { requestable } from "./scope.js";

/**
 * Point-of-use enable requests (org-usable spec 2026-12-02, "Members and guests"): the owning
 * switch of picker subjects in one org (set-based, one round of queries per kind), the pending
 * request for a target, and the settlement of pending requests when a switch writer changes their
 * target. Database reads only (no Nest service), so the picker projections of other modules
 * (connectors, models, components) resolve subjects the same way the request service does; what a
 * model provider lists comes in as a {@link ModelListing} read once by the caller.
 */

/**
 * A subject resolved to the switch that turns it on (the target, and the plugin it needs on), or
 * refused. `on`: refused because the subject is usable already (or is coming on with its plugin).
 */
export type EnableResolution =
  | {
      ok: true;
      target: EnableTarget;
      bundle: string | null;
      /**
       * The subject to record when it differs from what was asked: a model of a provider that is
       * off and whose list cannot be read is recorded as the provider extension, so no notice
       * claims that model.
       */
      subject?: EnableTarget;
    }
  | { ok: false; error: ApiError; on?: true };

/**
 * The org's model catalog as its providers list it (`ProviderRegistry.catalog`): per provider the
 * status and the models the platform left on, with the ones the org disabled.
 */
export type ModelListing = ReadonlyMap<
  string,
  { status: string; listed: ReadonlySet<string>; disabled: ReadonlySet<string> }
>;

/**
 * The deployment's live state a resolution may use, read once by the caller: what the providers
 * list for the org (`models`) and on the platform (`platformModels`, a provider off in the org),
 * and the extensions loaded here (`loaded`: a config-declared extension has no install row).
 */
export interface EnableLive {
  models?: ModelListing;
  platformModels?: ModelListing;
  loaded?: ReadonlySet<string>;
}

/** Builds a {@link ModelListing} from `ProviderRegistry.catalog(orgId)`. */
export function modelListingOf(
  catalog: readonly {
    provider: string;
    status: string;
    models: readonly { id: string; disabled?: boolean }[];
  }[],
): ModelListing {
  return new Map(
    catalog.map((p) => [
      p.provider,
      {
        status: p.status,
        listed: new Set(p.models.map((m) => m.id)),
        disabled: new Set(p.models.filter((m) => m.disabled === true).map((m) => m.id)),
      },
    ]),
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const refuse = (code: ErrorCode, message: string): EnableResolution => ({
  ok: false,
  error: new ApiError(code, message),
});
const alreadyOn = (what: string): EnableResolution => ({
  ok: false,
  on: true,
  error: new ApiError(
    "catalog.request_invalid",
    `This ${what} is already on in this organization; there is nothing to ask for`,
  ),
});
const blocked = (what: string) =>
  refuse(
    "catalog.item_disabled",
    `The super admin disabled this ${what} on the platform; an org admin cannot turn it on`,
  );
const pluginNotFound = () => refuse("catalog.item_not_found", "Catalog item not found");
const extensionNotFound = (name: string) =>
  refuse("extension.not_found", `Extension ${name} not found`);
const modelNotFound = () => refuse("model.not_found", "Model not found");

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
    const item = byId.get(id);
    if (!item) out.set(id, pluginNotFound());
    else if (item.disabled) out.set(id, blocked("plugin"));
    else if (item.usable) out.set(id, alreadyOn("plugin"));
    else if (requestable(item, item.namedItemId !== null)) {
      out.set(
        id,
        refuse(
          "catalog.request_invalid",
          "This plugin is not offered to this organization; an org admin can ask the super admin for access",
        ),
      );
    } else if (item.builtin && item.owner_org_id === null) {
      out.set(
        id,
        refuse("catalog.request_invalid", "This plugin is built in: an org admin cannot switch it"),
      );
    } else if (direct.has(id)) {
      out.set(
        id,
        refuse(
          "catalog.request_invalid",
          "This plugin is switched on in this organization but a plugin it depends on is not available; ask the super admin",
        ),
      );
    } else out.set(id, { ok: true, target: { kind: "plugin", id }, bundle: null });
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
    const items = f.items.get(name);
    const required = f.required.has(name);
    if (items === undefined && !f.installed.has(name) && loaded?.has(name) !== true) {
      out.set(name, extensionNotFound(name));
      continue;
    }
    if (!required && items !== undefined) {
      const visible = items.filter((i) => f.seen.has(i.id));
      // a member sees no disabled source at all: one disabled source hides the extension
      if (visible.length === 0 || (!isAdmin && items.some((i) => i.disabled))) {
        out.set(name, extensionNotFound(name));
        continue;
      }
    }
    if (required || f.enabled.has(name)) {
      out.set(name, alreadyOn("extension"));
      continue;
    }
    if ((items ?? []).some((i) => i.disabled)) {
      out.set(name, blocked("extension's plugin"));
      continue;
    }
    const pathItem = pluginPathItem(items, required);
    if (pathItem !== null && !f.usable.has(pathItem)) viaPlugin.set(name, pathItem);
    else out.set(name, { ok: true, target: { kind: "extension", id: name }, bundle: pathItem });
  }
  const plugins = await resolvePlugins(db, orgId, [...viaPlugin.values()], isAdmin);
  for (const [name, item] of viaPlugin) out.set(name, plugins.get(item) ?? pluginNotFound());
  return out;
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
    const c = byId.get(id);
    // missing, or an org-owned component of another org that its owner does not share
    if (!c || (c.ownerOrgId !== null && c.ownerOrgId !== orgId && !c.shareable)) {
      out.set(id, refuse("component.not_found", "Component not found"));
      continue;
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
    if (!on && !offered) out.set(id, refuse("component.not_found", "Component not found"));
    else if (on) out.set(id, alreadyOn(what));
    else if (stopped) {
      // disabled on the platform, a builtin plugin's too: not found for a member
      out.set(id, isAdmin ? blocked(what) : refuse("component.not_found", "Component not found"));
    } else if (componentLocked(c, p)) out.set(id, alreadyOn(what));
    else if (!componentPluginOn(c, p) && c.itemId !== null) viaPlugin.set(id, c.itemId);
    else {
      out.set(id, {
        ok: true,
        target: { kind, id: c.id },
        bundle: c.scopeMode === "follow" ? c.itemId : null,
      });
    }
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
      // the provider is off in the org: its switch (or its plugin's) comes first. The name is
      // checked against the platform's list of the provider (an unknown name is not found, like a
      // platform-disabled one); without a readable list the subject is recorded as the extension
      const ext = exts.get(ref.provider);
      if (ext === undefined || (!ext.ok && ext.error.code === "extension.not_found")) {
        out.set(id, modelNotFound());
        continue;
      }
      const platform = platformListing?.get(ref.provider);
      if (platformListing !== undefined && platform?.status === "ok") {
        out.set(id, platform.listed.has(ref.model) ? ext : modelNotFound());
      } else if (platformListing !== undefined && ext.ok) {
        out.set(id, { ...ext, subject: { kind: "extension", id: ref.provider } });
      } else out.set(id, ext);
      continue;
    }
    const listed = listing?.get(ref.provider);
    if (listing !== undefined) {
      if (listed === undefined) {
        out.set(id, modelNotFound());
        continue;
      }
      if (listed.status === "needs_config") {
        out.set(
          id,
          refuse(
            "catalog.request_invalid",
            "This model's provider needs configuration in this organization first; ask an org admin to configure it",
          ),
        );
        continue;
      }
      if (listed.status !== "ok") {
        out.set(
          id,
          refuse(
            "catalog.request_invalid",
            "This model's provider is unavailable right now (its model list failed); try again later",
          ),
        );
        continue;
      }
      if (!listed.listed.has(ref.model)) {
        out.set(id, modelNotFound());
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

/** The org's pending enable requests for `targets`, by {@link targetKey}. */
export async function pendingEnableRequests(
  db: KernelSchemaDb,
  orgId: string,
  targets: readonly EnableTarget[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (targets.length === 0) return out;
  const rows = await db
    .selectFrom("catalog_requests")
    .select([
      "id",
      sql<string>`detail -> 'target' ->> 'kind'`.as("target_kind"),
      sql<string>`detail -> 'target' ->> 'id'`.as("target_id"),
    ])
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(
      sql<boolean>`(detail -> 'target' ->> 'kind', detail -> 'target' ->> 'id') IN (VALUES ${sql.join(
        targets.map((t) => sql`(${t.kind}::text, ${t.id}::text)`),
      )})`,
    )
    .execute();
  for (const r of rows) out.set(targetKey({ kind: r.target_kind as never, id: r.target_id }), r.id);
  return out;
}

/** What a picker entry carries when the caller can ask an org admin to turn it on. */
export interface RequestableFields {
  requestable: true;
  /** The org's pending request for the entry's owning switch (anyone's), else null. */
  pendingRequestId: string | null;
}

/**
 * The picker projection (org-usable spec "Members and guests"): for each subject the caller may
 * ask an org admin to turn on (the role has `catalog.request` and the subject resolves to a
 * switch), its {@link RequestableFields}, by {@link targetKey} of the subject. Subjects that are
 * hidden, blocked, unshared, built in or already on are absent, so nothing reveals them. Set-based:
 * one round of queries per kind and one pending lookup.
 */
export async function requestableSubjects(
  db: KernelSchemaDb,
  orgId: string,
  role: OrgRole,
  subjects: readonly EnableTarget[],
  live: EnableLive = {},
): Promise<Map<string, RequestableFields>> {
  const out = new Map<string, RequestableFields>();
  if (subjects.length === 0 || !can(role, "catalog.request")) return out;
  const resolved = await resolveSubjects(db, orgId, subjects, can(role, "catalog.decide"), live);
  const targets = new Map<string, EnableTarget>();
  for (const s of subjects) {
    const r = resolved.get(targetKey(s));
    if (r?.ok) targets.set(targetKey(s), r.target);
  }
  const pending = await pendingEnableRequests(db, orgId, [...targets.values()]);
  for (const [key, target] of targets) {
    out.set(key, { requestable: true, pendingRequestId: pending.get(targetKey(target)) ?? null });
  }
  return out;
}

const decided = () =>
  new ApiError("catalog.request_decided", "This request has already been decided");

/** Whether a resolution says the subject is usable (or coming on with its plugin). */
const usableNow = (r: EnableResolution | undefined): boolean =>
  r !== undefined && !r.ok && r.on === true;

/** One settled outcome: approved, or cancelled because another switch is needed now. */
export type EnableOutcome = "approved" | "target_changed";

/**
 * How {@link settleRequestRows} judges each subject (the requester's and every follower's):
 * `on` (`target` was just turned on: a subject that is the target, or usable now, is approved);
 * `final` (an admin's decision with nothing written: usable now is approved); `reconcile` (a
 * platform change: a request whose owning switch is still its target stays pending).
 */
type SettleMode = { kind: "on"; target: EnableTarget } | { kind: "final" } | { kind: "reconcile" };

/** Who settles a row and what its audit carries. */
interface Settler {
  actor: string | null;
  actorTokenId?: string | undefined;
  /** Merged into the row's audit (never another request's id). */
  auditDetail?: Record<string, unknown> | undefined;
}

/**
 * Settles locked pending enable rows of one org, in the caller's transaction: each subject (the
 * requester's, and each follower's own) is resolved again in one batch; the row is approved when
 * the requester's subject is usable (a `cancelReason: "target_changed"` cancellation otherwise),
 * and each follower's own outcome is recorded in `detail.followers` for their notice. Audits
 * each row under its own id. Returns the outcome of every row it settled (rows kept pending under
 * `reconcile` are absent). Every row it writes publishes `requests` after the commit
 * ({@link publishRequestHints}: its requester, its followers, the org's admins).
 */
export async function settleRequestRows(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  rows: readonly { id: string; detail: unknown; item_id?: string | null }[],
  mode: SettleMode,
  settlerOf: (id: string) => Settler,
): Promise<Map<string, EnableOutcome>> {
  const out = new Map<string, EnableOutcome>();
  const parsed = rows.flatMap((r) => {
    const d = readEnableDetail(r.detail);
    return d === null ? [] : [{ row: r, d, subject: d.subject ?? d.target }];
  });
  const subjects = parsed.flatMap((p) => [
    p.subject,
    ...(p.d.followers ?? []).map((f) => f.subject),
  ]);
  const resolved = await resolveSubjects(db, orgId, subjects, true);
  const written: RequestHintRow[] = [];
  const dropped: string[] = [];
  const outcomeOf = (subject: EnableTarget, target: EnableTarget): EnableOutcome =>
    (mode.kind === "on" && sameTarget(subject, mode.target) && sameTarget(target, mode.target)) ||
    usableNow(resolved.get(targetKey(subject)))
      ? "approved"
      : "target_changed";
  for (const { row, d, subject } of parsed) {
    if (mode.kind === "reconcile") {
      const now = resolved.get(targetKey(subject));
      if (now?.ok && sameTarget(now.target, d.target)) {
        // the request stays; a follower whose own subject no longer needs this switch (hidden,
        // removed, or another switch first) stops following it
        const followers = d.followers ?? [];
        const kept = followers.filter((f) => {
          const r = resolved.get(targetKey(f.subject));
          return r?.ok === true && sameTarget(r.target, d.target);
        });
        if (kept.length !== followers.length) {
          const raw = (row.detail ?? {}) as Record<string, unknown>;
          const w = await db
            .updateTable("catalog_requests")
            .set({ detail: JSON.stringify({ ...raw, followers: kept }) })
            .where("id", "=", row.id)
            .where("org_id", "=", orgId)
            .returning(["org_id", "requested_by", "kind", "detail"])
            .executeTakeFirst();
          if (w !== undefined) written.push(w);
          // a follower who stopped following no longer sees the request
          dropped.push(...followers.filter((f) => !kept.includes(f)).map((f) => f.accountId));
        }
        continue;
      }
    }
    const outcome = outcomeOf(subject, d.target);
    const raw = (row.detail ?? {}) as Record<string, unknown>;
    const next: Record<string, unknown> = {
      ...raw,
      ...(outcome === "target_changed" && { cancelReason: "target_changed" }),
      ...((d.followers ?? []).length > 0 && {
        followers: (d.followers ?? []).map((f) => ({
          ...f,
          outcome: outcomeOf(f.subject, d.target),
        })),
      }),
    };
    const s = settlerOf(row.id);
    const w = await db
      .updateTable("catalog_requests")
      .set({
        status: outcome === "approved" ? "approved" : "cancelled",
        detail: JSON.stringify(next),
        decided_by: s.actor,
        decided_at: sql<Date>`now()`,
      })
      .where("id", "=", row.id)
      .where("org_id", "=", orgId)
      .returning(["org_id", "requested_by", "kind", "detail"])
      .executeTakeFirst();
    if (w !== undefined) written.push(w);
    await audit(db, {
      actorAccountId: s.actor,
      ...(s.actorTokenId !== undefined && { actorTokenId: s.actorTokenId }),
      orgId,
      action: outcome === "approved" ? "catalog.request_decided" : "catalog.request_cancelled",
      target: row.id,
      detail: {
        ...s.auditDetail,
        itemId: row.item_id ?? null,
        kind: "enable",
        target: d.target,
        ...(outcome === "approved" ? { decision: "approve" } : { reason: "target_changed" }),
      },
    });
    out.set(row.id, outcome);
  }
  publishRequestHints(hints, written, dropped);
  return out;
}

/** An audit detail without a `requestId` (it names the request the writer was called for). */
function ownDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  const { requestId: _requestId, ...rest } = detail ?? {};
  return rest;
}

/**
 * A switch writer turned `target` on in the org, in its transaction: the org's pending enable
 * requests for that target are settled (rows locked FOR UPDATE, {@link settleRequestRows}). With
 * an org admin's approval in scope ({@link currentEnableDecision}) for this target, that request
 * must still be pending (else `catalog.request_decided`, which rolls the write back) unless this
 * transaction settled it already, and is settled as the admin's decision: approved when its
 * subject is usable now, else cancelled (`target_changed`) and the admin is told another switch
 * is needed. The caller reads the committed row: a rolled-back write leaves it pending.
 * `opts.settle: false` (an install failure recording the switch) settles nothing.
 *
 * Called by: `ScopeWriter.setOrgSwitch` (plugin and component switches), `resolveRequestsByInstall`
 * (installs), `OrgExtensionConfigs` (the extension switch), `ModelEnablement.setOrg` (org models
 * switched back on) and `ConnectorsService` (a connector set active, by an org admin, the platform
 * or a plugin switch-on).
 */
export async function settleEnableRequests(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  target: EnableTarget,
  actor: string | null,
  opts: RequestActorOpts & { settle?: boolean } = {},
): Promise<string[]> {
  if (opts.settle === false) return [];
  const decision = currentEnableDecision();
  const deciding =
    decision !== undefined && decision.orgId === orgId && sameTarget(decision.target, target)
      ? decision
      : undefined;
  const rows = await db
    .selectFrom("catalog_requests")
    .select(["id", "detail", "item_id"])
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(sql<boolean>`detail -> 'target' ->> 'kind' = ${target.kind}`)
    .where(sql<boolean>`detail -> 'target' ->> 'id' = ${target.id}`)
    .orderBy("id")
    .forUpdate()
    .execute();
  if (deciding !== undefined && !rows.some((r) => r.id === deciding.requestId)) {
    // settled earlier in this same transaction (an install settles twice) is fine; decided by
    // anyone else is a conflict
    const mine = await db
      .selectFrom("catalog_requests")
      .select("id")
      .where("id", "=", deciding.requestId)
      .where("org_id", "=", orgId)
      // written by this transaction: the row's xmin is our (32-bit) transaction id
      .where(sql<boolean>`xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296`)
      .executeTakeFirst();
    if (!mine) throw decided();
  }
  if (deciding !== undefined && rows.some((r) => r.id === deciding.requestId)) {
    deciding.settled = true;
  }
  const settled = await settleRequestRows(db, hints, orgId, rows, { kind: "on", target }, (id) =>
    id === deciding?.requestId
      ? {
          actor: deciding.actor,
          actorTokenId: deciding.actorTokenId,
          auditDetail: deciding.auditDetail,
        }
      : {
          actor,
          actorTokenId: opts.actorTokenId,
          auditDetail: { ...ownDetail(opts.auditDetail), switched: true },
        },
  );
  return [...settled.keys()];
}

/**
 * Cancels the pending enable requests `where` selects in the org (rows the caller chose); the
 * cancelled rows publish `requests` after the commit ({@link publishRequestHints}).
 */
async function cancelEnableWhere(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  where: ReturnType<typeof sql<boolean>>,
  actor: string | null,
  reason: "target_changed" | "connector_removed",
): Promise<void> {
  // rows locked in id order first, as settlement and reconciliation lock them (no deadlock)
  const locked = await db
    .selectFrom("catalog_requests")
    .select("id")
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(where)
    .orderBy("id")
    .forUpdate()
    .execute();
  if (locked.length === 0) return;
  const rows = await db
    .updateTable("catalog_requests")
    .set({
      status: "cancelled",
      // a removed connector is gone: no "ask again" notice
      ...(reason === "target_changed" && {
        detail: sql`detail || '{"cancelReason":"target_changed"}'::jsonb`,
      }),
      decided_by: actor,
      decided_at: sql<Date>`now()`,
    })
    .where("org_id", "=", orgId)
    .where(
      "id",
      "in",
      locked.map((r) => r.id),
    )
    .returning(["id", "org_id", "requested_by", "kind", "detail"])
    .execute();
  publishRequestHints(hints, rows);
  for (const r of rows) {
    await audit(db, {
      actorAccountId: actor,
      orgId,
      action: "catalog.request_cancelled",
      target: r.id,
      detail: { kind: "enable", target: readEnableDetail(r.detail)?.target ?? null, reason },
    });
  }
}

/**
 * A plugin was switched off in the org, in the writer's transaction: pending enable requests for
 * an extension, a component, a connector or a model that needed that plugin on (`detail.bundle`)
 * are stale (the plugin is their owning switch now) and are cancelled with
 * `cancelReason: "target_changed"`. Called by `ScopeWriter.setOrgSwitch` (plugin off).
 */
export function cancelEnableRequestsOfBundle(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  itemId: string,
  actor: string | null,
): Promise<void> {
  return cancelEnableWhere(
    db,
    hints,
    orgId,
    sql<boolean>`detail ->> 'bundle' = ${itemId}`,
    actor,
    "target_changed",
  );
}

/**
 * A model provider extension was switched off in the org, in the writer's transaction: pending
 * requests for its models are stale (the extension is their owning switch now). Called by
 * `OrgExtensionConfigs` (extension off).
 */
export function cancelEnableRequestsOfProvider(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  provider: string,
  actor: string | null,
): Promise<void> {
  return cancelEnableWhere(
    db,
    hints,
    orgId,
    // a prefix match of the canonical tuple: never parses another row's id (nothing can throw)
    sql<boolean>`detail -> 'target' ->> 'kind' = 'model' AND starts_with(detail -> 'target' ->> 'id', '[' || to_jsonb(${provider}::text)::text || ',')`,
    actor,
    "target_changed",
  );
}

/**
 * A connector was disabled by its plugin's switch-off (`target_changed`: the plugin is its owning
 * switch now) or removed (`connector_removed`, no notice), in the writer's transaction: pending
 * requests for it are cancelled. Called by `ConnectorsService.disableWithPluginIn` and `removeIn`.
 */
export function cancelEnableRequestsOfConnector(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  connectorId: string,
  actor: string | null,
  reason: "target_changed" | "connector_removed",
): Promise<void> {
  return cancelEnableWhere(
    db,
    hints,
    orgId,
    sql<boolean>`detail -> 'target' ->> 'kind' = 'connector' AND detail -> 'target' ->> 'id' = ${connectorId}`,
    actor,
    reason,
  );
}

/**
 * The platform disabled models of a provider, in its transaction: every org's pending requests
 * for them (as target or subject) are cancelled; the model is hidden from the orgs, so no "ask
 * again" notice. Called by `ModelEnablement.setPlatform`.
 */
export async function cancelEnableRequestsOfPlatformModels(
  db: KernelSchemaDb,
  hints: HintPublisher,
  provider: string,
  models: readonly string[],
  actor: string | null,
): Promise<void> {
  if (models.length === 0) return;
  const ids = models.map((m) => JSON.stringify([provider, m]));
  const rows = await asPlatform(
    "cancel every org's requests for models the platform disabled",
    async () => {
      // org-filter: deployment-wide: the platform's model list applies to every org (rows locked
      // in id order first, as settlement and reconciliation lock them)
      const locked = await db
        .selectFrom("catalog_requests")
        .select("id")
        .where("kind", "=", "enable")
        .where("status", "=", "pending")
        .where((eb) =>
          eb.or([
            sql<boolean>`(detail -> 'target' ->> 'kind' = 'model' AND detail -> 'target' ->> 'id' = ANY(${ids}::text[]))`,
            sql<boolean>`(detail -> 'subject' ->> 'kind' = 'model' AND detail -> 'subject' ->> 'id' = ANY(${ids}::text[]))`,
          ]),
        )
        .orderBy("id")
        .forUpdate()
        .execute();
      if (locked.length === 0) return [];
      // org-filter: deployment-wide: the rows locked just above, of every org
      const found = await db
        .updateTable("catalog_requests")
        .set({ status: "cancelled", decided_by: actor, decided_at: sql<Date>`now()` })
        .where(
          "id",
          "in",
          locked.map((r) => r.id),
        )
        .returning(["id", "org_id", "requested_by", "kind", "detail"])
        .execute();
      return found;
    },
  );
  // the cancelled rows' requesters, followers and orgs' admins (the orgs the rows name)
  publishRequestHints(hints, rows);
  for (const r of rows) {
    await withOrgScope(r.org_id, () =>
      audit(db, {
        actorAccountId: actor,
        orgId: r.org_id,
        action: "catalog.request_cancelled",
        target: r.id,
        detail: {
          kind: "enable",
          target: readEnableDetail(r.detail)?.target ?? null,
          reason: "model_disabled",
        },
      }),
    );
  }
}

/**
 * The platform changed a plugin's or a component's scope, share or disabled flag, in its
 * transaction: the pending enable requests of every org that target it, or that need the plugin
 * on (`detail.bundle`), are checked against their subjects again ({@link settleRequestRows},
 * `reconcile`): a subject usable now approves the request, one whose owning switch is still the
 * stored target keeps it pending, any other outcome (hidden, blocked, another switch first)
 * cancels it with `cancelReason: "target_changed"`. Called by `writeScope` (every scope write),
 * `ScopeWriter.setDisabled` and the unshare paths.
 */
export async function reconcileEnableRequestsOf(
  db: KernelSchemaDb,
  hints: HintPublisher,
  subject: { kind: "plugin" | ComponentKind; id: string },
  actor: string | null,
): Promise<void> {
  if (subject.kind === "theme") return;
  const kind = subject.kind;
  const rows = await asPlatform(
    "find every org's enable requests a platform scope change affects",
    async () => {
      // org-filter: deployment-wide: a platform scope change re-checks the requests of every org
      const found = await db
        .selectFrom("catalog_requests")
        .select(["id", "org_id", "detail", "item_id"])
        .where("kind", "=", "enable")
        .where("status", "=", "pending")
        .where((eb) =>
          eb.or([
            sql<boolean>`(detail -> 'target' ->> 'kind' = ${kind} AND detail -> 'target' ->> 'id' = ${subject.id})`,
            ...(kind === "plugin" ? [sql<boolean>`detail ->> 'bundle' = ${subject.id}`] : []),
            // a request whose own subject, or a follower's, is the changed one
            sql<boolean>`(detail -> 'subject' ->> 'kind' = ${kind} AND detail -> 'subject' ->> 'id' = ${subject.id})`,
            sql<boolean>`detail -> 'followers' @> jsonb_build_array(jsonb_build_object('subject', jsonb_build_object('kind', ${kind}::text, 'id', ${subject.id}::text)))`,
          ]),
        )
        .orderBy("id")
        .forUpdate()
        .execute();
      return found;
    },
  );
  const byOrg = new Map<string, typeof rows>();
  for (const r of rows) byOrg.set(r.org_id, [...(byOrg.get(r.org_id) ?? []), r]);
  for (const [orgId, list] of byOrg) {
    // each org's requests are checked and written in that org's scope
    await withOrgScope(orgId, () =>
      settleRequestRows(db, hints, orgId, list, { kind: "reconcile" }, () => ({ actor })),
    );
  }
}

/** Whether the request's subject is its target (a legacy row without a subject counts as one). */
export function subjectIsTarget(detail: unknown): boolean {
  const d = readEnableDetail(detail);
  return d !== null && (d.subject === undefined || sameTarget(d.subject, d.target));
}
