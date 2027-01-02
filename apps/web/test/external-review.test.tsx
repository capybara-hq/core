import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ExternalRequestCard } from "../src/components/ExternalRequestCard";
import { bodyOf, json, stubApi } from "./support/api";
import { pageElement, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const base = "/api/v1/orgs/o1/conversations/c1";
const read = `GET ${base}/events?after=4&limit=1`;
const post = `POST ${base}/external-requests/q1`;
const conflict = () =>
  json(409, { error: { code: "conversation.request_closed", message: "closed" } });
const options = (
  [
    ["__proto__", "allow", "Allow once"],
    ["t", "allow", "Allow once"],
    ["s", "allow-session", "Allow for session"],
    ["no", "deny", "Deny"],
    ["stop", "cancel", "Cancel"],
  ] as const
).map(([id, decision, en]) => ({ id, label: { zh: en, en }, answer: { decision } }));

function fixture(text = "agent input", missing: string[] = []) {
  const review = {
    complete: true as const,
    reason: null,
    digest: createHash("sha256").update(text).digest("hex"),
    missing,
    scopes: { ["__proto__"]: "once", t: "turn", s: "session" } as const,
  };
  const item = {
    seq: 5,
    requestId: "q1",
    title: "Review",
    review,
    options,
    answered: null,
    closed: null,
  };
  const event = {
    conversationId: "c1",
    seq: 5,
    type: "external_request",
    payload: { ...item, review: { ...review, scopes: { ...review.scopes }, text } },
  };
  return { item, event };
}
const card = (item: Parameters<typeof ExternalRequestCard>[0]["item"]) => (
  <ExternalRequestCard orgId="o1" conversationId="c1" item={item} />
);
const button = (name: string) => screen.queryByRole("button", { name });
const waitButton = (name: string) => screen.findByRole("button", { name });

it("verifies one exact event before offering a turn grant and sends only its digest and ID", async () => {
  const { item, event } = fixture("raw\u202e\u200b");
  const calls = stubApi({ [read]: () => json(200, { events: [event] }), [post]: conflict });
  renderPage(card(item));
  expect(button("Allow once")).toBeNull();
  const grant = await waitButton("Allow for this turn");
  expect(screen.getByText(/raw⟦U\+202E⟧⟦U\+200B⟧/)).toBeTruthy();
  fireEvent.click(grant);
  await waitFor(() =>
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      optionId: "t",
      digest: item.review.digest,
    }),
  );
});

it.each([
  "seq",
  "conversation",
  "request",
  "digest",
  "text",
  "incomplete",
  "missing",
  "scope",
  "closed",
  "empty",
  "reason",
  "extra",
])("rejects a mismatched %s while allowing cancellation", async (kind) => {
  const { item, event } = fixture();
  const { review } = event.payload;
  if (kind === "seq") event.seq++;
  if (kind === "conversation") event.conversationId = "other";
  if (kind === "request") event.payload.requestId = "other";
  if (kind === "digest") {
    review.text = "internally consistent but different";
    review.digest = createHash("sha256").update(review.text).digest("hex");
  }
  if (kind === "text") review.text += "changed";
  if (kind === "incomplete") Object.assign(review, { complete: false });
  if (kind === "missing") review.missing = ["cwd"];
  if (kind === "scope") Object.assign(review.scopes, { t: "once" });
  if (kind === "empty") {
    review.text = "\u200b ";
    item.review.digest = review.digest = createHash("sha256").update(review.text).digest("hex");
  }
  if (kind === "reason") Object.assign(review, { reason: "too_large" });
  if (kind === "closed") event.type = "external_request_closed";
  const calls = stubApi({
    [read]: () => json(200, { events: kind === "extra" ? [event, event] : [event] }),
    [post]: conflict,
  });
  renderPage(card(item));
  await waitButton("Retry");
  expect(button("Allow once")).toBeNull();
  expect(button("Allow for this turn")).toBeNull();
  expect(document.body.textContent).not.toContain("agent input");
  fireEvent.click(await waitButton("Cancel"));
  await waitFor(() =>
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ optionId: "stop" }),
  );
});

