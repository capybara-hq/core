import { sql } from "kysely";
import { unbindConversation } from "../../channels/threads.js";
import { oweConversationDeletedNotice } from "../../device-access/conversation-notices.js";
import { archiveLocalAgent } from "../../device-access/local-admissions.js";
import { revokeSiteGrantsOfConversation } from "../../device-access/site-grants.js";
import { withdrawAuthority } from "../../devices/withdraw-authority.js";
import { ApiError } from "../../errors.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import {
  withOrderedLocks,
  withTransactionFencePrelude,
} from "../../infra/database/transaction-host.js";
import { oweConversationPurge } from "../../retention/jobs.js";
import { readOrgRetention } from "../../retention/policy.js";
import { revokeLoopbackGrantsOfConversation } from "../../sandbox/loopback-grant-records.js";
import { revokeSharesIn } from "../../shares/revoke.js";
import { externalCallJob, requestItemKey } from "../external/external-calls.js";
import { archiveSendWindows } from "../external/service/send-window.js";
import { conversationTree } from "../tree.js";
import { conversationView, viewColumns } from "./sql-helpers.js";
import {
  type ConversationsHost,
  type ConversationView,
  type DeletionExpiry,
  type DeletionSubject,
  notFound,
} from "./types.js";

export async function renameConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  title: string,
): Promise<ConversationView> {
  await host.owned(orgId, conversationId, accountId);
  const row = await host.db
    .updateTable("conversations")
    .set({ title, title_source: "manual", local_title_candidate: null })
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .returning(viewColumns())
    .executeTakeFirstOrThrow();
  await host.eventLog.publishChanged(conversationId, "title");
  return conversationView(host, row);
}

export async function setArchivedConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  archived: boolean,
): Promise<ConversationView> {
  const { deviceId } = await host.owned(orgId, conversationId, accountId);
  const view = await withOrderedLocks(
    async () => {
      if (archived && deviceId) {
        await host.db
          .selectFrom("devices")
          .select("id")
          .where("org_id", "=", orgId)
          .where("id", "=", deviceId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        await host.ceilings.lock({ orgId, deviceId }, "device");
        await host.db
          .selectFrom("device_machines")
          .select("id")
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .orderBy("id")
          .forUpdate()
          .execute();
        // Archiving only withdraws authority. Keep legacy settlement debt intact.
      }
    },
    () => host.writeArchive(orgId, conversationId, accountId, archived, deviceId),
  );
  await host.eventLog.publishChanged(conversationId, "archived");
  return view;
}

export async function writeArchiveTx(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  archived: boolean,
  deviceId: string | null,
): Promise<ConversationView> {
  const row = await host.db
    .updateTable("conversations")
    .set({
      archived_at: archived ? sql<Date>`now()` : null,
      ...(archived && { local_title_candidate: null }),
    })
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .returning(viewColumns())
    .executeTakeFirstOrThrow();
  if (row.device_id !== deviceId)
    throw new ApiError(
      "conflict",
      "The conversation's device changed. Retry the archive operation.",
    );
  if (archived && deviceId) {
    if (row.external?.extension === "local-agents") {
      await archiveSendWindows(host, { orgId, conversationId });
      await archiveLocalAgent(host.db.db, host.outbox, {
        orgId,
        deviceId,
        accountId,
        conversationId,
      });
    }
    await withdrawAuthority(
      host.db.db,
      host.outbox,
      { orgId, rootConversationId: conversationId },
      "archived",
    );
    await host.ceilings.publishLocked({ orgId, deviceId }, "device", false);
    await host.grantNetworks.invalidate(orgId, deviceId, conversationId);
  }
  return conversationView(host, row);
}

async function tombstone(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  subject: DeletionSubject,
  cutoff?: Date,
  claimScan?: () => Promise<boolean>,
): Promise<boolean> {
  const expiry: DeletionExpiry | undefined = cutoff
    ? { cutoff, days: null, admitted: true }
    : undefined;
  const deleted = await withTransactionFencePrelude(
    async () => {
      // A competing delivery can advance the scan after candidate selection. Lock its
      // generation before the org and authority rows, in the same transaction as expiry.
      if (expiry && claimScan) {
        expiry.admitted = await claimScan();
        if (!expiry.admitted) return;
      }
      // Settings writers take the org row, authority, policy row, then the fenced root.
      if (expiry)
        await host.db
          .selectFrom("orgs")
          .select("id")
          .where("id", "=", orgId)
          .forShare()
          .executeTakeFirstOrThrow();
      await host.ceilings.lock(subject, "root");
      if (expiry)
        expiry.days = (await readOrgRetention(host.db.db, orgId, { lock: true })).conversationDays;
    },
    () => host.markDeleted(orgId, conversationId, accountId, subject, expiry),
  );
  if (!deleted) return false;
  await host.deletion.stopTree(conversationId, accountId);
  await host.eventLog.publishChanged(conversationId, "deleted");
  return true;
}

export async function removeConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
): Promise<void> {
  // an external conversation is deleted by its owner while its target serves the org (local
  // agents spec Part 2)
  await host.owned(orgId, conversationId, accountId);
  const subject = await host.deletionSubject(orgId, conversationId);
  await tombstone(host, orgId, conversationId, accountId, subject);
}

