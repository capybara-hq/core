import { QueryObserver } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import ChatPage from "../src/app/(app)/chat/[conversationId]/page";
import { useMessageRecovery } from "../src/components/conversation/conversation-view/useMessageRecovery";
import { navigateBrowser } from "../src/lib/browser";
import { clearDirectDrafts, directDraftKey, readDirectDraft } from "../src/lib/direct-draft";
import { keys } from "../src/lib/query/keys";
import { conversationGroupsQuery } from "../src/lib/query/shell";
import { broadcastSession } from "../src/lib/session-sync";
import * as uploads from "../src/lib/uploads";
import { bodyOf, type Call, json, kernelPage, lastStubRoutes, stubApi } from "./support/api";
import { draftText, pressComposer, sendComposer, typeComposer } from "./support/composer";
import {
  AGENTS,
  CONV,
  DEVICES,
  ENV_SANDBOX,
  envView,
  ev,
  FakeEventSource,
  LIMITS,
  MODELS,
  noProjects,
  renderChatRoute,
  runStarted,
  snapshotDefaults,
  userMsg,
} from "./support/conversation";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { currentPageClient, ME, pageElement } from "./support/render";
import { expectNoFirstPaintFetch, onServer } from "./support/server";
import { NOT_READY, renderFrame, shellOf } from "./support/shell";
import { stubPointer } from "./support/width";

