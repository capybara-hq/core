import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { assertNotSharedAdmission } from "../../infra/database/transaction-host.js";
import { deviceNotFound } from "../errors.js";
import { nameTaken } from "./helpers.js";
import type { DevicesHost } from "./host.js";

/**
 * Serializes the person's device writes in the org: the org row (`FOR SHARE`), then their
 * membership row (`FOR NO KEY UPDATE`, or `FOR SHARE` with `mode` share: enough to keep the
 * membership from being removed meanwhile), the order member removal locks them in. Not a
 * member (any more) -> `org.not_found`, as the org guard answers.
 */
export async function lockMember(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  mode: "update" | "share" = "update",
): Promise<void> {
  assertNotSharedAdmission("locking a membership");
  const org = await host.db
    .selectFrom("orgs")
    .select("id")
    .where("id", "=", orgId)
    .where("deleted_at", "is", null)
    .forShare()
    .executeTakeFirst();
  const m =
    org &&
    (await host.db
      .selectFrom("memberships")
      .select("account_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .$if(mode === "update", (q) => q.forNoKeyUpdate())
      .$if(mode === "share", (q) => q.forShare())
      .executeTakeFirst());
  if (!m) throw new ApiError("org.not_found", "Organization not found");
}

/** Locks one of the person's live devices (after their membership); else `not_found`. */
export async function lockOwn(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<{
  name: string | null;
  is_default: boolean;
}> {
  await lockMember(host, orgId, accountId);
  const row = await host.db
    .selectFrom("devices")
    .select(["name", "is_default"])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("owner_kind", "=", "personal")
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!row) throw deviceNotFound();
  return row;
}

export async function assertNameFree(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  name: string,
): Promise<void> {
  const clash = await host.db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .where(sql<boolean>`lower(name) = lower(${name})`)
    .executeTakeFirst();
  if (clash) throw nameTaken();
}

/** The person's live default device in the org, if any. */
export async function defaultOf(
  host: DevicesHost,
  orgId: string,
  accountId: string,
): Promise<{ id: string } | undefined> {
  return await host.db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .where("owner_kind", "=", "personal")
    .where("owner_account_id", "=", accountId)
    .where("is_default", "=", true)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
}
