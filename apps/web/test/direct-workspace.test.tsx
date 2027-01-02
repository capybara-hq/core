import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ChatView from "../src/app/(app)/chat/[conversationId]/view";
import NewChatView from "../src/app/(app)/view";
import { clearDirectDrafts, directDraftKey, readDirectDraft } from "../src/lib/direct-draft";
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
import { ME } from "./support/render";
import { NOT_READY, renderFrame, shellOf } from "./support/shell";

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
    [`GET ${base}/devices`]: () => json(200, { items: [] }),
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
  const other = home({ ...ME, account: { ...ME.account, id: "someoneElse" } });
  expect(input().value).toBe("");
  other.unmount();
  const org = home({
    ...ME,
    currentOrgId: "other",
    memberships: [{ orgId: "other", slug: "other", name: "Second", role: "member" }],
  });
  expect(input().value).toBe("");
  org.unmount();
  home();
  expect(input().value).toBe("private");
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
  await user.click(screen.getByText("Request approval"));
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
