import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  issueRestartProbe,
  type RestartLink,
  readRestartProbe,
  restartClock,
} from "../../src/device-access/restart/probe.js";
import {
  hint,
  host,
  isolated,
  limit,
  mustReserve,
  observe,
  owner,
  read,
  run,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

withVisibleCursor();

function link(first: Awaited<ReturnType<typeof mustReserve>>): RestartLink {
  return {
    ...owner,
    machineId: first.machineId,
    connectionId: randomUUID(),
    bootId: first.currentBootId,
    hint,
    maxBytes: limit,
    negotiated: true,
    current: () => true,
  };
}

it("reconstructs a challenge only for the current connection and immutable work", () =>
  isolated(async () => {
    const first = await mustReserve();
    const active = link(first);
    const id = first.scope.snapshotId;
    const c = await issueRestartProbe(host, active, id, "prepare");
    if (!c) throw Error("missing challenge");
    expect(c).toMatchObject({
      type: "restart.challenge",
      scope: first.scope,
      phase: "prepare",
      work: first.work,
      connectionId: active.connectionId,
      bootId: first.bootId,
    });
    expect(c.deadline - c.issuedAt).toBe(15000);
    expect(await readRestartProbe(host, active, id, c.attempt)).toEqual(c);
    expect(await readRestartProbe(host, active, id, randomUUID())).toBeUndefined();
    expect(await issueRestartProbe(host, active, id, "prepare")).toBeUndefined();
    expect(await issueRestartProbe(host, active, id, "observe")).toBeUndefined();
    for (const change of [
      { current: () => false },
      { hint: undefined },
      { hint: { ...hint, placementId: "forged" } },
      { hint: { ...hint, bootId: randomUUID() } },
      { negotiated: false },
      { maxBytes: 512 },
      { machineId: randomUUID() },
      { bootId: randomUUID() },
      { connectionId: randomUUID() },
      { accountId: "other" },
      { orgId: "other" },
    ]) {
      expect(await readRestartProbe(host, { ...active, ...change }, id, c.attempt)).toBeUndefined();
    }
    await expect(
      readRestartProbe(host, { ...active, deviceId: "other" }, id, c.attempt),
    ).rejects.toMatchObject({ code: "device.not_found" });
    const next = link(first);
    const retry = await issueRestartProbe(host, next, id, "prepare");
    if (!retry) throw Error("missing retry");
    expect(retry.attempt).not.toBe(c.attempt);
    expect(retry.nonce).not.toBe(c.nonce);
    expect(await readRestartProbe(host, active, id, c.attempt)).toBeUndefined();
    expect(await readRestartProbe(host, next, id, retry.attempt)).toEqual(retry);
  }));

it("requires negotiated ownership and a current original boot before issuing", () =>
  isolated(async () => {
    const first = await mustReserve();
    const active = link(first);
    for (const change of [
      { current: () => false },
      { hint: undefined },
      { hint: { ...hint, placementId: "forged" } },
      { hint: { ...hint, bootId: randomUUID() } },
      { negotiated: false },
      { maxBytes: 512 },
      { machineId: randomUUID() },
      { bootId: randomUUID() },
      { connectionId: "bad" },
      { accountId: "other" },
      { orgId: "other" },
    ]) {
      expect(
        await issueRestartProbe(host, { ...active, ...change }, first.scope.snapshotId, "prepare"),
      ).toBeUndefined();
    }
    await expect(
      issueRestartProbe(host, { ...active, deviceId: "other" }, first.scope.snapshotId, "prepare"),
    ).rejects.toMatchObject({ code: "device.not_found" });
    expect(
      await host.db.db
        .selectFrom("device_restart_challenges")
        .select("attempt")
        .where("org_id", "=", "o")
        .execute(),
    ).toEqual([]);
  }));

it("binds observation to the first changed boot without treating it as verified", () =>
  isolated(async () => {
    const first = await mustReserve();
    const id = first.scope.snapshotId;
    await observe(first, true);
    expect(
      await issueRestartProbe(host, { ...link(first), bootId: first.bootId }, id, "observe"),
    ).toBeUndefined();
    const changed = await read(id);
    if (!changed) throw Error("missing prepared snapshot");
    const active = link(changed);
    expect(await issueRestartProbe(host, active, id, "prepare")).toBeUndefined();
    const c = await issueRestartProbe(host, active, id, "observe");
    if (!c) throw Error("missing observation");
    expect(c).toMatchObject({
      phase: "observe",
      observedBootId: changed.currentBootId,
      bootId: first.bootId,
    });
    expect(c).not.toHaveProperty("work");
    expect(await readRestartProbe(host, active, id, c.attempt)).toEqual(c);
    expect(await read(id)).toMatchObject({
      phase: "prepared",
      observedBootId: changed.currentBootId,
    });
  }));

it("closes an expired probe before retrying and keeps its nonce", () =>
  isolated(async () => {
    const first = await mustReserve();
    const active = link(first);
    const id = first.scope.snapshotId;
    const attempt = randomUUID();
    const nonce = randomUUID();
    const at = first.scope.expiresAt - 86400000;
    const db = host.db.db;
    await db
      .insertInto("device_restart_challenges")
      .values({
        org_id: "o",
        account_id: "a",
        device_id: "d",
        snapshot_id: id,
        attempt,
        nonce,
        connection_id: active.connectionId,
        phase: "prepare",
        observed_boot_id: null,
        review_id: null,
        decision_id: null,
        issued_at: new Date(at),
        deadline: new Date(at + 1),
      })
      .execute();
    await vi.waitFor(async () => {
      const clock = await db
        .selectNoFrom(sql<Date>`clock_timestamp()`.as("sample"))
        .executeTakeFirstOrThrow();
      expect(clock.sample.getTime()).toBeGreaterThanOrEqual(at + 1);
    });
    expect(await readRestartProbe(host, active, id, attempt)).toBeUndefined();
    const fresh = await issueRestartProbe(host, active, id, "prepare");
    expect(fresh).toBeDefined();
    expect(fresh?.nonce).not.toBe(nonce);
    const prior = await db
      .selectFrom("device_restart_challenges")
      .selectAll()
      .where("org_id", "=", "o")
      .where("attempt", "=", attempt)
      .executeTakeFirstOrThrow();
    expect(prior.closed_at).toBeInstanceOf(Date);
    expect(prior.verified_outcome).toBeNull();
    expect(prior.nonce).toBe(nonce);
  }));

it.each(["issue", "close", "invalidation"])(
  "refuses to backdate a new observation behind a future %s",
  (cause) =>
    isolated(async () => {
      const first = await mustReserve();
      await observe(first);
      const db = host.db.db;
      const id = first.scope.snapshotId;
      const proof = await db
        .selectFrom("device_restart_challenges")
        .selectAll()
        .where("org_id", "=", owner.orgId)
        .where("snapshot_id", "=", id)
        .where("phase", "=", "observe")
        .executeTakeFirstOrThrow();
      const future = first.scope.expiresAt - 60000;
      const past = proof.issued_at.getTime();
      await vi.waitFor(async () => expect(await restartClock(db)).toBeGreaterThan(past));
      if (cause === "invalidation") {
        if (!proof.observed_boot_id) throw Error("Missing observed boot");
        const review_id = randomUUID();
        await db
          .insertInto("device_restart_reviews")
          .values({
            org_id: owner.orgId,
            account_id: owner.accountId,
            device_id: owner.deviceId,
            snapshot_id: id,
            review_id,
            session_hash: "a".repeat(64),
            observed_boot_id: proof.observed_boot_id,
            connection_id: proof.connection_id,
            issued_at: new Date(past),
            deadline: new Date(past + 300000),
          })
          .execute();
        await db
          .updateTable("device_restart_reviews")
          .set({ invalidated_at: new Date(future) })
          .where("org_id", "=", owner.orgId)
          .where("review_id", "=", review_id)
          .executeTakeFirstOrThrow();
      } else {
        const at = cause === "issue" ? future : past;
        const attempt = randomUUID();
        await db
          .insertInto("device_restart_challenges")
          .values({
            ...proof,
            attempt,
            nonce: randomUUID(),
            issued_at: new Date(at),
            deadline: new Date(at + 15000),
            closed_at: null,
            verified_outcome: null,
          })
          .execute();
        await db
          .updateTable("device_restart_challenges")
          .set({
            closed_at: new Date(future + 1),
            verified_outcome: cause === "issue" ? "proof" : null,
          })
          .where("org_id", "=", owner.orgId)
          .where("attempt", "=", attempt)
          .execute();
      }
      if (!proof.observed_boot_id) throw Error("Missing observed boot");
      const active = { ...link(first), bootId: proof.observed_boot_id };
      expect(await issueRestartProbe(host, active, id, "observe")).toBeUndefined();
    }),
);

it("rolls back a lost lease and serializes simultaneous attempts on one live connection", async () => {
  const first = await run(mustReserve);
  const id = first.scope.snapshotId;
  const active = link(first);
  const current = vi
    .fn()
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true)
    .mockResolvedValue(false);
  await expect(
    run(() => issueRestartProbe(host, { ...active, current }, id, "prepare")),
  ).rejects.toThrow(/lost before issue/);
  const issue = () => run(() => issueRestartProbe(host, active, id, "prepare"));
  const results = await Promise.all([issue(), issue()]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const rows = await run(() =>
    host.db.db
      .selectFrom("device_restart_challenges")
      .select("attempt")
      .where("org_id", "=", "o")
      .execute(),
  );
  expect(rows).toEqual([{ attempt: results.find(Boolean)?.attempt }]);
});