const params = { conversationId: "c1" };
const search = new URLSearchParams();
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("../src/lib/browser", () => ({ navigateBrowser: vi.fn() }));
vi.mock("next/navigation", () => ({
  useParams: () => params,
  useSearchParams: () => search,
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const BASE = "/api/v1/orgs/o1/conversations/c1";

/** The page's background reads, plus `extra`. */
function api(extra: Record<string, (c: Call) => Response | Promise<Response>>, id = "c1") {
  const base = `/api/v1/orgs/o1/conversations/${id}`;
  return stubApi({
    [`GET ${base}`]: () => json(200, CONV(id)),
    "GET /api/v1/orgs/o1/agents": () => json(200, AGENTS),
    "GET /api/v1/orgs/o1/models": () => json(200, MODELS),
    [`GET ${base}/queue`]: () => json(200, { items: [], paused: false }),
    [`GET ${base}/tools`]: () => json(200, { tools: [] }),
    [`GET ${base}/files`]: () => json(200, { files: [], next: null }),
    "GET /api/v1/orgs/o1/ui/contributions": () => json(200, { items: [] }),
    "GET /api/v1/orgs/o1/files/limits": () => json(200, LIMITS),
    ...extra,
  });
}

const renderChat = (locale: "zh" | "en" = "en") => renderChatRoute({ locale });

/**
 * Counts the page's invalidations of the sidebar's conversation groups (the sidebar reads them
 * again), from now on.
 */
function sidebarRefreshes() {
  const spy = vi.spyOn(currentPageClient(), "invalidateQueries");
  const groups = JSON.stringify(keys.org("o1").conversationGroupsAll());
  return () => spy.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === groups).length;
}

function expectDelivery(label: string, messages = en) {
  expect(input(messages).getAttribute("aria-placeholder")).toBe(messages.chat.placeholder);
  expect(screen.queryByRole("button", { name: messages.chat.stop })).toBeNull();
  const send = screen.getByRole("button", { name: messages.chat.send });
  expect(send).toHaveProperty("disabled", true);
  expect(send.getAttribute("aria-busy")).toBe("true");
  expect(send.querySelector('[data-part="spinner"]')).not.toBeNull();
  expect(document.querySelector('[role="status"][data-part="run-announce"]')?.textContent).toBe(
    label,
  );
  expect(screen.getByText(label, { selector: '[aria-hidden="true"] *' })).toBeTruthy();
  expect(document.querySelector('[data-part="rail-planning"]')).toBeNull();
}

const input = (m = en) =>
  screen.getByLabelText(m.chat.inputLabel, { selector: "[contenteditable]" });
const posts = (calls: Call[], path: string) =>
  calls.filter((c) => c.method === "POST" && c.url.split("?")[0] === path);

beforeEach(() => {
  vi.mocked(navigateBrowser).mockReset();
  params.conversationId = "c1";
  for (const k of [...search.keys()]) search.delete(k);
  resetNavigation("/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  cleanup();
  // A deliberately pending send survives unmount. Only mounts within one test share a tab.
  sessionStorage.removeItem(`capybara:pending:${JSON.stringify(["a1", "o1", "c1"])}`);
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe("the conversation page (ConversationPage)", () => {
  it("pins only rendered labels as logged users replace each other at the same position", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }) });
    await renderChat();
    await screen.findByText("hi");
    const geometry = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if (this.matches(".cb-conv-scroll")) return new DOMRect(0, 100, 300, 400);
        if (this.matches(".cb-conv-prompt")) return new DOMRect(0, 100, 300, 32);
        if (this.matches(".cb-conv-composer")) return new DOMRect(0, 500, 300, 40);
        return new DOMRect(0, 0, 300, 50);
      });
    const receive = (event: ReturnType<typeof userMsg>) => {
      act(() => {
        FakeEventSource.instances[0]?.emit("event", event);
      });
      return document.querySelector(".cb-conv-prompt")?.textContent;
    };
    try {
      const source = "read [resource: Handbook from Docs]";
      expect(
        receive(
          userMsg(3, source, {
            inline: [
              {
                kind: "resource",
                start: 5,
                end: source.length,
                label: "Handbook",
                ref: { connectorId: "a1", uri: "docs://handbook" },
              },
            ],
          }),
        ),
      ).toBe("read Handbook");
      expect(
        receive(
          userMsg(4, "lead", {
            skill: { name: "review", arguments: "", mode: "fork", agentType: "general-purpose" },
          }),
        ),
      ).toBe("/review");
      expect(
        receive(
          userMsg(5, "", {
            content: [
              {
                type: "file",
                name: "notes.txt",
                mediaType: "text/plain",
                source: { kind: "ref", fileId: "f1" },
              },
            ],
          }),
        ),
      ).toBe("notes.txt");
      expect(
        receive(
          userMsg(6, "dispatch", { dispatch: { kind: "message", parentConversationId: "c2" } }),
        ),
      ).toBe("notes.txt");
      const upload = (seq: number, type: "image" | "document", name?: string) =>
        userMsg(seq, "", {
          content: [
            { type: "text", text: "[file: upload]" },
            {
              type,
              mediaType: type === "image" ? "image/png" : "application/pdf",
              source: { kind: "ref", fileId: `private-ref-${seq}` },
              name,
            },
          ],
        });
      expect(receive(upload(7, "image"))).toBeUndefined();
      expect(document.querySelector("[data-prompt-key]")).toBeNull();
      expect(receive(upload(8, "document"))).toBeUndefined();
      expect(document.querySelector("[data-prompt-key]")).toBeNull();
      expect(receive(upload(9, "document", "report.pdf"))).toBe("report.pdf");
      expect(receive(userMsg(10, " "))).toBeUndefined();
      expect(document.querySelector("[data-prompt-key]")).toBeNull();
    } finally {
      geometry.mockRestore();
    }
  });

  it("renders the template with the untitled placeholder, the run state and the thread", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
    });
    const { container, calls: server } = await renderChat("zh");
    // the first paint is the server's snapshot: the browser reads nothing, the stream opens at 2
    expect(calls).toEqual([]);
    expect(server.map((c) => c.url)).toEqual(
      expect.arrayContaining([BASE, `${BASE}/events?before=end&limit=200`, `${BASE}/queue`]),
    );
    expect(FakeEventSource.instances.map((e) => e.url)).toEqual([`${BASE}/stream?after=2`]);
    expect(container.querySelector('[data-template="ConversationPage"]')).not.toBeNull();
    expect(screen.getByText("hi")).toBeTruthy();
    // (the title button; the flat title bar's plain copy of the title is drawn beside it)
    expect(container.querySelector('[data-part="title"]')?.textContent).toMatch(/^未命名会话 · /);
    expect(container.querySelector('[role="status"][data-part="run-announce"]')?.textContent).toBe(
      zh.chat.status.running,
    );
    expect(screen.getByText("hi").closest("[data-entry]")?.getAttribute("data-entry")).toBe("user");
  });

  it("the title bar path is <org slug> / <agent> / before the title; the agent links to its page with its avatar", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    const { container } = await renderChat("en");
    await screen.findByText("hi");
    const bar = container.querySelector('[data-part="title-bar"]') as HTMLElement;
    const nav = await within(bar).findByRole("navigation", { name: "Path" });
    const link = await within(nav).findByRole("link", { name: "Echo agent" });
    expect(link.getAttribute("href")).toBe("/agents/ag1");
    // the agent's avatar (16) leads its segment: an agent without one shows its initial
    const avatar = link.querySelector('[data-part="avatar"]') as HTMLElement;
    expect(avatar.getAttribute("data-size")).toBe("16");
    expect(avatar.textContent).toBe("E");
    avatar.remove();
    expect(nav.textContent).toBe("Acme/Echo agent/");
  });

  it("the composer's toolbar names no agent: the title bar's path does (issue U)", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    const { container } = await renderChat("en");
    await screen.findByText("hi");
    await screen.findByRole("button", { name: `${en.chat.pickModel}: Fake 1` });
    const bar = container.querySelector('[data-part="composer"]') as HTMLElement;
    expect(bar).not.toBeNull();
    // no read-only value at all: the owner edits the permission profile, never an agent picker
    expect([...bar.querySelectorAll('[data-locked="true"]')].map((e) => e.textContent)).toEqual([]);
    expect(
      within(bar).getByRole("button", {
        name: `${en.chat.permission.label}: ${en.chat.permission.profile.approveForMe}`,
      }),
    ).toBeTruthy();
    expect(bar.textContent).not.toContain("Echo agent");
  });

  it('the run state is announced in [data-part="run-announce"], a polite live region', async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    const { container } = await renderChat("en");
    await screen.findByText("hi");
    const live = container.querySelector(
      '[data-part="conv-main"] [role="status"][data-part="run-announce"]',
    ) as HTMLElement;
    expect(live.getAttribute("role")).toBe("status");
    expect(live.textContent).toBe(en.chat.status.idle);
  });

  it.each([
    [
      "stopped",
      [
        userMsg(1, "hello"),
        runStarted(2),
        ev(3, "run_aborted", { byAccountId: "a1", reason: "user" }),
      ],
    ],
    [
      "failed",
      [
        userMsg(1, "hello"),
        runStarted(2),
        ev(3, "run_failed", { error: { code: "model.timeout", message: "x" } }),
      ],
    ],
  ] as const)("a %s last run is announced as such", async (state, events) => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events }) });
    const { container } = await renderChat("en");
    await screen.findByText("hello");
    await vi.waitFor(() =>
      expect(
        container.querySelector('[role="status"][data-part="run-announce"]')?.textContent,
      ).toBe(en.chat.status[state]),
    );
  });

  describe("the composer's context meter (layered shell §6)", () => {
    const usage = (seq: number, input: number, output: number) =>
      ev(seq, "usage", {
        step: 0,
        provider: "model-fake",
        model: "fake-1",
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
    const meter = (c: HTMLElement) =>
      c.querySelector('[data-part="composer"] [data-part="composer-context-meter"]');
    const finished = (input: number) => [
      userMsg(1, "hi"),
      runStarted(2),
      usage(3, input, 30),
      ev(4, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 }),
    ];

    it("offers compaction on activation with no account window for a cloud reading", async () => {
      const calls = api({
        [`GET ${BASE}/events`]: () => json(200, { events: finished(400) }),
        [`POST ${BASE}/compact`]: () => json(202, { runId: "compact1" }),
      });
      await renderChat();
      const user = userEvent.setup();
      const trigger = await screen.findByRole("button", { name: "Context 43% used" });
      await user.hover(trigger);
      expect(posts(calls, `${BASE}/compact`)).toHaveLength(0);
      await user.click(trigger);
      const panel = await screen.findByRole("dialog");
      expect(within(panel).getAllByRole("meter")).toHaveLength(1);
      await user.click(within(panel).getByRole("button", { name: "Compact now" }));
      await vi.waitFor(() => expect(posts(calls, `${BASE}/compact`)).toHaveLength(1));
    });

    it("never offers another account's compaction action", async () => {
      api({
        [`GET ${BASE}`]: () => json(200, CONV("c1", { accountId: "other" })),
        [`GET ${BASE}/events`]: () => json(200, { events: finished(400) }),
      });
      await renderChat();
      fireEvent.click(await screen.findByRole("button", { name: "Context 43% used" }));
      expect(
        within(await screen.findByRole("dialog")).queryByRole("button", { name: "Compact now" }),
      ).toBeNull();
    });

    it("shows usage without a compaction action during a run", async () => {
      api({ [`GET ${BASE}/events`]: () => json(200, { events: finished(400).slice(0, -1) }) });
      await renderChat();
      fireEvent.click(await screen.findByRole("button", { name: "Context 43% used" }));
      expect(
        within(await screen.findByRole("dialog")).queryByRole("button", { name: "Compact now" }),
      ).toBeNull();
    });

    it("the composer shows the context meter at 43%", async () => {
      api({ [`GET ${BASE}/events`]: () => json(200, { events: finished(400) }) });
      const { container } = await renderChat("en");
      await screen.findByText("hi");
      const m = await vi.waitFor(() => meter(container) as HTMLElement);
      expect(m.getAttribute("aria-valuenow")).toBe("43");
      expect(m.getAttribute("data-tone")).toBeNull();
    });

    it("the meter is fail at 80% (the default compaction threshold)", async () => {
      api({ [`GET ${BASE}/events`]: () => json(200, { events: finished(770) }) });
      const { container } = await renderChat("en");
      await screen.findByText("hi");
      const m = await vi.waitFor(() => meter(container) as HTMLElement);
      expect(m.getAttribute("aria-valuenow")).toBe("80");
      expect(m.getAttribute("data-tone")).toBe("fail");
    });

    it("no meter before any usage", async () => {
      api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
      const { container } = await renderChat("en");
      await screen.findByText("hi");
      expect(container.querySelector('[data-part="composer"]')).not.toBeNull();
      expect(meter(container)).toBeNull();
    });

    it('the properties Context section shows the rounds in [data-part="context-rounds"]', async () => {
      api({ [`GET ${BASE}/events`]: () => json(200, { events: finished(400) }) });
      window.history.replaceState(null, "", "/chat/c1#properties");
      await renderChat("en");
      const props = await screen.findByRole("complementary", { name: "Properties" });
      const rounds = await vi.waitFor(
        () => props.querySelector('[data-part="context-rounds"]') as HTMLElement,
      );
      expect(rounds.textContent).toMatch(/^Turn 1 · \S+ elapsed$/);
      window.history.replaceState(null, "", "/");
    });
  });

  it("the composer is a sibling of the scrolling thread, not inside it", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    const { container } = await renderChat("en");
    await screen.findByText("hi");
    const scroll = container.querySelector(".cb-conv-scroll") as HTMLElement;
    const slot = container.querySelector(".cb-conv-composer") as HTMLElement;
    expect(slot.parentElement).toBe(scroll.parentElement);
    expect(scroll.contains(slot)).toBe(false);
    expect(scroll.contains(input())).toBe(false);
    expect(slot.contains(input())).toBe(true);
  });

  it.each(["zh", "en"] as const)(
    "while running, Stop calls abort; the input stays enabled; a stopped run row follows (%s)",
    async (locale) => {
      const m = locale === "zh" ? zh : en;
      const calls = api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
        [`POST ${BASE}/abort`]: () => json(202, { runId: "r1" }),
      });
      await renderChat(locale);
      const stop = await screen.findByRole("button", { name: m.chat.stop });
      expect(FakeEventSource.instances[0]?.url).toBe(`${BASE}/stream?after=2`);
      expect(input(m).getAttribute("contenteditable")).toBe("true");
      await userEvent.setup().click(stop);
      expect(posts(calls, `${BASE}/abort`)[0]?.headers.get("x-capybara-csrf")).toBe("1");
      act(() => {
        FakeEventSource.instances[0]?.emit(
          "event",
          ev(3, "run_aborted", { byAccountId: "a1", reason: "user" }),
        );
      });
      expect(screen.queryByRole("button", { name: m.chat.stop })).toBeNull();
      expect(document.querySelector('[data-run-status="stopped"]')?.textContent).toContain(
        m.chat.you,
      );
    },
  );

  it.each(["en", "zh"] as const)(
    "keeps direct history, Stop and the unsent draft through rollback (%s)",
    async (locale) => {
      const labels = locale === "en" ? en.chat : zh.chat;
      const direct = CONV("c1", { entry: "direct", agentId: null, title: "History" });
      let locked = false;
      const row = () => ({ ...direct.conversation, ...(locked && { directReadOnly: true }) });
      const calls = api({
        [`GET ${BASE}`]: () => json(200, { conversation: row() }),
        [`GET ${BASE}/events`]: () =>
          json(200, { events: [userMsg(1, "original text"), runStarted(2)] }),
        [`GET ${BASE}/queue`]: () =>
          json(200, {
            items: [{ id: "q", text: "saved in queue", files: [], clientMessageId: "queued" }],
            paused: true,
            pauseReason: "direct_disabled",
          }),
        [`POST ${BASE}/abort`]: () => json(202, { runId: "r1" }),
      });
      const { client } = await renderChat(locale);
      typeComposer("still typing");
      const toggle = async (off: boolean) => {
        locked = off;
        await act(async () => {
          await client.invalidateQueries({ queryKey: keys.org("o1").conversation("c1").row() });
        });
      };
      await toggle(true);
      expect(await screen.findByText(labels.directReadOnly)).toBeTruthy();
      expect(screen.getByText("original text")).toBeTruthy();
      expect(screen.getByText("saved in queue")).toBeTruthy();
      const resume = locale === "en" ? "Continue sending" : "继续发送";
      expect(screen.queryByRole("button", { name: resume })).toBeNull();
      expect(
        screen.queryByLabelText(labels.inputLabel, { selector: "[contenteditable]" }),
      ).toBeNull();
      await userEvent.setup().click(screen.getByRole("button", { name: labels.stop }));
      expect(posts(calls, `${BASE}/abort`)).toHaveLength(1);
      await toggle(false);
      expect(await screen.findByRole("button", { name: resume })).toBeTruthy();
      expect(draftText()).toBe("still typing");
      clearDirectDrafts();
      expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
      expect(posts(calls, `${BASE}/queue/resume`)).toHaveLength(0);
    },
  );

  it("keeps a held direct queue separate from an unconfirmed retry across rollback", async () => {
    let locked = false;
    let check: Promise<Response> | undefined;
    let original: string | undefined;
    const calls = api({
      [`GET ${BASE}`]: () =>
        json(200, CONV("c1", { entry: "direct", agentId: null, directReadOnly: locked })),
      [`GET ${BASE}/events`]: (c) =>
        (c.url.includes("after=1") && check) || json(200, { events: [userMsg(1, "first")] }),
      [`GET ${BASE}/queue`]: () =>
        json(200, {
          items: [{ id: "q", text: "held", files: [], clientMessageId: "queued" }],
          paused: true,
          pauseReason: "direct_disabled",
        }),
      [`POST ${BASE}/messages`]: (c) => {
        const { clientMessageId } = bodyOf(c) as { clientMessageId: string };
        if (!original) {
          original = clientMessageId;
          return json(503, { error: { code: "upstream_unavailable", message: "Lost" } });
        }
        return json(200, { event: userMsg(2, "unsure", { clientMessageId }) });
      },
    });
    const first = await renderChat();
    sendComposer("unsure");
    typeComposer("newer draft");
    await screen.findByText(en.chat.deliveryUnknown);
    first.unmount();
    locked = true;
    const { client } = await renderChat();
    const toggle = async (off: boolean) => {
      locked = off;
      await act(async () => {
        await client.invalidateQueries({ queryKey: keys.org("o1").conversation("c1").row() });
      });
    };
    const expectHeld = async () => {
      await screen.findByText(en.chat.directReadOnly);
      await screen.findByText(en.chat.deliveryUnknown);
      expect(screen.getByText("held")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Continue sending" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);
      expect(posts(calls, `${BASE}/queue/resume`)).toHaveLength(0);
    };
    await expectHeld();
    await toggle(false);
    expect(await screen.findByRole("button", { name: "Continue sending" })).toBeTruthy();
    expect(draftText()).toBe("newer draft");
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);

    // The switch can turn off while the explicit retry is still checking the receipt.
    let complete!: (r: Response) => void;
    check = new Promise((resolve) => {
      complete = resolve;
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(en.chat.deliveryChecking);
    await toggle(true);
    await act(async () => complete(json(200, { events: [] })));
    await expectHeld();
    check = undefined;
    await toggle(false);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
    const writes = posts(calls, `${BASE}/messages`).map(bodyOf);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(writes[1]).toMatchObject({ clientMessageId: original, text: "unsure" });
    expect(posts(calls, `${BASE}/queue/resume`)).toHaveLength(0);
    expect(draftText()).toBe("newer draft");
    clearDirectDrafts();
  });

  it("refreshes a held direct queue and sidebar on silent reconnects and a refused resume", async () => {
    let locked = false;
    let held = false;
    let reads = 0;
    const calls = api({
      [`GET ${BASE}`]: () =>
        json(
          200,
          CONV("c1", {
            entry: "direct",
            agentId: null,
            title: "History",
            ...(locked && { directReadOnly: true }),
          }),
        ),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hello")] }),
      [`GET ${BASE}/queue`]: () => {
        reads++;
        return json(200, {
          items: [{ id: "q", text: "held", files: [], clientMessageId: "queued" }],
          paused: held,
          ...(held && { pauseReason: "direct_disabled" }),
        });
      },
      [`POST ${BASE}/queue/resume`]: () => {
        locked = true;
        return json(409, { error: { code: "conversation.direct_disabled", message: "disabled" } });
      },
    });
    const { client } = await renderChat();
    const groups = sidebarRefreshes();
    const reconnect = async () => {
      const n = FakeEventSource.instances.length;
      act(() => FakeEventSource.instances.at(-1)?.giveUp());
      await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(n + 1));
      act(() => FakeEventSource.instances.at(-1)?.emit("open"));
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    };
    await screen.findByText("held");
    await reconnect();
    expect(groups()).toBe(0);
    locked = held = true;
    await reconnect();
    expect(await screen.findByText(en.chat.directReadOnly)).toBeTruthy();
    expect(groups()).toBe(1);
    locked = false;
    await reconnect();
    const resume = await screen.findByRole("button", { name: "Continue sending" });
    expect(input()).toBeTruthy();
    expect(groups()).toBe(2);
    expect(posts(calls, `${BASE}/queue/resume`)).toHaveLength(0);
    const before = reads;
    await userEvent.setup().click(resume);
    expect(await screen.findByText(en.chat.directReadOnly)).toBeTruthy();
    expect(reads).toBeGreaterThan(before);
    const afterRefusal = groups();
    locked = false;
    await reconnect();
    expect(await screen.findByRole("button", { name: "Continue sending" })).toBeTruthy();
    expect(groups()).toBeGreaterThan(afterRefusal);
    expect(posts(calls, `${BASE}/queue/resume`)).toHaveLength(1);
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it("restores only the owner's unsent direct draft after a reload and clears it on sign-out", async () => {
    const direct = CONV("c1", { entry: "direct", agentId: null, title: "History" });
    let locked = false;
    const calls = api({
      [`GET ${BASE}`]: () =>
        json(200, { conversation: { ...direct.conversation, directReadOnly: locked } }),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hello")] }),
    });
    const key = directDraftKey("a1", "o1", "c1");
    const chat = await renderChat();
    typeComposer("across reloads");
    chat.unmount();
    broadcastSession("org-switched");
    expect(readDirectDraft(directDraftKey("a2", "o1", "c1"))).toEqual([]);
    expect(readDirectDraft(directDraftKey("a1", "o2", "c1"))).toEqual([]);
    locked = true;
    const suspended = await renderChat();
    expect(await screen.findByText(en.chat.directReadOnly)).toBeTruthy();
    expect(readDirectDraft(key)).toEqual(["across reloads"]);
    suspended.unmount();
    locked = false;
    await renderChat();
    expect(draftText()).toBe("across reloads");
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
    broadcastSession("signed-out");
    expect(readDirectDraft(key)).toEqual([]);
  });

  it("a stop whose request fails says so inline, once, and logs the browser's reason (AC5)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
      [`POST ${BASE}/abort`]: () => {
        throw new TypeError("Load failed");
      },
    });
    await renderChat("en");
    await userEvent.setup().click(await screen.findByRole("button", { name: en.chat.stop }));
    expect(await screen.findByText(en.chat.external.stopUnconfirmed)).toBeTruthy();
    expect(String(warn.mock.calls[0]?.[2])).toContain("Load failed");
    // the run still shows as running: Stop can be pressed again
    expect(screen.getByRole("button", { name: en.chat.stop })).toHaveProperty("disabled", false);
    warn.mockRestore();
  });

  it("a stop the kernel took stays under way until the run's end arrives (AC5)", async () => {
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
      [`POST ${BASE}/abort`]: () => json(202, { runId: "r1" }),
    });
    await renderChat("en");
    await userEvent.setup().click(await screen.findByRole("button", { name: en.chat.stop }));
    // the HTTP answer is in: the stop is still under way (disabled), not pressable again
    expect(await screen.findByText(en.chat.stopRequested)).toBeTruthy();
    expect(screen.getByRole("button", { name: en.chat.stop })).toHaveProperty("disabled", true);
    act(() => {
      FakeEventSource.instances[0]?.emit(
        "event",
        ev(3, "run_aborted", { byAccountId: "a1", reason: "user" }),
      );
    });
    expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull();
  });

  it("a stop answered run.not_active reads the log again, so a stale Stop goes (AC5)", async () => {
    let reads = 0;
    const calls = api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events:
            reads++ === 0
              ? [userMsg(1, "hi"), runStarted(2)]
              : [
                  userMsg(1, "hi"),
                  runStarted(2),
                  ev(3, "run_finished", { reason: "completed", consumedUpToSeq: 1 }),
                ],
        }),
      [`POST ${BASE}/abort`]: () =>
        json(409, { error: { code: "run.not_active", message: "no active run" } }),
    });
    await renderChat("en");
    await userEvent.setup().click(await screen.findByRole("button", { name: en.chat.stop }));
    await waitFor(() => expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull());
    // the server's first read, then the client's read from the cached end after the 409
    expect(reads).toBe(2);
    expect(calls.some((c) => c.method === "GET" && c.url.includes("/events?after=2"))).toBe(true);
    expect(calls.some((c) => c.method === "GET" && c.url.startsWith(`${BASE}/events`))).toBe(true);
    expect(screen.queryByText(/Couldn't stop/)).toBeNull();
  });

  it("a run another member stopped shows their name and avatar, from the events' people (a guest reads no members)", async () => {
    const stopped = (seq: number, by: string, run: string) => [
      ev(seq, "run_started", { agentVersion: 1, model: { provider: "p", model: "m" } }, run),
      ev(seq + 1, "run_aborted", { byAccountId: by, reason: "user" }, run),
    ];
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "hi"),
            ...stopped(2, "acc-bo", "r1"),
            ...stopped(4, "acc-gone", "r2"),
          ],
          people: {
            a1: { id: "a1", name: "Ada", avatarUrl: "/api/v1/accounts/a1/avatar?v=1" },
            "acc-bo": {
              id: "acc-bo",
              name: "Bo Admin",
              avatarUrl: "/api/v1/accounts/acc-bo/avatar?v=2",
            },
          },
        }),
      "GET /api/v1/orgs/o1/members/directory": () =>
        json(403, { error: { code: "forbidden", message: "no" } }),
    });
    await renderChat();
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-run-status="stopped"]')).toHaveLength(2),
    );
    const dividers = () =>
      [...document.querySelectorAll('[data-run-status="stopped"]')] as HTMLElement[];
    expect(dividers()[0]?.textContent).toContain("Bo Admin");
    expect(
      dividers()[0]?.querySelector('img[src="/api/v1/accounts/acc-bo/avatar?v=2"]'),
    ).not.toBeNull();
    expect(dividers()[1]?.textContent).toContain(en.people.departed);
    expect(
      dividers()
        .map((d) => d.textContent)
        .join(" "),
    ).not.toContain("acc-");
  });

  it("the user bubble shows its author's avatar", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [userMsg(1, "hi", { authorAccountId: "a2" })],
          people: { a2: { id: "a2", name: "Ada", avatarUrl: "/api/v1/accounts/a2/avatar?v=1" } },
        }),
    });
    await renderChat();
    const row = await vi.waitFor(() => {
      const r = document.querySelector('[data-part="bubble-row"]');
      expect(r).not.toBeNull();
      return r as HTMLElement;
    });
    expect(row.querySelector('img[src="/api/v1/accounts/a2/avatar?v=1"]')).not.toBeNull();
  });

  it("the viewer's own bubble has no avatar beside it", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [userMsg(1, "mine"), userMsg(2, "theirs", { authorAccountId: "a2" })],
          people: {
            a1: { id: "a1", name: "Grant", avatarUrl: "/api/v1/accounts/a1/avatar?v=1" },
            a2: { id: "a2", name: "Ada", avatarUrl: "/api/v1/accounts/a2/avatar?v=1" },
          },
        }),
    });
    await renderChat();
    await vi.waitFor(() => expect(document.body.textContent).toContain("theirs"));
    const rows = [...document.querySelectorAll('[data-part="bubble-row"]')];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("theirs");
    expect(document.querySelector('img[src="/api/v1/accounts/a1/avatar?v=1"]')).toBeNull();
  });

  it("a bubble whose author left gets the departed avatar (the initial)", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, { events: [userMsg(1, "hi", { authorAccountId: "gone" })], people: {} }),
    });
    await renderChat();
    const row = await vi.waitFor(() => {
      const r = document.querySelector('[data-part="bubble-row"]');
      expect(r).not.toBeNull();
      return r as HTMLElement;
    });
    const avatar = row.querySelector('[data-part="avatar"]');
    expect(avatar?.getAttribute("data-kind")).toBe("initial");
    expect(avatar?.textContent).toBe([...en.people.departed][0]?.toUpperCase());
  });

  it("streams deltas with a cursor; the assistant_message replaces the draft", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }) });
    await renderChat();
    await screen.findByRole("button", { name: en.chat.stop });
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    act(() => {
      es.emit("delta", { runId: "r1", step: 0, delta: "text", text: "hel" });
      es.emit("delta", { runId: "r1", step: 0, delta: "text", text: "lo" });
    });
    // deltas are applied once per animation frame, together (final review I3)
    expect(screen.queryByText("hello")).toBeNull();
    expect(frames).toHaveLength(1);
    act(() => {
      for (const f of frames.splice(0)) f(0);
    });
    expect(screen.getByText("hello").closest('[data-streaming="true"]')).not.toBeNull();
    // the streaming entry is busy, so the live thread announces it once it settles (I2)
    expect(
      screen.getByText("hello").closest('[data-streaming="true"]')?.getAttribute("aria-busy"),
    ).toBe("true");
    // the live reply's public part says so too (UI part message.assistant, state aria-busy)
    const live = () => screen.getByText(/^hello/).closest('[data-cap-part="message.assistant"]');
    expect(live()?.getAttribute("aria-busy")).toBe("true");
    act(() =>
      es.emit(
        "event",
        ev(3, "assistant_message", {
          step: 0,
          content: [{ type: "text", text: "hello world" }],
          stopReason: "end_turn",
        }),
      ),
    );
    expect(screen.queryByText("hello")).toBeNull();
    expect(screen.getByText("hello world")).toBeTruthy();
    expect(live()?.getAttribute("aria-busy")).toBeNull();
  });

  it("↵, ⌘↵ and Ctrl+↵ while running all post a message (an interjection); nothing is queued", async () => {
    let n = 2;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
      [`POST ${BASE}/messages`]: (c) =>
        json(202, { event: userMsg(++n, String((bodyOf(c) as { text: string }).text)) }),
    });
    await renderChat();
    await screen.findByRole("button", { name: en.chat.stop });
    expect(input().getAttribute("aria-placeholder")).toBe(en.chat.runningHint);
    sendComposer("later");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    expect(
      typeof (bodyOf(posts(calls, `${BASE}/messages`)[0]) as { clientMessageId: unknown })
        .clientMessageId,
    ).toBe("string");
    typeComposer("now");
    pressComposer("Enter", { metaKey: true });
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(2));
    typeComposer("now2");
    pressComposer("Enter", { ctrlKey: true });
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(3));
    expect(
      posts(calls, `${BASE}/messages`).map((c) => (bodyOf(c) as { text: string }).text),
    ).toEqual(["later", "now", "now2"]);
    expect(posts(calls, `${BASE}/queue`)).toHaveLength(0);
    // no queue list or its controls
    expect(screen.queryByRole("group", { name: /queue/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });

  it("↵ while running sends the pending model / effort pick with the message and clears it", async () => {
    let n = 2;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
      [`POST ${BASE}/messages`]: (c) =>
        json(202, { event: userMsg(++n, String((bodyOf(c) as { text: string }).text)) }),
    });
    await renderChat();
    await screen.findByRole("button", { name: en.chat.stop });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `${en.chat.pickModel}: Fake 1` }));
    // an ongoing conversation's menu says the pick applies from the next message
    expect(await screen.findByText(en.chat.nextMessage)).toBeTruthy();
    await user.click(await screen.findByRole("menuitemradio", { name: /Fake 2/ }));
    // the effort lives in the model menu (its button names it); picking keeps the menu open
    await user.click(
      await screen.findByRole("button", { name: `${en.chat.pickModel}: Fake 2 Low` }),
    );
    await user.click(await screen.findByRole("menuitemradio", { name: "High" }));
    await user.keyboard("{Escape}");
    sendComposer("later");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    expect(bodyOf(posts(calls, `${BASE}/messages`)[0])).toMatchObject({
      text: "later",
      model: { provider: "model-fake", model: "fake-2" },
      effort: "high",
    });
    // the pick went with that message: the next one carries none
    sendComposer("again");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(2));
    const body = bodyOf(posts(calls, `${BASE}/messages`)[1]) as Record<string, unknown>;
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("effort");
  });

  it("with no run going ↵ sends and ⌘↵ sends too; nothing is queued", async () => {
    let n = 1;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: (c) =>
        json(202, { event: userMsg(++n, String((bodyOf(c) as { text: string }).text)) }),
    });
    await renderChat();
    await screen.findByText("hi");
    expect(input().getAttribute("aria-placeholder")).toBe(en.chat.placeholder);
    sendComposer("one");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    typeComposer("two");
    pressComposer("Enter", { metaKey: true });
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(2));
    expect(posts(calls, `${BASE}/queue`)).toHaveLength(0);
  });

  it("the running hint says a message reaches the agent at its next step, in both languages", () => {
    expect(zh.chat.runningHint).toBe("运行中发送的消息会在下一步交给智能体");
    expect(en.chat.runningHint).toBe("Messages sent while it works reach it at its next step");
  });

  describe("the composer hint while the run waits (reply while a question is pending, spec §11.1)", () => {
    const started = (trigger: string) =>
      ev(2, "run_started", {
        agentVersion: 1,
        model: { provider: "model-fake", model: "fake-1" },
        triggerAccountId: trigger,
      });
    const asked = ev(3, "question_asked", {
      step: 0,
      callId: "c2",
      questionId: "q1",
      form: { title: "Which env?", fields: [] },
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const approval = ev(3, "approval_requested", {
      step: 0,
      callId: "c3",
      approvalId: "ap1",
      toolKey: "Bash",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const msgs = { zh, en } as const;

    it("the copy, in both languages (zh says 智能体)", () => {
      expect(zh.chat.waitingSkipHint).toBe("也可以直接回复：发送消息会跳过上面的提问");
      expect(en.chat.waitingSkipHint).toBe(
        "Or just reply: sending a message skips the question above",
      );
      expect(zh.chat.waitingHint).toBe("处理完上面的事项后，智能体才会读到新消息");
      expect(en.chat.waitingHint).toBe(
        "New messages reach the agent once the item above is handled",
      );
    });

    it.each(["zh", "en"] as const)(
      "a question of the viewer's run: a message skips it; send stays enabled (%s)",
      async (locale) => {
        const m = msgs[locale];
        api({
          [`GET ${BASE}/events`]: () =>
            json(200, { events: [userMsg(1, "hi"), started(ME.account.id), asked] }),
        });
        await renderChat(locale);
        await screen.findByText("hi");
        await vi.waitFor(() =>
          expect(input(m).getAttribute("aria-placeholder")).toBe(m.chat.waitingSkipHint),
        );
        typeComposer("use prod");
        const send = screen.queryByRole("button", { name: m.chat.send, hidden: true });
        const stop = screen.queryByRole("button", { name: m.chat.stop, hidden: true });
        expect((send ?? stop)?.hasAttribute("disabled")).toBe(false);
      },
    );

    it.each(["zh", "en"] as const)(
      "an approval only: the message waits until it is handled (%s)",
      async (locale) => {
        const m = msgs[locale];
        api({
          [`GET ${BASE}/events`]: () =>
            json(200, { events: [userMsg(1, "hi"), started(ME.account.id), approval] }),
          "GET /api/v1/orgs/o1/approvals/ap1": () => json(404, { error: { code: "not_found" } }),
          [`POST ${BASE}/messages`]: () => json(202, { event: userMsg(4, "next") }),
        });
        await renderChat(locale);
        await screen.findByText("hi");
        await vi.waitFor(() =>
          expect(input(m).getAttribute("aria-placeholder")).toBe(m.chat.waitingHint),
        );
        sendComposer("next", input(m));
        expect(document.querySelector("[data-pending]")).not.toBeNull();
        expect(document.querySelector('[data-part="run-announce"]')?.textContent).toBe(
          m.chat.status.waiting,
        );
        expect(screen.queryByText(m.chat.status.sending)).toBeNull();
        expect(document.querySelector('[data-part="rail-planning"]')).toBeNull();
      },
    );

    it("a question of a run someone else started: no skip promised", async () => {
      api({
        [`GET ${BASE}/events`]: () =>
          json(200, { events: [userMsg(1, "hi"), started("someone-else"), asked] }),
      });
      await renderChat("en");
      await screen.findByText("hi");
      await vi.waitFor(() =>
        expect(input().getAttribute("aria-placeholder")).toBe(en.chat.waitingHint),
      );
    });
  });

  describe("instant send (conversation send spec §2.1)", () => {
    /** The user bubbles of `text`, pending or from the log. */
    const bubbles = (text: string) =>
      screen.queryAllByText(text, { selector: '[data-part="bubble-body"]' });

    function deferredSend() {
      let answer: (r: Response) => void = () => {};
      let cmid = "";
      const calls = api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: (c) => {
          cmid = (bodyOf(c) as { clientMessageId: string }).clientMessageId;
          return new Promise<Response>((r) => {
            answer = r;
          });
        },
      });
      return { calls, answer: (r: Response) => answer(r), cmid: () => cmid };
    }

    it("announces the Chinese submission and receipt states", async () => {
      const d = deferredSend();
      await renderChat("zh");
      await screen.findByText("hi");
      sendComposer("next", input(zh));
      expectDelivery("正在发送", zh);
      await vi.waitFor(() => expect(d.cmid()).not.toBe(""));
      const event = userMsg(2, "next", { clientMessageId: d.cmid() });
      await act(async () => d.answer(json(202, { event })));
      expectDelivery(zh.chat.interjectionPending, zh);
    });

    it("keeps an existing run visible during a send", async () => {
      deferredSend();
      await renderChat();
      await screen.findByText("hi");
      act(() => FakeEventSource.instances[0]?.emit("event", runStarted(2)));
      sendComposer("next");
      expect(screen.getByRole("button", { name: en.chat.stop })).toBeTruthy();
      expect(input().getAttribute("aria-placeholder")).toBe(en.chat.runningHint);
      expect(document.querySelector("[data-pending]")).not.toBeNull();
      expect(document.querySelector('[data-part="run-announce"]')?.textContent).toBe(
        en.chat.status.running,
      );
      expect(screen.queryByText(en.chat.status.sending)).toBeNull();
      expect(document.querySelector('[data-part="rail-planning"]')).not.toBeNull();
    });

    it("clears the composer and shows a pending bubble in the same tick as ↵", async () => {
      const d = deferredSend();
      await renderChat();
      await screen.findByText("hi");
      sendComposer("next");
      // no await: the same tick
      expect(draftText()).toBe("");
      const pending = bubbles("next");
      expect(pending).toHaveLength(1);
      expect(pending[0]?.closest("[data-pending]")).not.toBeNull();
      await vi.waitFor(() => expect(posts(d.calls, `${BASE}/messages`)).toHaveLength(1));
    });

    it("the stream's user_message replaces the pending bubble: the text shows once", async () => {
      const d = deferredSend();
      await renderChat();
      await screen.findByText("hi");
      sendComposer("next");
      await vi.waitFor(() => expect(posts(d.calls, `${BASE}/messages`)).toHaveLength(1));
      const marker = "[data-prompt-key]";
      expect(document.querySelector(marker)?.textContent).toContain("hi");
      const event = userMsg(2, "next", { clientMessageId: d.cmid() });
      act(() => FakeEventSource.instances[0]?.emit("event", event));
      expect(document.querySelectorAll(marker)).toHaveLength(1);
      expect(bubbles("next")[0]?.closest(marker)).toBeTruthy();
      expect(bubbles("next")).toHaveLength(1);
      expect(bubbles("next")[0]?.closest("[data-pending]")).toBeNull();
      expect(bubbles("next")[0]?.closest("[data-entry]")?.getAttribute("data-entry")).toBe("user");
      await act(async () => d.answer(json(202, { event })));
      expect(bubbles("next")).toHaveLength(1);
    });

    it("the POST's answer replaces the pending bubble when it comes first", async () => {
      const d = deferredSend();
      await renderChat();
      await screen.findByText("hi");
      sendComposer("next");
      await vi.waitFor(() => expect(posts(d.calls, `${BASE}/messages`)).toHaveLength(1));
      const event = userMsg(2, "next", { clientMessageId: d.cmid() });
      await act(async () => d.answer(json(202, { event })));
      await vi.waitFor(() => expect(bubbles("next")[0]?.closest("[data-pending]")).toBeNull());
      expect(bubbles("next")).toHaveLength(1);
      act(() => FakeEventSource.instances[0]?.emit("event", event));
      expect(bubbles("next")).toHaveLength(1);
    });

    it("the planning row shows from run start until the first output, again after a tool result, and goes at the run's end", async () => {
      const d = deferredSend();
      const { container } = await renderChat();
      await screen.findByText("hi");
      const line = () => container.querySelector('[data-part="rail-planning"]');
      // an old message without a run, not sent from this tab: no line
      expect(line()).toBeNull();
      act(() => FakeEventSource.instances[0]?.emit("event", runStarted(2)));
      act(() =>
        FakeEventSource.instances[0]?.emit(
          "event",
          ev(3, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 }),
        ),
      );
      expect(line()).toBeNull();
      sendComposer("next");
      expect(line()).toBeNull();
      await vi.waitFor(() => expect(d.cmid()).not.toBe(""));
      const es = FakeEventSource.instances[0] as FakeEventSource;
      act(() => es.emit("event", userMsg(4, "next", { clientMessageId: d.cmid() })));
      expect(line()).toBeNull();
      act(() => es.emit("event", runStarted(5, "r2")));
      expect(screen.queryByText(en.chat.interjectionPending)).toBeNull();
      expect(line()).not.toBeNull();
      // exactly one, the last row of the run's block, which stands before its first step; no
      // separate indicator area under the thread
      expect(container.querySelectorAll('[data-part="rail-planning"]')).toHaveLength(1);
      const block = line()?.closest('[data-part="process-block"]') as HTMLElement;
      expect(block).not.toBeNull();
      expect(block.querySelectorAll('[data-part="rail-step"]')).toHaveLength(0);
      expect(container.querySelector('[data-part="working-line"]')).toBeNull();
      act(() =>
        es.emit(
          "event",
          ev(
            6,
            "assistant_message",
            {
              step: 0,
              stopReason: "tool_use",
              content: [{ type: "tool_call", id: "t1", name: "Bash", input: { command: "ls" } }],
            },
            "r2",
          ),
        ),
      );
      act(() =>
        es.emit(
          "event",
          ev(
            7,
            "tool_call_started",
            { step: 0, callId: "t1", toolKey: "Bash", specHash: "h" },
            "r2",
          ),
        ),
      );
      expect(line()).toBeNull();
      // the live step stands where the planning row stood: the rail's last row
      const rail = container.querySelector('[data-part="rail-list"]') as HTMLElement;
      expect(rail.lastElementChild?.getAttribute("data-part")).toBe("rail-step");
      expect(rail.lastElementChild?.getAttribute("data-edge")).toMatch(/last|only/);
      act(() =>
        es.emit(
          "event",
          ev(
            8,
            "tool_result",
            { step: 0, callId: "t1", toolKey: "Bash", content: "ok", isError: false },
            "r2",
          ),
        ),
      );
      expect(line()).not.toBeNull();
      // planning again: the capybara row is appended at the rail's tail
      const tail = container.querySelector('[data-part="rail-list"]')?.lastElementChild;
      expect(tail?.getAttribute("data-part")).toBe("rail-planning");
      expect(tail?.getAttribute("data-edge")).toBe("last");
      act(() =>
        es.emit("event", ev(9, "run_finished", { reason: "end_turn", consumedUpToSeq: 4 }, "r2")),
      );
      expect(line()).toBeNull();
    });

    it("a second ↵ while the first send waits for its run posts a message too (L1)", async () => {
      let n = 1;
      const calls = api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: (c) => {
          const b = bodyOf(c) as { text: string; clientMessageId: string };
          return json(202, { event: userMsg(++n, b.text, { clientMessageId: b.clientMessageId }) });
        },
      });
      await renderChat();
      await screen.findByText("hi");
      sendComposer("one");
      sendComposer("two");
      await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(2));
      expect(
        posts(calls, `${BASE}/messages`).map((c) => (bodyOf(c) as { text: string }).text),
      ).toEqual(["one", "two"]);
      expect(posts(calls, `${BASE}/queue`)).toHaveLength(0);
    });

    it("keeps the composer busy while distinguishing submission, receipt and execution", async () => {
      const d = deferredSend();
      const { container } = await renderChat();
      await screen.findByText("hi");
      const status = () =>
        (container.querySelector('[role="status"][data-part="run-announce"]') as HTMLElement)
          .textContent ?? "";
      expect(status()).toContain(en.chat.status.idle);
      sendComposer("next");
      expectDelivery(en.chat.status.sending);
      typeComposer("next draft");
      expectDelivery(en.chat.status.sending);
      screen.getByRole("button", { name: en.chat.send }).click();
      expect(draftText()).toBe("next draft");
      await vi.waitFor(() => expect(posts(d.calls, `${BASE}/messages`)).toHaveLength(1));
      const event = userMsg(2, "next", { clientMessageId: d.cmid() });
      await act(async () => d.answer(json(202, { event })));
      expectDelivery(en.chat.interjectionPending);
      expect(screen.queryByText(en.chat.status.sending)).toBeNull();
      act(() => FakeEventSource.instances[0]?.emit("event", runStarted(3)));
      expect(status()).toBe(en.chat.status.running);
      expect(screen.getByRole("button", { name: en.chat.stop })).toBeTruthy();
      expect(input().getAttribute("aria-placeholder")).toBe(en.chat.runningHint);
      expect(draftText()).toBe("next draft");
      expect(posts(d.calls, `${BASE}/messages`)).toHaveLength(1);
      expect(screen.queryByText(en.chat.interjectionPending)).toBeNull();
      expect(container.querySelector('[data-part="rail-planning"]')).not.toBeNull();
    });

    it("a paused leftover queue does not hold a message: it waits for its run (run input D1)", async () => {
      api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`GET ${BASE}/queue`]: () => json(200, { items: [], paused: true }),
        [`POST ${BASE}/messages`]: (c) => {
          const b = bodyOf(c) as { text: string; clientMessageId: string };
          return json(202, {
            event: userMsg(2, b.text, { clientMessageId: b.clientMessageId }),
          });
        },
      });
      const { container } = await renderChat();
      await screen.findByText("hi");
      sendComposer("next");
      await vi.waitFor(() => expect(container.querySelector("[data-pending]")).toBeNull());
      expectDelivery(en.chat.interjectionPending);
    });

    it("a run that never starts: the line goes 60 s after this tab's send (the backstop)", async () => {
      api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: (c) => {
          const b = bodyOf(c) as { text: string; clientMessageId: string };
          return json(202, { event: userMsg(2, b.text, { clientMessageId: b.clientMessageId }) });
        },
      });
      const { container } = await renderChat();
      await screen.findByText("hi");
      // this tab's clock from here on: the send's time and the backstop's timer
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        sendComposer("next");
        await vi.waitFor(() => expect(container.querySelector("[data-pending]")).toBeNull());
        expectDelivery(en.chat.interjectionPending);
        act(() => vi.advanceTimersByTime(59_000));
        expectDelivery(en.chat.interjectionPending);
        // no run_started 60 s after the send: the timer re-renders and the line goes
        act(() => vi.advanceTimersByTime(1_100));
        expect(screen.queryByText(en.chat.interjectionPending)).toBeNull();
        expect(input().getAttribute("aria-placeholder")).toBe(en.chat.placeholder);
        expect(screen.getByRole("button", { name: en.chat.send }).hasAttribute("aria-busy")).toBe(
          false,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("a server createdAt 10 minutes in the past still shows the line for a fresh send here", async () => {
      api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: (c) => {
          const b = bodyOf(c) as { text: string; clientMessageId: string };
          const at = new Date(Date.now() - 600_000).toISOString();
          return json(202, {
            event: { ...userMsg(2, b.text, { clientMessageId: b.clientMessageId }), createdAt: at },
          });
        },
      });
      const { container } = await renderChat();
      await screen.findByText("hi");
      sendComposer("next");
      await vi.waitFor(() => expect(container.querySelector("[data-pending]")).toBeNull());
      expectDelivery(en.chat.interjectionPending);
    });

    it("a late receipt after a gateway 503 leaves no retry or stuck planning line", async () => {
      let cmid = "";
      api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: (c) => {
          cmid = (bodyOf(c) as { clientMessageId: string }).clientMessageId;
          return json(503, { error: { code: "upstream_unavailable", message: "queue down" } });
        },
      });
      const { container } = await renderChat();
      await screen.findByText("hi");
      sendComposer("next");
      await screen.findByText(en.chat.deliveryUnknown);
      expect(cmid).not.toBe("");
      act(() =>
        FakeEventSource.instances[0]?.emit("event", userMsg(2, "next", { clientMessageId: cmid })),
      );
      await waitFor(() => expect(screen.queryByText(en.chat.deliveryUnknown)).toBeNull());
      expect(draftText()).toBe("");
      expect(bubbles("next")).toHaveLength(1);
      expect(container.querySelector('[data-part="rail-planning"]')).toBeNull();
      expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull();
    });

    it("a failed POST drops the pending bubble and puts the text back", async () => {
      const d = deferredSend();
      await renderChat();
      await screen.findByText("hi");
      sendComposer("next");
      expect(bubbles("next")).toHaveLength(1);
      await vi.waitFor(() => expect(d.cmid()).not.toBe(""));
      await act(async () =>
        d.answer(json(400, { error: { code: "validation_failed", message: "Invalid message" } })),
      );
      await vi.waitFor(() => expect(draftText()).toBe("next"));
      expect(bubbles("next")).toHaveLength(0);
    });
  });

  it("Shift+↵ is a newline and ↵ during IME composition sends nothing", async () => {
    const calls = api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    await renderChat();
    await screen.findByText("hi");
    typeComposer("a");
    pressComposer("Enter", { shiftKey: true });
    typeComposer("b");
    expect(draftText()).toBe("a\nb");
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it.each([true, false])(
    "a lost reply reconciles only the same clientMessageId (match=%s)",
    async (matches) => {
      let accepted: string | undefined;
      const calls = api({
        [`GET ${BASE}/events`]: (c) =>
          json(200, {
            events: c.url.includes("after=1")
              ? [userMsg(2, "repeat", { clientMessageId: matches ? accepted : "another-id" })]
              : [userMsg(1, "hi")],
          }),
        [`POST ${BASE}/messages`]: (c) => {
          accepted = (bodyOf(c) as { clientMessageId: string }).clientMessageId;
          throw new TypeError("Connection reset");
        },
      });
      await renderChat();
      await screen.findByText("hi");
      typeComposer("repeat");
      await userEvent.setup().click(screen.getByRole("button", { name: en.chat.send }));
      await waitFor(() => expect(calls.some((c) => c.url.includes("/events?after=1"))).toBe(true));
      await waitFor(() => expect(document.querySelectorAll('[data-entry="user"]')).toHaveLength(2));
      expect(draftText()).toBe("");
      expect(document.querySelectorAll("[data-pending]")).toHaveLength(matches ? 0 : 1);
      if (!matches) expect(await screen.findByText(en.chat.deliveryUnknown)).toBeTruthy();
      expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);
    },
  );

  it.each([
    [502, "upstream_unavailable"],
    [503, "upstream_unavailable"],
    [500, "internal"],
  ] as const)(
    "preserves a pending message after HTTP %i until retry is explicitly refused",
    async (status, code) => {
      let attempt = 0;
      const calls = api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: () =>
          ++attempt === 1
            ? json(status, { error: { code, message: "Unavailable" } })
            : json(400, { error: { code: "validation_failed", message: "Invalid" } }),
      });
      await renderChat();
      await screen.findByText("hi");
      sendComposer("original");
      typeComposer("second");
      expect(
        (await screen.findByText(en.chat.deliveryUnknown)).closest('[role="alert"]'),
      ).toBeTruthy();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Retry" }));
      const remove = await screen.findByRole("button", { name: "Dismiss failed message" });
      expect(screen.queryByText(en.chat.deliveryUnknown)).toBeNull();
      expect(
        screen.getByText(en.chat.deliveryRejected).closest('[role="alert"]')?.textContent,
      ).toContain(en.errors.validation_failed);
      expect(screen.getByText(en.errors.validation_failed).closest("[data-pending]")).toBeTruthy();
      await user.click(remove);
      expect(screen.queryByText(en.errors.validation_failed)).toBeNull();
      expect(document.querySelector("[data-pending]")).toBeNull();
      expect(draftText()).toBe("second");
      const writes = posts(calls, `${BASE}/messages`).map((c) => bodyOf(c));
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
    },
  );

  it("a new ambiguous send retires the previous draft rejection", async () => {
    let attempt = 0;
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: () => {
        if (++attempt === 1)
          return json(400, { error: { code: "validation_failed", message: "Invalid" } });
        throw new TypeError("Connection reset");
      },
    });
    await renderChat();
    await screen.findByText("hi");
    sendComposer("draft");
    await screen.findByText(en.errors.validation_failed);
    await waitFor(() => expect(draftText()).toBe("draft"));
    sendComposer(" revised");
    await screen.findByText(en.chat.deliveryUnknown);
    expect(screen.queryByText(en.errors.validation_failed)).toBeNull();
    expect(attempt).toBe(2);
  });

  it("an ambiguous send leaves an independent stream failure visible", async () => {
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: () => {
        throw new TypeError("Connection reset");
      },
    });
    await renderChat();
    await screen.findByText("hi");
    act(() => FakeEventSource.instances[0]?.emit("error", { code: "auth.session_revoked" }));
    await screen.findByText(en.errors.auth.session_revoked);
    sendComposer("draft");
    await screen.findByText(en.chat.deliveryUnknown);
    expect(screen.getByText(en.errors.auth.session_revoked)).toBeTruthy();
  });

  it("retrying an older pending bubble does not clear the newer draft rejection", async () => {
    let attempt = 0;
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: (c) => {
        if (++attempt === 1) throw new TypeError("Connection reset");
        if (attempt === 2)
          return json(400, { error: { code: "validation_failed", message: "Invalid" } });
        if (attempt < 5) return json(403, { error: { code: "forbidden", message: "Forbidden" } });
        const { clientMessageId } = bodyOf(c) as { clientMessageId: string };
        return json(202, { event: userMsg(2, "original", { clientMessageId }) });
      },
    });
    await renderChat();
    await screen.findByText("hi");
    sendComposer("original");
    await screen.findByText(en.chat.deliveryUnknown);
    sendComposer("newer");
    await screen.findByText(en.errors.validation_failed);
    const user = userEvent.setup();
    for (const count of [3, 4]) {
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByRole("button", { name: "Dismiss failed message" });
      expect(attempt).toBe(count);
      expect(screen.getByText(en.errors.forbidden).closest("[data-pending]")).toBeTruthy();
      expect(screen.getByText(en.errors.validation_failed).closest("[data-pending]")).toBeNull();
      expect(draftText()).toBe("newer");
    }
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
    expect(attempt).toBe(5);
    expect(screen.getByText(en.errors.validation_failed)).toBeTruthy();
    expect(draftText()).toBe("newer");
  });

  describe("pending message focus", () => {
    const rejectedDescription = `${en.chat.deliveryRejected} ${en.errors.forbidden}`;

    function retryDescribedBy(description: string) {
      const retry = screen.getByRole("button", { name: "Retry", description });
      const alert = retry.closest("[data-pending]")?.querySelector('[role="alert"]');
      expect(retry.getAttribute("aria-describedby")).toBe(alert?.id);
      return retry;
    }

    async function unconfirmed() {
      let id = "";
      let reply!: (response: Response) => void;
      const response = new Promise<Response>((resolve) => {
        reply = resolve;
      });
      api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: (c) => {
          const { clientMessageId } = bodyOf(c) as { clientMessageId: string };
          if (id === clientMessageId) return response;
          if (!id) id = clientMessageId;
          throw new TypeError("Connection reset");
        },
      });
      await renderChat();
      await screen.findByText("hi");
      sendComposer("original");
      const retry = await screen.findByRole("button", { name: "Retry" });
      typeComposer("draft");
      retry.focus();
      return {
        user: userEvent.setup(),
        retry,
        event: userMsg(2, "original", { clientMessageId: id }),
        reject: () => reply(json(403, { error: { code: "forbidden", message: "Forbidden" } })),
        reply,
      };
    }

    it("returns to the composer after a successful keyboard retry", async () => {
      const { user, event, reply } = await unconfirmed();
      await user.keyboard("{Enter}");
      expect(document.activeElement).toBe(document.querySelector("[data-pending]"));
      expectDelivery(en.chat.status.sending);
      expect(draftText()).toBe("draft");
      reply(json(202, { event }));
      await waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
      expectDelivery(en.chat.interjectionPending);
      expect(document.activeElement).toBe(input());
      expect(draftText()).toBe("draft");
    });

    it("returns to Retry after rejection and to the composer after dismissal", async () => {
      const { user, reject } = await unconfirmed();
      expect(document.activeElement).toBe(retryDescribedBy(en.chat.deliveryUnknown));
      await user.keyboard("{Enter}");
      reject();
      const dismiss = await screen.findByRole("button", { name: "Dismiss failed message" });
      expect(screen.queryByText(en.chat.status.sending)).toBeNull();
      expect(screen.getByText(en.errors.forbidden).closest('[role="alert"]')).toBeTruthy();
      expect(screen.getByText(en.errors.forbidden).getAttribute("data-pre")).toBe("true");
      expect(document.activeElement).toBe(retryDescribedBy(rejectedDescription));
      await user.tab();
      expect(document.activeElement).toBe(dismiss);
      await user.keyboard(" ");
      expect(document.activeElement).toBe(input());
      expect(draftText()).toBe("draft");
    });

    it("leaves the composer focused if typing resumes before rejection", async () => {
      const { user, reject } = await unconfirmed();
      await user.keyboard("{Enter}");
      typeComposer(" continued");
      reject();
      await screen.findByRole("button", { name: "Dismiss failed message" });
      expect(document.activeElement).toBe(input());
      expect(draftText()).toBe("draft continued");
    });

    it.each(["retry", "elsewhere"])("handles a late receipt with focus on %s", async (target) => {
      const { user, event } = await unconfirmed();
      if (target === "elsewhere") await user.tab();
      const expected = target === "retry" ? input() : document.activeElement;
      act(() => FakeEventSource.instances[0]?.emit("event", event));
      await waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
      expect(document.activeElement).toBe(expected);
      expect(draftText()).toBe("draft");
    });

    it("leaves another pending message focused when the first retry fails", async () => {
      const { user, retry, reject } = await unconfirmed();
      sendComposer();
      await waitFor(() => expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(2));
      retry.focus();
      await user.keyboard("{Enter}");
      expect(document.activeElement).toBe(screen.getByText("original").closest("[data-pending]"));
      const other = screen.getByRole("button", { name: "Retry" });
      other.focus();
      reject();
      await screen.findByRole("button", { name: "Dismiss failed message" });
      expect(document.activeElement).toBe(other);
      expect(retryDescribedBy(rejectedDescription)).not.toBe(other);
      expect(retryDescribedBy(en.chat.deliveryUnknown)).toBe(other);
    });

    it.each(["held", "dragged away"])(
      "does not open the composer on a late receipt when the pointer is %s",
      async (gesture) => {
        const { user, event, retry } = await unconfirmed();
        if (gesture === "held") input().focus();
        await user.pointer({ target: retry, keys: "[MouseLeft>]" });
        if (gesture === "dragged away") {
          await user.pointer({ target: document.body, keys: "[/MouseLeft]" });
        }
        expect(document.activeElement).toBe(retry);
        act(() => FakeEventSource.instances[0]?.emit("event", event));
        await waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
        expect(document.activeElement).not.toBe(input());
        expect(draftText()).toBe("draft");
      },
    );

    it("does not resume keyboard recovery after clicking the waiting message", async () => {
      const { user, reject } = await unconfirmed();
      await user.keyboard("{Enter}");
      typeComposer(" continued");
      await user.click(screen.getByText("original"));
      const previous = document.activeElement;
      reject();
      await screen.findByRole("button", { name: "Dismiss failed message" });
      expect(document.activeElement).toBe(previous);
      expect(draftText()).toBe("draft continued");
    });

    it("does not open the composer for a pointer activation", async () => {
      const { user, retry, event, reply } = await unconfirmed();
      await user.click(retry);
      reply(json(202, { event }));
      await waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
      expect(document.activeElement).not.toBe(input());
    });
  });

  it("waits for a receipt before offering retry and settles only the matching message", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = api({
      [`GET ${BASE}/events`]: async (c) => {
        if (c.url.includes("after=1")) await held;
        return json(200, { events: [userMsg(1, "hi")] });
      },
      [`POST ${BASE}/messages`]: () =>
        json(408, { error: { code: "http_error", message: "timeout" } }),
    });
    await renderChat();
    await screen.findByText("hi");
    sendComposer("alpha");
    await screen.findByText(en.chat.deliveryChecking);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await act(async () => release());
    await screen.findByText(en.chat.deliveryUnknown);
    sendComposer("beta");
    await waitFor(() => expect(screen.getAllByText(en.chat.deliveryUnknown)).toHaveLength(2));
    typeComposer("gamma");
    const { clientMessageId } = bodyOf(posts(calls, `${BASE}/messages`)[0]) as {
      clientMessageId: string;
    };
    act(() =>
      FakeEventSource.instances[0]?.emit("event", userMsg(2, "alpha", { clientMessageId })),
    );
    await screen.findByText(en.chat.deliveryReceived);
    expect(document.querySelector("[data-pending]")?.textContent).toContain("beta");
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    expect(draftText()).toBe("gamma");
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(2);
  });

  it("isolates damaged fields and rows without losing valid attachments or picks", () => {
    const scope = JSON.stringify(["a1", "o1", "c1"]);
    const restore = vi.fn();
    const file = { kind: "file", name: "memo.pdf" };
    sessionStorage.setItem(
      `capybara:pending:${scope}`,
      JSON.stringify({
        at: Date.now(),
        items: [
          null,
          {},
          {
            message: {
              clientMessageId: "m1",
              text: "memo",
              files: [null, "f1"],
              skill: { name: 3 },
              tokens: {},
              display: {
                files: [false, { ...file, type: 42 }],
                skill: "Note",
                segments: [{ kind: "file", id: 1 }],
              },
            },
            pick: { model: { model: 1 }, effort: "high" },
          },
          { message: { clientMessageId: "m2", text: "later" }, pick: null },
        ],
      }),
    );
    renderHook(() => useMessageRecovery(scope, [], true, restore), {
      wrapper: ({ children }) => pageElement(children),
    });
    expect(restore.mock.calls).toEqual([
      [
        {
          message: {
            clientMessageId: "m1",
            text: "memo",
            files: ["f1"],
            display: { files: [file], skill: "Note" },
          },
          pick: { effort: "high" },
        },
      ],
      [{ message: { clientMessageId: "m2", text: "later" }, pick: {} }],
    ]);
  });

  const recoveryScope = JSON.stringify(["a1", "o1", "c1"]);
  const recoveryKey = `capybara:pending:${recoveryScope}`;
  function storedMessage(id: string, at = Date.now(), segments?: unknown[]) {
    sessionStorage.setItem(
      recoveryKey,
      JSON.stringify({
        at,
        items: [
          {
            message: {
              text: "read or copy",
              clientMessageId: id,
              display: { files: [], segments },
            },
            pick: {},
          },
        ],
      }),
    );
  }
  it("falls back to selectable text for blank recovered segments", async () => {
    const calls = api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    storedMessage("original", Date.now(), ["", " \n", "\t"]);
    await renderChat();
    await screen.findByRole("button", { name: "Retry" });
    const text = screen.getByText("read or copy");
    const range = document.createRange();
    range.selectNodeContents(text);
    expect(range.toString()).toBe("read or copy");
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it.each([
    ["overlong", "x".repeat(201)],
    ["control character", "a\u0001b"],
    ["lone surrogate", "a\ud800b"],
    ["whitespace", "  \u3000 "],
  ])("recovers text for copying only when the message id is invalid (%s)", async (_, id) => {
    const calls = api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    storedMessage(id);
    await renderChat();
    await screen.findByText("read or copy");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss recovered text" })).toBeTruthy();
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it.each([0, 1])("expires recovered sends only after 15 minutes (+%i ms)", (extra) => {
    const id = "🌙".repeat(100);
    const now = vi.spyOn(Date, "now").mockReturnValue(2000000);
    try {
      storedMessage(id, Date.now() - 15 * 60 * 1000 - extra);
      const restore = vi.fn();
      const { result } = renderHook(() => useMessageRecovery(recoveryScope, [], true, restore), {
        wrapper: ({ children }) => pageElement(children),
      });
      expect(result.current.copyOnly).toBeUndefined();
      expect([...result.current.pending.keys()]).toEqual(extra ? [] : [id]);
      expect(restore).toHaveBeenCalledTimes(extra ? 0 : 1);
    } finally {
      now.mockRestore();
    }
  });
  it("keeps readable text without a usable message id for copying only", async () => {
    const calls = api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    const key = `capybara:pending:${JSON.stringify(["a1", "o1", "c1"])}`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        at: Date.now(),
        items: [{ message: { clientMessageId: null, text: "only this remains" } }],
      }),
    );
    await renderChat();
    await screen.findByText("only this remains");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem(key)).toContain("only this remains");
    await userEvent.setup().click(screen.getByRole("button", { name: "Dismiss recovered text" }));
    expect(screen.queryByText("only this remains")).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("keeps the text and id of a damaged display without resending on restore", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: () =>
        json(202, {
          event: userMsg(2, "keep this", { clientMessageId: "original" }),
        }),
    });
    sessionStorage.setItem(
      `capybara:pending:${JSON.stringify(["a1", "o1", "c1"])}`,
      JSON.stringify({
        at: Date.now(),
        items: [
          {
            message: {
              clientMessageId: "original",
              text: "keep this",
              display: { files: "broken", skill: {}, segments: [null] },
            },
            pick: {},
          },
        ],
      }),
    );
    await renderChat();
    await screen.findByText("keep this");
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(en.chat.deliveryReceived);
    expect(bodyOf(posts(calls, `${BASE}/messages`)[0])).toMatchObject({
      clientMessageId: "original",
      text: "keep this",
    });
  });

  it.each(["refresh", "fast reload", "switch"])(
    "reconciles an unconfirmed message on %s before any manual retry",
    async (action) => {
      const calls = api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: () =>
          json(503, { error: { code: "internal", message: "timeout" } }),
      });
      await renderChat();
      await screen.findByText("hi");
      sendComposer("check again");
      await screen.findByText(en.chat.deliveryUnknown);
      const original = bodyOf(posts(calls, `${BASE}/messages`)[0]) as { clientMessageId: string };
      if (action !== "switch") window.dispatchEvent(new Event("pagehide"));
      cleanup();
      if (action === "fast reload") {
        const scope = JSON.stringify(["a1", "o1", "c1"]);
        expect(sessionStorage.getItem(`capybara:pending:${scope}`)).toContain(
          original.clientMessageId,
        );
        renderHook(() => useMessageRecovery(scope, [], false, vi.fn()), {
          wrapper: ({ children }) => pageElement(children),
        });
        window.dispatchEvent(new Event("pagehide"));
        cleanup();
      }
      const next = api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`POST ${BASE}/messages`]: () =>
          json(202, {
            event: userMsg(2, "check again", { clientMessageId: original.clientMessageId }),
          }),
      });
      await renderChat();
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(posts(next, `${BASE}/messages`)).toHaveLength(0);
      await userEvent.setup().click(retry);
      await screen.findByText(en.chat.deliveryReceived);
      expect(posts(next, `${BASE}/messages`).map((c) => bodyOf(c))).toEqual([original]);
    },
  );

  it("an unconfirmed submission retries with the original id and leaves later text alone", async () => {
    let received = false;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: (c) => {
        if (!received) {
          received = true;
          throw new TypeError("Connection reset");
        }
        const { clientMessageId } = bodyOf(c) as { clientMessageId: string };
        return json(202, { event: userMsg(2, "original", { clientMessageId }) });
      },
    });
    await renderChat();
    await screen.findByText("hi");
    sendComposer("original");
    typeComposer("next draft");
    await userEvent.setup().click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
    const writes = posts(calls, `${BASE}/messages`).map((c) => bodyOf(c));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(draftText()).toBe("next draft");
  });

  it("a late receipt clears the unconfirmed bubble without contaminating the next draft", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: (c) => {
        if (c.url.includes("after=1")) throw new TypeError("Still offline");
        return json(200, { events: [userMsg(1, "hi")] });
      },
      [`POST ${BASE}/messages`]: () => {
        throw new TypeError("Connection reset");
      },
    });
    await renderChat();
    await screen.findByText("hi");
    typeComposer("late");
    const user = userEvent.setup();
    const submit = () => user.click(screen.getByRole("button", { name: en.chat.send }));
    await submit();
    expect(draftText()).toBe("");
    await screen.findByRole("button", { name: "Retry" });
    typeComposer("independent");
    const { clientMessageId } = bodyOf(posts(calls, `${BASE}/messages`)[0]) as {
      clientMessageId: string;
    };
    act(() => FakeEventSource.instances[0]?.emit("event", userMsg(2, "late", { clientMessageId })));
    await waitFor(() => expect(document.querySelectorAll('[data-entry="user"]')).toHaveLength(2));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);
    expect(draftText()).toBe("independent");
  });

  it("a failed send keeps the clientMessageId for the retry; a changed draft gets a new one", async () => {
    let fail = 1;
    let seq = 2;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: (c) => {
        if (fail-- > 0)
          return json(400, { error: { code: "validation_failed", message: "Invalid message" } });
        return json(202, { event: userMsg(++seq, (bodyOf(c) as { text: string }).text) });
      },
    });
    await renderChat();
    await screen.findByText("hi");
    const user = userEvent.setup();
    const send = () => user.click(screen.getByRole("button", { name: en.chat.send }));
    typeComposer("first");
    await send();
    expect(draftText()).toBe("first");
    await send();
    await screen.findByText("first");
    typeComposer("second");
    await send();
    await screen.findByText("second");
    const ids = posts(calls, `${BASE}/messages`).map(
      (c) => (bodyOf(c) as { clientMessageId: string }).clientMessageId,
    );
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("a server error frame shows the translated error", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    await renderChat("zh");
    await screen.findByText("hi");
    act(() => FakeEventSource.instances[0]?.emit("error", { code: "auth.session_revoked" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      `${zh.errors.auth.session_revoked}`,
    );
  });

  it("reconnect: a stream the browser gave up reopens after the last seq it delivered", async () => {
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
      [`POST ${BASE}/messages`]: () => json(202, { event: userMsg(9, "later") }),
    });
    await renderChat();
    await screen.findByRole("button", { name: en.chat.stop });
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
    sendComposer("later");
    await screen.findByText("later");
    act(() => es.giveUp());
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
    expect(FakeEventSource.instances[1]?.url).toBe(`${BASE}/stream?after=3`);
    // Every successful open resets the reopen count: an idle conversation never says "lost".
    for (let i = 2; i <= 5; i++) {
      const s = FakeEventSource.instances[i - 1] as FakeEventSource;
      act(() => {
        s.emit("open");
        s.giveUp();
      });
      await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(i + 1));
    }
    expect(screen.queryByText(en.chat.streamLost)).toBeNull();
  });

  it("picking a model sends it with the next message only; a model without effort hides the picker", async () => {
    let seq = 1;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: (c) =>
        json(202, { event: userMsg(++seq, (bodyOf(c) as { text: string }).text) }),
    });
    await renderChat();
    await screen.findByText("hi");
    const user = userEvent.setup();
    // fake-1 declares no effort: the model chip names no effort, the mode menu has none
    const model = await screen.findByRole("button", { name: `${en.chat.pickModel}: Fake 1` });
    expect(screen.queryByRole("button", { name: new RegExp(`${en.chat.pickEffort}`) })).toBeNull();
    await user.click(model);
    await user.click(await screen.findByRole("menuitemradio", { name: /Fake 2/ }));
    // fake-2 does: the model · effort chip, and the effort segments in the model menu
    await screen.findByRole("button", { name: `${en.chat.pickModel}: Fake 2 Low` });
    await user.click(
      await screen.findByRole("button", { name: `${en.chat.pickModel}: Fake 2 Low` }),
    );
    await user.click(await screen.findByRole("menuitemradio", { name: "High" }));
    await user.keyboard("{Escape}");
    sendComposer("one");
    await screen.findByText("one");
    sendComposer("two");
    await screen.findByText("two");
    const bodies = posts(calls, `${BASE}/messages`).map(
      (c) => bodyOf(c) as Record<string, unknown>,
    );
    expect(bodies[0]).toMatchObject({
      model: { provider: "model-fake", model: "fake-2" },
      effort: "high",
    });
    expect(bodies[1]).not.toHaveProperty("model");
    expect(bodies[1]).not.toHaveProperty("effort");
  });

  it("rename from the title menu PATCHes and shows the title; changed: title refetches it, the sidebar only for a new title", async () => {
    let title: string | null = null;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}`]: () => json(200, CONV("c1", { title })),
      [`PATCH ${BASE}`]: (c) => {
        title = (bodyOf(c) as { title: string }).title;
        return json(200, CONV("c1", { title, titleSource: "manual" }));
      },
    });
    await renderChat();
    const refreshes = sidebarRefreshes();
    await screen.findByText("hi");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Untitled conversation/ }));
    await user.click(await screen.findByRole("menuitem", { name: en.chat.rename }));
    const field = await screen.findByRole("textbox", { name: "Title" });
    await user.type(field, "Quarterly numbers{Enter}");
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ title: "Quarterly numbers" });
    expect(await screen.findByRole("button", { name: /Quarterly numbers/ })).toBeTruthy();
    await vi.waitFor(() => expect(refreshes()).toBe(1));
    // the stream's frame for this rename: the title is the one shown, the sidebar is not read again
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "title" }));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(refreshes()).toBe(1);
    title = "Generated title";
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "title" }));
    expect(await screen.findByRole("button", { name: /Generated title/ })).toBeTruthy();
    await vi.waitFor(() => expect(refreshes()).toBe(2));
  });

  it("a failed rename restores the title it replaced (the title shows at once, then rolls back)", async () => {
    let fail: () => void = () => {};
    const failed = new Promise<void>((r) => {
      fail = r;
    });
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Kept" })),
      [`PATCH ${BASE}`]: async () => {
        await failed;
        return json(500, { error: { code: "internal", message: "x" } });
      },
    });
    await renderChat();
    await screen.findByText("hi");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Kept/ }));
    await user.click(await screen.findByRole("menuitem", { name: en.chat.rename }));
    const field = await screen.findByRole("textbox", { name: "Title" });
    await user.clear(field);
    await user.type(field, "Quarterly numbers{Enter}");
    // the row takes the new title before the kernel answers (the dialog stays open meanwhile, so
    // the title bar is behind it)
    const title = (name: RegExp) => screen.queryByRole("button", { name, hidden: true });
    await vi.waitFor(() => expect(title(/^Quarterly numbers/)).not.toBeNull());
    await act(async () => fail());
    // the kernel refused: the title it replaced is back, the error is told
    await vi.waitFor(() => expect(title(/^Kept/)).not.toBeNull());
    expect(title(/^Quarterly numbers/)).toBeNull();
    expect(await screen.findByText(en.errors.internal)).toBeTruthy();
  });

  it("while the run waits for a person the properties' elapsed time stops at the wait (no running timer)", async () => {
    const at = (e: ReturnType<typeof ev>, s: number) => ({
      ...e,
      createdAt: new Date(Date.UTC(2026, 9, 26, 6, 0, 0) + s * 1000).toISOString(),
    });
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            at(userMsg(1, "hi"), 0),
            at(runStarted(2), 1),
            at(
              ev(3, "question_asked", {
                step: 0,
                callId: "c2",
                questionId: "q1",
                form: { title: "t", fields: [] },
                expiresAt: "2026-10-27T00:00:00.000Z",
              }),
              8,
            ),
          ],
        }),
    });
    window.history.replaceState(null, "", "/chat/c1#properties");
    await renderChat("en");
    await screen.findByText("hi");
    // 7 s of work before the question; the days since then are waiting, not working
    expect(await screen.findByText("Turn 1 · 7s elapsed")).toBeTruthy();
    expect(screen.getAllByText(en.chat.status.waiting).length).toBeGreaterThan(0);
    // a later render (the answer typed, a refetch) reads the same: the wait never ticks
    await act(() => new Promise((r) => setTimeout(r, 1100)));
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "queue" }));
    expect(screen.getByText("Turn 1 · 7s elapsed")).toBeTruthy();
    window.history.replaceState(null, "", "/");
  });

  it("a run starting, waiting and ending tells the sidebar (its state dot follows)", async () => {
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Kept" })),
    });
    await renderChat();
    await screen.findByText("hi");
    await screen.findByRole("button", { name: /Kept/ });
    const refreshes = sidebarRefreshes();
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("event", runStarted(2)));
    await vi.waitFor(() => expect(refreshes()).toBe(1));
    act(() =>
      es.emit(
        "event",
        ev(
          3,
          "question_asked",
          {
            step: 0,
            callId: "c2",
            questionId: "q1",
            form: { title: "t", fields: [] },
            expiresAt: "2026-10-19T00:00:00.000Z",
          },
          "r1",
        ),
      ),
    );
    await vi.waitFor(() => expect(refreshes()).toBe(2));
    act(() => es.emit("event", ev(4, "run_aborted", { byAccountId: "a1", reason: "user" }, "r1")));
    await vi.waitFor(() => expect(refreshes()).toBe(3));
    // an event that leaves the run phase as it was sends no further notice
    act(() => es.emit("event", userMsg(5, "again")));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(refreshes()).toBe(3);
  });

  it.each(["archived", "deleted"])(
    "a conversation %s elsewhere tells the sidebar (changed on the stream)",
    async (what) => {
      api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Kept" })),
      });
      await renderChat();
      await screen.findByText("hi");
      await screen.findByRole("button", { name: /Kept/ });
      const refreshes = sidebarRefreshes();
      act(() => FakeEventSource.instances[0]?.emit("changed", { what }));
      expect(refreshes()).toBe(1);
    },
  );

  it("the open conversation deleted elsewhere goes to / (a new conversation)", async () => {
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Kept" })),
    });
    await renderChat();
    await screen.findByText("hi");
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "deleted" }));
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("overlapping reads of the conversation: the latest request wins, not the latest answer (m7)", async () => {
    let n = 0;
    let releaseSlow!: () => void;
    const slow = new Promise<void>((r) => {
      releaseSlow = r;
    });
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}`]: async () => {
        n += 1;
        // the second read answers last, with an older title
        if (n === 2) {
          await slow;
          return json(200, CONV("c1", { title: "Stale title" }));
        }
        return json(200, CONV("c1", { title: n === 1 ? null : "Fresh title" }));
      },
    });
    await renderChat();
    const refreshes = sidebarRefreshes();
    await screen.findByText("hi");
    await vi.waitFor(() => expect(n).toBe(1));
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "title" }));
    await vi.waitFor(() => expect(n).toBe(2));
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "title" }));
    expect(await screen.findByRole("button", { name: /Fresh title/ })).toBeTruthy();
    await act(async () => {
      releaseSlow();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("button", { name: /Stale title/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Fresh title/ })).toBeTruthy();
    // the sidebar heard of each new title
    expect(refreshes()).toBe(2);
  });

  it("a failed run keeps one retry identity during disconnect and repeated clicks", async () => {
    let reject!: (error: Error) => void;
    const events = [
      userMsg(1, "hello"),
      runStarted(2),
      ev(3, "run_failed", { error: { code: "model.timeout", message: "x" } }),
    ];
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events }),
      [`POST ${BASE}/messages`]: () =>
        new Promise<Response>((_, fail) => {
          reject = fail;
        }),
    });
    await renderChat();
    const first = await screen.findByRole("button", { name: "Retry" });
    act(() => {
      first.click();
      first.click();
    });
    const writes = () => posts(calls, `${BASE}/messages`).map((c) => bodyOf(c));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await act(async () => reject(new TypeError("Connection reset")));
    await userEvent.setup().click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual(writes()[0]);
    const { clientMessageId } = writes()[0] as { clientMessageId: string };
    act(() =>
      FakeEventSource.instances[0]?.emit(
        "event",
        userMsg(4, "hello", { clientMessageId, retryOf: 1 }),
      ),
    );
    await act(async () => reject(new TypeError("Connection reset")));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("Retry on the failed run row re-sends the last message with retryOf", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "hello"),
            runStarted(2),
            ev(3, "run_failed", { error: { code: "model.timeout", message: "x" } }),
          ],
        }),
      [`POST ${BASE}/messages`]: () => json(202, { event: userMsg(4, "hello", { retryOf: 1 }) }),
    });
    await renderChat();
    const retry = await screen.findByRole("button", { name: "Retry" });
    await userEvent.setup().click(retry);
    expect(bodyOf(posts(calls, `${BASE}/messages`)[0])).toMatchObject({
      text: "hello",
      retryOf: 1,
    });
    // The retry folds into the run row instead of a second bubble.
    await vi.waitFor(() => expect(screen.getAllByText("hello")).toHaveLength(1));
    expect(document.querySelector('[data-run-status="failed"]')?.textContent).toContain(
      en.chat.run.failedRetried,
    );
  });

  it("a run blocked by a policy hook names the extension; an old pinned-skill failure reads as its code", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "hi"),
            runStarted(2),
            ev(3, "hook_denied", {
              mount: "model.request",
              plugin: "guard",
              reason: "no",
              cause: "deny",
              step: 0,
            }),
            ev(4, "run_failed", { error: { code: "run.hook_denied", message: "x" } }),
            userMsg(5, "again"),
            runStarted(6, "r2"),
            ev(
              7,
              "run_failed",
              {
                error: {
                  code: "storage.unavailable",
                  message: 'Pinned skill "notes" cannot be read',
                },
              },
              "r2",
            ),
          ],
        }),
    });
    await renderChat();
    await screen.findByText("again");
    const [hook, pinned] = [
      ...document.querySelectorAll<HTMLElement>('[data-run-status="failed"]'),
    ];
    expect(hook?.textContent).toContain(en.errors.run.hook_denied.replace("{plugin}", "guard"));
    // a denial is not retried (the policy would deny it again)
    expect(within(hook as HTMLElement).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(pinned?.textContent).toContain(en.errors.storage.unavailable);
    // the kernel's text (it names the skill) stays behind the raw-error toggle
    expect(pinned?.textContent).not.toContain('Pinned skill "notes" cannot be read');
    await userEvent
      .setup()
      .click(within(pinned as HTMLElement).getByRole("button", { name: "Raw error" }));
    expect(pinned?.textContent).toContain('Pinned skill "notes" cannot be read');
  });

  it("thinking shows by the model's capabilities.reasoning", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "hi"),
            runStarted(2),
            ev(3, "assistant_message", {
              step: 0,
              content: [
                { type: "thinking", text: "deep thought" },
                { type: "text", text: "answer" },
              ],
              stopReason: "end_turn",
            }),
          ],
        }),
      "GET /api/v1/orgs/o1/models": () =>
        json(200, {
          providers: [
            {
              provider: "model-fake",
              models: [
                {
                  id: "fake-1",
                  displayName: "Fake 1",
                  capabilities: { reasoning: false },
                  parameters: [],
                },
              ],
            },
          ],
        }),
    });
    await renderChat();
    await screen.findByText("answer");
    await vi.waitFor(() => expect(screen.queryByText(/^Thought for/)).toBeNull());
  });
});

