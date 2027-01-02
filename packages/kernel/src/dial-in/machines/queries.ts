import { type SqlBool, sql } from "kysely";
import { sha256Hex } from "../../identity/hash.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { RefusalReason } from "../../infra/logging/refusal-diagnostics.js";
import { type DispatchTarget, dispatchPair } from "../envelope.js";
import { type ActiveMachine, CREDENTIAL_RE, type MachineIdentity } from "./types.js";

export function liveCredentialQuery(db: KernelDb, credential: string) {
  return db
    .selectFrom("device_machines as m")
    .innerJoin("devices as e", "e.id", "m.device_id")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .innerJoin("memberships as ms", (j) =>
      j.onRef("ms.org_id", "=", "m.org_id").onRef("ms.account_id", "=", "m.account_id"),
    )
    .innerJoin("accounts as a", "a.id", "m.account_id")
    .select(["m.id", "m.org_id", "m.device_id", "m.account_id"])
    .where("m.credential_hash", "=", sha256Hex(credential))
    .where("m.revoked_at", "is", null)
    .whereRef("e.org_id", "=", "m.org_id")
    .where("e.owner_kind", "=", "personal")
    .whereRef("e.owner_account_id", "=", "m.account_id")
    .where("e.deleted_at", "is", null)
    .where("o.deleted_at", "is", null)
    .where("a.status", "=", "active");
}

/** The device row precedes its authority lock and the machine row. */
export function lockDeviceOfMachine(db: KernelDb, machineId: string) {
  return db
    .selectFrom("devices")
    .innerJoin("device_machines", "device_machines.device_id", "devices.id")
    .select(["devices.org_id", "devices.id", "device_machines.account_id"])
    .where("device_machines.id", "=", machineId)
    .where("device_machines.revoked_at", "is", null)
    .where("devices.deleted_at", "is", null)
    .where("devices.owner_kind", "=", "personal")
    .whereRef("devices.owner_account_id", "=", "device_machines.account_id")
    .whereRef("devices.org_id", "=", "device_machines.org_id")
    .forNoKeyUpdate("devices")
    .executeTakeFirst();
}

interface DispatchGateRow {
  generation: number | null;
  consent_revision: number | null;
  has_legacy_fence: SqlBool;
  has_enrollment_debt: SqlBool;
  network_ok: SqlBool;
  ceiling_ok: SqlBool;
  has_withdrawal: SqlBool;
  has_stopping_binding: SqlBool;
  has_host_stop_owed: SqlBool;
  has_revoked_private_host: SqlBool;
  has_revoked_intent: SqlBool;
}

function classifyDispatchRefusal(
  row: DispatchGateRow | undefined,
  barrier: boolean,
  target: DispatchTarget,
): RefusalReason {
  if (!row) return "IDENTITY_CHANGED";
  if (row.has_legacy_fence || row.has_enrollment_debt) return "DRAIN_STOP_PENDING";
  if (!row.network_ok) return "GRANT_STALE";
  if (row.has_host_stop_owed) return "HOST_STOP_OWED";
  if (row.has_stopping_binding) {
    if (barrier) return "DRAIN_STOP_PENDING";
    return !target.tag && (target.service || target.tree) ? "SERVICE_STOP_PENDING" : "CHECK_FAILED";
  }
  if (!row.ceiling_ok || row.has_withdrawal) return "GRANT_STALE";
  if (row.has_revoked_private_host) return barrier ? "DRAIN_STOP_PENDING" : "GRANT_STALE";
  if (row.has_revoked_intent && barrier) return "DRAIN_STOP_PENDING";
  return "CHECK_FAILED";
}

function dispatchGateAdmits(row: DispatchGateRow | undefined): row is DispatchGateRow {
  return Boolean(
    row !== undefined &&
      !row.has_legacy_fence &&
      !row.has_enrollment_debt &&
      row.network_ok &&
      row.ceiling_ok &&
      !row.has_withdrawal &&
      !row.has_stopping_binding &&
      !row.has_host_stop_owed &&
      !row.has_revoked_private_host &&
      !row.has_revoked_intent,
  );
}

