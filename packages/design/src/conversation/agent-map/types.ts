import type { AgentMapStatus } from "../agent-status";
import type { BackgroundTaskItem } from "../subagents";

export type AgentMapNode = {
  id: string;
  /** The task description (the root: the conversation title). */
  description: string;
  model: string;
  durationMs: number;
  tokens: number;
  status: AgentMapStatus;
  /** What the agent does now ("Bash · grep …", the status line's summary), while it works. */
  action?: string;
  /** In dispatch order, oldest first (as the kernel's tree gives them): drawn newest first. */
  children: AgentMapNode[];
};

/** The root's own background tasks (the same rows as the properties panel's). */
export type AgentMapBackground = BackgroundTaskItem;

/** One tool call of level 2: the tool name and its display summary. */
export type AgentToolCallRow = {
  id: string;
  /** The tool name ("Bash", "Read"). */
  tool: string;
  /** The display summary (`Bash` description, `Read` path, …). */
  summary: string;
  running: boolean;
  /** Epoch ms; the running call's clock counts from it. */
  startedAt?: number;
  /** A range after the summary (e.g. "Lines 1–180"). */
  range?: string;
};

export type Spawner = { id: string; label: string };