describe("the conversation page's server gate", () => {
  it("a conversation the kernel does not show is the not-found state in the shell; without an org nothing renders", async () => {
    const calls = stubApi({});
    // a missing object is no unknown route: the page renders its not-found state (HTTP 200)
    await renderChatRoute({
      routes: {
        [`GET ${BASE}`]: () =>
          json(404, { error: { code: "conversation.not_found", message: "x" } }),
        [`GET ${BASE}/events`]: () =>
          json(404, { error: { code: "conversation.not_found", message: "x" } }),
      },
    });
    expect(screen.getAllByRole("heading", { name: en.notFound.title }).length).toBeGreaterThan(0);
    expect(document.querySelector('[data-template="ConversationPage"]')).toBeNull();
    expect(calls).toEqual([]);
    cleanup();
    const none = await renderChatRoute({ routes: {}, me: { ...ME, currentOrgId: null } });
    expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
    expect(document.querySelector('[data-template="ConversationPage"]')).toBeNull();
  });
});

describe("the properties panel's device mark", () => {
  it("the device carries its neutral sandbox mark, never a daily mode", async () => {
    const device = envView("e1", "Laptop", {
      dialIn: true,
      provider: "@local",
      online: true,
      sandbox: {
        ...ENV_SANDBOX,
        outsideSandbox: true,
      },
    });
    api({
      [`GET ${BASE}`]: () => json(200, CONV("c1", { deviceId: "e1" })),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}/device`]: () => json(200, { device }),
    });
    window.history.replaceState(null, "", "/chat/c1#properties");
    await renderChat();
    const props = await screen.findByRole("complementary", { name: "Properties" });
    const badge = await vi.waitFor(() => {
      const b = props.querySelector(".cb-badge");
      if (b === null) throw new Error("no mark yet");
      return b;
    });
    expect(badge.textContent).toBe(en.devices.sandbox.mark.outside);
    expect(badge.getAttribute("data-tone")).toBe("default");
    window.history.replaceState(null, "", "/");
  });
});

describe("server-decided failures (ruling R5)", () => {
  const failed = () => json(500, { error: { code: "internal", message: "x" } });

  it("a secondary read the kernel fails draws its section's error state; the browser reads nothing", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}/device`]: failed,
      [`GET ${BASE}/files`]: failed,
      [`GET ${BASE}/queue`]: failed,
      "GET /api/v1/orgs/o1/ui/contributions": failed,
      "GET /api/v1/orgs/o1/connectors": () =>
        json(403, { error: { code: "forbidden", message: "x" } }),
    });
    window.history.replaceState(null, "", "/chat/c1#properties");
    await renderChat();
    const props = await screen.findByRole("complementary", { name: "Properties" });
    expect(within(props).getByText(new RegExp(en.chatPanel.deviceFailed))).toBeTruthy();
    expect(screen.getByText("hi")).toBeTruthy();
    expect(calls).toEqual([]);
    window.history.replaceState(null, "", "/");
  });

  it("anything that is not a kernel refusal or failure propagates (a fetch bug)", async () => {
    stubApi({});
    await expect(
      renderChatRoute({
        routes: {
          [`GET ${BASE}`]: () => json(200, CONV()),
          [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
          [`GET ${BASE}/files`]: () => {
            throw new TypeError("boom");
          },
        },
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe("the first open after the server's snapshot (web query cache spec §6)", () => {
  it("an open of a named conversation that delivers no event reads nothing outside the log", async () => {
    const calls = api({
      [`GET ${BASE}`]: () => json(200, CONV("c1", { title: "Kept" })),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
    });
    await renderChat();
    expect(calls).toEqual([]);
    act(() => FakeEventSource.instances[0]?.emit("open"));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(calls).toEqual([]);
  });

  it("a catch-up that delivers events reads the pieces outside the log again", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
    });
    await renderChat();
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => {
      es.emit("open");
      es.emit("event", userMsg(2, "while away"));
    });
    await vi.waitFor(() =>
      expect(new Set(calls.map((c) => c.url.split("?")[0]))).toEqual(
        new Set([BASE, `${BASE}/queue`, `${BASE}/files`, `${BASE}/device`, `${BASE}/permissions`]),
      ),
    );
    expect(await screen.findByText("while away")).toBeTruthy();
  });
});

describe("switching conversations", () => {
  it("never shows the previous conversation's queue or draft under the new id", async () => {
    stubApi({
      [`GET ${BASE}`]: () => json(200, CONV("c1")),
      "GET /api/v1/orgs/o1/conversations/c2": () => json(200, CONV("c2")),
      "GET /api/v1/orgs/o1/agents": () => json(200, AGENTS),
      "GET /api/v1/orgs/o1/models": () => json(200, MODELS),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "in one")] }),
      "GET /api/v1/orgs/o1/conversations/c2/events": () =>
        json(200, {
          events: [
            ev(
              1,
              "user_message",
              { content: [{ type: "text", text: "in two" }], authorAccountId: "a1" },
              null,
              "c2",
            ),
          ],
        }),
      [`GET ${BASE}/queue`]: () =>
        json(200, {
          items: [
            {
              id: "q1",
              text: "queued in one",
              files: [],
              attachments: [],
              clientMessageId: "x",
              createdAt: "2026-10-26T06:00:00.000Z",
              position: 1,
            },
          ],
          paused: false,
        }),
      "GET /api/v1/orgs/o1/conversations/c2/queue": () => json(200, { items: [], paused: false }),
    });
    const r = await renderChat();
    expect(await screen.findByText("queued in one")).toBeTruthy();
    typeComposer("draft for one");
    // the client navigation to c2: the same view gets new props and reads c2 from the browser
    const element = await ChatPage({ params: Promise.resolve({ conversationId: "c2" }) });
    r.rerender(pageElement(element, { locale: "en" }));
    expect(await screen.findByText("in two")).toBeTruthy();
    expect(screen.queryByText("queued in one")).toBeNull();
    expect(screen.queryByText("in one")).toBeNull();
    expect(draftText()).toBe("");
  });
});

