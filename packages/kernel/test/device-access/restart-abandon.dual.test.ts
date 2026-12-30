import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { abandonRestart } from "../../src/device-access/restart/abandon.js";
import { confirmRestartReview, openRestartReview } from "../../src/device-access/restart/review.js";
import { readRestartStatus } from "../../src/device-access/restart/status.js";
import { captureRestartOffer } from "../../src/dial-in/gateway/restart-binding.js";
import {
  dispatchRestartNotice,
  resumeRestart,
} from "../../src/dial-in/gateway/restart-dispatch.js";
import { currentStore } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { restartSocket } from "../dial-in/restart-binding-fixture.js";
import { asOwner, observed, reviews } from "./restart-review-fixture.js";
import {
  host,
  limit,
  owner,
  run,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

async function state() {
  return run(async () => {
    const db = host.db.db;
    const { orgId } = owner;
    const { rows } =
      await sql`SELECT b.status,b.stopped_at,s.settled_at,s.retired_at,l.stop_acknowledged,l.death_reported,
 (SELECT count(*)::int FROM capybara.device_work_dependencies d WHERE d.org_id=b.org_id AND d.binding_id=b.id) AS deps
 FROM capybara.device_work_bindings b
 JOIN capybara.device_provider_stop_evidence s ON s.org_id=b.org_id AND s.device_id=b.device_id AND s.source_kind='binding' AND s.source_id=b.id
 JOIN capybara.device_local_launches l ON l.org_id=b.org_id AND l.binding_id=b.id
 WHERE b.org_id=${orgId} AND b.device_id=${owner.deviceId} ORDER BY b.tree_id`.execute(db);
    return {
      stops: rows,
      parent: await db
        .selectFrom("device_restart_attempts")
        .select(["phase", "decision_id"])
        .where("org_id", "=", orgId)
        .executeTakeFirstOrThrow(),
      challenge: await db
        .selectFrom("device_restart_challenges")
        .select(["closed_at", "verified_outcome"])
        .where("org_id", "=", orgId)
        .where("phase", "=", "confirm")
        .executeTakeFirstOrThrow(),
      events: await db
        .selectFrom("audit_events")
        .select(["actor_account_id", "target", "detail"])
        .where("org_id", "=", orgId)
        .where("action", "=", "device.local_agent.restart_abandoned")
        .execute(),
      jobs: await db
        .selectFrom("outbox")
        .select(["job_id", "data"])
        .where("org_id", "=", orgId)
        .where("job_name", "=", "device-restart-cancel")
        .execute(),
    };
  });
}

it("abandons the exact uncommitted preparation once and retains every stop obligation", async () => {
  const { ctx, user, id, first, link } = await observed();
  const peer = await secondReplica();
  try {
    const one = {
      ...ctx,
      maxBytes: limit,
      outbox: new OutboxService(ctx.transactions, ctx.db, async () => {}),
    };
    const two = {
      ...peer.host,
      transactions: peer.transactions,
      maxBytes: limit,
      outbox: new OutboxService(peer.transactions, peer.host.db, async () => {}),
    };
    const view = await asOwner(() => openRestartReview(one, user, owner.deviceId));
    if (!view) throw Error("Missing review");
    expect(
      await asOwner(() => confirmRestartReview(one, user, owner.deviceId, view.reviewId)),
    ).toBe(true);
    const pointer = { orgId: owner.orgId, snapshotId: id };
    const sent: unknown[] = [];
    const boot = await run(
      async () =>
        (
          await host.db.db
            .selectFrom("device_restart_attempts")
            .select("observed_boot_id")
            .where("org_id", "=", owner.orgId)
            .executeTakeFirstOrThrow()
        ).observed_boot_id,
    );
    function bind(pin = "a".repeat(64), lease = true) {
      if (!boot) throw Error("Missing reboot");
      const { conn, hello, start } = restartSocket();
      conn.identity.machineId = first.machineId;
      conn.programRunId = hello.programRunId = link.programRunId;
      hello.program.bootId = boot;
      hello.program.debtCommitment = pin;
      conn.ownsLease = async () => lease;
      conn.socket.send = (text) => {
        expect(currentStore()).toBeUndefined();
        sent.push(JSON.parse(text));
      };
      const restart = captureRestartOffer(
        conn,
        hello,
      )?.({ ...start(), machineId: first.machineId });
      if (!restart) throw Error("Missing restart binding");
      return restart;
    }
    const channel = bind();
    const dispatch = (restart = channel) => dispatchRestartNotice(one, [{ restart }], pointer);
    expect(await dispatch()).toBe(false);
    const before = await state();
    expect(before.stops).toHaveLength(3);
    const abandon = (snapshot = id) =>
      asOwner(() => abandonRestart(one, user, owner.deviceId, snapshot));
    await expect(run(() => abandon())).rejects.toThrow();
    await expect(
      asOwner(() =>
        abandonRestart(
          one,
          { kind: "user", via: "pat", account: user.account, tokenId: "token" },
          owner.deviceId,
          id,
        ),
      ),
    ).rejects.toThrow();
    await expect(
      asOwner(() => abandonRestart(one, { ...user, sessionId: randomUUID() }, owner.deviceId, id)),
    ).rejects.toThrow();
    expect(await abandon(randomUUID())).toBe(false);
    expect(await abandon("invalid")).toBe(false);
    const fail = vi.spyOn(one.outbox, "add").mockRejectedValueOnce(Error("outbox unavailable"));
    try {
      await expect(abandon()).rejects.toThrow("outbox unavailable");
    } finally {
      fail.mockRestore();
    }
    expect(await state()).toEqual(before);
    expect((await reviews())[0]?.invalidated_at).toBeNull();
    const results = await Promise.all([
      abandon(),
      asOwner(() => abandonRestart(two, user, owner.deviceId, id)),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(await abandon()).toBe(false);
    expect(await asOwner(() => readRestartStatus(two, user, owner.deviceId))).toEqual({
      state: "unresolved",
    });
    const after = await state();
    expect(after).toEqual({
      stops: before.stops,
      parent: { phase: "abandoned", decision_id: null },
      challenge: { closed_at: expect.any(Date), verified_outcome: null },
      events: [
        {
          actor_account_id: owner.accountId,
          target: owner.deviceId,
          detail: { snapshotId: id, service: "local-agents.agents", treeCount: 3 },
        },
      ],
      jobs: [
        { job_id: `device-restart-cancel-${id}`, data: { orgId: owner.orgId, snapshotId: id } },
      ],
    });
    expect((await reviews())[0]?.invalidated_at).toBeInstanceOf(Date);
    expect(await asOwner(() => openRestartReview(one, user, owner.deviceId))).toBeUndefined();
    expect(await dispatch(bind("b".repeat(64)))).toBe(false);
    expect(await dispatch(bind(undefined, false))).toBe(false);
    expect(await run(() => dispatch())).toBe(false);
    expect(sent).toEqual([]);
    expect(await dispatch()).toBe(true);
    const reconnected = bind();
    expect(await resumeRestart(one, reconnected)).toBe(true);
    expect(sent).toEqual(
      [channel, reconnected].map((c) => ({
        type: "restart.cancel",
        scope: first.scope,
        machineId: first.machineId,
        connectionId: c.link.connectionId,
      })),
    );
    expect(await state()).toEqual(after);
  } finally {
    await peer.close();
  }
});
