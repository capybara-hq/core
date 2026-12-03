import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ErasureRequests } from "../../src/erasure/requests.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { handlesFor } from "../helpers/identity.js";

let server: Awaited<ReturnType<typeof startTestPostgres>>;
let pool: ReturnType<typeof createDb>;
beforeAll(async () => {
  server = await startTestPostgres();
  await migrate(server.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(server.url, 5);
});
afterAll(async () => {
  await pool?.destroy();
  await server?.stop();
});

it("serializes duplicate admission and removes all target identifiers from the receipt", async () => {
  const { db, txHost } = handlesFor(pool);
  const requests = new ErasureRequests(db, txHost, new OutboxService(txHost, db, async () => {}));
  await asPlatform("exercise erasure admission and completion", async () => {
    const admit = () =>
      txHost.run(() => requests.enqueue("org", "erased-org", { plugins: ["example"] }));
    const [first, second] = await Promise.all([admit(), admit()]);
    expect(first).toEqual(second);
    await txHost.run(() => requests.enqueue("org", "erased-org", { plugins: [] }));
    const deliveries = await db
      .selectFrom("outbox")
      .select(["job_id", "data"])
      .where("job_name", "=", "data-erasure")
      .execute();
    expect(deliveries).toEqual([
      { job_id: `data-erasure-${first.id}-0`, data: { requestId: first.id } },
    ]);
    await withOrgScope("unrelated-org", async () => {
      expect(await requests.status(first.id)).toBeUndefined();
    });
    await txHost.run(async () => {
      const claimed = await requests.claim(first.id, 0);
      expect(claimed?.target_id).toBe("erased-org");
      expect(claimed?.progress).toEqual({ plugins: ["example"] });
      if (!claimed) throw new Error("request missing");
      await requests.advance(claimed, "prefix", "provider_unavailable", new Date(0), {
        prefix: "erased-org",
      });
      const final = await requests.claim(first.id, 1);
      if (!final) throw new Error("next generation missing");
      await requests.complete(final);
      expect(await requests.claim(first.id, 0)).toBeUndefined();
    });
    const row = await db
      .selectFrom("data_erasure_requests")
      .selectAll()
      .where("id", "=", first.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      stage: "done",
      target_id: null,
      progress: null,
      org_id: null,
      blocked_reason: null,
    });
    expect(await requests.status(first.id)).toMatchObject({ id: first.id, stage: "done" });
    expect(JSON.stringify(await requests.status(first.id))).not.toContain("erased-org");
    const policy =
      await sql`select 1 from pg_policies where schemaname='capybara' and tablename='data_erasure_requests' and policyname='org_scope'`.execute(
        pool,
      );
    expect(policy.rows).toHaveLength(1);
  });
});

it("owes each generation with its transition and rejects early or stale deliveries", async () => {
  const { db, txHost } = handlesFor(pool);
  const requests = new ErasureRequests(db, txHost, new OutboxService(txHost, db, async () => {}));
  await asPlatform("exercise account erasure generations", async () => {
    const receipt = await txHost.run(() =>
      requests.enqueue("account", "account-with-private-data"),
    );
    expect(await requests.resolveOwner(receipt.id)).toEqual({ org_id: null });
    const dueAt = new Date(Date.now() + 3600_000);
    await txHost.run(async () => {
      const claimed = await requests.claim(receipt.id, 0);
      if (!claimed) throw new Error("request missing");
      expect(
        await requests.advance(claimed, "account-orgs", "usage_report_pending", dueAt, {
          cursor: "private-org",
        }),
      ).toBe(true);
      expect(await requests.advance(claimed, "account-orgs", null, new Date())).toBe(false);
      expect(await requests.claim(receipt.id, 1)).toBeUndefined();
    });
    expect(await requests.status(receipt.id)).toEqual({
      ...receipt,
      stage: "account-orgs",
      blockedReason: "usage_report_pending",
      dueAt,
    });
    const delivered = await db
      .selectFrom("outbox")
      .select(["run_at", "org_id", "data"])
      .where("job_id", "=", `data-erasure-${receipt.id}-1`)
      .executeTakeFirstOrThrow();
    expect(delivered).toEqual({ run_at: dueAt, org_id: null, data: { requestId: receipt.id } });
    await expect(
      txHost.run(async () => {
        await requests.enqueue("account", "rolled-back-target");
        throw new Error("admission rolled back");
      }),
    ).rejects.toThrow("admission rolled back");
    expect(await requests.active("account", "rolled-back-target")).toBeUndefined();
  });
});
