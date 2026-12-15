// A second kernel process with its own pool and transaction context. IPC barriers
// hold the admission or renewal transaction, or suspend an in-flight provider reply.
import { once } from "node:events";
import { sql } from "kysely";
import { createDb } from "../../src/db/pool.js";
import { changeAuthority, confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import type { tree } from "./grant-fixture.js";

type Input = { url: string; key: ReturnType<typeof tree>; expire?: boolean };
async function pause(data: object) {
  const next = once(process, "message");
  process.send?.(data);
  const [command] = await next;
  if (command !== "continue") throw new Error("Test peer disconnected");
}
async function run({ url, key, expire }: Input) {
  const raw = createDb(url, 3);
  const tx = new TransactionHost(raw, createLogger("error"));
  const db = new KernelDb(raw, tx);
  const outbox = new OutboxService(tx, db, async () => {});
  const { orgId, deviceId } = key;
  const pid = async () =>
    (await sql<{ pid: number }>`SELECT pg_backend_pid() pid`.execute(db.db)).rows[0]?.pid;
  try {
    await withOrgScope(orgId, async () => {
      const binding = await tx.run(async () => {
        const grant = await liveDelegation(db.db, { ...key, taskId: expire ? "expiry" : "task" });
        if (!grant) throw new Error("No delegation");
        const result = await reserveTree(db.db, outbox, { ...key, grant });
        await confirmTree(db.db, key, 1);
        if (expire) {
          // Advance this grant past its deadline while admission still holds the row.
          const changed = await db
            .updateTable("device_delegations")
            .set({
              starts_at: sql`now()-interval '1 hour'`,
              expires_at: sql`date_trunc('milliseconds',now())-interval '1 second'`,
            })
            .where("org_id", "=", orgId)
            .where("id", "=", grant.id)
            .returning("expires_at")
            .executeTakeFirstOrThrow();
          if (!changed.expires_at) throw new Error("Expected a timed grant");
          await pause({
            stage: "expiring",
            pid: await pid(),
            id: result.bindingId,
            expiresAt: changed.expires_at.getTime(),
          });
        } else await pause({ stage: "admission", pid: await pid(), id: result.bindingId });
        return result.bindingId;
      });
      if (expire) return;
      await pause({ stage: "admitted" });
      await tx.run(async () => {
        const grant = await liveDelegation(db.db, { ...key, taskId: "task" });
        if (!grant) throw new Error("Grant lost");
        const next = {
          ...grant,
          revision: grant.revision + 1,
          expiresAt: new Date(grant.expiresAt.getTime() + 60000),
        };
        await db
          .updateTable("device_delegations")
          .set({ revision: next.revision, expires_at: next.expiresAt })
          .where("org_id", "=", orgId)
          .where("id", "=", grant.id)
          .where("revision", "=", grant.revision)
          .returning("id")
          .executeTakeFirstOrThrow();
        await changeAuthority(db.db, outbox, orgId, "delegation", grant.id, "renewed", next);
        await pause({ stage: "renewal", pid: await pid() });
      });
      await pause({ stage: "renewed" });
      const worker = new GrantWorker(
        db,
        tx,
        outbox,
        { lock: async () => {} } as never,
        {
          forDevice: () => ({
            impl: {
              declarations: { owner: true },
              refreshDeadline: async (
                _h: unknown,
                refresh: import("@capybara-hq/plugin-sdk").Refresh,
              ) => {
                if (tx.current()) throw new Error("Provider call inside a transaction");
                await pause({ stage: "refresh" });
                return {
                  work: refresh.work,
                  lineageId: refresh.deadline.lineageId,
                  revision: refresh.deadline.revision,
                };
              },
            },
          }),
        } as never,
        {} as never,
        {} as never,
        {} as never,
      );
      await worker.process({ kind: "refresh", orgId, deviceId, id: binding, revision: 3 });
    });
  } finally {
    await raw.destroy();
  }
}
process.once("message", (input: Input) => {
  run(input)
    .then(
      () => process.send?.({ stage: "done" }),
      (error) => process.send?.({ stage: "error", error: String(error) }),
    )
    .finally(() => process.disconnect?.());
});
