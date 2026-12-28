// The agent map (spec §6.16.28, agent map spec §9): a dialog over the conversation page whose
// level 1 is the agents as an indented vertical list at the conversation column's width (every
// sub-agent one two-line row under its parent on elbow rules, status only as a dot with the legend
// in a tooltip) and the root's background tasks under the list; level 2 is one agent's summary
// (AgentDetail), level 3 its transcript (TranscriptFrame).

export {
  AgentDetail,
  type AgentDetailProps,
  TranscriptFrame,
  type TranscriptFrameProps,
} from "./agent-map/detail";
export { AgentMapDialog, type AgentMapDialogProps } from "./agent-map/shared";
export { AgentMapTree, type AgentMapTreeProps } from "./agent-map/tree";
export type {
  AgentMapBackground,
  AgentMapNode,
  AgentToolCallRow,
} from "./agent-map/types";
