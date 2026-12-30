import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  cancelRestartReview,
  confirmRestartReview,
  openRestartReview,
} from "../../src/device-access/restart/review.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { asOwner, observed, principal, reviews } from "./restart-review-fixture.js";
import { host, owner, run, secondReplica, withVisibleCursor } from "./restart-snapshot-fixture.js";

withVisibleCursor();
async function pending() {
  return run(async () => {
    const db = host.db.db;
    const challenges = await db
      .selectFrom("device_restart_challenges")
      .selectAll()
      .where("org_id", "=", owner.orgId)
      .where("phase", "=", "confirm")
      .execute();
    const notices = await db
      .selectFrom("outbox")
      .select(["job_id", "data"])
      .where("org_id", "=", owner.orgId)
      .where("job_name", "=", "device-restart-confirm")
      .execute();
    return { challenges, notices };
  });
}
it("consumes one owner confirmation across replicas, rolling back on lost lease or missing outbox", async () => {
  const { ctx, user, id, link, cleanup } = await observed();
  const peer = await secondReplica();
  try {
    const other = await principal();
    const second = { ...peer.host, transactions: peer.transactions, targets: ctx.targets };
    const view = await asOwner(() => openRestartReview(ctx, user, owner.deviceId));
    if (!view) throw Error("Missing review");
    const add = (base: typeof ctx) => ({
      ...base,
      outbox: new OutboxService(base.transactions, base.db, async () => {}),
    });
    const one = add(ctx);
    const two = add(second);
    const confirm = (base = one, r = view.reviewId, p = user) =>
      asOwner(() => confirmRestartReview(base, p, owner.deviceId, r));
    const upper = view.reviewId.toUpperCase();
    if (upper !== view.reviewId) expect(await confirm(one, upper)).toBe(false);
    expect(await confirm(one, "bad")).toBe(false);
    expect(await confirm(two, randomUUID())).toBe(false);
    expect(await confirm(two, view.reviewId, other.user)).toBe(false);
    vi.spyOn(one.outbox, "add").mockRejectedValueOnce(Error("outbox unavailable"));
    await expect(confirm()).rejects.toThrow("outbox unavailable");
    cleanup
      .mockResolvedValueOnce(link)
      .mockResolvedValueOnce({ ...link, connectionId: randomUUID() });
    await expect(confirm(two)).rejects.toThrow();
    expect(await pending()).toEqual({ challenges: [], notices: [] });
    expect((await reviews())[0]?.consumed_at).toBeNull();
    expect((await Promise.all([confirm(), confirm(two)])).sort()).toEqual([false, true]);
    const { challenges, notices } = await pending();
    expect(challenges).toHaveLength(1);
    const [c] = challenges;
    if (!c) throw Error("Missing confirmation");
    expect(c).toMatchObject({
      review_id: view.reviewId,
      connection_id: link.connectionId,
      snapshot_id: id,
      closed_at: null,
      verified_outcome: null,
    });
    expect(c.deadline.getTime()).toBeLessThanOrEqual(view.deadline);
    expect(c.deadline.getTime() - c.issued_at.getTime()).toBe(15000);
    expect(c.issued_at).toEqual((await reviews())[0]?.consumed_at);
    expect(notices).toEqual([
      {
        job_id: `device-restart-confirm-${c.attempt}`,
        data: { orgId: owner.orgId, snapshotId: id, attempt: c.attempt },
      },
    ]);
    expect(await confirm()).toBe(false);
    expect(
      await asOwner(() => cancelRestartReview(second, user, owner.deviceId, view.reviewId)),
    ).toBe(true);
    expect(await confirm()).toBe(false);
    expect((await pending()).challenges[0]?.closed_at).toBeInstanceOf(Date);
  } finally {
    await peer.close();
  }
});
