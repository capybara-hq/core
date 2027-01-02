import {
  CtxReadError,
  type ExternalConversationState,
  type ExternalEvent,
  INBOX_LIMITS,
  InboxError,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { LocalTitleCandidate } from "../../../db/kernel-schema.js";
import { mirrorDecision } from "../../../device-access/host-decisions.js";
import { mirrorTreeEnd } from "../../../device-access/local-admissions.js";
import type { ExtensionPointDefaults } from "../../../extensions/point-defaults.js";
import type { InboxItemsService } from "../../../inbox/inbox-items.service.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { InvalidationHints } from "../../../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../../../log.js";
import type { AppendEvent, EventLog } from "../../event-log.js";
import type { ConversationEvent } from "../../events.js";
import { requestItemKey, TARGET_POINT } from "../external-calls.js";
import { mirrorScope } from "../mirror-scope.js";
import { errMsg, requestResolvedKey, START_DROPPED_SEQ, startDropped } from "./shared.js";
import { clearStops } from "./stop-recovery.js";
import { settleTitleBatch } from "./title-settlement.js";

/** The fixed title of a request's inbox item (an empty title, or the item's shortest form). */
const REQUEST_ITEM_TITLE = {
  zh: "本地智能体在等你做决定",
  en: "A local agent is waiting for your decision",
};

// The local-agents daemon fixture emits two activities per tool plus a message and a turn.
// At one such cycle per second, 24 hours costs 345,600 events. Allow over 11 times that.
const DAILY_EXTERNAL_EVENTS = 4_000_000;
export const PAUSE_TITLE = "Mirroring paused: daily limit reached. Resumes at midnight UTC.";

export const EXTERNAL_STATES: readonly ExternalConversationState[] = [
  "running",
  "waiting",
  "idle",
  "ended",
];

/**
 * `s` cut to at most `max` UTF-16 code units (what the inbox counts), never splitting a surrogate
 * pair.
 */
const cutUtf16 = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const out = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
};

/** The idempotency key of an event a target appends: its own id (an activity's per status). */
function externalIdemKey(e: ExternalEvent): string | undefined {
  switch (e.type) {
    case "external_message":
      return `external-message:${e.payload.messageId}`;
    case "external_notice":
      return `external-notice:${e.payload.noticeId}:${e.payload.code}`;
    case "external_activity":
      return `external-activity:${e.payload.activityId}:${e.payload.status}`;
    case "external_request":
      return `external-request:${e.payload.requestId}`;
    case "external_request_closed":
      return requestResolvedKey(e.payload.requestId);
    case "external_turn":
      return undefined;
  }
}

/**
 * Rebuild the stored event from known fields only. Keep this projection explicit even though
 * `parseExternalEvents` already drops unknown keys.
 */
function projectExternal(
  e: Exclude<ExternalEvent, { type: "tree_ended" }>,
): Exclude<ExternalEvent, { type: "tree_ended" }> {
  switch (e.type) {
    case "external_message": {
      const { messageId, text } = e.payload;
      return { type: e.type, payload: { messageId, role: "assistant", text } };
    }
    case "external_notice": {
      const { noticeId, code } = e.payload;
      return { type: e.type, payload: { noticeId, code } };
    }
    case "external_activity": {
      const { activityId, title, detail, status } = e.payload;
      return {
        type: e.type,
        payload: { activityId, title, ...(detail !== undefined && { detail }), status },
      };
    }
    case "external_request": {
      const { requestId, purpose, title, detail, review } = e.payload;
      const options = e.payload.options.map((o) => ({
        id: o.id,
        ...(o.answer && { answer: o.answer }),
        label: { zh: o.label.zh, en: o.label.en },
      }));
      return {
        type: e.type,
        payload: {
          treeId: e.payload.treeId,
          turnId: e.payload.turnId,
          requestId,
          ...(purpose !== undefined && { purpose }),
          title,
          ...(detail !== undefined && { detail }),
          ...(review && { review }),
          options,
        },
      };
    }
    case "external_request_closed": {
      const { requestId, reason } = e.payload;
      return { type: e.type, payload: { requestId, reason } };
    }
    case "external_turn": {
      const { state, treeId, turnId } = e.payload;
      const ids = { ...(treeId && { treeId }), ...(turnId && { turnId }) };
      if (state === "ended") {
        if (!treeId || !turnId || !e.payload.contextWindow)
          return { type: e.type, payload: { state, ...ids } };
        const { used, total } = e.payload.contextWindow;
        return {
          type: e.type,
          payload: { state, treeId, turnId, contextWindow: { used, total } },
        };
      }
      const { code, diagnostic } = e.payload;
      return {
        type: e.type,
        payload: { state, ...ids, code, ...(diagnostic !== undefined && { diagnostic }) },
      };
    }
  }
}