it.each([true, false])(
  "names omissions and never widens grants when once is available = %s",
  async (once) => {
    const { item, event } = fixture("tool input", ["cwd", "adapter_setting"]);
    if (!once) event.payload.options = options.slice(1);
    const calls = stubApi({ [read]: () => json(200, { events: [event] }), [post]: conflict });
    renderPage(card(item), { locale: "zh" });
    await screen.findByText("tool input");
    expect(document.body.textContent).toContain("执行目录");
    expect(document.body.textContent).toContain("adapter_setting");
    expect(button("本轮内允许")).toBeNull();
    expect(button("本次会话允许")).toBeNull();
    expect(button("Deny")).toBeTruthy();
    if (!once) expect(button("允许一次")).toBeNull();
    else {
      fireEvent.click(await waitButton("允许一次"));
      await waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
          optionId: "__proto__",
          digest: item.review.digest,
        }),
      );
    }
  },
);

it.each([
  ["legacy", "older", "旧版组件"],
  ["capture_failed", "could not be captured", "未能收全审批内容"],
  ["truncated", "cut short", "审批内容被截断"],
  ["too_large", "too large", "审批内容过大"],
] as const)(
  "explains %s in both languages and keeps denial available without exposing internal codes",
  async (reason, en, zh) => {
    const { review, ...item } = fixture().item;
    const calls = stubApi({ [post]: conflict });
    const request = card(
      reason === "legacy"
        ? item
        : { ...item, review: { complete: false, reason, missing: [], digest: null, scopes: {} } },
    );
    const view = renderPage(request, { locale: "zh" });
    expect(document.body.textContent).toContain(zh);
    expect(document.body.textContent).toContain("无法批准");
    expect(document.body.textContent).not.toMatch(/capture_failed|too_large|truncated/);
    if (reason !== "legacy") expect(document.body.textContent).toContain("拆分操作");
    view.rerender(pageElement(request, { locale: "en" }));
    expect(document.body.textContent).toContain("Cannot approve");
    expect(document.body.textContent).toContain(en);
    expect(document.body.textContent).not.toMatch(/capture_failed|too_large|truncated/);
    if (reason !== "legacy") expect(document.body.textContent).toContain("split");
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Deny", "Cancel"]);
    fireEvent.click(await waitButton("Deny"));
    await waitFor(() => expect(calls.map(bodyOf)).toEqual([{ optionId: "no" }]));
  },
);

it("rechecks the exact text on foreground restore", async () => {
  const { item, event } = fixture();
  const calls = stubApi({
    [read]: () => json(200, { events: [event] }),
    [`GET ${base}/events`]: () => json(200, { events: [] }),
  });
  renderPage(card(item));
  await waitButton("Allow once");
  event.payload.review.text = "replaced";
  fireEvent(document, new Event("visibilitychange"));
  await waitButton("Retry");
  expect(calls.filter((c) => `GET ${c.url}` === read)).toHaveLength(2);
  expect(button("Allow once")).toBeNull();
  expect(button("Deny")).toHaveProperty("disabled", false);
});

it("resets expansion on replacement and ignores a stale expansion gesture", async () => {
  const first = fixture("a".repeat(301)),
    second = fixture("b".repeat(301));
  let event = first.event;
  const client = testQueryClient();
  const calls = stubApi({ [read]: () => json(200, { events: [event] }), [post]: conflict });
  const { rerender } = renderPage(card(first.item), { client });
  const expand = await waitButton("View full text");
  vi.useFakeTimers({ toFake: ["performance"] });
  fireEvent.click(expand);
  vi.advanceTimersByTime(100);
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  await act(async () => {});
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  event = second.event;
  rerender(pageElement(card(second.item), { client }));
  await waitButton("View full text");
  expect(button("Allow once")).toBeNull();
});

