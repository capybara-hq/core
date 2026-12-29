import { sql } from "kysely";
import { expect, it } from "vitest";
import { waitFor } from "../helpers/runs.js";
import {
  begin,
  closeLease,
  commit,
  consume,
  db,
  deliver,
  done,
  finish,
  issue,
  observe,
  openLease,
  receipt,
  restartFixture,
  update,
  upgrade,
  verify,
  work,
} from "./restart-fixture.js";

restartFixture("0320");

const invalidate = sql`UPDATE capybara.device_restart_cursors SET authority_generation=authority_generation+1`;
const stale = (write: Promise<unknown>) =>
  expect(write).rejects.toMatchObject({ code: "23514", message: "stale restart authority" });

async function collect() {
  await begin();
  await work(1);
  await work(2);
}

async function confirmed() {
  await observe();
  await issue();
  await consume();
  await verify("confirm", 3);
}

it("rejects stale work and allows abandonment", async () => {
  await begin();
  await invalidate.execute(db);
  await stale(work(1));
  await update().set({ phase: "abandoned" }).execute();
});

it("rejects sealing complete work under obsolete authority but allows expiry", async () => {
  await collect();
  await invalidate.execute(db);
  await stale(update().set({ phase: "preparing" }).execute());
  await update().set({ phase: "expired" }).execute();
});

it("rejects issuing preflight challenges for stale authority", async () => {
  await collect();
  await update().set({ phase: "preparing" }).execute();
  await invalidate.execute(db);
  await stale(openLease("prepare", 0));
});

it("rejects stale proof but allows closing a pending challenge without evidence", async () => {
  await observe();
  await issue();
  await consume();
  const id = await openLease("confirm", 3);
  await invalidate.execute(db);
  await stale(closeLease(id, 4, "proof"));
  await closeLease(id, 4, null);
});

it("rejects opening a stale review", async () => {
  await observe();
  await invalidate.execute(db);
  await stale(issue());
});

it("allows cancellation but not consumption of a stale review", async () => {
  await observe();
  await issue();
  await invalidate.execute(db);
  await stale(consume());
  await sql`UPDATE capybara.device_restart_reviews SET invalidated_at=issued_at`.execute(db);
});

it("rejects a stale decision even after successful confirmation", async () => {
  await confirmed();
  await invalidate.execute(db);
  await stale(commit());
  await update().set({ phase: "abandoned" }).execute();
});

it("does not reuse evidence behind the current sequence after migration reapplication", async () => {
  await confirmed();
  await sql`UPDATE capybara.device_restart_cursors SET high_water=high_water+1`.execute(db);
  await upgrade("0320_device_restart_fence");
  await stale(commit());
});

it("keeps a valid confirmation when a competing invalidation rolls back", async () => {
  await confirmed();
  const rollback = new Error("rollback");
  await expect(
    db.transaction().execute(async (tx) => {
      await invalidate.execute(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  await commit();
});

it("rechecks authority after a conflicting cursor update commits", async () => {
  await confirmed();
  let result: Promise<unknown> | undefined;
  await db.transaction().execute(async (tx) => {
    await invalidate.execute(tx);
    result = commit().catch((error: unknown) => error);
    // The waiter's connection may be new. Inspect live locks instead of
    // reusing a transaction snapshot of the backend list.
    await waitFor(
      async () => {
        const { rows } = await sql`SELECT FROM pg_locks WHERE NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(tx);
        return rows.length === 1;
      },
      10000,
      "restart confirmation waiting on the authority generation",
    );
  });
  await expect(result).resolves.toMatchObject({
    code: "23514",
    message: "stale restart authority",
  });
});

it("retains committed progress without issuing fresh delivery challenges on stale authority", async () => {
  await deliver();
  await invalidate.execute(db);
  await receipt(1);
  await receipt(2);
  await stale(openLease("deliver", 90001));
  await expect(update().set({ phase: "abandoned" }).execute()).rejects.toMatchObject({
    code: "23514",
  });
});

it("records a previously issued delivery acknowledgment but fences a fresh finish", async () => {
  await deliver();
  const id = await openLease("deliver", 90001);
  await invalidate.execute(db);
  await closeLease(id, 90001, "complete");
  await receipt(1);
  await receipt(2);
  await finish();
  await stale(openLease("finish", 90002));
});

it("preserves the terminal acknowledgment of an already issued finish", async () => {
  await deliver();
  await receipt(1);
  await receipt(2);
  await verify("deliver", 90001, "complete");
  await finish();
  const id = await openLease("finish", 90002);
  await invalidate.execute(db);
  await closeLease(id, 90002, "finished");
  await done();
});
