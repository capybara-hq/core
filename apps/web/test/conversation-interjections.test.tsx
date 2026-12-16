import { act, cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { bodyOf, type Call, json, stubApi } from "./support/api";
import { sendComposer } from "./support/composer";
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

/**
 * Run input spec D4 on the page: a message sent while a run goes stands where the model took it
 * in. Ending the run changes placement without proving request inclusion.
 */

const params = { conversationId: "c1" };
const search = new URLSearchParams();
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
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

function api(events: unknown[], send?: (call: Call) => Promise<Response>) {
  return stubApi({
    ...(send ? { [`POST ${BASE}/messages`]: send } : {}),
    [`GET ${BASE}`]: () => json(200, CONV()),
    "GET /api/v1/orgs/o1/agents": () => json(200, AGENTS),
    "GET /api/v1/orgs/o1/models": () => json(200, MODELS),
    [`GET ${BASE}/queue`]: () => json(200, { items: [], paused: false }),
    [`GET ${BASE}/subagents`]: () => json(200, { subagents: [] }),
    [`GET ${BASE}/agent-tree`]: () =>
      json(200, { root: { id: "c1", status: "running", children: [] } }),
    [`GET ${BASE}/tools`]: () => json(200, { tools: [] }),
    [`GET ${BASE}/files`]: () => json(200, { files: [], next: null }),
    "GET /api/v1/orgs/o1/ui/contributions": () => json(200, { items: [] }),
    "GET /api/v1/orgs/o1/files/limits": () => json(200, LIMITS),
    [`GET ${BASE}/events`]: () => json(200, { events }),
  });
}

const reply = (seq: number, text: string) =>
  ev(seq, "assistant_message", {
    step: 1,
    content: [{ type: "text", text }],
    stopReason: "end_turn",
  });
const modelCall = (seq: number, absorbedUpToSeq: number) =>
  ev(seq, "model_call", {
    step: 1,
    provider: "model-fake",
    model: "fake-1",
    request: { absorbedUpToSeq, tools: [] },
  });

/** The thread's entries in order: their kind, a bubble's text. */
const order = () =>
  [...document.querySelectorAll("[data-entry]")].map((e) => {
    const kind = e.getAttribute("data-entry");
    return kind === "user" ? `user:${e.querySelector('[data-part="bubble"]')?.textContent}` : kind;
  });

beforeEach(() => {
  params.conversationId = "c1";
  resetNavigation("/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe("interjections on the conversation page (spec D4)", () => {
  it("a message the streaming step never saw is a pending bubble below its reply", async () => {
    api([
      userMsg(1, "Can you understand yourself?"),
      runStarted(2),
      modelCall(3, 1),
      userMsg(4, "haha"),
      reply(5, "I can."),
    ]);
    await renderChatRoute();
    await screen.findByText("I can.");
    expect(order()).toEqual(["user:Can you understand yourself?", "prose", "user:haha"]);
    // the public part hooks of the thread (client extensions spec §7.1)
    expect(
      screen.getByText("I can.").closest('[data-cap-part="message.assistant"]'),
    ).not.toBeNull();
    expect(screen.getByText("haha").closest('[data-cap-part="message.user"]')).not.toBeNull();
    const pending = screen.getByText("haha").closest('[data-part="bubble"]') as HTMLElement;
    expect(pending.getAttribute("data-queued")).toBeNull();
    expect(pending.closest('[data-interjection="uncovered"]')).not.toBeNull();
    const entry = pending.closest("[data-entry]") as HTMLElement;
    expect(entry.textContent).toContain(en.chat.interjectionPending);
    expect(zh.chat.interjectionPending).toBe("待处理");
    // the asked message is still uncovered
    const asked = screen.getByText("Can you understand yourself?").closest('[data-part="bubble"]');
    expect(asked?.getAttribute("data-queued")).toBeNull();
  });

  it("once its run ended it stands after the run row, still uncovered", async () => {
    api([
      userMsg(1, "Can you understand yourself?"),
      runStarted(2),
      modelCall(3, 1),
      userMsg(4, "haha"),
      reply(5, "I can."),
      ev(6, "run_finished", { consumedUpToSeq: 1 }),
    ]);
    await renderChatRoute();
    await screen.findByText("I can.");
    await vi.waitFor(() =>
      expect(order()).toEqual(["user:Can you understand yourself?", "prose", "run", "user:haha"]),
    );
    const bubble = screen.getByText("haha").closest('[data-part="bubble"]');
    expect(bubble?.getAttribute("data-queued")).toBeNull();
    expect(bubble?.closest('[data-interjection="uncovered"]')?.textContent).toContain(
      en.chat.interjectionUncovered,
    );
    expect(zh.chat.interjectionUncovered).toBe("尚未计入模型请求");
  });

  it.each(["POST", "SSE", "rejection"])(
    "reconciles identical sends by id after %s",
    async (first) => {
      let answer!: (response: Response) => void;
      let clientMessageId = "";
      api(
        [
          userMsg(1, "hi"),
          runStarted(2),
          modelCall(3, 1),
          userMsg(4, "same", { clientMessageId: "other" }),
        ],
        (call) => {
          clientMessageId = (bodyOf(call) as { clientMessageId: string }).clientMessageId;
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
      );
      await renderChatRoute();
      await screen.findByText("same");
      sendComposer("same");
      await vi.waitFor(() => expect(clientMessageId).toBeTruthy());
      expect(screen.getAllByText("same")).toHaveLength(2);
      expect(screen.getAllByText(en.chat.interjectionPending)).toHaveLength(1);
      if (first === "rejection") {
        await act(async () => answer(json(400, { code: "bad_request", message: "failed" })));
        await vi.waitFor(() => expect(document.querySelector("[data-pending]")).toBeNull());
        expect(document.querySelectorAll("[data-interjection]")).toHaveLength(1);
        return;
      }
      const event = userMsg(5, "same", { clientMessageId });
      const stream = () =>
        act(() => {
          FakeEventSource.instances[0]?.emit("event", event);
        });
      const post = () => act(async () => answer(json(202, { event })));
      if (first === "SSE") stream();
      else await post();
      await vi.waitFor(() =>
        expect(screen.getAllByText(en.chat.interjectionPending)).toHaveLength(2),
      );
      if (first === "SSE") await post();
      else stream();
      act(() => {
        FakeEventSource.instances[0]?.emit("event", modelCall(6, 4));
      });
      await screen.findByText(en.chat.interjectionIncluded);
      expect(
        screen
          .getAllByText("same")
          .map((el) => el.closest("[data-interjection]")?.getAttribute("data-interjection")),
      ).toEqual(["included", "uncovered"]);
    },
  );

  it("marks file-only messages without adding an empty bubble", async () => {
    api([
      userMsg(1, "hi"),
      runStarted(2),
      userMsg(3, "", {
        content: [
          {
            type: "file",
            name: "notes.txt",
            mediaType: "text/plain",
            source: { kind: "ref", fileId: "f1" },
          },
        ],
      }),
    ]);
    await renderChatRoute();
    const message = (await screen.findByText("notes.txt")).closest(
      '[data-cap-part="message.user"]',
    );
    expect(message?.querySelector('[data-part="bubble"]')).toBeNull();
    expect(message?.getAttribute("data-interjection")).toBe("uncovered");
    expect(message?.textContent).toContain(en.chat.interjectionPending);
    act(() => {
      FakeEventSource.instances[0]?.emit("event", modelCall(4, 3));
    });
    await screen.findByText(en.chat.interjectionIncluded);
    expect(message?.getAttribute("data-interjection")).toBe("included");
  });

  it("keeps the specific wait reason when a fork places uncovered messages", async () => {
    api([
      userMsg(1, "hi"),
      runStarted(2),
      userMsg(3, "check docs"),
      userMsg(4, "lead", {
        skill: { name: "review", arguments: "", mode: "fork", agentType: "general-purpose" },
      }),
      ev(5, "subagent_dispatched", {
        step: 0,
        callId: "skill-4",
        subagentId: "child",
        childRunId: "cr1",
        agentType: "general-purpose",
        description: "review",
        resumed: false,
        model: { provider: "model-fake", model: "fake-1" },
        invokedSeq: 4,
      }),
    ]);
    await renderChatRoute();
    const message = (await screen.findByText("check docs")).closest(
      '[data-interjection="uncovered"]',
    );
    expect(message?.textContent).toContain(en.chat.skillWaits.replace("{skill}", "/review"));
    expect(message?.textContent).not.toContain(en.chat.interjectionUncovered);
  });
});
