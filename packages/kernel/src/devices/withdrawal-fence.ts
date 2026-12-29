import { createHash, randomUUID } from "node:crypto";

import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";

import { deviceNotFound } from "./errors.js";

type Owed = Pick<OutboxService, "add">;
export type ProviderScope = "org-provider" | "platform-provider";
export type WithdrawalPage = {
  kind: "withdraw";
  scope: ProviderScope | "org";
  provider: string | null;
  orgId: string;
  id: string;
  generation: string;
  deviceId: string | null;
  phase: "delegation" | "directory" | "person-mode" | "consent" | "binding";
  cursor: string | null;
};

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export async function oweWithdrawalPage(outbox: Owed, data: WithdrawalPage) {
  const key = digest([
    data.orgId,
    data.scope,
    data.provider,
    data.id,
    data.generation,
    data.deviceId,
    data.phase,
    data.cursor,
  ]);
  await outbox.add({
    orgId: data.orgId,
    queue: "cap-kernel-maintenance",
    name: "device-withdraw",
    jobId: `device-withdraw-${key}`,
    data,
  });
}

function defaultWithdrawalScope(
  orgId: string | null,
  provider: string | null,
): WithdrawalPage["scope"] {
  if (provider === null) return "org";
  return orgId === null ? "platform-provider" : "org-provider";
}

/** Every disable has its own generation, even when a previous one is still draining. */
export async function fenceWithdrawal(
  db: KernelSchemaDb,
  outbox: Owed,
  orgId: string | null,
  provider: string | null,
  scope: WithdrawalPage["scope"] = defaultWithdrawalScope(orgId, provider),
) {
  const write = async () => {
    const scopes = await db
      .selectFrom("devices")
      .select("org_id")
      .distinct()
      .$if(orgId !== null, (q) => q.where("org_id", "=", orgId as string))
      .$if(provider !== null, (q) => q.where("provider", "=", provider as string))
      .where("deleted_at", "is", null)
      .orderBy("org_id")
      .execute();
    for (const { org_id } of scopes) {
      // Only a repeated disable rotates the generation. Normal page updates keep it immutable.
      const {
        rows: [gate],
      } = await sql<{ id: string; generation: string }>`
        INSERT INTO capybara.device_withdrawals (org_id, id, scope, provider)
        VALUES (${org_id}, ${randomUUID()}, ${scope}, ${provider})
        ON CONFLICT (org_id, scope, (coalesce(provider, ''))) WHERE state <> 'complete'
        DO UPDATE SET generation = excluded.generation, created_at = excluded.created_at,
          state = 'pending', phase = 'delegation', device_id = NULL, cursor = NULL
        RETURNING id, generation
      `.execute(db);
      if (!gate) throw new Error("Failed to persist the device withdrawal.");
      const { id, generation } = gate;
      await oweWithdrawalPage(outbox, {
        kind: "withdraw",
        orgId: org_id,
        id,
        scope,
        provider,
        generation,
        deviceId: null,
        phase: "delegation",
        cursor: null,
      });
    }
  };
  // org-filter: deployment-wide provider disable fences every served org in this transaction.
  if (scope === "platform-provider") await asPlatform("fence disabled device provider", write);
  else if (orgId !== null) await withOrgScope(orgId, write);
  else throw new Error("Missing withdrawal organization");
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
      .where("state", "!=", "complete")
      .where((eb) =>
        orgId === undefined
          ? eb("provider", "=", provider)
          : eb.or([eb("provider", "=", provider), eb("scope", "=", "org")]),
      )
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
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) throw deviceNotFound();
  await assertWithdrawalComplete(db, row.provider ?? "", orgId);
}
