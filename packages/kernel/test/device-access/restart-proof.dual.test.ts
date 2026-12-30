import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  encodeLocalRestartMachineFrame,
  type LocalRestartChallenge,
  type LocalRestartEvidence,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { issueRestartProbe, type RestartLink } from "../../src/device-access/restart/probe.js";
import { acceptRestartProbe } from "../../src/device-access/restart/proof.js";
import { readRestartStatus } from "../../src/device-access/restart/status.js";
import { waitFor } from "../helpers/runs.js";
import { asOwner, principal } from "./restart-review-fixture.js";
import {
  host,
  limit,
  mustReserve,
  owner,
  read,
  reboot,
  run,
  secondReplica,
  withVisibleCursor,
} from "./restart-snapshot-fixture.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pin = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
withVisibleCursor(pin);

function response(c: LocalRestartChallenge, key = privateKey) {
  const { attempt, nonce, scope, connectionId, bootId, machineId } = c;
  const identity = {
    type: "restart.proof",
    attempt,
    nonce,
    scope,
    connectionId,
    bootId,
    machineId,
  } as const;
  const evidence: LocalRestartEvidence =
    c.phase === "prepare"
      ? { ...identity, phase: c.phase }
      : { ...identity, phase: "observe", observedBootId: c.observedBootId };
  return encodeLocalRestartMachineFrame(
    {
      ...evidence,
      proof: sign(null, localRestartProofBytes(c, evidence, pin), key).toString("hex"),
    },
    limit,
  );
}

it("rejects stale proof after a lock wait and consumes each valid response on only one replica", async () => {
  const b = await secondReplica();
  try {
    const { user } = await principal();
    const progress = () =>
      asOwner(() =>
        readRestartStatus({ ...b.host, transactions: b.transactions }, user, owner.deviceId),
      );
    const first = await run(mustReserve);
    const snapshot = first.scope.snapshotId;
    const active: RestartLink = {
      ...owner,
      machineId: first.machineId,
      connectionId: randomUUID(),
      bootId: first.bootId,
      maxBytes: limit,
      negotiated: true,
      current: () => true,
    };
    const issue = async (link = active, phase: "prepare" | "observe" = "prepare") => {
      const c = await run(() => issueRestartProbe(host, link, snapshot, phase));
      if (!c) throw Error("missing probe");
      return c;
    };
    const accept = (raw: Uint8Array, link = active) =>
      b.run(() => acceptRestartProbe(b.host, link, raw, () => true));
    const phase = async () => (await run(() => read(snapshot)))?.phase;
    const expired = await issue();
    const expiredBytes = response(expired);
    let pending: Promise<unknown> | undefined;
    await run(async () => {
      const db = host.db.db;
      await db
        .selectFrom("device_restart_challenges")
        .select("attempt")
        .where("org_id", "=", "o")
        .where("attempt", "=", expired.attempt)
        .forUpdate()
        .executeTakeFirstOrThrow();
      pending = accept(expiredBytes).catch((error: unknown) => error);
      await waitFor(
        async () => {
          const { rows } =
            await sql`select from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) and clock_timestamp()<${new Date(expired.deadline)}`.execute(
              db,
            );
          return rows.length === 1;
        },
        10000,
        "probe waiting for challenge lock",
      );
      await waitFor(
        async () => {
          const { rows } =
            await sql`select from (values (1)) as t(n) where clock_timestamp()>=${new Date(expired.deadline)}`.execute(
              db,
            );
          return rows.length === 1;
        },
        20000,
        "database challenge expiry",
        100,
      );
    });
    expect(await pending).toBe(false);
    expect(await phase()).toBe("preparing");

    const rejected = await issue();
    expect(await accept(response(rejected, generateKeyPairSync("ed25519").privateKey))).toBe(false);
    expect(await accept(response(rejected))).toBe(false);
    const other = await issue();
    expect(await accept(response({ ...other, nonce: randomUUID() }))).toBe(false);
    expect(await accept(response(other))).toBe(false);
    const wrongScope = await issue();
    expect(
      await accept(
        response({
          ...wrongScope,
          scope: { ...wrongScope.scope, sequence: wrongScope.scope.sequence + 1 },
        }),
      ),
    ).toBe(false);
    expect(await accept(response(wrongScope))).toBe(false);
    const c = await issue();
    const wire = response(c);
    expect(await accept(wire, { ...active, connectionId: randomUUID() })).toBe(false);
    expect(await accept(wire, { ...active, current: () => false })).toBe(false);
    expect(await accept(new Uint8Array([1]))).toBe(false);
    expect(await accept(expiredBytes)).toBe(false);
    expect(await phase()).toBe("preparing");
    // Lose the lease only after the transaction writes the new phase.
    const current = async () =>
      (
        await b.host.db.db
          .selectFrom("device_restart_attempts")
          .select("phase")
          .where("org_id", "=", owner.orgId)
          .where("snapshot_id", "=", snapshot)
          .executeTakeFirstOrThrow()
      ).phase === "preparing";
    await expect(accept(wire, { ...active, current })).rejects.toThrow(/lost before acceptance/);
    expect(await phase()).toBe("preparing");
    const race = await Promise.all([
      accept(wire),
      run(() => acceptRestartProbe(host, active, wire, () => true)),
    ]);
    expect(race.sort()).toEqual([false, true]);
    expect(await phase()).toBe("prepared");
    const saved = { snapshotId: snapshot, expiresAt: first.scope.expiresAt };
    expect(await progress()).toEqual({ state: "preparationRecorded", ...saved });
    expect(await accept(wire)).toBe(false);

    const changed = { ...active, bootId: randomUUID(), connectionId: randomUUID() };
    await run(() => reboot(changed.bootId));
    const observation = await issue(changed, "observe");
    expect(await accept(response(observation), active)).toBe(false);
    expect(await accept(response(observation), changed)).toBe(true);
    expect(await phase()).toBe("observed");
    expect(await progress()).toEqual({ state: "observationRecorded", ...saved });
    expect(await accept(response(observation), changed)).toBe(false);
    const renewed = await issue(changed, "observe");
    expect(await accept(response(renewed), changed)).toBe(true);
    expect(await phase()).toBe("observed");
  } finally {
    await b.close();
  }
});