/** Read live at dispatch. Even a missed revocation hint cannot route to a replacement. */
export async function queryDispatchGeneration(
  db: KernelDb,
  identity: MachineIdentity,
  credential: string,
  cleanup: boolean,
  draining: boolean,
  target: DispatchTarget,
  onRefused?: (reason: RefusalReason) => void,
): Promise<string | undefined> {
  const { network, service, tag, tree } = target;
  // A renewal keeps an existing service running. Never let another tree's stop
  // suppress it. Empty replacements only remove access.
  const barrier = draining && !network;
  const conversations = network?.scopes.map((s) => s.conversationId) ?? [];
  const checkDrainDebt = barrier && !cleanup;
  const checkNetwork = !!network && conversations.length > 0;
  const checkDebt = !cleanup && !(network && !conversations.length);
  const row = await liveCredentialQuery(db, credential)
    .leftJoin("permission_authority_epochs as epoch", (j) =>
      j.on("epoch.kind", "=", "device").onRef("epoch.id", "=", "m.device_id"),
    )
    .select((eb) => [
      "epoch.revision as generation",
      "m.consent_revision",
      eb
        .exists(
          eb
            .selectFrom("device_machines as f")
            .select("f.id")
            .where("f.org_id", "=", identity.orgId)
            .where("f.device_id", "=", identity.deviceId)
            .where("f.legacy_settlement_fence", "is not", null),
        )
        .as("has_legacy_fence"),
      checkDrainDebt
        ? // Detaching frees the placement, not the old enrollment's stop obligation.
          // Keep recovery and cleanup reachable while the new connection drains.
          eb
            .exists(
              eb
                .selectFrom("device_enrollment_debts as debt")
                .select("debt.id")
                .where("debt.org_id", "=", identity.orgId)
                .where("debt.device_id", "=", identity.deviceId)
                .where("debt.account_id", "=", identity.accountId),
            )
            .as("has_enrollment_debt")
        : sql<boolean>`false`.as("has_enrollment_debt"),
      checkNetwork
        ? eb
            .exists(
              eb
                .selectFrom("device_service_networks as n")
                .select("n.generation")
                .where("n.org_id", "=", identity.orgId)
                .where("n.device_id", "=", identity.deviceId)
                .where("n.machine_id", "=", identity.machineId)
                .where("n.account_id", "=", identity.accountId)
                .where("n.epoch", "=", network?.epoch ?? "")
                .where("n.service", "=", service ?? "")
                .where("n.revision", "=", String(network?.revision))
                .where("n.expires_at", "=", new Date(network?.expiresAt ?? 0))
                .where("n.expires_at", ">", sql<Date>`clock_timestamp()`)
                .where(sql<boolean>`n.scopes @> ${JSON.stringify(network?.scopes)}::jsonb`),
            )
            .as("network_ok")
        : sql<boolean>`true`.as("network_ok"),
      // Check committed debt at final dispatch on every replica, including the first request
      // after takeover. Cleanup itself must still reach the original machine.
      checkDebt
        ? sql<boolean>`coalesce(jsonb_array_length(m.pending_ceiling_reductions) = 0, false)`.as(
            "ceiling_ok",
          )
        : sql<boolean>`true`.as("ceiling_ok"),
      checkDebt
        ? eb
            .exists(
              eb
                .selectFrom("device_withdrawals as w")
                .select("w.id")
                .where("w.org_id", "=", identity.orgId)
                .where("w.state", "!=", "complete")
                .where((x) =>
                  x.or([x("w.scope", "=", "org"), x("w.provider", "=", x.ref("e.provider"))]),
                ),
            )
            .as("has_withdrawal")
        : sql<boolean>`false`.as("has_withdrawal"),
      checkDebt
        ? eb
            .exists(
              eb
                .selectFrom("device_work_bindings as b")
                .select("b.id")
                .where("b.org_id", "=", identity.orgId)
                .where("b.device_id", "=", identity.deviceId)
                .where("b.status", "=", "stopping")
                .$if(!barrier, (b) =>
                  b.where((x) =>
                    x.or([
                      ...(tag ? [x("b.tag", "=", tag)] : []),
                      ...(tree ? [x("b.tree_id", "=", tree)] : []),
                      ...(service && !tree
                        ? [
                            x.and([
                              x("b.service", "=", service),
                              ...(conversations.length
                                ? [x("b.conversation_id", "in", conversations)]
                                : []),
                            ]),
                          ]
                        : []),
                    ]),
                  ),
                ),
            )
            .as("has_stopping_binding")
        : sql<boolean>`false`.as("has_stopping_binding"),
      checkDebt
        ? eb
            .exists(
              eb
                .selectFrom("device_host_services as h")
                .select("h.service")
                .where("h.org_id", "=", identity.orgId)
                .where("h.device_id", "=", identity.deviceId)
                .where("h.stop_owed_at", "is not", null)
                .$if(!barrier, (h) =>
                  h.where(sql<boolean>`h.extension || '.' || h.service = ${service ?? ""}`),
                ),
            )
            .as("has_host_stop_owed")
        : sql<boolean>`false`.as("has_host_stop_owed"),
      checkDebt
        ? eb
            .exists(
              eb
                .selectFrom("device_private_hosts as p")
                .select("p.id")
                .where("p.org_id", "=", identity.orgId)
                .where("p.device_id", "=", identity.deviceId)
                .where("p.revoked_at", "is not", null)
                .where("p.kill_acked_at", "is", null)
                .$if(!barrier, (p) => p.where(sql<boolean>`${tag ?? ""} = ANY(p.kill_tags)`)),
            )
            .as("has_revoked_private_host")
        : sql<boolean>`false`.as("has_revoked_private_host"),
      checkDebt
        ? eb
            .exists(
              eb
                .selectFrom("sandbox_operation_intents as i")
                .select("i.operation_id")
                .where("i.org_id", "=", identity.orgId)
                .where("i.device_id", "=", identity.deviceId)
                .where("i.instance_machine_id", "=", identity.machineId)
                .where("i.state", "=", "revoked")
                .where("i.revoke_acknowledged", "=", false)
                .where("i.owner_acknowledged_uncertain", "=", false)
                .where("i.method", "in", ["exec", "background"])
                .$if(!barrier, (i) => i.where("i.tag", "=", tag ?? "")),
            )
            .as("has_revoked_intent")
        : sql<boolean>`false`.as("has_revoked_intent"),
    ])
    .where("m.account_id", "=", identity.accountId)
    .where("m.org_id", "=", identity.orgId)
    .where("m.device_id", "=", identity.deviceId)
    .where("m.id", "=", identity.machineId)
    .executeTakeFirst();
  if (dispatchGateAdmits(row)) return dispatchPair(row.generation, row.consent_revision);
  if (onRefused) {
    try {
      onRefused(classifyDispatchRefusal(row, barrier, target));
    } catch {
      // Diagnostic callback failure must never alter admission results.
    }
  }
  return undefined;
}

