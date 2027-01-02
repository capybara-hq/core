import { workspaceTimeFormatter } from "@capybara-hq/design";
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
import { readinessQuery } from "../src/lib/query/shell";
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
import { locationHistory, NOT_READY, READY, renderFrame, shellOf } from "./support/shell";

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

function threadApi(extra: Parameters<typeof stubApi>[0] = {}) {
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
  return api(accepted, {
    ...snapshotDefaults(),
    [`GET ${path}`]: () =>
      json(200, CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none", lastSeq: 4 })),
    [`GET ${path}/events`]: () => json(200, { events, turnsBefore: 0, people: {} }),
    [`GET ${path}/permissions`]: () =>
      json(200, permissionsView({ allowedProfiles: ["request-approval", "approve-for-me"] })),
    ...extra,
  });
}

function thread(extra: Parameters<typeof stubApi>[0] = {}) {
  resetNavigation("/chat/c1");
  const calls = threadApi(extra);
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
  expect(screen.queryByText("Automations")).toBeNull();
  expect(screen.queryByText("Plugins")).toBeNull();
});

it.each(["guest", "member", "owner"] as const)(
  "groups the %s organization menu without empty sections",
  async (role) => {
    api();
    const me = {
      ...ME,
      canCreateOrg: role === "owner",
      account: { ...ME.account, isSuperAdmin: role === "owner" },
      memberships: ME.memberships.map((m) => ({ ...m, role })),
    };
    const view = renderFrame(
      shellOf(me, {
        readiness: { ...READY, directChat: "enabled", checklistDismissed: role !== "owner" },
      }),
      undefined,
      { locale: "en" },
    );
    const org = view.container.querySelector<HTMLButtonElement>("[data-part=organization]");
    if (!org) throw new Error("Missing organization switcher");
    await userEvent.setup().click(org);
    const menu = await screen.findByRole("menu");
    const groups: string[][] = [[]];
    for (const node of menu.children) {
      if (node.getAttribute("role") === "separator") groups.push([]);
      else groups.at(-1)?.push(node.textContent ?? "");
    }
    expect(groups[0]).toEqual(role === "owner" ? ["Acme", "Create organization…"] : ["Acme"]);
    expect(groups[1]?.[0]).toBe("All conversations");
    expect(groups.at(-1)).toEqual(["Leave organization…"]);
    expect(groups.flat()).not.toContain("Other chat options");
    expect(groups.flat()).not.toContain("More");
    expect(groups).toHaveLength({ guest: 3, member: 4, owner: 5 }[role]);
    if (role === "member") expect(groups[2]).toEqual(["Members", "Organization settings"]);
    if (role === "owner") {
      expect(groups[2]).toEqual(["Members", "Organization settings", "Admin console"]);
      expect(groups[3]).toHaveLength(1);
    }
  },
);

it("keeps the classic shell mounted between home and inbox when direct chat is off", () => {
  api();
  const data = shellOf(ME);
  const view = renderFrame(data);
  const sidebar = view.container.querySelector(".cb-sidebar");
  const shell = view.container.querySelector(".cb-shell");
  expect(sidebar).toBeTruthy();
  for (const path of ["/inbox", "/"]) {
    resetNavigation(path);
    view.update(data, <p>{path}</p>);
    expect(view.container.querySelector(".cb-shell")).toBe(shell);
    expect(view.container.querySelector(".cb-sidebar")).toBe(sidebar);
    expect(view.container.querySelector(".cb-ws")).toBeNull();
  }
});

