import type { Connector, ToolSpec } from "@capybara-hq/plugin-sdk";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import type { ExtensionHost } from "../../extensions/host.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { ConnectorAuth } from "../credentials.js";
import type { LoadedOrgConnector } from "./types.js";

/** First `connector@1` implementation matching `kind`, paired with its plugin name. */
export function findConnectorEntry(
  extensions: Pick<ExtensionRegistry, "list">,
  kind: string,
): { plugin: string; connector: Connector } | undefined {
  for (const { plugin, impl } of extensions.list("connector")) {
    const connector = impl as Connector;
    if (connector?.kind === kind) return { plugin, connector };
  }
  return undefined;
}

/**
 * The loaded connector implementation if it may serve this organization right now, with the
 * plugin that provides it (connector credential references are bound to that plugin).
 */
export async function findEnabledConnector(
  db: KernelDb,
  extensions: Pick<ExtensionRegistry, "list">,
  orgId: string,
  kind: string,
): Promise<{ plugin: string; connector: Connector } | undefined> {
  const entry = findConnectorEntry(extensions, kind);
  if (entry && (await isExtensionEnabled(db.db, orgId, entry.plugin))) return entry;
  return undefined;
}

/** Kinds implemented by currently loaded extensions, without opening a connector session. */
export function loadedConnectorKinds(extensions: Pick<ExtensionRegistry, "list">): string[] {
  return [...new Set(extensions.list("connector").map(({ impl }) => (impl as Connector).kind))];
}

/**
 * The connector kinds `orgId` can create connectors of: the `connector@1` implementations loaded
 * on this replica whose extension is enabled in the org (the first implementation of a kind, as
 * `findConnector` picks it), sorted by kind.
 */
export async function connectorKindsFor(
  host: Pick<ExtensionHost, "enabledPlugins">,
  extensions: Pick<ExtensionRegistry, "list">,
  orgId: string,
): Promise<{ kind: string; plugin: string }[]> {
  const enabled = await host.enabledPlugins(orgId);
  const out = new Map<string, string>();
  for (const e of extensions.list("connector")) {
    const kind = (e.impl as Connector | undefined)?.kind;
    if (typeof kind !== "string" || out.has(kind)) continue;
    out.set(kind, e.plugin);
  }
  return [...out]
    .filter(([, plugin]) => enabled.has(plugin))
    .map(([kind, plugin]) => ({ kind, plugin }))
    .sort((a, b) => a.kind.localeCompare(b.kind));
}

/** The org's connectors (live ones, sorted by slug) with their tool snapshots (by name). */
export async function loadOrgConnectors(
  db: KernelDb,
  orgId: string,
  _opts: { includeDeleted: false },
): Promise<LoadedOrgConnector[]> {
  const apps = await db
    .selectFrom("connectors")
    .select(["id", "slug", "connector", "auth", "status"])
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .orderBy("slug")
    .orderBy("id")
    .execute();
  if (apps.length === 0) return [];
  const toolRows = await db
    .selectFrom("connector_tools")
    .select([
      "connector_id",
      "name",
      "spec",
      "spec_hash",
      "status",
      "default_policy",
      "source",
      "missing_since",
    ])
    .where(
      "connector_id",
      "in",
      apps.map((a) => a.id),
    )
    .orderBy("name")
    .execute();
  return apps.map((a) => ({
    id: a.id,
    slug: a.slug,
    connector: a.connector,
    auth: a.auth as unknown as ConnectorAuth,
    status: a.status,
    tools: toolRows
      .filter((t) => t.connector_id === a.id)
      .map((t) => ({
        name: t.name,
        spec: t.spec as ToolSpec,
        specHash: t.spec_hash,
        status: t.status,
        defaultPolicy: t.default_policy,
        source: t.source,
        gone: t.missing_since !== null,
      })),
  }));
}
