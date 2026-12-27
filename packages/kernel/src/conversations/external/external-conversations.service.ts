import { randomUUID } from "node:crypto";
import {
  type ConversationTarget,
  type ConversationTargetCall,
  type ConversationTargetInfo,
  CtxReadError,
  DeviceAccessError,
  EXTERNAL_EVENT_LIMITS,
  type ExternalConversationState,
  type ExternalEvent,
  INBOX_LIMITS,
  InboxError,
  type LocalizedName,
  localAgentModePolicy,
  parseExternalEvents,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import type { ExternalRef } from "../../db/kernel-schema.js";
import {
  closed,
  currentTreeAuthority,
  currentTurn,
  decideAnswer,
  mirrorDecision,
  recoverMessage,
  requireTakeover,
} from "../../device-access/host-decisions.js";
import { lockHostDevice } from "../../device-access/host-gate.js";
import { firstConsent } from "../../device-access/host-intents.js";
import { endLocalTree, mirrorTreeEnd } from "../../device-access/local-admissions.js";
import {
  issuePersonHandle,
  revokePersonHandle,
  type SkippedHostStart,
} from "../../device-access/person-handles.js";
import { ConversationDevices } from "../../devices/conversation-devices.js";
import { DeviceProjectsService } from "../../devices/device-projects.service.js";
import { DevicesModule } from "../../devices/devices.module.js";
import { readEnrollment } from "../../devices/owner-consent.js";
import { DialInRelayModule } from "../../dial-in/relay.module.js";
import { DeviceTargets } from "../../dial-in/targets.js";
import { ApiError } from "../../errors.js";
import {
  CapabilityAvailability,
  CapabilityAvailabilityModule,
} from "../../extensions/capability-availability.js";
import { ExtensionDisplayNames } from "../../extensions/display-name.js";
import { ExtensionsModule } from "../../extensions/extensions.module.js";
import type { NamedIcon } from "../../extensions/plugin-icons.js";
import { ExtensionPointDefaults, type PointProvider } from "../../extensions/point-defaults.js";
import { audit } from "../../identity/audit.js";
import { decisionSessionAccountId, type Principal } from "../../identity/principal.js";
import { InboxItemsModule, InboxItemsService } from "../../inbox/inbox-items.service.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { LockService } from "../../infra/lock/lock.service.js";
import { OutboxService } from "../../infra/outbox/outbox.service.js";
import { QueueModule } from "../../infra/queue/queue.module.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import { linkSignals } from "../../linked-signal.js";
import type { KernelLogger } from "../../log.js";
import {
  accountAuthority,
  conversationTargetAuthority,
} from "../../sandbox/device-call-authority.js";
import { PermissionCeilingWritesModule } from "../../sandbox/permission-authority.module.js";
import { PermissionAuthorityLock } from "../../sandbox/permission-authority-lock.js";
import { untilAborted } from "../../until-aborted.js";
import { type ConversationView, toTargetView, viewColumns } from "../conversations.service.js";
import { type AppendEvent, EventLog, EventLogModule } from "../event-log.js";
import type { ConversationEvent } from "../events.js";
import { userMessageIdemKey } from "../idem-keys.js";
import { ConversationTargetInfoSchema, selectedLocalMode } from "./external.schemas.js";
import {
  conversationIdOf,
  EXTERNAL_CALLS_QUEUE,
  type ExternalCallJobData,
  externalCallJob,
  type OwnedExternal,
  ownedExternal,
  requestItemKey,
  TARGET_POINT,
} from "./external-calls.js";
import { mirrorScope } from "./mirror-scope.js";
import { TargetIcons } from "./target-icons.js";
import { EXTERNAL_CONVERSATIONS_BACKEND } from "./token.js";

/** One target the new conversation page lists (`GET …/conversation-targets`). */
export interface ConversationTargetItem {
  /** The extension that provides it. */
  extension: string;
  /** The extension's name for people (its English display name, else its id). */
  label: string;
  /** The extension's display name, for `lib/extension-label.ts`; null when it has none. */
  displayName: LocalizedName | null;
  target: Omit<ConversationTargetInfo, "devices" | "icon"> & {
    icon: NamedIcon | null;
    devices: (Omit<ConversationTargetInfo["devices"][number], "modes"> & {
      restarting?: boolean;
      modes: (TargetOption & {
        policy?: {
          tier: ReturnType<typeof localAgentModePolicy>["tier"];
          requiresOwnerReview: boolean;
          canSwitch: boolean;
          restarts: boolean;
        };
      })[];
    })[];
  };
}

/** Only the kernel can advertise a managed switch. Admission checks the actual choice again. */
export function projectTargetModes(
  target: ConversationTargetInfo,
  restarting: ReadonlySet<string>,
  icon: NamedIcon | null = null,
): ConversationTargetItem["target"] {
  return {
    ...target,
    icon,
    devices: target.devices.map((device) => {
      if (!device.modes.some((option) => option.launch)) return device;
      const busy = restarting.has(device.deviceId);
      const modes = device.modes.map((option) => {
        const launch = option.launch;
        if (!launch) return option;
        const { tier, requiresOwnerReview } = localAgentModePolicy(
          launch.agent,
          "person",
          launch.mode,
        );
        // confirmMode ends the previous work tree before the next send starts a new one.
        return {
          ...option,
          policy: {
            tier,
            requiresOwnerReview,
            canSwitch: device.ready !== false && !busy,
            restarts: true,
          },
        };
      });
      return { ...device, restarting: busy, modes };
    }),
  };
}

/** A first message that starts an external conversation (`POST …/conversations/first-message`). */
export interface ExternalFirstMessage {
  confirmedLaunch?: { deviceId: string; agent: string; mode: string; root: string };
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

interface ExternalMessage {
  text: string;
  interrupt: boolean;
  clientMessageId?: string;
  expectedLocalModeRevision?: number;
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

/**
 * How old a conversation's next undelivered message may get before the stall sweep owes its
 * delivery again (a lost job, or one whose retries ran out before its cursor moved): well past
 * one call's budget ({@link EXTERNAL_CALL_TIMEOUT_MS}), so a call still running is not owed twice.
 */
export const EXTERNAL_STALL_MS = 5 * 60_000;

/**
 * The least budget of a delivered call (`start`, `send`, `answer`, `deleted`): the provider may
 * start a host service on the person's machine, whose owner may take up to 90 s to answer the
 * dialog there. The call's budget is the larger of this and `tools.timeoutMs`; `targets()` and
 * `stop` keep `tools.timeoutMs`.
 */
export const EXTERNAL_CALL_TIMEOUT_MS = 130_000;

/** Stalled conversations owed again per sweep (the next sweep takes the rest). */
const STALL_BATCH = 1_000;

/**
 * The delivery cursor of a conversation whose `start` was dropped after its retries. Only the
 * kernel writes the cursor ({@link ExternalConversationsService.dropIn}), so an extension's own
 * `ended` during the start never reads as a dropped start.
 */
const START_DROPPED_SEQ = -1;

/**
 * Whether the conversation's `start` was dropped (its cursor is {@link START_DROPPED_SEQ}).
 * Nothing is delivered to it any more but its `deleted`, and the person's sends are refused.
 */
const startDropped = (c: { external_delivered_seq: string }) =>
  Number(c.external_delivered_seq) === START_DROPPED_SEQ;

/**
 * A message to a target is stored as an `external_user_message`, whose text has the external
 * event limit ({@link EXTERNAL_EVENT_LIMITS}.textBytes, UTF-8): a longer one is refused up front.
 */
function assertTextFits(text: string): void {
  if (Buffer.byteLength(text, "utf8") > EXTERNAL_EVENT_LIMITS.textBytes)
    throw new ApiError(
      "validation_failed",
      `A message to a local agent is at most ${EXTERNAL_EVENT_LIMITS.textBytes} bytes (UTF-8); shorten it or send it in parts`,
      [{ path: ["text"], message: `over ${EXTERNAL_EVENT_LIMITS.textBytes} bytes` }],
    );
}

/**
 * The start options must be ones the target offers on the conversation's device (its
 * `models[].id`, `efforts`, `modes[].id`), else `conversation.target_fields`.
 */
function assertOptionsFit(
  target: ConversationTargetInfo,
  deviceId: string,
  req: { model?: string | undefined; effort?: string | undefined; mode?: string | undefined },
): void {
  const offered = target.devices.find((d) => d.deviceId === deviceId);
  const wrong: { path: string[]; message: string }[] = [];
  const modelId = req.model ?? offered?.defaults.model;
  const model = offered?.models.find((m) => m.id === modelId);
  if (req.model !== undefined && !model)
    wrong.push({ path: ["model"], message: "not a model the target offers on the device" });
  if (req.effort !== undefined && !(model?.efforts ?? offered?.efforts)?.includes(req.effort))
    wrong.push({
      path: ["effort"],
      message: "not an effort the target offers for this model on the device",
    });
  if (req.mode !== undefined && !offered?.modes.some((m) => m.id === req.mode))
    wrong.push({ path: ["mode"], message: "not a mode the target offers on the device" });
  if (wrong.length > 0)
    throw new ApiError(
      "conversation.target_fields",
      `The local agent does not offer ${wrong.map((w) => w.path[0]).join(", ")} on the conversation's device; choose from the options it lists there`,
      wrong,
    );
}

const notFound = () => new ApiError("conversation.not_found", "Conversation not found");
const targetUnavailable = (why: string) =>
  new ApiError("conversation.target_unavailable", `The conversation target is unavailable: ${why}`);
const targetDevice = (why: string) =>
  new ApiError("conversation.target_device", `No device for the conversation target: ${why}`);
const externalEnded = () =>
  new ApiError(
    "conversation.external_ended",
    "The local agent never started this conversation; start a new one",
  );
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The fixed title of a request's inbox item (an empty title, or the item's shortest form). */
const REQUEST_ITEM_TITLE = {
  zh: "本地智能体在等你做决定",
  en: "A local agent is waiting for your decision",
};

/**
 * `s` cut to at most `max` UTF-16 code units (what the inbox counts), never splitting a surrogate
 * pair.
 */
const cutUtf16 = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const out = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(out) ? out.slice(0, -1) : out;
};

// The local-agents daemon fixture emits two activities per tool plus a message and a turn.
// At one such cycle per second, 24 hours costs 345,600 events. Allow over 11 times that.
const DAILY_EXTERNAL_EVENTS = 4_000_000;
const PAUSE_TITLE = "Mirroring paused: daily limit reached. Resumes at midnight UTC.";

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
 * The event as stored: rebuilt from its type's known fields only, whatever else the target's
 * object carried (`parseExternalEvents` already drops unknown keys; this is the kernel's own
 * projection, so nothing an extension adds reaches the log).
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
      const { requestId, title, detail } = e.payload;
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
          title,
          ...(detail !== undefined && { detail }),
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
      if (state === "ended") return { type: e.type, payload: { state, ...ids } };
      const { code, diagnostic } = e.payload;
      return {
        type: e.type,
        payload: { state, ...ids, code, ...(diagnostic !== undefined && { diagnostic }) },
      };
    }
  }
}

