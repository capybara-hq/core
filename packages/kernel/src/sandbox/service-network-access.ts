import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  parseMachineConsent,
  parseServiceNetworkAccess,
  type ServiceNetworkAccess,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import type { Owner, Target } from "./service-network-ledger.js";
import type { NetworkRow } from "./service-network-snapshot.js";

const MINUTE = 60_000;
const RETAIN = 25 * 60 * MINUTE;
const minuteOf = (now: number) => Math.floor(now / MINUTE) * MINUTE;
export type AccessMinute = Target & { minute: number };
export type AuthenticatedMachine = Owner & { machineId: string };

async function owe(outbox: OutboxService, target: AccessMinute, prune: boolean) {
  const { orgId, deviceId, minute } = target;
  const name = prune ? "service-network-prune" : "service-access-minute";
  const key = createHash("sha256")
    .update(JSON.stringify([orgId, deviceId, minute]))
    .digest("hex");
  await outbox.add({
    queue: "cap-kernel-maintenance",
    name,
    jobId: `${name}-${key}`,
    orgId,
    data: prune ? { orgId, deviceId } : target,
    runAt: new Date(minute + MINUTE + (prune ? RETAIN : 0)),
  });
}

/** The service and device rows are locked. Remember exact index order even if
 * the receipt is later lost. Coalesce only contiguous, identical issued maps. */