/** The reads of `/` (the new conversation) on the server. */
const NEW_CHAT = {
  "GET /api/v1/orgs/o1/files/limits": () => json(200, LIMITS),
  "GET /api/v1/orgs/o1/agents": () => json(200, AGENTS),
  "GET /api/v1/orgs/o1/models": () => json(200, MODELS),
  "GET /api/v1/orgs/o1/devices": () => json(200, DEVICES),
  "GET /api/v1/orgs/o1/conversation-targets": () => json(200, { targets: [] }),
  ...noProjects(),
  "GET /api/v1/orgs/o1/conversations/groups": () => json(200, { groups: [], next: null }),
};

/** A chip of the new conversation's agents row. */
const agentChip = (name: string) =>
  within(screen.getByRole("group", { name: "Choose an agent" })).getByRole("button", { name });

describe("a new conversation (/)", () => {
  it("?agent= picks the agent; the first send creates the conversation and replaces the URL", async () => {
    resetNavigation("/");
    const calls = stubApi({
      "POST /api/v1/orgs/o1/conversations/first-message": () =>
        json(201, {
          ...CONV("c9", { agentId: "ag2" }),
          event: userMsg(1, "start"),
          events: [userMsg(1, "start")],
        }),
    });
    const { calls: server } = await renderRouteWithCache("/?agent=ag2", NEW_CHAT);
    // the first paint is the server's: agents, the most recent agent and the models
    expect(agentChip("Second agent").getAttribute("aria-pressed")).toBe("true");
    expect(server.map((c) => c.url)).toEqual(
      expect.arrayContaining([
        "/api/v1/orgs/o1/agents",
        "/api/v1/orgs/o1/models?kind=chat",
        "/api/v1/orgs/o1/conversations/groups",
        "/api/v1/orgs/o1/files/limits",
      ]),
    );
    // Nothing is fetched in the browser, and nothing is created before the first send.
    expect(calls).toEqual([]);
    sendComposer("start");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      agentId: "ag2",
      message: { text: "start" },
    });
  });

  it("without ?agent= the agent most recently talked to is picked, and the agents row changes it", async () => {
    resetNavigation("/");
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/", {
      ...NEW_CHAT,
      "GET /api/v1/orgs/o1/conversations/groups": () =>
        json(200, {
          groups: [],
          recentAgentIds: ["ag2"],
          next: null,
        }),
    });
    expect(agentChip("Second agent").getAttribute("aria-pressed")).toBe("true");
    // the agents row changes it (the composer has no agent picker here)
    expect(screen.queryByRole("button", { name: /: Second agent$/ })).toBeNull();
    await userEvent.setup().click(agentChip("Echo agent"));
    expect(agentChip("Echo agent").getAttribute("aria-pressed")).toBe("true");
    expect(input().getAttribute("aria-placeholder")).toBe("What should Echo agent do?");
  });
});

