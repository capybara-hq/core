// A second kernel process with its own pool and transaction context. IPC barriers
// hold the admission or scope edit transaction.
import { once } from "node:events";
import { sql } from "kysely";
import { createDb } from "../../src/db/pool.js";
import { changeAuthority, confirmTree, reserveTree } from "../../src/devices/grant-lifecycle.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import type { tree } from "./grant-fixture.js";

type Input = { url: string; key: ReturnType<typeof tree>; queued?: boolean };
async function pause(data: object) {
  const next = once(process, "message");
  process.send?.(data);
  const [command] = await next;
  if (command !== "continue") throw new Error("Test peer disconnected");
}
async function run({ url, key, queued }: Input) {
  const raw = createDb(url, 3);
  const tx = new TransactionHost(raw, createLogger("error"));
  const db = new KernelDb(raw, tx);
  const outbox = new OutboxService(tx, db, async () => {});
  const { orgId } = key;
  const pid = async () =>
    (await sql<{ pid: number }>`SELECT pg_backend_pid() pid`.execute(db.db)).rows[0]?.pid;
  try {
    await withOrgScope(orgId, async () => {
      await tx.run(async () => {
        const grant = await liveDelegation(db.db, { ...key, taskId: "task" });
        if (!grant) throw new Error("No delegation");
        const result = await reserveTree(db.db, outbox, { ...key, grant });
        if (!queued) await confirmTree(db.db, key, 1);
        await pause({ stage: "admission", pid: await pid(), id: result.bindingId });
        return result.bindingId;
      });
      if (queued) return;
      await pause({ stage: "admitted" });
      await tx.run(async () => {
        const grant = await liveDelegation(db.db, { ...key, taskId: "task" });
        if (!grant) throw new Error("Grant lost");
        const next = {
          ...grant,
          revision: grant.revision + 1,
        };
        await db
          .updateTable("device_delegations")
          .set({ revision: next.revision })
          .where("org_id", "=", orgId)
          .where("id", "=", grant.id)
          .where("revision", "=", grant.revision)
          .returning("id")
          .executeTakeFirstOrThrow();
        await changeAuthority(db.db, outbox, orgId, "delegation", grant.id, "changed", next);
        await pause({ stage: "editing", pid: await pid() });
      });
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
