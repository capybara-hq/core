import { expect, it } from "vitest";
import {
  host,
  mustReserve,
  observe,
  read,
  reboot,
  reserve,
  run,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

it("never prepares the placement again when a changed hello precedes cancellation without an observation", async () => {
  const first = await run(mustReserve);
  await run(() => observe(first, true));
  await run(async () => {
    await host.db
      .updateTable("device_restart_attempts")
      .set({ phase: "abandoned" })
      .where("org_id", "=", "o")
      .where("snapshot_id", "=", first.scope.snapshotId)
      .where("observed_boot_id", "is", null)
      .returning("snapshot_id")
      .executeTakeFirstOrThrow();
  });
  await run(() => reboot(first.bootId));
  await run(async () => {
    expect(await read(first.scope.snapshotId)).toBeUndefined();
    expect(await reserve()).toBeUndefined();
  });
});
