import { randomUUID } from "node:crypto";
import {
  type ConversationTarget,
  type ConversationTargetCall,
  type ConversationTargetInfo,
  CtxReadError,
  type ExternalConversationState,
  type ExternalEvent,
  type LocalizedName,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { issuePersonHandle, revokePersonHandle } from "../../device-access/person-handles.js";
import { ConversationDevices } from "../../devices/conversation-devices.js";
import { DeviceProjectsService } from "../../devices/device-projects.service.js";
import { DevicesModule } from "../../devices/devices.module.js";
import { ApiError } from "../../errors.js";
import { ExtensionDisplayNames } from "../../extensions/display-name.js";
import { ExtensionsModule } from "../../extensions/extensions.module.js";
import { ExtensionPointDefaults, type PointProvider } from "../../extensions/point-defaults.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { LockService } from "../../infra/lock/lock.service.js";
import { OutboxService } from "../../infra/outbox/outbox.service.js";
import { QueueModule } from "../../infra/queue/queue.module.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";
import { untilAborted } from "../../until-aborted.js";
import { type ConversationView, toView, viewColumns } from "../conversations.service.js";
import {
  type AppendEvent,
  type ConversationBusMessage,
  conversationTopic,
  type EventBus,
  EventLog,
  EventLogModule,
} from "../event-log.js";
import type { ConversationEvent } from "../events.js";
import { userMessageIdemKey } from "../idem-keys.js";
import { ConversationTargetInfoSchema } from "./external.schemas.js";
import {
  conversationIdOf,
  EXTERNAL_CALLS_QUEUE,
  type ExternalCallJobData,
  externalCallJob,
  type OwnedExternal,
  ownedExternal,
  TARGET_POINT,
} from "./external-calls.js";
import { EXTERNAL_CONVERSATIONS_BACKEND } from "./token.js";

/** One target the new conversation page lists (`GET …/conversation-targets`). */
export interface ConversationTargetItem {
  /** The extension that provides it. */
  extension: string;
  /** The extension's name for people (its English display name, else its id). */
  label: string;
  /** The extension's display name, for `lib/extension-label.ts`; null when it has none. */
  displayName: LocalizedName | null;
  target: ConversationTargetInfo;
}

/** A first message that starts an external conversation (`POST …/conversations/first-message`). */
export interface ExternalFirstMessage {
  extension: string;
  targetKey: string;
  deviceId?: string;
  project?: string;
  model?: string;
  effort?: string;
  mode?: string;
  text: string;
  clientMessageId: string;
  /** The sender's UI language: the language of the stored target label. */
  locale?: "zh" | "en";
}

/** What the first message answers (as for a chat conversation). */
export interface ExternalCreated {
  conversation: ConversationView;
  event: ConversationEvent;
  events: ConversationEvent[];
  created: boolean;
}

/** The longest title an external conversation takes from its first prompt (characters). */
export const EXTERNAL_TITLE_CHARS = 80;

/** What a failed turn says when a call could not reach the target within its retries. */
export const TARGET_UNAVAILABLE_TEXT = "The local agent is unavailable";

const notFound = () => new ApiError("conversation.not_found", "Conversation not found");
const targetUnavailable = (why: string) =>
  new ApiError("conversation.target_unavailable", `The conversation target is unavailable: ${why}`);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The idempotency key of an event a target appends: its own id (an activity's per status). */
function externalIdemKey(e: ExternalEvent): string | undefined {
  switch (e.type) {
    case "external_message":
      return `external-message:${e.payload.messageId}`;
    case "external_activity":
      return `external-activity:${e.payload.activityId}:${e.payload.status}`;
    case "external_request":
      return `external-request:${e.payload.requestId}`;
    case "external_turn":
      return undefined;
  }
}

/**
 * The event as stored: rebuilt from its type's known fields only, whatever else the target's
 * object carried (`parseExternalEvents` already drops unknown keys; this is the kernel's own
 * projection, so nothing an extension adds reaches the log).
 */
function projectExternal(e: ExternalEvent): ExternalEvent {
  switch (e.type) {
    case "external_message": {
      const { messageId, text } = e.payload;
      return { type: e.type, payload: { messageId, role: "assistant", text } };
    }
    case "external_activity": {
      const { activityId, title, detail, status } = e.payload;
      return {
        type: e.type,
        payload: { activityId, title, ...(detail !== undefined && { detail }), status },
      };
    }
    case "external_request": {
      const { requestId, title, detail } = e.payload;
      const options = e.payload.options.map((o) => ({
        id: o.id,
        label: { zh: o.label.zh, en: o.label.en },
      }));
      return {
        type: e.type,
        payload: { requestId, title, ...(detail !== undefined && { detail }), options },
      };
    }
    case "external_turn": {
      const { state, error } = e.payload;
      return { type: e.type, payload: { state, ...(error !== undefined && { error }) } };
    }
  }
}

const answerIdemKey = (requestId: string) => `external-answer:${requestId}`;

/** The lock the deliveries of one conversation's messages take turns on (no `:`). */
const deliveryLockKey = (conversationId: string) => `external-calls-${conversationId}`;
/** The lifetime of a delivery lock without renewal (renewed while held). */
const DELIVERY_LOCK_TTL_MS = 30_000;

/** The first prompt as a title: trimmed, cut to {@link EXTERNAL_TITLE_CHARS} characters. */
const titleOf = (text: string): string | null => {
  const t = Array.from(text.trim()).slice(0, EXTERNAL_TITLE_CHARS).join("").trim();
  return t === "" ? null : t;
};

/**
 * External conversations (local agents spec Part 2, calls 6, 7, 10a, 11): conversations a person
 * holds with a `conversation-target@1` target (a local agent on their device) instead of an agent.
 * The kernel log mirrors them; the kernel never runs a model on them.
 *
 * - **Targets** ({@link targets}): each serving provider's `targets()` for the person.
 * - **Writes** ({@link createWithMessage}, {@link send}, {@link answer}, {@link stop}): the
 *   person's message or answer is written to the log and the target call is owed through the
 *   outbox in the same transaction (`cap-external-calls`), at least once.
 * - **Delivery** ({@link deliver}, the worker's `ExternalCallsProcessor`): `start` and `send` go
 *   strictly by `deliverySeq` after `external_delivered_seq`; the cursor moves in the transaction
 *   that marks a message delivered, which also owes the next one. A call that keeps failing (the
 *   target errors or no longer serves the org) is dropped after its retries with an
 *   `external_turn` `failed` in the log.
 * - **Mirror** (`ctx.conversations.appendExternal` / `setExternalState` / `streamExternalText`):
 *   only the providing extension, on its own conversations, in their org.
 *
 * Every target call carries a person handle the kernel issued for the conversation's owner (bound
 * to the conversation's device), revoked when the call settles.
 */
@Injectable()
export class ExternalConversationsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(EventLog)
    private readonly eventLog: Pick<
      EventLog,
      "appendIn" | "appendInReport" | "notify" | "publishChanged" | "findByIdem"
    >,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<ExtensionPointDefaults, "providersFor" | "providerOf" | "serves">,
    @Inject(ExtensionDisplayNames)
    private readonly displayNames: Pick<ExtensionDisplayNames, "many">,
    @Inject(ConversationDevices) private readonly devices: Pick<ConversationDevices, "forNew">,
    @Inject(DeviceProjectsService)
    private readonly projects: Pick<DeviceProjectsService, "resolveForBinding">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(LockService) private readonly locks: Pick<LockService, "acquire">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    // Optional: the Redis-free CLI has no bus; a partial text is a hint whose loss is harmless
    @Optional() @Inject(KERNEL_BUS) private readonly bus: EventBus | undefined,
  ) {}

  // ---- targets ----

  /**
   * The targets `accountId` can start an external conversation with: every provider serving the
   * point in the org, asked within `tools.timeoutMs`; a provider that fails, times out or answers
   * nothing usable is left out (logged), a target that does not parse too.
   */
  async targets(orgId: string, accountId: string): Promise<ConversationTargetItem[]> {
    const { providers } = await this.points.providersFor<ConversationTarget>(orgId, TARGET_POINT);
    const names = await this.displayNames.many(providers.map((p) => p.extension));
    const lists = await Promise.all(
      providers.map(async (p) => {
        try {
          const raw = await this.call(p, { orgId, accountId }, (a) => p.impl.targets(a));
          return { p, targets: this.validTargets(p.extension, raw) };
        } catch (err) {
          this.log.warn("conversation target provider left out of the list", {
            orgId,
            plugin: p.extension,
            err: errMsg(err),
          });
          return null;
        }
      }),
    );
    return lists.flatMap((l) => {
      if (l === null) return [];
      const displayName = names.get(l.p.extension) ?? null;
      return l.targets.map((target) => ({
        extension: l.p.extension,
        label: displayName?.en || l.p.extension,
        displayName,
        target,
      }));
    });
  }

  /** The targets of one provider's answer that parse, each key once. */
  private validTargets(extension: string, raw: unknown): ConversationTargetInfo[] {
    if (!Array.isArray(raw)) throw new TypeError("targets() did not return an array");
    const out: ConversationTargetInfo[] = [];
    const seen = new Set<string>();
    for (const t of raw) {
      const parsed = ConversationTargetInfoSchema.safeParse(t);
      if (!parsed.success || seen.has(parsed.data.key)) {
        this.log.warn("conversation target left out: not a valid target or a repeated key", {
          plugin: extension,
          ...(parsed.success
            ? { key: parsed.data.key }
            : { problem: parsed.error.issues[0]?.message }),
        });
        continue;
      }
      seen.add(parsed.data.key);
      out.push(parsed.data as ConversationTargetInfo);
    }
    return out;
  }

  /**
   * One call to a provider within `tools.timeoutMs`, with a person handle for `who` (bound to
   * `who.deviceId` when given; null binds it to no device) that is revoked once the call settles.
   */
  private async call<T>(
    provider: PointProvider<ConversationTarget>,
    who: { orgId: string; accountId: string; deviceId?: string | null },
    fn: (a: ConversationTargetCall) => Promise<T>,
    outer?: AbortSignal,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(this.config.get().tools.timeoutMs);
    const signal = outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
    const person = issuePersonHandle(who.orgId, who.accountId, who.deviceId);
    try {
      return await untilAborted(
        Promise.resolve().then(() =>
          fn({
            orgId: who.orgId,
            accountId: who.accountId,
            person,
            config: provider.config,
            signal,
          }),
        ),
        signal,
      );
    } finally {
      revokePersonHandle(person);
    }
  }

  // ---- the person's writes ----

  /**
   * Creates an external conversation with its first message: the target must be listed by its
   * provider serving the org now (`conversation.target_unavailable`), and a chosen device must be
   * one the target lists. The device and project bind as for a chat conversation. Writes the row
   * (`kind = 'external'`, the title from the prompt), the `external_user_message` (deliverySeq 1)
   * and the owed `start` in one transaction; a retry with the same `clientMessageId` answers with
   * the conversation it created (`created: false`).
   */
  async createWithMessage(
    orgId: string,
    accountId: string,
    req: ExternalFirstMessage,
  ): Promise<ExternalCreated> {
    if (req.text.trim() === "")
      throw new ApiError("validation_failed", "A local agent's first message needs text");
    const prior = await this.findCreated(orgId, accountId, req);
    if (prior) return prior;
    const provider = await this.points.providerOf<ConversationTarget>(
      orgId,
      TARGET_POINT,
      req.extension,
    );
    if (!provider) throw targetUnavailable("its extension does not serve the organization");
    const deviceId = await this.devices.forNew(
      orgId,
      accountId,
      req.deviceId === undefined ? {} : { deviceId: req.deviceId },
    );
    let listed: ConversationTargetInfo[];
    try {
      listed = this.validTargets(
        req.extension,
        // the handle reaches only the device the conversation will be bound to
        await this.call(provider, { orgId, accountId, deviceId }, (a) => provider.impl.targets(a)),
      );
    } catch (err) {
      this.log.warn("conversation target did not list its targets", {
        orgId,
        plugin: req.extension,
        err: errMsg(err),
      });
      throw targetUnavailable("its extension did not answer");
    }
    const target = listed.find((t) => t.key === req.targetKey);
    if (!target) throw targetUnavailable("its extension does not list it");
    if (req.deviceId !== undefined && !target.devices.some((d) => d.deviceId === req.deviceId))
      throw targetUnavailable("it is not added on that device");
    const label = target.label[req.locale ?? "en"] || target.label.en || req.targetKey;
    const id = randomUUID();
    let event: ConversationEvent | undefined;
    try {
      event = await this.createIn({ id, orgId, accountId, deviceId, label }, req);
    } catch (e) {
      // a concurrent first send with this id created it while this one resolved the binding
      if (!(e instanceof ApiError)) throw e;
      const raced = await this.findCreated(orgId, accountId, req);
      if (!raced) throw e;
      return raced;
    }
    if (!event) {
      const raced = await this.findCreated(orgId, accountId, req);
      if (!raced) throw new ApiError("conflict", "The conversation is being created; retry");
      return raced;
    }
    await this.eventLog.notify(id, event.seq);
    return { conversation: await this.view(orgId, id), event, events: [event], created: true };
  }

  /** The row, its first message and the owed `start` (undefined: a concurrent retry was first). */
  @Transactional({ propagation: "requires_new" })
  private async createIn(
    conv: { id: string; orgId: string; accountId: string; deviceId: string | null; label: string },
    req: ExternalFirstMessage,
  ): Promise<ConversationEvent | undefined> {
    const { id, orgId, accountId, deviceId } = conv;
    let project: { name: string; path: string } | undefined;
    if (req.project !== undefined) {
      if (deviceId === null)
        throw new ApiError(
          "device.projects_unsupported",
          "This conversation has no device, so it cannot be bound to a project; choose one of your devices, or start it without a project",
        );
      project = await this.projects.resolveForBinding(orgId, deviceId, accountId, req.project);
    }
    const title = titleOf(req.text);
    const row = await this.db
      .insertInto("conversations")
      .values({
        id,
        org_id: orgId,
        kind: "external",
        agent_id: null,
        account_id: accountId,
        device_id: deviceId,
        project_name: project?.name ?? null,
        project_path: project?.path ?? null,
        title,
        title_source: title === null ? null : "generated",
        create_request_id: req.clientMessageId,
        source: "web",
        external: JSON.stringify({
          extension: req.extension,
          targetKey: req.targetKey,
          label: conv.label,
        }),
      })
      .onConflict((oc) =>
        oc
          .columns(["org_id", "account_id", "create_request_id"])
          .where("create_request_id", "is not", null)
          .doNothing(),
      )
      .returning("id")
      .executeTakeFirst();
    if (!row) return undefined;
    const [event] = await this.eventLog.appendIn(id, [
      {
        type: "external_user_message",
        idemKey: userMessageIdemKey(req.clientMessageId),
        payload: { messageId: randomUUID(), text: req.text, interrupt: false, deliverySeq: 1 },
      },
    ]);
    const options = {
      ...(req.model !== undefined && { model: req.model }),
      ...(req.effort !== undefined && { effort: req.effort }),
      ...(req.mode !== undefined && { mode: req.mode }),
    };
    await this.outbox.add(
      externalCallJob({ orgId, conversationId: id, call: "start", seq: 1, options }),
    );
    return event;
  }

  /**
   * What an earlier first message with this `clientMessageId` created; the id used for another
   * conversation (another kind or target) → `conflict`.
   */
  private async findCreated(
    orgId: string,
    accountId: string,
    req: ExternalFirstMessage,
  ): Promise<ExternalCreated | null> {
    const row = await this.db
      .selectFrom("conversations")
      .select(viewColumns())
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("create_request_id", "=", req.clientMessageId)
      .executeTakeFirst();
    if (!row) return null;
    if (
      row.kind !== "external" ||
      row.external?.extension !== req.extension ||
      row.external.targetKey !== req.targetKey
    )
      throw new ApiError(
        "conflict",
        "This clientMessageId was already used for another conversation",
      );
    const event = await this.eventLog.findByIdem(row.id, userMessageIdemKey(req.clientMessageId));
    if (!event) return null;
    return { conversation: toView(row), event, events: [event], created: false };
  }

  private async view(orgId: string, id: string): Promise<ConversationView> {
    return toView(
      await this.db
        .selectFrom("conversations")
        .select(viewColumns())
        .where("id", "=", id)
        .where("org_id", "=", orgId)
        .executeTakeFirstOrThrow(),
    );
  }

  /**
   * The person's external conversation, if `conversationId` is one (null: another kind, or not
   * theirs: the caller treats it as any conversation).
   */
  find(orgId: string, conversationId: string, accountId: string): Promise<OwnedExternal | null> {
    return ownedExternal(this.db.db, this.points, orgId, conversationId, accountId);
  }

  /** {@link find} for a write: not an external conversation of theirs → not found; not served → unavailable. */
  private async writableExternal(
    orgId: string,
    conversationId: string,
    accountId: string,
  ): Promise<OwnedExternal> {
    const ext = await this.find(orgId, conversationId, accountId);
    if (!ext) throw notFound();
    if (!ext.serves) throw targetUnavailable("its extension does not serve the organization");
    return ext;
  }

  /**
   * A later message (`POST …/messages` on an external conversation): written as an
   * `external_user_message` with the next `deliverySeq`, `send` owed in the same transaction. A
   * retry with the same `clientMessageId` answers with the message it wrote and owes nothing.
   */
  async send(
    orgId: string,
    conversationId: string,
    accountId: string,
    input: { text: string; interrupt: boolean; clientMessageId?: string },
  ): Promise<ConversationEvent> {
    if (input.text.trim() === "")
      throw new ApiError("validation_failed", "A message to a local agent needs text");
    await this.writableExternal(orgId, conversationId, accountId);
    const { event, fresh } = await this.sendIn(orgId, conversationId, input);
    if (fresh) await this.eventLog.notify(conversationId, event.seq);
    return event;
  }

  @Transactional()
  private async sendIn(
    orgId: string,
    conversationId: string,
    input: { text: string; interrupt: boolean; clientMessageId?: string },
  ): Promise<{ event: ConversationEvent; fresh: boolean }> {
    // the row lock orders the delivery seqs (and the delivery's cursor move, which takes it too)
    await this.lockLive(orgId, conversationId);
    const { max } = await this.db
      .selectFrom("conversation_events")
      .select(sql<string | null>`max((payload->>'deliverySeq')::bigint)`.as("max"))
      .where("conversation_id", "=", conversationId)
      .where("org_id", "=", orgId)
      .where("type", "=", "external_user_message")
      .executeTakeFirstOrThrow();
    const seq = Number(max ?? 0) + 1;
    const r = await this.eventLog.appendInReport(conversationId, [
      {
        type: "external_user_message",
        ...(input.clientMessageId !== undefined && {
          idemKey: userMessageIdemKey(input.clientMessageId),
        }),
        payload: {
          messageId: randomUUID(),
          text: input.text,
          interrupt: input.interrupt,
          deliverySeq: seq,
        },
      },
    ]);
    const event = r.events[0] as ConversationEvent;
    const fresh = r.fresh[0] === true;
    if (fresh) await this.outbox.add(externalCallJob({ orgId, conversationId, call: "send", seq }));
    return { event, fresh };
  }

  /**
   * The person's answer to a target's `external_request`: `external_request_answered` written once
   * (a second answer → 409 `conversation.request_answered`), `answer` owed. An unknown request →
   * 404 `conversation.request_not_found`; an option it does not offer → 400.
   */
  async answer(
    orgId: string,
    conversationId: string,
    accountId: string,
    requestId: string,
    optionId: string,
  ): Promise<ConversationEvent> {
    await this.writableExternal(orgId, conversationId, accountId);
    const event = await this.answerIn(orgId, conversationId, accountId, requestId, optionId);
    await this.eventLog.notify(conversationId, event.seq);
    return event;
  }

  @Transactional()
  private async answerIn(
    orgId: string,
    conversationId: string,
    accountId: string,
    requestId: string,
    optionId: string,
  ): Promise<ConversationEvent> {
    await this.lockLive(orgId, conversationId);
    const req = await this.db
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
    const options = (req.payload as { options: { id: string }[] }).options;
    if (!options.some((o) => o.id === optionId))
      throw new ApiError("validation_failed", "The request does not offer that option", [
        { path: ["optionId"], message: "not one of the request's options" },
      ]);
    const r = await this.eventLog.appendInReport(conversationId, [
      {
        type: "external_request_answered",
        idemKey: answerIdemKey(requestId),
        payload: { requestId, optionId, byAccountId: accountId },
      },
    ]);
    if (r.fresh[0] !== true)
      throw new ApiError("conversation.request_answered", "The request was already answered");
    await this.outbox.add(
      externalCallJob({ orgId, conversationId, call: "answer", requestId, optionId }),
    );
    return r.events[0] as ConversationEvent;
  }

  /** Stop (`POST …/abort` on an external conversation): `stop` owed. */
  async stop(orgId: string, conversationId: string, accountId: string): Promise<void> {
    await this.writableExternal(orgId, conversationId, accountId);
    await this.stopIn(orgId, conversationId);
  }

  @Transactional()
  private async stopIn(orgId: string, conversationId: string): Promise<void> {
    const seq = await this.lockLive(orgId, conversationId);
    await this.outbox.add(externalCallJob({ orgId, conversationId, call: "stop", seq }));
  }

  /** Locks the live external conversation's row; returns its last event seq. */
  private async lockLive(orgId: string, conversationId: string): Promise<number> {
    const row = await this.db
      .selectFrom("conversations")
      .select("last_seq")
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .where("kind", "=", "external")
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    return Number(row.last_seq);
  }

  // ---- delivery (the worker's `ExternalCallsProcessor`) ----

  /**
   * One owed call. `start` / `send` go one at a time per conversation (a lock, waited for), and
   * only when their `deliverySeq` is the next after the conversation's cursor: an earlier one is a
   * repeat (done), a later one waits (the delivery of the one before owes it again). `answer` and
   * `stop` wait for the start. Only `deleted` goes to
   * a deleted conversation. A provider that does not serve the org, or a call that fails, fails
   * the job (retried); on the `last` attempt the call is dropped (logged) and, but for `deleted`,
   * the log gets an `external_turn` `failed`.
   */
  async deliver(d: ExternalCallJobData, last: boolean, signal: AbortSignal): Promise<void> {
    if (d.call !== "start" && d.call !== "send") return this.deliverOne(d, last, signal);
    // the deliveries of one conversation's messages take turns (each reads the cursor under the
    // lock), so a message owed twice (its own job and a chained one) reaches the target once
    const lock = await this.locks.acquire(deliveryLockKey(d.conversationId), {
      ttlMs: DELIVERY_LOCK_TTL_MS,
      waitMs: this.config.get().tools.timeoutMs + DELIVERY_LOCK_TTL_MS,
      signal,
    });
    if (!lock) {
      // another delivery of the conversation held it all along: it delivers this message or
      // owes it when done; a retry looks again
      if (last) return;
      throw new Error("another delivery of the conversation is in progress");
    }
    try {
      await this.deliverOne(d, last, AbortSignal.any([signal, lock.lost]));
    } finally {
      await lock.release();
    }
  }

  private async deliverOne(
    d: ExternalCallJobData,
    last: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const conv = await this.db
      .selectFrom("conversations")
      .select([
        "account_id",
        "device_id",
        "project_name",
        "project_path",
        "external",
        "external_delivered_seq",
        "deleted_at",
      ])
      .where("id", "=", d.conversationId)
      .where("org_id", "=", d.orgId)
      .where("kind", "=", "external")
      .executeTakeFirst();
    const fields = { orgId: d.orgId, conversationId: d.conversationId, call: d.call };
    if (!conv || conv.external === null) {
      this.log.warn("external call dropped: the conversation is gone", fields);
      return;
    }
    if (d.call !== "deleted" && conv.deleted_at !== null) return;
    const cursor = Number(conv.external_delivered_seq);
    const seq = d.seq ?? 0;
    let message: { messageId: string; text: string; interrupt: boolean } | undefined;
    if (d.call === "start" || d.call === "send") {
      if (seq <= cursor) return;
      if (seq > cursor + 1) {
        this.log.info("external send waits for the one before it", { ...fields, seq, cursor });
        return;
      }
      message = await this.userMessage(d.orgId, d.conversationId, seq);
      if (!message) {
        this.log.error("external call dropped: its message is not in the log", { ...fields, seq });
        return;
      }
    }
    const ext = conv.external;
    try {
      if ((d.call === "answer" || d.call === "stop") && cursor < 1)
        throw new Error("the conversation's start is not delivered yet");
      const provider = await this.points.providerOf<ConversationTarget>(
        d.orgId,
        TARGET_POINT,
        ext.extension,
      );
      if (!provider)
        throw new Error(`${ext.extension} does not serve conversation-target@1 in the org`);
      const who = { orgId: d.orgId, accountId: conv.account_id, deviceId: conv.device_id };
      const at = { conversationId: d.conversationId, deviceId: conv.device_id };
      await this.call(
        provider,
        who,
        (a) => {
          switch (d.call) {
            case "start": {
              const m = message as NonNullable<typeof message>;
              return provider.impl.start({
                ...a,
                ...at,
                targetKey: ext.targetKey,
                project:
                  conv.project_name !== null && conv.project_path !== null
                    ? { name: conv.project_name, path: conv.project_path }
                    : null,
                ...d.options,
                text: m.text,
                messageId: m.messageId,
              });
            }
            case "send": {
              const m = message as NonNullable<typeof message>;
              return provider.impl.send({
                ...a,
                ...at,
                text: m.text,
                messageId: m.messageId,
                interrupt: m.interrupt,
              });
            }
            case "answer":
              return provider.impl.answer({
                ...a,
                ...at,
                requestId: d.requestId ?? "",
                optionId: d.optionId ?? "",
              });
            case "stop":
              return provider.impl.stop({ ...a, ...at });
            case "deleted":
              return provider.impl.deleted({ ...a, ...at });
          }
        },
        signal,
      );
    } catch (err) {
      if (!last) throw err;
      this.log.error("external call dropped after its retries", {
        ...fields,
        seq,
        err: errMsg(err),
      });
      if (d.call === "deleted") return;
      const toSeq = await this.dropIn(d, seq);
      if (toSeq !== null) await this.eventLog.notify(d.conversationId, toSeq);
      await this.eventLog.publishChanged(d.conversationId, "external_state");
      return;
    }
    if (d.call === "start" || d.call === "send") await this.markDelivered(d, seq);
  }

  /** The `external_user_message` of `deliverySeq`, as the target receives it. */
  private async userMessage(
    orgId: string,
    conversationId: string,
    deliverySeq: number,
  ): Promise<{ messageId: string; text: string; interrupt: boolean } | undefined> {
    const row = await this.db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conversationId)
      .where("org_id", "=", orgId)
      .where("type", "=", "external_user_message")
      .where(sql<number>`(payload->>'deliverySeq')::bigint`, "=", deliverySeq)
      .executeTakeFirst();
    return row?.payload as { messageId: string; text: string; interrupt: boolean } | undefined;
  }

  /**
   * Marks message `seq` delivered: the cursor moves to it (only from `seq - 1`), then, under the
   * row lock that move took (a send takes it before choosing its seq), the next message, if one is
   * written, is owed again under `-next`: its own job may have run and waited before this commit.
   */
  @Transactional()
  private async markDelivered(d: ExternalCallJobData, seq: number): Promise<boolean> {
    const moved = await this.db
      .updateTable("conversations")
      .set({ external_delivered_seq: seq })
      .where("id", "=", d.conversationId)
      .where("org_id", "=", d.orgId)
      .where("external_delivered_seq", "=", String(seq - 1))
      .executeTakeFirst();
    if (Number(moved.numUpdatedRows) === 0) return false;
    if (await this.userMessage(d.orgId, d.conversationId, seq + 1))
      await this.outbox.add(
        externalCallJob(
          { orgId: d.orgId, conversationId: d.conversationId, call: "send", seq: seq + 1 },
          "next",
        ),
      );
    return true;
  }

  /**
   * A call dropped after its retries: a dropped `start` / `send` still moves the cursor (the next
   * message is not held behind it); the log gets an `external_turn` `failed` and the state goes
   * back to `idle`. Returns the seq to notify (null: nothing written).
   */
  @Transactional()
  private async dropIn(d: ExternalCallJobData, seq: number): Promise<number | null> {
    if (d.call === "start" || d.call === "send") await this.markDelivered(d, seq);
    const row = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", d.conversationId)
      .where("org_id", "=", d.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) return null;
    await this.db
      .updateTable("conversations")
      .set({ external_state: "idle" })
      .where("id", "=", d.conversationId)
      .where("org_id", "=", d.orgId)
      .execute();
    const [event] = await this.eventLog.appendIn(d.conversationId, [
      { type: "external_turn", payload: { state: "failed", error: TARGET_UNAVAILABLE_TEXT } },
    ]);
    return event?.seq ?? null;
  }

  // ---- the mirror (ctx.conversations, for the providing extension) ----

  /**
   * `ctx.conversations.appendExternal` of `extension`: the events are copied, checked
   * (`parseExternalEvents`) and appended in one transaction, each idempotent by its own id (an
   * activity by id and status); refused (`CtxReadError`) unless the conversation is a live
   * external conversation of `extension` in `orgId` and `extension` serves the org.
   */
  async appendExternal(
    extension: string,
    args: { orgId: string; conversationId: string; events: unknown },
  ): Promise<void> {
    const conversationId = conversationIdOf(args);
    let events: ExternalEvent[];
    try {
      events = parseExternalEvents(structuredClone(args.events));
    } catch (e) {
      throw new CtxReadError("invalid_args", errMsg(e));
    }
    await this.assertServes(extension, args.orgId);
    if (events.length === 0) return;
    const toSeq = await this.appendIn(extension, args.orgId, conversationId, events);
    if (toSeq !== null) await this.eventLog.notify(conversationId, toSeq);
  }

  @Transactional()
  private async appendIn(
    extension: string,
    orgId: string,
    conversationId: string,
    events: ExternalEvent[],
  ): Promise<number | null> {
    await this.ownRow(extension, orgId, conversationId, true);
    const appends: AppendEvent[] = events.map((e) => {
      const idemKey = externalIdemKey(e);
      return { ...projectExternal(e), ...(idemKey !== undefined && { idemKey }) };
    });
    const r = await this.eventLog.appendInReport(conversationId, appends);
    const written = r.events.filter((_, i) => r.fresh[i] === true);
    return written.length === 0 ? null : Math.max(...written.map((e) => e.seq));
  }

  /** `ctx.conversations.setExternalState` of `extension` (refused as {@link appendExternal}). */
  async setExternalState(
    extension: string,
    args: { orgId: string; conversationId: string; state: unknown },
  ): Promise<void> {
    const conversationId = conversationIdOf(args);
    const state = args.state;
    if (typeof state !== "string" || !EXTERNAL_STATES.includes(state as ExternalConversationState))
      throw new CtxReadError("invalid_args", `state must be one of ${EXTERNAL_STATES.join(", ")}`);
    await this.assertServes(extension, args.orgId);
    const changed = await this.setStateIn(
      extension,
      args.orgId,
      conversationId,
      state as ExternalConversationState,
    );
    if (changed) await this.eventLog.publishChanged(conversationId, "external_state");
  }

  @Transactional()
  private async setStateIn(
    extension: string,
    orgId: string,
    conversationId: string,
    state: ExternalConversationState,
  ): Promise<boolean> {
    const current = await this.ownRow(extension, orgId, conversationId, true);
    if (current === state) return false;
    await this.db
      .updateTable("conversations")
      .set({ external_state: state })
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .execute();
    return true;
  }

  /**
   * `ctx.conversations.streamExternalText` of `extension` (the ctx checks the arguments): a bus
   * hint `external_delta` on the conversation's topic, never stored; dropped (logged) for a
   * conversation that is not a live one of `extension` in the org.
   */
  async streamExternalText(
    extension: string,
    args: { orgId: string; conversationId: string; messageId: string; text: string },
  ): Promise<void> {
    if (!this.bus) return;
    try {
      await this.assertServes(extension, args.orgId);
      await this.ownRow(extension, args.orgId, args.conversationId, false);
    } catch (err) {
      this.log.warn("external partial text dropped", {
        plugin: extension,
        orgId: args.orgId,
        conversationId: args.conversationId,
        err: errMsg(err),
      });
      return;
    }
    const msg: ConversationBusMessage = {
      kind: "external_delta",
      messageId: args.messageId,
      text: args.text,
    };
    try {
      await this.bus.publish(conversationTopic(args.conversationId), msg);
    } catch (err) {
      this.log.warn("external partial text publish failed", {
        conversationId: args.conversationId,
        err: errMsg(err),
      });
    }
  }

  /** Refuses an extension that does not serve the point in the org. */
  private async assertServes(extension: string, orgId: string): Promise<void> {
    if (!(await this.points.serves(orgId, TARGET_POINT, extension)))
      throw new CtxReadError(
        "org_disabled",
        `${extension} does not serve conversation-target@1 in the organization`,
      );
  }

  /**
   * The live external conversation of `extension` in `orgId` (row-locked when `lock`), its state;
   * anything else is `invalid_args`, alike for another extension's, another org's or none.
   */
  private async ownRow(
    extension: string,
    orgId: string,
    conversationId: string,
    lock: boolean,
  ): Promise<ExternalConversationState> {
    let q = this.db
      .selectFrom("conversations")
      .select("external_state")
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .where("kind", "=", "external")
      .where("deleted_at", "is", null)
      .where(sql<string>`external->>'extension'`, "=", extension);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row)
      throw new CtxReadError(
        "invalid_args",
        "conversationId is not a live external conversation of this extension in the organization",
      );
    return row.external_state;
  }
}

const EXTERNAL_STATES: readonly ExternalConversationState[] = [
  "running",
  "waiting",
  "idle",
  "ended",
];

/** What `ctx.conversations`' external methods call through (found at the time of use). */
export type ExternalConversationsBackend = Pick<
  ExternalConversationsService,
  "appendExternal" | "setExternalState" | "streamExternalText"
>;

const EXTERNAL_CALLS_QUEUE_MODULE = QueueModule.registerQueue(EXTERNAL_CALLS_QUEUE);

/**
 * External conversations on every role: the service (routes, the ctx mirror through
 * {@link EXTERNAL_CONVERSATIONS_BACKEND}) and the queue the outbox adds their calls to.
 */
@Module({
  imports: [ExtensionsModule, EventLogModule, DevicesModule, EXTERNAL_CALLS_QUEUE_MODULE],
  providers: [
    ExternalConversationsService,
    { provide: EXTERNAL_CONVERSATIONS_BACKEND, useExisting: ExternalConversationsService },
  ],
  exports: [
    ExternalConversationsService,
    EXTERNAL_CONVERSATIONS_BACKEND,
    EXTERNAL_CALLS_QUEUE_MODULE,
  ],
})
export class ExternalConversationsModule {}
