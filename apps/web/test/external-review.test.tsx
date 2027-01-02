import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ExternalRequestCard } from "../src/components/ExternalRequestCard";
import type { ConversationEvent } from "../src/lib/conversations";
import { buildExternalTimeline } from "../src/lib/timeline-external";
import { bodyOf, json, stubApi } from "./support/api";
import { pageElement, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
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
    expect(button("本轮允许")).toBeNull();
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
  ["capture_failed", "could not be captured", "没有收全这次操作的内容"],
  ["truncated", "cut short", "内容被截断"],
  ["too_large", "too large", "内容太长"],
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
    expect(document.body.textContent).toContain(reason === "legacy" ? "无法批准" : "不能允许");
    expect(document.body.textContent).not.toMatch(/capture_failed|too_large|truncated/);
    if (reason !== "legacy") expect(document.body.textContent).toContain("分几次做");
    view.rerender(pageElement(request, { locale: "en" }));
    expect(document.body.textContent).toContain("Cannot approve");
    expect(document.body.textContent).toContain(en);
    expect(document.body.textContent).not.toMatch(/capture_failed|too_large|truncated/);
    if (reason !== "legacy") expect(document.body.textContent).toContain("split");
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Deny",
      "Cancel",
    ]);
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
      permissionSuggestions: [
        { type: "addRules", destination: "userSettings", marker: "original" },
      ],
      appliedSessionPermissions: [{ type: "addRules", destination: "session", marker: "applied" }],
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
  expect(document.body.textContent).not.toMatch(
    /permissionSuggestions|launchCwd|\{"tool"|rawInput/,
  );
  expect(document.body.textContent).toContain("Suggested permissions");
  expect(document.body.textContent).not.toMatch(/addRules|userSettings|appliedSessionPermissions/);
  for (const word of ["Add rules", "User settings", "This session", "original", "applied"])
    expect(document.body.textContent).toContain(word);
  expect(document.body.textContent).toContain("Launch directory");
  expect(document.body.textContent).toContain("x".repeat(400));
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

const samples = [
  {
    agent: "Codex",
    tool: "execCommandApproval",
    input: { command: ["pnpm", "test", ""], cwd: "/repo" },
    value: "pnpm",
    gap: { tool: "item/fileChange/requestApproval", input: { grantRoot: "/reports" } },
    missing: "diff",
    zh: "改动内容",
    en: "the changes",
  },
  {
    agent: "Claude Code",
    tool: "Bash",
    input: { command: "echo ok", cwd: "/repo" },
    value: "echo ok",
    gap: { tool: "Bash", input: { command: "echo ok" }, launchCwd: { path: "/repo" } },
    missing: "cwd",
    zh: "执行目录",
    en: "the execution directory",
  },
  {
    agent: "Antigravity",
    tool: "execute",
    input: { kind: "execute", rawInput: { command: "make test", cwd: "/repo" } },
    value: "make test",
    gap: { tool: "execute", input: { kind: "execute", title: "Run tests" } },
    missing: "command",
    zh: "命令",
    en: "the command",
  },
  {
    agent: "GitHub Copilot CLI",
    tool: "fetch",
    input: { kind: "fetch", rawInput: { url: "https://example.test" } },
    value: "https://example.test",
    gap: { tool: "fetch", input: { kind: "fetch", title: "Read docs" } },
    missing: "target",
    zh: "操作目标",
    en: "the target",
  },
  {
    agent: "Qwen Code",
    tool: "edit",
    input: {
      kind: "edit",
      rawInput: { file_path: "/a", old_string: "old", new_string: "updated", replace_all: true },
    },
    value: "updated",
    gap: { tool: "edit", input: { kind: "edit", rawInput: { file_path: "/a" } } },
    missing: "diff",
    zh: "改动内容",
    en: "the changes",
  },
  {
    agent: "Kimi Code CLI",
    tool: "edit",
    input: {
      kind: "edit",
      content: [{ type: "diff", path: "/b", oldText: "alpha", newText: "beta" }],
    },
    value: "beta",
    gap: { tool: "edit", input: { locations: [{ path: "/b" }] } },
    missing: "diff",
    zh: "改动内容",
    en: "the changes",
  },
];

for (const locale of ["en", "zh"] as const) {
  const zh = locale === "zh";
  const once = zh ? "允许一次" : "Allow once";
  const full = zh ? "看完整内容" : "View full text";
  const turn = zh ? "本轮允许" : "Allow for this turn";
  const deny = zh ? "拒绝" : "Deny";
  const place = "MacBook Pro · pay-core";
  const localOptions = options.map((o) => ({
    ...o,
    label: { ...o.label, zh: o.id === "no" ? "拒绝" : o.label.zh },
  }));
  function local(agent: string, item: Parameters<typeof card>[0], targetKey?: string) {
    return (
      <ExternalRequestCard
        orgId="o1"
        conversationId="c1"
        item={{ ...item, options: localOptions }}
        agentName={agent}
        targetKey={targetKey}
        place={place}
      />
    );
  }

  it.each(samples)(
    `shows complete, omitted and lost evidence for $agent in ${locale}`,
    async (sample) => {
      const { agent, tool, input, value, gap, missing } = sample;
      const complete = fixture(
        JSON.stringify(
          {
            tool,
            input,
            extraField: { nestedFlag: "keep this", toolCallId: "visible here" },
            rawOptions: [{ optionId: "internal", extraFlag: "also visible" }],
            options: [
              {
                id: "internal",
                decision: "allow",
                scope: "once",
                effect: "Allow this action once (ACP optionId: private)",
              },
            ],
          },
          null,
          2,
        ),
      );
      const omitted = fixture(JSON.stringify(gap), [missing]);
      let event = complete.event;
      const calls = stubApi({ [read]: () => json(200, { events: [event] }), [post]: conflict });
      const { rerender } = renderPage(local(agent, complete.item), { locale });
      await screen.findByText(/wants|想/, { selector: "strong" });
      await waitFor(() =>
        expect(document.querySelector('[data-part="command-text"]')).toBeTruthy(),
      );
      const expand = button(full);
      if (expand) fireEvent.click(expand);
      const shown = document.body.textContent;
      for (const part of [
        agent,
        place,
        value,
        "extraField",
        "nestedFlag",
        "keep this",
        "visible here",
        "also visible",
        "internal",
        "ACP optionId: private",
        zh ? "其他信息" : "Other information",
      ])
        expect(shown).toContain(part);
      expect(shown).not.toMatch(
        /rawInput|rawOptions|file_path|new_string|replace_all|execCommandApproval/,
      );
      expect(button(once)).toBeTruthy();

      event = omitted.event;
      rerender(pageElement(local(agent, omitted.item), { locale }));
      await waitButton(once);
      expect(document.querySelector('[data-part="summary"]')?.textContent).toContain(
        sample[locale],
      );
      expect(
        document.querySelector('[data-part="summary"] [data-icon="triangle-alert"]'),
      ).toBeTruthy();
      expect(button(turn)).toBeNull();
      expect(button(zh ? "本次会话允许" : "Allow for session")).toBeNull();
      if (agent === "Codex") {
        const text = document.body.textContent ?? "";
        const sequence = [
          zh ? "Codex 想修改文件" : "Codex wants to edit files",
          "/reports",
          zh ? "Codex 没给出改动内容，所以只能允许这一次。" : "Codex did not provide the changes.",
          place,
          deny,
          once,
        ];
        let rest = text;
        for (const part of sequence) {
          expect(rest).toContain(part);
          rest = rest.slice(rest.indexOf(part) + part.length);
        }
      }

      rerender(
        pageElement(
          local(agent, {
            ...omitted.item,
            title: "Allow these file changes?",
            review: { complete: false, digest: null, reason: "too_large", missing: [], scopes: {} },
          }),
          { locale },
        ),
      );
      expect(document.body.textContent).toContain(
        zh ? "改动太长，没有收全，不能允许。拒绝后可以让它分几次改。" : "changes were too large",
      );
      expect(button(deny)).toBeTruthy();
      expect(button(once)).toBeNull();
      expect(button(turn)).toBeNull();
      fireEvent.keyDown(document, { key: "Enter", metaKey: true });
      await act(async () => {});
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    },
  );

  it(`labels the real network scope and shows the destination in ${locale}`, async () => {
    const target = { host: "api.example.test", protocol: "https" };
    const { item, event } = fixture(
      JSON.stringify({
        tool: "item/commandExecution/requestApproval",
        input: { threadId: "private", networkApprovalContext: target },
        networkApproval: {
          ...target,
          port: null,
          note: "Port is not provided by the network approval context; pending requests to the same target may be approved together.",
        },
      }),
    );
    event.payload.options = [...options.slice(2), ...options.slice(1, 2)];
    stubApi({ [read]: () => json(200, { events: [event] }) });
    renderPage(local("Codex", item, "codex"), { locale });
    fireEvent.click(await waitButton(full));
    await waitButton(turn);
    const text = document.body.textContent;
    expect(text).not.toMatch(/threadId|private|networkApproval/);
    expect(text).toContain("item/commandExecution/requestApproval");
    for (const label of [
      zh ? "主机" : "Host",
      zh ? "协议" : "Protocol",
      zh ? "未提供端口" : "Port not provided",
      zh ? "一起获准" : "approved together",
      "api.example.test",
      "https",
    ])
      expect(text).toContain(label);
    expect(document.querySelector("[data-approval-grant]")?.getAttribute("aria-label")).toBe(turn);
    expect(button(once)).toBeNull();
  });
}

it("keeps expansion through refetch and remount, with no shortcut grant on the preview", async () => {
  const text = JSON.stringify({
    tool: "Bash",
    input: { command: `echo ${"x".repeat(600)} end` },
  });
  const { item, event } = fixture(text);
  const calls = stubApi({
    [read]: () => json(200, { events: [event] }),
    [post]: conflict,
    [`GET ${base}/events`]: () => json(200, { events: [] }),
  });
  const view = renderPage(card(item));
  const expand = await waitButton("View full text");
  expect(button("Allow once")).toBeNull();
  fireEvent.keyDown(expand, { key: "Enter", metaKey: true });
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  expect(button("Allow once")).toBeNull();
  fireEvent.click(expand);
  expect(button("Allow once")).toBeTruthy();
  expect(JSON.stringify(window.sessionStorage)).not.toContain("echo");
  fireEvent(document, new Event("visibilitychange"));
  await waitButton("Allow once");
  expect(calls.filter((c) => `GET ${c.url}` === read)).toHaveLength(2);
  vi.useFakeTimers({ toFake: ["performance"] });
  view.unmount();
  renderPage(card(item));
  await waitButton("Allow once");
  expect(calls.filter((c) => `GET ${c.url}` === read)).toHaveLength(3);
  expect(document.body.textContent).toContain("x".repeat(600));
  // The previous card's settlement still blocks a carried-over key press.
  fireEvent.keyDown(document, { key: "Enter", metaKey: true });
  await act(async () => {});
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  vi.advanceTimersByTime(601);
  fireEvent.keyDown(document, { key: "Enter", metaKey: true });
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "POST").map(bodyOf)).toEqual([
      { optionId: "__proto__", digest: item.review.digest },
    ]),
  );
});

