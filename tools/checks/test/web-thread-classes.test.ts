import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { root } from "../src/cli/report.js";
import { threadClassFindings } from "../src/web-thread-classes.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/web-thread-classes/${name}`, import.meta.url));
const short = (dir: string) =>
  threadClassFindings(dir).map((f) => [f.file.slice(dir.length + 1), f.line, f.message]);

describe("web-thread-classes", () => {
  it("a producer without a class and a stale class fail", () => {
    const dir = fixture("violation");
    expect(short(dir)).toEqual([
      [
        "packages/kernel/src/conversations/events.ts",
        6,
        expect.stringContaining('the tool view kind "handoff" has no class in TOOL_VIEW_CLASS'),
      ],
      ["apps/web/src/lib/process.ts", 9, expect.stringContaining('TOOL_VIEW_CLASS has "edit"')],
      [
        "packages/plugin-sdk/src/tool.ts",
        4,
        expect.stringContaining('the card placement "pinned" has no class in CARD_CLASS'),
      ],
    ]);
  });

  it("tables that match the producers pass", () => {
    expect(threadClassFindings(fixture("ok"))).toEqual([]);
  });

  it("a moved schema or table fails instead of passing silently", () => {
    const dir = fixture("missing");
    expect(threadClassFindings(dir).map((f) => f.message)).toEqual([
      expect.stringContaining("ToolViewSchema not found"),
      expect.stringContaining("ToolResult.card.placement not found"),
    ]);
  });

  it("the repository's tables match its producers", () => {
    expect(threadClassFindings(root)).toEqual([]);
  });
});
