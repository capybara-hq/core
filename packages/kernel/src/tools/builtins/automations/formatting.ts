import { ToolError } from "@capybara-hq/plugin-sdk";
import type { TriggerInput } from "../../../automations/automations.service.js";
import { nextTick } from "../../../automations/schedule-math.js";
import type {
  AutomationChat,
  AutomationMode,
  AutomationTrigger,
} from "../../../automations/types.js";
import type { CallPolicy } from "../../registry.js";
import { localTime } from "../current-time.js";
import { clip } from "../sandbox/common.js";
import { CHAT_NEEDS_CHAT_TEXT, CHAT_ONLY_TEXT } from "./errors.js";
import type { ChatInput, CreateInput, EventTriggerInput, UpdateInput } from "./schemas.js";

// ---- words: schedules, targets, tools (the cards and results) ----

export type Words = { zh: string; en: string };

const pad2 = (n: number) => String(n).padStart(2, "0");
const DAYS_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const INT = /^\d{1,2}$/;

function fixedTimeCronWords(atTime: string, dom: string, dow: string): Words | null {
  if (dom === "*" && dow === "*") return { zh: `每天 ${atTime}`, en: `every day at ${atTime}` };
  if (dom === "*" && dow === "1-5") {
    return { zh: `每个工作日 ${atTime}`, en: `every weekday at ${atTime}` };
  }
  if (dom === "*" && /^[0-7]$/.test(dow)) {
    const d = Number(dow) % 7;
    return { zh: `每${DAYS_ZH[d]} ${atTime}`, en: `every ${DAYS_EN[d]} at ${atTime}` };
  }
  if (dow === "*" && INT.test(dom) && Number(dom) >= 1 && Number(dom) <= 31) {
    return {
      zh: `每月 ${Number(dom)} 日 ${atTime}`,
      en: `on day ${Number(dom)} of every month at ${atTime}`,
    };
  }
  return null;
}

function cronWords(f: readonly string[]): Words {
  const [mi = "", h = "", dom = "", mon = "", dow = ""] = f;
  const plain = f.length === 5 && INT.test(mi) && Number(mi) < 60;
  if (plain && h === "*" && dom === "*" && mon === "*" && dow === "*") {
    return { zh: `每小时第 ${Number(mi)} 分`, en: `every hour at minute ${Number(mi)}` };
  }
  const atTime = INT.test(h) && Number(h) < 24 ? `${pad2(Number(h))}:${pad2(Number(mi))}` : null;
  if (plain && atTime !== null && mon === "*") {
    const fixed = fixedTimeCronWords(atTime, dom, dow);
    if (fixed !== null) return fixed;
  }
  const expr = f.join(" ");
  return { zh: `按 cron「${expr}」`, en: `on the cron schedule "${expr}"` };
}

/** A trigger in words, its zone included; an unusual cron reads as the expression itself. */
export function scheduleWords(t: AutomationTrigger): Words {
  if (t.kind === "event") {
    const types = t.types.join(", ");
    return { zh: `${t.source} 事件（${types}）发生时`, en: `on ${t.source} events (${types})` };
  }
  const zone = t.timeZone;
  if (t.kind === "once") {
    const at = t.at.replace("T", " ").slice(0, 16);
    return { zh: `仅一次，${at}（${zone}）`, en: `once at ${at} (${zone})` };
  }
  const out = cronWords(t.expr.trim().split(/\s+/));
  return { zh: `${out.zh}（${zone}）`, en: `${out.en} (${zone})` };
}

/** The next fire time in the trigger's zone, `YYYY-MM-DD HH:mm`, or null when there is none. */
export function nextRunWords(t: AutomationTrigger, now: number): string | null {
  if (t.kind === "event") return null;
  const next = nextTick(t, new Date(now));
  return next === null ? null : localTime(next, t.timeZone).local.slice(0, 16).replace("T", " ");
}

/** Where a task's runs go, resolved for a card or a result. */
export type Target =
  | { mode: "new" }
  | { mode: "conversation"; conversationId: string }
  | { mode: "chat"; chat: AutomationChat; connectionName: string }
  | { mode: "subject" };

export function targetWords(t: Target, currentConversationId?: string): Words {
  if (t.mode === "new") return { zh: "每次运行新建对话", en: "a new conversation for every run" };
  if (t.mode === "subject") {
    return { zh: "每个事项一条会话", en: "one conversation per event subject" };
  }
  if (t.mode === "chat") {
    const n = clip(t.connectionName, 60);
    return t.chat.chatType === "group"
      ? { zh: `${n} 的群聊`, en: `the group chat on ${n}` }
      : { zh: `${n} 的私聊`, en: `the direct chat on ${n}` };
  }
  return t.conversationId === currentConversationId
    ? { zh: "当前对话", en: "this conversation" }
    : { zh: `对话 ${t.conversationId}`, en: `conversation ${t.conversationId}` };
}

