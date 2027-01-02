import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { staleDecision } from "../../devices/owner-consent.js";
import type { Principal } from "../../identity/principal.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { RestartProjectionHost } from "./locked.js";
import { restartClock } from "./probe.js";
import { type RecheckNotice, recheckGeneration } from "./recheck-fence.js";
import { lockRestartSession, observation, restartActor } from "./review.js";
import type { RestartTargets } from "./route.js";
import { readRestartSnapshot } from "./snapshot.js";

export const RESTART_RECHECK_JOB = "device-restart-recheck";
type Host = RestartProjectionHost & {
  transactions: TransactionHost;
  targets: RestartTargets;
  outbox: Pick<OutboxService, "add">;
};

// Only an explicit owner action can re-request the same preflight on
// a stable connection. Reuse no challenge and never create a new snapshot.
export async function requestRestartRecheck(
  host: Host,
  p: Principal,
  deviceId: string,
  snapshotId: string,
  phase: "prepare" | "observe",
) {
  const who = restartActor(p, deviceId);
  if (!z.uuidv4().safeParse(snapshotId).success || snapshotId !== snapshotId.toLowerCase())
    return false;
  const { orgId, accountId } = who.owner;
  return host.transactions.run(async () => {
    const db = host.db.db;
    const row = await db
      .selectFrom("device_restart_attempts")
      .select("machine_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("snapshot_id", "=", snapshotId)
      .where("service", "=", LOCAL_SERVICE)
      .executeTakeFirst();
    if (!row) return false;
    const machineId = row.machine_id;
    const route = await host.targets.restart(deviceId, machineId);
    if (!route || route.machineId !== machineId) return false;
    const snapshot = await readRestartSnapshot(host, who.owner, snapshotId, route.maxFrameBytes);
    if (!snapshot || snapshot.machineId !== machineId || snapshot.currentBootId !== route.bootId)
      return false;
    if (phase === "prepare") {
      if (
        snapshot.phase !== "preparing" ||
        snapshot.bootId === route.bootId ||
        route.hint?.bootId !== snapshot.bootId ||
        route.hint.placementId !== snapshot.work.placementId
      )
        return false;
    } else {
      if (
        phase !== "observe" ||
        (snapshot.phase !== "observed" && snapshot.phase !== "prepared") ||
        snapshot.bootId === route.bootId
      )
        return false;
    }
    const machine = await db
      .selectFrom("device_machines")
      .select("id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .where("program_run_id", "=", route.programRunId)
      .where("boot_id", "=", route.bootId)
      .executeTakeFirst();
    if (!machine) return false;
    if (
      phase === "observe" &&
      (await observation(host, who.owner, { snapshotId, bootId: route.bootId, link: route })) !==
        undefined
    )
      return false;
    const issuedAt = await restartClock(db);
    const generation = await recheckGeneration(db, orgId, snapshotId, issuedAt);
    if (generation === undefined) return false;
    const until = await lockRestartSession(host, who);
    const data: RecheckNotice = {
      orgId,
      snapshotId,
      recheck: { phase, connectionId: route.connectionId, generation, issuedAt },
    };
    // Identical notices share an outbox key. A replacement connection and
    // a later request must not conflict with a still undelivered wakeup.
    const key = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    await host.outbox.add<RecheckNotice>({
      name: RESTART_RECHECK_JOB,
      queue: MAINTENANCE_QUEUE_NAME,
      jobId: `device-restart-recheck-${key}`,
      orgId,
      data,
    });
    if (!isDeepStrictEqual(await host.targets.restart(deviceId, machineId), route))
      throw staleDecision();
    const now = await restartClock(db);
    if (now < issuedAt || now >= Math.min(until, snapshot.scope.expiresAt, issuedAt + 15000))
      throw staleDecision();
    return true;
  });
}
