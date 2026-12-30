import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as probe from "../../src/device-access/restart/probe.js";
import { cancelRestartReview, openRestartReview } from "../../src/device-access/restart/review.js";
import { asOwner, observed, principal, reviews } from "./restart-review-fixture.js";
import { host, owner, run, secondReplica, withVisibleCursor } from "./restart-snapshot-fixture.js";

withVisibleCursor();

async function challenge(phase: "observe" | "confirm", reviewId: string | null, verified: boolean) {
  return run(async () => {
    const db = host.db.db;
    const current = await db
      .selectFrom("device_restart_challenges")
      .selectAll()
      .where("org_id", "=", owner.orgId)
      .where("phase", "=", "observe")
      .executeTakeFirstOrThrow();
    const now = await probe.restartClock(db);
    const attempt = randomUUID();
    if (reviewId)
      await db
        .updateTable("device_restart_reviews")
        .set({ consumed_at: new Date(now) })
        .where("org_id", "=", owner.orgId)
        .where("review_id", "=", reviewId)
        .executeTakeFirstOrThrow();
    await db
      .insertInto("device_restart_challenges")
      .values({
        ...current,
        attempt,
        nonce: randomUUID(),
        phase,
        review_id: reviewId,
        closed_at: null,
        verified_outcome: null,
        issued_at: new Date(now),
        deadline: new Date(now + 15000),
      })
      .execute();
    if (verified)
      await db
        .updateTable("device_restart_challenges")
        .set({ verified_outcome: "proof", closed_at: new Date(now) })
        .where("org_id", "=", owner.orgId)
        .where("attempt", "=", attempt)
        .executeTakeFirstOrThrow();
    return attempt;
  });
}

it("serializes duplicate owner tabs and cancels only the exact review and its pending confirmation", async () => {
  const { ctx, user, id, cleanup, link } = await observed();
  const other = await principal();
  const peer = await secondReplica();
  try {
    const second = { ...peer.host, transactions: peer.transactions, targets: ctx.targets };
    const open = (h = ctx, p = user) => asOwner(() => openRestartReview(h, p, owner.deviceId));
    const cancel = (reviewId: string, h = ctx, p = user) =>
      asOwner(() => cancelRestartReview(h, p, owner.deviceId, reviewId));
    const [first, duplicate] = await Promise.all([open(), open(second)]);
    if (!first) throw Error("Missing owner review");
    expect(duplicate).toEqual(first);
    expect(await cancel(first.reviewId, second, other.user)).toBe(false);
    expect(await cancel("invalid")).toBe(false);
    expect(await cancel(randomUUID())).toBe(false);
    expect(await open()).toEqual(first);
    const attempt = await challenge("confirm", first.reviewId, false);
    expect(
      (await Promise.all([cancel(first.reviewId), cancel(first.reviewId, second)])).sort(),
    ).toEqual([false, true]);
    expect(await open()).toBeUndefined();
    await run(async () => {
      const db = host.db.db;
      const row = await db
        .selectFrom("device_restart_challenges")
        .selectAll()
        .where("org_id", "=", owner.orgId)
        .where("attempt", "=", attempt)
        .executeTakeFirstOrThrow();
      expect(row.closed_at).not.toBeNull();
      expect(row.verified_outcome).toBeNull();
      const parent = await db
        .selectFrom("device_restart_attempts")
        .selectAll()
        .where("org_id", "=", owner.orgId)
        .where("snapshot_id", "=", id)
        .executeTakeFirstOrThrow();
      expect(parent.phase).toBe("observed");
      expect(parent.decision_id).toBeNull();
      expect(
        await db
          .selectFrom("device_restart_work")
          .select("tree_id")
          .where("org_id", "=", owner.orgId)
          .where("snapshot_id", "=", id)
          .execute(),
      ).toHaveLength(3);
    });
    await challenge("observe", null, true);
    const next = await open(second);
    expect(next?.reviewId).toBeDefined();
    expect(next?.reviewId).not.toBe(first.reviewId);
    expect(await cancel(first.reviewId)).toBe(false);
    expect(await open()).toEqual(next);
    expect(await open(ctx, other.user)).toBeUndefined();
    expect((await reviews()).every((r) => r.invalidated_at !== null)).toBe(true);
    expect(await open()).toBeUndefined();
    await challenge("observe", null, true);
    for (const cause of ["deadline", "replacement", "challenge"]) {
      const review = await open();
      if (!review) throw Error("Expected fresh review");
      const pending = await challenge("confirm", review.reviewId, false);
      expect(await open(second)).toBeUndefined();
      expect(
        (await reviews()).find((r) => r.review_id === review.reviewId)?.invalidated_at,
      ).toBeNull();
      const last = await run(() =>
        host.db.db
          .selectFrom("device_restart_challenges")
          .select("deadline")
          .where("org_id", "=", owner.orgId)
          .where("attempt", "=", pending)
          .executeTakeFirstOrThrow(),
      );
      const clock = vi.spyOn(probe, "restartClock");
      try {
        if (cause === "deadline") clock.mockResolvedValue(review.deadline);
        else if (cause === "challenge") clock.mockResolvedValue(last.deadline.getTime());
        else cleanup.mockResolvedValueOnce({ ...link, connectionId: randomUUID() });
        expect(await open(second)).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
      const closed = await run(() =>
        host.db.db
          .selectFrom("device_restart_challenges")
          .select(["closed_at", "verified_outcome"])
          .where("org_id", "=", owner.orgId)
          .where("attempt", "=", pending)
          .executeTakeFirstOrThrow(),
      );
      expect(closed).toEqual({ closed_at: expect.any(Date), verified_outcome: null });
      expect((await reviews()).every((r) => r.invalidated_at !== null)).toBe(true);
      expect(await open()).toBeUndefined();
      await challenge("observe", null, true);
    }
    const race = await Promise.all([open(), open(second, other.user)]);
    expect(race.filter(Boolean)).toHaveLength(1);
    expect((await reviews()).every((r) => r.invalidated_at !== null)).toBe(true);
  } finally {
    await peer.close();
  }
});