/** An event filter as `fact op value` clauses (the same text in both languages); null when empty. */
export function filterWords(
  filter: readonly { fact: string; op: string; value: unknown }[],
): string | null {
  if (filter.length === 0) return null;
  return filter
    .map((c) => `${clip(c.fact, 60)} ${c.op} ${clip(JSON.stringify(c.value), 120)}`)
    .join(" AND ");
}

export function toolsWords(keys: readonly string[]): Words {
  return keys.length === 0
    ? { zh: "无", en: "none" }
    : { zh: keys.join("、"), en: keys.join(", ") };
}

/** The `chat` input with its default kind (`dm`). */
export const normalizedChat = (chat: ChatInput): AutomationChat => ({
  connectionId: chat.connectionId,
  chatId: chat.chatId,
  chatType: chat.chatType ?? "dm",
});

export function targetFields(t: Target): {
  mode: AutomationMode;
  conversationId?: string;
  chat?: AutomationChat;
} {
  switch (t.mode) {
    case "chat":
      return { mode: "chat", chat: t.chat };
    case "conversation":
      return { mode: "conversation", conversationId: t.conversationId };
    case "subject":
      return { mode: "subject" };
    case "new":
      return { mode: "new" };
  }
}

export const sameTarget = (a: Target, b: Target): boolean =>
  a.mode === b.mode &&
  (a.mode !== "conversation" ||
    a.conversationId === (b as Extract<Target, { mode: "conversation" }>).conversationId) &&
  (a.mode !== "chat" ||
    (a.chat.connectionId === (b as Extract<Target, { mode: "chat" }>).chat.connectionId &&
      a.chat.chatId === (b as Extract<Target, { mode: "chat" }>).chat.chatId &&
      a.chat.chatType === (b as Extract<Target, { mode: "chat" }>).chat.chatType));

export const uniqueSorted = (keys: readonly string[]): string[] => [...new Set(keys)].sort();

/** cron / runAt / an event trigger as the service's trigger; undefined when none is given. */
export function triggerOf(i: {
  cron?: string | undefined;
  runAt?: string | undefined;
  trigger?: EventTriggerInput | undefined;
}): TriggerInput | undefined {
  if (i.trigger !== undefined) {
    const { filter, ...rest } = i.trigger;
    return { ...rest, ...(filter !== undefined && { filter }) };
  }
  if (i.cron !== undefined) return { kind: "cron", expr: i.cron.trim() } satisfies TriggerInput;
  if (i.runAt !== undefined) return { kind: "once", at: i.runAt.trim() } satisfies TriggerInput;
  return undefined;
}

/** How many of cron, runAt and trigger are given (exactly one is valid). */
export const triggerCount = (i: {
  cron?: string | undefined;
  runAt?: string | undefined;
  trigger?: EventTriggerInput | undefined;
}): number => [i.cron, i.runAt, i.trigger].filter((v) => v !== undefined).length;

/** `chat` against the mode on create, as a refusal; null when they agree. */
export function createChatError(i: {
  mode: CreateInput["mode"];
  chat?: ChatInput | undefined;
}): ToolError | null {
  if (i.mode !== "chat" && i.chat !== undefined) return new ToolError(CHAT_ONLY_TEXT);
  if (i.mode === "chat" && i.chat === undefined) return new ToolError(CHAT_NEEDS_CHAT_TEXT);
  return null;
}

/** `chat` against the mode on update; null when they agree (or chat is absent). */
export function updateChatError(i: {
  mode?: UpdateInput["mode"] | undefined;
  chat?: ChatInput | undefined;
}): ToolError | null {
  if (i.chat === undefined) return null;
  return i.mode !== "chat" ? new ToolError(CHAT_ONLY_TEXT) : null;
}

export function withZone(t: TriggerInput, timeZone: string): AutomationTrigger {
  switch (t.kind) {
    case "event":
      return { kind: "event", source: t.source, types: t.types, filter: t.filter ?? [] };
    case "cron":
      return { kind: "cron", expr: t.expr, timeZone };
    case "once":
      return { kind: "once", at: t.at, timeZone };
  }
}

/** A card as stored on the approval (the same clipping at ask time and at run time). */
export const cardOf = (w: Words): Words => ({ zh: clip(w.zh, 1000), en: clip(w.en, 1000) });

/** The fixed ask of a create or update: every call asks, only "once", with the kernel's card. */
export const ask = (key: string, summary: Words): CallPolicy => ({
  key,
  policy: "ask",
  personOnly: true,
  personDecides: true,
  remember: false,
  summary: cardOf(summary),
});

export const deny = (key: string, denyReason: string): CallPolicy => ({
  key,
  policy: "deny",
  remember: false,
  denyReason,
});
