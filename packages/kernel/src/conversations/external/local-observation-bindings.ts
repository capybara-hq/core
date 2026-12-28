import { type RawBuilder, sql } from "kysely";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentCeiling } from "./external-actions.js";
import { currentLaunchAuthority, launchContext } from "./local-processes.js";

export type ObservationService = {
  orgId: string;
  accountId: string;
  deviceId: string;
  machineId: string;
  epoch: string;
  instanceId: string;
  placementId: string;
  digest: string;
};
export type ObservationBinding = {
  treeId: string;
  bindingId: string;
  revision: number;
  conversationId: string;
};

const maxBindings = 512;
function checkLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > maxBindings)
    throw new RangeError("Expected 1 to 512 observation bindings");
}

const scope = sql`AND b.required_scope=jsonb_build_object(
  'extension','local-agents','service','agents','initiator','person',
  'agent',mode.agent,'mode',mode.mode,'root',mode.root)`;

// reserveTree records the service, host and person grant under the same scope.
// A compatible but different authority cannot inherit any of those dependencies.
const exactDependencies = sql`(SELECT count(*)=3 AND bool_and(
    d.required_scope=b.required_scope AND (
      (d.authority_kind='person-mode' AND d.authority_id=l.mode_id AND d.revision=l.mode_revision)
      OR (d.authority_kind='service-consent' AND (
        (d.authority_id=l.host_consent_id AND d.revision=l.host_consent_revision)
        OR (d.authority_id=l.service_consent_id AND d.revision=l.service_consent_revision)
      ))
    ))
  FROM capybara.device_work_dependencies d
  WHERE d.org_id=b.org_id AND d.binding_id=b.id)`;

// Shared by challenge selection and the viewer's page read. Both bind the
// service identity and launch digest outside this exact admission predicate.
export const currentObservationBinding = sql<boolean>`b.service=${LOCAL_SERVICE} AND b.status='running' AND b.stop_reason IS NULL
  AND l.org_id=b.org_id AND l.conversation_id=b.conversation_id
  AND l.binding_id=b.id AND l.tree_id=b.tree_id
  AND l.account_id=b.account_id AND l.device_id=b.device_id
  AND l.machine_id=b.machine_id AND l.epoch=b.epoch AND l.instance_id=b.instance_id
  AND l.service=b.service AND l.placement_id=b.placement_id
  AND l.outcome='accepted' AND NOT l.death_reported AND NOT l.stop_acknowledged
  AND c.external_delivered_seq>0 AND authority.active_instance
  AND ${currentLaunchAuthority(scope)} AND ${exactDependencies}
  AND NOT EXISTS (SELECT 1 FROM capybara.device_provider_stop_evidence debt
    WHERE debt.org_id=b.org_id AND debt.source_kind='binding' AND debt.source_id=b.id
      AND debt.target_kind='tree')`;

type Candidate = ObservationBinding & {
  has_more: boolean;
  epoch: string | null;
  consent: unknown;
  consent_revision: number | null;
};

// A page full of withdrawn rows still advances the server's cursor.
// A stop obligation is terminal even after its acknowledgement or retirement.
// Each lateral lookup uses the same PostgreSQL snapshot.
async function readBindings(db: KernelDb, s: ObservationService, candidates: RawBuilder<unknown>) {
  const { rows } = await sql<Candidate>`
    SELECT b.tree_id AS "treeId", b.id AS "bindingId", b.revision,
      b.conversation_id AS "conversationId", b.has_more, eligible.*
    FROM (${candidates}) b
    LEFT JOIN LATERAL (
      SELECT authority.epoch,authority.consent,authority.consent_revision
      FROM capybara.device_local_launches l
      ${launchContext}
      WHERE b.org_id=${s.orgId} AND b.account_id=${s.accountId}
        AND b.device_id=${s.deviceId} AND b.machine_id=${s.machineId} AND b.epoch=${s.epoch}
        AND b.instance_id=${s.instanceId} AND b.placement_id=${s.placementId}
        AND l.digest=${s.digest} AND ${currentObservationBinding}
      OFFSET 0
    ) eligible ON true
    ORDER BY b.tree_id
  `.execute(db.db);
  const bindings: ObservationBinding[] = [];
  for (const row of rows) {
    if (row.epoch === null || !currentCeiling(row)) continue;
    const { treeId, bindingId, revision, conversationId } = row;
    bindings.push({ treeId, bindingId, revision, conversationId });
  }
  return { bindings, rows };
}

/** Server only. The caller wraps on exhaustion, never on an empty eligible subset. */
export async function selectObservationBindings(
  db: KernelDb,
  service: ObservationService,
  limit: number,
  after?: string,
) {
  checkLimit(limit);
  // reserveTree caps the placement at 4096 reservations. Skip stopped history
  // before slicing. Look ahead by one running row without checking its grants
  // or issuing an empty challenge after an exactly full final page.
  const { bindings, rows } = await readBindings(
    db,
    service,
    sql`
    SELECT page.*,lead(tree_id) OVER (ORDER BY tree_id) IS NOT NULL AS has_more
    FROM (
      SELECT * FROM capybara.device_work_bindings
      WHERE org_id=${service.orgId} AND device_id=${service.deviceId}
        AND instance_id=${service.instanceId} AND placement_id=${service.placementId}
        AND tree_id>${after ?? ""} AND status='running' AND stop_reason IS NULL
        AND account_id=${service.accountId} AND machine_id=${service.machineId}
        AND epoch=${service.epoch} AND service=${LOCAL_SERVICE}
      ORDER BY tree_id LIMIT ${limit + 1}
    ) page
    ORDER BY tree_id LIMIT ${limit}`,
  );
  const last = rows.at(-1);
  return last?.has_more ? { bindings, next: last.treeId } : { bindings };
}

/** Resolve only identities captured before issuing the challenge. */
export async function revalidateObservationBindings(
  db: KernelDb,
  service: ObservationService,
  bindings: readonly ObservationBinding[],
) {
  if (!bindings.length) return [];
  checkLimit(bindings.length);
  const { bindings: valid } = await readBindings(
    db,
    service,
    sql`
    SELECT binding.*,false AS has_more FROM unnest(
      ${bindings.map((b) => b.bindingId)}::text[],${bindings.map((b) => b.treeId)}::text[],
      ${bindings.map((b) => b.conversationId)}::text[],${bindings.map((b) => b.revision)}::integer[]
    ) snapshot(id,tree_id,conversation_id,revision)
    CROSS JOIN LATERAL (
      SELECT * FROM capybara.device_work_bindings w
      WHERE w.org_id=${service.orgId} AND w.id=snapshot.id
      OFFSET 0
    ) binding
    WHERE binding.tree_id=snapshot.tree_id AND binding.conversation_id=snapshot.conversation_id
      AND binding.revision=snapshot.revision`,
  );
  return valid;
}
