import { parseMachineConsent } from "@capybara-hq/plugin-sdk";
import { type RawBuilder, sql } from "kysely";
import { currentTreeAuthority, LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";

type Action = {
  group_key: string;
  display_id: string | null;
  action: "approval" | "question" | "unknown";
};
type Candidate = Action & {
  epoch: string | null;
  consent: unknown;
  consent_revision: number | null;
};

// Both answer and closure consume the same key. A stale or dismissed inbox item is
// neither evidence of an outstanding request nor proof that it has been resolved.
// OFFSET 0 keeps the computed key outside the RLS-protected lookup. Otherwise
// the concatenation can stay in a filter and scan every message. The scalar
// subquery is safe because (conversation_id, idem_key) is unique for non-null keys.
const resolutionKey = sql`CROSS JOIN LATERAL (
  SELECT 'external-answer:' || (e.payload->>'requestId') AS key OFFSET 0
) resolution`;
const unresolved = sql`(
  SELECT 1 FROM capybara.conversation_events done
  WHERE done.org_id=c.org_id AND done.conversation_id=c.id
    AND done.idem_key=resolution.key
) IS NULL`;

// A generic target owns its request lifetime. Return only the category, never the
// prompt, options or arguments. A missing purpose stays generic even for old approvals.
const generic = sql`
  SELECT DISTINCT c.group_key, c.display_id,
    CASE e.payload->>'purpose'
      WHEN 'approval' THEN 'approval'
      WHEN 'question' THEN 'question'
      ELSE 'unknown' END AS action,
    NULL::text AS epoch, NULL::jsonb AS consent, NULL::integer AS consent_revision
  FROM owned c
  JOIN capybara.conversation_events e ON e.conversation_id=c.id AND e.org_id=c.org_id
    AND e.type='external_request'
  ${resolutionKey}
  WHERE c.extension <> 'local-agents' AND ${unresolved}`;

// Mirror readEnrollment and serverAllows for every candidate in one snapshot. Check
// the ceiling again with the SDK below, including its revision and strict shape.
export const personalEnrollment = sql`
  JOIN capybara.devices dev ON dev.id=c.device_id AND dev.org_id=c.org_id
    AND dev.owner_account_id=c.account_id AND dev.owner_kind='personal'
    AND dev.deleted_at IS NULL AND dev.logged_out_at IS NULL
  JOIN capybara.device_machines m ON m.org_id=c.org_id
    AND m.account_id=c.account_id AND m.device_id=c.device_id AND m.revoked_at IS NULL
    AND m.pending_ceiling_reductions='[]'::jsonb
    AND NOT EXISTS (
      SELECT 1 FROM capybara.device_machines fenced
      WHERE fenced.org_id=c.org_id AND fenced.device_id=c.device_id
        AND fenced.legacy_settlement_fence IS NOT NULL
    )
`;

export const enrolled = sql`
  ${personalEnrollment} AND m.id=p.machine_id
  JOIN capybara.device_owner_consents enabled ON enabled.org_id=c.org_id
    AND enabled.device_id=c.device_id AND enabled.account_id=c.account_id
    AND enabled.machine_id=m.id AND enabled.epoch=p.epoch
    AND enabled.kind='hostServices' AND enabled.revoked_at IS NULL
  JOIN capybara.device_owner_consents grant_row ON grant_row.org_id=c.org_id
    AND grant_row.device_id=c.device_id AND grant_row.account_id=c.account_id
    AND grant_row.machine_id=m.id AND grant_row.epoch=p.epoch
    AND grant_row.kind='service' AND grant_row.service=${LOCAL_SERVICE}
    AND grant_row.files_digest=p.digest AND grant_row.revoked_at IS NULL`;

// mirrorDecision validates all offered answers before storing the immutable scope.
// A question label may never downgrade a permission-bearing set of options.
// Check the same pending decision, dispatched turn and tree as decideAnswer/currentTurn.
// A disconnected device may still accept a held answer. No wake or probe is needed.
const local = sql`
  SELECT DISTINCT c.group_key, c.display_id,
    CASE
      WHEN e.payload->>'purpose'='approval' THEN 'approval'
      WHEN e.payload->>'purpose'='question' AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.scope) opt
        WHERE opt->'answer' IS DISTINCT FROM '{"decision":"choice"}'::jsonb
      ) THEN 'question'
      ELSE 'unknown' END AS action,
    p.epoch, m.consent, m.consent_revision
  FROM owned c
  JOIN capybara.device_host_decisions r ON r.org_id=c.org_id AND r.account_id=c.account_id
    AND r.device_id=c.device_id AND r.conversation_id=c.id AND r.kind='request'
    AND r.closed_at IS NULL AND r.decision IS NULL AND r.expires_at>clock_timestamp()
  JOIN capybara.conversation_events e ON e.org_id=c.org_id AND e.conversation_id=c.id
    AND e.type='external_request' AND e.idem_key='external-request:' || r.request_id
    AND e.payload->>'requestId'=r.request_id AND e.payload->>'treeId'=r.tree_id
    AND e.payload->>'turnId'=r.turn_id AND e.payload->'options'=r.scope
  JOIN capybara.device_work_bindings b ON b.org_id=c.org_id AND b.account_id=c.account_id
    AND b.device_id=c.device_id AND b.conversation_id=c.id AND b.service=${LOCAL_SERVICE}
    AND b.tree_id=r.tree_id AND b.placement_id=r.placement_id AND b.status='running'
  JOIN capybara.device_host_decisions msg ON msg.org_id=c.org_id AND msg.account_id=c.account_id
    AND msg.device_id=c.device_id AND msg.conversation_id=c.id AND msg.kind='message'
    AND msg.placement_id=r.placement_id AND msg.tree_id=r.tree_id AND msg.turn_id=r.turn_id
    AND msg.dispatched_at IS NOT NULL AND msg.closed_at IS NULL
  JOIN capybara.device_service_placements p ON p.org_id=c.org_id AND p.account_id=c.account_id
    AND p.device_id=c.device_id AND p.extension='local-agents' AND p.service='agents'
    AND p.placement_id=b.placement_id AND p.status IN ('ready','sealed')
    AND p.machine_id=b.machine_id AND p.epoch=b.epoch
  ${enrolled}
  ${resolutionKey}
  WHERE c.extension='local-agents' AND ${currentTreeAuthority} AND ${unresolved}`;

export function currentCeiling(
  row: Pick<Candidate, "epoch" | "consent" | "consent_revision">,
): boolean {
  if (row.epoch === null) return true;
  try {
    const ceiling = parseMachineConsent(row.consent);
    return (
      ceiling.hostServices &&
      ceiling.epoch === row.epoch &&
      ceiling.revision === row.consent_revision
    );
  } catch {
    return false;
  }
}

/**
 * Candidates carry id, group_key and a nullable display_id. DISTINCT folds unloaded
 * rows into their location before they leave PostgreSQL. Keep each local consent
 * separate until the SDK check. The page never substitutes for viewer checks or
 * the locked reply path.
 */
export async function externalActions(
  db: KernelDb,
  orgId: string,
  accountId: string,
  serving: readonly string[],
  candidates: RawBuilder<unknown>,
): Promise<Action[]> {
  if (!serving.length) return [];
  const queries = [];
  if (serving.includes("local-agents")) queries.push(local);
  if (serving.some((name) => name !== "local-agents")) queries.push(generic);
  const { rows } = await sql<Candidate>`
    WITH owned AS (
      SELECT c.id, c.org_id, c.account_id, c.device_id, c.external->>'extension' AS extension,
        page.group_key, page.display_id
      FROM capybara.conversations c JOIN (${candidates}) page ON page.id=c.id
      WHERE c.org_id=${orgId} AND c.account_id=${accountId} AND c.kind='external'
        AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.external_delivered_seq>=0
        AND c.external->>'extension'=ANY(${[...serving]}::text[])
    )
    ${sql.join(queries, sql` UNION ALL `)}`.execute(db.db);
  return rows
    .filter(currentCeiling)
    .map(({ group_key, display_id, action }) => ({ group_key, display_id, action }));
}
