import { summarizeTools } from "@capybara-hq/design";
import { describe, expect, it } from "vitest";
import type { CommandAsk, ConversationEvent, ToolInfo, ToolView } from "../src/lib/conversations";
import {
  awaitingRun,
  buildEventTimeline,
  buildTimeline,
  commandAskRowOf,
  composerWait,
  isIdleCompactRun,
  latestUsage,
  messageFiles,
  runStats,
  type TimelineDraft,
  type TimelineEntry,
  withDrafts,
  workingLineVisible,
} from "../src/lib/timeline";

let t = 0;
/** A model_call's request: it took in everything up to `seq` and offered no tools. */
const req = (seq: number) => ({ absorbedUpToSeq: seq, tools: [] });

function ev(seq: number, type: string, payload: unknown, runId: string | null = "r1") {
  t += 1000;
  return {
    conversationId: "c1",
    seq,
    type,
    payload,
    runId,
    createdAt: new Date(t).toISOString(),
  } as ConversationEvent;
}
const user = (seq: number, text: string, extra: Record<string, unknown> = {}) =>
  ev(
    seq,
    "user_message",
    { content: [{ type: "text", text }], authorAccountId: "a1", ...extra },
    null,
  );
const calls = (seq: number, list: { id: string; name: string; input: unknown }[], text = "") =>
  ev(seq, "assistant_message", {
    step: 0,
    stopReason: "tool_use",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...list.map((c) => ({ type: "tool_call", ...c })),
    ],
  });
const started = (seq: number, callId: string, toolKey: string) =>
  ev(seq, "tool_call_started", { step: 0, callId, toolKey, specHash: "h" });
const result = (
  seq: number,
  callId: string,
  toolKey: string,
  extra: Record<string, unknown> = {},
) => ev(seq, "tool_result", { step: 0, callId, toolKey, content: "ok", isError: false, ...extra });

const INFO = new Map<string, ToolInfo>([
  [
    "Bash",
    {
      key: "Bash",
      title: null,
      kind: "command",
      icon: { kind: "name", name: "terminal" },
      sandbox: true,
      keyArgs: ["command"],
      inputView: null,
      tool: null,
      source: { kind: "builtin" },
    },
  ],
  [
    "plugin__slack__search",
    {
      key: "plugin__slack__search",
      title: "Search messages",
      kind: "connector",
      icon: { kind: "name", name: "connector" },
      sandbox: false,
      keyArgs: ["query"],
      inputView: null,
      tool: "search",
      source: { kind: "connector", id: "k1", name: "Slack" },
    },
  ],
]);

const kinds = (entries: TimelineEntry[]) => entries.map((e) => e.kind);
const tools = (entries: TimelineEntry[]) =>
  entries.filter((e): e is Extract<TimelineEntry, { kind: "tools" }> => e.kind === "tools");

