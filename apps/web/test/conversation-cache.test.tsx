// The conversation page through the query cache (web query cache spec §6): the stream appends to
// the cached log, `changed` frames invalidate their key, and a return reads only what changed.
import { type DehydratedState, hashKey, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import ChatPage from "../src/app/(app)/chat/[conversationId]/page";
import { useConversation } from "../src/components/conversation/useConversation";
import { HydrateCache } from "../src/components/HydrateCache";
import type { ConversationEvent } from "../src/lib/conversations";
import {
  appendEvents,
  CONVERSATION_SIDE_KEYS,
  conversationFollowUps,
  type EventWindow,
  eventsQuery,
  learnPeople,
  renameWithRow,
  seedNewConversation,
  toolInfoQuery,
} from "../src/lib/query/conversation";
import { keys } from "../src/lib/query/keys";
import { type Call, json, stubApi } from "./support/api";
import { draftText, typeComposer } from "./support/composer";
import {
  CONV,
  ev,
  FakeEventSource,
  permissionsView,
  renderChatRoute,
  snapshotDefaults,
  userMsg,
} from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { renderRouteEmptyCache, testQueryClient } from "./support/query";
import { pageElement } from "./support/render";
import { expectNoFirstPaintFetch } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

beforeEach(() => {
  resetNavigation("/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

const seqs = (w: EventWindow | undefined) => (w?.events ?? []).map((e) => e.seq);
const win = (events: ConversationEvent[], turnsBefore = 0): EventWindow => ({
  events,
  turnsBefore,
});
const msg = (seq: number) => ev(seq, "user_message", { content: [] }, null);

describe("appendEvents", () => {
  it("appendEvents ignores seqs it already holds and keeps order", () => {
    const qc = testQueryClient();
    const key = eventsQuery("o1", "c1").queryKey;
    qc.setQueryData(key, win([msg(1), msg(2), msg(3)]));
    const r = appendEvents(qc, "o1", "c1", [msg(3), msg(2), msg(4), msg(6), msg(5)]);
    expect(seqs(qc.getQueryData<EventWindow>(key))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.added).toBe(3);
  });

  it("appends newer events in order, once each, and keeps the list when nothing is new", () => {
    const qc = testQueryClient();
    const key = eventsQuery("o1", "c1").queryKey;
    qc.setQueryData(key, win([msg(1)]));
    expect(appendEvents(qc, "o1", "c1", [msg(3), msg(2), msg(3)]).added).toBe(2);
    const list = qc.getQueryData<EventWindow>(key);
    expect(seqs(list)).toEqual([1, 2, 3]);
    expect(appendEvents(qc, "o1", "c1", [msg(2)]).added).toBe(0);
    expect(qc.getQueryData<EventWindow>(key)).toBe(list);
  });

  it("does nothing while the log is not cached", () => {
    const qc = testQueryClient();
    expect(appendEvents(qc, "o1", "c1", [msg(1)]).added).toBe(0);
    expect(qc.getQueryData(eventsQuery("o1", "c1").queryKey)).toBeUndefined();
  });
});

describe("learnPeople", () => {
  const key = eventsQuery("o1", "c1").queryKey;
  const stopped = (seq: number, by: string) =>
    ev(seq, "run_aborted", { byAccountId: by, reason: "user" }, "r1");
  const bo = { id: "a2", name: "Bo", avatarUrl: null };

  it("reads an unknown account a streamed event names, through that one event's people", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/c1/events": () =>
        json(200, { events: [stopped(3, "a2")], people: { a2: bo } }),
    });
    const qc = testQueryClient();
    qc.setQueryData(key, { ...win([msg(1), msg(2)]), people: {} });
    await learnPeople(qc, "o1", "c1", stopped(3, "a2"));
    expect(calls.map((c) => c.url)).toEqual([
      "/api/v1/orgs/o1/conversations/c1/events?after=2&limit=1",
    ]);
    expect(qc.getQueryData<EventWindow>(key)?.people).toEqual({ a2: bo });
  });

  it("reads the author of a streamed message and whom a streamed approval is for", async () => {
    let reads = 0;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/c1/events": () =>
        json(200, {
          events: [],
          people: reads++ === 0 ? { a2: bo } : { a3: { ...bo, id: "a3" } },
        }),
    });
    const qc = testQueryClient();
    qc.setQueryData(key, { ...win([msg(1)]), people: {} });
    await learnPeople(qc, "o1", "c1", userMsg(2, "hi", { authorAccountId: "a2" }));
    expect(Object.keys(qc.getQueryData<EventWindow>(key)?.people ?? {})).toContain("a2");
    await learnPeople(qc, "o1", "c1", ev(3, "approval_requested", { requestedFor: "a3" }, "r1"));
    expect(calls).toHaveLength(2);
    expect(Object.keys(qc.getQueryData<EventWindow>(key)?.people ?? {}).sort()).toEqual([
      "a2",
      "a3",
    ]);
  });

  it("reads an unknown account once while its read runs, and again after it ends", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const calls = stubApi({
      "GET /api/v1/orgs/o1/conversations/c1/events": async () => {
        await gate;
        return json(200, { events: [], people: {} });
      },
    });
    const qc = testQueryClient();
    qc.setQueryData(key, { ...win([msg(1)]), people: {} });
    const first = learnPeople(qc, "o1", "c1", stopped(2, "a2"));
    // a second frame naming the same id while the read runs triggers nothing
    await learnPeople(qc, "o1", "c1", stopped(3, "a2"));
    expect(calls).toHaveLength(1);
    // another conversation's read of the same id is its own
    qc.setQueryData(eventsQuery("o1", "c2").queryKey, { ...win([msg(1)]), people: {} });
    const other = stubApi({
      "GET /api/v1/orgs/o1/conversations/c1/events": async () => {
        await gate;
        return json(200, { events: [], people: {} });
      },
      "GET /api/v1/orgs/o1/conversations/c2/events": () => json(200, { events: [], people: {} }),
    });
    await learnPeople(qc, "o1", "c2", stopped(2, "a2"));
    expect(other.map((c) => c.url.split("?")[0])).toEqual([
      "/api/v1/orgs/o1/conversations/c2/events",
    ]);
    release();
    await first;
    // the read ended without naming a2 (departed): a later frame may read again
    const again = stubApi({
      "GET /api/v1/orgs/o1/conversations/c1/events": () => json(200, { events: [], people: {} }),
    });
    await learnPeople(qc, "o1", "c1", stopped(4, "a2"));
    expect(again).toHaveLength(1);
  });

  it("reads nothing for a known account or a window no read filled", async () => {
    const calls = stubApi({});
    const qc = testQueryClient();
    qc.setQueryData(key, { ...win([msg(1)]), people: { a2: bo } });
    await learnPeople(qc, "o1", "c1", stopped(2, "a2"));
    qc.setQueryData(key, win([msg(1)]));
    await learnPeople(qc, "o1", "c1", stopped(2, "a9"));
    expect(calls).toEqual([]);
  });
});

