// @vitest-environment jsdom
// The agent map's tree reads (agent map spec §9.2): progress is coalesced, structure is prompt.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../src/lib/conversations";
import { makeQueryClient } from "../src/lib/query/client";
import {
  TREE_PROGRESS_MS,
  TREE_TRAILING_READS,
  useAgentTree,
  useTreeLookup,
} from "../src/lib/subagents";
import { type Call, json, stubApi } from "./support/api";
import { ev } from "./support/conversation";

const TREE = `/api/v1/orgs/o1/conversations/c1/agent-tree`;
const ROOT = {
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
};

const dispatched = ev(1, "subagent_dispatched", { subagentId: "ch1", description: "x" });
const finished = ev(2, "subagent_finished", { subagentId: "ch1", status: "completed" });

type Props = {
  events: readonly ConversationEvent[];
  progress: Readonly<Record<string, { step: number }>>;
};

/** A tree whose grandchild (below the root's children) has the status `deep`. */
const deepTree = (deep: string) => ({
  ...ROOT,
  children: [
    {
      ...ROOT,
      id: "ch1",
      status: "running",
      children: [{ ...ROOT, id: "gc1", status: deep, children: [] }],
    },
  ],
});

let calls: Call[];
const reads = () => calls.filter((c) => c.url.startsWith(TREE)).length;

function mount(initial: Props) {
  const qc = makeQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(
    (p: Props) =>
      useAgentTree("o1", "c1", p.events, p.progress, {
        enabled: true,
        hasSubagents: p.events.some((e) => e.type === "subagent_dispatched"),
        open: true,
      }),
    {
      wrapper,
      initialProps: initial,
    },
  );
}

/** Lets the fetches and their answers settle (fake timers: microtasks only). */
const settle = () => act(async () => await vi.advanceTimersByTimeAsync(0));

beforeEach(() => {
  vi.useFakeTimers();
  calls = stubApi({ [`GET ${TREE}`]: () => json(200, { root: ROOT }) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useAgentTree", () => {
  it("many progress steps in quick succession read the tree a bounded number of times", async () => {
    const { rerender } = mount({ events: [dispatched], progress: {} });
    await settle();
    expect(reads()).toBe(1);
    // 40 steps from four agents within one second
    for (let i = 1; i <= 40; i++) {
      rerender({ events: [dispatched], progress: { [`ch${i % 4}`]: { step: i } } });
      await act(async () => await vi.advanceTimersByTimeAsync(25));
    }
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS * 2));
    await settle();
    // the first read and at most one per throttle window
    expect(reads()).toBeGreaterThan(1);
    expect(reads()).toBeLessThanOrEqual(3);
  });

  it("a structural sub-agent event reads the tree at once", async () => {
    const { rerender } = mount({ events: [dispatched], progress: {} });
    await settle();
    expect(reads()).toBe(1);
    rerender({ events: [dispatched, finished], progress: {} });
    await settle();
    expect(reads()).toBe(2);
  });

  it("a grandchild still active after a read: one more read per window, bounded, none once it ends", async () => {
    let deep = "running";
    calls = stubApi({ [`GET ${TREE}`]: () => json(200, { root: deepTree(deep) }) });
    mount({ events: [dispatched], progress: {} });
    await settle();
    expect(reads()).toBe(1);
    // its end reaches no event of the root's log: a trailing read picks it up
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS));
    await settle();
    expect(reads()).toBe(2);
    // still running: bounded, no polling
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS * 20));
    await settle();
    expect(reads()).toBe(1 + TREE_TRAILING_READS);

    // new progress allows the trailing reads again; once nothing below is active they stop
    cleanup();
    calls = stubApi({ [`GET ${TREE}`]: () => json(200, { root: deepTree(deep) }) });
    const { rerender } = mount({ events: [dispatched], progress: {} });
    await settle();
    deep = "idle";
    rerender({ events: [dispatched], progress: { gc1: { step: 1 } } });
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS));
    await settle();
    const after = reads();
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS * 10));
    await settle();
    expect(reads()).toBe(after);
  });

  it("a tree with only the root's children active schedules no read of its own", async () => {
    calls = stubApi({
      [`GET ${TREE}`]: () => json(200, { root: { ...ROOT, children: [{ ...ROOT, id: "ch1" }] } }),
    });
    mount({ events: [dispatched], progress: {} });
    await settle();
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS * 10));
    await settle();
    expect(reads()).toBe(1);
  });
});

