import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { navigateBrowser } from "../src/lib/browser";
import { orgIconUrl } from "../src/lib/catalog";
import type { ConversationEvent } from "../src/lib/conversations";
import { bodyOf, json, stubApi } from "./support/api";
import {
  AGENTS,
  CONV,
  ev,
  FakeEventSource,
  LIMITS,
  MODELS,
  renderChatRoute,
  runStarted,
  userMsg,
} from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { preloadRoute } from "./support/query";

// The thread draws process blocks for stretches of a run (process blocks spec §1.3, §4, §7):
// the page renders from the query cache (`renderChatRoute`), the log is the stubbed events.

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({ useParams: () => ({ conversationId: "c1" }) }));
vi.mock("../src/lib/browser", () => ({ navigateBrowser: vi.fn() }));

const ORG = "/api/v1/orgs/o1";
const BASE = `${ORG}/conversations/c1`;

const BASH_INFO = {
  key: "Bash",
  title: null,
  kind: "command",
  icon: { kind: "name", name: "terminal" },
  sandbox: true,
  keyArgs: ["command"],
  tool: null,
  source: { kind: "builtin" },
};

const TODO_CARD = {
  plugin: "todo",
  id: "tasks-card",
  title: { zh: "待办", en: "Todos" },
  slot: "conversation.tool-result.card",
  kind: "view",
  icon: "list-checks",
};

function api(
  events: ConversationEvent[],
  extra: Record<string, () => Response | Promise<Response>> = {},
  tools: unknown[] = [BASH_INFO],
) {
  return stubApi({
    [`GET ${BASE}`]: () => json(200, CONV()),
    [`GET ${BASE}/events`]: () => json(200, { events }),
    [`GET ${BASE}/queue`]: () => json(200, { items: [], paused: false }),
    [`GET ${BASE}/files`]: () => json(200, { files: [], next: null }),
    [`GET ${BASE}/tools`]: () => json(200, { tools }),
    [`GET ${ORG}/agents`]: () => json(200, AGENTS),
    [`GET ${ORG}/models`]: () => json(200, MODELS),
    [`GET ${ORG}/ui/contributions`]: () => json(200, { items: [] }),
    [`GET ${ORG}/files/limits`]: () => json(200, LIMITS),
    ...extra,
  });
}

/** One model step: thinking, narration and tool calls (narration needs a call beside it). */
const step = (
  seq: number,
  s: number,
  content: unknown[],
  stopReason: "tool_use" | "end_turn" = "tool_use",
) => ev(seq, "assistant_message", { step: s, stopReason, content });
const bash = (id: string, command: string) => ({
  type: "tool_call",
  id,
  name: "Bash",
  input: { command },
});
const result = (seq: number, callId: string, extra: Record<string, unknown> = {}) =>
  ev(seq, "tool_result", {
    step: 0,
    callId,
    toolKey: "Bash",
    content: "ok",
    isError: false,
    ...extra,
  });
const todo = (seq: number, s: number, id: string, text: string) => [
  step(seq, s, [{ type: "tool_call", id, name: "plugin__todo__write", input: {} }]),
  ev(seq + 1, "tool_result", {
    step: s,
    callId: id,
    toolKey: "plugin__todo__write",
    content: "ok",
    isError: false,
    card: { plugin: "todo", view: "tasks-card", placement: "pinned", key: id, text },
  }),
];
const finished = (seq: number) =>
  ev(seq, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 });

const entries = () =>
  [...document.querySelectorAll<HTMLElement>("[data-entry]")].map((e) =>
    e.getAttribute("data-entry"),
  );
const processEntries = () =>
  [...document.querySelectorAll<HTMLElement>('[data-entry="process"]')] as HTMLElement[];
const theBlock = () => {
  const [b] = processEntries();
  if (b === undefined) throw new Error("no process block");
  return b;
};
const railSteps = (b: HTMLElement) => b.querySelectorAll('[data-part="rail-step"]');

beforeAll(() => preloadRoute("/chat/c1"));

