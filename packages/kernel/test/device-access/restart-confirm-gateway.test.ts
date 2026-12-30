import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { restartClock } from "../../src/device-access/restart/probe.js";
import { confirmRestartReview, openRestartReview } from "../../src/device-access/restart/review.js";
import { captureRestartOffer } from "../../src/dial-in/gateway/restart-binding.js";
import { dispatchRestartNotice } from "../../src/dial-in/gateway/restart-dispatch.js";
import { restartChannel } from "../../src/dial-in/gateway/restart-gateway.js";
import { currentStore } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { restartSocket } from "../dial-in/restart-binding-fixture.js";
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
  // Deliver a valid notice after part of its database lifetime has elapsed.
  // The gateway wall clock trails the database, and its final lease check
  // takes almost the full original lifetime after the transaction commits.
  const { conn, hello, start } = restartSocket();
  conn.connectionId = link.connectionId;
  conn.programRunId = hello.programRunId = link.programRunId;
  conn.identity.machineId = first.machineId;
  hello.program.bootId = c.observed_boot_id;
  const write = vi.fn();
  conn.socket.send = write;
  let elapsed = 0;
  conn.ownsLease = async () => {
    if (!currentStore()) elapsed = 14999;
    return true;
  };
  const delayed = captureRestartOffer(
    conn,
    hello,
  )?.({ ...start(), machineId: first.machineId, connectionId: link.connectionId });
  if (!delayed) throw Error("Missing binding");
  await vi.waitFor(async () =>
    expect(await run(() => restartClock(ctx.db.db))).toBeGreaterThan(c.issued_at.getTime() + 1),
  );
  const wall = vi.spyOn(Date, "now").mockReturnValue(c.deadline.getTime() - 1000);
  const mono = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    expect(await send(pointer, delayed)).toBe(false);
    expect(elapsed).toBe(14999);
    expect(write).not.toHaveBeenCalled();
  } finally {
    mono.mockRestore();
    wall.mockRestore();
  }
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
