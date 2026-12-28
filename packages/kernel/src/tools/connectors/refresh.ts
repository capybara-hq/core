import type { ToolSpec } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { firstOrgOwner } from "../../orgs/org-owner.js";
import { canonicalJson } from "../canonical-json.js";
import { CONNECTOR_TOOLS_JOB, type ConnectorToolsJobData } from "../connector-tools-jobs.js";
import { type ConnectorAuth, CredentialMissing } from "../credentials.js";
import {
  type DriftChanges,
  type SnapshotRow,
  snapshot,
  type ToolIssue,
  toolIssue,
} from "../drift.js";
import { policyFromAnnotations } from "../registry.js";
import { fail, readConnectorRow } from "./helpers.js";
import type {
  ConnectorDetail,
  ConnectorRow,
  ConnectorsHost,
  ToolSource,
  ToolStatus,
} from "./types.js";

/**
 * Re-lists tools and applies drift comparison rules (`drift.ts`): added or modified tools become
 * pending review, removed tools are disabled, and a connector with no prior snapshot enables its
 * first snapshot directly. `trigger: "first_connect"` requires only `connectors.use`.
 */
export async function refreshConnectorFlow(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  actorTokenId?: string,
  opts: { trigger?: "first_connect"; auditDetail?: Record<string, unknown> } = {},
): Promise<{ connector: ConnectorDetail; issues: ToolIssue[]; changes: DriftChanges }> {
  const app = await readConnectorRow(host.db, orgId, connectorId);
  const auth = app.auth as unknown as ConnectorAuth;
  const { specs, resources } = await host.drift.listTools(
    orgId,
    app.connector,
    app.endpoint,
    (connector) =>
      host.credentials.injection(orgId, connectorId, auth, actorAccountId, {
        operation: "catalog",
        connector,
        endpoint: app.endpoint,
      }),
    { connectorId },
    (last, connector) =>
      host.credentials.onUnauthorized(orgId, connectorId, auth, actorAccountId, last, {
        operation: "catalog",
        connector,
        endpoint: app.endpoint,
      }),
  );
  const { rows, issues } = snapshot(app.slug, specs, resources);

  return host.refreshIn(
    orgId,
    connectorId,
    actorAccountId,
    actorTokenId,
    opts,
    app.endpoint,
    rows,
    issues,
  );
}

/** Org-locked compare-and-write for `refresh`. */
export async function refreshInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  actorTokenId: string | undefined,
  opts: { trigger?: "first_connect"; auditDetail?: Record<string, unknown> },
  listedEndpoint: unknown,
  rows: SnapshotRow[],
  issues: ToolIssue[],
): Promise<{ connector: ConnectorDetail; issues: ToolIssue[]; changes: DriftChanges }> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(
    orgId,
    actorAccountId,
    opts.trigger === "first_connect" ? "connectors.use" : "connectors.manage",
  );
  const app = await readConnectorRow(t, orgId, connectorId, true);
  if (canonicalJson(app.endpoint) !== canonicalJson(listedEndpoint)) {
    throw new ApiError(
      "conflict",
      "The connector endpoint changed during the refresh. Retry the refresh.",
    );
  }
  const changes = await host.drift.apply(app, rows);
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.tools_refreshed",
    target: connectorId,
    detail: { ...changes, ...(opts.trigger && { trigger: opts.trigger }), ...opts.auditDetail },
  });
  return {
    connector: await host.detail(t, orgId, connectorId, actorAccountId),
    issues,
    changes,
  };
}

/**
 * Consumer of a `connector-tools-list` job (`ConnectorToolsProcessor`): lists the connector's
 * tools and applies them with the same compare-and-write as `refresh`, acting as the kernel.
 */
export async function listToolsForJobFlow(
  host: ConnectorsHost,
  data: ConnectorToolsJobData,
): Promise<"listed" | "skipped"> {
  const { orgId, connectorId, accountId } = data;
  const app = await host.db
    .selectFrom("connectors")
    .selectAll()
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (app?.status !== "active") return "skipped";
  const auth = app.auth as unknown as ConnectorAuth;
  const personal = auth.type !== "none" && auth.ownership === "personal";
  if (personal && accountId === undefined) return "skipped";
  if ((await host.setupOf(orgId, app)) === "needs_config") return "skipped";
  // A personal credential belongs to that member; an org credential needs an account id only
  // nominally: the creator, else the org's owner.
  const as = accountId ?? app.created_by ?? (await firstOrgOwner(host.db, orgId));
  if (as === undefined) return "skipped";
  let listed: { specs: unknown; resources: boolean };
  try {
    listed = await host.drift.listTools(
      orgId,
      app.connector,
      app.endpoint,
      (connector) =>
        host.credentials.injection(orgId, connectorId, auth, as, {
          operation: "catalog",
          connector,
          endpoint: app.endpoint,
        }),
      { connectorId, job: CONNECTOR_TOOLS_JOB },
      (last, connector) =>
        host.credentials.onUnauthorized(orgId, connectorId, auth, as, last, {
          operation: "catalog",
          connector,
          endpoint: app.endpoint,
        }),
    );
  } catch (e) {
    if (e instanceof CredentialMissing) return "skipped";
    throw e;
  }
  const { rows } = snapshot(app.slug, listed.specs, listed.resources);
  return (await host.storeListedIn(orgId, connectorId, app.endpoint, rows, accountId))
    ? "listed"
    : "skipped";
}

