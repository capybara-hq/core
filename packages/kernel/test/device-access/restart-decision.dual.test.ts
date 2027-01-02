import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  encodeLocalRestartMachineFrame,
  type LocalRestartChallenge,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import { appendExternalTx } from "../../src/conversations/external/service/mirror.js";
import type { StopWake } from "../../src/conversations/external/service/stop-wake.js";
import { answerInTx, stopInTx } from "../../src/conversations/external/service/writes.js";
import * as hostDecisions from "../../src/device-access/host-decisions.js";
import { abandonRestart } from "../../src/device-access/restart/abandon.js";
import * as clock from "../../src/device-access/restart/probe.js";
import { acceptRestartProbe } from "../../src/device-access/restart/proof.js";
import { reoweRestartDeliveries } from "../../src/device-access/restart/retry.js";
import {
  cancelRestartReview,
  confirmRestartReview,
  openRestartReview,
} from "../../src/device-access/restart/review.js";
import * as settlement from "../../src/device-access/restart/settle.js";
import { readRestartStatus } from "../../src/device-access/restart/status.js";
import {
  dispatchRestartNotice,
  resumeRestart,
} from "../../src/dial-in/gateway/restart-dispatch.js";
import { restartChannel } from "../../src/dial-in/gateway/restart-gateway.js";
import * as auditLog from "../../src/identity/audit.js";
import { InboxItemsService } from "../../src/inbox/inbox-items.service.js";
import { runOutsideTransaction } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../../src/infra/tokens.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { waitFor } from "../helpers/runs.js";
import { asOwner, observed } from "./restart-review-fixture.js";
import {
  host,
  isolated,
  obligations,
  owner,
  run,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pin = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
withVisibleCursor(pin);

async function state() {
  return run(async () => {
    const db = host.db.db;
    const parent = await db
      .selectFrom("device_restart_attempts")
      .select(["decision_id", "review_id", "phase"])
      .where("org_id", "=", owner.orgId)
      .executeTakeFirstOrThrow();
    const events = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "target", "detail"])
      .where("org_id", "=", owner.orgId)
      .where("action", "=", "device.local_agent.restart_decision")
      .execute();
    const jobs = await db
      .selectFrom("outbox")
      .select(["data", "job_id"])
      .where("org_id", "=", owner.orgId)
      .where("job_name", "=", "device-restart-deliver")
      .orderBy("job_id")
      .execute();
    const receipts = await db
      .selectFrom("device_restart_receipts")
      .select("tree_id")
      .orderBy("tree_id")
      .where("org_id", "=", owner.orgId)
      .execute();
    return { parent, events, jobs, receipts };
  });
}

function receipt(
  frame: LocalRestartChallenge | undefined,
  status: "progress" | "complete" | "finished",
  count = 3,
  invalid = false,
) {
  if (
    !frame ||
    !("decisionId" in frame) ||
    frame.phase !== (status === "finished" ? "finish" : "deliver")
  )
    throw Error("Unexpected delivery phase");
  const { scope, attempt, nonce, connectionId, bootId, observedBootId, machineId, decisionId } =
    frame;
  const data = {
    type: "restart.receipt",
    ...(status === "finished"
      ? ({ phase: "finish", status } as const)
      : ({ phase: "deliver", status } as const)),
    scope,
    attempt,
    nonce,
    connectionId,
    bootId,
    observedBootId,
    machineId,
    decisionId,
    treeIds: frame.work.treeIds.slice(0, count),
  } as const;
  const proof = invalid
    ? "0".repeat(128)
    : sign(null, localRestartProofBytes(frame, data, pin), privateKey).toString("hex");
  return encodeLocalRestartMachineFrame({ ...data, proof }, 65536);
}

