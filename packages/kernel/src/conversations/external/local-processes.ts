import { sql } from "kysely";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import type { Scope, SidebarOptions } from "../conversation-lists.js";
import type { ConversationListRow, ConversationView } from "../service/types.js";
import { currentCeiling, enrolled, externalActions } from "./external-actions.js";

// The outer launch l is the latest admission. Only a live binding must also
// match its original scope. Stopped rows can outlive binding cleanup.
export const launchContext = sql`
    CROSS JOIN LATERAL (
      SELECT id,org_id,account_id,device_id,kind,deleted_at,archived_at,
        external,project_path,project_name,external_delivered_seq
      FROM capybara.conversations WHERE id=l.conversation_id OFFSET 0
    ) c
    CROSS JOIN LATERAL (
      SELECT p.epoch,m.consent,m.consent_revision,
        (i.status='running' AND i.provider=dev.provider AND i.abandoned_at IS NULL) AS active_instance
      FROM capybara.device_service_placements p
      JOIN capybara.device_host_services h ON h.org_id=c.org_id AND h.device_id=c.device_id
        AND h.extension=p.extension AND h.service=p.service AND h.placement_id=p.placement_id
        AND h.digest=p.digest AND h.stop_owed_at IS NULL
      JOIN capybara.device_instances i ON i.org_id=c.org_id AND i.device_id=c.device_id
        AND i.handle->>'id'=l.instance_id
      ${enrolled}
      WHERE p.org_id=c.org_id AND p.account_id=c.account_id
        AND p.device_id=c.device_id AND p.placement_id=l.placement_id AND p.digest=l.digest
        AND p.machine_id=l.machine_id AND p.epoch=l.epoch AND p.status IN ('ready','sealed')
        AND p.extension='local-agents' AND p.service='agents'
        AND enabled.id=l.host_consent_id AND enabled.revision=l.host_consent_revision
        AND grant_row.id=l.service_consent_id AND grant_row.revision=l.service_consent_revision
        AND NOT EXISTS (SELECT 1 FROM capybara.device_withdrawals w
          WHERE w.org_id=c.org_id AND w.state<>'complete' AND (w.scope='org' OR w.provider=dev.provider))
      OFFSET 0
    ) authority
`;

export function currentLaunchAuthority(scope = sql``) {
  return sql<boolean>`
      c.org_id=l.org_id AND c.account_id=l.account_id AND c.device_id=l.device_id
      AND c.kind='external' AND c.external->>'extension'='local-agents'
      AND c.deleted_at IS NULL AND c.archived_at IS NULL
      AND (SELECT mode.org_id=c.org_id AND mode.account_id=c.account_id
          AND mode.device_id=c.device_id AND mode.conversation_id=c.id
          AND mode.revision=l.mode_revision AND mode.revoked_at IS NULL
          AND mode.decision->>'initiator'='person' AND mode.agent=c.external->>'targetKey'
          AND mode.root=coalesce(c.project_path, '~/.capybara/workspace/' || c.device_id)
          ${scope}
        FROM capybara.device_person_modes mode WHERE mode.id=l.mode_id)
      AND (c.project_path IS NULL OR EXISTS (SELECT 1 FROM capybara.device_projects project
        WHERE project.device_id=c.device_id AND project.name=c.project_name
          AND project.path=c.project_path AND project.confirmed_at IS NOT NULL))
  `;
}

type DisplayRow = ConversationView & Pick<ConversationListRow, "localProcess">;
type Evidence = {
  id: string;
  signed_out: boolean;
  epoch: string | null;
  consent: unknown;
  consent_revision: number | null;
  binding_id: string | null;
  resume: Extract<ConversationListRow["localProcess"], { state: "stopped" }>["resume"] | null;
  terminal: boolean;
  stopped: boolean;
  open: boolean;
};

// Pick the input before matching the claim. A later unclaimed input must never
// inherit an earlier turn's end, even on the same tree. A proven non-dispatch
// cannot supersede the previous turn. Scan backwards from the indexed log tail.
const turn = sql`
  LEFT JOIN LATERAL (
    SELECT input.seq,input.payload->>'messageId' AS turn_id
    FROM capybara.conversation_events input
    WHERE input.org_id=c.org_id AND input.conversation_id=c.id AND input.type='external_user_message'
      AND NOT EXISTS (SELECT 1 FROM capybara.local_send_windows pending
        WHERE pending.org_id=c.org_id AND pending.conversation_id=c.id
          AND pending.message_seq=input.seq AND pending.state='waiting')
      AND NOT EXISTS (SELECT 1 FROM capybara.local_stop_intents dropped
        WHERE dropped.org_id=c.org_id AND dropped.conversation_id=c.id
          AND dropped.message_seq=input.seq AND dropped.undispatched)
    ORDER BY input.seq DESC LIMIT 1
  ) latest ON true
  LEFT JOIN capybara.device_host_decisions msg ON msg.org_id=c.org_id
    AND msg.account_id=c.account_id AND msg.device_id=c.device_id AND msg.conversation_id=c.id
    AND msg.kind='message' AND msg.turn_id=latest.turn_id
    AND msg.placement_id=l.placement_id AND msg.tree_id=l.tree_id
    AND msg.dispatched_at IS NOT NULL AND msg.decision->>'outcome'='accepted'
  LEFT JOIN LATERAL (
    SELECT true AS present,e.payload->>'code'='stopped' AS stopped
    FROM capybara.conversation_events e
    WHERE e.org_id=c.org_id AND e.conversation_id=c.id AND e.seq>latest.seq
      AND e.type='external_turn' AND e.payload->>'treeId'=l.tree_id
      AND e.payload->>'turnId'=msg.turn_id
    ORDER BY e.seq LIMIT 1
  ) done ON true`;