describe("a later hydration of a log the stream appended to", () => {
  const key = eventsQuery("o1", "c1").queryKey;
  /** A server render's state holding `seqs` for c1's log, read after the cached one. */
  const later = (seqs: number[]): DehydratedState => ({
    mutations: [],
    queries: [
      {
        queryKey: key,
        queryHash: hashKey(key),
        dehydratedAt: Date.now() + 60_000,
        state: {
          data: win(seqs.map(msg)),
          dataUpdateCount: 1,
          dataUpdatedAt: Date.now() + 60_000,
          error: null,
          errorUpdateCount: 0,
          errorUpdatedAt: 0,
          fetchFailureCount: 0,
          fetchFailureReason: null,
          fetchMeta: null,
          isInvalidated: false,
          status: "success",
          fetchStatus: "idle",
        },
      },
    ],
  });
  const hydrateInto = async (qc: ReturnType<typeof testQueryClient>, state: DehydratedState) => {
    const view = render(
      <QueryClientProvider client={qc}>
        <HydrateCache state={state}>
          <p>page</p>
        </HydrateCache>
      </QueryClientProvider>,
    );
    await act(() => new Promise((r) => setTimeout(r, 20)));
    view.unmount();
  };

  it("an older server list never drops what the stream appended", async () => {
    const qc = testQueryClient();
    qc.setQueryData(key, win([1, 2, 3, 4, 5].map(msg)));
    await hydrateInto(qc, later([1, 2, 3]));
    expect(seqs(qc.getQueryData<EventWindow>(key))).toEqual([1, 2, 3, 4, 5]);
  });

  it("a longer server list adds its new events", async () => {
    const qc = testQueryClient();
    qc.setQueryData(key, win([1, 2, 3, 4, 5].map(msg)));
    await hydrateInto(qc, later([1, 2, 3, 4, 5, 6]));
    expect(seqs(qc.getQueryData<EventWindow>(key))).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("conversation query keys", () => {
  it("tool info holds its keys sorted: the same set is one key", () => {
    expect(toolInfoQuery("o1", "c1", ["b", "a"]).queryKey).toEqual(
      toolInfoQuery("o1", "c1", ["a", "b"]).queryKey,
    );
  });

  it("the side keys are the conversation's pieces outside the log, scoped to the org", () => {
    const side = CONVERSATION_SIDE_KEYS("o1", "c1");
    for (const k of side) expect(k.slice(0, 2)).toEqual(["org", "o1"]);
    expect(side).toContainEqual(keys.org("o1").conversation("c1").queue());
    expect(side).toContainEqual(keys.org("o1").conversation("c1").row());
    expect(side).not.toContainEqual(keys.org("o1").conversation("c1").events());
  });
});

describe("useConversation and the cache", () => {
  const BASE = "/api/v1/orgs/o1/conversations/c1";
  /** The latest render's state (to send from a test). */
  let latest: ReturnType<typeof useConversation> | undefined;
  function Probe() {
    const c = useConversation("o1", "c1");
    latest = c;
    return (
      <>
        <p data-testid="seqs">{c.events.map((e) => e.seq).join(",")}</p>
        <p data-testid="title">{c.conversation?.title ?? "untitled"}</p>
      </>
    );
  }
  /** A client holding c1's row (`title`) and its log `[1, 2]`, as a first load leaves it. */
  function cached(title: string | null = "Kept") {
    const qc = testQueryClient();
    qc.setQueryData(eventsQuery("o1", "c1").queryKey, win([userMsg(1, "hi"), userMsg(2, "there")]));
    qc.setQueryData(keys.org("o1").conversation("c1").row(), CONV("c1", { title }).conversation);
    return qc;
  }
  const mount = (qc: ReturnType<typeof testQueryClient>) =>
    render(
      <QueryClientProvider client={qc}>
        <NextIntlClientProvider locale="en" messages={en}>
          <Probe />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
  const sideKeys = (qc: ReturnType<typeof testQueryClient>) => {
    const spy = vi.spyOn(qc, "invalidateQueries");
    return () => spy.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
  };

  it("the stream opens from the cached last seq and appends to the cached log", async () => {
    stubApi({ [`GET ${BASE}`]: () => new Response(JSON.stringify(CONV("c1"))) });
    const qc = cached();
    const view = mount(qc);
    expect(FakeEventSource.instances.map((e) => e.url)).toEqual([`${BASE}/stream?after=2`]);
    act(() => FakeEventSource.instances[0]?.emit("event", userMsg(3, "more")));
    expect(seqs(qc.getQueryData<EventWindow>(eventsQuery("o1", "c1").queryKey))).toEqual([1, 2, 3]);
    expect(view.getByTestId("seqs").textContent).toBe("1,2,3");
  });

  it("returning to a named conversation within 30 s with no new event reads nothing but the stream", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = stubApi({});
    const qc = cached();
    mount(qc).unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    const invalidated = sideKeys(qc);
    mount(qc);
    act(() => FakeEventSource.instances[1]?.emit("open"));
    expect(FakeEventSource.instances.map((e) => e.url)).toEqual([
      `${BASE}/stream?after=2`,
      `${BASE}/stream?after=2`,
    ]);
    expect(calls).toEqual([]);
    expect(invalidated()).toEqual([]);
  });

  it("a catch-up that delivers an event invalidates the side keys, once per open", async () => {
    stubApi({});
    const qc = cached();
    const invalidated = sideKeys(qc);
    mount(qc);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => {
      es.emit("open");
      es.emit("event", userMsg(3, "while away"));
      es.emit("event", userMsg(4, "and more"));
    });
    const side = CONVERSATION_SIDE_KEYS("o1", "c1").map((k) => JSON.stringify(k));
    expect(invalidated()).toEqual(side);
  });

  it("a lost send response applies a missed approval update exactly once across SSE replay", async () => {
    const update = ev(4, "approval_updated", { approvalId: "ap1", callId: "k1" });
    stubApi({
      [`POST ${BASE}/messages`]: () => {
        throw new TypeError("Disconnected");
      },
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [userMsg(3, "sent", { clientMessageId: "id1" }), update],
        }),
    });
    const qc = cached();
    const approval = keys.org("o1").approval("ap1");
    qc.setQueryData(approval, { id: "ap1" });
    mount(qc);
    await act(async () => {
      expect(await latest?.send({ text: "sent", clientMessageId: "id1" })).toEqual({ ok: true });
    });
    expect(qc.getQueryState(approval)?.isInvalidated).toBe(true);
    qc.setQueryData(approval, { id: "ap1" });
    act(() => FakeEventSource.instances[0]?.emit("event", update));
    expect(qc.getQueryState(approval)?.isInvalidated).toBe(false);
  });

  it.each([false, true])(
    "refreshes pending labels on closure without a phase change and ignores replay (gap: %s)",
    async (gap) => {
      stubApi({ [`GET ${BASE}`]: () => json(200, CONV("c1")) });
      const qc = cached();
      const groups = keys.org("o1").conversationGroups("default");
      const other = keys.org("o2").conversationGroups("default");
      qc.setQueryData(groups, {});
      qc.setQueryData(other, {});
      const view = mount(qc);
      if (gap) {
        act(() => {
          appendEvents(qc, "o1", "c1", [userMsg(4, "ahead")]);
        });
        await view.findByText("1,2,4");
      }
      const event = ev(
        3,
        "external_request_closed",
        { requestId: "req1", reason: "expired" },
        null,
      );
      const es = FakeEventSource.instances[0] as FakeEventSource;
      act(() => es.emit("event", event));
      await vi.waitFor(() => expect(qc.getQueryState(groups)?.isInvalidated).toBe(true));
      expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
      qc.setQueryData(groups, {});
      act(() => es.emit("event", event));
      expect(qc.getQueryState(groups)?.isInvalidated).toBe(false);
    },
  );

  it("approval_updated makes the approval's read stale (its card reads it again)", async () => {
    stubApi({ [`GET ${BASE}`]: () => new Response(JSON.stringify(CONV("c1"))) });
    const qc = cached();
    const approval = keys.org("o1").approval("ap1");
    qc.setQueryData(approval, { id: "ap1" });
    mount(qc);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("event", ev(3, "approval_updated", { approvalId: "ap1", callId: "k1" })));
    expect(qc.getQueryState(approval)?.isInvalidated).toBe(true);
  });

  it("a seeded new conversation reads no queue or files when its run's events arrive, only its title (send spec 2.1)", async () => {
    const calls = stubApi({
      [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Generated early" })),
    });
    const qc = testQueryClient();
    seedNewConversation(qc, "o1", CONV("c1", { title: null }).conversation as never, {
      event: userMsg(1, "start"),
      events: [userMsg(1, "start")],
    });
    const invalidated = sideKeys(qc);
    const view = mount(qc);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    expect(es.url).toBe(`${BASE}/stream?after=1`);
    // the stream opens and replays what the run wrote since the answer: not a catch-up
    act(() => {
      es.emit("open");
      es.emit("event", ev(2, "run_started", {}, null));
      es.emit("event", userMsg(3, "more"));
    });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(view.getByTestId("seqs").textContent).toBe("1,2,3");
    // a quick run's title is often generated before the stream opened: the row is read once
    await vi.waitFor(() => expect(view.getByTestId("title").textContent).toBe("Generated early"));
    expect(calls.map((c) => c.url)).toEqual([BASE]);
    // no side key: only the sidebar's groups, for the title found
    expect(invalidated()).toEqual([JSON.stringify(keys.org("o1").conversationGroupsAll())]);
  });

  it("a seeded conversation's later reconnect catches up as usual", async () => {
    stubApi({});
    const qc = testQueryClient();
    seedNewConversation(qc, "o1", CONV("c1", { title: null }).conversation as never, {
      event: userMsg(1, "start"),
      events: [userMsg(1, "start")],
    });
    const invalidated = sideKeys(qc);
    mount(qc);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => {
      es.emit("open");
      es.emit("event", ev(2, "run_started", {}, null));
    });
    expect(invalidated()).toEqual([]);
    // the connection drops and the browser reconnects: what it missed may include side changes
    act(() => {
      es.emit("open");
      es.emit("event", userMsg(3, "while away"));
    });
    const side = CONVERSATION_SIDE_KEYS("o1", "c1").map((k) => JSON.stringify(k));
    expect(invalidated()).toEqual(side);
  });

  it("a title generated before the stream opened appears without a navigation, in the sidebar too", async () => {
    const calls = stubApi({
      [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Generated early" })),
    });
    const qc = cached(null);
    const invalidated = sideKeys(qc);
    const view = mount(qc);
    expect(view.getByTestId("title").textContent).toBe("untitled");
    // generated (and its `changed: title` sent) before the stream was open
    act(() => FakeEventSource.instances[0]?.emit("open"));
    await vi.waitFor(() => expect(view.getByTestId("title").textContent).toBe("Generated early"));
    // the sidebar's groups missed the frame as well: they are read again
    await vi.waitFor(() =>
      expect(invalidated()).toContainEqual(JSON.stringify(keys.org("o1").conversationGroupsAll())),
    );
    // once per mount: a reconnect of the same page reads nothing more
    act(() => FakeEventSource.instances[0]?.emit("open"));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(calls.map((c) => c.url)).toEqual([BASE]);
  });

  it("a changed title reads the row, and the sidebar's groups only when the title is new", async () => {
    let title = "Kept";
    const calls = stubApi({ [`GET ${BASE}`]: () => json(200, CONV("c1", { title })) });
    const qc = cached("Kept");
    const invalidated = sideKeys(qc);
    const view = mount(qc);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const groups = JSON.stringify(keys.org("o1").conversationGroupsAll());
    // the page already shows this title (the person's own rename): no second groups read
    act(() => es.emit("changed", { what: "title" }));
    await vi.waitFor(() => expect(calls.map((c) => c.url)).toEqual([BASE]));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(invalidated()).not.toContainEqual(groups);
    // a title set elsewhere: the row and the groups follow
    title = "Renamed elsewhere";
    act(() => es.emit("changed", { what: "title" }));
    await vi.waitFor(() => expect(view.getByTestId("title").textContent).toBe("Renamed elsewhere"));
    await vi.waitFor(() => expect(invalidated()).toContainEqual(groups));
  });

  it("a person's own send after an idle open is no catch-up: no side keys are read", async () => {
    stubApi({ [`POST ${BASE}/messages`]: () => json(202, { event: userMsg(3, "mine") }) });
    const qc = cached();
    const invalidated = sideKeys(qc);
    mount(qc);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("open"));
    await act(async () => {
      await latest?.send({ text: "mine", clientMessageId: "m1" });
    });
    act(() => {
      es.emit("event", userMsg(3, "mine"));
      es.emit("event", ev(4, "run_started", { agentVersion: 1, model: null }, "r1"));
    });
    // (the run starting tells the sidebar; nothing outside the log is read)
    const side = new Set(CONVERSATION_SIDE_KEYS("o1", "c1").map((k) => JSON.stringify(k)));
    expect(invalidated().filter((k) => side.has(k))).toEqual([]);
  });

  it("a return after the log was dropped (gc) resumes after the log read whole, not the old point", async () => {
    const all = [1, 2, 3, 4, 5].map((n) => userMsg(n, `m${n}`));
    stubApi({ [`GET ${BASE}/events`]: () => json(200, { events: all }) });
    const qc = cached();
    const first = mount(qc);
    act(() => FakeEventSource.instances[0]?.emit("event", userMsg(3, "m3")));
    first.unmount();
    qc.removeQueries({ queryKey: eventsQuery("o1", "c1").queryKey });
    const again = mount(qc);
    await vi.waitFor(() => expect(again.getByTestId("seqs").textContent).toBe("1,2,3,4,5"));
    expect(FakeEventSource.instances.at(-1)?.url).toBe(`${BASE}/stream?after=5`);
  });

  it("a changed frame for files invalidates only files", async () => {
    stubApi({});
    const qc = cached();
    const invalidated = sideKeys(qc);
    mount(qc);
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "files" }));
    expect(invalidated()).toEqual([JSON.stringify(keys.org("o1").conversation("c1").files())]);
  });

  it("a stream given up reopens after what it delivered, not after a sent message's seq", async () => {
    stubApi({ [`GET ${BASE}`]: () => new Response(JSON.stringify(CONV("c1"))) });
    const qc = cached();
    mount(qc);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() =>
      es.emit(
        "event",
        ev(3, "model_call", {
          step: 0,
          provider: "p",
          model: "m",
          request: { absorbedUpToSeq: 3, tools: [] },
        }),
      ),
    );
    // a send's answer lands in the log before the stream delivers 4..8
    act(() => void appendEvents(qc, "o1", "c1", [userMsg(9, "sent")]));
    act(() => es.giveUp());
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
    expect(FakeEventSource.instances[1]?.url).toBe(`${BASE}/stream?after=3`);
  });
});

