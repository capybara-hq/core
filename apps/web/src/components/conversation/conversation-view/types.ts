import type { ConversationPageProps } from "@capybara-hq/design";
import type { ReactNode } from "react";
import type { AgentsSummary } from "../../../lib/subagents";
import type { ThreadProps } from "../Thread";

/** What Task 20 adds around the thread: the right area (title-bar panels, properties, panel). */
export type RightAreaSlot = {
  titleBarPanels: ConversationPageProps["titleBar"]["panels"];
  properties: { pressed: boolean; onToggle(): void };
  right: "none" | "properties" | "panel";
  propertiesNode?: ReactNode;
  panelNode?: ReactNode;
  /** The agent map dialog while the hash names it (agent map spec §9). */
  agentMap?: ReactNode;
  /**
   * The composer's agents chip (design spec §6.16.29, AC3): every sub-agent of the tree, how many
   * run and wait, and the map's opener; absent until the conversation has a sub-agent.
   */
  agents?: AgentsSummary & { taskCount: number; onOpen(): void };
  onCloseRight(): void;
  /** The open panel is maximised inside the page (its full-screen button; Esc restores). */
  rightFull?: boolean;
  onRightFullChange?(full: boolean): void;
  /** The open area's read is on its way (its loading state; `title`: the open panel's). */
  loading?: true | { title: string };
  thread: Pick<
    ThreadProps,
    | "onOpenFile"
    | "onMoreFiles"
    | "onOpenOutput"
    | "selectedFile"
    | "removedFiles"
    | "listedFiles"
    | "filePaths"
    | "renderCard"
    | "questionPanel"
    | "openSubagent"
    | "onOpenSubagent"
    | "onOpenAgent"
    | "onOpenAgentMap"
    | "onOpenTask"
  >;
};
