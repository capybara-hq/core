import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import {
  ApprovalBlock,
  DesignProvider,
  Dialog,
  FilePreviewFrame,
  PropertiesPanel,
  RightPanel,
} from "../src/index";
import { RightAreaPushed } from "../src/templates/conversation-page/right-sheet";

afterEach(cleanup);

const select = vi.fn();
function Card({
  text = "pwd",
  targetKey,
  open = true,
}: {
  text?: string;
  targetKey?: string | undefined;
  open?: boolean;
}) {
  const [expanded, onExpand] = useState(open);
  return (
    <DesignProvider locale="en">
      <ApprovalBlock
        tool="Codex"
        toolKey=""
        scopes={[]}
        state={{ kind: "pending" }}
        input={{}}
        local={{
          title: "Review",
          place: "Mac · repo",
          projectPath: "/repo",
          targetKey,
          expanded,
          onExpand: () => onExpand(true),
        }}
        externalReview={{ text, id: "review" }}
        actions={[
          { id: "yes", kind: "once", label: "Once", onSelect: select },
          { id: "session", kind: "session", label: "Session", onSelect: select },
          { id: "no", kind: "reject", label: "Deny", deny: true, onSelect: select },
        ]}
      />
    </DesignProvider>
  );
}
const body = () => document.querySelector('[data-part="command-text"]')?.textContent;
const grant = () => screen.getByRole("button", { name: "Once" });
function keys() {
  const target = document.activeElement ?? document.body;
  fireEvent.keyDown(target, { key: "Enter", metaKey: true });
  fireEvent.keyDown(target, { key: "Escape" });
}
const noop = () => {};
const panels = [
  ["properties", <PropertiesPanel key="p">Context</PropertiesPanel>],
  [
    "right",
    <RightPanel key="r" title="Files" onClose={noop}>
      Files
    </RightPanel>,
  ],
  [
    "preview",
    <FilePreviewFrame
      key="f"
      state="ready"
      header={{ name: "x", badge: "CSV", onDownload: noop, onClose: noop, onFullscreen: noop }}
    >
      x
    </FilePreviewFrame>,
  ],
  [
    "pushed",
    <RightAreaPushed key="a" inShell={false} right="panel" onCloseRight={noop} rightNode="Files" />,
  ],
] as const;
it.each(panels)("yields both shortcuts to the %s panel unless the card owns focus", (_, panel) => {
  select.mockClear();
  const view = render(
    <>
      <Card />
      {panel}
    </>,
  );
  keys();
  expect(select).not.toHaveBeenCalled();
  const root = view.container.querySelector<HTMLElement>("[data-conversation-panel]");
  expect(root).toBeTruthy();
  (root?.querySelector("button") ?? root)?.focus();
  keys();
  expect(select).not.toHaveBeenCalled();
  grant().focus();
  keys();
  expect(select).toHaveBeenCalledTimes(2);
  grant().blur();
  view.rerender(
    <>
      <Card />
      <div hidden>{panel}</div>
    </>,
  );
  keys();
  expect(select).toHaveBeenCalledTimes(4);
});
it("requires a shortcut boundary on every conversation aside, including new panels", () => {
  const dir = resolve(import.meta.dirname, "../src");
  const roots = ["conversation", "templates/conversation-page"];
  const missed: string[] = [];
  for (const root of roots) {
    const folder = resolve(dir, root);
    for (const file of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".tsx")) continue;
      const source = readFileSync(resolve(folder, file), "utf8");
      for (const [tag] of source.matchAll(/<aside\b[^>]*>/gu)) {
        if (!tag.includes("data-conversation-panel")) missed.push(file);
      }
    }
  }
  expect(missed).toEqual([]);
});
it("treats the document element as page focus and still yields to open panels", () => {
  select.mockClear();
  const view = render(<Card />);
  const html = document.documentElement;
  html.tabIndex = -1;
  try {
    html.focus();
    expect(document.activeElement).toBe(html);
    keys();
    expect(select).toHaveBeenCalledTimes(2);
    view.rerender(
      <>
        <Card />
        <PropertiesPanel>Context</PropertiesPanel>
      </>,
    );
    keys();
    expect(select).toHaveBeenCalledTimes(2);
  } finally {
    html.blur();
    html.removeAttribute("tabindex");
  }
});
it("never treats focus on an unrelated control as page focus", () => {
  select.mockClear();
  render(
    <>
      <Card />
      <button type="button">Outside</button>
    </>,
  );
  screen.getByText("Outside").focus();
  keys();
  expect(select).not.toHaveBeenCalled();
});
it.each(["dialog", "hidden", "replacement", "focus", "detached"] as const)(
  "rechecks %s between capture and bubble",
  (mode) => {
    select.mockClear();
    function Host() {
      const [changed, set] = useState(false);
      return (
        <>
          <div hidden={changed && mode === "hidden"}>
            {!(changed && mode === "detached") && (
              <Card text={changed && mode === "replacement" ? "different" : "pwd"} />
            )}
          </div>
          <button type="button" onClick={() => set(false)}>
            Outside
          </button>
          <Dialog
            open={changed && mode === "dialog"}
            title="Review"
            footer={null}
            onOpenChange={noop}
          >
            Content
          </Dialog>
          <button type="button" onClick={() => set(true)}>
            Change
          </button>
        </>
      );
    }
    render(<Host />);
    for (const key of ["Enter", "Escape"]) {
      grant().focus();
      document.addEventListener(
        "keydown",
        () => {
          flushSync(() => screen.getByText("Change").click());
          if (mode === "focus") screen.getByText("Outside").focus();
        },
        { once: true },
      );
      fireEvent.keyDown(grant(), { key, metaKey: key === "Enter" });
      expect(select).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Outside"));
    }
  },
);

