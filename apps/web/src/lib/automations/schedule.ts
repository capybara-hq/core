import type {
  Automation,
  AutomationChat,
  AutomationPauseReason,
  AutomationTimeTrigger,
  AutomationTrigger,
  EventFactDecl,
  EventFilterClause,
  EventSource,
  EventTriggerInput,
  EventTypeDecl,
  TimeTriggerInput,
  TriggerInput,
} from "./types";

// ---- schedule presets (spec §5: the UI offers presets that write cron) ----

/** A schedule as the form edits it. `time` is `HH:MM`; `at` is a local `YYYY-MM-DDTHH:MM`. */
export type AutomationPreset =
  | { kind: "hourly"; minute: number }
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; day: number; time: string }
  | { kind: "monthly"; day: number; time: string }
  | { kind: "once"; at: string }
  | { kind: "custom"; expr: string };

export type PresetKind = AutomationPreset["kind"];

/** The minutes the hourly preset offers; another minute reads as a custom cron. */
export const HOURLY_MINUTES: readonly number[] = [0, 5, 10, 15, 20, 30, 45];
/** The days the monthly preset offers (every month has them); later days read as custom. */
export const MONTH_DAYS = 28;
export const PRESET_KINDS: readonly PresetKind[] = [
  "hourly",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
  "once",
  "custom",
];

