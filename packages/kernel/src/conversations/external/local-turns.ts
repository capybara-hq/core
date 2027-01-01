import { sql } from "kysely";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import { recentMachineCutoff } from "../../dial-in/last-seen.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import type { Scope, SidebarOptions } from "../conversation-lists.js";
import type { ConversationView } from "../service/types.js";
import { externalActions } from "./external-actions.js";
import { pageClock } from "./page-clock.js";

type Evidence = {
  id: string;
  device_id: string;
  read_only: boolean;
  replaced: boolean | null;
  stale: boolean | null;
  outcome: "stopped" | "idle" | "failed" | null;
};

// A later input, even one still in flight, cannot inherit the previous end.
// Skip only proven non-dispatches. Never use closed_at or a stop intent as
// termination proof. The first exact outcome wins over later tree cleanup.
// Keep the unique message lookup inside the lateral join. A flat join
// can rescan every claim at a placement for every row under RLS.
const terminal = sql`
  LEFT JOIN LATERAL (
    SELECT input.seq,input.payload->>'messageId' AS turn_id
    FROM capybara.conversation_events input
    WHERE l.outcome='accepted' AND input.org_id=c.org_id AND input.conversation_id=c.id
      AND input.type='external_user_message'
      AND NOT EXISTS (SELECT 1 FROM capybara.local_send_windows w
        WHERE w.org_id=c.org_id AND w.conversation_id=c.id AND w.message_seq=input.seq
          AND w.delivery_seq>c.external_delivered_seq AND w.state='waiting')
      AND NOT EXISTS (SELECT 1 FROM capybara.local_stop_intents dropped
        WHERE dropped.org_id=c.org_id AND dropped.conversation_id=c.id
          AND dropped.message_seq=input.seq AND dropped.undispatched)
    ORDER BY input.seq DESC LIMIT 1
  ) latest ON true
  LEFT JOIN LATERAL (
    SELECT id,account_id,device_id,turn_id,placement_id,tree_id,dispatched_at,decision
    FROM capybara.device_host_decisions
    WHERE org_id=c.org_id AND conversation_id=c.id AND kind='message' AND turn_id=latest.turn_id
    OFFSET 0
  ) msg ON msg.account_id=c.account_id AND msg.device_id=c.device_id
    AND msg.placement_id=l.placement_id AND msg.tree_id=l.tree_id
    AND msg.dispatched_at IS NOT NULL AND msg.decision->>'outcome' IN ('accepted','already_handled')
  LEFT JOIN LATERAL (
    SELECT e.payload->>'state' AS state,e.payload->>'code' AS code
    FROM capybara.conversation_events e
    WHERE msg.id IS NOT NULL AND e.org_id=c.org_id AND e.conversation_id=c.id AND e.seq>latest.seq
      AND e.type='external_turn' AND e.payload->>'treeId'=l.tree_id
      AND e.payload->>'turnId'=msg.turn_id
    ORDER BY e.seq LIMIT 1
  ) done ON true`;

function turnEvidence(scope: Scope, ids: string[]) {
  return sql<Evidence>`
    SELECT c.id,c.device_id,d.logged_out_at IS NOT NULL OR d.deleted_at IS NOT NULL AS read_only,
      l.machine_id IS NOT NULL AND (m.id IS DISTINCT FROM l.machine_id
        OR m.consent->>'epoch' <> l.epoch) AS replaced,
      m.last_seen_at < ${recentMachineCutoff} AS stale,
      CASE WHEN done.state='ended' THEN 'idle'
        WHEN done.state='failed' AND done.code IS DISTINCT FROM 'stopped' THEN 'failed'
        WHEN done.code='stopped' OR (msg.id IS NOT NULL AND (l.death_reported OR l.stop_acknowledged))
          THEN 'stopped' END AS outcome
    FROM capybara.conversations c
    JOIN capybara.devices d ON d.org_id=c.org_id AND d.id=c.device_id
      AND d.owner_kind='personal' AND d.owner_account_id=c.account_id
    LEFT JOIN capybara.device_machines m ON m.org_id=c.org_id AND m.device_id=c.device_id
      AND m.account_id=c.account_id AND m.revoked_at IS NULL
    LEFT JOIN capybara.device_local_launches l ON l.org_id=c.org_id AND l.account_id=c.account_id
      AND l.device_id=c.device_id AND l.conversation_id=c.id AND l.service=${LOCAL_SERVICE}
    ${terminal}
    WHERE c.org_id=${scope.orgId} AND c.account_id=${scope.accountId}
      AND c.kind='external' AND c.external->>'extension'='local-agents'
      AND c.deleted_at IS NULL AND c.id=ANY(${ids}::text[])
      AND c.external_state IN ('running','waiting')`;
}

// One deadline per page, including queued batches. A failed, late or skipped
// read leaves the reported state intact. Never retain results between reads.
const PAGE_BUDGET_MS = 300;
async function offlineDevices(relay: SidebarOptions["relay"], ids: IterableIterator<string>) {
  const offline = new Set<string>();
  if (!relay || currentStore()) return offline;
  const elapsed = pageClock();
  let finished = false;
  async function worker() {
    while (!finished && elapsed() < PAGE_BUDGET_MS) {
      const next = ids.next();
      if (next.done) return;
      try {
        const online = await relay?.online(next.value);
        if (!finished && online === false && elapsed() < PAGE_BUDGET_MS) offline.add(next.value);
      } catch {
        // Redis unavailability says nothing about this device.
      }
    }
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(Array.from({ length: 8 }, worker)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PAGE_BUDGET_MS);
      }),
    ]);
  } finally {
    finished = true;
    clearTimeout(timer);
  }
  return offline;
}

function override(row: ConversationView, proof: Evidence, pending: boolean) {
  if (proof.read_only) row.localReadOnly = true;
  if (!proof.read_only && (pending || row.localStartReview)) return "waiting";
  if (proof.outcome) return proof.outcome;
  if (proof.read_only || proof.replaced) return "unknown";
}

/** Interactive owner reads only. Keep ordinary activity and process observations independent. */
export async function attachLocalTurns(
  db: KernelDb,
  scope: Scope,
  conversations: ConversationView[],
  relay: SidebarOptions["relay"],
  pending?: ReadonlySet<string>,
) {
  if (!scope.serving.includes("local-agents")) return;
  const active = new Map(
    conversations
      .filter(
        (c) =>
          c.external?.extension === "local-agents" &&
          (c.external.state === "running" || c.external.state === "waiting"),
      )
      .map((c) => [c.id, c]),
  );
  if (!active.size) return;
  const ids = [...active.keys()];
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
  const { rows } = await turnEvidence(scope, ids).execute(db.db);
  const stale = new Map<string, ConversationView[]>();
  for (const proof of rows) {
    const row = active.get(proof.id);
    if (!row || row.deviceId !== proof.device_id) continue;
    const state = override(row, proof, actions.has(row.id));
    if (state) {
      if (state !== row.external?.state) row.localTurn = { state };
    } else if (proof.stale) {
      const batch = stale.get(proof.device_id) ?? [];
      batch.push(row);
      stale.set(proof.device_id, batch);
    }
  }
  if (!stale.size) return;
  for (const id of await offlineDevices(relay, stale.keys()))
    for (const row of stale.get(id) ?? []) row.localTurn = { state: "unknown" };
}
