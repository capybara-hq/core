import { connectorToolKey, type ToolSpec } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { type RequestableFields, requestableSubjects } from "../../catalog/enable-requests.js";
import { targetKey } from "../../catalog/enable-targets.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { ConnectionGuideState, GuideAck } from "../../extensions/plugin-guides.js";
import { audit } from "../../identity/audit.js";
import type { OrgRole } from "../../orgs/roles.js";
import { UUID_RE } from "../../ui/registry.js";
import { type ConnectorSetup, connectorSetups } from "../connector-setup.js";
import type { ConnectorAuth } from "../credentials.js";
import { toolIssue } from "../drift.js";
import { endpointView } from "../endpoint.js";
import type { ToolPolicy } from "../registry.js";
import { notFound, readConnectorRow } from "./helpers.js";
import type {
  ConnectorDetail,
  ConnectorRow,
  ConnectorSummary,
  ConnectorsHost,
  ConnectorToolView,
  ToolSource,
  ToolStatus,
} from "./types.js";

interface SelectedToolRow {
  name: string;
  spec: unknown;
  spec_hash: string;
  status: ToolStatus;
  default_policy: ToolPolicy;
  source: ToolSource;
  policy_source: "derived" | "template";
  missing_since: Date | null;
  reviewed_at: Date | null;
  pending_spec: unknown;
  pending_spec_hash: string | null;
  pending_source: ToolSource | null;
}

export function buildConnectorSummary(r: ConnectorRow, setup: ConnectorSetup): ConnectorSummary {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    connector: r.connector,
    // A large text (such as an OpenAPI document) is not echoed in full: see endpoint.ts.
    endpoint: endpointView(r.endpoint),
    auth: r.auth as unknown as ConnectorAuth,
    status: r.status,
    setup,
    platformTemplateId: r.platform_template_id ?? null,
    catalogItemId: r.catalog_item_id ?? null,
    git: r.git_hosts !== null && r.git_hosts.length > 0 ? { hosts: r.git_hosts } : null,
    useForGit: r.use_for_git,
    gitPushPolicy: r.git_push_policy,
    description: r.description ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toConnectorToolView(slug: string, t: SelectedToolRow): ConnectorToolView {
  const spec = t.spec as ToolSpec;
  const next = t.pending_spec as ToolSpec | null;
  return {
    name: t.name,
    key: connectorToolKey(slug, t.name),
    title: typeof spec.title === "string" ? spec.title : null,
    description: spec.description,
    inputSchema: spec.inputSchema,
    annotations: spec.annotations ?? null,
    connectorData: spec.connectorData ?? null,
    status: t.status,
    defaultPolicy: t.default_policy,
    specHash: t.spec_hash,
    issue: toolIssue(slug, next ?? spec),
    source: t.source,
    policySource: t.policy_source,
    missing: t.missing_since !== null,
    reviewedAt: t.reviewed_at,
    pending:
      next && t.pending_spec_hash !== null
        ? {
            description: next.description,
            inputSchema: next.inputSchema,
            annotations: next.annotations ?? null,
            connectorData: next.connectorData ?? null,
            specHash: t.pending_spec_hash,
            source: t.pending_source ?? t.source,
          }
        : null,
  };
}

export async function readConnectorDetail(
  host: ConnectorsHost,
  db: KernelSchemaDb,
  orgId: string,
  connectorId: string,
  viewerAccountId: string,
): Promise<ConnectorDetail> {
  const r = await readConnectorRow(db, orgId, connectorId);
  const tools = await db
    .selectFrom("connector_tools")
    .select([
      "name",
      "spec",
      "spec_hash",
      "status",
      "default_policy",
      "source",
      "policy_source",
      "missing_since",
      "reviewed_at",
      "pending_spec",
      "pending_spec_hash",
      "pending_source",
    ])
    .where("connector_id", "=", connectorId)
    .orderBy("name")
    .execute();
  const s = buildConnectorSummary(r, await host.setupOf(orgId, r));
  const auth = s.auth;
  const status = await host.credentials.status(orgId, connectorId, auth, viewerAccountId);
  return {
    ...s,
    tools: tools.map((t) => toConnectorToolView(r.slug, t)),
    credential: { ownership: auth.type === "none" ? null : auth.ownership, status },
  };
}

/**
 * Reads setup guide fields of the org's connectors (`setupGuide`, `guideDrift`; spec
 * 2026-11-09-setup-guides-v2-design.md §9.3, §11), resolved through each connector's platform
 * template to its item's guide; custom connectors get nulls.
 */
export async function readGuideStates(
  host: ConnectorsHost,
  org: { orgId: string; role: OrgRole },
  connectorIds: string[],
): Promise<Map<string, ConnectionGuideState>> {
  if (connectorIds.length === 0) return new Map();
  const rows = await host.db
    .selectFrom("connectors as c")
    .leftJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
    .select(["c.id", "c.guide_ack", "t.catalog_item_id", "t.template_id"])
    .where("c.org_id", "=", org.orgId)
    .where("c.id", "in", [...new Set(connectorIds)])
    .where("c.deleted_at", "is", null)
    .execute();
  return host.guides.connectorStates(
    rows.map((r) => ({
      id: r.id,
      itemId: r.catalog_item_id ?? null,
      templateId: r.template_id ?? null,
      guideAck: r.guide_ack ?? null,
    })),
    org,
  );
}

/**
 * Records that the admin updated the external app to match the template's current setup guide
 * (`"I have updated the app"`). Fails with 409 `connector.guide_changed` if the template guide
 * moved on since `hash` was displayed.
 */
export async function ackGuideFlow(
  host: ConnectorsHost,
  org: { orgId: string; role: OrgRole },
  connectorId: string,
  hash: string,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<ConnectorDetail> {
  const ack = await host.currentGuide(org, connectorId);
  if (ack.hash !== hash) {
    throw new ApiError(
      "connector.guide_changed",
      "The connector template's setup guide changed since it was shown; review the new guide first",
    );
  }
  return host.ackIn(org.orgId, connectorId, ack, actorAccountId, actorTokenId, auditDetail);
}

/**
 * Reads the setup guide a template connector would be acknowledged with now (the template's guide
 * in its item's latest version, with its admin drift hash).
 */
export async function readCurrentGuide(
  host: ConnectorsHost,
  org: { orgId: string; role: OrgRole },
  connectorId: string,
): Promise<GuideAck> {
  const r = await host.db
    .selectFrom("connectors as c")
    .leftJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
    .select(["c.id", "t.catalog_item_id", "t.template_id"])
    .where("c.id", "=", connectorId)
    .where("c.org_id", "=", org.orgId)
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  if (!r) throw notFound();
  const ack =
    r.catalog_item_id && r.template_id
      ? // The guide read's visibility: an item the org's catalog does not show has no guide.
        await host.guides.templateAck(r.catalog_item_id, r.template_id, org)
      : null;
  if (ack === null) {
    throw new ApiError("catalog.guide_not_found", "The connector has no template setup guide");
  }
  return ack;
}

/** Updates `guide_ack` and writes the audit event under the org lock. */
export async function ackGuideInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  ack: GuideAck,
  actorAccountId: string,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<ConnectorDetail> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.manage");
  const updated = await t
    .updateTable("connectors")
    .set({ guide_ack: JSON.stringify(ack), updated_at: sql<Date>`now()` })
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .returning("id")
    .executeTakeFirst();
  if (!updated) throw notFound();
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.guide_confirmed",
    target: connectorId,
    detail: { ...auditDetail, guideId: ack.guideId, version: ack.version },
  });
  return host.detail(t, orgId, connectorId, actorAccountId);
}