it("settles only the exact work after one authenticated finish across replicas", async () => {
  const { ctx, user, id, link, first } = await observed();
  const peer = await secondReplica();
  try {
    const one = { ...ctx, outbox: new OutboxService(ctx.transactions, ctx.db, async () => {}) };
    const two = {
      ...peer.host,
      transactions: peer.transactions,
      outbox: new OutboxService(peer.transactions, peer.host.db, async () => {}),
    };
    const view = await asOwner(() => openRestartReview(one, user, owner.deviceId));
    if (!view) throw Error("Missing review");
    expect(
      await asOwner(() => confirmRestartReview(one, user, owner.deviceId, view.reviewId)),
    ).toBe(true);
    const pending = await run(() =>
      host.db.db
        .selectFrom("device_restart_challenges")
        .selectAll()
        .where("org_id", "=", owner.orgId)
        .where("phase", "=", "confirm")
        .executeTakeFirstOrThrow(),
    );
    if (!pending.observed_boot_id) throw Error("Missing new boot");
    const sent: LocalRestartChallenge[] = [];
    let live = true;
    const binding = {
      link: {
        ...owner,
        machineId: first.machineId,
        bootId: pending.observed_boot_id,
        connectionId: link.connectionId,
        maxBytes: link.maxFrameBytes,
        negotiated: true,
        current: () => live,
      },
      epoch: "epoch-1",
      revision: 1,
      pin,
      programRunId: link.programRunId,
      live: () => live,
      publish: async (c: LocalRestartChallenge) => {
        sent.push(c);
        return true;
      },
    };
    const channel = restartChannel(binding);
    expect(await channel.confirm(one, id, pending.attempt)).toBe(true);
    const [c] = sent;
    if (c?.phase !== "confirm") throw Error("Missing confirm");
    const { attempt, nonce, scope, connectionId, bootId, machineId, observedBootId, reviewId } = c;
    const evidence = {
      type: "restart.proof",
      phase: "confirm",
      attempt,
      nonce,
      scope,
      connectionId,
      bootId,
      machineId,
      observedBootId,
      reviewId,
    } as const;
    const proof = sign(null, localRestartProofBytes(c, evidence, pin), privateKey).toString("hex");
    const wire = encodeLocalRestartMachineFrame({ ...evidence, proof }, link.maxFrameBytes);
    const before = await state();
    expect(before).toEqual({
      parent: { phase: "observed", decision_id: null, review_id: null },
      events: [],
      jobs: [],
      receipts: [],
    });
    expect(
      await channel.receive(
        two,
        encodeLocalRestartMachineFrame(
          { ...evidence, attempt: randomUUID(), proof },
          link.maxFrameBytes,
        ),
      ),
    ).toBe(false);
    await isolated(async () => {
      const bad = encodeLocalRestartMachineFrame(
        { ...evidence, proof: "0".repeat(128) },
        link.maxFrameBytes,
      );
      expect(await acceptRestartProbe(one, binding.link, bad, binding.live)).toBe(false);
      expect(await acceptRestartProbe(one, binding.link, wire, binding.live)).toBe(false);
      const review = await host.db.db
        .selectFrom("device_restart_reviews")
        .select("invalidated_at")
        .where("org_id", "=", owner.orgId)
        .where("review_id", "=", reviewId)
        .executeTakeFirstOrThrow();
      expect(review.invalidated_at).toBeInstanceOf(Date);
    });
    await isolated(async () => {
      await host.db.db
        .updateTable("sessions")
        .set({ revoked_at: new Date() })
        .where("id", "=", user.sessionId)
        .execute();
      expect(await acceptRestartProbe(one, binding.link, wire, binding.live)).toBe(false);
    });
    const audit = vi.spyOn(auditLog, "audit").mockRejectedValueOnce(Error("audit failure"));
    try {
      await expect(channel.receive(one, wire)).rejects.toThrow("audit failure");
    } finally {
      audit.mockRestore();
    }
    expect(await state()).toEqual(before);
    const insert = one.outbox.add.bind(one.outbox);
    const add = vi.spyOn(one.outbox, "add");
    add.mockRejectedValueOnce(Error("outbox failure"));
    await expect(channel.receive(one, wire)).rejects.toThrow("outbox failure");
    expect(await state()).toEqual(before);
    add.mockImplementationOnce(async () => {
      live = false;
      return true;
    });
    await expect(channel.receive(one, wire)).rejects.toThrow();
    live = true;
    expect(await state()).toEqual(before);
    const realClock = clock.restartClock;
    for (const condition of ["expired", "regressed", "disconnected"]) {
      const sample = vi.spyOn(clock, "restartClock");
      add.mockImplementationOnce(async (job) => {
        const inserted = await insert(job);
        sample.mockImplementationOnce(async (db) => {
          const value = await realClock(db);
          if (condition === "expired") return c.deadline;
          if (condition === "regressed") return c.issuedAt - 1;
          live = false;
          return value;
        });
        return inserted;
      });
      try {
        await expect(channel.receive(one, wire)).rejects.toThrow(
          "Restart confirmation expired before commit",
        );
        expect(live).toBe(condition !== "disconnected");
      } finally {
        sample.mockRestore();
        live = true;
      }
      expect(await state()).toEqual(before);
    }
    // Start the competing replica and owner cancellation while the first
    // decision is still uncommitted and owns the parent row.
    let entered = () => {};
    const writing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    add.mockImplementationOnce(async (job) => {
      const inserted = await insert(job);
      entered();
      // Either contender can queue behind the other on its way to the
      // writer. Count only waiters in this transaction's blocking chain.
      await waitFor(
        async () => {
          const { rows } = await sql`WITH RECURSIVE blocked(pid) AS (
          SELECT pg_backend_pid()
          UNION
          SELECT l.pid FROM blocked b JOIN pg_locks l ON b.pid=ANY(pg_blocking_pids(l.pid)) WHERE NOT l.granted
        ) SELECT pid FROM blocked WHERE pid<>pg_backend_pid()`.execute(one.db.db);
          return rows.length >= 3;
        },
        8000,
        "duplicate, review dismissal and abandonment waiting for decision",
      );
      return inserted;
    });
    const committing = channel.receive(one, wire);
    await Promise.race([writing, committing]);
    const duplicate = channel.receive(two, wire);
    const cancel = asOwner(() =>
      cancelRestartReview({ ...two, targets: ctx.targets }, user, owner.deviceId, reviewId),
    );
    const abandon = asOwner(() =>
      abandonRestart({ ...two, maxBytes: link.maxFrameBytes }, user, owner.deviceId, id),
    );
    expect(await Promise.all([committing, duplicate, cancel, abandon])).toEqual([
      true,
      false,
      false,
      false,
    ]);
    const after = await state();
    const savedProgress = () => asOwner(() => readRestartStatus(one, user, owner.deviceId));
    expect(await savedProgress()).toEqual({ state: "delivering" });
    const decisionId = after.parent.decision_id;
    expect(decisionId).toBeTruthy();
    expect(after).toEqual({
      parent: { phase: "delivering", decision_id: decisionId, review_id: reviewId },
      events: [
        {
          target: owner.deviceId,
          actor_account_id: owner.accountId,
          detail: { decisionId, service: "local-agents.agents", treeCount: 3 },
        },
      ],
      jobs: [
        {
          job_id: `device-restart-deliver-${decisionId}`,
          data: { orgId: owner.orgId, snapshotId: id, decisionId },
        },
      ],
      receipts: [],
    });
    expect(await asOwner(() => cancelRestartReview(one, user, owner.deviceId, reviewId))).toBe(
      false,
    );
    expect(await channel.receive(one, wire)).toBe(false);
    expect(await state()).toEqual(after);
    if (!decisionId) throw Error("Missing decision");
    const notice = { orgId: owner.orgId, snapshotId: id, decisionId };
    const send = (data: unknown) => dispatchRestartNotice(one, [{ restart: channel }], data);
    expect(await send({ ...notice, decisionId: randomUUID() })).toBe(false);
    expect(await send({ ...notice, attempt })).toBe(false);
    expect(await send({ ...notice, treeIds: [] })).toBe(false);
    await run(() =>
      host.db.db
        .updateTable("device_machines")
        .set({ last_seen_at: new Date() })
        .where("org_id", "=", owner.orgId)
        .where("id", "=", first.machineId)
        .execute(),
    );
    let missed: LocalRestartChallenge | undefined;
    const lost = restartChannel({
      ...binding,
      publish: async (frame) => {
        missed = frame;
        return false;
      },
    });
    expect(await dispatchRestartNotice(one, [{ restart: lost }], notice)).toBe(false);
    if (!missed) throw Error("Expected a committed delivery lease");
    const lostDeadline = missed.deadline;
    expect(await send(notice)).toBe(false);
    await waitFor(
      async () => (await run(() => realClock(host.db.db))) >= lostDeadline,
      20000,
      "missed delivery lease expiry",
      100,
    );
    const retry = vi.spyOn(two.outbox, "add");
    await reoweRestartDeliveries(two);
    expect(retry).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "device-restart-deliver",
        data: notice,
        jobId: expect.stringContaining(decisionId),
      }),
    );
    expect((await Promise.all([send(notice), send(notice)])).sort()).toEqual([false, true]);
    const firstDelivery = sent[1];
    expect(firstDelivery?.attempt).not.toBe(missed.attempt);
    expect(firstDelivery).toMatchObject({
      phase: "deliver",
      decisionId,
      scope,
      observedBootId,
      bootId,
      work: first.work,
    });
    expect(await send(notice)).toBe(false);
    live = false;
    let active = true;
    let ownsLease = true;
    const reconnect = restartChannel({
      ...binding,
      live: () => active,
      link: { ...binding.link, current: () => ownsLease, connectionId: randomUUID() },
    });
    expect(await resumeRestart(two, reconnect)).toBe(true);
    expect(sent[2]).toMatchObject({
      phase: "deliver",
      decisionId,
      scope,
      observedBootId,
      bootId,
      work: first.work,
      connectionId: reconnect.link.connectionId,
    });
    expect(sent[2]?.nonce).not.toBe(firstDelivery?.nonce);
    expect(sent).toHaveLength(3);
    const final = await state();
    expect(final.events).toEqual(after.events);
    expect(final.jobs).toHaveLength(2);
    expect(final.receipts).toEqual([]);
    const progress = receipt(sent[2], "progress", 1);
    expect(await reconnect.receive(one, receipt(firstDelivery, "complete"))).toBe(false);
    expect(await reconnect.receive(one, receipt(sent[2], "complete", 3, true))).toBe(false);
    expect(await state()).toEqual(final);
    const concurrent = await Promise.all([
      reconnect.receive(one, progress),
      reconnect.receive(two, progress),
    ]);
    expect(concurrent.sort()).toEqual([false, true]);
    expect((await state()).receipts).toEqual([{ tree_id: first.work.treeIds[0] }]);
    expect(await resumeRestart(two, reconnect)).toBe(true);
    const partial = await state();
    add.mockImplementationOnce(async (job) => {
      const inserted = await insert(job);
      ownsLease = false;
      return inserted;
    });
    await expect(reconnect.receive(one, receipt(sent[3], "complete"))).rejects.toThrow(
      "Restart receipt expired before commit",
    );
    expect(active).toBe(true);
    ownsLease = true;
    expect(await state()).toEqual(partial);
    expect(await reconnect.receive(one, receipt(sent[3], "progress"))).toBe(true);
    const all = await state();
    expect(all.parent.phase).toBe("delivering");
    expect(all.receipts).toHaveLength(3);
    expect(await resumeRestart(one, reconnect)).toBe(true);
    const full = receipt(sent[4], "complete");
    const refuse = vi.spyOn(one.outbox, "add").mockRejectedValueOnce(Error("finish unavailable"));
    await expect(reconnect.receive(one, full)).rejects.toThrow("finish unavailable");
    for (const condition of ["expired", "regressed", "disconnected"]) {
      const sample = vi.spyOn(clock, "restartClock");
      refuse.mockImplementationOnce(async (job) => {
        const inserted = await insert(job);
        sample.mockImplementationOnce(async (db) => {
          const value = await realClock(db);
          if (condition === "expired") return sent[4]?.deadline ?? 0;
          if (condition === "regressed") return 0;
          active = false;
          return value;
        });
        return inserted;
      });
      try {
        await expect(reconnect.receive(one, full)).rejects.toThrow(
          "Restart receipt expired before commit",
        );
      } finally {
        sample.mockRestore();
        active = true;
      }
      expect(await state()).toEqual(all);
    }
    refuse.mockRestore();
    expect(await state()).toEqual(all);
    expect(await reconnect.receive(two, full)).toBe(true);
    expect(await reconnect.receive(one, full)).toBe(false);
    const completed = await state();
    expect(completed.parent).toEqual({ ...all.parent, phase: "finishing" });
    expect(await savedProgress()).toEqual({ state: "finishing" });
    expect(completed.receipts).toHaveLength(3);
    expect(
      completed.jobs.filter((j) => j.job_id === `device-restart-finish-${decisionId}`),
    ).toEqual([{ job_id: `device-restart-finish-${decisionId}`, data: notice }]);
    expect(completed.events).toEqual(after.events);
    retry.mockClear();
    await reoweRestartDeliveries(two);
    expect(retry).toHaveBeenCalledWith(
      expect.objectContaining({
        data: notice,
        jobId: expect.stringContaining(`device-restart-finish-${decisionId}-w`),
      }),
    );
    const notify = (payload: unknown) =>
      dispatchRestartNotice(one, [{ restart: reconnect }], payload);
    expect(await notify({ ...notice, decisionId: randomUUID() })).toBe(false);
    expect(await notify(notice)).toBe(true);
    expect(sent[5]).toMatchObject({
      phase: "finish",
      decisionId,
      work: first.work,
      scope,
      connectionId: reconnect.link.connectionId,
    });
    expect(await notify(notice)).toBe(false);
    expect(await reconnect.receive(one, full)).toBe(false);
    active = false;
    let currentLease = true;
    const last = restartChannel({
      ...binding,
      live: () => true,
      link: { ...binding.link, current: () => currentLease, connectionId: randomUUID() },
    });
    expect(await resumeRestart(two, last)).toBe(true);
    expect(sent[6]).toMatchObject({
      phase: "finish",
      decisionId,
      work: first.work,
      scope,
      connectionId: last.link.connectionId,
    });
    expect(sent[6]?.nonce).not.toBe(sent[5]?.nonce);
    expect((await state()).parent.phase).toBe("finishing");
    const beforeFinish = {
      status: "stopping",
      stopped: false,
      settled: false,
      retired: false,
      stop_acknowledged: false,
      death_reported: false,
      dependencies: 3,
    };
    expect(await obligations()).toEqual(Array(3).fill(beforeFinish));
    const terminal = receipt(sent[6], "finished");
    const prior = await state();
    expect(await last.receive(one, receipt(sent[5], "finished"))).toBe(false);
    expect(await last.receive(two, receipt(sent[6], "finished", 3, true))).toBe(false);
    expect(await state()).toEqual(prior);
    expect(await obligations()).toEqual(Array(3).fill(beforeFinish));
    const { orgId, accountId } = owner;
    const treeId = first.work.treeIds[0];
    if (!treeId) throw Error("Missing tree");
    const conversationId = `chat-${treeId}`;
    const { app } = peer.replica;
    const deps = {
      db: two.db,
      eventLog: app.get(EventLog),
      outbox: two.outbox,
      inbox: app.get(InboxItemsService),
      hints: app.get(InvalidationHints),
      log: await app.resolve(KERNEL_LOGGER),
    };
    const placementId = await peer.run(async () => {
      await deps.eventLog.appendIn(conversationId, [
        {
          type: "external_user_message",
          payload: {
            text: "start",
            messageId: `message-${treeId}`,
            deliverySeq: 1,
            interrupt: false,
          },
        },
      ]);
      await deps.eventLog.appendIn(conversationId, [
        {
          type: "external_request",
          payload: {
            treeId,
            turnId: `message-${treeId}`,
            title: "Approval",
            requestId: "stale",
            options: [{ id: "deny", label: { en: "Deny", zh: "拒绝" } }],
          },
        },
      ]);
      await stopInTx(two.db, two.outbox, deps.eventLog, orgId, conversationId);
      return (
        await two.db
          .selectFrom("device_work_bindings")
          .select("placement_id")
          .where("org_id", "=", orgId)
          .where("tree_id", "=", treeId)
          .executeTakeFirstOrThrow()
      ).placement_id;
    });
    if (!placementId) throw Error("Missing placement");
    const pendingStop = () =>
      run(() =>
        host.db
          .selectFrom("local_stop_intents")
          .select("pending_enrollment")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .executeTakeFirstOrThrow(),
      );
    const wakes = () =>
      run(() =>
        host.db
          .selectFrom("outbox")
          .select("data")
          .where("org_id", "=", orgId)
          .where("job_name", "=", "local-stop-wake")
          .where(sql<string>`data->>'reason'`, "=", "restart")
          .execute(),
      );
    expect((await pendingStop()).pending_enrollment).toBeTruthy();
    const settle = settlement.settleRestartWork;
    const apply = vi.spyOn(settlement, "settleRestartWork");
    try {
      apply.mockImplementationOnce(async (...args) => {
        const [db, link] = args;
        await sql`DELETE FROM capybara.device_work_dependencies
          WHERE org_id=${link.orgId} AND authority_kind='person-mode'
            AND binding_id=(SELECT min(binding_id) FROM capybara.device_restart_work
              WHERE org_id=${link.orgId} AND snapshot_id=${args[2]})`.execute(db);
        await settle(...args);
      });
      await expect(last.receive(one, terminal)).rejects.toThrow("Restart settlement did not cover");
      expect(await state()).toEqual(prior);
      expect(await obligations()).toEqual(Array(3).fill(beforeFinish));
      // Run the authenticated finish while another replica holds the conversation.
      // Losing the lease rolls back each attempt, including its outbox write.
      currentLease = true;
      apply.mockImplementationOnce(async (...args) => {
        await settle(...args);
        currentLease = false;
      });
      await peer.run(async () => {
        const db = two.db.db;
        await sql`SAVEPOINT competing_writer`.execute(db);
        // A fenced launch no longer accepts answers. The rejected answer
        // still owns the conversation lock until this transaction exits.
        await expect(
          answerInTx(deps, orgId, conversationId, accountId, "stale", "deny", "web"),
        ).rejects.toMatchObject({ code: "conversation.request_closed" });
        let done = false;
        const finish = runOutsideTransaction(() => last.receive(one, terminal))
          .catch((e) => e)
          .finally(() => {
            done = true;
          });
        await waitFor(
          async () =>
            done ||
            (
              await sql`SELECT 1 FROM pg_stat_activity
            WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(db)
            ).rows.length > 0,
        );
        const blocked = !done;
        await sql`ROLLBACK TO SAVEPOINT competing_writer`.execute(db);
        expect.soft(blocked, "answer").toBe(false);
        expect
          .soft(await finish)
          .toMatchObject({ message: "Restart receipt expired before commit" });
      });
      expect(await wakes()).toEqual([]);

      // Pause tree_ended right after stopTreeBinding and before any trigger can
      // acquire device_restart_cursors, while replica one holds the cursor and
      // updates device_work_bindings in settleRestartWork.
      const realCloseRequests = hostDecisions.closeTreeRequests;
      const closeReqSpy = vi.spyOn(hostDecisions, "closeTreeRequests");
      const hintSpy = vi.spyOn(deps.hints, "publishAfterCommit");
      try {
        currentLease = true;
        await peer.run(async () => {
          const db = two.db.db;
          await sql`SAVEPOINT competing_tree_end`.execute(db);
          const { rows: pidRows } = await sql<{ pid: number }>`
            SELECT pg_backend_pid() AS pid`.execute(db);
          const mirrorPid = pidRows[0]?.pid;
          if (!mirrorPid) throw Error("Missing mirror backend pid");
          let atBarrier = () => {};
          const reachedBarrier = new Promise<void>((resolve) => {
            atBarrier = resolve;
          });
          let releaseMirror = () => {};
          const continueMirror = new Promise<void>((resolve) => {
            releaseMirror = resolve;
          });
          closeReqSpy.mockImplementationOnce(async (...args) => {
            atBarrier();
            await continueMirror;
            return realCloseRequests(...args);
          });
          let blockedOnBinding = false;
          apply.mockImplementationOnce(async (...args) => {
            try {
              await reachedBarrier;
              let settled = false;
              const settling = settle(...args).finally(() => {
                settled = true;
              });
              await waitFor(
                async () =>
                  settled ||
                  (
                    await sql`SELECT 1 FROM pg_stat_activity
                      WHERE ${mirrorPid} = ANY(pg_blocking_pids(pid))`.execute(db)
                  ).rows.length > 0,
                5000,
                "settleRestartWork to finish or block on tree_ended binding lock",
              );
              blockedOnBinding = !settled;
              releaseMirror();
              await settling;
              currentLease = false;
            } finally {
              releaseMirror();
            }
          });
          const finish = runOutsideTransaction(() => last.receive(one, terminal)).catch((e) => e);
          const mirroring = appendExternalTx(
            deps,
            "local-agents",
            orgId,
            conversationId,
            [
              {
                type: "tree_ended",
                payload: {
                  service: "local-agents.agents",
                  placementId,
                  treeId,
                  reason: "exited",
                  resume: "attempt",
                },
              },
            ],
            () => {},
          );
          const [finishOutcome] = await Promise.all([finish, mirroring]);
          expect(finishOutcome).toMatchObject({
            message: "Restart receipt expired before commit",
          });
          expect(blockedOnBinding).toBe(false);
          const launch = await db
            .selectFrom("device_local_launches")
            .select(["death_reported", "resume"])
            .where("org_id", "=", orgId)
            .where("conversation_id", "=", conversationId)
            .executeTakeFirstOrThrow();
          expect(launch).toEqual({ death_reported: true, resume: "attempt" });
          const dedup = await db
            .selectFrom("device_host_decisions")
            .select(["id", "decision", "closed_at"])
            .where("org_id", "=", orgId)
            .where("conversation_id", "=", conversationId)
            .where("tree_id", "=", treeId)
            .where("kind", "=", "request")
            .where(sql<string>`decision->>'treeEnded'`, "=", "true")
            .execute();
          expect(dedup).toHaveLength(1);
          expect(dedup[0]?.closed_at).toBeInstanceOf(Date);
          expect(hintSpy).toHaveBeenCalledWith(expect.arrayContaining([acctTopic(accountId)]), {
            kind: "conversation-state",
          });
          closeReqSpy.mockClear();
          // A duplicate tree_ended deduplicates without repeating side effects.
          await appendExternalTx(
            deps,
            "local-agents",
            orgId,
            conversationId,
            [
              {
                type: "tree_ended",
                payload: {
                  service: "local-agents.agents",
                  placementId,
                  treeId,
                  reason: "exited",
                  resume: "attempt",
                },
              },
            ],
            () => {},
          );
          expect(closeReqSpy).not.toHaveBeenCalled();
          await sql`ROLLBACK TO SAVEPOINT competing_tree_end`.execute(db);
        });
        expect(await wakes()).toEqual([]);
      } finally {
        closeReqSpy.mockRestore();
        hintSpy.mockRestore();
      }
    } finally {
      currentLease = true;
      apply.mockRestore();
    }
    expect(await state()).toEqual(prior);
    expect(await obligations()).toEqual(Array(3).fill(beforeFinish));
    expect(
      (await Promise.all([last.receive(one, terminal), last.receive(two, terminal)])).sort(),
    ).toEqual([false, true]);
    expect(await state()).toEqual({ ...prior, parent: { ...prior.parent, phase: "finished" } });
    expect(await savedProgress()).toEqual({ state: "none" });
    expect((await pendingStop()).pending_enrollment).toBeTruthy();
    const owed = await wakes();
    expect(owed).toHaveLength(1);
    const wake = owed[0]?.data as StopWake;
    expect(wake).toMatchObject({ orgId, conversationId, reason: "restart" });
    await peer.run(() => app.get(ExternalConversationsService).wakeStop(wake));
    expect((await pendingStop()).pending_enrollment).toBeNull();
    expect(await obligations()).toEqual(
      Array(3).fill({
        ...beforeFinish,
        status: "stopped",
        settled: true,
        stopped: true,
        dependencies: 0,
      }),
    );
    expect(await last.receive(one, terminal)).toBe(false);
    expect(await resumeRestart(two, last)).toBe(false);
    expect(await dispatchRestartNotice(one, [{ restart: last }], notice)).toBe(false);
    retry.mockClear();
    await reoweRestartDeliveries(two);
    expect(retry).not.toHaveBeenCalled();
    expect(sent).toHaveLength(7);

    // After the binding is already stopped, tree_ended skips locking it while
    // still closing open requests, recording death_reported/resume, deduping
    // and publishing conversation-state hints.
    const postHints = vi.spyOn(deps.hints, "publishAfterCommit");
    const postClose = vi.spyOn(hostDecisions, "closeTreeRequests");
    try {
      await peer.run(async () => {
        const db = two.db.db;
        const openReqId = `open-after-stop-${randomUUID()}`;
        await db
          .insertInto("device_host_decisions")
          .values({
            id: openReqId,
            org_id: orgId,
            device_id: owner.deviceId,
            account_id: accountId,
            conversation_id: conversationId,
            placement_id: placementId,
            tree_id: treeId,
            kind: "request",
            request_id: "late-approval",
            scope: "[]",
            closed_at: null,
          })
          .execute();
        await appendExternalTx(
          deps,
          "local-agents",
          orgId,
          conversationId,
          [
            {
              type: "tree_ended",
              payload: {
                service: "local-agents.agents",
                placementId,
                treeId,
                reason: "exited",
                resume: "new_conversation",
              },
            },
          ],
          () => {},
        );
        const closedReq = await db
          .selectFrom("device_host_decisions")
          .select("closed_at")
          .where("org_id", "=", orgId)
          .where("id", "=", openReqId)
          .executeTakeFirstOrThrow();
        expect(closedReq.closed_at).toBeInstanceOf(Date);
        const launch = await db
          .selectFrom("device_local_launches")
          .select(["death_reported", "resume"])
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .executeTakeFirstOrThrow();
        expect(launch).toEqual({ death_reported: true, resume: "new_conversation" });
        const dedup = await db
          .selectFrom("device_host_decisions")
          .select("closed_at")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .where("tree_id", "=", treeId)
          .where("kind", "=", "request")
          .where(sql<string>`decision->>'treeEnded'`, "=", "true")
          .execute();
        expect(dedup).toHaveLength(1);
        expect(dedup[0]?.closed_at).toBeInstanceOf(Date);
        expect(postHints).toHaveBeenCalledWith(expect.arrayContaining([acctTopic(accountId)]), {
          kind: "conversation-state",
        });
        postClose.mockClear();
        await appendExternalTx(
          deps,
          "local-agents",
          orgId,
          conversationId,
          [
            {
              type: "tree_ended",
              payload: {
                service: "local-agents.agents",
                placementId,
                treeId,
                reason: "exited",
                resume: "new_conversation",
              },
            },
          ],
          () => {},
        );
        expect(postClose).not.toHaveBeenCalled();
      });
    } finally {
      postHints.mockRestore();
      postClose.mockRestore();
    }
  } finally {
    await peer.close();
  }
});
