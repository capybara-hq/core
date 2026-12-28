import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { connectorTemplateState } from "../../catalog/component-state.js";
import { assertItemInstallable } from "../../catalog/request-rules.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { assertCustomAllowed } from "../../identity/settings.js";
import { publishCapabilities } from "../../invalidation/audiences.js";
import { connectorSetup } from "../connector-setup.js";
import {
  type ConnectorAuth,
  CredentialMissing,
  type CredentialOwner,
  isOAuth,
  type OAuthAuth,
  type StaticSecret,
} from "../credentials.js";
import { type SnapshotRow, snapshot, type ToolIssue } from "../drift.js";
import { oauthHttpOptions } from "../oauth/discovery.js";
import { publicUrlRequired } from "../oauth/flow-paths.js";
import {
  assertKindAvailable,
  checkedOAuthUrl,
  destinationWideningRefused,
  fail,
  freeName,
  insertToolsCore,
  isObj,
  ownDescription,
  parseEndpoint,
  parseOAuthClient,
  resolveSlug,
  slugTaken,
} from "./helpers.js";
import type {
  ConnectorDetail,
  ConnectorsHost,
  ConnectorTemplateRef,
  ConnectorWrite,
  CreateConnectorInput,
} from "./types.js";

function validateStaticCreateCredential(
  host: ConnectorsHost,
  actorAccountId: string | null,
  auth: Exclude<ConnectorAuth, OAuthAuth>,
  credential: unknown,
): { owner?: CredentialOwner; secret?: StaticSecret } {
  if (credential === undefined) return {};
  if (auth.type === "none") throw fail("credential", "Auth type none takes no credential");
  if (auth.ownership !== "org" && actorAccountId === null) {
    throw new Error("a member's credential needs the acting account");
  }
  const owner: CredentialOwner =
    auth.ownership === "org"
      ? { kind: "org" }
      : { kind: "user", accountId: actorAccountId as string };
  host.credentials.validate(auth, owner, credential);
  return { owner, secret: credential };
}

function validateOAuthCreateInput(
  host: ConnectorsHost,
  auth: OAuthAuth,
  endpoint: unknown,
  credential: unknown,
  deferred: boolean,
): void {
  if (deferred && credential !== undefined && credential !== null) {
    throw fail("credential", "The OAuth client is saved on the connector once it exists");
  }
  if (!deferred && !host.config.get().http.publicUrl) throw publicUrlRequired();
  const http = oauthHttpOptions(host.config.get());
  if (auth.type === "oauth_client") {
    if (!deferred) parseOAuthClient(credential, true);
    checkedOAuthUrl("auth.tokenUrl", auth.tokenUrl, http);
    return;
  }
  if (auth.client === "manual") {
    if (!deferred) parseOAuthClient(credential, false);
  } else if (credential !== undefined) {
    throw fail(
      "credential",
      "With client dcr the client is registered automatically; omit credential or use client manual",
    );
  }
  if (auth.discovery === "mcp") {
    if (!isObj(endpoint) || typeof endpoint.url !== "string") {
      throw fail("endpoint.url", "MCP OAuth discovery needs an endpoint URL");
    }
    return;
  }
  checkedOAuthUrl("auth.authorizationUrl", auth.authorizationUrl ?? "", http);
  checkedOAuthUrl("auth.tokenUrl", auth.tokenUrl ?? "", http);
  if (auth.client !== "manual") {
    throw fail("auth.client", "Dynamic client registration requires discovery mcp");
  }
}

/**
 * Synchronous validation for connector creation that requires neither a network call nor database
 * access: slug, endpoint schema and credential-leak checks, static credential shape, OAuth client,
 * and OAuth URL policy.
 */
export function checkCreateInputCore(
  host: ConnectorsHost,
  actorAccountId: string | null,
  input: CreateConnectorInput,
  opts: { deferred?: boolean } = {},
): { slug: string; endpoint: unknown; owner?: CredentialOwner; secret?: StaticSecret } {
  const slug = resolveSlug(input);
  const endpoint = parseEndpoint(host.registry, input.connector, input.endpoint);
  const auth = input.auth;
  const credential = input.credential ?? undefined;
  if (!isOAuth(auth)) {
    return {
      slug,
      endpoint,
      ...validateStaticCreateCredential(host, actorAccountId, auth, credential),
    };
  }
  validateOAuthCreateInput(host, auth, endpoint, credential, opts.deferred === true);
  return { slug, endpoint };
}

/**
 * Installs a connector (A4): validates input, runs OAuth setup and initial `listTools` with the
 * request's credential before touching the database, then persists connector, tool snapshot,
 * credentials, and audit in one transaction. Writes nothing if any outbound step fails.
 */
