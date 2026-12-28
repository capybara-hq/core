import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, noContent, stubApi } from "./support/api";
import {
  CONV,
  ev,
  FakeEventSource,
  renderChatRoute,
  runStarted,
  snapshotDefaults,
  userMsg,
} from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { preloadRoute } from "./support/query";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({ useParams: () => ({ conversationId: "c1" }) }));

const base = "/api/v1/orgs/o1/conversations/c1";
const receipt = `${base}/read-position`;
const current = keys.org("o1").conversationGroups("default");
const other = keys.org("o2").conversationGroups("default");
const initialPath = location.href;
const disconnected = vi.fn();
let observer: unknown;
let target: Element | undefined;
let visible: (() => void) | undefined;

beforeAll(() => preloadRoute("/chat/c1"));

beforeEach(() => {
  resetNavigation("/chat/c1");
  window.history.replaceState(null, "", "/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(node: Element) {
        if (node.getAttribute("data-cap-part") !== "message.assistant") return;
        observer = this;
        target = node;
        Object.defineProperty(node, "getBoundingClientRect", {
          value: () => new DOMRect(10, 10, 100, 80),
          configurable: true,
        });
        visible = () =>
          this.cb(
            [{ target: node, isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
      }
      disconnect() {
        disconnected(this);
      }
      unobserve() {}
    },
  );
  Object.defineProperty(Element.prototype, "checkVisibility", {
    value: () => true,
    configurable: true,
  });
  Object.defineProperty(document, "elementFromPoint", { value: () => target, configurable: true });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
  cleanup();
  disconnected.mockClear();
  target = undefined;
  visible = undefined;
  history.replaceState(null, "", initialPath);
  Reflect.deleteProperty(document, "elementFromPoint");
  Reflect.deleteProperty(Element.prototype, "checkVisibility");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

async function open(
  extra: Record<string, unknown> = {},
  respond: () => Promise<Response> | Response = noContent,
) {
  const answer = (seq: number, text: string) =>
    ev(seq, "assistant_message", {
      step: seq,
      content: [{ type: "text", text }],
      stopReason: "end_turn",
    });
  const events =
    extra.kind === "external"
      ? [
          ev(1, "external_message", { messageId: "old", role: "assistant", text: "Earlier" }, null),
          ev(2, "external_message", { messageId: "new", role: "assistant", text: "Latest" }, null),
          ev(3, "external_activity", { activityId: "a1", title: "Tools", status: "done" }, null),
        ]
      : [
          userMsg(1, "Go"),
          runStarted(2),
          answer(3, "Earlier"),
          answer(4, "Latest"),
          ev(5, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 }),
        ];
  const calls = stubApi({
    ...snapshotDefaults(),
    [`GET ${base}`]: () => json(200, CONV("c1", extra)),
    [`GET ${base}/events`]: () => json(200, { events }),
    [`POST ${receipt}`]: respond,
  });
  const view = await renderChatRoute();
  await screen.findByText("Latest");
  view.client.setQueryData(current, { unread: true });
  view.client.setQueryData(other, { unread: true });
  return { ...view, writes: () => calls.filter((c) => c.url === receipt) };
}
const local = {
  kind: "external",
  agentId: null,
  deviceId: "d1",
  external: { extension: "local-agents", targetKey: "codex", label: "Codex", state: "idle" },
};
it.each([
  [{}, 4],
  [local, 2],
] as const)(
  "submits only the visible latest answer and invalidates only its owner's groups %j",
  async (extra, seq) => {
    const { client, writes, calls } = await open(extra);
    expect(calls.some((c) => c.url === receipt)).toBe(false);
    expect(writes()).toHaveLength(0);
    expect(target?.textContent).toBe("Latest");
    visible?.();
    await waitFor(() => expect(client.getQueryState(current)?.isInvalidated).toBe(true));
    expect(writes()).toHaveLength(1);
    expect(bodyOf(writes()[0])).toEqual({ seq });
    expect(client.getQueryData(current)).toEqual({ unread: true });
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  },
);
it.each([
  { accountId: "other" },
  { accountId: undefined },
  { orgId: "o2" },
  { parentConversationId: "parent" },
])("does not attach to an unverified owner thread %j", async (extra) => {
  const { writes } = await open(extra);
  expect(target).toBeUndefined();
  expect(writes()).toHaveLength(0);
});
it("ignores a late receipt after leaving the conversation", async () => {
  let finish!: (r: Response) => void;
  const held = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { client, writes, unmount } = await open({}, () => held);
  visible?.();
  await waitFor(() => expect(writes()).toHaveLength(1));
  unmount();
  history.replaceState(null, "", "/chat/other");
  await act(async () => {
    finish(noContent());
    await held;
  });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(client.getQueryState(current)?.isInvalidated).toBe(false);
});

it("keeps a failed receipt unread, then retries it on a visible reconnect", async () => {
  const respond = vi
    .fn()
    .mockReturnValueOnce(json(503, { message: "Unavailable" }))
    .mockImplementation(noContent);
  const { client, writes } = await open({}, respond);
  visible?.();
  await waitFor(() => expect(writes()).toHaveLength(1));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(client.getQueryState(current)?.isInvalidated).toBe(false);
  expect(client.getQueryData(current)).toEqual({ unread: true });
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await waitFor(() => expect(client.getQueryState(current)?.isInvalidated).toBe(true));
  expect(writes().map(bodyOf)).toEqual([{ seq: 4 }, { seq: 4 }]);
});

it("cancels a stale background warmup when a newer reply can supersede the receipt", async () => {
  const { client } = await open();
  const key = keys.org("o1").conversationGroups("another-filter");
  let release!: () => void;
  const warm = client.prefetchQuery({
    queryKey: key,
    queryFn: () =>
      new Promise((resolve) => {
        release = () => resolve({ unread: false });
      }),
  });
  expect(client.isFetching({ queryKey: key })).toBe(1);
  visible?.();
  await waitFor(() => expect(client.getQueryState(current)?.isInvalidated).toBe(true));
  client.setQueryData(key, { unread: true });
  release();
  await warm;
  expect(client.getQueryData(key)).toEqual({ unread: true });
});

it("only submits an offline view on reconnect if the reply is still visible", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const { writes, client } = await open();
  const frame = () =>
    act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
  visible?.();
  await frame();
  expect(writes()).toHaveLength(0);
  expect(client.isMutating()).toBe(0);
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  online.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  await frame();
  expect(writes()).toHaveLength(0);
  focus.mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(bodyOf(writes()[0])).toEqual({ seq: 4 });
});

it("does not invalidate another owner's groups when a reply changes hands mid-request", async () => {
  let finish!: (r: Response) => void;
  const held = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const { client, writes } = await open({}, () => held);
  const oldObserver = observer;
  visible?.();
  await waitFor(() => expect(writes()).toHaveLength(1));
  act(() => {
    client.setQueryData(
      keys.org("o1").conversation("c1").row(),
      CONV("c1", { accountId: "other" }).conversation,
    );
  });
  await waitFor(() => expect(disconnected).toHaveBeenCalledWith(oldObserver));
  await act(async () => {
    finish(noContent());
    await held;
  });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(client.getQueryState(current)?.isInvalidated).toBe(false);
});

it.each([{}, local])(
  "skips a repeat receipt already covered by the owner's list %j",
  async (extra) => {
    const { client, writes } = await open(extra);
    const row = CONV("c1", { ...extra, lastSeq: 5, unread: false }).conversation;
    client.setQueryData(current, { groups: [{ conversations: [row] }] });
    const previous = observer;
    visible?.();
    await waitFor(() => expect(disconnected).toHaveBeenCalledWith(previous));
    expect(writes()).toHaveLength(0);
    expect(client.getQueryState(current)?.isInvalidated).toBe(false);
  },
);

it.each([
  { lastSeq: 3 },
  { lastSeq: undefined },
  { unread: undefined },
  { unread: true },
  { id: "c2" },
  { orgId: "o2" },
  { accountId: "other" },
])("still submits a visible reply not covered by the owner's list %j", async (extra) => {
  const { client, writes } = await open();
  const row = CONV("c1", { lastSeq: 5, unread: false, ...extra }).conversation;
  client.setQueryData(current, { groups: [{ conversations: [row] }] });
  visible?.();
  await waitFor(() => expect(client.getQueryState(current)?.isInvalidated).toBe(true));
  expect(writes().map(bodyOf)).toEqual([{ seq: 4 }]);
});

it("does not deduplicate a receipt against an invalidated owner list", async () => {
  const { client, writes } = await open();
  const row = CONV("c1", { lastSeq: 5, unread: false }).conversation;
  client.setQueryData(current, { groups: [{ conversations: [row] }] });
  await client.invalidateQueries({ queryKey: current, refetchType: "none" });
  visible?.();
  await waitFor(() => expect(writes().map(bodyOf)).toEqual([{ seq: 4 }]));
});
