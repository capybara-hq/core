import type { ToolSpec } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { settleEnableRequests } from "../../catalog/enable-requests.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { publishCapabilities } from "../../invalidation/audiences.js";
import { type ConnectorAuth, isOAuth } from "../credentials.js";
import { toolIssue } from "../drift.js";
import { destinationChanged, mergeEditableEndpoint } from "../editable-endpoint.js";
import type { ToolPolicy } from "../registry.js";
import {
  assertGitPushSettable,
  assertKindAvailable,
  destinationWideningRefused,
  fail,
  isObj,
  oweStaleEndpointListCore,
  ownDescription,
  parseEndpoint,
  readConnectorRow,
} from "./helpers.js";
import type {
  ConnectorDetail,
  ConnectorRow,
  ConnectorsHost,
  ToolStatus,
  UpdateConnectorInput,
} from "./types.js";

interface LockedToolRow {
  name: string;
  spec: unknown;
  status: ToolStatus;
  default_policy: ToolPolicy;
  missing_since: Date | null;
  pending_spec_hash: string | null;
  reviewed_at: Date | null;
}

interface EndpointPatchResult {
  endpoint: unknown;
  changed: string[];
  destinationChanged: boolean;
}

interface ValidationProblem {
  path: string;
  message: string;
}

type ToolChangeEntry = [string, { status?: "enabled" | "disabled" | undefined }];

function validateEnableToolChange(
  connectorId: string,
  slug: string,
  name: string,
  c: LockedToolRow,
): ValidationProblem | undefined {
  const path = `tools.${name}.status`;
  // Pending tools (new or drifted) must go through the review endpoint; enabling directly would
  // bypass review or expose the stale definition to the model.
  if (c.status === "pending_review" || c.pending_spec_hash !== null) {
    return {
      path,
      message: `Tool is pending review; approve it with POST /connectors/${connectorId}/tools/${name}/review`,
    };
  }
  if (c.missing_since !== null) {
    return { path, message: "The connector no longer provides this tool" };
  }
  // Never-reviewed tools (e.g. rejected new tools) cannot skip review via PATCH.
  if (c.reviewed_at === null) {
    return {
      path,
      message: `Tool has never been reviewed; approve it with POST /connectors/${connectorId}/tools/${name}/review`,
    };
  }
  const issue = toolIssue(slug, c.spec as ToolSpec);
  return issue ? { path, message: issue } : undefined;
}

function validateUpdateProblems(
  connectorId: string,
  app: ConnectorRow,
  appAuth: ConnectorAuth,
  byName: Map<string, LockedToolRow>,
  toolChanges: ToolChangeEntry[],
  useForGit: boolean | undefined,
): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  for (const [name, change] of toolChanges) {
    const c = byName.get(name);
    if (!c) {
      problems.push({ path: `tools.${name}`, message: "No such tool in this connector" });
      continue;
    }
    if (change.status === "enabled") {
      const problem = validateEnableToolChange(connectorId, app.slug, name, c);
      if (problem) problems.push(problem);
    }
  }
  if (useForGit === true) {
    if (appAuth.type === "none" || appAuth.ownership !== "org") {
      problems.push({
        path: "useForGit",
        message:
          "Only an org-credential connector can be used for git; members' own connections always are",
      });
    } else if (app.git_hosts === null || app.git_hosts.length === 0) {
      problems.push({ path: "useForGit", message: "This connector declares no git hosts" });
    }
  }
  return problems;
}

async function clearDestinationCredentials(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  appAuth: ConnectorAuth,
): Promise<("tokens" | "member" | "client")[]> {
  // Tokens issued for another destination and members' static credentials are never sent to the
  // new destination; a DCR or MCP-discovered client goes too; manual fixed-endpoint clients and
  // org static credentials stay because the admin chose the new destination.
  const cleared: ("tokens" | "member" | "client")[] = [];
  if (isOAuth(appAuth)) {
    await host.credentials.clearOAuthTokens(orgId, connectorId);
    cleared.push("tokens");
    if (
      appAuth.type === "oauth_code" &&
      (appAuth.client === "dcr" || appAuth.discovery === "mcp")
    ) {
      await host.credentials.clearOAuthClient(orgId, connectorId);
      cleared.push("client");
    }
  } else if (appAuth.type !== "none" && appAuth.ownership === "personal") {
    await host.credentials.clearMemberCredentials(orgId, connectorId);
    cleared.push("member");
  }
  return cleared;
}

