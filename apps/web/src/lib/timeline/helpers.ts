import type { ToolAnswers, ToolRowData } from "@capybara-hq/design";
import type {
  Approver,
  BackgroundTaskStatus,
  CommandAsk,
  ConversationEvent,
  FormAnswer,
  InputForm,
  ToolInfo,
} from "../conversations";
import { formText } from "../questions";
import { inputValue } from "../streaming-tool-view";
import type { CommandAskRow, QuestionOutcome, RunLimit, TimelineTool, Waiter } from "./types";

export const TERMINAL = new Set<ConversationEvent["type"]>([
  "run_finished",
  "run_failed",
  "run_aborted",
]);

/** The builtin tool that dispatches sub-agents. */
export const AGENT_TOOL = "Agent";
/** The builtin image tool: while it runs, its images show as placeholders. */
export const GENERATE_IMAGE_TOOL = "GenerateImage";
/** The most images one call may ask for (the kernel's `models.imageMaxPerCall` maximum). */
const MAX_IMAGES_PER_CALL = 10;
/** The builtin question tool: its row reads "Asked <header>" (design kind `question`, §6.16.9). */
export const QUESTION_TOOL = "AskUserQuestion";
/** The builtin shell tool; `run_in_background: true` makes a background task. */
export const BASH_TOOL = "Bash";
/** The builtins that name a background task by `task_id`: their rows show its description. */
export const TASK_TOOLS = new Set(["TaskOutput", "TaskStop"]);
/** A background launch's result starts with the task's id (kernel `background/launch.ts`). */
export const STARTED_TASK = /^Started background task (bt_[a-z0-9]+) /;

export const RUN_LIMITS: ReadonlySet<string> = new Set<RunLimit>([
  "max_steps",
  "max_duration",
  "budget",
  "max_output",
]);

export const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** An input value as text, bounded (`INPUT_VALUE_MAX_CHARS`: a value can be 512 KB). */
export const valueText = (v: unknown): string => inputValue(v);

export const stepKey = (runId: string, step: number) => `${runId}:${step}`;
export const callKey = (runId: string | null, callId: string) => `${runId ?? ""}\u0000${callId}`;
/** A tool group's key: by its first call, so a streaming group and the logged one match (D8). */
export const toolGroupKey = (firstCallKey: string) => `g${firstCallKey}`;
/** A row id that is a call key (an `agent` call never dispatched), not a sub-agent id. */
export const isCallKey = (id: string) => id.includes("\u0000");

/**
 * What a compaction divider shows as saved: the summary event's estimate, or null when nothing was
 * saved (0): "saved 0 tokens" is no news, the divider stays plain.
 */
export const savedTokensOf = (saved: number): number | null => (saved === 0 ? null : saved);

export const joinText = (blocks: { type: string; text?: string }[], type: "text" | "thinking") =>
  blocks
    .filter((b) => b.type === type)
    .map((b) => b.text ?? "")
    .join("");

export const firstLine = (s: string) =>
  s
    .split("\n")
    .find((l) => l.trim() !== "")
    ?.trim() ?? "";

/** How many images a `GenerateImage` call asked for: `n` when an integer 1–10, else 1. */
export function wantedImages(input: unknown): number {
  const n = asRecord(input).n;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_IMAGES_PER_CALL ? n : 1;
}

export const generatingImage = (t: TimelineTool) =>
  t.toolKey === GENERATE_IMAGE_TOOL && t.row.status === "running" && t.row.waiting === undefined;

/**
 * An unresolved launch is not confirmed by its own failed start or an unknown stop outcome.
 * These reasons only affect calls whose original tool result did not confirm the start.
 */
export const launchUnconfirmed = (t: {
  status: BackgroundTaskStatus;
  lostReason?: string | null | undefined;
}): boolean =>
  (t.status === "lost" || t.status === "failed") &&
  ((t.lostReason ?? "").startsWith("launch") ||
    t.lostReason === "stop_unconfirmed" ||
    t.lostReason === "stop_confirmed");

/** A list status of a run that is still going. */
export const isActiveView = (s: string) => s === "queued" || s === "running" || s === "waiting";

/** An approval's {@link Waiter} from its event; undefined in logs older than the field. */
export function approverOf(a: Approver): Waiter | undefined {
  if (a.requestedFor) return { kind: "account", accountId: a.requestedFor };
  if (a.approverRole) return { kind: "role", role: a.approverRole };
  return undefined;
}

/** `{ approver }` for an entry when the event names one, else nothing. */
export const approverField = (a: Approver): { approver?: Waiter } => {
  const w = approverOf(a);
  return w === undefined ? {} : { approver: w };
};

/** The row copy of a command ask, from its facts (see {@link CommandAskRow}). */
export function commandAskRowOf(c: CommandAsk): CommandAskRow {
  if (c.escalation !== undefined) return { key: "escalation" };
  const reach = c.permissionScope;
  if (reach !== undefined) {
    const dirs = reach.writeDirectories.join(", ");
    const hosts = reach.hosts.join(", ");
    const target = c.targetPath ?? c.path;
    if (c.kind === "read" && dirs === "" && target !== undefined)
      return { key: "read", path: target };
    const conversation = c.directoryScope === "conversation";
    if (dirs !== "" && hosts !== "")
      return {
        key: conversation ? "writeConversationAndHosts" : "writeAndHosts",
        path: dirs,
        hosts,
      };
    if (dirs !== "") return { key: conversation ? "writeConversation" : "write", path: dirs };
    if (hosts !== "") return { key: "hosts", hosts };
  }
  return c.rule === null ? { key: "reviewModel" } : { key: "rule", rule: c.rule };
}