/**
 * The idempotency key of a request's resolution: shared by `external_request_answered` and
 * `external_request_closed`, so one of them is written per request and the first one stands (an
 * answer after a close is refused, a close after an answer is a no-op).
 */
const requestResolvedKey = (requestId: string) => `external-answer:${requestId}`;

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
    @Inject(TargetIcons) private readonly targetIcons: Pick<TargetIcons, "resolve">,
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
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
  ) {}

  // ---- targets ----

  /**
   * The targets `accountId` can start an external conversation with: every provider serving the
   * point in the org, asked within `tools.timeoutMs`; a provider that fails, times out or answers
   * nothing usable is left out (logged), a target that does not parse too.
   */
  async targets(orgId: string, accountId: string): Promise<ConversationTargetItem[]> {
    const { providers: serving } = await this.points.providersFor<ConversationTarget>(
      orgId,
      TARGET_POINT,
    );
    const allowed = await Promise.all(
      serving.map((p) => this.availability.platformAllows(TARGET_POINT, p.extension)),
    );
    const providers = serving.filter((_, index) => allowed[index]);
    const names = await this.displayNames.many(providers.map((p) => p.extension));
    const lists = await Promise.all(
      providers.map(async (p) => {
        try {
          // the targets route: this request's own person
          const raw = await this.call(
            p,
            {
              orgId,
              accountId,
              authority: targetRouteAuthority({ accountId, conversationId: null }),
            },
            (a) => p.impl.targets(a),
          );
          const targets = this.validTargets(p.extension, raw);
          let restarting = new Set<string>();
          if (
            targets.some((target) =>
              target.devices.some((device) => device.modes.some((option) => option.launch)),
            )
          ) {
            const placements = await this.db
              .selectFrom("device_service_placements")
              .select(["device_id", "status", "generation"])
              .where("org_id", "=", orgId)
              .where("account_id", "=", accountId)
              .where("extension", "=", p.extension)
              .where("service", "=", "agents")
              .execute();
            restarting = new Set(
              placements
                .filter(
                  (r) =>
                    r.status !== "ready" &&
                    r.status !== "stopped" &&
                    (r.status !== "installing" || r.generation > 1),
                )
                .map((r) => r.device_id),
            );
          }
          return {
            p,
            targets,
            restarting,
          };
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
    const rows = lists.flatMap((l) => {
      if (l === null) return [];
      const displayName = names.get(l.p.extension) ?? null;
      return l.targets.map((target) => ({
        extension: l.p.extension,
        label: displayName?.en || l.p.extension,
        displayName,
        target,
        restarting: l.restarting,
      }));
    });
    const icons = await this.targetIcons.resolve(
      orgId,
      accountId,
      rows.map((x) => ({ extension: x.extension, iconKey: x.target.icon })),
    );
    return rows.map(({ target, restarting, ...rest }, i) => ({
      ...rest,
      target: projectTargetModes(target, restarting, icons[i] ?? null),
    }));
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
   * One call to a provider within `timeoutMs` (`tools.timeoutMs` unless given), with a person
   * handle for `who` (bound to `who.deviceId` when given; null binds it to no device) that is
   * revoked once the call settles.
   */
  private async call<T>(
    provider: PointProvider<ConversationTarget>,
    who: import("../../device-access/person-handles.js").PersonHandleScope,
    fn: (a: ConversationTargetCall) => Promise<T>,
    outer?: AbortSignal,
    timeoutMs: number = this.config.get().tools.timeoutMs,
  ): Promise<T> {
    // a linked signal with a cleared deadline: nothing stays on `outer` after the call
    const bounded = linkSignals([outer]);
    bounded.deadline(timeoutMs);
    const signal = bounded.signal;
    const person = issuePersonHandle(
      who.orgId,
      who.accountId,
      who.deviceId,
      who.invocation,
      who.authority,
    );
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
      bounded.dispose();
    }
  }

  // ---- the person's writes ----

  /**
   * Creates an external conversation with its first message: the target must be listed by its
   * provider serving the org now (`conversation.target_unavailable`), and the device is one the
   * target lists ({@link deviceFor}). The project binds as for a chat conversation. Writes the row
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
    assertTextFits(req.text);
    const prior = await this.findCreated(orgId, accountId, req);
    if (prior) return prior;
    // This switch applies to new bindings. Delivery and mirroring of an existing binding still
    // require the extension to serve the org and keep their owner and device checks.
    await this.assertCanBind(req.extension);
    const provider = await this.points.providerOf<ConversationTarget>(
      orgId,
      TARGET_POINT,
      req.extension,
    );
    if (!provider) throw targetUnavailable("its extension does not serve the organization");
    // a chosen device is checked for the person first; without one, the target's list decides
    const chosen =
      req.deviceId === undefined
        ? undefined
        : await this.devices.forNew(orgId, accountId, { deviceId: req.deviceId });
    let listed: ConversationTargetInfo[];
    try {
      listed = this.validTargets(
        req.extension,
        // a chosen device bounds the handle; otherwise it is the person's, as on the targets route
        await this.call(
          provider,
          {
            orgId,
            accountId,
            ...(chosen !== undefined && { deviceId: chosen }),
            // the create route: this request's own person
            authority: targetRouteAuthority({ accountId, conversationId: null }),
          },
          (a) => provider.impl.targets(a),
        ),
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
    const deviceId = await this.deviceFor(orgId, accountId, target, chosen);
    assertOptionsFit(target, deviceId, req);
    const label = target.label[req.locale ?? "en"] || target.label.en || req.targetKey;
    const offered = target.devices.find((d) => d.deviceId === deviceId);
    let selected = req.mode ?? offered?.defaults.mode;
    if (req.extension === "local-agents") {
      try {
        selected = selectedLocalMode(req.targetKey, req.mode, offered?.defaults.mode);
      } catch {
        throw targetUnavailable("unsupported local agent");
      }
    }
    const choice = offered?.modes.find((o) => o.id === selected);
    const id = randomUUID();
    let event: ConversationEvent | undefined;
    try {
      event = await this.createIn(
        { id, orgId, accountId, deviceId, label, ...(target.icon && { iconKey: target.icon }) },
        req,
        choice,
      );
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

  /**
   * The device a new external conversation binds to: always one the target lists. A chosen one
   * must be listed; without a choice, the person's existing default device when the target lists
   * it, else the target's first listed device that is not `ready: false` (checked for the person as
   * a choice would be). None → `conversation.target_device`. Never makes a device: a default device
   * is not created as a side effect of choosing a target.
   */
  private async deviceFor(
    orgId: string,
    accountId: string,
    target: ConversationTargetInfo,
    chosen: string | null | undefined,
  ): Promise<string> {
    const listed = (id: string | null) => target.devices.some((d) => d.deviceId === id);
    if (chosen !== undefined) {
      if (chosen !== null && listed(chosen)) return chosen;
      throw targetDevice("the target is not added on that device");
    }
    const fallback = await this.devices.existingDefault(orgId, accountId);
    if (fallback !== null && listed(fallback)) {
      const usable = await this.devices.forNew(orgId, accountId, { deviceId: fallback });
      if (usable !== null) return usable;
    }
    const ready = target.devices.find((d) => d.ready !== false);
    if (!ready)
      throw targetDevice("the target is not ready on any of your devices; add it on one first");
    const id = await this.devices.forNew(orgId, accountId, { deviceId: ready.deviceId });
    if (id === null) throw targetDevice("the target's device cannot be used");
    return id;
  }

  private async assertCanBind(extension: string): Promise<void> {
    if (!(await this.availability.platformAllows(TARGET_POINT, extension))) {
      throw targetUnavailable(
        "the platform has paused its provider for new conversations. Ask a super admin to resume it",
      );
    }
  }

  /** The row, its first message and the owed `start` (undefined: a concurrent retry was first). */
  @Transactional({ propagation: "requires_new" })
  private async createIn(
    conv: {
      id: string;
      orgId: string;
      accountId: string;
      deviceId: string;
      label: string;
      iconKey?: string;
    },
    req: ExternalFirstMessage,
    option?: TargetOption,
  ): Promise<ConversationEvent | undefined> {
    const { id, orgId, accountId, deviceId } = conv;
    let project: { name: string; path: string } | undefined;
    if (req.project !== undefined) {
      project = await this.projects.resolveForBinding(orgId, deviceId, accountId, req.project);
    }
    await this.assertCanBind(req.extension);
    const launch = option?.launch;
    const root = project?.path ?? `~/.capybara/workspace/${deviceId}`;
    if (req.extension === "local-agents") {
      if (
        !launch ||
        launch.agent !== req.targetKey ||
        launch.mode !== option?.id ||
        !(await readEnrollment(this.db.db, { orgId, accountId, deviceId }))
      )
        throw new ApiError("forbidden", "Select an available local agent on your own device.");
      const confirmation = req.confirmedLaunch;
      if (
        localAgentModePolicy(launch.agent, "person", launch.mode).requiresOwnerReview &&
        (!confirmation ||
          confirmation.deviceId !== deviceId ||
          confirmation.agent !== launch.agent ||
          confirmation.mode !== launch.mode ||
          confirmation.root !== root)
      )
        throw new ApiError(
          "forbidden",
          "Confirm this local agent mode and starting directory first.",
        );
    }
    const title = titleOf(req.text);
    // kept with the target: every delivery of the start (a retry, the stall sweep's) reads them
    const mode = launch?.mode ?? req.mode;
    const options = {
      ...(req.model !== undefined && { model: req.model }),
      ...(req.effort !== undefined && { effort: req.effort }),
      ...(mode !== undefined && { mode }),
    };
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
          ...(conv.iconKey && { iconKey: conv.iconKey }),
          ...(launch && { launch }),
          options,
        } satisfies ExternalRef),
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
    const modeId = randomUUID();
    if (launch && req.extension === "local-agents") {
      const evidence = {
        accountId,
        deviceId,
        conversationId: id,
        root,
        ...launch,
        initiator: "person",
      };
      await this.db
        .insertInto("device_person_modes")
        .values({
          id: modeId,
          org_id: orgId,
          account_id: accountId,
          device_id: deviceId,
          conversation_id: id,
          agent: launch.agent,
          mode: launch.mode,
          root,
          decision: JSON.stringify(evidence),
        })
        .execute();
      await audit(this.db.db, {
        orgId,
        actorAccountId: accountId,
        action: "device.local_agent.mode",
        target: id,
        detail: evidence,
      });
    }
    const [event] = await this.eventLog.appendIn(id, [
      {
        type: "external_user_message",
        idemKey: userMessageIdemKey(req.clientMessageId),
        payload: {
          messageId: randomUUID(),
          clientMessageId: req.clientMessageId,
          text: req.text,
          interrupt: false,
          deliverySeq: 1,
          ...(req.extension === "local-agents" && { localAuthority: { modeId } }),
        },
      },
    ]);
    await this.outbox.add(externalCallJob({ orgId, conversationId: id, call: "start", seq: 1 }));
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
    return {
      conversation: await toTargetView(this.targetIcons, row),
      event,
      events: [event],
      created: false,
    };
  }

  private async view(orgId: string, id: string): Promise<ConversationView> {
    return toTargetView(
      this.targetIcons,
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
    input: ExternalMessage,
  ): Promise<ConversationEvent> {
    if (input.text.trim() === "")
      throw new ApiError("validation_failed", "A message to a local agent needs text");
    assertTextFits(input.text);
    await this.writableExternal(orgId, conversationId, accountId);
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
    // the row lock orders the delivery seqs (and the delivery's cursor move, which takes it too)
    const live = await this.lockLive(orgId, conversationId);
    // a session that never started takes no messages: none would reach it as a `send`
    if (startDropped(live)) throw externalEnded();
    if (live.account_id !== accountId) throw notFound();
    const expected = input.expectedLocalModeRevision;
    if (expected !== undefined && live.external?.extension !== "local-agents") throw closed();
    let localAuthority: { modeId: string } | { bindingId: string; revision: number } | undefined;
    if (live.external?.extension === "local-agents") {
      if (
        !live.device_id ||
        !(await readEnrollment(this.db.db, { orgId, deviceId: live.device_id, accountId }))
      )
        throw closed();
      const active = await this.db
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
      if (active && (active.status === "stopping" || !active.authorized)) throw closed();
      if (active?.initiator === "agent") {
        if (expected !== undefined) throw closed();
        localAuthority = { bindingId: active.id, revision: active.revision };
      } else {
        const person = await this.db
          .selectFrom("device_person_modes")
          .select(["id", "revision", "root", "agent"])
          .where("org_id", "=", orgId)
          .where("account_id", "=", accountId)
          .where("device_id", "=", live.device_id)
          .where("conversation_id", "=", conversationId)
          .where("revoked_at", "is", null)
          .executeTakeFirst();
        if (!person) throw closed();
        if (
          expected !== undefined &&
          (expected !== person.revision ||
            person.agent !== live.external.targetKey ||
            person.root !== (live.project_path ?? `~/.capybara/workspace/${live.device_id}`))
        )
          throw closed();
        if (!active)
          await requireTakeover(
            this.db.db,
            { orgId, conversationId, accountId, deviceId: live.device_id },
            person.revision,
          );
        localAuthority = { modeId: person.id };
      }
    }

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
          ...(input.clientMessageId !== undefined && { clientMessageId: input.clientMessageId }),
          text: input.text,
          interrupt: input.interrupt,
          deliverySeq: seq,
          ...(localAuthority && { localAuthority }),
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
   * (a second answer → 409 `conversation.request_answered`; a request the target closed → 409
   * `conversation.request_closed`), `answer` owed. An unknown request → 404
   * `conversation.request_not_found`; an option it does not offer → 400.
   */
  async answer(
    orgId: string,
    conversationId: string,
    principal: Principal,
    requestId: string,
    optionId: string,
  ): Promise<{ event: ConversationEvent; held: boolean }> {
    const accountId = decisionSessionAccountId(principal);
    const ext = await this.writableExternal(orgId, conversationId, accountId);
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
    await this.writableExternal(orgId, conversationId, accountId);
    const event = await this.answerIn(orgId, conversationId, accountId, requestId, optionId, "im");
    await this.eventLog.notify(conversationId, event.seq);
    return event;
  }

  async changeLocalMode(
    orgId: string,
    conversationId: string,
    principal: Principal,
    body: { deviceId: string; agent: string; mode: string; root: string; expectedRevision: number },
  ) {
    const accountId = decisionSessionAccountId(principal);
    await this.writableExternal(orgId, conversationId, accountId);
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
    body: { deviceId: string; agent: string; mode: string; root: string; expectedRevision: number },
  ) {
    const { deviceId, agent, mode, root } = body;
    await lockHostDevice(this.db.db, this.authority, { orgId, deviceId });
    const c = await this.lockLive(orgId, conversationId);
    const who = { orgId, conversationId, deviceId, accountId };
    if (
      c.account_id !== accountId ||
      c.device_id !== deviceId ||
      c.external?.extension !== "local-agents" ||
      c.external.targetKey !== agent ||
      root !== (c.project_path ?? `~/.capybara/workspace/${deviceId}`) ||
      !(await readEnrollment(this.db.db, who))
    )
      throw notFound();
    try {
      localAgentModePolicy(agent, "person", mode);
    } catch {
      throw new ApiError("validation_failed", "Invalid local agent mode.");
    }
    const active = await this.db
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
    const prior = await this.db
      .selectFrom("device_person_modes")
      .select("revision")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .orderBy("revision", "desc")
      .executeTakeFirst();
    if ((prior?.revision ?? 0) !== body.expectedRevision)
      throw new ApiError("conflict", "Refresh the current mode before confirming.");
    await this.db
      .updateTable("device_person_modes")
      .set({ revoked_at: new Date(), revoked_reason: "mode_change" })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("revoked_at", "is", null)
      .execute();
    for (const b of active)
      if (b.tree_id && b.placement_id && b.service)
        await endLocalTree(this.db.db, this.outbox, who, {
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
    await this.db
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
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.local_agent.mode",
      target: conversationId,
      detail: evidence,
    });
    return active.length === 0;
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
    const conv = await this.lockLive(orgId, conversationId);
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
    const options = (req.payload as { options: TargetOption[] }).options;
    if (!options.some((o) => o.id === optionId))
      throw new ApiError("validation_failed", "The request does not offer that option", [
        { path: ["optionId"], message: "not one of the request's options" },
      ]);
    // Never challenge the owner for a choice which already lost to an answer or closure.
    const resolved = await this.eventLog.findByIdem(conversationId, requestResolvedKey(requestId));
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
        this.db.db,
        { orgId, accountId, deviceId: conv.device_id, conversationId },
        requestId,
        optionId,
        route,
      );
    }
    const r = await this.eventLog.appendInReport(conversationId, [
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
    await this.inbox.resolveKernelItem(orgId, accountId, requestItemKey(conversationId, requestId));
    await this.outbox.add(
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

  /** Stop (`POST …/abort` on an external conversation): `stop` owed. */
  async stop(orgId: string, conversationId: string, accountId: string): Promise<void> {
    await this.writableExternal(orgId, conversationId, accountId);
    await this.stopIn(orgId, conversationId);
  }

  @Transactional()
  private async stopIn(orgId: string, conversationId: string): Promise<void> {
    const { lastSeq: seq } = await this.lockLive(orgId, conversationId);
    await this.outbox.add(externalCallJob({ orgId, conversationId, call: "stop", seq }));
  }

  /** Locks the live external conversation's row; returns its last event seq and delivery state. */
  private async lockLive(
    orgId: string,
    conversationId: string,
  ): Promise<{
    account_id: string;
    lastSeq: number;
    external_state: string;
    external_delivered_seq: string;
    device_id: string | null;
    project_path: string | null;
    external: ExternalRef | null;
  }> {
    const row = await this.db
      .selectFrom("conversations")
      .select([
        "account_id",
        "last_seq",
        "external_state",
        "external_delivered_seq",
        "device_id",
        "project_path",
        "external",
      ])
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .where("kind", "=", "external")
      .where("deleted_at", "is", null)
      .where("archived_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    return { ...row, lastSeq: Number(row.last_seq) };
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
    if (d.call !== "start" && d.call !== "send") return this.deliverOne(d, last, signal);
    const lock = await this.locks.acquire(deliveryLockKey(d.conversationId), {
      ttlMs: DELIVERY_LOCK_TTL_MS,
      waitMs: 0,
      signal,
    });
    // another delivery of the conversation holds it: that one looks again once it releases it
    if (!lock) return;
    // the processor's stop outlives this delivery: a linked signal, detached in the finally
    const delivery = linkSignals([signal, lock.lost]);
    try {
      await this.deliverOne(d, last, delivery.signal);
    } finally {
      delivery.dispose();
      await lock.release();
    }
    await this.oweTailIfDeliverable(d);
  }

  /**
   * After a delivery released the conversation's lock: when the next message after the cursor is
   * written (a delivery of it may have found the lock held and ended), owes it once more as a
   * `-tail` job. Nothing for a deleted conversation or one whose start was dropped.
   */
  private async oweTailIfDeliverable(d: ExternalCallJobData): Promise<void> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["external_delivered_seq", "external_state"])
      .where("id", "=", d.conversationId)
      .where("org_id", "=", d.orgId)
      .where("kind", "=", "external")
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!conv || startDropped(conv)) return;
    const next = Number(conv.external_delivered_seq) + 1;
    if (!(await this.userMessage(d.orgId, d.conversationId, next))) return;
    await this.oweMessage(d.orgId, d.conversationId, next, "tail");
  }

  /** Owes the delivery of message `seq` (the start for seq 1) under the given id suffix. */
  @Transactional()
  private async oweMessage(
    orgId: string,
    conversationId: string,
    seq: number,
    suffix: "tail" | `stall${number}`,
  ): Promise<void> {
    await this.outbox.add(
      externalCallJob({ orgId, conversationId, call: seq === 1 ? "start" : "send", seq }, suffix),
    );
  }

  /**
   * The stall sweep (`ExternalCallsSweepJob`): every live external conversation whose next
   * undelivered message is older than {@link EXTERNAL_STALL_MS} (its job lost, or failed for good
   * before the cursor moved) gets that delivery owed again, under one id per stall window. Returns
   * how many were owed.
   */
  async resumeStalled(signal?: AbortSignal): Promise<number> {
    // org-filter: deployment-wide scan for stalled external deliveries, in every org; each one is
    // owed again in its own org's scope
    const stalled = await asPlatform("find stalled external conversation deliveries", () =>
      sql<{ org_id: string; id: string; next: string }>`
        SELECT c.org_id, c.id, c.external_delivered_seq + 1 AS next
        FROM capybara.conversations c
        WHERE c.kind = 'external' AND c.deleted_at IS NULL
          AND c.external_delivered_seq <> ${START_DROPPED_SEQ}
          AND EXISTS (
            SELECT 1 FROM capybara.conversation_events e
            WHERE e.conversation_id = c.id AND e.org_id = c.org_id
              AND e.type = 'external_user_message'
              AND (e.payload->>'deliverySeq')::bigint = c.external_delivered_seq + 1
              AND e.created_at < now() - make_interval(secs => ${EXTERNAL_STALL_MS / 1000}))
        ORDER BY c.id
        LIMIT ${STALL_BATCH}`.execute(this.db.db),
    );
    const windowId = Math.floor(Date.now() / EXTERNAL_STALL_MS);
    for (const r of stalled.rows) {
      signal?.throwIfAborted();
      await withOrgScope(r.org_id, () =>
        this.oweMessage(r.org_id, r.id, Number(r.next), `stall${windowId}`),
      );
      this.log.warn("external conversation delivery stalled; owed again", {
        orgId: r.org_id,
        conversationId: r.id,
        seq: Number(r.next),
      });
    }
    return stalled.rows.length;
  }

  /** Stop jobs carry the event position at the click. A delayed retry must not
   * interrupt a later turn or append a failure after the original turn finished.
   * Ignore unattributed notices and terminal events for other messages. */
  private async stoppedTurnFinished(d: ExternalCallJobData): Promise<boolean> {
    if (d.seq === undefined) return false;
    const events = this.db
      .selectFrom("conversation_events")
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId);
    const atClick = events
      .select(sql<string>`payload->>'messageId'`.as("message_id"))
      .where("type", "=", "external_user_message")
      .where("seq", "<=", String(d.seq))
      .orderBy("seq", "desc")
      .limit(1);
    const terminal = await events
      .select("seq")
      .where("type", "=", "external_turn")
      .where(sql<string>`payload->>'treeId'`, "is not", null)
      .where(sql<string>`payload->>'turnId'`, "=", atClick)
      .executeTakeFirst();
    if (terminal) return true;
    // Delivery can reach the daily display limit. Only an accepted, closed message
    // establishes completion here. An unsent claim may still be reclaimed.
    return !!(await this.db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId)
      .where("kind", "=", "message")
      .where("turn_id", "=", atClick)
      .where(sql<string>`decision->>'outcome'`, "=", "accepted")
      .where("closed_at", "is not", null)
      .executeTakeFirst());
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
        "external_state",
        "deleted_at",
        "archived_at",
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
    if (
      conv.external.extension === "local-agents" &&
      conv.archived_at &&
      d.call !== "deleted" &&
      d.call !== "stop"
    )
      return;
    if (d.call !== "deleted" && startDropped(conv)) {
      this.log.info("external call dropped: the conversation never started", fields);
      return;
    }
    const cursor = Number(conv.external_delivered_seq);
    const seq = d.seq ?? 0;
    let message: Awaited<ReturnType<ExternalConversationsService["userMessage"]>>;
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
    const localStop = ext.extension === "local-agents" && d.call === "stop";
    if (localStop && (await this.stoppedTurnFinished(d))) return;
    const localMessage = ext.extension === "local-agents" ? message?.messageId : undefined;
    let startedApproved = false;
    const skipped: { start?: SkippedHostStart } = {};
    if (localMessage) {
      const previous = await this.localReceipt(d, localMessage);
      if (previous === "accepted" || previous === "already_handled") {
        await this.markDelivered(d, seq);
        return;
      }
      if (previous === "pending") return;
      startedApproved = previous === "approved";
      const authority = message?.localAuthority;
      const valid = authority?.modeId
        ? await this.db
            .selectFrom("device_person_modes")
            .select("id")
            .where("org_id", "=", d.orgId)
            .where("conversation_id", "=", d.conversationId)
            .where("id", "=", authority.modeId)
            .where("revoked_at", "is", null)
            .executeTakeFirst()
        : authority?.bindingId && authority.revision
          ? await this.db
              .selectFrom("device_work_bindings")
              .select("id")
              .where("org_id", "=", d.orgId)
              .where("conversation_id", "=", d.conversationId)
              .where("id", "=", authority.bindingId)
              .where("revision", "=", authority.revision)
              .where("status", "=", "running")
              .executeTakeFirst()
          : undefined;
      if (!valid || previous === "denied" || previous === "exhausted" || previous === "uncertain") {
        await this.dropAndNotify(d, seq);
        return;
      }
    }
    if (ext.extension === "local-agents" && d.call === "answer") {
      if (!conv.device_id || !d.decisionId) return;
      const decision = await this.db
        .selectFrom("device_host_decisions")
        .select(["tree_id", "turn_id", "placement_id", "decision"])
        .where("id", "=", d.decisionId)
        .where("org_id", "=", d.orgId)
        .where("account_id", "=", conv.account_id)
        .where("device_id", "=", conv.device_id)
        .where("conversation_id", "=", d.conversationId)
        .where("request_id", "=", d.requestId ?? "")
        .where("closed_at", "is", null)
        .where("dispatched_at", "is", null)
        .where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      const evidence = decision?.decision as { actor?: string; optionId?: string } | null;
      if (
        !decision?.tree_id ||
        !decision.turn_id ||
        evidence?.actor !== conv.account_id ||
        evidence.optionId !== d.optionId
      )
        return;
      if (
        (await currentTurn(
          this.db.db,
          {
            orgId: d.orgId,
            conversationId: d.conversationId,
            accountId: conv.account_id,
            deviceId: conv.device_id,
          },
          decision.tree_id,
          decision.turn_id,
        )) !== decision.placement_id
      )
        return;
    }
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
      const who = {
        orgId: d.orgId,
        accountId: conv.account_id,
        deviceId: conv.device_id,
        invocation: {
          conversationId: d.conversationId,
          call: d.call,
          messageId: message?.messageId,
          decisionId: d.decisionId,
          ...(localStop && { stopFinished: () => this.stoppedTurnFinished(d) }),
          ...(localMessage &&
            d.call === "start" &&
            startedApproved && {
              onSkippedStart: (evidence: SkippedHostStart) => {
                skipped.start = evidence;
              },
            }),
        },
      };
      const at = { conversationId: d.conversationId, deviceId: conv.device_id };
      // the owner's own message, carried by this job: the owner acts on the conversation's device
      // only through the conversation target entry, from its rows (none: no device as the owner)
      const authority =
        conv.device_id === null
          ? null
          : await conversationTargetAuthority(this.db, {
              orgId: d.orgId,
              deviceId: conv.device_id,
              conversationId: d.conversationId,
              plugin: ext.extension,
              call: d.call,
            });
      if (authority === null && conv.device_id !== null)
        this.log.warn("external call reaches no device as its owner: its rows changed", fields);
      await this.call(
        provider,
        { ...who, ...(authority !== null && { authority }) },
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
                ...ext.options,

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
        d.call === "stop"
          ? this.config.get().tools.timeoutMs
          : Math.max(EXTERNAL_CALL_TIMEOUT_MS, this.config.get().tools.timeoutMs),
      );
    } catch (err) {
      if (
        ext.extension === "local-agents" &&
        d.call === "answer" &&
        d.decisionId &&
        (await this.holdUnsentAnswer(d))
      )
        return;
      if (localMessage) {
        const receipt = await this.localReceipt(d, localMessage);
        if (receipt === "approved" && !startedApproved) return;
        if (receipt === "accepted" || receipt === "already_handled") {
          await this.markDelivered(d, seq);
          return;
        }
        // The host lock is released before the error reaches this handler. A
        // ready successor is relevant only to this exact skipped invocation.
        // Retain the cursor. Normal delivery checks the claim and authority again.
        const proof = receipt === "approved" ? skipped.start : undefined;
        if (
          receipt === "pending" ||
          receipt === "retry" ||
          ((!receipt || receipt === "approved") &&
            err instanceof DeviceAccessError &&
            err.code === "host_service_restarting" &&
            conv.device_id &&
            (await this.db
              .selectFrom("device_service_placements")
              .select("placement_id")
              .where("org_id", "=", d.orgId)
              .where("device_id", "=", conv.device_id)
              .where("account_id", "=", conv.account_id)
              .where("extension", "=", "local-agents")
              .where("service", "=", "agents")
              .where((eb) =>
                eb.or([
                  eb("status", "in", ["sealed", "retiring", "retired"]),
                  eb.and([eb("status", "=", "installing"), eb("rotation_from", "is not", null)]),
                  ...(proof
                    ? [
                        eb.and([
                          eb("status", "=", "ready"),
                          eb("placement_id", "!=", proof.predecessor),
                          eb("generation", "=", proof.generation + 1),
                          eb("machine_id", "=", proof.machineId),
                          eb("epoch", "=", proof.epoch),
                          eb("digest", "=", proof.digest),
                          sql<boolean>`spec = ${proof.plan}::jsonb`,
                        ]),
                      ]
                    : []),
                ]),
              )
              .executeTakeFirst()))
        )
          return;
        if (
          receipt === "denied" ||
          receipt === "uncertain" ||
          receipt === "exhausted" ||
          (err instanceof DeviceAccessError && err.code === "host_service_restarting")
        ) {
          await this.dropAndNotify(d, seq);
          return;
        }
      }
      if (!last) throw err;
      if (localStop && (await this.stoppedTurnFinished(d))) return;
      this.log.error("external call dropped after its retries", {
        ...fields,
        seq,
        err: errMsg(err),
      });
      if (d.call === "deleted") return;
      await this.dropAndNotify(d, seq);
      return;
    }
    if (ext.extension === "local-agents" && d.call === "answer" && d.decisionId)
      await this.holdUnsentAnswer(d);
    if (localMessage) {
      // A target result is presentation, never proof of acceptance or a safe retry.
      const receipt = await this.localReceipt(d, localMessage);
      if (receipt === "approved" && !startedApproved) return;
      if (receipt === "pending" || receipt === "retry") return;
      if (receipt !== "accepted" && receipt !== "already_handled") {
        await this.dropAndNotify(d, seq);
        return;
      }
    }
    if (d.call === "start" || d.call === "send") await this.markDelivered(d, seq);
  }

  /** Only the kernel's dispatch claim controls retries, never the target's result.
   * Recheck the turn, owner and approval window on every delivery. */
  @Transactional()
  private async holdUnsentAnswer(d: ExternalCallJobData) {
    const pending = await this.db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", d.orgId)
      .where("id", "=", d.decisionId ?? "")
      .where("conversation_id", "=", d.conversationId)
      .where("kind", "=", "request")
      .where("request_id", "=", d.requestId ?? "")
      .where("decision", "is not", null)
      .where("closed_at", "is", null)
      .where("dispatched_at", "is", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .forUpdate()
      .executeTakeFirst();
    if (!pending) return false;
    const answerAttempt = (d.answerAttempt ?? 0) + 1;
    await this.outbox.add({
      ...externalCallJob({ ...d, answerAttempt }, `held-${answerAttempt}`),
      runAt: new Date(Date.now() + Math.min(1000 * answerAttempt, 10000)),
    });
    return true;
  }

  private async localReceipt(d: ExternalCallJobData, messageId: string) {
    const row = await this.db
      .selectFrom("device_host_decisions")
      .selectAll()
      .select([sql<boolean>`dispatched_at > clock_timestamp()-interval '5 minutes'`.as("recent")])
      .where("org_id", "=", d.orgId)
      .where("conversation_id", "=", d.conversationId)
      .where("kind", "=", "message")
      .where("turn_id", "=", messageId)
      .executeTakeFirst();
    if (!row) {
      if (d.call === "start") {
        const consent = await firstConsent(this.db.db, d.orgId, d.conversationId, messageId);
        if (consent?.state === "approved") return "approved";
        if (consent?.state === "pending") return "pending";
        if (consent?.state === "denied") return "denied";
      }
      return;
    }
    if (row.decision === null && row.recent) return "pending";
    const outcome = (row.decision as { outcome?: string } | null)?.outcome;
    if (outcome === "accepted" || outcome === "already_handled") return outcome;
    const recovery = await recoverMessage(this.db.db, row);
    return typeof recovery === "string" ? recovery : "retry";
  }

  /** The `external_user_message` of `deliverySeq`, as the target receives it. */
  private async userMessage(
    orgId: string,
    conversationId: string,
    deliverySeq: number,
  ): Promise<
    | {
        messageId: string;
        text: string;
        interrupt: boolean;
        localAuthority?: { modeId?: string; bindingId?: string; revision?: number };
      }
    | undefined
  > {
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

  private async dropAndNotify(d: ExternalCallJobData, seq: number) {
    const toSeq = await this.dropIn(d, seq);
    if (toSeq === null) return;
    // Clients read the conversation state separately from the failed turn event.
    await this.eventLog.notify(d.conversationId, toSeq);
    await this.eventLog.publishChanged(d.conversationId, "external_state");
  }

  /**
   * A call dropped after its retries. A dropped `send` still moves the cursor (the next message is
   * not held behind it), the state goes back to `idle`. A dropped `start` moves the cursor from 0
   * to {@link START_DROPPED_SEQ} and ends the conversation (`ended`): no later message is ever
   * delivered as a `send` to a session that never started, and the person's sends are refused
   * (`conversation.external_ended`).
   * The log gets an `external_turn` `failed` saying which. Returns the seq to notify (null:
   * nothing written).
   */
  @Transactional()
  private async dropIn(d: ExternalCallJobData, seq: number): Promise<number | null> {
    const started = d.call !== "start";
    if (!started)
      await this.db
        .updateTable("device_host_decisions")
        .set({ closed_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", d.orgId)
        .where("conversation_id", "=", d.conversationId)
        .where("kind", "=", "start")
        .where("closed_at", "is", null)
        .where("expires_at", "<=", sql<Date>`clock_timestamp()`)
        .execute();
    if (d.call === "send") await this.markDelivered(d, seq);
    const row = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", d.conversationId)
      .where("org_id", "=", d.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) return null;
    let update = this.db
      .updateTable("conversations")
      .set({ external_state: started ? "idle" : "ended" })
      .where("id", "=", d.conversationId)
      .where("org_id", "=", d.orgId);
    if (!started)
      update = update
        .set({ external_delivered_seq: START_DROPPED_SEQ })
        .where("external_delivered_seq", "=", "0");
    const changed = await update.executeTakeFirst();
    // a start delivered meanwhile (a concurrent delivery moved the cursor) is not dropped
    if (!started && Number(changed.numUpdatedRows) === 0) return null;
    const [event] = await this.eventLog.appendIn(d.conversationId, [
      {
        type: "external_turn",
        payload: {
          state: "failed",
          code: started ? "target_unavailable" : "start_failed",
        },
      },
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
    fence: () => void,
  ): Promise<void> {
    const conversationId = conversationIdOf(args);
    let events: ExternalEvent[];
    try {
      events = parseExternalEvents(structuredClone(args.events), {
        redact: (text) => this.log.redact(text),
        onOversize: (code, bytes) =>
          this.log.warn("external turn diagnostic omitted", { code, bytes }),
      });
    } catch (e) {
      throw new CtxReadError("invalid_args", errMsg(e));
    }
    await this.assertServes(extension, args.orgId);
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
    const { accountId, deviceId } = await this.ownRow(extension, orgId, conversationId, true);
    fence();
    const terminal = new Set<string>();
    if (extension === "local-agents" && deviceId) {
      for (const event of events) {
        if (event.type !== "tree_ended") continue;
        const ended = await mirrorTreeEnd(
          this.db.db,
          this.outbox,
          { orgId, accountId, deviceId, conversationId },
          event.payload,
        );
        if (ended) terminal.add(event.payload.treeId);
      }
      if (terminal.size) {
        // A batch may carry the final request just before the same tree exits.
        // Only authenticated, exactly matched deaths suppress its stale requests.
        events = events.filter(
          (e) => e.type !== "external_request" || !terminal.has(e.payload.treeId),
        );
        const requests = await this.db
          .selectFrom("device_host_decisions")
          .select("request_id")
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("account_id", "=", accountId)
          .where("conversation_id", "=", conversationId)
          .where("kind", "=", "request")
          .where("tree_id", "in", [...terminal])
          .execute();
        for (const r of requests)
          if (r.request_id)
            await this.inbox.resolveKernelItem(
              orgId,
              accountId,
              requestItemKey(conversationId, r.request_id),
            );
      }
    }
    const known = await this.knownRequests(orgId, conversationId, events);
    let appends: AppendEvent[] = events
      .filter((e) => e.type !== "tree_ended")
      // closing a request the conversation never had is a no-op (one answered already shares the
      // resolution key with its answer, so it is not written either)
      .filter((e) => e.type !== "external_request_closed" || known.has(e.payload.requestId))
      .map((e) => {
        const idemKey = externalIdemKey(e);
        return { ...projectExternal(e), ...(idemKey !== undefined && { idemKey }) };
      });
    if (appends.length === 0) return { toSeq: null, limited: false };
    // ownRow holds the conversation lock through the log append and counter update.
    const budget = await this.db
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
    const charged = appends.filter((e) => e.type !== "external_request_closed");
    let limited = false;
    if (used + charged.length > DAILY_EXTERNAL_EVENTS) {
      // A retry at capacity still succeeds. Probe only this bounded batch's idempotency keys.
      const keys = new Set(charged.flatMap((e) => (e.idemKey ? [e.idemKey] : [])));
      if (keys.size) {
        const prior = await this.db
          .selectFrom("conversation_events")
          .select("idem_key")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .where("idem_key", "in", [...keys])
          .execute();
        for (const row of prior) if (row.idem_key) keys.delete(row.idem_key);
      }
      const fresh = keys.size + charged.filter((e) => !e.idemKey).length;
      limited = fresh > 0 && used + fresh > DAILY_EXTERNAL_EVENTS;
      if (limited) {
        appends = appends.filter((e) => e.type === "external_request_closed");
        if (used <= DAILY_EXTERNAL_EVENTS)
          appends.push({
            type: "external_activity",
            idemKey: `mirror-paused:${day}`,
            payload: { activityId: `mirror-paused-${day}`, title: PAUSE_TITLE, status: "failed" },
          });
      }
    }
    fence();

    const r = appends.length
      ? await this.eventLog.appendInReport(conversationId, appends)
      : { events: [], fresh: [] };
    const written = r.events.filter((_, i) => r.fresh[i] === true);
    // A value above the limit marks a paused bucket, even when a whole batch did not fit.
    const count = limited
      ? DAILY_EXTERNAL_EVENTS + 1
      : used + written.filter((e) => e.type !== "external_request_closed").length;
    if (count !== used)
      await this.db
        .updateTable("conversations")
        .set({ external_event_count: count, external_event_day: day })
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .execute();
    // a new request also reaches the owner's inbox (spec call 8), and a closed one leaves it (as
    // an answer does), in the same transaction
    for (const e of written) {
      if (extension === "local-agents" && deviceId && e.type === "external_request")
        await mirrorDecision(
          this.db.db,
          { orgId, accountId, deviceId, conversationId },
          e as ExternalEvent,
        );
      if (e.type === "external_request")
        await this.postRequestItem(orgId, accountId, conversationId, e.payload);
      else if (e.type === "external_request_closed")
        await this.inbox.resolveKernelItem(
          orgId,
          accountId,
          requestItemKey(conversationId, e.payload.requestId),
        );
    }
    // Terminal evidence survives presentation deduplication and the daily log budget.
    if (extension === "local-agents" && deviceId)
      for (const event of events) {
        if (event.type === "external_turn" || event.type === "external_request_closed")
          await mirrorDecision(this.db.db, { orgId, deviceId, accountId, conversationId }, event);
      }
    fence();
    return { toSeq: written.length === 0 ? null : Math.max(...written.map((e) => e.seq)), limited };
  }

  /**
   * The request ids the batch's `external_request_closed` events may close: requests already in
   * the log, or appended earlier in the same batch.
   */
  private async knownRequests(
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
    const rows = await this.db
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
   * item of kind `external_request` (title = the request's title, body = its detail, each cut to
   * the inbox limits) linking to the conversation, where the request is answered; its push is owed
   * with it. One per request (dedupe key), resolved when the request is answered ({@link answerIn})
   * or the conversation is deleted (`ConversationsService.markDeleted`). An item the inbox refuses is
   * posted again in its shortest form (the fixed title, no body); only an owner who cannot take
   * items at all (no longer an active member) gets none, logged: the card in the conversation stays.
   */
  private async postRequestItem(
    orgId: string,
    accountId: string,
    conversationId: string,
    req: { requestId: string; title: string; detail?: string | undefined },
  ): Promise<void> {
    const title = cutUtf16(req.title.trim(), INBOX_LIMITS.titleChars);
    const body = cutUtf16(req.detail ?? "", INBOX_LIMITS.bodyChars);
    const base = {
      orgId,
      accountId,
      kind: "external_request",
      link: `/chat/${conversationId}`,
      dedupeKey: requestItemKey(conversationId, req.requestId),
    };
    try {
      await this.inbox.post(
        { kind: "kernel" },
        {
          ...base,
          title: title === "" ? REQUEST_ITEM_TITLE : title,
          ...(body.trim() !== "" && { body }),
        },
      );
      return;
    } catch (err) {
      if (!(err instanceof InboxError)) throw err;
      this.log.error("external request inbox item refused; posting its shortest form", {
        orgId,
        conversationId,
        requestId: req.requestId,
        err: errMsg(err),
      });
    }
    try {
      await this.inbox.post({ kind: "kernel" }, { ...base, title: REQUEST_ITEM_TITLE });
    } catch (err) {
      if (!(err instanceof InboxError)) throw err;
      this.log.warn("external request inbox item not posted", {
        orgId,
        conversationId,
        requestId: req.requestId,
        err: errMsg(err),
      });
    }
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
    await this.assertServes(extension, args.orgId);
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
    const { state: current } = await this.ownRow(extension, orgId, conversationId, true);
    fence();
    if (current === state) return false;
    // a conversation whose start the kernel dropped stays `ended`
    const r = await this.db
      .updateTable("conversations")
      .set({ external_state: state })
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .where("external_delivered_seq", "<>", String(START_DROPPED_SEQ))
      .executeTakeFirst();
    fence();
    return Number(r.numUpdatedRows) > 0;
  }

  /**
   * `ctx.conversations.streamExternalText` of `extension` (the ctx checks the arguments): a bus
   * hint `external_delta` on the conversation's topic. Refusals reach the caller.
   */
  async authorizeDraft(
    extension: string,
    args: { orgId: string; conversationId: string; messageId: string; text: string },
  ): Promise<void> {
    await this.assertServes(extension, args.orgId);
    await this.ownRow(extension, args.orgId, args.conversationId, false);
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
  ): Promise<{ state: ExternalConversationState; accountId: string; deviceId: string | null }> {
    let q = this.db
      .selectFrom("conversations")
      .select(["external_state", "account_id", "device_id"])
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
    return { state: row.external_state, accountId: row.account_id, deviceId: row.device_id };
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
  "appendExternal" | "setExternalState" | "authorizeDraft"
>;

const EXTERNAL_CALLS_QUEUE_MODULE = QueueModule.registerQueue(EXTERNAL_CALLS_QUEUE);

/**
 * External conversations on every role: the service (routes, the ctx mirror through
 * {@link EXTERNAL_CONVERSATIONS_BACKEND}) and the queue the outbox adds their calls to.
 */
@Module({
  imports: [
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
 * This module's request-borne owner authority: the conversation targets and create routes, for the route guard's account. Its calls are pinned by
 * `device-call-authority-callers.test.ts`; a job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function targetRouteAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
