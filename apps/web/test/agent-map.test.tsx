import { act, cleanup, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { agentTreeNodes, liveStatus, logWord } from "../src/components/conversation/AgentMap";
import { useSubtreeStops } from "../src/components/conversation/right-area/subtree-stops";
import type { AgentTreeNode, ConversationEvent } from "../src/lib/conversations";
import {
  agentTreeQuery,
  conversationFollowUps,
  conversationQuery,
} from "../src/lib/query/conversation";
import { keys } from "../src/lib/query/keys";
import { STOP_FALLBACK_MS, useStopUnderWay } from "../src/lib/stop";
import { TREE_PROGRESS_MS, TREE_TRAILING_READS } from "../src/lib/subagents";
import { type Call, json, stubApi } from "./support/api";
import {
  AGENTS,
  CONV,
  ev,
  FakeEventSource,
  MODELS,
  renderChatRoute,
  runStarted,
  userMsg,
} from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { pageElement, testQueryClient } from "./support/render";

/**
 * Agent map spec §9.2 (Task C1): the agent map's level 1 opened from the conversation page, from
 * the sub-agent group's header and from the owner's composer button (AC3; the title-bar icon is gone); the dialog lives in the URL hash (`#agents`)
 * and reads `GET …/agent-tree`, again when a sub-agent event or progress arrives.
 */

const params = { conversationId: "c1" };
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  useParams: () => params,
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ORG = "/api/v1/orgs/o1";
const PARENT = `${ORG}/conversations/c1`;
/** The map dialog's name and the sub-agent group's link (the design's `agentMap.title`). */
const MAP = "Agent map";

const call = (id: string, description: string) => ({
  type: "tool_call",
  id,
  name: "Agent",
  input: { description, prompt: `Do ${description}`, subagent_type: "general-purpose" },
});

const dispatched = (seq: number, callId: string, child: string, description: string) =>
  ev(seq, "subagent_dispatched", {
    step: 1,
    callId,
    subagentId: child,
    childRunId: `run-${child}`,
    agentType: "general-purpose",
    description,
    resumed: false,
    background: true,
    model: { provider: "model-fake", model: "fake-1" },
  });

const parentEvents = (): ConversationEvent[] => [
  userMsg(1, "go"),
  runStarted(2),
  ev(3, "assistant_message", {
    step: 1,
    stopReason: "tool_use",
    content: [call("k1", "Scan docs")],
  }),
  dispatched(4, "k1", "ch1", "Scan docs"),
];

const node = (over: Partial<AgentTreeNode> & { id: string }): AgentTreeNode => ({
  description: "",
  agentType: "general-purpose",
  status: "running",
  model: { provider: "model-fake", model: "fake-1" },
  startedAt: "2026-10-26T06:00:04.000Z",
  finishedAt: null,
  durationMs: 41_000,
  tokens: 1200,
  toolCalls: 2,
  children: [],
  ...over,
});

const tree = (
  childStatus: AgentTreeNode["status"],
  grandchildStatus: AgentTreeNode["status"] = "running",
) => ({
  root: node({
    id: "c1",
    description: "Release notes",
    agentType: null,
    status: "idle",
    children: [
      node({
        id: "ch1",
        description: "Scan docs",
        status: childStatus,
        children: [
          node({
            id: "gc1",
            description: "Read the changelog",
            agentType: null,
            status: grandchildStatus,
          }),
        ],
      }),
    ],
  }),
});

const settledDescendants = () => json(200, tree("running", "idle"));

const CHILD = `${ORG}/conversations/ch1`;
const GRANDCHILD = `${ORG}/conversations/gc1`;

/** The child's log: started, its task, a read, a parent's message, then a running command. */
function childEvents(id = "ch1", parent = "c1", task = "Do Scan docs"): ConversationEvent[] {
  const c = (seq: number, type: string, payload: unknown, runId: string | null = `run-${id}`) =>
    ev(seq, type, payload, runId, id);
  return [
    c(
      1,
      "subagent_started",
      {
        parent: { conversationId: parent, runId: "r1", callId: "k1", step: 1 },
        agentType: "general-purpose",
        template: { source: "general" },
        definition: { name: "general-purpose", tools: [{ kind: "builtin", name: "Read" }] },
        maxSteps: 20,
      },
      null,
    ),
    c(
      2,
      "user_message",
      {
        content: [{ type: "text", text: task }],
        authorAccountId: "a1",
        dispatch: { parentConversationId: parent, parentRunId: "r1", callId: "k1" },
      },
      null,
    ),
    c(3, "run_started", { agentVersion: 1, model: { provider: "model-fake", model: "fake-1" } }),
    c(4, "assistant_message", {
      step: 1,
      stopReason: "tool_use",
      content: [
        { type: "text", text: "Reading the docs first." },
        { type: "tool_call", id: "x1", name: "Read", input: { file_path: "docs/a.md" } },
      ],
    }),
    c(5, "tool_result", {
      step: 1,
      callId: "x1",
      toolKey: "Read",
      content: "# A",
      isError: false,
      view: { kind: "read", path: "docs/a.md", fromLine: 1, toLine: 180 },
    }),
    c(
      6,
      "user_message",
      {
        content: [{ type: "text", text: "Focus on the API docs" }],
        authorAccountId: "a1",
        dispatch: {
          parentConversationId: parent,
          parentRunId: "r1",
          callId: "s1",
          kind: "message",
        },
      },
      null,
    ),
    c(7, "assistant_message", {
      step: 2,
      stopReason: "tool_use",
      content: [
        {
          type: "tool_call",
          id: "x2",
          name: "Bash",
          input: { command: "pnpm test", description: "Run the tests" },
        },
      ],
    }),
    c(8, "tool_call_started", { step: 2, callId: "x2", toolKey: "Bash", specHash: "h" }),
  ];
}

function api(
  events: ConversationEvent[],
  answer: () => Response | Promise<Response> = () => json(200, tree("running")),
  extra: Record<string, (c: Call) => Response | Promise<Response>> = {},
): Call[] {
  return stubApi({
    [`GET ${CHILD}`]: () => json(200, CONV("ch1", { parentConversationId: "c1" })),
    [`GET ${CHILD}/events`]: () => json(200, { events: childEvents() }),
    [`GET ${CHILD}/tools`]: () => json(200, { tools: [] }),
    [`GET ${GRANDCHILD}`]: () => json(200, CONV("gc1", { parentConversationId: "ch1" })),
    [`GET ${GRANDCHILD}/events`]: () =>
      json(200, { events: childEvents("gc1", "ch1", "Do Read the changelog") }),
    [`GET ${GRANDCHILD}/tools`]: () => json(200, { tools: [] }),
    [`GET ${PARENT}`]: () => json(200, CONV("c1")),
    [`GET ${PARENT}/events`]: () => json(200, { events }),
    [`GET ${PARENT}/queue`]: () => json(200, { items: [], paused: false }),
    [`GET ${PARENT}/tools`]: () => json(200, { tools: [] }),
    [`GET ${PARENT}/files`]: () => json(200, { files: [], next: null }),
    [`GET ${PARENT}/device`]: () => json(200, { device: null }),
    [`GET ${PARENT}/subagents`]: () => json(200, { subagents: [], next: null }),
    [`GET ${PARENT}/background-tasks`]: () => json(200, { tasks: [] }),
    ...extra,
    [`GET ${PARENT}/usage`]: () =>
      json(200, {
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    [`GET ${PARENT}/agent-tree`]: answer,
    [`GET ${ORG}/agents`]: () => json(200, AGENTS),
    [`GET ${ORG}/models`]: () => json(200, MODELS),
    [`GET ${ORG}/connectors`]: () => json(200, { connectors: [] }),
    [`GET ${ORG}/ui/contributions`]: () => json(200, { items: [] }),
  });
}

const treeReads = (calls: Call[]) =>
  calls.filter((c) => c.method === "GET" && c.url.endsWith("/agent-tree")).length;
const titleBar = () => document.querySelector('[data-part="title-bar"]') as HTMLElement;
/** The composer's agents chip (AC3). */
const agentsChip = () =>
  document.querySelector('[data-part="agents-chip"]') as HTMLButtonElement | null;
const mapDialog = () => screen.findByRole("dialog", { name: MAP });
/**
 * Fakes the timers the tree's progress throttle runs on (`TREE_PROGRESS_MS`), still moving with
 * real time so the renders and the stream go on as usual; {@link advance} then jumps ahead.
 */
const fakePollTimers = () =>
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    shouldAdvanceTime: true,
  });
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  params.conversationId = "c1";
  resetNavigation("/chat/c1");
  window.history.replaceState(null, "", "/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
  window.history.replaceState(null, "", "/");
});

describe("agentTreeNodes", () => {
  it("maps idle to completed and queued to running, labels the model, keeps the tree", () => {
    const root = agentTreeNodes(
      node({
        id: "c1",
        description: "",
        status: "idle",
        children: [
          node({ id: "a", status: "queued", model: null }),
          node({ id: "b", status: "aborted" }),
        ],
      }),
      { untitled: "Untitled" },
    );
    expect(root.status).toBe("completed");
    expect(root.description).toBe("Untitled");
    expect(root.model).toBe("fake-1");
    expect(root.children.map((c) => [c.id, c.status, c.model])).toEqual([
      ["a", "running", "—"],
      ["b", "aborted", "fake-1"],
    ]);
  });
});

describe("agentTreeNodes actions", () => {
  it("gives a working sub-agent its action; a finished agent and the root have none", () => {
    const root = agentTreeNodes(
      node({
        id: "c1",
        description: "Title",
        status: "running",
        children: [
          node({ id: "a", status: "running" }),
          node({ id: "b", status: "waiting" }),
          node({ id: "c", status: "completed" }),
          node({ id: "d", status: "running" }),
        ],
      }),
      {
        actions: new Map([
          ["c1", "Bash root"],
          ["a", "Read a.txt"],
          ["b", "Write b.txt"],
          ["c", "Read c.txt"],
          ["d", ""],
        ]),
      },
    );
    expect(root.action).toBeUndefined();
    expect(root.children.map((c) => [c.id, c.action])).toEqual([
      ["a", "Read a.txt"],
      ["b", "Write b.txt"],
      ["c", undefined],
      ["d", undefined],
    ]);
  });
});

