export const CARD_CLASS: Record<string, string> = {
  output: "event",
  pinned: "state",
  process: "rail",
};

export const TOOL_VIEW_CLASS: Record<string, "rail" | "event"> = {
  command: "rail",
  reveal: "event",
  handoff: "event",
};
