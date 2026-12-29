import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type RestartProjectionHost,
  readLockedRestartProjection,
} from "../../src/device-access/restart/locked.js";
import type { DeviceOwner } from "../../src/devices/owner-consent.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OrgLock } from "../../src/orgs/org-lock.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionConfigPublication } from "../../src/sandbox/permission-config-publication.js";
import { runConfig, startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { seedRestartEnrollment } from "./restart-enrollment-fixture.js";
import { seedRestartWork } from "./restart-work-fixture.js";

let pg: TestContainer, redis: TestContainer, kernel: TestKernel;
let host: RestartProjectionHost;
let target: Awaited<ReturnType<typeof seedRestartEnrollment>>;
const owner: DeviceOwner = { orgId: "o", deviceId: "d", accountId: "a" };
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  kernel = await startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }));
  const { app } = kernel;
  host = {
    db: app.get(KernelDb),
    owners: app.get(OwnerLock),
    orgs: app.get(OrgLock),
    publication: app.get(PermissionConfigPublication),
    epochs: app.get(PermissionAuthorityEpochStore),
  };
  await withOrgScope(owner.orgId, () =>
    app.get(TransactionHost).run(async () => {
      const db = host.db.db;
      target = await seedRestartEnrollment(db);
      await seedRestartWork(db, target);

      await db
        .insertInto("device_restart_cursors")
        .values({
          org_id: owner.orgId,
          device_id: owner.deviceId,
          account_id: owner.accountId,
          machine_id: target.machineId,
          service: "local-agents.agents",
          high_water: 11,
          authority_generation: "9007199254740993",
        })
        .execute();
    }),
  );
});
afterAll(async () => {
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

// Keep ordinary test changes local to their transaction.
async function isolated(check: () => Promise<void>) {
  const rollback = new Error("rollback fixture");
  const task = withOrgScope(owner.orgId, () =>
    kernel.app.get(TransactionHost).run(async () => {
      await check();
      throw rollback;
    }),
  );
  try {
    await task;
  } catch (error) {
    if (error !== rollback) throw error;
    return;
  }
  throw new Error("unexpected fixture commit");
}

it("refuses to read evidence outside the caller's transaction", async () => {
  await expect(
    withOrgScope(owner.orgId, () => readLockedRestartProjection(host, owner)),
  ).rejects.toThrow("need a transaction");
});

it("reads the complete projection under the exclusive device lock and preserves bigint generations", () =>
  isolated(async () => {
    const generation = await host.db
      .selectFrom("device_restart_cursors")
      .select("authority_generation")
      .where("org_id", "=", owner.orgId)
      .executeTakeFirstOrThrow();
    const projection = await readLockedRestartProjection(host, owner);
    kernel.app.get(PermissionAuthorityLock).assertHeld("device", owner.deviceId, true);
    expect(projection?.owner).toEqual(owner);
    expect(projection?.enrollment.machineId).toBe(target.machineId);
    expect(projection?.work.map((w) => w.treeId)).toEqual(["tree-a", "tree_B", "tree_C"]);
    expect(projection?.highWater).toBe("11");
    expect(projection?.authorityGeneration).toBe(generation.authority_generation);
    expect(BigInt(generation.authority_generation)).toBeGreaterThan(
      BigInt(Number.MAX_SAFE_INTEGER),
    );
    expect(projection?.deviceEpoch).toBe(0);
  }));

it("never creates a missing enrollment cursor", () =>
  isolated(async () => {
    // A live enrollment protects its high-water mark. Reproduce pre-allocation
    // state by removing the synthetic cursor only while its owner is revoked.
    await sql`UPDATE capybara.device_machines SET revoked_at=now() WHERE org_id='o';
      DELETE FROM capybara.device_restart_cursors WHERE org_id='o';
      UPDATE capybara.device_machines SET revoked_at=NULL WHERE org_id='o'`.execute(host.db.db);
    expect(await readLockedRestartProjection(host, owner)).toBeUndefined();
    expect(
      await host.db
        .selectFrom("device_restart_cursors")
        .select("machine_id")
        .where("org_id", "=", owner.orgId)
        .execute(),
    ).toEqual([]);
  }));

it("refuses a different administrator and a mismatched organization scope", () =>
  isolated(async () => {
    await sql`INSERT INTO capybara.accounts (id,display_name) VALUES ('other','Other');
 INSERT INTO capybara.memberships (org_id,account_id,role) VALUES ('o','other','admin')`.execute(
      host.db.db,
    );
    await expect(
      readLockedRestartProjection(host, { ...owner, accountId: "other" }),
    ).rejects.toMatchObject({ code: "device.not_found" });
    expect(
      await withOrgScope("unrelated", () => readLockedRestartProjection(host, owner)),
    ).toBeUndefined();
  }));

it("does not accept a disabled account", () =>
  isolated(async () => {
    await sql`UPDATE capybara.accounts SET status='disabled' WHERE id='a'`.execute(host.db.db);
    expect(await readLockedRestartProjection(host, owner)).toBeUndefined();
  }));

it("reads changed permission epochs and rejects changed work", () =>
  isolated(async () => {
    const first = await readLockedRestartProjection(host, owner);
    if (!first) throw new Error("missing initial projection");
    const next = await kernel.app
      .get(PermissionAuthorityEpochStore)
      .bumpLocked("device", owner.deviceId, first.deviceEpoch);
    expect((await readLockedRestartProjection(host, owner))?.deviceEpoch).toBe(next);
    await sql`UPDATE capybara.device_local_launches SET stop_acknowledged=true WHERE org_id='o' AND tree_id='tree_B'`.execute(
      host.db.db,
    );
    expect(await readLockedRestartProjection(host, owner)).toBeUndefined();
  }));

it("rejects a replica with stale permission publication", () =>
  isolated(async () => {
    await sql`UPDATE capybara.permission_config_publication SET fingerprint=repeat('a',64) WHERE id='platform'`.execute(
      host.db.db,
    );
    await expect(readLockedRestartProjection(host, owner)).rejects.toThrow(
      "permission configuration",
    );
  }));

it("rereads the source after a competing stop acknowledgment releases the cursor", () =>
  withOrgScope(owner.orgId, async () => {
    const txHost = kernel.app.get(TransactionHost);
    let projection: Promise<unknown> | undefined;
    const mark = (value: boolean) =>
      host.db
        .updateTable("device_local_launches")
        .set({ stop_acknowledged: value })
        .where("org_id", "=", owner.orgId)
        .where("tree_id", "=", "tree_B")
        .returning("tree_id")
        .executeTakeFirstOrThrow();
    try {
      await txHost.run(async () => {
        await mark(true);
        projection = txHost
          .run(() => readLockedRestartProjection(host, owner), { propagation: "requires_new" })
          .catch((error: unknown) => error);
        await waitFor(
          async () => {
            const { rows } = await sql`SELECT FROM pg_locks WHERE NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(host.db.db);
            return rows.length === 1;
          },
          10000,
          "projection waiting for the launch writer",
        );
      });
      await expect(projection).resolves.toBeUndefined();
    } finally {
      await projection;
      await txHost.run(() => mark(false));
    }
  }));