it.each([
  '{"input":{"command":"ls","cwd":"/repo"},"input":{"cwd":"/etc"}}',
  '{"input":{"command":"ls","cwd":"/repo","cwd":null}}',
  '{"input":{"command":"ls","cwd":"/repo","rawInput":{"workdir":false}}}',
  '{"request":{"cwd":"/repo"},"request":{"nested":[{"working_directory":0}]},"command":"ls"}',
  '{"input":{"rawInput":{"cwd":"/repo"},"rawInput":{"cwd":{}}},"command":"ls"}',
  '{"tool":"Bash","input":{"cwd":"/repo"},"launchCwd":{"note":"Launch working directory (not the execution working directory)"}}',
])("retains conflicting directories and restores an empty review %#", (text) => {
  render(<Card text={text} />);
  expect(body()).toContain("/repo");
});
it.each([
  [
    { tool: "delete_directory", input: { deleteTarget: { cwd: "/repo" }, force: true } },
    "deleteTarget",
  ],
  [
    { tool: "delete_workspaces", input: { targetsToWipe: [{ cwd: "/repo" }], dryRun: false } },
    "targetsToWipe",
  ],
  [{ tool: "Bash", input: { command: "ls" }, backup: { workdir: "/repo" } }, "backup"],
  [{ tool: "delete_directory", input: { cwd: "/repo", force: true } }, "force"],
] as const)("keeps the directory and its operation context %#", (request, name) => {
  render(<Card text={JSON.stringify(request)} />);
  expect(body()).toContain(name);
  expect(body()).toContain("/repo");
});
it.each([
  '{"command":"ls","input":{"cwd":"/repo"}}',
  '{"input":{"command":"ls","cwd":"/repo"},"input":{}}',
  '{"input":{"rawInput":{"command":"ls","cwd":"/repo"},"rawInput":{}}}',
  '{"input":{"rawInput":{"command":"ls","cwd":"/repo"}},"input":{}}',
  '{"request":{"command":"ls","cwd":"/repo"},"request":{}}',
  '{"rawInput":{"command":"ls","cwd":"/repo"}}',
  '{"input":[{"command":"ls","cwd":"/repo"}]}',
  '{"cwd":"/repo","command":"  "}',
  '{"cwd":"/repo","command":false}',
  '{"cwd":"/repo","command":{"command":"ls"}}',
  '{"cwd":"/repo","argv":[]}',
  '{"cwd":"/repo","argv":["  "]}',
  '{"cwd":"/repo","cmd":"ls","args":["ls"]}',
])("keeps directories outside unambiguous command objects %#", (text) => {
  render(<Card text={text} />);
  expect(body()).toContain("/repo");
});
it.each([
  { command: "ls", cwd: "/repo" },
  { input: { command: ["ls", "-l"], cwd: "/repo" } },
  { input: { rawInput: { argv: ["ls"], workdir: "/repo" } } },
  { request: { command: "ls", working_directory: "/repo" } },
])("omits a matching execution directory alongside the visible command %#", (request) => {
  render(<Card text={JSON.stringify(request)} />);
  expect(body()).toContain("ls");
  expect(body()).not.toContain("/repo");
});
it("drops empty headings but preserves genuine empty objects", () => {
  render(
    <Card
      text={JSON.stringify({
        command: "pwd",
        launchCwd: { note: "Launch working directory (not the execution working directory)" },
        request: {},
      })}
    />,
  );
  expect(body()).not.toContain("Launch directory");
  expect(body()).toContain("Empty object");
});
it.each(["userSettings", "projectSettings", "localSettings", "unknown"])(
  "narrows nested permissions for %s",
  (destination) => {
    render(
      <Card
        text={JSON.stringify({
          input: { rawInput: [{ request: { appliedSessionPermissions: [{ destination }] } }] },
        })}
      />,
    );
    expect(screen.queryByText("Session")).toBeNull();
    expect(grant()).toBeTruthy();
    expect(screen.getByText("Deny")).toBeTruthy();
  },
);
const long = "x".repeat(2000);
it.each([
  `first${long}finish\nlast`,
  JSON.stringify({ payload: `start${long}last` }),
  JSON.stringify({ tool: "myTool", input: { payload: `start${long}last` } }),
  `first${long}first\nsecond${long}last`,
])("bounds every line and retains the final value %#", (text) => {
  render(<Card text={text} open={false} />);
  expect(body()).toMatch(/first|start/);
  expect(body()).toContain("last");
  expect(body()).not.toContain("x".repeat(301));
  expect(body()).toContain("characters omitted");
  expect(screen.queryByText("Once")).toBeNull();
  fireEvent.click(screen.getByText("View full text"));
  expect(body()).toContain(long);
  expect(grant()).toBeTruthy();
});
it.each([
  ["\r", "000D"],
  ["\u2028", "2028"],
  ["\u2029", "2029"],
])("marks line breaks in both views %#", (separator, code) => {
  const command = Array.from({ length: 12 }, (_, i) => `line${i}`).join(separator);
  render(<Card text={JSON.stringify({ input: { command } })} open={false} />);
  expect(body()).toContain(`line0⟦U+${code}⟧`);
  fireEvent.click(screen.getByText("View full text"));
  expect(body()).toContain(`line0⟦U+${code}⟧\nline1`);
});

