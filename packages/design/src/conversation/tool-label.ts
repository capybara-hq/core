import type { ToolRowData } from "./tool-row";
/** The key argument preview's length before it is cut with "…". */
export const KEY_ARG_MAX = 80;

/** The key argument as the row previews it: its first line, at most {@link KEY_ARG_MAX} characters. */
export function keyArgPreview(s: string): string {
  const nl = s.indexOf("\n");
  const first = nl < 0 ? s : s.slice(0, nl);
  // a long line is cut before it is split into code points (a streaming command can be 512 KB)
  const chars = [...first.slice(0, 2 * KEY_ARG_MAX + 1)];
  if (chars.length > KEY_ARG_MAX) return `${chars.slice(0, KEY_ARG_MAX).join("")}…`;
  return nl >= 0 ? `${first}…` : first;
}

// Match only the exact localized built-in summaries. A different outcome can end with the same ID.
export function completedAction(
  row: ToolRowData,
  preview: string | undefined,
  extra: string | undefined,
) {
  if (row.status !== "done" || row.tool || !preview || preview !== row.keyArg) return;
  if (
    row.name === "Platform" &&
    (extra === `调用平台操作 ${preview}` || extra === `Called ${preview}`)
  )
    return "tool.verb.platform";
  if (
    row.name === "ReadToolOutput" &&
    (extra === `已读取输出 ${preview}` || extra === `Read output ${preview}`)
  )
    return "tool.verb.output";
}
