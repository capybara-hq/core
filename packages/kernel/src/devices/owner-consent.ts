import { type MachineConsent, parseMachineConsent } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { assertDeviceAvailable } from "./withdrawal-fence.js";

export type DeviceOwner = { orgId: string; deviceId: string; accountId: string };
export type Enrollment = { machineId: string; ceiling: MachineConsent };
export type ExpectedEnrollment = { machineId: string; epoch: string; ceilingRevision: number };
export const staleDecision = () =>
  new ApiError("conflict", "Device authority changed. Review the current device and scope again.");

export async function readEnrollment(
  db: KernelSchemaDb,
  who: DeviceOwner,
): Promise<Enrollment | undefined> {
  const { orgId, deviceId, accountId } = who;
  const row = await db
    .selectFrom("device_machines as m")
    .innerJoin("devices as d", "d.id", "m.device_id")
    .select(["m.id", "m.consent", "m.consent_revision", "m.pending_ceiling_reductions"])
    .where("m.org_id", "=", orgId)
    .where("m.device_id", "=", deviceId)
    .where("m.account_id", "=", accountId)
    .where("d.org_id", "=", orgId)
    .where("d.owner_account_id", "=", accountId)
    .where("d.deleted_at", "is", null)
    .where("d.logged_out_at", "is", null)
    .where("m.revoked_at", "is", null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("device_machines")
            .select("id")
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("legacy_settlement_fence", "is not", null),
        ),
      ),
    )
    .executeTakeFirst();
  if (!row || row.pending_ceiling_reductions.length) return;
  try {
    const ceiling = parseMachineConsent(row.consent);
    if (ceiling.revision === row.consent_revision) return { machineId: row.id, ceiling };
  } catch {
    return;
  }
}
export async function requireEnrollment(
  db: KernelSchemaDb,
  who: DeviceOwner,
  expected: ExpectedEnrollment,
  intent: "grant" | "reduce" = "grant",
) {
  if (intent === "grant") await assertDeviceAvailable(db, who.orgId, who.deviceId);
  const current = await readEnrollment(db, who);
  if (
    !current ||
    current.machineId !== expected.machineId ||
    current.ceiling.epoch !== expected.epoch ||
    current.ceiling.revision !== expected.ceilingRevision
  )
    throw staleDecision();
  return current;
}
export async function serverAllows(
  db: KernelSchemaDb,
  who: DeviceOwner,
  kind: "outsideSandbox" | "hostServices" | "service",
  service?: string,
  filesDigest?: string,
): Promise<boolean> {
  const current = await readEnrollment(db, who);
  if (!current?.ceiling[kind === "service" ? "hostServices" : kind]) return false;
  const rows = await db
    .selectFrom("device_owner_consents")
    .select(["kind", "service", "files_digest"])
    .where("org_id", "=", who.orgId)
    .where("account_id", "=", who.accountId)
    .where("device_id", "=", who.deviceId)
    .where("machine_id", "=", current.machineId)
    .where("epoch", "=", current.ceiling.epoch)
    .where("revoked_at", "is", null)
    .execute();
  return kind === "service"
    ? rows.some((r) => r.kind === "hostServices") &&
        rows.some((r) => r.kind === kind && r.service === service && r.files_digest === filesDigest)
    : rows.some((r) => r.kind === kind);
}
