import { sql } from "kysely";
import type { KernelDb } from "../infra/database/kernel-db.js";
import {
  type ConversationGroup,
  type Filters,
  groupKey,
  type PendingAction,
  type Scope,
  type SidebarOptions,
  visibleConversations,
} from "./conversation-lists.js";
import { externalActions } from "./external/external-actions.js";
import { attachLocalProcesses } from "./external/local-processes.js";
import { ageStartReview, localStartReviews } from "./external/local-start-reviews.js";
import { attachLocalTurns } from "./external/local-turns.js";
import { pageClock } from "./external/page-clock.js";
import { nativeActionsSql } from "./native-actions.js";
import type { ConversationListRow } from "./service/types.js";

type Page = { groups: ConversationGroup[] } | { conversations: ConversationListRow[] };
type Hint = { group_key: string; display_id: string | null; action: PendingAction };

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
export async function attachSidebarHints(
  db: KernelDb,
  scope: Scope,
  opts: Filters & SidebarOptions,
  page: Page,
) {
  if (!opts.interactive || opts.archived) return;
  const { orgId, accountId, serving } = scope;
  const groups = "groups" in page ? page.groups : [];
  const conversations =
    "conversations" in page ? page.conversations : groups.flatMap((group) => group.conversations);
  if (!conversations.length) return;

  const ids = conversations.map((c) => c.id);
  const displayId = sql<string | null>`
    CASE WHEN conversations.id = ANY(${ids}::text[]) THEN conversations.id END
  `;
  const visible = visibleConversations(db, scope, opts).select([
    "id",
    groupKey(opts.entry).as("group_key"),
    displayId.as("display_id"),
  ]);
  const candidates = groups.length
    ? visible.where(
        groupKey(opts.entry),
        "in",
        groups.map((group) => group.key),
      )
    : visible.where("id", "in", ids);
  const matches = sql`SELECT id, group_key, display_id FROM ${candidates} AS matches`;
  const external = await externalActions(db, orgId, accountId, serving, matches);

  // Aggregate before returning to the kernel, including for groups containing many
  // unloaded rows. Only the current page needs individual conversation IDs.
  const { rows } = await sql<Hint>`
    SELECT DISTINCT matches.group_key, matches.display_id, actions.action
    FROM ${candidates} AS matches
    JOIN (${nativeActionsSql(orgId, accountId)}) AS actions ON actions.conversation_id = matches.id
  `.execute(db.db);
  const byId = new Map<string, Set<PendingAction>>();
  const byGroup = new Map<string, Set<PendingAction>>();
  for (const row of rows.concat(external)) {
    add(byGroup, row.group_key, row.action);
    if (row.display_id !== null) add(byId, row.display_id, row.action);
  }
  for (const group of groups) assign(group, byGroup.get(group.key));
  for (const conversation of conversations) assign(conversation, byId.get(conversation.id));
  if (serving.includes("local-agents")) {
    const { byGroup, byId } = await localStartReviews(db.db, orgId, accountId, matches);
    for (const group of groups) {
      const remainingMs = byGroup.get(group.key);
      if (remainingMs) group.localStartReview = { remainingMs };
    }
    for (const row of conversations) {
      const remainingMs = byId.get(row.id);
      if (remainingMs) row.localStartReview = { remainingMs };
    }
  }
  // A replacement can commit between snapshots. Keep a pending decision visible
  // and never pair it with an end from a different launch.
  const elapsed = pageClock();
  await attachLocalTurns(db, scope, conversations, opts.relay, new Set(byId.keys()));
  await attachLocalProcesses(
    db,
    scope,
    conversations.filter((c) => !c.localStartReview && !c.pendingActions?.length),
    opts.observations,
  );
  const cost = elapsed();
  for (const target of [...groups, ...conversations]) ageStartReview(target, cost);
}