describe("useAgentTree with the map closed (the agents chip, AC3 fix round 1)", () => {
  type ClosedProps = Props & { open: boolean };
  function mountClosed(initial: ClosedProps) {
    const qc = makeQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    return renderHook(
      (p: ClosedProps) =>
        useAgentTree("o1", "c1", p.events, p.progress, {
          enabled: true,
          hasSubagents: p.events.some((e) => e.type === "subagent_dispatched"),
          open: p.open,
        }),
      { wrapper, initialProps: initial },
    );
  }
  const step = async () =>
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS));

  it.each([false, true])(
    "refreshes a map when the chip kept an older root request alive (initially open: %s)",
    async (initiallyOpen) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      calls = stubApi({
        [`GET ${TREE}`]: async () => {
          const old = reads() === 1;
          if (old) await held;
          const root = {
            ...ROOT,
            status: old ? "running" : "completed",
            tokens: old ? 4 : 72,
            children: [{ ...ROOT, id: "ch1", status: "completed" }],
          };
          return json(200, { root });
        },
      });
      const start = [dispatched, finished, ev(3, "run_started", {})];
      const end = [...start, ev(4, "run_finished", {})];
      const { rerender, result } = mountClosed({
        events: start,
        progress: {},
        open: initiallyOpen,
      });
      await settle();
      rerender({ events: start, progress: {}, open: false });
      rerender({ events: end, progress: {}, open: false });
      rerender({ events: end, progress: {}, open: true });
      await settle();
      expect(reads()).toBe(1);
      release();
      await settle();
      await settle();
      expect(reads()).toBe(2);
      expect(result.current.root).toMatchObject({ status: "completed", tokens: 72 });
    },
  );

  it("reads once and on each sub-agent event; known agents' steps and re-renders read nothing", async () => {
    calls = stubApi({ [`GET ${TREE}`]: () => json(200, { root: deepTree("running") }) });
    const { rerender, result } = mountClosed({ events: [dispatched], progress: {}, open: false });
    await settle();
    expect(reads()).toBe(1);
    expect(result.current.root?.children[0]?.id).toBe("ch1");
    for (let i = 1; i <= 30; i++) {
      rerender({
        events: [dispatched],
        progress: { ch1: { step: i }, gc1: { step: i } },
        open: false,
      });
      await act(async () => await vi.advanceTimersByTimeAsync(100));
    }
    await step();
    await settle();
    // the tree shows a grandchild running, but a closed map never trails it
    await act(async () => await vi.advanceTimersByTimeAsync(TREE_PROGRESS_MS * 10));
    expect(reads()).toBe(1);
    rerender({ events: [dispatched, finished], progress: { ch1: { step: 30 } }, open: false });
    await settle();
    expect(reads()).toBe(2);
  });

  it("a step of an agent the tree lacks reads once; one it shows waiting reads once per answer", async () => {
    calls = stubApi({ [`GET ${TREE}`]: () => json(200, { root: deepTree("waiting") }) });
    const { rerender } = mountClosed({ events: [dispatched], progress: {}, open: false });
    await settle();
    expect(reads()).toBe(1);
    // a new grandchild: one read, however many steps
    for (let i = 1; i <= 5; i++) {
      rerender({ events: [dispatched], progress: { gc2: { step: i } }, open: false });
      await act(async () => await vi.advanceTimersByTimeAsync(50));
    }
    await step();
    await settle();
    expect(reads()).toBe(2);
    rerender({ events: [dispatched], progress: { gc2: { step: 9 } }, open: false });
    await step();
    await settle();
    expect(reads()).toBe(2);
    // the waiting grandchild moved on (someone decided): one read for this answer
    rerender({
      events: [dispatched],
      progress: { gc2: { step: 9 }, gc1: { step: 1 } },
      open: false,
    });
    await step();
    await settle();
    expect(reads()).toBe(3);
  });

  it("opening the map reads it once more, then the open map's rules apply", async () => {
    const { rerender } = mountClosed({ events: [dispatched], progress: {}, open: false });
    await settle();
    expect(reads()).toBe(1);
    rerender({ events: [dispatched], progress: {}, open: true });
    await settle();
    expect(reads()).toBe(2);
    rerender({ events: [dispatched], progress: { ch1: { step: 1 } }, open: true });
    await step();
    await settle();
    expect(reads()).toBe(3);
  });
});

describe("useTreeLookup", () => {
  const deepWait = ev(3, "subagent_waiting", {
    subagentId: "gc1",
    childRunId: "run-gc1",
    path: ["ch1", "gc1"],
    kind: "approval",
    toolKey: "Bash",
  });

  it("reads the tree only while a deep wait's branch is unresolved, then keeps its answer", async () => {
    calls = stubApi({ [`GET ${TREE}`]: () => json(200, { root: deepTree("waiting") }) });
    const qc = makeQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result, rerender } = renderHook(
      (p: { events: readonly ConversationEvent[] }) => useTreeLookup("o1", "c1", p.events, true),
      { wrapper, initialProps: { events: [dispatched, deepWait] } },
    );
    await settle();
    expect(reads()).toBe(1);
    expect(result.current?.agentStatus("gc1")).toBe("waiting");
    // the branch's child ended after the wait: the map's invalidations no longer read it here
    const ended = ev(4, "subagent_finished", { subagentId: "ch1", status: "completed" });
    rerender({ events: [dispatched, deepWait, ended] });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["org", "o1"] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reads()).toBe(1);
    // what it read still names the agents
    expect(result.current?.agentStatus("gc1")).toBe("waiting");
  });

  it("never reads the tree of a conversation that is not a root (the API answers 404)", async () => {
    calls = stubApi({
      [`GET ${TREE}`]: () => json(404, { error: { code: "conversation.not_found" } }),
    });
    const qc = makeQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      (p: { events: readonly ConversationEvent[] }) => useTreeLookup("o1", "c1", p.events, false),
      { wrapper, initialProps: { events: [dispatched, deepWait] } },
    );
    await settle();
    expect(reads()).toBe(0);
    expect(result.current).toBeUndefined();
  });
});