export function parseExternalEventBatch(log: KernelLogger, rawEvents: unknown): ExternalEvent[] {
  try {
    return parseExternalEvents(structuredClone(rawEvents), {
      redact: (text) => log.redact(text),
      onOversize: (code, bytes) => log.warn("external turn diagnostic omitted", { code, bytes }),
    });
  } catch (e) {
    throw new CtxReadError("invalid_args", errMsg(e));
  }
}

/** Refuses an extension that does not serve the point in the org. */
export async function assertExtensionServes(
  points: Pick<ExtensionPointDefaults, "serves">,
  extension: string,
  orgId: string,
): Promise<void> {
  if (!(await points.serves(orgId, TARGET_POINT, extension)))
    throw new CtxReadError(
      "org_disabled",
      `${extension} does not serve conversation-target@1 in the organization`,
    );
}

/**
 * The live external conversation of `extension` in `orgId` (row-locked when `lock`), its state;
 * anything else is `invalid_args`, alike for another extension's, another org's or none.
 */
export async function ownExternalRow(
  db: KernelDb,
  extension: string,
  orgId: string,
  conversationId: string,
  lock: boolean,
): Promise<{
  state: ExternalConversationState;
  droppedLocalStart: boolean;
  accountId: string;
  deviceId: string | null;
  candidate: LocalTitleCandidate | null;
}> {
  let q = db
    .selectFrom("conversations")
    .select([
      "external_state",
      "external_delivered_seq",
      "account_id",
      "device_id",
      "local_title_candidate",
    ])
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("kind", "=", "external")
    .where("deleted_at", "is", null)
    .where(sql<string>`external->>'extension'`, "=", extension);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  const scope = mirrorScope(extension, orgId, conversationId);
  if (!row || (scope && (row.account_id !== scope.accountId || row.device_id !== scope.deviceId)))
    throw new CtxReadError(
      "invalid_args",
      "conversationId is not a live external conversation of this extension in the organization",
    );
  return {
    state: row.external_state,
    droppedLocalStart: extension === "local-agents" && startDropped(row),
    accountId: row.account_id,
    deviceId: row.device_id,
    candidate: extension === "local-agents" ? row.local_title_candidate : null,
  };
}

type TitleBatchReport = Awaited<ReturnType<EventLog["appendInReport"]>>;

export interface MirrorTxDeps {
  db: KernelDb;
  eventLog: Pick<EventLog, "appendInReport" | "readAfter" | "publishChanged">;
  outbox: Pick<OutboxService, "add">;
  inbox: Pick<InboxItemsService, "post" | "resolveKernelItem">;
  hints: InvalidationHints;
  log: KernelLogger;
}

