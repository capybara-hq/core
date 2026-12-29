import { type RawBuilder, sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import {
  approvedLocalStartPlans,
  approvedPersonalProvider,
} from "../../extensions/approved-host-service.js";
import { extensionIntent } from "../../extensions/enabled.js";
import { currentCeiling, personalEnrollment } from "./external-actions.js";
import { EXTERNAL_CALL_JOBS, EXTERNAL_CALLS_QUEUE } from "./external-calls.js";

import { pageClock } from "./page-clock.js";

type Review = {
  group_key: string;
  display_id: string | null;
  epoch: string;
  consent: unknown;
  consent_revision: number;
  package_sha: string | null;
  config_version: string | null;
  config_digest: string | null;
  remaining: number;
};

// Start scopes are immutable kernel plans. A review can precede any placement,
// or replace a different digest. Check the revisions captured by requestStartConsent
// (including prior revocations), never borrow an existing placement's authority.
const currentRevisions = sql`(
  SELECT p.revisions=jsonb_build_array(
    coalesce(max(o.revision) FILTER (WHERE o.kind='hostServices'),0),
    coalesce(max(o.revision) FILTER (WHERE o.kind='service'),0))
    AND count(*) FILTER (WHERE o.revoked_at>=r.created_at)=0
  FROM capybara.device_owner_consents o
  WHERE o.org_id=c.org_id AND o.device_id=c.device_id AND o.account_id=c.account_id
    AND o.machine_id=m.id AND o.epoch=p.epoch
    AND (o.kind='hostServices' OR (o.kind='service' AND o.service=${LOCAL_SERVICE}))
)`;

// Count conflicting decisions before filtering by owner, expiry or outcome.
// Even a closed message claim rules out a first start waiting on consent.
const unclaimed = sql`
  NOT EXISTS (SELECT 1 FROM capybara.device_host_decisions other
    WHERE other.org_id=c.org_id AND other.conversation_id=c.id AND other.id<>r.id
      AND other.kind IN ('start','message'))
  AND NOT EXISTS (SELECT 1 FROM capybara.conversation_events e
    WHERE e.org_id=c.org_id AND e.conversation_id=c.id AND e.seq<>1
      AND (e.type='external_turn' OR
        (e.type='external_user_message' AND e.payload->>'deliverySeq'='1')))
  AND NOT EXISTS (SELECT 1 FROM capybara.local_stop_intents s
    WHERE s.org_id=c.org_id AND s.conversation_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM capybara.outbox o WHERE o.org_id=c.org_id
    AND o.queue=${EXTERNAL_CALLS_QUEUE} AND o.job_name=${EXTERNAL_CALL_JOBS.stop}
    AND o.data->>'conversationId'=c.id)`;

/** One snapshot for the detail or the entire interactive page. Fold unloaded
 * rows by location before returning only the earliest expiry per authority. */
export async function localStartReviews(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  candidates: RawBuilder<unknown>,
) {
  const elapsed = pageClock();
  const provider = sql<string>`dev.provider`;
  const plans = sql<Review>`
    SELECT page.group_key,page.display_id,p.epoch,m.consent,m.consent_revision,
      p.caller->>'sha256' AS package_sha,p.caller#>>'{revision,version}' AS config_version,
      p.caller#>>'{revision,sha512}' AS config_digest,p.caller->'localReadGrant' AS local_read_grant,
      floor(extract(epoch FROM min(r.expires_at)-statement_timestamp())*1000) AS remaining
    FROM capybara.device_host_decisions r
    JOIN (${candidates}) page ON page.id=r.conversation_id
    JOIN capybara.conversations c ON c.id=r.conversation_id AND c.org_id=r.org_id
      AND c.account_id=r.account_id AND c.device_id=r.device_id AND c.kind='external'
      AND c.external->>'extension'='local-agents' AND c.source='web'
      AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.external_delivered_seq=0
      AND c.external_state='idle'
    JOIN capybara.memberships member ON member.org_id=c.org_id AND member.account_id=c.account_id
    JOIN capybara.accounts owner_account ON owner_account.id=c.account_id AND owner_account.status='active'
    JOIN capybara.conversation_events input ON input.org_id=c.org_id AND input.conversation_id=c.id
      AND input.seq=1 AND input.type='external_user_message' AND input.payload->'deliverySeq'='1'::jsonb
      AND input.payload->'messageId'=to_jsonb(r.turn_id)
    JOIN capybara.device_person_modes mode ON mode.org_id=c.org_id AND mode.conversation_id=c.id
      AND mode.account_id=c.account_id AND mode.device_id=c.device_id AND mode.revoked_at IS NULL
      AND input.payload->'localAuthority'=jsonb_build_object('modeId',mode.id)
      AND mode.revision=1 AND mode.decision->>'initiator'='person'
      AND mode.agent=c.external->>'targetKey' AND mode.agent=c.external#>>'{launch,agent}'
      AND mode.mode=c.external#>>'{launch,mode}' AND mode.mode=c.external#>>'{options,mode}'
      AND mode.root=coalesce(c.project_path,'~/.capybara/workspace/' || c.device_id)
    CROSS JOIN LATERAL (
      SELECT r.scope->'caller' AS caller,r.scope->>'epoch' AS epoch,
        r.scope->'revisions' AS revisions,r.scope->'ceilingRevision' AS ceiling_revision,
        r.scope->>'machineId' AS machine,r.scope->>'service' AS service,
        r.scope#>>'{spec,name}' AS name,r.scope->>'digest' AS digest OFFSET 0
    ) p
    ${personalEnrollment} AND m.id::text=p.machine
    WHERE r.org_id=${orgId} AND r.account_id=${accountId} AND r.kind='start'
      AND r.closed_at IS NULL AND r.decision IS NULL AND r.dispatched_at IS NULL
      AND r.expires_at>clock_timestamp() AND r.expires_at<=clock_timestamp()+interval '10 minutes'
      AND p.service=${LOCAL_SERVICE} AND p.name='agents' AND p.caller->>'extension'='local-agents'
      AND p.caller->'hostServices' @> '["agents"]'::jsonb AND p.caller->'services' @> '["agents"]'::jsonb
      AND p.digest ~ '^sha256:[0-9a-f]{64}$' AND p.epoch IS NOT NULL
      AND (p.caller->>'sha256' IS NULL OR (
        jsonb_typeof(p.caller->'sha256')='string' AND p.caller->>'sha256' ~ '^[0-9a-f]{64}$'))
      AND ((p.caller->>'sha256' IS NOT NULL AND NOT (p.caller ? 'revision'))
        OR (p.caller#>>'{revision,version}' IS NOT NULL AND p.caller#>>'{revision,sha512}' IS NOT NULL
          AND p.caller->'revision'=jsonb_build_object(
            'version',p.caller#>>'{revision,version}','sha512',p.caller#>>'{revision,sha512}')))
      AND p.ceiling_revision=to_jsonb(m.consent_revision) AND ${currentRevisions}
      AND (c.project_path IS NULL AND c.project_name IS NULL OR EXISTS (
        SELECT 1 FROM capybara.device_projects project WHERE project.device_id=c.device_id
          AND project.name=c.project_name AND project.path=c.project_path AND project.confirmed_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM capybara.device_withdrawals w
        WHERE w.org_id=c.org_id AND w.state<>'complete' AND (w.scope='org' OR w.provider=dev.provider))
      AND ${unclaimed}
      AND ${extensionIntent(db, orgId, "local-agents")}
      AND ${extensionIntent(db, orgId, provider)}
      AND ${approvedPersonalProvider(db, orgId, provider)}
    GROUP BY page.group_key,page.display_id,p.epoch,m.consent,m.consent_revision,
      package_sha,config_version,config_digest,local_read_grant`;
  const rows = await approvedLocalStartPlans(db, orgId, plans);
  const byId = new Map<string, number>();
  const byGroup = new Map<string, number>();
  const cost = elapsed();
  for (const row of rows) {
    if (!currentCeiling(row) || !(row.remaining > 0 && row.remaining <= 600000)) continue;
    const remaining = Math.min(30_000, row.remaining) - cost;
    if (remaining <= 0) continue;
    if (row.display_id !== null) byId.set(row.display_id, remaining);
    byGroup.set(row.group_key, Math.min(byGroup.get(row.group_key) ?? Infinity, remaining));
  }
  return { byId, byGroup };
}

/** Account for any later I/O in the same response, including observations
 * on other rows. A missed invalidation costs at most one display interval. */
export function ageStartReview(
  target: { localStartReview?: { remainingMs: number } | undefined },
  elapsed: number,
) {
  if (!target.localStartReview) return;
  target.localStartReview.remainingMs -= elapsed;
  if (target.localStartReview.remainingMs <= 0) delete target.localStartReview;
}