/** Lists the org's non-deleted connectors ordered by creation time. */
export async function listConnectors(
  host: ConnectorsHost,
  orgId: string,
): Promise<ConnectorSummary[]> {
  const rows = await host.db
    .selectFrom("connectors")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .orderBy("created_at")
    .orderBy("id")
    .execute();
  const setups = await connectorSetups(
    host.credentials,
    orgId,
    rows.map((r) => ({ id: r.id, auth: r.auth as unknown as ConnectorAuth })),
  );
  return rows.map((r) => buildConnectorSummary(r, setups.get(r.id) ?? "needs_config"));
}

/**
 * Returns the picker projection of disabled connectors `ids` for a reader of `role` (which ones
 * can be requested to turn on and any pending request id).
 */
export async function listRequestable(
  host: ConnectorsHost,
  orgId: string,
  role: OrgRole,
  ids: readonly string[],
): Promise<Map<string, RequestableFields>> {
  const fields = await requestableSubjects(
    host.db,
    orgId,
    role,
    ids.map((id) => ({ kind: "connector" as const, id })),
  );
  const out = new Map<string, RequestableFields>();
  for (const id of ids) {
    const f = fields.get(targetKey({ kind: "connector", id }));
    if (f !== undefined) out.set(id, f);
  }
  return out;
}

/** Resolves where a live connector of the org takes its icon from (platform template and plugin). */
export async function readIconRef(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
): Promise<{ templateId: string | null; itemId: string | null }> {
  if (!UUID_RE.test(connectorId)) throw notFound();
  const r = await readConnectorRow(host.db, orgId, connectorId);
  return { templateId: r.platform_template_id ?? null, itemId: r.catalog_item_id ?? null };
}
