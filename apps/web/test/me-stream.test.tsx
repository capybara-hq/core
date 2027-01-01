// @vitest-environment jsdom
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePendingApprovals } from "../src/components/shell/nav";
import {
  HINT_COALESCE_MS,
  hintKeys,
  useInvalidationStream,
} from "../src/components/shell/use-invalidation-stream";
import { type HintKind, openMeStream, parseHint } from "../src/lib/me-stream";
import { ObservationClock } from "../src/lib/observation-clock";
import { conversationQuery } from "../src/lib/query/conversation";
import { keys } from "../src/lib/query/keys";
import { isReceiptPage } from "../src/lib/query/read-refresh";
import { conversationGroupsQuery, moreGroupsQuery } from "../src/lib/query/shell";
import { useShellNotifications } from "../src/lib/use-shell-notifications";
import { json, stubApi } from "./support/api";
import { pageElement, testQueryClient } from "./support/render";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  closed = false;
  private listeners = new Map<string, Set<(e: Event) => void>>();

  constructor(public readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  emit(type: string, data?: unknown) {
    if (type === "open") this.readyState = 1;
    const ev =
      data === undefined
        ? new Event(type)
        : new MessageEvent(type, { data: typeof data === "string" ? data : JSON.stringify(data) });
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  /** A transport drop the browser retries (`readyState` CONNECTING). */
  drop() {
    this.readyState = 0;
    this.emit("error");
  }

  /** The browser gave up (`readyState` CLOSED). */
  fail() {
    this.readyState = 2;
    this.emit("error");
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

const live = () => FakeEventSource.instances.filter((e) => !e.closed);
const last = () => FakeEventSource.instances.at(-1) as FakeEventSource;

/** Web Locks with exclusive locks granted in request order. */
class FakeLocks {
  private held = new Set<string>();
  private queue: { name: string; grant: () => void }[] = [];
  request(name: string, opts: { signal?: AbortSignal }, cb: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry = {
        name,
        grant: () => {
          void cb().then(() => {
            this.held.delete(name);
            resolve();
            this.next(name);
          });
        },
      };
      opts.signal?.addEventListener("abort", () => {
        const i = this.queue.indexOf(entry);
        if (i < 0) return;
        this.queue.splice(i, 1);
        reject(new DOMException("aborted", "AbortError"));
      });
      if (this.held.has(name)) this.queue.push(entry);
      else {
        this.held.add(name);
        queueMicrotask(entry.grant);
      }
    });
  }
  private next(name: string) {
    const i = this.queue.findIndex((q) => q.name === name);
    if (i < 0) return;
    const [entry] = this.queue.splice(i, 1);
    this.held.add(name);
    entry?.grant();
  }
}

/** BroadcastChannel delivering to the other channels of the same name, never to the sender. */
class FakeChannel {
  static all = new Set<FakeChannel>();
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor(public readonly name: string) {
    FakeChannel.all.add(this);
  }
  postMessage(data: unknown) {
    for (const c of FakeChannel.all)
      if (c !== this && c.name === this.name)
        queueMicrotask(() => c.onmessage?.(new MessageEvent("message", { data })));
  }
  close() {
    FakeChannel.all.delete(this);
  }
}

function installSharing() {
  Object.defineProperty(navigator, "locks", { value: new FakeLocks(), configurable: true });
  vi.stubGlobal("BroadcastChannel", FakeChannel);
}

/** Lets microtasks (lock grants, channel messages) run. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

const foreground = () => act(() => void window.dispatchEvent(new Event("pageshow")));

const closers: (() => void)[] = [];
function tab() {
  const hints: HintKind[] = [];
  const states: boolean[] = [];
  const close = openMeStream("o1", {
    onHint: (k) => hints.push(k),
    onState: (s) => states.push(s),
  });
  closers.push(close);
  return { hints, states, close };
}

beforeEach(() => {
  FakeEventSource.instances = [];
  FakeChannel.all.clear();
  vi.stubGlobal("EventSource", FakeEventSource);
  stubApi({
    "GET /api/v1/orgs/o1/inbox/count": () => json(200, { count: 0, more: false }),
    "GET /api/v1/orgs/o1/inbox": () => json(200, { items: [], truncated: false }),
  });
});

afterEach(() => {
  while (closers.length > 0) closers.pop()?.();
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
});

const kinds: HintKind[] = [
  "inbox",
  "requests",
  "capabilities",
  "platform-inbox",
  "conversation-state",
  "conversation-read",
];

describe("parseHint", () => {
  it("accepts exactly a kind-only hint", () => {
    for (const kind of kinds) expect(parseHint(JSON.stringify({ kind }))).toBe(kind);
  });

  it("drops a frame with an extra field, a wrong kind or no JSON", () => {
    expect(parseHint(JSON.stringify({ kind: "inbox", orgId: "o2" }))).toBeUndefined();
    expect(parseHint(JSON.stringify({ kind: "inbox", count: 3 }))).toBeUndefined();
    expect(
      parseHint(JSON.stringify({ kind: "conversation-state", conversationId: "c" })),
    ).toBeUndefined();
    expect(parseHint(JSON.stringify({ kind: "conversation-read", seq: 1 }))).toBeUndefined();
    expect(parseHint(JSON.stringify({ kind: "everything" }))).toBeUndefined();
    expect(parseHint(JSON.stringify({}))).toBeUndefined();
    expect(parseHint(JSON.stringify([{ kind: "inbox" }]))).toBeUndefined();
    expect(parseHint("inbox")).toBeUndefined();
    expect(parseHint(undefined)).toBeUndefined();
  });
});

describe("hintKeys", () => {
  const k = keys.org("o1");
  const d = keys.deployment();
  it("maps each kind to the spec §3 key set", () => {
    expect(hintKeys("o1", "conversation-read")).toEqual([k.conversationGroupsAll()]);
    expect(hintKeys("o1", "conversation-state")).toEqual([k.conversationGroupsAll()]);
    expect(hintKeys("o1", "inbox")).toEqual([k.inbox(), k.inboxCount(), k.conversationGroupsAll()]);
    expect(new Set(hintKeys("o1", "requests"))).toEqual(
      new Set([
        k.inbox(),
        k.inboxCount(),
        k.catalog(),
        k.componentsAll(),
        k.connectors(),
        k.models(),
        k.modelsCatalog(),
        k.agentTemplates(),
      ]),
    );
    expect(new Set(hintKeys("o1", "capabilities"))).toEqual(
      new Set([
        k.catalog(),
        k.componentsAll(),
        k.connectors(),
        k.models(),
        k.modelsCatalog(),
        k.agentTemplates(),
        k.orgExtensions(),
        k.capabilityProviders(),
        k.extensionPointDefaults(),
        k.extensionPointsAvailable(),
        k.directoryState(),
        k.automationEventSourceSettings(),
        k.automationEventSources(),
        d.capabilityProviders(),
      ]),
    );
    expect(hintKeys("o1", "platform-inbox")).toEqual([
      d.adminInbox(),
      d.adminInboxCount(),
      d.catalogRequests(),
    ]);
  });
});

/** Renders `hook` under a fresh query client (per-tab fallback: no Web Locks in jsdom). */
function mount<T>(hook: () => T) {
  const qc = testQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    pageElement(createElement("div", null, children), { client: qc });
  const r = renderHook(hook, { wrapper });
  return { qc, ...r };
}

/** The query keys `invalidateQueries` was called with, as JSON, sorted. */
function invalidated(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey)).sort();
}
const keysJson = (selected: HintKind[]) =>
  [
    ...new Set(selected.flatMap((kind) => hintKeys("o1", kind).map((x) => JSON.stringify(x)))),
  ].sort();