export async function createConnectorFlow(
  host: ConnectorsHost,
  orgId: string,
  actorAccountId: string,
  input: CreateConnectorInput,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
  onlyNarrows = false,
): Promise<{ connector: ConnectorDetail; issues: ToolIssue[] }> {
  if (onlyNarrows && !input.template) throw destinationWideningRefused();
  // Reject custom creation early (re-checked inside the transaction) to avoid outbound calls.
  if (!input.template) await assertCustomAllowed(host.db, "customConnectors");
  await assertKindAvailable(host, orgId, input.connector);
  const { slug, endpoint, owner, secret } = host.checkCreateInput(actorAccountId, input);
  const id = randomUUID();
  const auth = input.auth;
  const publicUrl = host.config.get().http.publicUrl;
  // Check slug conflicts before outbound calls (a defaulted slug is picked under the org lock).
  if (!input.slugDefault && (await slugTaken(host.db, orgId, slug))) {
    throw new ApiError("connector.slug_taken", "Connector slug is already taken");
  }
  const oauth = isOAuth(auth)
    ? await host.prepareOAuth(auth, endpoint, input.credential, publicUrl as string, {
        orgId,
        accountId: actorAccountId,
      })
    : undefined;
  let listed: { specs: unknown; resources: boolean } | undefined;
  if (auth.type !== "oauth_code") {
    listed = await host.drift.listTools(
      orgId,
      input.connector,
      endpoint,
      async (connector) => {
        if (auth.type === "none") return { headers: {} };
        if (oauth?.tokens) {
          return host.credentials.injectionFor(id, auth, { token: oauth.tokens.access_token });
        }
        if (!secret) throw new CredentialMissing(id, auth.ownership);
        return host.credentials.setupInjection(orgId, actorAccountId, connector, id, auth, secret);
      },
      { slug },
    );
  }

  // The setup guide shown by the wizard and additional configuration: the template's current one (spec §11).
  const tpl = input.template;
  const guideAck =
    tpl?.templateId !== undefined
      ? await host.guides.templateAck(tpl.itemId, tpl.templateId)
      : null;
  return host.createIn(orgId, actorAccountId, input, actorTokenId, auditDetail, {
    id,
    slug,
    endpoint,
    owner,
    secret,
    oauth,
    listed,
    guideAck,
  });
}

export async function createInCore(
  host: ConnectorsHost,
  orgId: string,
  actorAccountId: string,
  input: CreateConnectorInput,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
  c: ConnectorWrite,
): Promise<{ connector: ConnectorDetail; issues: ToolIssue[] }> {
  const issues = await host.writeConnectorIn(
    orgId,
    actorAccountId,
    input,
    actorTokenId,
    auditDetail,
    c,
  );
  return { connector: await host.detail(host.db, orgId, c.id, actorAccountId), issues };
}

/**
 * Creates a connector without making outbound calls (plugin pages spec §5.2.1): writes the row
 * with an empty tool list (`tools_synced_at` null), stores any static credential, and enqueues
 * `connector-tools-list` via the outbox when the connector is non-personal and `ready`.
 */
export async function createDeferredInCore(
  host: ConnectorsHost,
  orgId: string,
  actorAccountId: string | null,
  input: CreateConnectorInput,
  opts: { actorTokenId?: string; auditDetail?: Record<string, unknown> } = {},
): Promise<string> {
  await assertKindAvailable(host, orgId, input.connector);
  const { slug, endpoint, owner, secret } = host.checkCreateInput(actorAccountId, input, {
    deferred: true,
  });
  const id = randomUUID();
  await host.writeConnectorIn(orgId, actorAccountId, input, opts.actorTokenId, opts.auditDetail, {
    id,
    slug,
    endpoint,
    owner,
    secret,
    oauth: undefined,
    listed: undefined,
    // Nobody was shown the template's setup guide during a deferred create.
    guideAck: null,
  });
  const auth = input.auth;
  const personal = auth.type !== "none" && auth.ownership === "personal";
  if (!personal && (await connectorSetup(host.credentials, orgId, id, auth)) === "ready") {
    await host.oweToolList(orgId, id, "created");
  }
  return id;
}

async function resolvePlatformTemplateForCreate(
  t: KernelSchemaDb,
  orgId: string,
  tpl: ConnectorTemplateRef | undefined,
): Promise<{ id: string } | undefined> {
  // A connector made from a platform connector template stays linked to it (ruling E2).
  const platformTemplate =
    tpl?.templateId !== undefined
      ? await t
          .selectFrom("platform_connector_templates")
          .select("id")
          .where("catalog_item_id", "=", tpl.itemId)
          .where("template_id", "=", tpl.templateId)
          .where("deleted_at", "is", null)
          .executeTakeFirst()
      : undefined;
  if (tpl?.mustBeOn) {
    const state =
      platformTemplate === undefined
        ? "absent"
        : await connectorTemplateState(t, orgId, platformTemplate.id);
    if (state === "absent") {
      throw new ApiError(
        "component.not_found",
        "The connector template does not exist or is not available in this organization",
      );
    }
    if (state === "off") {
      throw new ApiError(
        "component.off",
        "This connector template is off in this organization; switch it (or its plugin) on first",
      );
    }
  }
  return platformTemplate;
}