export async function tombstoneForErasureTx(
  host: ConversationsHost,
  orgId: string,
  rootId: string,
  accountId: string,
  inaccessibleSince: Date,
): Promise<boolean> {
  const subject = await host.deletionSubject(orgId, rootId);
  if (subject.rootConversationId !== rootId) return false;
  const changed = await host.markDeleted(
    orgId,
    rootId,
    accountId,
    subject,
    undefined,
    inaccessibleSince,
  );
  if (changed) afterCommit(() => host.eventLog.publishChanged(rootId, "deleted"));
  return changed;
}

export async function expireForRetentionFlow(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  cutoff: Date,
  claimScan?: () => Promise<boolean>,
): Promise<boolean> {
  const root = await host.db
    .selectFrom("conversations")
    .select(["account_id", "device_id"])
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .where("parent_conversation_id", "is", null)
    // an external conversation expires as a chat does (local agents spec Part 2)
    .where("kind", "in", ["chat", "external"])
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!root) return false;
  return tombstone(
    host,
    orgId,
    conversationId,
    root.account_id,
    {
      orgId,
      rootConversationId: conversationId,
      ...(root.device_id && { deviceId: root.device_id }),
    },
    cutoff,
    claimScan,
  );
}

/** The authority subject a deletion locks: the tree's root and its device, read without locks. */
export async function readDeletionSubject(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
): Promise<DeletionSubject> {
  const binding = await host.db
    .selectFrom("conversations")
    .select(["device_id", "parent_conversation_id"])
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!binding) throw notFound();
  // Root deletion closes the whole tree; a child is fenced through its actual root's authority.
  let rootId = conversationId;
  let parent = binding.parent_conversation_id;
  for (let depth = 0; parent && depth < 16; depth++) {
    const ancestor = await host.db
      .selectFrom("conversations")
      .select(["id", "parent_conversation_id"])
      .where("id", "=", parent)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    rootId = ancestor.id;
    parent = ancestor.parent_conversation_id;
  }
  if (parent) throw notFound();
  const root = await host.db
    .selectFrom("conversations")
    .select("device_id")
    .where("id", "=", rootId)
    .where("org_id", "=", orgId)
    .executeTakeFirstOrThrow();
  return {
    orgId,
    rootConversationId: rootId,
    ...(root.device_id ? { deviceId: root.device_id } : {}),
  };
}

/**
 * The root lock excludes dispatch and claimed writes. Lock children in tree order for
 * unfenced writes, then use a fresh READ COMMITTED snapshot for the eligibility decision.
 */
async function treeExpired(
  host: ConversationsHost,
  orgId: string,
  root: string,
  cutoff: Date,
  days: number,
): Promise<boolean> {
  const tree = await conversationTree(host.db.db, root);
  const ids = tree.map(({ id }) => id);
  // The root is already locked. Every tree locker takes descendants by level, then id.
  await sql`SELECT c.id FROM unnest(${ids}::text[]) WITH ORDINALITY nodes(id, n)
    JOIN capybara.conversations c ON c.id = nodes.id AND c.org_id = ${orgId}
    ORDER BY nodes.n FOR NO KEY UPDATE OF c`.execute(host.db.db);
  const bound = sql`LEAST(${cutoff}::timestamptz, now() - ${days} * interval '24 hours')`;
  const result = await sql<{ expired: boolean }>`SELECT NOT EXISTS (
    SELECT 1 FROM capybara.conversations c WHERE c.org_id = ${orgId}
      AND c.id = ANY(${ids}::text[]) AND (
        c.updated_at >= ${bound}
        OR EXISTS (SELECT 1 FROM capybara.runs r WHERE r.conversation_id = c.id
          AND r.status IN ('queued', 'running', 'waiting'))
        OR EXISTS (SELECT 1 FROM capybara.conversation_queue q WHERE q.conversation_id = c.id
          AND q.updated_at >= ${bound})
        OR (SELECT e.created_at FROM capybara.conversation_events e WHERE e.conversation_id = c.id
          ORDER BY e.seq DESC LIMIT 1) >= ${bound}
      )) AS expired`.execute(host.db.db);
  return result.rows[0]?.expired === true;
}