it("limits shortcuts to the focused or sole approval and ignores typing, repeats and IME", async () => {
  const { item, event } = fixture();
  const calls = stubApi({ [read]: () => json(200, { events: [event] }), [post]: conflict });
  const view = renderPage(
    <>
      <textarea />
      {card(item)}
    </>,
  );
  const grant = await waitButton("Allow once");
  const input = screen.getByRole("textbox");
  input.focus();
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  fireEvent.keyDown(input, { key: "Escape" });
  grant.focus();
  for (const props of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    fireEvent.keyDown(grant, { key: "Enter", metaKey: true, ...props });
    fireEvent.keyDown(grant, { key: "Escape", ...props });
  }
  grant.blur();
  view.rerender(
    pageElement(
      <>
        <textarea />
        {card(item)}
        {card({ ...item, requestId: "other", review: { ...item.review, complete: false } })}
      </>,
    ),
  );
  fireEvent.keyDown(document, { key: "Enter", metaKey: true });
  fireEvent.keyDown(document, { key: "Escape" });
  await act(async () => {});
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  grant.focus();
  fireEvent.keyDown(grant, { key: "Escape" });
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "POST").map(bodyOf)).toEqual([{ optionId: "no" }]),
  );
});

it.each([undefined, "/another/pay-core", "/repo/pay-core/sub"])(
  "keeps the execution directory when the project path is %s",
  async (projectPath) => {
    const { item, event } = fixture(
      JSON.stringify({
        tool: "Bash",
        input: { command: "pwd", cwd: "/repo/pay-core", grantRoot: "/repo" },
      }),
    );
    stubApi({ [read]: () => json(200, { events: [event] }) });
    renderPage(
      <ExternalRequestCard
        orgId="o1"
        conversationId="c1"
        item={item}
        place="Mac · pay-core"
        projectPath={projectPath}
      />,
      { locale: "zh" },
    );
    await waitButton("允许一次");
    const body = document.querySelector('[data-part="command-text"]');
    expect(body?.textContent).toBe("pwd执行目录/repo/pay-core授权目录/repo");
  },
);