describe("buildTimeline", () => {
  it("carries only committed nonblank answer sequences through the native fold", () => {
    const thinking = { type: "thinking", text: "considering" };
    const answer = (seq: number, content: unknown[]) =>
      ev(seq, "assistant_message", { step: seq, stopReason: "end_turn", content });
    const entries = buildTimeline(
      [
        user(1, "check"),
        calls(2, [{ id: "a", name: "Read", input: {} }], "Checking"),
        answer(3, [thinking]),
        answer(4, [{ type: "text", text: " \n" }]),
        answer(5, []),
        ev(
          6,
          "subagent_delivery",
          {
            subagentId: "ch1",
            childRunId: "run-ch1",
            description: "Check",
            kind: "report",
            text: "Child output",
            triggerAccountId: "a1",
          },
          null,
        ),
        answer(8, [thinking, { type: "text", text: " " }, { type: "text", text: "done" }]),
        answer(13, [{ type: "text", text: "more" }]),
      ],
      [{ runId: "r1", step: 14, text: "draft", thinking: "", tools: [] }],
      new Map(),
      "en",
    );
    expect(entries.filter((entry) => "responseSeq" in entry)).toMatchObject([
      { kind: "prose", key: "e8", text: " done", responseSeq: 8 },
      { kind: "prose", key: "e13", text: "more", responseSeq: 13 },
    ]);
  });

  it("a log without tool metadata uses the tool key and keeps inputs behind explicit detail", () => {
    const events = [
      user(1, "list files"),
      ev(2, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }),
      calls(3, [{ id: "c1", name: "Bash", input: { command: "ls -la" } }]),
      started(4, "c1", "Bash"),
      ev(5, "tool_result", {
        step: 0,
        callId: "c1",
        toolKey: "Bash",
        content: "a\nb",
        isError: false,
      }),
      ev(6, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 }),
    ];
    const out = buildTimeline(events, [], new Map(), "zh");
    expect(kinds(out)).toEqual(["user", "tools", "run"]);
    const row = tools(out)[0]?.rows[0]?.row;
    expect(row).toMatchObject({
      name: "Bash",
      status: "done",
      kind: "tool",
    });
    expect(row?.keyArg).toBeUndefined();
    expect(row?.durationMs).toBe(1000);
    expect(row?.detail?.output).toBe("a\nb");
  });

  it("[bash, bash(exit 1), slack] is one group; a non-zero exit is information, not a failure", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Bash", input: { command: "ls", description: "List files" } },
        { id: "b", name: "Bash", input: { command: "false", description: "Fail" } },
        { id: "c", name: "plugin__slack__search", input: { query: "#feedback" } },
      ]),
      result(3, "a", "Bash", {
        view: { kind: "command", exitCode: 0, timedOut: false, description: "List files" },
      }),
      result(4, "b", "Bash", {
        content: "boom\nmore",
        view: { kind: "command", exitCode: 1, timedOut: false },
      }),
      result(5, "c", "plugin__slack__search"),
    ];
    const out = buildTimeline(events, [], INFO, "zh");
    expect(kinds(out)).toEqual(["user", "tools"]);
    const rows = tools(out)[0]?.rows.map((r) => r.row) ?? [];
    expect(summarizeTools(rows, "zh")).toBe("已运行 2 个命令，已使用 1 个工具");
    expect(rows[0]).toMatchObject({ description: "List files", detail: { command: "ls" } });
    expect(rows[1]).toMatchObject({ status: "done", detail: { output: "boom\nmore" } });
    // the exit code goes on the row (named there only when not zero), the kernel's summary not
    expect(rows[0]?.exitCode).toBe(0);
    expect(rows[1]?.exitCode).toBe(1);
    expect(rows[1]).not.toHaveProperty("error");
    expect(rows[1]?.detail).not.toHaveProperty("errorText");
    expect(rows[0]).toMatchObject({ name: "Bash" });
    expect(rows[0]).not.toHaveProperty("tool");
    expect(rows[2]).toMatchObject({
      name: "Slack",
      tool: "search",
      tooltip: "Search messages",
      keyArg: "#feedback",
    });
  });

  it("a timed-out or stopped command fails: 已运行 3 个命令 · 2 个调用返回了错误", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Bash", input: { command: "grep x f", description: "No match" } },
        { id: "b", name: "Bash", input: { command: "sleep 99", description: "Slow" } },
        { id: "c", name: "Bash", input: { command: "yes", description: "Stopped" } },
      ]),
      result(3, "a", "Bash", { view: { kind: "command", exitCode: 1, timedOut: false } }),
      result(4, "b", "Bash", {
        content: "timed out",
        isError: true,
        view: { kind: "command", exitCode: null, timedOut: true },
      }),
      result(5, "c", "Bash", {
        content: "stopped",
        isError: true,
        view: { kind: "command", exitCode: null, timedOut: false },
      }),
    ];
    const rows = tools(buildTimeline(events, [], INFO, "zh"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows.map((r) => r.status)).toEqual(["done", "failed", "failed"]);
    expect(summarizeTools(rows, "zh")).toBe("已运行 3 个命令 · 2 个调用返回了错误");
  });

  it("a read-before-write refusal (guard view) is a neutral outcome, counted apart from failures", () => {
    const text =
      "File has been modified since it was read, either by the user or by another command. Read it again before writing to it.";
    const events = [
      user(1, "go"),
      calls(2, [
        {
          id: "e",
          name: "Edit",
          input: { file_path: "/w/a.py", old_string: "a", new_string: "b" },
        },
        { id: "w", name: "Write", input: { file_path: "/w/a.py", content: "x" } },
      ]),
      result(3, "e", "Edit", {
        content: text,
        isError: true,
        view: { kind: "guard", reason: "modified" },
      }),
      result(4, "w", "Write", {
        content: "File has not been read yet. Read it first before writing to it.",
        isError: true,
        view: { kind: "guard", reason: "not_read" },
      }),
    ];
    const rows = tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows[0]).toMatchObject({ status: "done", guard: "modified", detail: { output: text } });
    expect(rows[0]).not.toHaveProperty("error");
    expect(rows[1]).toMatchObject({ status: "done", guard: "not_read" });
    const zh = summarizeTools(rows, "zh");
    expect(zh).toContain("（2 个已拦下）");
    expect(zh).not.toContain("失败");
    expect(summarizeTools(rows, "en")).toContain(" (2 blocked)");
  });

  it("a command the review admitted outside the sandbox marks its row; others stay unmarked", () => {
    const review = { decision: "allow", by: "person", rule: null, reason: "approved" };
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Bash", input: { command: "npm run dev" } },
        { id: "b", name: "Bash", input: { command: "ls" } },
        { id: "c", name: "Bash", input: { command: "pwd" } },
      ]),
      result(3, "a", "Bash", { review: { ...review, sandbox: "escalated" } }),
      result(4, "b", "Bash", { review }),
      result(5, "c", "Bash"),
    ];
    const rows = tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows[0]).toMatchObject({ status: "done", outsideSandbox: true });
    expect(rows[1]).not.toHaveProperty("outsideSandbox");
    expect(rows[2]).not.toHaveProperty("outsideSandbox");
  });

  it("a crossing Full access granted by itself marks the row approved automatically, with its kind", () => {
    const review = { decision: "allow", by: "rule", rule: null, reason: "Full access" };
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Bash", input: { command: "curl https://example.com" } },
        { id: "b", name: "Bash", input: { command: "npm run dev" } },
        { id: "c", name: "Bash", input: { command: "ls" } },
        { id: "d", name: "Bash", input: { command: "cat ~/x" } },
      ]),
      result(3, "a", "Bash", {
        review: { ...review, decisionSource: "full-access", crossing: "host" },
      }),
      result(4, "b", "Bash", {
        review: {
          ...review,
          decisionSource: "full-access",
          crossing: "outside-sandbox",
          sandbox: "escalated",
        },
      }),
      // the review model's grant and a plain allow are not automatic approvals
      result(5, "c", "Bash", {
        review: {
          ...review,
          by: "classifier",
          decisionSource: "review-model",
          crossing: "directory",
        },
      }),
      result(6, "d", "Bash", { review: { ...review, decisionSource: "full-access" } }),
    ];
    const rows = tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows[0]).toMatchObject({ status: "done", autoGranted: "host" });
    expect(rows[0]).not.toHaveProperty("outsideSandbox");
    expect(rows[1]).toMatchObject({ autoGranted: "outside-sandbox", outsideSandbox: true });
    expect(rows[2]).not.toHaveProperty("autoGranted");
    expect(rows[3]).not.toHaveProperty("autoGranted");
  });

  it("a loopback port Full access or the review model granted marks the call's row with the port", () => {
    const reviewed = (seq: number, callId: string, decisionSource: string, outcome = "allow") =>
      ev(seq, "permission_reviewed", {
        binding: { runId: "r1", callId },
        scopeKind: "loopback-port",
        loopback: { service: "browser", port: 3999 },
        outcome,
        reason: "x",
        decisionSource,
        crossing: "loopback-port",
      });
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Bash", input: { command: "open" } },
        { id: "b", name: "Bash", input: { command: "open" } },
        { id: "c", name: "Bash", input: { command: "open" } },
        { id: "d", name: "Bash", input: { command: "open" } },
      ]),
      reviewed(3, "a", "full-access"),
      reviewed(4, "b", "review-model"),
      // a refusal is no grant
      reviewed(5, "c", "review-model", "deny"),
      // the rerun's result carries no review of its own
      result(6, "a", "Bash"),
      result(7, "b", "Bash"),
      result(8, "c", "Bash"),
      // a rule's allow is an automatic one
      reviewed(9, "d", "rule"),
      result(10, "d", "Bash"),
    ];
    const rows = tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows[0]).toMatchObject({ autoGranted: "loopback-port", autoGrantedPort: 3999 });
    expect(rows[0]).not.toHaveProperty("approvedBy");
    expect(rows[1]).toMatchObject({
      autoGranted: "loopback-port",
      autoGrantedPort: 3999,
      approvedBy: "review-model",
    });
    expect(rows[2]).not.toHaveProperty("autoGranted");
    expect(rows[3]).toMatchObject({ autoGranted: "loopback-port", autoGrantedPort: 3999 });
    expect(rows[3]).not.toHaveProperty("approvedBy");
  });

  it("a call to a tool the step did not load (not_loaded view) is a neutral notice, not a failure", () => {
    const text =
      'Tool "plugin__memory__view" is not loaded. Call ToolSearch first with keywords for this tool, then call it in a later step.';
    const events = [
      user(1, "go"),
      calls(2, [{ id: "v", name: "plugin__memory__view", input: { path: "user/x.md" } }]),
      result(3, "v", "plugin__memory__view", {
        content: text,
        isError: true,
        view: { kind: "not_loaded" },
      }),
    ];
    const rows = tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows[0]).toMatchObject({
      status: "done",
      notice: "not_loaded",
      detail: { output: text },
    });
    expect(rows[0]).not.toHaveProperty("error");
    expect(rows[0]).not.toHaveProperty("guard");
    const zh = summarizeTools(rows, "zh");
    expect(zh).not.toContain("失败");
    expect(zh).not.toContain("已拦下");
    expect(summarizeTools(rows, "en")).not.toContain("failed");
  });

  it("the same refusal in an older log (no guard view) still renders as failed", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        {
          id: "e",
          name: "Edit",
          input: { file_path: "/w/a.py", old_string: "a", new_string: "b" },
        },
      ]),
      result(3, "e", "Edit", {
        content: "File has not been read yet. Read it first before writing to it.",
        isError: true,
      }),
    ];
    const row = tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows[0]?.row;
    expect(row).toMatchObject({ status: "failed" });
    expect(row).not.toHaveProperty("guard");
  });

  it("a running Platform call names its operation (the tool's first key argument present)", () => {
    // the kernel's Platform keyArgs: the operation first, so a live row is not just "Platform call"
    const info = new Map<string, ToolInfo>([
      [
        "Platform",
        {
          key: "Platform",
          title: null,
          kind: "tool",
          icon: { kind: "name", name: "skills" },
          sandbox: false,
          keyArgs: ["operation", "query", "domain"],
          inputView: null,
          tool: null,
          source: { kind: "builtin" },
        },
      ],
    ]);
    const events = [
      user(1, "go"),
      calls(2, [
        {
          id: "p1",
          name: "Platform",
          input: { action: "call", operation: "conversations.delete", params: { id: "c9" } },
        },
        { id: "p2", name: "Platform", input: { action: "browse" } },
      ]),
      started(3, "p1", "Platform"),
    ];
    const rows = tools(buildTimeline(events, [], info, "zh"))[0]?.rows ?? [];
    expect(rows[0]?.row).toMatchObject({
      name: "Platform",
      status: "running",
      keyArg: "conversations.delete",
    });
    // no operation, query or domain: the action stands in
    expect(rows[1]?.row).toMatchObject({ status: "pending", keyArg: "browse" });
  });

  it("a Write that could not be diffed (truncated, no hunks) has no +0 −0 and no diff", () => {
    const events = [
      user(1, "go"),
      calls(2, [{ id: "w", name: "Write", input: { file_path: "/w/big.bin", content: "x" } }]),
      result(3, "w", "Write", {
        view: {
          kind: "edit",
          path: "/w/big.bin",
          created: false,
          added: 0,
          removed: 0,
          hunks: [],
          truncated: true,
        },
      }),
    ];
    const row = tools(buildTimeline(events, [], new Map(), "en"))[0]?.rows[0]?.row;
    expect(row).toMatchObject({ name: "Write", keyArg: "/w/big.bin" });
    expect(row?.added).toBeUndefined();
    expect(row?.removed).toBeUndefined();
    expect(row?.detail?.diff).toBeUndefined();
  });

  it("prose between calls and an approval split groups; prose is never folded", () => {
    const events = [
      user(1, "go"),
      calls(2, [{ id: "a", name: "Bash", input: { command: "ls" } }]),
      result(3, "a", "Bash"),
      calls(4, [{ id: "b", name: "Bash", input: { command: "pwd" } }], "Now the folder."),
      ev(5, "approval_requested", {
        step: 0,
        callId: "b",
        approvalId: "ap1",
        toolKey: "Bash",
        expiresAt: "x",
        policy: "agent",
      }),
      calls(6, [{ id: "c", name: "Bash", input: { command: "id" } }]),
    ];
    const out = buildTimeline(events, [], INFO, "en");
    expect(kinds(out)).toEqual(["user", "tools", "prose", "tools", "approval", "tools"]);
    const ap = out[4];
    expect(ap?.kind === "approval" && ap.item).toMatchObject({
      toolKey: "Bash",
      input: { command: "pwd" },
      policy: "agent",
    });
  });

  it("artifact_created lands after the group of its call; a card follows the files", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Deliver", input: { path: "out.csv" } },
        { id: "b", name: "plugin__todo__write", input: { items: [] } },
      ]),
      result(3, "a", "Deliver"),
      ev(4, "artifact_created", {
        artifactId: "f1",
        name: "out.csv",
        contentType: "text/csv",
        size: 9,
        sourcePath: "/w/out.csv",
        callId: "a",
      }),
      result(5, "b", "plugin__todo__write", { card: { plugin: "todo", view: "tasks-card" } }),
      calls(6, [], "Done."),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual(["user", "tools", "files", "card", "prose"]);
    const files = out[2];
    expect(files?.kind === "files" && files.others[0]).toMatchObject({ id: "f1", name: "out.csv" });
    expect(out[3]).toMatchObject({ plugin: "todo", view: "tasks-card", callId: "b" });
  });

  it("an extension's display summary reads as the row's extra, in the locale", () => {
    const events = [
      calls(1, [{ id: "a", name: "plugin__todo__write", input: { todos: [] } }]),
      result(2, "a", "plugin__todo__write", {
        display: { summary: { zh: "更新任务清单（2 项）", en: "Updated task list (2 items)" } },
      }),
    ];
    expect(tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows[0]?.row.extra).toBe(
      "更新任务清单（2 项）",
    );
    expect(tools(buildTimeline(events, [], new Map(), "en"))[0]?.rows[0]?.row.extra).toBe(
      "Updated task list (2 items)",
    );
  });

  it("hook_denied with a callId marks the row as blocked by the extension", () => {
    const events = [
      calls(1, [{ id: "a", name: "plugin__slack__search", input: { query: "x" } }]),
      ev(2, "hook_denied", {
        mount: "tool.preExecute",
        plugin: "compliance",
        reason: "no",
        cause: "deny",
        step: 0,
        callId: "a",
      }),
      result(3, "a", "plugin__slack__search", { isError: true, content: "denied" }),
    ];
    const row = tools(buildTimeline(events, [], INFO, "en"))[0]?.rows[0]?.row;
    expect(row).toMatchObject({ status: "failed", blockedBy: "compliance" });
  });

  it("run_aborted → a stopped run with who; a model.request denial names the extension", () => {
    const events = [
      ev(1, "run_aborted", { byAccountId: "a1", reason: "user" }),
      ev(
        2,
        "hook_denied",
        { mount: "model.request", plugin: "guard", reason: "pii", cause: "deny", step: 0 },
        "r2",
      ),
      ev(3, "run_failed", { error: { code: "run.hook_denied", message: "x" } }, "r2"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out[0]).toMatchObject({ kind: "run", status: "stopped", byAccountId: "a1" });
    expect(out[1]).toMatchObject({
      kind: "run",
      status: "failed",
      code: "run.hook_denied",
      hook: { plugin: "guard", reason: "pii" },
    });
  });

  it("compaction → a divider with the summary's savedTokens, not a usage-derived number", () => {
    const events = [
      ev(1, "usage", {
        step: 0,
        provider: "p",
        model: "m",
        inputTokens: 900,
        outputTokens: 100,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        purpose: "compaction",
      }),
      ev(2, "compaction_summary", { coversUpToSeq: 1, text: "summary", savedTokens: 1200 }),
    ];
    expect(buildTimeline(events, [], new Map(), "en")).toEqual([
      { kind: "divider", key: "e2", divider: "compacted", summary: "summary", savedTokens: 1200 },
    ]);
  });

  it("a template sub-agent's skills the kernel wrote after the task join the task block, never a person's bubble", () => {
    const skill = (name: string) => ({
      id: `s-${name}`,
      version: 1,
      source: `skills/s-${name}/`,
      name,
      arguments: "",
      mode: "inline",
      template: true,
    });
    const events = [
      ev(
        1,
        "user_message",
        {
          content: [{ type: "text", text: "take notes" }],
          authorAccountId: "a1",
          dispatch: { parentConversationId: "p", parentRunId: "r0", callId: "c" },
        },
        null,
      ),
      ev(
        2,
        "user_message",
        {
          content: [{ type: "text", text: "alpha instructions" }],
          authorAccountId: "a1",
          skill: skill("alpha-notes"),
        },
        null,
      ),
      ev(
        3,
        "user_message",
        {
          content: [{ type: "text", text: "beta instructions" }],
          authorAccountId: "a1",
          skill: skill("beta"),
        },
        null,
      ),
      // the kernel's notice for a template skill it could not read: no record, still the task's
      ev(
        4,
        "user_message",
        {
          content: [{ type: "text", text: "gamma could not be read" }],
          authorAccountId: "a1",
          templateSkillNotice: { name: "gamma" },
        },
        null,
      ),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out).toEqual([
      {
        kind: "task",
        key: "e1",
        seq: 1,
        text: "take notes",
        skills: [
          { label: "/alpha-notes", instructions: "alpha instructions" },
          { label: "/beta", instructions: "beta instructions" },
          { label: "/gamma", instructions: "gamma could not be read" },
        ],
      },
    ]);
    expect(out.some((e) => e.kind === "user")).toBe(false);
  });

  it("a message with resources and project files keeps content[0] as its text and names the files", () => {
    const block = (path: string) => ({
      type: "text",
      text: `Referenced project file: ${path} (in the project root /p/core; read it with Read when needed).`,
    });
    const out = buildTimeline(
      [
        user(1, "look at these", {
          content: [
            { type: "text", text: "look at these" },
            { type: "text", text: "the handbook body" },
            block("src/app.ts"),
            block("README.md"),
          ],
          attachments: [{ appId: "k1", appName: "Docs", uri: "docs://h", name: "Handbook" }],
          projectFiles: [{ path: "src/app.ts" }, { path: "README.md" }],
        }),
        // project files alone: the blocks never join the text either
        user(2, "and this", {
          content: [{ type: "text", text: "and this" }, block("a.txt")],
          projectFiles: [{ path: "a.txt" }],
        }),
      ],
      [],
      new Map(),
      "en",
    );
    const users = out.filter((e) => e.kind === "user");
    expect(users).toMatchObject([
      {
        text: "look at these",
        attachments: [{ appId: "k1", uri: "docs://h" }],
        projectFiles: ["src/app.ts", "README.md"],
      },
      { text: "and this", attachments: [], projectFiles: ["a.txt"] },
    ]);
    expect(users.some((e) => e.kind === "user" && e.text.includes("Referenced"))).toBe(false);
    // a plain message carries no project files
    expect(buildTimeline([user(1, "hi")], [], new Map(), "en")[0]).not.toHaveProperty(
      "projectFiles",
    );
  });

  it("bubbles never show the kernel's file lines; older messages keep their text", () => {
    const image = (fileId: string, name: string) => ({
      type: "image",
      mediaType: "image/png",
      source: { kind: "ref", fileId },
      name,
    });
    const out = buildTimeline(
      [
        // an older message: its text, then a bare upload
        user(1, "old", { content: [{ type: "text", text: "old" }, image("f1", "a.png")] }),
        // a new message: its text, then the upload's line and block
        user(2, "new", {
          content: [
            { type: "text", text: "new" },
            { type: "text", text: "[file: b.png]" },
            image("f2", "b.png"),
          ],
        }),
        // upload only: the first block is the file line
        user(3, "", {
          content: [{ type: "text", text: "[file: c.png]" }, image("f3", "c.png")],
        }),
        // a typed text that only looks like a file line stays
        user(4, "[file: d.png]"),
      ],
      [],
      new Map(),
      "en",
    );
    const users = out.flatMap((e) => (e.kind === "user" ? [e.text] : []));
    expect(users).toEqual(["old", "new", "", "[file: d.png]"]);
  });

  it("a message naming only a connector keeps content[0] as its text", () => {
    const out = buildTimeline(
      [
        user(1, "[connector: Slack] ping", {
          content: [
            { type: "text", text: "[connector: Slack] ping" },
            { type: "text", text: '[connector: Slack] The person named the connector "Slack".' },
          ],
          inline: [
            { kind: "connector", start: 0, end: 18, label: "Slack", ref: { connectorId: "c1" } },
          ],
        }),
      ],
      [],
      new Map(),
      "en",
    );
    expect(out[0]).toMatchObject({ kind: "user", text: "[connector: Slack] ping" });
    // the bubble draws the token in the sentence (composer inline tokens spec §3.5)
    expect(out[0]).toMatchObject({
      segments: [{ kind: "connector", id: "c1", label: "Slack" }, " ping"],
      attachments: [],
    });
  });

  it("Retry of a failed message with tokens sends its placeholders back as markers", () => {
    const out = buildTimeline(
      [
        user(1, "ask [connector: Slack] now", {
          content: [
            { type: "text", text: "ask [connector: Slack] now" },
            { type: "text", text: '[connector: Slack] The person named the connector "Slack".' },
          ],
          inline: [
            { kind: "connector", start: 4, end: 22, label: "Slack", ref: { connectorId: "k1" } },
          ],
        }),
        ev(2, "run_failed", { error: { code: "model.timeout", message: "x" } }),
      ],
      [],
      new Map(),
      "en",
    );
    expect(out[1]).toMatchObject({
      status: "failed",
      retry: {
        seq: 1,
        text: "ask \uFFFC now",
        tokens: [{ type: "connector", connectorId: "k1" }],
      },
    });
  });

  it("a message referencing conversations alone keeps content[0] as its text and names them", () => {
    const quote = (id: string) => ({
      type: "text",
      text: `Referenced conversation: "Plan" (id ${id}; another conversation of this person) ...`,
    });
    const out = buildTimeline(
      [
        user(1, "compare", {
          content: [{ type: "text", text: "compare" }, quote("c2"), quote("c3")],
          conversationRefs: [
            { id: "c2", title: "Plan", source: "summary", upToSeq: 40 },
            { id: "c3", title: null, source: "excerpt", upToSeq: 7 },
          ],
        }),
      ],
      [],
      new Map(),
      "en",
    );
    expect(out[0]).toMatchObject({
      kind: "user",
      text: "compare",
      conversationRefs: [
        { id: "c2", title: "Plan" },
        { id: "c3", title: null },
      ],
    });
    expect(buildTimeline([user(1, "hi")], [], new Map(), "en")[0]).not.toHaveProperty(
      "conversationRefs",
    );
  });

  it("Retry of a failed message repeats its referenced conversations", () => {
    const out = buildTimeline(
      [
        user(1, "compare", {
          content: [
            { type: "text", text: "compare" },
            { type: "text", text: "Referenced conversation: ..." },
          ],
          conversationRefs: [{ id: "c2", title: "Plan", source: "excerpt", upToSeq: 3 }],
        }),
        ev(2, "run_failed", { error: { code: "model.timeout", message: "x" } }),
      ],
      [],
      new Map(),
      "en",
    );
    // an older message's references follow its text as tokens (the body has no other field)
    expect(out[1]).toMatchObject({
      status: "failed",
      retry: { seq: 1, text: "compare \uFFFC", tokens: [{ type: "conversation", id: "c2" }] },
    });
  });

  describe("a manual compact run draws no run row, only its outcome (maintainer decision 2026-11-28)", () => {
    const compactRun = (...rest: ReturnType<typeof ev>[]) =>
      buildTimeline(
        [
          ev(1, "run_started", {
            agentVersion: 1,
            model: { provider: "p", model: "m" },
            trigger: "compact",
          }),
          ...rest,
        ],
        [],
        new Map(),
        "en",
      );
    it("compacted: the summary divider alone", () => {
      expect(
        compactRun(
          ev(2, "compaction_summary", { coversUpToSeq: 1, text: "summary", savedTokens: 900 }),
          ev(3, "run_finished", { reason: "completed", consumedUpToSeq: 0 }),
        ),
      ).toEqual([
        { kind: "divider", key: "e2", divider: "compacted", summary: "summary", savedTokens: 900 },
      ]);
    });
    it("nothing to compact: the skipped divider, an earlier plan's reason too", () => {
      for (const payload of [
        { reason: "nothing_to_summarize", turns: 1, step: 0 },
        { reason: "too_few_turns", keepRecentTurns: 4, turns: 1, step: 0 },
      ]) {
        expect(
          compactRun(
            ev(2, "compaction_skipped", payload),
            ev(3, "run_finished", { reason: "completed", consumedUpToSeq: 0 }),
          ),
        ).toEqual([{ kind: "divider", key: "e2", divider: "compact-skipped" }]);
      }
    });
    it("failed: the failure's first line, from compaction_failed or the run's failure", () => {
      expect(
        compactRun(
          ev(2, "compaction_failed", { attempt: 1, reason: "provider 500\ndetails" }),
          ev(3, "run_finished", { reason: "completed", consumedUpToSeq: 0 }),
        ),
      ).toEqual([
        { kind: "divider", key: "e2", divider: "compact-failed", reason: "provider 500" },
      ]);
      expect(
        compactRun(
          ev(2, "run_failed", {
            error: { code: "run.internal", message: "The run failed unexpectedly" },
          }),
        ),
      ).toEqual([
        {
          kind: "divider",
          key: "e2",
          divider: "compact-failed",
          reason: "The run failed unexpectedly",
        },
      ]);
    });
    it("stopped: a quiet stopped divider", () => {
      expect(compactRun(ev(2, "run_aborted", { byAccountId: "a1", reason: "user" }))).toEqual([
        { kind: "divider", key: "e2", divider: "compact-stopped" },
      ]);
    });
  });

  describe("an idle compact run draws only its summary (idle compaction S10, decision D3)", () => {
    const idleRun = (...rest: ReturnType<typeof ev>[]) =>
      buildTimeline(
        [
          ev(1, "run_started", {
            agentVersion: 1,
            model: { provider: "p", model: "m" },
            trigger: "compact",
            compactOrigin: "idle",
          }),
          ...rest,
        ],
        [],
        new Map(),
        "en",
      );
    it("summarized: the idle divider alone", () => {
      expect(
        idleRun(
          ev(2, "compaction_summary", { coversUpToSeq: 1, text: "summary", savedTokens: 1234 }),
          ev(3, "run_finished", { reason: "completed", consumedUpToSeq: 0 }),
        ),
      ).toEqual([
        {
          kind: "divider",
          key: "e2",
          divider: "compacted",
          idle: true,
          summary: "summary",
          savedTokens: 1234,
        },
      ]);
    });
    it("superseded, stopped by a person and failed draw nothing", () => {
      expect(idleRun(ev(2, "run_aborted", { byAccountId: null, reason: "superseded" }))).toEqual(
        [],
      );
      expect(idleRun(ev(2, "run_aborted", { byAccountId: "a1", reason: "user" }))).toEqual([]);
      expect(
        idleRun(
          ev(2, "compaction_failed", { attempt: 1, reason: "provider 500" }),
          ev(3, "run_failed", { error: { code: "run.failed", message: "boom" } }),
        ),
      ).toEqual([]);
    });
    it("a manual compact run keeps its failure and stop dividers", () => {
      const manual = (...rest: ReturnType<typeof ev>[]) =>
        buildTimeline(
          [
            ev(1, "run_started", {
              agentVersion: 1,
              model: { provider: "p", model: "m" },
              trigger: "compact",
            }),
            ...rest,
          ],
          [],
          new Map(),
          "en",
        );
      expect(manual(ev(2, "compaction_failed", { attempt: 1, reason: "x" }))).toEqual([
        { kind: "divider", key: "e2", divider: "compact-failed", reason: "x" },
      ]);
      expect(manual(ev(2, "run_aborted", { byAccountId: "a1", reason: "user" }))).toEqual([
        { kind: "divider", key: "e2", divider: "compact-stopped" },
      ]);
    });
  });

  it("a run that ended at a limit keeps it on its row; a completed run has none (issue #951)", () => {
    const run = (reason: string) =>
      buildTimeline(
        [
          ev(1, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }),
          ev(2, "run_finished", { reason, consumedUpToSeq: 0 }),
        ],
        [],
        new Map(),
        "en",
      );
    expect(run("max_output")).toMatchObject([{ kind: "run", status: "ok", limit: "max_output" }]);
    expect(run("max_steps")).toMatchObject([{ kind: "run", status: "ok", limit: "max_steps" }]);
    expect(run("completed")[0]).not.toHaveProperty("limit");
  });

  it("an automatic compaction's failure writes no divider and leaves the run row unnamed", () => {
    const events = [
      ev(1, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }),
      ev(2, "compaction_failed", { attempt: 1, reason: "provider 500" }),
      ev(3, "run_finished", { reason: "completed", consumedUpToSeq: 0 }),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out.map((e) => e.kind)).toEqual(["run"]);
    expect(out[0]).not.toHaveProperty("compact");
  });

  it("a compaction that saved nothing (savedTokens 0) shows the plain divider", () => {
    const events = [
      ev(1, "compaction_summary", { coversUpToSeq: 1, text: "summary", savedTokens: 0 }),
    ];
    expect(buildTimeline(events, [], new Map(), "en")).toEqual([
      { kind: "divider", key: "e1", divider: "compacted", summary: "summary", savedTokens: null },
    ]);
  });

  it("a retry folds into the failed run instead of a second bubble", () => {
    const events = [
      user(1, "hello"),
      ev(2, "run_failed", { error: { code: "model.timeout", message: "x" } }),
      user(3, "hello", { retryOf: 1 }),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual(["user", "run"]);
    expect(out[1]).toMatchObject({
      status: "failed",
      retried: true,
      retry: { seq: 1, text: "hello" },
    });
  });

  it("Retry of a failed message repeats its resources and project files", () => {
    const events = [
      user(1, "look", {
        content: [
          { type: "text", text: "look" },
          { type: "text", text: "the handbook body" },
          { type: "text", text: "Referenced project file: src/app.ts (...)" },
        ],
        attachments: [{ appId: "k1", appName: "Docs", uri: "docs://h", name: "Handbook" }],
        projectFiles: [{ path: "src/app.ts" }],
      }),
      ev(2, "run_failed", { error: { code: "model.timeout", message: "x" } }),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out[1]).toMatchObject({
      status: "failed",
      retry: {
        seq: 1,
        text: "look \uFFFC\uFFFC",
        tokens: [
          { type: "resource", connectorId: "k1", uri: "docs://h" },
          { type: "projectFile", path: "src/app.ts" },
        ],
      },
    });
  });

  it("phase D: Retry of a failed skill invocation repeats the skill with its arguments, not the rendered text", () => {
    const skill = {
      id: "s1",
      version: 2,
      source: "x",
      name: "brainstorming",
      plugin: "superpowers",
      arguments: "a b",
      mode: "inline",
    };
    const events = [
      user(1, "The user invoked the skill …", { skill }),
      ev(2, "run_failed", { error: { code: "model.timeout", message: "x" } }),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out[0]).toMatchObject({
      kind: "user",
      text: "a b",
      skill: { label: "/brainstorming", mode: "inline" },
      instructions: "The user invoked the skill …",
    });
    expect(out[1]).toMatchObject({
      status: "failed",
      retry: { seq: 1, text: "a b", skill: "superpowers:brainstorming" },
    });
  });

  it("phase D: a fork's report entry; a plain message the model already took in does not wait", () => {
    const fork = {
      id: "s1",
      version: 1,
      source: "x",
      name: "review",
      arguments: "",
      mode: "fork",
      agentType: "general-purpose",
    };
    const events = [
      user(1, "first"),
      ev(2, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }),
      ev(3, "model_call", {
        step: 1,
        provider: "p",
        model: "m",
        request: { absorbedUpToSeq: 1 },
      }),
      user(4, "lead", { skill: fork }),
      ev(
        5,
        "subagent_dispatched",
        {
          step: 0,
          callId: "skill-4",
          subagentId: "ch",
          childRunId: "cr",
          agentType: "general-purpose",
          description: "review",
          resumed: false,
          model: { provider: "p", model: "m" },
          invokedSeq: 4,
        },
        "r2",
      ),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual(["user", "user", "subagents"]);
    expect(out[0]).not.toHaveProperty("waitsFor");
    // final review M1: a fork's content[0] is the lead, not the instructions (the child's task
    // holds them): no "Skill instructions" disclosure
    expect(out[1]).toMatchObject({ kind: "user", skill: { label: "/review", mode: "fork" } });
    expect(out[1]).not.toHaveProperty("instructions");
    const done = buildTimeline(
      [...events, ev(6, "skill_fork_result", { invokedSeq: 4, text: "REPORT" }, "r2")],
      [],
      new Map(),
      "en",
    );
    expect(done.at(-1)).toEqual({ kind: "skill-report", key: "e6", text: "REPORT" });
  });

  it("a person's model switch is a divider where it applies; the fallback keeps its own", () => {
    const events = [
      user(1, "hi"),
      ev(
        2,
        "model_switched",
        {
          model: { provider: "p", model: "big" },
          effort: "high",
          byAccountId: "a1",
          reason: "user",
        },
        null,
      ),
      user(3, "again"),
      ev(
        4,
        "model_switched",
        { model: null, effort: null, byAccountId: "a1", reason: "user" },
        null,
      ),
      user(5, "back"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out.filter((e) => e.kind === "divider")).toEqual([
      {
        kind: "divider",
        key: "e2",
        divider: "switched",
        model: { provider: "p", model: "big" },
        effort: "high",
      },
      { kind: "divider", key: "e4", divider: "switched", model: null, effort: null },
    ]);
    expect(kinds(out)).toEqual(["user", "divider", "user", "divider", "user"]);
  });

  it("a fallback to the agent's model is a divider naming both models", () => {
    const events = [
      ev(
        1,
        "model_switched",
        { model: { provider: "p", model: "big" }, effort: null, byAccountId: "a1", reason: "user" },
        null,
      ),
      user(2, "hi"),
      ev(
        3,
        "model_switched",
        { model: null, effort: null, byAccountId: null, reason: "unavailable" },
        "r2",
      ),
      ev(4, "run_started", { agentVersion: 1, model: { provider: "p", model: "small" } }, "r2"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out.find((e) => e.kind === "divider" && e.divider === "fallback")).toMatchObject({
      divider: "fallback",
      from: { model: "big" },
      to: { model: "small" },
    });
  });

  it("a user switch before the first message adds no switched divider and keeps the run model", () => {
    const model = { provider: "openai", model: "gpt-4.1" };
    const events = [
      ev(1, "permission_profile_changed", { profile: "default", byAccountId: "a1" }, null),
      ev(2, "model_switched", { model, effort: "high", byAccountId: "a1", reason: "user" }, null),
      user(3, "hi"),
      ev(4, "run_started", { agentVersion: 1, model }, "r1"),
      ev(5, "assistant_message", {
        step: 0,
        stopReason: "end_turn",
        content: [{ type: "text", text: "hello" }],
      }),
      ev(6, "run_finished", { reason: "completed" }, "r1"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out.filter((e) => e.kind === "divider")).toEqual([]);
    expect(kinds(out)).toEqual(["user", "prose", "run"]);
    expect(out.find((e) => e.kind === "run")).toMatchObject({ kind: "run", model });
  });

  it("a user switch after the first reply still adds a switched divider", () => {
    const initial = { provider: "openai", model: "gpt-4o" };
    const next = { provider: "openai", model: "gpt-4.1" };
    const events = [
      user(1, "hi"),
      ev(2, "run_started", { agentVersion: 1, model: initial }, "r1"),
      ev(3, "assistant_message", {
        step: 0,
        stopReason: "end_turn",
        content: [{ type: "text", text: "hello" }],
      }),
      ev(4, "run_finished", { reason: "completed" }, "r1"),
      ev(
        5,
        "model_switched",
        { model: next, effort: "high", byAccountId: "a1", reason: "user" },
        null,
      ),
      user(6, "follow up"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out.filter((e) => e.kind === "divider")).toEqual([
      { kind: "divider", key: "e5", divider: "switched", model: next, effort: "high" },
    ]);
    expect(kinds(out)).toEqual(["user", "prose", "run", "divider", "user"]);
  });

  it("a tool set change (model-facing only) adds no entry", () => {
    const events = [
      user(1, "hi"),
      ev(2, "tools_changed", { step: 1, added: ["WebSearch"], removed: ["Agent"] }),
    ];
    expect(buildTimeline(events, [], new Map(), "en")).toEqual(
      buildTimeline([user(1, "hi")], [], new Map(), "en"),
    );
  });

  it("the device's paths (model-facing only) add no entry", () => {
    const events = [
      user(1, "hi"),
      ev(2, "device_paths", {
        roots: { workspace: "/Users/me/work", skills: "/Users/me/.skills", tmp: "/tmp/x" },
      }),
    ];
    expect(buildTimeline(events, [], new Map(), "en")).toEqual(
      buildTimeline([user(1, "hi")], [], new Map(), "en"),
    );
  });

  it("drafts stream at the end: live thinking, then prose", () => {
    const out = buildTimeline(
      [],
      [{ runId: "r1", step: 0, text: "", thinking: "hmm", tools: [] }],
      new Map(),
      "en",
    );
    expect(out).toMatchObject([{ kind: "thinking", live: true, text: "hmm" }]);
    const out2 = buildTimeline(
      [],
      [{ runId: "r1", step: 0, text: "hel", thinking: "", tools: [] }],
      new Map(),
      "en",
    );
    expect(out2).toMatchObject([{ kind: "prose", streaming: true, text: "hel" }]);
  });

  it("calls of a run that ended without a result are cancelled", () => {
    const events = [
      calls(1, [{ id: "a", name: "Bash", input: { command: "sleep 9" } }]),
      started(2, "a", "Bash"),
      ev(3, "run_aborted", { byAccountId: null, reason: "x" }),
    ];
    expect(tools(buildTimeline(events, [], INFO, "en"))[0]?.rows[0]?.row.status).toBe("cancelled");
  });
});

describe("run rows (spec §6.16.23)", () => {
  const usage = (seq: number, runId: string, input: number, output: number, extra = {}) =>
    ev(
      seq,
      "usage",
      {
        step: 0,
        provider: "p",
        model: "m2",
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        ...extra,
      },
      runId,
    );

  it("a finished run ends with an ok row: the last call's model, the duration and the tokens", () => {
    const events = [
      user(1, "hi"),
      ev(2, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }, "r1"),
      ev(3, "model_call", { step: 0, provider: "p", model: "m2", request: req(3) }, "r1"),
      usage(4, "r1", 100, 20),
      ev(5, "model_call", { step: 1, provider: "p", model: "m2", request: req(5) }, "r1"),
      usage(6, "r1", 200, 30),
      ev(
        7,
        "assistant_message",
        { step: 1, stopReason: "end_turn", content: [{ type: "text", text: "ok" }] },
        "r1",
      ),
      ev(8, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 }, "r1"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual(["user", "prose", "run"]);
    expect(out[2]).toMatchObject({
      kind: "run",
      key: "e8",
      runId: "r1",
      status: "ok",
      model: { provider: "p", model: "m2" },
      durationMs: 6000,
      tokens: { input: 300, output: 50, cacheRead: 20, cacheWrite: 0, total: 370 },
    });
  });

  it("keeps structured budget failures and the original message in the run row", () => {
    const detail = { scope: "org", constraint: "spend", resetAt: "2027-01-01T00:00:00Z" } as const;
    const error = {
      code: "model.budget_exceeded",
      message: "Monthly budget exceeded.",
      budget: detail,
    };
    const row = buildTimeline([ev(1, "run_failed", { error }, "r1")], [], new Map(), "en")[0];
    expect(row).toMatchObject({ kind: "run", status: "failed", ...error });
  });

  it("a run still going has no row", () => {
    const events = [
      user(1, "hi"),
      ev(2, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }, "r1"),
      ev(3, "model_call", { step: 0, provider: "p", model: "m", request: req(3) }, "r1"),
    ];
    expect(kinds(buildTimeline(events, [], new Map(), "en"))).toEqual(["user"]);
  });

  it("a failed run keeps the code and the kernel's raw message; no usage, no tokens", () => {
    const events = [
      user(1, "hi"),
      ev(2, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }, "r1"),
      ev(3, "run_failed", { error: { code: "model.auth", message: "401 Unauthorized" } }, "r1"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual(["user", "run"]);
    expect(out[1]).toMatchObject({
      kind: "run",
      status: "failed",
      code: "model.auth",
      message: "401 Unauthorized",
      hook: null,
      model: { provider: "p", model: "m" },
      durationMs: 1000,
      tokens: null,
      retry: { seq: 1, text: "hi" },
      retried: false,
    });
  });

  it("a stopped run names who stopped it; a run without run_started has no model or duration", () => {
    const events = [ev(1, "run_aborted", { byAccountId: "a1", reason: "user" }, "r9")];
    expect(buildTimeline(events, [], new Map(), "en")).toEqual([
      {
        kind: "run",
        key: "e1",
        runId: "r9",
        status: "stopped",
        byAccountId: "a1",
        at: expect.any(String),
        model: null,
        durationMs: null,
        tokens: null,
      },
    ]);
  });
});

describe("the run row's duration", () => {
  it("is the run's working time: a wait for a person is left out, as the status bar counts it", () => {
    const at = (e: ConversationEvent, s: number) => ({
      ...e,
      createdAt: new Date(Date.UTC(2026, 10, 7) + s * 1000).toISOString(),
    });
    const events = [
      at(ev(1, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }), 0),
      at(ev(2, "question_asked", { callId: "c", questionId: "q1" }), 4),
      at(ev(3, "question_answered", { questionId: "q1" }), 304),
      at(ev(4, "approval_requested", { callId: "x", approvalId: "a1" }), 306),
      at(ev(5, "approval_decided", { approvalId: "a1" }), 406),
      at(ev(6, "run_finished", { reason: "end_turn", consumedUpToSeq: 0 }), 409),
    ];
    const row = buildEventTimeline(events, new Map(), "en").entries.find((e) => e.kind === "run");
    // 4 s + 2 s + 3 s of work; the 400 s of waiting are not counted
    expect(row?.kind === "run" ? row.durationMs : undefined).toBe(9000);
    expect(runStats(events).workedMs).toBe(9000);
  });
});

describe("runStats", () => {
  it("counts runs and keeps the last run's span", () => {
    const events = [
      ev(1, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }, "r1"),
      ev(2, "run_finished", { reason: "end_turn", consumedUpToSeq: 0 }, "r1"),
      ev(3, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }, "r2"),
    ];
    const s = runStats(events);
    expect(s.turns).toBe(2);
    expect(s.endedAt).toBeNull();
    expect(s.startedAt).toBe(Date.parse((events[2] as ConversationEvent).createdAt));
  });

  it("a wait for a person is not working time: the count stops at the wait and resumes after it", () => {
    const at = (e: ConversationEvent, s: number) => ({
      ...e,
      createdAt: new Date(Date.UTC(2026, 10, 7) + s * 1000).toISOString(),
    });
    const start = at(ev(1, "run_started", { agentVersion: 1, model: null }), 0);
    const ask = at(ev(2, "question_asked", { callId: "c", questionId: "q1" }), 5);
    // two approvals at once: the run works again only when both are decided
    const a1 = at(ev(3, "approval_requested", { callId: "x", approvalId: "a1" }), 5);
    const answered = at(ev(4, "question_answered", { questionId: "q1" }), 60);
    const d1 = at(ev(5, "approval_decided", { approvalId: "a1" }), 100);
    const end = at(ev(6, "run_finished", { reason: "end_turn", consumedUpToSeq: 0 }), 103);
    const t0 = Date.UTC(2026, 10, 7);

    expect(runStats([start])).toMatchObject({ workedMs: 0, resumedAt: t0 });
    // waiting: nothing ticks, the worked time is the log's
    expect(runStats([start, ask])).toMatchObject({ workedMs: 5000, resumedAt: null });
    expect(runStats([start, ask, a1, answered])).toMatchObject({
      workedMs: 5000,
      resumedAt: null,
    });
    expect(runStats([start, ask, a1, answered, d1])).toMatchObject({
      workedMs: 5000,
      resumedAt: t0 + 100_000,
    });
    expect(runStats([start, ask, a1, answered, d1, end])).toMatchObject({
      workedMs: 8000,
      resumedAt: null,
      last: "finished",
    });
    // a new run starts its own count
    const next = at(ev(7, "run_started", { agentVersion: 1, model: null }, "r2"), 200);
    expect(runStats([start, ask, a1, answered, d1, end, next])).toMatchObject({
      turns: 2,
      workedMs: 0,
      resumedAt: t0 + 200_000,
    });
  });
});

