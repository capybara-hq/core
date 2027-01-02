import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { abandonRestart } from "../../src/device-access/restart/abandon.js";
import * as probe from "../../src/device-access/restart/probe.js";
import { issueRestartProbe, readRestartProbe } from "../../src/device-access/restart/probe.js";
import { reoweRestartDeliveries } from "../../src/device-access/restart/retry.js";
import { captureRestartOffer } from "../../src/dial-in/gateway/restart-binding.js";
import {
  dispatchRestartNotice,
  resumeRestart,
} from "../../src/dial-in/gateway/restart-dispatch.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { restartSocket } from "../dial-in/restart-binding-fixture.js";
import { asOwner, principal } from "./restart-review-fixture.js";
import {
  gatewayHost,
  hint,
  host,
  limit,
  mustReserve,
  owner,
  run,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

it("fences the original prepare challenge, rolls back at expiry and never abandons its successor", async () => {
  const { user } = await principal();
  const base = gatewayHost();
  const ctx = {
    ...base,
    maxBytes: limit,
    outbox: new OutboxService(base.transactions, base.db, async () => {}),
  };
  const first = await run(mustReserve);
  const id = first.scope.snapshotId;
  const link = {
    ...owner,
    machineId: first.machineId,
    bootId: first.currentBootId,
    hint,
    connectionId: randomUUID(),
    negotiated: true,
    maxBytes: limit,
    current: () => true,
  };
  const frame = await run(() => issueRestartProbe(host, link, id, "prepare"));
  if (!frame) throw Error("Missing prepare challenge");
  const read = () => run(() => readRestartProbe(host, link, id, frame.attempt));
  const cancel = () => asOwner(() => abandonRestart(ctx, user, owner.deviceId, id));
  expect(await read()).toEqual(frame);
  const clock = vi.spyOn(probe, "restartClock");
  const insert = ctx.outbox.add.bind(ctx.outbox);
  const add = vi.spyOn(ctx.outbox, "add").mockImplementationOnce(async (job) => {
    const saved = await insert(job);
    clock.mockResolvedValue(first.scope.expiresAt);
    return saved;
  });
  try {
    await expect(cancel()).rejects.toThrow();
    expect(add).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
    add.mockRestore();
  }
  expect(await read()).toEqual(frame);
  expect(await cancel()).toBe(true);
  expect(await read()).toBeUndefined();
  const next = await run(mustReserve);
  expect(next.scope.sequence).toBe(first.scope.sequence + 1);
  expect(await cancel()).toBe(false);
  expect(await run(mustReserve)).toEqual(next);
  const machine = await run(() =>
    host.db.db
      .updateTable("device_machines")
      .set({ last_seen_at: new Date() })
      .where("org_id", "=", owner.orgId)
      .where("id", "=", first.machineId)
      .returning("program_run_id")
      .executeTakeFirstOrThrow(),
  );
  const wire: unknown[] = [];
  function connect() {
    const { conn, hello, start } = restartSocket();
    conn.identity.machineId = first.machineId;
    conn.programRunId = hello.programRunId = machine.program_run_id ?? "";
    hello.program.bootId = first.currentBootId;
    conn.socket.send = (text) => wire.push(JSON.parse(text));
    const restart = captureRestartOffer(conn, hello)?.({ ...start(), machineId: first.machineId });
    if (!restart) throw Error("Missing channel");
    restart.offer(hint);
    const cancellation = {
      type: "restart.cancel",
      scope: first.scope,
      machineId: first.machineId,
      connectionId: conn.connectionId,
    };
    return { restart, cancellation };
  }
  const { restart, cancellation } = connect();
  const prepare = expect.objectContaining({
    type: "restart.challenge",
    phase: "prepare",
    scope: next.scope,
  });
  const send = (snapshotId: string) =>
    dispatchRestartNotice(ctx, [{ restart }], { orgId: owner.orgId, snapshotId });
  expect.soft(await send(id)).toBe(true);
  expect.soft(wire.splice(0)).toEqual([cancellation]);
  const retryNotice = {
    orgId: owner.orgId,
    snapshotId: next.scope.snapshotId,
    recheck: {
      phase: "prepare",
      generation: 0,
      issuedAt: await run(() => probe.restartClock(host.db.db)),
      connectionId: restart.link.connectionId,
    },
  };
  expect(await dispatchRestartNotice(ctx, [{ restart }], retryNotice)).toBe(true);
  expect(wire.splice(0)).toEqual([cancellation, prepare]);
  const other = connect();
  expect(
    await dispatchRestartNotice(ctx, [{ restart: other.restart }], {
      orgId: owner.orgId,
      snapshotId: next.scope.snapshotId,
    }),
  ).toBe(true);
  expect.soft(wire.splice(0)).toEqual([other.cancellation, prepare]);
  const reconnected = connect();
  expect(await resumeRestart(ctx, reconnected.restart)).toBe(true);
  expect.soft(wire.splice(0)).toEqual([reconnected.cancellation, prepare]);
  // Losing a wakeup without a disconnect must not strand this journal.
  const queued = vi.spyOn(ctx.outbox, "add");
  try {
    await reoweRestartDeliveries(ctx);
    expect(queued).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "device-restart-cancel",
        jobId: expect.stringContaining(`device-restart-cancel-${id}-w`),
        data: { orgId: owner.orgId, snapshotId: id },
      }),
    );
    // Only verified successor progress lets the sweep stop retrying.
    await run(async () => {
      const db = host.db.db;
      await db
        .updateTable("device_restart_challenges")
        .set((eb) => ({ closed_at: eb.ref("issued_at"), verified_outcome: "proof" }))
        .where("org_id", "=", owner.orgId)
        .where("snapshot_id", "=", next.scope.snapshotId)
        .where("closed_at", "is", null)
        .returning("attempt")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("device_restart_attempts")
        .set({ phase: "prepared" })
        .where("org_id", "=", owner.orgId)
        .where("snapshot_id", "=", next.scope.snapshotId)
        .returning("snapshot_id")
        .executeTakeFirstOrThrow();
    });
    queued.mockClear();
    await reoweRestartDeliveries(ctx);
    expect(queued).not.toHaveBeenCalled();
  } finally {
    queued.mockRestore();
  }
});
