import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { confirmRestartReview, openRestartReview } from "../../src/device-access/restart/review.js";
import { dispatchRestartNotice } from "../../src/dial-in/gateway/restart-dispatch.js";
import { restartChannel } from "../../src/dial-in/gateway/restart-gateway.js";
import { currentStore } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { asOwner, observed } from "./restart-review-fixture.js";
import { owner, run, withVisibleCursor } from "./restart-snapshot-fixture.js";

withVisibleCursor();
it("publishes only the committed attempt to its negotiated lease and rejects replay after session revocation", async () => {
  const { ctx, user, link, first, id } = await observed();
  const view = await asOwner(() => openRestartReview(ctx, user, owner.deviceId));
  if (!view) throw Error("Missing review");
  const outbox = new OutboxService(ctx.transactions, ctx.db, async () => {});
  expect(
    await asOwner(() =>
      confirmRestartReview({ ...ctx, outbox }, user, owner.deviceId, view.reviewId),
    ),
  ).toBe(true);
  const c = await run(() =>
    ctx.db.db
      .selectFrom("device_restart_challenges")
      .selectAll()
      .where("org_id", "=", owner.orgId)
      .where("phase", "=", "confirm")
      .executeTakeFirstOrThrow(),
  );
  if (!c.observed_boot_id) throw Error("Missing observed boot");
  const publish = vi.fn(async () => {
    expect(currentStore()).toBeUndefined();
    return true;
  });
  const socket = {
    link: {
      ...owner,
      machineId: first.machineId,
      bootId: c.observed_boot_id,
      connectionId: link.connectionId,
      maxBytes: link.maxFrameBytes,
      negotiated: true,
      current: () => true,
    },
    epoch: "epoch-1",
    revision: 1,
    pin: "a".repeat(64),
    programRunId: link.programRunId,
    live: () => true,
    publish,
  };
  const channel = restartChannel(socket);
  const pointer = { orgId: owner.orgId, snapshotId: id, attempt: c.attempt };
  const send = (data: unknown = pointer, b = channel) =>
    dispatchRestartNotice(ctx, [{ restart: b }], data);
  for (const data of [
    { ...pointer, attempt: "bad" },
    { ...pointer, attempt: randomUUID() },
    { ...pointer, extra: true },
    { ...pointer, orgId: "other" },
  ])
    expect(await send(data)).toBe(false);
  expect(
    await send(
      pointer,
      restartChannel({ ...socket, link: { ...socket.link, connectionId: randomUUID() } }),
    ),
  ).toBe(false);
  expect(
    await send(pointer, restartChannel({ ...socket, link: { ...socket.link, negotiated: false } })),
  ).toBe(false);
  expect(await run(() => send())).toBe(false);
  expect(publish).not.toHaveBeenCalled();
  expect(await send()).toBe(true);
  expect(publish).toHaveBeenCalledWith(
    expect.objectContaining({
      phase: "confirm",
      reviewId: view.reviewId,
      attempt: c.attempt,
      nonce: c.nonce,
      observedBootId: c.observed_boot_id,
      bootId: first.bootId,
      deadline: c.deadline.getTime(),
    }),
    expect.any(Number),
  );
  await run(() =>
    ctx.db.db
      .updateTable("sessions")
      .set({ revoked_at: new Date() })
      .where("id", "=", user.sessionId)
      .execute(),
  );
  expect(await send()).toBe(false);
  expect(publish).toHaveBeenCalledTimes(1);
});
