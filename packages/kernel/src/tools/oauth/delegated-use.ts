import { createHash } from "node:crypto";
import type { Connector, GitHostEntry } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import { audit } from "../../identity/audit.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { can } from "../../orgs/roles.js";
import { canonicalJson } from "../canonical-json.js";
import { ConnectorDisabled } from "../connector-disabled.js";
import type { ConnectorAuth } from "../credentials.js";
import type { OAuthClientRecord } from "./tokens.js";

type ConnectorUse = {
  operation: "tool" | "resource" | "prompt" | "catalog" | "setup";
  connector: Connector;
  endpoint: unknown;
};

export type PersonalCredentialUse = ConnectorUse | { operation: "git"; destination: GitHostEntry };

export function credentialDestination(row: {
  endpoint: unknown;
  git_hosts: GitHostEntry[] | null;
  auth: unknown;
}) {
  const auth = row.auth as ConnectorAuth | undefined;
  return {
    endpoint: row.endpoint,
    gitHosts: row.git_hosts,
    ...(auth?.type === "oauth_code" &&
      auth.authorizationParams?.audience !== undefined && {
        requestedAudience: auth.authorizationParams.audience,
      }),
  };
}

/** Bind an opaque token to the saved endpoint and authorization client, not to unverified claims. */
export function oauthAudience(endpoint: unknown, client: OAuthClientRecord): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        endpoint,
        resource: client.resource,
        issuer: client.issuer,
        tokenEndpoint: client.tokenEndpoint,
        clientId: client.clientId,
      }),
    )
    .digest("hex");
}

export function staticCredentialAudience(endpoint: unknown, auth: ConnectorAuth): string {
  return createHash("sha256").update(canonicalJson({ endpoint, auth })).digest("hex");
}

/** Keeps authorization and audit metadata separate from credential bytes. */
export async function confirmPersonalActor(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
): Promise<void> {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) {
    throw new ApiError(
      "forbidden",
      "Personal credentials require the acting account's organization",
    );
  }
  const member = await db
    .selectFrom("memberships")
    .innerJoin("accounts", "accounts.id", "memberships.account_id")
    .innerJoin("orgs", "orgs.id", "memberships.org_id")
    .select("memberships.role")
    .where("memberships.org_id", "=", orgId)
    .where("memberships.account_id", "=", accountId)
    .where("accounts.status", "=", "active")
    .where("orgs.deleted_at", "is", null)
    .executeTakeFirst();
  if (!member || !can(member.role, "connectors.use")) {
    throw new ApiError("forbidden", "The acting account cannot use personal connector credentials");
  }
}

export async function confirmConnectorDelegate(
  db: KernelSchemaDb,
  registry: ExtensionRegistry | undefined,
  orgId: string,
  connector: Connector,
) {
  const serving = registry?.servingConnectorInstance(connector);
  if (
    !serving ||
    !(await isExtensionEnabled(db, orgId, serving.name)) ||
    !(await serving.confirmPersonalCredentials()) ||
    registry?.servingConnectorInstance(connector) !== serving
  ) {
    throw new ApiError(
      "forbidden",
      "The serving connector revision has no personal credential grant",
    );
  }
  return { plugin: serving.name, revision: serving.revisionKey };
}

export async function verifyPersonalDestination(
  db: KernelSchemaDb,
  orgId: string,
  connectorId: string,
  auth: ConnectorAuth,
  use: PersonalCredentialUse,
) {
  const row = await db
    .selectFrom("connectors")
    .select(["connector", "endpoint", "auth", "git_hosts", "status"])
    .where("org_id", "=", orgId)
    .where("id", "=", connectorId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  // disabled after the caller's own status check: a refusal the caller reports as such
  if (row?.status === "disabled") throw new ConnectorDisabled();
  if (
    !row ||
    row.status !== "active" ||
    canonicalJson(row.auth) !== canonicalJson(auth) ||
    (use.operation === "git"
      ? !row.git_hosts?.some(
          (entry) =>
            entry.host === use.destination.host && entry.username === use.destination.username,
        )
      : row.connector !== use.connector.kind ||
        canonicalJson(row.endpoint) !== canonicalJson(use.endpoint))
  ) {
    throw new ApiError(
      "oauth.audience_mismatch",
      "The credential is not approved for this destination",
    );
  }
  return credentialDestination(row);
}

export function auditPersonalUse(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  connectorId: string | undefined,
  operation: PersonalCredentialUse["operation"],
  delegate?: { plugin: string; revision: string },
): Promise<void> {
  return audit(db, {
    action: "connector.credential.delegated",
    orgId,
    actorAccountId: accountId,
    ...(connectorId !== undefined && { target: connectorId }),
    detail: {
      operation,
      ...(delegate && { plugin: delegate.plugin, revision: delegate.revision }),
    },
  });
}