it("opens long evidence even when only broader options existed and all grants were removed", async () => {
  const text = JSON.stringify(
    {
      tool: "shell",
      input: { cmd: "x".repeat(400) },
      permissionSuggestions: [true],
      launchCwd: { path: "/start", note: "launch only" },
      missing: ["cwd"],
      options: [{ id: "t", effect: "for this turn" }],
    },
    null,
    2,
  );
  const { item, event } = fixture(text, ["cwd"]);
  item.options = options.slice(1);
  event.payload.options = options.slice(3);
  const calls = stubApi({ [read]: () => json(200, { events: [event] }) });
  renderPage(card(item));
  fireEvent.click(await waitButton("View full text"));
  expect(
    Array.from(document.querySelectorAll('[data-part="review-field"] code'), (e) => e.textContent),
  ).toEqual(["tool", "input", "permissionSuggestions", "launchCwd", "missing", "options"]);
  expect(document.body.textContent).toContain("launch only");
  expect(document.body.textContent).toContain("for this turn");
  expect(button("Allow once")).toBeNull();
  expect(button("Allow for this turn")).toBeNull();
  expect(button("Deny")).toBeTruthy();
  expect(calls).toHaveLength(1);
});

it("keeps permission denial reachable in read-only history without opening the text", async () => {
  const { item } = fixture();
  const calls = stubApi({ [post]: conflict });
  renderPage(card({ ...item, readOnly: true }));
  fireEvent.click(await waitButton("Deny"));
  await waitFor(() => expect(calls.map(bodyOf)).toEqual([{ optionId: "no" }]));
});

it("ignores a grant whose decision changed under the same opaque ID", async () => {
  const { item, event } = fixture();
  event.payload.options = options.map((o) =>
    o.id === "t" ? { ...o, answer: { decision: "allow-session" as const } } : o,
  );
  stubApi({ [read]: () => json(200, { events: [event] }) });
  renderPage(card(item));
  await waitButton("Allow once");
  expect(button("Allow for this turn")).toBeNull();
});

it("pauses a replacement grant even when only the digest changes", async () => {
  const first = fixture("old"),
    second = fixture("new");
  let event = first.event;
  const client = testQueryClient();
  const calls = stubApi({ [read]: () => json(200, { events: [event] }), [post]: conflict });
  const { rerender } = renderPage(card(first.item), { client });
  await waitButton("Allow once");
  vi.useFakeTimers({ toFake: ["performance"] });
  event = second.event;
  rerender(pageElement(card(second.item), { client }));
  await screen.findByText("new");
  vi.advanceTimersByTime(100);
  fireEvent.click(await waitButton("Allow once"));
  await act(async () => {});
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  vi.advanceTimersByTime(501);
  fireEvent.click(await waitButton("Allow once"));
  await waitFor(() =>
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      optionId: "__proto__",
      digest: second.item.review.digest,
    }),
  );
});

it("releases private text on settlement and never adds it to history", async () => {
  const { item, event } = fixture("private-text-only");
  const client = testQueryClient();
  stubApi({ [read]: () => json(200, { events: [event] }) });
  const { rerender } = renderPage(card(item), { client });
  await screen.findByText("private-text-only");
  const cached = () =>
    client
      .getQueryCache()
      .getAll()
      .filter((q) => JSON.stringify(q.state.data)?.includes("private-text-only"));
  expect(cached().map((q) => q.queryKey)).toEqual([
    expect.arrayContaining(["externalReview", 5, "q1", item.review.digest]),
  ]);
  rerender(pageElement(card({ ...item, closed: "expired" }), { client }));
  await waitFor(() => expect(cached()).toHaveLength(0));
  expect(screen.queryByText("private-text-only")).toBeNull();
});
