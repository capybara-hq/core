import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { survivingOwners } from "../orgs/org-owner.js";
import type { ProviderRegistry } from "../runtime/providers.js";
import { AgentDefinitionSchema, type ModelRef } from "./definition.js";

export function directDisabled() {
  return new ApiError("conversation.direct_disabled", "Direct chat is disabled on this platform.");
}

export function directOwner(db: KernelSchemaDb, orgId: string, lock = false) {
  const owners = survivingOwners(db, orgId)
    .where("accounts.status", "=", "active")
    .select("memberships.account_id")
    .orderBy("memberships.created_at")
    .orderBy("memberships.account_id")
    .limit(1);
  return (lock ? owners.forUpdate() : owners).executeTakeFirst();
}

export async function firstChatModel(providers: Pick<ProviderRegistry, "list">, orgId: string) {
  for (const p of await providers.list(orgId)) {
    const m = p.models.find((x) => x.kind === "chat");
    if (m) return { provider: p.provider, model: m.id };
  }
  return null;
}

export function directDefinition(model: ModelRef) {
  return AgentDefinitionSchema.parse({
    name: "Direct chat",
    instructions: "Help the person with their request. Ask before taking protected actions.",
    model,
  });
}

// The caller holds OrgLock and has reauthorized the sender. Never accept an agent ID
// from the request, even when the same identity already exists.
export async function provisionDirect(
  db: KernelSchemaDb,
  orgId: string,
  actorAccountId: string,
  model: ModelRef,
) {
  const existing = await db
    .selectFrom("agents")
    .select("id")
    .where("org_id", "=", orgId)
    .where("is_direct", "=", true)
    .executeTakeFirst();
  if (existing) return existing.id;
  const owner = await directOwner(db, orgId);
  if (!owner)
    throw new ApiError("org.last_owner", "Direct chat requires an active organization owner.");
  const id = randomUUID();
  await db
    .insertInto("agents")
    .values({
      id,
      org_id: orgId,
      owner_account_id: owner.account_id,
      visibility: "org",
      current_version: 1,
      is_direct: true,
    })
    .execute();
  await db
    .insertInto("agent_versions")
    .values({
      agent_id: id,
      version: 1,
      created_by: actorAccountId,
      definition: JSON.stringify(directDefinition(model)),
    })
    .execute();
  await audit(db, {
    orgId,
    actorAccountId,
    action: "conversation.direct_provisioned",
    target: orgId,
  });
  return id;
}

// Correlated with an org-scoped conversation. The internal ID never reaches a public view.
export const directChatSql = sql<boolean>`EXISTS (SELECT 1 FROM capybara.agents da
 WHERE da.org_id=conversations.org_id AND da.id=conversations.agent_id AND da.is_direct)`;

export async function isDirect(db: KernelSchemaDb, orgId: string, agentId: string | null) {
  if (!agentId) return false;
  return !!(await db
    .selectFrom("agents")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", agentId)
    .where("is_direct", "=", true)
    .executeTakeFirst());
}
