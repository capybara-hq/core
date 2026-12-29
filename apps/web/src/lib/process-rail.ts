import type { ModelRef } from "./conversations";
import type { ProcessEntry, ProcessStep } from "./process";
import type { TimelineSubagent, TimelineTool } from "./timeline";

// ── The rail: its rows and its sections ─────────────────────────────────────

type Extra = Extract<ProcessStep, { kind: "network-facts" | "card" }>;
type Folded = Extract<ProcessStep, { kind: "decided" }>["entry"];

/** One rail row: a step, with the process cards and network facts of its calls under it. */
export type RailItem =
  | { kind: "thinking"; key: string; e: Extract<ProcessStep, { kind: "thinking" }> }
  | { kind: "narration"; key: string; text: string }
  | { kind: "tool"; key: string; tools: TimelineTool[]; extras: Extra[] }
  | { kind: "subagent"; key: string; row: TimelineSubagent }
  | { kind: "note"; key: string; step: Extract<ProcessStep, { kind: "note" }> }
  | { kind: "decided"; key: string; e: Folded }
  | { kind: "extra"; key: string; extra: Extra };

/**
 * A block's steps as rail rows: one per model step's tool calls (a `tools` entry runs on across
 * steps, so it is split where the step changes; the row's key is its first call's); a process
 * card or a network fact goes under the step of the call that made it; thinking the model does
 * not show is left out. `byCall`: each call's row.
 */
export function railItems(
  b: ProcessEntry,
  reasoningOf: (m: ModelRef) => boolean | undefined,
): { items: RailItem[]; byCall: Map<string, Extract<RailItem, { kind: "tool" }>> } {
  const items: RailItem[] = [];
  const byCall = new Map<string, Extract<RailItem, { kind: "tool" }>>();
  for (const s of b.steps) {
    switch (s.kind) {
      case "thinking":
        if (s.model === null || reasoningOf(s.model) !== false)
          items.push({ kind: "thinking", key: s.key, e: s });
        break;
      case "narration":
        items.push({ kind: "narration", key: s.key, text: s.text });
        break;
      case "tools": {
        let item: Extract<RailItem, { kind: "tool" }> | null = null;
        let at: string | null = null;
        for (const r of s.rows) {
          const step = r.step === undefined ? `call:${r.callId}` : `${r.step.runId}:${r.step.step}`;
          if (item === null || step !== at) {
            item = { kind: "tool", key: `tool:${r.row.id}`, tools: [], extras: [] };
            at = step;
            items.push(item);
          }
          item.tools.push(r);
          byCall.set(r.callId, item);
        }
        break;
      }
      case "network-facts":
      case "card": {
        const at = byCall.get(s.callId);
        if (at !== undefined) at.extras.push(s);
        else items.push({ kind: "extra", key: s.key, extra: s });
        break;
      }
      case "subagent":
        items.push({ kind: "subagent", key: s.key, row: s.row });
        break;
      case "note":
        items.push({ kind: "note", key: s.key, step: s });
        break;
      case "decided":
        items.push({ kind: "decided", key: s.key, e: s.entry });
        break;
    }
  }
  return { items, byCall };
}

/** One item of a task list: its words (Markdown emphasis removed) and whether it is checked. */
export type TaskListItem = { label: string; done: boolean };

const TASK_LINE = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/;

/**
 * The task list in a pinned card's Markdown (`- [x] done`, `- [ ] open`, as the todo plugin writes
 * it), or null when the text holds none. The words lose their emphasis marks and an in-progress
 * suffix, so an item reads the same while it runs and once done.
 */
export function parseTaskList(text: string | undefined): TaskListItem[] | null {
  if (text === undefined) return null;
  const items: TaskListItem[] = [];
  for (const line of text.split("\n")) {
    const m = TASK_LINE.exec(line);
    if (m === null) continue;
    const label = (m[2] ?? "")
      .replace(/\*\*|__|~~/g, "")
      .replace(/\s*\(in progress\)\s*$/i, "")
      .trim();
    if (label !== "") items.push({ label, done: m[1] !== " " });
  }
  return items.length > 0 ? items : null;
}

/** A stretch of the rail run under one task list item (#924). */
export type RailSection = {
  /** The first item's key, prefixed: stable while the section grows. */
  key: string;
  /**
   * The item that was current (the list's first unchecked one) when the steps ran: its words and
   * whether the run's latest list has it done; null before the run's first list, or while no item
   * was open.
   */
  task: { index: number; label: string; done: boolean } | null;
  items: RailItem[];
  /** The index of the section's first item among the block's rail items. */
  start: number;
};

/**
 * The rail's items cut into sections by the task list that was current when each ran: the latest
 * task-list card before the step (a list written by a step applies from the next step on, so the
 * step that marks an item done stays in that item's section). A block with no list is one
 * section with no task.
 */
export function sectionRail(
  items: readonly RailItem[],
  lists: ProcessEntry["taskLists"],
): RailSection[] {
  const inBlock = new Set<string>();
  for (const it of items) if (it.kind === "tool") for (const t of it.tools) inBlock.add(t.callId);
  // lists written before the block apply from its start; the block's own after their step
  let current: TaskListItem[] | null = null;
  const written = new Map<string, TaskListItem[]>();
  for (const c of lists.cards) {
    const parsed = parseTaskList(c.text);
    if (parsed === null) continue;
    if (inBlock.has(c.callId)) written.set(c.callId, parsed);
    else current = parsed;
  }
  const latest = parseTaskList(lists.latest?.text);
  const sections: RailSection[] = [];
  items.forEach((it, i) => {
    const index = current === null ? -1 : current.findIndex((x) => !x.done);
    const last = sections.at(-1);
    if (last === undefined || (last.task?.index ?? -1) !== index) {
      const now = index < 0 ? undefined : current?.[index];
      const end = index < 0 ? undefined : latest?.[index];
      sections.push({
        key: `section:${it.key}`,
        task:
          now === undefined
            ? null
            : { index, label: end?.label ?? now.label, done: end?.done ?? false },
        items: [],
        start: i,
      });
    }
    sections.at(-1)?.items.push(it);
    if (it.kind === "tool") {
      for (const t of it.tools) current = written.get(t.callId) ?? current;
    }
  });
  return sections;
}
