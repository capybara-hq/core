import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import type { ConnectorAuth } from "../../src/tools/credentials.js";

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
