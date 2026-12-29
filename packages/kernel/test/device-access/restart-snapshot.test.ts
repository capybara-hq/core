import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { readLockedRestartProjection } from "../../src/device-access/restart/locked.js";
import {
  readRestartSnapshot,
  reserveRestartSnapshot,
} from "../../src/device-access/restart/snapshot.js";
import {
  restartSnapshotPhase,
  snapshotMaterial,
  snapshotRows,
} from "../../src/device-access/restart/snapshot-material.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  generation,
  host,
  isolated,
  limit,
  mustReserve,
  observe,
  owner,
  read,
  reboot,
  reserve,
  run,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

const attempts = () =>
  host.db
    .selectFrom("device_restart_attempts")
    .selectAll()
    .where("org_id", "=", owner.orgId)
    .execute();

it("requires an explicit transaction and matching owner and org", async () => {
  await expect(withOrgScope("o", reserve)).rejects.toThrow("need a transaction");
  await isolated(async () => {
    for (const override of [{ orgId: "other" }, { accountId: "other" }]) {
      expect(await reserveRestartSnapshot(host, { ...owner, ...override }, limit)).toBeUndefined();
    }
    await expect(
      reserveRestartSnapshot(host, { ...owner, deviceId: "other" }, limit),
    ).rejects.toMatchObject({ code: "device.not_found" });
    expect(await attempts()).toEqual([]);
  });
});

it("stores all three trees and exact dispatch microseconds once, even across a repeated reservation", () =>
  isolated(async () => {
    const first = await mustReserve();
    expect(first.phase).toBe("preparing");
    expect(first.scope.sequence).toBe(1);
    expect(first.work.treeIds).toEqual(["tree-a", "tree_B", "tree_C"]);
    expect(await reserve()).toEqual(first);
    expect(await read(first.scope.snapshotId)).toEqual(first);
    expect(await read(randomUUID())).toBeUndefined();
    const rows = await attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.expires_at.getTime()).toBe(first.scope.expiresAt);
    expect(rows[0]?.created_at.getTime()).toBe(first.scope.expiresAt - 86400000);
    const work = await host.db
      .selectFrom("device_restart_work")
      .where("org_id", "=", "o")
      .select([
        "ordinal",
        "tree_id",
        sql<string>`to_char(dispatched_at AT TIME ZONE 'UTC','SS.US')`.as("stamp"),
      ])
      .orderBy("ordinal")
      .execute();
    expect(work).toEqual(
      first.work.treeIds.map((tree_id, i) => ({ ordinal: i + 1, tree_id, stamp: "03.456789" })),
    );
  }));

it("does not reserve oversized work or retain sequence or evidence after rollback", async () => {
  await isolated(async () => {
    expect(await reserveRestartSnapshot(host, owner, 512)).toBeUndefined();
    expect(await attempts()).toEqual([]);
    expect((await mustReserve()).scope.sequence).toBe(1);
  });
  await run(async () => {
    expect(await attempts()).toEqual([]);
    expect(
      await host.db
        .selectFrom("device_restart_cursors")
        .selectAll()
        .where("org_id", "=", "o")
        .execute(),
    ).toMatchObject([{ high_water: "0" }]);
  });
});

it("never replaces a preparing snapshot with a new boot", () =>
  isolated(async () => {
    const first = await mustReserve();
    await host.db
      .updateTable("device_machines")
      .set({ boot_id: randomUUID() })
      .where("org_id", "=", "o")
      .execute();
    expect(await read(first.scope.snapshotId)).toBeUndefined();
    expect(await reserve()).toBeUndefined();
    expect((await attempts()).map((a) => a.boot_id)).toEqual([first.bootId]);
  }));

it("preserves bigint generation and rejects stale authority even when projection data returns", () =>
  isolated(async () => {
    const first = await mustReserve();
    expect(first.scope.sequence).toBe(1);
    expect((await attempts())[0]?.authority_generation).toBe(generation);
    await host.db
      .updateTable("device_restart_cursors")
      .set({ authority_generation: "9007199254740996" })
      .where("org_id", "=", "o")
      .execute();
    expect(await read(first.scope.snapshotId)).toBeUndefined();
    expect(await reserve()).toBeUndefined();
  }));