it("keeps the workspace sidebar mounted while an uncached chat resolves", async () => {
  let resolveRow!: (response: Response) => void;
  const row = new Promise<Response>((resolve) => {
    resolveRow = resolve;
  });
  const path = `${base}/conversations/c1`;
  const calls = threadApi({
    [`GET ${path}`]: () => row,
    [`GET ${base}/conversations`]: () => json(200, { conversations: [], next: null, total: 1 }),
    [`GET ${base}/conversations/groups`]: ({ url }) => {
      const history = locationHistory();
      return json(200, url.includes("entry=direct") ? history : { ...history, groups: [] });
    },
  });
  const data = shellOf(ME, { readiness: { ...READY, directChat: "enabled" } });
  const view = renderFrame(data, undefined, { locale: "en" });
  const sidebar = view.container.querySelector(".cb-ws-side");
  expect(sidebar).toBeTruthy();
  fireEvent.click(await screen.findByText("Report"));
  await waitFor(() => expect(router.push).toHaveBeenCalledWith("/chat/c1"));
  resetNavigation("/chat/c1");
  view.update(data, <ChatView conversationId="c1" />);
  await waitFor(() => expect(calls.some((c) => c.url === path)).toBe(true));
  expect(view.container.querySelector(".cb-ws-side")).toBe(sidebar);
  expect(view.container.querySelector(".cb-sidebar")).toBeNull();
  resolveRow(
    json(200, CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none", lastSeq: 4 })),
  );
  await screen.findByText("answer");
  await waitFor(() => expect(view.container.querySelector(".cb-ws-bar")).toBeTruthy());
  expect(view.container.querySelector(".cb-ws-side")).toBe(sidebar);
  await waitFor(() =>
    expect(
      // The two content views currently subscribe in sequence on a cold link.
      FakeEventSource.instances.filter(
        (stream) => stream.url.includes(`${path}/stream`) && stream.readyState !== 2,
      ),
    ).toHaveLength(1),
  );
});

it("keeps a settings form mounted through both rollout changes", async () => {
  resetNavigation("/settings/appearance");
  api();
  const view = renderFrame(
    shellOf(ME, { readiness: { ...NOT_READY, directChat: "enabled" } }),
    <input aria-label="Form" />,
  );
  const field = screen.getByLabelText<HTMLInputElement>("Form");
  fireEvent.change(field, { target: { value: "unfinished" } });
  for (const directChat of ["history", "enabled"]) {
    act(() => {
      view.client.setQueryData(readinessQuery("o1").queryKey, { ...NOT_READY, directChat });
    });
    await waitFor(() =>
      expect(!!view.container.querySelector(".cb-ws-side")).toBe(directChat === "enabled"),
    );
    expect(screen.getByLabelText("Form")).toBe(field);
    expect(field.value).toBe("unfinished");
  }
});

it("keeps the sidebar and its collapse choice when opening plugin pages", async () => {
  resetNavigation("/inbox");
  api();
  const shell = shellOf(ME, {
    readiness: { ...NOT_READY, directChat: "enabled" },
    pending: { count: 7, more: false },
  });
  const view = renderFrame(shell, <p>Inbox page</p>, { locale: "en" });
  const side = view.container.querySelector(".cb-ws-side");
  expect(side?.querySelector("[data-active]")?.textContent).toContain("7");
  fireEvent.click(view.container.querySelector(".cb-ws-top button:last-child") as HTMLElement);
  resetNavigation("/p/demo/report");
  view.update(shell, <p>Report page</p>);
  expect(view.container.querySelector(".cb-ws-side")).toBe(side);
  expect(side?.hasAttribute("inert")).toBe(true);
  expect(side?.querySelector("[data-active]")?.textContent).toContain("Plugins");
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
    expect(container.querySelector(".cb-ws-side")).toBeTruthy();
    expect(container.querySelector(".cb-ws-bar")).toBeNull();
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
  "?target=codex",
  "?onboarding=skills",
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
  expect(view.container.querySelector(".cb-ws")).toBeTruthy();
  expect(view.container.querySelector(".cb-ws-bar")).toBeNull();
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
  await screen.findByText("Dismiss failed message");
  expect(input().value).toBe("later");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByText("Dismiss failed message")).toBeNull());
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