export async function appendExternalTx(
  deps: MirrorTxDeps,
  extension: string,
  orgId: string,
  conversationId: string,
  incoming: ExternalEvent[],
  fence: () => void,
): Promise<{ toSeq: number | null; limited: boolean }> {
  const { accountId, deviceId, candidate, droppedLocalStart } = await ownExternalRow(
    deps.db,
    extension,
    orgId,
    conversationId,
    true,
  );
  fence();
  const events =
    extension === "local-agents" && deviceId
      ? await processLocalTreeEnds(deps, { orgId, accountId, deviceId, conversationId }, incoming)
      : incoming;
  const known = await knownRequests(deps.db, orgId, conversationId, events);
  const projected = events
    .filter((e) => e.type !== "tree_ended")
    // Stop can settle the first start before a delayed ensure reports missing
    // consent. Keep the kernel failure and any attributed device evidence.
    .filter(
      (e) =>
        !(
          droppedLocalStart &&
          e.type === "external_turn" &&
          e.payload.state === "failed" &&
          e.payload.code === "host_consent_missing" &&
          !e.payload.turnId &&
          !e.payload.treeId
        ),
    )
    // closing a request the conversation never had is a no-op (one answered already shares the
    // resolution key with its answer, so it is not written either)
    .filter((e) => e.type !== "external_request_closed" || known.has(e.payload.requestId))
    .map((e) => {
      const idemKey = externalIdemKey(e);
      const append: AppendEvent = {
        ...projectExternal(e),
        ...(idemKey !== undefined && { idemKey }),
      };
      return { event: e, append };
    });
  const initialAppends = projected.map((p) => p.append);
  const settle = (appends: AppendEvent[], limited: boolean, report: TitleBatchReport) =>
    candidate &&
    settleTitleBatch(deps, orgId, candidate, {
      conversationId,
      incoming,
      events,
      known,
      projected,
      appends,
      limited,
      report,
    });
  if (initialAppends.length === 0) {
    await settle([], false, { events: [], fresh: [] });
    fence();
    return { toSeq: null, limited: false };
  }

  const { appends, limited, used, day } = await applyDailyEventBudget(
    deps.db,
    orgId,
    conversationId,
    initialAppends,
  );
  fence();

  const r = appends.length
    ? await deps.eventLog.appendInReport(conversationId, appends)
    : { events: [], fresh: [] };
  const written = r.events.filter((_, i) => r.fresh[i] === true);
  // A value above the limit marks a paused bucket, even when a whole batch did not fit.
  const count = limited
    ? DAILY_EXTERNAL_EVENTS + 1
    : used + written.filter((e) => e.type !== "external_request_closed").length;
  if (count !== used)
    await deps.db
      .updateTable("conversations")
      .set({ external_event_count: count, external_event_day: day })
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .execute();

  await settle(appends, limited, r);
  await syncMirroredRequestsAndEvidence(
    deps,
    extension,
    { orgId, accountId, deviceId, conversationId },
    written,
    events,
  );
  if (extension === "local-agents" && events.some((e) => e.type === "external_turn"))
    await clearStops(deps, { orgId, conversationId });
  fence();
  return { toSeq: written.length === 0 ? null : Math.max(...written.map((e) => e.seq)), limited };
}

async function processLocalTreeEnds(
  deps: Pick<MirrorTxDeps, "db" | "outbox" | "inbox" | "hints">,
  scope: { orgId: string; accountId: string; deviceId: string; conversationId: string },
  events: ExternalEvent[],
): Promise<ExternalEvent[]> {
  const terminal = new Set<string>();
  for (const event of events) {
    if (event.type !== "tree_ended") continue;
    const ended = await mirrorTreeEnd(deps.db.db, deps.outbox, scope, event.payload, deps.hints);
    if (ended) terminal.add(event.payload.treeId);
  }
  if (!terminal.size) return events;
  // A batch may carry the final request just before the same tree exits.
  // Only authenticated, exactly matched deaths suppress its stale requests.
  const filtered = events.filter(
    (e) => e.type !== "external_request" || !terminal.has(e.payload.treeId),
  );
  const requests = await deps.db
    .selectFrom("device_host_decisions")
    .select("request_id")
    .where("org_id", "=", scope.orgId)
    .where("device_id", "=", scope.deviceId)
    .where("account_id", "=", scope.accountId)
    .where("conversation_id", "=", scope.conversationId)
    .where("kind", "=", "request")
    .where("tree_id", "in", [...terminal])
    .execute();
  for (const r of requests)
    if (r.request_id)
      await deps.inbox.resolveKernelItem(
        scope.orgId,
        scope.accountId,
        requestItemKey(scope.conversationId, r.request_id),
      );
  return filtered;
}