async function storeInitialCredentials(
  host: ConnectorsHost,
  orgId: string,
  id: string,
  auth: ConnectorAuth,
  c: ConnectorWrite,
): Promise<void> {
  if (c.secret && c.owner) {
    await host.credentials.setStatic(orgId, id, auth, c.owner, c.secret);
  }
  if (c.oauth) {
    await host.credentials.setOAuthClient(orgId, id, c.oauth.client);
    if (c.oauth.tokens) {
      await host.credentials.setOAuthTokens(orgId, id, { kind: "org" }, c.oauth.tokens);
    }
  }
}

function buildCreatedAuditDetail(
  input: CreateConnectorInput,
  slug: string,
  toolCount: number,
  c: ConnectorWrite,
  auditDetail: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const auth = input.auth;
  return {
    ...auditDetail,
    slug,
    connector: input.connector,
    auth: { type: auth.type, ...(auth.type !== "none" && { ownership: auth.ownership }) },
    tools: toolCount,
    credentialProvided: c.secret !== undefined || c.oauth !== undefined,
    ...(input.template && {
      catalog: {
        itemId: input.template.itemId,
        version: input.template.version,
        ...(input.template.templateId !== undefined && {
          templateId: input.template.templateId,
        }),
      },
    }),
  };
}

/**
 * Shared org-locked insert executed inside the transaction of `createIn` and `createDeferredIn`.
 */
export async function writeConnectorInCore(
  host: ConnectorsHost,
  orgId: string,
  actorAccountId: string | null,
  input: CreateConnectorInput,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
  c: ConnectorWrite,
): Promise<ToolIssue[]> {
  const { id, endpoint } = c;
  const auth = input.auth;
  const t = host.db;
  if (actorAccountId === null) await host.orgLock.lock(orgId);
  else await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "connectors.manage");
  if (input.template) {
    await assertItemInstallable(
      t,
      orgId,
      input.template.itemId,
      input.template.approvedBy ?? input.template.itemId,
    );
  } else {
    await assertCustomAllowed(t, "customConnectors");
  }
  let slug = c.slug;
  let name = input.name;
  if (input.slugDefault) ({ slug, name } = await freeName(t, orgId, input.slugDefault));
  else if (await slugTaken(t, orgId, slug)) {
    throw new ApiError("connector.slug_taken", "Connector slug is already taken");
  }
  // Tool keys in the snapshot must use the final resolved slug.
  const { rows, issues } =
    c.listed === undefined
      ? { rows: [] as SnapshotRow[], issues: [] as ToolIssue[] }
      : snapshot(slug, c.listed.specs, c.listed.resources);
  const platformTemplate = await resolvePlatformTemplateForCreate(t, orgId, input.template);
  await t
    .insertInto("connectors")
    .values({
      id,
      org_id: orgId,
      slug,
      name,
      connector: input.connector,
      endpoint: JSON.stringify(endpoint),
      endpoint_changed_at: sql<Date>`now()`,
      auth: JSON.stringify(auth),
      git_hosts: input.git !== undefined ? JSON.stringify(input.git.hosts) : null,
      description: ownDescription(input.description),
      // Null: created by the kernel as no person (ruling R17).
      created_by: actorAccountId,
      catalog_item_id: input.template?.itemId ?? null,
      catalog_version: input.template?.version ?? null,
      platform_template_id: platformTemplate?.id ?? null,
      // Linked to its template only through the platform component (drift is judged there).
      guide_ack:
        platformTemplate !== undefined && c.guideAck !== null ? JSON.stringify(c.guideAck) : null,
      // Authorization-code connectors have no snapshot at install: apply template defaults on first snapshot.
      template_tool_policies: input.template?.defaultToolPolicies
        ? JSON.stringify(input.template.defaultToolPolicies)
        : null,
      // No listing (authorization-code connector, A16, or deferred create): left null so the first
      // snapshot counts as the install's.
      ...(c.listed !== undefined && { tools_synced_at: sql<Date>`now()` }),
    })
    .execute();
  await insertToolsCore(t, id, rows, input.template?.defaultToolPolicies);
  await storeInitialCredentials(host, orgId, id, auth, c);
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.created",
    target: id,
    detail: buildCreatedAuditDetail(input, slug, rows.length, c, auditDetail),
  });
  // A new connector in the org: its members' pickers refetch.
  publishCapabilities(host.hints, [orgId]);
  return issues;
}
