import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Principal } from "../../identity/principal.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { RestartProjectionHost } from "./locked.js";
import { restartClock } from "./probe.js";
import { lockRestartSession, restartActor } from "./review.js";
import { readRestartSnapshot } from "./snapshot.js";

type Route = Readonly<{
  machineId: string;
  connectionId: string;
  programRunId: string;
  bootId: string;
  maxFrameBytes: number;
}>;
type Host = RestartProjectionHost & {
  transactions: TransactionHost;
  targets: { restart(deviceId: string, machineId: string): Promise<Route | null> };
};

export function restartWindow(
  proofAt: number,
  beforeLease: number,
  now: number,
  expiresAt: number,
) {
  if (
    ![proofAt, beforeLease, now, expiresAt].every(Number.isSafeInteger) ||
    proofAt > beforeLease ||
    beforeLease > now ||
    now >= expiresAt
  )
    return;
  return expiresAt - now >= 3600000 ? "ready" : "tooLate";
}

// Explicit interactive check only. Never derive reboot instructions from a
// passive status, the transport advertisement or a request accepted for delivery.
export async function checkRestartReadiness(
  host: Host,
  principal: Principal,
  deviceId: string,
  snapshotId: string,
) {
  const who = restartActor(principal, deviceId);
  if (!z.uuidv4().safeParse(snapshotId).success || snapshotId !== snapshotId.toLowerCase()) return;
  const { orgId, accountId } = who.owner;
  return host.transactions.run(async () => {
    const db = host.db.db;
    const candidate = await db
      .selectFrom("device_restart_attempts")
      .select("machine_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("snapshot_id", "=", snapshotId)
      .where("service", "=", LOCAL_SERVICE)
      .where("phase", "=", "prepared")
      .where("observed_boot_id", "is", null)
      .executeTakeFirst();
    if (!candidate) return;
    const machineId = candidate.machine_id;
    const route = await host.targets.restart(deviceId, machineId);
    if (!route || route.machineId !== machineId) return;
    const snapshot = await readRestartSnapshot(host, who.owner, snapshotId, route.maxFrameBytes);
    if (
      snapshot?.phase !== "prepared" ||
      snapshot.observedBootId !== null ||
      snapshot.machineId !== machineId ||
      snapshot.bootId !== route.bootId ||
      snapshot.currentBootId !== route.bootId
    )
      return;
    const machine = await db
      .selectFrom("device_machines as m")
      .innerJoin("device_restart_cursors as c", (j) =>
        j.onRef("c.org_id", "=", "m.org_id").onRef("c.machine_id", "=", "m.id"),
      )
      .select("m.id")
      .where("m.org_id", "=", orgId)
      .where("c.org_id", "=", orgId)
      .where("m.id", "=", machineId)
      .where("m.device_id", "=", deviceId)
      .where("m.account_id", "=", accountId)
      .where("m.program_run_id", "=", route.programRunId)
      .where("m.boot_id", "=", route.bootId)
      .where("c.service", "=", LOCAL_SERVICE)
      .whereRef("c.boot_changed_through", "<", "c.high_water")
      .executeTakeFirst();
    if (!machine) return;
    const [latest, prior] = await db
      .selectFrom("device_restart_challenges")
      .select(["phase", "connection_id", "issued_at", "deadline", "closed_at", "verified_outcome"])
      .where("org_id", "=", orgId)
      .where("snapshot_id", "=", snapshotId)
      .orderBy("issued_at", "desc")
      .limit(2)
      .execute();
    if (
      latest?.phase !== "prepare" ||
      latest.verified_outcome !== "proof" ||
      latest.connection_id !== route.connectionId ||
      !latest.closed_at ||
      latest.closed_at < latest.issued_at ||
      latest.closed_at >= latest.deadline ||
      (prior && latest.issued_at <= prior.issued_at)
    )
      return;
    const sessionUntil = await lockRestartSession(host, who);
    const beforeLease = await restartClock(db);
    if (!isDeepStrictEqual(await host.targets.restart(deviceId, machineId), route)) return;
    const checkedAt = await restartClock(db);
    const { expiresAt } = snapshot.scope;
    const state = restartWindow(latest.closed_at.getTime(), beforeLease, checkedAt, expiresAt);
    if (!state || checkedAt >= sessionUntil) return;
    return { state, snapshotId, checkedAt, expiresAt };
  });
}
