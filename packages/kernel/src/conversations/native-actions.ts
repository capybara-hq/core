import { expressionBuilder, sql, WithSchemaPlugin } from "kysely";
import { conversationVisibleTo } from "../agents/agent-lookup.js";
import type { KernelDatabase } from "../db/kernel-schema.js";
import { ORG_ROLES } from "../orgs/roles.js";

type NativeAction = { conversation_id: string; action: "approval" | "question" };

/**
 * Pending human decisions only. A waiting run can also be waiting on a child or watcher.
 * Mirror QuestionsService.answerIn and approvals.canHandle, including self-approval rules.
 * The answer routes still recheck authority. Never return request content or identifiers.
 */
export function nativeActionsSql(orgId: string, accountId: string) {
  const agents = expressionBuilder<KernelDatabase, never>()
    .selectFrom("agents")
    .select("agents.id")
    .where("agents.org_id", "=", orgId)
    .where("agents.deleted_at", "is", null)
    .where(conversationVisibleTo(accountId))
    .withPlugin(new WithSchemaPlugin("capybara"));
  // Walk up only from actual asks. As in parentReachable, a broken chain cannot establish
  // a root. Recheck the viewer at every hop and bound the walk even for malformed cycles.
  return sql<NativeAction>`
    WITH RECURSIVE pending AS (
      SELECT q.conversation_id, 'question'::text AS action
      FROM capybara.questions q
      JOIN capybara.runs r ON r.id=q.run_id AND r.conversation_id=q.conversation_id
      WHERE q.org_id=${orgId} AND q.status='pending' AND q.expires_at>now()
        AND r.trigger_account_id=${accountId}
        AND r.status IN ('queued', 'running', 'waiting') AND r.finished_at IS NULL
        AND q.spec->>'watch' IS DISTINCT FROM 'true'
      UNION
      SELECT a.conversation_id, 'approval'::text AS action
      FROM capybara.approvals a
      JOIN capybara.runs r ON r.id=a.run_id AND r.conversation_id=a.conversation_id
      JOIN capybara.memberships m ON m.org_id=a.org_id AND m.account_id=${accountId}
      WHERE a.org_id=${orgId} AND a.status='pending' AND a.expires_at>now()
        AND r.status IN ('queued', 'running', 'waiting') AND r.finished_at IS NULL AND (
          a.requested_for=${accountId} OR (
            a.requested_for IS NULL AND a.kind<>'secure_input'
            AND r.trigger_account_id<>${accountId}
            AND array_position(${[...ORG_ROLES]}::text[], m.role)
              >= array_position(${[...ORG_ROLES]}::text[], a.approver_role)
          )
        )
    ), eligible AS NOT MATERIALIZED (
      SELECT c.id, c.parent_conversation_id, c.kind FROM capybara.conversations c
      WHERE c.org_id=${orgId} AND c.account_id=${accountId}
        AND c.deleted_at IS NULL AND c.archived_at IS NULL
        AND c.agent_id IN ${agents}
    ), ancestry(id, action, depth) AS (
      SELECT conversation_id, action, 0 FROM pending
      UNION ALL
      SELECT c.parent_conversation_id, p.action, p.depth+1
      FROM ancestry p JOIN eligible c ON c.id=p.id
      WHERE c.kind='subagent' AND c.parent_conversation_id IS NOT NULL AND p.depth<16
    )
    SELECT DISTINCT c.id AS conversation_id, p.action
    FROM ancestry p JOIN eligible c ON c.id=p.id
    WHERE c.kind='chat' AND c.parent_conversation_id IS NULL
      AND EXISTS (SELECT 1 FROM capybara.accounts WHERE id=${accountId} AND status='active')
  `;
}