describe("the first message from / (conversation send spec §2.1)", () => {
  const C9 = "/api/v1/orgs/o1/conversations/c9";

  async function startNew() {
    resetNavigation("/");
    let answer: (r: Response) => void = () => {};
    let cmid = "";
    const calls = stubApi({
      "POST /api/v1/orgs/o1/conversations/first-message": (c) => {
        cmid = (bodyOf(c) as { message: { clientMessageId: string } }).message.clientMessageId;
        return new Promise<Response>((r) => {
          answer = r;
        });
      },
      // the sidebar's groups read again after the create, and never answer here
      "GET /api/v1/orgs/o1/conversations/groups": () => new Promise<Response>(() => {}),
    });
    const { client } = await renderRouteWithCache("/", NEW_CHAT);
    return { calls, client, answer: (r: Response) => answer(r), cmid: () => cmid };
  }

  async function attach(name: string) {
    const file = new File(["a"], name, { type: "image/png" });
    await userEvent
      .setup()
      .upload(document.querySelector('input[type="file"]') as HTMLInputElement, file);
    await screen.findByRole("button", { name: `Remove ${name}` });
  }

  it.each(["rejected", "created"])(
    "keeps both attachments and lets interrupted uploads retry after the first message is %s",
    async (outcome) => {
      using upload = vi.spyOn(uploads, "uploadFile").mockImplementation(async (_, file) => {
        if (file.name === "pending.png") return new Promise<uploads.UploadedFile>(() => {});
        return { id: file.name, name: file.name, contentType: file.type, size: file.size };
      });
      const d = await startNew();
      await attach("alpha.png");
      await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
      sendComposer();
      await vi.waitFor(() => expect(d.cmid()).not.toBe(""));
      await attach("beta.png");
      await attach("pending.png");
      typeComposer("beta");
      if (outcome === "rejected") {
        await act(async () =>
          d.answer(json(400, { error: { code: "validation_failed", message: "no" } })),
        );
      } else {
        const event = userMsg(1, "alpha", { clientMessageId: d.cmid() });
        await act(async () =>
          d.answer(json(201, { conversation: CONV("c9").conversation, event, events: [event] })),
        );
        cleanup();
        resetNavigation("/chat/c9");
        params.conversationId = "c9";
        await renderRouteEmptyCache("/chat/c9", snapshotDefaults("c9"), { client: d.client });
      }
      if (outcome === "rejected") {
        expect(screen.getByRole("button", { name: "Remove alpha.png" })).toBeTruthy();
        expect.soft(screen.queryByRole("button", { name: "Remove beta.png" })).toBeTruthy();
      }
      expect.soft(draftText()).toBe("beta");
      expect(screen.queryByRole("progressbar")).toBeNull();
      upload.mockResolvedValueOnce({
        id: "done",
        name: "pending.png",
        contentType: "image/png",
        size: 1,
      });
      await userEvent.setup().click(screen.getByRole("button", { name: "Retry pending.png" }));
      await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
      expect(upload).toHaveBeenCalledTimes(4);
    },
  );

  it("switches to the conversation layout with the pending bubble at once", async () => {
    const d = await startNew();
    sendComposer("start");
    expect(draftText()).toBe("");
    expect(document.querySelector('[data-part="new-conversation-body"]')).toBeNull();
    const bubble = screen.getByText("start", { selector: '[data-part="bubble-body"]' });
    expect(bubble.closest("[data-pending]")).not.toBeNull();
    await vi.waitFor(() => expect(d.calls.some((c) => c.method === "POST")).toBe(true));
  });

  it("seeds the cache from the answer and navigates without waiting for the groups", async () => {
    const d = await startNew();
    sendComposer("start");
    await vi.waitFor(() => expect(d.calls.some((c) => c.method === "POST")).toBe(true));
    const event = userMsg(1, "start", { clientMessageId: d.cmid() });
    const conversation = CONV("c9").conversation;
    await act(async () => d.answer(json(201, { conversation, event, events: [event] })));
    // the groups' read never answers: the navigation does not wait for it
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const c = keys.org("o1").conversation("c9");
    expect(d.client.getQueryData(c.row())).toEqual(conversation);
    expect(d.client.getQueryData(c.events())).toEqual({ events: [event], turnsBefore: 0 });
    expect(d.client.getQueryData(c.queue())).toEqual({ items: [], paused: false });
    expect(d.client.getQueryData(c.files())).toEqual([]);
    expect(d.client.getQueryData(c.device())).toBeNull();

    // /chat/c9 paints from the seeded cache: no read of the row, events, queue or files, and
    // the stream opens after the event's seq
    cleanup();
    FakeEventSource.instances = [];
    resetNavigation("/chat/c9");
    params.conversationId = "c9";
    const { calls } = await renderRouteEmptyCache("/chat/c9", snapshotDefaults("c9"), {
      client: d.client,
    });
    expect(screen.getByText("start", { selector: '[data-part="bubble-body"]' })).toBeTruthy();
    expect(FakeEventSource.instances.map((e) => e.url)).toEqual([`${C9}/stream?after=1`]);
    // The receipt carries over navigation while this tab waits for the first run.
    expectDelivery(en.chat.interjectionPending);
    await new Promise((r) => setTimeout(r, 20));
    const reads = calls.filter((x) => x.method === "GET").map((x) => x.url.split("?")[0]);
    for (const path of [C9, `${C9}/events`, `${C9}/queue`, `${C9}/files`, `${C9}/device`])
      expect(reads).not.toContain(path);
  });

  it("a create that switched the model answers both events: /chat/<id> reads no events and streams after the last (no skeleton)", async () => {
    const d = await startNew();
    sendComposer("start");
    await vi.waitFor(() => expect(d.calls.some((c) => c.method === "POST")).toBe(true));
    const switched = ev(
      1,
      "model_switched",
      {
        model: { provider: "model-fake", model: "fake-2" },
        effort: null,
        byAccountId: "a1",
        reason: "user",
      },
      null,
      "c9",
    );
    const event = { ...userMsg(2, "start", { clientMessageId: d.cmid() }), conversationId: "c9" };
    const conversation = CONV("c9").conversation;
    await act(async () => d.answer(json(201, { conversation, event, events: [switched, event] })));
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const c = keys.org("o1").conversation("c9");
    expect(d.client.getQueryData(c.events())).toEqual({
      events: [switched, event],
      turnsBefore: 0,
    });

    cleanup();
    FakeEventSource.instances = [];
    resetNavigation("/chat/c9");
    params.conversationId = "c9";
    const { container, calls } = await renderRouteEmptyCache("/chat/c9", snapshotDefaults("c9"), {
      client: d.client,
    });
    // painted from the seed: the bubble, never the thread's loading state
    expect(screen.getByText("start", { selector: '[data-part="bubble-body"]' })).toBeTruthy();
    expect(container.querySelector('[data-part="loading-turn"]')).toBeNull();
    expect(FakeEventSource.instances.map((e) => e.url)).toEqual([`${C9}/stream?after=2`]);
    await new Promise((r) => setTimeout(r, 20));
    const reads = calls.filter((x) => x.method === "GET").map((x) => x.url.split("?")[0]);
    expect(reads).not.toContain(`${C9}/events`);
  });

  it("a second ↵ before the conversation exists keeps the text and says why, until it exists", async () => {
    const d = await startNew();
    sendComposer("start");
    expect(screen.queryByText(en.chat.sendAfterCreate)).toBeNull();
    await vi.waitFor(() => expect(d.cmid()).not.toBe(""));
    sendComposer("again");
    expect(draftText()).toBe("again");
    expect(screen.getByText(en.chat.sendAfterCreate)).toBeTruthy();
    expect(zh.chat.sendAfterCreate).toBe("会话创建后即可继续发送");
    expect(en.chat.sendAfterCreate).toBe("You can send again once the conversation is created");
    expect(d.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    const event = userMsg(1, "start", { clientMessageId: d.cmid() });
    await act(async () =>
      d.answer(json(201, { conversation: CONV("c9").conversation, event, events: [event] })),
    );
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(screen.queryByText(en.chat.sendAfterCreate)).toBeNull();

    cleanup();
    resetNavigation("/chat/c9");
    params.conversationId = "c9";
    await renderRouteEmptyCache("/chat/c9", snapshotDefaults("c9"), { client: d.client });
    expect(draftText()).toBe("again");
    cleanup();
    await renderRouteEmptyCache("/chat/c9", snapshotDefaults("c9"), { client: d.client });
    expect(draftText()).toBe("");
  });

  it("preserves the next draft when the first message times out, then retries only the original", async () => {
    const d = await startNew();
    sendComposer("alpha");
    await vi.waitFor(() => expect(d.calls.some((c) => c.method === "POST")).toBe(true));
    typeComposer("beta");
    await act(async () =>
      d.answer(json(408, { error: { code: "http_error", message: "timeout" } })),
    );
    expect(
      await screen.findByRole("button", { name: en.chat.firstSend.retryOriginal }),
    ).toBeTruthy();
    expect(draftText()).toBe("beta");
    expect(document.body.textContent).toContain("alpha");
    const first = d.cmid();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: en.chat.firstSend.retryOriginal }));
    const writes = d.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => bodyOf(c))).toEqual([bodyOf(writes[0]), bodyOf(writes[0])]);
    const event = userMsg(1, "alpha", { clientMessageId: first });
    await act(async () =>
      d.answer(json(201, { conversation: CONV("c9").conversation, event, events: [event] })),
    );
    expect(await screen.findByRole("link", { name: en.chat.firstSend.open })).toBeTruthy();
    expect(draftText()).toBe("beta");
  });

  it("returns a refused first message before the next draft", async () => {
    const d = await startNew();
    sendComposer("alpha");
    await vi.waitFor(() => expect(d.calls.some((c) => c.method === "POST")).toBe(true));
    typeComposer("beta");
    await act(async () =>
      d.answer(json(400, { error: { code: "validation_failed", message: "invalid" } })),
    );
    expect(draftText()).toBe("alpha\nbeta");
  });

  it("a failed create goes back to the new conversation with the text in the composer", async () => {
    const d = await startNew();
    sendComposer("start");
    await vi.waitFor(() => expect(d.calls.some((c) => c.method === "POST")).toBe(true));
    await act(async () => d.answer(json(500, { error: { code: "internal", message: "boom" } })));
    await vi.waitFor(() => expect(draftText()).toBe("start"));
    expect(screen.queryByText("start", { selector: '[data-part="bubble-body"]' })).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe("the new conversation once the org can run", () => {
  it("with a model and an agent the composer shows as before", async () => {
    resetNavigation("/");
    expectNoFirstPaintFetch();
    const { container } = await renderRouteWithCache("/", NEW_CHAT);
    expect(agentChip("Echo agent")).toBeTruthy();
    expect(input()).toBeTruthy();
    expect(container.querySelector('[data-template="OnboardingPage"]')).toBeNull();
  });

  it("while the org is in setup, the page renders nothing (the frame draws the setup home)", async () => {
    resetNavigation("/");
    expectNoFirstPaintFetch();
    const { container, calls } = await renderRouteWithCache("/", NEW_CHAT, {
      readiness: {
        ...NOT_READY,
        modelProvider: "none",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
      },
    });
    expect(container.querySelector('[data-template="ConversationPage"]')).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/agents"))).toBe(false);
  });
});

describe("the conversation page in the app frame", () => {
  const twoOrgs = (currentOrgId: string) => ({
    ...ME,
    currentOrgId,
    memberships: [...ME.memberships, { orgId: "o2", slug: "b", name: "Beta", role: "member" }],
  });

  it("switching org opens the new org's home with a full navigation and never reads the conversation with the new org", async () => {
    const calls = api({
      "PUT /api/v1/me/current-org": () => new Response(null, { status: 204 }),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
    });
    const { element } = await onServer(
      () => ChatPage({ params: Promise.resolve({ conversationId: "c1" }) }),
      { ...snapshotDefaults("c1"), ...lastStubRoutes() },
      { me: twoOrgs("o1") },
    );
    renderFrame(shellOf(twoOrgs("o1")), element, {
      locale: "en",
      version: "v0",
    });
    await screen.findByText("hi");
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: /^Current organization: .*, switch organization$/ }),
    );
    // jsdom has no layout: pick the item with the keyboard (see design menu-submenu tests)
    (await screen.findByRole("menuitemradio", { name: "Beta" })).focus();
    await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
    expect(router.push).not.toHaveBeenCalled();
    // the old org's conversation stays until the new document replaces it
    expect(screen.getByText("hi")).toBeTruthy();
    expect(calls.some((c) => c.url.includes("/orgs/o2/"))).toBe(false);
  });
});

describe("composer: / prompts and @ connector resources", () => {
  const APPS = "/api/v1/orgs/o1/connectors";
  const PROMPTS = {
    prompts: [
      {
        connectorId: "a1",
        connectorSlug: "docs",
        connectorName: "Docs",
        name: "summarize",
        description: "Summarize a topic",
        arguments: [{ name: "topic", description: "What to summarize", required: true }],
      },
    ],
    unavailable: [{ connectorId: "a2", connectorName: "Mail", reason: "not_connected" }],
  };
  const RESOURCES = {
    resources: [
      {
        connectorId: "a1",
        connectorSlug: "docs",
        connectorName: "Docs",
        uri: "docs://handbook",
        name: "Handbook",
      },
    ],
    unavailable: [],
  };

  it("/ lists the prompts; arguments in a dialog; the rendered text goes into the input", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${APPS}/prompts`]: () => json(200, PROMPTS),
      [`POST ${APPS}/a1/prompts/summarize`]: () => json(200, { text: "Summarize cats please" }),
      "GET /api/v1/orgs/o1/agents/ag1/invocable-skills": () => json(200, { skills: [] }),
    });
    await renderChat();
    await screen.findByText("hi");
    const user = userEvent.setup();
    typeComposer("/");
    // the trigger stays in the text: what follows it is the menu's query
    expect(draftText()).toBe("/");
    // the prompt's name (no leading `/`), its description as the row's description
    const option = await screen.findByRole("option", { name: "summarize" });
    expect(option.textContent).toContain("Summarize a topic");
    // an unavailable connector says why with its badge
    expect(
      screen.getByRole("option", { name: `Mail ${en.chat.connectorUnavailable.not_connected}` }),
    ).toBeTruthy();
    await user.click(option);
    // the rendered prompt replaces the draft (the `/` with it) once the dialog inserts it
    const dialog = await screen.findByRole("dialog", { name: "/docs:summarize" });
    await user.type(within(dialog).getByLabelText(/topic/), "cats");
    await user.click(within(dialog).getByRole("button", { name: en.chat.insertPrompt }));
    await vi.waitFor(() => expect(draftText()).toBe("Summarize cats please"));
    expect(bodyOf(calls.find((c) => c.url === `${APPS}/a1/prompts/summarize`))).toEqual({
      arguments: { topic: "cats" },
    });
  });

  it("@ → a connector's resources: the pick is a token sent with the message; the bubble shows it, not its body", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      "GET /api/v1/orgs/o1/agents/ag1/mentionable-connectors": () =>
        json(200, {
          connectors: [
            {
              id: "a1",
              slug: "docs",
              name: "Docs",
              icon: null,
              state: "ready",
              credential: "none",
              toolCount: 1,
              resources: true,
            },
          ],
        }),
      [`GET ${APPS}/resources`]: () => json(200, RESOURCES),
      [`POST ${BASE}/messages`]: (c) =>
        json(202, {
          event: ev(
            2,
            "user_message",
            {
              content: [
                { type: "text", text: "read [resource: Handbook from Docs]" },
                { type: "text", text: "[resource: Handbook from Docs] Attached resource …" },
              ],
              attachments: [
                { appId: "a1", appName: "Docs", uri: "docs://handbook", name: "Handbook" },
              ],
              inline: [
                {
                  kind: "resource",
                  start: 5,
                  end: 35,
                  label: "Handbook",
                  ref: { connectorId: "a1", uri: "docs://handbook" },
                },
              ],
              clientMessageId: (bodyOf(c) as { clientMessageId: string }).clientMessageId,
              authorAccountId: "a1",
            },
            null,
          ),
        }),
    });
    await renderChat();
    await screen.findByText("hi");
    const user = userEvent.setup();
    typeComposer("read @");
    expect(draftText()).toBe("read @");
    await screen.findByRole("option", { name: /Docs/ });
    // → opens the connector's resources (its second level)
    pressComposer("ArrowRight");
    await user.click(await screen.findByRole("option", { name: /Handbook/ }));
    // the pick replaces the trigger with the resource's token
    expect(draftText()).toBe("read @Handbook ");
    expect(screen.getByRole("img", { name: "Resource: Handbook" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: en.chat.send }));
    expect(bodyOf(posts(calls, `${BASE}/messages`)[0])).toMatchObject({
      text: "read \uFFFC",
      tokens: [{ type: "resource", connectorId: "a1", uri: "docs://handbook" }],
    });
    const token = await screen.findByRole("img", { name: "Resource: Handbook" });
    expect(token.closest('[data-part="bubble"]')).not.toBeNull();
    expect(screen.queryByText(/Attached resource/)).toBeNull();
  });
});

describe("tool rows read the tool info API", () => {
  it("titles and sources come from GET …/tools?keys=", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "go"),
            ev(2, "assistant_message", {
              step: 0,
              content: [
                {
                  type: "tool_call",
                  id: "c1",
                  name: "plugin__slack__search",
                  input: { query: "#feedback" },
                },
              ],
              stopReason: "tool_use",
            }),
          ],
        }),
      [`GET ${BASE}/tools`]: () =>
        json(200, {
          tools: [
            {
              key: "plugin__slack__search",
              title: "Search messages",
              kind: "connector",
              sandbox: false,
              keyArgs: ["query"],
              inputView: null,
              tool: "search",
              source: { kind: "connector", id: "k1", name: "Slack" },
            },
          ],
        }),
    });
    const { calls: server } = await renderChat("en");
    // read with the snapshot on the server: the first paint already has the tool info.
    // Claude Code's look: the connector's name and the local tool, the title as the tooltip
    const name = screen.getByText("Slack [search]");
    expect(name.closest('[data-part="tool-label"]')?.getAttribute("title")).toBe("Search messages");
    expect(screen.queryByText(/Slack: Search messages/)).toBeNull();
    expect(server.some((c) => c.url.endsWith("/tools?keys=plugin__slack__search"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/tools?"))).toBe(false);
  });
});

describe("run rows (spec §6.16.23)", () => {
  const usage = (seq: number, input: number, output: number) =>
    ev(seq, "usage", {
      step: 0,
      provider: "model-fake",
      model: "fake-1",
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  const authFailure = [
    userMsg(1, "hello"),
    runStarted(2),
    ev(3, "run_failed", { error: { code: "model.auth", message: "401 Unauthorized: bad key" } }),
  ];
  const as = (role: string, opts: { id?: string; superAdmin?: boolean } = {}) => ({
    ...ME,
    account: { ...ME.account, id: opts.id ?? "a9", isSuperAdmin: opts.superAdmin ?? false },
    memberships: [{ ...(ME.memberships[0] as (typeof ME.memberships)[number]), role }],
  });
  const row = () => document.querySelector<HTMLElement>("[data-entry='run']") as HTMLElement;

  it("a finished run opens usage only from the total and retains the properties summary", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "hi"),
            runStarted(2),
            usage(3, 1000, 234),
            ev(4, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 }),
          ],
        }),
    });
    window.history.replaceState(null, "", "/chat/c1#properties");
    await renderChat();
    const line = within(row()).getByRole("button", { name: "Run usage 1,234 tokens" });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(row().textContent).toContain("Run · fake-1 · 2.0s");
    await userEvent.click(line);
    const usagePanel = screen.getByRole("dialog", { name: "Run usage" });
    expect(usagePanel.textContent).toContain("Input1,000");
    expect(usagePanel.textContent).not.toContain("Cache write");
    expect(
      within(usagePanel).getByRole("link", { name: en.chat.run.trajectory }).getAttribute("href"),
    ).toBe("/trajectories/c1");
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(line);
    expect(row().getAttribute("data-run-status")).toBe("ok");
    expect(row().querySelector('[data-part="run-status"]')?.textContent).toBe("Done");
    expect(document.querySelectorAll("[data-entry='run']")).toHaveLength(1);
    const props = await screen.findByRole("complementary", { name: "Properties" });
    // the Model row already names fake-1: the last run leaves it out
    expect(props.querySelector('[data-part="context-last-run"]')?.textContent).toBe(
      "2.0s · 1,234 tokens",
    );
    window.history.replaceState(null, "", "/");
  });

  it("a failed run is open: the localized error, the raw text behind its toggle, Retry and the links (an owner who is a super admin)", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: authFailure }) });
    await renderChat();
    const region = within(row()).getByRole("region", { name: "Run details" });
    expect(region.textContent).toContain(en.errors.model.auth);
    expect(region.textContent).not.toContain("401 Unauthorized");
    expect(within(region).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(
      within(region).getByRole("link", { name: en.chat.run.trajectory }).getAttribute("href"),
    ).toBe("/trajectories/c1");
    expect(
      within(region).getByRole("link", { name: en.chat.run.configureModels }).getAttribute("href"),
    ).toBe("/capabilities/models");
    // no duplicate: the failure is the row, never a divider too
    expect(document.querySelector("[data-entry='divider']")).toBeNull();
  });

  it.each([
    [
      "a member who owns the agent: the trajectory, no fix entry",
      as("member", { id: "a1" }),
      true,
      false,
    ],
    ["a member who does not own it: no links", as("member"), false, false],
    ["a guest: no links", as("guest", { id: "a1" }), false, false],
    // failed credentials: the org's admins fix the org's copy on /capabilities/models
    ["an org admin: the trajectory and the fix entry", as("admin"), true, "/capabilities/models"],
    [
      "a super admin who is a plain member: the fix entry only",
      as("member", { superAdmin: true }),
      false,
      "/admin/capabilities/models",
    ],
  ])("%s", async (_name, me, trajectory, fix) => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: authFailure }) });
    await expectRunLinks(me, trajectory, fix);
  });

  it("a model not on in the org: the fix entry leads its admins to /capabilities/models", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "hello"),
            runStarted(2),
            ev(3, "run_failed", {
              error: { code: "run.model_unavailable", message: "model not available" },
            }),
          ],
        }),
    });
    await expectRunLinks(as("admin"), true, "/capabilities/models");
  });

  async function expectRunLinks(
    me: ReturnType<typeof as>,
    trajectory: boolean,
    fix: string | boolean,
  ) {
    await renderChatRoute({ locale: "en", me });
    const region = within(row()).getByRole("region", { name: "Run details" });
    expect(within(region).queryByRole("link", { name: en.chat.run.trajectory }) !== null).toBe(
      trajectory,
    );
    // the fix entry leads to the models page this reader can act on, never one they cannot
    expect(
      within(region)
        .queryByRole("link", { name: en.chat.run.configureModels })
        ?.getAttribute("href") ?? false,
    ).toBe(fix);
  }

  it("a sub-agent conversation links no trajectory (the kernel checks the parent's agent)", async () => {
    api({
      [`GET ${BASE}`]: () =>
        json(200, CONV("c1", { parentConversationId: "p1", subagentType: "general" })),
      [`GET ${BASE}/events`]: () => json(200, { events: authFailure }),
    });
    await renderChat();
    const region = within(row()).getByRole("region", { name: "Run details" });
    expect(within(region).queryByRole("link", { name: en.chat.run.trajectory })).toBeNull();
    // the deployment fix entry does not depend on the agent
    expect(within(region).getByRole("link", { name: en.chat.run.configureModels })).toBeTruthy();
  });

  it("the fix entry only for a model setup failure", async () => {
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "hello"),
            runStarted(2),
            ev(3, "run_failed", { error: { code: "model.timeout", message: "timeout" } }),
          ],
        }),
    });
    await renderChat();
    expect(within(row()).queryByRole("link", { name: en.chat.run.configureModels })).toBeNull();
    expect(within(row()).getByRole("link", { name: en.chat.run.trajectory })).toBeTruthy();
  });
});

describe("automations on the conversation page", () => {
  const SCHED = "/api/v1/orgs/o1/automations";
  const task = (over: Record<string, unknown> = {}) => ({
    id: "s1",
    name: "Daily report",
    status: "active",
    pauseReason: null,
    nextRunAt: "2026-11-12T01:00:00.000Z",
    ...over,
  });

  afterEach(() => window.history.replaceState(null, "", "/"));

  it.each(["zh", "en"] as const)(
    "a conversation a task started names it and links to it (%s)",
    async (locale) => {
      api({
        [`GET ${BASE}`]: () => json(200, CONV("c1", { automationId: "s1" })),
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "Summarize.")] }),
        [`GET ${SCHED}/s1`]: () => json(200, { task: task() }),
        [`GET ${SCHED}`]: () => json(200, kernelPage([])),
      });
      await renderChat(locale);
      const link = await screen.findByRole("link", { name: "Daily report" });
      expect(link.getAttribute("href")).toBe("/automations/s1");
      const words = (locale === "zh" ? zh : en).automations.startedBy.replace(
        /<link>\{name\}<\/link>/,
        "Daily report",
      );
      expect(link.parentElement?.textContent).toContain(words);
    },
  );

  it("a task since deleted is named without a link; a person's conversation says nothing", async () => {
    api({
      [`GET ${BASE}`]: () => json(200, CONV("c1", { automationId: "gone" })),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${SCHED}/gone`]: () =>
        json(404, { error: { code: "automation.not_found", message: "Automation not found" } }),
      [`GET ${SCHED}`]: () => json(200, kernelPage([])),
    });
    await renderChat("en");
    expect(await screen.findByText(en.automations.startedByGone)).toBeTruthy();
    cleanup();
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${SCHED}`]: () => json(200, kernelPage([])),
    });
    await renderChat("en");
    await screen.findByText("hi");
    expect(screen.queryByText(en.automations.startedByGone)).toBeNull();
    expect(screen.queryByRole("link", { name: "Daily report" })).toBeNull();
  });

  it("the properties panel lists the tasks that post into it", async () => {
    window.history.replaceState(null, "", "/chat/c1#properties");
    const browser = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${SCHED}`]: () => json(200, kernelPage([task({ name: "Weekly sync" })])),
    });
    const { calls } = await renderChat("en");
    const list = await screen.findByRole("list", { name: en.automations.panelTitle });
    const link = within(list).getByRole("link", { name: "Weekly sync" });
    expect(link.getAttribute("href")).toBe("/automations/s1");
    expect(list.textContent).toContain("Next run");
    // read with the first paint on the server, not again in the browser
    expect(calls.some((c) => c.url === `${SCHED}?conversationId=c1&page=1&size=100`)).toBe(true);
    expect(browser.some((c) => c.url.startsWith(SCHED))).toBe(false);
  });
});

