export interface ToolResult {
  card?: {
    view: string;
    placement?: "output" | "pinned" | "process";
  };
}
