import { expect, it } from "vitest";
import {
  host,
  isolated,
  mustReserve,
  observe,
  read,
  reboot,
  reserve,
  run,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

const abandon = (snapshotId: string) =>
  host.db
    .updateTable("device_restart_attempts")
    .set({ phase: "abandoned" })
    .where("org_id", "=", "o")
    .where("snapshot_id", "=", snapshotId)
    .executeTakeFirstOrThrow();

it("permits same-boot cancellation but never replaces lost or observed history after a return to the original hello", async () => {
  const [a, b] = await Promise.all([run(mustReserve), run(mustReserve)]);
  expect(a.scope.sequence).toBe(1);
  expect(b).toEqual(a);
  await run(() => abandon(a.scope.snapshotId));
  await isolated(async () => {
    await host.db.deleteFrom("device_restart_work").where("org_id", "=", "o").execute();
    await host.db.deleteFrom("device_restart_attempts").where("org_id", "=", "o").execute();
    expect(await reserve()).toBeUndefined();
  });
  const next = await run(mustReserve);
  expect(next.scope.sequence).toBe(2);
  expect(next.scope.snapshotId).not.toBe(a.scope.snapshotId);
  await run(async () => {
    await observe(next);
    await abandon(next.scope.snapshotId);
  });
  await run(() => reboot(next.bootId));
  await run(async () => {
    expect(await read(next.scope.snapshotId)).toBeUndefined();
    expect(await reserve()).toBeUndefined();
  });
});
