import {
  LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
  parseMachineConsent,
  parseServicePlacement,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { DeviceOwner } from "../../devices/owner-consent.js";
import { assertServiceSpec } from "../../sandbox/service-spec.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { type HostPlan, unpack } from "../host-intents.js";

/** Internal only. bootId is the current hello, never a substitute for the original boot. */
export interface RestartEnrollmentEvidence {
  machineId: string;
  epoch: string;
  pin: string;
  bootId: string;
  placementId: string;
  generation: number;
  digest: string;
  entry: string;
  sealDigest: string;
  ceilingRevision: number;
  nextDigest: string;
}

type Row = Omit<RestartEnrollmentEvidence, "entry"> & {
  consent: unknown;
  original: HostPlan;
  successor: HostPlan & {
    machineId: string;
    epoch: string;
    ceilingRevision: number;
    revisions?: number[];
  };
  hostRevision: number;
  serviceRevision: number;
};

function validCaller({ sha256, revision }: HostPlan["caller"]) {
  if (sha256 != null && (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)))
    return false;
  if (revision === undefined) return sha256 != null;
  return (
    typeof revision.version === "string" &&
    revision.version.trim().length > 0 &&
    typeof revision.sha512 === "string" &&
    /^[0-9a-f]{128}$/.test(revision.sha512)
  );
}

// The predecessor is historical. Bind its exact files and entry without authorizing
// execution of either service. The caller checks the published extension separately.
function validPlan(plan: HostPlan) {
  const { caller, spec } = unpack(plan);
  assertServiceSpec({ ...spec, name: plan.service });
  return (
    plan.service === LOCAL_SERVICE &&
    caller.extension === "local-agents" &&
    validCaller(plan.caller) &&
    Array.isArray(caller.hostServices) &&
    caller.hostServices.includes("agents") &&
    spec.name === "agents" &&
    spec.host === true &&
    spec.runtime === "node" &&
    spec.env === undefined &&
    spec.entry.length <= 512 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(spec.entry) &&
    Object.entries(spec.files).every(
      ([path, bytes]) => Buffer.from(bytes).toString("base64") === plan.spec.files[path],
    )
  );
}

// Match both host-intents writers. A seal caused by exhausting reservations alone
// cannot stand in for a replacement, even when it names the same service.
function superseded(row: Row) {
  const { original, successor } = row;
  if (
    !validPlan(original) ||
    !validPlan(successor) ||
    original.digest !== row.digest ||
    successor.digest !== row.nextDigest ||
    successor.machineId !== row.machineId ||
    successor.epoch !== row.epoch ||
    successor.ceilingRevision !== row.ceilingRevision
  )
    return false;
  if (successor.revisions !== undefined) {
    return (
      row.digest !== row.nextDigest &&
      Array.isArray(successor.revisions) &&
      successor.revisions.length === 2 &&
      successor.revisions[0] === row.hostRevision &&
      successor.revisions[1] === row.serviceRevision - 1
    );
  }
  return (
    original.digest !== successor.digest ||
    original.caller.sha256 !== successor.caller.sha256 ||
    original.caller.revision?.sha512 !== successor.caller.revision?.sha512 ||
    original.spec.entry !== successor.spec.entry ||
    JSON.stringify(original.spec.args) !== JSON.stringify(successor.spec.args)
  );
}

function project(row: Row): RestartEnrollmentEvidence | undefined {
  const {
    machineId,
    epoch,
    pin,
    bootId,
    placementId,
    generation,
    digest,
    sealDigest,
    ceilingRevision,
    nextDigest,
  } = row;
  try {
    parseServicePlacement({ placementId, generation }, { host: true });
    const ceiling = parseMachineConsent(row.consent);
    if (
      !ceiling.hostServices ||
      ceiling.epoch !== epoch ||
      ceiling.revision !== ceilingRevision ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(bootId) ||
      !superseded(row)
    )
      return;
    return {
      machineId,
      epoch,
      pin,
      bootId,
      placementId,
      generation,
      digest,
      sealDigest,
      ceilingRevision,
      nextDigest,
      entry: row.original.spec.entry,
    };
  } catch {
    // Incomplete plans or consent reports are ineligible. Never expose the stored bundle.
    return;
  }
}

/** Called under owner, device, authority and enrollment locks. Check a single
 * database snapshot on every transition, without taking locks after the cursor. */
