import { isDeepStrictEqual } from "node:util";
import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import type { Selectable } from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../../db/kernel-schema.js";
import { sealPlacement } from "../../devices/grant-lifecycle.js";
import {
  type DeviceOwner,
  type ExpectedEnrollment,
  staleDecision,
} from "../../devices/owner-consent.js";
import { queryLiveRow } from "../../extensions/revision-grants/queries.js";
import { instanceRevision } from "../../extensions/revision-grants.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { HostPlan } from "../host-intents.js";
import { forgetHostStart } from "../host-starts.js";

type Placement = Selectable<KernelDatabase["device_service_placements"]>;
type Recovery = ExpectedEnrollment & {
  recovery: { consents: { id: string; revision: number }[]; stoppedPlacement?: string };
};

export const stopUnconfirmed = () =>
  new DeviceAccessError(
    "host_service_stop_unconfirmed",
    "The previous start has no confirmed stop. Keep the computer online. If it cannot confirm the stop, use a new device. Existing chats stay on this device.",
  );

function samePlan(saved: unknown, plan: HostPlan) {
  return isDeepStrictEqual(saved, JSON.parse(JSON.stringify(plan)));
}

function recoveryOf(p: Placement) {
  const next = p.next_spec as (HostPlan & Recovery) | null;
  if (next?.service === LOCAL_SERVICE && next.recovery) return next;
}

function ordinaryInstall(p: Placement) {
  return p.status === "installing" && p.rotation_from === null;
}

export function handlesRecovery(
  p: Placement,
  plan: HostPlan,
  rotation: string | undefined,
  first: boolean,
) {
  if (plan.service !== LOCAL_SERVICE || rotation || p.status === "stopped") return false;
  return ordinaryInstall(p) || (!first && !!recoveryOf(p));
}

async function currentPlugin(db: KernelSchemaDb, caller: HostPlan["caller"]) {
  const own = await instanceRevision(db, caller.extension, {
    sha256: caller.sha256 ?? null,
    ...(caller.revision && { revision: caller.revision }),
  });
  if (!own) return own === undefined && !caller.localReadGrant;
  const install = await db
    .selectFrom("extension_installs")
    .select(["approved_version", "approved_sha512"])
    .where("name", "=", caller.extension)
    .executeTakeFirst();
  if (
    install &&
    (install.approved_version !== own.version || install.approved_sha512 !== own.sha512)
  )
    return false;
  if (!caller.localReadGrant) return true;
  return (await queryLiveRow(db, own))?.generation === caller.localReadGrant.generation;
}

export async function workerRecovery(
  db: KernelSchemaDb,
  w: DeviceOwner,
  p: Placement | undefined,
  plan: HostPlan,
  current: ExpectedEnrollment,
  rotation: string | undefined,
) {
  if (!rotation) return;
  if (
    !p ||
    !(
      (p.placement_id === rotation && p.status === "retired") ||
      (p.rotation_from === rotation && p.status === "installing")
    )
  )
    throw staleDecision();
  const next = recoveryOf(p);
  if (!next) return;
  if (next.recovery.stoppedPlacement !== p.placement_id) throw stopUnconfirmed();
  const { service, digest, caller, spec } = next;
  if (
    !samePlan({ service, digest, caller, spec }, plan) ||
    p.machine_id !== current.machineId ||
    p.epoch !== current.epoch ||
    p.account_id !== w.accountId
  )
    throw stopUnconfirmed();
  await checkRecovery(db, w, next, current);
  return next;
}

async function grants(db: KernelSchemaDb, w: DeviceOwner, enrollment: ExpectedEnrollment) {
  return db
    .selectFrom("device_owner_consents")
    .select(["id", "revision"])
    .where("org_id", "=", w.orgId)
    .where("account_id", "=", w.accountId)
    .where("device_id", "=", w.deviceId)
    .where("machine_id", "=", enrollment.machineId)
    .where("epoch", "=", enrollment.epoch)
    .where("revoked_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("kind", "=", "hostServices"),
        eb.and([eb("kind", "=", "service"), eb("service", "=", LOCAL_SERVICE)]),
      ]),
    )
    .orderBy("id")
    .execute();
}

