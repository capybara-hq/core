import { sql } from "kysely";
import { staleDecision } from "../../devices/owner-consent.js";
import type { Principal } from "../../identity/principal.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { currentStore, type TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { provisionRestartCursor, type RestartProjectionHost } from "./locked.js";
import { reserveRestartSnapshot } from "./snapshot.js";
import { markRestartVisibility } from "./visibility.js";

export const RESTART_PREPARE_JOB = "device-restart-prepare";
export type RestartPrepareNotice = { orgId: string; snapshotId: string };

type IntentHost = RestartProjectionHost & {
  transactions: TransactionHost;
  outbox: Pick<OutboxService, "add">;
  maxBytes: number;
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
  const { transactions, maxBytes } = host;

  // Acquire the session lock last, after the owner and work locks. Read
  // the database clock again after any wait, including an outbox conflict.
  async function checked<T>(
    action: () => Promise<T>,
    deadline?: (result: T) => number | undefined,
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
      const { now } = await db
        .selectNoFrom(sql<Date>`clock_timestamp()`.as("now"))
        .executeTakeFirstOrThrow();
      const until = deadline?.(result);
      if (!session || session.expires_at <= now || (until !== undefined && until <= now.getTime()))
        throw staleDecision();
      return result;
    });
  }

  // Visibility must use a new transaction without an assigned xid. A
  // prior writer may still pin the horizon, so leave retry to the owner.
  await checked(() => provisionRestartCursor(host, owner));
  if (!(await checked(() => markRestartVisibility(host, owner)))) return;
  const expires = await checked(
    async () => {
      const snapshot = await reserveRestartSnapshot(host, owner, maxBytes);
      if (!snapshot) return;
      const { snapshotId } = snapshot.scope;
      await host.outbox.add<RestartPrepareNotice>({
        name: RESTART_PREPARE_JOB,
        queue: MAINTENANCE_QUEUE_NAME,
        jobId: `device-restart-prepare-${snapshotId}`,
        orgId,
        data: { orgId, snapshotId },
      });
      return snapshot.scope.expiresAt;
    },
    (value) => value,
  );
  if (expires !== undefined) return "preparing" as const;
}
