import { randomUUID } from "node:crypto";
import type {
  ChannelCard,
  ChannelTarget,
  InboundEvent,
  InboundSender,
  Logger,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { productName } from "../config/product-name.js";
import { ConversationsService } from "../conversations/conversations.service.js";
import type { ConversationEvent } from "../conversations/events.js";
import {
  type ImSenderContext,
  imSenderContext,
  recipientLocale,
} from "../conversations/message-context.js";
import { channelSource } from "../conversations/source.js";
import { DevicesService, type DeviceView } from "../devices/devices.service.js";
import { DEFAULT_DEVICE_ALIASES, deviceLabel } from "../devices/label.js";
import { ApiError } from "../errors.js";
import { IdentityBinding } from "../identity/binding.js";
import { ExternalIdentities } from "../identity/external.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope, withoutOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import { DirectorySync } from "../orgs/directory-sync.js";
import { parseSlashCommand } from "../skills/invoke.js";
import { QuestionsService } from "../tools/questions.service.js";
import { ChannelCardActions } from "./actions.js";
import { type ChannelConnectionRow, ChannelConnections } from "./connections.service.js";
import { ChannelJobs, idempotencyKey, inboundJobId } from "./jobs.js";
import { type ChannelLocale, type ChannelPhrase, phrase } from "./phrases.js";
import {
  AnonymousGuests,
  archiveThread,
  findThread,
  insertThread,
  type ThreadKey,
  threadKeyOf,
} from "./threads.js";

/** 入站消息去重键的保留时长（秒）：平台在这段时间内重投同一条消息只处理一次。 */
export const MESSAGE_DEDUPE_TTL_SECONDS = 86_400;

/** Dedupe key states: the enqueue is running (`pending`) or has succeeded (`done`). */
export const DEDUPE_PENDING = "pending";
export const DEDUPE_DONE = "done";
/** A `pending` key outlives a crashed enqueuer only this long, then redeliveries enqueue again. */
export const DEDUPE_PENDING_TTL_SECONDS = 60;
/** 入站消息去重键（Redis 键，不是队列名 / job id，可以含 `:`）。 */
export const messageDedupeKey = (connectionId: string, messageId: string) =>
  `capk:channel-msg:${connectionId}:${messageId}`;

/** 带平台事件 id 的卡片点击的去重键（Ruling A26，Redis 键，可以含 `:`）。 */
export const actionDedupeKey = (connectionId: string, eventId: string) =>
  `capk:channel-act:${connectionId}:${eventId}`;

type MessageEvent = Extract<InboundEvent, { type: "message" }>;

/**
 * 渠道入站（Ruling A21：持久化处理）。
 * - `onEvent`（插件 `connect` 的回调，必须快）：消息按 `capk:channel-msg:<连接>:<消息>` `SET NX` 24 小时去重，
 *   再排一个入站任务（`inbound-<连接>-<消息 id 哈希>`）后返回；入队失败删掉去重键并抛错（插件不确认，平台重投）。
 *   带 `eventId` 的卡片操作同样按 `capk:channel-act:<连接>:<eventId>` 去重（任务 id 由 eventId 哈希，Ruling A26），
 *   不带的直接入队（任务 id 随机）；`directory_changed` 只是投递一个通讯录同步任务，就地完成。
 *   返回即「内核已持久接收」：插件此后才向平台确认。
 * - `handle`（worker 上执行入站任务）：失败抛错由 BullMQ 指数退避重试（共 5 次；插件在本副本未加载时推迟、
 *   回复报 auth / target_gone 时不重试）；写用户消息带 `clientMessageId = "<连接>:<消息>"`，回复带由
 *   `<连接>-<消息 id>-reply` 哈希的幂等键，重试不会重复写 / 重复回复。步骤：
 * 1. 连接停用、所属组织已删除或插件在该组织停用 → 什么都不做；群聊未 @ 机器人 → 忽略；
 * 2. 发言人按 `<插件>:<租户>` + externalId 纯查找账号（不建账号、不合并），且须是连接所属组织的活跃成员；
 *    否则按连接的未绑定策略：`bind` → 私聊回绑定卡片（群里只提示去私聊，绑定链接不能发在群里）、
 *    已绑定但非成员回提示；`anonymous` → 仅当绑定的 agent 全组织可见、且发言人与连接同一租户时用该组织的
 *    匿名访客（外部租户的人只能绑定），否则回提示。识别不出发言人时绝不借用连接创建者或任何人的身份；
 * 3. 私聊 `/new` → 归档当前对话行并回「已开始新对话」；
 * 4. 按话题找或建会话，写用户消息，记下投递目标并投递出站任务（Task 11）。A message whose text
 *    (bot mention stripped) is `/name args` is posted as a skill invocation (phase D spec §9): the
 *    same kernel path as the web, so the skill is resolved among the connection's agent's skills
 *    for the bound person; a refusal (`skill.not_invocable`: unknown, not user-invocable, gone
 *    since; `validation_failed`: over the limits) posts the text as typed, so nothing is lost; a
 *    project skill the project cannot serve (`skill.project_unavailable`) is refused with its
 *    reason and nothing is posted.
 * `directory_changed` → 投递通讯录同步（Task 12）；`card_action` 见 actions.ts。
 * 边界（已接受）：同一 chat 的连续消息由不同任务并发处理，极少数情况下写入顺序可能与平台顺序不同；
 * 处理在写入用户消息之后失败而重试时，固定话术 / 卡片回复可能再发一次。
 */
/** The note for a `skill.project_unavailable` refusal, by its reason. */
function projectSkillPhrase(err: ApiError): ChannelPhrase {
  const reason = (err.details?.[0] as { reason?: unknown } | undefined)?.reason;
  switch (reason) {
    case "gone":
      return "projectSkillGone";
    case "outside_mode":
      return "projectSkillOutsideMode";
    case "unparsable":
      return "projectSkillUnparsable";
    case "unsupported":
      return "projectSkillUnsupported";
    case "removed":
      return "projectSkillRemoved";
    case "skill_tool_off":
      return "projectSkillToolOff";
    default:
      return "projectSkillUnreadable";
  }
}

@Injectable()
export class ChannelInbound {
  private readonly actions: ChannelCardActions;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(REDIS) private readonly redis: Pick<Redis, "set">,
    /** The two-state dedupe markers (`lease` / `holderOf` / `releaseIf`; keys unchanged). */
    @Inject(LockService)
    private readonly locks: Pick<LockService, "lease" | "holderOf" | "releaseIf">,
    @Inject(ChannelConnections)
    private readonly connections: Pick<ChannelConnections, "row" | "send">,
    @Inject(ConversationsService)
    private readonly conversations: Pick<ConversationsService, "create" | "postUserMessage">,
    @Inject(ExternalIdentities) private readonly external: Pick<ExternalIdentities, "findAccount">,
    @Inject(IdentityBinding) private readonly binding: Pick<IdentityBinding, "createBindToken">,
    /** 通讯录同步的投递（按 (组织, 插件) 每分钟去重的维护队列任务）。 */
    @Inject(DirectorySync) private readonly directorySync: Pick<DirectorySync, "enqueue">,
    /** The channel queue: inbound jobs (`onEvent` only dedupes and enqueues) and deliveries. */
    @Inject(ChannelJobs)
    private readonly jobs: Pick<ChannelJobs, "enqueue" | "enqueueInbound" | "bind">,
    @Inject(QuestionsService) questions: Pick<QuestionsService, "answer">,
    @Inject(AnonymousGuests) private readonly guests: Pick<AnonymousGuests, "ensure">,
    @Inject(DevicesService)
    private readonly devices: Pick<DevicesService, "list" | "imDefault" | "setImDefault">,
    /** `platform.name`, which the bind phrases name (read at each reply: the field is hot). */
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn" | "info">,
  ) {
    this.actions = new ChannelCardActions({
      get db() {
        return kdb.db;
      },
      connections,
      questions,
      outbound: jobs,
      resolveSpeaker: (...args) => this.resolveSpeaker(...args),
    });
  }

  /**
   * 插件 `onEvent`：去重并入队后返回（见类注释）。返回后插件才向平台确认；抛错时插件不确认。
   */
  async onEvent(connectionId: string, e: InboundEvent): Promise<void> {
    if (e.type === "directory_changed") return this.handle(connectionId, e);
    if (e.type === "card_action") {
      if (e.eventId === undefined) {
        // 平台没给事件 id：无法识别重投，每次都处理（重复的审批 / 回答由服务回「已处理」）
        await this.jobs.enqueueInbound(connectionId, e, `inbound-${connectionId}-a${randomUUID()}`);
        return;
      }
      return this.dedupeAndEnqueue(
        connectionId,
        e,
        actionDedupeKey(connectionId, e.eventId),
        inboundJobId(connectionId, `act:${e.eventId}`),
      );
    }
    return this.dedupeAndEnqueue(
      connectionId,
      e,
      messageDedupeKey(connectionId, e.messageId),
      inboundJobId(connectionId, e.messageId),
    );
  }

  /**
   * Two-state dedupe, then enqueue (the key is `pending` while the enqueue runs, `done` after it):
   * - fresh: `SET key pending NX EX 60`, enqueue, then `SET key done EX <dedupe TTL>`; on failure the
   *   key is deleted only if still `pending` (compare-and-delete) and the error is rethrown, so the
   *   plugin does not ack and the platform redelivers;
   * - duplicate seeing `done`: already queued, return (the plugin acks);
   * - duplicate seeing `pending` (the first enqueue is still running or hangs): enqueue again with the
   *   same deterministic job id and return only once that succeeds, else throw. BullMQ `add` with an
   *   existing job id is a no-op, and completed inbound jobs are retained (1 h / 1000), so this does
   *   not create a second run; it means a redelivery is never acked before the job is really queued.
   */
  private async dedupeAndEnqueue(
    connectionId: string,
    e: InboundEvent,
    key: string,
    jobId: string,
  ): Promise<void> {
    const fresh = await this.locks.lease(key, DEDUPE_PENDING, DEDUPE_PENDING_TTL_SECONDS * 1000);
    if (!fresh) {
      const state = await this.locks.holderOf(key);
      // Ack only a known-queued event ("1" = key from the pre-two-state code during a rolling
      // upgrade); pending, or a key that vanished meanwhile (failed attempt, TTL), enqueues again
      if (state === DEDUPE_DONE || state === "1") return;
    }
    // Accepted edge: if the completed-job cap evicts the original job within the pending window,
    // the re-add below runs the event twice (a duplicate run, never a loss)
    try {
      await this.jobs.enqueueInbound(connectionId, e, jobId);
    } catch (err) {
      // a failed enqueue must not drop `done` (compare-and-delete)
      await this.locks.releaseIf(key, DEDUPE_PENDING).catch(() => {});
      throw err;
    }
    await this.redis.set(key, DEDUPE_DONE, "EX", MESSAGE_DEDUPE_TTL_SECONDS);
  }

  /**
   * Handles one inbound job (on a worker; a throw makes the queue retry). The event works in the
   * org of its connection (RLS spec §5.3: each inbound event enters its org once resolved); the
   * job itself runs in the platform scope, since its data names only the connection.
   */
  async handle(connectionId: string, e: InboundEvent): Promise<void> {
    // org-filter: resolves the org of a kernel-held connection id (the inbound job's own), the
    // one lookup made before the event's org scope is known
    const conn = await asPlatform("inbound event: resolve the connection's org", () =>
      this.kdb
        .selectFrom("channel_connections")
        .select("org_id")
        .where("id", "=", connectionId)
        .executeTakeFirst(),
    );
    const run = () => this.handleInOrg(connectionId, e);
    // a connection gone meanwhile: nothing to scope to, and no platform fallback
    return conn ? withOrgScope(conn.org_id, run) : withoutOrgScope(run);
  }

  private async handleInOrg(connectionId: string, e: InboundEvent): Promise<void> {
    if (e.type === "directory_changed") {
      const row = await this.connections.row(connectionId);
      if (row?.status === "active" && row.pluginEnabled) {
        await this.directorySync.enqueue(row.orgId, row.plugin);
      }
      return;
    }
    if (e.type === "card_action") {
      await this.actions.handle(connectionId, e);
      return;
    }
    await this.message(connectionId, e);
  }

  private async message(connectionId: string, e: MessageEvent): Promise<void> {
    const db = this.kdb.db;
    const connections = this.connections;
    const row = await connections.row(connectionId);
    // 连接停用、组织已删除或插件在该组织停用（停用广播与长连接断开之间仍可能有事件到达）：什么都不做
    if (row?.status !== "active" || !row.pluginEnabled) return;
    const isGroup = e.target.chatType === "group";
    if (isGroup && !e.mentionsBot) return;
    const threadKey = threadKeyOf(e.target, e.sender.externalId, e.messageId);
    // 群里回在话题里（新话题以这条消息为根）
    const replyTarget: ChannelTarget = isGroup ? { ...e.target, threadId: threadKey } : e.target;
    // the sender's zone and language as the platform gives them (run context spec §3.4)
    const im = imSenderContext(e.sender);
    // kernel text speaks the person's language (maintainer decision 2026-11-08): before the
    // speaker is known, the platform's language, else the org's
    let locale: ChannelLocale = await recipientLocale(db, { orgId: row.orgId, im: im.locale });
    // 回复带幂等键：任务重试时平台不会重复显示（一条消息至多一句回复）
    const replyKey = idempotencyKey(`${connectionId}-${e.messageId}-reply`);
    const replyText = async (text: string, cards?: ChannelCard[]) => {
      await connections.send(
        connectionId,
        replyTarget,
        { text, ...(cards !== undefined && { cards }) },
        replyKey,
        locale,
      );
    };
    const reply = (key: ChannelPhrase, cards?: ChannelCard[]) =>
      replyText(phrase(key, locale, productName(this.config.get())), cards);

    const speaker = await this.resolveSpeaker(connectionId, row, e.sender, isGroup, locale, reply);
    if (speaker === undefined) return;
    const { accountId, threadAccount } = speaker;
    // a bound person without a platform language: their latest web message's, else the org's
    if (im.locale === undefined && threadAccount !== null) {
      locale = await recipientLocale(db, { orgId: row.orgId, accountId: threadAccount });
    }

    const k: ThreadKey = {
      connectionId,
      chatId: e.target.chatId,
      threadKey,
      accountId: threadAccount,
    };
    if (!isGroup && e.text.trim().toLowerCase() === "/new") {
      await archiveThread(db, k);
      await reply("newConversation");
      return;
    }

    const deviceCommand = !isGroup && threadAccount !== null ? parseDeviceCommand(e.text) : null;
    if (deviceCommand !== null) {
      await this.deviceCommand(row.orgId, accountId, deviceCommand.name, locale, replyText);
      return;
    }

    const conversationId = await this.ensureThreadConversation(row, accountId, e, k, reply);
    if (conversationId === undefined) return;
    const seq = await this.postInboundMessage(
      row.orgId,
      conversationId,
      accountId,
      threadAccount,
      connectionId,
      e,
      im,
      reply,
    );
    if (seq === undefined) return;
    // the reply target and its delivery, owed in one transaction (transactional outbox spec §8.1)
    await this.jobs.bind(row.orgId, conversationId, connectionId, replyTarget, seq);
  }

  private async ensureThreadConversation(
    row: { orgId: string; agentId: string },
    accountId: string,
    e: MessageEvent,
    k: ThreadKey,
    reply: (key: ChannelPhrase, cards?: ChannelCard[]) => Promise<void>,
  ): Promise<string | undefined> {
    const db = this.kdb.db;
    const existing = await findThread(db, k);
    if (existing !== undefined) return existing;
    let created: string;
    try {
      // bound to the person's IM default device, else their default (environments spec
      // §4.2 item 8); an anonymous sender's stays unbound (no sandbox)
      created = (
        await this.conversations.create(
          row.orgId,
          accountId,
          row.agentId,
          { im: true },
          { source: channelSource(e.target.chatType) },
        )
      ).id;
    } catch (err) {
      if (err instanceof ApiError && err.code === "agent.not_found") {
        await reply("agentUnavailable");
        return undefined;
      }
      throw err;
    }
    const conversationId = await insertThread(db, k, created);
    if (conversationId !== created) {
      // Another message in the same thread won the race; remove the empty conversation we just created.
      await db
        .deleteFrom("conversations")
        .where("id", "=", created)
        .where("org_id", "=", row.orgId)
        .where("last_seq", "=", "0")
        .execute();
    }
    return conversationId;
  }

  private async postInboundMessage(
    orgId: string,
    conversationId: string,
    accountId: string,
    threadAccount: string | null,
    connectionId: string,
    e: MessageEvent,
    im: ReturnType<typeof imSenderContext>,
    reply: (key: ChannelPhrase, cards?: ChannelCard[]) => Promise<void>,
  ): Promise<number | undefined> {
    try {
      const posted = await this.post(orgId, conversationId, accountId, {
        text: e.text,
        clientMessageId: `${connectionId}:${e.messageId}`,
        // run context spec §7: an anonymous guest is named by their IM profile name; a bound
        // person by their account's name (the kernel reads it)
        ...(threadAccount === null &&
          e.sender.displayName !== undefined && { senderName: e.sender.displayName }),
        im,
      });
      // best-effort (batch 5 review m4): a failed note must not fail the job before the thread
      // is bound for the agent's reply below
      if (posted.skillNotRun) {
        await reply("skillNotRun").catch((err: unknown) =>
          this.log.warn("cannot send the skill-not-run note", {
            connectionId,
            messageId: e.messageId,
            err,
          }),
        );
      }
      return posted.event.seq;
    } catch (err) {
      // a project skill the project cannot serve now: say why, post nothing (project root §4.6)
      if (err instanceof ApiError && err.code === "skill.project_unavailable") {
        await reply(projectSkillPhrase(err));
        return undefined;
      }
      // The agent is no longer available to this user; treat the conversation as absent.
      if (err instanceof ApiError && err.code === "conversation.not_found") {
        await reply("agentUnavailable");
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Direct-message `/device` (environments spec §4.2 item 8): lists the person's usable devices,
   * or with a name sets the IM default their next new conversation is bound to. The name matches
   * case-insensitively against each label (`deviceLabel`); the default device also answers to
   * its zh or en "Personal" label (`PERSONAL` in devices/label.ts).
   */
  private async deviceCommand(
    orgId: string,
    accountId: string,
    name: string | null,
    locale: ChannelLocale,
    replyText: (text: string) => Promise<void>,
  ): Promise<void> {
    const { items, defaultId } = await this.devices.list(orgId, accountId);
    const usable = items.filter((v) => v.available);
    const labelOf = (v: DeviceView) => deviceLabel(v, locale);
    const current = (await this.devices.imDefault(orgId, accountId)) ?? defaultId;
    const list = usable
      .map((v) => `- ${labelOf(v)}${v.id === current ? phrase("deviceCurrent", locale) : ""}`)
      .join("\n");
    const fill = (key: ChannelPhrase, vars: Record<string, string>) =>
      phrase(key, locale).replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
    if (usable.length === 0) return replyText(phrase("deviceNone", locale));
    if (name === null) return replyText(fill("deviceList", { list }));
    const wanted = name.toLowerCase();
    const is = (v: DeviceView) => labelOf(v).toLowerCase() === wanted;
    // a name the person gave wins over a generated label, and both over the default's aliases
    const hit =
      usable.find((v) => v.name !== null && is(v)) ??
      usable.find(is) ??
      usable.find((v) => v.isDefault && DEFAULT_DEVICE_ALIASES.includes(wanted));
    if (hit === undefined) {
      const unavailable = items.find((v) => !v.available && is(v));
      if (unavailable !== undefined) {
        return replyText(fill("deviceUnavailable", { name: labelOf(unavailable), list }));
      }
      return replyText(fill("deviceUnknown", { name, list }));
    }
    try {
      await this.devices.setImDefault(orgId, accountId, hit.id);
    } catch (err) {
      // deleted or made unusable since the list was read
      if (err instanceof ApiError && err.code.startsWith("device.")) {
        return replyText(fill("deviceUnknown", { name, list }));
      }
      throw err;
    }
    return replyText(fill("deviceSwitched", { name: labelOf(hit) }));
  }

  /**
   * Posts the person's message: `/name args` as a skill invocation when the kernel accepts it, else
   * as typed (phase D spec §9). A retry of the job finds the first write by `clientMessageId`
   * either way (an invocation input returns the written event before resolving the skill).
   * `skillNotRun`: the skill was found but refused with `validation_failed` (too long), so the
   * person is told it did not run (batch 4 review m2); an unknown command stays silent.
   */
  private async post(
    orgId: string,
    conversationId: string,
    accountId: string,
    input: { text: string; clientMessageId: string; senderName?: string; im: ImSenderContext },
  ): Promise<{ event: ConversationEvent; skillNotRun: boolean }> {
    const cmd = parseSlashCommand(input.text.trimStart());
    let skillNotRun = false;
    if (cmd !== null) {
      try {
        const event = await this.conversations.postUserMessage(orgId, conversationId, accountId, {
          ...input,
          text: cmd.args,
          skill: { name: cmd.name },
        });
        return { event, skillNotRun };
      } catch (err) {
        if (
          !(err instanceof ApiError) ||
          (err.code !== "skill.not_invocable" && err.code !== "validation_failed")
        ) {
          throw err;
        }
        if (err.code === "validation_failed") {
          skillNotRun = true;
          this.log.info("IM skill invocation posted as text", {
            conversationId,
            skill: cmd.name,
            reason: err.message,
          });
        }
      }
    }
    const event = await this.conversations.postUserMessage(orgId, conversationId, accountId, input);
    return { event, skillNotRun };
  }

  /**
   * 第 3 步：发言人（或卡片点击者）→ 账号。按 `<插件>:<租户>` + externalId 纯查找，且须是该组织的活跃成员；
   * 否则按连接的未绑定策略回复（绑定卡片只发在私聊里）并返回 undefined。
   * `threadAccount` 为话题行记的账号（匿名访客为 null）。
   */
  async resolveSpeaker(
    connectionId: string,
    row: ChannelConnectionRow,
    sender: InboundSender,
    isGroup: boolean,
    locale: ChannelLocale,
    reply: (key: ChannelPhrase, cards?: ChannelCard[]) => Promise<void>,
  ): Promise<{ accountId: string; threadAccount: string | null } | undefined> {
    const source = `${row.plugin}:${sender.tenantId}`;
    const bound = await this.external.findAccount(source, sender.externalId);
    if (bound !== undefined && (await this.isActiveMember(row.orgId, bound))) {
      return { accountId: bound, threadAccount: bound };
    }
    // 外部租户的人（外部联系人、共享频道里的其他企业，或连接还没有租户）只能绑定，不按匿名访客处理
    const external = row.tenantId === null || sender.tenantId !== row.tenantId;
    if (row.unboundPolicy === "anonymous" && !external) {
      if (!(await this.agentVisibleToOrg(row.orgId, row.agentId))) {
        await reply("anonymousNotAllowed");
        return undefined;
      }
      return { accountId: await this.guests.ensure(row.orgId), threadAccount: null };
    }
    if (bound !== undefined) {
      await reply("notMember");
      return undefined;
    }
    if (isGroup) {
      await reply("bindInDm");
      return undefined;
    }
    let url: string;
    try {
      url = await this.binding.createBindToken({
        connectionId,
        identity: {
          source,
          externalId: sender.externalId,
          tenantId: sender.tenantId,
          emailVerified: false,
          // 绑定确认页显示平台给的显示名（没有时用 externalId）
          displayName: sender.displayName?.trim() || sender.externalId,
        },
      });
    } catch (err) {
      this.log.warn("cannot create channel bind link", { connectionId, err });
      await reply("bindUnavailable");
      return undefined;
    }
    const bindText = phrase("bindPrompt", locale, productName(this.config.get()));
    await reply("bindPrompt", [{ kind: "bind", url, text: bindText }]);
    return undefined;
  }

  /** 账号是该组织成员且账号未停用。 */
  private async isActiveMember(orgId: string, accountId: string): Promise<boolean> {
    const r = await this.kdb
      .selectFrom("memberships")
      .innerJoin("accounts", "accounts.id", "memberships.account_id")
      .select("memberships.role")
      .where("memberships.org_id", "=", orgId)
      .where("memberships.account_id", "=", accountId)
      .where("accounts.status", "=", "active")
      .executeTakeFirst();
    return r !== undefined;
  }

  /** 连接绑定的 agent 未删除且可见范围为「全组织」（匿名访客只能用这种 agent）。 */
  private async agentVisibleToOrg(orgId: string, agentId: string): Promise<boolean> {
    const r = await this.kdb
      .selectFrom("agents")
      .where("agents.is_direct", "=", false)
      .select("id")
      .where("id", "=", agentId)
      .where("org_id", "=", orgId)
      .where("visibility", "=", "org")
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return r !== undefined;
  }
}

/** `/device` or `/device <name>` (the exact command word, case-insensitive); anything else is null. */
function parseDeviceCommand(text: string): { name: string | null } | null {
  const m = /^\/device(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (m === null) return null;
  const name = m[1]?.trim();
  return { name: name ? name : null };
}