describe("final review fixes", () => {
  it("a read's line range is data for the thread's i18n, not a hard-coded string (m10)", () => {
    const events = [
      user(1, "read"),
      calls(2, [{ id: "r", name: "Read", input: { path: "a.ts" } }]),
      result(3, "r", "Read", {
        view: { kind: "read", path: "a.ts", fromLine: 3, toLine: 9 },
        display: { summary: { zh: "摘要", en: "summary" } },
      }),
    ];
    const tool = tools(buildTimeline(events, [], new Map(), "zh"))[0]?.rows[0];
    expect(tool?.lines).toEqual({ from: 3, to: 9 });
    expect(tool?.row.extra).toBeUndefined();
  });

  it("drafts are added after the log's entries, which keep their identity (I3)", () => {
    const events = [
      user(1, "hi"),
      ev(2, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }),
    ];
    const base = buildEventTimeline(events, new Map(), "en");
    expect(withDrafts(base, [])).toBe(base.entries);
    const out = withDrafts(base, [{ runId: "r1", step: 0, text: "hel", thinking: "", tools: [] }]);
    expect(out.slice(0, base.entries.length)).toEqual(base.entries);
    expect(out[0]).toBe(base.entries[0]);
    expect(out.at(-1)).toMatchObject({ kind: "prose", text: "hel", streaming: true });
    expect(out).toEqual(
      buildTimeline(
        events,
        [{ runId: "r1", step: 0, text: "hel", thinking: "", tools: [] }],
        new Map(),
        "en",
      ),
    );
  });
});

