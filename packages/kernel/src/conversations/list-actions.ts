import { sql } from "kysely";
import type { KernelDb } from "../infra/database/kernel-db.js";
import {
  type ConversationGroup,
  type Filters,
  locationKey,
  type PendingAction,
  type Scope,
  visibleConversations,
} from "./conversation-lists.js";
import { externalActions } from "./external/external-actions.js";
import { nativeActionsSql } from "./native-actions.js";
import type { ConversationListRow } from "./service/types.js";

type Page = { groups: ConversationGroup[] } | { conversations: ConversationListRow[] };
type Hint = { group_key: string; id: string | null; action: PendingAction };

function assign(
  target: { pendingActions?: PendingAction[] },
  actions: Set<PendingAction> | undefined,
) {
  if (!actions?.size) return;
  const order: PendingAction[] = ["approval", "question", "unknown"];
  target.pendingActions = order.filter((action) => actions.has(action));
}

function add(map: Map<string, Set<PendingAction>>, key: string, action: PendingAction) {
  const found = map.get(key) ?? new Set<PendingAction>();
  found.add(action);
  map.set(key, found);
}

/**
 * Decorate only this response. The candidate query includes unloaded matches at the
 * returned locations, never the extra location used to detect a next page. On overflow
 * only the returned rows need labels. A pending category never grants decision authority.
 */
export async function attachPendingActions(
  db: KernelDb,
  scope: Scope,
  opts: Filters & { interactive?: boolean },
  page: Page,
) {
  if (!opts.interactive || opts.archived) return;
  const { orgId, accountId, serving } = scope;
  const groups = "groups" in page ? page.groups : [];
  const conversations =
    "conversations" in page ? page.conversations : groups.flatMap((group) => group.conversations);
  if (!conversations.length) return;

  const ids = conversations.map((c) => c.id);
  const visible = visibleConversations(db, scope, opts).select(["id", locationKey.as("group_key")]);
  const candidates = groups.length
    ? visible.where(
        locationKey,
        "in",
        groups.map((group) => group.key),
      )
    : visible.where("id", "in", ids);
  const external = await externalActions(
    db,
    orgId,
    accountId,
    serving,
    sql`SELECT id FROM ${candidates} AS matches`,
  );

  // Recheck the same filtered scope after the external read. Bound the result to at
  // most three categories per displayed row or location, including a collapsed one.
  const { rows } = await sql<Hint>`
    WITH matches AS ${candidates}, actions AS (
      SELECT conversation_id, action FROM (${nativeActionsSql(orgId, accountId)}) AS native
      UNION ALL
      SELECT conversation_id, action
      FROM jsonb_to_recordset(${JSON.stringify(external)}::jsonb) AS ext(conversation_id text, action text)
    )
    SELECT DISTINCT matches.group_key,
      CASE WHEN matches.id = ANY(${ids}::text[]) THEN matches.id END AS id, actions.action
    FROM matches JOIN actions ON actions.conversation_id = matches.id
  `.execute(db.db);
  const byId = new Map<string, Set<PendingAction>>();
  const byGroup = new Map<string, Set<PendingAction>>();
  for (const row of rows) {
    add(byGroup, row.group_key, row.action);
    if (row.id !== null) add(byId, row.id, row.action);
  }
  for (const group of groups) assign(group, byGroup.get(group.key));
  for (const conversation of conversations) assign(conversation, byId.get(conversation.id));
}
