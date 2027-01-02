import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { prepareRestartIntent } from "../../src/device-access/restart/intent.js";
import { reserveRestartSnapshot } from "../../src/device-access/restart/snapshot.js";
import { readRestartStatus } from "../../src/device-access/restart/status.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { history } from "./restart-history-fixture.js";
import { asOwner, principal } from "./restart-review-fixture.js";
import {
  gatewayHost,
  hint,
  host,
  isolated,
  limit,
  obligations,
  owner,
  preparationRoute,
  read,
  reboot,
  reserve,
  run,
  secondReplica,
  verifiedLease,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

it("only replaces an expired preparation through the owner on the same live boot, once across replicas", async () => {
  const { user } = await principal();
  const old = await run(() => history("expired"));
  const before = await obligations();
  const route = await run(preparationRoute);
  const peer = await secondReplica();
  const rows = () =>
    run(() =>
      host.db.db
        .selectFrom("device_restart_attempts")
        .select(["phase", "snapshot_id", "sequence"])
        .where("org_id", "=", owner.orgId)
        .orderBy("sequence")
        .execute(),
    );
  const initial = [{ phase: "preparing", snapshot_id: old, sequence: "1" }];
  const prepare = (base: Omit<ReturnType<typeof gatewayHost>, "outbox">, fail = false) =>
    asOwner(() =>
      prepareRestartIntent(
        {
          ...base,
          targets: { restart: async () => route },
          outbox: fail
            ? {
                add: async () => {
                  throw Error("delivery refused");
                },
              }
            : new OutboxService(base.transactions, base.db, async () => {}),
        },
        user,
        owner.deviceId,
      ),
    );
  try {
    expect(await run(() => read(old))).toBeUndefined();
    expect(await run(reserve)).toBeUndefined();
    const other = { ...peer.host, transactions: peer.transactions };
    expect(await asOwner(() => readRestartStatus(other, user, owner.deviceId))).toEqual({
      state: "unresolved",
    });
    expect(await rows()).toEqual(initial);
    await expect(prepare(other, true)).rejects.toThrow("delivery refused");
    expect(await rows()).toEqual(initial);
    // A lost wakeup may leave an expired preparing record. A recorded
    // response must be renewable too, but only before any changed boot.
    await run(async () => {
      const row = await host.db.db
        .selectFrom("device_restart_attempts")
        .select("created_at")
        .where("org_id", "=", owner.orgId)
        .where("snapshot_id", "=", old)
        .executeTakeFirstOrThrow();
      await verifiedLease(old, row.created_at, null);
      await host.db.db
        .updateTable("device_restart_attempts")
        .set({ phase: "prepared" })
        .where("org_id", "=", owner.orgId)
        .where("snapshot_id", "=", old)
        .executeTakeFirstOrThrow();
    });
    await isolated(async () => {
      await reboot(randomUUID());
      expect(
        await reserveRestartSnapshot(host, owner, route.maxFrameBytes, hint, "owner-prepare"),
      ).toBeUndefined();
      await reboot(route.bootId);
      expect(
        await reserveRestartSnapshot(host, owner, limit, hint, "owner-prepare"),
      ).toBeUndefined();
    });
    expect(await asOwner(() => readRestartStatus(other, user, owner.deviceId))).toEqual({
      state: "unresolved",
    });
    const [a, b] = await Promise.all([prepare(other), prepare(gatewayHost())]);
    expect(a).toEqual({ state: "preparing", snapshotId: expect.any(String) });
    expect(b).toEqual(a);
    expect(a?.snapshotId).not.toBe(old);
    expect(await rows()).toEqual([
      { phase: "expired", snapshot_id: old, sequence: "1" },
      { phase: "preparing", snapshot_id: a?.snapshotId, sequence: "2" },
    ]);
    expect(await obligations()).toEqual(before);
    await run(() => reboot(randomUUID()));
    await run(() => reboot(route.bootId));
    expect(await asOwner(() => readRestartStatus(other, user, owner.deviceId))).toEqual({
      state: "unresolved",
    });
    expect(await prepare(other)).toBeUndefined();
    expect(await obligations()).toEqual(before);
  } finally {
    await peer.close();
  }
});