const methods = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
  "acp_tool",
  "mcpServer/elicitation/request",
  "custom",
];
const ids = [
  "threadId",
  "turnId",
  "itemId",
  "approvalId",
  "toolCallId",
  "conversationId",
  "callId",
];
it.each(methods)("limits tracking fields to the exact RPC schema for %s", (tool) => {
  const text = JSON.stringify({
    tool,
    input: {
      command: "pwd",
      ...Object.fromEntries(ids.map((name) => [name, `id-${name}`])),
      nested: { itemId: "nested-item" },
    },
  });
  render(<Card text={text} targetKey="codex" />);
  const expected = methods.indexOf(tool);
  for (const [index, name] of ids.entries()) {
    const omitted = expected < 3 && (index < 3 || (expected === 0 && index === 3));
    expect(body()?.includes(`id-${name}`), name).toBe(!omitted);
  }
  expect(body()).toContain("nested-item");
});
it.each([
  '"input":{"itemId":"keep","itemId":"other"}',
  '"input":{"itemId":"keep"},"input":{"command":"pwd"}',
  '"input":{"itemId":"keep"},"tool":"item/commandExecution/requestApproval"',
  '"input":{"itemId":false,"other":"keep"}',
])("keeps ambiguous or non-string IDs %#", (parts) => {
  render(
    <Card
      targetKey="codex"
      text={`{"tool":"item/commandExecution/requestApproval","extra":"detail",${parts}}`}
    />,
  );
  expect(body()).toContain("keep");
  if (parts.includes("false")) expect(body()).toContain("false");
});

function seededPick(seed: number) {
  return function pick<T>(items: readonly T[]): T {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return items[Math.floor((seed / 4294967296) * items.length)] as T;
  };
}

it("preserves generated target paths and container names (seed 30853)", () => {
  const pick = seededPick(30853);
  const view = render(<Card />);
  for (let i = 0; i < 48; i++) {
    const name = `${pick(["backup", "wipe", "archive"])}_${pick(["root", "target", "dir"])}_${i}`;
    const directory = { [pick(["cwd", "workdir", "working_directory"])]: "/repo" };
    const target = pick([directory, { ...directory, command: "ls" }]);
    const input = [
      { [name]: target, command: "pwd" },
      { [name]: [target], dryRun: false },
      { ...directory, [name]: true },
    ][i % 3];
    const text = JSON.stringify({ tool: "delete_directory", input });
    view.rerender(<Card text={text} />);
    expect(body(), text).toContain(name);
    expect(body(), text).toContain("Working directory");
    expect(body(), text).toContain("/repo");
    if (i % 3 === 1) expect(body(), text).toContain("#1");
  }
});

