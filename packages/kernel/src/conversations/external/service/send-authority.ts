import { type Selectable, sql } from "kysely";
import type { KernelSchemaDb, LocalSendWindowsTable } from "../../../db/kernel-schema.js";
import { currentTreeAuthority } from "../../../device-access/host-decisions.js";
import { currentCeiling, enrolled } from "../external-actions.js";

// The grant and the message's original authority must both still exist.
// Actual dispatch always goes through the target and LocalAdmissions again.
export async function hasSendAuthority(db: KernelSchemaDb, w: Selectable<LocalSendWindowsTable>) {
  const { rows } = await sql<{ epoch: string; consent: unknown; consent_revision: number }>`
    SELECT p.epoch,m.consent,m.consent_revision
    FROM capybara.conversations c
    JOIN capybara.memberships member ON member.org_id=c.org_id AND member.account_id=c.account_id
    JOIN capybara.accounts owner_account ON owner_account.id=c.account_id AND owner_account.status='active'
    JOIN capybara.conversation_events e ON e.org_id=c.org_id AND e.conversation_id=c.id
      AND e.seq=${w.message_seq} AND e.type='external_user_message' AND e.payload->>'messageId'=${w.message_id}
    JOIN capybara.device_service_placements p ON p.org_id=c.org_id AND p.device_id=c.device_id
      AND p.account_id=c.account_id AND p.extension='local-agents' AND p.service='agents'
      AND p.machine_id::text=${w.machine_id} AND p.epoch=${w.epoch}
    ${enrolled}
    WHERE c.org_id=${w.org_id} AND c.id=${w.conversation_id}
      AND c.external->>'extension'='local-agents' AND c.external_state<>'ended'
      AND NOT EXISTS (SELECT 1 FROM capybara.device_owner_consents prior
        WHERE prior.org_id=c.org_id AND prior.device_id=c.device_id AND prior.account_id=c.account_id
          AND prior.machine_id=m.id AND prior.epoch=p.epoch AND prior.revoked_at>=e.created_at
          AND (prior.kind='hostServices' OR prior.service='local-agents.agents'))
      AND (c.project_path IS NULL OR EXISTS (SELECT 1 FROM capybara.device_projects project
        WHERE project.device_id=c.device_id AND project.name=c.project_name
          AND project.path=c.project_path AND project.confirmed_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM capybara.device_withdrawals x WHERE x.org_id=c.org_id
        AND x.state<>'complete' AND (x.scope='org' OR x.provider=dev.provider))
      AND (EXISTS (SELECT 1 FROM capybara.device_person_modes mode
        WHERE mode.org_id=c.org_id AND mode.account_id=c.account_id AND mode.device_id=c.device_id
          AND mode.conversation_id=c.id AND mode.id::text=e.payload#>>'{localAuthority,modeId}'
          AND mode.revoked_at IS NULL AND mode.agent=c.external->>'targetKey'
          AND mode.root=coalesce(c.project_path,'~/.capybara/workspace/' || c.device_id))
        OR EXISTS (SELECT 1 FROM capybara.device_work_bindings b
          WHERE b.org_id=c.org_id AND b.device_id=c.device_id AND b.account_id=c.account_id
            AND b.conversation_id=c.id AND b.status='running' AND b.service='local-agents.agents'
            AND b.id::text=e.payload#>>'{localAuthority,bindingId}'
            AND b.revision::text=e.payload#>>'{localAuthority,revision}' AND ${currentTreeAuthority}))
  `.execute(db);
  return rows.some(currentCeiling);
}