describe("the agent map's entry points", () => {
  it.each([
    ["viewer", { accountId: "other" }],
    ["unknown owner", { accountId: undefined }],
    ["external root", { kind: "external", agentId: null }],
  ] as const)("%s cannot fetch the tree via a transcript hash", async (scenario, row) => {
    const calls = api(parentEvents(), undefined, {
      [`GET ${PARENT}`]: () => json(200, CONV("c1", row)),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1/transcript");
    const { calls: server, client } = await renderChatRoute();
    await act(async () => {
      client.setQueryData(agentTreeQuery("o1", "c1").queryKey, tree("running").root);
    });
    await waitFor(() => expect(window.location.hash).toBe(""));
    if (scenario === "viewer") {
      const task = await screen.findByRole("button", { name: /Scan docs/ });
      await userEvent.setup().click(task);
      expect(await screen.findByText("Do Scan docs")).toBeTruthy();
      expect(document.querySelector('[data-part="subagent-open"]')).toBeNull();
      expect(document.querySelector('[data-part="subagent-prompt-open"]')).toBeNull();
      expect(window.location.hash).toBe("");
    }
    expect(agentsChip()).toBeNull();
    expect(screen.queryByRole("button", { name: MAP })).toBeNull();
    expect(treeReads(server)).toBe(0);
    expect(treeReads(calls)).toBe(0);
    expect([...calls, ...server].some((c) => c.url.startsWith(CHILD))).toBe(false);
  });

  it("prefetches a partial log's tree only for its root owner", () => {
    const events = [userMsg(50, "later")];
    for (const [overrides, owner, expected] of [
      [{}, "a1", true],
      [{}, "other", false],
      [{}, undefined, false],
      [{ parentConversationId: "other" }, "a1", false],
      [{ kind: "external", agentId: null }, "a1", false],
    ] as const) {
      const queries = conversationFollowUps(
        "o1",
        "c1",
        events,
        CONV("c1", overrides).conversation,
        owner,
      );
      expect(queries.some((q) => q.queryKey.at(-1) === "agentTree")).toBe(expected);
    }
  });

  it("hides an open cached tree when the mounted conversation changes ownership", async () => {
    const calls = api([userMsg(1, "go")], () =>
      json(200, { root: { ...tree("running").root, children: [] } }),
    );
    window.history.replaceState(null, "", "/chat/c1#agents");
    const { client } = await renderChatRoute();
    const dialog = await mapDialog();
    await within(dialog).findByText("Release notes");
    const row = conversationQuery("o1", "c1").queryKey;
    const initial = treeReads(calls);
    expect(initial).toBe(1);
    await act(async () => {
      client.setQueryData(row, CONV("c1", { accountId: "other" }).conversation);
    });
    await waitFor(() => expect(window.location.hash).toBe(""));
    expect(screen.queryByRole("dialog", { name: MAP })).toBeNull();
    expect(agentsChip()).toBeNull();
    await act(async () => {
      client.setQueryData(row, CONV("c1").conversation);
    });
    await screen.findByRole("button", { name: MAP });
    expect(treeReads(calls)).toBe(initial);
  });

  it.each(["a1", undefined])("no session schedules no tree read for owner %s", (accountId) => {
    const reads = conversationFollowUps(
      "o1",
      "c1",
      parentEvents(),
      CONV("c1", { accountId }).conversation,
      undefined,
    );
    expect(reads.some((q) => q.queryKey.at(-1) === "agentTree")).toBe(false);
  });

  it("the group header action opens the tree", async () => {
    api(parentEvents());
    await renderChatRoute();
    const group = (await waitFor(() => {
      const g = document.querySelector('[data-entry="subagents"]');
      expect(g).not.toBeNull();
      return g;
    })) as HTMLElement;
    await userEvent.setup().click(within(group).getByRole("button", { name: MAP }));
    expect(window.location.hash).toBe("#agents");
    const dialog = await mapDialog();
    expect(await within(dialog).findByText("Read the changelog")).toBeTruthy();
    expect(within(dialog).getByText("Scan docs")).toBeTruthy();
    expect(within(dialog).getByText("Release notes")).toBeTruthy();
    // closing it clears the hash
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: MAP })).toBeNull());
    expect(window.location.hash).toBe("");
  });

  it("the owner's map button starts as an icon and grows with the tree without a title-bar icon", async () => {
    api([userMsg(1, "go"), runStarted(2)]);
    await renderChatRoute();
    await screen.findByText("go");
    expect(agentsChip()?.textContent).toBe("");
    expect(agentsChip()?.getAttribute("aria-label")).toBe(MAP);
    cleanup();

    const calls = api(parentEvents());
    const { calls: server } = await renderChatRoute();
    const chip = await waitFor(() => {
      const c = agentsChip();
      expect(c).not.toBeNull();
      return c as HTMLButtonElement;
    });
    // the agent map has no title-bar icon any more (AC3)
    expect(within(titleBar()).queryByRole("button", { name: MAP })).toBeNull();
    // the server read the tree for the first paint; the browser has not read it again
    expect(treeReads(server)).toBe(1);
    expect(treeReads(calls)).toBe(0);
    const user = userEvent.setup();
    await user.click(chip);
    expect(window.location.hash).toBe("#agents");
    const dialog = await mapDialog();
    expect(await within(dialog).findByText("Read the changelog")).toBeTruthy();
    // Esc closes the map and gives the focus back to the chip
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: MAP })).toBeNull());
    expect(window.location.hash).toBe("");
    await waitFor(() => expect(document.activeElement).toBe(agentsChip()));
  });

  it("the agents chip counts the tree, pulses while one runs and names the running count", async () => {
    api(parentEvents());
    await renderChatRoute();
    const chip = await waitFor(() => {
      const c = agentsChip();
      expect(c).not.toBeNull();
      return c as HTMLButtonElement;
    });
    // the whole tree from the first paint (the grandchild too), before any open of the map
    const label = () => agentsChip()?.querySelector('[data-part="agents-chip-label"]')?.textContent;
    expect(label()).toBe("2 agents");
    expect(chip.getAttribute("aria-label")).toBe("Agent map, 2 agents, 2 running");
    expect(chip.title).toBe("Agent map, 2 agents, 2 running");
    expect(chip.querySelector('[data-part="agent-dot"]')?.getAttribute("data-status")).toBe(
      "running",
    );
    // the map's count line names the same number (the root not counted, AC3 ruling 4)
    const user = userEvent.setup();
    await user.click(chip);
    const dialog = await mapDialog();
    expect(await within(dialog).findByText("Read the changelog")).toBeTruthy();
    expect(within(dialog).getByText(/^2 agents · /)).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: MAP })).toBeNull());
    expect(label()).toBe("2 agents");
    // the child ends: nothing below it counts as running any more, the dot turns faint
    act(() => {
      FakeEventSource.instances[0]?.emit(
        "event",
        ev(5, "subagent_finished", {
          subagentId: "ch1",
          childRunId: "run-ch1",
          callId: "k1",
          status: "completed",
          toolCalls: 2,
          durationMs: 41_000,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      );
    });
    await waitFor(() =>
      expect(agentsChip()?.getAttribute("aria-label")).toBe("Agent map, 2 agents, 0 running"),
    );
    expect(
      agentsChip()?.querySelector('[data-part="agent-dot"]')?.hasAttribute("data-status"),
    ).toBe(false);
  });

  it("the chip's tree reads stay bounded: re-renders and known agents' progress read nothing", async () => {
    const calls = api(parentEvents());
    await renderChatRoute();
    await waitFor(() => expect(agentsChip()).not.toBeNull());
    fakePollTimers();
    await advance(50);
    expect(treeReads(calls)).toBe(0);
    // progress of agents the tree already has, many steps: the closed map reads nothing
    for (let step = 1; step <= 12; step++) {
      act(() => {
        FakeEventSource.instances[0]?.emit("subagent_progress", {
          subagentId: step % 2 === 0 ? "ch1" : "gc1",
          step,
          toolCalls: step,
          lastToolKey: "Read",
        });
      });
    }
    await advance(TREE_PROGRESS_MS * 2);
    expect(treeReads(calls)).toBe(0);
    // an agent the tree lacks (a new grandchild): one read, once, however many steps it makes
    for (let step = 1; step <= 6; step++) {
      act(() => {
        FakeEventSource.instances[0]?.emit("subagent_progress", {
          subagentId: "gc2",
          step,
          toolCalls: step,
          lastToolKey: "Bash",
        });
      });
    }
    await advance(TREE_PROGRESS_MS);
    await waitFor(() => expect(treeReads(calls)).toBe(1));
    for (let step = 7; step <= 10; step++) {
      act(() => {
        FakeEventSource.instances[0]?.emit("subagent_progress", {
          subagentId: "gc2",
          step,
          toolCalls: step,
          lastToolKey: "Bash",
        });
      });
    }
    await advance(TREE_PROGRESS_MS * 2);
    expect(treeReads(calls)).toBe(1);
    // the stream's progress counts the new agent at once
    expect(agentsChip()?.getAttribute("aria-label")).toMatch(/^Agent map, 3 agents, /);
  });

  it("open properties, open the map, close the map: the properties stay under it and are back", async () => {
    api(parentEvents());
    window.history.replaceState(null, "", "/chat/c1#properties");
    await renderChatRoute();
    expect(await screen.findByRole("complementary", { name: "Properties" })).toBeTruthy();
    const user = userEvent.setup();
    await waitFor(() => expect(agentsChip()).not.toBeNull());
    await user.click(agentsChip() as HTMLButtonElement);
    expect(window.location.hash).toBe("#agents");
    const dialog = await mapDialog();
    // the map is a dialog over the page: the right area stays as it was under it
    // (hidden from assistive tech while the modal dialog is open)
    expect(document.querySelector('aside[aria-label="Properties"]')).not.toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: MAP })).toBeNull());
    expect(window.location.hash).toBe("#properties");
    expect(await screen.findByRole("complementary", { name: "Properties" })).toBeTruthy();
  });

  it.each([
    ["hash", false],
    ["chip", false],
    ["hash", true],
    ["chip", true],
  ] as const)(
    "opens a childless map by %s and shows completion only after a successful run (%s)",
    async (source, completed) => {
      const calls = api([userMsg(1, "go")], () =>
        json(200, {
          root: {
            ...tree("running").root,
            children: [],
            startedAt: completed ? "2026-10-26T06:00:04.000Z" : null,
            finishedAt: completed ? "2026-10-26T06:00:05.000Z" : null,
          },
        }),
      );
      if (source === "hash") window.history.replaceState(null, "", "/chat/c1#agents");
      await renderChatRoute();
      if (source === "chip") {
        await screen.findByText("go");
        const entry = await screen.findByRole("button", { name: MAP });
        expect(treeReads(calls)).toBe(0);
        await userEvent.setup().click(entry);
      }
      const dialog = await mapDialog();
      expect(await within(dialog).findByText("Release notes")).toBeTruthy();
      expect(within(dialog).queryAllByRole("img", { name: "Completed" })).toHaveLength(
        completed ? 1 : 0,
      );
      expect(within(dialog).queryByRole("button", { name: /Release notes/ })).toBeNull();
      expect(treeReads(calls)).toBe(1);
      expect(window.location.hash).toBe("#agents");
    },
  );

  it.each(["empty", "task-only"] as const)(
    "opens from a complete %s log without prefetching the tree",
    async (kind) => {
      const calls = api(
        kind === "empty"
          ? []
          : [
              ev(1, "background_task_finished", {
                taskId: "t1",
                description: "Build docs",
                status: "completed",
                exitCode: 0,
                elapsedMs: 3000,
              }),
            ],
        () => json(200, { root: { ...tree("running").root, children: [] } }),
      );
      const { calls: server } = await renderChatRoute();
      const entry = await screen.findByRole("button", { name: MAP });
      expect(treeReads(server)).toBe(0);
      expect(treeReads(calls)).toBe(0);
      const user = userEvent.setup();
      await user.click(entry);
      const dialog = await mapDialog();
      expect(await within(dialog).findByText("Release notes")).toBeTruthy();
      expect(treeReads(calls)).toBe(1);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(document.activeElement).toBe(entry));
    },
  );

  it("a sub-agent conversation's own page has no map entries and reads no tree", async () => {
    params.conversationId = "ch1";
    resetNavigation("/chat/ch1");
    const childSubagent = [
      ...childEvents(),
      ev(
        9,
        "assistant_message",
        { step: 3, stopReason: "tool_use", content: [call("ka", "Read the changelog")] },
        "run-ch1",
        "ch1",
      ),
      ev(
        10,
        "subagent_dispatched",
        {
          step: 3,
          callId: "ka",
          subagentId: "gc1",
          childRunId: "run-gc1",
          agentType: "general-purpose",
          description: "Read the changelog",
          resumed: false,
          model: { provider: "model-fake", model: "fake-1" },
        },
        "run-ch1",
        "ch1",
      ),
    ];
    const calls = api(parentEvents(), undefined, {
      [`GET ${CHILD}/events`]: () => json(200, { events: childSubagent }),
      [`GET ${CHILD}/queue`]: () => json(200, { items: [], paused: false }),
      [`GET ${CHILD}/files`]: () => json(200, { files: [], next: null }),
      [`GET ${CHILD}/device`]: () => json(200, { device: null }),
      [`GET ${CHILD}/subagents`]: () => json(200, { subagents: [], next: null }),
      [`GET ${CHILD}/background-tasks`]: () => json(200, { tasks: [] }),
      [`GET ${CHILD}/usage`]: () =>
        json(200, {
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      [`GET ${CHILD}/agent-tree`]: () =>
        json(404, { error: { code: "conversation.not_found", message: "x" } }),
    });
    window.history.replaceState(null, "", "/chat/ch1#agents");
    await renderChatRoute({ id: "ch1" });
    // the narration is in the run's first process block (closed): wait for the message after it
    await screen.findByText("Focus on the API docs");
    await waitFor(() => expect(window.location.hash).toBe(""));
    expect(within(titleBar()).queryByRole("button", { name: MAP })).toBeNull();
    expect(agentsChip()).toBeNull();
    const group = document.querySelector('[data-entry="subagents"]') as HTMLElement;
    expect(within(group).queryByRole("button", { name: MAP })).toBeNull();
    expect(within(group).queryByRole("button", { name: "View in agent map" })).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/agent-tree"))).toBe(false);
  });

  it("#agents survives a reload: the map opens from the hash", async () => {
    api(parentEvents());
    window.history.replaceState(null, "", "/chat/c1#agents");
    await renderChatRoute();
    expect(await within(await mapDialog()).findByText("Scan docs")).toBeTruthy();
  });
});

