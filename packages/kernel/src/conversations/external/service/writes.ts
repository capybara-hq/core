import { randomUUID } from "node:crypto";
import { localAgentModePolicy, type TargetOption } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import {
  closed,
  currentTreeAuthority,
  decideAnswer,
  requireTakeover,
} from "../../../device-access/host-decisions.js";
import { lockHostDevice } from "../../../device-access/host-gate.js";
import { endLocalTree } from "../../../device-access/local-admissions.js";
import { enrollmentKey } from "../../../device-access/local-send-claim.js";
import { readEnrollment } from "../../../devices/owner-consent.js";
import { ApiError } from "../../../errors.js";
import type { ExtensionPointDefaults } from "../../../extensions/point-defaults.js";
import { audit } from "../../../identity/audit.js";
import type { InboxItemsService } from "../../../inbox/inbox-items.service.js";
import { afterCommit } from "../../../infra/database/after-commit.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { OutboxService } from "../../../infra/outbox/outbox.service.js";
import type { PermissionAuthorityLock } from "../../../sandbox/permission-authority-lock.js";
import type { EventLog } from "../../event-log.js";
import type { ConversationEvent } from "../../events.js";
import { userMessageIdemKey } from "../../idem-keys.js";
import {
  externalCallJob,
  type OwnedExternal,
  ownedExternal,
  requestItemKey,
} from "../external-calls.js";
import { dropDeliveryTx } from "./delivery.js";
import { clickedMessage, stoppedTurnFinishedAt } from "./delivery-local.js";
import { refused } from "./send-result.js";
import { openWindows } from "./send-window.js";
import {
  externalEnded,
  findUserMessage,
  type LiveExternalRow,
  lockLiveConversation,
  notFound,
  requestResolvedKey,
  startDropped,
  targetUnavailable,
} from "./shared.js";
import { oweStopCheck } from "./stop-wake.js";

export interface ExternalMessage {
  interactive?: true;
  text: string;
  interrupt: boolean;
  clientMessageId?: string;
  expectedLocalModeRevision?: number;
}

export interface LocalModeChangeBody {
  deviceId: string;
  agent: string;
  mode: string;
  root: string;
  expectedRevision: number;
}

export interface SendTxDeps {
  db: KernelDb;
  eventLog: Pick<EventLog, "appendInReport" | "appendIn" | "notify" | "publishChanged">;
  outbox: Pick<OutboxService, "add">;
}

export interface ConfirmModeTxDeps {
  db: KernelDb;
  authority: PermissionAuthorityLock;
  outbox: Pick<OutboxService, "add">;
}

export interface AnswerTxDeps {
  db: KernelDb;
  eventLog: Pick<EventLog, "appendInReport" | "findByIdem">;
  inbox: Pick<InboxItemsService, "resolveKernelItem">;
  outbox: Pick<OutboxService, "add">;
}

/** Owned external conversation for a write: not theirs -> not found; not served -> unavailable. */
export async function writableExternal(
  db: KernelDb,
  points: Pick<ExtensionPointDefaults, "serves">,
  orgId: string,
  conversationId: string,
  accountId: string,
): Promise<OwnedExternal> {
  const ext = await ownedExternal(db.db, points, orgId, conversationId, accountId);
  if (!ext) throw notFound();
  if (!ext.serves) throw targetUnavailable("its extension does not serve the organization");
  return ext;
}

type LocalSendAuthority = { modeId: string } | { bindingId: string; revision: number };