it.each(["userSettings", "projectSettings", "localSettings", "unknown", undefined])(
  "restricts applied changes to once when destination is %s",
  async (destination) => {
    const { item, event } = fixture(
      JSON.stringify({
        tool: "Bash",
        input: { command: "pwd" },
        appliedSessionPermissions: [{ destination: "session" }, { destination }],
      }),
    );
    stubApi({ [read]: () => json(200, { events: [event] }) });
    renderPage(card(item));
    await waitButton("Allow once");
    expect(button("Allow for session")).toBeNull();
    expect(button("Allow for this turn")).toBeNull();
    expect(button("Deny")).toBeTruthy();
  },
);

it("retains the working directory when it is the only detail", async () => {
  const { item, event } = fixture(JSON.stringify({ tool: "Bash", input: { cwd: "/repo" } }));
  stubApi({ [read]: () => json(200, { events: [event] }) });
  renderPage(
    <ExternalRequestCard
      orgId="o1"
      conversationId="c1"
      item={item}
      place="Mac · project"
      projectPath="/repo"
    />,
  );
  await waitButton("Allow once");
  expect(document.querySelector('[data-part="command-text"]')?.textContent).toContain("/repo");
});

it("hides omissions only when the visible warning matches", async () => {
  const { item, event } = fixture(
    JSON.stringify({ input: { command: "pwd" }, missing: ["target"] }),
    ["cwd"],
  );
  stubApi({ [read]: () => json(200, { events: [event] }) });
  renderPage(card(item));
  await waitButton("Allow once");
  expect(document.querySelector('[data-part="command-text"]')?.textContent).toContain("target");
});