async function applyConnectorRowUpdate(
  t: KernelSchemaDb,
  orgId: string,
  connectorId: string,
  patch: UpdateConnectorInput,
  gitChanged: boolean,
  description: string | null | undefined,
  descriptionChanged: boolean,
  ep: EndpointPatchResult | undefined,
): Promise<void> {
  if (
    patch.name === undefined &&
    patch.status === undefined &&
    !gitChanged &&
    !descriptionChanged &&
    ep === undefined
  ) {
    return;
  }
  await t
    .updateTable("connectors")
    .set({
      ...(patch.name !== undefined && { name: patch.name }),
      // An explicit status change is the org's own decision: a plugin switch-off no longer owns
      // this connector, so a later switch-on must not turn it back on.
      ...(patch.status !== undefined && {
        status: patch.status,
        disabled_by_plugin_id: null,
      }),
      ...(gitChanged && { use_for_git: patch.useForGit === true }),
      ...(descriptionChanged && { description }),
      ...(ep !== undefined && {
        endpoint: JSON.stringify(ep.endpoint),
        endpoint_changed_at: sql<Date>`clock_timestamp()`,
      }),
      updated_at: sql`now()`,
    })
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .execute();
}

async function applyToolStatusChanges(
  t: KernelSchemaDb,
  connectorId: string,
  toolChanges: ToolChangeEntry[],
): Promise<void> {
  for (const [name, change] of toolChanges) {
    if (change.status === undefined) continue;
    await t
      .updateTable("connector_tools")
      .set({ status: change.status })
      .where("connector_id", "=", connectorId)
      .where("name", "=", name)
      .execute();
  }
}

async function applyUpdatePostEffects(
  host: ConnectorsHost,
  t: KernelSchemaDb,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  actorTokenId: string | undefined,
  app: ConnectorRow,
  patch: UpdateConnectorInput,
  gitChanged: boolean,
  ep: EndpointPatchResult | undefined,
): Promise<void> {
  if (patch.status === "disabled" || gitChanged || ep?.destinationChanged) {
    host.egress.fenceAfterCommit({ orgId, connectorId });
  }
  if (patch.status !== undefined && patch.status !== app.status) {
    publishCapabilities(host.hints, [orgId]);
  }
  // Switched back on: settle pending enable requests for this connector.
  if (patch.status === "active" && app.status === "disabled") {
    await settleEnableRequests(
      t,
      host.hints,
      orgId,
      { kind: "connector", id: connectorId },
      actorAccountId,
      { ...(actorTokenId !== undefined && { actorTokenId }) },
    );
  }
}

function buildUpdateAuditDetail(
  app: ConnectorRow,
  patch: UpdateConnectorInput,
  gitChanged: boolean,
  description: string | null | undefined,
  descriptionChanged: boolean,
  toolChanges: ToolChangeEntry[],
  ep: EndpointPatchResult | undefined,
  cleared: ("tokens" | "member" | "client")[],
  auditDetail: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...auditDetail,
    ...(patch.name !== undefined && { name: { from: app.name, to: patch.name } }),
    ...(patch.status !== undefined && { status: { from: app.status, to: patch.status } }),
    ...(gitChanged && { useForGit: { from: app.use_for_git, to: patch.useForGit } }),
    ...(descriptionChanged && { description: { from: app.description, to: description } }),
    ...(toolChanges.length > 0 && { tools: Object.fromEntries(toolChanges) }),
    // Record changed paths only, never their values (a header may carry a tenant key).
    ...(ep !== undefined && { endpoint: ep.changed }),
    ...(cleared.length > 0 && { credentialsCleared: cleared }),
  };
}

async function oweUpdatedEndpointTools(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  app: ConnectorRow,
  appAuth: ConnectorAuth,
): Promise<void> {
  // List the new endpoint's tools after commit (no outbound call inside the transaction).
  const personal = appAuth.type !== "none" && appAuth.ownership === "personal";
  if (!personal && (await host.setupOf(orgId, app)) === "ready") {
    await host.oweToolList(orgId, connectorId, "endpoint_changed");
  }
}

/**
 * Computes the endpoint produced by a PATCH (only for a connector made from a live platform
 * connector template, and only at paths listed in its current `editableEndpoint`). Returns
 * undefined when nothing changes.
 */
export async function computeEndpointChange(
  host: ConnectorsHost,
  t: KernelSchemaDb,
  app: ConnectorRow,
  given: Record<string, unknown>,
): Promise<EndpointPatchResult | undefined> {
  const template =
    app.platform_template_id === null
      ? undefined
      : await t
          .selectFrom("platform_connector_templates")
          .select("file")
          .where("id", "=", app.platform_template_id)
          .where("deleted_at", "is", null)
          .executeTakeFirst();
  if (template === undefined) {
    throw fail(
      "endpoint",
      "Only a connector made from a connector template has editable endpoint fields; create a new connector for another endpoint",
    );
  }
  const file = template.file as { template?: { editableEndpoint?: string[] } };
  const merged = mergeEditableEndpoint(
    app.endpoint,
    file.template?.editableEndpoint ?? [],
    given,
    "",
  );
  await assertKindAvailable(host, app.org_id, app.connector);
  const endpoint = parseEndpoint(host.registry, app.connector, merged.endpoint);
  const auth = app.auth as unknown as ConnectorAuth;
  if (auth.type === "oauth_code" && auth.discovery === "mcp") {
    if (!isObj(endpoint) || typeof endpoint.url !== "string") {
      throw fail("endpoint.url", "MCP OAuth discovery needs an endpoint URL");
    }
  }
  if (JSON.stringify(endpoint) === JSON.stringify(app.endpoint)) return undefined;
  return {
    endpoint,
    changed: merged.changed,
    destinationChanged: destinationChanged(app.endpoint, endpoint),
  };
}

