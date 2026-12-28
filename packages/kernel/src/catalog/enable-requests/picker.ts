import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { can, type OrgRole } from "../../orgs/roles.js";
import { type EnableTarget, readEnableDetail, sameTarget, targetKey } from "../enable-targets.js";
import { resolveSubjects } from "./resolve-subjects.js";
import type { EnableLive, RequestableFields } from "./types.js";

/** The org's pending enable requests for `targets`, by {@link targetKey}. */
export async function pendingEnableRequests(
  db: KernelSchemaDb,
  orgId: string,
  targets: readonly EnableTarget[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (targets.length === 0) return out;
  const rows = await db
    .selectFrom("catalog_requests")
    .select([
      "id",
      sql<string>`detail -> 'target' ->> 'kind'`.as("target_kind"),
      sql<string>`detail -> 'target' ->> 'id'`.as("target_id"),
    ])
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(
      sql<boolean>`(detail -> 'target' ->> 'kind', detail -> 'target' ->> 'id') IN (VALUES ${sql.join(
        targets.map((t) => sql`(${t.kind}::text, ${t.id}::text)`),
      )})`,
    )
    .execute();
  for (const r of rows) out.set(targetKey({ kind: r.target_kind as never, id: r.target_id }), r.id);
  return out;
}

/**
 * The picker projection (org-usable spec "Members and guests"): for each subject the caller may
 * ask an org admin to turn on (the role has `catalog.request` and the subject resolves to a
 * switch), its {@link RequestableFields}, by {@link targetKey} of the subject. Subjects that are
 * hidden, blocked, unshared, built in or already on are absent, so nothing reveals them. Set-based:
 * one round of queries per kind and one pending lookup.
 */
export async function requestableSubjects(
  db: KernelSchemaDb,
  orgId: string,
  role: OrgRole,
  subjects: readonly EnableTarget[],
  live: EnableLive = {},
): Promise<Map<string, RequestableFields>> {
  const out = new Map<string, RequestableFields>();
  if (subjects.length === 0 || !can(role, "catalog.request")) return out;
  const resolved = await resolveSubjects(db, orgId, subjects, can(role, "catalog.decide"), live);
  const targets = new Map<string, EnableTarget>();
  for (const s of subjects) {
    const r = resolved.get(targetKey(s));
    if (r?.ok) targets.set(targetKey(s), r.target);
  }
  const pending = await pendingEnableRequests(db, orgId, [...targets.values()]);
  for (const [key, target] of targets) {
    out.set(key, { requestable: true, pendingRequestId: pending.get(targetKey(target)) ?? null });
  }
  return out;
}

/** Whether the request's subject is its target (a legacy row without a subject counts as one). */
export function subjectIsTarget(detail: unknown): boolean {
  const d = readEnableDetail(detail);
  return d !== null && (d.subject === undefined || sameTarget(d.subject, d.target));
}
