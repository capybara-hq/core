import { type Kysely, sql } from "kysely";
import { kernelDb } from "../../db/kernel-schema.js";
import { enabledExtensionsQuery } from "../../extensions/enabled.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { KernelDeps } from "./types.js";

/**
 * Queries the names of the extensions enabled in the organization (org config rows plus the
 * required bootstrap plugins, see `extensions/enabled.ts`), not cached.
 */
// biome-ignore lint/suspicious/noExplicitAny: kernel does not hold table schema types
export async function queryEnabledPlugins(db: Kysely<any>, orgId: string): Promise<Set<string>> {
  const rows = await enabledExtensionsQuery(kernelDb(db), orgId).execute();
  return new Set(rows.map((r) => r.plugin));
}

// The signed expiry identifies the issue second. A token and a cutoff in the same second
// compare equal because the token cannot distinguish which happened first.
const embedCutoffSecond = sql<Date>`date_trunc('second', accounts.credentials_not_before)`;

/**
 * One query for a person's live org role on behalf of an extension: the extension enabled in the
 * org, the org not deleted, the account active and still a member; returns the role now, or
 * undefined when any of that fails. An embed token's verification and the `member` / `admin`
 * route check (extensions/routes/auth.ts) both use it.
 */
export async function currentOrgRole(
  db: KernelDeps["db"],
  plugin: string,
  orgId: string,
  accountId: string,
  embedIssuedAt?: Date,
): Promise<OrgRole | undefined> {
  let query = kernelDb(db)
    .selectFrom("memberships")
    .innerJoin("orgs", "orgs.id", "memberships.org_id")
    .innerJoin("accounts", "accounts.id", "memberships.account_id")
    .innerJoin(enabledExtensionsQuery(kernelDb(db), orgId).as("en"), (j) =>
      j.on("en.plugin", "=", plugin),
    )
    .select("memberships.role")
    .where("memberships.org_id", "=", orgId)
    .where("memberships.account_id", "=", accountId)
    .where("orgs.deleted_at", "is", null)
    .where("accounts.status", "=", "active");
  if (embedIssuedAt !== undefined) {
    query = query.where((eb) =>
      eb.or([
        eb("accounts.credentials_not_before", "is", null),
        eb(embedCutoffSecond, "<=", embedIssuedAt),
      ]),
    );
  }
  const row = await query.executeTakeFirst();
  return row?.role;
}

/**
 * Whether the account is, right now, an active super admin (one query): what a platform embed
 * token and the platform refresh stream re-check.
 */
export async function currentPlatformAccount(
  db: KernelDeps["db"],
  accountId: string,
  embedIssuedAt?: Date,
): Promise<boolean> {
  let query = kernelDb(db)
    .selectFrom("accounts")
    .select("accounts.id")
    .where("accounts.id", "=", accountId)
    .where("accounts.status", "=", "active")
    .where("accounts.is_super_admin", "=", true);
  if (embedIssuedAt !== undefined) {
    query = query.where((eb) =>
      eb.or([
        eb("accounts.credentials_not_before", "is", null),
        eb(embedCutoffSecond, "<=", embedIssuedAt),
      ]),
    );
  }
  const row = await query.executeTakeFirst();
  return row !== undefined;
}

/**
 * An invalidation target must be in a live org where the extension is enabled. A supplied
 * conversation must be live and belong to that same org.
 */
export async function invalidateTargetOk(
  db: KernelDeps["db"],
  plugin: string,
  orgId: string,
  conversationId: string | undefined,
): Promise<boolean> {
  const k = kernelDb(db);
  let target = k
    .selectFrom("orgs")
    .innerJoin(enabledExtensionsQuery(k, orgId).as("en"), (join) =>
      join.on("en.plugin", "=", plugin),
    )
    .select("orgs.id")
    .where("orgs.id", "=", orgId)
    .where("orgs.deleted_at", "is", null);
  if (conversationId !== undefined) {
    target = target.where((eb) =>
      eb.exists(
        eb
          .selectFrom("conversations")
          .select("conversations.id")
          .where("conversations.id", "=", conversationId)
          .where("conversations.org_id", "=", orgId)
          .where("conversations.deleted_at", "is", null),
      ),
    );
  }
  return (await target.executeTakeFirst()) !== undefined;
}
