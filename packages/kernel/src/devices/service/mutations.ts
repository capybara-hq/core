import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { deviceHasOwner } from "../../sandbox/device-owner.js";
import { oweFileReset } from "../../sandbox/jobs.js";
import { isUniqueViolation, nameTaken, refuseDeviceReset } from "./helpers.js";
import type { DevicesHost } from "./host.js";
import { assertNameFree, lockOwn } from "./locks.js";
import type { DevicePatch, DeviceView } from "./types.js";

/**
 * The refusals `resetFiles` would raise (not found, its provider not on, a provider that
 * offers no reset), read only.
 */
export async function checkResetDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<void> {
  await host.access.usable(orgId, accountId, id);
  refuseDeviceReset(await host.reports.read(orgId, id));
}

/** The refusals `rename` would raise, read without locks. */
export async function checkRenameDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
  name: string,
): Promise<void> {
  const before = await host.get(orgId, accountId, id);
  if (before.name?.toLowerCase() !== name.toLowerCase()) {
    await assertNameFree(host, orgId, accountId, name);
  }
}

/** Renames the device locked by {@link lockOwn} (`before`). */
async function renameLocked(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
  before: { name: string | null },
  name: string,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<void> {
  if (before.name === name) return;
  // The same name in another case is this device's own: the index allows it.
  if (before.name?.toLowerCase() !== name.toLowerCase()) {
    await assertNameFree(host, orgId, accountId, name);
  }
  try {
    await host.db
      .updateTable("devices")
      .set({ name, updated_at: sql<Date>`now()` })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
  } catch (e) {
    if (isUniqueViolation(e, "devices_name_uq")) throw nameTaken();
    throw e;
  }
  await audit(host.db, {
    actorAccountId: accountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "device.renamed",
    target: id,
    detail: { from: before.name, to: name, ...auditDetail },
  });
}

export async function renameDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
  name: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<DeviceView> {
  const before = await lockOwn(host, orgId, accountId, id);
  await host.publication.assertCurrent();
  await renameLocked(host, orgId, accountId, id, before, name, actorTokenId, auditDetail);
  return host.get(orgId, accountId, id);
}

export async function updateDevice(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
  patch: DevicePatch,
  actorTokenId?: string,
): Promise<DeviceView> {
  const before = await lockOwn(host, orgId, accountId, id);
  await host.publication.assertCurrent();
  if (patch.keepAwake !== undefined) await host.keepAwakeLocked(orgId, id, patch.keepAwake);
  if (patch.name !== undefined) {
    await renameLocked(host, orgId, accountId, id, before, patch.name, actorTokenId, undefined);
  }
  return host.get(orgId, accountId, id);
}

/** Site approvals take the membership, device row and device authority before the run fence. */
export async function lockSiteApprovalSubject(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  deviceId: string,
): Promise<void> {
  await lockOwn(host, orgId, accountId, deviceId);
  await host.ceilings.lock({ orgId, deviceId }, "device");
}

/**
 * Stores when a device with an owner keeps its machine awake and, after the commit, sends it to
 * the connected machine (a hint without security meaning: no outbox and no audit; the next hello
 * sends it again). Refused on a device without an owner.
 */
export async function keepAwakeLocked(
  host: DevicesHost,
  orgId: string,
  id: string,
  keepAwake: "off" | "while-busy" | "connected",
): Promise<void> {
  const row = await host.db
    .selectFrom("devices")
    .select(["provider", "keep_awake"])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .executeTakeFirstOrThrow();
  if (!deviceHasOwner(host.providers.forDevice(row.provider))) {
    throw new ApiError(
      "device.setting_not_allowed",
      "Keep awake is a setting of a device with an owner (a computer connected with capybara-device); this device has none",
    );
  }
  if (row.keep_awake === keepAwake) return;
  await host.db
    .updateTable("devices")
    .set({ keep_awake: keepAwake, updated_at: new Date() })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .execute();
  afterCommit(() => host.settings.send(id, keepAwake).then(() => {}));
}

/** The audit and reset obligation commit together, including under a run claim. */
export async function recordReset(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  await host.access.usable(orgId, accountId, id);
  refuseDeviceReset(await host.reports.read(orgId, id));
  await audit(host.db, {
    actorAccountId: accountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "device.files_reset",
    target: id,
    ...(auditDetail !== undefined && { detail: auditDetail }),
  });
  const instance = await host.db
    .selectFrom("device_instances")
    .select(["fs_resets", "fs_status", "status"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", id)
    .executeTakeFirst();
  // A device with no instance yet has no files to wipe. Never target a future first use.
  if (!instance) return;
  if (instance.fs_resets > 0 && instance.fs_status === "none" && instance.status === "none") return;
  await oweFileReset(host.outbox, id, orgId, instance.fs_resets);
}