/** Whether the device is deleted (soft-deleted, or gone): why its credential stopped working. */
// org-filter: deviceId is the device of the connection's authenticated machine credential
export async function queryIsDeviceDeleted(db: KernelDb, deviceId: string): Promise<boolean> {
  const row = await db
    .selectFrom("devices")
    .select("deleted_at")
    .where("id", "=", deviceId)
    .executeTakeFirst();
  return row === undefined || row.deleted_at !== null;
}

/**
 * The active machine a credential names, whatever its device, org or person (a logout ends a
 * credential even when it no longer authenticates), or null for an unknown or revoked one.
 */
// org-filter: the machine credential names the row before its org is known; the caller runs
// it under asPlatform, as for authenticate
export async function queryMachineOf(
  db: KernelDb,
  credential: string,
): Promise<{ machineId: string; orgId: string; deviceId: string; accountId: string } | null> {
  if (!CREDENTIAL_RE.test(credential)) return null;
  const row = await db
    .selectFrom("device_machines")
    .select(["id", "org_id", "device_id", "account_id"])
    .where("credential_hash", "=", sha256Hex(credential))
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return row
    ? { machineId: row.id, orgId: row.org_id, deviceId: row.device_id, accountId: row.account_id }
    : null;
}

/** The device's active machine, or null. */
// org-filter: deviceId is the device the managed device context already resolved in its org
export async function queryActiveMachineFor(
  db: KernelDb,
  deviceId: string,
): Promise<ActiveMachine | null> {
  const r = await db
    .selectFrom("device_machines")
    .select([
      "id",
      "org_id",
      "account_id",
      "name",
      "os",
      "arch",
      "program_version",
      "last_seen_at",
      "created_at",
    ])
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return r
    ? {
        id: r.id,
        orgId: r.org_id,
        accountId: r.account_id,
        name: r.name,
        os: r.os,
        arch: r.arch,
        programVersion: r.program_version,
        lastSeenAt: r.last_seen_at,
        createdAt: r.created_at,
      }
    : null;
}
