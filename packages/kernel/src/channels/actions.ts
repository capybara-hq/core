import type {
  ChannelCard,
  ChannelTarget,
  InboundEvent,
  InboundSender,
} from "@capybara-hq/plugin-sdk";
import { imLocale, recipientLocale } from "../conversations/message-context.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { ChannelConnectionRow, ChannelConnections } from "./connections.service.js";
import { idempotencyKey } from "./jobs.js";
import { type ChannelLocale, type ChannelPhrase, phrase } from "./phrases.js";

type CardActionEvent = Extract<InboundEvent, { type: "card_action" }>;

/** 入站处理的第 3 步（发言人 → 账号；失败时已回复并返回 undefined），由 ChannelInbound 提供。 */
export type SpeakerResolver = (
  connectionId: string,
  row: ChannelConnectionRow,
  sender: InboundSender,
  isGroup: boolean,
  locale: ChannelLocale,
  reply: (key: ChannelPhrase, cards?: ChannelCard[]) => Promise<void>,
) => Promise<{ accountId: string; threadAccount: string | null } | undefined>;

export interface ChannelCardActionsDeps {
  /** The context-aware kernel-schema handle (read at call time). */
  readonly db: KernelSchemaDb;
  connections: Pick<ChannelConnections, "row" | "send">;
  resolveSpeaker: SpeakerResolver;
}

/** Old cards can still send callbacks. Never turn a callback into a decision. */
export class ChannelCardActions {
  constructor(private readonly deps: ChannelCardActionsDeps) {}

  async handle(connectionId: string, e: CardActionEvent): Promise<void> {
    const { connections } = this.deps;
    const row = await connections.row(connectionId);
    // 连接停用、组织已删除或插件在该组织停用（停用广播与长连接断开之间仍可能有事件到达）：什么都不做
    if (row?.status !== "active" || !row.pluginEnabled) return;
    // the clicker's language (maintainer decision 2026-11-08): the platform's, else the org's
    // until the clicker is resolved, then their latest web message's (see below)
    const im = imLocale(e.sender.locale);
    let locale: ChannelLocale = await recipientLocale(this.deps.db, { orgId: row.orgId, im });
    const a = e.action;
    // Ruling A13：卡片必须是本连接发在这个 chat 里的（防止伪造卡片 id 去处理别处的请求）。
    // A `pending` row counts (T5a): delivery records the card before sending it, so a click that
    // arrives before the send returns is accepted; connection and chat are checked all the same.
    const card = await this.deps.db
      .selectFrom("channel_card_messages")
      .select(["conversation_id", "target"])
      .where("connection_id", "=", connectionId)
      .where("card_kind", "=", a.cardKind)
      .where("card_id", "=", a.cardId)
      .executeTakeFirst();
    const cardTarget = card?.target as ChannelTarget | undefined;
    // 有平台事件 id 时回复带幂等键（任务重试不重复回复）；没有时同一张卡片的不同点击无法区分，不带
    const key =
      e.eventId !== undefined ? idempotencyKey(`${connectionId}-${e.eventId}-reply`) : undefined;
    const replyTo =
      (t: ChannelTarget) =>
      async (k: ChannelPhrase, cards?: ChannelCard[]): Promise<void> => {
        await connections.send(
          connectionId,
          t,
          { text: phrase(k, locale), ...(cards !== undefined && { cards }) },
          key,
          locale,
        );
      };
    // Ruling A13：卡片必须是本连接发在这个 chat 里的（防止伪造卡片 id 去处理别处的请求）。在解析发言人之前判断：
    // 卡片 id 被转发 / 重放到别的会话时，绝不在那里发绑定链接或绑定任何人——只回一句「不能处理」，并按群处理
    // （插件给的会话类型只是参考，不可信）。
    if (!card || !cardTarget || cardTarget.chatId !== e.target.chatId) {
      await replyTo({
        chatId: e.target.chatId,
        chatType: "group",
        ...(e.target.threadId !== undefined && { threadId: e.target.threadId }),
      })("cannotHandle");
      return;
    }
    // 会话类型、chat 与话题取发出该卡片时记下的目标（Ruling A26：点击拿不到话题时同样用记下的话题）
    const threadId = cardTarget.threadId ?? e.target.threadId;
    const target: ChannelTarget =
      cardTarget.chatType === "group"
        ? {
            chatId: cardTarget.chatId,
            chatType: "group",
            ...(threadId !== undefined && { threadId }),
          }
        : { chatId: cardTarget.chatId, chatType: "dm" };
    const reply = replyTo(target);
    const isGroup = target.chatType === "group";
    const who = await this.deps.resolveSpeaker(connectionId, row, e.sender, isGroup, locale, reply);
    if (who === undefined) return;
    if (im === undefined && who.threadAccount !== null) {
      locale = await recipientLocale(this.deps.db, { orgId: row.orgId, accountId: who.accountId });
    }
    await reply("cannotHandle");
  }
}