describe("the agent map's tree", () => {
  it("a subagent_finished event refreshes the tree", async () => {
    let status: AgentTreeNode["status"] = "running";
    const calls = api(parentEvents(), () => json(200, tree(status)));
    window.history.replaceState(null, "", "/chat/c1#agents");
    await renderChatRoute();
    const dialog = await mapDialog();
    const scan = await within(dialog).findByText("Scan docs");
    const dotOf = () =>
      scan
        .closest('[data-part="agent-node"]')
        ?.querySelector('[data-part="agent-dot"]')
        ?.getAttribute("data-status");
    expect(dotOf()).toBe("running");
    const before = treeReads(calls);
    status = "idle";
    act(() => {
      FakeEventSource.instances[0]?.emit(
        "event",
        ev(5, "subagent_finished", {
          subagentId: "ch1",
          childRunId: "run-ch1",
          callId: "k1",
          status: "completed",
          toolCalls: 2,
          durationMs: 41_000,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      );
    });
    await waitFor(() => expect(treeReads(calls)).toBeGreaterThan(before));
    await waitFor(() => expect(dotOf()).toBe("completed"));
  });

  it("a grandchild's progress refreshes the tree", async () => {
    const calls = api(parentEvents());
    window.history.replaceState(null, "", "/chat/c1#agents");
    // from the start: the open map's first answer already starts a throttle window
    fakePollTimers();
    await renderChatRoute();
    await within(await mapDialog()).findByText("Read the changelog");
    // the running grandchild's trailing reads run out first, so only the progress can read
    await advance(TREE_PROGRESS_MS * (TREE_TRAILING_READS + 2));
    const before = treeReads(calls);
    act(() => {
      FakeEventSource.instances[0]?.emit("subagent_progress", {
        subagentId: "gc1",
        step: 1,
        toolCalls: 1,
        lastToolKey: "Read",
      });
    });
    // progress is coalesced: the read comes at the end of the throttle window
    await advance(TREE_PROGRESS_MS);
    await waitFor(() => expect(treeReads(calls)).toBeGreaterThan(before));
  });
});

const childStream = () =>
  FakeEventSource.instances.find((s) => s.url.startsWith(`${CHILD}/stream`));
const detailDialog = () => screen.findByRole("dialog", { name: "Scan docs" });

describe("the agent map's levels 2 and 3", () => {
  it("level 2 lists the child's tool calls newest first from its events", async () => {
    api(parentEvents());
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    // the latest text and the task come from the child's own log
    expect(await within(dialog).findByText("Reading the docs first.")).toBeTruthy();
    const rows = await waitFor(() => {
      const r = [...dialog.querySelectorAll('[data-part="agent-call"]')];
      expect(r).toHaveLength(2);
      return r;
    });
    expect(rows.map((r) => r.querySelector('[data-part="agent-call-tool"]')?.textContent)).toEqual([
      "Bash",
      "Read",
    ]);
    expect(rows[0]?.querySelector('[data-part="agent-call-summary"]')?.textContent).toBe(
      "Run the tests",
    );
    expect(rows[0]?.getAttribute("data-running")).toBe("true");
    expect(rows[1]?.querySelector('[data-part="agent-call-summary"]')?.textContent).toBe(
      "docs/a.md",
    );
    expect(rows[1]?.querySelector('[data-part="agent-call-range"]')?.textContent).toBe(
      "lines 1–180",
    );
    // spawned by the root, which opens the tree
    const spawned = dialog.querySelector('[data-part="agent-spawned-by"]') as HTMLElement;
    expect(spawned.textContent).toBe("Spawned by Release notes");
    const user = userEvent.setup();
    await user.click(within(spawned).getByRole("button", { name: "Release notes" }));
    expect(window.location.hash).toBe("#agents");
    expect(await within(await mapDialog()).findByText("Read the changelog")).toBeTruthy();
  });

  it("Stop calls abortRun with the child id and is absent once finished", async () => {
    const calls = api(parentEvents(), settledDescendants, {
      [`POST ${CHILD}/abort`]: () => json(202, { runId: "run-ch1" }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    const stop = await within(dialog).findByRole("button", { name: "Stop" });
    expect(stop.title).toContain("Scan docs and all its sub-agents");
    await userEvent.setup().click(stop);
    expect(await within(dialog).findByText(/Stop requested/)).toBeTruthy();
    await waitFor(() =>
      expect(calls.some((c) => c.method === "POST" && c.url === `${CHILD}/abort`)).toBe(true),
    );
    // only this child: the parent's own run is not stopped
    expect(calls.some((c) => c.method === "POST" && c.url === `${PARENT}/abort`)).toBe(false);
    await waitFor(() => expect(childStream()).toBeTruthy());
    act(() => {
      childStream()?.emit(
        "event",
        ev(9, "run_aborted", { byAccountId: "a1", reason: "user" }, "run-ch1", "ch1"),
      );
    });
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Stop" })).toBeNull());
    expect(within(dialog).getByRole("button", { name: "Open transcript" })).toBeTruthy();
  });

  it("level 3 renders the child's Thread without a composer", async () => {
    api(parentEvents());
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const user = userEvent.setup();
    await user.click(
      await within(await detailDialog()).findByRole("button", { name: "Open transcript" }),
    );
    expect(window.location.hash).toBe("#agents=ch1/transcript");
    const dialog = await detailDialog();
    const log = await within(dialog).findByRole("log");
    // the task first, then the parent's message, both labelled with the parent
    const bubbles = await waitFor(() => {
      const b = [...log.querySelectorAll('[data-entry="task"], [data-entry="user"]')];
      expect(b).toHaveLength(2);
      return b;
    });
    expect(bubbles[0]?.textContent).toContain("Do Scan docs");
    expect(bubbles[1]?.textContent).toContain("Focus on the API docs");
    for (const b of bubbles)
      expect(b.querySelector('[data-part="bubble-sender"]')?.textContent).toBe(
        "From Release notes",
      );
    // the conversation's own process blocks
    expect(log.querySelector('[data-entry="process"]')).not.toBeNull();
    // read-only: no composer, the child's own stream, one live thread on the page
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(log.getAttribute("aria-live")).toBe("off");
    // no read-only copy in the status line (AC1): the missing composer says it; Stop stays
    const status = dialog.querySelector('[data-part="agent-transcript-status"]') as HTMLElement;
    expect(status.textContent).not.toMatch(/Read-only|pass it on/);
    expect(within(status).getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(childStream()).toBeTruthy();
    // back returns to level 2
    await user.click(within(dialog).getByRole("button", { name: "Back to the agent map" }));
    expect(window.location.hash).toBe("#agents=ch1");
    expect(
      await within(await detailDialog()).findByRole("button", { name: "Open transcript" }),
    ).toBeTruthy();
  });

  it("the sub-agent row shows the child's current tool and opens level 2", async () => {
    api(parentEvents());
    await renderChatRoute();
    const block = (await waitFor(() => {
      const b = document.querySelector('[data-part="subagent-row"]');
      expect(b).not.toBeNull();
      return b;
    })) as HTMLElement;
    act(() => {
      FakeEventSource.instances[0]?.emit("subagent_progress", {
        subagentId: "ch1",
        step: 1,
        toolCalls: 1,
        lastToolKey: "Read",
      });
    });
    await waitFor(() =>
      expect(block.querySelector('[data-part="subagent-action"]')?.textContent).toBe(
        "Working in the background: Read",
      ),
    );
    await userEvent.setup().click(within(block).getByRole("button", { name: "View in agent map" }));
    expect(window.location.hash).toBe("#agents=ch1");
    expect(
      await within(await detailDialog()).findByRole("button", { name: "Open transcript" }),
    ).toBeTruthy();
  });
});

describe("deliveries in the parent", () => {
  const delivery = (seq: number, payload: Record<string, unknown>) =>
    ev(seq, "subagent_delivery", {
      subagentId: "ch1",
      childRunId: "run-ch1",
      description: "Scan docs",
      triggerAccountId: "a1",
      text: "",
      ...payload,
    });

  it("a report shows its text on demand; a finish without text opens the agent", async () => {
    api([
      ...parentEvents(),
      delivery(5, { kind: "report", text: "Docs are fine." }),
      delivery(6, { kind: "finished", status: "completed", handedBack: true }),
    ]);
    await renderChatRoute();
    const rows = await waitFor(() => {
      const r = [...document.querySelectorAll<HTMLElement>('[data-entry="delivery"]')];
      expect(r).toHaveLength(2);
      return r;
    });
    const [report, done] = rows as [HTMLElement, HTMLElement];
    expect(report.textContent).toContain(en.chat.delivery.report.replace("{name}", "Scan docs"));
    expect(report.textContent).not.toContain("Docs are fine.");
    const user = userEvent.setup();
    await user.click(within(report).getByRole("button", { name: en.chat.delivery.show }));
    expect(await within(report).findByText("Docs are fine.")).toBeTruthy();
    expect(done.textContent).toContain(en.chat.delivery.completed.replace("{name}", "Scan docs"));
    await user.click(within(done).getByRole("button", { name: "Open" }));
    expect(window.location.hash).toBe("#agents=ch1");
  });
});

describe("nested agents (agent map spec §7)", () => {
  const gcDialog = () => screen.findByRole("dialog", { name: "Read the changelog" });
  const grandchildStream = () =>
    FakeEventSource.instances.find((s) => s.url.startsWith(`${GRANDCHILD}/stream`));

  it("a grandchild: Stop aborts it (its stream ends it); its transcript is its own thread", async () => {
    const calls = api(parentEvents(), undefined, {
      [`POST ${GRANDCHILD}/abort`]: () => json(202, { runId: "run-gc1" }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=gc1");
    await renderChatRoute();
    const dialog = await gcDialog();
    expect(
      (
        await waitFor(() => {
          const el = dialog.querySelector('[data-part="agent-spawned-by"]');
          expect(el).not.toBeNull();
          return el;
        })
      )?.textContent,
    ).toBe("Spawned by Scan docs");
    const reads = () =>
      calls.filter((c) => c.method === "GET" && c.url.startsWith(`${GRANDCHILD}/events`)).length;
    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    const before = reads();
    const user = userEvent.setup();
    await user.click(await within(dialog).findByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "POST" && c.url === `${GRANDCHILD}/abort`)).toBe(true),
    );
    expect(calls.some((c) => c.method === "POST" && c.url === `${CHILD}/abort`)).toBe(false);
    // its own stream (open at this level) brings the terminal event: the log is not read again
    await act(async () => await new Promise((r) => setTimeout(r, 50)));
    expect(reads()).toBe(before);
    act(() => {
      grandchildStream()?.emit(
        "event",
        ev(9, "run_aborted", { byAccountId: "a1", reason: "user" }, "run-gc1", "gc1"),
      );
    });
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Stop" })).toBeNull());
    await user.click(within(dialog).getByRole("button", { name: "Open transcript" }));
    expect(window.location.hash).toBe("#agents=gc1/transcript");
    const log = await within(await gcDialog()).findByRole("log");
    const task = await waitFor(() => {
      const el = log.querySelector('[data-entry="task"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(task.textContent).toContain("Do Read the changelog");
    expect(task.querySelector('[data-part="bubble-sender"]')?.textContent).toBe("From Scan docs");
  });

  it("a deep agent's wait in the root is named from the tree and opens it in the map", async () => {
    const calls = api([
      ...parentEvents(),
      ev(5, "subagent_waiting", {
        subagentId: "gc1",
        childRunId: "run-gc1",
        path: ["ch1", "gc1"],
        kind: "connect",
        toolKey: "mcp__gh__issue",
      }),
    ]);
    const { calls: server } = await renderChatRoute();
    const line = await waitFor(() => {
      const c = document.querySelector('[data-role="subagent-connect"]');
      expect(c?.textContent).toContain(
        en.subagents.connect.replace("{name}", "Read the changelog"),
      );
      return c as HTMLElement;
    });
    // the tree that names it was read with the page while the map is closed (AC3 fix round 1:
    // the server prefetches it), and the browser reads it no more for the name
    expect(treeReads(server)).toBe(1);
    expect(treeReads(calls)).toBe(0);
    // its transcript: the thread there holds the card to decide or connect
    await userEvent.setup().click(within(line).getByRole("button", { name: en.subagents.open }));
    expect(window.location.hash).toBe("#agents=gc1/transcript");
    expect(await within(await gcDialog()).findByRole("log")).toBeTruthy();
  });

  it("?subagent= (inbox and IM links, any depth) opens the agent's transcript with its approval", async () => {
    const waiting = [
      ...childEvents("gc1", "ch1", "Do Read the changelog"),
      ev(
        9,
        "approval_requested",
        {
          step: 2,
          callId: "x2",
          approvalId: "ap1",
          toolKey: "Bash",
          expiresAt: "2026-10-27T06:00:00.000Z",
        },
        "run-gc1",
        "gc1",
      ),
    ];
    api(parentEvents(), undefined, {
      [`GET ${GRANDCHILD}/events`]: () => json(200, { events: waiting }),
    });
    window.history.replaceState(null, "", "/chat/c1?subagent=gc1");
    await renderChatRoute();
    const dialog = await gcDialog();
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#agents=gc1/transcript");
    const log = await within(dialog).findByRole("log");
    await waitFor(() => expect(log.querySelector('[data-entry="approval"]')).not.toBeNull());
  });
});

describe("the sub-agent right panel's own sub-agents (final review)", () => {
  /** The child's log with its own `Agent` call that dispatched the grandchild. */
  const withGrandchild = (): ConversationEvent[] => {
    const c = (seq: number, type: string, payload: unknown) =>
      ev(seq, type, payload, "run-ch1", "ch1");
    return [
      ...childEvents(),
      c(9, "assistant_message", {
        step: 3,
        stopReason: "tool_use",
        content: [call("ka", "Read the changelog")],
      }),
      c(10, "subagent_dispatched", {
        step: 3,
        callId: "ka",
        subagentId: "gc1",
        childRunId: "run-gc1",
        agentType: "general-purpose",
        description: "Read the changelog",
        resumed: false,
        model: { provider: "model-fake", model: "fake-1" },
      }),
    ];
  };

  it("an Agent row in the panel's record opens that agent in the map", async () => {
    api(parentEvents(), undefined, {
      [`GET ${CHILD}/events`]: () => json(200, { events: withGrandchild() }),
    });
    window.history.replaceState(null, "", "/chat/c1#subagent=ch1");
    await renderChatRoute();
    // the record replaces the panel's loading state: read the panel again each time
    const block = await waitFor(() => {
      const panel = screen.getByRole("complementary", { name: "Scan docs" });
      const b = panel.querySelector('[data-part="subagent-row"]');
      expect(b).not.toBeNull();
      return b as HTMLElement;
    });
    await userEvent.setup().click(within(block).getByRole("button", { name: "View in agent map" }));
    expect(window.location.hash).toBe("#agents=gc1");
    expect(await screen.findByRole("dialog", { name: "Read the changelog" })).toBeTruthy();
  });
});

describe("the agent map's statuses and keys (final review)", () => {
  const c = (seq: number, type: string, payload: unknown, runId: string | null = "run-ch1") =>
    ev(seq, type, payload, runId, "ch1");

  it("a queued restart (a message after the end, no run yet) keeps the tree's status and Stop", async () => {
    const restarted = [
      ...childEvents().slice(0, 5),
      c(6, "run_finished", { reason: "completed", consumedUpToSeq: 2 }),
      c(
        7,
        "user_message",
        {
          content: [{ type: "text", text: "One more thing" }],
          authorAccountId: "a1",
          dispatch: {
            parentConversationId: "c1",
            parentRunId: "r1",
            callId: "s1",
            kind: "message",
          },
        },
        null,
      ),
    ];
    api(parentEvents(), () => json(200, tree("queued")), {
      [`GET ${CHILD}/events`]: () => json(200, { events: restarted }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    expect(await within(dialog).findByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("a run that ran out of steps reads as limit (not failed) in the tree and at level 2, as in the stream", async () => {
    const ended = [
      ...childEvents().slice(0, 5),
      c(6, "run_finished", { reason: "max_steps", consumedUpToSeq: 2 }),
    ];
    api(
      [
        ...parentEvents(),
        ev(5, "subagent_finished", {
          subagentId: "ch1",
          childRunId: "run-ch1",
          callId: "k1",
          status: "max_steps",
          toolCalls: 1,
          durationMs: 4000,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      ],
      () => json(200, tree("idle")),
      { [`GET ${CHILD}/events`]: () => json(200, { events: ended }) },
    );
    window.history.replaceState(null, "", "/chat/c1#agents");
    await renderChatRoute();
    const dialog = await mapDialog();
    const scan = await within(dialog).findByText("Scan docs");
    expect(
      scan
        .closest('[data-part="agent-node"]')
        ?.querySelector('[data-part="agent-dot"]')
        ?.getAttribute("data-status"),
    ).toBe("limit");
    await userEvent.setup().click(scan);
    const detail = await detailDialog();
    await waitFor(() =>
      expect(
        detail
          .querySelector('[data-part="agent-map-head"] [data-part="agent-dot"]')
          ?.getAttribute("data-status"),
      ).toBe("limit"),
    );
  });

  it("Esc at level 2 goes back to the tree; at the tree it closes the map", async () => {
    api(parentEvents());
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    await within(await detailDialog()).findByRole("button", { name: "Open transcript" });
    const user = userEvent.setup();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.hash).toBe("#agents"));
    expect(await within(await mapDialog()).findByText("Read the changelog")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.hash).toBe(""));
  });

  it("opens a child task by id without preloading its output", async () => {
    const events = [
      ...childEvents(),
      c(
        9,
        "background_task_finished",
        {
          taskId: "bt_child1",
          status: "completed",
          description: "Make docs",
          exitCode: 0,
          elapsedMs: 3000,
          lastLines: "ok",
          outputPath: "test",
          reported: false,
        },
        null,
      ),
    ];
    const task = {
      id: "bt_child1",
      conversationId: "ch1",
      subagentId: null,
      description: "Make docs",
      command: "make docs",
      status: "completed",
      exitCode: 0,
      startedAt: "2026-10-26T06:00:00Z",
      finishedAt: "2026-10-26T06:00:03Z",
    };
    const calls = api(parentEvents(), undefined, {
      [`GET ${CHILD}/events`]: () => json(200, { events }),
      [`GET ${CHILD}/background-tasks`]: () => json(200, { tasks: [task] }),
      [`GET ${PARENT}/background-tasks`]: () =>
        json(200, { tasks: [{ ...task, subagentId: "ch1" }] }),
      [`GET ${PARENT}/background-tasks/bt_child1/output`]: () =>
        json(200, {
          text: "completed on child",
          truncated: true,
          source: "event",
          unavailable: { reason: "suspended", provider: "sandbox-docker" },
        }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const detail = within(await detailDialog());
    const user = userEvent.setup();
    await user.click(await detail.findByRole("button", { name: /Background tasks/ }));
    const button = await detail.findByRole("button", { name: /Make docs/ });
    expect(calls.some((c) => c.url.includes("/bt_child1/output"))).toBe(false);
    await user.click(button);
    expect(window.location.hash).toBe("#bg-bt_child1");
    const output = await screen.findByRole("complementary", { name: "Make docs" });
    expect(await within(output).findByText("completed on child")).toBeTruthy();
    expect(calls.filter((c) => c.url.includes("/bt_child1/output"))).toHaveLength(1);
  });

  it("a background task's notice in a transcript opens the task", async () => {
    const withTask = [
      ...childEvents(),
      c(
        9,
        "background_task_finished",
        {
          taskId: "t1",
          description: "Build docs",
          status: "completed",
          exitCode: 0,
          elapsedMs: 3000,
          lastLines: "done",
          outputPath: "/workspace/.capybara/tasks/t1.log",
          reported: false,
        },
        null,
      ),
    ];
    api(parentEvents(), undefined, {
      [`GET ${CHILD}/events`]: () => json(200, { events: withTask }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1/transcript");
    await renderChatRoute();
    const log = await within(await detailDialog()).findByRole("log");
    const notice = await waitFor(() => {
      const n = log.querySelector('[data-entry="background"]');
      expect(n).not.toBeNull();
      return n as HTMLElement;
    });
    await userEvent.setup().click(within(notice).getByRole("button", { name: "Open" }));
    expect(window.location.hash).toBe("#bg-t1");
  });
});

describe("stopping a sub-agent from the map (AC5)", () => {
  const c = (seq: number, type: string, payload: unknown, runId: string | null = "run-ch1") =>
    ev(seq, type, payload, runId, "ch1");
  const ended = (reason = "completed") => [
    ...childEvents().slice(0, 5),
    c(6, "run_finished", { reason, consumedUpToSeq: 2 }),
  ];
  const abortCalls = (calls: Call[]) =>
    calls.filter((x) => x.method === "POST" && x.url === `${CHILD}/abort`).length;
  const toasts = () => [...document.querySelectorAll(".cb-toast-msg")].map((t) => t.textContent);
  const headStatus = (dialog: HTMLElement) =>
    dialog
      .querySelector('[data-part="agent-map-head"] [data-part="agent-dot"]')
      ?.getAttribute("data-status");

  it("Stop stays rendered, busy and disabled while the stop is pending, until the terminal event", async () => {
    let answer: (r: Response) => void = () => {};
    const calls = api(parentEvents(), settledDescendants, {
      [`POST ${CHILD}/abort`]: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    const user = userEvent.setup();
    await user.click(await within(dialog).findByRole("button", { name: "Stop" }));
    const busy = await within(dialog).findByRole("button", { name: "Stop" });
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(busy.hasAttribute("disabled")).toBe(true);
    await user.click(busy);
    expect(abortCalls(calls)).toBe(1);
    // the kernel took it: still stopping until the agent's terminal event arrives
    await act(async () => answer(json(202, { runId: "run-ch1" })));
    expect(within(dialog).getByRole("button", { name: "Stop" }).getAttribute("aria-busy")).toBe(
      "true",
    );
    await waitFor(() => expect(childStream()).toBeTruthy());
    act(() => {
      childStream()?.emit(
        "event",
        ev(9, "run_aborted", { byAccountId: "a1", reason: "user" }, "run-ch1", "ch1"),
      );
    });
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Stop" })).toBeNull());
    expect(headStatus(dialog)).toBe("aborted");
  });

  it("keeps Stop visible until the last descendant ends and allows retry on timeout", async () => {
    fakePollTimers();
    const calls = api(parentEvents(), undefined, {
      [`POST ${CHILD}/abort`]: () => json(202, { runId: "run-ch1" }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    const stop = () => within(dialog).getByRole("button", { name: "Stop" });
    await userEvent.setup().click(await within(dialog).findByRole("button", { name: "Stop" }));
    await waitFor(() => expect(childStream()).toBeTruthy());
    act(() =>
      childStream()?.emit("event", c(9, "run_aborted", { byAccountId: "a1", reason: "user" })),
    );
    await waitFor(() => expect(headStatus(dialog)).toBe("aborted"));
    expect(stop().getAttribute("aria-busy")).toBe("true");
    await advance(STOP_FALLBACK_MS);
    expect(toasts()).toEqual([en.chat.external.stopUnconfirmed]);
    expect(stop().hasAttribute("disabled")).toBe(false);
    await userEvent.setup().click(stop());
    expect(abortCalls(calls)).toBe(2);
  });

  function mountStops() {
    const client = testQueryClient();
    const hook = renderHook(() => useSubtreeStops("o1", "c1", []), {
      wrapper: ({ children }) => pageElement(children, { client }),
    });
    return { ...hook, client };
  }
  const idle = () => json(200, tree("idle", "idle"));
  const running = () => json(200, tree("running", "idle"));
  const accepted = { [`POST ${CHILD}/abort`]: () => json(202, { runId: "target" }) };
  const treeKey = keys.org("o1").conversation("c1").agentTree();
  const childKey = keys.org("o1").conversation("ch1").events();

  it.each(["run_finished", "run_failed", "run_aborted"])(
    "matches only the abort receipt after an intervening %s",
    async (type) => {
      api(parentEvents(), running, accepted);
      const { result, client } = mountStops();
      const old = runStarted(2, "old");
      client.setQueryData(childKey, { events: [old], turnsBefore: 0 });
      await act(async () => result.current.stop("ch1"));
      const log = [old, c(3, type, {}, "old"), runStarted(4, "target")];
      await act(async () => result.current.observe("ch1", log));
      expect(result.current.ids.has("ch1")).toBe(true);
      await act(async () =>
        result.current.observe("ch1", [...log, c(5, type, {}, "target"), runStarted(6, "new")]),
      );
      expect(result.current.ids.size).toBe(0);
    },
  );

  it("never matches a null receipt to an end with a null run id", async () => {
    api(parentEvents(), running, { [`POST ${CHILD}/abort`]: () => json(202, { runId: null }) });
    const { result } = mountStops();
    await act(async () => result.current.stop("ch1"));
    await act(async () => result.current.observe("ch1", [c(5, "run_aborted", {}, null)]));
    expect(result.current.ids.has("ch1")).toBe(true);
  });

  it("keeps an offline local stop independent of a subtree stop across reconnect", async () => {
    fakePollTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const down = () => json(503, { error: { code: "internal", message: "offline" } });
    let read = down;
    const calls = api(parentEvents(), () => read(), {
      ...accepted,
      [`GET ${CHILD}/events`]: down,
    });
    // Local sessions have no cloud tree. Both views share the tab's client and reconnect.
    const client = testQueryClient();
    const fallback = vi.fn(async () => {});
    const submit = vi.fn();
    const localLog = [ev(1, "external_user_message", { messageId: "m1" }, null, "local")];
    type State = { status?: "offline" | "online" | "stopped"; opens: number };
    const { result, rerender } = renderHook(
      ({ status, opens }: State) => ({
        local: useStopUnderWay("local", localLog, fallback, status),
        branch: useSubtreeStops("o1", "c1", [], opens),
      }),
      {
        initialProps: { opens: 0 } as State,
        wrapper: ({ children }) => pageElement(children, { client }),
      },
    );
    try {
      await act(async () => {
        result.current.local.begin(submit);
        result.current.branch.stop("ch1");
        result.current.branch.stop("ch1");
      });
      rerender({ status: "offline", opens: 0 });
      await advance(2 * STOP_FALLBACK_MS);
      expect(result.current.local.requested).toBe(true);
      expect(result.current.local.unconfirmed).toBe(false);
      expect(result.current.branch.unconfirmed.has("ch1")).toBe(true);
      read = () => json(200, tree("aborted", "waiting"));
      await act(async () => rerender({ status: "online", opens: 1 }));
      expect(result.current.branch.unconfirmed.has("ch1")).toBe(true);
      rerender({ status: "stopped", opens: 1 });
      expect(result.current.local.requested).toBe(false);
      expect(result.current.branch.unconfirmed.has("ch1")).toBe(true);
      read = idle;
      await act(async () => rerender({ status: "stopped", opens: 2 }));
      expect(result.current.branch.unconfirmed.size).toBe(0);
      expect(result.current.branch.ids.size).toBe(0);
      expect(submit).toHaveBeenCalledOnce();
      expect(abortCalls(calls)).toBe(1);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("checks all descendants, even below an inactive intermediate agent", async () => {
    const snapshot = tree("idle", "idle");
    const grandchild = snapshot.root.children[0]?.children[0];
    if (!grandchild) throw Error("missing grandchild");
    grandchild.children.push(node({ id: "ggc", status: "queued" }));
    api(parentEvents(), () => json(200, snapshot), accepted);
    const { result, client } = mountStops();
    await act(async () => result.current.stop("ch1"));
    expect(result.current.ids.has("ch1")).toBe(true);
    grandchild.children = [];
    snapshot.root.children.push(node({ id: "sibling", status: "running" }));
    await act(async () => {
      await client.fetchQuery({ ...agentTreeQuery("o1", "c1"), staleTime: 0 });
    });
    expect(result.current.ids.size).toBe(0);
  });

  it("does not use a log end after a lost abort receipt and restart", async () => {
    fakePollTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    api(parentEvents(), running, {
      [`POST ${CHILD}/abort`]: () => {
        throw new TypeError("offline");
      },
      [`GET ${CHILD}/events`]: () => json(200, { events: [finishedAt(9), runStarted(10, "new")] }),
    });
    const { result, client } = mountStops();
    client.setQueryData(childKey, { events: childEvents(), turnsBefore: 0 });
    await act(async () => result.current.stop("ch1"));
    expect(result.current.ids.has("ch1")).toBe(true);
    await advance(STOP_FALLBACK_MS);
    expect(result.current.unconfirmed.has("ch1")).toBe(true);
    expect(toasts()).toEqual([en.chat.external.stopUnconfirmed]);
    warn.mockRestore();
  });

  it("coalesces end signals during the 202 read into one trailing tree read", async () => {
    let answer!: (r: Response) => void;
    let count = 0;
    const calls = api(
      parentEvents(),
      () =>
        ++count === 1
          ? new Promise<Response>((resolve) => {
              answer = resolve;
            })
          : idle(),
      accepted,
    );
    const { result, client } = mountStops();
    const log = [runStarted(2, "target")];
    client.setQueryData(childKey, { events: log, turnsBefore: 0 });
    await act(async () => result.current.stop("ch1"));
    const end = [...log, c(3, "run_aborted", {}, "target")];
    await act(async () => {
      result.current.observe("ch1", end);
      result.current.observe("ch1", [...end, runStarted(4, "next")]);
    });
    expect(treeReads(calls)).toBe(1);
    await act(async () => answer(json(200, tree("aborted", "running"))));
    expect(treeReads(calls)).toBe(2);
    expect(result.current.ids.size).toBe(0);
    expect(abortCalls(calls)).toBe(1);
  });

  it.each(["foreground", "root reconnect"])(
    "corrects a 503 stop once on %s without polling",
    async (trigger) => {
      fakePollTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let current = running;
      let online = true;
      const down = () => json(503, { error: { code: "internal", message: "down" } });
      const calls = api(parentEvents(), () => (online ? current() : down()), {
        [`POST ${CHILD}/abort`]: () => {
          online = false;
          return down();
        },
        [`GET ${CHILD}/events`]: () => (online ? json(200, { events: childEvents() }) : down()),
      });
      window.history.replaceState(null, "", "/chat/c1#agents=ch1");
      await renderChatRoute();
      const dialog = await detailDialog();
      const root = FakeEventSource.instances.find((s) => s.url.startsWith(`${PARENT}/stream`));
      expect(root).toBeTruthy();
      await act(async () => root?.emit("open"));
      await userEvent.setup().click(await within(dialog).findByRole("button", { name: "Stop" }));
      await advance(STOP_FALLBACK_MS);
      expect(toasts()).toEqual([en.chat.external.stopUnconfirmed]);
      await act(async () => childStream()?.emit("event", finishedAt(9)));
      expect(within(dialog).getByRole("button", { name: "Stop" })).toBeTruthy();
      const before = treeReads(calls);
      await advance(STOP_FALLBACK_MS * 2);
      expect(treeReads(calls)).toBe(before);
      current = idle;
      online = true;
      await act(async () => {
        if (trigger === "foreground") window.dispatchEvent(new Event("pageshow"));
        else root?.emit("open");
      });
      await waitFor(() =>
        expect(within(dialog).queryByRole("button", { name: "Stop" })).toBeNull(),
      );
      await act(async () => root?.emit("open"));
      expect(treeReads(calls)).toBe(before + 1);
      expect(abortCalls(calls)).toBe(1);
      warn.mockRestore();
    },
  );

  it("rejects a tree read begun before the click and manual cache writes", async () => {
    let answer!: (r: Response) => void;
    let reads = 0;
    const calls = api(
      parentEvents(),
      () =>
        ++reads === 1
          ? new Promise<Response>((resolve) => {
              answer = resolve;
            })
          : running(),
      {
        [`POST ${CHILD}/abort`]: () => new Promise<Response>(() => {}),
      },
    );
    const { result, client } = mountStops();
    const fetchTree = () => client.fetchQuery({ ...agentTreeQuery("o1", "c1"), staleTime: 0 });
    const early = fetchTree();
    await act(async () => result.current.stop("ch1"));
    await act(async () => {
      answer(idle());
      await early;
    });
    expect(result.current.ids.has("ch1")).toBe(true);
    await act(async () => {
      await fetchTree();
    });
    act(() => {
      client.setQueryData(treeKey, tree("idle", "idle").root);
    });
    expect(result.current.ids.has("ch1")).toBe(true);
    expect(treeReads(calls)).toBe(2);
  });

  it("keeps a missing target unconfirmed until a fresh tree accounts for it", async () => {
    fakePollTimers();
    let reply = () => json(200, { root: node({ id: "c1", status: "idle" }) });
    const calls = api(parentEvents(), () => reply(), accepted);
    const { result, client } = mountStops();
    await act(async () => result.current.stop("ch1"));
    await act(async () => result.current.observe("ch1", [c(9, "run_aborted", {}, "target")]));
    expect(result.current.ids.has("ch1")).toBe(true);
    await advance(STOP_FALLBACK_MS);
    expect(result.current.unconfirmed.has("ch1")).toBe(true);
    act(() => {
      client.setQueryData(treeKey, tree("idle", "idle").root);
    });
    expect(result.current.unconfirmed.has("ch1")).toBe(true);
    reply = () => json(200, tree("idle", "waiting"));
    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(result.current.unconfirmed.has("ch1")).toBe(true);
    reply = idle;
    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(result.current.unconfirmed.size).toBe(0);
    const reads = treeReads(calls);
    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(treeReads(calls)).toBe(reads);
  });

  it("forces a new tree at the deadline instead of joining a stalled read", async () => {
    fakePollTimers();
    let count = 0;
    const calls = api(
      parentEvents(),
      () => (++count === 1 ? new Promise<Response>(() => {}) : idle()),
      accepted,
    );
    const { result } = mountStops();
    await act(async () => result.current.stop("ch1"));
    expect(treeReads(calls)).toBe(1);
    const first = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/agent-tree"));
    await advance(STOP_FALLBACK_MS);
    expect(treeReads(calls)).toBe(2);
    expect(first?.[1]?.signal?.aborted).toBe(true);
    expect(result.current.ids.size).toBe(0);
    expect(toasts()).toEqual([]);
  });

  it.each(["orgId", "rootId"])("resets both stop sets when %s changes", async (field) => {
    fakePollTimers();
    api(parentEvents(), undefined, {
      ...accepted,
      [`POST ${GRANDCHILD}/abort`]: () => json(202, { runId: "gc" }),
    });
    const client = testQueryClient();
    const props = { orgId: "o1", rootId: "c1" };
    const { result, rerender } = renderHook(
      ({ orgId, rootId }) => useSubtreeStops(orgId, rootId, []),
      {
        initialProps: props,
        wrapper: ({ children }) => pageElement(children, { client }),
      },
    );
    await act(async () => result.current.stop("ch1"));
    await advance(STOP_FALLBACK_MS);
    await act(async () => result.current.stop("gc1"));
    expect(result.current.unconfirmed.has("ch1")).toBe(true);
    expect(result.current.ids.has("gc1")).toBe(true);
    rerender({ ...props, [field]: "other" });
    expect(result.current.ids.size).toBe(0);
    expect(result.current.unconfirmed.size).toBe(0);
  });

  it("ignores an idle cache when the second run and all stop reads lose the network", async () => {
    fakePollTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const down = () => json(503, { error: { code: "internal", message: "down" } });
    const calls = api(parentEvents(), down, {
      [`POST ${CHILD}/abort`]: down,
      [`GET ${CHILD}/events`]: down,
    });
    const { result, client } = mountStops();
    client.setQueryData(keys.org("o1").conversation("c1").agentTree(), tree("idle").root);
    client.setQueryData(keys.org("o1").conversation("ch1").events(), {
      events: [finishedAt(9), runStarted(10, "r2")],
      turnsBefore: 0,
    });
    await act(async () => result.current.stop("ch1"));
    await advance(STOP_FALLBACK_MS);
    expect(toasts()).toEqual([en.chat.external.stopUnconfirmed]);
    expect(result.current.ids.size).toBe(0);
    await act(async () => result.current.stop("ch1"));
    expect(abortCalls(calls)).toBe(2);
    warn.mockRestore();
  });

  it.each(["running", "queued", "waiting", "idle"] as const)(
    "waits for an active grandchild after the target aborts (final %s)",
    async (status) => {
      fakePollTimers();
      const snapshot = tree("aborted");
      const gc = snapshot.root.children[0]?.children[0];
      if (!gc) throw Error("missing grandchild");
      const calls = api(parentEvents(), () => json(200, snapshot), {
        [`POST ${CHILD}/abort`]: () => json(202, { runId: "run-ch1" }),
        [`GET ${CHILD}/events`]: () => json(200, { events: [] }),
      });
      const { result, client } = mountStops();
      client.setQueryData(keys.org("o1").conversation("ch1").events(), {
        events: childEvents(),
        turnsBefore: 0,
      });
      await act(async () => result.current.stop("ch1"));
      const log = [...childEvents(), c(9, "run_aborted", {})];
      await act(async () => result.current.observe("ch1", log));
      expect(result.current.ids.has("ch1")).toBe(true);
      gc.status = status;
      await act(async () => {
        await client.fetchQuery({ ...agentTreeQuery("o1", "c1"), staleTime: 0 });
      });
      expect(result.current.ids.has("ch1")).toBe(status !== "idle");
      const reads = treeReads(calls);
      await advance(STOP_FALLBACK_MS);
      expect(result.current.ids.size).toBe(0);
      expect(toasts()).toEqual(status === "idle" ? [] : [en.chat.external.stopUnconfirmed]);
      expect(treeReads(calls) - reads).toBe(status === "idle" ? 0 : 1);
      expect(abortCalls(calls)).toBe(1);
    },
  );

  it.each([200, 503])(
    "checks the receipt against the deadline log and latest tree (%i)",
    async (status) => {
      fakePollTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let first = true;
      const calls = api(
        parentEvents(),
        () => {
          if (first || status === 200) return running();
          return json(503, { error: { code: "internal", message: "down" } });
        },
        {
          ...accepted,
          [`GET ${CHILD}/events`]: () =>
            json(200, { events: [c(9, "run_aborted", {}, "target"), runStarted(10, "new")] }),
        },
      );
      const { result } = mountStops();
      await act(async () => result.current.stop("ch1"));
      expect(result.current.ids.has("ch1")).toBe(true);
      first = false;
      await advance(STOP_FALLBACK_MS);
      expect(treeReads(calls)).toBe(2);
      expect(result.current.ids.size).toBe(0);
      expect(result.current.unconfirmed.has("ch1")).toBe(status === 503);
      expect(toasts()).toEqual(status === 503 ? [en.chat.external.stopUnconfirmed] : []);
      warn.mockRestore();
    },
  );

  it("reads the tree at the deadline even if the child log stalls", async () => {
    fakePollTimers();
    let idle = false;
    const calls = api(parentEvents(), () => json(200, tree(idle ? "idle" : "running", "idle")), {
      [`POST ${CHILD}/abort`]: () => json(202, { runId: "run-ch1" }),
      [`GET ${CHILD}/events`]: () => new Promise<Response>(() => {}),
    });
    const { result } = mountStops();
    await act(async () => result.current.stop("ch1"));
    expect(result.current.ids.has("ch1")).toBe(true);
    const reads = treeReads(calls);
    idle = true;
    await advance(STOP_FALLBACK_MS);
    expect(treeReads(calls)).toBe(reads + 1);
    expect(result.current.ids.size).toBe(0);
    expect(toasts()).toEqual([]);
  });

  it("does not trust a cached end or a parent finish when the tree read fails", async () => {
    fakePollTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const down = () => json(500, { error: { code: "internal", message: "down" } });
    const calls = api(parentEvents(), down, {
      [`POST ${CHILD}/abort`]: () => json(202, { runId: null }),
      [`GET ${CHILD}/events`]: () => json(200, { events: [] }),
    });
    const client = testQueryClient();
    const { result, rerender } = renderHook((events) => useSubtreeStops("o1", "c1", events), {
      initialProps: parentEvents(),
      wrapper: ({ children }) => pageElement(children, { client }),
    });
    client.setQueryData(keys.org("o1").conversation("ch1").events(), {
      events: [finishedAt(9)],
      turnsBefore: 0,
    });
    await act(async () => result.current.stop("ch1"));
    const before = treeReads(calls);
    rerender([...parentEvents(), ev(5, "subagent_finished", { subagentId: "ch1" })]);
    await advance(1);
    expect(treeReads(calls)).toBeGreaterThan(before);
    expect(result.current.ids.has("ch1")).toBe(true);
    await advance(STOP_FALLBACK_MS - 1);
    expect(toasts()).toEqual([en.chat.external.stopUnconfirmed]);
    warn.mockRestore();
  });

  it("stays pending when a queued restart starts after the click", async () => {
    const snapshot = tree("queued");
    const child = snapshot.root.children[0];
    if (!child) throw Error("missing child");
    child.children = [];
    api(parentEvents(), () => json(200, snapshot), {
      [`POST ${CHILD}/abort`]: () => json(202, { runId: null }),
    });
    const { result, client } = mountStops();
    const log = [finishedAt(9), restart(10)];
    client.setQueryData(keys.org("o1").conversation("ch1").events(), {
      events: log,
      turnsBefore: 0,
    });
    await act(async () => result.current.stop("ch1"));
    log.push(runStarted(11, "r2"));
    await act(async () => result.current.observe("ch1", log));
    expect(result.current.ids.has("ch1")).toBe(true);
    await act(async () => result.current.observe("ch1", [...log, ev(12, "run_failed", {}, "r2")]));
    // The queued abort had no run id. Only a fresh inactive tree can settle it.
    expect(result.current.ids.has("ch1")).toBe(true);
    child.status = "idle";
    await act(async () => {
      await client.fetchQuery({ ...agentTreeQuery("o1", "c1"), staleTime: 0 });
    });
    expect(result.current.ids.size).toBe(0);
    expect(toasts()).toEqual([]);
  });

  it("finishes a leaf across a restart without polling or aborting the new run", async () => {
    fakePollTimers();
    const calls = api(parentEvents(), undefined, {
      [`POST ${GRANDCHILD}/abort`]: () => json(202, { runId: "g" }),
    });
    const { result, client } = mountStops();
    const start = runStarted(2, "g");
    client.setQueryData(keys.org("o1").conversation("gc1").events(), {
      events: [start],
      turnsBefore: 0,
    });
    await act(async () => result.current.stop("gc1"));
    await act(async () =>
      result.current.observe("gc1", [
        start,
        ev(3, "run_aborted", {}, "g", "gc1"),
        runStarted(4, "g2"),
      ]),
    );
    expect(result.current.ids.size).toBe(0);
    const reads = treeReads(calls);
    expect(reads).toBeGreaterThan(0);
    await advance(STOP_FALLBACK_MS * 2);
    expect(treeReads(calls)).toBe(reads);
    expect(calls.filter((x) => x.method === "POST")).toHaveLength(1);
    expect(toasts()).toEqual([]);
  });

  it("recognizes a cold end that beats the abort receipt and a fast restart", async () => {
    let reply!: (r: Response) => void;
    api(parentEvents(), settledDescendants, {
      [`POST ${CHILD}/abort`]: () =>
        new Promise<Response>((resolve) => {
          reply = resolve;
        }),
    });
    const { result } = mountStops();
    await act(async () => result.current.stop("ch1"));
    await act(async () => result.current.observe("ch1", [finishedAt(9), runStarted(10, "new")]));
    expect(result.current.ids.has("ch1")).toBe(true);
    await act(async () => reply(json(202, { runId: "run-ch1" })));
    expect(result.current.ids.size).toBe(0);
    expect(toasts()).toEqual([]);
  });

  it("releases a cold stop on the first terminal log without mistaking an earlier run for the current one", async () => {
    let runId = "next";
    api(parentEvents(), settledDescendants, {
      [`POST ${CHILD}/abort`]: () => json(202, { runId }),
    });
    const { result } = mountStops();
    await act(async () => result.current.stop("ch1"));
    const end = finishedAt(9);
    await act(async () => result.current.observe("ch1", [end, runStarted(10, "next")]));
    expect(result.current.ids.has("ch1")).toBe(true);
    await act(async () =>
      result.current.observe("ch1", [
        end,
        runStarted(10, "next"),
        ev(11, "run_aborted", {}, "next"),
      ]),
    );
    expect(result.current.ids.has("ch1")).toBe(false);
    runId = "run-ch1";
    await act(async () => result.current.stop("ch1"));
    await act(async () => result.current.observe("ch1", [end]));
    expect(result.current.ids.has("ch1")).toBe(false);
  });
  it.each(["tree", "log"])(
    "requires a fresh inactive tree after run.not_active (first update: %s)",
    async (source) => {
      const snapshot = tree("running");
      const gc = snapshot.root.children[0]?.children[0];
      if (gc && source === "tree") gc.status = "aborted";
      api(parentEvents(), () => json(200, snapshot), {
        [`POST ${GRANDCHILD}/abort`]: () =>
          json(409, { error: { code: "run.not_active", message: "ended" } }),
        [`GET ${GRANDCHILD}/events`]: () =>
          json(200, { events: source === "log" ? [ev(3, "run_aborted", {}, "g", "gc1")] : [] }),
      });
      const { result, client } = mountStops();
      client.setQueryData(keys.org("o1").conversation("c1").agentTree(), snapshot.root);
      client.setQueryData(keys.org("o1").conversation("gc1").events(), {
        events: [runStarted(2, "g")],
        turnsBefore: 0,
      });
      await act(async () => result.current.stop("gc1"));
      if (source === "log") {
        expect(result.current.ids.has("gc1")).toBe(true);
        if (gc) gc.status = "aborted";
        await act(async () => {
          await client.fetchQuery({ ...agentTreeQuery("o1", "c1"), staleTime: 0 });
        });
      }
      await waitFor(() => expect(result.current.ids.size).toBe(0));
      expect(toasts()).toEqual([]);
    },
  );
  it("rechecks a lost stop response before freeing Stop", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls = api(parentEvents(), undefined, {
      [`POST ${CHILD}/abort`]: () => {
        throw new TypeError("Load failed");
      },
    });
    fakePollTimers();
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    await userEvent.setup().click(await within(dialog).findByRole("button", { name: "Stop" }));
    await advance(STOP_FALLBACK_MS);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()).toEqual([en.chat.external.stopUnconfirmed]);
    expect(calls.some((c) => c.url.startsWith(`${CHILD}/events`) && afterOf(c) === 8)).toBe(true);
    expect(abortCalls(calls)).toBe(1);
    // the browser's own message goes to the console, not the UI
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[2])).toContain("Load failed");
    const stop = within(dialog).getByRole("button", { name: "Stop" });
    expect(stop.getAttribute("aria-busy")).toBeNull();
    expect(stop.hasAttribute("disabled")).toBe(false);
    warn.mockRestore();
  });

  /** The `after` of a log read (0: the first read; else a catch-up from the cached end). */
  const afterOf = (x: Call) => Number(new URL(x.url, "http://x").searchParams.get("after") ?? 0);
  const finishedAt = (seq: number) =>
    c(seq, "run_finished", { reason: "completed", consumedUpToSeq: 2 });

  it("409 run.not_active reads the tree, the child's row and its log again, and Stop goes", async () => {
    let logReads = 0;
    const catchUps: number[] = [];
    const calls = api(parentEvents(), idle, {
      // the page holds a stale running log (the stream missed the end); the kernel has the end
      [`GET ${CHILD}/events`]: (x) => {
        logReads++;
        if (afterOf(x) === 0) return json(200, { events: childEvents() });
        catchUps.push(afterOf(x));
        return json(200, { events: [finishedAt(9)] });
      },
      [`POST ${CHILD}/abort`]: () =>
        json(409, { error: { code: "run.not_active", message: "no active run" } }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    const stop = await within(dialog).findByRole("button", { name: "Stop" });
    const before = {
      tree: treeReads(calls),
      row: calls.filter((x) => x.method === "GET" && x.url === CHILD).length,
    };
    await userEvent.setup().click(stop);
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Stop" })).toBeNull());
    expect(headStatus(dialog)).toBe("completed");
    expect(treeReads(calls)).toBeGreaterThan(before.tree);
    expect(calls.filter((x) => x.method === "GET" && x.url === CHILD).length).toBeGreaterThan(
      before.row,
    );
    expect(logReads).toBeGreaterThan(1);
    // read from the cached end and merged, never the whole log again
    expect(catchUps).toEqual([8]);
    // the kernel's answer is no failure to report
    expect(toasts()).toHaveLength(0);
  });

  it("409 with a failing re-read: a warning, no unhandled rejection, Stop free again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    api(parentEvents(), undefined, {
      [`GET ${CHILD}/events`]: (x) =>
        afterOf(x) === 0
          ? json(200, { events: childEvents() })
          : json(500, { error: { code: "internal", message: "down" } }),
      [`POST ${CHILD}/abort`]: () =>
        json(409, { error: { code: "run.not_active", message: "no active run" } }),
    });
    fakePollTimers();
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    await userEvent.setup().click(await within(dialog).findByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(warn.mock.calls.some((c) => String(c[0]).includes("re-read"))).toBe(true),
    );
    await advance(STOP_FALLBACK_MS);
    const stop = within(dialog).getByRole("button", { name: "Stop" });
    expect(stop.getAttribute("aria-busy")).toBeNull();
    expect(toasts()).toEqual(["Cannot confirm whether the task has stopped."]);
    warn.mockRestore();
  });

  it("409: an event the stream delivers while the re-read is pending survives it", async () => {
    let answer: (r: Response) => void = () => {};
    api(parentEvents(), idle, {
      [`GET ${CHILD}/events`]: (x) =>
        afterOf(x) === 0
          ? json(200, { events: childEvents() })
          : // served before the end was written: it holds nothing new
            new Promise<Response>((resolve) => {
              answer = resolve;
            }),
      [`POST ${CHILD}/abort`]: () =>
        json(409, { error: { code: "run.not_active", message: "no active run" } }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    await userEvent.setup().click(await within(dialog).findByRole("button", { name: "Stop" }));
    await waitFor(() => expect(childStream()).toBeTruthy());
    act(() => {
      childStream()?.emit("event", finishedAt(9));
    });
    await act(async () => answer(json(200, { events: [] })));
    await waitFor(() => expect(headStatus(dialog)).toBe("completed"));
    expect(within(dialog).queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("a failed stop is reported even when the level was left while the request ran", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail: (e: Error) => void = () => {};
    api(parentEvents(), undefined, {
      [`POST ${CHILD}/abort`]: () =>
        new Promise<Response>((_, reject) => {
          fail = reject;
        }),
    });
    fakePollTimers();
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    const user = userEvent.setup();
    await user.click(await within(dialog).findByRole("button", { name: "Stop" }));
    // back to the tree: the level (and its mutation's observer) unmounts
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.hash).toBe("#agents"));
    await act(async () => fail(new TypeError("Failed to fetch")));
    await advance(STOP_FALLBACK_MS);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(String(warn.mock.calls[0]?.[2])).toContain("Failed to fetch");
    warn.mockRestore();
  });

  it("an end followed at once by a restart leaves the new run's Stop free", async () => {
    api(parentEvents(), settledDescendants, {
      [`POST ${CHILD}/abort`]: () => json(202, { runId: "run-ch1" }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    await userEvent.setup().click(await within(dialog).findByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Stop" }).getAttribute("aria-busy")).toBe(
        "true",
      ),
    );
    // one batch: the stopped run's end, a parent's message and the new run's start
    act(() => {
      childStream()?.emit("event", c(9, "run_aborted", { byAccountId: "a1", reason: "user" }));
      childStream()?.emit("event", restart(10));
      childStream()?.emit(
        "event",
        c(
          11,
          "run_started",
          { agentVersion: 1, model: { provider: "model-fake", model: "fake-1" } },
          "run-ch1-2",
        ),
      );
    });
    await waitFor(() => expect(headStatus(dialog)).toBe("running"));
    const stop = within(dialog).getByRole("button", { name: "Stop" });
    expect(stop.getAttribute("aria-busy")).toBeNull();
    expect(stop.hasAttribute("disabled")).toBe(false);
  });

  const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["running", "waiting"]);
  // The head's status and Stop come from one status, settled from the log first: a tree read
  // before the run's end never brings Stop back (rows: the child's log tail, the tree's status).
  const restart = (seq: number): ConversationEvent =>
    c(
      seq,
      "user_message",
      {
        content: [{ type: "text", text: "One more thing" }],
        authorAccountId: "a1",
        dispatch: { parentConversationId: "c1", parentRunId: "r1", callId: "s1", kind: "message" },
      },
      null,
    );
  it.each([
    ["an open run, tree running", childEvents(), "running", "running"],
    ["an open run, tree idle (read before it started)", childEvents(), "idle", "running"],
    ["run finished, tree still running (stale)", ended(), "running", "completed"],
    [
      "run aborted, tree still running (stale)",
      [...childEvents(), c(9, "run_aborted", { byAccountId: "a1", reason: "user" })],
      "running",
      "aborted",
    ],
    ["run out of steps, tree still running", ended("max_steps"), "running", "limit"],
    ["a queued restart after the end, tree queued", [...ended(), restart(7)], "queued", "running"],
    ["a message after the end, tree idle", [...ended(), restart(7)], "idle", "completed"],
    [
      "a restart that started (its run_started in the log), tree idle",
      [
        ...ended(),
        restart(7),
        c(
          8,
          "run_started",
          { agentVersion: 1, model: { provider: "model-fake", model: "fake-1" } },
          "run-ch1-2",
        ),
      ],
      "idle",
      "running",
    ],
  ] as const)("%s: head %s", async (_, log, treeStatus, expected) => {
    api(parentEvents(), () => json(200, tree(treeStatus)), {
      [`GET ${CHILD}/events`]: () => json(200, { events: log }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents=ch1");
    await renderChatRoute();
    const dialog = await detailDialog();
    await within(dialog).findByText("Reading the docs first.");
    await waitFor(() => expect(headStatus(dialog)).toBe(expected));
    const active = ACTIVE_STATUSES.has(expected);
    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: "Stop" }) !== null).toBe(active),
    );
    // settled: both still agree once every read has landed
    await act(async () => await new Promise((r) => setTimeout(r, 50)));
    expect(headStatus(dialog)).toBe(expected);
    expect(within(dialog).queryByRole("button", { name: "Stop" }) !== null).toBe(active);
  });

  it("a message after the end with a tree read before it: the tree is read again and Stop never shows", async () => {
    let reads = 0;
    // the map's first tree read predates the run's end (running); the kernel's next says idle
    const calls = api(parentEvents(), () => json(200, tree(reads++ === 0 ? "running" : "idle")), {
      [`GET ${CHILD}/events`]: () => json(200, { events: [...ended(), restart(7)] }),
    });
    window.history.replaceState(null, "", "/chat/c1#agents");
    await renderChatRoute();
    await userEvent.setup().click(await within(await mapDialog()).findByText("Scan docs"));
    const dialog = await detailDialog();
    await within(dialog).findByText("Reading the docs first.");
    await waitFor(() => expect(treeReads(calls)).toBeGreaterThan(1));
    await waitFor(() => expect(headStatus(dialog)).toBe("completed"));
    expect(within(dialog).queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("liveStatus never takes an active tree word after the log's end, unless the tree is fresh", () => {
    const log = (events: ConversationEvent[]) => ({
      loading: false,
      running: false,
      waiting: false,
      events,
    });
    expect(liveStatus("running", logWord({ ...log([]), loading: true }), false)).toBe("running");
    expect(liveStatus("running", logWord(log(ended())), false)).toBe("completed");
    expect(liveStatus("running", logWord(log(ended())), true)).toBe("completed");
    const restarted = logWord(log([...ended(), restart(7)]));
    expect(restarted).toEqual({ kind: "restart", seq: 7, ended: "completed" });
    expect(liveStatus("running", restarted, false)).toBe("completed");
    expect(liveStatus("running", restarted, true)).toBe("running");
    expect(liveStatus("completed", logWord({ ...log([]), running: true }), false)).toBe("running");
    expect(liveStatus("running", logWord({ ...log([]), waiting: true }), false)).toBe("waiting");
  });
});