beforeEach(() => {
  vi.mocked(navigateBrowser).mockReset();
  resetNavigation("/chat/c1");
  window.history.replaceState(null, "", "/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe("the thread draws process blocks", () => {
  it("finished run renders one collapsed block, files and the answer", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [
        { type: "thinking", text: "Plan the listing." },
        { type: "text", text: "Let me look at the folder." },
        bash("t1", "ls"),
      ]),
      result(4, "t1"),
      ev(5, "artifact_created", {
        artifactId: "f1",
        name: "out.csv",
        contentType: "text/csv",
        size: 9,
        sourcePath: "/w/out.csv",
        callId: "t1",
      }),
      step(6, 1, [{ type: "text", text: "All done." }], "end_turn"),
      finished(7),
    ]);
    await renderChatRoute();
    await screen.findByText("All done.");
    // block → files → answer → run row, one block for the whole run
    expect(entries()).toEqual(["user", "process", "files", "prose", "run"]);
    const block = theBlock();
    expect(block.getAttribute("data-state")).toBe("finished");
    const head = within(block).getByRole("button", { name: /Worked|Completed \d+ tool call/ });
    expect(head.getAttribute("aria-expanded")).toBe("false");
    // collapsed: the head counts the work, the rail is not drawn
    expect(head.textContent).toContain("Thought once");
    expect(head.textContent).toContain("1 tool");
    expect(block.querySelector('[data-part="process-rail"]')).toBeNull();
    expect(screen.queryByText("Let me look at the folder.")).toBeNull();
    expect(screen.getByRole("button", { name: /out\.csv/ })).toBeTruthy();
    // opening it shows every step: the thinking, the narration, the call
    await userEvent.setup().click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(railSteps(block)).toHaveLength(3);
    expect(within(block).getByText("Let me look at the folder.")).toBeTruthy();
    expect(within(block).getByText("Bash")).toBeTruthy();
  });

  it("running block shows the first four steps and the fold row", async () => {
    const events: ConversationEvent[] = [userMsg(1, "go"), runStarted(2)];
    for (let i = 0; i < 6; i++) {
      events.push(step(3 + 2 * i, i, [bash(`t${i}`, `echo ${i}`)]));
      if (i < 5) events.push(result(4 + 2 * i, `t${i}`));
    }
    api(events);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    expect(block.getAttribute("data-state")).toBe("running");
    expect(railSteps(block)).toHaveLength(4);
    expect(block.querySelector('[data-part="process-summary"]')?.textContent).toContain("echo 5");
    expect(within(block).queryByText("echo 5", { selector: '[data-part="key-arg"]' })).toBeNull();
    expect(within(block).getByText("echo 0", { selector: '[data-part="key-arg"]' })).toBeTruthy();
    const fold = within(block).getByRole("button", { name: "2 more steps" });
    await userEvent.setup().click(fold);
    expect(railSteps(block)).toHaveLength(6);
    expect(within(block).getByText("echo 5", { selector: '[data-part="key-arg"]' })).toBeTruthy();
  });

  it("retains the focused step and the first four steps when a fifth arrives", async () => {
    const events = [userMsg(1, "go"), runStarted(2)];
    for (let i = 0; i < 4; i++)
      events.push(step(3 + i * 2, i, [bash(`t${i}`, `echo ${i}`)]), result(4 + i * 2, `t${i}`));
    api(events);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    const first = within(block).getByRole("button", { name: /Bash.*echo 0/ });
    const user = userEvent.setup();
    expect(railSteps(block)).toHaveLength(4);
    expect(block.querySelector('[data-part="process-fold"]')).toBeNull();
    act(() => first.focus());
    await user.keyboard("{Enter}");
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("event", step(11, 4, [bash("t4", "echo 4")])));
    await within(block).findByRole("button", { name: "1 more step" });
    expect(within(block).queryByText("echo 4", { selector: '[data-part="key-arg"]' })).toBeNull();
    expect(document.activeElement).toBe(first);
    await user.tab();
    expect(first.isConnected).toBe(true);
    expect(railSteps(block)).toHaveLength(4);
    const fold = within(block).getByRole("button", { name: "1 more step" });
    act(() => fold.focus());
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(fold.textContent).toBe("Hide 1 extra step");
    act(() => {
      es.emit("event", result(12, "t4"));
      es.emit("event", step(13, 5, [bash("t5", "echo 5")]));
    });
    await within(block).findByRole("button", { name: "Hide 2 extra steps" });
    expect(document.activeElement).toBe(fold);
    expect(railSteps(block)).toHaveLength(6);
    expect(
      within(block)
        .getByRole("button", { name: /Bash.*echo 0/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    await user.keyboard(" ");
    expect(document.activeElement).toBe(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(railSteps(block)).toHaveLength(4);
  });

  it.each(["fold", "output"])(
    "defers completion until Tab leaves the focused %s rail",
    async (target) => {
      const events = [userMsg(1, "go"), runStarted(2)];
      for (let i = 0; i < 5; i++) {
        events.push(
          step(3 + i * 2, i, [bash(`t${i}`, `echo ${i}`)]),
          result(4 + i * 2, `t${i}`, { content: i === 3 ? "1\n2\n3\n4\n5\n6\n7\n8\n9" : "ok" }),
        );
      }
      api(events);
      await renderChatRoute();
      const user = userEvent.setup();
      const control = await screen.findByRole("button", {
        name: target === "fold" ? "1 more step" : "Show 3 hidden lines",
      });
      act(() => control.focus());
      await user.keyboard(" ");
      const es = FakeEventSource.instances[0] as FakeEventSource;
      act(() => es.emit("event", finished(13)));
      const head = await screen.findByRole("button", { name: /Worked|Completed \d+ tool call/ });
      expect(document.activeElement === control).toBe(true);
      expect(head.getAttribute("aria-expanded")).toBe("true");
      const fold = within(theBlock()).getByRole("button", { name: /earlier step/ });
      if (target === "output") act(() => fold.focus());
      expect(control.isConnected).toBe(true);
      await user.tab({ shift: true });
      expect(document.activeElement === head).toBe(true);
      expect(head.getAttribute("aria-expanded")).toBe("false");
      expect(control.isConnected).toBe(false);
    },
  );

  it.each(["running", "waiting"])("exposes a folded error while %s", async (state) => {
    const events = [userMsg(1, "go"), runStarted(2)];
    for (let i = 0; i < 6; i++) {
      events.push(step(3 + i * 2, i, [bash(`t${i}`, `echo ${i}`)]));
      if (i < 5)
        events.push(
          result(4 + i * 2, `t${i}`, {
            isError: i === 4,
            content: i === 4 ? "late failure" : "ok",
          }),
        );
    }
    if (state === "waiting")
      events.push(
        ev(14, "approval_requested", {
          step: 5,
          callId: "t5",
          approvalId: "ap1",
          toolKey: "Bash",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      );
    api(events, {
      [`GET ${ORG}/approvals/ap1`]: () => json(404, { error: { code: "not_found" } }),
    });
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    expect(block.getAttribute("data-state")).toBe(state);
    expect(railSteps(block)).toHaveLength(4);
    expect(block.textContent).not.toContain("late failure");
    const head = block.querySelector('[data-part="process-head"]') as HTMLElement;
    expect(within(head).getByRole("img", { name: "1 call returned an error" })).toBeTruthy();
    expect(head.querySelector('[data-part="tool-errors"]')?.textContent).toBe("1");
    await userEvent.click(within(block).getByRole("button", { name: "2 more steps" }));
    expect(block.textContent).toContain("late failure");
  });

  it("pending actions link to the handoff target", async () => {
    api(
      [
        userMsg(1, "set up the channel"),
        runStarted(2),
        step(3, 0, [{ type: "tool_call", id: "p1", name: "Platform", input: { action: "x" } }]),
        ev(4, "tool_result", {
          step: 0,
          callId: "p1",
          toolKey: "Platform",
          content: "ok",
          isError: false,
          view: {
            kind: "handoff",
            title: { zh: "设置发布渠道", en: "Set up the channel" },
            target: { type: "link", url: "/settings/channels" },
          },
        }),
        step(5, 1, [{ type: "text", text: "One thing for you." }], "end_turn"),
        finished(6),
      ],
      {},
      [],
    );
    await renderChatRoute();
    await screen.findByText("One thing for you.");
    expect(entries()).toEqual(["user", "process", "pending", "prose", "run"]);
    const pending = document.querySelector('[data-entry="pending"]') as HTMLElement;
    expect(within(pending).getByText("Set up the channel")).toBeTruthy();
    const link = within(pending).getByRole("link", { name: en.chat.handoff.open });
    expect(link.getAttribute("href")).toBe("/settings/channels");
  });

  it("connect target starts the connect flow", async () => {
    const AUTH_URL = "https://auth.example.com/authorize?state=s1";
    const calls = api(
      [
        userMsg(1, "connect my docs"),
        runStarted(2),
        step(3, 0, [{ type: "tool_call", id: "p1", name: "Platform", input: { action: "x" } }]),
        ev(4, "tool_result", {
          step: 0,
          callId: "p1",
          toolKey: "Platform",
          content: "ok",
          isError: false,
          view: {
            kind: "handoff",
            title: { zh: "连接文档", en: "Connect Docs" },
            target: { type: "connect", connectorId: "app1" },
          },
        }),
        step(5, 1, [{ type: "text", text: "Connect it when you can." }], "end_turn"),
        finished(6),
      ],
      {
        [`GET ${ORG}/connectors/app1`]: () =>
          json(200, { connector: { id: "app1", name: "Docs", auth: { type: "oauth_code" } } }),
        [`POST ${ORG}/connectors/app1/connect`]: () => json(200, { authorizationUrl: AUTH_URL }),
      },
      [],
    );
    await renderChatRoute();
    const pending = await vi.waitFor(() => {
      const el = document.querySelector('[data-entry="pending"]');
      if (el === null) throw new Error("no pending entry");
      return el as HTMLElement;
    });
    expect(within(pending).getByText("Connect Docs")).toBeTruthy();
    // a connection starts here, not on another page
    expect(within(pending).queryByRole("link")).toBeNull();
    await userEvent
      .setup()
      .click(within(pending).getByRole("button", { name: en.chat.handoff.connect }));
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith(AUTH_URL));
    // the authorization comes back to this conversation
    const post = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/connectors/app1/connect"),
    );
    expect(bodyOf(post)).toEqual({ returnTo: "/chat/c1" });
  });

  it("parallel calls of one step are one rail step", async () => {
    api([
      userMsg(1, "look around"),
      runStarted(2),
      // one model step calls two tools at once, the next step one more
      step(3, 0, [bash("a", "ls src"), bash("b", "ls docs")]),
      result(4, "a"),
      result(5, "b"),
      step(6, 1, [bash("c", "cat notes.md")]),
      result(7, "c"),
    ]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    // two rail steps: the burst as one tool group, then the single call
    const steps = railSteps(block);
    expect(steps).toHaveLength(2);
    const [burst, single] = [...steps] as HTMLElement[];
    expect(burst?.querySelector('[data-single="true"]')).toBeNull();
    expect(single?.querySelector('[data-single="true"]')).not.toBeNull();
    expect(
      within(single as HTMLElement).getByText("cat notes.md", {
        selector: '[data-part="key-arg"]',
      }),
    ).toBeTruthy();
    // the head still counts every call
    expect(block.getAttribute("data-tool-keys")).toBe("Bash Bash Bash");
  });

  it("pinned todo card renders under the head while running", async () => {
    api(
      [
        userMsg(1, "plan it"),
        runStarted(2),
        step(3, 0, [{ type: "tool_call", id: "td", name: "plugin__todo__write", input: {} }]),
        ev(4, "tool_result", {
          step: 0,
          callId: "td",
          toolKey: "plugin__todo__write",
          content: "ok",
          isError: false,
          card: { plugin: "todo", view: "tasks-card", placement: "pinned" },
        }),
        step(5, 1, [bash("t1", "make")]),
      ],
      {
        [`GET ${ORG}/ui/contributions`]: () => json(200, { items: [TODO_CARD] }),
        [`GET ${ORG}/ui/views/todo/tasks-card`]: () =>
          json(200, {
            view: {
              badge: "1/2",
              blocks: [
                {
                  type: "checklist",
                  items: [
                    { text: "Read the spec", status: "completed" },
                    { text: "Write the code", status: "pending" },
                  ],
                },
              ],
            },
          }),
      },
    );
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    expect(block.getAttribute("data-state")).toBe("running");
    const pinned = block.querySelector('[data-part="process-pinned"]') as HTMLElement;
    expect(pinned).not.toBeNull();
    expect(pinned.querySelector('[data-extension-card="todo/tasks-card"]')).not.toBeNull();
    expect(await within(pinned).findByText("Write the code")).toBeTruthy();
    // the pinned card stands under the head, above the rail
    const rail = block.querySelector('[data-part="process-rail"]') as HTMLElement;
    expect(pinned.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // and nowhere else in the thread
    expect(document.querySelectorAll('[data-extension-card="todo/tasks-card"]')).toHaveLength(1);
  });

  it("a running head times the run from run_started, not from its first row (#927)", async () => {
    const at = (e: ConversationEvent, s: number) => ({
      ...e,
      createdAt: new Date(Date.UTC(2026, 9, 26, 6, 0, 0) + s * 1000).toISOString(),
    });
    api(
      [
        at(userMsg(1, "go"), 0),
        at(runStarted(2), 1),
        // the first model call thinks for 29 s before its first row
        at(step(3, 0, [bash("t1", "rm -rf build")]), 30),
        // the approval stops the run's clock: 39 s of work, whenever the page is read
        at(
          ev(4, "approval_requested", {
            step: 0,
            callId: "t1",
            approvalId: "ap1",
            toolKey: "Bash",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
          40,
        ),
      ],
      {
        [`GET ${ORG}/approvals/ap1`]: () => json(404, { error: { code: "not_found" } }),
      },
    );
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    expect(block.getAttribute("data-state")).toBe("waiting");
    expect(block.querySelector('[data-part="process-time"]')?.textContent).toBe("39s");
  });

  it("a finished head shows the pinned badge its tool recorded, without reading the view (#928)", async () => {
    const view = vi.fn(() => json(200, { view: { badge: "9/9", blocks: [] } }));
    api(
      [
        userMsg(1, "plan it"),
        runStarted(2),
        step(3, 0, [{ type: "tool_call", id: "td", name: "plugin__todo__write", input: {} }]),
        ev(4, "tool_result", {
          step: 0,
          callId: "td",
          toolKey: "plugin__todo__write",
          content: "ok",
          isError: false,
          card: { plugin: "todo", view: "tasks-card", placement: "pinned", badge: "3/5" },
        }),
        step(5, 1, [{ type: "text", text: "Planned." }], "end_turn"),
        finished(6),
      ],
      {
        [`GET ${ORG}/ui/contributions`]: () => json(200, { items: [TODO_CARD] }),
        [`GET ${ORG}/ui/views/todo/tasks-card`]: view,
      },
    );
    await renderChatRoute();
    await screen.findByText("Planned.");
    const head = within(theBlock()).getByRole("button", { name: /Worked|Completed \d+ tool call/ });
    await vi.waitFor(() => expect(head.textContent).toContain("Todos 3/5"));
    expect(view).not.toHaveBeenCalled();
  });

  it("chips use the catalog icon of an extension tool", async () => {
    api(
      [
        userMsg(1, "remember this"),
        runStarted(2),
        step(3, 0, [
          { type: "tool_call", id: "m1", name: "plugin__memory__save", input: { text: "x" } },
        ]),
        ev(4, "tool_result", {
          step: 0,
          callId: "m1",
          toolKey: "plugin__memory__save",
          content: "ok",
          isError: false,
        }),
        step(5, 1, [{ type: "text", text: "Saved." }], "end_turn"),
        finished(6),
      ],
      {},
      [
        {
          key: "plugin__memory__save",
          title: "Save a memory",
          kind: "tool",
          icon: { kind: "catalog", itemId: "memory" },
          sandbox: false,
          keyArgs: ["text"],
          tool: "save",
          source: { kind: "extension", name: "memory", displayName: { zh: "记忆", en: "Memory" } },
        },
      ],
    );
    await renderChatRoute();
    await screen.findByText("Saved.");
    const chips = theBlock().querySelectorAll('[data-part="process-chip"]');
    expect(chips).toHaveLength(1);
    const chip = chips[0] as HTMLElement;
    expect(chip.getAttribute("aria-label")).toBe("Memory");
    expect(chip.querySelector("img")?.getAttribute("src")).toBe(orgIconUrl("o1", "memory"));
  });

  it("copying the answer copies no process text", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [{ type: "text", text: "Checking the files first." }, bash("t1", "ls")]),
      result(4, "t1"),
      step(5, 1, [{ type: "text", text: "Two files." }], "end_turn"),
      finished(6),
    ]);
    await renderChatRoute();
    await screen.findByText("Two files.");
    await userEvent
      .setup()
      .click(within(theBlock()).getByRole("button", { name: /Worked|Completed \d+ tool call/ }));
    expect(within(theBlock()).getByText("Checking the files first.")).toBeTruthy();
    // the answer is the only assistant message part; the narration is not inside it
    const answers = document.querySelectorAll('[data-cap-part="message.assistant"]');
    expect(answers).toHaveLength(1);
    expect((answers[0] as HTMLElement).textContent).toBe("Two files.");
    const prose = document.querySelector('[data-entry="prose"]') as HTMLElement;
    expect(prose.textContent).not.toContain("Checking the files first.");
    expect(prose.contains(theBlock())).toBe(false);
  });

  it("a streamed call is a rail step of the open block; the logged call takes it over in place", async () => {
    // streaming tool input spec D8 inside a process block: the streaming row stands where the
    // logged call lands (same block, same rail step), and logging it remounts nothing
    api([userMsg(1, "go"), runStarted(2), step(3, 0, [bash("t1", "ls")]), result(4, "t1")]);
    await renderChatRoute();
    await vi.waitFor(theBlock);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const flush = () =>
      act(() => {
        for (const f of frames.splice(0)) f(0);
      });
    act(() => {
      es.emit("delta", {
        runId: "r1",
        step: 1,
        delta: "text",
        text: "Next, the notes.",
        offset: 0,
      });
    });
    flush();
    // the step's text streams as prose below the block until its call starts
    expect(entries()).toEqual(["user", "process", "prose"]);
    act(() => {
      es.emit("delta", { runId: "r1", step: 1, delta: "tool_start", callId: "t2", name: "Bash" });
      es.emit("delta", {
        runId: "r1",
        step: 1,
        delta: "tool_input",
        callId: "t2",
        text: '{"command":"cat no',
        offset: 0,
      });
    });
    flush();
    // the call started: the text is narration in the block, the call a streaming rail step
    expect(entries()).toEqual(["user", "process"]);
    const block = theBlock();
    expect(block.getAttribute("data-tool-status")).toBe("done streaming");
    const streamingStep = block.querySelector('[data-tool-step-status="streaming"]');
    expect(streamingStep).not.toBeNull();
    const railStep = streamingStep?.closest('[data-part="rail-step"]') as HTMLElement;
    // the key argument (the open detail repeats the input parsed so far)
    expect(railStep.querySelector('[data-part="key-arg"]')?.textContent).toBe("cat no");
    expect(within(block).getByText("Next, the notes.")).toBeTruthy();

    act(() =>
      es.emit(
        "event",
        step(5, 1, [{ type: "text", text: "Next, the notes." }, bash("t2", "cat notes.md")]),
      ),
    );
    // the same block and the same rail step, now the logged call
    expect(entries()).toEqual(["user", "process"]);
    expect(theBlock()).toBe(block);
    expect(block.querySelector('[data-tool-step-status="streaming"]')).toBeNull();
    expect(railStep.querySelector('[data-part="key-arg"]')?.textContent).toBe("cat notes.md");
    expect(railStep.isConnected).toBe(true);
    expect(railSteps(block)[railSteps(block).length - 1]).toBe(railStep);
    expect(
      railStep.querySelector("[data-tool-step-status]")?.getAttribute("data-tool-step-status"),
    ).toBe("pending");
  });

  // design spec §6.16.9 "Opens by itself" (maintainer decision 2026-11-27)
  async function streamCall(toggle: boolean) {
    api([userMsg(1, "go"), runStarted(2), step(3, 0, [bash("t1", "ls")]), result(4, "t1")]);
    await renderChatRoute();
    await vi.waitFor(theBlock);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    act(() => {
      es.emit("delta", { runId: "r1", step: 1, delta: "tool_start", callId: "t2", name: "Bash" });
      es.emit("delta", {
        runId: "r1",
        step: 1,
        delta: "tool_input",
        callId: "t2",
        text: '{"command":"cat no',
        offset: 0,
      });
    });
    act(() => {
      for (const f of frames.splice(0)) f(0);
    });
    const railStep = theBlock().querySelector('[data-tool-step-status="streaming"]') as HTMLElement;
    const line = railStep.querySelector('[data-part="tool-line"]') as HTMLElement;
    // Only a display-ready command can open automatically, never a streaming input map.
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(railStep.querySelector('[data-part="kv"]')).toBeNull();
    if (toggle) {
      const user = userEvent.setup();
      await user.click(line);
      expect(railStep.querySelector('[data-part="kv"]')?.hasAttribute("data-live")).toBe(true);
      await user.click(line);
    }
    act(() => es.emit("event", step(5, 1, [bash("t2", "cat notes.md")])));
    // The logged command can preview unless explicitly closed.
    expect(railStep.querySelector('[data-part="tool-line"]')).toBe(line);
    expect(line.getAttribute("aria-expanded")).toBe(String(!toggle));
    act(() => es.emit("event", result(6, "t2")));
    return { railStep, line };
  }

  it("a recent logged command remains visible when the call ends", async () => {
    const { railStep, line } = await streamCall(false);
    expect(railStep.getAttribute("data-tool-step-status")).toBe("done");
    expect(line.getAttribute("aria-expanded")).toBe("true");
  });

  it("a streaming call the person toggled keeps the person's choice once it ends", async () => {
    const { line } = await streamCall(true);
    expect(line.getAttribute("aria-expanded")).toBe("false");
  });

  it("only the final block announces the end of a split run", async () => {
    const card = { plugin: "todo", view: "tasks-card" };
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [bash("a", "ls")]),
      result(4, "a", { card }),
      step(5, 1, [bash("b", "pwd")]),
      result(6, "b", { card }),
      step(7, 2, [bash("c", "date")]),
    ]);
    await renderChatRoute();
    await vi.waitFor(() => expect(processEntries()).toHaveLength(3));
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("event", result(8, "c")));
    act(() => es.emit("event", step(9, 3, [{ type: "text", text: "Done." }], "end_turn")));
    act(() => es.emit("event", finished(10)));
    const messages = processEntries().map((entry) => {
      const head = entry.querySelector<HTMLElement>('[data-part="process-head"]');
      if (!head) throw new Error("missing head");
      expect(head.getAttribute("aria-live")).toBe("off");
      expect(within(head).getByRole("button", { name: /Completed 1 tool call/ })).toBeTruthy();
      const region = entry.querySelector('[data-part="process-completion"]');
      if (!region) return undefined;
      expect(region.getAttribute("aria-live")).toBe("polite");
      expect(region.getAttribute("aria-atomic")).toBe("true");
      expect(region.getAttribute("role")).toBeNull();
      return region.textContent;
    });
    expect(messages).toEqual([
      undefined,
      undefined,
      expect.stringContaining("Completed 1 tool call"),
    ]);
  });

  it("the head announces step changes, not rows", async () => {
    api([userMsg(1, "go"), runStarted(2), step(3, 0, [bash("t1", "ls")])]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    // the rail is not announced: only the head is a live region
    expect(block.getAttribute("aria-live")).toBe("off");
    const head = block.querySelector('[data-part="process-head"]') as HTMLElement;
    expect(head.getAttribute("aria-live")).toBe("polite");
    const label = () =>
      (head.querySelector('[data-part="process-summary"]') as HTMLElement).textContent;
    expect(label()).toBe("Running · Bash ls");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const es = FakeEventSource.instances[0] as FakeEventSource;
    // its result: the model plans the next step, so the head names none (the planning row
    // stands at the rail's end)
    act(() => es.emit("event", result(4, "t1")));
    expect(label()).toBe("Running");
    expect(block.querySelector('[data-part="rail-planning"]')).not.toBeNull();
    // a new step changes it: the first change at once, later ones at most every few seconds
    act(() => es.emit("event", step(5, 1, [bash("t2", "cat notes.md")])));
    expect(label()).toBe("Running · Bash cat notes.md");
    act(() => es.emit("event", result(6, "t2")));
    act(() => es.emit("event", step(7, 2, [bash("t3", "pwd")])));
    expect(label()).toBe("Running · Bash cat notes.md");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(label()).toBe("Running · Bash pwd");
  });

  it("the head follows a streaming call's label within a moment, as its row does (B3)", async () => {
    api([userMsg(1, "go"), runStarted(2), step(3, 0, [bash("t1", "ls")]), result(4, "t1")], {}, [
      {
        ...BASH_INFO,
        inputView: { kind: "command", command: "command", description: "description" },
      },
    ]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const flush = () =>
      act(() => {
        for (const f of frames.splice(0)) f(0);
      });
    const label = () =>
      (block.querySelector('[data-part="process-summary"]') as HTMLElement).textContent;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const input = (text: string, offset: number) =>
      act(() => {
        es.emit("delta", { runId: "r1", step: 1, delta: "tool_input", callId: "t2", text, offset });
      });
    act(() => {
      es.emit("delta", { runId: "r1", step: 1, delta: "tool_start", callId: "t2", name: "Bash" });
    });
    const a = '{"command":"cat no';
    input(a, 0);
    flush();
    expect(label()).toBe("Running · Bash cat no");
    const b = 'tes.md","description":"Read the notes"}';
    input(b, a.length);
    flush();
    // not held for the announce interval: the description shows as the row's does
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(label()).toBe("Running · Read the notes");
    // the live region keeps the announce interval: the visible label is hidden from it
    const announced = () =>
      (block.querySelector('[data-part="process-announce"]') as HTMLElement).textContent;
    expect(block.querySelector('[data-part="process-summary"]')?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(announced()).toBe("Running · Bash cat no");
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(announced()).toBe("Running · Read the notes");
  });

  it("a run that ends without an answer shows its last narration as the answer", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [{ type: "text", text: "Cleaned up the folder." }, bash("t1", "rm tmp")]),
      result(4, "t1"),
      step(5, 1, [], "end_turn"),
      finished(6),
    ]);
    await renderChatRoute();
    await vi.waitFor(theBlock);
    await vi.waitFor(() => expect(entries()).toEqual(["user", "process", "prose", "run"]));
    const prose = document.querySelector('[data-entry="prose"]') as HTMLElement;
    expect(within(prose).getByText("Cleaned up the folder.")).toBeTruthy();
    expect(prose.contains(theBlock())).toBe(false);
  });

  it("a connection request remains actionable when the run ends", async () => {
    api(
      [
        userMsg(1, "read my docs"),
        runStarted(2),
        step(3, 0, [{ type: "tool_call", id: "c9", name: "mcp__docs__read", input: {} }]),
        ev(4, "connection_required", { callId: "c9", appId: "app1", appName: "Docs" }),
        ev(5, "tool_result", {
          step: 0,
          callId: "c9",
          toolKey: "mcp__docs__read",
          content: "not connected",
          isError: true,
        }),
      ],
      {
        [`GET ${ORG}/connectors/app1`]: () =>
          json(200, {
            connector: {
              status: "active",
              auth: { type: "oauth_code", ownership: "personal" },
              credential: { ownership: "personal", status: "missing" },
            },
          }),
      },
    );
    await renderChatRoute();
    const button = () =>
      within(document.querySelector('[data-role="connect"]') as HTMLElement).getByRole("button", {
        name: "Connect",
      });
    const before = await vi.waitFor(button);
    // the answer arrives; the run has not ended: the same button stays, outside the block
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() =>
      es.emit("event", step(6, 1, [{ type: "text", text: "Please connect Docs." }], "end_turn")),
    );
    await screen.findByText("Please connect Docs.");
    expect(button()).toBe(before);
    expect(theBlock().contains(before)).toBe(false);
    expect(entries()).toEqual(["user", "process", "connect", "prose"]);
    act(() => es.emit("event", finished(7)));
    await vi.waitFor(() =>
      expect(entries()).toEqual(["user", "process", "connect", "prose", "run"]),
    );
    expect(button()).toBe(before);
    expect(theBlock().contains(before)).toBe(false);
  });

  it("prepares a retry for review without sending or overwriting the draft", async () => {
    const requests = api(
      [
        userMsg(1, "find my profile"),
        runStarted(2),
        step(3, 0, [{ type: "tool_call", id: "read", name: "mcp__docs__read", input: {} }]),
        ev(4, "connection_required", { callId: "read", appId: "app1", appName: "Docs" }),
        result(5, "read", { toolKey: "mcp__docs__read", content: "not connected", isError: true }),
        finished(6),
      ],
      {
        [`GET ${ORG}/connectors/app1`]: () =>
          json(200, {
            connector: {
              status: "active",
              auth: { type: "oauth_code", ownership: "personal" },
              credential: { ownership: "personal", status: "connected" },
            },
          }),
      },
    );
    await renderChatRoute();
    const retry = await screen.findByRole("button", { name: "Prepare retry" });
    const user = userEvent.setup();
    await user.click(retry);
    const input = screen.getByLabelText(en.chat.inputLabel, { selector: "[contenteditable]" });
    expect(input.textContent).toContain("Please retry my previous request");
    await user.paste(" with care");
    const edited = input.textContent;
    expect(edited).toContain("with care");
    await user.click(retry);
    expect(input.textContent).toBe(edited);
    await user.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(await screen.findByText(en.chat.composerMenu.connectDraftWarning)).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(input.textContent).toBe(edited);
    expect(requests.some((r) => r.url.endsWith("/app1/connect"))).toBe(false);
    expect(requests.filter((r) => r.method === "POST" && r.url.endsWith("/messages"))).toHaveLength(
      0,
    );
  });

  it("the rail is sectioned by todo item; a done item's section starts closed", async () => {
    api([
      userMsg(1, "plan it"),
      runStarted(2),
      ...todo(3, 0, "td1", "- [ ] **Reading the spec** (in progress)\n- [ ] Write the code"),
      step(5, 1, [bash("t1", "cat spec.md")]),
      result(6, "t1"),
      ...todo(7, 2, "td2", "- [x] Read the spec\n- [ ] **Writing the code** (in progress)"),
      step(9, 3, [bash("t2", "make")]),
      result(10, "t2"),
      step(11, 4, [bash("t3", "test")]),
      result(12, "t3"),
      step(13, 5, [{ type: "text", text: "Done." }], "end_turn"),
      finished(14),
    ]);
    await renderChatRoute();
    await screen.findByText("Done.");
    const block = theBlock();
    const user = userEvent.setup();
    await user.click(within(block).getByRole("button", { name: /Worked|Completed \d+ tool call/ }));
    const fold = within(block).getByRole("button", { name: "1 earlier step" });
    const sections = [...block.querySelectorAll<HTMLElement>('[data-part="rail-section"]')];
    expect(sections.map((x) => x.textContent)).toEqual([
      expect.stringContaining("Read the spec"),
      expect.stringContaining("Writing the code"),
    ]);
    // Read the spec is done: its section is closed, its steps hidden; the open item's steps show
    const [read, write] = sections.map((x) => within(x).getByRole("button"));
    expect(read?.getAttribute("aria-expanded")).toBe("false");
    expect(read?.textContent).toContain("2 steps");
    expect(write?.getAttribute("aria-expanded")).toBe("true");
    expect(within(block).queryByText("cat spec.md")).toBeNull();
    expect(within(block).getByText("make", { selector: '[data-part="key-arg"]' })).toBeTruthy();
    // The first section starts the rule while the initial list write is folded.
    const rows = [...block.querySelectorAll<HTMLElement>("[data-edge]")];
    expect(rows.map((r) => r.getAttribute("data-edge"))).toEqual(["first", "mid", "mid", "last"]);
    if (read === undefined) throw new Error("no section");
    await user.click(read);
    await user.click(fold);
    expect(railSteps(block)).toHaveLength(5);
    await user.click(fold);
    expect(railSteps(block)).toHaveLength(4);
    expect(read.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(block).getByText("cat spec.md", { selector: '[data-part="key-arg"]' }),
    ).toBeTruthy();
  });

  it("a long rail mounts only the rows near the viewport", async () => {
    const events: ConversationEvent[] = [userMsg(1, "go"), runStarted(2)];
    const n = 400;
    for (let i = 0; i < n; i++) {
      events.push(step(3 + 2 * i, i, [bash(`t${i}`, `echo ${i}`)]));
      events.push(result(4 + 2 * i, `t${i}`));
    }
    events.push(step(3 + 2 * n, n, [{ type: "text", text: "All done." }], "end_turn"));
    events.push(finished(4 + 2 * n));
    api(events);
    await renderChatRoute();
    await screen.findByText("All done.");
    const block = theBlock();
    await userEvent
      .setup()
      .click(within(block).getByRole("button", { name: /Worked|Completed \d+ tool call/ }));
    expect(railSteps(block)).toHaveLength(4);
    await userEvent.click(within(block).getByRole("button", { name: "396 earlier steps" }));
    const mounted = railSteps(block).length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(n);
    const list = block.querySelector('[data-part="rail-list"]') as HTMLElement;
    expect(list.getAttribute("data-virtual")).toBe("true");
    // the first row starts the rule; the rows not mounted are one spacer after them
    expect(railSteps(block)[0]?.getAttribute("data-edge")).toBe("first");
    const spacers = list.querySelectorAll('[data-part="rail-spacer"]');
    expect(spacers).toHaveLength(1);
    expect(list.lastElementChild?.getAttribute("data-part")).toBe("rail-spacer");
    expect(within(block).getByText("echo 0")).toBeTruthy();
    expect(within(block).queryByText(`echo ${n - 1}`)).toBeNull();
  });

  it("keeps a background sign-in code after TaskOutput and the run finish until its task ends", async () => {
    const task = (taskId: string, seq: number) =>
      ev(seq, "background_task_finished", {
        taskId,
        description: "Sign in",
        status: "completed",
        exitCode: 0,
      });
    api([
      userMsg(1, "log in"),
      runStarted(2),
      step(3, 0, [
        { type: "tool_call", id: "read", name: "TaskOutput", input: { task_id: "login" } },
      ]),
      ev(4, "device_code", {
        callId: "read",
        url: "https://github.com/login/device",
        code: "AB12-CD34",
      }),
      result(5, "read", { toolKey: "TaskOutput" }),
      finished(6),
      task("other", 7),
    ]);
    await renderChatRoute();
    expect(entries()).toContain("device-code");
    expect(screen.getByText("AB12-CD34")).toBeTruthy();
    const es = FakeEventSource.instances.at(-1);
    if (!es) throw new Error("no stream");
    act(() => es.emit("event", task("login", 8)));
    await vi.waitFor(() => expect(entries()).not.toContain("device-code"));
    expect(screen.queryByText("AB12-CD34")).toBeNull();
    await userEvent.setup().click(within(theBlock()).getByRole("button", { expanded: false }));
    expect(theBlock().querySelector('[data-role="device-code"]')?.getAttribute("data-state")).toBe(
      "ended",
    );
  });

  it("a device code stands outside while its call runs and folds into the rail once used", async () => {
    const head = [
      userMsg(1, "log in"),
      runStarted(2),
      step(3, 0, [bash("g", "gh auth login --web")]),
      ev(4, "device_code", { callId: "g", url: "https://github.com/login/device", code: "AB-12" }),
    ];
    api(head);
    await renderChatRoute();
    await vi.waitFor(() => expect(entries()).toEqual(["user", "process", "device-code"]));
    expect(screen.getByText("AB-12")).toBeTruthy();
    const es = FakeEventSource.instances.at(-1);
    if (es === undefined) throw new Error("no stream");
    act(() => es.emit("event", result(5, "g")));
    await vi.waitFor(() => expect(entries()).toEqual(["user", "process"]));
    const block = theBlock();
    const row = block.querySelector('[data-role="device-code"]') as HTMLElement;
    expect(row.getAttribute("data-state")).toBe("used");
    expect(row.textContent).toContain(en.chat.deviceCode.used);
    // the spent code is not shown again
    expect(screen.queryByText("AB-12")).toBeNull();
  });
});

