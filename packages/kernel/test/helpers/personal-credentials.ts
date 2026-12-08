import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import type { ConnectorAuth, Credentials } from "../../src/tools/credentials.js";
import { credentialDestination, oauthAudience } from "../../src/tools/oauth/delegated-use.js";
import type { OAuthClientRecord, OAuthTokenRecord } from "../../src/tools/oauth/tokens.js";

export const testGitDestination = { host: "github.com", username: "x-access-token" };
export const testGitUse = { operation: "git", destination: testGitDestination } as const;
export const testGitAudience = { endpoint: {}, gitHosts: [testGitDestination] };

export async function seedCredentialActors(db: KernelSchemaDb, orgId: string, accounts: string[]) {
  await db.insertInto("orgs").values({ id: orgId, name: orgId, slug: orgId }).execute();
  await db
    .insertInto("accounts")
    .values(accounts.map((id) => ({ id, display_name: id })))
    .execute();
  await db
    .insertInto("memberships")
    .values(accounts.map((account_id) => ({ org_id: orgId, account_id, role: "member" as const })))
    .execute();
}

export async function seedCredentialConnector(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
  auth: ConnectorAuth,
) {
  await db
    .insertInto("connectors")
    .values({
      id,
      org_id: orgId,
      name: id,
      slug: id,
      connector: "fixture",
      endpoint: JSON.stringify(testGitAudience.endpoint),
      git_hosts: JSON.stringify(testGitAudience.gitHosts),
      auth: JSON.stringify(auth),
      created_by: null,
    })
    .execute();
}

/** A synthetic DCR client for fixtures with a fresh access token and no token exchange. */
export const snapshotOAuthClient: OAuthClientRecord = {
  clientId: "snapshot-fixture",
  authMethod: "none",
  tokenEndpoint: "https://oauth.example.test/token",
};

export async function seedLinkedOAuthTokens(
  db: KernelSchemaDb,
  credentials: Credentials,
  orgId: string,
  connectorId: string,
  accountId: string,
  tokens: Omit<OAuthTokenRecord, "audience">,
  client?: OAuthClientRecord,
) {
  if (client) await credentials.setOAuthClient(orgId, connectorId, client);
  const savedClient = client ?? (await credentials.oauthClient(orgId, connectorId));
  if (!savedClient) throw new Error("An OAuth link fixture requires a configured client");
  const connector = await db
    .selectFrom("connectors")
    .select(["endpoint", "git_hosts", "auth"])
    .where("org_id", "=", orgId)
    .where("id", "=", connectorId)
    .executeTakeFirstOrThrow();
  await credentials.setOAuthTokens(
    orgId,
    connectorId,
    { kind: "user", accountId },
    { ...tokens, audience: oauthAudience(credentialDestination(connector), savedClient) },
  );
}
