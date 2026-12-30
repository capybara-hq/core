import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { beforeAll, expect, it } from "vitest";
import { openRestartReview } from "../../src/device-access/restart/review.js";
import { asOwner, observed, reviews } from "./restart-review-fixture.js";
import { host, owner, run, withVisibleCursor } from "./restart-snapshot-fixture.js";

withVisibleCursor();
let f: Awaited<ReturnType<typeof observed>>;
beforeAll(async () => {
  f = await observed();
});
const open = () => asOwner(() => openRestartReview(f.ctx, f.user, owner.deviceId));
it("rejects ambient transactions, wrong scope, tokens and unknown sessions", async () => {
  const { ctx, user } = f;
  await expect(openRestartReview(ctx, user, owner.deviceId)).rejects.toThrow();
  await expect(run(open)).rejects.toThrow();
  for (const p of [
    { ...user, sessionId: randomUUID() },
    { kind: "user", via: "pat", tokenId: "token", account: user.account },
    { kind: "service", role: "admin", tokenId: "token", orgId: "o" },
  ] as const) {
    await expect(asOwner(() => openRestartReview(ctx, p, owner.deviceId))).rejects.toThrow();
  }
  expect(await reviews()).toEqual([]);
});
it("does not offer review on a different lease, program or capacity", async () => {
  const { cleanup, link } = f;
  for (const change of [
    { connectionId: randomUUID() },
    { programRunId: randomUUID() },
    { maxFrameBytes: 128 },
  ]) {
    cleanup.mockResolvedValueOnce({ ...link, ...change });
    expect(await open()).toBeUndefined();
  }
  expect(await reviews()).toEqual([]);
});
it("rolls back when the connection changes before commit", async () => {
  f.cleanup
    .mockResolvedValueOnce(f.link)
    .mockResolvedValueOnce({ ...f.link, connectionId: randomUUID() });
  await expect(open()).rejects.toThrow();
  expect(await reviews()).toEqual([]);
});
it("returns only the owner display fields and reopens the same unconsumed review within its original deadline", async () => {
  const { user } = f;
  const { expires_at } = await run(() =>
    host.db.db
      .updateTable("sessions")
      .set({
        expires_at: sql<Date>`date_trunc('milliseconds',clock_timestamp())+interval '2 minutes'`,
      })
      .where("id", "=", user.sessionId)
      .returning("expires_at")
      .executeTakeFirstOrThrow(),
  );
  const view = await open();
  expect(view).toEqual({
    reviewId: expect.any(String),
    deadline: expires_at.getTime(),
    deviceId: owner.deviceId,
    deviceName: "Test",
    service: "local-agents.agents",
    conversations: ["chat-tree-a", "chat-tree_B", "chat-tree_C"].map((id) => ({ id, title: null })),
  });
  expect(await open()).toEqual(view);
  const saved = await reviews();
  expect(saved).toHaveLength(1);
  expect(saved[0]?.session_hash).not.toBe(user.sessionId);
  expect(saved[0]?.consumed_at).toBeNull();
});
