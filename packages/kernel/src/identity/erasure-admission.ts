import { ApiError } from "../errors.js";
import type { KernelDb } from "../infra/database/kernel-db.js";

/** The caller's transaction holds the shared account lock until the admitted write commits. */
export async function lockAccountForAdmission(db: KernelDb, accountId: string): Promise<void> {
  const account = await db
    .selectFrom("accounts")
    .select("erasure_requested")
    .where("id", "=", accountId)
    .forShare()
    .executeTakeFirst();
  if (!account) throw new ApiError("account.not_found", "Account not found");
  if (account.erasure_requested) throw new ApiError("conflict", "Account erasure is in progress");
}
