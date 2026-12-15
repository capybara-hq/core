import { createHash, randomUUID } from "node:crypto";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";

type Owed = Pick<OutboxService, "add">;
export type WithdrawalPage = {
  kind: "withdraw";
  provider: string;
  orgId: string;
  id: string;
  cursor: string | null;
};
export async function oweWithdrawalPage(outbox: Owed, data: WithdrawalPage) {
  const key = createHash("sha256")
    .update(JSON.stringify([data.orgId, data.provider, data.id, data.cursor]))
    .digest("hex");
  await outbox.add({
    orgId: data.orgId,
    queue: "cap-kernel-maintenance",
    name: "device-withdraw",
    jobId: `device-withdraw-${key}`,
    data,
  });
}

/** The empty provider denotes the whole org. A fresh generation owns each cursor chain. */
export async function fenceWithdrawal(
  db: KernelSchemaDb,
  outbox: Owed,
  orgId: string | null,
  provider: string,
) {
  const write = async () => {
    const scopes = await db
      .selectFrom("devices")
      .select("org_id")
      .distinct()
      .$if(orgId !== null, (q) => q.where("org_id", "=", orgId as string))
      .$if(!!provider, (q) => q.where("provider", "=", provider))
      .where("deleted_at", "is", null)
      .orderBy("org_id")
      .execute();
    for (const scope of scopes) {
      const row = await db
        .insertInto("device_withdrawals")
        .values({ id: randomUUID(), org_id: scope.org_id, provider, cursor: null })
        .onConflict((oc) => oc.columns(["org_id", "provider"]).doNothing())
        .returning("id")
        .executeTakeFirst();
      if (row)
        await oweWithdrawalPage(outbox, {
          kind: "withdraw",
          provider,
          orgId: scope.org_id,
          id: row.id,
          cursor: null,
        });
    }
  };
  // org-filter: deployment-wide provider disable fences every served org in this transaction.
  if (orgId === null) await asPlatform("fence disabled device provider", write);
  else await withOrgScope(orgId, write);
}

export async function assertWithdrawalComplete(
  db: KernelSchemaDb,
  provider: string,
  orgId?: string,
) {
  const read = () =>
    db
      .selectFrom("device_withdrawals")
      .select("id")
      .where("provider", "in", orgId === undefined ? [provider] : ["", provider])
      .$if(orgId !== undefined, (q) => q.where("org_id", "=", orgId as string))
      .executeTakeFirst();
  // org-filter: deployment-wide enable must wait for every affected org.
  const pending =
    orgId === undefined
      ? await asPlatform("check pending provider withdrawals", read)
      : await withOrgScope(orgId, read);
  if (pending)
    throw new ApiError(
      "conflict",
      "Device access is being withdrawn. Retry after cleanup finishes.",
    );
}

export async function assertDeviceAvailable(db: KernelSchemaDb, orgId: string, deviceId: string) {
  const row = await db
    .selectFrom("devices")
    .select("provider")
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  await assertWithdrawalComplete(db, row.provider ?? "", orgId);
}