async function evidence(db: KernelDb, scope: Scope, ids: string[]) {
  // Preserve the owner's logout marker even when revocation removed launch
  // authority. Never project a historical receipt through that outer join.
  const { rows } = await sql<Evidence>`
    SELECT v.id, d.logged_out_at IS NOT NULL AS signed_out, proof.*
    FROM capybara.conversations v
    JOIN capybara.devices d ON d.org_id=v.org_id AND d.id=v.device_id
      AND d.owner_kind='personal' AND d.owner_account_id=v.account_id AND d.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT authority.epoch,authority.consent,authority.consent_revision,l.binding_id,
        CASE WHEN NOT (l.death_reported OR l.stop_acknowledged) THEN NULL
          WHEN c.external_delivered_seq = -1 THEN 'new_conversation'
          WHEN l.death_reported AND l.resume IN ('attempt','new_conversation') THEN l.resume
          ELSE 'unknown' END AS resume,
        msg.id IS NOT NULL AND (l.death_reported OR l.stop_acknowledged OR done.present) AS terminal,
        done.stopped, msg.id IS NOT NULL AND msg.closed_at IS NULL AS open
      FROM capybara.device_local_launches l
      ${launchContext}
      ${turn}
      WHERE l.org_id=v.org_id AND l.account_id=v.account_id AND l.conversation_id=v.id
        AND l.service=${LOCAL_SERVICE} AND l.outcome='accepted' AND ${currentLaunchAuthority()}
      OFFSET 0
    ) proof ON true
    WHERE v.org_id=${scope.orgId} AND v.account_id=${scope.accountId}
      AND v.kind='external' AND v.external->>'extension'='local-agents'
      AND v.deleted_at IS NULL AND v.id=ANY(${ids}::text[])
  `.execute(db.db);
  return new Map(rows.map((row) => [row.id, row]));
}

function projectTurn(row: DisplayRow, proof: Evidence | undefined, location: boolean) {
  const active = row.external?.state === "running" || row.external?.state === "waiting";
  if (active) row.localTurn = { state: "unknown" };
  if (!proof?.binding_id || !currentCeiling(proof)) return;
  if (location && proof.resume) row.localProcess = { state: "stopped", resume: proof.resume };
  if (proof.terminal) {
    if (active || proof.stopped) row.localTurn = { state: "stopped" };
    return;
  }
  // A delayed idle frame from a previous tree cannot hide fresh work.
  if (proof.open && row.external?.state !== "ended") return proof.binding_id;
}

/** Shared by interactive detail, history and location pages. Process lifetime
 * is independent of turn lifetime. Only location pages expose process hints. */
export async function attachLocalProcesses(
  db: KernelDb,
  scope: Scope,
  conversations: DisplayRow[],
  observations: SidebarOptions["observations"],
  location: boolean,
  pending?: ReadonlySet<string>,
) {
  if (!scope.serving.includes("local-agents")) return;
  const page = conversations.filter((c) => c.external?.extension === "local-agents");
  if (!page.length) return;
  const ids = page.map((c) => c.id);
  const actions =
    pending ??
    new Set(
      (
        await externalActions(
          db,
          scope.orgId,
          scope.accountId,
          ["local-agents"],
          sql`SELECT id,id AS display_id,''::text AS group_key FROM unnest(${ids}::text[]) AS page(id)`,
        )
      ).map((r) => r.display_id),
    );
  const proofs = await evidence(db, scope, ids);
  const expected = new Map<string, string>();
  const eligible: DisplayRow[] = [];
  for (const row of page) {
    const proof = proofs.get(row.id);
    if (proof?.signed_out) row.localReadOnly = true;
    else if (row.localStartReview || actions.has(row.id)) {
      if (row.external?.state === "running") row.localTurn = { state: "unknown" };
      continue;
    }
    const binding = projectTurn(row, proof, location);
    if (binding) expected.set(row.id, binding);
    if (!row.localReadOnly && !row.localProcess && (location || binding)) eligible.push(row);
  }
  if (!observations || currentStore() || !eligible.length) return;
  const live = await observations.read(
    db,
    scope,
    eligible.map((row) => row.id),
    expected,
  );
  applyLiveHints(eligible, live, expected, location);
}

function applyLiveHints(
  eligible: DisplayRow[],
  live: Awaited<ReturnType<NonNullable<SidebarOptions["observations"]>["read"]>>,
  expected: ReadonlyMap<string, string>,
  location: boolean,
) {
  for (const row of eligible) {
    const hint = live.get(row.id);
    if (!hint) continue;
    if (hint.state === "running" && expected.has(row.id))
      row.localTurn = { state: "running", remainingMs: hint.remainingMs };
    if (location && (hint.state === "idle" || !row.localTurn || row.localTurn.state === "running"))
      row.localProcess = hint;
  }
}
