import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { composerBox, draftText, sendComposer } from "./support/composer";
import {
  CONV,
  FakeEventSource,
  renderChatRoute,
  snapshotDefaults,
  userMsg,
} from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
beforeEach(() => {
  resetNavigation("/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

const org = "/api/v1/orgs/o1";
const base = `${org}/conversations/c1`;
const deviceId = "12345678-1234-1234-1234-123456789012";
const tiers = ["read-only", "ask", "edits", "auto", "full"] as const;
const modes = tiers.map((tier, i) => ({
  id: `opaque-${i}`,
  launch: { agent: "codex", mode: `opaque-${i}` },
  policy: {
    tier,
    canSwitch: i !== 0,
    requiresOwnerReview: i === 3 || i === 4,
    restarts: i === 2 || i === 4,
  },
  label: { en: `Choice ${i}`, zh: `选项 ${i}` },
}));
function targets(restarting = false, serviceState?: string) {
  const device = {
    deviceId,
    ready: !serviceState,
    ...(serviceState && { serviceState }),
    restarting,
    defaults: { mode: "opaque-2" },
    models: [],
    efforts: [],
    modes: [
      ...modes,
      { id: "unmanaged", label: { en: "No policy", zh: "缺少策略" } },
      {
        ...modes[1],
        id: "broken",
        launch: { agent: "codex", mode: "broken" },
        label: { en: "Incomplete", zh: "策略不完整" },
        policy: { tier: "full", canSwitch: true },
      },
      {
        ...modes[1],
        id: "different",
        launch: { agent: "other", mode: "different" },
        label: { en: "Another agent", zh: "其他智能体" },
      },
    ],
  };
  return { targets: [{ extension: "local-agents", target: { key: "codex", devices: [device] } }] };
}
function external(revision: number | null, mode: string, revoked = false) {
  return {
    extension: "local-agents",
    targetKey: "codex",
    label: "Codex",
    icon: null,
    state: "idle",
    ...(revoked ? { unconfirmedMode: mode } : { mode }),
    ...(revision === null ? {} : { modeRevision: revision }),
  };
}
async function setup({
  locale = "en",
  restarting = false,
  serviceState,
  review,
  localStop,
  revision = 7,
  mode = "opaque-0",
  owner = true,
  afterMode,
  revoked,
  archivedMode,
  afterRevision = 8,
  send,
  post = () => json(409, { message: "pending" }),
}: {
  locale?: "en" | "zh";
  restarting?: boolean;
  serviceState?: string;
  review?: boolean;
  localStop?: "online";
  revision?: number | null;
  mode?: string;
  owner?: boolean;
  afterMode?: string;
  archivedMode?: string;
  afterRevision?: number;
  send?: () => Response;
  revoked?: "before" | "after";
  post?: () => Response | Promise<Response>;
} = {}) {
  const row = CONV("c1", {
    accountId: owner ? "a1" : "other",
    kind: "external",
    agentId: null,
    deviceId,
    ...(review && { localStartReview: { remainingMs: 60000 }, lastSeq: 1 }),
    ...(localStop && { localStop }),
    external: {
      ...external(revision, mode, revoked === "before"),
      ...(archivedMode && { archivedMode }),
    },
  });
  let posted = false;
  const calls = stubApi({
    ...snapshotDefaults(),
    [`GET ${org}/conversations/c2`]: () => json(200, CONV("c2")),
    [`GET ${org}/conversations/c2/events`]: () => json(200, { events: [] }),
    [`GET ${base}`]: () =>
      json(
        200,
        posted && afterMode
          ? {
              conversation: {
                ...row.conversation,
                external: external(afterRevision, afterMode, revoked === "after"),
              },
            }
          : row,
      ),
    [`GET ${base}/events`]: () =>
      json(200, {
        events: review
          ? [
              {
                seq: 1,
                type: "external_user_message",
                payload: { messageId: "m1", text: "ask", deliverySeq: 1 },
              },
            ]
          : [],
      }),
    [`GET ${org}/conversation-targets`]: () => json(200, targets(restarting, serviceState)),
    [`POST ${base}/messages`]:
      send ??
      (() => json(409, { error: { code: "conversation.request_closed", message: "closed" } })),
    [`POST ${base}/local-mode`]: () => {
      posted = true;
      return post();
    },
  });
  const result = await renderChatRoute({ locale });
  const writes = () => calls.filter((c) => c.method === "POST");
  const user = userEvent.setup();
  return { ...result, user, calls, writes, row };
}

it.each([390, 720, 1200])(
  "uses the one shared picker and keeps the locked recorded mode at %i px",
  async (width) => {
    stubWindowWidth(width);
    const { user, container, writes } = await setup({ locale: "zh" });
    const trigger = await screen.findByRole("button", { name: "模式: 选项 0" });
    expect(
      container.querySelectorAll('[data-part="composer"] [data-part="mode-button"]'),
    ).toHaveLength(1);
    expect(screen.queryByRole("button", { name: zh.owner.switchMode })).toBeNull();
    await user.click(trigger);
    for (const [i, tier] of tiers.entries()) {
      const choice = await screen.findByRole("menuitemradio", { name: new RegExp(`选项 ${i}`) });
      expect(choice.textContent).toContain(zh.chat.modeTier[tier]);
    }
    expect(writes()).toHaveLength(0);
  },
);

it.each([
  [true, 0],
  [false, null],
  [false, -1],
  [false, 1.5],
] as const)("locks during restart %s or invalid revision %s", async (restarting, revision) => {
  const { user, writes } = await setup({ restarting, revision });
  const trigger = await screen.findByRole("button", { name: "Mode: Choice 0" });
  await user.click(trigger);
  expect(await screen.findByText(restarting ? en.owner.restarting : en.owner.waiting)).toBeTruthy();
  expect(
    screen
      .getAllByRole("menuitemradio")
      .every((item) => item.getAttribute("aria-disabled") === "true"),
  ).toBe(true);
  expect(writes()).toHaveLength(0);
});

it("never substitutes the device default for an unavailable recorded value", async () => {
  const { user } = await setup({ mode: "retired" });
  const trigger = await screen.findByRole("button", { name: "Mode: retired" });
  await user.click(trigger);
  await screen.findByText("Choice 2");
  expect(screen.queryByRole("menuitemradio", { checked: true })).toBeNull();
});

it("blocks missing, incomplete, mismatched or forbidden policies", async () => {
  const { user, writes } = await setup();
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
  for (const label of ["Choice 0", "No policy", "Incomplete", "Another agent"]) {
    const item = (await screen.findByText(label, { selector: '[role="menuitemradio"] *' })).closest(
      '[role="menuitemradio"]',
    );
    expect(item?.getAttribute("aria-disabled")).toBe("true");
  }
  expect(writes()).toHaveLength(0);
});

it.each([2, 3, 4])(
  "presents independent consequences and cancels without a write for option %i",
  async (i) => {
    const { user, writes } = await setup();
    await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
    await user.click(await screen.findByText(`Choice ${i}`));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent?.includes(en.owner.restartSession)).toBe(i !== 3);
    expect(dialog.textContent?.includes(en.owner.yolo)).toBe(i !== 2);
    expect(dialog.textContent).toContain("~/.capybara/workspace/…");
    expect(dialog.textContent).not.toContain(deviceId);
    if (i === 2) await user.keyboard("{Escape}");
    else await user.click(within(dialog).getByRole("button", { name: en.owner.cancel }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Mode: Choice 0" })).toBeTruthy();
    expect(writes()).toHaveLength(0);
  },
);

it.each([0, 7])(
  "sends revision %i once after review and reloads both views on conflict",
  async (revision) => {
    const { user, writes, calls } = await setup({ revision });
    await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
    await user.click(await screen.findByText("Choice 4"));
    const dialog = await screen.findByRole("dialog");
    expect(writes()).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: en.owner.confirm }));
    await screen.findByText(en.owner.waiting);
    expect(writes()).toHaveLength(1);
    expect(bodyOf(writes()[0])).toEqual({
      deviceId,
      agent: "codex",
      mode: "opaque-4",
      root: `~/.capybara/workspace/${deviceId}`,
      expectedRevision: revision,
    });
    const after = calls.slice(calls.findIndex((c) => c.method === "POST") + 1).map((c) => c.url);
    expect(after).toEqual(expect.arrayContaining([base, `${org}/conversation-targets`]));
    expect(screen.getByRole("button", { name: "Mode: Choice 0" })).toBeTruthy();
  },
);

it("does not launch from a stale review after a policy change", async () => {
  const { user, writes, client } = await setup();
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
  await user.click(await screen.findByText("Choice 4"));
  await screen.findByRole("dialog");
  const updated = targets();
  const device = updated.targets[0]?.target.devices[0];
  if (!device) throw new Error("missing test device");
  device.modes = device.modes.filter((m) => m.id !== "opaque-4");
  act(() => client.setQueryData(keys.org("o1").conversationTargets(), updated));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes()).toHaveLength(0);
});

