import { Reply, UserBubble, workspaceTimeFormatter } from "@capybara-hq/design";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useContext, useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ChatView from "../src/app/(app)/chat/[conversationId]/view";
import NewChatView from "../src/app/(app)/view";
import { Thread } from "../src/components/conversation/Thread";
import { RunningContext } from "../src/components/direct/DirectFrame";
import { firstDraftKey } from "../src/components/direct/use-direct-draft";
import { clearDirectDrafts, directDraftKey, readDirectDraft } from "../src/lib/direct-draft";
import { groupProcess } from "../src/lib/process";
import { keys } from "../src/lib/query/keys";
import { broadcastSession } from "../src/lib/session-sync";
import { buildTimeline, type TimelineEntry } from "../src/lib/timeline";
import { DEFAULT_LIMITS } from "../src/lib/uploads";
import { bodyOf, type Call, json, stubApi } from "./support/api";
import {
  CONV,
  ev,
  FakeEventSource,
  MODELS,
  permissionsView,
  runStarted,
  snapshotDefaults,
  userMsg,
} from "./support/conversation";
import { resetNavigation, router } from "./support/navigation";
import { ME, renderPage } from "./support/render";
import { locationHistory, NOT_READY, renderFrame, shellOf } from "./support/shell";

vi.mock("@capybara-hq/design", async (importOriginal) => {
  const real = await importOriginal<typeof import("@capybara-hq/design")>();
  return { ...real, UserBubble: vi.fn(real.UserBubble), Reply: vi.fn(real.Reply) };
});
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const base = "/api/v1/orgs/o1";
const model = { provider: "model-fake", model: "fake-1" };
const accepted = () =>
  json(201, {
    ...CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none" }),
    event: userMsg(1, "hello"),
    events: [userMsg(1, "hello")],
  });
const ready = { enabled: true, available: true, model, repair: null, reason: null, connectors: [] };
function api(
  post: (c: Call) => Response | Promise<Response> = accepted,
  extra: Parameters<typeof stubApi>[0] = {},
) {
  return stubApi({
    [`GET ${base}/files/limits`]: () => json(200, { ...DEFAULT_LIMITS, available: false }),
    [`GET ${base}/files`]: () => json(200, { files: [], next: null }),
    [`GET ${base}/agents`]: () => json(200, { agents: [] }),
    [`GET ${base}/devices`]: () => json(200, { items: [], providers: [] }),
    [`GET ${base}/direct-chat`]: () => json(200, ready),
    [`GET ${base}/models`]: () => json(200, MODELS),
    [`GET ${base}/conversation-permission-preview`]: () =>
      json(200, { devicePolicy: "none", allowedProfiles: ["request-approval", "approve-for-me"] }),
    [`GET ${base}/conversations/groups`]: () =>
      json(200, { groups: [], next: null, archivedCount: 0, recentAgentIds: [] }),
    [`GET ${base}/conversations`]: () => json(200, { conversations: [], next: null, total: 0 }),
    [`POST ${base}/conversations/first-message`]: post,
    ...extra,
  });
}
it("preserves running membership across shell refreshes and updates it when a run ends", async () => {
  let active = true;
  api(accepted, {
    [`GET ${base}/conversations/groups`]: ({ url }) => {
      const page = locationHistory();
      const row = page.groups[0]?.conversations[0];
      if (active && row) row.activity = "running";
      return json(200, url.includes("entry=target") ? page : { ...page, groups: [] });
    },
  });
  const observed: ReadonlySet<string>[] = [];
  function Probe() {
    const running = useContext(RunningContext);
    useEffect(() => {
      observed.push(running);
    });
    return null;
  }
  const shell = () => shellOf(ME, { readiness: { ...NOT_READY, directChat: "enabled" } });
  const frame = renderFrame(shell(), <Probe />);
  await waitFor(() => expect(observed.at(-1)?.has("c1")).toBe(true));
  const running = observed.at(-1);
  frame.update(shell(), <Probe />);
  expect(observed.at(-1)).toBe(running);
  active = false;
  await act(async () => {
    await frame.client.invalidateQueries();
  });
  await waitFor(() => expect(observed.at(-1)?.size).toBe(0));
});

function home(me = ME) {
  return renderFrame(
    shellOf(me, { readiness: { ...NOT_READY, directChat: "enabled" } }),
    <NewChatView preferredAgent={null} draft={null} locationRef={null} fileIds={[]} />,
    { locale: "en" },
  );
}
beforeEach(() => {
  window.history.replaceState(null, "", "/");
  resetNavigation("/");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  clearDirectDrafts();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});
const posts = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.url.endsWith("/first-message"));
const input = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const send = () => screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
async function type(text: string) {
  await screen.findByText("Fake 1");
  fireEvent.change(input(), { target: { value: text } });
  await waitFor(() => expect(send().disabled).toBe(false));
}

it("opens without provisioning and transfers typing during one first send", async () => {
  let accept: (r: Response) => void = () => {};
  const request = new Promise<Response>((resolve) => {
    accept = resolve;
  });
  const calls = api(() => request);
  home();
  await type("hello");
  expect(posts(calls)).toHaveLength(0);
  fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
  expect(posts(calls)).toHaveLength(0);
  fireEvent.click(send());
  fireEvent.click(send());
  fireEvent.change(input(), { target: { value: "keep typing" } });
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(bodyOf(posts(calls)[0])).toMatchObject({
    direct: true,
    devicePolicy: "none",
    message: { text: "hello", model },
    permission: { profile: "request-approval" },
  });
  accept(accepted());
  await waitFor(() => expect(router.push).toHaveBeenCalledWith("/chat/c1"));
  expect(readDirectDraft(directDraftKey(ME.account.id, "o1", "c1"))).toEqual(["keep typing"]);
});
it("replays only the frozen first message on explicit retry after reload", async () => {
  let offline = true;
  const calls = api(() => {
    if (offline) throw new TypeError("offline");
    return accepted();
  });
  const { unmount } = home();
  await type("hello");
  fireEvent.click(send());
  await screen.findByText(/Delivery unconfirmed/);
  fireEvent.change(input(), { target: { value: "another" } });
  unmount();
  offline = false;
  home();
  await screen.findByText(/Delivery unconfirmed/);
  expect(input().value).toBe("another");
  expect(posts(calls)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(router.push).toHaveBeenCalledWith("/chat/c1"));
  expect(posts(calls)).toHaveLength(2);
  expect(posts(calls)[1]?.body).toEqual(posts(calls)[0]?.body);
});

