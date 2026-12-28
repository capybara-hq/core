import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { type HintPublisher, publishConversationState } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { ConversationAccess } from "./access.js";
import { type ConversationListRow, notFound } from "./service/types.js";

/** Only the current page's visible rows, with no historical backfill or per-row lookups. */
export async function attachUnread(
  db: KernelDb,
  orgId: string,
  accountId: string,
  rows: ConversationListRow[],
) {
  if (!rows.length) return;
  const unread = await db
    .selectFrom("conversation_output_reads")
    .select("conversation_id")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where(
      "conversation_id",
      "in",
      rows.map((row) => row.id),
    )
    .whereRef("read_seq", "<", "latest_seq")
    .execute();
  const ids = new Set(unread.map((r) => r.conversation_id));
  for (const row of rows) row.unread = ids.has(row.id);
}

@Injectable()
export class ReadPositions {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ConversationAccess) private readonly access: Pick<ConversationAccess, "isAccessible">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  @Transactional()
  async acknowledge(orgId: string, accountId: string, id: string, seq: number): Promise<void> {
    // Share the org and membership in removal order, then serialize with EventLog.write.
    const org = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .forShare()
      .executeTakeFirst();
    const member =
      org &&
      (await this.db
        .selectFrom("memberships")
        .select("account_id")
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .forShare()
        .executeTakeFirst());
    if (!member) throw notFound();
    const owner = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .where("parent_conversation_id", "is", null)
      .where("kind", "in", ["chat", "external"])
      .forUpdate()
      .executeTakeFirst();
    if (!owner || !(await this.access.isAccessible(orgId, id, accountId))) throw notFound();

    // Only the newest reply can clear the dot. Neither a stale nor a future receipt
    // may consume a reply that the caller has not seen.
    const advanced = await this.db
      .updateTable("conversation_output_reads")
      .set({ read_seq: seq })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("conversation_id", "=", id)
      .where("latest_seq", "=", String(seq))
      .where("read_seq", "<", String(seq))
      .returning("account_id")
      .executeTakeFirst();
    if (advanced) publishConversationState(this.hints, accountId);
  }
}