describe("web tools (WebSearch / WebFetch)", () => {
  const web = new Map<string, ToolInfo>([
    [
      "WebSearch",
      {
        key: "WebSearch",
        title: null,
        kind: "search",
        icon: { kind: "name", name: "globe" },
        sandbox: false,
        keyArgs: ["query"],
        inputView: null,
        tool: null,
        source: { kind: "builtin" },
      },
    ],
    [
      "WebFetch",
      {
        key: "WebFetch",
        title: null,
        kind: "read",
        icon: { kind: "name", name: "globe" },
        sandbox: false,
        keyArgs: ["url", "prompt"],
        inputView: null,
        tool: null,
        source: { kind: "builtin" },
      },
    ],
  ]);

  it("rows carry the kernel's kinds and key arguments (the query; the URL before the prompt)", () => {
    const events = [
      user(1, "look it up"),
      calls(2, [
        { id: "s", name: "WebSearch", input: { query: "capybara habitat", allowed_domains: [] } },
        {
          id: "f",
          name: "WebFetch",
          input: { prompt: "Summarize", url: "https://example.com/capybara" },
        },
      ]),
      result(3, "s", "WebSearch"),
      result(4, "f", "WebFetch"),
    ];
    const rows = tools(buildTimeline(events, [], web, "en"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows[0]).toMatchObject({
      name: "WebSearch",
      kind: "search",
      keyArg: "capybara habitat",
    });
    expect(rows[1]).toMatchObject({
      name: "WebFetch",
      kind: "read",
      keyArg: "https://example.com/capybara",
    });
    // search rows count with tools (design §7); a single read names its URL
    expect(summarizeTools(rows, "en")).toBe("Used 1 tool, read https://example.com/capybara");
  });

  it("a WebFetch extraction's usage (purpose web_fetch) is not the conversation's context", () => {
    const usage = (seq: number, inputTokens: number, extra: Record<string, unknown> = {}) =>
      ev(seq, "usage", {
        step: 0,
        provider: "p",
        model: "m",
        inputTokens,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        ...extra,
      });
    const events = [usage(1, 500), usage(2, 90_000, { purpose: "web_fetch", callId: "f" })];
    expect(latestUsage(events)?.inputTokens).toBe(500);
  });
});

describe("workingLineVisible (conversation send spec §2.2)", () => {
  const runStart = (seq: number, runId = "r1") =>
    ev(seq, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }, runId);
  const finished = (seq: number, consumedUpToSeq: number, runId = "r1") =>
    ev(seq, "run_finished", { reason: "end_turn", consumedUpToSeq }, runId);
  const mine = (seq: number, text: string, cmid: string, extra: Record<string, unknown> = {}) =>
    user(seq, text, { clientMessageId: cmid, ...extra });
  type Draft = TimelineDraft;
  const at = (
    events: ConversationEvent[],
    s: { waiting?: boolean; pending?: number; sent?: string[] } = {},
    drafts: Draft[] = [],
  ) =>
    workingLineVisible(events, drafts, {
      waiting: s.waiting ?? false,
      pending: s.pending ?? 0,
      // sent here just now (the 60 s backstop has its own tests)
      sentHere: new Map((s.sent ?? []).map((id) => [id, 0])),
      now: 1000,
    });

  it("shows for a pending send, before the log has anything of it", () => {
    expect(at([], { pending: 1 })).toBe(true);
    expect(at([user(1, "hi"), runStart(2), finished(3, 1)], { pending: 1 })).toBe(true);
  });

  it("shows for a message this tab sent until its run starts, then until the first output", () => {
    expect(at([mine(1, "hi", "m1")], { sent: ["m1"] })).toBe(true);
    expect(at([mine(1, "hi", "m1"), runStart(2)], { sent: ["m1"] })).toBe(true);
    // a run in progress shows it whoever sent the message
    expect(at([user(1, "hi"), runStart(2)])).toBe(true);
  });

  it("an idle old conversation ending in a user message shows no line", () => {
    expect(at([user(1, "hi")])).toBe(false);
    expect(at([mine(1, "hi", "m1")], { sent: [] })).toBe(false);
  });

  it("a message whose delivery failed (dropped from this tab's sends) shows no line", () => {
    // the kernel wrote it, the POST failed: the view forgets it was sent here
    expect(at([mine(1, "hi", "m1")], { sent: [] })).toBe(false);
  });

  it("a child conversation that is not running shows no line", () => {
    expect(
      at([
        ev(
          1,
          "user_message",
          {
            content: [{ type: "text", text: "task" }],
            authorAccountId: "a1",
            dispatch: { parentConversationId: "p", parentRunId: "r0", callId: "c" },
          },
          null,
        ),
      ]),
    ).toBe(false);
  });

  it("is gone at the first output: thinking, prose, a running tool", () => {
    const base = [user(1, "hi"), runStart(2)];
    expect(at(base, {}, [{ runId: "r1", step: 0, text: "", thinking: "hmm", tools: [] }])).toBe(
      false,
    );
    expect(at(base, {}, [{ runId: "r1", step: 0, text: "He", thinking: "", tools: [] }])).toBe(
      false,
    );
    const tool = [
      ...base,
      calls(3, [{ id: "c1", name: "Bash", input: { command: "ls" } }]),
      started(4, "c1", "Bash"),
    ];
    expect(at(tool)).toBe(false);
    expect(at(tool, { pending: 1 })).toBe(false);
  });

  it("shows again after a tool result while the model has not answered", () => {
    const events = [
      user(1, "hi"),
      runStart(2),
      calls(3, [{ id: "c1", name: "Bash", input: { command: "ls" } }]),
      started(4, "c1", "Bash"),
      result(5, "c1", "Bash"),
    ];
    expect(at(events)).toBe(true);
    expect(at(events, {}, [{ runId: "r1", step: 1, text: "Done", thinking: "", tools: [] }])).toBe(
      false,
    );
  });

  it("parallel calls still without a result keep it gone after a sibling's result and an approval", () => {
    // the step logs seven calls; one waits for an approval, is approved, runs and returns; the
    // other six are still queued (no `tool_call_started` yet), so a step is live: no planning row
    const ids = ["c1", "c2", "c3", "c4", "c5", "c6", "c7"];
    const step = [
      user(1, "clean up"),
      runStart(2),
      calls(
        3,
        ids.map((id) => ({ id, name: "Platform", input: { operation: "conversations.delete" } })),
      ),
      ev(4, "approval_requested", {
        step: 0,
        callId: "c1",
        approvalId: "ap1",
        toolKey: "Platform",
        expiresAt: "x",
      }),
      ev(5, "approval_decided", {
        approvalId: "ap1",
        callId: "c1",
        decision: "approved",
        byAccountId: "a1",
      }),
      started(6, "c1", "Platform"),
      result(7, "c1", "Platform"),
    ];
    expect(at(step)).toBe(false);
    // every call returned, the run goes on: the model plans the next step
    const done = [...step, ...ids.slice(1).map((id, i) => result(8 + i, id, "Platform"))];
    expect(at(done)).toBe(true);
  });

  it("a retried run shows the line until its first output", () => {
    const failed = [
      mine(1, "hi", "m1"),
      runStart(2),
      ev(3, "run_failed", { error: { code: "x", message: "m" } }),
    ];
    expect(at(failed, { sent: ["m1"] })).toBe(false);
    const retry = [...failed, mine(4, "hi", "m2", { retryOf: 1 })];
    expect(at(retry, { sent: ["m1", "m2"] })).toBe(true);
    const running = [...retry, runStart(5, "r2")];
    expect(at(running, { sent: ["m1", "m2"] })).toBe(true);
    expect(
      at(running, { sent: ["m1", "m2"] }, [
        { runId: "r2", step: 0, text: "Hi", thinking: "", tools: [] },
      ]),
    ).toBe(false);
  });

  it("an interjection after the last model call shows the line for the next run", () => {
    const events = [
      user(1, "hi"),
      runStart(2),
      ev(3, "assistant_message", {
        step: 0,
        content: [{ type: "text", text: "Hello" }],
        stopReason: "end_turn",
      }),
      mine(4, "more", "m2"),
      finished(5, 1),
    ];
    expect(at(events, { sent: ["m2"] })).toBe(true);
    expect(at([...events, runStart(6, "r2")], { sent: ["m2"] })).toBe(true);
    // a run that consumed it answered it
    expect(at([...events.slice(0, 4), finished(5, 4)], { sent: ["m2"] })).toBe(false);
  });

  it("is gone at the run's end, also without output, and while waiting for a person", () => {
    const ended = [
      mine(1, "hi", "m1"),
      runStart(2),
      ev(3, "run_failed", { error: { code: "x", message: "m" } }),
    ];
    expect(at(ended, { sent: ["m1"] })).toBe(false);
    expect(at([user(1, "hi"), runStart(2)], { waiting: true })).toBe(false);
    expect(at([])).toBe(false);
  });
});

