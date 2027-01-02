import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NewChatView from "../src/app/(app)/view";
import { clearDirectDrafts, directDraftKey, readDirectDraft } from "../src/lib/direct-draft";
import { bodyOf, type Call, json, stubApi } from "./support/api";
import { CONV, FakeEventSource, MODELS, userMsg } from "./support/conversation";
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
  resetNavigation("/");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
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
