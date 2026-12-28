import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { themesPreview } from "../../themes/theme-usage.js";
import {
  agentDefinitionRefs,
  componentOn,
  type DefinitionRefs,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  referenceIds,
  switchOf,
} from "../component-state.js";
import { contentLostWhenOff } from "../org-intent.js";
import { wantedByScope } from "../scope-state.js";
import { installNotFound } from "./helpers.js";
import type { PluginInstallHost, PreviewRow } from "./host.js";
import {
  type ComponentKind,
  type UninstallPreview,
  type UninstallReport,
  UUID_RE,
} from "./types.js";

type LedgerRow = { kind: ComponentKind; ref: string; created: boolean };
type AgentDefRef = Awaited<ReturnType<typeof agentDefinitionRefs>>[number];

interface PreviewState {
  agents: AgentDefRef[];
  kept: UninstallReport["kept"];
  lostThemes: Map<string, Set<string>>;
  use: (a: { id: string; name: string }, kind: ComponentKind, ref: string) => void;
  ledger: (id: string) => Promise<LedgerRow[]>;
}

/**
 * The uninstall preview of an install (see {@link UninstallPreview}); the real uninstall may keep
 * more (another install using a component, a connector still using an extension).
 */
export async function previewUninstallFlow(
  host: PluginInstallHost,
  orgId: string,
  installId: string,
): Promise<UninstallPreview> {
  if (!UUID_RE.test(installId)) throw installNotFound();
  const row = await host.db
    .selectFrom("plugin_installs as a")
    .innerJoin("catalog_items as i", "i.id", "a.item_id")
    .select(["a.id", "a.item_id", "a.version", "i.name"])
    .where("a.id", "=", installId)
    .where("a.org_id", "=", orgId)
    .executeTakeFirst();
  if (!row) throw installNotFound();
  return host.previewRemoval(orgId, row, installId);
}

/** A pure content plugin can take components away without an org install row. */
export async function previewContentOffFlow(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
): Promise<UninstallPreview | null> {
  const lost = await contentLostWhenOff(host.db, orgId, itemId);
  if (lost.length === 0) return null;
  const item = await host.db
    .selectFrom("catalog_items")
    .select(["id", "name", "latest_version", "platform_synced_version"])
    .where("id", "=", itemId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!item) throw installNotFound();
  return host.previewRemoval(
    orgId,
    {
      item_id: item.id,
      name: item.name,
      version: item.platform_synced_version ?? item.latest_version,
    },
    null,
    lost,
  );
}

async function collectPlatformAgentUses(
  t: KernelSchemaDb,
  orgId: string,
  itemId: string,
  agents: AgentDefRef[],
  use: PreviewState["use"],
): Promise<void> {
  for (const kind of ["skill", "agent_template"] as const) {
    const platform = await loadComponents(t, kind, { itemId });
    const st = await loadScopeState(t, kind, platform, orgId);
    const off = platform.filter(
      (c) =>
        c.scopeMode === "follow" &&
        componentOn(
          c,
          pluginFactsOf(st, c.itemId, orgId),
          listedIn(st, c.id, orgId),
          switchOf(st, c.id, orgId),
        ),
    );
    const refs = await referenceIds(
      t,
      orgId,
      kind,
      off.map((c) => c.id),
    );
    for (const a of agents) {
      for (const ref of kind === "skill" ? a.skills : a.templates) {
        if (refs.has(ref)) use(a, kind, ref);
      }
    }
  }
}

async function collectLostThemes(
  t: KernelSchemaDb,
  orgId: string,
  itemId: string,
  lostThemes: Map<string, Set<string>>,
): Promise<void> {
  const themes = await loadComponents(t, "theme", { itemId });
  const tst = await loadScopeState(t, "theme", themes, orgId);
  for (const c of themes) {
    if (
      c.scopeMode === "follow" &&
      componentOn(
        c,
        pluginFactsOf(tst, c.itemId, orgId),
        listedIn(tst, c.id, orgId),
        switchOf(tst, c.id, orgId),
      )
    ) {
      lostThemes.set(c.id, new Set([orgId]));
    }
  }
}

async function visitPreviewDependency(
  t: KernelSchemaDb,
  orgId: string,
  state: PreviewState,
  ref: string,
  top: boolean,
  seen: Set<string>,
): Promise<void> {
  const dep = await t
    .selectFrom("plugin_installs")
    .select("item_id")
    .where("id", "=", ref)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!dep) return;
  if (await wantedByScope(t, orgId, dep.item_id)) {
    if (top) state.kept.push({ kind: "plugin", ref, reason: "wanted_by_scope" });
    return;
  }
  if (seen.has(ref)) return;
  seen.add(ref);
  const sub = (await state.ledger(ref)).filter(
    (x) => x.kind !== "skill" && x.kind !== "agent_template",
  );
  await visitPreviewComponents(t, orgId, state, dep.item_id, sub, false, seen);
}