/**
 * Renames, switches on/off, updates tool availability, updates `useForGit` / `description`, and
 * applies editable endpoint changes on a template connector under the org lock.
 */
export async function updateConnectorInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  patch: UpdateConnectorInput,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
  onlyNarrows = false,
): Promise<ConnectorDetail> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.manage");
  const app = await readConnectorRow(t, orgId, connectorId, true);
  const current = await t
    .selectFrom("connector_tools")
    .select([
      "name",
      "spec",
      "status",
      "default_policy",
      "missing_since",
      "pending_spec_hash",
      "reviewed_at",
    ])
    .where("connector_id", "=", connectorId)
    .forUpdate()
    .execute();
  const byName = new Map(current.map((c) => [c.name, c]));
  const toolChanges = Object.entries(patch.tools ?? {});
  const appAuth = app.auth as unknown as ConnectorAuth;
  const problems = validateUpdateProblems(
    connectorId,
    app,
    appAuth,
    byName,
    toolChanges,
    patch.useForGit,
  );
  if (problems.length > 0) {
    throw new ApiError("validation_failed", "Request validation failed", problems);
  }
  const ep =
    patch.endpoint !== undefined
      ? await computeEndpointChange(host, t, app, patch.endpoint)
      : undefined;
  if (onlyNarrows && ep?.destinationChanged) throw destinationWideningRefused();

  if (patch.status === "active" && app.status === "disabled" && ep === undefined) {
    await oweStaleEndpointListCore(host, orgId, app);
  }

  const gitChanged = patch.useForGit !== undefined && patch.useForGit !== app.use_for_git;
  const description =
    patch.description !== undefined ? ownDescription(patch.description) : undefined;
  const descriptionChanged = description !== undefined && description !== app.description;
  await applyConnectorRowUpdate(
    t,
    orgId,
    connectorId,
    patch,
    gitChanged,
    description,
    descriptionChanged,
    ep,
  );
  await applyUpdatePostEffects(
    host,
    t,
    orgId,
    connectorId,
    actorAccountId,
    actorTokenId,
    app,
    patch,
    gitChanged,
    ep,
  );
  await applyToolStatusChanges(t, connectorId, toolChanges);
  const cleared = ep?.destinationChanged
    ? await clearDestinationCredentials(host, orgId, connectorId, appAuth)
    : [];
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.updated",
    target: connectorId,
    detail: buildUpdateAuditDetail(
      app,
      patch,
      gitChanged,
      description,
      descriptionChanged,
      toolChanges,
      ep,
      cleared,
      auditDetail,
    ),
  });
  if (ep !== undefined) {
    await oweUpdatedEndpointTools(host, orgId, connectorId, app, appAuth);
  }
  return host.detail(t, orgId, connectorId, actorAccountId);
}

/**
 * Read-only precheck for an endpoint change through the Platform tool: validates the change and
 * refuses any change that moves the destination.
 */
export async function checkEndpointNarrowsFlow(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  endpoint: Record<string, unknown>,
): Promise<void> {
  const app = await readConnectorRow(host.db, orgId, connectorId);
  const ep = await computeEndpointChange(host, host.db, app, endpoint);
  if (ep?.destinationChanged) throw destinationWideningRefused();
}

/** Read-only precheck for `setGitPushPolicy`. */
export async function checkGitPushPolicyFlow(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  policy: ToolPolicy,
  onlyNarrows: boolean,
): Promise<void> {
  const app = await readConnectorRow(host.db, orgId, connectorId);
  assertGitPushSettable(app.git_hosts, app.git_push_policy, policy, onlyNarrows);
}

/** Sets the org's default git push policy for a connector under the org lock. */
export async function setGitPushPolicyInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string,
  policy: ToolPolicy,
  opts: {
    actorTokenId?: string | undefined;
    auditDetail?: Record<string, unknown> | undefined;
    onlyNarrows?: boolean;
  } = {},
): Promise<ConnectorDetail> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.manage");
  const app = await readConnectorRow(t, orgId, connectorId, true);
  assertGitPushSettable(app.git_hosts, app.git_push_policy, policy, opts.onlyNarrows === true);
  if (policy !== app.git_push_policy) {
    await t
      .updateTable("connectors")
      .set({ git_push_policy: policy, updated_at: sql`now()` })
      .where("id", "=", connectorId)
      .where("org_id", "=", orgId)
      .execute();
    await audit(t, {
      actorAccountId,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "connector.git_push_policy_changed",
      target: connectorId,
      detail: { from: app.git_push_policy, to: policy, ...opts.auditDetail },
    });
  }
  return host.detail(t, orgId, connectorId, actorAccountId);
}
