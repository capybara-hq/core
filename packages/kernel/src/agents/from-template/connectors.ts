import {
  type AgentTemplate,
  type AgentTemplateConnector,
  type ConnectorTemplateFile,
  connectorToolKey,
} from "@capybara-hq/plugin-sdk";
import { connectorTemplateState } from "../../catalog/component-state.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import {
  connectorToolDisabled,
  type DisabledToolRef,
  type PendingConnector,
} from "../definition.js";
import { sanitizeEndpoint } from "../org-templates/validation.js";
import type { TemplateRow } from "../templates/types.js";
import { cutUtf16, type PlanItemRecorder, POLICY_RANK, pendingKeyOf } from "./types.js";

export interface OrgConnector {
  id: string;
  name: string;
  slug: string;
  tools: string[];
}

/**
 * Whether the org may see platform connector template `row`: usable (on) or offered in the org,
 * owned by it, or one it has made connectors from (they stay its own, also after the template is
 * removed). Anything else is not the org's to know about.
 */
async function visibleConnectorTemplate(
  db: KernelSchemaDb,
  orgId: string,
  row: { id: string; owner_org_id: string | null },
): Promise<boolean> {
  if (row.owner_org_id === orgId) return true;
  if ((await connectorTemplateState(db, orgId, row.id)) !== "absent") return true;
  const made = await db
    .selectFrom("connectors")
    .select("id")
    .where("org_id", "=", orgId)
    .where("platform_template_id", "=", row.id)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return made !== undefined;
}

/**
 * The platform connector template a `{ template }` entry names: `<plugin>:<id>` by its plugin's
 * catalog item; a bare `<id>` of the template's own plugin; otherwise a platform connector template
 * id (what "save as template" writes, P4-11). Only templates the org may see count
 * ({@link visibleConnectorTemplate}): one it may not is not found, so its name never reaches the
 * preview. A live row wins; a soft-deleted one (`deleted`) still names the org connectors made
 * from it, but nothing new can be made from it.
 */
async function connectorTemplateOf(
  db: KernelSchemaDb,
  orgId: string,
  ref: string,
  own: { plugin: string | null; catalogItemId: string | null },
): Promise<{ id: string; file: ConnectorTemplateFile; deleted: boolean } | null> {
  const base = db
    .selectFrom("platform_connector_templates as p")
    .innerJoin("catalog_items as c", "c.id", "p.catalog_item_id")
    .select(["p.id", "p.file", "p.owner_org_id", "p.deleted_at", "c.deleted_at as item_deleted_at"])
    // live first, then the most recently created
    .orderBy((eb) => eb.case().when("p.deleted_at", "is", null).then(0).else(1).end())
    .orderBy("p.created_at", "desc");
  type Row = Awaited<ReturnType<typeof base.execute>>[number];
  const firstVisible = async (rows: Row[]): Promise<Row | undefined> => {
    for (const r of rows) if (await visibleConnectorTemplate(db, orgId, r)) return r;
    return undefined;
  };
  const i = ref.indexOf(":");
  let row: Row | undefined;
  if (i > 0) {
    row = await firstVisible(
      await base
        .where("c.name", "=", ref.slice(0, i))
        .where("p.template_id", "=", ref.slice(i + 1))
        .execute(),
    );
  } else {
    if (own.catalogItemId !== null) {
      row = await firstVisible(
        await base
          .where("p.catalog_item_id", "=", own.catalogItemId)
          .where("p.template_id", "=", ref)
          .execute(),
      );
    }
    if (row === undefined && own.plugin !== null) {
      row = await firstVisible(
        await base.where("c.name", "=", own.plugin).where("p.template_id", "=", ref).execute(),
      );
    }
    row ??= await firstVisible(await base.where("p.id", "=", ref).execute());
  }
  if (row === undefined) return null;
  return {
    id: row.id,
    file: row.file as ConnectorTemplateFile,
    deleted: row.deleted_at !== null || row.item_deleted_at !== null,
  };
}

/** The org's live connectors made from platform connector template `id`, oldest first. */
async function connectorsFrom(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
): Promise<OrgConnector[]> {
  const rows = await db
    .selectFrom("connectors")
    .select(["id", "name", "slug"])
    .where("org_id", "=", orgId)
    .where("platform_template_id", "=", id)
    .where("deleted_at", "is", null)
    .orderBy("created_at")
    .orderBy("id")
    .execute();
  if (rows.length === 0) return [];
  const tools = await db
    .selectFrom("connector_tools")
    .select(["connector_id", "name"])
    .where(
      "connector_id",
      "in",
      rows.map((r) => r.id),
    )
    .orderBy("name")
    .execute();
  return rows.map((r) => ({
    ...r,
    tools: tools.filter((x) => x.connector_id === r.id).map((x) => x.name),
  }));
}

const labelOf = (file: ConnectorTemplateFile, fallback: string): string => {
  const name = file?.displayName?.en;
  return cutUtf16(typeof name === "string" && name.trim() !== "" ? name : fallback, 160);
};

interface ConnectorPlanState {
  disallowed: ReadonlySet<string>;
  disabled: DisabledToolRef[];
  pendingConnectors: PendingConnector[];
  slugs: Map<string, OrgConnector>;
  connectorPolicies: Record<string, "ask" | "deny">;
  item: PlanItemRecorder;
  dropped: string[];
}

