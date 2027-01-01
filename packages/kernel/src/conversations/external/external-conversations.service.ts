import {
  CtxReadError,
  type ExternalConversationState,
  type ExternalEvent,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { ConversationDevices } from "../../devices/conversation-devices.js";
import { DeviceProjectsService } from "../../devices/device-projects.service.js";
import { DevicesModule } from "../../devices/devices.module.js";
import { DialInRelay } from "../../dial-in/relay.js";
import { DialInRelayModule } from "../../dial-in/relay.module.js";
import { DeviceTargets } from "../../dial-in/targets.js";
import { ApiError } from "../../errors.js";
import {
  CapabilityAvailability,
  CapabilityAvailabilityModule,
} from "../../extensions/capability-availability.js";
import { ExtensionDisplayNames } from "../../extensions/display-name.js";
import { ExtensionsModule } from "../../extensions/extensions.module.js";
import { ExtensionPointDefaults } from "../../extensions/point-defaults.js";
import { decisionSessionAccountId, type Principal } from "../../identity/principal.js";
import { InboxItemsModule, InboxItemsService } from "../../inbox/inbox-items.service.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { LockService } from "../../infra/lock/lock.service.js";
import { OutboxService } from "../../infra/outbox/outbox.service.js";
import { QueueModule } from "../../infra/queue/queue.module.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import { InvalidationHints } from "../../invalidation/invalidation-hints.js";
import { InvalidationHintsModule } from "../../invalidation/invalidation-hints.module.js";
import { linkSignals } from "../../linked-signal.js";
import type { KernelLogger } from "../../log.js";
import {
  accountAuthority,
  conversationTargetAuthority,
} from "../../sandbox/device-call-authority.js";
import { PermissionCeilingWritesModule } from "../../sandbox/permission-authority.module.js";
import { PermissionAuthorityLock } from "../../sandbox/permission-authority-lock.js";
import { ConversationLocations, ConversationLocationsModule } from "../conversation-locations.js";
import { EventLog, EventLogModule } from "../event-log.js";
import type { ConversationEvent } from "../events.js";
import {
  conversationIdOf,
  EXTERNAL_CALLS_QUEUE,
  type ExternalCallJobData,
  LOCAL_SEND_QUEUE,
  type OwnedExternal,
  ownedExternal,
} from "./external-calls.js";
import type { ExternalFirstMessage } from "./external-first-message.js";
import {
  type CreateConversationInput,
  createConversationTx,
  createExternalWithMessage,
  type ExternalCreated,
} from "./service/create.js";
import {
  type DeliveryOutcomeDeps,
  dispatchTargetCall,
  dropAndNotifyDelivery,
  dropDeliveryTx,
  finalizeDeliverySuccess,
  handleDeliveryError,
  markDeliveredTx,
  notifyDroppedDelivery,
  type OweMessageSuffix,
  oweMessageTx,
  oweTailIfDeliverable,
  prepareDelivery,
  resolveDeliveryProvider,
  resumeStalledDeliveries,
} from "./service/delivery.js";
import {
  holdRotatingStartTx,
  holdUnsentAnswerTx,
  type LocalDeliveryConversation,
} from "./service/delivery-local.js";
import {
  appendExternalTx,
  assertExtensionServes,
  EXTERNAL_STATES,
  ownExternalRow,
  PAUSE_TITLE,
  parseExternalEventBatch,
  setExternalStateTx,
} from "./service/mirror.js";
import type { SendWake } from "./service/send-wake.js";
import { checkSendTx } from "./service/send-window.js";
import {
  assertTextFits,
  DELIVERY_LOCK_TTL_MS,
  deliveryLockKey,
  EXTERNAL_CALL_TIMEOUT_MS,
  EXTERNAL_STALL_MS,
  EXTERNAL_TITLE_CHARS,
} from "./service/shared.js";
import {
  type ConversationTargetItem,
  listTargetsForAccount,
  projectTargetModes,
} from "./service/targets.js";
import {
  answerInTx,
  confirmLocalModeTx,
  type ExternalMessage,
  type LocalModeChangeBody,
  sendInTx,
  stopInTx,
  writableExternal,
} from "./service/writes.js";
import { TargetIcons } from "./target-icons.js";
import { EXTERNAL_CONVERSATIONS_BACKEND } from "./token.js";

export {
  type ConversationTargetItem,
  EXTERNAL_CALL_TIMEOUT_MS,
  EXTERNAL_STALL_MS,
  EXTERNAL_TITLE_CHARS,
  type ExternalCreated,
  projectTargetModes,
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
    @Inject(TargetIcons) private readonly targetIcons: Pick<TargetIcons, "resolve">,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(EventLog)
    private readonly eventLog: Pick<
      EventLog,
      "appendIn" | "appendInReport" | "readAfter" | "notify" | "publishChanged" | "findByIdem"
    >,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<ExtensionPointDefaults, "providersFor" | "providerOf" | "serves">,
    @Inject(CapabilityAvailability)
    private readonly availability: Pick<CapabilityAvailability, "platformAllows">,
    @Inject(ExtensionDisplayNames)
    private readonly displayNames: Pick<ExtensionDisplayNames, "many">,
    @Inject(ConversationDevices)
    private readonly devices: Pick<ConversationDevices, "forNew" | "existingDefault">,
    @Inject(DeviceProjectsService)
    private readonly projects: Pick<DeviceProjectsService, "resolveForBinding">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(LockService) private readonly locks: Pick<LockService, "acquire">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** The owner's inbox item for each request (spec call 8). */
    @Inject(InboxItemsService)
    private readonly inbox: Pick<InboxItemsService, "post" | "resolveKernelItem">,
    @Inject(DeviceTargets) private readonly targetsByDevice: DeviceTargets,
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "online">,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(InvalidationHints) private readonly hints: InvalidationHints,
    @Inject(ConversationLocations) private readonly locations: ConversationLocations,
  ) {}

  // ---- targets ----

  /**
   * The targets `accountId` can start an external conversation with: every provider serving the
   * point in the org, asked within `tools.timeoutMs`; a provider that fails, times out or answers
   * nothing usable is left out (logged), a target that does not parse too.
   */
  async targets(orgId: string, accountId: string): Promise<ConversationTargetItem[]> {
    // the targets route: this request's own person
    const authority = targetRouteAuthority({ accountId, conversationId: null });
    return listTargetsForAccount(
      {
        db: this.db,
        points: this.points,
        availability: this.availability,
        displayNames: this.displayNames,
        targetIcons: this.targetIcons,
        config: this.config,
        log: this.log,
      },
      orgId,
      accountId,
      authority,
    );
  }

  // ---- the person's writes ----

  /**
   * Creates an external conversation with its first message: the target must be listed by its
   * provider serving the org now (`conversation.target_unavailable`), and the device is one the
   * target lists. The project binds as for a chat conversation. Writes the row (`kind = 'external'`,
   * the title from the prompt), the `external_user_message` (deliverySeq 1) and the owed `start`
   * in one transaction; a retry with the same `clientMessageId` answers with the conversation it
   * created (`created: false`).
   */
  async createWithMessage(
    orgId: string,
    accountId: string,
    req: ExternalFirstMessage,
  ): Promise<ExternalCreated> {
    // the create route: this request's own person
    const authority = targetRouteAuthority({ accountId, conversationId: null });
    return createExternalWithMessage(
      {
        db: this.db,
        eventLog: this.eventLog,
        points: this.points,
        availability: this.availability,
        devices: this.devices,
        locations: this.locations,
        targetIcons: this.targetIcons,
        config: this.config,
        log: this.log,
      },
      orgId,
      accountId,
      req,
      authority,
      (conv, request, choice) => this.createIn(conv, request, choice),
    );
  }

  /** The row, its first message and the owed `start` (undefined: a concurrent retry was first). */
  @Transactional({ propagation: "requires_new" })
  private async createIn(
    conv: CreateConversationInput,
    req: ExternalFirstMessage,
    option?: TargetOption,
  ): Promise<ConversationEvent | undefined> {
    return createConversationTx(
      {
        db: this.db,
        eventLog: this.eventLog,
        outbox: this.outbox,
        availability: this.availability,
        projects: this.projects,
        authority: this.authority,
        locations: this.locations,
      },
      conv,
      req,
      option,
    );
  }

  /**
   * The person's external conversation, if `conversationId` is one (null: another kind, or not
   * theirs: the caller treats it as any conversation).
   */
  find(orgId: string, conversationId: string, accountId: string): Promise<OwnedExternal | null> {
    return ownedExternal(this.db.db, this.points, orgId, conversationId, accountId);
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
    input: ExternalMessage,
  ): Promise<ConversationEvent> {
    if (input.text.trim() === "")
      throw new ApiError("validation_failed", "A message to a local agent needs text");
    assertTextFits(input.text);
    await writableExternal(this.db, this.points, orgId, conversationId, accountId);
    const { event, fresh } = await this.sendIn(orgId, conversationId, accountId, input);
    if (fresh) await this.eventLog.notify(conversationId, event.seq);
    return event;
  }

  @Transactional()
  private async sendIn(
    orgId: string,
    conversationId: string,
    accountId: string,
    input: ExternalMessage,
  ): Promise<{ event: ConversationEvent; fresh: boolean }> {
    return sendInTx(
      { db: this.db, eventLog: this.eventLog, outbox: this.outbox },
      orgId,
      conversationId,
      accountId,
      input,
    );
  }

  /**
   * The person's answer to a target's `external_request`: `external_request_answered` written once
   * (a second answer -> 409 `conversation.request_answered`; a request the target closed -> 409
   * `conversation.request_closed`), `answer` owed. An unknown request -> 404
   * `conversation.request_not_found`; an option it does not offer -> 400.
   */
  async answer(
    orgId: string,
    conversationId: string,
    principal: Principal,
    requestId: string,
    optionId: string,
  ): Promise<{ event: ConversationEvent; held: boolean }> {
    const accountId = decisionSessionAccountId(principal);
    const ext = await writableExternal(this.db, this.points, orgId, conversationId, accountId);
    const event = await this.answerIn(orgId, conversationId, accountId, requestId, optionId, "web");
    await this.eventLog.notify(conversationId, event.seq);
    const held =
      ext.extension === "local-agents" &&
      !!ext.deviceId &&
      (await this.targetsByDevice.deliveryHeld(ext.deviceId).catch(() => false));
    return { event, held };
  }

  /** Channel ingress must reauthorize the bound identity before calling this denial-only path. */
  async denyFromCard(
    orgId: string,
    conversationId: string,
    accountId: string,
    requestId: string,
    optionId: string,
  ) {
    await writableExternal(this.db, this.points, orgId, conversationId, accountId);
    const event = await this.answerIn(orgId, conversationId, accountId, requestId, optionId, "im");
    await this.eventLog.notify(conversationId, event.seq);
    return event;
  }

  async changeLocalMode(
    orgId: string,
    conversationId: string,
    principal: Principal,
    body: LocalModeChangeBody,
  ) {
    const accountId = decisionSessionAccountId(principal);
    await writableExternal(this.db, this.points, orgId, conversationId, accountId);
    if (!(await this.confirmMode(orgId, conversationId, accountId, body)))
      throw new ApiError(
        "conflict",
        "Wait for the previous local agent to stop, then confirm the mode again.",
      );
    return { changed: true };
  }

  @Transactional()
  private async confirmMode(
    orgId: string,
    conversationId: string,
    accountId: string,
    body: LocalModeChangeBody,
  ): Promise<boolean> {
    return confirmLocalModeTx(
      { db: this.db, authority: this.authority, outbox: this.outbox },
      orgId,
      conversationId,
      accountId,
      body,
    );
  }

  @Transactional()
  private async answerIn(
    orgId: string,
    conversationId: string,
    accountId: string,
    requestId: string,
    optionId: string,
    route: "web" | "im",
  ): Promise<ConversationEvent> {
    return answerInTx(
      { db: this.db, eventLog: this.eventLog, inbox: this.inbox, outbox: this.outbox },
      orgId,
      conversationId,
      accountId,
      requestId,
      optionId,
      route,
    );
  }

  async cancelSend(orgId: string, conversationId: string, accountId: string, messageId: string) {
    const owned = await ownedExternal(this.db.db, this.points, orgId, conversationId, accountId);
    if (owned?.extension !== "local-agents" || !owned.deviceId)
      throw new ApiError("conversation.not_found", "Conversation not found");
    const result = await this.checkSend({
      orgId,
      conversationId,
      deviceId: owned.deviceId,
      accountId,
      messageId,
      kind: "cancel",
    });
    if (result === "proceed" || result === "advanced" || result === "held")
      throw new ApiError("conversation.not_found", "Conversation not found");
    return result;
  }

  @Transactional()
  private async checkSend(check: Parameters<typeof checkSendTx>[1]) {
    return checkSendTx(
      { db: this.db, eventLog: this.eventLog, outbox: this.outbox, authority: this.authority },
      check,
    );
  }

  private async offline(deviceId: string) {
    let timer: NodeJS.Timeout | undefined;
    try {
      return (
        (await Promise.race([
          this.relay.online(deviceId),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 250);
          }),
        ])) === false
      );
    } catch {
      // A failed lease read is not evidence of disconnection.
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async wakeSend(wake: SendWake) {
    const offline = wake.reason !== "expiry" && (await this.offline(wake.deviceId));
    await this.checkSend({ ...wake, kind: "wake", offline });
  }

  private async checkDelivery(
    d: ExternalCallJobData,
    deviceId: string,
    held: boolean,
    signal: AbortSignal,
  ) {
    const offline = await this.offline(deviceId);
    signal.throwIfAborted();
    if (!offline && !held) return "proceed";
    const result = await this.checkSend({
      kind: "delivery",
      orgId: d.orgId,
      conversationId: d.conversationId,
      deviceId,
      seq: d.seq ?? 0,
      offline,
    });
    signal.throwIfAborted();
    if (result === "held" || result === "advanced") return result;
    return "proceed";
  }

  /** Stop (`POST …/abort` on an external conversation): `stop` owed. */
  async stop(orgId: string, conversationId: string, accountId: string): Promise<void> {
    await writableExternal(this.db, this.points, orgId, conversationId, accountId);
    const dropped = await this.stopIn(orgId, conversationId);
    if (dropped !== null) await notifyDroppedDelivery(this.eventLog, conversationId, dropped);
  }

  @Transactional()
  private async stopIn(orgId: string, conversationId: string): Promise<number | null> {
    return stopInTx(this.db, this.outbox, this.eventLog, orgId, conversationId);
  }

  // ---- delivery (the worker's `ExternalCallsProcessor`) ----

  /**
   * One owed call. `start` / `send` go one at a time per conversation (a lock, only tried: a
   * delivery that finds it held ends at once without spending an attempt; the holder looks again
   * after releasing it and owes the next message as a `-tail` job), and only when their
   * `deliverySeq` is the next after the conversation's cursor: an earlier one is a repeat (done),
   * a later one waits (the delivery of the one before owes it again; the stall sweep backs that
   * up). `answer` and `stop` wait for the start. Only `deleted` goes to a deleted conversation or
   * one whose start was dropped. A provider that does not serve the org, or a call that fails,
   * fails the job (retried); on the `last` attempt the call is dropped (logged) and, but for
   * `deleted`, the log gets an `external_turn` `failed` ({@link dropIn}).
   */
  async deliver(d: ExternalCallJobData, last: boolean, signal: AbortSignal): Promise<void> {
    if (d.call !== "start" && d.call !== "send") {
      await this.deliverOne(d, last, signal);
      return;
    }
    const lock = await this.locks.acquire(deliveryLockKey(d.conversationId), {
      ttlMs: DELIVERY_LOCK_TTL_MS,
      waitMs: 0,
      signal,
    });
    // A holder that found this same head offline will not owe it again.
    if (!lock && d.resume && !last) throw new Error("Waiting for the offline check to release");
    if (!lock) return;
    // the processor's stop outlives this delivery: a linked signal, detached in the finally
    const delivery = linkSignals([signal, lock.lost]);
    let held = false;
    try {
      held = (await this.deliverOne(d, last, delivery.signal)) === "held";
      if (held && d.call === "start") return;
    } finally {
      delivery.dispose();
      await lock.release();
    }
    await oweTailIfDeliverable(
      this.db,
      d,
      (orgId, conversationId, seq, suffix) => this.oweMessage(orgId, conversationId, seq, suffix),
      held,
    );
  }

  /** Owes the delivery of message `seq` (the start for seq 1) under the given id suffix. */
  @Transactional()
  private async oweMessage(
    orgId: string,
    conversationId: string,
    seq: number,
    suffix: OweMessageSuffix,
  ): Promise<void> {
    await oweMessageTx(this.outbox, orgId, conversationId, seq, suffix);
  }

  /**
   * The stall sweep (`ExternalCallsSweepJob`): every live external conversation whose next
   * undelivered message is older than {@link EXTERNAL_STALL_MS} (its job lost, or failed for good
   * before the cursor moved) gets that delivery owed again, under one id per stall window. Returns
   * how many were owed.
   */
  async resumeStalled(signal?: AbortSignal): Promise<number> {
    return resumeStalledDeliveries(
      this.db,
      this.log,
      (orgId, conversationId, seq, suffix) => this.oweMessage(orgId, conversationId, seq, suffix),
      signal,
    );
  }

  private deliveryOutcomeDeps(): DeliveryOutcomeDeps {
    return {
      db: this.db,
      log: this.log,
      holdUnsentAnswer: (d) => this.holdUnsentAnswer(d),
      markDelivered: (d, seq) => this.markDelivered(d, seq),
      dropAndNotify: (d, seq) =>
        dropAndNotifyDelivery(this.eventLog, (job, s) => this.dropIn(job, s), d, seq),
    };
  }

  private async deliverOne(
    d: ExternalCallJobData,
    last: boolean,
    signal: AbortSignal,
  ): Promise<"held" | undefined> {
    const prepared = await prepareDelivery(this.db, this.log, d, (deviceId, held) =>
      this.checkDelivery(d, deviceId, held, signal),
    );
    if (prepared.kind === "held") return "held";
    if (prepared.kind === "done") return;
    if (prepared.kind === "mark_delivered") {
      await this.markDelivered(d, prepared.seq);
      return;
    }
    if (prepared.kind === "drop") {
      await dropAndNotifyDelivery(this.eventLog, (job, s) => this.dropIn(job, s), d, prepared.seq);
      return;
    }
    const { plan } = prepared;
    if (plan.startedApproved && plan.localMessage) {
      const result = await this.holdRotatingStart(d, plan.conv, plan.localMessage);
      if (result === "held") return "held";
      if (result === "expired") {
        await this.deliveryOutcomeDeps().dropAndNotify(d, plan.seq);
        return;
      }
    }
    try {
      const provider = await resolveDeliveryProvider(this.points, d, plan.cursor, plan.ext);
      // the owner's own message, carried by this job: the owner acts on the conversation's device
      // only through the conversation target entry, from its rows (none: no device as the owner)
      const authority =
        plan.conv.device_id === null
          ? null
          : await conversationTargetAuthority(this.db, {
              orgId: d.orgId,
              deviceId: plan.conv.device_id,
              conversationId: d.conversationId,
              plugin: plan.ext.extension,
              call: d.call,
            });
      if (authority === null && plan.conv.device_id !== null)
        this.log.warn(
          "external call reaches no device as its owner: its rows changed",
          plan.fields,
        );
      signal.throwIfAborted();
      await dispatchTargetCall(this.db, this.config, provider, d, plan, authority, signal);
    } catch (err) {
      signal.throwIfAborted();
      if (plan.localMessage && plan.message?.localEnrollment && plan.conv.device_id) {
        const check = await this.checkDelivery(d, plan.conv.device_id, !!plan.conv.held, signal);
        if (check === "held") return "held";
        if (check === "advanced") return;
      }
      await handleDeliveryError(this.deliveryOutcomeDeps(), d, plan, err, last);
      return;
    }
    signal.throwIfAborted();
    await finalizeDeliverySuccess(this.deliveryOutcomeDeps(), d, plan);
  }

  @Transactional()
  private async holdRotatingStart(
    d: ExternalCallJobData,
    conv: LocalDeliveryConversation,
    messageId: string,
  ) {
    return holdRotatingStartTx(this.db, this.outbox, d, conv, messageId);
  }

  @Transactional()
  private async holdUnsentAnswer(d: ExternalCallJobData): Promise<boolean> {
    return holdUnsentAnswerTx(this.db, this.outbox, d);
  }

  @Transactional()
  private async markDelivered(d: ExternalCallJobData, seq: number): Promise<boolean> {
    return markDeliveredTx(this.db, this.outbox, d, seq);
  }

  @Transactional()
  private async dropIn(d: ExternalCallJobData, seq: number): Promise<number | null> {
    return dropDeliveryTx(this.db, this.eventLog, this.outbox, d, seq);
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
    fence: () => void,
  ): Promise<void> {
    const conversationId = conversationIdOf(args);
    const events = parseExternalEventBatch(this.log, args.events);
    await assertExtensionServes(this.points, extension, args.orgId);
    const { toSeq, limited } = await this.appendIn(
      extension,
      args.orgId,
      conversationId,
      events,
      fence,
    );
    if (toSeq !== null) await this.eventLog.notify(conversationId, toSeq);
    // Surface the refusal only after committing any closes and the one visible notice.
    if (limited) throw new CtxReadError("external_event_limit", PAUSE_TITLE);
  }

  @Transactional()
  private async appendIn(
    extension: string,
    orgId: string,
    conversationId: string,
    events: ExternalEvent[],
    fence: () => void,
  ): Promise<{ toSeq: number | null; limited: boolean }> {
    return appendExternalTx(
      {
        db: this.db,
        eventLog: this.eventLog,
        outbox: this.outbox,
        inbox: this.inbox,
        hints: this.hints,
        log: this.log,
      },
      extension,
      orgId,
      conversationId,
      events,
      fence,
    );
  }

  /** `ctx.conversations.setExternalState` of `extension` (refused as {@link appendExternal}). */
  async setExternalState(
    extension: string,
    args: { orgId: string; conversationId: string; state: unknown },
    fence: () => void,
  ): Promise<void> {
    const conversationId = conversationIdOf(args);
    const state = args.state;
    if (typeof state !== "string" || !EXTERNAL_STATES.includes(state as ExternalConversationState))
      throw new CtxReadError("invalid_args", `state must be one of ${EXTERNAL_STATES.join(", ")}`);
    await assertExtensionServes(this.points, extension, args.orgId);
    const changed = await this.setStateIn(
      extension,
      args.orgId,
      conversationId,
      state as ExternalConversationState,
      fence,
    );
    if (changed) await this.eventLog.publishChanged(conversationId, "external_state");
  }

  @Transactional()
  private async setStateIn(
    extension: string,
    orgId: string,
    conversationId: string,
    state: ExternalConversationState,
    fence: () => void,
  ): Promise<boolean> {
    return setExternalStateTx(this.db, extension, orgId, conversationId, state, fence);
  }

  /**
   * `ctx.conversations.streamExternalText` of `extension` (the ctx checks the arguments): a bus
   * hint `external_delta` on the conversation's topic. Refusals reach the caller.
   */
  async authorizeDraft(
    extension: string,
    args: { orgId: string; conversationId: string; messageId: string; text: string },
  ): Promise<void> {
    await assertExtensionServes(this.points, extension, args.orgId);
    await ownExternalRow(this.db, extension, args.orgId, args.conversationId, false);
  }
}

