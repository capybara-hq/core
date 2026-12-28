import type { ChannelTarget, TriggerSubject } from "@capybara-hq/plugin-sdk";
import type { AgentLookup } from "../../agents/agent-lookup.js";
import type { ChannelConnections } from "../../channels/connections.service.js";
import type { ThreadKey } from "../../channels/threads.js";
import type { ConversationAccess } from "../../conversations/access.js";
import type { ConversationsService } from "../../conversations/conversations.service.js";
import type { ConversationQueue } from "../../conversations/queue.service.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { DialInRelay } from "../../dial-in/relay.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { DeviceProviders } from "../../sandbox/providers.js";
import type { AutomationRunTracker } from "../run-tracker.js";
import type { AutomationStore } from "../store.js";
import type { Automation, AutomationEventMarker, TaskRun, TaskRunSkipReason } from "../types.js";

/** A task run's message client id in a conversation's queue (never read back as "the task's"). */
export const automationClientMessageId = (taskRunId: string): string => `automation-${taskRunId}`;

export const HOUR_MS = 3_600_000;

/** How many stale previous runs the overlap check releases before it gives up. */
export const OVERLAP_SETTLE_MAX = 5;

/** The skips that last: the task pauses with the same reason (spec §6). */
export const LASTING: ReadonlySet<TaskRunSkipReason> = new Set<TaskRunSkipReason>([
  "org_disabled",
  "creator_inactive",
  "agent_gone",
  "conversation_gone",
  "target_gone",
]);

export const DEVICE_GONE = new Set([
  "device.not_found",
  "device.unavailable",
  "sandbox.unavailable",
]);

/**
 * What starting a claimed task run does, by the task's mode. `event`: an event run's marker
 * (collaboration spec §4.6), read from its deliveries at the claim; absent for a time run.
 */
export type StartPlan = { task: Automation; run: TaskRun; event?: AutomationEventMarker } & (
  | { mode: "new" }
  | { mode: "conversation"; conversationId: string }
  | { mode: "chat"; thread: ThreadKey; target: ChannelTarget }
  | { mode: "group"; connectionId: string; chatId: string }
  /** One conversation per subject (collaboration spec §4.5): the subject of the run's events. */
  | { mode: "subject"; subject: Pick<TriggerSubject, "kind" | "id" | "title"> }
);

/** Why a claim refused the run (a skip), or the plan to start it. */
export type ClaimResult = { skip: TaskRunSkipReason } | { plan: StartPlan } | null;

/** The tick in the task's zone as the run's header shows it: `2026-11-11 09:00 (Asia/Shanghai)`. */
export function localTimeOf(at: Date, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} (${timeZone})`;
}

/** Maps a start-step `ApiError` code to the run skip reason when the target or device is gone. */
export function skipReasonForStartError(
  code: string,
  mode: StartPlan["mode"],
): TaskRunSkipReason | undefined {
  if (code === "agent.not_found") return "agent_gone";
  if (code === "conversation.not_found") {
    return mode === "chat" || mode === "group" || mode === "subject"
      ? "target_gone"
      : "conversation_gone";
  }
  if (DEVICE_GONE.has(code)) return "device_offline";
  return undefined;
}

/**
 * Live adapter exposing `AutomationFirer` dependencies and `@Transactional` methods to submodules
 * while preserving transaction boundaries on the service instance.
 */
export interface AutomationFirerHost {
  readonly db: KernelSchemaDb;
  readonly config: Pick<KernelConfigService, "get">;
  readonly store: AutomationStore;
  readonly tracker: Pick<AutomationRunTracker, "inFlightIn" | "failStartIn">;
  readonly orgLock: Pick<OrgLock, "tryLock">;
  readonly agents: Pick<AgentLookup, "get">;
  readonly access: Pick<ConversationAccess, "isAccessible">;
  readonly conversations: Pick<ConversationsService, "createWithMessage" | "create">;
  readonly queue: Pick<ConversationQueue, "add">;
  readonly connections: Pick<ChannelConnections, "row" | "channel">;
  readonly relay: Pick<DialInRelay, "online">;
  readonly providers: Pick<DeviceProviders, "forDevice">;
  readonly log: Pick<KernelLogger, "warn" | "info">;
  readonly outbox: Pick<OutboxService, "add">;

  bindChat(plan: Extract<StartPlan, { mode: "chat" }>): Promise<string | null>;
  openGroup(plan: Extract<StartPlan, { mode: "group" }>): Promise<string | null>;
  bindSubject(
    plan: Extract<StartPlan, { mode: "subject" }>,
  ): Promise<{ conversationId: string; fresh: boolean } | null>;
  unstart(runId: string, taskId: string, reason: TaskRunSkipReason): Promise<void>;
  failStart(runId: string, taskId: string, message: string): Promise<void>;
  setConversation(runId: string, conversationId: string): Promise<void>;
}