describe("awaitingRun gives up (review round 2, item 3)", () => {
  // the server's time is ten minutes behind: only this tab's own send time counts
  const mine = (seq: number) => ({
    ...user(seq, "hi", { clientMessageId: "m1" }),
    createdAt: "2026-11-04T09:50:00.000Z",
  });
  const sentAt = 1_000_000;
  const sent = new Map([["m1", sentAt]]);

  it("waits for the run of a message this tab sent, within 60 s of its send here", () => {
    expect(awaitingRun([mine(1)], sent, sentAt + 59_000)).toBe(true);
  });

  it("a server createdAt 10 minutes in the past does not end the wait of a fresh local send", () => {
    const fresh = new Map([["m1", Date.now()]]);
    const events = [{ ...mine(1), createdAt: new Date(Date.now() - 600_000).toISOString() }];
    expect(awaitingRun(events, fresh, Date.now())).toBe(true);
  });

  it("a run that never starts stops waiting 60 s after the send here (the backstop)", () => {
    expect(awaitingRun([mine(1)], sent, sentAt + 60_001)).toBe(false);
    expect(
      workingLineVisible([mine(1)], [], {
        waiting: false,
        pending: 0,
        sentHere: sent,
        now: sentAt + 60_001,
      }),
    ).toBe(false);
  });
});

describe("calls that wait for a person (design §6.16.9)", () => {
  const ASK = {
    key: "AskUserQuestion",
    title: "Ask the user",
    kind: "meta",
    icon: { kind: "name", name: "extension" },
    sandbox: false,
    keyArgs: [],
    inputView: null,
    tool: null,
    source: { kind: "builtin" },
  } as const satisfies ToolInfo;
  const info = new Map<string, ToolInfo>([...INFO, ["AskUserQuestion", ASK]]);
  const ask = (seq: number, questions: unknown[]) =>
    calls(seq, [{ id: "q", name: "AskUserQuestion", input: { questions } }]);
  const asked = (seq: number) =>
    ev(seq, "question_asked", {
      step: 0,
      callId: "q",
      questionId: "qs1",
      form: { fields: [] },
      expiresAt: "x",
    });
  const row = (events: ConversationEvent[], map = info) =>
    tools(buildTimeline(events, [], map, "zh"))[0]?.rows[0]?.row;
  const QUESTIONS = [{ header: "数据库", question: "用哪个数据库？", multiSelect: false }];

  it("a pending question marks its call waiting; the answer ends the wait", () => {
    const pending = [ask(1, QUESTIONS), started(2, "q", "AskUserQuestion"), asked(3)];
    expect(row(pending)).toMatchObject({ status: "running", waiting: "input" });
    const answered = [
      ...pending,
      ev(4, "question_answered", {
        questionId: "qs1",
        callId: "q",
        answer: null,
        byAccountId: "a1",
        outcome: "answered",
      }),
    ];
    const r = row(answered);
    expect(r?.status).toBe("running");
    expect(r?.waiting).toBeUndefined();
    expect(row([...answered, result(5, "q", "AskUserQuestion")])?.status).toBe("done");
  });

  describe("the question row's detail (§6.16.9)", () => {
    const FORM = {
      title: "下一步 · 渠道",
      fields: [
        {
          key: "q0",
          label: "下一步做什么？",
          schema: { type: "string", enum: ["自建技能", "接渠道"] },
        },
        {
          key: "q1",
          label: "接哪些渠道？",
          schema: { type: "string", enum: ["飞书", "Slack"] },
          multiSelect: true,
        },
      ],
    };
    const askedForm = (seq: number) =>
      ev(seq, "question_asked", {
        step: 0,
        callId: "q",
        questionId: "qs1",
        form: FORM,
        expiresAt: "x",
      });
    const pending = [ask(1, QUESTIONS), started(2, "q", "AskUserQuestion"), askedForm(3)];
    const ended = (outcome: string, answer: Record<string, unknown> | null) => [
      ...pending,
      ev(4, "question_answered", {
        questionId: "qs1",
        callId: "q",
        answer,
        byAccountId: "a1",
        outcome,
      }),
      result(5, "q", "AskUserQuestion", {
        content: 'User answered: "下一步做什么？" = "自建技能"',
      }),
    ];

    it("a later loop decision cannot replace the answer of an identically named tool call", () => {
      const entries = ended("answered", { q0: "foo", q1: ["Slack"] });
      const after = [
        ...entries,
        ev(6, "question_asked", {
          step: 1,
          callId: "q",
          questionId: "loop",
          loopConfirmation: true,
          form: FORM,
          expiresAt: "x",
        }),
        ev(7, "question_answered", {
          questionId: "loop",
          callId: "q",
          answer: { continue: true },
          byAccountId: "a1",
          outcome: "answered",
        }),
      ];
      expect(row(after)?.detail).toEqual(row(entries)?.detail);
    });

    it("while it waits the row has no detail: never the raw input", () => {
      const r = row(pending);
      expect(r).toMatchObject({ kind: "question", keyArg: "数据库", waiting: "input" });
      expect(r?.detail).toBeUndefined();
    });

    it("answered: each question and its answer in plain text, the Other text as typed", () => {
      const r = row(ended("answered", { q0: "我自己写一个", q1: ["飞书", "Slack"] }));
      expect(r?.status).toBe("done");
      expect(r?.detail).toEqual({
        answers: {
          outcome: "answered",
          pairs: [
            { question: "下一步做什么？", answer: "我自己写一个" },
            { question: "接哪些渠道？", answer: "飞书、Slack" },
          ],
        },
      });
    });

    it("skipped or expired: the questions without answers, and the outcome", () => {
      expect(row(ended("skipped", null))?.detail?.answers).toEqual({
        outcome: "skipped",
        pairs: [
          { question: "下一步做什么？", answer: null },
          { question: "接哪些渠道？", answer: null },
        ],
      });
      expect(row(ended("expired", null))?.detail?.answers?.outcome).toBe("none");
    });
  });

  it("a pending approval marks its call waiting until the decision", () => {
    const pending = [
      calls(1, [{ id: "b", name: "Bash", input: { command: "rm x" } }]),
      ev(2, "approval_requested", {
        step: 0,
        callId: "b",
        approvalId: "ap1",
        toolKey: "Bash",
        expiresAt: "x",
      }),
    ];
    expect(row(pending)).toMatchObject({ status: "pending", waiting: "approval" });
    const decided = [
      ...pending,
      ev(3, "approval_decided", {
        approvalId: "ap1",
        callId: "b",
        decision: "approved",
        byAccountId: "a1",
      }),
    ];
    expect(row(decided)?.waiting).toBeUndefined();
  });

  it("a connection wait lasts until the call's result", () => {
    const events = [
      calls(1, [{ id: "s", name: "plugin__slack__search", input: { query: "x" } }]),
      started(2, "s", "plugin__slack__search"),
      ev(3, "connection_required", { step: 0, callId: "s", appId: "k1", appName: "Slack" }),
    ];
    expect(row(events)?.waiting).toBe("connect");
    const done = row([...events, result(4, "s", "plugin__slack__search")]);
    expect(done?.status).toBe("done");
    expect(done?.waiting).toBeUndefined();
  });

  it("another starter's connection cannot hide the viewer's previous request", () => {
    const events = [
      ev(
        1,
        "run_started",
        { triggerAccountId: "a1", model: { provider: "test", model: "m" } },
        "run1",
      ),
      ev(2, "connection_required", { appId: "k1", appName: "Slack", callId: "mine" }, "run1"),
      ev(
        3,
        "run_started",
        { triggerAccountId: "a2", model: { provider: "test", model: "m" } },
        "run2",
      ),
      ev(4, "connection_required", { appId: "k1", appName: "Slack", callId: "theirs" }, "run2"),
      ev(
        5,
        "subagent_waiting",
        { subagentId: "ch1", childRunId: "rc", kind: "connect", toolKey: "mcp__gh__read" },
        "run2",
      ),
    ];
    const out = buildTimeline(events, [], new Map(), "en", {
      whoWaits: (w) =>
        w.kind === "account" && w.accountId === "a1" ? undefined : "Another member",
    });
    expect(out.filter((e) => e.kind === "connect" || e.kind === "subagent-wait")).toMatchObject([
      { kind: "connect", item: { callId: "mine" } },
    ]);
  });

  it("one connect card per connector: only the latest of its repeats stays", () => {
    const events = [
      calls(1, [
        { id: "a", name: "plugin__slack__search", input: { query: "x" } },
        { id: "b", name: "plugin__slack__search", input: { query: "y" } },
        { id: "c", name: "plugin__wiki__read", input: {} },
      ]),
      ev(2, "connection_required", { step: 0, callId: "a", appId: "k1", appName: "Slack" }),
      ev(3, "connection_required", { step: 0, callId: "c", appId: "k2", appName: "Wiki" }),
      ev(4, "connection_required", { step: 0, callId: "b", appId: "k1", appName: "Slack" }),
    ];
    const cards = buildEventTimeline(events, new Map(), "en").entries.flatMap((e) =>
      e.kind === "connect" ? [`${e.item.connectorName}:${e.item.callId}`] : [],
    );
    expect(cards).toEqual(["Wiki:c", "Slack:b"]);
  });

  it("the question tool is kind question and previews the header, else the question, else the title", () => {
    expect(row([ask(1, QUESTIONS)])).toMatchObject({ kind: "question", keyArg: "数据库" });
    expect(row([ask(1, [{ question: "用哪个数据库？" }])])?.keyArg).toBe("用哪个数据库？");
    expect(row([ask(1, [])])?.keyArg).toBe("Ask the user");
    // before the display metadata arrives, from the key alone
    expect(row([ask(1, QUESTIONS)], new Map())).toMatchObject({
      kind: "question",
      keyArg: "数据库",
    });
  });
});

