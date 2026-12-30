import { sql } from "kysely";
import { expect, it } from "vitest";
import { provisionRestartCursor } from "../../src/device-access/restart/locked.js";
import { markRestartVisibility } from "../../src/device-access/restart/visibility.js";
import {
  host,
  independent,
  isolated,
  mustReserve,
  owner,
  reserve,
  restartWritersDrained,
  run,
  waitForRestartWriters,
} from "./restart-snapshot-fixture.js";

const mark = () => markRestartVisibility(host, owner);
const cursor = () =>
  host.db
    .selectFrom("device_restart_cursors")
    .select(["writer_horizon", "high_water"])
    .where("org_id", "=", "o")
    .executeTakeFirstOrThrow();

it("drains an archive already written before the cursor existed, without consuming a sequence", async () => {
  await isolated(async () => {
    await sql`UPDATE capybara.conversations SET archived_at=clock_timestamp()
        WHERE org_id='o' AND id='chat-tree_B'`.execute(host.db.db);
    await independent(async () => {
      await provisionRestartCursor(host, owner);
      expect(await mark()).toBe(false);
    });
    await independent(async () => {
      expect(await reserve()).toBeUndefined();
      expect(await mark()).toBe(false);
      expect((await cursor()).writer_horizon).toBeNull();
    });
    await independent(async () => {
      expect(await mark()).toBe(true);
      expect(await reserve()).toBeUndefined();
    });
    await independent(async () => {
      expect(await reserve()).toBeUndefined();
      expect(await restartWritersDrained()).toBe(false);
      expect((await cursor()).high_water).toBe("0");
    });
  });
  await waitForRestartWriters();
  expect(await run(reserve, "repeatable read")).toBeUndefined();
  const first = await run(cursor);
  expect(first.writer_horizon).toMatch(/^\d+$/);
  expect(await run(mark)).toBe(true);
  expect(await run(cursor)).toEqual(first);
  await expect(
    run(async () => {
      await sql`UPDATE capybara.device_restart_cursors SET writer_horizon=1 WHERE org_id='o'`.execute(
        host.db.db,
      );
    }),
  ).rejects.toThrow("invalid restart writer horizon");
  await isolated(async () => {
    expect((await mustReserve()).scope.sequence).toBe(1);
  });
});