function spyInvalidate(qc: QueryClient) {
  return vi.spyOn(qc, "invalidateQueries");
}

describe("useInvalidationStream", () => {
  it("opens the org's stream through the proxy and reports connected", () => {
    const { result } = mount(() => useInvalidationStream("o1"));
    expect(live()).toHaveLength(1);
    expect(last().url).toBe("/api/v1/orgs/o1/me/stream");
    expect(result.current.connected).toBe(false);
    act(() => last().emit("open"));
    expect(result.current.connected).toBe(true);
  });

  it("coalesces a burst of hints into one invalidation of their keys", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { qc } = mount(() => useInvalidationStream("o1"));
    act(() => last().emit("open"));
    const spy = spyInvalidate(qc);
    act(() => {
      last().emit("hint", { kind: "inbox" });
      last().emit("hint", { kind: "inbox" });
      last().emit("hint", { kind: "conversation-state" });
      last().emit("hint", { kind: "capabilities" });
    });
    expect(spy).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(HINT_COALESCE_MS));
    expect(invalidated(spy)).toEqual(keysJson(["inbox", "capabilities"]));
    // each key once
    expect(spy).toHaveBeenCalledTimes(keysJson(["inbox", "capabilities"]).length);
  });

  it("each kind invalidates exactly its keys", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { qc } = mount(() => useInvalidationStream("o1"));
    act(() => last().emit("open"));
    for (const kind of kinds) {
      const spy = spyInvalidate(qc);
      act(() => last().emit("hint", { kind }));
      act(() => vi.advanceTimersByTime(HINT_COALESCE_MS));
      expect(invalidated(spy), kind).toEqual(keysJson([kind]));
      spy.mockRestore();
    }
  });

  // `org-caps.<org>` and `platform-caps` (a deployment-wide change) both deliver this same frame:
  // the topic is never in it, so either one refreshes the pickers and the org's extension list
  it("a capabilities hint, from either caps topic, invalidates the pickers, org extensions and point defaults", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { qc } = mount(() => useInvalidationStream("o1"));
    act(() => last().emit("open"));
    const spy = spyInvalidate(qc);
    act(() => last().emit("hint", '{"kind":"capabilities"}'));
    act(() => vi.advanceTimersByTime(HINT_COALESCE_MS));
    const k = keys.org("o1");
    expect(invalidated(spy)).toEqual(
      [
        k.catalog(),
        k.componentsAll(),
        k.connectors(),
        k.models(),
        k.modelsCatalog(),
        k.agentTemplates(),
        k.orgExtensions(),
        k.capabilityProviders(),
        k.extensionPointDefaults(),
        k.extensionPointsAvailable(),
        k.directoryState(),
        k.automationEventSourceSettings(),
        k.automationEventSources(),
        keys.deployment().capabilityProviders(),
      ]
        .map((x) => JSON.stringify(x))
        .sort(),
    );
  });

  it("drops a hint frame with an extra field", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { qc } = mount(() => useInvalidationStream("o1"));
    act(() => last().emit("open"));
    const spy = spyInvalidate(qc);
    act(() => last().emit("hint", { kind: "inbox", orgId: "o2" }));
    act(() => vi.advanceTimersByTime(HINT_COALESCE_MS * 2));
    expect(spy).not.toHaveBeenCalled();
  });

  it("refetches only the stale live keys on the first open, every live key on a reconnect", () => {
    const { qc, result } = mount(() => useInvalidationStream("o1"));
    const spy = spyInvalidate(qc);
    const refetch = vi.spyOn(qc, "refetchQueries");
    act(() => last().emit("open"));
    expect(spy).not.toHaveBeenCalled();
    expect(refetch.mock.calls.every((c) => (c[0] as { stale?: boolean }).stale === true)).toBe(
      true,
    );
    // a transport drop: the browser retries, polling resumes meanwhile
    act(() => last().drop());
    expect(result.current.connected).toBe(false);
    expect(live()).toHaveLength(1);
    act(() => last().emit("open"));
    expect(result.current.connected).toBe(true);
    expect(invalidated(spy)).toEqual(keysJson(kinds));
  });

  it("only marks a pure receipt batch, and a stream drop interrupts retention", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () => json(200, { groups: [], next: null }),
    });
    const query = conversationGroupsQuery("o1");
    const { qc } = mount(() => {
      useInvalidationStream("o1");
      return useQuery(query);
    });
    act(() => last().emit("open"));
    await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
    const check = async (batch: HintKind[], soft: boolean) => {
      calls.length = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await act(async () => {
        for (const kind of batch) last().emit("hint", { kind });
        await vi.advanceTimersByTimeAsync(HINT_COALESCE_MS);
      });
      vi.useRealTimers();
      await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
      expect(calls).toHaveLength(1);
      const data = qc.getQueryData<object>(query.queryKey);
      expect(data).toBeDefined();
      expect(data && isReceiptPage(data)).toBe(soft);
    };
    await check(["conversation-read", "conversation-state"], false);
    await check(["conversation-state", "conversation-read"], false);
    await check(["conversation-read", "conversation-read"], true);
    act(() => last().drop());
    expect(qc.getQueryState(query.queryKey)?.isInvalidated).toBe(true);
    act(() => last().emit("open"));
    await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
    const data = qc.getQueryData<object>(query.queryKey);
    expect(data && isReceiptPage(data)).toBe(false);
  });

  it("rechecks a mounted local turn only when a shared page reports a changed override", async () => {
    let offline = false;
    const current = () => ({
      id: "c1",
      kind: "external",
      external: { extension: "local-agents", state: "running" },
      ...(offline && { localTurn: { state: "unknown" } }),
    });
    const detail = vi.fn(() => json(200, { conversation: current() }));
    stubApi({
      "GET /api/v1/orgs/o1/conversations/c1": detail,
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, { groups: [{ conversations: [current()] }], next: null }),
    });
    const { qc, result } = mount(() => {
      useInvalidationStream("o1");
      return useQuery(conversationQuery("o1", "c1"));
    });
    await vi.waitFor(() => expect(result.current.data?.external?.state).toBe("running"));
    const groups = conversationGroupsQuery("o1");
    const refresh = () =>
      act(async () => {
        await qc.fetchQuery({ ...groups, staleTime: 0 });
      });
    await refresh();
    expect(detail).toHaveBeenCalledTimes(1);
    offline = true;
    await refresh();
    await vi.waitFor(() => expect(result.current.data?.localTurn?.state).toBe("unknown"));
    await refresh();
    expect(detail).toHaveBeenCalledTimes(2);
    offline = false;
    await refresh();
    await vi.waitFor(() => expect(result.current.data?.localTurn).toBeUndefined());
    expect(detail).toHaveBeenCalledTimes(3);
  });

  it("does not reread an open local detail when the archive polls without overrides", async () => {
    const row = {
      id: "c1",
      kind: "external",
      external: { extension: "local-agents", state: "running" },
    };
    const detail = vi.fn(() =>
      json(200, { conversation: { ...row, localTurn: { state: "unknown" } } }),
    );
    const archive = vi.fn(() => json(200, { groups: [{ conversations: [row] }], next: null }));
    stubApi({
      "GET /api/v1/orgs/o1/conversations/c1": detail,
      "GET /api/v1/orgs/o1/conversations/groups?archived=1": archive,
      "GET /api/v1/orgs/o1/conversations/groups?after=cursor&archived=1": archive,
    });
    const { qc, result } = mount(() => {
      useInvalidationStream("o1");
      return useQuery(conversationQuery("o1", "c1"));
    });
    await vi.waitFor(() => expect(result.current.data?.localTurn?.state).toBe("unknown"));
    const groups = conversationGroupsQuery("o1", { archived: true });
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await qc.fetchQuery({ ...groups, staleTime: 0 });
      });
      await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
    }
    await act(async () => {
      await qc.fetchQuery(
        moreGroupsQuery(new ObservationClock(), "o1", "1", { after: "cursor", archived: true }),
      );
    });
    expect(archive).toHaveBeenCalledTimes(3);
    expect(detail).toHaveBeenCalledTimes(1);
  });

  it("coalesces state hints for active local detail only and catches up on reconnect", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/c1": () =>
        json(200, { conversation: { kind: "external", external: { extension: "local-agents" } } }),
      "GET /api/v1/orgs/o1/conversations/c2": () => json(200, { conversation: { kind: "chat" } }),
      "GET /api/v1/orgs/o2/conversations/c3": () =>
        json(200, { conversation: { kind: "external", external: { extension: "local-agents" } } }),
    });
    const { qc } = mount(() => {
      useInvalidationStream("o1");
      useQuery(conversationQuery("o1", "c1"));
      useQuery(conversationQuery("o1", "c2"));
      useQuery(conversationQuery("o2", "c3"));
    });
    act(() => last().emit("open"));
    await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
    calls.length = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      last().emit("hint", { kind: "conversation-state" });
      last().emit("hint", { kind: "conversation-state" });
      await vi.advanceTimersByTimeAsync(HINT_COALESCE_MS);
    });
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/orgs/o1/conversations/c1"]);
    calls.length = 0;
    await act(async () => {
      last().drop();
      last().emit("open");
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/orgs/o1/conversations/c1"]);
  });

  it.each(["chat", "external"])(
    "handles a hint overtaking a first %s read without reloading native detail",
    async (kind) => {
      let resolve!: (response: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      const read = vi
        .fn()
        .mockReturnValueOnce(pending)
        .mockImplementation(() => json(200, { conversation: { kind } }));
      stubApi({ "GET /api/v1/orgs/o1/conversations/c1": read });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { result } = mount(() => {
        useInvalidationStream("o1");
        return useQuery(conversationQuery("o1", "c1"));
      });
      await act(async () => {
        last().emit("open");
        last().emit("hint", { kind: "conversation-state" });
        await vi.advanceTimersByTimeAsync(HINT_COALESCE_MS);
        resolve(
          json(200, {
            conversation: {
              kind,
              external: { extension: "local-agents" },
              localStartReview: { remainingMs: 500 },
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(read).toHaveBeenCalledTimes(kind === "external" ? 2 : 1);
      if (kind === "external") expect(result.current.data?.localStartReview).toBeUndefined();
    },
  );

  it("a conversation hint refreshes only the stream org's groups", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/groups": () => json(200, { groups: [] }),
      "GET /api/v1/orgs/o2/conversations/groups": () => json(200, { groups: [] }),
      "GET /api/v1/orgs/o2/inbox/count": () => json(200, { count: 0, more: false }),
    });
    const { qc } = mount(() => {
      useInvalidationStream("o2");
      useQuery(conversationGroupsQuery("o1", { q: "Mac" }));
      useQuery(conversationGroupsQuery("o2", { q: "Mac" }));
      usePendingApprovals("o2", true);
    });
    act(() => last().emit("open"));
    await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
    calls.length = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      last().emit("hint", { kind: "conversation-state" });
      await vi.advanceTimersByTimeAsync(HINT_COALESCE_MS);
    });
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/orgs/o2/conversations/groups?q=Mac"]);
  });

  it.each(["filtered", "default"])(
    "rejects a late stop from an inactive %s view across a conversation hint",
    async (view) => {
      const first = conversationGroupsQuery("o1", view === "default" ? {} : { q: "A" });
      const second = conversationGroupsQuery("o1", { q: "B" });
      let current = first;
      const replies: ((response: Response) => void)[] = [];
      stubApi({
        "GET /api/v1/orgs/o1/conversations/groups?q=B": () => json(200, { groups: [] }),
        "GET /api/v1/orgs/o1/conversations/groups": () =>
          new Promise<Response>((resolve) => replies.push(resolve)),
      });
      const { qc, result, rerender } = mount(() => {
        useInvalidationStream("o1");
        // The drawer observes the default groups even while disabled.
        useQuery({ ...conversationGroupsQuery("o1"), enabled: false });
        return useQuery(current);
      });
      act(() => last().emit("open"));
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      const signal = vi.mocked(fetch).mock.calls[0]?.[1]?.signal;
      current = second;
      rerender();
      await vi.waitFor(() => expect(result.current.isSuccess).toBe(true));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await act(async () => {
        last().emit("hint", { kind: "conversation-state" });
        await vi.advanceTimersByTimeAsync(HINT_COALESCE_MS);
      });
      vi.useRealTimers();
      const stopped = { id: "c", localProcess: { state: "stopped", resume: "attempt" } };
      await act(async () => replies[0]?.(json(200, { groups: [{ conversations: [stopped] }] })));
      current = first;
      rerender();
      expect(result.current.data).toBeUndefined();
      expect(signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      const fresh = { groups: [{ conversations: [{ id: "c" }] }] };
      await act(async () => replies[1]?.(json(200, fresh)));
      await vi.waitFor(() => expect(qc.getQueryData(first.queryKey)).toEqual(fresh));
    },
  );

  it("leaves an imperative More groups read to its page generation during a hint", async () => {
    let release: (response: Response) => void = () => {};
    stubApi({
      "GET /api/v1/orgs/o1/conversations/groups?after=cursor": () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    const { qc } = mount(() => useInvalidationStream("o1"));
    act(() => last().emit("open"));
    const more = qc.fetchQuery(
      moreGroupsQuery(new ObservationClock(), "o1", "1", { after: "cursor" }),
    );
    const result = expect(more).resolves.toEqual({ groups: [] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      last().emit("hint", { kind: "conversation-state" });
      await vi.advanceTimersByTimeAsync(HINT_COALESCE_MS);
    });
    vi.useRealTimers();
    release(json(200, { groups: [] }));
    await result;
  });

  it.each(["reconnect", "conversation-state", "conversation-read"])(
    "rechecks only active filtered groups on %s during the first read",
    async (trigger) => {
      const replies: ((response: Response) => void)[] = [];
      const calls = stubApi({
        "GET /api/v1/orgs/o1/conversations/groups": () =>
          new Promise<Response>((resolve) => replies.push(resolve)),
      });
      const query = conversationGroupsQuery("o1", { q: "Mac" });
      const { qc } = mount(() => {
        useInvalidationStream("o1");
        return useQuery(query);
      });
      qc.setQueryData(keys.org("o1").conversationGroups("default"), { groups: [] });
      act(() => last().emit("open"));
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      if (trigger === "reconnect") {
        act(() => last().drop());
        act(() => last().emit("open"));
      } else {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        act(() => {
          last().emit("hint", { kind: trigger });
          last().emit("hint", { kind: trigger });
          vi.advanceTimersByTime(HINT_COALESCE_MS);
        });
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      const current = { groups: [{ key: "mac", pendingActions: ["question"] }] };
      await act(async () => replies[1]?.(json(200, current)));
      await vi.waitFor(() => expect(qc.getQueryData(query.queryKey)).toEqual(current));
      await act(async () =>
        replies[0]?.(json(200, { groups: [{ key: "mac", pendingActions: ["approval"] }] })),
      );
      expect(qc.getQueryData(query.queryKey)).toEqual(current);
      expect(calls.map((c) => c.url)).toEqual(
        Array(2).fill("/api/v1/orgs/o1/conversations/groups?q=Mac"),
      );
    },
  );

  it("a superseded stream stays down until the next foreground, then reopens and refetches", () => {
    const { qc, result } = mount(() => useInvalidationStream("o1"));
    act(() => last().emit("open"));
    const first = last();
    act(() => first.emit("closed", { reason: "superseded" }));
    expect(first.closed).toBe(true);
    expect(result.current.connected).toBe(false);
    expect(live()).toHaveLength(0);
    const spy = spyInvalidate(qc);
    foreground();
    expect(live()).toHaveLength(1);
    expect(last()).not.toBe(first);
    act(() => last().emit("open"));
    expect(result.current.connected).toBe(true);
    expect(invalidated(spy)).toEqual(keysJson(kinds));
  });

  it("a foreground leaves an open stream as it is", () => {
    mount(() => useInvalidationStream("o1"));
    act(() => last().emit("open"));
    foreground();
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  // any error frame is terminal, whatever its code (a removed member's is auth.session_revoked)
  it.each(["auth.session_revoked", "org.not_found", "internal", undefined])(
    "an error frame (%s) ends the stream with no reconnect",
    (code) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { result } = mount(() => useInvalidationStream("o1"));
      act(() => last().emit("open"));
      act(() => last().emit("error", code === undefined ? "not json" : { code }));
      expect(last().closed).toBe(true);
      expect(result.current.connected).toBe(false);
      act(() => vi.advanceTimersByTime(60_000));
      expect(live()).toHaveLength(0);
      expect(FakeEventSource.instances).toHaveLength(1);
    },
  );

  it("closes the stream on unmount", () => {
    const { unmount } = mount(() => useInvalidationStream("o1"));
    unmount();
    expect(live()).toHaveLength(0);
  });
});

describe("polling while connected", () => {
  const intervalOf = (qc: QueryClient, queryKey: readonly unknown[]) =>
    qc.getQueryCache().find({ queryKey })?.observers[0]?.options.refetchInterval;

  it("the nav's inbox count and the desktop inbox poll pause while connected and resume on a drop", () => {
    const { qc } = mount(() => {
      const { connected } = useInvalidationStream("o1");
      usePendingApprovals("o1", connected);
      useShellNotifications("o1", connected);
      return connected;
    });
    const count = keys.org("o1").inboxCount();
    const inbox = keys.org("o1").inbox();
    expect(intervalOf(qc, count)).toBe(30_000);
    expect(intervalOf(qc, inbox)).toBe(30_000);
    act(() => last().emit("open"));
    expect(intervalOf(qc, count)).toBe(false);
    expect(intervalOf(qc, inbox)).toBe(false);
    act(() => last().fail());
    expect(intervalOf(qc, count)).toBe(30_000);
    expect(intervalOf(qc, inbox)).toBe(30_000);
  });
});

describe("one stream per browser per org", () => {
  it("the lock holder opens the stream and relays its state and hints to the other tab", async () => {
    installSharing();
    const a = tab();
    const b = tab();
    await settle();
    expect(FakeEventSource.instances).toHaveLength(1);
    act(() => last().emit("open"));
    await settle();
    expect(a.states.at(-1)).toBe(true);
    expect(b.states.at(-1)).toBe(true);
    act(() => last().emit("hint", { kind: "requests" }));
    await settle();
    expect(a.hints).toEqual(["requests"]);
    expect(b.hints).toEqual(["requests"]);
  });

  it("another tab takes over when the holder goes away", async () => {
    installSharing();
    const a = tab();
    const b = tab();
    await settle();
    const first = last();
    act(() => first.emit("open"));
    await settle();
    a.close();
    await settle();
    expect(first.closed).toBe(true);
    expect(live()).toHaveLength(1);
    expect(last()).not.toBe(first);
    // the follower saw the holder go down, then opens its own
    expect(b.states.at(-1)).toBe(false);
    act(() => last().emit("open"));
    await settle();
    expect(b.states.at(-1)).toBe(true);
    act(() => last().emit("hint", { kind: "inbox" }));
    expect(b.hints).toEqual(["inbox"]);
  });

  it("a follower's foreground reopens the holder's superseded stream", async () => {
    installSharing();
    tab();
    tab();
    await settle();
    act(() => last().emit("closed", { reason: "superseded" }));
    await settle();
    expect(live()).toHaveLength(0);
    // a follower in another window sends its foreground over the channel (here both tabs share
    // one window, so the message is posted as that follower would)
    const follower = new FakeChannel("cap-me-stream-o1");
    follower.postMessage({ t: "foreground" });
    await settle();
    expect(live()).toHaveLength(1);
    follower.close();
  });

  it("a relayed message that is not a known hint is dropped", async () => {
    installSharing();
    tab();
    const follower = tab();
    await settle();
    const other = new FakeChannel("cap-me-stream-o1");
    other.postMessage({ t: "hint", kind: "everything" });
    other.postMessage({ t: "hint", kind: "inbox", orgId: "o2" });
    other.postMessage({ t: "state", open: "yes" });
    await settle();
    expect(follower.hints).toEqual(["inbox"]);
    expect(follower.states.includes("yes" as unknown as boolean)).toBe(false);
    other.close();
  });

  it("falls back to a stream per tab without Web Locks", () => {
    vi.stubGlobal("BroadcastChannel", FakeChannel);
    tab();
    tab();
    expect(live()).toHaveLength(2);
  });

  it("falls back to a stream per tab without BroadcastChannel", () => {
    Object.defineProperty(navigator, "locks", { value: new FakeLocks(), configurable: true });
    vi.stubGlobal("BroadcastChannel", undefined);
    tab();
    tab();
    expect(live()).toHaveLength(2);
  });
});