it.each(["run_finished", "run_failed", "run_aborted"] as const)(
  "refreshes a childless map after %s during the first read",
  async (kind) => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    calls = stubApi({
      [`GET ${TREE}`]: async () => {
        await pending;
        return json(200, { root: { ...ROOT, tokens: reads() === 1 ? 0 : 67 } });
      },
    });
    const first = ev(1, "user_message", { content: "test" });
    const start = ev(2, "run_started", {});
    const { rerender, result } = mount({ events: [first], progress: {} });
    await settle();
    expect(reads()).toBe(1);
    rerender({ events: [first, start], progress: {} });
    rerender({ events: [first, start, ev(3, kind, {})], progress: {} });
    await settle();
    expect(reads()).toBe(1);
    release();
    await settle();
    await settle();
    expect(reads()).toBe(2);
    expect(result.current.root?.tokens).toBe(67);
  },
);

it.each(["closed", "revoked"] as const)(
  "discards a pending root refresh when %s",
  async (reason) => {
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    calls = stubApi({
      [`GET ${TREE}`]: async () => {
        await pending;
        return json(200, { root: ROOT });
      },
    });
    const qc = makeQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const first = ev(1, "user_message", {});
    const { rerender, result } = renderHook(
      ({
        open,
        enabled,
        events,
      }: {
        open: boolean;
        enabled: boolean;
        events: ConversationEvent[];
      }) => useAgentTree("o1", "c1", events, {}, { open, enabled, hasSubagents: false }),
      { wrapper, initialProps: { open: true, enabled: true, events: [first] } },
    );
    await settle();
    const events = [first, ev(2, "run_started", {})];
    rerender({ open: true, enabled: true, events });
    rerender({ open: reason !== "closed", enabled: reason !== "revoked", events });
    release();
    await settle();
    await settle();
    expect(reads()).toBe(1);
    expect(result.current.root).toBeUndefined();
  },
);

it("reads each new root transition while open but ignores background task completion", async () => {
  const events = [ev(1, "user_message", {})];
  const { rerender } = mount({ events, progress: {} });
  await settle();
  for (const [kind, count] of [
    ["run_started", 2],
    ["background_task_finished", 2],
    ["run_finished", 3],
  ] as const) {
    events.push(ev(events.length + 1, kind, {}));
    rerender({ events: [...events], progress: {} });
    await settle();
    expect(reads()).toBe(count);
  }
});

function mountRootMap(nested = false) {
  const qc = makeQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const wait = ev(3, "subagent_waiting", {
    subagentId: "gc1",
    childRunId: "run-gc1",
    path: ["ch1", "gc1"],
    kind: "approval",
    toolKey: "Bash",
  });
  return renderHook(
    ({ open, enabled, finished }: { open: boolean; enabled: boolean; finished: boolean }) => {
      const events = [ev(1, "run_started", {})];
      if (finished) events.push(ev(2, "run_finished", {}));
      const map = useAgentTree("o1", "c1", events, {}, { open, enabled, hasSubagents: false });
      useTreeLookup("o1", "c1", nested ? [dispatched, wait] : [], enabled);
      return map;
    },
    { wrapper, initialProps: { open: true, enabled: true, finished: false } },
  );
}

it("reopens a childless map without accepting the previous opening's late running snapshot", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  calls = stubApi({
    [`GET ${TREE}`]: async () => {
      const old = reads() === 1;
      if (old) await held;
      return json(200, { root: old ? ROOT : { ...ROOT, status: "completed", tokens: 72 } });
    },
  });
  const { rerender, result } = mountRootMap();
  await settle();
  expect(reads()).toBe(1);
  rerender({ open: false, enabled: true, finished: false });
  rerender({ open: false, enabled: true, finished: true });
  rerender({ open: true, enabled: true, finished: true });
  release();
  await settle();
  await settle();
  expect(reads()).toBe(2);
  expect(result.current.root?.tokens).toBe(72);
});

it.each(["close", "revoke", "nested"] as const)(
  "only retries an authorized tree read after %s",
  async (reason) => {
    calls = stubApi({
      [`GET ${TREE}`]: () =>
        reads() === 1
          ? json(503, { error: { code: "upstream_unavailable" } })
          : json(200, { root: ROOT }),
    });
    const { rerender } = mountRootMap(reason === "nested");
    await settle();
    expect(reads()).toBe(1);
    rerender({ open: reason === "revoke", enabled: reason !== "revoke", finished: false });
    await act(async () => await vi.advanceTimersByTimeAsync(2000));
    expect(reads()).toBe(reason === "nested" ? 2 : 1);
  },
);