it("refuses a cursor written under a savepoint of this transaction", () =>
  isolated(async () => {
    const db = host.db.db;
    await sql`SAVEPOINT nested_cursor`.execute(db);
    await db
      .updateTable("device_restart_cursors")
      .set({ authority_generation: sql<string>`authority_generation+1` })
      .where("org_id", "=", "o")
      .execute();
    await sql`RELEASE SAVEPOINT nested_cursor`.execute(db);
    expect(await reserve()).toBeUndefined();
    expect(await attempts()).toEqual([]);
  }));

it("binds the device epoch independently of cursor generation", () =>
  isolated(async () => {
    const first = await mustReserve();
    const other = {
      ...host,
      epochs: {
        async readLocked() {
          return { platform: 0, org: 0, root: null, device: 1 };
        },
      },
    };
    expect(await readRestartSnapshot(other, owner, first.scope.snapshotId, limit)).toBeUndefined();
    expect(await reserveRestartSnapshot(other, owner, limit)).toBeUndefined();
    expect(await read(first.scope.snapshotId)).toEqual(first);
  }));

async function projection() {
  const p = await readLockedRestartProjection(host, owner);
  if (!p) throw new Error("expected projection");
  return p;
}

it("binds original identities, successor, revision and exact decimal generation to the scope", () =>
  isolated(async () => {
    const p = await projection();
    const fixed = {
      snapshotId: randomUUID(),
      sequence: "1",
      bootId: p.enrollment.bootId,
      createdAt: 1800000000000,
    };
    const versions = [
      p,
      { ...p, owner: { ...owner, accountId: "another" } },
      { ...p, enrollment: { ...p.enrollment, ceilingRevision: 2 } },
      { ...p, enrollment: { ...p.enrollment, nextDigest: p.enrollment.digest } },
      { ...p, authorityGeneration: "9007199254740996" },
      { ...p, deviceEpoch: p.deviceEpoch + 1 },
      {
        ...p,
        work: p.work.map((w) => ({ ...w, dispatchedAt: w.dispatchedAt.replace("789", "788") })),
      },
    ];
    const digests = versions.map((v) => snapshotMaterial(v, fixed, limit)?.scope.scopeDigest);
    expect(digests).not.toContain(undefined);
    expect(new Set(digests).size).toBe(versions.length);
    expect(snapshotMaterial({ ...p, work: [...p.work].reverse() }, fixed, limit)).toBeUndefined();
    expect(snapshotMaterial(p, { ...fixed, sequence: "9007199254740992" }, limit)).toBeUndefined();
  }));

// Insert structurally valid synthetic history through the ordinary guards.
// Keep the correct scope digest even when the persisted work differs.
async function history(change: string) {
  const db = host.db.db;
  const p = await projection(),
    e = p.enrollment;
  const row = await db
    .selectNoFrom(sql<Date>`date_trunc('milliseconds',clock_timestamp())`.as("stamp"))
    .executeTakeFirstOrThrow();
  const createdAt = row.stamp.getTime() - (change === "expired" ? 86400000 : 0);
  const snapshotId = randomUUID();
  const fixed = { snapshotId, sequence: "1", bootId: e.bootId, createdAt };
  const material = snapshotMaterial(p, fixed, limit);
  if (!material) throw new Error("missing material");
  const rows = snapshotRows(p, snapshotId);
  const first = rows[0];
  if (!first) throw new Error("missing tree");
  if (change === "missing") rows.pop();
  if (change === "extra")
    rows.push({
      ...first,
      ordinal: 4,
      tree_id: "tree-z",
      binding_id: "b-z",
      start_id: "d-z",
      conversation_id: "c-z",
    });
  if (change === "substitution") first.instance_id = "substituted";
  if (change === "microseconds") first.dispatched_at = first.dispatched_at.replace("789", "788");
  await db
    .insertInto("device_restart_attempts")
    .values({
      org_id: owner.orgId,
      account_id: owner.accountId,
      device_id: owner.deviceId,
      snapshot_id: snapshotId,
      sequence: 1,
      machine_id: e.machineId,
      phase: "collecting",
      service: "local-agents.agents",
      authority_generation: p.authorityGeneration,
      digest: e.digest,
      entry: e.entry,
      placement_id: e.placementId,
      generation: e.generation,
      seal_digest: e.sealDigest,
      epoch: e.epoch,
      pin: e.pin,
      tree_count: rows.length,
      boot_id: e.bootId,
      scope_digest: change === "wrong scope" ? "0".repeat(64) : material.scope.scopeDigest,
      created_at: new Date(createdAt),
      expires_at: new Date(material.scope.expiresAt),
    })
    .execute();
  await db.insertInto("device_restart_work").values(rows).execute();
  await db
    .updateTable("device_restart_attempts")
    .set({ phase: "preparing" })
    .where("org_id", "=", "o")
    .execute();
  return snapshotId;
}

