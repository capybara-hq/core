import { AGENT_TEMPLATE_LIMITS, type AgentTemplateConnector } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { SaveAsOmission } from "./types.js";
import { endpointUrl, sanitizeEndpoint } from "./validation.js";

export interface ConnectorPolicyEntry {
  key: string;
  tool: string;
  policy: "ask" | "deny";
}

interface LiveConnectorRow {
  id: string;
  name: string;
  slug: string;
  connector: string;
  endpoint: unknown;
  template_id: string | null;
}

type PushConnector = (entry: AgentTemplateConnector, name: string, id?: string) => void;

function createConnectorPusher(
  connectors: AgentTemplateConnector[],
  omitted: SaveAsOmission[],
): PushConnector {
  const L = AGENT_TEMPLATE_LIMITS;
  return (entry, name, id) => {
    if (connectors.length >= L.connectors) {
      omitted.push({ kind: "connector", name, ...(id !== undefined && { id }), reason: "limit" });
      return;
    }
    let c = entry;
    // an entry names at most `connectorTools` tools, its `tools` and its policy keys together
    // (the SDK's limit): policies past that room are listed, never written
    if (c.policies !== undefined) {
      const named = "needs" in c ? c.needs.tools.length : (c.tools?.length ?? 0);
      const valid = Object.entries(c.policies).filter(
        ([tool]) => tool.trim() !== "" && [...tool].length <= 128,
      );
      const room = Math.max(0, L.connectorTools - named);
      for (const [tool] of valid.slice(room)) {
        omitted.push({
          kind: "tool_policy",
          name: tool,
          ...(id !== undefined && { id }),
          reason: "limit",
        });
      }
      const kept = valid.slice(0, room);
      const { policies: _all, ...rest } = c;
      c = kept.length > 0 ? { ...rest, policies: Object.fromEntries(kept) } : rest;
    }
    connectors.push(c);
  };
}

async function enabledConnectorTools(db: KernelSchemaDb, connectorId: string): Promise<string[]> {
  return (
    await db
      .selectFrom("connector_tools")
      .select("name")
      .where("connector_id", "=", connectorId)
      .where("status", "=", "enabled")
      .orderBy("name")
      .execute()
  ).map((x) => x.name);
}

async function mapLiveConnector(
  db: KernelSchemaDb,
  c: LiveConnectorRow,
  off: readonly string[],
  policiesOf: (slug: string) => { policies?: Record<string, "ask" | "deny"> },
  pushConnector: PushConnector,
  omitted: SaveAsOmission[],
): Promise<void> {
  const L = AGENT_TEMPLATE_LIMITS;
  // some tools off: the entry names the connector's enabled tools that stay on
  const named =
    off.length === 0
      ? null
      : (await enabledConnectorTools(db, c.id))
          .filter((n) => !off.includes(n))
          .slice(0, L.connectorTools);
  if (c.template_id !== null) {
    // only the platform connector template is recorded, not this connector: creating an agent
    // from the template rebinds the entry to the org's oldest connector made from that
    // template (P4-5 `several`), which may be another one than this
    pushConnector(
      {
        template: c.template_id,
        ...(named !== null && { tools: named }),
        ...policiesOf(c.slug),
      },
      c.name,
      c.id,
    );
    return;
  }
  if (c.connector !== "mcp" && c.connector !== "openapi") {
    omitted.push({ kind: "connector", name: c.name, id: c.id, reason: "unsupported_protocol" });
    return;
  }
  const endpoint = endpointUrl(c.endpoint);
  if (endpoint === null) {
    omitted.push({ kind: "connector", name: c.name, id: c.id, reason: "no_endpoint" });
    return;
  }
  const enabled = named ?? (await enabledConnectorTools(db, c.id)).slice(0, L.connectorTools);
  pushConnector(
    {
      needs: {
        protocol: c.connector,
        endpoint,
        tools: enabled.filter((t) => t.length <= 128),
        label: [...c.name].slice(0, 80).join(""),
      },
      ...policiesOf(c.slug),
    },
    c.name,
    c.id,
  );
}

