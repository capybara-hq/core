import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, stubApi } from "./support/api";
import { draftText, sendComposer } from "./support/composer";
import { CONV, FakeEventSource, renderChatRoute, snapshotDefaults } from "./support/conversation";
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
function targets(restarting = false) {
  const device = {
    deviceId,
    ready: true,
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
  revision = 7,
  mode = "opaque-0",
  owner = true,
  afterMode,
  revoked,
  post = () => json(409, { message: "pending" }),
}: {
  locale?: "en" | "zh";
  restarting?: boolean;
  revision?: number | null;
  mode?: string;
  owner?: boolean;
  afterMode?: string;
  revoked?: "before" | "after";
  post?: () => Response | Promise<Response>;
} = {}) {
  const row = CONV("c1", {
    accountId: owner ? "a1" : "other",
    kind: "external",
    agentId: null,
    deviceId,
    external: external(revision, mode, revoked === "before"),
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
                external: external(8, afterMode, revoked === "after"),
              },
            }
          : row,
      ),
    [`GET ${base}/events`]: () => json(200, { events: [] }),
    [`GET ${org}/conversation-targets`]: () => json(200, targets(restarting)),
    [`POST ${base}/messages`]: () =>
      json(409, { error: { code: "conversation.request_closed", message: "closed" } }),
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
    await user.click(await screen.findByText("Choice 4"));
    const dialog = await screen.findByRole("dialog");
    const count = revoked === "before" ? 0 : 1;
    expect(writes()).toHaveLength(count);
    await user.click(within(dialog).getByRole("button", { name: en.owner.confirm }));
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
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: en.owner.confirm }));
  await screen.findByRole("button", { name: "Mode: Choice 4" });
  await waitFor(() => expect(screen.queryByText(en.chat.reconfirmMode)).toBeNull());
  expect(draftText()).toBe("keep this");
  expect(writes()).toHaveLength(2);
});