describe("background sub-agents (agent map spec §5, §9.4)", () => {
  const dispatch = (kind?: "task" | "message") => ({
    dispatch: {
      parentConversationId: "c0",
      parentRunId: "r0",
      callId: "k1",
      ...(kind ? { kind } : {}),
    },
  });

  it("a parent message in a child renders as a bubble labelled with the parent", () => {
    const events = [
      user(1, "Scan the docs", dispatch()),
      ev(2, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }),
      user(3, "Focus on the API docs", dispatch("message")),
    ];
    const out = buildTimeline(events, [], new Map(), "en", {
      agentName: (id) => (id === "c0" ? "Release notes" : undefined),
    });
    expect(kinds(out)).toEqual(["task", "user"]);
    expect(out[1]).toMatchObject({
      kind: "user",
      text: "Focus on the API docs",
      sender: { id: "c0", name: "Release notes" },
    });
    // without a name the sender is still the parent (the thread words it)
    const bare = buildTimeline(events, [], new Map(), "en");
    expect(bare[1]).toMatchObject({ kind: "user", sender: { id: "c0" } });
    expect(bare[1]).not.toHaveProperty("sender.name");
  });

  it("a subagent_delivery renders in the parent", () => {
    const delivery = (seq: number, payload: Record<string, unknown>) =>
      ev(
        seq,
        "subagent_delivery",
        {
          subagentId: "ch1",
          childRunId: "run-ch1",
          description: "Scan docs",
          triggerAccountId: "a1",
          text: "",
          ...payload,
        },
        null,
      );
    const events = [
      user(1, "go"),
      delivery(2, { kind: "report", text: "Docs are fine." }),
      delivery(3, { kind: "note", text: "Halfway there." }),
      delivery(4, { kind: "finished", status: "completed", handedBack: true }),
      delivery(5, { kind: "finished", status: "max_steps", text: "out of steps" }),
      delivery(6, { kind: "finished", status: "aborted", abortedBy: "user" }),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual([
      "user",
      "delivery",
      "delivery",
      "delivery",
      "delivery",
      "delivery",
    ]);
    expect(out.slice(1)).toMatchObject([
      { subagentId: "ch1", name: "Scan docs", delivery: "report", text: "Docs are fine." },
      { delivery: "note", text: "Halfway there." },
      { delivery: "finished", status: "completed", text: "" },
      { delivery: "finished", status: "limit", text: "out of steps" },
      { delivery: "finished", status: "aborted" },
    ]);
  });

  it("a handed-back run's end shows once: from subagent_finished in a new log, with an old log's delivery", () => {
    const delivery = (seq: number, payload: Record<string, unknown>) =>
      ev(
        seq,
        "subagent_delivery",
        {
          subagentId: "ch1",
          childRunId: "run-ch1",
          description: "Scan docs",
          triggerAccountId: "a1",
          text: "",
          ...payload,
        },
        null,
      );
    const finished = (seq: number, status = "completed") =>
      ev(
        seq,
        "subagent_finished",
        {
          subagentId: "ch1",
          childRunId: "run-ch1",
          callId: "c1",
          status,
          toolCalls: 2,
          durationMs: 10,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
        null,
      );
    const report = delivery(2, { kind: "report", text: "Docs are fine." });
    const end = { kind: "delivery", delivery: "finished", name: "Scan docs", text: "" };
    // (a message between the report and the end keeps them two lines: see the merge test below)
    // new log: the completed run that handed back writes no finished delivery
    const fresh = buildTimeline(
      [user(1, "go"), report, user(3, "thanks"), finished(4)],
      [],
      new Map(),
      "en",
    );
    expect(kinds(fresh)).toEqual(["user", "delivery", "user", "delivery"]);
    expect(fresh[3]).toMatchObject({ ...end, subagentId: "ch1", status: "completed" });
    // old log: subagent_finished, then the handed-back delivery: one end entry
    const old = buildTimeline(
      [
        user(1, "go"),
        report,
        user(3, "thanks"),
        finished(4),
        delivery(5, { kind: "finished", status: "completed", handedBack: true }),
      ],
      [],
      new Map(),
      "en",
    );
    expect(kinds(old)).toEqual(["user", "delivery", "user", "delivery"]);
    expect(old[3]).toMatchObject({ ...end, status: "completed" });
    // a failure after a handback still delivers (handedBack): one end entry, failed
    const failed = buildTimeline(
      [
        user(1, "go"),
        report,
        finished(3, "failed"),
        delivery(4, { kind: "finished", status: "failed", handedBack: true }),
      ],
      [],
      new Map(),
      "en",
    );
    expect(kinds(failed)).toEqual(["user", "delivery", "delivery"]);
    expect(failed[2]).toMatchObject({ ...end, status: "failed" });
    // a run that never handed back gets its end only from its delivery
    const plain = buildTimeline(
      [
        user(1, "go"),
        finished(2),
        delivery(3, { kind: "finished", status: "completed", text: "x" }),
      ],
      [],
      new Map(),
      "en",
    );
    expect(kinds(plain)).toEqual(["user", "delivery"]);
  });

  it("a completion right after its own report merges into one line (maintainer decision 2026-11-28)", () => {
    const report = ev(
      2,
      "subagent_delivery",
      {
        subagentId: "ch1",
        childRunId: "run-ch1",
        description: "Scan docs",
        triggerAccountId: "a1",
        kind: "report",
        text: "Docs are fine.",
      },
      null,
    );
    const finished = ev(
      3,
      "subagent_finished",
      {
        subagentId: "ch1",
        childRunId: "run-ch1",
        callId: "c1",
        status: "completed",
        toolCalls: 2,
        durationMs: 10,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      null,
    );
    const out = buildTimeline([user(1, "go"), report, finished], [], new Map(), "en");
    expect(kinds(out)).toEqual(["user", "delivery"]);
    expect(out[1]).toMatchObject({
      kind: "delivery",
      key: "e2",
      name: "Scan docs",
      delivery: "report-finished",
      status: "completed",
      text: "Docs are fine.",
    });
  });

  it("SendMessage and SubagentHandback are ordinary tool rows", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "SendMessage", input: { to: "parent", message: "Halfway" } },
        { id: "b", name: "SubagentHandback", input: { message: "All done" } },
      ]),
      result(3, "a", "SendMessage"),
      result(4, "b", "SubagentHandback"),
    ];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual(["user", "tools"]);
    expect(tools(out)[0]?.rows.map((r) => [r.row.name, r.row.status])).toEqual([
      ["SendMessage", "done"],
      ["SubagentHandback", "done"],
    ]);
  });

  it("an unfinished sub-agent's row names its current tool from subagent_progress", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        {
          id: "k1",
          name: "Agent",
          input: { description: "Scan docs", prompt: "Do it", subagent_type: "general-purpose" },
        },
      ]),
      ev(3, "subagent_dispatched", {
        step: 0,
        callId: "k1",
        subagentId: "ch1",
        childRunId: "run-ch1",
        agentType: "general-purpose",
        description: "Scan docs",
        resumed: false,
        model: { provider: "p", model: "m" },
      }),
    ];
    const out = buildTimeline(events, [], INFO, "en", {
      progress: { ch1: { toolCalls: 2, lastToolKey: "plugin__slack__search" } },
    });
    const g = out.find((e) => e.kind === "subagents");
    expect(g?.kind === "subagents" && g.rows[0]?.row.current).toBe("Slack [search]");
  });
});

describe("waits of nested sub-agents (agent map spec §7)", () => {
  const agentCall = calls(2, [
    {
      id: "k1",
      name: "Agent",
      input: { description: "Scan docs", prompt: "Do it", subagent_type: "general-purpose" },
    },
  ]);
  const dispatched = ev(3, "subagent_dispatched", {
    step: 0,
    callId: "k1",
    subagentId: "ch1",
    childRunId: "run-ch1",
    agentType: "general-purpose",
    description: "Scan docs",
    resumed: false,
    model: { provider: "p", model: "m" },
  });
  const deepWait = ev(4, "subagent_waiting", {
    subagentId: "gc1",
    childRunId: "run-gc1",
    path: ["ch1", "gc1"],
    kind: "connect",
    toolKey: "mcp__gh__issue",
  });
  const events = [user(1, "go"), agentCall, dispatched, deepWait];
  const rowOf = (out: TimelineEntry[]) => {
    const g = out.find((e) => e.kind === "subagents");
    return g?.kind === "subagents" ? g.rows[0]?.row : undefined;
  };

  it("a deep connection request names the agent without marking its running parent blocked", () => {
    const out = buildTimeline(events, [], new Map(), "en", {
      agentName: (id) => (id === "gc1" ? "Read the changelog" : undefined),
      // The descendant's connection link remains visible while the parent continues.
      views: new Map([
        ["ch1", { status: "running", pendingApprovalIds: [], pendingQuestionIds: [] }],
      ]),
    });
    expect(rowOf(out)).toMatchObject({ id: "ch1", status: "running" });
    expect(rowOf(out)).not.toHaveProperty("waiting");
    expect(out.at(-1)).toMatchObject({
      kind: "subagent-wait",
      subagent: { id: "gc1", name: "Read the changelog" },
      deep: true,
      wait: "connect",
    });
  });

  it("without the agent's name a deep wait is named by its branch, never by a bare id", () => {
    const out = buildTimeline(events, [], new Map(), "en");
    expect(out.at(-1)).toMatchObject({ subagent: { id: "gc1", name: "Scan docs" } });
  });

  it("the tree says the deep agent goes on: the row is no longer waiting", () => {
    const out = buildTimeline(events, [], new Map(), "en", {
      agentStatus: (id) => (id === "gc1" ? "running" : undefined),
    });
    expect(rowOf(out)).toMatchObject({ status: "running" });
    expect(rowOf(out)).not.toHaveProperty("waiting");
  });

  it("only a background row names its current tool (a fork's child is foreground)", () => {
    const fork = [
      user(1, "/review", {
        skill: {
          id: "s1",
          version: 1,
          source: "org",
          name: "review",
          arguments: "",
          mode: "fork",
        },
      }),
      ev(2, "subagent_dispatched", {
        step: 0,
        callId: "skill-1",
        subagentId: "ch9",
        childRunId: "run-ch9",
        agentType: "general-purpose",
        description: "review",
        resumed: false,
        model: { provider: "p", model: "m" },
        invokedSeq: 1,
      }),
    ];
    const out = buildTimeline(fork, [], new Map(), "en", {
      progress: { ch9: { toolCalls: 1, lastToolKey: "Bash" } },
    });
    expect(rowOf(out)).toMatchObject({ id: "ch9", background: false });
    expect(rowOf(out)).not.toHaveProperty("current");
  });
});

describe("Agent call rows across a child's runs (final review)", () => {
  const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 0 };
  const agentCall = calls(2, [
    {
      id: "k1",
      name: "Agent",
      input: { description: "Scan docs", prompt: "Do it", subagent_type: "general-purpose" },
    },
  ]);
  const dispatched = (seq: number, callId: string, childRunId: string, runId = "r1") =>
    ev(
      seq,
      "subagent_dispatched",
      {
        step: 0,
        callId,
        subagentId: "ch1",
        childRunId,
        agentType: "general-purpose",
        description: "Scan docs",
        resumed: callId !== "k1",
        model: { provider: "p", model: "m" },
      },
      runId,
    );
  const finished = (seq: number, childRunId: string, status = "completed", u = usage) =>
    ev(
      seq,
      "subagent_finished",
      {
        subagentId: "ch1",
        childRunId,
        callId: "k1",
        status,
        toolCalls: 3,
        durationMs: 41_000,
        usage: u,
      },
      null,
    );
  const rowOf = (out: TimelineEntry[]) => {
    const g = out.find((e) => e.kind === "subagents");
    return g?.kind === "subagents" ? g.rows[0]?.row : undefined;
  };

  it("an ended call shows its child's tokens (the four usage fields summed)", () => {
    const events = [user(1, "go"), agentCall, dispatched(3, "k1", "run-a"), finished(4, "run-a")];
    expect(rowOf(buildTimeline(events, [], new Map(), "en"))).toMatchObject({
      status: "completed",
      durationMs: 41_000,
      tokens: 1500,
    });
  });

  it("a child restarted by SendMessage runs again on its Agent call's row, then ends again", () => {
    const base = [
      user(1, "go"),
      agentCall,
      dispatched(3, "k1", "run-a"),
      result(4, "k1", "Agent"),
      finished(5, "run-a"),
      user(6, "tell it more"),
      calls(7, [{ id: "sm1", name: "SendMessage", input: { to: "ch1", message: "more" } }]),
      // the restart carries the SendMessage call's id, not the Agent call's
      dispatched(8, "sm1", "run-b"),
    ];
    const running = rowOf(buildTimeline(base, [], new Map(), "en"));
    expect(running).toMatchObject({ id: "ch1", status: "running" });
    expect(running).not.toHaveProperty("durationMs");
    expect(running).not.toHaveProperty("finishedAt");
    expect(running).not.toHaveProperty("tokens");
    const again = [
      ...base,
      finished(9, "run-b", "failed", {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ];
    expect(rowOf(buildTimeline(again, [], new Map(), "en"))).toMatchObject({
      status: "failed",
      tokens: 15,
    });
  });

  it("a late finish of the previous run leaves the restarted run's row running", () => {
    const events = [
      user(1, "go"),
      agentCall,
      dispatched(3, "k1", "run-a"),
      result(4, "k1", "Agent"),
      calls(5, [{ id: "sm1", name: "SendMessage", input: { to: "ch1", message: "more" } }]),
      // run-a ended, SendMessage restarted the child, then run-a's finish was logged
      dispatched(6, "sm1", "run-b"),
      finished(7, "run-a"),
    ];
    const row = rowOf(buildTimeline(events, [], new Map(), "en"));
    expect(row).toMatchObject({ id: "ch1", status: "running" });
    expect(row).not.toHaveProperty("finishedAt");
    // run-b's own finish still ends the row
    expect(
      rowOf(buildTimeline([...events, finished(8, "run-b", "failed")], [], new Map(), "en")),
    ).toMatchObject({ status: "failed" });
  });

  it("a child woken by its own background task: the list's newer run reopens the row", () => {
    const events = [
      user(1, "go"),
      agentCall,
      dispatched(3, "k1", "run-a"),
      result(4, "k1", "Agent"),
      finished(5, "run-a"),
    ];
    const endedAt = Date.parse(events[4]?.createdAt ?? "");
    const view = (startedAt: number) =>
      new Map([
        [
          "ch1",
          {
            status: "running",
            startedAt: new Date(startedAt).toISOString(),
            pendingApprovalIds: [],
            pendingQuestionIds: [],
          },
        ],
      ]);
    // the list was read before the finish: the log wins
    expect(
      rowOf(buildTimeline(events, [], new Map(), "en", { views: view(endedAt - 30_000) })),
    ).toMatchObject({ status: "completed" });
    // a run that started after the finish (a wake writes no dispatch)
    const woken = rowOf(
      buildTimeline(events, [], new Map(), "en", { views: view(endedAt + 5000) }),
    );
    expect(woken).toMatchObject({ status: "running" });
    expect(woken).not.toHaveProperty("durationMs");
    // the wake run's own finish is the row's latest end
    const after = [
      ...events,
      finished(6, "run-w", "completed", {
        inputTokens: 7,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ];
    expect(rowOf(buildTimeline(after, [], new Map(), "en"))).toMatchObject({
      status: "completed",
      tokens: 7,
    });
  });

  it("reads watch from the live view, an ordinary question stays input", () => {
    const events = [user(1, "go"), agentCall, dispatched(3, "k1", "run-a")];
    const view = (watched: string[]) =>
      new Map([
        [
          "ch1",
          {
            status: "waiting",
            pendingApprovalIds: [],
            pendingQuestionIds: ["q1"],
            watchedQuestionIds: watched,
          },
        ],
      ]);
    expect(
      rowOf(buildTimeline(events, [], new Map(), "en", { views: view(["q1"]) })),
    ).toMatchObject({ status: "waiting", waiting: "watch" });
    expect(rowOf(buildTimeline(events, [], new Map(), "en", { views: view([]) }))).toMatchObject({
      status: "waiting",
      waiting: "input",
    });
  });
});

describe("a question skipped by a message (reply while a question is pending, spec §11)", () => {
  const ASK = calls(2, [{ id: "q", name: "AskUserQuestion", input: { questions: [] } }]);
  const asked = (seq: number, questionId = "qs1", runId = "r1") =>
    ev(
      seq,
      "question_asked",
      { step: 0, callId: "q", questionId, form: { fields: [] }, expiresAt: "x" },
      runId,
    );
  const skipped = (seq: number, by: number) =>
    ev(seq, "question_answered", {
      questionId: "qs1",
      callId: "q",
      answer: null,
      byAccountId: "a1",
      outcome: "skipped",
      skippedBySeq: by,
    });
  const runStarted = (seq: number, trigger: string | null = "a1", runId = "r1") =>
    ev(
      seq,
      "run_started",
      {
        agentVersion: 1,
        model: { provider: "p", model: "m" },
        ...(trigger !== null ? { triggerAccountId: trigger } : {}),
      },
      runId,
    );

  it("the card carries the skipped outcome; the message is pending until a model call takes it in, then stands after the card", () => {
    const base = [
      user(1, "hi"),
      runStarted(2),
      ASK,
      asked(4),
      user(5, "use postgres"),
      skipped(6, 5),
      result(7, "q", "AskUserQuestion"),
    ];
    const before = buildEventTimeline(base, new Map(), "zh").entries;
    const card = before.find((e) => e.kind === "question");
    expect(card?.kind === "question" && card.item.answered).toMatchObject({
      outcome: "skipped",
      skippedBySeq: 5,
    });
    const msg = before.find((e) => e.kind === "user" && e.seq === 5);
    expect(msg).toMatchObject({ pending: true });
    expect(before.at(-1)).toBe(msg);
    const after = buildEventTimeline(
      [
        ...base,
        ev(8, "model_call", {
          step: 1,
          provider: "p",
          model: "m",
          request: { absorbedUpToSeq: 5 },
        }),
      ],
      new Map(),
      "zh",
    ).entries;
    const at = (pred: (e: TimelineEntry) => boolean) => after.findIndex(pred);
    const m = at((e) => e.kind === "user" && e.seq === 5);
    expect(after[m]).not.toMatchObject({ pending: true });
    expect(m).toBeGreaterThan(at((e) => e.kind === "question"));
  });

  describe("composerWait: which hint the composer gives while the run waits", () => {
    const approval = (seq: number) =>
      ev(seq, "approval_requested", {
        step: 0,
        callId: "b",
        approvalId: "ap1",
        toolKey: "Bash",
        expiresAt: "x",
      });

    it("no run, or a run that is working: null", () => {
      expect(composerWait([user(1, "hi")], "a1")).toBeNull();
      expect(composerWait([user(1, "hi"), runStarted(2), ASK], "a1")).toBeNull();
    });

    it("a pending question of this run and the viewer started it: skip", () => {
      expect(composerWait([user(1, "hi"), runStarted(2), ASK, asked(4)], "a1")).toBe("skip");
    });

    it("someone else started the run, or the starter is unknown: hold", () => {
      expect(composerWait([user(1, "hi"), runStarted(2), ASK, asked(4)], "a2")).toBe("hold");
      expect(composerWait([user(1, "hi"), runStarted(2, null), ASK, asked(4)], "a1")).toBe("hold");
    });

    it("waiting on an approval only: hold; with a question too: skip", () => {
      const onlyApproval = [user(1, "hi"), runStarted(2), ASK, approval(4)];
      expect(composerWait(onlyApproval, "a1")).toBe("hold");
      expect(composerWait([...onlyApproval, asked(5)], "a1")).toBe("skip");
    });

    it("a question already settled leaves only the approval: hold", () => {
      const events = [user(1, "hi"), runStarted(2), ASK, approval(3), asked(4), user(5, "x")];
      expect(composerWait([...events, skipped(6, 5)], "a1")).toBe("hold");
    });

    it("a sub-agent's question surfaced in the root never promises a skip", () => {
      const events = [
        user(1, "hi"),
        runStarted(2),
        approval(3),
        ev(4, "subagent_waiting", {
          subagentId: "s1",
          childRunId: "cr1",
          kind: "input",
          questionId: "cq1",
          toolKey: "AskUserQuestion",
        }),
      ];
      expect(composerWait(events, "a1")).toBe("hold");
    });

    it("an ended run waits for nothing", () => {
      const events = [user(1, "hi"), runStarted(2), ASK, asked(4)];
      expect(
        composerWait(
          [...events, ev(5, "run_aborted", { byAccountId: "a1", reason: "user" })],
          "a1",
        ),
      ).toBeNull();
    });
  });
});

describe("network asks (network ask spec §6.5)", () => {
  const blocked = (seq: number, callId: string, hosts: unknown[]) =>
    ev(seq, "network_blocked", { step: 0, callId, hosts });

  it("org and address facts land under the group of the command; device and unknown hosts do not", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Bash", input: { command: "curl https://api.foo.com" } },
        { id: "b", name: "Bash", input: { command: "ls" } },
      ]),
      blocked(3, "a", [
        { host: "files.slack.com", port: 443, layer: "device" },
        { host: "api.foo.com", port: 443, layer: "org" },
        { host: "10.0.0.5", port: 80, layer: "address" },
        { host: "x.example", port: 443, layer: "unknown" },
      ]),
      result(4, "a", "Bash"),
      result(5, "b", "Bash"),
      calls(6, [], "Done."),
    ];
    const out = buildTimeline(events, [], INFO, "en");
    expect(kinds(out)).toEqual(["user", "tools", "network-facts", "prose"]);
    const facts = out[2];
    expect(facts?.kind === "network-facts" && facts).toMatchObject({
      callId: "a",
      hosts: [
        { host: "api.foo.com", layer: "org" },
        { host: "10.0.0.5", layer: "address" },
      ],
    });
  });

  it("only device-layer hosts: no facts entry", () => {
    const events = [
      user(1, "go"),
      calls(2, [{ id: "a", name: "Bash", input: { command: "curl x" } }]),
      blocked(3, "a", [{ host: "files.slack.com", port: 443, layer: "device" }]),
      result(4, "a", "Bash"),
    ];
    expect(kinds(buildTimeline(events, [], INFO, "en"))).toEqual(["user", "tools"]);
  });

  it("the approval carries the asked hosts; a skipped decision closes it", () => {
    const events = [
      user(1, "go"),
      calls(2, [{ id: "a", name: "Bash", input: { command: "curl https://files.slack.com" } }]),
      ev(3, "approval_requested", {
        step: 0,
        callId: "a",
        approvalId: "ap1",
        toolKey: "Bash",
        expiresAt: "x",
        network: { hosts: ["files.slack.com"] },
      }),
      ev(4, "approval_decided", {
        approvalId: "ap1",
        callId: "a",
        decision: "skipped",
        byAccountId: "a1",
      }),
    ];
    const out = buildTimeline(events, [], INFO, "en");
    const ap = out.find((e) => e.kind === "approval");
    expect(ap?.kind === "approval" && ap.item).toMatchObject({
      network: { hosts: ["files.slack.com"] },
      input: { command: "curl https://files.slack.com" },
      decided: { decision: "skipped" },
    });
  });
});

