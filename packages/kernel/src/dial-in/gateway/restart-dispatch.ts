import { sql } from "kysely";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import type { RestartPrepareNotice } from "../../device-access/restart/intent.js";
import type { RestartDeliveryNotice } from "../../device-access/restart/proof.js";
import type { RestartConfirmNotice } from "../../device-access/restart/review.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import { isUuidV4 } from "./protocol.js";
import type { RestartGatewayHost, restartChannel } from "./restart-gateway.js";

export type RestartChannel = ReturnType<typeof restartChannel>;
interface Socket {
  readonly restart?: RestartChannel | undefined;
}

function notice(
  value: unknown,
): value is RestartPrepareNotice | RestartConfirmNotice | RestartDeliveryNotice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { orgId, snapshotId } = value as Partial<RestartPrepareNotice>;
  if (
    !Object.hasOwn(value, "orgId") ||
    !Object.hasOwn(value, "snapshotId") ||
    typeof orgId !== "string" ||
    !orgId ||
    typeof snapshotId !== "string" ||
    !isUuidV4(snapshotId)
  )
    return false;
  const size = Object.keys(value).length;
  if ("attempt" in value)
    return (
      !("decisionId" in value) &&
      size === 3 &&
      Object.hasOwn(value, "attempt") &&
      typeof value.attempt === "string" &&
      isUuidV4(value.attempt)
    );
  if ("decisionId" in value)
    return (
      size === 3 &&
      Object.hasOwn(value, "decisionId") &&
      typeof value.decisionId === "string" &&
      isUuidV4(value.decisionId)
    );
  return size === 2;
}

function admitted(orgId: string) {
  const scope = currentScope();
  return !currentStore() && (!scope || (scope.kind === "org" && scope.orgId === orgId));
}

// A notice cannot establish tenant scope. Use an authenticated local channel
// for that and look up routing information only once per replica, never per tool.
export async function dispatchRestartNotice(
  host: RestartGatewayHost,
  sockets: Iterable<Socket>,
  payload: unknown,
) {
  if (!notice(payload) || !admitted(payload.orgId)) return false;
  const { snapshotId } = payload;
  const channels: RestartChannel[] = [];
  for (const { restart } of sockets) {
    if (restart?.link.orgId === payload.orgId && restart.live()) channels.push(restart);
  }
  const first = channels[0];
  if (!first) return false;
  const { orgId } = first.link;
  const attempt = "attempt" in payload ? payload.attempt : undefined;
  const confirm = typeof attempt === "string";
  const decisionId = "decisionId" in payload ? payload.decisionId : undefined;
  const deliver = typeof decisionId === "string";
  const phase = confirm ? "observed" : "preparing";
  const row = await withOrgScope(orgId, () =>
    host.db.db
      .selectFrom("device_restart_attempts")
      .select(["device_id", "account_id", "machine_id", "boot_id", "observed_boot_id"])
      .where("org_id", "=", orgId)
      .where("service", "=", LOCAL_SERVICE)
      .where("snapshot_id", "=", snapshotId)
      .where("phase", "in", deliver ? ["delivering", "finishing"] : [phase])
      .$if(!deliver, (q) => q.where("expires_at", ">", sql<Date>`clock_timestamp()`))
      .executeTakeFirst(),
  );
  if (!row) return false;
  const matches = channels.filter(
    ({ link, live }) =>
      link.deviceId === row.device_id &&
      link.accountId === row.account_id &&
      link.machineId === row.machine_id &&
      link.bootId === (confirm || deliver ? row.observed_boot_id : row.boot_id) &&
      live(),
  );
  const [channel] = matches;
  if (matches.length !== 1 || !channel) return false;
  if (deliver) return channel.deliver(host, snapshotId, decisionId);
  return confirm
    ? channel.confirm(host, snapshotId, attempt)
    : channel.send(host, snapshotId, "prepare");
}

// Recover missed wakeups on negotiated ready. The lookup only selects a
// candidate. The sender revalidates the complete projection under owner locks.
export async function resumeRestart(host: RestartGatewayHost, channel: RestartChannel) {
  const { orgId, accountId, deviceId, machineId, bootId } = channel.link;
  if (!admitted(orgId) || !channel.live()) return false;
  const row = await withOrgScope(orgId, () =>
    host.db.db
      .selectFrom("device_restart_attempts")
      .select(["snapshot_id", "decision_id", "phase", "boot_id", "observed_boot_id"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", machineId)
      .where("service", "=", LOCAL_SERVICE)
      .where("phase", "in", ["preparing", "prepared", "observed", "delivering", "finishing"])
      .where((eb) =>
        eb.or([
          eb("phase", "in", ["delivering", "finishing"]),
          eb("expires_at", ">", sql<Date>`clock_timestamp()`),
        ]),
      )
      .executeTakeFirst(),
  );
  if (!row || !channel.live()) return false;
  if (row.phase === "preparing")
    return row.boot_id === bootId && channel.send(host, row.snapshot_id, "prepare");
  if (row.boot_id === bootId || (row.observed_boot_id !== null && row.observed_boot_id !== bootId))
    return false;
  if (row.phase === "delivering" || row.phase === "finishing")
    return !!row.decision_id && channel.deliver(host, row.snapshot_id, row.decision_id);
  return channel.send(host, row.snapshot_id, "observe");
}
