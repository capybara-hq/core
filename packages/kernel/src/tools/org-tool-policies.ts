import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

export type OrgToolPolicy = "allow" | "ask" | "deny";

export interface OrgToolPolicyEdit {
  toolKey: string;
  policy: OrgToolPolicy;
  unattendedPolicy: OrgToolPolicy;
}

export interface OrgToolPolicyRevision {
  toolKey: string;
  rowRevision: string;
}

const rank = { allow: 0, ask: 1, deny: 2 } as const;

export function strongerOrgToolPolicy(left: OrgToolPolicy, right: OrgToolPolicy): OrgToolPolicy {
  return rank[left] >= rank[right] ? left : right;
}

export async function readOrgToolPolicy(
  db: KernelSchemaDb,
  orgId: string,
  toolKey: string,
  perCallKey?: string,
  unattended = false,
): Promise<{ policy: OrgToolPolicy; revisions: readonly OrgToolPolicyRevision[] }> {
  const rows = await db
    .selectFrom("org_tool_policies")
    .select(["tool_key", "policy", "unattended_policy", "row_revision"])
    .where("org_id", "=", orgId)
    .where(
      "tool_key",
      "in",
      perCallKey && perCallKey !== toolKey ? [toolKey, perCallKey] : [toolKey],
    )
    .orderBy("tool_key")
    .execute();
  let policy: OrgToolPolicy = "allow";
  const revisions: OrgToolPolicyRevision[] = [];
  for (const row of rows) {
    const effective = unattended
      ? strongerOrgToolPolicy(row.policy, row.unattended_policy)
      : row.policy;
    policy = strongerOrgToolPolicy(policy, effective);
    if (effective === "ask")
      revisions.push({ toolKey: row.tool_key, rowRevision: row.row_revision });
  }
  return { policy, revisions: policy === "ask" ? revisions : [] };
}

export function readOrgToolPolicies(
  db: KernelSchemaDb,
  orgId: string,
): Promise<(OrgToolPolicyEdit & OrgToolPolicyRevision)[]> {
  return db
    .selectFrom("org_tool_policies")
    .select([
      "tool_key as toolKey",
      "policy",
      "unattended_policy as unattendedPolicy",
      "row_revision as rowRevision",
    ])
    .where("org_id", "=", orgId)
    .orderBy("tool_key")
    .execute();
}

export async function readOrgGitPushDenials(db: KernelSchemaDb, orgId: string): Promise<string[]> {
  const rows = await db
    .selectFrom("org_git_push_denials")
    .select("target")
    .where("org_id", "=", orgId)
    .orderBy("target")
    .execute();
  return rows.map(({ target }) => target);
}

/** A final Git push needs only the repositories that can cover it. */
export async function isOrgGitPushDenied(
  db: KernelSchemaDb,
  orgId: string,
  repo: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("org_git_push_denials")
    .select("target")
    .where("org_id", "=", orgId)
    .where("target", "in", ["*", repo])
    .executeTakeFirst();
  return row !== undefined;
}

/** The caller owns the org scope, writer transaction, authority lock and audit. */
export async function writeOrgToolPolicy(
  db: KernelSchemaDb,
  orgId: string,
  edit: OrgToolPolicyEdit,
  actorId: string,
): Promise<boolean> {
  if (edit.policy === "allow" && edit.unattendedPolicy === "allow") {
    const deleted = await db
      .deleteFrom("org_tool_policies")
      .where("org_id", "=", orgId)
      .where("tool_key", "=", edit.toolKey)
      .returning("tool_key")
      .executeTakeFirst();
    return deleted !== undefined;
  }

  const row = await db
    .insertInto("org_tool_policies")
    .values({
      org_id: orgId,
      tool_key: edit.toolKey,
      policy: edit.policy,
      unattended_policy: edit.unattendedPolicy,
      updated_by: actorId,
    })
    .onConflict((oc) =>
      oc
        .columns(["org_id", "tool_key"])
        .doUpdateSet((eb) => ({
          policy: eb.ref("excluded.policy"),
          unattended_policy: eb.ref("excluded.unattended_policy"),
          row_revision: eb.ref("excluded.row_revision"),
          updated_by: eb.ref("excluded.updated_by"),
          updated_at: sql`now()`,
        }))
        .where((eb) =>
          eb.or([
            eb("org_tool_policies.policy", "!=", edit.policy),
            eb("org_tool_policies.unattended_policy", "!=", edit.unattendedPolicy),
          ]),
        ),
    )
    .returning("tool_key")
    .executeTakeFirst();
  return row !== undefined;
}

/** The caller owns the org scope, writer transaction, authority lock and audit. */
export async function writeOrgGitPushDenial(
  db: KernelSchemaDb,
  orgId: string,
  target: string,
  denied: boolean,
  actorId: string,
): Promise<boolean> {
  if (!denied) {
    const deleted = await db
      .deleteFrom("org_git_push_denials")
      .where("org_id", "=", orgId)
      .where("target", "=", target)
      .returning("target")
      .executeTakeFirst();
    return deleted !== undefined;
  }
  const inserted = await db
    .insertInto("org_git_push_denials")
    .values({ org_id: orgId, target, updated_by: actorId })
    .onConflict((oc) => oc.columns(["org_id", "target"]).doNothing())
    .returning("target")
    .executeTakeFirst();
  return inserted !== undefined;
}