it("does not request an owner's choices or show a switch to another viewer", async () => {
  const { container, calls } = await setup({ owner: false });
  expect(container.querySelector('[data-part="mode-button"]')).toBeNull();
  expect(calls.filter((c) => c.url === `${org}/conversation-targets`)).toHaveLength(0);
});

function pendingResponse() {
  let reply: (response: Response) => void = () => {};
  const promise = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  return { post: () => promise, reply };
}

it("does not change the displayed mode while pending and accepts only the refreshed session", async () => {
  const pending = pendingResponse();
  const { user, writes } = await setup({ post: pending.post, afterMode: "opaque-3" });
  const trigger = await screen.findByRole("button", { name: "Mode: Choice 0" });
  await user.click(trigger);
  await user.click(await screen.findByText("Choice 1"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger.hasAttribute("disabled")).toBe(true);
  expect(trigger.getAttribute("aria-label")).toBe("Mode: Choice 0");
  await user.click(trigger);
  // Radix can open the menu on pointer down in jsdom even when the native button is disabled.
  for (const item of screen.queryAllByRole("menuitemradio"))
    expect(item.getAttribute("aria-disabled")).toBe("true");
  await user.keyboard("{Escape}");
  await act(async () => pending.reply(json(200, { changed: true })));
  await screen.findByRole("button", { name: "Mode: Choice 3" });
  expect(writes()).toHaveLength(1);
});

it.each([200, 409])(
  "refreshes a revisited conversation on a late mode response %i",
  async (status) => {
    const pending = pendingResponse();
    const { user, writes, navigate } = await setup({ post: pending.post, afterMode: "opaque-3" });
    await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
    await user.click(await screen.findByText("Choice 1"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await navigate("/chat/c2");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Mode: Choice 0" })).toBeNull(),
    );
    await navigate("/chat/c1");
    await screen.findByRole("button", { name: "Mode: Choice 0" });
    await act(async () => pending.reply(json(status, { message: "pending" })));
    await screen.findByRole("button", { name: "Mode: Choice 3" });
    expect(writes()).toHaveLength(1);
    expect(screen.queryByText(en.owner.waiting)).toBeNull();
  },
);

it("discards a late response after changing device instead of refreshing over the new target", async () => {
  const pending = pendingResponse();
  const { user, writes, client, row, calls } = await setup({ post: pending.post });
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
  await user.click(await screen.findByText("Choice 1"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  act(() =>
    client.setQueryData(keys.org("o1").conversation("c1").row(), {
      ...row.conversation,
      deviceId: "other-device",
    }),
  );
  await screen.findByRole("button", { name: "Mode: opaque-0" });
  const before = calls.length;
  await act(async () => pending.reply(json(409, { message: "pending" })));
  expect(screen.queryByText(en.owner.waiting)).toBeNull();
  expect(
    calls.slice(before).filter((c) => c.url === base || c.url === `${org}/conversation-targets`),
  ).toHaveLength(0);
  expect(writes()).toHaveLength(1);
});

it("closes the confirmation when the revision changes without a new device", async () => {
  const { user, writes, client, row } = await setup();
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
  await user.click(await screen.findByText("Choice 4"));
  await screen.findByRole("dialog");
  act(() =>
    client.setQueryData(keys.org("o1").conversation("c1").row(), {
      ...row.conversation,
      external: { ...external(8, "opaque-0") },
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes()).toHaveLength(0);
});

it("reports a conflict even when the refreshed session already advanced", async () => {
  const { user, writes } = await setup({ afterMode: "opaque-3" });
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
  await user.click(await screen.findByText("Choice 1"));
  await screen.findByRole("button", { name: "Mode: Choice 3" });
  expect(await screen.findByText(en.owner.waiting)).toBeTruthy();
  expect(writes()).toHaveLength(1);
});

it("a 409 aborts pre-conflict reads and never lets their late answers replace either refreshed view", async () => {
  const pending = pendingResponse();
  const { user, writes, client } = await setup({ post: pending.post, afterMode: "opaque-3" });
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0" }));
  await user.click(await screen.findByText("Choice 1"));
  await waitFor(() => expect(writes()).toHaveLength(1));
  const row = keys.org("o1").conversation("c1").row();
  const options = keys.org("o1").conversationTargets();
  const signals: AbortSignal[] = [];
  let complete = () => {};
  const blocked = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const old = Promise.allSettled(
    [row, options].map((queryKey) =>
      client.fetchQuery({
        queryKey,
        staleTime: 0,
        queryFn: async ({ signal }) => {
          signals.push(signal);
          await blocked;
          return { expired: true };
        },
      }),
    ),
  );
  await waitFor(() => expect(signals).toHaveLength(2));
  await act(async () => pending.reply(json(409, { message: "pending" })));
  await screen.findByText(en.owner.waiting);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  complete();
  await old;
  expect(client.getQueryData(row)).toMatchObject({
    external: { mode: "opaque-3", modeRevision: 8 },
  });
  expect(client.getQueryData(options)).toEqual(targets());
  expect(writes()).toHaveLength(1);
});

it.each(["before", "after"] as const)(
  "lets the owner explicitly reconfirm a revoked mode %s a conflict",
  async (revoked) => {
    const { user, writes } = await setup({ mode: "opaque-4", afterMode: "opaque-4", revoked });
    if (revoked === "after") {
      await user.click(await screen.findByRole("button", { name: "Mode: Choice 4" }));
      await user.click(await screen.findByText("Choice 1"));
      await screen.findByText(en.owner.waiting);
    }
    const trigger = await screen.findByRole("button", { name: "Mode: Choice 4 (unconfirmed)" });
    await user.click(trigger);
    expect(screen.queryByRole("menuitemradio", { checked: true })).toBeNull();
    const count = revoked === "before" ? 0 : 1;
    expect(writes()).toHaveLength(count);
    await user.click(await screen.findByText("Choice 4"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(writes()).toHaveLength(count + 1));
    expect(bodyOf(writes()[count])).toMatchObject({
      expectedRevision: 7 + count,
      mode: "opaque-4",
    });
  },
);

it("keeps a refused draft and guides the owner until they reconfirm the local mode", async () => {
  const { user, writes } = await setup({
    mode: "opaque-4",
    revoked: "before",
    afterMode: "opaque-4",
    post: () => json(200, { changed: true }),
  });
  const trigger = await screen.findByRole("button", { name: "Mode: Choice 4 (unconfirmed)" });
  sendComposer("keep this");
  await waitFor(() => expect(writes().map((c) => c.url)).toEqual([`${base}/messages`]));
  await screen.findByText(en.chat.reconfirmMode);
  expect(draftText()).toBe("keep this");
  await user.click(trigger);
  await user.click(await screen.findByText("Choice 4"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await screen.findByRole("button", { name: "Mode: Choice 4" });
  await waitFor(() => expect(screen.queryByText(en.chat.reconfirmMode)).toBeNull());
  expect(draftText()).toBe("keep this");
  expect(writes()).toHaveLength(2);
});

const archived = {
  mode: "opaque-4",
  archivedMode: "opaque-4",
  revoked: "before",
  afterMode: "opaque-4",
  post: () => json(200, { changed: true }),
  send: () => json(202, { event: userMsg(1, "resume") }),
} as const;

async function reviewSend() {
  await screen.findByRole("button", { name: /Mode: Choice .*unconfirmed/ });
  sendComposer("resume");
  return within(await screen.findByRole("dialog", { name: en.owner.resumeMode }));
}

it("reviews the archived mode and sends the draft once under the refreshed revision", async () => {
  const { user, writes } = await setup(archived);
  const review = await reviewSend();
  expect(review.getByText(/codex · Choice 4 · ~\/\.capybara/)).toBeTruthy();
  expect(review.getByText(en.owner.yolo)).toBeTruthy();
  expect(review.queryByText(en.owner.restartSession)).toBeNull();
  expect(writes()).toHaveLength(0);
  await user.dblClick(review.getByRole("button", { name: en.owner.confirmSend }));
  await waitFor(() =>
    expect(writes().map((c) => c.url)).toEqual([`${base}/local-mode`, `${base}/messages`]),
  );
  expect(bodyOf(writes()[0])).toMatchObject({ mode: "opaque-4", deviceId, expectedRevision: 7 });
  expect(bodyOf(writes()[1])).toMatchObject({ text: "resume", expectedLocalModeRevision: 8 });
  expect(draftText()).toBe("");
});

it("requires explicit review even for a low-risk archived mode and keeps the cancelled draft", async () => {
  const { user, writes } = await setup({ ...archived, mode: "opaque-1", archivedMode: "opaque-1" });
  const review = await reviewSend();
  expect(review.queryByText(en.owner.yolo)).toBeNull();
  await user.click(review.getByRole("button", { name: en.owner.cancel }));
  expect(writes()).toHaveLength(0);
  expect(draftText()).toBe("resume");
});

it.each([
  { afterMode: "opaque-3" },
  { afterRevision: 9 },
  { post: () => json(409, { message: "pending" }) },
])("keeps the draft if restoration is stale or refused %#", async (change) => {
  const { user, writes } = await setup({ ...archived, ...change });
  const review = await reviewSend();
  await user.click(review.getByRole("button", { name: en.owner.confirmSend }));
  await screen.findByRole("button", { name: /^Mode: Choice [34]$/ });
  expect(writes()).toHaveLength(1);
  expect(draftText()).toBe("resume");
});

it("never sends from a departed conversation when restoration completes", async () => {
  const pending = pendingResponse();
  const { user, writes, navigate } = await setup({ ...archived, post: pending.post });
  const review = await reviewSend();
  await user.click(review.getByRole("button", { name: en.owner.confirmSend }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  await navigate("/chat/c2");
  await waitFor(() => expect(screen.queryByRole("button", { name: /Mode: Choice/ })).toBeNull());
  await act(async () => pending.reply(json(200, { changed: true })));
  expect(writes()).toHaveLength(1);
});

it("keeps the reviewed revision on retry when the server receipt was lost", async () => {
  let attempt = 0;
  const { user, writes } = await setup({
    ...archived,
    send: () => {
      if (++attempt === 1) throw new TypeError("Lost response");
      return archived.send();
    },
  });
  const review = await reviewSend();
  await user.click(review.getByRole("button", { name: en.owner.confirmSend }));
  await user.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(writes()).toHaveLength(3));
  expect(bodyOf(writes()[2])).toEqual(bodyOf(writes()[1]));
  expect(bodyOf(writes()[2])).toMatchObject({ expectedLocalModeRevision: 8 });
});

it("reports stale permissions and keeps the draft if the reviewed revision expires during send", async () => {
  let attempt = 0;
  const { user } = await setup({
    ...archived,
    send: () => {
      if (++attempt === 1)
        return json(409, { error: { code: "conversation.request_closed", message: "closed" } });
      throw new TypeError("Lost response");
    },
  });
  const review = await reviewSend();
  await user.click(review.getByRole("button", { name: en.owner.confirmSend }));
  await screen.findByText(en.owner.stale);
  expect(draftText()).toBe("resume");
  sendComposer();
  await screen.findByText(en.chat.deliveryUnknown);
  expect(screen.queryByText(en.owner.stale)).toBeNull();
});

it("uses an ordinary send after the owner chooses a different mode", async () => {
  const { user, writes } = await setup({ ...archived, afterMode: "opaque-1" });
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 4 (unconfirmed)" }));
  await user.click(await screen.findByText("Choice 1"));
  await screen.findByRole("button", { name: "Mode: Choice 1" });
  sendComposer("resume");
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(bodyOf(writes()[1])).not.toHaveProperty("expectedLocalModeRevision");
});

it.each(["opaque-0", "different", "broken", "removed"])(
  "keeps the draft when the archived option %s is unavailable",
  async (mode) => {
    const { writes } = await setup({ ...archived, mode, archivedMode: mode });
    await screen.findByRole("button", { name: /Mode: .*unconfirmed/ });
    sendComposer("resume");
    await screen.findByText(en.owner.modeUnavailable);
    expect(writes()).toHaveLength(0);
    expect(draftText()).toBe("resume");
  },
);

it("cancels an archived review when the projected option changes", async () => {
  const { client, writes } = await setup(archived);
  await reviewSend();
  act(() => client.setQueryData(keys.org("o1").conversationTargets(), targets(true)));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes()).toHaveLength(0);
  expect(draftText()).toBe("resume");
});

it.each(["archive notification", "refused send"])(
  "reviews the previous mode after an in-place unarchive refresh (%s)",
  async (trigger) => {
    const { row, client, writes } = await setup({ mode: "opaque-4", revoked: "before" });
    await screen.findByRole("button", { name: "Mode: Choice 4 (unconfirmed)" });
    const resumed = { ...external(7, "opaque-4", true), archivedMode: "opaque-4" };
    lastStubRoutes()[`GET ${base}`] = () =>
      json(200, { conversation: { ...row.conversation, external: resumed } });
    if (trigger === "archive notification") {
      act(() => FakeEventSource.instances[0]?.emit("changed", { what: "archived" }));
    } else {
      sendComposer("resume");
      await screen.findByText(en.chat.reconfirmMode);
    }
    await waitFor(() =>
      expect(client.getQueryData(keys.org("o1").conversation("c1").row())).toMatchObject({
        external: resumed,
      }),
    );
    sendComposer(trigger === "refused send" ? "" : "resume");
    await screen.findByRole("dialog", { name: en.owner.resumeMode });
    expect(draftText()).toBe("resume");
    expect(writes()).toHaveLength(trigger === "refused send" ? 1 : 0);
  },
);

it.each([390, 1200])(
  "links to setup and lets the owner choose a mode before startup at %i px",
  async (width) => {
    stubWindowWidth(width);
    const { user, writes } = await setup({
      serviceState: "not_started",
      revoked: "before",
      mode: "opaque-2",
      afterMode: "opaque-2",
      post: () => json(200, { changed: true }),
    });
    expect(
      (await screen.findByRole("link", { name: en.chat.localServiceSetup })).getAttribute("href"),
    ).toContain(`/p/local-agents/agents?view=setup&deviceId=${deviceId}`);
    await screen.findByText(en.chat.localServiceNotStarted);
    await user.click(await screen.findByRole("button", { name: "Mode: Choice 2 (unconfirmed)" }));
    expect(writes()).toHaveLength(0);
    await user.click(await screen.findByText("Choice 2"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await screen.findByRole("button", { name: "Mode: Choice 2" });
    expect(writes()).toHaveLength(1);
    expect(bodyOf(writes()[0])).toMatchObject({ mode: "opaque-2", expectedRevision: 7 });
  },
);

it("explains the previous task stop and disables every mode", async () => {
  const { user, writes } = await setup({ serviceState: "stopping", revoked: "before" });
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0 (unconfirmed)" }));
  await screen.findByText(en.chat.localServiceStopping);
  expect(
    screen.getAllByRole("menuitemradio").every((el) => el.getAttribute("aria-disabled") === "true"),
  ).toBe(true);
  expect(writes()).toHaveLength(0);
});

it("requires an explicit menu choice for a withdrawn mode and shows elevated access consequences", async () => {
  const { user, writes } = await setup({ revoked: "before", mode: "opaque-4" });
  const button = await screen.findByRole("button", { name: "Mode: Choice 4 (unconfirmed)" });
  await user.click(composerBox());
  await user.keyboard("{Shift>}{Tab}{/Shift}");
  expect(writes()).toHaveLength(0);
  await user.click(button);
  expect((await screen.findAllByText(en.owner.yolo)).length).toBeGreaterThan(0);
  expect(writes()).toHaveLength(0);
});

it("links an unconfirmed start to setup without enabling mode changes", async () => {
  const { user, writes } = await setup({ serviceState: "pending", revoked: "before" });
  const link = await screen.findByRole("link", { name: en.chat.localServiceSetup });
  expect(link.getAttribute("href")).toContain(
    `/p/local-agents/agents?view=setup&deviceId=${deviceId}`,
  );
  await user.click(await screen.findByRole("button", { name: "Mode: Choice 0 (unconfirmed)" }));
  expect(
    screen
      .getAllByRole("menuitemradio")
      .every((option) => option.getAttribute("aria-disabled") === "true"),
  ).toBe(true);
  expect(writes()).toHaveLength(0);
});

it.each(["unauthorized", "stop_unconfirmed", "retiring", "retiring_offline"])(
  "explains %s and links to device settings",
  async (serviceState) => {
    const { writes } = await setup({ serviceState, revoked: "before" });
    const link = await screen.findByRole("link", { name: en.chat.localDeviceSettings });
    expect(link.getAttribute("href")).toBe(
      serviceState === "unauthorized" ? `/devices/${deviceId}` : "/devices",
    );
    if (serviceState === "retiring_offline") await screen.findByText(en.chat.localRetiringOffline);
    if (serviceState === "retiring") await screen.findByText(en.chat.localRetiring);
    expect(writes()).toHaveLength(0);
  },
);

it("recovery guidance avoids duplicate service instructions during a review", async () => {
  await setup({ review: true, serviceState: "pending" });
  await screen.findByText("Waiting for your approval to start the local agent service.");
  await screen.findByRole("button", { name: "Mode: Choice 0" });
  expect(screen.queryByText(en.chat.localServicePending)).toBeNull();
});
it("recovery guidance avoids a second stop notice", async () => {
  await setup({ localStop: "online", serviceState: "service_stopping" });
  await screen.findByText(en.chat.external.send.stopOnline);
  await screen.findByRole("button", { name: "Mode: Choice 0" });
  expect(screen.queryByText(en.chat.localServiceShuttingDown)).toBeNull();
});
it("recovery guidance takes priority over reselecting a disabled mode", async () => {
  const { writes } = await setup({ serviceState: "stop_unconfirmed", revoked: "before" });
  await screen.findByText(en.chat.localStopUnconfirmed);
  sendComposer("keep");
  await waitFor(() => expect(writes()).toHaveLength(1));
  await waitFor(() => expect(draftText()).toBe("keep"));
  expect(screen.queryByText(en.chat.reconfirmMode)).toBeNull();
});
it("recovery guidance warns about concurrent writes on every new device route", () => {
  for (const messages of [en, zh]) {
    const chat = messages.chat;
    for (const message of [
      chat.localStopUnconfirmed,
      chat.localRetiring,
      chat.localRetiringOffline,
    ]) {
      expect(message).toMatch(/if permitted|若允许创建设备/i);
      expect(message).toMatch(/same local directory|同一个本地目录/i);
    }
  }
});
