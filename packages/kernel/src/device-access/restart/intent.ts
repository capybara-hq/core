import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
import { staleDecision } from "../../devices/owner-consent.js";
import type { Principal } from "../../identity/principal.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { currentStore, type TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { provisionRestartCursor, type RestartProjectionHost } from "./locked.js";
import type { RestartTargets } from "./route.js";
import { reserveRestartSnapshot } from "./snapshot.js";
import { preparationTimeValid } from "./snapshot-material.js";
import { markRestartVisibility } from "./visibility.js";

export const RESTART_PREPARE_JOB = "device-restart-prepare";
export type RestartPrepareNotice = { orgId: string; snapshotId: string };

type IntentHost = RestartProjectionHost & {
  transactions: TransactionHost;
  outbox: Pick<OutboxService, "add">;
  targets: RestartTargets;
};

// Controller entry only, after SessionOnly and approvals.decide. No request
// data selects the owner, work set, machine, frame ceiling or snapshot.
export async function prepareRestartIntent(
  host: IntentHost,
  principal: Principal,
  deviceId: string,
) {
  const scope = currentScope();
  if (
    currentStore() ||
    scope?.kind !== "org" ||
    principal.kind !== "user" ||
    principal.via !== "session" ||
    principal.account.mustChangePassword
  )
    throw staleDecision();
  const { orgId } = scope;
  const { sessionId } = principal;
  const accountId = principal.account.id;
  const owner = { orgId, accountId, deviceId };
  const { transactions } = host;

  // Both callers hold the machine lock. Match the negotiated route to the
  // current hello, even if the previous lease has not yet expired in Redis.
  async function currentRoute(machineId: string) {
    const machine = await host.db.db
      .selectFrom("device_machines")
      .select(["program_run_id", "boot_id"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    const route = await host.targets.restart(deviceId, machineId);
    if (
      !route?.hint ||
      route.hint.bootId === route.bootId ||
      !machine ||
      route.machineId !== machineId ||
      route.programRunId !== machine.program_run_id ||
      route.bootId !== machine.boot_id
    )
      throw staleDecision();
    return { ...route, hint: route.hint };
  }

  // Acquire the session lock last, after the owner and work locks. Read
  // the database clock again after any wait, including an outbox conflict.
  async function checked<T>(
    action: () => Promise<T>,
    deadline?: (result: T) => Promise<number | undefined>,
  ) {
    return transactions.run(async () => {
      const result = await action();
      const db = host.db.db;
      const session = await db
        .selectFrom("sessions")
        .select("expires_at")
        .where("id", "=", sessionId)
        .where("account_id", "=", accountId)
        .where("revoked_at", "is", null)
        .forShare()
        .executeTakeFirst();
      if (!session) throw staleDecision();
      const until = await deadline?.(result);
      const { now } = await db
        .selectNoFrom(sql<Date>`clock_timestamp()`.as("now"))
        .executeTakeFirstOrThrow();
      if (
        session.expires_at <= now ||
        (until !== undefined && !preparationTimeValid(now.getTime(), until))
      )
        throw staleDecision();
      return result;
    });
  }

  // Visibility must use a new transaction without an assigned xid. A
  // prior writer may still pin the horizon, so leave retry to the owner.
  const route = await checked(async () => {
    const machineId = await provisionRestartCursor(host, owner);
    if (!machineId) throw staleDecision();
    return currentRoute(machineId);
  });
  if (!(await checked(() => markRestartVisibility(host, owner)))) return;
  const saved = await checked(
    async () => {
      const snapshot = await reserveRestartSnapshot(
        host,
        owner,
        route.maxFrameBytes,
        route.hint,
        "owner-prepare",
      );
      if (!snapshot) return;
      if (
        snapshot.machineId !== route.machineId ||
        snapshot.bootId !== route.hint.bootId ||
        snapshot.work.placementId !== route.hint.placementId ||
        snapshot.currentBootId !== route.bootId
      )
        throw staleDecision();
      const { snapshotId } = snapshot.scope;
      await host.outbox.add<RestartPrepareNotice>({
        name: RESTART_PREPARE_JOB,
        queue: MAINTENANCE_QUEUE_NAME,
        jobId: `device-restart-prepare-${snapshotId}`,
        orgId,
        data: { orgId, snapshotId },
      });
      return { snapshotId, expiresAt: snapshot.scope.expiresAt };
    },
    async (value) => {
      if (!value) return;
      if (!isDeepStrictEqual(await currentRoute(route.machineId), route)) throw staleDecision();
      return value.expiresAt;
    },
  );
  if (saved) return { state: "preparing" as const, snapshotId: saved.snapshotId };
}

export function ownerRestartEnabled(): boolean {
  return false;
}
