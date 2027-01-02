import { isDeepStrictEqual } from "node:util";
import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { type Selectable, sql } from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../../db/kernel-schema.js";
import { owe, sealPlacement } from "../../devices/grant-lifecycle.js";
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
import { STOP_UNCONFIRMED_TEXT } from "../scope-text.js";
import { clearedForReplacement, intentMismatch } from "./state.js";

type Placement = Selectable<KernelDatabase["device_service_placements"]>;
type Recovery = ExpectedEnrollment & {
  recovery: {
    consents: { id: string; revision: number }[];
    digest?: string;
    parked?: boolean;
    verifyOnly?: boolean;
    stoppedPlacement?: string;
  };
};

export const stopUnconfirmed = () =>
  new DeviceAccessError("host_service_stop_unconfirmed", STOP_UNCONFIRMED_TEXT);

function samePlan(saved: unknown, plan: HostPlan) {
  return isDeepStrictEqual(saved, JSON.parse(JSON.stringify(plan)));
}

export async function recoveryWriter(db: KernelSchemaDb, placementId: string) {
  await sql`SELECT set_config('capybara.recovery_placement',${placementId},true)`.execute(db);
}

export function recoveryOf(p: Pick<Placement, "next_spec">) {
  const next = p.next_spec as (HostPlan & Recovery) | null;
  if (next?.service === LOCAL_SERVICE && next.recovery)
    return { ...next, digest: next.recovery.digest ?? next.digest };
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
  if (plan.service !== LOCAL_SERVICE || rotation) return false;
  return ordinaryInstall(p) || ((!first || p.status === "stopped") && !!recoveryOf(p));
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
  if (
    next.recovery.verifyOnly ||
    next.recovery.parked ||
    next.recovery.stoppedPlacement !== p.placement_id
  )
    throw stopUnconfirmed();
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

export class HostStopRefusal extends Error {}

export function recoveryTask(p: Placement) {
  const recovery = recoveryOf(p)?.recovery;
  if (!recovery || !p.install_dispatched_at || recovery.parked) return;
  const verify = recovery.stoppedPlacement !== p.placement_id;
  // Neither an ordinary stop nor a recheck grants replacement authority.
  if (!verify && (p.status === "stopped" || recovery.verifyOnly)) return;
  return { saved: p.next_spec, verify };
}

function sameEnrollment(p: Placement, current: ExpectedEnrollment) {
  return p.machine_id === current.machineId && p.epoch === current.epoch;
}

// Reopening a stop check grants no installation. The next click after the
// receipt must authorize a new start under the then-current enrollment.
export async function requestStopCheck(
  db: KernelSchemaDb,
  outbox: OutboxService,
  w: DeviceOwner,
  p: Placement | undefined,
  current: ExpectedEnrollment,
) {
  if (!p) return false;
  const next = recoveryOf(p);
  if (
    !next ||
    (p.status !== "stopped" && p.status !== "retired") ||
    !p.install_dispatched_at ||
    next.recovery.stoppedPlacement === p.placement_id ||
    p.account_id !== w.accountId ||
    !sameEnrollment(p, current)
  )
    return false;
  await recoveryWriter(db, p.placement_id);
  await db
    .updateTable("device_service_placements")
    .set({ next_spec: recheckSpec(false), updated_at: sql`clock_timestamp()` })
    .where("org_id", "=", w.orgId)
    .where("placement_id", "=", p.placement_id)
    .execute();
  await owe(outbox, {
    kind: "rotate",
    orgId: w.orgId,
    deviceId: w.deviceId,
    extension: p.extension,
    service: p.service,
    placementId: p.placement_id,
  });
  return true;
}

// Preserve the legacy scan fence even for a record created before migration 0331.
export function recheckSpec(parked: boolean) {
  return sql<string>`jsonb_set(jsonb_set(next_spec,'{recovery}', (next_spec->'recovery') ||
    jsonb_build_object('parked',${parked}::boolean,'verifyOnly',true,
      'digest',coalesce(next_spec #> '{recovery,digest}',next_spec->'digest'))),
    '{digest}','"!recovery"')`;
}

export async function checkReviewHistory(
  db: KernelSchemaDb,
  w: DeviceOwner,
  p: Placement | undefined,
  plan: HostPlan,
  enrollment: ExpectedEnrollment,
) {
  if (!p || !handlesRecovery(p, plan, undefined, false)) return;
  if (p.account_id !== w.accountId) throw stopUnconfirmed();
  if (ordinaryInstall(p) && sameEnrollment(p, enrollment) && samePlan(p.spec, plan)) {
    await checkOldIntent(db, w, p, true);
    return;
  }
  const stopped = recoveryOf(p)?.recovery.stoppedPlacement === p.placement_id;
  const row = stopped ? undefined : await checkOldIntent(db, w, p);
  if (
    !clearedForReplacement(p, row, stopped) &&
    (!sameEnrollment(p, enrollment) ||
      p.status === "retired" ||
      p.status === "stopped" ||
      p.install_dispatched_at === null)
  )
    throw stopUnconfirmed();
  return { row, stopped };
}

async function checkOldIntent(
  db: KernelSchemaDb,
  w: DeviceOwner,
  p: Placement,
  exactRetry = false,
) {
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
    (!(exactRetry && !row) &&
      intentMismatch(p.placement_id, p.install_dispatched_at, row?.placement_id)) ||
    row?.stop_owed_at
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
  const history = await checkReviewHistory(db, w, p, plan, enrollment);
  if (!history) return;
  if (action === "passive") throw stopUnconfirmed();
  const { row, stopped } = history;
  if (recoveryOf(p)) await recoveryWriter(db, p.placement_id);
  if (
    p.status === "stopped" ||
    (p.status === "retired" && (action === "setup" || !sameEnrollment(p, enrollment)))
  )
    return "installing" as const;
  if ((p.status === "installing" || p.status === "retired") && p.install_dispatched_at === null) {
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
    // An old repair scan and worker only accept a granted files digest here.
    digest: "!recovery",
    recovery: {
      digest: plan.digest,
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
