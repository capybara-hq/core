import { sql } from "kysely";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import type { RestartPrepareNotice } from "../../device-access/restart/intent.js";
import type { RestartDeliveryNotice } from "../../device-access/restart/proof.js";
import { type Recheck, recheckNotice } from "../../device-access/restart/recheck-fence.js";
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

function phases(deliver: boolean, confirm: boolean) {
  if (deliver) return ["delivering", "finishing"] as const;
  if (confirm) return ["observed"] as const;
  return ["preparing", "abandoned"] as const;
}

// The device may still have a predecessor when an owner reserves a new
// preparation before the old wakeup reaches its gateway. Replay cancellations
// first, in journal order. A send is never proof of device state. The worker
// separately rotates through unexpired records, including longer histories.
async function sendPredecessors(
  host: RestartGatewayHost,
  channel: RestartChannel,
  sequence: string,
) {
  const { orgId, accountId, deviceId, machineId } = channel.link;
  const rows = await withOrgScope(orgId, () =>
    host.db.db
      .selectFrom("device_restart_attempts")
      .select("snapshot_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", machineId)
      .where("service", "=", LOCAL_SERVICE)
      .where("phase", "=", "abandoned")
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .where("sequence", "<", sequence)
      .orderBy("sequence", "desc")
      .limit(16)
      .execute(),
  );
  for (const { snapshot_id } of rows.reverse()) {
    if (!channel.live()) return;
    await channel.cancel(host, snapshot_id);
  }
}

// A notice cannot establish tenant scope. Use an authenticated local channel
// for that and look up routing information only once per replica, never per tool.
export async function dispatchRestartNotice(
  host: RestartGatewayHost,
  sockets: Iterable<Socket>,
  payload: unknown,
) {
  if (payload && typeof payload === "object" && "recheck" in payload) {
    const parsed = recheckNotice.safeParse(payload);
    if (!parsed.success || !admitted(parsed.data.orgId)) return false;
    const { orgId, snapshotId, recheck } = parsed.data;
    const matching = [...sockets]
      .map((s) => s.restart)
      .filter(
        (c) => c?.link.orgId === orgId && c.link.connectionId === recheck.connectionId && c.live(),
      );
    const [channel] = matching;
    if (matching.length !== 1 || !channel) return false;
    if (recheck.phase === "observe") return channel.send(host, snapshotId, recheck.phase, recheck);
    return dispatchSaved(host, [{ restart: channel }], { orgId, snapshotId }, recheck);
  }
  return dispatchSaved(host, sockets, payload);
}
async function dispatchSaved(
  host: RestartGatewayHost,
  sockets: Iterable<Socket>,
  payload: unknown,
  retry?: Recheck,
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

  const row = await withOrgScope(orgId, () =>
    host.db.db
      .selectFrom("device_restart_attempts")
      .select([
        "sequence",
        "phase",
        "device_id",
        "account_id",
        "machine_id",
        "boot_id",
        "observed_boot_id",
      ])
      .where("org_id", "=", orgId)
      .where("service", "=", LOCAL_SERVICE)
      .where("snapshot_id", "=", snapshotId)
      .where("phase", "in", phases(deliver, confirm))
      .$if(!deliver, (q) => q.where("expires_at", ">", sql<Date>`clock_timestamp()`))
      .executeTakeFirst(),
  );
  if (!row || (retry && row.phase !== "preparing")) return false;
  const matches = channels.filter(
    ({ link, live }) =>
      link.deviceId === row.device_id &&
      link.accountId === row.account_id &&
      link.machineId === row.machine_id &&
      (row.phase === "abandoned" ||
        (confirm || deliver
          ? link.bootId === row.observed_boot_id
          : link.bootId !== row.boot_id && link.hint?.bootId === row.boot_id)) &&
      live(),
  );
  const [channel] = matches;
  if (matches.length !== 1 || !channel) return false;
  if (row.phase === "abandoned") return channel.cancel(host, snapshotId);
  if (row.phase === "preparing") await sendPredecessors(host, channel, row.sequence);
  if (deliver) return channel.deliver(host, snapshotId, decisionId);
  return confirm
    ? channel.confirm(host, snapshotId, attempt)
    : channel.send(host, snapshotId, "prepare", retry);
}

// Recover missed wakeups on negotiated ready. The lookup only selects a
// candidate. The sender revalidates the complete projection under owner locks.
export async function resumeRestart(host: RestartGatewayHost, channel: RestartChannel) {
  const { orgId, accountId, deviceId, machineId, bootId } = channel.link;
  if (!admitted(orgId) || !channel.live()) return false;
  const row = await withOrgScope(orgId, () =>
    host.db.db
      .selectFrom("device_restart_attempts")
      .select(["sequence", "snapshot_id", "decision_id", "phase", "boot_id", "observed_boot_id"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", machineId)
      .where("service", "=", LOCAL_SERVICE)
      .where("phase", "in", [
        "preparing",
        "prepared",
        "observed",
        "delivering",
        "finishing",
        "abandoned",
      ])
      .where((eb) =>
        eb.or([
          eb("phase", "in", ["delivering", "finishing"]),
          eb("expires_at", ">", sql<Date>`clock_timestamp()`),
        ]),
      )
      .orderBy("sequence", "desc")
      .executeTakeFirst(),
  );
  if (!row || !channel.live()) return false;
  if (row.phase === "preparing" || row.phase === "abandoned")
    await sendPredecessors(host, channel, row.sequence);
  if (row.phase === "abandoned") return channel.cancel(host, row.snapshot_id);
  if (row.phase === "preparing")
    return (
      row.boot_id !== bootId &&
      channel.link.hint?.bootId === row.boot_id &&
      channel.send(host, row.snapshot_id, "prepare")
    );
  if (row.boot_id === bootId || (row.observed_boot_id !== null && row.observed_boot_id !== bootId))
    return false;
  if (row.phase === "delivering" || row.phase === "finishing")
    return !!row.decision_id && channel.deliver(host, row.snapshot_id, row.decision_id);
  return channel.send(host, row.snapshot_id, "observe");
}