/** Org-locked persistence for `listToolsForJob`; returns false if the connector changed or stopped. */
export async function storeListedInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  listedEndpoint: unknown,
  rows: SnapshotRow[],
  accountId: string | undefined,
): Promise<boolean> {
  const t = host.db;
  if (!(await host.orgLock.tryLock(orgId))) return false;
  const locked = await t
    .selectFrom("connectors")
    .selectAll()
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  // Switched off or lost its input since listing: write nothing (a later save owes a job).
  if (locked?.status !== "active") return false;
  if (canonicalJson(locked.endpoint) !== canonicalJson(listedEndpoint)) return false;
  if ((await host.setupOf(orgId, locked)) !== "ready") return false;
  const changes = await host.drift.apply(locked, rows);
  await audit(t, {
    orgId,
    action: "connector.tools_refreshed",
    target: connectorId,
    detail: { ...changes, trigger: "job", ...(accountId !== undefined && { accountId }) },
  });
  return true;
}

interface ReviewableToolRow {
  status: ToolStatus;
  source: ToolSource;
  spec: unknown;
  policy_source: "derived" | "template";
  pending_spec: unknown;
  pending_spec_hash: string | null;
  pending_source: ToolSource | null;
  reviewed_at: Date | null;
  missing_since: Date | null;
}

function buildReviewToolUpdate(
  action: "approve" | "reject",
  app: ConnectorRow,
  name: string,
  tool: ReviewableToolRow,
  next: ToolSpec,
  nextSource: ToolSource,
) {
  const common = {
    pending_spec: null,
    pending_spec_hash: null,
    pending_source: null,
    // Rejecting a never-reviewed tool does not mark it as reviewed (`reviewed_at` stays null so it
    // cannot be enabled via PATCH later).
    ...((action === "approve" || tool.reviewed_at !== null) && {
      reviewed_at: sql<Date>`now()`,
    }),
  };
  if (action !== "approve") {
    return { status: "disabled" as const, ...common };
  }
  const rederive = tool.policy_source === "derived" || nextSource !== tool.source;
  const templatePolicy = app.template_tool_policies?.[name];
  const declaration = templatePolicy ?? policyFromAnnotations(next.annotations);
  const policySource = templatePolicy === undefined ? ("derived" as const) : ("template" as const);
  return {
    status: "enabled" as const,
    ...(tool.pending_spec_hash !== null && {
      spec: JSON.stringify(next),
      spec_hash: tool.pending_spec_hash,
      source: nextSource,
    }),
    ...(rederive && {
      default_policy: declaration,
      policy_source: policySource,
    }),
    ...common,
  };
}

/**
 * Reviews a tool pending review (`connectors.manage`, spec 7.3): `approve` adopts any pending
 * definition and enables the tool; `reject` disables it and drops the pending definition.
 */
export async function reviewToolInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  name: string,
  action: "approve" | "reject",
  actorAccountId: string,
  actorTokenId?: string,
): Promise<ConnectorDetail> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.manage");
  const app = await readConnectorRow(t, orgId, connectorId, true);
  const tool = await t
    .selectFrom("connector_tools")
    .select([
      "status",
      "source",
      "spec",
      "policy_source",
      "pending_spec",
      "pending_spec_hash",
      "pending_source",
      "reviewed_at",
      "missing_since",
    ])
    .where("connector_id", "=", connectorId)
    .where("name", "=", name)
    .forUpdate()
    .executeTakeFirst();
  if (!tool) throw new ApiError("connector.tool_not_found", "Tool not found in this connector");
  // Reviewable when pending_review, carrying a pending definition, or never reviewed (e.g. a
  // previously rejected new tool); missing tools cannot be reviewed.
  const reviewable =
    tool.status === "pending_review" ||
    tool.pending_spec_hash !== null ||
    tool.reviewed_at === null;
  if (!reviewable || tool.missing_since !== null) {
    throw new ApiError("connector.tool_not_pending", "Tool is not pending review");
  }
  const next = (tool.pending_spec ?? tool.spec) as ToolSpec;
  const nextSource = tool.pending_source ?? tool.source;
  if (action === "approve") {
    const issue = toolIssue(app.slug, next);
    if (issue) throw fail("action", issue);
  }
  await t
    .updateTable("connector_tools")
    .set(buildReviewToolUpdate(action, app, name, tool, next, nextSource))
    .where("connector_id", "=", connectorId)
    .where("name", "=", name)
    .execute();
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.tool_reviewed",
    target: connectorId,
    detail: { tool: name, action },
  });
  return host.detail(t, orgId, connectorId, actorAccountId);
}