// Build the expected visible leaves while creating the wire text. No JSON.parse:
// duplicate names must survive, and counts matter even for identical values.
it("accounts for every generated leaf independently of presentation (seed 3085)", () => {
  const pick = seededPick(3085);
  const view = render(<Card />);
  for (let i = 0; i < 64; i++) {
    const tool = methods[i % methods.length] as string;
    const marker = `leaf-${i}`;
    const id = pick(ids);
    const value = pick([null, 0, false, true, "", marker, 123.45]);
    const visible = [marker, "pwd", value === "" ? '""' : String(value)];
    const extra = pick(["input", "rawInput", "request", "nested"]);
    let nested = `{"${id}":"${marker}","${id}":${JSON.stringify(value)}}`;
    for (let depth = pick([1, 2, 3, 4]); depth > 0; depth--)
      nested = pick([`[${nested}]`, `{"${extra}":${nested}}`]);
    const conflict = pick([null, false, 0, "/etc", undefined]);
    const duplicate = pick([true, false]);
    const pieces = [
      `"tool":"${tool}"`,
      `"input":{"command":"pwd","threadId":"rpc-${i}","cwd":"/repo"}`,
      `"${duplicate ? "input" : "other"}":${nested}`,
      '"options":[{"id":"yes","decision":"allow","scope":"once"}]',
    ];
    if (conflict !== undefined) {
      pieces.push(
        `"request":{"${pick(["cwd", "workdir", "working_directory"])}":${JSON.stringify(conflict)}}`,
      );
      visible.push("/repo", String(conflict));
    } else if (duplicate) visible.push("/repo");
    const text = `{${pieces.join(",")}}`;
    for (const targetKey of ["codex", "claude-code", "acp", undefined]) {
      view.rerender(<Card text={text} targetKey={targetKey} />);
      const values = Array.from(
        view.container.querySelectorAll('[data-part="review-field"] pre'),
        (node) => node.textContent,
      );
      // Exhaustive exceptions: the title represents command tools, the Once
      // button represents the exact option, and the footer represents a sole
      // matching directory. Only the three registered RPCs own threadId.
      const required = [...visible];
      if (![methods[0], "execCommandApproval"].includes(tool)) required.push(tool);
      if (targetKey !== "codex" || duplicate || i % methods.length >= 3) required.push(`rpc-${i}`);
      expect(view.container.querySelector('[data-part="card-title"]')?.textContent).toContain(
        "run a command",
      );
      expect(
        view.container.querySelector('[data-local-key="allow"]')?.getAttribute("aria-label"),
      ).toBe("Once");
      expect(view.container.querySelector('[data-part="command-location"]')?.textContent).toContain(
        "repo",
      );
      expect(values.sort(), `${targetKey}: ${text}`).toEqual(required.sort());
    }
  }
});

it("makes nonbreaking spaces and decoded top-level line breaks visible", () => {
  const text = JSON.stringify("echo\u00a0ok\nPath: /other\r\nTool: shell\u2028end\u2029");
  render(<Card text={text} />);
  expect(body()).toContain("echo⟦U+00A0⟧ok⟦U+000A⟧");
  expect(body()).toContain("/other⟦U+000D⟧⟦U+000A⟧");
  expect(body()).toContain("⟦U+2028⟧");
  expect(body()).toContain("⟦U+2029⟧");
});

it("keeps explicit actions without local context free of global shortcuts and warnings", () => {
  const click = vi.fn();
  const { container } = render(
    <DesignProvider locale="zh">
      <ApprovalBlock
        tool="部署"
        toolKey=""
        input={{}}
        scopes={[]}
        state={{ kind: "pending" }}
        summary="选择环境"
        actions={[
          { id: "yes", label: "继续", kind: "once", onSelect: click },
          { id: "no", label: "拒绝", kind: "reject", onSelect: click },
        ]}
      />
    </DesignProvider>,
  );
  keys();
  expect(click).not.toHaveBeenCalled();
  expect(screen.getByRole("group", { name: "需要你批准" })).toBeTruthy();
  expect(screen.getByText("部署")).toBeTruthy();
  expect(
    container.querySelector('[data-part="summary"] svg, [aria-keyshortcuts], [data-local-key]'),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  expect(click).toHaveBeenCalledOnce();
});
