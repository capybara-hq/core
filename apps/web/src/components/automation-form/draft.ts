import {
  type Automation,
  type AutomationChat,
  type AutomationCreateBody,
  type AutomationEffort,
  type AutomationMode,
  type AutomationPreset,
  type AutomationUpdateBody,
  dateIn,
  type EventDraft,
  emptyEventDraft,
  endOfDayIn,
  eventBodyOf,
  eventDraftOf,
  eventDraftValid,
  presetOf,
  presetValid,
  triggerOf,
  type UnattendedAsk,
  zoneOf,
} from "../../lib/automations";
import { decodeModel, encodeModel } from "../../lib/models";

/** The fields the task form edits (the approved tools are their own section). */
export interface AutomationDraft {
  deviceId?: string;
  name: string;
  agentId: string;
  prompt: string;
  /** What starts a run: the clock (the preset) or events (the event part). */
  triggerKind: "time" | "event";
  preset: AutomationPreset;
  /** The event trigger; used when `triggerKind` is `event`. */
  event: EventDraft;
  /** What a question in an unattended run does; "" = the org's default. */
  unattendedAsk: "" | UnattendedAsk;
  /** The task's own zone (an existing task only). */
  timeZone: string | null;
  mode: AutomationMode;
  conversationId: string;
  /** Kept as it is: a chat is set from the chat itself (through the agent's tools). */
  chat: AutomationChat | null;
  /** `encodeModel` of the pick; "" = the agent's model. `new` mode only. */
  model: string;
  /** "" = the agent's effort. `new` mode only. */
  effort: string;
  /** The end date `YYYY-MM-DD` in the task's zone; "" = never (or the org's default on create). */
  expires: string;
  /** Event automations: the coalescing window in whole seconds; "" = the org's. */
  coalesce: string;
}

export type SetDraft = (f: (d: AutomationDraft) => AutomationDraft) => void;

/** The largest coalescing window the kernel takes (the deployment cap still applies). */
export const COALESCE_MAX_SECONDS = 86_400;

export const coalesceValid = (v: string): boolean =>
  v === "" || (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= COALESCE_MAX_SECONDS);

/** The modes whose runs start their own conversations: they take a model and effort. */
export const withPick = (mode: AutomationMode): boolean => mode === "new" || mode === "subject";

export const emptyDraft = (agentId: string): AutomationDraft => ({
  name: "",
  agentId,
  prompt: "",
  triggerKind: "time",
  preset: { kind: "daily", time: "09:00" },
  event: emptyEventDraft(),
  unattendedAsk: "",
  timeZone: null,
  mode: "new",
  conversationId: "",
  chat: null,
  model: "",
  effort: "",
  expires: "",
  coalesce: "",
});

// An event automation has no schedule or zone: its time part starts from the default schedule,
// read in UTC (it matters only if the person switches the trigger to a schedule).
export const draftOf = (task: Automation): AutomationDraft => ({
  name: task.name,
  agentId: task.agentId,
  prompt: task.prompt,
  triggerKind: task.trigger.kind === "event" ? "event" : "time",
  preset: task.trigger.kind === "event" ? { kind: "daily", time: "09:00" } : presetOf(task.trigger),
  event: task.trigger.kind === "event" ? eventDraftOf(task.trigger) : emptyEventDraft(),
  unattendedAsk: task.unattendedAsk ?? "",
  timeZone: zoneOf(task.trigger),
  mode: task.mode,
  deviceId: task.deviceId ?? "",
  conversationId: task.conversationId ?? "",
  chat: task.chat,
  model: task.model === null ? "" : encodeModel(task.model),
  effort: task.effort ?? "",
  expires: task.expiresAt === null ? "" : dateIn(task.expiresAt, zoneOf(task.trigger) ?? "UTC"),
  coalesce: task.coalesceSeconds == null ? "" : String(task.coalesceSeconds),
});

/** Whether the draft can be sent (the kernel checks the rest: cron, interval, target). */
export const draftValid = (d: AutomationDraft): boolean =>
  d.name.trim() !== "" &&
  d.prompt.trim() !== "" &&
  d.agentId !== "" &&
  (d.triggerKind === "event" ? eventDraftValid(d.event) : presetValid(d.preset)) &&
  coalesceValid(d.coalesce) &&
  // `subject` needs events, `chat` needs the clock
  (d.triggerKind === "event" ? d.mode !== "chat" : d.mode !== "subject") &&
  (d.mode !== "conversation" || d.conversationId !== "") &&
  (d.mode !== "chat" || d.chat !== null);