/**
 * The agents using what goes with an install: the connectors recorded on it (they are kept
 * but disabled with the plugin, so their tools stop) and the plugin's platform skills and
 * agent templates on in the org through it (`follow`; by the platform id or an unpinned org
 * copy linked to it). Dependency installs it created go with it unless their own scope wants
 * them (Task 7: their components count too).
 */
async function visitPreviewComponents(
  t: KernelSchemaDb,
  orgId: string,
  state: PreviewState,
  itemId: string,
  rows: LedgerRow[],
  top: boolean,
  seen: Set<string>,
): Promise<void> {
  for (const c of rows) {
    // Every connector of the install, created here or taken back, is kept and disabled with
    // the plugin (a rollback's preview is not shown): it is not removed, and its users lose it
    if (c.kind === "connector") {
      if (top) state.kept.push({ kind: c.kind, ref: c.ref, reason: "disabled_with_plugin" });
      for (const a of state.agents.filter((x) => x.connectors.has(c.ref))) {
        state.use(a, c.kind, c.ref);
      }
      continue;
    }
    if (!c.created) {
      if (top) state.kept.push({ kind: c.kind, ref: c.ref, reason: "pre_existing" });
      continue;
    }
    if (c.kind === "plugin") {
      await visitPreviewDependency(t, orgId, state, c.ref, top, seen);
    }
  }
  await collectPlatformAgentUses(t, orgId, itemId, state.agents, state.use);
  await collectLostThemes(t, orgId, itemId, state.lostThemes);
}

export async function previewRemovalFlow(
  host: PluginInstallHost,
  orgId: string,
  row: PreviewRow,
  installId: string | null,
  lostContent: readonly string[] = [row.item_id],
): Promise<UninstallPreview> {
  const t = host.db;
  const ledger = (id: string) =>
    t
      .selectFrom("plugin_install_components")
      .select(["kind", "ref", "created"])
      .where("install_id", "=", id)
      .orderBy("kind")
      .orderBy("ref")
      .execute();
  const comps = (installId === null ? [] : await ledger(installId)).filter(
    (c) => c.kind !== "skill" && c.kind !== "agent_template",
  );
  const agents = await agentDefinitionRefs(t, orgId);
  const used = new Map<
    string,
    { id: string; name: string; uses: { kind: ComponentKind; ref: string }[] }
  >();
  const use = (a: { id: string; name: string }, kind: ComponentKind, ref: string) => {
    const e = used.get(a.id) ?? { id: a.id, name: a.name, uses: [] };
    if (!e.uses.some((u) => u.kind === kind && u.ref === ref)) e.uses.push({ kind, ref });
    used.set(a.id, e);
  };
  const kept: UninstallReport["kept"] = [];
  /** The themes that go off in the org with the install (and the dependencies it removes). */
  const lostThemes = new Map<string, Set<string>>();
  const state: PreviewState = { agents, kept, lostThemes, use, ledger };
  for (const itemId of lostContent) {
    await visitPreviewComponents(
      t,
      orgId,
      state,
      itemId,
      comps,
      true,
      new Set(installId === null ? [] : [installId]),
    );
  }
  const themes = await themesPreview(t, lostThemes);
  return {
    installId,
    name: row.name,
    version: row.version,
    components: comps.map((c) => ({ kind: c.kind, ref: c.ref, created: c.created })),
    kept,
    agents: [...used.values()]
      .map((a) => ({ ...a, uses: a.uses.sort((x, y) => x.ref.localeCompare(y.ref)) }))
      .sort((x, y) => x.id.localeCompare(y.id)),
    ...(themes !== undefined && { themes }),
  };
}

/**
 * The connectors, skills (selected, pinned, or in an inline sub-agent template) and agent
 * templates (`subagents.templates`) referenced by the current definitions of the org's live
 * agents.
 */
export async function collectAgentRefs(
  host: PluginInstallHost,
  orgId: string,
): Promise<DefinitionRefs> {
  const out: DefinitionRefs = { connectors: new Set(), skills: new Set(), templates: new Set() };
  for (const a of await agentDefinitionRefs(host.db, orgId)) {
    for (const x of a.connectors) out.connectors.add(x);
    for (const x of a.skills) out.skills.add(x);
    for (const x of a.templates) out.templates.add(x);
  }
  return out;
}