export async function rememberIssued(db: KernelSchemaDb, outbox: OutboxService, row: NetworkRow) {
  if (!row.scopes.length) return;
  const now = Date.now();
  const minute = minuteOf(now);
  const { org_id: orgId, device_id: deviceId } = row;
  const scopes = row.scopes.map(({ scopeId, conversationId, hosts }) => ({
    scopeId,
    conversationId,
    hosts,
  }));
  const history = db
    .selectFrom("device_service_network_history")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId);
  const prior = await history
    .selectAll()
    .orderBy("first_revision", "desc")
    .limit(1)
    .executeTakeFirst();
  const revision = Number(row.revision);
  if (
    prior &&
    Number(prior.last_revision) + 1 === revision &&
    prior.epoch === row.epoch &&
    prior.machine_id === row.machine_id &&
    prior.issued_ms.length < 256 &&
    minuteOf(prior.last_issued_at.getTime()) === minute &&
    isDeepStrictEqual(prior.scopes, scopes)
  ) {
    await db
      .updateTable("device_service_network_history")
      .set({
        last_revision: revision,
        last_issued_at: new Date(now),
        issued_ms: JSON.stringify([...prior.issued_ms, now]),
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("first_revision", "=", prior.first_revision)
      .execute();
    return;
  }
  const json = JSON.stringify(scopes);
  const bytes = Buffer.byteLength(json);
  const totals = await history
    .select((eb) => [eb.fn.countAll().as("rows"), eb.fn.sum("bytes").as("size")])
    .executeTakeFirstOrThrow();
  if (Number(totals.rows) >= 20_000 || Number(totals.size) + bytes > 64 * 1024 * 1024)
    throw new Error("Browser network audit history is full; retry after retention cleanup");
  await db
    .insertInto("device_service_network_history")
    .values({
      org_id: orgId,
      device_id: deviceId,
      account_id: row.account_id,
      machine_id: row.machine_id,
      epoch: row.epoch,
      first_revision: revision,
      last_revision: revision,
      issued_ms: JSON.stringify([now]),
      last_issued_at: new Date(now),
      scopes: json,
      bytes,
    })
    .execute();
  await owe(outbox, { orgId, deviceId, minute }, true);
}

async function lockDevice(db: KernelSchemaDb, { orgId, deviceId }: Target) {
  return db
    .selectFrom("devices")
    .select(["owner_account_id", "deleted_at", "logged_out_at", "provider"])
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/** Only authenticated identifiers select the device. Observations can neither
 * change authority nor supply a destination, conversation or time. */
export async function recordAccess(
  db: KernelSchemaDb,
  outbox: OutboxService,
  who: AuthenticatedMachine,
  value: ServiceNetworkAccess,
) {
  let event: ServiceNetworkAccess;
  try {
    event = parseServiceNetworkAccess(value);
  } catch {
    return false;
  }
  if (event.service !== "browser.browser") return false;
  const { orgId, deviceId, accountId, machineId } = who;
  const device = await lockDevice(db, who);
  if (
    !device ||
    device.deleted_at ||
    device.logged_out_at ||
    device.provider !== "device-local" ||
    device.owner_account_id !== accountId
  )
    return false;
  const machine = await db
    .selectFrom("device_machines")
    .select(["consent", "consent_revision"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("id", "=", machineId)
    .where("revoked_at", "is", null)
    .forShare()
    .executeTakeFirst();
  if (!machine) return false;
  try {
    const consent = parseMachineConsent(machine.consent);
    if (consent.epoch !== event.epoch || consent.revision !== machine.consent_revision)
      return false;
  } catch {
    return false;
  }
  const now = Date.now();
  const minute = minuteOf(now);
  const issued = await db
    .selectFrom("device_service_network_history")
    .select(["first_revision", "issued_ms", "scopes"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("machine_id", "=", machineId)
    .where("epoch", "=", event.epoch)
    .where("first_revision", "<=", String(event.revision))
    .where("last_revision", ">=", String(event.revision))
    .orderBy("first_revision", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!issued) return false;
  const at = issued.issued_ms[event.revision - Number(issued.first_revision)];
  if (at === undefined || at > now || at <= now - RETAIN) return false;
  const scope = issued.scopes.find((s) => s.scopeId === event.scopeId);
  const host = scope?.hosts[event.hostIndex];
  if (!scope || !host) return false;
  const previous = await db
    .selectFrom("device_service_access_events")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("operation_id", "=", event.operationId)
    .executeTakeFirst();
  if (previous)
    return (
      previous.machine_id === machineId &&
      previous.account_id === accountId &&
      previous.epoch === event.epoch &&
      Number(previous.revision) === event.revision &&
      previous.scope_id === event.scopeId &&
      previous.host_index === event.hostIndex &&
      previous.host === host &&
      previous.conversation_id === scope.conversationId
    );
  const minutes = db
    .selectFrom("device_service_access_minutes")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId);
  const current = await minutes.selectAll().where("minute", "=", String(minute)).executeTakeFirst();
  if (current?.flushed || (current?.count ?? 0) >= 2048) return false;
  const total = await minutes
    .select((eb) => eb.fn.sum("count").as("total"))
    .executeTakeFirstOrThrow();
  if (Number(total.total) >= 250_000) return false;
  const owner = { org_id: orgId, device_id: deviceId, account_id: accountId };
  if (!current) {
    await db
      .insertInto("device_service_access_minutes")
      .values({ ...owner, minute, count: 1 })
      .execute();
    await owe(outbox, { orgId, deviceId, minute }, false);
    await owe(outbox, { orgId, deviceId, minute }, true);
  } else {
    await db
      .updateTable("device_service_access_minutes")
      .set({ count: current.count + 1 })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("minute", "=", String(minute))
      .execute();
  }
  await db
    .insertInto("device_service_access_events")
    .values({
      ...owner,
      minute,
      operation_id: event.operationId,
      machine_id: machineId,
      epoch: event.epoch,
      revision: event.revision,
      scope_id: event.scopeId,
      host_index: event.hostIndex,
      host,
      conversation_id: scope.conversationId,
    })
    .execute();
  return true;
}

export async function publishMinute(db: KernelSchemaDb, target: AccessMinute) {
  const { orgId, deviceId, minute } = target;
  if (!(await lockDevice(db, target))) return;
  if (minute + MINUTE > Date.now()) throw new Error("Browser network audit minute is still open");
  const changed = await db
    .updateTable("device_service_access_minutes")
    .set({ flushed: true })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("minute", "=", String(minute))
    .where("flushed", "=", false)
    .returning("account_id")
    .executeTakeFirst();
  if (!changed) return;
  const groups = await db
    .selectFrom("device_service_access_events")
    .select(["conversation_id", "scope_id", "host", sql<number>`count(*)::integer`.as("count")])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("minute", "=", String(minute))
    .groupBy(["conversation_id", "scope_id", "host"])
    .execute();
  for (const g of groups)
    await audit(db, {
      orgId,
      actorAccountId: changed.account_id,
      action: "device.private_host_accessed",
      target: deviceId,
      detail: {
        scopeId: g.scope_id,
        conversationId: g.conversation_id,
        host: g.host,
        minute,
        count: g.count,
      },
    });
}

export async function prune(db: KernelSchemaDb, target: Target) {
  if (!(await lockDevice(db, target))) return;
  const { orgId, deviceId } = target;
  const cutoff = Date.now() - RETAIN;
  await db
    .deleteFrom("device_service_network_history")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("last_issued_at", "<=", new Date(cutoff))
    .execute();
  await db
    .deleteFrom("device_service_access_minutes")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("minute", "<=", String(cutoff - MINUTE))
    .where("flushed", "=", true)
    .execute();
}
