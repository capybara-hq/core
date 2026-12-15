import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DesignProvider, resultFacts, ToolGroup, ToolRow, type ToolRowData } from "../src/index";

afterEach(cleanup);

const wrap = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);
const css = readFileSync(resolve(import.meta.dirname, "../src/styles/conversation.css"), "utf8");

describe("resultFacts (§6.16.9 result table)", () => {
  it("a flat object of scalars is one fact per key, in order", () => {
    expect(resultFacts('{"ok":true,"count":3,"note":null,"name":"a"}')).toEqual([
      { key: "ok", value: "true" },
      { key: "count", value: "3" },
      { key: "note", value: "null" },
      { key: "name", value: "a" },
    ]);
  });

  it("preserves large identifiers, exponent notation and decimal precision verbatim", () => {
    expect(
      resultFacts('{"id":9007199254740993,"limit":1e400,"ratio":0.10000000000000001}'),
    ).toEqual([
      { key: "id", value: "9007199254740993" },
      { key: "limit", value: "1e400" },
      { key: "ratio", value: "0.10000000000000001" },
    ]);
  });

  it("leaves numbers too long to show in full in the raw result", () => {
    expect(resultFacts(`{"id":${"9".repeat(1001)}}`)).toBeNull();
  });

  it("http(s) string values carry a link; other schemes do not", () => {
    expect(
      resultFacts('{"a":"https://example.com/x?y=1","b":"ftp://h/x","c":"see https://e.com"}'),
    ).toEqual([
      { key: "a", value: "https://example.com/x?y=1", href: "https://example.com/x?y=1" },
      { key: "b", value: "ftp://h/x" },
      { key: "c", value: "see https://e.com" },
    ]);
  });

  it("leaves nested values in the tool detail", () => {
    expect(resultFacts('{"ctx":{"ts":"1"}}')).toBeNull();
    expect(resultFacts('{"ok":true,"ids":[1,2]}')).toBeNull();
  });

  it("more than six keys, none, arrays, scalars and non-JSON are not facts", () => {
    expect(resultFacts('{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7}')).toBeNull();
    expect(resultFacts('{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6}')).toHaveLength(6);
    expect(resultFacts("{}")).toBeNull();
    expect(resultFacts("[1,2]")).toBeNull();
    expect(resultFacts('"text"')).toBeNull();
    expect(resultFacts("42")).toBeNull();
    expect(resultFacts("done: ok")).toBeNull();
    expect(resultFacts('{"a":')).toBeNull();
    expect(resultFacts(undefined)).toBeNull();
  });

  it("an overlong value is cut", () => {
    const [f] = resultFacts(JSON.stringify({ a: "x".repeat(5000) })) ?? [];
    expect(f?.value.length).toBeLessThan(1100);
    expect(f?.value.endsWith("…")).toBe(true);
  });
});

describe("tool result table on rows", () => {
  const output = '{"message_link":"https://example.com/m/1","message_ts":"1"}';
  const row = (over: Partial<ToolRowData> = {}): ToolRowData => ({
    id: "t1",
    kind: "connector",
    name: "Slack",
    tool: "send_message",
    status: "done",
    detail: { output },
    ...over,
  });
  const facts = (c: ParentNode) => c.querySelector('[data-part="tool-result-facts"]');

  it("a done connector call shows the table always visible, links safe, tooltips whole", () => {
    const { container } = wrap(<ToolGroup rows={[row()]} />);
    const t = facts(container) as HTMLElement;
    expect(t).not.toBeNull();
    // the detail is closed: the table is not the expanded IN / OUT
    expect(container.querySelector('[data-part="tool-detail"]')).toBeNull();
    const keys = [...t.querySelectorAll("dt")].map((d) => d.textContent);
    expect(keys).toEqual(["message_link", "message_ts"]);
    const a = within(t).getByRole("link");
    expect(a.getAttribute("href")).toBe("https://example.com/m/1");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(t.querySelectorAll("dd")[1]?.getAttribute("title")).toBe("1");
  });

  it("a row inside a group box draws it too, and generic tools count", () => {
    const { container } = wrap(
      <ToolGroup rows={[row(), { ...row({ id: "t2", kind: "tool" }) }]} open />,
    );
    expect(container.querySelectorAll('[data-part="tool-result-facts"]')).toHaveLength(2);
    const r = wrap(<ToolRow row={row()} />);
    expect(r.container.querySelector('[data-part="tool-result-facts"]')).not.toBeNull();
  });

  it("only for done connector / tool calls with a whole output", () => {
    for (const kind of ["command", "read", "edit", "search", "question", "meta", "task"] as const) {
      const { container, unmount } = wrap(<ToolGroup rows={[row({ kind })]} />);
      expect(facts(container), kind).toBeNull();
      unmount();
    }
    for (const over of [
      { status: "running" as const },
      { status: "failed" as const },
      { detail: { output: "plain text" } },
      { detail: { output, outputBytes: 5000, outputShownBytes: output.length } },
    ]) {
      const { container, unmount } = wrap(<ToolGroup rows={[row(over)]} />);
      expect(facts(container)).toBeNull();
      unmount();
    }
  });

  it("the table is a panel, small, key faint over ink code value; compact stacks key over value", () => {
    expect(css).toMatch(/\.cb-result-facts \{[^}]*background: var\(--cb-panel\);/);
    expect(css).toMatch(/\.cb-result-facts \{[^}]*border-radius: var\(--cb-radius-md\);/);
    expect(css).toMatch(/\.cb-result-fact > dt \{[^}]*color: var\(--cb-faint\);/);
    expect(css).toMatch(/\.cb-result-fact > dd \{[^}]*font-family: var\(--cb-font-code\);/);
    expect(css).toMatch(/\.cb-result-fact > dd \{[^}]*text-overflow: ellipsis;/);
    expect(css).toMatch(
      /@media not all and \(min-width: 600px\) \{\s*\.cb-result-facts \{\s*grid-template-columns: minmax\(0, 1fr\);/,
    );
  });
});