/** The create body of a draft (`grants`: the tools approved up front). */
export function createBodyOf(
  d: AutomationDraft,
  grants: string[],
  timeZone: string | undefined,
  /** The zone the end date is read in (the creator's). */
  displayZone: string,
): AutomationCreateBody {
  const model = d.model === "" ? null : decodeModel(d.model);
  const event = d.triggerKind === "event";
  return {
    agentId: d.agentId,
    name: d.name.trim(),
    prompt: d.prompt.trim(),
    trigger: event ? eventBodyOf(d.event) : triggerOf(d.preset),
    // An event automation has no zone.
    ...(timeZone !== undefined && !event ? { timeZone } : {}),
    mode: d.mode,
    ...(d.mode === "new" && d.deviceId && { deviceId: d.deviceId }),
    ...(d.unattendedAsk !== "" ? { unattendedAsk: d.unattendedAsk } : {}),
    ...(d.mode === "conversation" ? { conversationId: d.conversationId } : {}),
    ...(d.mode === "chat" && d.chat !== null ? { chat: d.chat } : {}),
    // Model and effort: a new-conversation task's only (another runs with its conversation's).
    ...(withPick(d.mode) && model !== null ? { model } : {}),
    ...(withPick(d.mode) && d.effort !== "" ? { effort: d.effort as AutomationEffort } : {}),
    // An end date is a recurring task's (a one-off one has none, nor does an event one here).
    ...(d.expires !== "" && !event && d.preset.kind !== "once"
      ? { expiresAt: endOfDayIn(d.expires, displayZone) }
      : {}),
    ...(grants.length > 0 ? { grants: grants.map((toolKey) => ({ toolKey })) } : {}),
    ...(event && d.coalesce !== "" ? { coalesceSeconds: Number(d.coalesce) } : {}),
  };
}

const sameTrigger = (a: AutomationPreset, b: AutomationPreset) =>
  JSON.stringify(triggerOf(a)) === JSON.stringify(triggerOf(b));

function patchTrigger(
  p: AutomationUpdateBody,
  saved: AutomationDraft,
  d: AutomationDraft,
  fallbackZone: string,
): void {
  if (d.triggerKind === "event") {
    const body = eventBodyOf(d.event);
    if (
      saved.triggerKind !== "event" ||
      JSON.stringify(body) !== JSON.stringify(eventBodyOf(saved.event))
    ) {
      p.trigger = body;
    }
    return;
  }
  if (saved.triggerKind === "event") {
    // From events to a schedule: the new trigger and its zone go together.
    p.trigger = triggerOf(d.preset);
    p.timeZone = d.timeZone ?? fallbackZone;
    return;
  }
  if (!sameTrigger(saved.preset, d.preset)) p.trigger = triggerOf(d.preset);
  if (d.timeZone !== null && d.timeZone !== saved.timeZone) p.timeZone = d.timeZone;
}

function patchTarget(p: AutomationUpdateBody, saved: AutomationDraft, d: AutomationDraft): void {
  if (d.mode !== saved.mode) p.mode = d.mode;
  const nextDeviceId = d.mode === "new" ? d.deviceId || null : null;
  if (nextDeviceId !== (saved.deviceId || null)) p.deviceId = nextDeviceId;
  if (d.mode === "conversation" && d.conversationId !== saved.conversationId) {
    p.conversationId = d.conversationId;
  }
  // Leaving a mode clears its target.
  if (d.mode !== saved.mode && saved.mode === "conversation") p.conversationId = null;
  if (d.mode !== saved.mode && saved.mode === "chat") p.chat = null;
}

function patchModelAndLimits(
  p: AutomationUpdateBody,
  saved: AutomationDraft,
  d: AutomationDraft,
): void {
  // Model and effort: `new` and `subject` modes (leaving them, the kernel clears them).
  if (withPick(d.mode)) {
    if (d.model !== saved.model) p.model = d.model === "" ? null : decodeModel(d.model);
    if (d.effort !== saved.effort) {
      p.effort = d.effort === "" ? null : (d.effort as AutomationEffort);
    }
  }
  if (d.expires !== saved.expires && d.triggerKind === "time" && d.preset.kind !== "once") {
    const zone = d.timeZone ?? saved.timeZone ?? "UTC";
    p.expiresAt = d.expires === "" ? null : endOfDayIn(d.expires, zone);
  }
  if (d.coalesce !== saved.coalesce) {
    p.coalesceSeconds = d.coalesce === "" ? null : Number(d.coalesce);
  }
}

/**
 * The patch of what changed between the saved task and the draft (empty: nothing). `fallbackZone`:
 * the zone an event automation takes when its trigger becomes a schedule (the kernel wants both
 * together).
 */
export function patchOf(
  saved: AutomationDraft,
  d: AutomationDraft,
  fallbackZone = "UTC",
): AutomationUpdateBody {
  const p: AutomationUpdateBody = {};
  if (d.name.trim() !== saved.name) p.name = d.name.trim();
  if (d.prompt.trim() !== saved.prompt) p.prompt = d.prompt.trim();
  if (d.agentId !== saved.agentId) p.agentId = d.agentId;
  patchTrigger(p, saved, d, fallbackZone);
  if (d.unattendedAsk !== saved.unattendedAsk) {
    p.unattendedAsk = d.unattendedAsk === "" ? null : d.unattendedAsk;
  }
  patchTarget(p, saved, d);
  patchModelAndLimits(p, saved, d);
  return p;
}

/** How many sections' fields differ (the ActionRow's count). */
export const changedCount = (saved: AutomationDraft, d: AutomationDraft): number =>
  Object.keys(patchOf(saved, d)).length;

/** The form's static field shapes while its data loads. */
export const LOADING_SECTIONS = {
  basic: [{ control: "select" as const }, {}, { control: "textarea" as const, rows: 4 }],
  schedule: [{ control: "select" as const }, {}],
  target: [{ control: "radio-cards" as const, options: 2 }],
  model: [{ control: "select" as const }, { control: "select" as const }],
};