function thread(extra: Parameters<typeof stubApi>[0] = {}) {
  resetNavigation("/chat/c1");
  const path = `${base}/conversations/c1`;
  const events = [
    userMsg(1, "original"),
    runStarted(2),
    ev(3, "assistant_message", {
      step: 0,
      content: [{ type: "text", text: "answer" }],
      stopReason: "end_turn",
    }),
    ev(4, "run_finished", { consumedUpToSeq: 1 }),
  ];
  const calls = api(accepted, {
    ...snapshotDefaults(),
    [`GET ${path}`]: () =>
      json(200, CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none", lastSeq: 4 })),
    [`GET ${path}/events`]: () => json(200, { events, turnsBefore: 0, people: {} }),
    [`GET ${path}/permissions`]: () =>
      json(200, permissionsView({ allowedProfiles: ["request-approval", "approve-for-me"] })),
    ...extra,
  });
  const view = renderFrame(
    shellOf(ME, { readiness: { ...NOT_READY, directChat: "enabled" } }),
    <ChatView conversationId="c1" />,
    { locale: "en" },
  );
  return { calls, ...view };
}
it("shows the conversation log and sends the selected model on the next turn", async () => {
  const path = `${base}/conversations/c1/messages`;
  const { calls } = thread({
    [`POST ${path}`]: () => json(201, { event: userMsg(5, "follow-up") }),
  });
  await screen.findByText("answer");
  await type("follow-up");
  const user = userEvent.setup();
  await user.click(screen.getByText("Fake 1"));
  await user.click(await screen.findByText("Fake 2"));
  fireEvent.click(send());
  await waitFor(() => expect(calls.some((c) => c.url.endsWith("/messages"))).toBe(true));
  expect(bodyOf(calls.find((c) => c.url.endsWith("/messages")) as Call)).toMatchObject({
    text: "follow-up",
    model: { ...model, model: "fake-2" },
  });
});

it("keeps new drafts separate across accounts and organizations", async () => {
  api();
  const first = home();
  await type("private");
  first.unmount();
  const org = home({
    ...ME,
    currentOrgId: "other",
    memberships: [{ orgId: "other", slug: "other", name: "Second", role: "member" }],
  });
  expect(input().value).toBe("");
  org.unmount();
  const same = home();
  expect(input().value).toBe("private");
  same.unmount();
  const other = home({ ...ME, account: { ...ME.account, id: "someoneElse" } });
  expect(input().value).toBe("");
  other.unmount();
  home();
  expect(input().value).toBe("");
});

it("uses server totals even with no rows loaded and hides Bot creation from guests", async () => {
  api(accepted, {
    [`GET ${base}/conversations`]: (c) =>
      json(200, { conversations: [], next: null, total: c.url.includes("entry=direct") ? 71 : 5 }),
  });
  home({
    ...ME,
    account: { ...ME.account, isSuperAdmin: false },
    memberships: ME.memberships.map((m) => ({ ...m, role: "guest" })),
  });
  await screen.findByText("76");
  expect(screen.queryByText("New Bot")).toBeNull();
});

it.each(["/capabilities/models", "/admin/capabilities/models"])(
  "sends administrators to the indicated repair page %s",
  async (repair) => {
    const calls = api(accepted, {
      [`GET ${base}/direct-chat`]: () =>
        json(200, { ...ready, available: false, model: null, reason: "no_model", repair }),
    });
    home();
    const fix = await screen.findByText("Add model");
    fireEvent.change(input(), { target: { value: "not yet" } });
    expect(send().disabled).toBe(true);
    fireEvent.click(fix);
    expect(router.push).toHaveBeenCalledWith(repair);
    expect(posts(calls)).toHaveLength(0);
  },
);
it("shows member guidance without hiding the log or enabling replies", async () => {
  thread({
    [`GET ${base}/direct-chat`]: () =>
      json(200, {
        ...ready,
        available: false,
        model: null,
        reason: "no_model",
        repair: "contact_org_admin",
      }),
  });
  await screen.findByText(/Contact an organization admin/);
  await screen.findByText("answer");
  fireEvent.change(input(), { target: { value: "not yet" } });
  expect(send().disabled).toBe(true);
  expect(screen.queryByText("Add model")).toBeNull();
});
it("copies only the user's utterance, leaves other drafts alone and requires a fresh choice", async () => {
  api();
  const other = home();
  await type("keep me");
  other.unmount();
  const { calls, unmount } = thread();
  fireEvent.click(await screen.findByText("Start a new chat with a computer"));
  const href = router.push.mock.calls.at(-1)?.[0];
  expect(href).toMatch(/^\/\?new=.+&computer=1$/);
  expect(href).not.toContain("original");
  expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  unmount();
  resetNavigation("/");
  window.history.replaceState(null, "", href);
  api();
  const next = home();
  await screen.findByText("Choose a computer");
  expect(input().value).toBe("original");
  expect(send().disabled).toBe(true);
  next.unmount();
  window.history.replaceState(null, "", "/");
  home();
  expect(input().value).toBe("keep me");
});

it("switches mode, model and effort before the first turn without a dialog", async () => {
  const calls = api();
  home();
  await type("hello");
  const user = userEvent.setup();
  await user.click(screen.getByText("Ask me"));
  await user.click(await screen.findByText("Approve for me"));
  await user.click(screen.getByText("Fake 1"));
  await user.click(await screen.findByText("Fake 2"));
  await user.click(await screen.findByText("Fake 2"));
  await user.click(await screen.findByText("High"));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(send());
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(bodyOf(posts(calls)[0])).toMatchObject({
    permission: { profile: "approve-for-me" },
    message: { model: { ...model, model: "fake-2" }, effort: "high" },
  });
});

it("only offers attachments with storage and sends a picked library file by ID", async () => {
  const calls = api(accepted, {
    [`GET ${base}/files/limits`]: () => json(200, DEFAULT_LIMITS),
    [`GET ${base}/files`]: () =>
      json(200, {
        files: [{ id: "f1", name: "summary.txt", contentType: "text/plain", size: 13 }],
        next: null,
      }),
  });
  home();
  await type("discuss");
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Add" }));
  await user.click(await screen.findByText("summary.txt"));
  fireEvent.click(send());
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(bodyOf(posts(calls)[0])).toMatchObject({ message: { text: "discuss", files: ["f1"] } });
});

function refusalHistory(scenario: string) {
  const refusal = { reason: "device_policy_none", action: "start_new_chat_with_device" };
  const calls = ["Bash"];
  if (["two refusals", "other tool", "other error"].includes(scenario)) calls.push("Read");
  const events = [
    userMsg(1, "my request", scenario === "other author" ? { authorAccountId: "a2" } : {}),
    runStarted(2),
    ev(3, "model_call", { step: 1, ...model, request: { absorbedUpToSeq: 1, tools: [] } }),
    ev(4, "assistant_message", {
      step: 1,
      stopReason: "tool_use",
      content: [
        ...(scenario === "thinking" ? [{ type: "thinking", text: "check access" }] : []),
        ...calls.map((name, i) => ({ type: "tool_call", id: String(i), name, input: {} })),
      ],
    }),
    ...calls.map((toolKey, i) =>
      ev(5 + i, "tool_result", {
        step: 1,
        callId: String(i),
        toolKey,
        content: "This conversation does not use a computer.",
        isError: !(i && scenario === "other tool"),
        ...(scenario !== "plain text" &&
          (i === 0 || scenario === "two refusals") && { deviceRefusal: refusal }),
      }),
    ),
  ];
  if (scenario !== "no answer")
    events.push(
      ev(events.length + 1, "assistant_message", {
        step: 2,
        stopReason: scenario === "truncated" ? "max_tokens" : "end_turn",
        content: [{ type: "text", text: "Need the repository" }],
      }),
    );
  const next = events.length + 1;
  if (scenario === "stopped")
    events.push(ev(next, "run_aborted", { byAccountId: "a1", reason: "user" }));
  else if (scenario === "failed")
    events.push(ev(next, "run_failed", { error: { code: "model.timeout", message: "Timeout" } }));
  else if (scenario !== "running")
    events.push(ev(next, "run_finished", { reason: "completed", consumedUpToSeq: 1 }));
  return history(...events);
}

it.each(["single refusal", "two refusals"])(
  "replaces only a completed refusal block with the answer handoff: %s",
  async (scenario) => {
    const { container } = thread(refusalHistory(scenario));
    await screen.findByText("Need the repository");
    const actions = container.querySelectorAll("[data-part=handoff]");
    expect(actions).toHaveLength(1);
    expect(actions[0]?.previousElementSibling?.textContent).toBe("Need the repository");
    expect(actions[0]?.nextElementSibling?.getAttribute("data-part")).toBe("reply-actions");
    expect(container.querySelector("[data-entry=process]")).toBeNull();
  },
);

it.each([
  "other tool",
  "thinking",
  "other error",
  "no answer",
  "truncated",
  "stopped",
  "failed",
  "running",
  "other author",
  "plain text",
  "details",
])("keeps the process visible for %s", async (scenario) => {
  if (scenario === "details") window.history.replaceState(null, "", "/chat/c1?classic=1");
  const { container } = thread(refusalHistory(scenario));
  await screen.findByText(scenario === "no answer" ? "my request" : "Need the repository");
  expect(container.querySelector("[data-part=process-head]")).toBeTruthy();
  if (scenario === "details") {
    expect(container.querySelector("[data-part=handoff]")).toBeNull();
    fireEvent.click(container.querySelector("[data-part=process-head] button") as HTMLElement);
    expect(container.querySelector("[data-part=process-rail]")?.textContent).toContain("Bash");
  }
});

it("hands off the message consumed by the tool step, never a later interjection", async () => {
  const path = `${base}/conversations/c1/events`;
  const { container } = thread({
    [`GET ${path}`]: () =>
      json(200, {
        events: [
          userMsg(1, "before"),
          runStarted(2),
          ev(3, "model_call", {
            step: 1,
            provider: "model-fake",
            model: "fake-1",
            request: { absorbedUpToSeq: 1, tools: [] },
          }),
          userMsg(4, "later"),
          ev(5, "tool_result", {
            step: 1,
            callId: "call",
            toolKey: "Bash",
            content: "needs a computer",
            isError: true,
            deviceRefusal: { reason: "device_policy_none", action: "start_new_chat_with_device" },
          }),
          ev(6, "run_finished", { reason: "stop", consumedUpToSeq: 1 }),
        ],
        turnsBefore: 0,
        people: {},
      }),
  });
  await screen.findByText("before");
  const action = container.querySelector('[data-part="handoff"][data-variant="outline"]');
  expect(action?.previousElementSibling?.textContent).toBe("before");
});
it.each([
  "?agent=a1",
  "?deviceId=d1",
  "?files=f1",
  "?draft=test",
  "?locationKey=key&conversationId=c1",
  "?classic=1",
])("preserves an explicit old home link on reload: %s", (search) => {
  window.history.replaceState(null, "", `/${search}`);
  const calls = api();
  const view = renderFrame(
    shellOf(ME, { readiness: { ...NOT_READY, directChat: "enabled" } }),
    <p>Legacy entry</p>,
    { locale: "en" },
  );
  expect(view.container.querySelector(".cb-ws")).toBeNull();
  expect(screen.getByText("Legacy entry")).toBeTruthy();
  expect(posts(calls)).toEqual([]);
});

function history(...events: ReturnType<typeof ev>[]) {
  return {
    [`GET ${base}/conversations/c1/events`]: () =>
      json(200, { events, turnsBefore: 0, people: {} }),
  };
}

it("renders structured replies with the same semantic and safe Markdown as a conversation", async () => {
  const text = [
    "## Findings",
    "- one",
    "- two",
    "",
    "| left | right |",
    "| --- | --- |",
    "| 42 | ok |",
    "",
    "~~~ts",
    "const answer = 42;",
    "~~~",
    "",
    "> quoted",
    "",
    "Inline $x^2$",
    "",
    "$$",
    "\\frac{1}{2}",
    "$$",
    "",
    "[docs](https://example.org) [bad](javascript:alert)",
  ].join("\n");
  const { container } = thread(
    history(
      userMsg(1, "request"),
      runStarted(2),
      ev(3, "assistant_message", {
        step: 1,
        content: [
          { type: "thinking", text: "thought" },
          { type: "text", text },
        ],
        stopReason: "end_turn",
      }),
      ev(4, "run_finished", { consumedUpToSeq: 1, reason: "end_turn" }),
    ),
  );
  await screen.findByRole("heading", { name: "Findings" });
  expect(screen.getByRole("log").getAttribute("aria-live")).toBe("polite");
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByRole("table").textContent).toContain("42");
  expect(container.querySelector("pre code")?.textContent).toContain("answer");
  expect(container.querySelector("blockquote")?.textContent).toContain("quoted");
  await waitFor(() => expect(container.querySelector("math msup")).toBeTruthy());
  expect(container.querySelector("math mfrac")).toBeTruthy();
  expect(screen.getByRole("link", { name: "docs" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
  expect(container.querySelector('[data-entry="process"]')).toBeTruthy();
  expect(container.querySelector('[data-run-status="ok"]')).toBeNull();
  expect(container.querySelector('[data-part="reply-copy"]')).toBeTruthy();
  expect(container.querySelector('[data-part="reply-time"]')?.textContent).toBeTruthy();
});

it("retries the failed run from its inline error without visiting the classic page", async () => {
  const { calls, container } = thread({
    ...history(
      userMsg(1, "hello"),
      runStarted(2),
      ev(3, "run_failed", { error: { code: "model.timeout", message: "upstream timeout" } }),
    ),
    [`POST ${base}/conversations/c1/messages`]: () => json(201, { event: userMsg(4, "hello") }),
  });
  await waitFor(() =>
    expect(container.querySelector('[data-run-status="failed"]')?.textContent).toMatch(/time/i),
  );
  fireEvent.click(await screen.findByRole("button", { name: /retry/i }));
  await waitFor(() => expect(calls.some((c) => c.url.endsWith("/messages"))).toBe(true));
  expect(bodyOf(calls.find((c) => c.url.endsWith("/messages")) as Call)).toMatchObject({
    retryOf: 1,
    text: "hello",
  });
  expect(router.push).not.toHaveBeenCalled();
});

it("keeps every timeline kind in the shared thread or its expandable groups", () => {
  api();
  const expiresAt = "2031-03-20T04:12:00Z";
  const sample = {
    user: { kind: "user", key: "user", seq: 1, text: "Request", files: [], attachments: [] },
    thinking: {
      kind: "thinking",
      key: "thinking",
      text: "Considering",
      seconds: 2,
      live: false,
      model: null,
    },
    tools: {
      kind: "tools",
      key: "tools",
      rows: [
        {
          row: { id: "t", kind: "command", name: "Bash", status: "done" },
          toolKey: "Bash",
          callId: "t",
          input: { command: "pwd" },
          outputId: null,
        },
      ],
    },
    "network-facts": {
      kind: "network-facts",
      key: "network",
      callId: "t",
      hosts: [{ host: "example.org", layer: "org" }],
    },
    divider: {
      kind: "divider",
      key: "compaction",
      divider: "compacted",
      summary: "Summary",
      savedTokens: 42,
    },
    prose: { kind: "prose", key: "answer", text: "Answer", streaming: false, narration: false },
    files: {
      kind: "files",
      key: "files",
      images: [],
      others: [
        {
          id: "f",
          name: "answer.txt",
          contentType: "text/plain",
          size: 4,
          callId: "t",
          sourcePath: "answer.txt",
        },
      ],
    },
    subagents: {
      kind: "subagents",
      key: "children",
      rows: [
        {
          input: {},
          callId: "s",
          row: {
            id: "child",
            agentType: "review",
            description: "Review",
            status: "waiting",
            toolCalls: 1,
          },
        },
      ],
    },
    "subagent-wait": {
      kind: "subagent-wait",
      key: "waiting",
      subagent: { id: "child", name: "Reviewer" },
      wait: "approval",
      toolKey: "Bash",
      ended: true,
    },
    task: { kind: "task", key: "task", text: "Child task", seq: 11 },
    delivery: {
      kind: "delivery",
      key: "report",
      subagentId: "child",
      name: "Reviewer",
      delivery: "report",
      text: "Review complete",
    },
    "skill-report": { kind: "skill-report", key: "skill", text: "Skill result" },
    background: {
      kind: "background",
      key: "background",
      taskId: "job",
      description: "Tests",
      status: "completed",
      exitCode: 0,
    },
    approval: {
      kind: "approval",
      key: "approval",
      item: {
        approvalId: "a",
        callId: "a",
        toolKey: "Bash",
        input: {},
        expiresAt,
        decided: null,
        decidedAt: null,
      },
    },
    question: {
      kind: "question",
      key: "question",
      item: {
        questionId: "q",
        callId: "q",
        expiresAt,
        form: { title: "Question", fields: [] },
        answered: null,
      },
    },
    connect: {
      kind: "connect",
      key: "connect",
      item: { requestId: "c", callId: "c", connectorId: "service", connectorName: "Service" },
    },
    // Only local agent sessions receive these from the external protocol.
    "external-request": {
      kind: "external-request",
      key: "request",
      item: { requestId: "r", title: "External", options: [], answered: null, closed: null },
    },
    "external-notice": { kind: "external-notice", key: "version", code: "version_unknown" },
    card: {
      kind: "card",
      key: "card",
      callId: "t",
      plugin: "demo",
      view: "details",
      placement: "output",
    },
    "device-code": {
      kind: "device-code",
      key: "login",
      callId: "l",
      url: "https://example.org",
      code: "ABCD",
    },
    handoff: {
      kind: "handoff",
      key: "link",
      callId: "h",
      title: "Open",
      target: { type: "link", url: "https://example.org" },
    },
    reveal: { kind: "reveal", key: "invite", callId: "i", runId: "r", reveal: "invitation_link" },
    run: {
      kind: "run",
      key: "end",
      runId: "r",
      at: expiresAt,
      durationMs: 4000,
      model: null,
      tokens: null,
      status: "stopped",
      byAccountId: null,
    },
  } satisfies { [K in TimelineEntry["kind"]]: Extract<TimelineEntry, { kind: K }> };
  const entries = groupProcess(Object.values(sample));
  const keys = entries.flatMap((e) => {
    if (e.kind === "process") return e.steps.map((s) => s.key);
    if (e.kind === "pending") return e.items.map((s) => s.key);
    return [e.key];
  });
  expect(keys).toEqual(Object.values(sample).map((e) => e.key));
  const { container } = renderPage(
    <Thread
      orgId="o1"
      conversationId="c1"
      entries={entries}
      info={new Map()}
      reasoningOf={() => true}
      renderCard={() => "Plugin output"}
    />,
  );
  expect(
    Array.from(container.querySelectorAll("[data-entry]"), (node) =>
      node.getAttribute("data-entry"),
    ),
  ).toEqual(entries.map((e) => e.kind));
  fireEvent.click(screen.getByText("Show"));
  fireEvent.click(screen.getByText("Report"));
  for (const label of [
    "Child task",
    "Review complete",
    "Skill result",
    "Plugin output",
    "answer.txt",
  ])
    expect(container.textContent).toContain(label);
});

it("keeps the original first message visible during delivery", async () => {
  let finish = (r: Response) => {
    void r;
  };
  api(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const view = home();
  await type("sending now");
  fireEvent.click(send());
  await waitFor(() =>
    expect(view.container.querySelector('[data-part="bubble"]')?.textContent).toContain(
      "sending now",
    ),
  );
  finish(accepted());
  await waitFor(() => expect(router.push).toHaveBeenCalled());
});

it("keeps the same follow-up bubble through its receipt and preserves new text", async () => {
  let finish = (r: Response) => {
    void r;
  };
  const path = `${base}/conversations/c1/messages`;
  const { calls } = thread({
    [`POST ${path}`]: () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  });
  await type("follow up");
  fireEvent.click(send());
  fireEvent.change(input(), { target: { value: "next sentence" } });
  const bubble = screen.getByText("follow up").closest('[data-part="bubble"]');
  expect(bubble?.getAttribute("data-queued")).toBe("true");
  expect(screen.getAllByText(/Sending/).length).toBeGreaterThan(0);
  await waitFor(() => expect(calls.some((c) => c.url.endsWith("/messages"))).toBe(true));
  const { clientMessageId } = bodyOf(calls.find((c) => c.url.endsWith("/messages")) as Call) as {
    clientMessageId: string;
  };
  finish(json(201, { event: userMsg(5, "follow up", { clientMessageId }) }));
  await waitFor(() => expect(bubble?.hasAttribute("data-queued")).toBe(false));
  expect(screen.queryByText(/Sending/)).toBeNull();
  expect(screen.getByText("follow up").closest('[data-part="bubble"]')).toBe(bubble);
  expect(input().value).toBe("next sentence");
});

it("keeps a rejected or uncertain follow-up beside its own retry and never merges new typing", async () => {
  let count = 0;
  const { calls } = thread({
    [`POST ${base}/conversations/c1/messages`]: (call) => {
      if (++count === 1) throw new TypeError("offline");
      if (count === 2) return json(403, { code: "forbidden", message: "Denied" });
      const { clientMessageId } = bodyOf(call) as { clientMessageId: string };
      return json(201, { event: userMsg(5, "question", { clientMessageId }) });
    },
  });
  await type("question");
  fireEvent.click(send());
  fireEvent.change(input(), { target: { value: "later" } });
  await screen.findByText("Delivery unconfirmed");
  expect(screen.getAllByText("question")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("Restore");
  expect(input().value).toBe("later");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByText("Restore")).toBeNull());
  await waitFor(() => expect(count).toBe(3));
  expect(new Set(calls.filter((c) => c.url.endsWith("/messages")).map((c) => c.body)).size).toBe(1);
  expect(input().value).toBe("later");
});

it("uses relative time for a fresh recent conversation", async () => {
  const row = CONV("c1", {
    title: "Current discussion",
    updatedAt: new Date().toISOString(),
  }).conversation;
  api(accepted, {
    [`GET ${base}/conversations`]: () => json(200, { conversations: [row], next: null, total: 1 }),
  });
  home();
  expect(
    (await screen.findByText("Current discussion")).closest('[data-part="item-row"]')?.textContent,
  ).toMatch(/now/i);
});

it.each(["zh", "en"] as const)("localizes only structured computer refusals in %s", (locale) => {
  const raw = "Internal policy: do not retry";
  const entries = buildTimeline(
    [
      userMsg(1, "request"),
      runStarted(2),
      ev(3, "assistant_message", {
        step: 1,
        stopReason: "tool_use",
        content: [{ type: "tool_call", id: "call", name: "Bash", input: { command: "pwd" } }],
      }),
      ev(4, "tool_result", {
        step: 1,
        callId: "call",
        toolKey: "Bash",
        content: raw,
        isError: true,
        deviceRefusal: { reason: "device_policy_none", action: "start_new_chat_with_device" },
      }),
      ev(5, "assistant_message", {
        step: 2,
        stopReason: "end_turn",
        content: [{ type: "text", text: raw }],
      }),
    ],
    [],
    new Map(),
    locale,
  );
  const tool = entries.find((e) => e.kind === "tools")?.rows[0]?.row;
  expect(tool?.status).toBe("failed");
  expect(tool?.error).toContain(locale === "zh" ? "需要电脑" : "requires a computer");
  expect(tool?.detail?.errorText).toBe(tool?.error);
  expect(tool?.detail?.output).toBe(tool?.error);
  expect(JSON.stringify(tool)).not.toContain(raw);
  expect(entries.find((e) => e.kind === "prose")?.text).toBe(raw);
});

it("uses the viewer's calendar for the clock and previous-day boundary", () => {
  const format = workspaceTimeFormatter("zh", Date.parse("2027-01-02T02:00:00Z"), "Asia/Singapore");
  expect(format(new Date("2027-01-02T01:59:55Z"))).toBe("刚刚");
  expect(format(new Date("2027-01-02T01:52:00Z"))).toMatch(/8.*分钟前/);
  expect(format(new Date("2027-01-02T00:00:00Z"))).toBe("08:00");
  const midnight = workspaceTimeFormatter(
    "zh",
    Date.parse("2027-01-02T16:01:00Z"),
    "Asia/Singapore",
  );
  expect(midnight(new Date("2027-01-02T15:59:55Z"))).toBe("1月2日");
});

it("keeps failed history readable without offering a run retry when no model is available", async () => {
  thread({
    ...history(
      userMsg(1, "question"),
      runStarted(2),
      ev(3, "run_failed", { error: { code: "model.timeout", message: "Timeout" } }),
    ),
    [`GET ${base}/direct-chat`]: () =>
      json(200, {
        ...ready,
        available: false,
        model: null,
        reason: "no_model",
        repair: "contact_org_admin",
      }),
  });
  await screen.findByText(/Contact an organization admin/);
  await screen.findByText("question");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("explains a computer refusal next to the error dot without opening the process", async () => {
  const { container } = thread(
    history(
      userMsg(1, "request"),
      runStarted(2),
      ev(3, "assistant_message", {
        step: 1,
        stopReason: "tool_use",
        content: [{ type: "tool_call", id: "call", name: "Bash", input: { command: "pwd" } }],
      }),
      ev(4, "tool_result", {
        step: 1,
        callId: "call",
        toolKey: "Bash",
        content: "Internal instruction",
        isError: true,
        deviceRefusal: { reason: "device_policy_none", action: "start_new_chat_with_device" },
      }),
      ev(5, "run_finished", { reason: "completed", consumedUpToSeq: 1 }),
    ),
  );
  await screen.findByText("Fake 1");
  await waitFor(() =>
    expect(
      container.querySelector('[data-part="process-head"] [data-part="tool-errors"]')?.textContent,
    ).toMatch(/computer/i),
  );
  expect(container.textContent).not.toContain("Internal instruction");
});

it("keeps new, initial delivery and reply keys only through same-account sign-in", () => {
  api();
  const account = ME.account.id;
  const start = firstDraftKey(account, "o1", "home");
  const keys = [
    start,
    firstDraftKey(account, "o2", "other"),
    `${start}:first`,
    `${directDraftKey(account, "o1", "c1")}:reply`,
  ];
  const seed = () => {
    for (const key of keys) sessionStorage.setItem(key, "private");
  };
  const values = () => keys.map((k) => sessionStorage.getItem(k));
  seed();
  broadcastSession("signed-in");
  const same = home();
  expect(values()).toEqual(keys.map(() => "private"));
  same.unmount();
  const other = home({ ...ME, account: { ...ME.account, id: `${account}2` } });
  expect(values()).toEqual(keys.map(() => null));
  other.unmount();
  seed();
  broadcastSession("signed-out");
  expect(values()).toEqual(keys.map(() => null));
});

it("refreshes the direct frame, sidebar and held queue on silent off/on and a refused resume", async () => {
  let locked = false;
  let held = false;
  const path = `${base}/conversations/c1`;
  const { calls, client, container } = thread({
    [`GET ${path}`]: () =>
      json(
        200,
        CONV("c1", {
          entry: "direct",
          agentId: null,
          devicePolicy: "none",
          title: "History",
          lastSeq: 4,
          ...(locked && { directReadOnly: true }),
        }),
      ),
    [`GET ${base}/readiness`]: () =>
      json(200, { ...NOT_READY, directChat: locked ? "history" : "enabled" }),
    [`GET ${base}/direct-chat`]: () => json(200, { ...ready, enabled: !locked }),
    [`GET ${path}/queue`]: () =>
      json(200, {
        items: [{ id: "q", text: "held", files: [], clientMessageId: "queued" }],
        paused: held,
        ...(held && { pauseReason: "direct_disabled" }),
      }),
    [`POST ${path}/queue/resume`]: () => {
      locked = true;
      return json(409, { error: { code: "conversation.direct_disabled", message: "disabled" } });
    },
  });
  const groups = () => calls.filter((c) => c.url.includes("/conversations/groups")).length;
  const resume = () => screen.queryByRole("button", { name: "Continue sending" });
  const reconnect = async () => {
    const s = FakeEventSource.instances.findLast(
      (x) => x.url.includes("/conversations/c1/") && x.readyState === 1,
    );
    expect(s).toBeTruthy();
    act(() => s?.emit("open"));
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  };
  await screen.findByText("held");
  await type("draft survives");
  await reconnect();
  const initial = groups();
  locked = held = true;
  await reconnect();
  await screen.findByText(/Direct chat is off/);
  expect(resume()).toBeNull();
  expect(groups()).toBeGreaterThan(initial);
  const off = groups();
  locked = false;
  await reconnect();
  await screen.findByRole("button", { name: "Continue sending" });
  expect(groups()).toBeGreaterThan(off);
  await waitFor(() => expect(container.querySelector("textarea")?.value).toBe("draft survives"));
  expect(calls.some((c) => c.url.endsWith("/queue/resume"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Continue sending" }));
  await screen.findByText(/Direct chat is off/);
  expect(resume()).toBeNull();
  locked = false;
  await reconnect();
  await screen.findByRole("button", { name: "Continue sending" });
  expect(calls.filter((c) => c.url.endsWith("/queue/resume"))).toHaveLength(1);
  expect(calls.some((c) => c.url.endsWith("/messages"))).toBe(false);
});

it("restores an unsent home draft after the account stream reconnects through off and on", async () => {
  let locked = false;
  const calls = api(accepted, {
    [`GET ${base}/readiness`]: () =>
      json(200, { ...NOT_READY, directChat: locked ? "history" : "enabled" }),
    [`GET ${base}/direct-chat`]: () => json(200, { ...ready, enabled: !locked }),
  });
  const { container } = home();
  await type("unsent");
  const stream = FakeEventSource.instances.findLast((s) => s.url.includes("/me/stream"));
  expect(stream).toBeDefined();
  act(() => stream?.emit("open"));
  const reconnect = (off: boolean) => {
    locked = off;
    act(() => stream?.emit("error"));
    act(() => stream?.emit("open"));
  };
  const editor = () =>
    container.querySelector<HTMLTextAreaElement>('textarea[data-part="composer-input"]');
  expect(editor()?.value).toBe("unsent");
  reconnect(true);
  await waitFor(() => expect(editor()).toBeNull());
  reconnect(false);
  await waitFor(() => expect(editor()?.value).toBe("unsent"));
  expect(posts(calls)).toHaveLength(0);
});

it.each(["home", "thread"])(
  "recovers the %s draft when the browser gives up reconnecting during a restart",
  async (surface) => {
    let locked = false;
    const path = `${base}/conversations/c1`;
    const routes = {
      [`GET ${base}/readiness`]: () =>
        json(200, { ...NOT_READY, directChat: locked ? "history" : "enabled" }),
      [`GET ${base}/direct-chat`]: () => json(200, { ...ready, enabled: !locked }),
      [`GET ${path}`]: () =>
        json(
          200,
          CONV("c1", {
            entry: "direct",
            agentId: null,
            devicePolicy: "none",
            lastSeq: 4,
            ...(locked && { directReadOnly: true }),
          }),
        ),
    };
    function startHome() {
      const calls = api(accepted, routes);
      return { ...home(), calls };
    }
    const { container, calls } = surface === "home" ? startHome() : thread(routes);
    await type("offline restart");
    const stream = FakeEventSource.instances.findLast((s) => s.url.includes("/me/stream"));
    expect(stream).toBeDefined();
    act(() => stream?.emit("open"));
    const editor = () =>
      container.querySelector<HTMLTextAreaElement>('textarea[data-part="composer-input"]');
    const poll = async (off: boolean) => {
      locked = off;
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      act(() => stream?.giveUp());
      await poll(true);
      await waitFor(() => expect(editor()).toBeNull());
      if (surface === "thread") await screen.findByText(/Direct chat is off/);
      await poll(false);
      await waitFor(() => expect(editor()?.value).toBe("offline restart"));
      expect(
        calls.filter((c) => c.url.endsWith("/messages") || c.url.endsWith("/first-message")),
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("retains the same classic shell across chat and other routes while disabled", () => {
  api();
  const shell = shellOf(ME);
  const view = renderFrame(shell);
  const root = view.container.querySelector(".cb-shell");
  expect(root).toBeTruthy();
  for (const path of ["/conversations", "/chat/c1", "/settings", "/"]) {
    resetNavigation(path);
    view.update(shell);
    expect(view.container.querySelector(".cb-shell")).toBe(root);
  }
});

it.each([
  ["sidebar", "direct"],
  ["recent", "direct"],
  ["all", "direct"],
  ["link", "direct"],
  ["sidebar", "bot"],
  ["recent", "target"],
])("keeps the frame while resolving %s to %s and opens one stream", async (from, entry) => {
  let resolveRow: (response: Response) => void = () => {};
  const row = new Promise<Response>((resolve) => {
    resolveRow = resolve;
  });
  const path = `${base}/conversations/c1`;
  api(accepted, {
    ...snapshotDefaults(),
    [`GET ${path}`]: () => row,
    [`GET ${path}/events`]: () =>
      json(200, { events: [userMsg(1, "history")], turnsBefore: 0, people: {} }),
  });
  const shell = shellOf(ME, { readiness: { ...NOT_READY, directChat: "enabled" } });
  if (from === "all") resetNavigation("/conversations");
  if (from === "link") resetNavigation("/chat/c1");
  const chat = <ChatView conversationId="c1" />;
  const view = renderFrame(shell, from === "link" ? chat : <div />);
  const prior = view.container.querySelector(".cb-ws, .cb-shell");
  if (from !== "link") {
    resetNavigation("/chat/c1");
    view.update(shell, chat);
    expect(view.container.querySelector(".cb-ws, .cb-shell")).toBe(prior);
  } else expect(prior).toBeNull();
  const streams = () => FakeEventSource.instances.filter((s) => s.url.includes("/c1/stream"));
  expect(streams()).toHaveLength(0);
  resolveRow(
    json(
      200,
      CONV("c1", { entry, ...(entry === "direct" && { agentId: null, devicePolicy: "none" }) }),
    ),
  );
  await screen.findByText("history");
  expect(!!view.container.querySelector(".cb-ws")).toBe(entry === "direct");
  expect(streams()).toHaveLength(1);
});

it("polls for re-enable after the direct query is garbage collected without history", async () => {
  let enabled = false;
  api(accepted, {
    [`GET ${base}/readiness`]: () =>
      json(
        200,
        enabled
          ? { ...NOT_READY, directChat: "enabled" }
          : { ...NOT_READY, agents: 1, modelProvider: "ready" },
      ),
  });
  const view = home();
  await screen.findByText("Fake 1");
  const stream = FakeEventSource.instances.findLast((s) => s.url.includes("/me/stream"));
  act(() => stream?.emit("open"));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    act(() => stream?.giveUp());
    await act(async () => vi.advanceTimersByTimeAsync(30000));
    await waitFor(() => expect(view.container.querySelector(".cb-ws")).toBeNull());
    view.client.removeQueries({ queryKey: keys.org("o1").directChat() });
    view.update(shellOf(ME, { readiness: { ...NOT_READY, agents: 1, modelProvider: "ready" } }));
    await act(async () => vi.advanceTimersByTimeAsync(360000));
    enabled = true;
    await act(async () => vi.advanceTimersByTimeAsync(30000));
    await waitFor(() => expect(view.container.querySelector(".cb-ws")).toBeTruthy());
  } finally {
    vi.useRealTimers();
  }
});

it("does not render settled history again for typing or streaming tokens", async () => {
  thread(
    history(
      userMsg(1, "past question"),
      runStarted(2),
      ev(3, "assistant_message", {
        step: 0,
        content: [{ type: "text", text: "past answer" }],
        stopReason: "end_turn",
      }),
      ev(4, "run_finished", { consumedUpToSeq: 1 }),
      userMsg(5, "next question"),
      runStarted(6, "r2"),
    ),
  );
  await screen.findByText("past answer");
  await screen.findByText("Fake 1");
  const stream = FakeEventSource.instances.findLast((s) => s.url.includes("/c1/stream"));
  const delta = async (text: string) =>
    act(async () => stream?.emit("delta", { runId: "r2", step: 0, delta: "text", text }));
  await delta("streaming");
  await screen.findByText("streaming");
  const counts = () => [
    vi.mocked(UserBubble).mock.calls.length,
    vi.mocked(Reply).mock.calls.length,
  ];
  const before = counts();
  expect(before.every((n) => n > 0)).toBe(true);
  fireEvent.change(input(), { target: { value: "t" } });
  fireEvent.change(input(), { target: { value: "ty" } });
  expect.soft(counts()).toEqual(before);
  await delta(" more");
  await screen.findByText("streaming more");
  expect(counts()).toEqual(before);
});

function delayedResponse() {
  let finish: (r: Response) => void = () => {};
  const promise = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  return { finish, promise };
}
it("finishes the first delivery after leaving without redirecting or locking home", async () => {
  const request = delayedResponse();
  const calls = api(() => request.promise);
  const frame = home();
  await type("first");
  fireEvent.click(send());
  fireEvent.change(input(), { target: { value: "transfer this" } });
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  resetNavigation("/conversations");
  const shell = shellOf(ME, { readiness: { ...NOT_READY, directChat: "enabled" } });
  frame.update(shell, <div />);
  const groups = () => calls.filter((c) => c.url.includes("/conversations/groups")).length;
  const before = groups();
  request.finish(accepted());
  await waitFor(() =>
    expect(readDirectDraft(directDraftKey("a1", "o1", "c1"))).toEqual(["transfer this"]),
  );
  expect(frame.client.getQueryData(keys.org("o1").conversation("c1").row())).toMatchObject({
    id: "c1",
  });
  await waitFor(() => expect(groups()).toBeGreaterThan(before));
  expect(router.push).not.toHaveBeenCalled();
  expect(router.replace).not.toHaveBeenCalled();
  resetNavigation("/");
  frame.update(
    shell,
    <NewChatView preferredAgent={null} draft={null} locationRef={null} fileIds={[]} />,
  );
  await type("next");
  expect(screen.queryByText("Delivery unconfirmed")).toBeNull();
});

it("replaces the handoff draft in browser history on success", async () => {
  window.history.replaceState(null, "", "/?new=handoff&computer=1");
  api();
  home();
  const user = userEvent.setup();
  await user.click(await screen.findByText("Choose a computer"));
  await user.click(await screen.findByText("No computer"));
  await type("a new chat");
  fireEvent.click(send());
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c1"));
  expect(router.push).not.toHaveBeenCalled();
});

function deliveryView(
  first: boolean,
  post: (c: Call) => Response | Promise<Response>,
  extra: Parameters<typeof stubApi>[0] = {},
) {
  if (!first) return thread({ [`POST ${base}/conversations/c1/messages`]: post, ...extra });
  const calls = api(post, extra);
  return { ...home(), calls };
}
for (const first of [true, false]) {
  const kind = first ? "first" : "reply";
  it(`restores refused ${kind} text alongside later typing after reload and uses the new model`, async () => {
    const denied = () => json(403, { error: { code: "forbidden", message: "Denied" } });
    const view = deliveryView(first, denied);
    await type("refused");
    fireEvent.click(send());
    fireEvent.change(input(), { target: { value: "later" } });
    await screen.findByText("Message not sent");
    view.unmount();
    const { calls } = deliveryView(first, denied);
    await screen.findByText("Fake 1");
    expect(screen.queryByText("Delivery unconfirmed")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    expect(input().value).toBe("refused\n\nlater");
    const user = userEvent.setup();
    await user.click(screen.getByText("Fake 1"));
    await user.click(await screen.findByText("Fake 2"));
    fireEvent.click(send());
    await screen.findByText("Message not sent");
    const payload = (list: Call[]) => {
      const data = bodyOf(
        list.find((c) => c.method === "POST" && /messages?$/.test(c.url)) as Call,
      ) as { message?: unknown };
      return (first ? data.message : data) as { clientMessageId: string };
    };
    expect(payload(calls)).toMatchObject({
      text: "refused\n\nlater",
      model: { ...model, model: "fake-2" },
    });
    expect(payload(calls).clientMessageId).not.toBe(payload(view.calls).clientMessageId);
  });
  it(`keeps the file-only ${kind} bubble and frozen retry after reload`, async () => {
    const extra = {
      [`GET ${base}/files/limits`]: () => json(200, DEFAULT_LIMITS),
      [`GET ${base}/files`]: () =>
        json(200, {
          files: [{ id: "f1", name: "summary.txt", contentType: "text/plain", size: 13 }],
          next: null,
        }),
    };
    const offline = () => {
      throw new TypeError("offline");
    };
    const view = deliveryView(first, offline, extra);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add" }));
    await user.click(await screen.findByText("summary.txt"));
    fireEvent.click(send());
    await screen.findByText("Delivery unconfirmed");
    view.unmount();
    const next = deliveryView(first, offline, extra);
    await screen.findByText("Delivery unconfirmed");
    expect(await screen.findByText("summary.txt")).toBeTruthy();
    const sent = (calls: Call[]) =>
      calls.filter((c) => c.method === "POST" && /messages?$/.test(c.url));
    expect(sent(next.calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(sent(next.calls)).toHaveLength(1));
    expect(sent(next.calls)[0]?.body).toEqual(sent(view.calls)[0]?.body);
  });
}

it("marks the refused attachment in the reply editor on restore", async () => {
  thread({
    [`POST ${base}/conversations/c1/messages`]: () =>
      json(400, {
        error: { code: "file.not_ready", message: "Not ready", details: [{ fileId: "f1" }] },
      }),
    [`GET ${base}/files/limits`]: () => json(200, DEFAULT_LIMITS),
    [`GET ${base}/files`]: () =>
      json(200, {
        files: [{ id: "f1", name: "summary.txt", contentType: "text/plain", size: 13 }],
        next: null,
      }),
  });
  await type("with a file");
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Add" }));
  await user.click(await screen.findByText("summary.txt"));
  fireEvent.click(send());
  await screen.findByText("Message not sent");
  fireEvent.click(screen.getByRole("button", { name: "Restore" }));
  expect(input().value).toBe("with a file");
  expect(send().disabled).toBe(true);
  expect(screen.getByText("summary.txt")).toBeTruthy();
});

it("preserves the effective effort when reselecting the same model", async () => {
  const selection = { model: { ...model, model: "fake-2" }, effort: "high" };
  thread({
    [`GET ${base}/conversations/c1`]: () =>
      json(200, CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none", selection })),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByText("Fake 2"));
  await user.click(screen.getAllByText("Fake 2").at(-1) as HTMLElement);
  await user.keyboard("{Escape}");
  expect(screen.getByText("High")).toBeTruthy();
});
it.each([false, true])(
  "follows remote selection after send and keeps a newer pick (%s)",
  async (newer) => {
    const request = delayedResponse();
    const path = `${base}/conversations/c1`;
    const { client, calls } = thread({ [`POST ${path}/messages`]: () => request.promise });
    await type("switch");
    const user = userEvent.setup();
    await user.click(screen.getByText("Fake 1"));
    await user.click(await screen.findByText("Fake 2"));
    fireEvent.click(send());
    const sent = () => calls.filter((c) => c.url.endsWith("/messages"));
    await waitFor(() => expect(sent()).toHaveLength(1));
    const { clientMessageId } = bodyOf(sent()[0] as Call) as { clientMessageId: string };
    if (newer) {
      await user.click(screen.getByText("Fake 2"));
      await user.click(await screen.findByText("High"));
    }
    request.finish(json(201, { event: userMsg(5, "switch", { clientMessageId }) }));
    await waitFor(() => expect(screen.queryByText(/Sending/)).toBeNull());
    act(() => {
      client.setQueryData(
        keys.org("o1").conversation("c1").row(),
        CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none", selection: { model } })
          .conversation,
      );
    });
    if (newer) {
      await screen.findByText("High");
      expect(screen.getByText("Fake 2")).toBeTruthy();
    } else await screen.findByText("Fake 1");
    fireEvent.change(input(), { target: { value: "second" } });
    fireEvent.click(send());
    await waitFor(() => expect(sent()).toHaveLength(2));
    const next = bodyOf(sent()[1] as Call);
    if (newer) expect(next).toMatchObject({ model: { ...model, model: "fake-2" }, effort: "high" });
    else expect(next).not.toHaveProperty("model");
  },
);

it("blocks sending while switching mode, then unlocks a matching refreshed revision", async () => {
  const request = delayedResponse();
  let changed = false;
  const path = `${base}/conversations/c1/permissions`;
  const { calls } = thread({
    [`GET ${path}`]: () =>
      json(
        200,
        permissionsView({
          profile: changed ? "approve-for-me" : "request-approval",
          revision: changed ? 2 : 1,
          allowedProfiles: ["request-approval", "approve-for-me"],
        }),
      ),
    [`PATCH ${path}`]: () => request.promise,
  });
  await type("next");
  const user = userEvent.setup();
  await user.click(await screen.findByText("Ask me"));
  await user.click(await screen.findByText("Approve for me"));
  await waitFor(() => expect(send().disabled).toBe(true));
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(calls.some((c) => c.url.endsWith("/messages"))).toBe(false);
  changed = true;
  request.finish(
    json(409, { error: { code: "conversation.permission_conflict", message: "conflict" } }),
  );
  await screen.findByText("Auto");
  await waitFor(() => expect(send().disabled).toBe(false));
});

it("disables a pending stop and sends it once", async () => {
  const request = delayedResponse();
  const { calls } = thread({
    ...history(userMsg(1, "start"), runStarted(2)),
    [`POST ${base}/conversations/c1/abort`]: () => request.promise,
  });
  const stop = await screen.findByRole("button", { name: "Stop" });
  fireEvent.click(stop);
  fireEvent.click(stop);
  await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/abort"))).toHaveLength(1));
  expect((screen.getByRole("button", { name: /Stopping/ }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  request.finish(json(200, { runId: "r1" }));
});

it("describes a disabled direct endpoint during a flag transition", async () => {
  api(accepted, {
    [`GET ${base}/direct-chat`]: () => json(200, { ...ready, enabled: false, available: false }),
  });
  home();
  expect(await screen.findByText(/Direct chat is off/)).toBeTruthy();
});
it("uses the morning greeting for a locale reporting midnight as 24", async () => {
  const proto = Intl.DateTimeFormat.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "format");
  if (!descriptor?.get) throw new Error("Missing date format getter");
  Object.defineProperty(proto, "format", {
    ...descriptor,
    get(this: Intl.DateTimeFormat) {
      if (this.resolvedOptions().hourCycle === "h23") return () => "24";
      return descriptor.get?.call(this);
    },
  });
  try {
    api();
    home();
    expect(await screen.findByText(/Good morning/)).toBeTruthy();
  } finally {
    Object.defineProperty(proto, "format", descriptor);
  }
});

it("blocks replies while the bound computer permission picker is saving", async () => {
  const request = delayedResponse();
  const path = `${base}/conversations/c1`;
  const { calls } = thread({
    [`GET ${path}`]: () =>
      json(
        200,
        CONV("c1", { entry: "direct", agentId: null, devicePolicy: "selected", deviceId: "pc" }),
      ),
    [`GET ${path}/permissions`]: () =>
      json(
        200,
        permissionsView({
          deviceId: "pc",
          allowedProfiles: ["request-approval", "approve-for-me"],
        }),
      ),
    [`PATCH ${path}/permissions`]: () => request.promise,
  });
  await type("next");
  const user = userEvent.setup();
  await user.click(await screen.findByText("Approve for me"));
  await user.click(await screen.findByText("Request approval"));
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(send().disabled).toBe(true);
  request.finish(json(200, { revision: 1 }));
});
it("shows the stored effort when switching away and back before sending", async () => {
  const selection = { model: { ...model, model: "fake-2" }, effort: "high" };
  thread({
    [`GET ${base}/conversations/c1`]: () =>
      json(200, CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none", selection })),
  });
  const user = userEvent.setup();
  await user.click(await screen.findByText("Fake 2"));
  await user.click(await screen.findByText("Fake 1"));
  await user.click(await screen.findByText("Fake 1"));
  await user.click(await screen.findByText("Fake 2"));
  expect(screen.getByText("High")).toBeTruthy();
});
