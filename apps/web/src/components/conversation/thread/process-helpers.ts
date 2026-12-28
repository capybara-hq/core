import {
  type IconName,
  type ProcessBlockProps,
  type RailStepProps,
  type ToolRowData,
  waitingText,
} from "@capybara-hq/design";
import type { useTranslations } from "next-intl";
import { orgIconUrl } from "../../../lib/catalog";
import type { ToolInfo } from "../../../lib/conversations";
import type { ProcessStep, RailItem } from "../../../lib/process";
import type { TimelineTool } from "../../../lib/timeline";

/** Steps a running, waiting, stopped or failed block draws before its fold row (spec §1.3). */
export const LIVE_STEPS = 4;

/** How often at most the running head announces a new step (spec §7, accessibility). */
export const ANNOUNCE_MS = 3000;

/**
 * While the current call still streams its input, its visible label (path, description) follows
 * sooner; what is announced (the live region) keeps {@link ANNOUNCE_MS}.
 */
export const STREAM_ANNOUNCE_MS = 300;

export type Extra = Extract<ProcessStep, { kind: "network-facts" | "card" }>;

/** The kind icon of a tool row whose info is not read yet (the tools read is on its way). */
const ROW_KIND_ICON: Record<ToolRowData["kind"], IconName> = {
  command: "terminal",
  read: "file-text",
  edit: "square-pen",
  search: "search",
  connector: "connector",
  meta: "extension",
  task: "agent",
  tool: "extension",
  question: "extension",
};

export type Kind = ProcessBlockProps["kinds"][number];

type ChatT = ReturnType<typeof useTranslations<"chat">>;

function catalogSourceLabel(
  info: ToolInfo | undefined,
  itemId: string,
  locale: "zh" | "en",
): string {
  const src = info?.source;
  if (src?.kind === "extension") return src.displayName[locale];
  if (src?.kind === "connector") return src.name;
  return info?.title ?? info?.key ?? itemId;
}

/** A tool's mark (`ToolInfo.icon`, spec §2): a named icon, or its catalog item's icon. */
export function toolKind(
  info: ToolInfo | undefined,
  rowKind: ToolRowData["kind"],
  orgId: string,
  label: (name: IconName) => string,
  locale: "zh" | "en",
): Kind {
  const icon = info?.icon;
  if (icon?.kind === "catalog") {
    return {
      key: `catalog:${icon.itemId}`,
      icon: { src: orgIconUrl(orgId, icon.itemId) },
      label: catalogSourceLabel(info, icon.itemId, locale),
    };
  }
  const name: IconName = icon?.kind === "name" ? icon.name : ROW_KIND_ICON[rowKind];
  return { key: name, icon: { name }, label: label(name) };
}

export function kindLabelOf(name: IconName, t: ChatT): string {
  const labels: Partial<Record<IconName, string>> = {
    terminal: t("process.kind.terminal"),
    "file-text": t("process.kind.file-text"),
    "square-pen": t("process.kind.square-pen"),
    search: t("process.kind.search"),
    globe: t("process.kind.globe"),
    skills: t("process.kind.skills"),
    agent: t("process.kind.agent"),
    "list-checks": t("process.kind.list-checks"),
    connector: t("process.kind.connector"),
  };
  return labels[name] ?? t("process.kind.extension");
}

/** A live call: running, pending, or still streaming its input. */
export const isLiveRow = (r: ToolRowData) =>
  r.status === "running" || r.status === "pending" || r.status === "streaming";

/**
 * A call as the running head names it (spec §1.3): a command by its description when it has one
 * (the words the model gave it, never the raw command line), else by the tool and its first line.
 */
export function stepLabel(r: ToolRowData): string {
  if (r.kind === "command" && r.description) return r.description;
  return [r.name, r.keyArg?.split("\n")[0]].filter(Boolean).join(" ");
}

export type ProcessSummary = {
  kinds: Kind[];
  thoughts: number;
  tools: number;
  allDone: boolean;
  errors: number;
  current: string | null;
  currentStreaming: boolean;
  waitingWords: string | null;
};

type SummaryAccumulator = ProcessSummary & {
  addKind(k: Kind): void;
};