const pad = (n: number) => String(n).padStart(2, "0");
const NUM = /^\d{1,2}$/;
const num = (s: string, min: number, max: number): number | null => {
  if (!NUM.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
};

/** `HH:MM` of a cron minute and hour field, or null when they are not plain numbers. */
function timeOf(minute: string, hour: string): string | null {
  const m = num(minute, 0, 59);
  const h = num(hour, 0, 23);
  return m === null || h === null ? null : `${pad(h)}:${pad(m)}`;
}

/** A trigger's zone; null for an event trigger (it has none). */
export const zoneOf = (trigger: AutomationTrigger): string | null =>
  trigger.kind === "event" ? null : trigger.timeZone;

/** The preset a time trigger reads as: one of the simple forms, else `custom` with the cron. */
export function presetOf(trigger: AutomationTimeTrigger | TimeTriggerInput): AutomationPreset {
  if (trigger.kind === "once") return { kind: "once", at: trigger.at.slice(0, 16) };
  const expr = trigger.expr.trim();
  const f = expr.split(/\s+/);
  if (f.length === 5) {
    const [mi = "", h = "", dom = "", mon = "", dow = ""] = f;
    const minute = num(mi, 0, 59);
    if (
      minute !== null &&
      HOURLY_MINUTES.includes(minute) &&
      h === "*" &&
      dom === "*" &&
      mon === "*" &&
      dow === "*"
    ) {
      return { kind: "hourly", minute };
    }
    const time = timeOf(mi, h);
    if (time !== null && mon === "*") {
      if (dom === "*" && dow === "*") return { kind: "daily", time };
      if (dom === "*" && dow === "1-5") return { kind: "weekdays", time };
      const day = num(dow, 0, 7);
      if (dom === "*" && day !== null) return { kind: "weekly", day: day % 7, time };
      const date = num(dom, 1, MONTH_DAYS);
      if (date !== null && dow === "*") return { kind: "monthly", day: date, time };
    }
  }
  return { kind: "custom", expr };
}

/** `HH:MM` → [hour, minute] (00:00 for anything else). */
function hm(time: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (m === null) return [0, 0];
  return [Math.min(23, Number(m[1])), Math.min(59, Number(m[2]))];
}

function cronTailOf(
  p: Extract<AutomationPreset, { kind: "daily" | "weekdays" | "weekly" | "monthly" }>,
): string {
  switch (p.kind) {
    case "daily":
      return "* * *";
    case "weekdays":
      return "* * 1-5";
    case "weekly":
      return `* * ${p.day}`;
    case "monthly":
      return `${p.day} * *`;
  }
}

/** The trigger a preset writes. */
export function triggerOf(p: AutomationPreset): TimeTriggerInput {
  switch (p.kind) {
    case "once":
      return { kind: "once", at: p.at };
    case "custom":
      return { kind: "cron", expr: p.expr.trim() };
    case "hourly":
      return { kind: "cron", expr: `${p.minute} * * * *` };
    default: {
      const [h, m] = hm(p.time);
      return { kind: "cron", expr: `${m} ${h} ${cronTailOf(p)}` };
    }
  }
}

/** Whether the preset can be sent (the kernel checks the cron and the time itself). */
export function presetValid(p: AutomationPreset): boolean {
  if (p.kind === "custom") return p.expr.trim().split(/\s+/).length === 5;
  if (p.kind === "once") return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(p.at);
  return true;
}

/** A fresh preset of `kind`, keeping the time of `from` where it has one. */
export function switchPreset(from: AutomationPreset, kind: PresetKind): AutomationPreset {
  const time = "time" in from ? from.time : "09:00";
  switch (kind) {
    case "hourly":
      return { kind, minute: 0 };
    case "daily":
    case "weekdays":
      return { kind, time };
    case "weekly":
      return { kind, day: 1, time };
    case "monthly":
      return { kind, day: 1, time };
    case "once":
      return { kind, at: "" };
    case "custom":
      return { kind, expr: triggerOf(from).kind === "cron" ? cronText(from) : "0 9 * * *" };
  }
}

const cronText = (p: AutomationPreset): string => {
  const t = triggerOf(p);
  return t.kind === "cron" ? t.expr : "";
};

/** The words for a schedule (no zone): the message key under `automations.when` and its values. */
export function automationWords(trigger: AutomationTrigger | TriggerInput): {
  key: "hourly" | "daily" | "weekdays" | "weekly" | "monthly" | "once" | "cron" | "event";
  values: Record<string, string | number>;
} {
  if (trigger.kind === "event") {
    return { key: "event", values: { source: trigger.source, types: trigger.types.join(", ") } };
  }
  const p = presetOf(trigger);
  switch (p.kind) {
    case "hourly":
      return { key: "hourly", values: { minute: pad(p.minute) } };
    case "daily":
    case "weekdays":
      return { key: p.kind, values: { time: p.time } };
    case "weekly":
      return { key: "weekly", values: { day: p.day, time: p.time } };
    case "monthly":
      return { key: "monthly", values: { day: p.day, time: p.time } };
    case "once":
      return { key: "once", values: { at: p.at.replace("T", " ") } };
    case "custom":
      return { key: "cron", values: { expr: p.expr } };
  }
}

// ---- event triggers (collaboration spec §4.1, §4.3: the form builds its filter from the facts) ----

/** One clause of the filter as the form edits it: the value as text, the fact's type kept. */
export interface FilterRowDraft {
  key: string;
  fact: string;
  /** The fact's declared type: it decides which operators and which value parse apply. */
  factType: EventFactDecl["type"];
  op: EventFilterClause["op"];
  value: string;
}

/** An event trigger as the form edits it. */
export interface EventDraft {
  source: string;
  types: string[];
  filter: FilterRowDraft[];
}

export const emptyEventDraft = (): EventDraft => ({ source: "", types: [], filter: [] });

/** A fact a filter row may name: filterable, declared by every selected type with one type. */
export interface FilterableFact {
  fact: string;
  name: { zh: string; en: string };
  type: EventFactDecl["type"];
}

/** The event types of a source a person may select: not the directed ones. */
export const selectableTypes = (source: EventSource | undefined): EventTypeDecl[] =>
  (source?.events ?? []).filter((e) => !e.directed);

/** The facts a filter may name for the selected `types` of `source`, in declaration order. */
export function filterableFacts(
  source: EventSource | undefined,
  types: string[],
): FilterableFact[] {
  const decls = selectableTypes(source).filter((e) => types.includes(e.type));
  const first = decls[0];
  if (first === undefined) return [];
  const factMaps = decls.map((d) => new Map(Object.entries(d.facts)));
  return Object.entries(first.facts).flatMap(([fact, f]) => {
    if (!f.filterable) return [];
    const shared = factMaps.every((m) => {
      const other = m.get(fact);
      return other?.filterable === true && other.type === f.type;
    });
    return shared ? [{ fact, name: f.name, type: f.type }] : [];
  });
}

/** The operators that fit a fact type (the kernel's `validateFilter`). */
export function opsOf(type: EventFactDecl["type"]): EventFilterClause["op"][] {
  if (type === "string") return ["eq", "in"];
  if (type === "string[]") return ["contains"];
  return ["eq"];
}

/** Splits a typed list: commas or new lines, trimmed, without empty entries or repeats. */
export const splitList = (text: string): string[] => [
  ...new Set(
    text
      .split(/[,\n]/)
      .map((v) => v.trim())
      .filter((v) => v !== ""),
  ),
];

/** The clause a row writes; null while its value is empty or not of the fact's type. */
export function clauseOf(row: FilterRowDraft): EventFilterClause | null {
  const text = row.value.trim();
  if (row.fact === "" || text === "") return null;
  if (row.op === "in") {
    const list = splitList(row.value);
    return list.length === 0 ? null : { fact: row.fact, op: "in", value: list };
  }
  if (row.op === "contains") return { fact: row.fact, op: "contains", value: text };
  if (row.factType === "number") {
    return /^-?\d+(\.\d+)?$/.test(text) ? { fact: row.fact, op: "eq", value: Number(text) } : null;
  }
  if (row.factType === "boolean") {
    return text === "true" || text === "false"
      ? { fact: row.fact, op: "eq", value: text === "true" }
      : null;
  }
  return { fact: row.fact, op: "eq", value: text };
}

/** Whether the event part can be sent (the kernel checks the declarations). */
export const eventDraftValid = (e: EventDraft): boolean =>
  e.source !== "" && e.types.length > 0 && e.filter.every((r) => clauseOf(r) !== null);

/** The event trigger a draft writes. */
export function eventBodyOf(e: EventDraft): EventTriggerInput {
  const filter = e.filter.flatMap((r) => {
    const c = clauseOf(r);
    return c === null ? [] : [c];
  });
  return { kind: "event", source: e.source, types: e.types, filter };
}

let rowSeq = 0;
/** A new row's key (stable across edits). */
export const newRowKey = (): string => `row-${++rowSeq}`;

function factTypeOfClause(c: EventFilterClause): EventFactDecl["type"] {
  if (c.op === "contains") return "string[]";
  if (typeof c.value === "boolean") return "boolean";
  if (typeof c.value === "number") return "number";
  return "string";
}

/** A row for a saved clause; the fact's type is read back from the operator and the value. */
function rowOf(c: EventFilterClause): FilterRowDraft {
  return {
    key: newRowKey(),
    fact: c.fact,
    factType: factTypeOfClause(c),
    op: c.op,
    value: Array.isArray(c.value) ? c.value.join(", ") : String(c.value),
  };
}

/** The draft of a saved event trigger. */
export const eventDraftOf = (t: Extract<AutomationTrigger, { kind: "event" }>): EventDraft => ({
  source: t.source,
  types: t.types,
  filter: t.filter.map(rowOf),
});

/** The status a task shows: its state, or the pause's reason. */
export type AutomationState = "active" | "ended" | `paused.${AutomationPauseReason}`;

export const automationState = (t: Pick<Automation, "status" | "pauseReason">): AutomationState =>
  t.status === "paused" ? `paused.${t.pauseReason ?? "creator"}` : t.status;

/** The browser's IANA zone (sent on create; the kernel uses it only when the account has none). */
export function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** A review class the kernel records as `review:<class>` (`reviewHoldOf`). */
export type ReviewHoldKind = "command" | "write" | "read";

/**
 * `review:<class>`: a call the command review held in an unattended run, which no one could
 * approve. Never a grant: shown on the task run only, never offered to add; null for other keys.
 */
export const reviewHoldOf = (key: string): ReviewHoldKind | null => {
  const kind = key.startsWith("review:") ? key.slice("review:".length) : null;
  return kind === "command" || kind === "write" || kind === "read" ? kind : null;
};

/** `connection:<slug>`: a personal connector the run needed and the creator has not connected. */
export const connectionOf = (key: string): string | null =>
  key.startsWith("connection:") ? key.slice("connection:".length) : null;

/** A chat target's value in a select (and back). */
export const chatKey = (c: Pick<AutomationChat, "connectionId" | "chatId" | "chatType">): string =>
  `${c.connectionId}\n${c.chatId}\n${c.chatType}`;

/** `YYYY-MM-DD` of an instant in a zone (the date an expiry shows). */
export function dateIn(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

/** The instant a task with an end date `YYYY-MM-DD` ends: the end of that day in its zone. */
export function endOfDayIn(date: string, timeZone: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, 23, 59, 59);
  // the zone's offset at that moment: its wall clock read back as UTC, minus the instant
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(guess))
      .map((p) => [p.type, p.value]),
  );
  const wall = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return new Date(guess - (wall - guess)).toISOString();
}