it.each([
  ["api.test", "turn", false],
  ["other.test", "turn", true],
  ["api.test", "session", true],
] as const)(
  "checks a network effect for %s and %s against the rendered target and grant",
  async (host, duration, visible) => {
    const effect = `Allow network access to host ${host} (protocol: https, port not provided) for this ${duration === "turn" ? "turn" : "entire session"} (decision: accept; pending requests to the same target may be approved together)`;
    const { item, event } = fixture(
      JSON.stringify({
        networkApproval: {
          host: "api.test",
          protocol: "https",
          port: null,
          note: "Port is not provided by the network approval context; pending requests to the same target may be approved together.",
        },
        options: [{ id: "t", decision: "allow", scope: "turn", effect }],
      }),
    );
    stubApi({ [read]: () => json(200, { events: [event] }) });
    renderPage(card(item));
    await waitFor(() => expect(document.querySelector('[data-part="command-text"]')).toBeTruthy());
    const expand = button("View full text");
    if (expand) fireEvent.click(expand);
    expect(button("Allow for this turn")).toBeTruthy();
    expect(
      document.querySelector('[data-part="command-text"]')?.textContent?.includes(effect),
    ).toBe(visible);
  },
);

it("distinguishes suggested destinations from applied session permissions", async () => {
  const { item, event } = fixture(
    JSON.stringify({
      permissionSuggestions: [{ destination: "projectSettings" }],
      appliedSessionPermissions: [{ destination: "session" }],
    }),
  );
  stubApi({ [read]: () => json(200, { events: [event] }) });
  renderPage(card(item));
  await waitButton("Allow for session");
  expect(screen.getByText("Project settings")).toBeTruthy();
});

it.each(["zh", "en"] as const)(
  "refreshes a blocked grant without closing the request (%s)",
  async (locale) => {
    const { item, event } = fixture();
    let reads = 0;
    const calls = stubApi({
      [read]: () =>
        json(200, {
          events: [
            ++reads === 1 ? event : { ...event, payload: { ...item, options: options.slice(3) } },
          ],
        }),
      [post]: () =>
        json(409, { error: { code: "conversation.allow_unavailable", message: "blocked" } }),
    });
    renderPage(card(item), { locale });
    const label = locale === "zh" ? "允许一次" : "Allow once";
    fireEvent.click(await waitButton(label));
    await waitFor(() => expect(reads).toBe(2));
    expect(document.body.textContent).toContain(
      locale === "zh" ? "审批已过期" : "This approval has expired",
    );
    expect(button(label)).toBeNull();
    expect(button("Cancel")).toBeTruthy();
    fireEvent.click(await waitButton("Deny"));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === "POST").map(bodyOf)).toEqual([
        { optionId: "__proto__", digest: item.review.digest },
        { optionId: "no" },
      ]),
    );
  },
);

it.each([true, false])(
  "keeps generic detail and opaque option IDs when review is present = %s",
  async (present) => {
    const { item } = fixture();
    const choices = [
      ...options,
      {
        id: "ordinary",
        label: { en: "Other option", zh: "其他" },
        answer: { decision: "choice" as const },
      },
    ];
    const calls = stubApi({ [post]: conflict });
    const generic = {
      ...item,
      localApproval: false,
      options: choices,
      detail: "Generic approval body",
    };
    if (!present) Reflect.deleteProperty(generic, "review");
    renderPage(card(generic));
    expect(document.body.textContent).toContain("Generic approval body");
    expect(button("Other option")).toBeTruthy();
    expect(button("Deny")).toBeTruthy();
    fireEvent.click(await waitButton("Allow for session"));
    await waitFor(() => expect(calls.map(bodyOf)).toEqual([{ optionId: "s" }]));
  },
);