describe("private network asks (device model simplification §6.2)", () => {
  const ask = (network: unknown) => [
    user(1, "go"),
    calls(2, [{ id: "a", name: "Bash", input: { command: "psql -h db.corp" } }]),
    ev(3, "network_blocked", {
      step: 0,
      callId: "a",
      hosts: [{ host: "db.corp", port: 5432, layer: "private" }],
    }),
    ev(4, "approval_requested", {
      step: 0,
      callId: "a",
      approvalId: "ap1",
      toolKey: "Bash",
      expiresAt: "x",
      network,
    }),
  ];
  const item = (network: unknown) => {
    const ap = buildTimeline(ask(network), [], INFO, "en").find((e) => e.kind === "approval");
    return ap?.kind === "approval" ? ap.item : undefined;
  };

  it("the ask's own class marks it private", () => {
    expect(item({ hosts: ["db.corp:5432"], class: "private" })?.network).toEqual({
      hosts: ["db.corp:5432"],
      class: "private",
    });
  });

  it("a private network_blocked never makes a public ask private", () => {
    expect(item({ hosts: ["files.slack.com"] })?.network).toEqual({ hosts: ["files.slack.com"] });
  });
});

describe("command review asks and denials", () => {
  it("the ask carries its detail and its facts on the row, never the reason; the deny records it", () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const events = [
      user(1, "push it"),
      calls(2, [
        { id: "c", name: "Bash", input: { command: "git push origin main", description: "Push" } },
      ]),
      ev(3, "approval_requested", {
        step: 0,
        callId: "c",
        approvalId: "ap",
        toolKey: "Bash",
        expiresAt,
        command: {
          kind: "command",
          command: "git push origin main",
          rule: "ask.force-push",
          reason: "Pushes to a default branch; this needs approval.",
          mode: "auto",
        },
      }),
      ev(4, "approval_decided", {
        approvalId: "ap",
        callId: "c",
        decision: "denied",
        byAccountId: "a1",
        reason: "not today",
      }),
      result(5, "c", "Bash", {
        content:
          "The user declined to run this command: not today. Continue without it or ask the user.",
        isError: true,
        review: { decision: "deny", by: "person", rule: "ask.force-push", reason: "not today" },
      }),
    ];
    const out = buildTimeline(events, [], INFO, "en");
    const ap = out.find((e) => e.kind === "approval");
    expect(ap?.kind === "approval" && ap.item.command).toMatchObject({
      kind: "command",
      command: "git push origin main",
      rule: "ask.force-push",
      mode: "auto",
    });
    const tool = tools(out)[0]?.rows[0];
    // the row words the ask from its facts (the thread translates it); the kernel's English
    // reason never reaches it, the person's deny reason does
    expect(tool?.ask).toEqual({ key: "rule", rule: "ask.force-push" });
    expect(tool?.row.extra).toBe("not today");
    expect(tool?.review).toMatchObject({ decision: "deny", by: "person", rule: "ask.force-push" });
  });
});

describe("commandAskRowOf: a command ask's row from its facts", () => {
  const base = {
    command: "Write",
    rule: "ask.outside-write",
    reason: "English",
    mode: "sandbox",
  } as const;
  const scope = (writeDirectories: string[], hosts: string[] = []) => ({ writeDirectories, hosts });

  it.each([
    [
      { ...base, kind: "write", permissionScope: scope(["/s"]), directoryScope: "conversation" },
      { key: "writeConversation", path: "/s" },
    ],
    [
      { ...base, kind: "write", permissionScope: scope(["/s"]), directoryScope: "call" },
      { key: "write", path: "/s" },
    ],
    [
      { ...base, kind: "command", permissionScope: scope(["/s"], ["a.io"]) },
      { key: "writeAndHosts", path: "/s", hosts: "a.io" },
    ],
    [
      { ...base, kind: "command", permissionScope: scope([], ["a.io"]) },
      { key: "hosts", hosts: "a.io" },
    ],
    [
      { ...base, kind: "read", targetPath: "/r/x", permissionScope: scope([]) },
      { key: "read", path: "/r/x" },
    ],
    [{ ...base, kind: "command", escalation: { justification: "docker" } }, { key: "escalation" }],
    [
      { ...base, kind: "command" },
      { key: "rule", rule: "ask.outside-write" },
    ],
    [{ ...base, kind: "command", rule: null }, { key: "reviewModel" }],
  ] as const)("%o", (ask, row) => {
    expect(commandAskRowOf(ask as CommandAsk)).toEqual(row);
  });
});

describe("buildTimeline: the device-code card (auto mode spec §6, P-D13)", () => {
  it("puts the URL and the code right after the command's group", () => {
    const events = [
      user(1, "sign in to github"),
      calls(2, [
        {
          id: "g",
          name: "Bash",
          input: { command: "gh auth login --web", description: "Sign in to GitHub" },
        },
      ]),
      ev(3, "device_code", {
        step: 0,
        callId: "g",
        url: "https://github.com/login/device",
        code: "1A2B-C3D4",
      }),
      result(4, "g", "Bash", { content: "! First copy your one-time code: 1A2B-C3D4" }),
    ];
    const out = buildTimeline(events, [], INFO, "en");
    expect(kinds(out)).toEqual(["user", "tools", "device-code"]);
    const card = out.find((e) => e.kind === "device-code");
    expect(card).toMatchObject({
      callId: "g",
      url: "https://github.com/login/device",
      code: "1A2B-C3D4",
    });
    // it never becomes a tool row's status or text
    expect(tools(out)[0]?.rows[0]?.row.detail?.output).toBe(
      "! First copy your one-time code: 1A2B-C3D4",
    );
  });
});

describe("buildTimeline: the handoff card (platform web parity spec §6)", () => {
  const view = {
    kind: "handoff" as const,
    title: { zh: "连接「Docs」", en: "Connect Docs" },
    target: { type: "connect" as const, connectorId: "app1" },
  };
  const platformCall = (seq: number) =>
    calls(seq, [
      {
        id: "p",
        name: "Platform",
        input: { action: "call", operation: "connectors.connect", params: { connectorId: "app1" } },
      },
    ]);

  it.each(["zh", "en"] as const)(
    "puts the card in the viewer's language right after the call's group (%s)",
    (locale) => {
      const events = [
        user(1, "connect docs"),
        platformCall(2),
        result(3, "p", "Platform", { content: '{"next":"shown"}', view }),
      ];
      const out = buildTimeline(events, [], INFO, locale);
      expect(kinds(out)).toEqual(["user", "tools", "handoff"]);
      expect(out.find((e) => e.kind === "handoff")).toMatchObject({
        callId: "p",
        title: view.title[locale],
        target: view.target,
      });
    },
  );

  it("a failed result draws no card", () => {
    const events = [
      user(1, "connect docs"),
      platformCall(2),
      result(3, "p", "Platform", { content: "nope", isError: true, view }),
    ];
    expect(kinds(buildTimeline(events, [], INFO, "en"))).toEqual(["user", "tools"]);
  });
});