export async function readRestartEnrollment(
  db: KernelSchemaDb,
  owner: DeviceOwner,
): Promise<RestartEnrollmentEvidence | undefined> {
  const { orgId, deviceId, accountId } = owner;
  const { rows } = await sql<Row>`
    SELECT m.id AS "machineId",p.epoch,m.debt_commitment AS pin,m.boot_id AS "bootId",
      p.placement_id AS "placementId",p.generation,p.digest,m.consent,
      m.consent_revision AS "ceilingRevision",s.files_digest AS "nextDigest",
      p.spec AS original,p.next_spec AS successor,
      g.revision AS "hostRevision",s.revision AS "serviceRevision",
      encode(sha256(convert_to(jsonb_build_array('local-restart-seal-v1',p.placement_id,
        p.generation,p.digest,p.status,p.reservations,p.spec,p.next_spec,
        extract(epoch FROM p.install_dispatched_at),extract(epoch FROM h.started_at),
        g.id,g.revision,s.id,s.revision)::text,'UTF8')),'hex') AS "sealDigest"
    FROM capybara.devices d
    JOIN capybara.accounts a ON a.id=d.owner_account_id AND a.status='active'
    JOIN capybara.memberships member ON member.org_id=d.org_id AND member.account_id=a.id
    JOIN capybara.device_machines m ON m.org_id=d.org_id AND m.device_id=d.id AND m.account_id=a.id
      AND m.os='darwin' AND m.revoked_at IS NULL AND m.pending_ceiling_reductions='[]'::jsonb
      AND NOT m.debt_key_unavailable AND m.debt_commitment COLLATE "C" ~ '^[0-9a-f]{64}$'
      AND m.program_run_id IS NOT NULL AND m.boot_id IS NOT NULL
    JOIN capybara.device_service_placements p ON p.org_id=d.org_id AND p.device_id=d.id
      AND p.account_id=a.id AND p.machine_id=m.id AND p.extension='local-agents' AND p.service='agents'
      AND p.status='sealed' AND p.rotation_from IS NULL AND p.next_spec IS NOT NULL
      AND p.reservations=${LOCAL_AGENT_PLACEMENT_TREE_LIMIT} AND isfinite(p.install_dispatched_at)
    JOIN capybara.device_host_services h ON h.org_id=p.org_id AND h.device_id=p.device_id
      AND h.extension=p.extension AND h.service=p.service AND h.placement_id=p.placement_id
      AND h.digest=p.digest AND h.stop_owed_at IS NULL
    JOIN capybara.device_owner_consents g ON g.org_id=p.org_id AND g.device_id=p.device_id
      AND g.account_id=p.account_id AND g.machine_id=m.id AND g.epoch=p.epoch
      AND g.kind='hostServices' AND g.revoked_at IS NULL
    JOIN capybara.device_owner_consents s ON s.org_id=p.org_id AND s.device_id=p.device_id
      AND s.account_id=p.account_id AND s.machine_id=m.id AND s.epoch=p.epoch
      AND s.kind='service' AND s.service=${LOCAL_SERVICE} AND s.revoked_at IS NULL
      AND s.files_digest=p.next_spec->>'digest'
      AND s.decision @> jsonb_build_object('allow',true,'accountId',p.account_id,'machineId',m.id,
        'epoch',p.epoch,'service',s.service,'digest',s.files_digest)
    WHERE d.org_id=${orgId} AND d.id=${deviceId} AND d.owner_account_id=${accountId}
      AND d.owner_kind='personal' AND d.provider='device-local' AND d.mode IS NULL
      AND d.deleted_at IS NULL AND d.logged_out_at IS NULL AND d.files_destroyed_at IS NULL
      AND d.engine_unauthorized_at IS NULL
      AND NOT EXISTS (SELECT FROM capybara.device_machines other
        WHERE other.org_id=d.org_id AND other.device_id=d.id
          AND (other.legacy_settlement_fence IS NOT NULL OR (other.id<>m.id AND other.revoked_at IS NULL)))
      AND NOT EXISTS (SELECT FROM capybara.device_enrollment_debts debt
        WHERE debt.org_id=d.org_id AND debt.device_id=d.id)
      AND NOT EXISTS (SELECT FROM capybara.device_relogin r WHERE r.org_id=d.org_id
        AND r.outcome='pending' AND (r.device_id=d.id OR r.predecessor_id=m.id))
      AND NOT EXISTS (SELECT FROM capybara.device_withdrawals w WHERE w.org_id=d.org_id
        AND w.state<>'complete' AND (w.scope='org' OR w.provider=d.provider))
    LIMIT 2
  `.execute(db);
  if (rows.length === 1 && rows[0]) return project(rows[0]);
}