it.each(["allow_declined", "allow_expired", "answer_uncertain"] as const)(
  "replaces approval after %s on replay",
  (code) => {
    const { item } = fixture();
    const logged = (seq: number, type: string, payload: unknown) =>
      ({
        seq,
        type,
        payload,
        conversationId: "c1",
        runId: null,
        createdAt: "2027-01-02T00:00:00Z",
      }) as ConversationEvent;
    const notice = logged(7, "external_notice", {
      noticeId: "id",
      code,
      requestId: item.requestId,
    });
    const entries = buildExternalTimeline(
      [
        notice,
        logged(5, "external_request", item),
        logged(6, "external_request_answered", {
          requestId: item.requestId,
          optionId: "__proto__",
          byAccountId: "a1",
        }),
        notice,
      ],
      "codex",
    );
    expect(entries.filter((e) => e.kind === "external-notice")).toHaveLength(1);
    const entry = entries.find((e) => e.kind === "external-request");
    if (entry?.kind !== "external-request") throw Error("missing request");
    const { container } = renderPage(card(entry.item));
    expect(container.querySelector('[data-decision="approved"]')).toBeNull();
    expect(container.textContent).not.toContain("Allow once");
    expect(container.textContent).toContain(
      code === "answer_uncertain" ? "Delivery unconfirmed" : "Approval expired",
    );
  },
);

it("keeps a local question's detail and sends a choice alongside negative actions", async () => {
  const calls = stubApi({ [post]: conflict });
  const { event } = fixture();
  const [entry] = buildExternalTimeline(
    [
      {
        ...event,
        payload: {
          requestId: "q1",
          title: "Scope",
          detail: "Which environment?",
          options: [
            {
              id: "test",
              label: { en: "Local test", zh: "本地测试" },
              answer: { decision: "choice" },
            },
            ...options.slice(3),
          ],
        },
        runId: null,
        createdAt: "2027-01-02T00:00:00Z",
      } as ConversationEvent,
    ],
    "codex",
  );
  if (entry?.kind !== "external-request") throw Error("missing question");
  renderPage(card(entry.item));
  expect(document.body.textContent).toContain("Which environment?");
  expect(button("Deny")).toBeTruthy();
  expect(button("Cancel")).toBeTruthy();
  fireEvent.click(await waitButton("Local test"));
  await waitFor(() => expect(calls.map(bodyOf)).toEqual([{ optionId: "test" }]));
});

it.each(["generic", "mixed"])(
  "keeps the standard explicit approval card for a %s request",
  (kind) => {
    const { review, ...item } = fixture().item;
    const choice = {
      id: "pick",
      label: { en: "Choose", zh: "选择" },
      answer: { decision: "choice" as const },
    };
    const calls = stubApi({ [post]: conflict });
    const { container } = renderPage(
      card({
        ...item,
        localApproval: kind === "mixed",
        title: "Deployment",
        detail: "Check environment",
        options: kind === "mixed" ? [choice, ...options.slice(3)] : options,
      }),
    );
    const block = screen.getByRole("group", { name: "Approval needed" });
    expect(screen.getByText("Deployment")).toBeTruthy();
    expect(block.querySelector('[data-part="summary"]')?.textContent).toBe("Check environment");
    expect(block.querySelector('[data-part="summary"] svg')).toBeNull();
    expect(
      container.querySelector(".cb-local-approval,[aria-keyshortcuts],[data-local-key]"),
    ).toBeNull();
    expect(block.textContent).not.toContain("⌘↵");
    fireEvent.keyDown(document.body, { key: "Enter", metaKey: true });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(calls).toHaveLength(0);
  },
);

it.each(["en", "zh"] as const)(
  "distinguishes confirmed fallback from expiry on the card in %s",
  (locale) => {
    const { item } = fixture();
    const { container } = renderPage(card({ ...item, delivery: "allow_declined" }), { locale });
    expect(container.querySelector('[data-decision="denied"]')?.textContent).toContain(
      locale === "zh" ? "允许已过期，已按拒绝处理" : "Approval expired and was treated as a denial",
    );
    expect(container.querySelector('[data-decision="approved"]')).toBeNull();
  },
);