describe("image slots", () => {
  const GEN = "GenerateImage";
  const gen = (seq: number, id: string, input: Record<string, unknown>) =>
    calls(seq, [{ id, name: GEN, input: { prompt: "p", ...input } }]);
  const image = (seq: number, callId: string, id: string) =>
    ev(seq, "artifact_created", {
      artifactId: id,
      name: `${id}.png`,
      contentType: "image/png",
      size: 9,
      sourcePath: `/w/${id}.png`,
      callId,
    });
  const filesOf = (events: ConversationEvent[]) =>
    buildTimeline(events, [], new Map(), "en").filter(
      (e): e is Extract<TimelineEntry, { kind: "files" }> => e.kind === "files",
    );
  const shape = (events: ConversationEvent[]) =>
    filesOf(events)[0]?.images.map((s) =>
      s.kind === "image" ? `${s.file.callId} image ${s.file.id}` : `${s.callId} gen ${s.index}`,
    );
  const k = (callId: string) => `r1\u0000${callId}`;

  it("a pending GenerateImage call has no placeholder", () => {
    expect(filesOf([user(1, "go"), gen(2, "a", { n: 2 })])).toEqual([]);
  });

  it("a running call gives one slot per requested image", () => {
    const events = [
      user(1, "go"),
      gen(2, "a", { n: 3, aspect_ratio: "16:9" }),
      started(3, "a", GEN),
    ];
    const [files] = filesOf(events);
    expect(files?.others).toEqual([]);
    expect(files?.images).toEqual(
      [0, 1, 2].map((index) => ({
        kind: "generating",
        key: `${k("a")}:${index}`,
        callId: "a",
        ratio: "16:9",
        index,
        count: 3,
      })),
    );
  });

  it("a lone running call emits the entry", () => {
    const events = [gen(1, "a", {}), started(2, "a", GEN)];
    const out = buildTimeline(events, [], new Map(), "en");
    expect(kinds(out)).toEqual(["tools", "files"]);
    expect(out[1]?.key).toBe(`${out[0]?.key}:files`);
  });

  it("images replace their placeholders", () => {
    const running = [
      user(1, "go"),
      gen(2, "a", { n: 3, aspect_ratio: "16:9" }),
      started(3, "a", GEN),
    ];
    const before = filesOf(running)[0]?.key;
    const done = [...running, image(4, "a", "i1"), image(5, "a", "i2"), image(6, "a", "i3")];
    const [files] = filesOf(done);
    expect(files?.key).toBe(before);
    expect(files?.images).toEqual(
      ["i1", "i2", "i3"].map((id) => ({
        kind: "image",
        file: expect.objectContaining({ id }),
        ratio: "16:9",
      })),
    );
  });

  it("failed, hook-denied and aborted calls drop the placeholders", () => {
    const running = [user(1, "go"), gen(2, "a", { n: 2 }), started(3, "a", GEN)];
    expect(filesOf(running)).toHaveLength(1);
    const failed = [...running, result(4, "a", GEN, { isError: true, content: "boom" })];
    const denied = [
      user(1, "go"),
      gen(2, "a", { n: 2 }),
      ev(3, "hook_denied", {
        mount: "tool.preExecute",
        plugin: "compliance",
        reason: "no",
        cause: "deny",
        step: 0,
        callId: "a",
      }),
    ];
    const aborted = [...running, ev(4, "run_aborted", { byAccountId: "a1", reason: "user" })];
    expect(filesOf(failed)).toEqual([]);
    expect(filesOf(denied)).toEqual([]);
    expect(filesOf(aborted)).toEqual([]);
  });

  it("invalid n and ratio fall back", () => {
    for (const n of [2.5, "2", 0, 11, undefined]) {
      const events = [gen(1, "a", { n }), started(2, "a", GEN)];
      expect(filesOf(events)[0]?.images).toMatchObject([{ kind: "generating", count: 1 }]);
    }
    const odd = [gen(1, "a", { n: 1, aspect_ratio: "21:9" }), started(2, "a", GEN)];
    expect(filesOf(odd)[0]?.images).toMatchObject([{ kind: "generating", ratio: null }]);
  });

  it("out-of-order calls keep call order", () => {
    const running = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: GEN, input: { prompt: "p", n: 2 } },
        { id: "b", name: GEN, input: { prompt: "q", n: 1 } },
      ]),
      started(3, "a", GEN),
      started(4, "b", GEN),
      image(5, "b", "b1"),
    ];
    expect(shape(running)).toEqual(["a gen 0", "a gen 1", "b image b1"]);
    const done = [...running, image(6, "a", "a1"), image(7, "a", "a2")];
    expect(shape(done)).toEqual(["a image a1", "a image a2", "b image b1"]);
  });

  it("a Deliver in the same group", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: GEN, input: { prompt: "p", aspect_ratio: "1:1" } },
        { id: "d", name: "Deliver", input: { path: "/w/x.png" } },
        { id: "b", name: GEN, input: { prompt: "q", aspect_ratio: "9:16" } },
      ]),
      started(3, "a", GEN),
      started(4, "d", "Deliver"),
      started(5, "b", GEN),
      ev(6, "artifact_created", {
        artifactId: "csv",
        name: "x.csv",
        contentType: "text/csv",
        size: 9,
        sourcePath: "/w/x.csv",
        callId: "d",
      }),
      image(7, "d", "x"),
    ];
    const [files] = filesOf(events);
    expect(files?.images).toEqual([
      expect.objectContaining({ kind: "generating", callId: "a", ratio: "1:1" }),
      { kind: "image", file: expect.objectContaining({ id: "x" }), ratio: null },
      expect.objectContaining({ kind: "generating", callId: "b", ratio: "9:16" }),
    ]);
    expect(files?.others.map((f) => f.id)).toEqual(["csv"]);
  });

  it("a placeholder counts the requested images up to the configured maximum of 10", () => {
    const count = (n: number) => {
      const events = [user(1, "go"), gen(2, "a", { n }), started(3, "a", GEN)];
      return (filesOf(events)[0]?.images[0] as { count?: number } | undefined)?.count;
    };
    expect(count(10)).toBe(10);
    expect(count(5)).toBe(5);
    expect(count(11)).toBe(1);
  });

  it("images survive a later tool error", () => {
    const events = [
      gen(1, "a", { n: 2 }),
      started(2, "a", GEN),
      image(3, "a", "i1"),
      result(4, "a", GEN, { isError: true, content: "second failed" }),
    ];
    expect(shape(events)).toEqual(["a image i1"]);
  });

  it("a waiting call shows no placeholder", () => {
    const events = [
      gen(1, "a", { n: 2 }),
      started(2, "a", GEN),
      ev(3, "question_asked", {
        step: 0,
        callId: "a",
        questionId: "qs1",
        form: { fields: [] },
        expiresAt: "x",
      }),
    ];
    expect(filesOf(events)).toEqual([]);
  });

  it("a file of an unknown call stays a standalone entry", () => {
    const [files] = filesOf([user(1, "go"), image(2, "zz", "i1")]);
    expect(files?.images).toEqual([
      { kind: "image", file: expect.objectContaining({ id: "i1" }), ratio: null },
    ]);
    expect(files?.others).toEqual([]);
  });
});

describe("command rows: the display summary, the exit code and the time of a queued call", () => {
  it("a command's display summary is no extra; every logged call has a start time", () => {
    const events = [
      user(1, "go"),
      calls(2, [
        { id: "a", name: "Bash", input: { command: "pnpm test", description: "Run the tests" } },
        { id: "b", name: "Bash", input: { command: "pnpm lint", description: "Lint" } },
      ]),
      result(3, "a", "Bash", {
        view: { kind: "command", exitCode: 0, timedOut: false, description: "Run the tests" },
        display: {
          summary: { zh: "运行命令（退出码 0）：pnpm test", en: "Ran command (exit 0): pnpm test" },
        },
      }),
    ];
    const rows = tools(buildTimeline(events, [], INFO, "zh"))[0]?.rows.map((r) => r.row) ?? [];
    expect(rows[0]).not.toHaveProperty("extra");
    expect(rows[0]).toMatchObject({ exitCode: 0, detail: { command: "pnpm test" } });
    // the second call is still queued: it counts from when it was logged
    expect(rows[1]?.status).toBe("pending");
    expect(typeof rows[1]?.startedAt).toBe("number");
  });
});

describe("messageFiles", () => {
  it("reads a ref's file id under fileId and under the key logged before the file library", () => {
    const a = "00000000-0000-4000-8000-000000000001";
    const b = "00000000-0000-4000-8000-000000000002";
    const files = messageFiles([
      { type: "text", text: "see" },
      { type: "image", mediaType: "image/png", source: { kind: "ref", fileId: a }, name: "a.png" },
      {
        type: "file",
        mediaType: "application/zip",
        source: { kind: "ref", attachmentId: b } as never,
      },
    ]);
    expect(files.map((f) => [f.attachmentId, f.name])).toEqual([
      [a, "a.png"],
      [b, b],
    ]);
  });
});

describe("isIdleCompactRun", () => {
  const started = (runId: string, extra: Record<string, unknown>) =>
    ev(1, "run_started", { trigger: "compact", ...extra }, runId);
  it("is true only for a run whose run_started has compactOrigin idle", () => {
    const events = [started("r1", { compactOrigin: "idle" }), started("r2", {})];
    expect(isIdleCompactRun(events, "r1")).toBe(true);
    expect(isIdleCompactRun(events, "r2")).toBe(false);
    expect(isIdleCompactRun(events, "r3")).toBe(false);
    expect(isIdleCompactRun(events, undefined)).toBe(false);
  });
});

it("keeps site approval metadata for the fallback card and reads its script separately", () => {
  const site = {
    service: "browser.browser",
    action: "evaluate",
    origin: "https://app.example.test:8443",
  } as const;
  const events = [
    user(1, "Inspect the site"),
    calls(2, [{ id: "a", name: "browser_evaluate", input: { script: "document.title" } }]),
    ev(3, "approval_requested", {
      step: 0,
      callId: "a",
      approvalId: "ap1",
      toolKey: "browser_evaluate",
      expiresAt: "x",
      site,
    }),
  ];
  const approval = buildTimeline(events, [], INFO, "en").find((entry) => entry.kind === "approval");
  expect(approval?.item.site).toEqual(site);
  expect(approval?.item.input).toBeUndefined();
});

describe("Bash command output boundaries", () => {
  const notice = "Device 📦\nShared directory /work";
  const prefix = `${notice}\n\n`;
  const body = "😀\r\nDevice ready\n\n[exit code: 0]\n[stderr]\nerror";
  const start = prefix.length;
  const end = start + body.length;
  const content = `${prefix + body}\n[exit code: 0]`;
  const view = { kind: "command", timedOut: false, exitCode: 0, preview: { start, end } };

  function detail(
    extra: Record<string, unknown>,
    input = { command: "safe", run_in_background: false },
    info = INFO,
    name = "Bash",
  ) {
    return tools(
      buildTimeline(
        [
          calls(1, [{ id: "x", name, input }]),
          result(2, "x", name, { content, contentTypes: ["text"], view, ...extra }),
        ],
        [],
        info,
        "en",
      ),
    )[0]?.rows[0]?.row.detail;
  }

  it("keeps literal markers and stderr in the original UTF-16 range", () => {
    expect(detail({})).toMatchObject({ output: content, commandOutput: { notice, body } });
  });

  it("accepts a repeat call without a notice and a nonzero exit", () => {
    const output = `${body}\n[exit code: 17]`;
    const result = detail({
      content: output,
      view: { ...view, exitCode: 17, preview: { start: 0, end: body.length } },
    });
    expect(result?.commandOutput).toEqual({ body });
    expect(result?.output).toBe(output);
  });

  it.each([
    undefined,
    null,
    { start: -1, end },
    { start, end: Number.MAX_SAFE_INTEGER + 1 },
    { start: start + 0.1, end },
    { start, end: end + 0.1 },
    { start: String(start), end },
    { start, end: content.length + 1 },
    { start: end, end: start },
    { start: end, end },
    { start: start - 1, end },
    { start: start + 1, end },
    { start, end: start + 1 },
    { start, end: end - 1 },
  ])("ignores missing or malformed offsets %j", (preview) => {
    const result = detail({ view: { ...view, preview } });
    expect(result?.commandOutput).toBeUndefined();
    expect(result?.output).toBe(content);
  });

  it.each([
    { content: `${content}\nextra` },
    { content: content.replace("\n\n", "\n ") },
    { content: content.replace(body, " ".repeat(body.length)) },
    { content: content.replace(notice, " ".repeat(notice.length)) },
    { view: { ...view, exitCode: 1 } },
    { view: { ...view, exitCode: null } },
    { view: { ...view, exitCode: "0" } },
    { view: { ...view, timedOut: true } },
    { view: { ...view, timedOut: undefined } },
    { view: { ...view, kind: "other" } },
    { outputId: "archive" },
    { toolKey: "Other" },
    { isError: true },
    { review: { decision: "deny" } },
    { contentTypes: ["text", "image"] },
    { card: { plugin: "todo", view: "tasks-card" } },
    { media: [{ attachmentId: "image" }] },
    { loadedTools: ["Other"] },
  ])("retains the full result for unsupported framing or state %j", (extra) => {
    const result = detail(extra);
    expect(result?.commandOutput).toBeUndefined();
    expect(result?.output).toBe(extra.content ?? content);
  });

  it("requires a known foreground built-in Bash call", () => {
    const bash = INFO.get("Bash");
    if (!bash) throw new Error("Missing Bash fixture");
    const extension = new Map<string, ToolInfo>([
      ["Bash", { ...bash, source: { kind: "connector", id: "c", name: "Remote" } }],
    ]);
    const other = new Map([["Other", { ...bash, key: "Other" }]]);
    const background = { command: "safe", run_in_background: true };
    for (const result of [
      detail({}, background),
      detail({}, undefined, new Map()),
      detail({}, undefined, extension),
      detail({}, undefined, other, "Other"),
    ]) {
      expect(result?.output).toBe(content);
      expect(result?.commandOutput).toBeUndefined();
    }
  });
});

describe("command preview classification", () => {
  const mapped = (extra: Record<string, unknown>) =>
    tools(
      buildTimeline(
        [
          calls(1, [{ id: "x", name: "Bash", input: { command: "safe" } }]),
          result(2, "x", "Bash", { content: "raw\r\ntext", isError: false, ...extra }),
        ],
        [],
        INFO,
        "en",
      ),
    )[0]?.rows[0];
  it("preserves the full command result with or without display offsets", () => {
    const output = "raw\r\n😀";
    const content = `${output}\n[exit code: 0]`;
    const command = { kind: "command", timedOut: false, exitCode: 0 } as const;
    const views: ToolView[] = [command, { ...command, preview: { start: 0, end: output.length } }];
    for (const view of views) {
      const call = mapped({ contentTypes: ["text"], content, view });
      expect(call?.preview).toBe("command");
      expect(call?.row.detail?.output).toBe(content);
    }
  });

  it.each([
    { contentTypes: ["text"] },
    { contentTypes: ["text"], view: { kind: "command", timedOut: false, exitCode: 0 } },
  ])("allows complete original text %j", (extra) => {
    const call = mapped(extra);
    expect(call?.preview).toBe("command");
    expect(call?.row.detail?.output).toBe("raw\r\ntext");
  });
  it.each([
    { contentTypes: ["image"] },
    { contentTypes: ["text", "resource_link"] },
    { contentTypes: ["unknown"] },
    { view: { kind: "read", path: "file" } },
    { view: { kind: "reveal", reveal: "initial_password" } },
    { view: { kind: "handoff", title: { en: "Open" }, target: { kind: "link", href: "/" } } },
    { card: { plugin: "todo", view: "tasks-card" } },
    { loadedTools: ["another"] },
  ])("requires explicit access for %j", (extra) => {
    expect(mapped(extra)?.preview).toBe("manual");
  });
});