it.each(["missing", "extra", "substitution", "microseconds", "expired", "wrong scope"])(
  "refuses %s history without replacement",
  (change) =>
    isolated(async () => {
      const id = await history(change);
      expect(await read(id)).toBeUndefined();
      expect(await reserve()).toBeUndefined();
      expect((await attempts()).map((a) => a.snapshot_id)).toEqual([id]);
    }),
);

it("matches the unchanged historical fixture", () =>
  isolated(async () => {
    const id = await history("none");
    expect((await read(id))?.phase).toBe("preparing");
  }));

it("expires exactly at the database deadline but retains committed obligations only on the observed boot", () =>
  isolated(async () => {
    const first = await mustReserve();
    const [a] = await attempts();
    if (!a) throw new Error("expected attempt");
    const { expiresAt } = first.scope;
    const old = a.boot_id,
      next = randomUUID();
    expect(restartSnapshotPhase(a, old, a.created_at.getTime() - 1)).toBeUndefined();
    expect(restartSnapshotPhase(a, old, expiresAt - 1)).toBe("preparing");
    expect(restartSnapshotPhase(a, old, expiresAt)).toBeUndefined();
    for (const phase of ["delivering", "finishing"] as const) {
      const committed = {
        ...a,
        phase,
        observed_boot_id: next,
        review_id: randomUUID(),
        decision_id: randomUUID(),
        committed_at: a.created_at,
        journal_complete_at: phase === "finishing" ? a.created_at : null,
      };
      expect(restartSnapshotPhase(committed, next, expiresAt + 1)).toBe(phase);
      expect(restartSnapshotPhase(committed, old, expiresAt)).toBeUndefined();
      expect(restartSnapshotPhase(committed, randomUUID(), expiresAt)).toBeUndefined();
    }
  }));

it("preserves the original boot through observation and refuses a second reboot", () =>
  isolated(async () => {
    const first = await mustReserve();

    await observe(first);
    await reboot(randomUUID());
    expect(await read(first.scope.snapshotId)).toBeUndefined();
    expect(await reserve()).toBeUndefined();
  }));

it("keeps a saved reservation across title edits but rejects an archive and restore", () =>
  isolated(async () => {
    const saved = await mustReserve();
    const db = host.db.db;
    await sql`UPDATE capybara.conversations SET title='A new title'
      WHERE org_id='o' AND id='chat-tree_B'`.execute(db);
    expect(await read(saved.scope.snapshotId)).toEqual(saved);
    await sql`UPDATE capybara.conversations SET archived_at=clock_timestamp()
      WHERE org_id='o' AND id='chat-tree_B'`.execute(db);
    expect(await read(saved.scope.snapshotId)).toBeUndefined();
    await sql`UPDATE capybara.conversations SET archived_at=NULL
      WHERE org_id='o' AND id='chat-tree_B'`.execute(db);
    expect(await read(saved.scope.snapshotId)).toBeUndefined();
    expect(await reserve()).toBeUndefined();
    expect((await attempts()).map((a) => a.snapshot_id)).toEqual([saved.scope.snapshotId]);
  }));