async function applyDailyEventBudget(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  initialAppends: AppendEvent[],
): Promise<{ appends: AppendEvent[]; limited: boolean; used: number; day: number }> {
  // ownExternalRow holds the conversation lock through the log append and counter update.
  const budget = await db
    .selectFrom("conversations")
    .select([
      "external_event_count",
      "external_event_day",
      sql<number>`floor(extract(epoch from statement_timestamp()) / 86400)::int`.as("today"),
    ])
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .executeTakeFirstOrThrow();
  const used = budget.today > budget.external_event_day ? 0 : budget.external_event_count;
  const day = Math.max(budget.today, budget.external_event_day);
  const charged = initialAppends.filter((e) => e.type !== "external_request_closed");
  if (used + charged.length <= DAILY_EXTERNAL_EVENTS) {
    return { appends: initialAppends, limited: false, used, day };
  }
  // A retry at capacity still succeeds. Probe only this bounded batch's idempotency keys.
  const keys = new Set(charged.flatMap((e) => (e.idemKey ? [e.idemKey] : [])));
  if (keys.size) {
    const prior = await db
      .selectFrom("conversation_events")
      .select("idem_key")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("idem_key", "in", [...keys])
      .execute();
    for (const row of prior) if (row.idem_key) keys.delete(row.idem_key);
  }
  const fresh = keys.size + charged.filter((e) => !e.idemKey).length;
  const limited = fresh > 0 && used + fresh > DAILY_EXTERNAL_EVENTS;
  if (!limited) return { appends: initialAppends, limited: false, used, day };
  const appends = initialAppends.filter((e) => e.type === "external_request_closed");
  if (used <= DAILY_EXTERNAL_EVENTS)
    appends.push({
      type: "external_activity",
      idemKey: `mirror-paused:${day}`,
      payload: { activityId: `mirror-paused-${day}`, title: PAUSE_TITLE, status: "failed" },
    });
  return { appends, limited: true, used, day };
}

async function syncMirroredRequestsAndEvidence(
  deps: Pick<MirrorTxDeps, "db" | "inbox" | "log">,
  extension: string,
  scope: { orgId: string; accountId: string; deviceId: string | null; conversationId: string },
  written: ConversationEvent[],
  events: ExternalEvent[],
): Promise<void> {
  const { orgId, accountId, deviceId, conversationId } = scope;
  // a new request also reaches the owner's inbox (spec call 8), and a closed one leaves it (as
  // an answer does), in the same transaction
  for (const e of written) {
    if (extension === "local-agents" && deviceId && e.type === "external_request")
      await mirrorDecision(
        deps.db.db,
        { orgId, accountId, deviceId, conversationId },
        e as ExternalEvent,
      );
    if (e.type === "external_request")
      await postRequestItem(
        deps,
        orgId,
        accountId,
        conversationId,
        e.payload,
        extension === "local-agents" || e.payload.review ? e.seq : undefined,
      );
    else if (e.type === "external_request_closed")
      await deps.inbox.resolveKernelItem(
        orgId,
        accountId,
        requestItemKey(conversationId, e.payload.requestId),
      );
  }
  // Terminal evidence survives presentation deduplication and the daily log budget.
  if (extension === "local-agents" && deviceId) {
    for (const event of events) {
      if (event.type === "external_turn" || event.type === "external_request_closed")
        await mirrorDecision(deps.db.db, { orgId, deviceId, accountId, conversationId }, event);
    }
  }
}