// The live state (maintainer decision 2026-11-27, design spec §6.16.8a): spinners only in the head
// and on each of several concurrent rows; rail icons are always the step's kind.
describe("the live process block", () => {
  const described = (id: string, command: string, description: string) => ({
    type: "tool_call",
    id,
    name: "Bash",
    input: { command, description },
  });
  const started = (seq: number, callId: string) =>
    ev(seq, "tool_call_started", { step: 0, callId, toolKey: "Bash", specHash: "h" });

  it("a parallel command group: the head and each running row spin, the rail shows the terminal", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [
        described("t1", "pnpm why xlsx", "Check deps"),
        described("t2", "pnpm test", "Run tests"),
      ]),
      started(4, "t1"),
    ]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    const spinners = block.querySelectorAll('[data-part="spinner"]');
    expect(spinners).toHaveLength(3);
    expect(block.querySelectorAll('[data-part="process-head"] [data-part="spinner"]')).toHaveLength(
      1,
    );
    expect(block.querySelectorAll('[data-part="tool-row"] [data-part="spinner"]')).toHaveLength(2);
    expect(block.querySelector('[data-part="rail-gutter"] [data-part="spinner"]')).toBeNull();
    expect(block.querySelector('[data-part="rail-gutter"] [data-icon="terminal"]')).not.toBeNull();
    expect(block.textContent).toContain("Running 2 commands · 0 done");
    // both rows show their time, the queued one too
    const ends = [...block.querySelectorAll('[data-part="tool-row"] .cb-tool-end')];
    expect(ends).toHaveLength(2);
    // the head names the first command by its description, and how many more run beside it
    const summary = block.querySelector('[data-part="process-summary"]') as HTMLElement;
    expect(summary.textContent).toBe("Running · Check deps and 1 more command");
    expect(summary.textContent).not.toContain("pnpm");
  });

  it("a single running command: the head reads its description, the line has no spinner", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [described("t1", "pnpm test --filter x", "Run the tests")]),
      started(4, "t1"),
    ]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    expect((block.querySelector('[data-part="process-summary"]') as HTMLElement).textContent).toBe(
      "Running · Run the tests",
    );
    expect(block.querySelectorAll('[data-part="spinner"]')).toHaveLength(1);
  });

  it("a delivery stands between the worked and running heads", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [{ type: "thinking", text: "Plan the review." }, bash("t1", "ls")]),
      result(4, "t1"),
      ev(5, "subagent_delivery", {
        subagentId: "reviewer",
        childRunId: "child",
        description: "Review changes",
        kind: "report",
        text: "Review complete.",
      }),
      step(6, 1, [described("t2", "pwd", "Check the folder"), described("t3", "ls", "List files")]),
    ]);
    await renderChatRoute();
    await vi.waitFor(() => expect(entries()).toEqual(["user", "process", "delivery", "process"]));

    const [worked, running] = processEntries();
    if (worked === undefined || running === undefined) throw new Error("missing process blocks");
    const head = within(worked).getByRole("button", { name: /Worked|Completed \d+ tool call/ });
    expect(head.textContent).toContain("Thought once");
    expect(head.textContent).toContain("1 tool");
    expect(worked.querySelector('[data-part="process-time"]')).toBeNull();
    expect(worked.querySelector('[data-part="spinner"]')).toBeNull();
    expect(
      running.querySelector('[data-part="process-head"] [data-part="spinner"]'),
    ).not.toBeNull();
    expect(running.querySelector('[data-part="process-time"]')).not.toBeNull();

    const es = FakeEventSource.instances.at(-1);
    if (es === undefined) throw new Error("no stream");
    act(() => {
      es.emit("event", result(7, "t2"));
      es.emit("event", result(8, "t3"));
      es.emit("event", finished(9));
    });
    const finalHead = await within(running).findByRole("button", {
      name: /Worked|Completed \d+ tool call/,
    });
    expect(finalHead.textContent).toContain("Completed 2 tool calls");
    expect(finalHead.textContent).not.toContain("Thought");
  });

  it("live thinking: one spinner (the head), the lightbulb, then the collapsed thought", async () => {
    api([userMsg(1, "go"), runStarted(2)]);
    await renderChatRoute();
    // the block stands before the first step: thinking takes the planning row's place in it
    const planned = await vi.waitFor(theBlock);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    act(() => {
      es.emit("delta", {
        runId: "r1",
        step: 0,
        delta: "thinking",
        text: "**Status**: read `a.md` first.",
        offset: 0,
      });
    });
    act(() => {
      for (const f of frames.splice(0)) f(0);
    });
    const block = theBlock();
    expect(block).toBe(planned);
    expect(block.querySelector('[data-part="rail-planning"]')).toBeNull();
    expect(block.querySelectorAll('[data-part="spinner"]')).toHaveLength(1);
    expect(block.querySelector('[data-part="process-head"] [data-part="spinner"]')).not.toBeNull();
    const gutter = block.querySelector('[data-part="rail-gutter"]') as HTMLElement;
    expect(gutter.querySelector('[data-icon="lightbulb"]')).not.toBeNull();
    const tail = await vi.waitFor(() => {
      const t = block.querySelector('[data-part="thinking-tail"]');
      if (t === null) throw new Error("no tail");
      return t as HTMLElement;
    });
    expect(tail.querySelector("strong")?.textContent).toBe("Status");
    expect(tail.textContent).not.toContain("**");
    act(() =>
      es.emit(
        "event",
        step(3, 0, [
          { type: "thinking", text: "**Status**: read `a.md` first." },
          bash("t1", "ls"),
        ]),
      ),
    );
    await vi.waitFor(() => {
      if (block.querySelector('[data-part="thinking-tail"]') !== null)
        throw new Error("still live");
    });
    const line = within(block).getByRole("button", { name: /Thought/ });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(line);
    const body = block.querySelector('[data-part="thinking-body"]') as HTMLElement;
    expect(body.querySelector("code")?.textContent).toBe("a.md");
  });

  it("a finished command shows its exit code on the row only when it is not zero", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [described("t1", "true", "Pass"), described("t2", "false", "Fail")]),
      result(4, "t1", {
        view: { kind: "command", exitCode: 0, timedOut: false, description: "Pass" },
        display: {
          summary: { zh: "运行命令（退出码 0）：true", en: "Ran command (exit 0): true" },
        },
      }),
      result(5, "t2", {
        callId: "t2",
        view: { kind: "command", exitCode: 3, timedOut: false, description: "Fail" },
        display: {
          summary: { zh: "运行命令（退出码 3）：false", en: "Ran command (exit 3): false" },
        },
      }),
      finished(6),
    ]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    await userEvent.click(within(block).getAllByRole("button")[0] as HTMLElement);
    await userEvent.click(within(block).getByRole("button", { name: /Ran 2 commands/ }));
    const rows = [...block.querySelectorAll<HTMLElement>('[data-part="tool-row"]')];
    expect(
      rows.map((r) => r.querySelector('[data-part="exit-code"]')?.textContent ?? null),
    ).toEqual([null, " · exit 3"]);
    expect(block.textContent).not.toContain("Ran command (exit");
  });

  it("narration renders its Markdown: inline code and bold, no raw marks", async () => {
    api([
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [{ type: "text", text: "core `29e091ba1` is **released**" }, bash("t1", "ls")]),
      result(4, "t1"),
      finished(5),
    ]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    await userEvent.click(within(block).getAllByRole("button")[0] as HTMLElement);
    const say = block.querySelector('[data-part="rail-text"]') as HTMLElement;
    expect(say.querySelector("code")?.textContent).toBe("29e091ba1");
    expect(say.querySelector("strong")?.textContent).toBe("released");
    expect(say.textContent).not.toMatch(/[`*]/);
  });

  it("before the first step the block stands with the planning row as its last row", async () => {
    api([userMsg(1, "go"), runStarted(2)]);
    await renderChatRoute();
    const block = await vi.waitFor(theBlock);
    const list = block.querySelector('[data-part="rail-list"]') as HTMLElement;
    expect(list.lastElementChild?.getAttribute("data-part")).toBe("rail-planning");
    expect(list.lastElementChild?.getAttribute("data-edge")).toBe("only");
    expect(document.querySelector('[data-part="working-line"]')).toBeNull();
    expect((block.querySelector('[data-part="process-summary"]') as HTMLElement).textContent).toBe(
      "Running",
    );
  });
});

// A directory crossing (a write outside the project) asks with the kernel's English review reason,
// model-facing text: the row words the ask from its facts in the page language instead.
describe("the row of a directory crossing (device model simplification, phase 1 acceptance)", () => {
  const KERNEL =
    "Writes outside the workspace need approval. Approve the exact proposed directory and host access for this call. File-only grants are not supported: directory approval covers its descendants; otherwise choose an in-project path.";
  const write = {
    type: "tool_call",
    id: "w1",
    name: "Write",
    input: { file_path: "/Users/grant/scratch/notes.md", content: "x" },
  };
  const asked = (directoryScope: "conversation" | "call") =>
    ev(4, "approval_requested", {
      step: 0,
      callId: "w1",
      approvalId: "ap1",
      toolKey: "Write",
      expiresAt: "2099-01-01T00:00:00.000Z",
      command: {
        kind: "write",
        command: "Write",
        path: "/Users/grant/scratch/notes.md",
        targetPath: "/Users/grant/scratch/notes.md",
        permissionScope: { writeDirectories: ["/Users/grant/scratch"], hosts: [] },
        directoryScope,
        profile: "request-approval",
        rule: "ask.outside-write",
        reason: KERNEL,
        mode: "sandbox",
      },
    });
  const WRITE_INFO = { ...BASH_INFO, key: "Write", kind: "write", keyArgs: ["file_path"] };

  it.each([
    ["en", "conversation", "Asks to write in /Users/grant/scratch for this conversation"],
    ["en", "call", "Asks to write in /Users/grant/scratch for this call"],
    ["zh", "conversation", "请求在本次会话中写入 /Users/grant/scratch"],
    ["zh", "call", "请求在这次调用中写入 /Users/grant/scratch"],
  ] as const)(
    "%s, directoryScope %s: the facts, never the kernel's English",
    async (locale, scope, row) => {
      api(
        [userMsg(1, "write it"), runStarted(2), step(3, 0, [write]), asked(scope)],
        { [`GET ${ORG}/approvals/ap1`]: () => json(404, { error: { code: "not_found" } }) },
        [WRITE_INFO],
      );
      await renderChatRoute({ locale });
      await vi.waitFor(() => expect(document.body.textContent).toContain(row));
      expect(document.body.textContent).not.toContain("Approve the exact proposed");
      expect(document.body.textContent).not.toContain("Writes outside the workspace");
    },
  );
});

it("previews only recent standalone commands and remembers a keyboard close", async () => {
  api([
    userMsg(1, "go"),
    runStarted(2),
    step(3, 0, [bash("old", "old")]),
    result(4, "old", { content: "old-result" }),
    step(5, 1, [bash("a", "one"), bash("b", "two")]),
    result(6, "a", { content: "parallel-result" }),
    result(7, "b"),
    step(8, 2, [bash("c", "three")]),
    result(9, "c"),
    step(10, 3, [bash("d", "four")]),
    result(11, "d"),
    step(12, 4, [bash("e", "five")]),
    result(13, "e", { content: "latest-result" }),
    finished(14),
  ]);
  await renderChatRoute();
  const user = userEvent.setup();
  const head = await screen.findByRole("button", { name: /Worked|Completed \d+ tool call/ });
  await user.click(head);
  await screen.findByText("latest-result");
  expect(railSteps(theBlock())).toHaveLength(4);
  await user.click(screen.getByRole("button", { name: "1 earlier step" }));
  expect(railSteps(theBlock())).toHaveLength(5);
  expect(theBlock().textContent).not.toMatch(/old-result|parallel-result/);
  screen.getByRole("button", { name: /Bash.*five/ }).focus();
  await user.keyboard("{Enter}");
  await user.click(head);
  await user.click(head);
  expect(screen.queryByText("latest-result")).toBeNull();
});

it.each([0, 404, 200])("keeps short archives closed with size response %s", async (status) => {
  api(
    [
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [bash("a", "list")]),
      result(4, "a", { outputId: "archive", content: "示例\narchive-trailer" }),
    ],
    {
      [`GET ${BASE}/outputs/archive`]: () =>
        status === 0
          ? new Promise<Response>(() => {})
          : json(status, { output: { totalChars: 2 } }),
    },
  );
  await renderChatRoute();
  const line = await screen.findByRole("button", { name: /Bash.*list/ });
  expect(line.getAttribute("aria-expanded")).toBe("false");
  expect(theBlock().textContent).not.toContain("archive-trailer");
  await userEvent.setup().click(line);
  expect(await screen.findByRole("button", { name: /View full text/i })).toBeTruthy();
});

it("copies the complete original text while the middle is folded", async () => {
  const content = "一\r\n2\r\n3\r\nsecret-middle\r\n5\n6\n7\n8\n9\n";
  api([
    userMsg(1, "go"),
    runStarted(2),
    step(3, 0, [bash("a", "list")]),
    ev(4, "tool_call_started", { step: 0, callId: "a", toolKey: "Bash", specHash: "h" }),
    result(5, "a", { content }),
  ]);
  await renderChatRoute();
  const user = userEvent.setup();
  const copy = await screen.findByRole("button", { name: "Copy output" });
  expect(theBlock().textContent).not.toContain("secret-middle");
  await user.click(copy);
  expect(await navigator.clipboard.readText()).toBe(content);
  const gap = screen.getByRole("button", { name: "Show 3 hidden lines" });
  gap.focus();
  await user.keyboard(" ");
  expect(document.activeElement).toBe(gap);
  expect(theBlock().textContent).toContain("secret-middle");
});

it.each(["command", "output", "untouched"])(
  "retains only an explicit %s expansion when the fifth step arrives",
  async (target) => {
    const events = [userMsg(1, "go"), runStarted(2)];
    const text = "1\n2\n3\nretained\n5\n6\n7\n8\n9";
    for (let i = 0; i < 4; i++) {
      events.push(
        step(3 + 2 * i, i, [bash(`t${i}`, i === 0 ? text : "echo")]),
        result(4 + 2 * i, `t${i}`, { content: i === 0 ? text : "ok" }),
      );
    }
    api(events);
    await renderChatRoute();
    const user = userEvent.setup();
    const control = await screen.findByRole("button", {
      name: target === "command" ? "Show full command" : "Show 3 hidden lines",
    });
    if (target !== "untouched") await user.click(control);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("event", step(11, 4, [bash("t4", "echo 4")])));
    await screen.findByRole("button", { name: "1 more step" });
    if (target === "untouched") {
      expect(control.isConnected).toBe(false);
    } else {
      expect(document.activeElement === control).toBe(true);
      expect(theBlock().textContent).toContain("retained");
    }
  },
);

it.each([true, false])(
  "keeps expanded Read output across group toggles (parallel %s)",
  async (parallel) => {
    const read = { type: "tool_call", id: "a", name: "Read", input: { path: "notes" } };
    api(
      [
        userMsg(1, "go"),
        runStarted(2),
        step(3, 0, parallel ? [read, bash("b", "echo")] : [read]),
        result(4, "a", { toolKey: "Read", content: "1\n2\n3\nretained\n5\n6\n7\n8\n9" }),
        ...(parallel ? [result(5, "b")] : []),
      ],
      {},
      [BASH_INFO, { ...BASH_INFO, key: "Read", kind: "read", keyArgs: ["path"] }],
    );
    await renderChatRoute();
    const user = userEvent.setup();
    const block = await vi.waitFor(theBlock);
    const group = within(railSteps(block)[0] as HTMLElement).getByRole("button");
    await user.click(group);
    if (parallel) await user.click(within(block).getByRole("button", { name: /Read.*notes/ }));
    await user.click(within(block).getByRole("button", { name: "Show 3 hidden lines" }));
    expect(block.textContent).toContain("retained");
    await user.click(group);
    expect(block.textContent).not.toContain("retained");
    await user.click(group);
    expect(block.textContent).toContain("retained");
  },
);

it("keeps manual Bash and Read expansions when a 121-step rail remounts", async () => {
  const events: ConversationEvent[] = [userMsg(1, "go"), runStarted(2)];
  for (let i = 0; i < 121; i++) {
    if (i === 1) {
      events.push(
        step(5, 1, [{ type: "tool_call", id: "read", name: "Read", input: { path: "notes" } }]),
        result(6, "read", { toolKey: "Read", content: "1\n2\n3\nrestored-read\n5\n6\n7\n8\n9" }),
      );
      continue;
    }
    events.push(
      step(3 + i * 2, i, [bash(`cmd-${i}`, `command-${i}`)]),
      result(4 + i * 2, `cmd-${i}`, {
        content: i === 0 ? "1\n2\n3\nrestored-middle\n5\n6\n7\n8\n9" : "ok",
      }),
    );
  }
  events.push(finished(245));
  api(events, {}, [BASH_INFO, { ...BASH_INFO, key: "Read", kind: "read", keyArgs: ["path"] }]);
  await renderChatRoute();
  const user = userEvent.setup();
  const block = await vi.waitFor(theBlock);
  const head = within(block).getByRole("button", { name: /Worked|Completed \d+ tool call/ });
  await user.click(head);
  const fold = within(block).getByRole("button", { name: "117 earlier steps" });
  await user.click(fold);
  expect(block.querySelector('[data-part="rail-list"]')?.getAttribute("data-virtual")).toBe("true");
  // Resolve names within each rendered row so every query avoids scanning the entire virtual window.
  const bashRow = within(railSteps(block)[0] as HTMLElement);
  const readRow = within(railSteps(block)[1] as HTMLElement);
  const first = bashRow.getByRole("button", { name: /Bash.*command-0$/ });
  expect(first.getAttribute("aria-expanded")).toBe("false");
  await user.click(first);
  await user.click(bashRow.getByRole("button", { name: "Show 3 hidden lines" }));
  await user.click(readRow.getByRole("button", { name: /Read.*notes/ }));
  await user.click(readRow.getByRole("button", { name: "Show 3 hidden lines" }));
  act(() => fold.focus());
  const list = block.querySelector('[data-part="rail-list"]') as HTMLElement;
  const rect = vi
    .spyOn(list, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, -3200, 400, 4000));
  fireEvent.scroll(window);
  await vi.waitFor(() => expect(first.isConnected).toBe(false));
  expect(block.textContent).not.toContain("restored-middle");
  expect(block.textContent).not.toContain("restored-read");
  const lastCommand = () => {
    const rows = railSteps(block);
    return within(rows[rows.length - 1] as HTMLElement).getByRole("button", {
      name: /Bash.*command-120$/,
    });
  };
  const last = lastCommand();
  expect(last.getAttribute("aria-expanded")).toBe("true");
  await user.click(last);
  act(() => fold.focus());
  rect.mockRestore();
  fireEvent.scroll(window);
  await vi.waitFor(() => expect(block.textContent).toContain("restored-middle"));
  expect(block.textContent).toContain("restored-read");
  await user.click(fold);
  expect(railSteps(block)).toHaveLength(4);
  expect(lastCommand().getAttribute("aria-expanded")).toBe("false");
  await user.click(fold);
  expect(block.textContent).toContain("restored-middle");
  await user.click(head);
  expect(first.isConnected).toBe(false);
  await user.click(head);
  expect(block.textContent).toContain("restored-middle");
});

const commandInfo = {
  ...BASH_INFO,
  inputView: { kind: "command", command: "command", description: "description" },
};
function streamFirst(input: string, name = "Bash") {
  const es = FakeEventSource.instances[0] as FakeEventSource;
  act(() => {
    es.emit("delta", { runId: "r1", step: 0, delta: "tool_start", callId: "x", name });
    es.emit("delta", {
      runId: "r1",
      step: 0,
      delta: "tool_input",
      callId: "x",
      text: input,
      offset: 0,
    });
  });
  return es;
}

async function streamSibling(es: FakeEventSource, input: Record<string, string> | string) {
  act(() => {
    es.emit("delta", { runId: "r1", step: 0, delta: "tool_start", callId: "y", name: "Bash" });
    es.emit("delta", {
      runId: "r1",
      step: 0,
      delta: "tool_input",
      callId: "y",
      text: typeof input === "string" ? input : JSON.stringify(input),
      offset: 0,
    });
  });
  return vi.waitFor(() => {
    const rows = theBlock().querySelectorAll<HTMLButtonElement>('button[data-part="tool-row"]');
    const first = rows[0];
    const second = rows[1];
    if (!first || !second) throw new Error("waiting for both tool rows");
    return { first, second };
  });
}

it.each(["closed", "open", "untouched"])(
  "keeps the streaming command choice when a sibling arrives (%s)",
  async (choice) => {
    api([userMsg(1, "go"), runStarted(2)], {}, [commandInfo]);
    await renderChatRoute();
    const es = streamFirst('{"command":"first"}');
    const user = userEvent.setup();
    const line = await screen.findByRole("button", { name: /Bash.*first/, expanded: true });
    act(() => line.focus());
    if (choice !== "untouched") await user.keyboard(" ");
    if (choice === "open") await user.keyboard(" ");
    const { first, second } = await streamSibling(es, { command: "second" });
    expect(document.activeElement === first).toBe(true);
    expect(first.getAttribute("aria-expanded")).toBe(String(choice !== "closed"));
    expect(second.getAttribute("aria-expanded")).toBe("true");
    act(() => es.emit("event", step(3, 0, [bash("x", "first"), bash("y", "second")])));
    act(() => es.emit("event", result(4, "x", { content: "first-result" })));
    expect(first.getAttribute("aria-expanded")).toBe(String(choice === "open"));
    expect(theBlock().textContent?.includes("first-result")).toBe(choice === "open");
    act(() => es.emit("event", result(5, "y")));
    act(() => es.emit("event", finished(6)));
    expect(document.activeElement === first).toBe(true);
    expect(second.getAttribute("aria-expanded")).toBe("false");
    expect(first.getAttribute("aria-expanded")).toBe(String(choice === "open"));
    await user.tab({ shift: true });
    const group = within(theBlock()).getByRole("button", { name: /Ran 2 commands/ });
    expect(document.activeElement === group).toBe(true);
    expect(group.getAttribute("aria-expanded")).toBe("false");
    await user.keyboard("{Enter}");
    expect(
      within(theBlock())
        .getByRole("button", { name: /Bash.*first/ })
        .getAttribute("aria-expanded"),
    ).toBe(String(choice === "open"));
  },
);

it("transfers command disclosure focus and its explicit height to the continuing child", async () => {
  api([userMsg(1, "go"), runStarted(2)], {}, [commandInfo]);
  await renderChatRoute();
  const text = '{"command":"one\\ntwo\\nthree\\nfour';
  const es = streamFirst(text);
  const command = await vi.waitFor(() => {
    const el = theBlock().querySelector<HTMLElement>('[data-part="tool-command"]');
    if (!el) throw new Error("waiting for command");
    return el;
  });
  Object.defineProperties(command, { scrollHeight: { value: 600 }, clientHeight: { value: 200 } });
  act(() =>
    es.emit("delta", {
      runId: "r1",
      step: 0,
      delta: "tool_input",
      callId: "x",
      text: '"}',
      offset: text.length,
    }),
  );
  const expand = await screen.findByRole("button", { name: "Show full command" });
  await userEvent.click(expand);
  expect(document.activeElement === expand).toBe(true);
  const { first } = await streamSibling(es, { command: "other" });
  expect(document.activeElement === first).toBe(true);
  expect(
    theBlock().querySelector('[data-part="tool-command"]')?.hasAttribute("data-expanded"),
  ).toBe(true);
});

it.each([true, false])(
  "keeps raw parallel inputs manual through late metadata (explicitly closed %s)",
  async (closed) => {
    let resolve!: (response: Response) => void;
    const response = new Promise<Response>((done) => {
      resolve = done;
    });
    api([userMsg(1, "go"), runStarted(2)], { [`GET ${BASE}/tools`]: () => response });
    await renderChatRoute();
    const es = streamFirst('{"command":"safe"}');
    const line = await screen.findByRole("button", { name: /Bash/, expanded: false });
    act(() => line.focus());
    if (closed) {
      const user = userEvent.setup();
      await user.keyboard(" ");
      expect(line.getAttribute("aria-expanded")).toBe("true");
      await user.keyboard(" ");
    }
    const { first, second } = await streamSibling(es, {
      command: "other",
      extra: "hidden-sentinel",
    });
    const check = () => {
      expect(theBlock().textContent).not.toContain("hidden-sentinel");
      expect(screen.queryByRole("button", { name: /hidden-sentinel/ })).toBeNull();
      expect(second.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement === first).toBe(true);
    };
    check();
    expect(first.getAttribute("aria-expanded")).toBe("false");
    resolve(json(200, { tools: [commandInfo] }));
    await screen.findByText("safe", { selector: '[data-part="key-arg"]' });
    check();
    expect(first.getAttribute("aria-expanded")).toBe(String(!closed));
    const detail = theBlock().querySelector('[data-part="tool-command"]');
    if (closed) expect(detail).toBeNull();
    else expect(detail?.textContent).toContain("safe");
  },
);

it.each([true, false])(
  "keeps the first call choice across late metadata and settlement (closed %s)",
  async (closed) => {
    let resolve!: (response: Response) => void;
    const response = new Promise<Response>((done) => {
      resolve = done;
    });
    api([userMsg(1, "go"), runStarted(2)], {
      [`GET ${BASE}/tools`]: () => response,
      [`GET ${BASE}/outputs/archive`]: () => json(200, { output: { totalChars: 2 } }),
    });
    await renderChatRoute();
    const es = streamFirst('{"extra":"sentinel","command":"safe');
    const line = await screen.findByRole("button", { name: /Bash/ });
    const user = userEvent.setup();
    const check = () => {
      expect(theBlock().textContent).not.toContain("sentinel");
      expect(theBlock().querySelector('[data-part="process-head"]')?.textContent).not.toContain(
        "sentinel",
      );
      expect(screen.queryByRole("button", { name: /sentinel/ })).toBeNull();
    };
    check();
    expect(line.getAttribute("aria-expanded")).toBe("false");
    await user.click(line);
    expect(theBlock().textContent).toContain("sentinel");
    if (closed) await user.click(line);
    resolve(json(200, { tools: [commandInfo] }));
    await screen.findByText("safe", { selector: '[data-part="key-arg"]' });
    check();
    expect(line.getAttribute("aria-expanded")).toBe(String(!closed));
    act(() => es.emit("event", step(3, 0, [bash("x", "safe")])));
    act(() =>
      es.emit(
        "event",
        ev(4, "tool_call_started", { step: 0, callId: "x", toolKey: "Bash", specHash: "h" }),
      ),
    );
    act(() =>
      es.emit(
        "event",
        result(
          5,
          "x",
          closed ? { content: "plain" } : { outputId: "archive", content: "partial-result" },
        ),
      ),
    );
    expect(line.isConnected).toBe(true);
    expect(line.getAttribute("aria-expanded")).toBe(String(!closed));
    if (!closed) {
      expect(theBlock().textContent).toContain("partial-result");
      expect(screen.getByRole("button", { name: "Copy partial output" })).toBeTruthy();
    }
  },
);

it("never promotes a command's unrelated string to the row or running head", async () => {
  api([
    userMsg(1, "go"),
    runStarted(2),
    step(3, 0, [{ ...bash("x", ""), input: { other: "sentinel" } }]),
  ]);
  await renderChatRoute();
  const line = await screen.findByRole("button", { name: /Bash/ });
  expect(theBlock().textContent).not.toContain("sentinel");
  expect(screen.queryByRole("button", { name: /sentinel/ })).toBeNull();
  fireEvent.click(line);
  expect(theBlock().textContent).toContain("sentinel");
});

it("keeps a separate result card outside the preview and preserves explicit access", async () => {
  api(
    [
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [bash("x", "list")]),
      result(4, "x", {
        content: "sentinel",
        contentTypes: ["text"],
        card: { plugin: "todo", view: "tasks-card" },
      }),
    ],
    {
      [`GET ${ORG}/ui/contributions`]: () => json(200, { items: [TODO_CARD] }),
      [`GET ${ORG}/ui/views/todo/tasks-card`]: () =>
        json(200, {
          view: {
            blocks: [{ type: "checklist", items: [{ text: "Separate card", status: "pending" }] }],
          },
        }),
    },
  );
  await renderChatRoute();
  await screen.findByText("Separate card");
  expect(theBlock().textContent).not.toContain("sentinel");
  fireEvent.click(screen.getByRole("button", { name: /Bash/ }));
  expect(theBlock().textContent).toContain("sentinel");
});

it.each([false, true])(
  "keeps rail and tool choices across history prepend (finished %s)",
  async (done) => {
    let page = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    api([], {
      [`GET ${BASE}/agent-tree`]: () =>
        json(200, {
          root: {
            id: "c1",
            description: "",
            agentType: null,
            status: "running",
            model: null,
            startedAt: null,
            finishedAt: null,
            durationMs: 0,
            tokens: 0,
            toolCalls: 0,
            children: [],
          },
        }),
      [`GET ${BASE}/events`]: async () => {
        const first = page++ === 0;
        if (!first) await pending;
        return json(200, {
          turnsBefore: 0,
          people: {},
          events: first
            ? [
                ...(done
                  ? todo(5, 1, "x", "- [ ] Read the spec\n- [ ] Write the code")
                  : [step(5, 1, [bash("x", "alpha")]), result(6, "x")]),
                step(7, 2, [bash("y", "beta")]),
                result(8, "y"),
                ...(done
                  ? todo(9, 3, "z", "- [x] Read the spec\n- [ ] Write the code")
                  : [step(9, 3, [bash("z", "gamma")]), result(10, "z")]),
                step(11, 4, [bash("a", "closed")]),
                result(12, "a"),
                step(13, 5, [bash("b", "first\n2\n3\nexpanded-command")]),
                result(14, "b", { content: "1\n2\n3\nexpanded-output\n5\n6\n7\n8\n9" }),
                ...(done
                  ? [
                      ev(15, "subagent_delivery", {
                        subagentId: "reviewer",
                        childRunId: "child",
                        description: "Review",
                        kind: "report",
                        text: "Review complete.",
                      }),
                      ...Array.from({ length: 5 }, (_, i) => [
                        step(16 + i * 2, 6 + i, [bash(`other-${i}`, `other ${i}`)]),
                        result(17 + i * 2, `other-${i}`),
                      ]).flat(),
                      finished(26),
                    ]
                  : []),
              ]
            : [
                userMsg(1, "go"),
                runStarted(2),
                step(3, 0, [bash("old", "prepended")]),
                result(4, "old"),
              ],
        });
      },
    });
    await renderChatRoute();
    const firstBlock = await vi.waitFor(theBlock);
    if (done)
      fireEvent.click(
        within(firstBlock).getByRole("button", { name: /Worked|Completed \d+ tool call/ }),
      );
    const fold = await screen.findByRole("button", {
      name: done ? "1 earlier step" : "1 more step",
    });
    fireEvent.click(fold);
    const section = done
      ? within(firstBlock).getByRole("button", { name: /Read the spec/, expanded: false })
      : null;
    if (section) fireEvent.click(section);
    const closed = await screen.findByRole("button", { name: /Bash.*closed/ });
    fireEvent.click(closed);
    fireEvent.click(screen.getByRole("button", { name: "Show full command" }));
    fireEvent.click(screen.getByRole("button", { name: "Show 3 hidden lines" }));
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await vi.waitFor(() => expect(page).toBe(2));
    const disclosure = within(firstBlock).getByRole("button", { name: "Collapse output" });
    act(() => disclosure.focus());
    expect(document.activeElement === disclosure).toBe(true);
    release();
    await vi.waitFor(() =>
      expect(theBlock().getAttribute("data-tool-keys")?.split(" ")).toHaveLength(6),
    );
    expect(fold.isConnected).toBe(true);
    if (section) {
      expect(section.isConnected).toBe(true);
      expect(section.getAttribute("aria-expanded")).toBe("true");
      expect(firstBlock.textContent).toContain("beta");
    }
    expect(document.activeElement === disclosure).toBe(true);
    expect(fold.textContent).toBe(done ? "Hide 2 earlier steps" : "Hide 2 extra steps");
    if (done) {
      const second = processEntries()[1];
      if (!second) throw new Error("missing second block");
      const head = within(second).getByRole("button", { name: /Worked|Completed \d+ tool call/ });
      expect(head.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(head);
      expect(railSteps(second)).toHaveLength(4);
      fireEvent.click(within(second).getByRole("button", { name: "1 earlier step" }));
      expect(railSteps(second)).toHaveLength(5);
    }
    expect(theBlock().textContent).toContain("prepended");
    act(() => fold.focus());
    fireEvent.click(fold);
    expect(railSteps(theBlock())).toHaveLength(4);
    if (done) expect(theBlock().textContent).not.toContain("prepended");
    else {
      expect(theBlock().textContent).toContain("prepended");
      expect(theBlock().textContent).not.toContain("expanded-command");
      fireEvent.click(fold);
    }
    if (done) expect(screen.getByRole("button", { name: "Hide 1 earlier step" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Bash.*closed/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(theBlock().textContent).toContain("expanded-command");
    expect(theBlock().textContent).toContain("expanded-output");
  },
);

it.each([true, false])(
  "preserves live command focus and paused text through logging (paused %s)",
  async (paused) => {
    api([userMsg(1, "go"), runStarted(2)], {}, [commandInfo]);
    await renderChatRoute();
    const command = "one\ntwo\nthree\nreading\nfive";
    const inputText = JSON.stringify({ command }).slice(0, -2);
    const es = streamFirst(inputText);
    const el = await vi.waitFor(() => {
      const input = theBlock().querySelector<HTMLElement>('[data-part="tool-command"]');
      if (!input) throw new Error("waiting for live command");
      return input;
    });
    Object.defineProperties(el, { scrollHeight: { value: 600 }, clientHeight: { value: 200 } });
    act(() =>
      es.emit("delta", {
        runId: "r1",
        step: 0,
        delta: "tool_input",
        callId: "x",
        text: '"}',
        offset: inputText.length,
      }),
    );
    const button = await screen.findByRole("button", { name: "Show full command" });
    button.focus();
    if (paused) {
      fireEvent.click(button);
      fireEvent.click(button);
      el.scrollTop = 42;
      fireEvent.scroll(el);
    }
    act(() => es.emit("event", step(3, 0, [bash("x", command)])));
    act(() => es.emit("event", result(4, "x")));
    expect(document.activeElement).toBe(button);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: paused ? "Collapse command" : "Show full command" }),
    );
    if (paused) {
      expect(el.hasAttribute("data-expanded")).toBe(false);
      expect(el.textContent).toContain("reading");
      expect(el.scrollTop).toBe(42);
    }
  },
);

it("requires explicit access even when the extra parameter follows a safe command", async () => {
  api([
    userMsg(1, "go"),
    runStarted(2),
    step(3, 0, [{ ...bash("x", "safe"), input: { command: "safe", extra: "sentinel" } }]),
    result(4, "x", { content: "manual-result", contentTypes: ["text"] }),
  ]);
  await renderChatRoute();
  const line = await screen.findByRole("button", { name: /Bash.*safe/ });
  expect(line.getAttribute("aria-expanded")).toBe("false");
  expect(theBlock().textContent).not.toMatch(/sentinel|manual-result/);
  fireEvent.click(line);
  expect(theBlock().textContent).toContain("manual-result");
  expect(theBlock().textContent).not.toContain("sentinel");
});

it.each(["open", "closed", "untouched"])(
  "keeps a late Write %s choice across classification and completion",
  async (choice) => {
    let resolve!: (response: Response) => void;
    const response = new Promise<Response>((done) => {
      resolve = done;
    });
    api([userMsg(1, "go"), runStarted(2)], { [`GET ${BASE}/tools`]: () => response });
    await renderChatRoute();
    const input = { file_path: "note.md", content: "line one\nline two" };
    const es = streamFirst(JSON.stringify(input), "Write");
    const line = await screen.findByRole("button", { name: /Write/ });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    if (choice !== "untouched") fireEvent.click(line);
    if (choice === "closed") fireEvent.click(line);
    resolve(
      json(200, {
        tools: [
          {
            ...BASH_INFO,
            key: "Write",
            kind: "edit",
            keyArgs: ["file_path"],
            inputView: { kind: "file_write", path: "file_path", content: "content" },
          },
        ],
      }),
    );
    await screen.findByText("note.md", { selector: '[data-part="key-arg"]' });
    expect(line.getAttribute("aria-expanded")).toBe(String(choice !== "closed"));
    act(() => es.emit("event", step(3, 0, [{ type: "tool_call", name: "Write", id: "x", input }])));
    act(() => es.emit("event", result(4, "x", { toolKey: "Write" })));
    expect(line.isConnected).toBe(true);
    expect(line.getAttribute("aria-expanded")).toBe(String(choice === "open"));
  },
);

it("previews a foreground command with its declared description and plain result", async () => {
  api(
    [
      userMsg(1, "go"),
      runStarted(2),
      step(3, 0, [
        { ...bash("x", "pwd"), input: { command: "pwd", description: "Show directory" } },
      ]),
      result(4, "x", {
        content: "/workspace",
        contentTypes: ["text"],
        view: { kind: "command", description: "Show directory", exitCode: 0, timedOut: false },
      }),
    ],
    {},
    [commandInfo],
  );
  await renderChatRoute();
  await screen.findByText("/workspace");
  expect(screen.getByRole("button", { name: /Show directory/ }).getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(theBlock().querySelector('[data-part="tool-command"]')?.textContent).toContain("pwd");
});

it("moves focus to the line when a trailing extra argument closes a live preview", async () => {
  api([userMsg(1, "go"), runStarted(2)], {}, [commandInfo]);
  await renderChatRoute();
  const text = '{"command":"echo ok","description":"Show status';
  const es = streamFirst(text);
  const el = await vi.waitFor(() => {
    const input = theBlock().querySelector<HTMLElement>('[data-part="tool-command"]');
    if (!input) throw new Error("waiting for command");
    return input;
  });
  Object.defineProperties(el, { scrollHeight: { value: 600 }, clientHeight: { value: 200 } });
  const append = (offset: number, text: string) =>
    act(() =>
      es.emit("delta", { runId: "r1", step: 0, delta: "tool_input", callId: "x", text, offset }),
    );
  append(text.length, '"');
  (await screen.findByRole("button", { name: "Show full command" })).focus();
  append(text.length + 1, ',"extra":"sentinel"}');
  await vi.waitFor(() => expect(el.isConnected).toBe(false));
  const line = screen.getByRole("button", { name: /Show status/ });
  expect(line.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(line);
  expect(theBlock().textContent).not.toContain("sentinel");
});

it.each([
  { change: "extra", inside: true },
  { change: "extra", inside: false },
  { change: "result", inside: true },
  { change: "result", inside: false },
])(
  "returns focus only from the disappearing parallel detail ($change, inside $inside)",
  async ({ change, inside }) => {
    api([userMsg(1, "go"), runStarted(2)], {}, [commandInfo]);
    await renderChatRoute();
    const es = streamFirst('{"command":"first"}');
    await screen.findByRole("button", { name: /Bash.*first/, expanded: true });
    const text = '{"command":"second","description":"Show status';
    const { first, second } = await streamSibling(es, text);
    const el = second.parentElement?.querySelector<HTMLElement>('[data-part="tool-command"]');
    if (!el) throw new Error("missing second command");
    Object.defineProperties(el, { scrollHeight: { value: 600 }, clientHeight: { value: 200 } });
    const append = (offset: number, text: string) =>
      act(() =>
        es.emit("delta", { runId: "r1", step: 0, delta: "tool_input", callId: "y", text, offset }),
      );
    append(text.length, '"');
    const height = await screen.findByRole("button", { name: "Expand" });
    act(() => second.focus());
    await userEvent.tab();
    expect(document.activeElement === height).toBe(true);
    if (!inside) act(() => first.focus());
    const focus = vi.spyOn(second, "focus");
    if (change === "extra") append(text.length + 1, ',"extra":"sentinel"}');
    else {
      act(() =>
        es.emit(
          "event",
          step(3, 0, [
            bash("x", "first"),
            { ...bash("y", "second"), input: { command: "second", description: "Show status" } },
          ]),
        ),
      );
      expect(document.activeElement === (inside ? height : first)).toBe(true);
      act(() => es.emit("event", result(4, "y")));
    }
    await vi.waitFor(() => expect(el.isConnected).toBe(false));
    expect(second.getAttribute("aria-expanded")).toBe("false");
    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(theBlock().textContent).not.toContain("sentinel");
    expect(document.activeElement === (inside ? second : first)).toBe(true);
    if (inside) expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    else expect(focus).not.toHaveBeenCalled();
  },
);

it("does not claim a call without a result completed when the run ended", async () => {
  api([userMsg(1, "go"), runStarted(2), step(3, 0, [bash("cancelled", "ls")]), finished(4)]);
  await renderChatRoute();
  const block = await vi.waitFor(theBlock);
  expect(block.getAttribute("data-state")).toBe("finished");
  const summary = block.querySelector('[data-part="process-summary"]');
  expect(summary?.textContent).toContain("Worked");
  expect(summary?.textContent).not.toContain("Completed");
});