function bindConnectorTools(
  first: OrgConnector,
  allowed: readonly string[],
  entry: Extract<AgentTemplateConnector, { template: string }>,
  key: string,
  state: ConnectorPlanState,
): void {
  for (const [name, p] of Object.entries(entry.policies ?? {})) {
    if (!allowed.includes(name)) {
      state.dropped.push(`connectors.${key}.policies.${name}`);
      continue;
    }
    const k = connectorToolKey(first.slug, name);
    const prev = state.connectorPolicies[k];
    if (prev === undefined || POLICY_RANK[p] > POLICY_RANK[prev]) state.connectorPolicies[k] = p;
  }
  // the bound connector's tools the entry leaves out (or the template disallows) are turned off;
  // a second entry on the same connector turns on what it names (the union of the entries)
  const prevOn = state.slugs.has(first.id)
    ? first.tools.filter((n) => !connectorToolDisabled(state.disabled, first.id, n))
    : [];
  const on = new Set([...prevOn, ...allowed]);
  const off = first.tools.filter((n) => !on.has(n));
  for (let idx = state.disabled.length - 1; idx >= 0; idx--) {
    const r = state.disabled[idx];
    if (r?.kind === "connector" && r.connectorId === first.id) state.disabled.splice(idx, 1);
  }
  if (off.length > 0) state.disabled.push({ kind: "connector", connectorId: first.id, tools: off });
  state.slugs.set(first.id, first);
}

async function planTemplateConnector(
  db: KernelSchemaDb,
  orgId: string,
  row: TemplateRow,
  entry: Extract<AgentTemplateConnector, { template: string }>,
  key: string,
  hasPolicies: boolean,
  state: ConnectorPlanState,
): Promise<void> {
  const ct = await connectorTemplateOf(db, orgId, entry.template, {
    plugin: row.plugin,
    catalogItemId: row.catalogItemId,
  });
  if (ct === null) {
    state.item("connector", entry.template, "unavailable", "template_not_found");
    return;
  }
  const label = labelOf(ct.file, entry.template);
  const pending = (reason: string) => {
    // nothing new can be made from a removed connector template
    if (ct.deleted) {
      state.item("connector", label, "unavailable", "template_not_found");
      return;
    }
    state.pendingConnectors.push({
      key,
      label,
      source: { template: ct.id },
      ...(entry.tools !== undefined && { tools: [...entry.tools] }),
      ...(hasPolicies && { policies: { ...entry.policies } }),
    });
    state.item("connector", label, "pending", reason);
  };
  const made = await connectorsFrom(db, orgId, ct.id);
  // the entry binds the org's oldest connector made from the template (P4-5 `several`)
  const first = made[0];
  if (first === undefined) {
    pending("no_connector");
    return;
  }
  let names = entry.tools === undefined ? first.tools : entry.tools;
  if (entry.tools !== undefined) {
    const present = entry.tools.filter((n) => first.tools.includes(n));
    if (present.length === 0) {
      // pending keeps every name: none is dropped
      pending("tools_missing");
      return;
    }
    for (const n of entry.tools) {
      if (!first.tools.includes(n)) state.dropped.push(`connectors.${key}.tools.${n}`);
    }
    names = present;
  }
  // `disallowedTools` naming its tools narrows it (P4-5)
  const allowed = names.filter((n) => !state.disallowed.has(connectorToolKey(first.slug, n)));
  if (allowed.length === 0) {
    // the connector is the org's, so it is on by default: its disallowed tools are turned off
    const off = first.tools.filter((n) => state.disallowed.has(connectorToolKey(first.slug, n)));
    if (off.length > 0 && !state.slugs.has(first.id)) {
      state.disabled.push({ kind: "connector", connectorId: first.id, tools: off });
    }
    state.item("connector", first.name, "unavailable", "disallowed");
    return;
  }
  bindConnectorTools(first, allowed, entry, key, state);
  state.item("connector", first.name, "carried", made.length > 1 ? "several" : undefined);
}

/** Resolves template `connectors` entries against the org's templates and connectors (P4-5, P4-6). */
export async function planConnectors(
  db: KernelSchemaDb,
  orgId: string,
  row: TemplateRow,
  t: AgentTemplate,
  disallowed: ReadonlySet<string>,
  disabled: DisabledToolRef[],
  item: PlanItemRecorder,
  dropped: string[],
): Promise<{
  pendingConnectors: PendingConnector[];
  slugs: Map<string, OrgConnector>;
  connectorPolicies: Record<string, "ask" | "deny">;
}> {
  const pendingConnectors: PendingConnector[] = [];
  const slugs = new Map<string, OrgConnector>();
  const connectorPolicies: Record<string, "ask" | "deny"> = {};
  const state: ConnectorPlanState = {
    disallowed,
    disabled,
    pendingConnectors,
    slugs,
    connectorPolicies,
    item,
    dropped,
  };
  for (const [i, entry] of (t.connectors ?? []).entries()) {
    const key = pendingKeyOf(i);
    const hasPolicies = entry.policies !== undefined && Object.keys(entry.policies).length > 0;
    if ("needs" in entry) {
      // ruling P4-11 on every path into a pending entry, a plugin's template included: no
      // userinfo, query or fragment (they may carry credentials); no http(s) URL, no entry
      const endpoint = sanitizeEndpoint(entry.needs.endpoint);
      if (endpoint === null) {
        item("connector", entry.needs.label, "unavailable", "invalid_endpoint");
        continue;
      }
      pendingConnectors.push({
        key,
        label: entry.needs.label,
        source: { needs: { ...entry.needs, endpoint, tools: [...entry.needs.tools] } },
        tools: [...entry.needs.tools],
        ...(hasPolicies && { policies: { ...entry.policies } }),
      });
      item("connector", entry.needs.label, "pending", "needs");
      continue;
    }
    await planTemplateConnector(db, orgId, row, entry, key, hasPolicies, state);
  }
  return { pendingConnectors, slugs, connectorPolicies };
}