function appendPendingConnectors(
  pending: unknown,
  pushConnector: PushConnector,
  omitted: SaveAsOmission[],
): void {
  for (const p of Array.isArray(pending) ? pending : []) {
    const e = p as {
      label?: string;
      source?: { template?: string; needs?: AgentTemplateConnector & object };
      tools?: string[];
      policies?: Record<string, "ask" | "deny">;
    };
    const pendingPolicies =
      e.policies !== null && typeof e.policies === "object" && Object.keys(e.policies).length > 0
        ? { policies: { ...e.policies } }
        : {};
    const label = typeof e.label === "string" ? e.label : "";
    if (typeof e.source?.template === "string") {
      pushConnector(
        {
          template: e.source.template,
          ...(Array.isArray(e.tools) && { tools: e.tools }),
          ...pendingPolicies,
        },
        label,
      );
    } else if (e.source?.needs !== undefined) {
      const n = e.source.needs as unknown as {
        protocol: "mcp" | "openapi";
        endpoint: string;
        tools: string[];
        label: string;
      };
      const endpoint = sanitizeEndpoint(n.endpoint);
      if (endpoint === null) {
        omitted.push({ kind: "connector", name: label, reason: "no_endpoint" });
        continue;
      }
      pushConnector({ needs: { ...n, endpoint }, ...pendingPolicies }, label);
    }
  }
}

/**
 * Extracts template connector entries from the agent's live connectors and pending connectors
 * (ruling P4-11), reporting omitted connectors and tool policies.
 */
export async function extractConnectorEntries(
  db: KernelSchemaDb,
  orgId: string,
  connectorRefs: readonly { connectorId: string; off: string[] }[],
  connectorPolicies: ReadonlyMap<string, ConnectorPolicyEntry[]>,
  pending: unknown,
  omitted: SaveAsOmission[],
): Promise<AgentTemplateConnector[]> {
  const connectors: AgentTemplateConnector[] = [];
  const pushConnector = createConnectorPusher(connectors, omitted);
  const usedSlugs = new Set<string>();
  const policiesOf = (slug: string): { policies?: Record<string, "ask" | "deny"> } => {
    const list = connectorPolicies.get(slug) ?? [];
    if (list.length === 0) return {};
    usedSlugs.add(slug);
    // capped with the entry's tools when it is pushed
    return { policies: Object.fromEntries(list.map((p) => [p.tool, p.policy] as const)) };
  };

  const ids = [...new Set(connectorRefs.map((r) => r.connectorId))];
  const rows =
    ids.length === 0
      ? []
      : await db
          .selectFrom("connectors as c")
          .leftJoin("platform_connector_templates as p", (j) =>
            j.onRef("p.id", "=", "c.platform_template_id").on("p.deleted_at", "is", null),
          )
          .select(["c.id", "c.name", "c.slug", "c.connector", "c.endpoint", "p.id as template_id"])
          .where("c.org_id", "=", orgId)
          .where("c.deleted_at", "is", null)
          .where("c.id", "in", ids)
          .execute();
  const connectorById = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    const c = connectorById.get(id);
    if (!c) {
      omitted.push({ kind: "connector", name: id, id, reason: "unavailable" });
      continue;
    }
    const off = connectorRefs.find((r) => r.connectorId === id)?.off ?? [];
    await mapLiveConnector(db, c, off, policiesOf, pushConnector, omitted);
  }
  // a policy of a connector the template does not carry (left out above) cannot go anywhere
  for (const [slug, list] of connectorPolicies) {
    if (usedSlugs.has(slug)) continue;
    for (const p of list) {
      omitted.push({ kind: "tool_policy", name: p.key, reason: "connector_tool" });
    }
  }
  appendPendingConnectors(pending, pushConnector, omitted);
  return connectors;
}