/**
 * The request ids the batch's `external_request_closed` events may close: requests already in
 * the log, or appended earlier in the same batch.
 */
async function knownRequests(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  events: ExternalEvent[],
): Promise<Set<string>> {
  const known = new Set<string>();
  const asked = new Set<string>();
  const lookup = new Set<string>();
  for (const e of events) {
    if (e.type === "external_request") asked.add(e.payload.requestId);
    else if (e.type === "external_request_closed") {
      if (asked.has(e.payload.requestId)) known.add(e.payload.requestId);
      else lookup.add(e.payload.requestId);
    }
  }
  if (lookup.size === 0) return known;
  const rows = await db
    .selectFrom("conversation_events")
    .select(sql<string>`payload->>'requestId'`.as("requestId"))
    .where("conversation_id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("type", "=", "external_request")
    .where(sql<string>`payload->>'requestId'`, "in", [...lookup])
    .execute();
  for (const r of rows) known.add(r.requestId);
  return known;
}

/**
 * The owner's personal inbox item for a target's request (local agents spec call 8): a kernel
 * item of kind `external_request`. Local requests carry only a fixed title and an exact link.
 * Generic targets keep their bounded title and detail. The inbox push is owed
 * with it. One per request (dedupe key), resolved when the request is answered or the conversation
 * is deleted (`ConversationsService.markDeleted`). An item the inbox refuses is posted again in
 * its shortest form (the fixed title, no body); only an owner who cannot take items at all (no
 * longer an active member) gets none, logged: the card in the conversation stays.
 */
async function postRequestItem(
  deps: Pick<MirrorTxDeps, "inbox" | "log">,
  orgId: string,
  accountId: string,
  conversationId: string,
  req: { requestId: string; title: string; detail?: string | undefined },
  seq?: number,
): Promise<void> {
  const title = cutUtf16(req.title.trim(), INBOX_LIMITS.titleChars);
  const body = cutUtf16(req.detail ?? "", INBOX_LIMITS.bodyChars);
  const base = {
    orgId,
    accountId,
    kind: "external_request",
    link: seq
      ? `/chat/${conversationId}?seq=${seq}&requestId=${encodeURIComponent(req.requestId)}`
      : `/chat/${conversationId}`,
    dedupeKey: requestItemKey(conversationId, req.requestId),
  };
  try {
    await deps.inbox.post(
      { kind: "kernel" },
      {
        ...base,
        ...(seq
          ? { title: REQUEST_ITEM_TITLE }
          : { title: title || REQUEST_ITEM_TITLE, ...(body.trim() !== "" && { body }) }),
      },
    );
    return;
  } catch (err) {
    if (!(err instanceof InboxError)) throw err;
    deps.log.error("external request inbox item refused; posting its shortest form", {
      orgId,
      conversationId,
      requestId: req.requestId,
      err: errMsg(err),
    });
  }
  try {
    await deps.inbox.post({ kind: "kernel" }, { ...base, title: REQUEST_ITEM_TITLE });
  } catch (err) {
    if (!(err instanceof InboxError)) throw err;
    deps.log.warn("external request inbox item not posted", {
      orgId,
      conversationId,
      requestId: req.requestId,
      err: errMsg(err),
    });
  }
}

export async function setExternalStateTx(
  db: KernelDb,
  extension: string,
  orgId: string,
  conversationId: string,
  state: ExternalConversationState,
  fence: () => void,
): Promise<boolean> {
  const { state: current } = await ownExternalRow(db, extension, orgId, conversationId, true);
  fence();
  if (current === state) return false;
  // a conversation whose start the kernel dropped stays `ended`
  const r = await db
    .updateTable("conversations")
    .set({ external_state: state })
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("external_delivered_seq", "<>", String(START_DROPPED_SEQ))
    .executeTakeFirst();
  fence();
  return Number(r.numUpdatedRows) > 0;
}