export async function markDeletedTx(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  locked: DeletionSubject,
  expiry?: DeletionExpiry,
  erasedAt?: Date,
): Promise<boolean> {
  if (expiry && !expiry.admitted) return false;
  await host.ceilings.lock(locked, "root");
  const row = await host.db
    .selectFrom("conversations")
    .select(["id", "kind", "last_seq"])
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!row) {
    if (expiry || erasedAt) return false;
    throw notFound();
  }
  // The prelude locked this authority. Recheck the subject before revoking it.
  const subject = await host.deletionSubject(orgId, conversationId);
  if (
    subject.rootConversationId !== locked.rootConversationId ||
    subject.deviceId !== locked.deviceId
  ) {
    if (expiry || erasedAt) return false;
    throw new ApiError("conflict", "The conversation's device changed; retry the deletion");
  }
  if (expiry) {
    const days = expiry.days;
    if (days === null || !(await treeExpired(host, orgId, conversationId, expiry.cutoff, days)))
      return false;
  }
  if (subject.deviceId)
    await withdrawAuthority(
      host.db.db,
      host.outbox,
      { orgId, rootConversationId: conversationId },
      "conversation_deleted",
    );
  await host.ceilings.publishLocked(
    subject,
    "root",
    (_scope, intent) =>
      conversationId === subject.rootConversationId || intent.conversation_id === conversationId,
  );
  await host.db
    .updateTable("conversations")
    .set({ deleted_at: erasedAt ?? sql<Date>`now()`, local_title_candidate: null })
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .execute();
  if (subject.deviceId) {
    await host.grantNetworks.invalidate(orgId, subject.deviceId, conversationId);
  }
  await host.runs.oweStopDeletedTree(conversationId, accountId, orgId);
  await host.db
    .updateTable("local_stop_intents")
    .set({ pending_enrollment: null })
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("pending_enrollment", "is not", null)
    .execute();
  await host.db
    .deleteFrom("local_send_windows")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .execute();
  // Queued messages must not start a run on a deleted conversation
  await host.db
    .deleteFrom("conversation_queue")
    .where("conversation_id", "=", conversationId)
    .execute();
  await host.db
    .deleteFrom("sidebar_pins")
    .where("org_id", "=", orgId)
    .where("kind", "=", "conversation")
    .where("target_id", "=", conversationId)
    .execute();
  await unbindConversation(host.db.db, conversationId);
  // its shares stop with it and their snapshots are owed for deletion (file sharing spec §9);
  // a share being created waits on the row lock above (`FOR SHARE`) and then finds it deleted
  await revokeSharesIn(host.db.db, { conversationId }, "conversation_deleted");
  // the device's services (the browser's tabs) forget the conversation: the notice is owed here
  // and delivered by the worker, an offline device's once it is back (close tabs on delete §4)
  if (subject.deviceId)
    await oweConversationDeletedNotice(host.db.db, host.outbox, {
      orgId,
      deviceId: subject.deviceId,
      conversationId,
    });
  // an external conversation's target releases what it holds for it, and its open request
  // items leave the owner's inbox (local agents spec Part 2, call 8)
  if (row.kind === "external") {
    await host.outbox.add(
      externalCallJob({ orgId, conversationId, call: "deleted", seq: Number(row.last_seq) }),
    );
    await host.inbox.resolveKernelItems(orgId, accountId, requestItemKey(conversationId, ""));
  }
  // a root's loopback port grants end with it and its services are refreshed without them (a
  // sub-agent's conversation holds none)
  await revokeLoopbackGrantsOfConversation(host.db.db, host.outbox, {
    orgId,
    rootConversationId: conversationId,
  });
  await revokeSiteGrantsOfConversation(host.db.db, { orgId, rootConversationId: conversationId });
  // Dispatches for a child still belong to the root's run history.
  if (conversationId === subject.rootConversationId)
    await oweConversationPurge(host.db.db, host.outbox, { orgId, conversationId });
  return true;
}
