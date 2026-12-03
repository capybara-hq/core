import type { KernelSchemaDb } from "../db/kernel-schema.js";

/**
 * The org's first owner (earliest membership): the account a kernel-side call acts as where an
 * account id is required but no person acted, such as a connector the kernel created (its
 * `created_by` is null, ruling R17) when its org credential lists tools. Undefined: no owner.
 */
export async function firstOrgOwner(
  db: KernelSchemaDb,
  orgId: string,
): Promise<string | undefined> {
  const row = await survivingOwners(db, orgId)
    .select("memberships.account_id")
    .orderBy("memberships.created_at")
    .orderBy("account_id")
    .executeTakeFirst();
  return row?.account_id;
}

/** While an owner awaits erasure, ownership decisions must preserve a live successor. */
export function survivingOwners(db: KernelSchemaDb, orgId: string) {
  return db
    .selectFrom("memberships")
    .innerJoin("accounts", "accounts.id", "memberships.account_id")
    .where("memberships.org_id", "=", orgId)
    .where("memberships.role", "=", "owner")
    .where("accounts.erasure_requested", "=", false)
    .where(({ or, eb, not, exists, selectFrom }) =>
      or([
        eb("accounts.status", "=", "active"),
        not(
          exists(
            selectFrom("memberships as pending")
              .innerJoin("accounts as a", "a.id", "pending.account_id")
              .select("a.id")
              .where("pending.org_id", "=", orgId)
              .where("pending.role", "=", "owner")
              .where("a.erasure_requested", "=", true),
          ),
        ),
      ]),
    );
}