/** What `ctx.conversations`' external methods call through (found at the time of use). */
export type ExternalConversationsBackend = Pick<
  ExternalConversationsService,
  "appendExternal" | "setExternalState" | "authorizeDraft"
>;

const EXTERNAL_CALLS_QUEUE_MODULE = QueueModule.registerQueue(
  EXTERNAL_CALLS_QUEUE,
  LOCAL_SEND_QUEUE,
);

/**
 * External conversations on every role: the service (routes, the ctx mirror through
 * {@link EXTERNAL_CONVERSATIONS_BACKEND}) and the queue the outbox adds their calls to.
 */
@Module({
  imports: [
    InvalidationHintsModule,
    ConversationLocationsModule,
    ExtensionsModule,
    DialInRelayModule,
    PermissionCeilingWritesModule,
    CapabilityAvailabilityModule,
    EventLogModule,
    DevicesModule,
    InboxItemsModule,
    EXTERNAL_CALLS_QUEUE_MODULE,
  ],
  providers: [
    TargetIcons,
    ExternalConversationsService,
    { provide: EXTERNAL_CONVERSATIONS_BACKEND, useExisting: ExternalConversationsService },
  ],
  exports: [
    TargetIcons,
    ExternalConversationsService,
    EXTERNAL_CONVERSATIONS_BACKEND,
    EXTERNAL_CALLS_QUEUE_MODULE,
  ],
})
export class ExternalConversationsModule {}

/**
 * This module's request-borne owner authority: the conversation targets and create routes, for the
 * route guard's account. Its calls are pinned by `device-call-authority-callers.test.ts`; a job
 * never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function targetRouteAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
