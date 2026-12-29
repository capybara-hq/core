import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { LOCAL_SERVICE } from "../host-decisions.js";

type RestartTarget = {
  orgId: string;
  deviceId: string;
  accountId: string;
  machineId: string;
  epoch: string;
  placementId: string;
  digest: string;
  nextDigest: string;
};
export interface RestartWorkEvidence {
  ordinal: number;
  treeId: string;
  instanceId: string;
  bindingId: string;
  bindingRevision: number;
  conversationId: string;
  startId: string;
  dispatchedAt: string;
  decisionDigest: string;
  launchDigest: string;
  modeId: string;
  modeRevision: number;
  hostConsentId: string;
  hostConsentRevision: number;
  serviceConsentId: string;
  serviceConsentRevision: number;
}

// reserveTree binds exactly three authorities for an owner's launch. A
// replacement consent is distinct from the admission which ran the old tree.
const exactAdmission = sql`
  host.kind='hostServices' AND host.revoked_at IS NULL
  AND svc.kind='service' AND svc.service=l.service AND svc.files_digest=l.digest
  AND host.id<>'' AND mode.id<>'' AND svc.id<>''
  AND mode.revoked_at IS NULL AND mode.decision->>'initiator'='person'
  AND mode.agent=c.external->>'targetKey'
  AND mode.root=coalesce(c.project_path,'~/.capybara/workspace/' || c.device_id)
  AND b.required_scope=jsonb_build_object('agent',mode.agent,'mode',mode.mode,'root',mode.root,
      'initiator','person','extension','local-agents','service','agents')
  AND (SELECT count(*)=3 AND bool_and(
        d.required_scope=b.required_scope AND (
         (d.authority_kind='person-mode' AND d.authority_id=mode.id AND d.revision=mode.revision)
         OR (d.authority_kind='service-consent' AND (
             (d.authority_id=host.id AND d.revision=host.revision)
             OR (d.authority_id=svc.id AND d.revision=svc.revision)))))
    FROM capybara.device_work_dependencies d
    WHERE d.org_id=b.org_id AND d.binding_id=b.id)`;

// A recovered send can reserve a fresh tree under the previous message ID.
// Only accept the exact retry fields written by reclaimMessageDecision.
const exactClaim = sql`
  m.id<>'' AND m.turn_id<>'' AND m.request_id IS NULL
  AND isfinite(m.dispatched_at) AND isfinite(m.closed_at) AND m.closed_at>=m.dispatched_at
  AND m.decision='{"outcome":"accepted","launch":true}'::jsonb
  AND CASE WHEN jsonb_typeof(m.scope)='object' THEN
      (m.scope - 'retryReason' - 'treeGoneRetried' - 'previousTreeId') =
      (b.required_scope - 'extension' - 'service') ELSE false END
  AND (m.scope=b.required_scope - 'extension' - 'service' OR (
      m.scope->>'retryReason' IN ('tree_gone','placement_sealed','reconciliation_pending','unsent')
      AND jsonb_typeof(m.scope->'treeGoneRetried')='boolean'
      AND jsonb_typeof(m.scope->'previousTreeId')='string'
      AND m.scope->>'previousTreeId' ~ '^[A-Za-z0-9_-]{1,128}$'
      AND m.scope->>'previousTreeId'<>b.tree_id))`;

// No message text, local path, or permission payload leaves the query. Include
// the original source IDs and timestamp precision in the equality witnesses.
const projection = sql`
  b.tree_id AS "treeId",b.instance_id AS "instanceId",b.id AS "bindingId",
  b.revision AS "bindingRevision", b.conversation_id AS "conversationId", m.id AS "startId",
  to_char(m.dispatched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "dispatchedAt",
  encode(sha256(convert_to(jsonb_build_array('restart-decision-v1',m.id,m.turn_id,m.scope,m.decision,
    m.org_id,m.account_id,m.device_id,m.conversation_id,m.placement_id,m.tree_id,
    extract(epoch FROM m.dispatched_at),extract(epoch FROM m.closed_at))::text,'UTF8')),'hex') AS "decisionDigest",
  encode(sha256(convert_to(jsonb_build_array('restart-launch-v1',l,b.stop_reason,b.revision,
    s.obligation_id,extract(epoch FROM s.stop_owed_at))::text,'UTF8')),'hex') AS "launchDigest",
  l.mode_id AS "modeId",l.mode_revision AS "modeRevision",
  l.host_consent_id AS "hostConsentId",l.host_consent_revision AS "hostConsentRevision",
  l.service_consent_id AS "serviceConsentId",l.service_consent_revision AS "serviceConsentRevision"`;