describe("an external conversation (a local agent's, local agents spec Part 2)", () => {
  const external = (
    state: "running" | "waiting" | "idle" | "ended" = "running",
    targetKey = "claude-code",
    extension = "local-agents",
  ) =>
    CONV("c1", {
      kind: "external",
      agentId: null,
      deviceId: "d1",
      external: {
        extension,
        targetKey,
        label: "Claude Code",
        icon: { light: "/claude.svg" },
        state,
      },
    });
  const O = "o1";
  const x = (seq: number, type: string, payload: unknown) => ev(seq, type, payload, null);
  const options = [
    { id: "yes", label: { zh: "允许", en: "Allow" } },
    { id: "no", label: { zh: "拒绝", en: "Deny" } },
  ];
  const log = [
    x(1, "external_user_message", {
      messageId: "u1",
      text: "fix the bug",
      interrupt: false,
      deliverySeq: 1,
    }),
    x(2, "external_activity", { activityId: "a1", title: "Run tests", status: "running" }),
    x(3, "external_activity", {
      activityId: "a1",
      title: "Run tests",
      status: "done",
      detail: "12 passed",
    }),
    x(4, "external_activity", { activityId: "a2", title: "Edit app.ts", status: "done" }),
    x(5, "external_message", { messageId: "m1", role: "assistant", text: "Fixed it." }),
    x(6, "external_request", {
      requestId: "q1",
      title: "Run rm -rf build?",
      detail: "in /tmp",
      options,
    }),
  ];
  const apiExternal = (
    state: "running" | "waiting" | "idle" | "ended" = "running",
    events: ConversationEventLike[] = log,
    extra: Record<string, (c: Call) => Response | Promise<Response>> = {},
  ) =>
    stubApi({
      [`GET ${BASE}`]: () => json(200, external(state)),
      [`GET ${BASE}/events`]: () => json(200, { events }),
      [`GET /api/v1/orgs/${O}/agents`]: () => json(200, AGENTS),
      [`GET /api/v1/orgs/${O}/models`]: () => json(200, MODELS),
      [`GET ${BASE}/queue`]: () => json(200, { items: [], paused: false }),
      [`GET ${BASE}/tools`]: () => json(200, { tools: [] }),
      [`GET ${BASE}/files`]: () => json(200, { files: [], next: null }),
      [`GET ${BASE}/device`]: () => json(200, { device: null }),
      "GET /api/v1/orgs/o1/ui/contributions": () => json(200, { items: [] }),
      "GET /api/v1/orgs/o1/files/limits": () => json(200, LIMITS),
      ...extra,
    });
  type ConversationEventLike = ReturnType<typeof ev>;
  const followUp = x(2, "external_user_message", {
    messageId: "u2",
    deliverySeq: 2,
    text: "Next",
    interrupt: false,
  });
  const waitingDetail = () => ({
    conversation: {
      ...external("idle").conversation,
      localSendWaits: [{ messageId: "u2", remainingMs: 300000 }],
    },
  });
  it.each(["offline", "online", "completed"] as const)(
    "keeps a delayed stop with the first turn on refresh (%s)",
    async (phase) => {
      const done = phase === "completed";
      const events = [
        x(1, "external_user_message", {
          messageId: "u1",
          deliverySeq: 1,
          text: "请运行测试并汇总结果。",
          interrupt: false,
        }),
        x(2, "external_activity", { activityId: "a1", title: "运行测试", status: "running" }),
        x(3, "external_user_message", {
          messageId: "u2",
          deliverySeq: 2,
          text: "请列出已完成的测试。",
          interrupt: false,
        }),
        x(4, "external_turn", { treeId: "old", turnId: "u1", state: "failed", code: "stopped" }),
      ];
      if (done)
        events.push(
          x(5, "external_message", {
            messageId: "m2",
            role: "assistant",
            text: "已完成登录和搜索两项测试。",
          }),
          x(6, "external_turn", { treeId: "new", turnId: "u2", state: "ended" }),
        );
      for (let refresh = 0; refresh < 2; refresh++) {
        apiExternal("idle", events, {
          [`GET ${BASE}/device`]: () =>
            json(200, { device: envView("d1", "Mac", { dialIn: true }) }),
          ...(done
            ? {}
            : {
                [`GET ${BASE}`]: () =>
                  json(200, {
                    conversation: {
                      ...external("running").conversation,
                      localStop: phase,
                      localSendWaits: waitingDetail().conversation.localSendWaits,
                    },
                  }),
              }),
        });
        const { container } = await renderChat("zh");
        await screen.findByText(done ? "已完成登录和搜索两项测试。" : "取消发送");
        const rows = Array.from(
          container.querySelectorAll('[data-entry="user"], [data-entry="run"]'),
        );
        expect(rows.map((row) => row.getAttribute("data-entry"))).toEqual(
          done ? ["user", "run", "user", "run"] : ["user", "run", "user"],
        );
        expect(rows[1]?.textContent).toContain("已停止");
        expect(container.textContent).not.toMatch(/没有处理|重新发送/);
        if (!done)
          expect(container.textContent).toContain(
            phase === "online" ? "等待上一轮停止" : "等待电脑上线",
          );
        cleanup();
      }
    },
  );
  it.each([
    ["zh", "等待电脑上线", "取消发送", "已取消发送"],
    ["en", "Waiting for your computer to come online", "Cancel send", "Send cancelled"],
  ] as const)(
    "shows a single offline follow-up after reload and a remote cancellation in %s",
    async (locale, label, cancel, cancelled) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const calls = apiExternal("idle", [...log.slice(0, 1), followUp], {
          [`GET ${BASE}`]: () => json(200, waitingDetail()),
        });
        await renderChat(locale);
        const waiting = await screen.findByText(label);
        expect(waiting.closest('[data-part="bubble-details"]')).toBeTruthy();
        expect(screen.getAllByText("Next")).toHaveLength(1);
        expect(screen.getByRole("button", { name: cancel })).toBeTruthy();
        await act(async () =>
          FakeEventSource.instances
            .at(-1)
            ?.emit(
              "event",
              x(3, "external_send_result", { messageId: "u2", outcome: "cancelled" }),
            ),
        );
        await screen.findByText(cancelled);
        expect(screen.queryByText(label)).toBeNull();
        expect(
          calls.filter((c) => c.method === "POST" && c.url.includes("local-sends")),
        ).toHaveLength(0);
        cleanup();
      }
    },
  );
  it.each([
    ["zh", "offline", "已请求停止，等待电脑上线", "等待电脑上线"],
    ["zh", "online", "正在停止", "等待上一轮停止"],
    [
      "en",
      "offline",
      "Stop requested, waiting for your computer to come online",
      "Waiting for your computer to come online",
    ],
    ["en", "online", "Stopping", "Waiting for the previous turn to stop"],
  ] as const)(
    "keeps a pending stop on refresh in %s while %s",
    async (locale, localStop, notice, label) => {
      for (let refresh = 0; refresh < 2; refresh++) {
        apiExternal("running", [...log.slice(0, 1), followUp], {
          [`GET ${BASE}`]: () =>
            json(200, {
              conversation: {
                ...external("running").conversation,
                localStop,
                localSendWaits:
                  localStop === "online"
                    ? [{ messageId: "u2", remainingMs: null }]
                    : waitingDetail().conversation.localSendWaits,
              },
            }),
        });
        await renderChat(locale);
        await screen.findByText(notice);
        expect(screen.getByText(label)).toBeTruthy();
        expect(
          screen.getByRole("button", {
            name: locale === "zh" ? zh.chat.external.send.cancel : en.chat.external.send.cancel,
          }),
        ).toBeTruthy();
        expect(
          screen.getByRole("button", { name: locale === "zh" ? zh.chat.stop : en.chat.stop }),
        ).toBeTruthy();
        expect(
          screen
            .getByRole("button", { name: locale === "zh" ? zh.chat.stop : en.chat.stop })
            .hasAttribute("disabled"),
        ).toBe(true);
        if (localStop === "online")
          expect(screen.queryByText(/等待电脑上线|Waiting for your computer/)).toBeNull();
        cleanup();
      }
    },
  );
  it("sends immediately after Stop without flashing a short wait or repeating the write", async () => {
    let stopping = false;
    let sent = false;
    const calls = apiExternal("running", log.slice(0, 1), {
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: {
            ...external("running").conversation,
            ...(stopping && { localStop: "online" }),
            ...(sent && stopping && { localSendWaits: [{ messageId: "u2", remainingMs: null }] }),
          },
        }),
      [`POST ${BASE}/abort`]: () => {
        stopping = true;
        return json(202, { runId: null });
      },
      [`POST ${BASE}/messages`]: (c) => {
        sent = true;
        const { clientMessageId } = bodyOf(c) as { clientMessageId: string };
        return json(200, {
          event: {
            ...followUp,
            payload: { ...followUp.payload, clientMessageId },
            createdAt: new Date().toISOString(),
          },
        });
      },
    });
    const { container } = await renderChat("zh");
    const stop = await screen.findByRole("button", { name: zh.chat.stop });
    const flashes: string[] = [];
    const watch = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (/等待上一轮停止|等待电脑上线/.test(node.textContent ?? ""))
            flashes.push(node.textContent ?? "");
    });
    watch.observe(container, { childList: true, subtree: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const refresh = () =>
      FakeEventSource.instances.at(-1)?.emit("changed", { what: "external_state" });
    try {
      act(() => {
        stop.click();
        stop.click();
      });
      await tick(10);
      expect(screen.getByText(zh.chat.external.send.stopOnline)).toBeTruthy();
      sendComposer("Next", input(zh));
      await tick(10);
      act(refresh);
      await tick(500);
      expect(screen.getByText("Next")).toBeTruthy();
      expect(screen.queryByRole("button", { name: zh.chat.external.send.cancel })).toBeNull();
      stopping = false;
      act(refresh);
      await tick(2000);
      expect(flashes).toEqual([]);
      expect(posts(calls, `${BASE}/abort`)).toHaveLength(1);
      expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);
      expect(screen.getAllByText("Next")).toHaveLength(1);
    } finally {
      watch.disconnect();
      vi.useRealTimers();
    }
  });

  it("keeps cancellation without an offline flash between a stop reply and the next claim", async () => {
    apiExternal("running", [...log.slice(0, 1), followUp], {
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: {
            ...external("running").conversation,
            localSendWaits: waitingDetail().conversation.localSendWaits,
            localSendResuming: true,
          },
        }),
    });
    await renderChat("zh");
    await screen.findByRole("button", { name: zh.chat.external.send.cancel });
    expect(screen.queryByText("等待电脑上线")).toBeNull();
    expect(screen.getAllByText("正在发送").length).toBeGreaterThan(0);
  });
  it("shows the previous unknown turn alongside an independently cancellable follow-up", async () => {
    apiExternal("running", [...log.slice(0, 1), followUp], {
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: {
            ...external("running").conversation,
            localTurn: { state: "unknown" },
            localSendWaits: waitingDetail().conversation.localSendWaits,
          },
        }),
    });
    await renderChat("zh");
    await screen.findByText("等待电脑上线");
    expect(screen.getByText(/Claude Code .*状态未知/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消发送" })).toBeTruthy();
    expect(screen.getByRole("button", { name: zh.chat.stop })).not.toBe(
      screen.getByRole("button", { name: "取消发送" }),
    );
  });
  it("catches up a successful cancellation without a stream frame", async () => {
    let cancelled = false;
    const url = `${BASE}/local-sends/u2/cancel`;
    const calls = apiExternal("idle", [...log.slice(0, 1), followUp], {
      [`GET ${BASE}`]: () => json(200, cancelled ? external("idle") : waitingDetail()),
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: cancelled
            ? [x(3, "external_send_result", { messageId: "u2", outcome: "cancelled" })]
            : [log[0], followUp],
        }),
      [`POST ${url}`]: () => {
        cancelled = true;
        return json(200, { result: "cancelled" });
      },
    });
    await renderChat("zh");
    await userEvent.setup().click(await screen.findByRole("button", { name: "取消发送" }));
    await screen.findByText("已取消发送");
    expect(screen.queryByText("等待电脑上线")).toBeNull();
    expect(posts(calls, url)).toHaveLength(1);
  });

  it("shows an older stop wait immediately on reload and lets the server cancel it", async () => {
    const url = `${BASE}/local-sends/u2/cancel`;
    const input = { ...followUp, createdAt: new Date(Date.now() - 2000).toISOString() };
    let cancelled = false;
    const calls = apiExternal("running", [...log.slice(0, 1), input], {
      [`GET ${BASE}`]: () =>
        json(
          200,
          cancelled
            ? external("idle")
            : {
                conversation: {
                  ...external("running").conversation,
                  localStop: "online",
                  localSendWaits: [{ messageId: "u2", remainingMs: null }],
                },
              },
        ),
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: cancelled
            ? [x(3, "external_send_result", { messageId: "u2", outcome: "cancelled" })]
            : [log[0], input],
        }),
      [`POST ${url}`]: () => {
        cancelled = true;
        return json(200, { result: "cancelled" });
      },
    });
    await renderChat("zh");
    await screen.findByText("等待上一轮停止");
    await userEvent.setup().click(screen.getByRole("button", { name: "取消发送" }));
    await screen.findByText("已取消发送");
    expect(screen.queryByRole("button", { name: "取消发送" })).toBeNull();
    expect(posts(calls, url)).toHaveLength(1);
  });

  it.each(["quick", "slow", "offline"] as const)(
    "shows only a sustained stop wait and clears it on claim (%s)",
    async (mode) => {
      let waiting = false;
      const offline = mode === "offline";
      const calls = apiExternal("running", log.slice(0, 1), {
        [`GET ${BASE}`]: () =>
          json(
            200,
            waiting
              ? {
                  conversation: {
                    ...external("running").conversation,
                    localStop: offline ? "offline" : "online",
                    localSendWaits: [{ messageId: "u2", remainingMs: offline ? 300000 : null }],
                  },
                }
              : external("running"),
          ),
      });
      await renderChat("zh");
      await screen.findByText("fix the bug");
      const es = FakeEventSource.instances.at(-1);
      if (!es) throw new Error("Missing conversation stream");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const tick = async (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      const cancel = () => screen.queryByRole("button", { name: "取消发送" });
      try {
        waiting = true;
        act(() => {
          es.emit("event", { ...followUp, createdAt: new Date().toISOString() });
          es.emit("changed", { what: "external_state" });
        });
        await tick(100);
        expect(screen.getByText("Next")).toBeTruthy();
        if (offline) {
          expect(screen.getByText("等待电脑上线")).toBeTruthy();
          expect(cancel()).toBeTruthy();
        } else {
          expect(screen.queryByText("等待上一轮停止")).toBeNull();
          expect(cancel()).toBeNull();
          if (mode === "slow") {
            await tick(700);
            act(() => es.emit("changed", { what: "external_state" }));
            await tick(699);
            expect(cancel()).toBeNull();
            await tick(1);
            expect(screen.getByText("等待上一轮停止")).toBeTruthy();
            expect(cancel()).toBeTruthy();
          }
        }
        waiting = false;
        act(() => es.emit("changed", { what: "external_state" }));
        await tick(20);
        expect(cancel()).toBeNull();
        expect(screen.queryByText("等待上一轮停止")).toBeNull();
        await tick(2000);
        expect(cancel()).toBeNull();
        expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("removes the wait on delivery without posting a second message", async () => {
    let held = true;
    const calls = apiExternal("idle", [...log.slice(0, 1), followUp], {
      [`GET ${BASE}`]: () => json(200, held ? waitingDetail() : external("running")),
    });
    await renderChat("en");
    await screen.findByRole("button", { name: "Cancel send" });
    held = false;
    await act(async () =>
      FakeEventSource.instances.at(-1)?.emit("changed", { what: "external_state" }),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole("button", { name: "Cancel send" })).toBeNull(),
    );
    expect(screen.getAllByText("Next")).toHaveLength(1);
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it("addresses only the waiting input and reports a lost cancellation race", async () => {
    let waiting = true;
    const cancel = `${BASE}/local-sends/u2/cancel`;
    const calls = apiExternal("idle", [...log.slice(0, 1), followUp], {
      [`GET ${BASE}`]: () => json(200, waiting ? waitingDetail() : external("running")),
      [`POST ${cancel}`]: () => {
        waiting = false;
        return json(200, { result: "started" });
      },
    });
    await renderChat("zh");
    await userEvent.setup().click(await screen.findByRole("button", { name: "取消发送" }));
    await screen.findByText("消息已开始投递，无法取消。仍可停止任务。");
    expect(posts(calls, cancel)).toHaveLength(1);
    expect(posts(calls, `${BASE}/abort`)).toHaveLength(0);
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });
  it("permanently replaces a stale offline follow-up button with a single expiry result", async () => {
    const result = x(3, "external_send_result", {
      messageId: "u2",
      outcome: "expired",
    });
    const calls = apiExternal("idle", [...log.slice(0, 1), followUp, result], {
      [`GET ${BASE}`]: () => json(200, waitingDetail()),
    });
    await renderChat("zh");
    await screen.findByText("已过 10 分钟送达期限，消息未送达。需要时请重新发送。");
    expect(screen.queryByRole("button", { name: "取消发送" })).toBeNull();
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });
  const projected = (
    state: "unknown" | "stopped" | "running" | "waiting" | "failed" | "idle",
    loggedOut = false,
  ) => {
    const data = external("running");
    return {
      conversation: {
        ...data.conversation,
        ...(state !== "running" && { localTurn: { state } }),
        ...(loggedOut && { localReadOnly: true }),
      },
    };
  };

  it.each([
    ["zh", "状态未知", "无法确认任务是否已停止", "设备已退出登录"],
    ["en", "Status unknown", "Cannot confirm whether the task has stopped", "Device signed out"],
  ] as const)(
    "keeps signed-out history readable across reloads in %s",
    async (locale, label, hint, reason) => {
      const m = locale === "zh" ? zh : en;
      for (let i = 0; i < 2; i++) {
        apiExternal("running", [log[0] as never, log[1] as never, log[5] as never], {
          [`GET ${BASE}`]: () => json(200, projected("unknown", true)),
        });
        const { container } = await renderChat(locale);
        await screen.findByText("fix the bug");
        expect(screen.getByText(new RegExp(`Claude Code .*${label}`))).toBeTruthy();
        expect(container.querySelector('[data-part="process-head"]')?.textContent).toContain(label);
        expect(container.textContent).toContain(hint);
        expect(container.textContent).toContain(reason);
        expect(container.querySelector('[data-state="running"]')).toBeNull();
        expect(screen.queryByRole("button", { name: m.chat.stop })).toBeNull();
        expect(screen.queryByRole("button", { name: m.chat.send })).toBeNull();
        expect(
          screen.queryByRole("button", { name: locale === "zh" ? "允许" : "Allow" }),
        ).toBeNull();
        cleanup();
      }
    },
  );

  it("withdraws retry on sign-out without losing an unconfirmed message", async () => {
    let signedOut = false;
    apiExternal("running", log.slice(0, 2), {
      [`GET ${BASE}`]: () => json(200, projected("unknown", signedOut)),
      [`POST ${BASE}/messages`]: () => {
        throw new TypeError("Connection reset");
      },
    });
    await renderChat("en");
    await screen.findByText("fix the bug");
    sendComposer("draft");
    await screen.findByText(en.chat.deliveryUnknown);
    const retry = () => screen.queryByRole("button", { name: en.common.retry });
    expect(retry()).toBeTruthy();
    signedOut = true;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await screen.findByText(en.chat.external.signedOut);
    expect(retry()).toBeNull();
    expect(screen.getByText("draft")).toBeTruthy();
    expect(screen.getByText(en.chat.deliveryUnknown)).toBeTruthy();
  });

  it("shows a real approval ahead of the reported active state", async () => {
    apiExternal("running", log, {
      [`GET ${BASE}`]: () => json(200, projected("waiting")),
    });
    const { container } = await renderChat("en");
    await screen.findByRole("button", { name: "Allow" });
    expect(screen.getByRole("button", { name: en.chat.stop })).toBeTruthy();
    expect(container.querySelector('[data-part="run-announce"]')?.textContent).toContain(
      en.chat.status.waiting,
    );
  });

  it.each(["idle", "failed", "running"] as const)(
    "shows %s on repeated owner reads without an observation",
    async (state) => {
      for (let i = 0; i < 2; i++) {
        apiExternal("running", log.slice(0, 2), {
          [`GET ${BASE}`]: () => json(200, projected(state)),
        });
        const { container } = await renderChat("en");
        await screen.findByText("fix the bug");
        expect(container.querySelector('[data-part="run-announce"]')?.textContent).toBe(
          en.chat.status[state],
        );
        expect(container.textContent).not.toContain(en.chat.status.unknown);
        expect(container.querySelector('[data-entry="run"]')).toBeNull();
        const block = container.querySelector('[data-entry="process"]');
        if (state === "idle") {
          expect(block?.getAttribute("data-state")).toBe("stopped");
          expect(block?.getAttribute("data-tool-status")).toBe("cancelled");
          expect(block?.querySelector('[data-part="process-state-word"]')?.textContent).toBe(
            en.chat.status.stopped,
          );
        } else {
          expect(container.textContent).not.toContain(en.chat.status.stopped);
          expect(block?.getAttribute("data-state")).toBe(state);
        }
        cleanup();
      }
    },
  );

  it("settles an unfinished process after a confirmed stop without ending the conversation", async () => {
    apiExternal("running", log.slice(0, 2), {
      [`GET ${BASE}`]: () => json(200, projected("stopped")),
    });
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    expect(container.querySelector('[data-entry="process"]')?.getAttribute("data-state")).toBe(
      "stopped",
    );
    expect(container.querySelector('[data-part="run-announce"]')?.textContent).toBe(
      en.chat.status.stopped,
    );
    expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull();
    expect(input()).toBeTruthy();
  });

  it("rechecks a mounted turn after a reconnect without replaying a write", async () => {
    let state = projected("unknown");
    const calls = apiExternal("running", log.slice(0, 2), {
      [`GET ${BASE}`]: () => json(200, state),
    });
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    const status = () => container.querySelector('[data-part="run-announce"]')?.textContent;
    expect(status()).toBe("Status unknown");
    expect(screen.getByRole("button", { name: en.chat.stop })).toBeTruthy();
    for (const next of ["running", "stopped"] as const) {
      state = projected(next);
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() => expect(status()).toBe(en.chat.status[next]));
    }
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it.each([true, false])(
    "does not let a late end cancel new activity with previous input loaded %s",
    async (loaded) => {
      apiExternal(
        "running",
        [
          ...(loaded ? [log[0] as never] : []),
          followUp,
          x(3, "external_activity", { activityId: "a2", title: "Build", status: "running" }),
          x(4, "external_turn", { treeId: "old", turnId: "u1", state: "failed", code: "stopped" }),
        ],
        {
          [`GET ${BASE}`]: () => json(200, projected("running")),
        },
      );
      const { container } = await renderChat("en");
      await waitFor(() =>
        expect(container.querySelector('[data-entry="process"]')?.getAttribute("data-state")).toBe(
          "running",
        ),
      );
      expect(
        container.querySelector('[data-entry="process"]')?.getAttribute("data-tool-status"),
      ).toBe("running");
    },
  );

  describe("last-response context", () => {
    function delayResponse() {
      let resolve!: (response: Response) => void;
      const promise = new Promise<Response>((done) => {
        resolve = done;
      });
      return { resolve, promise };
    }
    const sample = [
      x(1, "external_user_message", {
        messageId: "u1",
        text: "check",
        interrupt: false,
        deliverySeq: 1,
      }),
      x(2, "external_message", { messageId: "m1", role: "assistant", text: "Checked." }),
      x(3, "external_turn", {
        state: "ended",
        treeId: "tree",
        turnId: "u1",
        contextWindow: { used: 310, total: 9500 },
      }),
    ];
    const ready = {
      ...external("idle").conversation,
      lastSeq: 3,
      external: {
        extension: "local-agents",
        targetKey: "codex",
        label: "Codex",
        icon: null,
        state: "idle",
      },
    };
    const install = (extra: Parameters<typeof apiExternal>[2] = {}) =>
      apiExternal("idle", sample, {
        [`GET ${BASE}`]: () => json(200, { conversation: ready }),
        [`GET ${BASE}/device`]: () => json(200, { device: envView("d1", "Mac", { dialIn: true }) }),
        ...extra,
      });
    const trigger = () => screen.findByRole("button", { name: "Context 3% used at last response" });
    const hidden = () =>
      waitFor(() =>
        expect(document.querySelector('[data-part="composer-context-meter"]')).toBeNull(),
      );

    it("only shows an owner's loaded measurement, without compaction or a cloud fallback", async () => {
      install();
      await renderChat();
      fireEvent.click(await trigger());
      const panel = await screen.findByRole("dialog");
      expect(within(panel).getByText("310 / 9,500")).toBeTruthy();
      expect(within(panel).queryByRole("button", { name: "Compact now" })).toBeNull();
      const es = FakeEventSource.instances[0] as FakeEventSource;
      act(() =>
        es.emit(
          "event",
          x(4, "external_user_message", {
            messageId: "u2",
            text: "next",
            interrupt: false,
            deliverySeq: 2,
          }),
        ),
      );
      await screen.findByText("next");
      await hidden();
      act(() =>
        es.emit(
          "event",
          ev(5, "usage", {
            step: 1,
            provider: "model-fake",
            model: "fake-1",
            inputTokens: 400,
            outputTokens: 30,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          }),
        ),
      );
      await waitFor(() =>
        expect(
          currentPageClient().getQueryData(keys.org(O).conversation("c1").events()),
        ).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ seq: 5 })]) }),
      );
      await hidden();
    });

    it("updates a live reading on a bound terminal and clears it when the next response omits it", async () => {
      let lastSeq = 3;
      install({ [`GET ${BASE}`]: () => json(200, { conversation: { ...ready, lastSeq } }) });
      await renderChat();
      await trigger();
      const es = FakeEventSource.instances[0] as FakeEventSource;
      const emit = (type: string, payload: object) => {
        act(() => es.emit("event", x(++lastSeq, type, payload)));
      };
      emit("external_user_message", {
        messageId: "u2",
        text: "again",
        interrupt: false,
        deliverySeq: 2,
      });
      await hidden();
      emit("external_message", { messageId: "m2", role: "assistant", text: "Second" });
      emit("external_turn", {
        state: "ended",
        treeId: "tree",
        turnId: "u2",
        contextWindow: { used: 4750, total: 9500 },
      });
      await screen.findByRole("button", { name: "Context 50% used at last response" });
      emit("external_user_message", {
        messageId: "u3",
        text: "next",
        interrupt: false,
        deliverySeq: 3,
      });
      emit("external_message", { messageId: "m3", role: "assistant", text: "Third" });
      emit("external_turn", { state: "ended", treeId: "tree", turnId: "u3" });
      await screen.findByText("Third");
      await waitFor(() =>
        expect(
          currentPageClient().getQueryData(keys.org(O).conversation("c1").row()),
        ).toMatchObject({ lastSeq: 9 }),
      );
      await hidden();
    });

    it("keeps the measured reply when a notice arrives without a row notification", async () => {
      const notice = x(4, "external_notice", { noticeId: "n", code: "mode_change_required" });
      install({ [`GET ${BASE}/events`]: () => json(200, { events: [...sample, notice] }) });
      await renderChat();
      await trigger();
    });

    it("drops a mounted reading on account, route, device, target and activity mismatches", async () => {
      install();
      await renderChat();
      const key = keys.org(O).conversation("c1").row();
      const replace = (row: object) =>
        act(() => {
          currentPageClient().setQueryData(key, row);
        });
      for (const patch of [
        { accountId: "another" },
        { orgId: "other" },
        { id: "c2" },
        { deviceId: "d2" },
        { external: { ...ready.external, extension: "other" } },
        { external: { ...ready.external, state: "waiting" } },
        { external: { ...ready.external, state: "running" } },
        { lastSeq: 4 },
      ]) {
        await trigger();
        replace({ ...ready, ...patch });
        await hidden();
        replace(ready);
      }
      await trigger();
    });

    it("hides in-flight, failed and incomplete recovery until an archive or mode refresh confirms the row", async () => {
      let response = () => Promise.resolve(json(200, { conversation: ready }));
      install({ [`GET ${BASE}`]: () => response() });
      await renderChat();
      await trigger();
      const es = FakeEventSource.instances[0] as FakeEventSource;
      const key = keys.org(O).conversation("c1").row();
      const state = () => currentPageClient().getQueryState(key);
      const delayed = delayResponse();
      response = () => delayed.promise;
      act(() => es.emit("open"));
      await waitFor(() => expect(state()?.fetchStatus).toBe("fetching"));
      await hidden();
      delayed.resolve(json(403, { error: { code: "forbidden", message: "Unavailable" } }));
      await waitFor(() => expect(state()?.status).toBe("error"));
      await hidden();
      const change = (what: string, next: object) => {
        response = () => Promise.resolve(json(200, { conversation: next }));
        act(() => es.emit("changed", { what }));
      };
      change("archived", {
        ...ready,
        external: {
          ...ready.external,
          state: "ended",
          archivedMode: "read",
          unconfirmedMode: "read",
          modeRevision: 1,
        },
      });
      await trigger();
      change("selection", {
        ...ready,
        lastSeq: 4,
        external: { ...ready.external, mode: "read", modeRevision: 2 },
      });
      await waitFor(() => expect(state()?.data).toMatchObject({ lastSeq: 4 }));
      await hidden();
      act(() =>
        es.emit("event", x(4, "external_notice", { noticeId: "n", code: "mode_change_required" })),
      );
      await trigger();
      act(() => es.emit("external_draft", { messageId: "new", text: "Streaming" }));
      await hidden();
    });

    it("waits for the user to page back to a truncated input", async () => {
      const calls = install({
        [`GET ${BASE}/events`]: ({ url }) =>
          json(200, {
            people: {},
            events: url.includes("before=2") ? sample.slice(0, 1) : sample.slice(1),
          }),
      });
      await renderChat();
      await screen.findByText("Checked.");
      await hidden();
      expect(calls.some((c) => c.url.includes("before=2"))).toBe(false);
      fireEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));
      await trigger();
      expect(calls.filter((c) => c.url.includes("before=2"))).toHaveLength(1);
    });

    it("hides the previous reading as soon as a send is pending", async () => {
      const delayed = delayResponse();
      const calls = install({ [`POST ${BASE}/messages`]: () => delayed.promise });
      await renderChat();
      await trigger();
      sendComposer("another");
      await waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
      await hidden();
      await act(async () =>
        delayed.resolve(
          json(202, {
            event: x(4, "external_user_message", {
              messageId: "u2",
              text: "another",
              interrupt: false,
              deliverySeq: 2,
            }),
          }),
        ),
      );
      await hidden();
    });
  });

  it("reconciles an external send using its client receipt, never the target turn id", async () => {
    let receipt = "";
    const calls = apiExternal("idle", [], {
      [`GET ${BASE}/events`]: (c) =>
        json(200, {
          events: c.url.includes("after=1")
            ? [
                x(2, "external_user_message", {
                  messageId: "independent-turn",
                  text: "second",
                  interrupt: false,
                  deliverySeq: 2,
                  clientMessageId: receipt,
                }),
              ]
            : log.slice(0, 1),
        }),
      [`POST ${BASE}/messages`]: (c) => {
        receipt = (bodyOf(c) as { clientMessageId: string }).clientMessageId;
        throw new TypeError("Lost response");
      },
    });
    await renderChat();
    await screen.findByText("fix the bug");
    sendComposer("second");
    await waitFor(() => expect(document.querySelectorAll('[data-entry="user"]')).toHaveLength(2));
    expect(screen.getAllByText("second")).toHaveLength(1);
    expect(document.querySelector("[data-pending]")).toBeNull();
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);
  });

  it("draws the thread as a Capybara agent's: bubble, one process block, prose, the request", async () => {
    apiExternal();
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    expect(document.querySelector("[data-prompt-key]")).toBeNull();
    expect(
      screen.getByText("fix the bug").closest("[data-entry]")?.getAttribute("data-entry"),
    ).toBe("user");
    // the two activities between the messages are one collapsed block, updated in place
    const blocks = container.querySelectorAll('[data-entry="process"]');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.getAttribute("data-tool-status")).toBe("done done");
    expect(screen.getByText("Fixed it.").closest("[data-entry]")?.getAttribute("data-entry")).toBe(
      "prose",
    );
    // the request: its options are buttons in the page's language
    expect(screen.getByText("Run rm -rf build?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("names the target in the title bar path and the state in the meta line; the status is announced", async () => {
    apiExternal("waiting");
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    const bar = container.querySelector('[data-part="title-bar"]') as HTMLElement;
    expect(within(bar).getByText("Claude Code")).toBeTruthy();
    expect(bar.querySelector('[data-part="title-path"] img')?.getAttribute("src")).toBe(
      "/claude.svg",
    );
    expect(screen.getByText(`Claude Code · ${en.chat.status.waiting}`)).toBeTruthy();
    expect(container.querySelector('[role="status"][data-part="run-announce"]')?.textContent).toBe(
      en.chat.status.waiting,
    );
  });

  it.each(["zh", "en"] as const)(
    "does not suggest resending an unattributed stop in %s",
    async (locale) => {
      apiExternal("idle", [x(1, "external_turn", { state: "failed", code: "stopped" })]);
      const { container } = await renderChat(locale);
      await screen.findByText((locale === "zh" ? zh : en).chat.external.stopped, {
        selector: '[data-entry="run"] span',
      });
      expect(container.textContent).not.toMatch(/重发|重新发送|resend|send it again/i);
    },
  );
  it.each(["zh", "en"] as const)(
    "settles a stop without a turn ID in log order in %s",
    async (locale) => {
      apiExternal("running", [
        log[0] as never,
        followUp,
        x(3, "external_activity", { activityId: "a2", title: "Build", status: "running" }),
        x(4, "external_turn", { state: "failed", code: "stopped" }),
      ]);
      const { container } = await renderChat(locale);
      await screen.findByText((locale === "zh" ? zh : en).chat.external.stopped, {
        selector: '[data-entry="run"] span',
      });
      expect(
        Array.from(container.querySelectorAll("[data-entry]"), (row) =>
          row.getAttribute("data-entry"),
        ),
      ).toEqual(["user", "user", "process", "run"]);
      const block = container.querySelector('[data-entry="process"]');
      expect(block?.getAttribute("data-state")).toBe("stopped");
      expect(block?.getAttribute("data-tool-status")).toBe("cancelled");
      expect(container.textContent).not.toMatch(/重发|重新发送|resend|send it again/i);
    },
  );

  const queuedBuild = [
    ...log.slice(0, 1),
    followUp,
    x(3, "external_activity", { activityId: "build", title: "Build", status: "running" }),
  ];
  const stopFirst = (seq: number) =>
    x(seq, "external_turn", { state: "failed", code: "stopped", treeId: "old", turnId: "u1" });
  function expectStoppedBuild(container: HTMLElement) {
    const block = container.querySelector('[data-entry="process"]');
    expect(block?.getAttribute("data-state")).toBe("stopped");
    expect(block?.getAttribute("data-tool-status")).toBe("cancelled");
    expect(block?.querySelector('[data-part="process-state-word"]')?.textContent).toBe("已停止");
    expect(block?.querySelector('[data-tool-step-status="cancelled"]')?.textContent).toContain(
      "Build",
    );
    expect(block?.querySelector('[data-part="tool-time"]')).toBeNull();
  }
  it.each([
    ["cancelled", 4, 5],
    ["cancelled", 5, 4],
    ["expired", 4, 5],
    ["expired", 5, 4],
  ] as const)(
    "stops the idle tool clock after %s at %i and stop at %i",
    async (outcome, resultSeq, stopSeq) => {
      const result = x(resultSeq, "external_send_result", { messageId: "u2", outcome });
      apiExternal("idle", [
        ...queuedBuild,
        ...[result, stopFirst(stopSeq)].sort((a, b) => a.seq - b.seq),
      ]);
      const { container } = await renderChat("zh");
      await screen.findByText(outcome === "cancelled" ? "已取消发送" : /已过 10 分钟送达期限/);
      expect(
        Array.from(container.querySelectorAll("[data-entry]"), (row) =>
          row.getAttribute("data-entry"),
        ),
      ).toEqual(["user", "run", "user", "process"]);
      expectStoppedBuild(container);
    },
  );

  it("stops a live tool clock on idle and restores the result when completion arrives later", async () => {
    let state: "running" | "idle" = "running";
    apiExternal(state, [...queuedBuild, stopFirst(4)], {
      [`GET ${BASE}`]: () => json(200, external(state)),
    });
    const { container } = await renderChat("zh");
    await screen.findByText("Next");
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const block = () => container.querySelector('[data-entry="process"]');
    expect(block()?.getAttribute("data-tool-status")).toBe("running");
    expect(block()?.querySelector('[data-part="tool-time"]')).toBeTruthy();
    state = "idle";
    act(() => es.emit("changed", { what: "external_state" }));
    await waitFor(() => expectStoppedBuild(container));
    act(() =>
      es.emit(
        "event",
        x(5, "external_activity", { activityId: "build", title: "Build", status: "done" }),
      ),
    );
    await waitFor(() => expect(block()?.getAttribute("data-state")).toBe("finished"));
    expect(block()?.getAttribute("data-tool-status")).toBe("done");
    expect(block()?.querySelector('[data-part="process-state-word"]')).toBeNull();
    expect(block()?.querySelector('[data-part="process-summary"]')?.textContent).toContain(
      "已完成",
    );
  });

  it.each([true, false])(
    "keeps a later failure off a stopped block (later tool %s)",
    async (withTool) => {
      apiExternal("idle", [
        ...log.slice(0, 1),
        followUp,
        x(3, "external_activity", { activityId: "a2", title: "Build", status: "done" }),
        x(4, "external_turn", { state: "failed", code: "stopped" }),
        x(5, "external_user_message", {
          messageId: "u3",
          deliverySeq: 3,
          text: "Third",
          interrupt: false,
        }),
        ...(withTool
          ? [x(6, "external_activity", { activityId: "a3", title: "Test", status: "done" })]
          : []),
        x(withTool ? 7 : 6, "external_turn", {
          turnId: "u3",
          treeId: "new",
          state: "failed",
          code: "target_unavailable",
        }),
      ]);
      const { container } = await renderChat("zh");
      await screen.findByText("Third");
      const blocks = container.querySelectorAll('[data-entry="process"]');
      expect(blocks).toHaveLength(withTool ? 2 : 1);
      expect(blocks[0]?.getAttribute("data-state")).toBe("stopped");
      expect(blocks[0]?.getAttribute("data-tool-status")).toBe("done");
      expect(blocks[0]?.querySelector('[data-part="process-state-word"]')?.textContent).toBe(
        "已停止",
      );
      expect(blocks[0]?.textContent).not.toContain("失败");
      if (withTool) expect(blocks[1]?.getAttribute("data-state")).toBe("failed");
    },
  );

  it("keeps the unhandled message for a non-local external target", async () => {
    apiExternal("idle", [x(1, "external_turn", { state: "failed", code: "stopped" })], {
      [`GET ${BASE}`]: () => json(200, external("idle", "other-target", "other")),
    });
    await renderChat("en");
    await screen.findByText(en.chat.external.failures.stopped, {
      selector: '[data-entry="run"] span',
    });
  });

  it("renders a streamed late stop, draft and stored reply exactly as on refresh", async () => {
    const events = [
      log[0] as never,
      followUp,
      x(3, "external_activity", { activityId: "a2", title: "Build", status: "running" }),
    ];
    const stopped = x(4, "external_turn", {
      turnId: "u1",
      treeId: "old",
      state: "failed",
      code: "stopped",
    });
    const message = x(5, "external_message", {
      messageId: "m2",
      role: "assistant",
      text: "Tests passed",
    });
    const ended = x(6, "external_turn", { turnId: "u2", treeId: "new", state: "ended" });
    let state: "running" | "idle" = "running";
    apiExternal("running", events, { [`GET ${BASE}`]: () => json(200, external(state)) });
    const { container } = await renderChat("en");
    await screen.findByText("Next");
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("event", stopped));
    act(() => es.emit("external_draft", { messageId: "m2", text: "Tests in progress" }));
    const order = (root: HTMLElement) =>
      Array.from(root.querySelectorAll("[data-entry]"), (row) => row.getAttribute("data-entry"));
    expect(
      screen.getByText("Tests in progress").closest("[data-entry]")?.getAttribute("data-streaming"),
    ).toBe("true");
    expect(order(container)).toEqual(["user", "run", "user", "process", "prose"]);
    expect(
      container.querySelector('[data-entry="process"]')?.getAttribute("data-tool-status"),
    ).toBe("running");
    act(() => es.emit("event", message));
    expect(screen.queryByText("Tests in progress")).toBeNull();
    state = "idle";
    act(() => es.emit("event", ended));
    const snapshot = (root: HTMLElement) =>
      Array.from(root.querySelectorAll("[data-entry]"), (row) => [
        row.getAttribute("data-entry"),
        row.getAttribute("data-state"),
        row.getAttribute("data-tool-status"),
        // A live completion also announces the summary to screen readers.
        row.querySelector('[data-part="process-summary"]')?.textContent ?? row.textContent,
      ]);
    await waitFor(() =>
      expect(order(container)).toEqual(["user", "run", "user", "process", "prose", "run"]),
    );
    expect(container.textContent).not.toMatch(/resend|send it again/i);
    const streamed = snapshot(container);
    cleanup();
    apiExternal("idle", [...events, stopped, message, ended]);
    const refreshed = await renderChat("en");
    await screen.findByText("Tests passed");
    expect(snapshot(refreshed.container)).toEqual(streamed);
  });
  it("replaces a live row with the failure and shows a stopped turn", async () => {
    apiExternal("idle", [
      x(1, "external_activity", { activityId: "a1", title: "Run", status: "running" }),
      x(2, "external_activity", { activityId: "a1", title: "Run", status: "failed" }),
      x(3, "external_turn", {
        state: "failed",
        error: "The agent process stopped. Please resend the message.",
      }),
    ]);
    const { container } = await renderChat("zh");
    await screen.findByText(zh.chat.external.stopped, { selector: '[data-entry="run"] span' });
    expect(container.querySelector('[data-part="process-state-word"]')?.textContent).toBe(
      zh.chat.external.stopped,
    );
    expect(container.textContent).not.toContain(zh.chat.external.turnFailed);
    expect(container.textContent).not.toContain("The agent process stopped");
    const blocks = container.querySelectorAll('[data-entry="process"]');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.getAttribute("data-tool-status")).toBe("failed");
  });

  it("settles the live block from the reported state: running keeps it going, idle finishes it", async () => {
    apiExternal("running", [
      log[0] as never,
      x(2, "external_activity", { activityId: "a1", title: "Run tests", status: "running" }),
    ]);
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    expect(container.querySelector('[data-entry="process"]')?.getAttribute("data-state")).toBe(
      "running",
    );
    cleanup();
    apiExternal("idle", [
      log[0] as never,
      x(2, "external_activity", { activityId: "a1", title: "Run tests", status: "done" }),
    ]);
    const idle = await renderChat("en");
    await screen.findByText("fix the bug");
    expect(idle.container.querySelector('[data-entry="process"]')?.getAttribute("data-state")).toBe(
      "finished",
    );
  });

  it("uses the ordinary approval and returns opaque option IDs, including session grants", async () => {
    const request = x(6, "external_request", {
      requestId: "q1",
      title: "Run tests?",
      detail: "pnpm test",
      options: [
        { id: "o3", label: { zh: "拒绝", en: "Deny" }, answer: { decision: "deny" } },
        {
          id: "o2",
          label: { zh: "本次会话允许", en: "Allow for session" },
          answer: { decision: "allow-session" },
        },
        { id: "o1", label: { zh: "允许一次", en: "Allow once" }, answer: { decision: "allow" } },
      ],
    });
    const calls = apiExternal("waiting", [...log.slice(0, -1), request], {
      [`POST ${BASE}/external-requests/q1`]: () =>
        json(202, {
          event: x(7, "external_request_answered", {
            requestId: "q1",
            optionId: "o2",
            byAccountId: "a1",
          }),
        }),
    });
    const { container } = await renderChat("zh");
    const session = await screen.findByRole("button", { name: "本次会话允许" });
    const card = session.closest('[data-part="approval-block"]');
    expect(card?.textContent).toContain("pnpm test");
    expect(card?.querySelectorAll("button")).toHaveLength(3);
    expect(card?.querySelector('[data-stack="true"]')).toBeTruthy();
    await userEvent.setup().click(session);
    await vi.waitFor(() =>
      expect(container.querySelector('[data-decision="approved"]')?.textContent).toContain(
        "本次会话允许",
      ),
    );
    expect(bodyOf(posts(calls, `${BASE}/external-requests/q1`)[0] as Call)).toEqual({
      optionId: "o2",
    });
  });

  it.each(["deny", "cancel"] as const)(
    "renders a %s decision without inventing an allow action",
    async (decision) => {
      const request = x(6, "external_request", {
        requestId: "q1",
        title: "Review",
        options: [{ id: "o7", label: { zh: "拒绝", en: "Decline" }, answer: { decision } }],
      });
      const calls = apiExternal("waiting", [...log.slice(0, -1), request], {
        [`POST ${BASE}/external-requests/q1`]: () =>
          json(202, {
            event: x(7, "external_request_answered", {
              requestId: "q1",
              optionId: "o7",
              byAccountId: "a1",
            }),
          }),
      });
      const { container } = await renderChat("en");
      const button = await screen.findByRole("button", { name: "Decline" });
      expect(
        button.closest('[data-part="approval-block"]')?.querySelectorAll("button"),
      ).toHaveLength(1);
      await userEvent.setup().click(button);
      await vi.waitFor(() =>
        expect(
          container.querySelector(
            decision === "deny" ? '[data-decision="denied"]' : '[data-decision="cancelled"]',
          ),
        ).toBeTruthy(),
      );
      expect(bodyOf(posts(calls, `${BASE}/external-requests/q1`)[0] as Call)).toEqual({
        optionId: "o7",
      });
    },
  );

  it("answers a request through the route and then reads the chosen option", async () => {
    const calls = apiExternal("waiting", log, {
      [`POST ${BASE}/external-requests/q1`]: () =>
        json(202, {
          event: x(7, "external_request_answered", {
            requestId: "q1",
            optionId: "yes",
            byAccountId: "a1",
          }),
        }),
    });
    await renderChat("en");
    await userEvent.setup().click(await screen.findByRole("button", { name: "Allow" }));
    const sent = posts(calls, `${BASE}/external-requests/q1`);
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0] as Call)).toEqual({ optionId: "yes" });
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Allow" })).toBeNull());
    expect(document.querySelector('[data-part="question-done"]')?.textContent).toContain("Allow");
  });

  it("reads the groups once for a POST answer and its replay, then again for a new request", async () => {
    const answer = x(7, "external_request_answered", {
      requestId: "q1",
      optionId: "yes",
      byAccountId: "a1",
    });
    const groups = vi.fn(() => json(200, { groups: [], next: null }));
    apiExternal("waiting", log, {
      "GET /api/v1/orgs/o1/conversations/groups": groups,
      [`POST ${BASE}/external-requests/q1`]: () => json(202, { event: answer }),
    });
    await renderChat("en");
    const allow = await screen.findByRole("button", { name: "Allow" });
    const observer = new QueryObserver(currentPageClient(), conversationGroupsQuery(O));
    const unsubscribe = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
      groups.mockClear();
      await userEvent.setup().click(allow);
      await waitFor(() => expect(screen.queryByRole("button", { name: "Allow" })).toBeNull());
      const stream = FakeEventSource.instances[0] as FakeEventSource;
      await act(async () => stream.emit("event", answer));
      expect(groups).toHaveBeenCalledTimes(1);
      await act(async () =>
        stream.emit(
          "event",
          x(8, "external_request", {
            requestId: "q2",
            title: "Another request?",
            options,
          }),
        ),
      );
      expect(groups).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("zh: the request's buttons use the zh labels", async () => {
    apiExternal("waiting");
    await renderChat("zh");
    expect(await screen.findByRole("button", { name: "允许" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
  });

  it("a 409 conversation.request_answered shows the request answered", async () => {
    apiExternal("waiting", log, {
      [`POST ${BASE}/external-requests/q1`]: () =>
        json(409, { error: { code: "conversation.request_answered", message: "answered" } }),
    });
    await renderChat("en");
    const deny = await screen.findByRole("button", { name: "Deny" });
    const refreshes = sidebarRefreshes();
    await userEvent.setup().click(deny);
    await vi.waitFor(() => expect(refreshes()).toBe(1));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Deny" })).toBeNull());
    expect(document.querySelector('[data-part="question-done"]')?.textContent).toContain(
      en.chat.external.answered,
    );
  });

  it("a request answered in the log reads answered with the option, with no buttons", async () => {
    apiExternal("running", [
      ...log,
      x(7, "external_request_answered", { requestId: "q1", optionId: "no", byAccountId: "a1" }),
    ]);
    await renderChat("en");
    await screen.findByText("Run rm -rf build?");
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(document.querySelector('[data-part="question-done"]')?.textContent).toContain("Deny");
  });

  it("a request the agent closed reads closed with its reason, with no buttons", async () => {
    apiExternal("idle", [
      ...log,
      x(7, "external_request_closed", { requestId: "q1", reason: "cancelled" }),
    ]);
    await renderChat("en");
    await screen.findByText("Run rm -rf build?");
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    const done = document.querySelector('[data-part="question-done"]') as HTMLElement;
    expect(done.getAttribute("data-state")).toBe("cancelled");
    expect(done.textContent).toContain("Cancelled");
    cleanup();
    apiExternal("idle", [
      ...log,
      x(7, "external_request_closed", { requestId: "q1", reason: "expired" }),
    ]);
    await renderChat("en");
    await screen.findByText("Run rm -rf build?");
    expect(document.querySelector('[data-part="question-done"]')?.textContent).toContain("Expired");
  });

  it.each([
    ["restarted", "Agent service restarted", "智能体服务已重启"],
    ["stopped", "Session stopped", "会话已停止"],
    ["turn_ended", "Turn ended", "本轮已结束"],
    ["superseded", "Request superseded", "请求已被替代"],
  ] as const)(
    "shows why the request closed (%s) in both languages",
    async (reason, english, chinese) => {
      for (const [locale, label] of [
        ["en", english],
        ["zh", chinese],
      ] as const) {
        apiExternal("idle", [...log, x(7, "external_request_closed", { requestId: "q1", reason })]);
        await renderChat(locale);
        await screen.findByText("Run rm -rf build?");
        const done = document.querySelector('[data-part="question-done"]');
        expect(done?.textContent).toContain(label);
        expect(done?.querySelector("button")).toBeNull();
        cleanup();
      }
    },
  );

  it.each(["en", "zh"] as const)(
    "keeps the draft on an ordinary local 409 after a stop in %s",
    async (locale) => {
      const messages = locale === "zh" ? zh : en;
      const calls = apiExternal("idle", [log[0] as never], {
        [`POST ${BASE}/messages`]: () =>
          json(409, {
            error: {
              code: "conversation.request_closed",
              message: "closed",
              details: [{ reason: "stopping", message: "Stopping" }],
            },
          }),
      });
      await renderChat(locale);
      await screen.findByText("fix the bug");
      sendComposer("next", input(messages));
      await screen.findByText(messages.chat.sendAfterStop);
      expect(draftText()).toBe("next");
      expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);
    },
  );

  it.each([
    ["device_unavailable", "localDeviceUnavailable"],
    ["permission_revoked", "localPermissionRevoked"],
    [undefined, "localSendClosed"],
  ] as const)("does not infer stopping from an older turn for %s", async (reason, key) => {
    const calls = apiExternal(
      "idle",
      [log[0] as never, x(2, "external_turn", { state: "failed", code: "stopped", turnId: "u1" })],
      {
        [`POST ${BASE}/messages`]: () =>
          json(409, {
            error: {
              code: "conversation.request_closed",
              message: "closed",
              details: reason ? [{ reason, message: "unavailable" }] : [],
            },
          }),
      },
    );
    await renderChat("en");
    await screen.findByText("fix the bug");
    sendComposer("draft");
    await waitFor(() => expect(draftText()).toBe("draft"));
    expect(screen.queryByText(en.chat.sendAfterStop)).toBeNull();
    expect(await screen.findByText(en.chat[key])).toBeTruthy();
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(1);
  });

  it("a 409 conversation.request_closed shows the request closed", async () => {
    apiExternal("waiting", log, {
      [`POST ${BASE}/external-requests/q1`]: () =>
        json(409, { error: { code: "conversation.request_closed", message: "closed" } }),
    });
    await renderChat("en");
    await userEvent.setup().click(await screen.findByRole("button", { name: "Allow" }));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Allow" })).toBeNull());
    expect(document.querySelector('[data-part="question-done"]')?.getAttribute("data-state")).toBe(
      "cancelled",
    );
  });

  it.each([
    [
      "en",
      "This confirmation would change the permission mode. Switch modes in Capybara to continue.",
    ],
    ["zh", "这个确认会改变权限模式，请在 Capybara 里切换模式后继续"],
  ] as const)("shows external notices in the viewer's language (%s)", async (locale, label) => {
    apiExternal("idle", [
      log[0] as never,
      x(2, "external_notice", { noticeId: "n1", code: "mode_change_required" }),
    ]);
    await renderChat(locale);
    expect(await screen.findByText(label)).toBeTruthy();
  });
  it.each([
    [
      "en",
      "The tool requested approval, but the details were incomplete and there was no option to reject or cancel. You can’t approve this action. Stop this turn or ask the agent to split the action into smaller steps and try again.",
    ],
    [
      "zh",
      "工具请求了审批，但审批内容没有收全，也没有可用的拒绝或取消选项，无法批准。你可以停止本轮，或让智能体把操作拆小后再试。",
    ],
  ] as const)(
    "explains unavailable approval and keeps the waiting turn stoppable (%s)",
    async (locale, label) => {
      apiExternal("waiting", [
        log[0] as never,
        x(2, "external_notice", { noticeId: "unavailable", code: "approval_unavailable" }),
      ]);
      await renderChat(locale);
      expect(await screen.findByText(label)).toBeTruthy();
      const messages = locale === "en" ? en : zh;
      expect(screen.getByRole("button", { name: messages.chat.stop })).toHaveProperty(
        "disabled",
        false,
      );
      expect(screen.queryByRole("button", { name: locale === "en" ? "Allow" : "允许" })).toBeNull();
    },
  );
  it.each(["en", "zh"] as const)(
    "localizes new notices and failures and keeps diagnostics collapsed (%s)",
    async (locale) => {
      apiExternal("idle", [
        log[0] as never,
        x(2, "external_notice", { noticeId: "n2", code: "binary_changed" }),
        x(3, "external_turn", { state: "failed", code: "network", diagnostic: "vendor detail" }),
      ]);
      const { container } = await renderChat(locale);
      const copy = (locale === "en" ? en : zh).chat.external;
      await screen.findByText("fix the bug");
      expect(container.textContent).toContain(
        locale === "en"
          ? "takes effect the next time this agent starts"
          : "将在下次启动此智能体时生效",
      );
      expect(container.textContent).toContain(copy.failures.network);
      expect(container.textContent).not.toContain("vendor detail");
      if (locale === "en") {
        await userEvent.setup().click(screen.getByRole("button", { name: "Raw error" }));
        expect(container.textContent).toContain("vendor detail");
      }
    },
  );
  it.each([
    ["claude", "not_installed", "@anthropic-ai/claude-code"],
    ["codex", "not_logged_in", "codex login"],
    ["kimi", "not_logged_in", "kimi login"],
    ["kimi", "subscription_required", "current plan"],
    ["kimi", "outdated", "@moonshot-ai/kimi-code@latest"],
    ["qwen", "not_logged_in", "/auth"],
    ["copilot", "not_installed", "@github/copilot"],
    ["agy", "outdated", "Antigravity"],
  ] as const)(
    "uses only the bound %s target for setup steps",
    async (targetKey, code, expected) => {
      apiExternal("idle", [log[0] as never, x(2, "external_turn", { state: "failed", code })], {
        [`GET ${BASE}`]: () => json(200, external("idle", targetKey)),
      });
      const { container } = await renderChat("en");
      await screen.findByText("fix the bug");
      expect(container.textContent).toContain(expected);
    },
  );
  it.each([
    ["target_unavailable", "en", "Check the device connection and resend your message."],
    ["start_failed", "zh", "请检查设备连接和智能体设置后新建会话。"],
  ] as const)("localizes kernel failure %s", async (code, locale, expected) => {
    apiExternal("idle", [log[0] as never, x(2, "external_turn", { state: "failed", code })]);
    const { container } = await renderChat(locale);
    await screen.findByText("fix the bug");
    expect(container.textContent).toContain(expected);
  });
  it.each([
    ["en", "Waiting for your approval to start the local agent service.", en],
    ["zh", "启动本地智能体服务需你批准。", zh],
  ] as const)(
    "shows a local start review after the first input in %s and preserves the draft",
    async (locale, message, copy) => {
      const data = external();
      let pending = true;
      apiExternal("running", log.slice(0, 1), {
        [`GET ${BASE}`]: () =>
          json(200, {
            conversation: {
              ...data.conversation,
              lastSeq: 1,
              localStartReview: pending ? { remainingMs: 60000 } : undefined,
            },
          }),
      });
      const { container } = await renderChat(locale);
      const device = { name: copy.chat.project.viewDevice };
      const link = await screen.findByRole("link", device);
      expect(link.getAttribute("href")).toContain("/devices/d1");
      const user = screen.getByText("fix the bug");
      expect(user.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByText(message)).toBeTruthy();
      expect(container.textContent).not.toContain(copy.chat.status.running);
      expect(screen.queryByText(copy.chat.runningHint)).toBeNull();
      typeComposer("next");
      pending = false;
      fireEvent.focus(window);
      await waitFor(() => expect(screen.queryByRole("link", device)).toBeNull());
      await waitFor(() => expect(container.textContent).toContain(copy.chat.status.running));
      expect(screen.queryByText(message)).toBeNull();
      expect(screen.getByText("fix the bug")).toBe(user);
      expect(draftText()).toBe("next");
    },
  );

  async function renderIdleStartReview() {
    const data = external("idle");
    apiExternal("idle", log.slice(0, 1), {
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: {
            ...data.conversation,
            lastSeq: 1,
            localStartReview: { remainingMs: 30000 },
          },
        }),
    });
    const { container } = await renderChat();
    await screen.findByText(en.chat.external.startReview);
    return { container, es: FakeEventSource.instances[0] as FakeEventSource };
  }

  it("hides the local start review as soon as the first reply streams", async () => {
    const { es } = await renderIdleStartReview();
    const device = { name: en.chat.project.viewDevice };
    act(() => es.emit("external_draft", { messageId: "m1", text: "" }));
    expect(screen.getByRole("link", device)).toBeTruthy();
    act(() => es.emit("external_draft", { messageId: "m1", text: "Streaming" }));
    expect(screen.getByText("Streaming")).toBeTruthy();
    expect(screen.queryByText(en.chat.external.startReview)).toBeNull();
    expect(screen.queryByRole("link", device)).toBeNull();
    expect(screen.getByText("fix the bug")).toBeTruthy();
  });

  it("keeps one device link when a legacy failure overtakes a local start review", async () => {
    const { container, es } = await renderIdleStartReview();
    act(() =>
      es.emit("event", x(2, "external_turn", { state: "failed", code: "host_consent_missing" })),
    );
    expect(container.textContent).toContain(en.chat.external.failures.host_consent_missing);
    expect(screen.queryByText(en.chat.external.startReview)).toBeNull();
    expect(screen.getByRole("link", { name: "View device" }).getAttribute("href")).toContain(
      "/devices/d1",
    );
  });

  it.each([
    ["host_consent_missing", "a1", true],
    ["host_consent_missing", "other", false],
    ["policy", "a1", false],
  ] as const)(
    "routes %s to device review only for its owner %s",
    async (code, accountId, linked) => {
      const data = external("ended");
      apiExternal("ended", [log[0] as never, x(2, "external_turn", { state: "failed", code })], {
        [`GET ${BASE}`]: () =>
          json(200, { ...data, conversation: { ...data.conversation, accountId } }),
      });
      const { container } = await renderChat("en");
      await screen.findByText("fix the bug");
      expect(container.textContent).toContain(
        code === "policy" ? "your administrator" : "host service",
      );
      const link = screen.queryByRole("link", { name: "View device" });
      if (linked) expect(link?.getAttribute("href")).toContain("/devices/d1");
      else expect(link).toBeNull();
    },
  );
  it("removes the host approval link only after the same Codex turn completes", async () => {
    apiExternal(
      "running",
      [
        log[0] as never,
        x(2, "external_turn", { state: "failed", code: "host_consent_missing" }),
        x(3, "external_notice", { noticeId: "version", code: "version_unverified" }),
        x(4, "external_message", { messageId: "m1", role: "assistant", text: "Fixed it." }),
      ],
      {
        [`GET ${BASE}`]: () => json(200, external("running", "codex")),
      },
    );
    const { container } = await renderChat("en");
    const device = { name: "View device" };
    expect((await screen.findByRole("link", device)).getAttribute("href")).toContain("/devices/d1");
    expect(container.textContent).toContain(en.chat.external.failures.host_consent_missing);
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() =>
      es.emit("event", x(5, "external_turn", { state: "ended", turnId: "u1", treeId: "tree" })),
    );
    expect(container.querySelector('[data-part="run-status"][data-status="ok"]')).toBeTruthy();
    expect(screen.queryByRole("link", device)).toBeNull();
    expect(container.textContent).not.toContain(en.chat.external.failures.host_consent_missing);
    expect(container.textContent).toContain(en.chat.external.notices.version_unverified);
    expect(screen.getByText("Fixed it.")).toBeTruthy();
    expect(container.querySelectorAll('[data-entry="run"]')).toHaveLength(1);
  });
  it.each(["quota", "rate_limit"])("links %s to remaining quota", async (code) => {
    apiExternal("idle", [log[0] as never, x(2, "external_turn", { state: "failed", code })]);
    await renderChat("en");
    expect(
      (await screen.findByRole("link", { name: "View remaining quota" })).getAttribute("href"),
    ).toContain("/p/local-agents/agents");
  });
  it("a failed turn is the error divider with the target's error text", async () => {
    apiExternal("idle", [
      log[0] as never,
      x(2, "external_turn", { state: "failed", error: "the agent crashed" }),
    ]);
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    const row = container.querySelector('[data-entry="run"]') as HTMLElement;
    expect(row.textContent).toContain(en.chat.external.turnFailed);
    // the target's own text stays behind the raw-error toggle, as every failure's does
    await userEvent.setup().click(within(row).getByRole("button", { name: "Raw error" }));
    expect(row.textContent).toContain("the agent crashed");
  });

  it("streams a message from external_draft frames until the stored message replaces it", async () => {
    apiExternal("running", [log[0] as never]);
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    const es = FakeEventSource.instances[0] as FakeEventSource;
    act(() => es.emit("external_draft", { messageId: "m1", text: "Hel" }));
    expect(screen.getByText("Hel").closest("[data-entry]")?.getAttribute("data-streaming")).toBe(
      "true",
    );
    act(() => es.emit("external_draft", { messageId: "m1", text: "Hello wor" }));
    expect(screen.getByText("Hello wor")).toBeTruthy();
    act(() =>
      es.emit(
        "event",
        x(2, "external_message", { messageId: "m1", role: "assistant", text: "Hello world" }),
      ),
    );
    expect(screen.getByText("Hello world")).toBeTruthy();
    expect(screen.queryByText("Hello wor")).toBeNull();
    expect(container.querySelectorAll('[data-entry="prose"]')).toHaveLength(1);
    expect(container.querySelector("[data-streaming]")).toBeNull();
  });

  it.each(["ended", "idle"] as const)(
    "refreshes the authoritative %s state when a failed turn arrives without a change frame",
    async (next) => {
      let state: "running" | "idle" | "ended" = "running";
      const calls = apiExternal("running", [log[0] as never], {
        [`GET ${BASE}`]: () => json(200, external(state)),
      });
      await renderChat("en");
      const es = FakeEventSource.instances[0] as FakeEventSource;
      act(() => es.emit("event", log[1]));
      await screen.findByText("Run tests");
      await vi.waitFor(() => expect(calls.some((c) => c.url === BASE)).toBe(true));
      state = next;
      const turn = x(3, "external_turn", { state: "failed", code: "process_exited" });
      act(() => es.emit("event", turn));
      const label = next === "ended" ? en.chat.external.ended : en.chat.status.idle;
      await vi.waitFor(() =>
        expect(screen.getByText(/^Claude Code ·/).textContent).toContain(label),
      );
      expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull();
      const count = calls.filter((c) => c.url === BASE).length;
      await act(async () => es.emit("event", turn));
      expect(calls.filter((c) => c.url === BASE)).toHaveLength(count);
    },
  );

  it("keeps the latest row when a rejected mode follows a failed start", async () => {
    let release!: (response: Response) => void;
    const stale = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let response = Promise.resolve(json(200, external("running")));
    const calls = apiExternal("running", [log[0] as never], {
      [`GET ${BASE}`]: () => response,
    });
    await renderChat("en");
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const count = calls.filter((c) => c.url === BASE).length;
    const refreshes = sidebarRefreshes();
    response = stale;
    act(() => es.emit("event", x(2, "external_turn", { state: "failed", code: "start_failed" })));
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.url === BASE).length).toBeGreaterThan(count),
    );
    response = Promise.resolve(json(200, external("ended")));
    act(() => es.emit("event", x(3, "external_turn", { state: "failed", code: "mode_rejected" })));
    const header = () => screen.getByText(/^Claude Code ·/).textContent;
    await vi.waitFor(() => expect(header()).toContain(en.chat.external.ended));
    await act(async () => release(json(200, external("running"))));
    expect(header()).toContain(en.chat.external.ended);
    expect(refreshes()).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull();
  });

  it("rechecks a slow first row when the log already contains a failed start", async () => {
    let release!: (response: Response) => void;
    const initial = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    apiExternal(
      "running",
      [log[0] as never, x(2, "external_turn", { state: "failed", code: "start_failed" })],
      {
        [`GET ${BASE}`]: () => (++reads === 1 ? initial : json(200, external("ended"))),
      },
    );
    await renderRouteEmptyCache(
      "/chat/c1",
      { ...snapshotDefaults("c1"), ...lastStubRoutes() },
      { locale: "en" },
    );
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    act(() => FakeEventSource.instances[0]?.emit("open"));
    await act(async () => release(json(200, external("running"))));
    await vi.waitFor(() =>
      expect(screen.getByText(/^Claude Code ·/).textContent).toContain(en.chat.external.ended),
    );
  });

  it("recovers a missed state notification on reopening a named external conversation", async () => {
    let state: "running" | "ended" = "running";
    const calls = apiExternal("running", [log[0] as never], {
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: { ...external(state).conversation, title: "Local work" },
        }),
    });
    await renderChat("en");
    await screen.findByRole("button", { name: en.chat.stop });
    const count = calls.filter((c) => c.url === BASE).length;
    await act(async () => FakeEventSource.instances[0]?.emit("open"));
    expect(calls.filter((c) => c.url === BASE)).toHaveLength(count + 1);
    state = "ended";
    act(() => FakeEventSource.instances[0]?.emit("open"));
    await vi.waitFor(() =>
      expect(screen.getByText(/^Claude Code ·/).textContent).toContain(en.chat.external.ended),
    );
  });

  it("a state change frame reads the row again", async () => {
    let state: "running" | "idle" = "running";
    apiExternal("running", [log[0] as never], {
      [`GET ${BASE}`]: () => json(200, external(state)),
    });
    await renderChat("en");
    await screen.findByText("fix the bug");
    expect(screen.getByRole("button", { name: en.chat.stop })).toBeTruthy();
    state = "idle";
    act(() => FakeEventSource.instances[0]?.emit("changed", { what: "external_state" }));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull());
    expect(document.querySelector('[role="status"][data-part="run-announce"]')?.textContent).toBe(
      en.chat.status.idle,
    );
  });

  it.each(["success", "fallback"])(
    "refreshes the online stop detail on %s without a stream event",
    async (phase) => {
      let pending = false;
      apiExternal("running", [log[0] as never], {
        [`GET ${BASE}`]: () =>
          json(200, {
            conversation: {
              ...external("running").conversation,
              ...(pending && { localStop: "online" }),
            },
          }),
        [`POST ${BASE}/abort`]: () => {
          pending ||= phase === "success";
          return json(202, { runId: null });
        },
      });
      await renderChat("en");
      const stop = await screen.findByRole("button", { name: en.chat.stop });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        await act(async () => {
          stop.click();
          await vi.advanceTimersByTimeAsync(50);
        });
        if (phase === "fallback") {
          pending = true;
          await act(async () => {
            await vi.advanceTimersByTimeAsync(15000);
          });
        }
        if (phase === "success") {
          await vi.waitFor(() =>
            expect(screen.getByText(en.chat.external.send.stopOnline)).toBeTruthy(),
          );
          await act(async () => vi.advanceTimersByTimeAsync(15000));
        }
        expect(screen.getByText(en.chat.external.stopUnconfirmed)).toBeTruthy();
        expect(stop.hasAttribute("disabled")).toBe(false);
        await act(async () => {
          stop.click();
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(stop.hasAttribute("disabled")).toBe(true);
        expect(screen.getByText(en.chat.external.send.stopOnline)).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["desktop", "phone", "fallback"] as const)(
    "keeps an offline local stop visible past 15 seconds without errors (%s)",
    async (mode) => {
      const phone = mode === "phone";
      if (phone) stubPointer(true, 390);
      let offline = false;
      const calls = apiExternal("running", log.slice(0, 1), {
        [`GET ${BASE}`]: () =>
          json(200, {
            conversation: {
              ...external("running").conversation,
              ...(offline && { localStop: "offline" }),
              ...(offline && phone && { localTurn: { state: "unknown" } }),
            },
          }),
        [`POST ${BASE}/abort`]: () => {
          offline = mode !== "fallback";
          return json(202, { runId: null });
        },
      });
      const { container } = await renderChat("zh");
      const stop = () => screen.getByRole("button", { name: zh.chat.stop });
      await screen.findByText("fix the bug");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        await act(async () => {
          stop().click();
          await vi.advanceTimersByTimeAsync(50);
        });
        if (mode === "fallback") offline = true;
        await act(async () => vi.advanceTimersByTimeAsync(30000));
        const notice = screen.getByText(zh.chat.external.send.stopOffline);
        expect(notice.closest('[role="status"]')).toBeTruthy();
        expect(stop()).toHaveProperty("disabled", true);
        expect(container.textContent).not.toContain(zh.chat.external.stopUnconfirmed);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(document.querySelector(".cb-toast-msg")).toBeNull();
        expect(posts(calls, `${BASE}/abort`)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps one cancellable follow-up on a phone during a restored offline stop", async () => {
    stubPointer(true, 390);
    const url = `${BASE}/local-sends/u2/cancel`;
    let cancelled = false;
    const calls = apiExternal("running", [...log.slice(0, 1), followUp], {
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: {
            ...external("running").conversation,
            localStop: "offline",
            ...(!cancelled && { localSendWaits: waitingDetail().conversation.localSendWaits }),
          },
        }),
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: cancelled
            ? [x(3, "external_send_result", { messageId: "u2", outcome: "cancelled" })]
            : [log[0], followUp],
        }),
      [`POST ${url}`]: () => {
        cancelled = true;
        return json(200, { result: "cancelled" });
      },
    });
    await renderChat("zh");
    await screen.findByText(zh.chat.external.send.stopOffline);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await act(async () => vi.advanceTimersByTimeAsync(60000));
      expect(screen.getByText("等待电脑上线").closest('[data-part="bubble-details"]')).toBeTruthy();
      expect(screen.getByText(zh.chat.external.send.stopOffline)).toBeTruthy();
      expect(screen.queryByText(zh.chat.external.stopUnconfirmed)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    await userEvent.setup().click(screen.getByRole("button", { name: "取消发送" }));
    await screen.findByText("已取消发送");
    expect(screen.queryByText("等待电脑上线")).toBeNull();
    expect(screen.getByText(zh.chat.external.send.stopOffline)).toBeTruthy();
    expect(posts(calls, url)).toHaveLength(1);
    expect(posts(calls, `${BASE}/abort`)).toHaveLength(0);
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it("replaces a stop warning on disconnect and retires it on a confirmed local turn", async () => {
    let status: "online" | "offline" | "stopped" | undefined;
    const calls = apiExternal("running", log.slice(0, 1), {
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: {
            ...external("running").conversation,
            localTurn: { state: status === "stopped" ? "stopped" : "unknown" },
            ...(status !== "stopped" && { localStop: status }),
          },
        }),
      [`POST ${BASE}/abort`]: () => {
        status = "online";
        return json(202, { runId: null });
      },
    });
    await renderChat("en");
    const stop = await screen.findByRole("button", { name: en.chat.stop });
    const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const change = async (next: typeof status) => {
      status = next;
      act(() => FakeEventSource.instances[0]?.emit("changed", { what: "external_state" }));
      await tick(20);
    };
    const warning = () => screen.queryByText(/Cannot confirm whether the task has stopped/);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      act(() => stop.click());
      await tick(15050);
      expect(warning()).toBeTruthy();
      await change("offline");
      expect(screen.getByText(en.chat.external.send.stopOffline)).toBeTruthy();
      expect(warning()).toBeNull();
      await tick(60000);
      await change("online");
      await tick(14000);
      expect(screen.getByText(en.chat.external.send.stopOnline)).toBeTruthy();
      expect(warning()).toBeNull();
      await tick(1000);
      expect(warning()).toBeTruthy();
      await change("stopped");
      expect(screen.getByText(/Claude Code .*Stopped/)).toBeTruthy();
      expect(warning()).toBeNull();
      expect(screen.queryByText(en.chat.external.send.stopOnline)).toBeNull();
      expect(posts(calls, `${BASE}/abort`)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Stop for a running turn newer than the previous stopped detail", async () => {
    const old = projected("stopped");
    old.conversation.lastSeq = 2;
    const calls = apiExternal(
      "running",
      [
        ...log.slice(0, 1),
        x(2, "external_turn", { treeId: "old", turnId: "u1", state: "failed", code: "stopped" }),
      ],
      {
        [`GET ${BASE}`]: () => json(200, old),
        [`POST ${BASE}/abort`]: () => json(202, { runId: null }),
      },
    );
    await renderChat("en");
    await screen.findByText(/Claude Code .*Stopped/);
    expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull();
    const stream = FakeEventSource.instances[0];
    if (!stream) throw new Error("Missing conversation stream");
    await act(async () => {
      stream.emit("event", x(3, "external_user_message", followUp.payload));
    });
    await screen.findByText("Next");
    expect(screen.queryByRole("button", { name: en.chat.stop })).toBeNull();
    await act(async () => {
      stream.emit(
        "event",
        x(4, "external_activity", { activityId: "a2", title: "Build", status: "running" }),
      );
    });
    await screen.findByText("Next");
    const stop = screen.getByRole("button", { name: en.chat.stop });
    await userEvent.setup().click(stop);
    await screen.findByText(en.chat.stopRequested);
    expect(screen.getByRole("button", { name: en.chat.stop })).toHaveProperty("disabled", true);
    expect(posts(calls, `${BASE}/abort`)).toHaveLength(1);
  });

  it("keeps the stop control and notice when a stale stopped row is pushed mid-request", async () => {
    let stale = false;
    const calls = apiExternal(
      "running",
      [
        ...log.slice(0, 1),
        x(2, "external_turn", { treeId: "old", turnId: "u1", state: "failed", code: "stopped" }),
        x(3, "external_user_message", followUp.payload),
        x(4, "external_activity", { activityId: "a2", title: "Build", status: "running" }),
      ],
      {
        [`GET ${BASE}`]: () => json(200, projected(stale ? "stopped" : "running")),
        [`POST ${BASE}/abort`]: () => new Promise<Response>(() => {}),
      },
    );
    await renderChat("en");
    await userEvent.setup().click(await screen.findByRole("button", { name: en.chat.stop }));
    await screen.findByText(en.chat.stopRequested);
    const client = currentPageClient();
    const queryKey = keys.org("o1").conversation("c1").row();
    stale = true;
    await act(async () =>
      FakeEventSource.instances[0]?.emit("changed", { what: "external_state" }),
    );
    await waitFor(() =>
      expect(client.getQueryData(queryKey)).toMatchObject({ localTurn: { state: "stopped" } }),
    );
    expect(screen.getByText(en.chat.stopRequested)).toBeTruthy();
    expect(screen.getByRole("button", { name: en.chat.stop })).toHaveProperty("disabled", true);
    expect(screen.queryByText(/Claude Code .*Stopped/)).toBeNull();
    expect(posts(calls, `${BASE}/abort`)).toHaveLength(1);
  });

  it("Stop posts the abort route", async () => {
    const calls = apiExternal("running", [log[0] as never], {
      [`POST ${BASE}/abort`]: () => json(202, { runId: null }),
    });
    await renderChat("en");
    await userEvent.setup().click(await screen.findByRole("button", { name: en.chat.stop }));
    await vi.waitFor(() => expect(posts(calls, `${BASE}/abort`)).toHaveLength(1));
  });

  it("shows the recorded local model and effort as locked values", async () => {
    const row = external("idle");
    api({
      [`GET ${BASE}`]: () =>
        json(200, {
          conversation: {
            ...row.conversation,
            external: {
              extension: "local-agents",
              targetKey: "claude-code",
              label: "Claude Code",
              icon: null,
              state: "idle",
              model: "native-7",
              effort: "high",
            },
          },
        }),
      [`GET ${BASE}/events`]: () => json(200, { events: [log[0]] }),
    });
    const { container } = await renderChat();
    await screen.findByText("fix the bug");
    const bar = container.querySelector('[data-part="composer"]') as HTMLElement;
    expect([...bar.querySelectorAll('[data-locked="true"]')].map((e) => e.textContent)).toEqual(
      expect.arrayContaining(["native-7", "High"]),
    );
  });

  it("the composer takes text only and omits an unrecorded local model", async () => {
    apiExternal("idle", [log[0] as never]);
    const { container } = await renderChat("en");
    await screen.findByText("fix the bug");
    const bar = container.querySelector('[data-part="composer"]') as HTMLElement;
    expect(bar.querySelector(".cb-composer-attach")?.hasAttribute("disabled")).toBe(true);
    expect(within(bar).queryByRole("button", { name: /Switch model/ })).toBeNull();
    expect(
      [...bar.querySelectorAll('[data-locked="true"]')].map((e) => e.textContent),
    ).not.toContain("Claude Code");
  });

  it.each([
    ["conversation.external_ended", 409],
    ["conversation.external_read_only", 409],
    ["conversation.target_unavailable", 409],
  ] as const)("sending refused with %s shows its copy", async (code, status) => {
    apiExternal("idle", [log[0] as never], {
      [`POST ${BASE}/messages`]: () => json(status, { error: { code, message: "x" } }),
    });
    await renderChat("en");
    await screen.findByText("fix the bug");
    typeComposer("hello");
    sendComposer();
    const name = code.split(".")[1] as
      | "external_ended"
      | "external_read_only"
      | "target_unavailable";
    await screen.findByText(en.errors.conversation[name]);
  });
});