function accumulateToolItem(
  it: Extract<RailItem, { kind: "tool" }>,
  acc: SummaryAccumulator,
  kindOf: (r: TimelineTool) => Kind,
  t: ChatT,
  locale: "zh" | "en",
): void {
  for (const tool of it.tools) {
    const r = tool.row;
    acc.tools++;
    acc.allDone &&= r.status === "done";
    if (r.status === "failed") acc.errors++;
    acc.addKind(kindOf(tool));
    acc.current = stepLabel(r);
    acc.currentStreaming = r.status === "streaming";
    if (isLiveRow(r) && r.waiting !== undefined) {
      acc.waitingWords ??= waitingText(r.waiting, r.waitingFor, locale);
    }
  }
  // several commands running side by side: the first one's words and how many more
  const liveCommands = it.tools.filter((x) => x.row.kind === "command" && isLiveRow(x.row));
  const first = liveCommands[0];
  if (first !== undefined && liveCommands.length > 1) {
    acc.current = t("process.moreCommands", {
      first: stepLabel(first.row),
      n: liveCommands.length,
      more: liveCommands.length - 1,
    });
    acc.currentStreaming = liveCommands.some((x) => x.row.status === "streaming");
  }
}

function accumulateSubagentItem(
  it: Extract<RailItem, { kind: "subagent" }>,
  acc: SummaryAccumulator,
  t: ChatT,
  locale: "zh" | "en",
): void {
  const r = it.row.row;
  acc.tools++;
  acc.allDone &&= r.status === "completed";
  if (r.status === "failed") acc.errors++;
  acc.addKind({ key: "agent", icon: { name: "agent" }, label: t("process.kind.agent") });
  acc.current = `${t("process.subagent")} ${r.description}`;
  acc.currentStreaming = false;
  if (r.status === "waiting") {
    acc.waitingWords ??= waitingText(r.waiting ?? "approval", undefined, locale);
  }
}

/** Summarizes rail items for the process block head: kinds in first-use order, counts, latest step. */
export function summarizeProcessItems(
  items: readonly RailItem[],
  kindOf: (r: TimelineTool) => Kind,
  t: ChatT,
  locale: "zh" | "en",
): ProcessSummary {
  const seen = new Set<string>();
  const acc: SummaryAccumulator = {
    kinds: [],
    thoughts: 0,
    tools: 0,
    allDone: true,
    errors: 0,
    current: null,
    currentStreaming: false,
    waitingWords: null,
    addKind(k: Kind) {
      if (seen.has(k.key)) return;
      seen.add(k.key);
      acc.kinds.push(k);
    },
  };
  for (const it of items) {
    if (it.kind === "thinking") {
      acc.thoughts++;
      acc.addKind({
        key: "thinking",
        icon: { name: "lightbulb" },
        label: t("process.kind.thinking"),
      });
      acc.current = t("process.thinking");
      acc.currentStreaming = false;
    } else if (it.kind === "tool") {
      accumulateToolItem(it, acc, kindOf, t, locale);
    } else if (it.kind === "subagent") {
      accumulateSubagentItem(it, acc, t, locale);
    }
  }
  return acc;
}

/** A step's kind icon, live or not: the head spins, a live row says its state in words (§1.3). */
export function stepIconOf(
  it: RailItem,
  kindOf: (r: TimelineTool) => Kind,
  byCall: ReadonlyMap<string, Extract<RailItem, { kind: "tool" }>>,
): RailStepProps["icon"] {
  switch (it.kind) {
    case "thinking":
      return { name: "lightbulb" };
    case "narration":
      return "dot";
    case "tool":
      return it.tools[0] !== undefined ? kindOf(it.tools[0]).icon : { name: "extension" };
    case "subagent":
      return { name: "agent" };
    case "note":
      return { name: it.step.note === "compacted" ? "archive" : "refresh" };
    case "decided": {
      if (it.e.kind === "subagent-wait") return { name: "agent" };
      const callId = it.e.kind === "device-code" ? it.e.callId : it.e.item.callId;
      const call = byCall.get(callId)?.tools.find((x) => x.callId === callId);
      return call !== undefined ? kindOf(call).icon : { name: "check" };
    }
    case "extra":
      return { name: it.extra.kind === "card" ? "extension" : "globe" };
  }
}

/** The call a folded device code came from (its status says whether the code was used). */
export function callOfDecided(
  e: Extract<RailItem, { kind: "decided" }>["e"],
  byCall: ReadonlyMap<string, Extract<RailItem, { kind: "tool" }>>,
): TimelineTool | undefined {
  if (e.kind !== "device-code") return undefined;
  return byCall.get(e.callId)?.tools.find((x) => x.callId === e.callId);
}