// Revocation followed by a new grant cannot revive an old click, even for the same digest.
export async function checkRecovery(
  db: KernelSchemaDb,
  w: DeviceOwner,
  expected: HostPlan & Recovery,
  current: ExpectedEnrollment,
) {
  if (
    expected.machineId !== current.machineId ||
    expected.epoch !== current.epoch ||
    expected.ceilingRevision !== current.ceilingRevision ||
    expected.recovery.consents.length !== 2 ||
    !isDeepStrictEqual(expected.recovery.consents, await grants(db, w, current)) ||
    !(await currentPlugin(db, expected.caller))
  )
    throw new DeviceAccessError(
      "host_consent_missing",
      "Review the current permissions and start the service again.",
    );
}

export async function checkReviewHistory(
  db: KernelSchemaDb,
  w: DeviceOwner,
  p: Placement | undefined,
  plan: HostPlan,
) {
  if (plan.service === LOCAL_SERVICE && p && ordinaryInstall(p) && !samePlan(p.spec, plan))
    await checkOldIntent(db, w, p);
}

async function checkOldIntent(db: KernelSchemaDb, w: DeviceOwner, p: Placement) {
  const row = await db
    .selectFrom("device_host_services")
    .selectAll()
    .where("org_id", "=", w.orgId)
    .where("device_id", "=", w.deviceId)
    .where("extension", "=", p.extension)
    .where("service", "=", p.service)
    .forUpdate()
    .executeTakeFirst();
  // Older kernels deleted even a retry's intent on denial. The last result alone
  // cannot exclude an earlier send. Keep this placement available for exact retries.
  if (
    (!row && p.install_dispatched_at !== null) ||
    (row && (row.placement_id !== p.placement_id || row.stop_owed_at))
  )
    throw stopUnconfirmed();
  return row;
}

// Called under the locked placement. No send can cross final admission after replacement.
export async function prepareRecovery(
  db: KernelSchemaDb,
  outbox: OutboxService,
  w: DeviceOwner,
  p: Placement,
  plan: HostPlan,
  enrollment: ExpectedEnrollment,
  action: "setup" | "passive" | "review",
) {
  if (
    p.account_id !== w.accountId ||
    p.machine_id !== enrollment.machineId ||
    p.epoch !== enrollment.epoch
  )
    throw stopUnconfirmed();
  if (p.status === "installing" && samePlan(p.spec, plan)) return;
  if (action === "passive") throw stopUnconfirmed();
  const stopped = recoveryOf(p)?.recovery.stoppedPlacement === p.placement_id;
  if (p.status === "retired") {
    if (!stopped) throw stopUnconfirmed();
    if (action === "setup") return "installing" as const;
  }
  const row = stopped ? undefined : await checkOldIntent(db, w, p);
  if (p.status === "installing" && p.install_dispatched_at === null) {
    if (row?.digest || row?.started_at || p.reservations) throw stopUnconfirmed();
    if (row)
      await db
        .deleteFrom("device_host_services")
        .where("org_id", "=", w.orgId)
        .where("device_id", "=", w.deviceId)
        .where("placement_id", "=", p.placement_id)
        .execute();
    await forgetHostStart(db, { ...w, extension: p.extension, service: p.service });
    return "installing" as const;
  }
  // An approval may change the digest again between retirement and replacement.
  const next = {
    ...plan,
    ...enrollment,
    recovery: {
      consents: await grants(db, w, enrollment),
      ...(stopped && { stoppedPlacement: p.placement_id }),
    },
  };
  await db
    .updateTable("device_service_placements")
    .set({ next_spec: JSON.stringify(next) })
    .where("org_id", "=", w.orgId)
    .where("placement_id", "=", p.placement_id)
    .execute();
  if (p.status === "installing" || p.status === "retired")
    await sealPlacement(
      db,
      outbox,
      {
        orgId: w.orgId,
        deviceId: w.deviceId,
        extension: p.extension,
        service: p.service,
        placementId: p.placement_id,
      },
      "digest_changed",
    );
  return "retiring" as const;
}