describe("the conversation page from the cache", () => {
  const BASE = "/api/v1/orgs/o1/conversations/c1";
  const gets = (calls: Call[]) =>
    calls.filter((c) => c.method === "GET").map((c) => c.url.split("?")[0]);
  const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
  /** The page's reads, answered as {@link snapshotDefaults} does, with c1's log `[1]`. */
  const routes = (extra: Record<string, (c: Call) => Response> = {}) => ({
    ...snapshotDefaults("c1"),
    [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Kept" })),
    [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
    ...extra,
  });

  it("chat page: a first render from the hydrated cache makes no browser read", async () => {
    const calls = stubApi({});
    await renderChatRoute({ routes: routes() });
    expect(screen.getByText("hi")).toBeTruthy();
    await settle();
    expect(calls).toEqual([]);
    expect(document.querySelector("[aria-busy='true']")).toBeNull();
  });

  it("chat page: an empty cache shows the template's loading state, then the data", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/chat/c1", {
      ...routes(),
      [`GET ${BASE}/events`]: async () => {
        await held;
        return json(200, { events: [userMsg(1, "hi")] });
      },
    });
    // the gate's `/me` and readiness are cached on a client navigation; here they load first
    const page = await vi.waitFor(() => {
      const el = document.querySelector('[data-template="ConversationPage"]');
      if (el === null) throw new Error("no page yet");
      return el as HTMLElement;
    });
    expect(page.querySelector("[aria-busy='true']")).not.toBeNull();
    // the composer is real while the thread loads: it can be typed in, not sent from
    const box = screen.getByLabelText(en.chat.inputLabel, { selector: "[contenteditable]" });
    typeComposer("early", box);
    const send = screen.getByRole("button", { name: en.chat.send, hidden: true });
    expect(send).toHaveProperty("disabled", true);
    expect(screen.queryByText("hi")).toBeNull();
    await act(async () => release());
    expect(await screen.findByText("hi")).toBeTruthy();
    await vi.waitFor(() => expect(page.querySelector("[aria-busy='true']")).toBeNull());
    // the draft stayed and can be sent now
    expect(draftText(box)).toBe("early");
    expect(screen.getByRole("button", { name: en.chat.send, hidden: true })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("returning within 30 s with no new event reads only the stream", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = stubApi({});
    const view = await renderChatRoute({ routes: routes() });
    expect(FakeEventSource.instances.map((e) => e.url)).toEqual([`${BASE}/stream?after=1`]);
    const page = await ChatPage({ params: Promise.resolve({ conversationId: "c1" }) });
    // away (another page), then back at +10 s
    view.rerender(pageElement(<p>elsewhere</p>, { locale: "en" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    view.rerender(pageElement(page, { locale: "en" }));
    expect(await screen.findByText("hi")).toBeTruthy();
    act(() => FakeEventSource.instances[1]?.emit("open"));
    await settle();
    expect(FakeEventSource.instances.map((e) => e.url)).toEqual([
      `${BASE}/stream?after=1`,
      `${BASE}/stream?after=1`,
    ]);
    expect(calls).toEqual([]);
  });

  it("returning with a new event refetches the side pieces", async () => {
    window.history.replaceState(null, "", "/chat/c1#properties");
    const calls = stubApi(routes());
    const view = await renderChatRoute({ routes: routes() });
    const page = await ChatPage({ params: Promise.resolve({ conversationId: "c1" }) });
    view.rerender(pageElement(<p>elsewhere</p>, { locale: "en" }));
    view.rerender(pageElement(page, { locale: "en" }));
    await screen.findByText("hi");
    const es = FakeEventSource.instances[1] as FakeEventSource;
    act(() => {
      es.emit("open");
      es.emit("event", userMsg(2, "while away"));
    });
    expect(await screen.findByText("while away")).toBeTruthy();
    await vi.waitFor(() =>
      expect(gets(calls).sort()).toEqual(
        // the owner's permissions too: a profile change while away
        [BASE, `${BASE}/files`, `${BASE}/queue`, `${BASE}/device`, `${BASE}/permissions`].sort(),
      ),
    );
    window.history.replaceState(null, "", "/");
  });

  it("a changed frame for files reads only the files", async () => {
    const calls = stubApi(routes());
    await renderChatRoute({ routes: routes() });
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "files" }));
    await vi.waitFor(() => expect(gets(calls)).toEqual([`${BASE}/files`]));
    await settle();
    expect(gets(calls)).toEqual([`${BASE}/files`]);
  });

  it("continuing paused leftover messages invalidates the queue", async () => {
    const queued = {
      id: "q1",
      text: "queued",
      files: [],
      attachments: [],
      clientMessageId: "x",
      createdAt: "2026-10-26T06:00:00.000Z",
      position: 1,
    };
    let paused = true;
    const extra = {
      [`GET ${BASE}/queue`]: () => json(200, { items: [queued], paused }),
      [`POST ${BASE}/queue/resume`]: () => {
        paused = false;
        return json(202, {});
      },
    };
    const calls = stubApi(routes(extra));
    await renderChatRoute({ routes: routes(extra) });
    expect(await screen.findByText("queued")).toBeTruthy();
    act(() => {
      screen.getByRole("button", { name: "Continue sending" }).click();
    });
    await vi.waitFor(() => expect(gets(calls)).toEqual([`${BASE}/queue`]));
    await vi.waitFor(() =>
      expect(screen.queryByRole("button", { name: "Continue sending" })).toBeNull(),
    );
  });
});

describe("renameWithRow (the optimistic rename both the title bar and the sidebar use)", () => {
  const rowKey = keys.org("o1").conversation("c1").row();
  const URL = "PATCH /api/v1/orgs/o1/conversations/c1";

  it("the cached row takes the title first; the answer replaces it", async () => {
    stubApi({ [URL]: () => json(200, CONV("c1", { title: "New", titleSource: "manual" })) });
    const qc = testQueryClient();
    qc.setQueryData(rowKey, CONV("c1", { title: "Old" }).conversation);
    const p = renameWithRow(qc, "o1", "c1", "New");
    await vi.waitFor(() => expect(qc.getQueryData<{ title: string }>(rowKey)?.title).toBe("New"));
    await expect(p).resolves.toMatchObject({ title: "New", titleSource: "manual" });
    expect(qc.getQueryData(rowKey)).toMatchObject({ title: "New", titleSource: "manual" });
  });

  it("a failed PATCH restores the row as it was and rejects", async () => {
    let fail: () => void = () => {};
    const failed = new Promise<void>((r) => {
      fail = r;
    });
    stubApi({
      [URL]: async () => {
        await failed;
        return json(500, { error: { code: "internal", message: "x" } });
      },
    });
    const qc = testQueryClient();
    const before = CONV("c1", { title: "Old" }).conversation;
    qc.setQueryData(rowKey, before);
    const p = renameWithRow(qc, "o1", "c1", "New");
    await vi.waitFor(() => expect(qc.getQueryData<{ title: string }>(rowKey)?.title).toBe("New"));
    fail();
    await expect(p).rejects.toMatchObject({ status: 500 });
    expect(qc.getQueryData(rowKey)).toEqual(before);
  });

  it("a row not cached is left alone", async () => {
    stubApi({ [URL]: () => json(200, CONV("c1", { title: "New" })) });
    const qc = testQueryClient();
    await renameWithRow(qc, "o1", "c1", "New");
    expect(qc.getQueryData(rowKey)).toBeUndefined();
  });
});

describe("owner permission prefetch", () => {
  const base = "/api/v1/orgs/o1/conversations/c1";
  it("hydrates the authoritative owner view before first paint", async () => {
    const browser = expectNoFirstPaintFetch();
    const permission = permissionsView();
    const result = await renderChatRoute({
      routes: {
        [`GET ${base}`]: () => json(200, CONV()),
        [`GET ${base}/events`]: () => json(200, { events: [] }),
        [`GET ${base}/permissions`]: () => json(200, permission),
      },
    });
    expect(result.calls.filter((c) => c.url === `${base}/permissions`)).toHaveLength(1);
    expect(result.client.getQueryData(["org", "o1", "conversation", "c1", "permissions"])).toEqual(
      permission,
    );
    expect(browser).toEqual([]);
  });

  it("hydrates a refused owner read as an error without first-paint retries or invented data", async () => {
    const browser = expectNoFirstPaintFetch();
    const result = await renderChatRoute({
      routes: {
        [`GET ${base}`]: () => json(200, CONV()),
        [`GET ${base}/events`]: () => json(200, { events: [] }),
        [`GET ${base}/permissions`]: () =>
          json(403, { error: { code: "forbidden", message: "No access" } }),
      },
    });
    const state = result.client.getQueryState(["org", "o1", "conversation", "c1", "permissions"]);
    expect(state?.status).toBe("error");
    expect(state?.error).toMatchObject({ status: 403, code: "forbidden" });
    expect(state?.data).toBeUndefined();
    expect(result.calls.filter((c) => c.url.endsWith("/permissions"))).toHaveLength(1);
    expect(browser).toEqual([]);
  });

  it.each([
    ["viewer", "a2", "a1"],
    ["unknown owner", undefined, "a1"],
    ["unknown session", "a1", undefined],
    ["both unknown", undefined, undefined],
  ])("%s never schedules an owner permission read", (_name, owner, session) => {
    const reads = conversationFollowUps(
      "o1",
      "c1",
      [],
      CONV("c1", { accountId: owner }).conversation,
      session,
    );
    expect(reads.map((r) => r.queryKey)).not.toContainEqual([
      "org",
      "o1",
      "conversation",
      "c1",
      "permissions",
    ]);
  });
});

describe("owner permission read boundaries through the actual route", () => {
  const base = "/api/v1/orgs/o1/conversations/c1";
  it.each([
    { label: "viewer", accountId: "a2" },
    { label: "unknown owner", accountId: undefined },
  ])("$label makes zero owner permission requests", async ({ accountId }) => {
    const browser = expectNoFirstPaintFetch();
    const result = await renderChatRoute({
      routes: {
        [`GET ${base}`]: () => json(200, CONV("c1", { accountId })),
        [`GET ${base}/events`]: () => json(200, { events: [] }),
        [`GET ${base}/permissions`]: () => {
          throw new Error("Forbidden owner read");
        },
      },
    });
    expect(result.calls.filter((c) => c.url.endsWith("/permissions"))).toEqual([]);
    expect(
      result.client.getQueryData(["org", "o1", "conversation", "c1", "permissions"]),
    ).toBeUndefined();
    expect(browser).toEqual([]);
  });

  it("an owned child hydrates the root's direct inherited view", async () => {
    const browser = expectNoFirstPaintFetch();
    const permission = permissionsView({ rootConversationId: "root", revision: 7 });
    const result = await renderChatRoute({
      routes: {
        [`GET ${base}`]: () => json(200, CONV("c1", { parentConversationId: "root" })),
        [`GET ${base}/events`]: () => json(200, { events: [] }),
        [`GET ${base}/permissions`]: () => json(200, permission),
      },
    });
    expect(result.calls.filter((c) => c.url.endsWith("/permissions")).map((c) => c.url)).toEqual([
      `${base}/permissions`,
    ]);
    expect(result.client.getQueryData(["org", "o1", "conversation", "c1", "permissions"])).toEqual(
      permission,
    );
    expect(result.calls.some((c) => c.url.includes("/conversations/root"))).toBe(false);
    // after the first paint, the owner child's root subscription reads only the root's row (its
    // cursor; Task 10D), never the root's log
    expect(browser.map((c) => c.url)).toEqual(["/api/v1/orgs/o1/conversations/root"]);
  });

  it("an owned scheduled conversation still schedules its supported owner GET", async () => {
    const client = testQueryClient();
    const permission = permissionsView();
    const calls = stubApi({ [`GET ${base}/permissions`]: () => json(200, permission) });
    const queries = conversationFollowUps(
      "o1",
      "c1",
      [],
      CONV("c1", { automationId: "schedule-1" }).conversation,
      "a1",
    );
    const read = queries.find((q) => q.queryKey?.at(-1) === "permissions");
    expect(read).toBeDefined();
    if (read) await client.fetchQuery(read);
    expect(calls.map((c) => [c.method, c.url])).toEqual([["GET", `${base}/permissions`]]);
    expect(client.getQueryData(["org", "o1", "conversation", "c1", "permissions"])).toEqual(
      permission,
    );
  });
});

describe("external conversation detail after summary writes", () => {
  const path = "/api/v1/orgs/o1/conversations/c1";
  const rowKey = keys.org("o1").conversation("c1").row();
  const external = {
    extension: "local-agents",
    targetKey: "codex",
    label: "Codex",
    icon: null,
    state: "idle",
  };
  const summary = CONV("c1", { kind: "external", title: "Already named", agentId: null, external });
  const detail = {
    conversation: {
      ...summary.conversation,
      external: {
        ...external,
        model: "locked",
        effort: "high",
        modeRevision: 8,
        unconfirmedMode: "review",
      },
    },
  };
  it("reads first-send owner detail with a title and no stream", async () => {
    const qc = testQueryClient();
    stubApi({ [`GET ${path}`]: () => json(200, detail) });
    const event = ev(
      1,
      "external_user_message",
      { messageId: "u", text: "hi", interrupt: false, deliverySeq: 1 },
      null,
    );
    seedNewConversation(qc, "o1", summary.conversation as never, { event, events: [event] });
    await vi.waitFor(() => expect(qc.getQueryData(rowKey)).toEqual(detail.conversation));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
  it.each(["Proposed", "Newer"])(
    "a failed rename preserves a concurrent revocation and any newer title (%s)",
    async (title) => {
      const qc = testQueryClient();
      qc.setQueryData(rowKey, {
        ...summary.conversation,
        title: "Old",
        external: { ...external, modeRevision: 7, mode: "review" },
      });
      stubApi({
        [`PATCH ${path}`]: () => {
          expect(qc.getQueryData(rowKey)).toMatchObject({ title: "Proposed" });
          qc.setQueryData(rowKey, { ...detail.conversation, title });
          return json(500, { error: { code: "internal", message: "Rename failed" } });
        },
      });
      await expect(renameWithRow(qc, "o1", "c1", "Proposed")).rejects.toMatchObject({
        status: 500,
      });
      expect(qc.getQueryData(rowKey)).toEqual({
        ...detail.conversation,
        title: title === "Proposed" ? "Old" : title,
      });
    },
  );
  it("reads fresh owner detail after a rename without relying on a stream hint", async () => {
    const qc = testQueryClient();
    qc.setQueryData(rowKey, {
      ...detail.conversation,
      title: "Old",
      external: { ...detail.conversation.external, modeRevision: 7 },
    });
    stubApi({
      [`PATCH ${path}`]: () => json(200, summary),
      [`GET ${path}`]: () => json(200, detail),
    });
    await renameWithRow(qc, "o1", "c1", "Already named");
    await vi.waitFor(() => expect(qc.getQueryData(rowKey)).toEqual(detail.conversation));
  });
});
