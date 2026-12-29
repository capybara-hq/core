import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sql } from "kysely";
import { beforeAll, expect, it } from "vitest";
import { waitFor } from "../helpers/runs.js";
import {
  begin,
  db,
  deliver,
  issue,
  observed,
  openLease,
  receipt,
  restartFixture,
  scope,
  update,
  verify,
  work,
} from "./restart-fixture.js";

restartFixture("0320");
beforeAll(async () => {
  const migration = await readFile(
    new URL("../../src/migrations/0323_device_restart_boot.sql", import.meta.url),
    "utf8",
  );
  const apply = sql.raw(`SET LOCAL search_path TO capybara, public; ${migration}`);
  await apply.execute(db);
  await apply.execute(db);
});

const hello = (boot: string | null) =>
  sql`UPDATE capybara.device_machines SET boot_id=${boot},program_run_id=gen_random_uuid(),
      last_seen_at=now() WHERE org_id='one'`;
const stale = (write: Promise<unknown>) =>
  expect(write).rejects.toMatchObject({ code: "23514", message: "stale restart authority" });
async function generation() {
  const result = await sql<{ n: string }>`SELECT authority_generation AS n
      FROM capybara.device_restart_cursors WHERE org_id='one'`.execute(db);
  return result.rows[0]?.n;
}

async function preparing() {
  await hello(scope.boot_id).execute(db);
  await begin();
  await work(1);
  await work(2);
  await update().set({ phase: "preparing" }).execute();
}

async function prepare() {
  await preparing();
  await verify("prepare", 0);
  await update().set({ phase: "prepared" }).execute();
}

async function observe() {
  await prepare();
  await hello(observed).execute(db);
  await update().set({ observed_boot_id: observed }).execute();
  await verify("observe", 1);
  await update().set({ phase: "observed" }).execute();
}

it("keeps the first new boot eligible without substituting a hello for proof", async () => {
  await prepare();
  await hello(scope.boot_id).execute(db);
  await hello(observed).execute(db);
  await hello(observed).execute(db);
  expect(await generation()).toBe("1");
  const { rows } =
    await sql`SELECT phase,observed_boot_id FROM capybara.device_restart_attempts`.execute(db);
  expect(rows).toEqual([{ phase: "prepared", observed_boot_id: null }]);
  await update().set({ observed_boot_id: observed }).execute();
  await verify("observe", 1);
  await update().set({ phase: "observed" }).execute();
  await hello(observed).execute(db);
  await issue();
});

it("fences a boot change during preparation even if the original boot returns", async () => {
  await preparing();
  await hello(observed).execute(db);
  await hello(scope.boot_id).execute(db);
  await stale(openLease("prepare", 0));
  await update().set({ phase: "abandoned" }).execute();
});

it.each([
  null,
  "",
  "unknown",
  "00000000-0000-4000-8000-00000000000A",
  "00000000-0000-1000-8000-000000000000",
])("rejects an invalid first boot %s immediately", async (boot) => {
  await prepare();
  await hello(boot).execute(db);
  await stale(update().set({ observed_boot_id: observed }).execute());
});

it.each([scope.boot_id, randomUUID()])(
  "rejects a second boot %s before observation",
  async (boot) => {
    await prepare();
    await hello(observed).execute(db);
    await hello(boot).execute(db);
    await stale(update().set({ observed_boot_id: observed }).execute());
  },
);

it("rejects a return to the observed boot in a single transaction", async () => {
  await observe();
  await db.transaction().execute(async (tx) => {
    await hello(randomUUID()).execute(tx);
    await hello(observed).execute(tx);
  });
  await stale(issue());
});

it("rolls back contradictory reports with their invalidation", async () => {
  await observe();
  const rollback = new Error("rollback");
  await expect(
    db.transaction().execute(async (tx) => {
      await hello(randomUUID()).execute(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  await issue();
});

it("preserves committed receipts but refuses another delivery lease on a changed boot", async () => {
  await hello(observed).execute(db);
  await deliver();
  await hello(randomUUID()).execute(db);
  await hello(observed).execute(db);
  await receipt(1);
  await stale(openLease("deliver", 90001));
  await expect(update().set({ phase: "abandoned" }).execute()).rejects.toMatchObject({
    code: "23514",
  });
});

it("reads the preparation committed while the first boot report waits on the cursor", async () => {
  await preparing();
  await verify("prepare", 0);
  let changed: Promise<unknown> | undefined;
  await db.transaction().execute(async (tx) => {
    await sql`UPDATE capybara.device_restart_attempts SET phase='prepared' WHERE org_id='one'`.execute(
      tx,
    );
    changed = hello(observed)
      .execute(db)
      .catch((e: unknown) => e);
    await waitFor(
      async () => {
        const { rows } = await sql`SELECT FROM pg_locks WHERE NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(tx);
        return rows.length === 1;
      },
      10000,
      "first boot report waiting on the preparation",
    );
  });
  await expect(changed).resolves.toMatchObject({ numAffectedRows: 1n });
  expect(await generation()).toBe("1");
  await update().set({ observed_boot_id: observed }).execute();
  await verify("observe", 1);
});

async function changedThrough() {
  const result = await sql<{
    n: string;
  }>`SELECT boot_changed_through AS n FROM capybara.device_restart_cursors WHERE org_id='one'`.execute(
    db,
  );
  return result.rows[0]?.n;
}

it.each(["abandoned", "expired"] as const)(
  "retains an unobserved first boot change after the attempt is %s",
  async (phase) => {
    await prepare();
    await hello(observed).execute(db);
    expect(await changedThrough()).toBe("1");
    expect(await generation()).toBe("1");
    await update().set({ phase }).execute();
    await hello(scope.boot_id).execute(db);
    expect(await changedThrough()).toBe("1");
    expect(await generation()).toBe("1");
  },
);

it("distinguishes same-boot cancellation from a later change after cancellation", async () => {
  await prepare();
  await update().set({ phase: "abandoned" }).execute();
  await hello(scope.boot_id).execute(db);
  expect(await changedThrough()).toBe("0");
  await begin(2, randomUUID());
  await sql`UPDATE capybara.device_restart_attempts SET phase='expired' WHERE sequence=2`.execute(
    db,
  );
  await hello(observed).execute(db);
  expect(await changedThrough()).toBe("2");
  await hello(scope.boot_id).execute(db);
  expect(await changedThrough()).toBe("2");
  expect(await generation()).toBe("1");
});

it("never rewinds the recorded change or advances it beyond allocated history", async () => {
  await prepare();
  for (const n of [-1, 2]) {
    await expect(
      sql`UPDATE capybara.device_restart_cursors SET boot_changed_through=${n}`.execute(db),
    ).rejects.toMatchObject({ code: "23514" });
  }
  await hello(observed).execute(db);
  await expect(
    sql`UPDATE capybara.device_restart_cursors SET boot_changed_through=0`.execute(db),
  ).rejects.toMatchObject({ code: "23514" });
  expect(await changedThrough()).toBe("1");
});