/** The question row's preview: the first question's header, else its text, else the title. */
export function questionPreview(input: unknown, info: ToolInfo | undefined): string | undefined {
  const questions = asRecord(input).questions;
  const first = Array.isArray(questions) ? asRecord(questions[0]) : {};
  for (const k of ["header", "question"]) {
    const v = first[k];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return info?.title ?? undefined;
}

function questionOutcomeKind(outcome: QuestionOutcome["outcome"]): ToolAnswers["outcome"] {
  if (outcome === "answered") return "answered";
  if (outcome === "skipped") return "skipped";
  return "none";
}

/**
 * A question row's answers (§6.16.9): each field's label (the question) and its answer as read:
 * a choice's label, the chosen option labels, the Other text; none when skipped or ended.
 */
export function questionAnswers(
  form: InputForm,
  outcome: QuestionOutcome,
  locale: "zh" | "en",
): ToolAnswers {
  const answer = outcome.outcome === "answered" ? (outcome.answer ?? {}) : {};
  const separator = locale === "zh" ? "、" : ", ";
  const read = (f: InputForm["fields"][number], v: FormAnswer[string] | undefined) => {
    if (v === undefined) return null;
    const choice = f.choices?.find((c) => c.value === v);
    if (choice !== undefined) return formText(choice.label, locale);
    if (Array.isArray(v)) return v.length === 0 ? null : v.join(separator);
    return String(v);
  };
  return {
    outcome: questionOutcomeKind(outcome.outcome),
    pairs: form.fields.map((f) => ({
      question: formText(f.label, locale),
      answer: read(f, answer[f.key]),
    })),
  };
}

/** A placeholder returned for an unknown key has no trusted input view or label fields. */
export function knownTool(info: ToolInfo | undefined) {
  return info?.source && info.source.kind !== "unknown" ? info : undefined;
}

/** Only a declared command and its display description are safe to open by default. */
export function commandFields(info: ToolInfo | undefined) {
  if (info?.kind !== "command") return undefined;
  const v = info.inputView;
  if (v?.kind === "command") return v;
  if (v == null && info.keyArgs.includes("command"))
    return { command: "command", description: "description" };
  return undefined;
}

export function callPreview(
  info: ToolInfo | undefined,
  input: Record<string, unknown>,
  row: ToolRowData,
): Pick<TimelineTool, "preview"> {
  if (!info) return { preview: "manual" };
  if (row.kind !== "command") return {};
  const fields = commandFields(info);
  return {
    preview:
      fields &&
      row.detail?.command?.trim() &&
      Object.keys(input).every(
        (k) => (k === fields.command || k === fields.description) && typeof input[k] === "string",
      )
        ? "command"
        : "manual",
  };
}

/** Legacy text results have no contentTypes. Any reported types must be plain text only. */
export function plainTextResult(p: Extract<ConversationEvent, { type: "tool_result" }>["payload"]) {
  return (
    p.isError === false &&
    typeof p.content === "string" &&
    p.outputId === undefined &&
    p.review?.decision !== "deny" &&
    p.card === undefined &&
    !p.media?.length &&
    p.loadedTools === undefined &&
    (p.contentTypes === undefined ||
      (Array.isArray(p.contentTypes) &&
        p.contentTypes.length === 1 &&
        p.contentTypes[0] === "text"))
  );
}

/** Only a successful command is eligible for automatic expansion. */
export function plainResult(p: Extract<ConversationEvent, { type: "tool_result" }>["payload"]) {
  return (
    plainTextResult(p) &&
    (p.view === undefined ||
      (p.view.kind === "command" && p.view.exitCode === 0 && p.view.timedOut === false))
  );
}

function streamingViewField(info: ToolInfo): string | undefined {
  const v = info.inputView;
  if (v?.kind === "file_write" || v?.kind === "file_edit") return v.path;
  if (v?.kind === "command") return v.command;
  return undefined;
}

function streamingKeyArg(
  rec: Record<string, unknown>,
  info: ToolInfo,
): { resolved: true; value: string | undefined } | { resolved: false } {
  const declared = info.keyArgs.length > 0;
  const viewField = streamingViewField(info);
  if (viewField !== undefined && Object.hasOwn(rec, viewField)) {
    const val = rec[viewField];
    if (val !== undefined) return { resolved: true, value: valueText(val) };
  }
  if (declared || viewField !== undefined) return { resolved: true, value: undefined };
  return { resolved: false };
}

/**
 * Unknown tools have no key argument. Commands use only their declared command field. A
 * streaming call whose tool declares its key arguments (or a path / command in its input view)
 * never falls back: a model often streams `content` before `file_path`, and the content is no
 * key argument. It shows none until a declared one has parsed.
 */
export function keyArgOf(
  name: string,
  input: unknown,
  info: ToolInfo | undefined,
  streaming = false,
): string | undefined {
  const rec = asRecord(input);
  if (TASK_TOOLS.has(name))
    return typeof rec.task_id === "string" ? valueText(rec.task_id) : undefined;
  if (!info) return undefined;
  if (info.kind === "command") {
    const fields = commandFields(info);
    const value = fields && rec[fields.command];
    return typeof value === "string" ? valueText(value) : undefined;
  }
  for (const k of info.keyArgs) {
    if (Object.hasOwn(rec, k) && rec[k] !== undefined) return valueText(rec[k]);
  }
  if (streaming) {
    const streamed = streamingKeyArg(rec, info);
    if (streamed.resolved) return streamed.value;
  }
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string" && k !== "description") return v;
  }
  return undefined;
}