async function resolveLocalSendAuthority(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  accountId: string,
  live: LiveExternalRow,
  expected: number | undefined,
): Promise<LocalSendAuthority> {
  if (!live.device_id) throw closed("device_unavailable");
  const active = await db
    .selectFrom("device_work_bindings as b")
    .select([
      "id",
      "status",
      "revision",
      currentTreeAuthority.as("authorized"),
      sql<string>`b.required_scope->>'initiator'`.as("initiator"),
    ])
    .where("org_id", "=", orgId)
    .where("device_id", "=", live.device_id)
    .where("account_id", "=", accountId)
    .where("conversation_id", "=", conversationId)
    .where("service", "=", "local-agents.agents")
    .where("status", "!=", "stopped")
    .executeTakeFirst();
  if (active?.status === "stopping") throw closed("stopping");
  if (active && !active.authorized) throw closed("permission_revoked");
  if (active?.initiator === "agent") {
    if (expected !== undefined) throw closed();
    return { bindingId: active.id, revision: active.revision };
  }
  const person = await db
    .selectFrom("device_person_modes")
    .select(["id", "revision", "root", "agent"])
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", live.device_id)
    .where("conversation_id", "=", conversationId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  if (!person) throw closed("permission_revoked");
  if (
    expected !== undefined &&
    (expected !== person.revision ||
      person.agent !== live.external?.targetKey ||
      person.root !== (live.project_path ?? `~/.capybara/workspace/${live.device_id}`))
  )
    throw closed();
  if (!active)
    await requireTakeover(
      db.db,
      { orgId, conversationId, accountId, deviceId: live.device_id },
      person.revision,
    );
  return { modeId: person.id };
}

export async function sendInTx(
  deps: SendTxDeps,
  orgId: string,
  conversationId: string,
  accountId: string,
  input: ExternalMessage,
): Promise<{ event: ConversationEvent; fresh: boolean }> {
  // the row lock orders the delivery seqs (and the delivery's cursor move, which takes it too)
  const live = await lockLiveConversation(deps.db, orgId, conversationId);
  // a session that never started takes no messages: none would reach it as a `send`
  if (startDropped(live)) throw externalEnded();
  if (live.account_id !== accountId) throw notFound();
  const expected = input.expectedLocalModeRevision;
  if (expected !== undefined && live.external?.extension !== "local-agents") throw closed();
  const enrollment =
    live.external?.extension === "local-agents" && live.device_id
      ? await readEnrollment(deps.db.db, { orgId, deviceId: live.device_id, accountId })
      : undefined;
  if (live.external?.extension === "local-agents" && !enrollment)
    throw closed("device_unavailable");
  const localAuthority =
    live.external?.extension === "local-agents"
      ? await resolveLocalSendAuthority(deps.db, orgId, conversationId, accountId, live, expected)
      : undefined;

  const { max, waiting, pending } = await deps.db
    .selectFrom("conversation_events")
    .select([
      sql<string | null>`(SELECT min(click_seq) FROM capybara.local_stop_intents
        WHERE org_id=${orgId} AND conversation_id=${conversationId} AND pending_enrollment IS NOT NULL)`.as(
        "pending",
      ),
      sql<string | null>`max((payload->>'deliverySeq')::bigint)`.as("max"),
      sql<boolean>`EXISTS (SELECT 1 FROM capybara.local_send_windows WHERE org_id=${orgId} AND conversation_id=${conversationId}
        AND delivery_seq>${live.external_delivered_seq} AND state='waiting')`.as("waiting"),
    ])
    .where("conversation_id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("type", "=", "external_user_message")
    .executeTakeFirstOrThrow();
  const localEnrollment =
    (pending || input.interactive) && enrollment
      ? enrollmentKey(enrollment.machineId, enrollment.ceiling.epoch)
      : undefined;
  const seq = Number(max ?? 0) + 1;
  const r = await deps.eventLog.appendInReport(conversationId, [
    {
      type: "external_user_message",
      ...(input.clientMessageId !== undefined && {
        idemKey: userMessageIdemKey(input.clientMessageId),
      }),
      payload: {
        messageId: randomUUID(),
        ...(input.clientMessageId !== undefined && { clientMessageId: input.clientMessageId }),
        text: input.text,
        interrupt: input.interrupt,
        deliverySeq: seq,
        ...(localAuthority && { localAuthority }),
        ...(localEnrollment && { localEnrollment }),
      },
    },
  ]);
  const event = r.events[0] as ConversationEvent;
  const fresh = r.fresh[0] === true;
  if (fresh && pending && live.device_id)
    await oweStopCheck(deps.outbox, {
      orgId,
      conversationId,
      deviceId: live.device_id,
      seq: Number(pending),
    });
  if (fresh && (pending || waiting) && localEnrollment && live.device_id) {
    await openWindows(deps, { orgId, conversationId, deviceId: live.device_id }, seq - 1, false);
    afterCommit(() => deps.eventLog.publishChanged(conversationId, "external_state"));
  } else if (fresh)
    await deps.outbox.add(externalCallJob({ orgId, conversationId, call: "send", seq }));
  return { event, fresh };
}

export async function confirmLocalModeTx(
  deps: ConfirmModeTxDeps,
  orgId: string,
  conversationId: string,
  accountId: string,
  body: LocalModeChangeBody,
): Promise<boolean> {
  const { deviceId, agent, mode, root } = body;
  await lockHostDevice(deps.db.db, deps.authority, { orgId, deviceId });
  const c = await lockLiveConversation(deps.db, orgId, conversationId);
  const who = { orgId, conversationId, deviceId, accountId };
  if (
    c.account_id !== accountId ||
    c.device_id !== deviceId ||
    c.external?.extension !== "local-agents" ||
    c.external.targetKey !== agent ||
    root !== (c.project_path ?? `~/.capybara/workspace/${deviceId}`) ||
    !(await readEnrollment(deps.db.db, who))
  )
    throw notFound();
  try {
    localAgentModePolicy(agent, "person", mode);
  } catch {
    throw new ApiError("validation_failed", "Invalid local agent mode.");
  }
  const active = await deps.db
    .selectFrom("device_work_bindings")
    .select(["tree_id", "placement_id", "service"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("service", "=", "local-agents.agents")
    .where("status", "!=", "stopped")
    .forUpdate()
    .execute();
  const prior = await deps.db
    .selectFrom("device_person_modes")
    .select("revision")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .orderBy("revision", "desc")
    .executeTakeFirst();
  if ((prior?.revision ?? 0) !== body.expectedRevision)
    throw new ApiError("conflict", "Refresh the current mode before confirming.");
  await deps.db
    .updateTable("device_person_modes")
    .set({ revoked_at: new Date(), revoked_reason: "mode_change" })
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("revoked_at", "is", null)
    .execute();
  for (const b of active)
    if (b.tree_id && b.placement_id && b.service)
      await endLocalTree(deps.db.db, deps.outbox, who, {
        treeId: b.tree_id,
        placementId: b.placement_id,
        service: b.service,
      });

  const revision = (prior?.revision ?? 0) + 1;
  const evidence = {
    ...body,
    accountId,
    conversationId,
    revision,
    initiator: "person",
  };
  await deps.db
    .insertInto("device_person_modes")
    .values({
      org_id: orgId,
      id: randomUUID(),
      device_id: deviceId,
      account_id: accountId,
      conversation_id: conversationId,
      agent,
      mode,
      root,
      revision,
      ...(active.length && { revoked_at: new Date(), revoked_reason: "waiting_for_stop" }),
      decision: JSON.stringify(evidence),
    })
    .execute();
  await audit(deps.db.db, {
    orgId,
    actorAccountId: accountId,
    action: "device.local_agent.mode",
    target: conversationId,
    detail: evidence,
  });
  return active.length === 0;
}

export async function answerInTx(
  deps: AnswerTxDeps,
  orgId: string,
  conversationId: string,
  accountId: string,
  requestId: string,
  optionId: string,
  route: "web" | "im",
): Promise<ConversationEvent> {
  const conv = await lockLiveConversation(deps.db, orgId, conversationId);
  const req = await deps.db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("type", "=", "external_request")
    .where(sql<string>`payload->>'requestId'`, "=", requestId)
    .orderBy("seq", "desc")
    .executeTakeFirst();
  if (!req)
    throw new ApiError("conversation.request_not_found", "The conversation has no such request");
  const options = (req.payload as { options: TargetOption[] }).options;
  if (!options.some((o) => o.id === optionId))
    throw new ApiError("validation_failed", "The request does not offer that option", [
      { path: ["optionId"], message: "not one of the request's options" },
    ]);
  // Never challenge the owner for a choice which already lost to an answer or closure.
  const resolved = await deps.eventLog.findByIdem(conversationId, requestResolvedKey(requestId));
  if (resolved?.type === "external_request_closed")
    throw new ApiError(
      "conversation.request_closed",
      "The request was closed without an answer; it can no longer be answered",
    );
  if (resolved)
    throw new ApiError("conversation.request_answered", "The request was already answered");
  if (conv.account_id !== accountId) throw notFound();
  if (route === "im" && conv.external?.extension !== "local-agents") throw closed();
  let decisionId: string | undefined;
  if (conv.external?.extension === "local-agents") {
    if (!conv.device_id) throw closed();
    decisionId = await decideAnswer(
      deps.db.db,
      { orgId, accountId, deviceId: conv.device_id, conversationId },
      requestId,
      optionId,
      route,
    );
  }
  const r = await deps.eventLog.appendInReport(conversationId, [
    {
      type: "external_request_answered",
      idemKey: requestResolvedKey(requestId),
      payload: { requestId, optionId, byAccountId: accountId },
    },
  ]);
  if (r.fresh[0] !== true) {
    if (r.events[0]?.type === "external_request_closed")
      throw new ApiError(
        "conversation.request_closed",
        "The request was closed without an answer; it can no longer be answered",
      );
    throw new ApiError("conversation.request_answered", "The request was already answered");
  }
  await deps.inbox.resolveKernelItem(orgId, accountId, requestItemKey(conversationId, requestId));
  await deps.outbox.add(
    externalCallJob({
      orgId,
      conversationId,
      call: "answer",
      requestId,
      optionId,
      ...(decisionId && { decisionId }),
    }),
  );
  return r.events[0] as ConversationEvent;
}

// Admission and Stop hold the same conversation lock. Protect all queued inputs
// behind an unfinished turn. Otherwise only protect inputs from the first
// waiting window onward: those messages have their own Cancel action.
async function stopBoundary(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  live: LiveExternalRow,
) {
  const position = sql`candidate.boundary`;
  const {
    rows: [row],
  } = await sql<{ boundary: string; wait_boundary: string; active: boolean; tx: string }>`
    SELECT boundary,wait_boundary,pg_current_xact_id()::text AS tx,
      EXISTS (SELECT 1 FROM (${clickedMessage(orgId, conversationId, position)}) clicked
        JOIN capybara.device_host_decisions m ON m.org_id=${orgId} AND m.conversation_id=${conversationId}
          AND m.kind='message' AND m.turn_id=clicked.message_id)
      AND NOT ${stoppedTurnFinishedAt(orgId, conversationId, position)} AS active
    FROM (
      SELECT coalesce(min(e.seq)-1,${live.lastSeq}) AS boundary,
        coalesce(min(w.message_seq) FILTER (WHERE w.state='waiting' OR (${refused})) - 1,${live.lastSeq}) AS wait_boundary
      FROM capybara.conversation_events e
      LEFT JOIN capybara.local_send_windows w ON w.org_id=e.org_id AND w.conversation_id=e.conversation_id
        AND w.message_id=e.payload->>'messageId'
      LEFT JOIN capybara.device_host_decisions m ON m.org_id=e.org_id AND m.conversation_id=e.conversation_id
        AND m.kind='message' AND m.turn_id=e.payload->>'messageId'
      WHERE e.org_id=${orgId} AND e.conversation_id=${conversationId} AND e.type='external_user_message'
        AND (e.payload->>'deliverySeq')::bigint>${live.external_delivered_seq}
        AND (m.id IS NULL OR (${refused}))
        AND NOT EXISTS(SELECT 1 FROM capybara.local_stop_intents s
          WHERE s.org_id=e.org_id AND s.conversation_id=e.conversation_id AND s.message_seq=e.seq AND s.undispatched)
    ) candidate`.execute(db.db);
  if (!row) throw new Error("Missing stop boundary");
  return {
    seq: Number(row.active ? row.boundary : row.wait_boundary),
    active: row.active,
    tx: row.tx,
  };
}

export async function stopInTx(
  db: KernelDb,
  outbox: Pick<OutboxService, "add">,
  eventLog: Pick<EventLog, "appendIn" | "notify" | "publishChanged">,
  orgId: string,
  conversationId: string,
): Promise<number | null> {
  // Serialize with first review creation and decisions before locking the
  // conversation. Stop must work even on an offline or unsettled device.
  await sql`
    SELECT d.id FROM capybara.devices d
    JOIN capybara.conversations c ON c.org_id=d.org_id AND c.device_id=d.id
    WHERE d.org_id=${orgId} AND c.id=${conversationId}
      AND c.external->>'extension'='local-agents' AND c.external_delivered_seq=0
    FOR NO KEY UPDATE OF d
  `.execute(db.db);
  const live = await lockLiveConversation(db, orgId, conversationId);
  const { external } = live;
  let seq = live.lastSeq;
  let stopDeviceId: string | undefined;
  let suffix: `wake-${string}` | undefined;
  if (external?.extension === "local-agents") {
    if (startDropped(live)) return null;
    if (Number(live.external_delivered_seq) === 0) {
      const first = await findUserMessage(db, orgId, conversationId, 1);
      // Admission takes this same conversation lock. Even an unresolved
      // dispatch needs an ordinary Stop once it has a durable message claim.
      if (
        first &&
        !(await db
          .selectFrom("device_host_decisions")
          .select("id")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .where("turn_id", "=", first.messageId)
          .where("kind", "=", "message")
          .executeTakeFirst())
      ) {
        return dropDeliveryTx(
          db,
          eventLog,
          outbox,
          { orgId, conversationId, call: "start", seq: 1 },
          1,
        );
      }
    }
    const existing = await db
      .selectFrom("local_stop_intents")
      .select(["click_seq", sql<string>`pg_current_xact_id()::text`.as("tx")])
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("pending_enrollment", "is not", null)
      .executeTakeFirst();
    if (existing?.click_seq && live.device_id) {
      const click = {
        orgId,
        conversationId,
        seq: Number(existing.click_seq),
        deviceId: live.device_id,
      };
      await oweStopCheck(outbox, click);
      await outbox.add(
        externalCallJob(
          {
            orgId,
            conversationId,
            call: "stop",
            seq: click.seq,
            stopDeviceId: live.device_id,
          },
          `wake-${existing.tx}`,
        ),
      );
      return null;
    }
    const boundary = await stopBoundary(db, orgId, conversationId, live);
    seq = boundary.seq;
    // Prune only proven completions under the conversation lock. Stop may target a
    // queued interrupt before its admission exists, or be retried after another click.
    // A dropped message must stay excluded from delayed retries, even when
    // its Stop has settled. Only the click can be cleared on those rows.
    await sql`
      UPDATE capybara.local_stop_intents s SET click_seq=NULL
      WHERE s.org_id=${orgId} AND s.conversation_id=${conversationId}
        AND s.undispatched AND s.click_seq IS NOT NULL
        AND ${stoppedTurnFinishedAt(orgId, conversationId, sql`s.click_seq`)}
    `.execute(db.db);
    await sql`
      DELETE FROM capybara.local_stop_intents s
      WHERE s.org_id=${orgId} AND s.conversation_id=${conversationId}
        AND NOT s.undispatched AND ${stoppedTurnFinishedAt(orgId, conversationId, sql`s.click_seq`)}
    `.execute(db.db);
    const enrollment =
      boundary.active && live.device_id
        ? await readEnrollment(db.db, {
            orgId,
            deviceId: live.device_id,
            accountId: live.account_id,
          })
        : undefined;
    const key = enrollment ? enrollmentKey(enrollment.machineId, enrollment.ceiling.epoch) : null;
    const { rows } = await sql<{ pending_enrollment: string | null }>`
      INSERT INTO capybara.local_stop_intents (org_id, conversation_id, message_seq, click_seq,pending_enrollment)
      SELECT org_id, conversation_id, seq, ${seq},${key}
      FROM capybara.conversation_events
      WHERE org_id=${orgId} AND conversation_id=${conversationId}
        AND type='external_user_message' AND seq<=${seq}
        AND NOT ${stoppedTurnFinishedAt(orgId, conversationId, seq)}
      ORDER BY seq DESC LIMIT 1
      ON CONFLICT (org_id, conversation_id, message_seq) DO UPDATE SET click_seq=excluded.click_seq,pending_enrollment=excluded.pending_enrollment
      RETURNING pending_enrollment
    `.execute(db.db);
    if (rows[0]?.pending_enrollment && live.device_id) {
      stopDeviceId = live.device_id;
      suffix = `wake-${boundary.tx}`;
      if (seq < live.lastSeq)
        await openWindows(
          { db, outbox, eventLog },
          { orgId, conversationId, deviceId: live.device_id },
          Number(live.external_delivered_seq),
          false,
        );
      await oweStopCheck(outbox, { orgId, conversationId, deviceId: live.device_id, seq });
      afterCommit(() => eventLog.publishChanged(conversationId, "external_state"));
    }
  }
  await outbox.add(
    externalCallJob(
      {
        orgId,
        conversationId,
        call: "stop",
        seq,
        ...(stopDeviceId && { stopDeviceId }),
      },
      suffix,
    ),
  );
  return null;
}