const linkedEvidence = sql`
  FROM bindings b
  JOIN launches l ON l.org_id=b.org_id AND l.binding_id=b.id AND l.instance_id=b.instance_id
    AND l.conversation_id=b.conversation_id AND l.account_id=b.account_id
    AND l.device_id=b.device_id AND l.machine_id=b.machine_id AND l.epoch=b.epoch
    AND l.service=b.service AND l.placement_id=b.placement_id AND l.tree_id=b.tree_id
  JOIN stops s ON s.org_id=b.org_id AND s.device_id=b.device_id AND s.machine_id=b.machine_id
    AND s.epoch=b.epoch AND s.source_kind='binding' AND s.source_id=b.id AND s.target_kind='tree'
    AND s.target_id='['||to_json(b.placement_id)::text||','||to_json(b.tree_id)::text||']'
  JOIN claims m ON m.org_id=b.org_id AND m.device_id=b.device_id AND m.account_id=b.account_id
    AND m.conversation_id=b.conversation_id AND m.placement_id=b.placement_id AND m.tree_id=b.tree_id
  JOIN capybara.device_instances i ON i.org_id=b.org_id AND i.device_id=b.device_id
    AND i.provider='device-local' AND i.handle->>'id'=b.instance_id AND i.abandoned_at IS NULL
  JOIN capybara.conversations c ON c.org_id=b.org_id AND c.id=b.conversation_id
    AND c.account_id=b.account_id AND c.device_id=b.device_id AND c.kind='external'
    AND c.external->>'extension'='local-agents' AND c.deleted_at IS NULL AND c.archived_at IS NULL
  JOIN capybara.device_person_modes mode ON mode.org_id=b.org_id AND mode.account_id=b.account_id
    AND mode.device_id=b.device_id AND mode.conversation_id=b.conversation_id
    AND mode.id=l.mode_id AND mode.revision=l.mode_revision
  JOIN capybara.device_owner_consents host ON host.org_id=b.org_id AND host.account_id=b.account_id
    AND host.device_id=b.device_id AND host.machine_id=b.machine_id AND host.epoch=b.epoch
    AND host.id=l.host_consent_id AND host.revision=l.host_consent_revision
  JOIN capybara.device_owner_consents svc ON svc.org_id=b.org_id AND svc.account_id=b.account_id
    AND svc.device_id=b.device_id AND svc.machine_id=b.machine_id AND svc.epoch=b.epoch
    AND svc.id=l.service_consent_id AND svc.revision=l.service_consent_revision`;

