import type { ToolSpec } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { audit } from "../../identity/audit.js";
import { publishCapabilities } from "../../invalidation/audiences.js";
import { connectorSetup } from "../connector-setup.js";
import { type CredentialOwner, isOAuth } from "../credentials.js";
import { publicUrlRequired } from "../oauth/flow-paths.js";
import { policyFromAnnotations, type ToolPolicy } from "../registry.js";
import { fail, parseEndpoint, readConnectorRow } from "./helpers.js";
import type { ConnectorsHost, PreparedTemplateUpdate, TemplateUpdateInput } from "./types.js";

/**
 * Checks a template update before anything is written (platform plugin update): validates the
 * endpoint against the connector's schema, and with `resetCredentials` checks the new credential
 * shape or runs OAuth client setup (outbound failure -> 502 `connector.connect_failed`).
 */
export async function prepareTemplateUpdateFlow(
  host: ConnectorsHost,
  actorAccountId: string | null,
  connector: string,
  input: TemplateUpdateInput,
): Promise<PreparedTemplateUpdate> {
  const endpoint = parseEndpoint(host.registry, connector, input.endpoint);
  const out: PreparedTemplateUpdate = { input, endpoint };
  if (!input.resetCredentials) return out;
  const auth = input.auth;
  const credential = input.credential ?? undefined;
  if (!isOAuth(auth)) {
    if (credential === undefined) return out;
    if (auth.type === "none") throw fail("credential", "Auth type none takes no credential");
    if (auth.ownership !== "org" && actorAccountId === null) {
      throw new Error("a member's credential needs the acting account");
    }
    const owner: CredentialOwner =
      auth.ownership === "org"
        ? { kind: "org" }
        : { kind: "user", accountId: actorAccountId as string };
    host.credentials.validate(auth, owner, credential);
    return { ...out, owner, secret: credential };
  }
  const publicUrl = host.config.get().http.publicUrl;
  if (!publicUrl) throw publicUrlRequired();
  return { ...out, oauth: await host.prepareOAuth(auth, endpoint, credential, publicUrl) };
}

async function syncTemplateToolPolicies(
  t: KernelSchemaDb,
  connectorId: string,
  policies: Record<string, ToolPolicy> | undefined,
): Promise<Record<string, { from: ToolPolicy; to: ToolPolicy }>> {
  // A named tool takes its template policy. A tool removed from the template returns to its
  // derived policy. Tools already using an unnamed derived policy stay as they are.
  const atDefault = await t
    .selectFrom("connector_tools")
    .select(["name", "spec", "default_policy", "policy_source"])
    .where("connector_id", "=", connectorId)
    .forUpdate()
    .execute();
  const policyChanges: Record<string, { from: ToolPolicy; to: ToolPolicy }> = {};
  for (const tool of atDefault) {
    const named = policies !== undefined && Object.hasOwn(policies, tool.name);
    if (!named && tool.policy_source === "derived") continue;
    const next = named
      ? (policies[tool.name] as ToolPolicy)
      : policyFromAnnotations((tool.spec as ToolSpec).annotations);
    await t
      .updateTable("connector_tools")
      .set({ default_policy: next, policy_source: named ? "template" : "derived" })
      .where("connector_id", "=", connectorId)
      .where("name", "=", tool.name)
      .execute();
    const previous = tool.default_policy;
    if (next !== previous) {
      policyChanges[tool.name] = { from: previous, to: next };
    }
  }
  return policyChanges;
}

async function resetTemplateCredentials(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  p: PreparedTemplateUpdate,
): Promise<void> {
  await host.credentials.clearConnector(orgId, connectorId);
  if (p.secret && p.owner) {
    await host.credentials.setStatic(orgId, connectorId, p.input.auth, p.owner, p.secret);
  }
  if (p.oauth) {
    await host.credentials.setOAuthClient(orgId, connectorId, p.oauth.client);
    if (p.oauth.tokens) {
      await host.credentials.setOAuthTokens(orgId, connectorId, { kind: "org" }, p.oauth.tokens);
    }
  }
}

/**
 * Applies a prepared template update in the caller's transaction (caller holds the org row lock
 * and authorized the actor): updates endpoint, auth, template version, default tool policies, and
 * optionally resets credentials. Owes a tool list when reset credentials leave a non-personal
 * connector ready (ruling R19).
 */
export async function applyTemplateInCore(
  host: ConnectorsHost,
  orgId: string,
  connectorId: string,
  actorAccountId: string | null,
  p: PreparedTemplateUpdate,
  actorTokenId?: string,
): Promise<void> {
  const t = host.db;
  const before = await readConnectorRow(t, orgId, connectorId, true);
  const { input } = p;
  const policies = input.template.defaultToolPolicies;
  const botCapable =
    input.git !== undefined &&
    input.git.hosts.length > 0 &&
    input.auth.type !== "none" &&
    input.auth.ownership === "org";
  await t
    .updateTable("connectors")
    .set({
      endpoint: JSON.stringify(p.endpoint),
      endpoint_changed_at: sql<Date | null>`case when endpoint is distinct from ${JSON.stringify(p.endpoint)}::jsonb
          then clock_timestamp() else endpoint_changed_at end`,
      auth: JSON.stringify(input.auth),
      git_hosts: input.git !== undefined ? JSON.stringify(input.git.hosts) : null,
      // "use for git" needs org ownership and git hosts: a template that drops either clears it.
      ...(!botCapable && { use_for_git: false }),
      catalog_item_id: input.template.itemId,
      catalog_version: input.template.version,
      template_tool_policies: policies ? JSON.stringify(policies) : null,
      updated_at: sql`now()`,
    })
    .where("id", "=", connectorId)
    .where("org_id", "=", orgId)
    .execute();
  const policyChanges = await syncTemplateToolPolicies(t, connectorId, policies);
  // Its auth, endpoint or credentials may move its derived setup (needs_config / ready).
  publishCapabilities(host.hints, [orgId]);
  if (input.resetCredentials) {
    await resetTemplateCredentials(host, orgId, connectorId, p);
  }
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "connector.template_applied",
    target: connectorId,
    detail: {
      catalog: {
        itemId: input.template.itemId,
        version: input.template.version,
        ...(input.template.templateId !== undefined && {
          templateId: input.template.templateId,
        }),
      },
      auth: {
        type: input.auth.type,
        ...(input.auth.type !== "none" && { ownership: input.auth.ownership }),
      },
      credentialsReset: input.resetCredentials,
      credentialProvided: p.secret !== undefined || p.oauth !== undefined,
      policies: policyChanges,
      ...(before.use_for_git && !botCapable && { useForGit: { from: true, to: false } }),
    },
  });
  // Cleared credentials under a new credential shape (ruling R19): a connector that ends ready
  // lists its tools again through the outbox; one that ends needs_config owes nothing until an org
  // admin configures it, and a personal one is listed on its first member credential.
  const personal = input.auth.type !== "none" && input.auth.ownership === "personal";
  if (
    input.resetCredentials &&
    !personal &&
    (await connectorSetup(host.credentials, orgId, connectorId, input.auth)) === "ready"
  ) {
    await host.oweToolList(orgId, connectorId, "template_updated");
  }
}
