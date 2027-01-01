import { sql } from "kysely";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import type { Scope, SidebarOptions } from "../conversation-lists.js";
import type { ConversationListRow } from "../service/types.js";
import { currentCeiling, enrolled } from "./external-actions.js";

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

type Terminal = {
  id: string;
  epoch: string;
  consent: unknown;
  consent_revision: number;
  resume: Extract<ConversationListRow["localProcess"], { state: "stopped" }>["resume"];
};

/** Read the latest reservation, never historical bindings (pruned after stop).
 * Match the exact admission grants even if a compatible successor now exists.
 * The caller has already excluded archived and non-interactive requests. */
export async function attachLocalProcesses(
  db: KernelDb,
  scope: Scope,
  conversations: ConversationListRow[],
  observations?: SidebarOptions["observations"],
) {
  if (!scope.serving.includes("local-agents")) return;
  const page = new Map(
    conversations.filter((c) => c.external?.extension === "local-agents").map((c) => [c.id, c]),
  );
  if (!page.size) return;
  const ids = [...page.keys()];
  // Keep the page as the outer input. Under RLS a flat join can start with every
  // conversation at the location and rescan it for each machine and consent.
  // OFFSET 0 preserves parameterized primary-key lookups in the single statement.
  const { rows } = await sql<Terminal>`
    SELECT c.id,authority.epoch,authority.consent,authority.consent_revision,
      CASE WHEN c.external_delivered_seq = -1 THEN 'new_conversation'
        WHEN l.death_reported AND l.resume IN ('attempt','new_conversation') THEN l.resume
        ELSE 'unknown' END AS resume
    FROM capybara.device_local_launches l
    ${launchContext}
    WHERE l.org_id=${scope.orgId} AND l.account_id=${scope.accountId}
      AND l.conversation_id=ANY(${ids}::text[]) AND l.service=${LOCAL_SERVICE}
      AND l.outcome='accepted' AND (l.death_reported OR l.stop_acknowledged)
      AND ${currentLaunchAuthority()}
  `.execute(db.db);
  for (const row of rows) {
    const conversation = page.get(row.id);
    if (conversation && currentCeiling(row))
      conversation.localProcess = { state: "stopped", resume: row.resume };
  }

  // The projection needs independent snapshots on either side of the Redis read.
  if (!observations || currentStore()) return;
  const eligible = ids.filter((id) => !page.get(id)?.localProcess);
  if (!eligible.length) return;
  const live = await observations.read(db, scope, eligible);
  for (const id of eligible) {
    const row = page.get(id);
    const hint = live.get(id);
    if (row && hint) row.localProcess = hint;
  }
}