// The caller holds the device and authority locks and the provisioned cursor.
// Read all sources at one PostgreSQL snapshot. A missing or extra member of
// any source fails the whole projection, even if another tree has two claims.
export async function readRestartWork(
  db: KernelSchemaDb,
  target: RestartTarget,
): Promise<RestartWorkEvidence[] | undefined> {
  const { orgId, deviceId, accountId, machineId, epoch, placementId, digest, nextDigest } = target;
  const limit = LOCAL_AGENT_PLACEMENT_TREE_LIMIT + 1;
  const { rows } = await sql<Omit<RestartWorkEvidence, "ordinal">>`
  WITH bindings AS (
    SELECT * FROM capybara.device_work_bindings WHERE org_id=${orgId} AND device_id=${deviceId}
      AND status<>'stopped' LIMIT ${limit}
  ), stops AS (
    SELECT * FROM capybara.device_provider_stop_evidence WHERE org_id=${orgId} AND device_id=${deviceId}
      AND settled_at IS NULL AND retired_at IS NULL LIMIT ${limit}
  ), launches AS (
    SELECT * FROM capybara.device_local_launches WHERE org_id=${orgId} AND device_id=${deviceId}
      AND placement_id=${placementId} AND NOT stop_acknowledged LIMIT ${limit}
  ), claims AS (
    SELECT msg.* FROM capybara.device_host_decisions msg
    WHERE msg.org_id=${orgId} AND msg.device_id=${deviceId} AND msg.placement_id=${placementId}
      AND msg.kind='message'
      -- Only an ordinary accepted follow-up on an existing tree or a
      -- conclusively settled prior tree can be omitted from the launch set.
      AND (msg.decision IS DISTINCT FROM '{"outcome":"accepted"}'::jsonb
        OR msg.dispatched_at IS NULL OR NOT EXISTS (SELECT FROM bindings active
           WHERE active.tree_id=msg.tree_id AND active.conversation_id=msg.conversation_id
             AND active.placement_id=msg.placement_id AND active.account_id=msg.account_id))
      AND NOT EXISTS (SELECT FROM capybara.device_provider_stop_evidence prior
        WHERE prior.org_id=msg.org_id AND prior.device_id=msg.device_id AND prior.source_kind='binding'
          AND prior.target_kind='tree' AND prior.settled_at IS NOT NULL
          AND prior.machine_id=${machineId} AND prior.epoch=${epoch}
          AND prior.target_id='['||to_json(msg.placement_id)::text||','||to_json(msg.tree_id)::text||']')
    LIMIT ${limit}
  ), matched AS (
    SELECT ${projection} ${linkedEvidence}
    WHERE b.account_id=${accountId} AND b.machine_id=${machineId} AND b.epoch=${epoch}
      AND b.status='stopping' AND b.task_id IS NULL AND b.service=${LOCAL_SERVICE}
      AND b.placement_id=${placementId} AND b.tree_id ~ '^[A-Za-z0-9_-]{1,128}$'
      AND b.id<>'' AND b.conversation_id<>''
      AND l.outcome='accepted' AND NOT l.death_reported AND l.resume IS NULL AND l.digest=${digest}
      AND ${exactAdmission} AND ${exactClaim}
      AND ${
        nextDigest === digest
          ? sql`svc.revoked_at IS NULL AND b.stop_reason='digest_changed'`
          : sql`svc.revoked_at IS NOT NULL AND svc.revoked_reason='replaced'
        AND b.stop_reason IN ('consent_superseded','digest_changed')
        AND EXISTS (SELECT FROM capybara.device_owner_consents n
          WHERE n.org_id=svc.org_id AND n.account_id=svc.account_id AND n.device_id=svc.device_id
            AND n.machine_id=svc.machine_id AND n.epoch=svc.epoch AND n.service=svc.service
            AND n.kind='service' AND n.files_digest=${nextDigest} AND n.revoked_at IS NULL
            AND n.revision>svc.revision)`
      }
    LIMIT ${limit}
  )
  SELECT * FROM matched
  WHERE (SELECT count(*) FROM matched)=ALL(ARRAY[
    (SELECT count(*) FROM bindings),(SELECT count(*) FROM launches),
    (SELECT count(*) FROM claims),(SELECT count(*) FROM stops)])
    AND NOT EXISTS (SELECT FROM capybara.sandbox_operation_intents j
      WHERE j.org_id=${orgId} AND j.device_id=${deviceId} AND j.state<>'completed'
      AND (j.state<>'revoked' OR NOT j.revoke_acknowledged))
    AND NOT EXISTS (SELECT FROM capybara.device_host_decisions r
      WHERE r.org_id=${orgId} AND r.device_id=${deviceId} AND r.placement_id=${placementId}
        AND (r.closed_at IS NULL OR r.decision->>'treeEnded'='true' AND EXISTS
          (SELECT FROM bindings b WHERE b.tree_id=r.tree_id)))
  ORDER BY "treeId" COLLATE "C"`.execute(db);
  if (!rows.length || rows.length >= limit) return;
  for (const key of ["treeId", "bindingId", "conversationId", "startId"] as const) {
    if (new Set(rows.map((row) => row[key])).size !== rows.length) return;
  }
  return rows.map((row, i) => ({ ...row, ordinal: i + 1 }));
}
