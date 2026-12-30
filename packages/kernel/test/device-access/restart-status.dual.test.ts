import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readRestartStatus } from "../../src/device-access/restart/status.js";
import type { Principal } from "../../src/identity/principal.js";
import { asOwner, principal, reviews } from "./restart-review-fixture.js";
import {
  host,
  mustReserve,
  observe,
  owner,
  reboot,
  run,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

it("reports only saved owner progress across replicas without preparing or opening a review", async () => {
  const { user } = await principal();
  const peer = await secondReplica();
  try {
    const read = (p: Principal = user, id = owner.deviceId) =>
      asOwner(() => readRestartStatus({ ...peer.host, transactions: peer.transactions }, p, id));
    expect(await read()).toEqual({ state: "eligible", count: 3 });
    expect(await read({ ...user, sessionId: randomUUID() })).toEqual({ state: "none" });
    expect(await read({ ...user, account: { ...user.account, id: "other" } })).toEqual({
      state: "none",
    });
    expect(await read(user, "missing")).toEqual({ state: "none" });
    const first = await run(mustReserve);
    const saved = { snapshotId: first.scope.snapshotId, expiresAt: first.scope.expiresAt };
    expect(await read()).toEqual({ state: "preparing", ...saved });
    await expect(
      read({ kind: "user", via: "pat", account: user.account, tokenId: randomUUID() }),
    ).rejects.toThrow();
    await expect(
      read({ kind: "service", role: "admin", orgId: owner.orgId, tokenId: randomUUID() }),
    ).rejects.toThrow();
    await expect(
      read({ ...user, account: { ...user.account, mustChangePassword: true } }),
    ).rejects.toThrow();
    expect(await read(user, "missing")).toEqual({ state: "none" });
    expect(await read({ ...user, sessionId: randomUUID() })).toEqual({ state: "none" });
    expect(await read({ ...user, account: { ...user.account, id: "other" } })).toEqual({
      state: "none",
    });
    await run(() => observe(first, true));
    expect(await read()).toEqual({ state: "awaitingObservation", ...saved });
    expect(await read()).toEqual({ state: "awaitingObservation", ...saved });
    expect(await reviews()).toHaveLength(0);
    await run(() =>
      host.db.db
        .updateTable("device_restart_attempts")
        .set({ phase: "expired" })
        .where("org_id", "=", owner.orgId)
        .where("snapshot_id", "=", saved.snapshotId)
        .executeTakeFirstOrThrow(),
    );
    expect(await read()).toEqual({ state: "unresolved" });
    await run(() => reboot(first.bootId));
    expect(await read()).toEqual({ state: "unresolved" });
    await run(() =>
      host.db.db
        .updateTable("sessions")
        .set({ revoked_at: new Date() })
        .where("id", "=", user.sessionId)
        .execute(),
    );
    expect(await read()).toEqual({ state: "none" });
    const another = await principal();
    // Model ordinary binding completion after the terminal attempt. The
    // warning still belongs to the placement until the last stop resolves.
    const stopped = (trees: string[]) =>
      run(() =>
        host.db.db
          .updateTable("device_work_bindings")
          .set({ status: "stopped", stopped_at: new Date() })
          .where("org_id", "=", owner.orgId)
          .where("device_id", "=", owner.deviceId)
          .where("tree_id", "in", trees)
          .returning("id")
          .execute(),
      );
    expect(await stopped(["tree_C", "tree-a"])).toHaveLength(2);
    expect(await read(another.user)).toEqual({ state: "unresolved" });
    expect(await stopped(["tree_B"])).toHaveLength(1);
    expect(await read(another.user)).toEqual({ state: "none" });
  } finally {
    await peer.close();
  }
});
