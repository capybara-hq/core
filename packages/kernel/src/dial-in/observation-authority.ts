import { type RawBuilder, sql } from "kysely";
import { currentCeiling, enrolled } from "../conversations/external/external-actions.js";
import type { ObservationService } from "../conversations/external/local-observation-bindings.js";
import {
  approvedDialInProvider,
  approvedHostService,
  approvedLocalSessionPlacement,
} from "../extensions/approved-host-service.js";
import { extensionIntent } from "../extensions/enabled.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import type { MachineIdentity } from "./machines.js";

export type Placement = ObservationService & {
  consent: unknown;
  consent_revision: number;
  package_sha: string | null;
  config_version: string | null;
  config_digest: string | null;
};

export function observationPlacements(
  db: KernelDb,
  orgId: string,
  accountId: string,
  target: RawBuilder<unknown>,
  purpose: "passive" | "local-read" = "passive",
) {
  // Share the exact enrollment join used by the binding reader. Extract the caller
  // once because the same placement document also holds the service bundle.
  return sql<Placement>`
    SELECT p.org_id AS "orgId",p.device_id AS "deviceId",p.account_id AS "accountId",
      p.machine_id AS "machineId",p.placement_id AS "placementId",p.digest,p.epoch,
      i.handle->>'id' AS "instanceId",m.consent,m.consent_revision,
      plan.caller->>'sha256' AS package_sha,
      plan.caller #>> '{revision,version}' AS config_version,
      plan.caller #>> '{revision,sha512}' AS config_digest
      ${purpose === "local-read" ? sql`,plan.caller->'localReadGrant' AS local_read_grant` : sql``}
    FROM capybara.device_service_placements p
    JOIN capybara.memberships member ON member.org_id=p.org_id AND member.account_id=p.account_id
    JOIN capybara.accounts owner_account ON owner_account.id=p.account_id AND owner_account.status='active'
    JOIN capybara.device_host_services h ON h.org_id=p.org_id AND h.device_id=p.device_id
      AND h.extension=p.extension AND h.service=p.service AND h.placement_id=p.placement_id
      AND h.digest=p.digest AND h.stop_owed_at IS NULL
    CROSS JOIN LATERAL (SELECT p.org_id,p.device_id,p.account_id) c
    CROSS JOIN LATERAL (SELECT p.spec->'caller' AS caller OFFSET 0) plan
    ${enrolled}
    JOIN capybara.device_instances i ON i.org_id=p.org_id AND i.device_id=p.device_id
      AND i.provider=dev.provider AND i.status='running' AND i.abandoned_at IS NULL
      AND i.handle->>'id'=p.device_id
    WHERE p.org_id=${orgId} AND p.account_id=${accountId} AND (${target})
      AND p.extension='local-agents' AND p.service='agents' AND p.status IN ('ready','sealed')
      AND plan.caller->>'extension'=p.extension AND dev.provider='device-local'
      AND ${extensionIntent(db.db, orgId, "local-agents")}
      AND ${extensionIntent(db.db, orgId, "device-local")}
      AND ${approvedDialInProvider(db.db, orgId, "device-local")}
      AND NOT EXISTS (SELECT 1 FROM capybara.device_withdrawals w
        WHERE w.org_id=p.org_id AND w.state<>'complete' AND (w.scope='org' OR w.provider=dev.provider))
  `;
}

function validRegistration({
  placementId,
  digest,
}: Pick<ObservationService, "placementId" | "digest">) {
  if (
    typeof placementId !== "string" ||
    typeof digest !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(placementId) ||
    !/^sha256:[0-9a-f]{64}$/.test(digest)
  )
    return false;
  return true;
}

function registeredPlacement(
  db: KernelDb,
  identity: MachineIdentity,
  registration: Pick<ObservationService, "placementId" | "digest">,
  purpose: "passive" | "local-read",
) {
  const { orgId, deviceId, accountId, machineId } = identity;
  const { placementId, digest } = registration;
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) return;
  if (!validRegistration(registration)) return;
  const registered = sql`p.device_id=${deviceId} AND p.machine_id=${machineId}
    AND p.placement_id=${placementId} AND p.digest=${digest}`;
  if (purpose === "passive") return observationPlacements(db, orgId, accountId, registered);
  // Check the original JSON types before the shared query's text extraction.
  return observationPlacements(
    db,
    orgId,
    accountId,
    sql`
    ${registered} AND p.status='ready' AND p.rotation_from IS NULL AND p.next_spec IS NULL
    AND p.spec->'digest'=to_jsonb(p.digest) AND p.spec->>'service'='local-agents.agents'
    AND (plan.caller->>'sha256' IS NULL OR (
      jsonb_typeof(plan.caller->'sha256')='string' AND plan.caller->>'sha256' ~ '^[0-9a-f]{64}$'))
    AND (
      (plan.caller->>'sha256' IS NOT NULL AND NOT (plan.caller ? 'revision'))
      OR (plan.caller #>> '{revision,version}' IS NOT NULL
        AND plan.caller #>> '{revision,sha512}' IS NOT NULL
        AND plan.caller->'revision'=jsonb_build_object(
          'version',plan.caller #>> '{revision,version}',
          'sha512',plan.caller #>> '{revision,sha512}'))
    )`,
    purpose,
  );
}

/** Placement evidence only. The caller must still verify the serving target and socket lease. */
export async function readLocalSessionPlacement(
  db: KernelDb,
  identity: MachineIdentity,
  registration: Pick<ObservationService, "placementId" | "digest">,
) {
  const placement = registeredPlacement(db, identity, registration, "local-read");
  if (!placement) return;
  const current = await approvedLocalSessionPlacement(db.db, identity.orgId, placement);
  if (!current) return;
  const service = observationService(current.placement);
  if (service)
    return { service, ceilingRevision: current.placement.consent_revision, grant: current.grant };
}

/** Only after a negotiated hello, under the authenticated machine's org scope.
 * Registration names a candidate, never an owner, enrollment or instance. This
 * snapshot cannot replace the gateway's live socket and lease checks. */
export async function readObservationService(
  db: KernelDb,
  identity: MachineIdentity,
  registration: Pick<ObservationService, "placementId" | "digest">,
): Promise<ObservationService | undefined> {
  const placement = registeredPlacement(db, identity, registration, "passive");
  if (!placement) return;
  const row = await approvedHostService(db.db, identity.orgId, "local-agents", "agents", placement);
  return row && observationService(row);
}

export function observationService(row: Placement): ObservationService | undefined {
  if (!row.epoch || !validRegistration(row) || !currentCeiling(row)) return;
  return {
    orgId: row.orgId,
    deviceId: row.deviceId,
    accountId: row.accountId,
    machineId: row.machineId,
    placementId: row.placementId,
    digest: row.digest,
    epoch: row.epoch,
    instanceId: row.instanceId,
  };
}

/** A fresh snapshot must match the entire previously resolved service. */
export async function revalidateObservationService(db: KernelDb, prior: ObservationService) {
  const current = await readObservationService(db, prior, prior);
  if (!current || current.epoch !== prior.epoch || current.instanceId !== prior.instanceId) return;
  return current;
}
