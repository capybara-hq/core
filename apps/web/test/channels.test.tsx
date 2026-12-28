import { findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { enter } from "./support/input";
import { resetNavigation, router } from "./support/navigation";
import { preloadRoute, renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { fieldOptionLabels, optionValues, pickOption } from "./support/select";
import { expectNoFirstPaintFetch } from "./support/server";
import { NOT_READY } from "./support/shell";
import { stubMobileTouch, stubPointer } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

type RenderOpts = Parameters<typeof renderRouteWithCache>[2];
const newPath = (query: Record<string, string> = {}) => {
  const qs = new URLSearchParams(query).toString();
  return qs === "" ? "/channels/new" : `/channels/new?${qs}`;
};
/** The pages as a first load: the layout prefetches from the latest `stubApi` routes. */
const renderList = (opts: RenderOpts = {}) =>
  renderRouteWithCache("/channels", lastStubRoutes(), opts);
const renderNew = (opts: RenderOpts & { query?: Record<string, string> } = {}) => {
  const { query, ...rest } = opts;
  return renderRouteWithCache(newPath(query), lastStubRoutes(), rest);
};
const renderDetail = (opts: RenderOpts = {}) =>
  renderRouteWithCache("/channels/ch1", lastStubRoutes(), opts);

/** Lets pending reads and effects run (a read after mount would show up in the calls). */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

const msgs = { zh, en } as const;
const BASE = "/api/v1/orgs/o1";
const SCHEMA = {
  type: "object",
  properties: {
    platformUrl: { type: "string", format: "uri" },
    appId: { type: "string", minLength: 1 },
    tenant: { type: "string", default: "t1" },
    appSecret: { type: "string", minLength: 1, "x-secret": true },
    webhookToken: { type: "string", "x-secret": true },
  },
  required: ["platformUrl", "appId", "appSecret"],
};
const AGENTS = [
  {
    id: "ag1",
    orgId: "o1",
    visibility: "org",
    currentVersion: 1,
    definition: { name: "Helper", instructions: "", model: { provider: "p", model: "m" } },
    updatedAt: "2026-10-01T00:00:00Z",
  },
];
const CHANNEL = {
  id: "ch1",
  orgId: "o1",
  plugin: "fake-im",
  name: "Acme Bot",
  agentId: "ag1",
  unboundPolicy: "bind",
  status: "error",
  inboundMode: "long_connection",
  processDisplay: null,
  webhookSupported: true,
  webhookUrl: "https://hooks.example/channels/webhook/ch1",
  lastError: "connect failed with status 503",
  hasError: true,
  botUserId: "bot-cli_acme",
  tenantId: "t1",
  config: { platformUrl: "http://im.test", appId: "cli_acme", tenant: "t1" },
  secrets: [
    { path: "appSecret", set: true },
    { path: "webhookToken", set: false },
  ],
  createdBy: "a1",
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-10-01T00:00:00Z",
};
const PLUGINS = [
  {
    plugin: "fake-im",
    version: "0.1.0",
    enabled: true,
    configurable: true,
    permissions: [
      {
        category: "provides",
        sensitive: false,
        items: ["channel@1", "directory@1"],
        entries: [
          { value: "channel@1", sensitive: false },
          { value: "directory@1", sensitive: false },
        ],
      },
    ],
    provides: ["channel@1", "directory@1"],
  },
  {
    plugin: "todo",
    version: "0.1.0",
    enabled: true,
    configurable: false,
    permissions: [
      {
        category: "tools",
        sensitive: true,
        items: ["todo_add"],
        entries: [{ value: "todo_add", sensitive: true, reason: "tools" }],
      },
    ],
    provides: [],
  },
  {
    plugin: "slack",
    version: "0.1.0",
    enabled: false,
    configurable: false,
    permissions: [
      {
        category: "provides",
        sensitive: false,
        items: ["channel@1"],
        entries: [{ value: "channel@1", sensitive: false }],
      },
    ],
    provides: ["channel@1"],
  },
];

// The routes' page modules load outside the 5 s per-test timeout: the first test rendering a
// route does not pay Vite's cold transform under parallel load (issue #1582).
beforeAll(() => preloadRoute("/channels", "/channels/ch1", "/channels/new"));

beforeEach(() => resetNavigation("/channels"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const proxiedLark = {
  ...CHANNEL,
  plugin: "lark",
  status: "active",
  lastError: "socket_address_unpinned",
};
const proxyRemedies = [
  ["en", /outbound proxy.*Switch to Webhook/],
  ["zh", /出站代理.*请改用 Webhook/],
] as const;

describe("渠道连接列表（ListPage）", () => {
  it.each(proxyRemedies)(
    "shows the Lark proxy remedy on the connection card (%s)",
    async (locale, remedy) => {
      stubApi({
        [`GET ${BASE}/channels`]: () => json(200, { channels: [proxiedLark] }),
        [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      });
      await renderList({ locale });
      expect((await screen.findByText(/socket_address_unpinned/)).textContent).toMatch(remedy);
    },
  );

  it.each(["zh", "en"] as const)("列出连接、agent 名与状态；点一行进详情（%s）", async (locale) => {
    const m = msgs[locale].channels;
    stubApi({
      [`GET ${BASE}/channels`]: () => json(200, { channels: [CHANNEL] }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
    });
    const { container } = await renderList({ locale });
    expect(container.querySelector('[data-template="ListPage"]')).not.toBeNull();
    const list = await screen.findByRole("list", { name: m.title });
    const row = await within(list).findByRole("listitem");
    expect(within(row).getByText(/Helper/)).toBeTruthy();
    expect(within(row).getByText(`${m.status.error}`)).toBeTruthy();
    expect(within(row).getByText("connect failed with status 503")).toBeTruthy();
    expect(screen.getByRole("link", { name: m.new }).getAttribute("href")).toBe("/channels/new");
    expect(within(row).getByRole("link", { name: "Acme Bot" }).getAttribute("href")).toBe(
      "/channels/ch1",
    );
    // A tab only when it holds something different from "all": one failing channel of one.
    expect(screen.queryByRole("link", { name: new RegExp(m.tabs.error) })).toBeNull();
  });
});

describe("the channels page is a card list (maintainer decision 2026-11-08)", () => {
  const ICON = `${BASE}/catalog/item1/icon?v=1.0.0`;
  const SLACK = {
    ...CHANNEL,
    id: "ch2",
    plugin: "slack",
    pluginDisplayName: { zh: "Slack 中文", en: "Slack" },
    pluginIcon: ICON,
    name: "Support",
    unboundPolicy: "anonymous",
    status: "active",
    lastError: null,
    hasError: false,
  };

  it.each(["zh", "en"] as const)(
    "a card per connection: icon, name link, platform, agent, unbound mode, state (%s)",
    async (locale) => {
      const m = msgs[locale].channels;
      stubApi({
        [`GET ${BASE}/channels`]: () => json(200, { channels: [CHANNEL, SLACK] }),
        [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      });
      const { container } = await renderList({ locale });
      const grid = await screen.findByRole("list", { name: m.title });
      expect(grid.getAttribute("data-part")).toBe("card-grid");
      const cards = within(grid).getAllByRole("listitem");
      expect(cards).toHaveLength(2);
      const card = cards[1] as HTMLElement;
      expect(card.getAttribute("data-part")).toBe("object-card");
      // the name is the card's one link, to the detail
      expect(within(card).getByRole("link", { name: "Support" }).getAttribute("href")).toBe(
        "/channels/ch2",
      );
      // the plugin's icon, decorative, on the org's icon route
      const img = card.querySelector('img[data-part="mark-image"]');
      expect(img?.getAttribute("src")).toBe(ICON);
      expect(img?.getAttribute("alt")).toBe("");
      // the platform's display name in the page locale, never the plugin id chip
      expect(within(card).getByText(locale === "zh" ? "Slack 中文" : "Slack")).toBeTruthy();
      expect(within(card).queryByText("slack")).toBeNull();
      expect(within(card).getByText(new RegExp(`Helper · ${m.policy.anonymous}`))).toBeTruthy();
      const state = card.querySelector('[data-part="object-card-state"]');
      expect(state?.textContent).toBe(m.status.active);
      expect(state?.getAttribute("data-tone")).toBe("ok");
      // one box per card on the page ground
      expect(findNestedBoxes(container)).toEqual([]);
    },
  );

  it("a connection without an icon (or whose icon fails) draws its name's initial; a failing one says why", async () => {
    stubApi({
      [`GET ${BASE}/channels`]: () => json(200, { channels: [CHANNEL, SLACK] }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
    });
    await renderList({ locale: "en" });
    const grid = await screen.findByRole("list", { name: en.channels.title });
    const [bare, slack] = within(grid).getAllByRole("listitem") as HTMLElement[];
    const mark = (c: HTMLElement | undefined) =>
      c?.querySelector('[data-part="object-card-avatar"]') as HTMLElement;
    expect(mark(bare).querySelector("img")).toBeNull();
    expect(mark(bare).textContent).toBe("A");
    // the failing connection: its last error, the platform (the plugin id without a display name)
    // leading the meta, and the fail state
    expect(within(bare as HTMLElement).getByText("connect failed with status 503")).toBeTruthy();
    expect(within(bare as HTMLElement).getByText(/fake-im · Helper/)).toBeTruthy();
    fireEvent.error(mark(slack).querySelector("img") as HTMLImageElement);
    expect(mark(slack).textContent).toBe("S");
  });

  it("the empty state and 新建渠道 stay; loading draws skeleton cards", async () => {
    stubApi({
      [`GET ${BASE}/channels`]: () => json(200, { channels: [] }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
    });
    await renderList({ locale: "zh" });
    expect(await screen.findByText(zh.channels.empty)).toBeTruthy();
    expect(screen.getByRole("link", { name: zh.channels.new }).getAttribute("href")).toBe(
      "/channels/new",
    );
    cleanup();
    await renderRouteEmptyCache("/channels", {
      [`GET ${BASE}/channels`]: () => new Promise<Response>(() => {}),
      [`GET ${BASE}/agents`]: () => new Promise<Response>(() => {}),
    });
    const busy = await vi.waitFor(() => {
      const el = document.querySelector('[data-part="card-grid"][aria-busy="true"]');
      if (el === null) throw new Error("no grid yet");
      return el;
    });
    expect(busy.querySelectorAll('[data-part="object-card"][data-skeleton="true"]').length).toBe(6);
  });
});

describe("新建渠道连接（FormPage）", () => {
  it("只列已启用的渠道插件：the form page offers the enabled channel plugins only", async () => {
    const _calls = stubApi({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      [`GET ${BASE}/channels/schema/fake-im`]: () =>
        json(200, { plugin: "fake-im", schema: SCHEMA }),
      [`POST ${BASE}/channels`]: (c) =>
        json(201, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
    });
    const { container } = await renderNew();
    expect(container.querySelector('[data-template="FormPage"]')).not.toBeNull();
    const pluginSelect = await screen.findByRole("combobox", {
      name: new RegExp(`^${en.channels.form.pluginLabel}`),
    });
    // todo offers no channel and slack is not enabled
    expect(await optionValues(pluginSelect)).toEqual(["", "fake-im"]);
  });

  it("按 schema 填表 → POST channels，密钥随创建提交", async () => {
    const calls = stubApi({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      [`GET ${BASE}/channels/schema/fake-im`]: () =>
        json(200, { plugin: "fake-im", schema: SCHEMA }),
      [`POST ${BASE}/channels`]: (c) =>
        json(201, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
    });
    await renderNew();
    const f = en.channels.form;
    const pluginSelect = await screen.findByRole("combobox", {
      name: new RegExp(`^${f.pluginLabel}`),
    });
    const user = userEvent.setup();
    await pickOption(pluginSelect, "fake-im", user);
    await enter(
      user,
      screen.getByRole("textbox", { name: new RegExp(`^${f.nameLabel}`) }),
      "Acme Bot",
    );
    await enter(
      user,
      await screen.findByRole("textbox", { name: /^platformUrl/ }),
      "http://im.test",
    );
    await enter(user, screen.getByRole("textbox", { name: /^appId/ }), "cli_acme");
    await enter(user, screen.getByLabelText(/^appSecret/), "acme-secret");
    await pickOption(
      screen.getByRole("combobox", { name: new RegExp(`^${f.agentLabel}`) }),
      "ag1",
      user,
    );
    await user.click(
      screen.getByRole("radio", { name: new RegExp(`^${en.channels.policy.anonymous}`) }),
    );
    await user.click(screen.getByRole("button", { name: f.submit }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/channels/ch1"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      plugin: "fake-im",
      name: "Acme Bot",
      agentId: "ag1",
      config: {
        platformUrl: "http://im.test",
        appId: "cli_acme",
        tenant: "t1",
        appSecret: "acme-secret",
      },
      unboundPolicy: "anonymous",
      // no guide with modes: the default mode, sent as such
      inboundMode: "long_connection",
    });
  });

  it("缺必填时不提交并标出错误；平台拒绝凭据（channel.verify_failed）显示译文", async () => {
    const calls = stubApi({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      [`GET ${BASE}/channels/schema/fake-im`]: () =>
        json(200, { plugin: "fake-im", schema: SCHEMA }),
      [`POST ${BASE}/channels`]: () =>
        json(502, { error: { code: "channel.verify_failed", message: "x" } }),
    });
    await renderNew({ locale: "zh" });
    const f = zh.channels.form;
    const user = userEvent.setup();
    // a create form: focus on the first field, no 没有未保存的修改, the primary disabled until valid
    const pluginSelect = await screen.findByRole("combobox", {
      name: new RegExp(`^${f.pluginLabel}`),
    });
    expect(document.activeElement).toBe(pluginSelect);
    expect(screen.queryByText("没有未保存的修改")).toBeNull();
    const submit = screen.getByRole("button", { name: f.submit }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(submit);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);

    await pickOption(
      screen.getByRole("combobox", { name: new RegExp(`^${f.pluginLabel}`) }),
      "fake-im",
      user,
    );
    await enter(user, screen.getByRole("textbox", { name: new RegExp(`^${f.nameLabel}`) }), "Bot");
    await enter(
      user,
      await screen.findByRole("textbox", { name: /^platformUrl/ }),
      "http://im.test",
    );
    await enter(user, screen.getByRole("textbox", { name: /^appId/ }), "cli");
    await enter(user, screen.getByLabelText(/^appSecret/), "bad-secret");
    await pickOption(
      screen.getByRole("combobox", { name: new RegExp(`^${f.agentLabel}`) }),
      "ag1",
      user,
    );
    expect(submit.disabled).toBe(false);
    await user.click(submit);
    expect(await screen.findByText(`${zh.errors.channel.verify_failed}`)).toBeTruthy();
  });

  it("a channel extension that is off: only the empty state pointing at its extension page, no form", async () => {
    stubApi({
      [`GET ${BASE}/extensions`]: () =>
        json(200, { extensions: [{ ...PLUGINS[0], enabled: false }, PLUGINS[1]] }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
    });
    const { container } = await renderNew({ locale: "zh" });
    const f = zh.channels.form;
    expect(f.noExtensions).toBe("先启用一个渠道扩展。");
    const empty = container.querySelector('[data-part="empty-state"]') as HTMLElement;
    expect(empty.textContent).toContain(f.noExtensions);
    // the one channel extension's page on the Plugins surface (no canonical plugin here)
    expect(within(empty).getByRole("link", { name: f.openExtensions }).getAttribute("href")).toBe(
      "/plugins/extensions/fake-im",
    );
    // no form: no fields, no action row, no 新建渠道
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: f.submit })).toBeNull();
    expect(container.querySelector('[data-part="action-row"]')).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: f.title })).toBeTruthy();
  });

  it.each(["zh", "en"] as const)(
    "no channel extension at all (%s): a super admin gets the plugin market, an org admin is told to ask one (#1226)",
    async (locale) => {
      const f = msgs[locale].channels.form;
      const routes = {
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [PLUGINS[1]] }),
        [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      };
      stubApi(routes);
      const { container } = await renderNew({ locale });
      let empty = container.querySelector('[data-part="empty-state"]') as HTMLElement;
      expect(empty.textContent).toContain(f.noChannelPluginSuperAdmin);
      expect(within(empty).getByRole("link", { name: f.openMarket }).getAttribute("href")).toBe(
        "/admin/marketplace",
      );
      expect(within(empty).queryByRole("link", { name: f.openExtensions })).toBeNull();
      cleanup();
      stubApi(routes);
      const orgAdmin = { ...ME, account: { ...ME.account, isSuperAdmin: false } };
      const again = await renderNew({ locale, me: orgAdmin });
      empty = again.container.querySelector('[data-part="empty-state"]') as HTMLElement;
      expect(empty.textContent).toContain(f.noChannelPluginAskSuperAdmin);
      expect(within(empty).queryByRole("link")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
    },
  );
});

describe("the channel form opened from an agent page", () => {
  const fill = async (user: ReturnType<typeof userEvent.setup>, agentPreset: boolean) => {
    await pickOption(
      await screen.findByRole("combobox", { name: new RegExp(`^${en.channels.form.pluginLabel}`) }),
      "fake-im",
      user,
    );
    await enter(
      user,
      screen.getByRole("textbox", { name: new RegExp(`^${en.channels.form.nameLabel}`) }),
      "Bot",
    );
    await enter(
      user,
      await screen.findByRole("textbox", { name: /^platformUrl/ }),
      "http://im.test",
    );
    await enter(user, screen.getByRole("textbox", { name: /^appId/ }), "cli");
    await enter(user, screen.getByLabelText(/^appSecret/), "secret");
    if (!agentPreset) {
      await pickOption(
        screen.getByRole("combobox", { name: new RegExp(`^${en.channels.form.agentLabel}`) }),
        "ag1",
        user,
      );
    }
  };
  const routes = () =>
    stubApi({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      [`GET ${BASE}/channels/schema/fake-im`]: () =>
        json(200, { plugin: "fake-im", schema: SCHEMA }),
      [`POST ${BASE}/channels`]: (c) =>
        json(201, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
    });

  it("?agentId= presets the agent and saving returns to ?returnTo=", async () => {
    const calls = routes();
    await renderNew({ query: { agentId: "ag1", returnTo: "/agents/ag1" } });
    const user = userEvent.setup();
    await fill(user, true);
    const agent = screen.getByRole("combobox", {
      name: new RegExp(`^${en.channels.form.agentLabel}`),
    }) as HTMLButtonElement;
    expect(agent.value).toBe("ag1");
    await user.click(screen.getByRole("button", { name: en.channels.form.submit }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/agents/ag1"));
    expect((bodyOf(calls.find((c) => c.method === "POST")) as { agentId: string }).agentId).toBe(
      "ag1",
    );
  });

  it("?platform= preselects an enabled channel extension and ignores any other", async () => {
    routes();
    await renderNew({ query: { platform: "fake-im" } });
    const pick = () =>
      screen.getByRole("combobox", {
        name: new RegExp(`^${en.channels.form.pluginLabel}`),
      }) as HTMLButtonElement;
    await screen.findByRole("textbox", { name: /^platformUrl/ });
    expect(pick().value).toBe("fake-im");
    cleanup();
    routes();
    await renderNew({ query: { platform: "not-a-channel" } });
    await screen.findByRole("combobox", { name: new RegExp(`^${en.channels.form.pluginLabel}`) });
    expect(pick().value).toBe("");
    expect(screen.getByText(en.channels.form.pickPluginFirst)).toBeTruthy();
  });

  it.each(["//evil.example/x", "https://evil.example", "agents/ag1", "/a\\b"])(
    "a returnTo that is not a same-origin relative path (%s) is ignored",
    async (bad) => {
      routes();
      await renderNew({ query: { agentId: "ag1", returnTo: bad } });
      const user = userEvent.setup();
      await fill(user, true);
      await user.click(screen.getByRole("button", { name: en.channels.form.submit }));
      await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/channels/ch1"));
    },
  );
});

describe("渠道连接详情（DetailPage）", () => {
  const routes = (extra: Record<string, Parameters<typeof stubApi>[0][string]> = {}) =>
    stubApi({
      [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: CHANNEL }),
      [`GET ${BASE}/channels/schema/fake-im`]: () =>
        json(200, { plugin: "fake-im", schema: SCHEMA }),
      [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
      ...extra,
    });

  it("概览：状态与最近错误；停用 → PATCH status", async () => {
    const calls = routes({
      [`PATCH ${BASE}/channels/ch1`]: (c) =>
        json(200, {
          channel: { ...CHANNEL, ...(bodyOf(c) as object), lastError: null, hasError: false },
        }),
    });
    const { container } = await renderDetail();
    expect(container.querySelector('[data-template="DetailPage"]')).not.toBeNull();
    const d = en.channels.detail;
    expect(await screen.findByText("connect failed with status 503")).toBeTruthy();
    // the facts are the column's first block (no right pane); the extension is the head's count
    expect(screen.queryByRole("complementary")).toBeNull();
    const facts = container.querySelector('[data-part="detail-facts"]') as HTMLElement;
    expect(container.querySelector('[data-part="content"]')?.firstElementChild).toBe(facts);
    expect(facts.querySelectorAll('[data-part="key-value-row"]')).toHaveLength(5);
    expect(within(facts).getByText("bot-cli_acme")).toBeTruthy();
    expect(within(facts).queryByText("fake-im")).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: d.disable }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ status: "disabled" });
    expect(await screen.findByRole("button", { name: d.enable })).toBeTruthy();
    expect(screen.getByText(d.noError)).toBeTruthy();
  });

  it.each(proxyRemedies)(
    "explains how to restore Lark inbound in the connection status (%s)",
    async (locale, remedy) => {
      routes({
        [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: proxiedLark }),
        [`GET ${BASE}/channels/schema/lark`]: () => json(200, { plugin: "lark", schema: SCHEMA }),
      });
      await renderDetail({ locale });
      expect((await screen.findByText(/socket_address_unpinned/)).textContent).toMatch(remedy);
    },
  );

  it.each([true, false])(
    "shows refused event totals and the last refusal even after recovery (degraded %s)",
    async (degraded) => {
      routes({
        [`GET ${BASE}/channels/ch1`]: () =>
          json(200, {
            channel: {
              ...CHANNEL,
              status: "active",
              lastError: degraded ? "event_refused_shape" : null,
              hasError: degraded,
              consumedEvents: {
                count: 17,
                reason: "event_refused_shape",
                lastSeen: "2026-12-01T08:00:00.000Z",
                degraded,
              },
            },
          }),
      });
      await renderDetail();
      expect(await screen.findByText("Refused events")).toBeTruthy();
      expect(screen.getByText("17")).toBeTruthy();
      expect(screen.getByText("Last refusal")).toBeTruthy();
      expect(
        screen.getAllByText(degraded ? "Degraded" : en.channels.status.active).length,
      ).toBeGreaterThan(0);
    },
  );

  it("an active connection with a last error reads failing in its status marks", async () => {
    routes({
      [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: { ...CHANNEL, status: "active" } }),
    });
    const { container } = await renderDetail();
    await screen.findByText("connect failed with status 503");
    // the facts row and the status card's head
    const marks = [...container.querySelectorAll("[data-status]")];
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) {
      expect(mark.getAttribute("data-status")).toBe("failed");
      expect(mark.textContent).toContain(en.channels.status.error);
    }
  });

  it("inbound mode: switching to webhook shows the callback URL and PATCHes inboundMode", async () => {
    const calls = routes({
      [`PATCH ${BASE}/channels/ch1`]: (c) =>
        json(200, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
    });
    await renderDetail();
    const d = en.channels.detail;
    const user = userEvent.setup();
    const save = await screen.findByRole("button", { name: d.saveInbound });
    expect(save).toHaveProperty("disabled", true);
    expect(screen.queryByText(CHANNEL.webhookUrl)).toBeNull();
    await user.click(
      screen.getByRole("radio", { name: new RegExp(`^${en.channels.inboundMode.webhook}`) }),
    );
    // a CopyField: the label names the code line holding the address
    const url = screen.getByRole("group", { name: d.callbackUrl });
    expect(url.querySelector("code")?.textContent).toBe(CHANNEL.webhookUrl);
    expect(within(url).getByRole("button", { name: "Copy" })).toBeTruthy();
    await user.click(save);
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ inboundMode: "webhook" }),
    );
    expect(await screen.findByText(d.inboundSaved)).toBeTruthy();
  });

  it("inbound mode: no switch without plugin support or webhook base URL", async () => {
    const d = en.channels.detail;
    routes({
      [`GET ${BASE}/channels/ch1`]: () =>
        json(200, { channel: { ...CHANNEL, webhookSupported: false, webhookUrl: null } }),
    });
    await renderDetail();
    expect(await screen.findByText(d.inboundUnsupported)).toBeTruthy();
    expect(screen.queryByRole("button", { name: d.saveInbound })).toBeNull();
    cleanup();
    routes({
      [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: { ...CHANNEL, webhookUrl: null } }),
    });
    await renderDetail();
    expect(await screen.findByText(d.inboundNoBaseUrl)).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: d.inboundLabel })).toBeNull();
    expect(screen.queryByText(`! ${d.webhookNoUrlWarning}`)).toBeNull();
    cleanup();
    // In webhook mode without a base URL: a warning, and the switch back stays available
    routes({
      [`GET ${BASE}/channels/ch1`]: () =>
        json(200, { channel: { ...CHANNEL, inboundMode: "webhook", webhookUrl: null } }),
    });
    await renderDetail();
    expect(await screen.findByText(`! ${d.webhookNoUrlWarning}`)).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: d.inboundLabel })).toBeTruthy();
  });

  it("凭据：已设置的密钥只显示「已设置」；替换 appSecret、其余密钥省略 → PATCH config", async () => {
    const calls = routes({
      [`PATCH ${BASE}/channels/ch1`]: () => json(200, { channel: CHANNEL }),
    });
    await renderDetail();
    const d = en.channels.detail;
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: d.tabs.credentials }));
    const secret = screen.getByLabelText(/^appSecret/) as HTMLInputElement;
    expect(secret.placeholder).toBe(en.configForm.secretSet);
    const save = screen.getByRole("button", { name: d.saveCredentials });
    expect(save).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("button", { name: "Replace appSecret" }));
    await enter(user, secret, "rotated-secret");
    await user.click(save);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      config: {
        platformUrl: "http://im.test",
        appId: "cli_acme",
        tenant: "t1",
        appSecret: "rotated-secret",
      },
    });
  });

  // Channel inbound mode fields spec §5: fields with x-ui.inboundModes follow the mode
  const MODE_SCHEMA = {
    ...SCHEMA,
    properties: {
      ...SCHEMA.properties,
      webhookToken: { type: "string", "x-secret": true, "x-ui": { inboundModes: ["webhook"] } },
    },
  };

  it("凭据: a field of another inbound mode is not drawn", async () => {
    routes({
      [`GET ${BASE}/channels/schema/fake-im`]: () =>
        json(200, { plugin: "fake-im", schema: MODE_SCHEMA }),
    });
    await renderDetail();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: en.channels.detail.tabs.credentials }));
    expect(screen.getByLabelText(/^appSecret/)).toBeTruthy();
    expect(screen.queryByLabelText(/^webhookToken/)).toBeNull();
  });

  it("inbound mode: switching to a mode asks for its missing fields and saves them with it", async () => {
    const calls = routes({
      [`GET ${BASE}/channels/schema/fake-im`]: () =>
        json(200, { plugin: "fake-im", schema: MODE_SCHEMA }),
      [`GET ${BASE}/channels/ch1`]: () =>
        json(200, {
          channel: {
            ...CHANNEL,
            secrets: [
              { path: "appSecret", set: true },
              { path: "webhookToken", set: false },
            ],
          },
        }),
      [`PATCH ${BASE}/channels/ch1`]: (c) =>
        json(200, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
    });
    await renderDetail();
    const d = en.channels.detail;
    const user = userEvent.setup();
    const save = await screen.findByRole("button", { name: d.saveInbound });
    expect(screen.queryByLabelText(/^webhookToken/)).toBeNull();
    await user.click(
      screen.getByRole("radio", { name: new RegExp(`^${en.channels.inboundMode.webhook}`) }),
    );
    const token = await screen.findByLabelText(/^webhookToken/);
    expect(save).toHaveProperty("disabled", true);
    await enter(user, token, "hook-secret");
    await vi.waitFor(() => expect(save).toHaveProperty("disabled", false));
    await user.click(save);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      inboundMode: "webhook",
      config: {
        platformUrl: "http://im.test",
        appId: "cli_acme",
        tenant: "t1",
        webhookToken: "hook-secret",
      },
    });
  });

  it("设置：改 agent 与策略只提交改动项；删除需输入名称确认", async () => {
    const calls = routes({
      [`PATCH ${BASE}/channels/ch1`]: (c) =>
        json(200, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
      [`DELETE ${BASE}/channels/ch1`]: () => new Response(null, { status: 204 }),
    });
    await renderDetail();
    const d = en.channels.detail;
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: d.tabs.settings }));
    await user.click(
      screen.getByRole("radio", { name: new RegExp(`^${en.channels.policy.anonymous}`) }),
    );
    await user.click(screen.getByRole("button", { name: d.save }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
        unboundPolicy: "anonymous",
      }),
    );
    await user.click(screen.getByRole("button", { name: d.delete }));
    const dialog = await screen.findByRole("dialog");
    await enter(user, within(dialog).getByRole("textbox"), "Acme Bot");
    await user.click(within(dialog).getByRole("button", { name: d.delete }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/channels"));
    expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("saves the process setting", async () => {
    const calls = routes({
      [`PATCH ${BASE}/channels/ch1`]: (c) =>
        json(200, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
    });
    await renderDetail();
    const d = en.channels.detail;
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: d.tabs.settings }));
    // no setting yet: the default, explained by the hint
    expect(screen.getByText(en.channels.processDisplayHint)).toBeTruthy();
    const select = screen.getByRole("combobox", { name: en.channels.processDisplayLabel });
    expect(select.textContent).toContain(en.channels.processDisplay.default);
    await pickOption(select, en.channels.processDisplay.off, user);
    await user.click(screen.getByRole("button", { name: d.save }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ processDisplay: "off" }),
    );
    // back to the default clears the setting
    await pickOption(
      await screen.findByRole("combobox", { name: en.channels.processDisplayLabel }),
      en.channels.processDisplay.default,
      user,
    );
    await user.click(screen.getByRole("button", { name: d.save }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.filter((c) => c.method === "PATCH")[1])).toEqual({
        processDisplay: null,
      }),
    );
  });
});

describe("the channel pages read from the query cache (web query cache spec §3)", () => {
  const _MEMBER = {
    ...ME,
    account: { ...ME.account, id: "m1", isSuperAdmin: false },
    memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
  };
  const GUEST = {
    ...ME,
    account: { ...ME.account, isSuperAdmin: false },
    memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "guest" }],
  };
  const routes = {
    [`GET ${BASE}/channels`]: () => json(200, { channels: [CHANNEL] }),
    [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: CHANNEL }),
    [`GET ${BASE}/channels/schema/fake-im`]: () => json(200, { plugin: "fake-im", schema: SCHEMA }),
    [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
  };
  const template = (name: string) => document.querySelector(`[data-template="${name}"]`);

  it("/channels: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/channels", routes);
    expect(screen.getByText(/Helper/)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/channels: agent names the kernel fails fall back to the id", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/channels", {
      ...routes,
      [`GET ${BASE}/agents`]: () => json(500, { error: { code: "internal" } }),
    });
    expect(screen.getByText(new RegExp(CHANNEL.agentId))).toBeTruthy();
    await settle();
    // a section that failed on the first load is not read again on mount
    expect(browser).toEqual([]);
  });

  it("/channels/new: a first render from the hydrated cache makes no browser read; the preset from searchParams; it is a setup step", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(newPath({ agentId: "ag1" }), routes, { readiness: NOT_READY });
    expect(
      (
        screen.getByRole("combobox", {
          name: new RegExp(`^${en.channels.form.agentLabel}`),
        }) as HTMLButtonElement
      ).value,
    ).toBe("ag1");
    expect(
      fieldOptionLabels(
        screen.getByRole("combobox", { name: new RegExp(`^${en.channels.form.pluginLabel}`) }),
      ),
    ).toContain("fake-im");
    await settle();
    expect(browser).toEqual([]);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("/channels/<id>: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    const { client } = await renderRouteWithCache("/channels/ch1", routes);
    expect(screen.getByRole("heading", { level: 1, name: CHANNEL.name })).toBeTruthy();
    expect(screen.getByText("Helper")).toBeTruthy();
    // the schema (the `then` step) is in the hydrated cache too
    expect(client.getQueryData(["org", "o1", "channelSchema", "fake-im"])).toEqual(SCHEMA);
    await settle();
    expect(browser).toEqual([]);
  });

  it("/channels/<id>: a connection the kernel does not find is the not-found state in the shell", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/channels/ch1", {
      ...routes,
      [`GET ${BASE}/channels/ch1`]: () =>
        json(404, { error: { code: "channel.not_found", message: "x" } }),
    });
    expect(screen.getByRole("heading", { level: 1, name: en.notFound.title })).toBeTruthy();
  });

  it.each([
    ["/channels", "ListPage", "Acme Bot"],
    ["/channels/new", "FormPage", "fake-im"],
    ["/channels/ch1", "DetailPage", "Acme Bot"],
  ])(
    "%s: an empty cache shows the template's loading state, then the data",
    async (path, name, text) => {
      let release: () => void = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      const later = (body: unknown) => async () => {
        await held;
        return json(200, body);
      };
      await renderRouteEmptyCache(path, {
        [`GET ${BASE}/channels`]: later({ channels: [CHANNEL] }),
        [`GET ${BASE}/channels/ch1`]: later({ channel: CHANNEL }),
        [`GET ${BASE}/channels/schema/fake-im`]: later({ plugin: "fake-im", schema: SCHEMA }),
        [`GET ${BASE}/agents`]: later({ agents: AGENTS }),
        [`GET ${BASE}/extensions`]: later({ extensions: PLUGINS }),
      });
      const page = await vi.waitFor(() => {
        const el = template(name);
        if (el === null) throw new Error("no page yet");
        return el as HTMLElement;
      });
      expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
      expect(screen.queryAllByText(text, { exact: false })).toEqual([]);
      await act(async () => release());
      expect(await screen.findAllByText(text, { exact: false })).not.toHaveLength(0);
      await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
      expect(page).toBeTruthy();
    },
  );

  it.each([
    [
      "/channels/new",
      "FormPage",
      (page: HTMLElement) => {
        // the policy section's two card radios and the config section's one-line hint
        expect(page.querySelectorAll('[data-part="loading-radio"]')).toHaveLength(2);
        const config = page.querySelectorAll('[data-part="form-section"]')[1] as HTMLElement;
        expect(
          within(config).getByRole("heading", { name: en.channels.form.configSection }),
        ).toBeTruthy();
        expect(config.querySelectorAll('[data-part="loading-field"]')).toHaveLength(0);
        expect(config.querySelectorAll('[data-part="skeleton-text"]')).toHaveLength(1);
      },
    ],
    [
      "/channels/ch1",
      "DetailPage",
      (page: HTMLElement) => {
        // the facts block's five rows, first in the one column (no right pane)
        expect(page.querySelector(".cb-body-inspector")).toBeNull();
        const facts = page.querySelector('[data-part="detail-facts"]') as HTMLElement;
        expect(page.querySelector('[data-part="content"]')?.firstElementChild).toBe(facts);
        expect(facts.querySelectorAll('[data-part="key-value-row"]')).toHaveLength(5);
      },
    ],
  ] as const)("%s: the loading state has the loaded page's shape", async (path, name, check) => {
    const never = () => new Promise<Response>(() => {});
    await renderRouteEmptyCache(path, {
      [`GET ${BASE}/channels`]: never,
      [`GET ${BASE}/channels/ch1`]: never,
      [`GET ${BASE}/channels/schema/fake-im`]: never,
      [`GET ${BASE}/agents`]: never,
      [`GET ${BASE}/extensions`]: never,
    });
    const page = await vi.waitFor(() => {
      const el = template(name);
      if (el === null) throw new Error("no page yet");
      return el as HTMLElement;
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    check(page);
  });

  it.each([
    // every channel page is a setup step (acceptance 2026-11-07): connecting a channel opens them
    ["/channels", true],
    ["/channels/new", true],
    ["/channels/ch1", true],
  ] as const)(
    "%s: a guest gets no access and nothing is read; no org renders nothing; setup",
    async (path, step) => {
      const guest = await renderRouteWithCache(path, routes, { me: GUEST });
      expect(new Set(guest.calls.map((c) => c.url))).toEqual(
        new Set(["/api/v1/me", `${BASE}/readiness`]),
      );
      expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
      cleanup();
      const none = await renderRouteWithCache(path, routes, { me: { ...ME, currentOrgId: null } });
      expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
      expect(document.body.textContent).toBe("");
      cleanup();
      expectNoFirstPaintFetch();
      await renderRouteWithCache(path, routes, { readiness: NOT_READY });
      if (step) {
        await settle();
        expect(router.replace).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
      }
    },
  );
});

describe("members and channels (workspace nav spec §4.1)", () => {
  const MEMBER = {
    ...ME,
    account: { ...ME.account, id: "m1", isSuperAdmin: false },
    memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
  };
  const MINE = { ...CHANNEL, id: "ch2", name: "My Bot", createdBy: "m1" };
  const OWNED = {
    ...AGENTS[0],
    id: "ag2",
    ownerAccountId: "m1",
    definition: { ...AGENTS[0]?.definition, name: "Mine" },
  };
  const routes = (memberConnect?: "off") => ({
    [`GET ${BASE}/channels`]: () => json(200, { channels: [CHANNEL, MINE] }),
    [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: CHANNEL }),
    [`GET ${BASE}/channels/ch2`]: () => json(200, { channel: MINE }),
    [`GET ${BASE}/channels/schema/fake-im`]: () => json(200, { plugin: "fake-im", schema: SCHEMA }),
    [`GET ${BASE}/agents`]: () => json(200, { agents: [...AGENTS, OWNED] }),
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
    [`GET ${BASE}/settings`]: () =>
      json(200, {
        settings: {
          toolSearch: "on",
          locale: "zh",
          ...(memberConnect ? { channelsMemberConnect: memberConnect } : {}),
        },
        deployment: {},
      }),
  });

  it("/channels: a member lists every connection, opens only their own, and may connect", async () => {
    await renderRouteWithCache("/channels", routes(), { me: MEMBER });
    expect(screen.queryByRole("link", { name: /^Acme Bot/ })).toBeNull();
    expect(screen.getByText("Acme Bot")).toBeTruthy();
    expect(screen.getByRole("link", { name: /^My Bot/ }).getAttribute("href")).toBe(
      "/channels/ch2",
    );
    expect(screen.getAllByRole("link", { name: en.channels.new }).length).toBeGreaterThan(0);
    const nav = document.querySelector('[data-part="settings-nav"]') as HTMLElement;
    expect(
      within(nav).getByRole("link", { name: en.nav.channels }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("/channels: with the org switch off a member has no 接入渠道", async () => {
    await renderRouteWithCache("/channels", routes("off"), { me: MEMBER });
    expect(screen.getByText("My Bot")).toBeTruthy();
    expect(screen.queryByRole("link", { name: en.channels.new })).toBeNull();
  });

  it("/channels/<id>: a member's own connection shows no policy or inbound mode; another's is no access", async () => {
    await renderRouteWithCache("/channels/ch2", routes(), { me: MEMBER });
    expect(screen.getByRole("heading", { level: 1, name: "My Bot" })).toBeTruthy();
    cleanup();
    await renderRouteWithCache("/channels/ch1", routes(), { me: MEMBER });
    expect(document.querySelector('[data-template="StatusPage"]')?.getAttribute("data-kind")).toBe(
      "no-access",
    );
  });

  it("/channels/new: a member picks only an agent they own and sets no policy", async () => {
    await renderRouteWithCache("/channels/new", routes(), { me: MEMBER });
    expect(
      screen.queryByRole("radio", { name: new RegExp(`^${en.channels.policy.anonymous}`) }),
    ).toBeNull();
    const agent = screen.getByRole("combobox", { name: new RegExp(en.channels.form.agentLabel) });
    const values = await optionValues(agent);
    expect(values).toContain("ag2");
    expect(values).not.toContain("ag1");
  });
});

describe("channel mutations update the cache", () => {
  const read = {
    [`GET ${BASE}/channels`]: () => json(200, { channels: [CHANNEL] }),
    [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: CHANNEL }),
    [`GET ${BASE}/channels/schema/fake-im`]: () => json(200, { plugin: "fake-im", schema: SCHEMA }),
    [`GET ${BASE}/agents`]: () => json(200, { agents: AGENTS }),
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
  };
  const listState = (client: {
    getQueryState(k: unknown[]): { isInvalidated: boolean } | undefined;
  }) => client.getQueryState(["org", "o1", "channels"])?.isInvalidated;

  it("saving a connection sets the cached connection and invalidates channels", async () => {
    const calls = stubApi({
      ...read,
      [`PATCH ${BASE}/channels/ch1`]: (c) =>
        json(200, {
          channel: { ...CHANNEL, ...(bodyOf(c) as object), lastError: null, hasError: false },
        }),
    });
    const { client } = await renderDetail();
    // the list is cached (as after a visit to /channels)
    client.setQueryData(["org", "o1", "channels"], { channels: [CHANNEL] });
    await userEvent.setup().click(screen.getByRole("button", { name: en.channels.detail.disable }));
    await vi.waitFor(() =>
      expect(
        (client.getQueryData(["org", "o1", "channel", "ch1"]) as { status: string }).status,
      ).toBe("disabled"),
    );
    // the connection comes from the answer: it is not read again
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`PATCH ${BASE}/channels/ch1`]);
    expect(listState(client)).toBe(true);
  });

  it("creating a connection invalidates channels", async () => {
    stubApi({
      ...read,
      [`POST ${BASE}/channels`]: (c) =>
        json(201, { channel: { ...CHANNEL, ...(bodyOf(c) as object) } }),
    });
    const { client } = await renderNew({ query: { agentId: "ag1" } });
    client.setQueryData(["org", "o1", "channels"], { channels: [] });
    const user = userEvent.setup();
    await pickOption(
      await screen.findByRole("combobox", { name: new RegExp(`^${en.channels.form.pluginLabel}`) }),
      "fake-im",
      user,
    );
    await enter(
      user,
      screen.getByRole("textbox", { name: new RegExp(`^${en.channels.form.nameLabel}`) }),
      "Bot",
    );
    await enter(
      user,
      await screen.findByRole("textbox", { name: /^platformUrl/ }),
      "http://im.test",
    );
    await enter(user, screen.getByRole("textbox", { name: /^appId/ }), "cli");
    await enter(user, screen.getByLabelText(/^appSecret/), "secret");
    await user.click(screen.getByRole("button", { name: en.channels.form.submit }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/channels/ch1"));
    expect(listState(client)).toBe(true);
  });

  it("deleting a connection invalidates channels and forgets it once the page is left", async () => {
    const calls = stubApi({
      ...read,
      [`DELETE ${BASE}/channels/ch1`]: () => new Response(null, { status: 204 }),
    });
    const { client, unmount } = await renderDetail();
    client.setQueryData(["org", "o1", "channels"], { channels: [CHANNEL] });
    const d = en.channels.detail;
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: d.tabs.settings }));
    await user.click(screen.getByRole("button", { name: d.delete }));
    const dialog = await screen.findByRole("dialog");
    await enter(user, within(dialog).getByRole("textbox"), "Acme Bot");
    await user.click(within(dialog).getByRole("button", { name: d.delete }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/channels"));
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`DELETE ${BASE}/channels/ch1`]);
    expect(listState(client)).toBe(true);
    // still cached while the page shows (no read before the navigation), gone once it is left
    expect(client.getQueryData(["org", "o1", "channel", "ch1"])).toBeDefined();
    unmount();
    expect(client.getQueryState(["org", "o1", "channel", "ch1"])).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`DELETE ${BASE}/channels/ch1`]);
  });
});

// Workspace nav decision 2026-12-05 (design §6.72): the channel pages are readable on touch, an
// admin's configuration is absent there; a member's own connection keeps its actions.
describe("channels on a touch device", () => {
  const MEMBER = {
    ...ME,
    account: { ...ME.account, id: "m1", isSuperAdmin: false },
    memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
  };
  const MINE = { ...CHANNEL, id: "ch2", name: "My Bot", createdBy: "m1" };
  const OWNED = {
    ...AGENTS[0],
    id: "ag2",
    ownerAccountId: "m1",
    definition: { ...AGENTS[0]?.definition, name: "Mine" },
  };
  const routes = {
    [`GET ${BASE}/channels`]: () => json(200, { channels: [CHANNEL, MINE] }),
    [`GET ${BASE}/channels/ch1`]: () => json(200, { channel: CHANNEL }),
    [`GET ${BASE}/channels/ch2`]: () => json(200, { channel: MINE }),
    [`GET ${BASE}/channels/schema/fake-im`]: () => json(200, { plugin: "fake-im", schema: SCHEMA }),
    [`GET ${BASE}/agents`]: () => json(200, { agents: [...AGENTS, OWNED] }),
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: PLUGINS }),
    [`GET ${BASE}/settings`]: () =>
      json(200, { settings: { toolSearch: "on", locale: "zh" }, deployment: {} }),
  };
  const d = en.channels.detail;

  it("/channels: an admin has no Connect channel in the mobile shell; a member keeps theirs", async () => {
    stubMobileTouch();
    await renderRouteWithCache("/channels", routes);
    expect(screen.getByText("Acme Bot")).toBeTruthy();
    expect(screen.queryByRole("link", { name: en.channels.new })).toBeNull();
    cleanup();
    await renderRouteWithCache("/channels", routes, { me: MEMBER });
    expect(screen.getAllByRole("link", { name: en.channels.new }).length).toBeGreaterThan(0);
  });

  it("/channels: an admin has Connect channel with a fine pointer, also in a narrow window", async () => {
    stubPointer(false, 390);
    await renderRouteWithCache("/channels", routes);
    expect(screen.getAllByRole("link", { name: en.channels.new }).length).toBeGreaterThan(0);
  });

  it("/channels/<id>: an admin reads the connection in the mobile shell without its configuration", async () => {
    stubMobileTouch();
    await renderRouteWithCache("/channels/ch1", routes);
    expect(await screen.findByText("connect failed with status 503")).toBeTruthy();
    expect(screen.queryByRole("button", { name: d.disable })).toBeNull();
    expect(screen.queryByText(d.inboundTitle)).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: d.tabs.credentials }));
    expect(screen.queryByRole("button", { name: d.saveCredentials })).toBeNull();
    expect(screen.getByText(d.onComputer)).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: d.tabs.settings }));
    expect(screen.queryByRole("button", { name: d.save })).toBeNull();
    expect(screen.queryByRole("button", { name: d.delete })).toBeNull();
    expect(screen.getByText(d.onComputer)).toBeTruthy();
  });

  it.each([true, false])(
    "/channels/<id>: an admin has the configuration on Web (touch %s)",
    async (coarse) => {
      stubPointer(coarse);
      await renderRouteWithCache("/channels/ch1", routes);
      expect(await screen.findByRole("button", { name: d.disable })).toBeTruthy();
      expect(screen.getByText(d.inboundTitle)).toBeTruthy();
    },
  );

  it("/channels/new: in the mobile shell an admin gets the Manage this on a computer notice, no form", async () => {
    stubMobileTouch();
    await renderRouteWithCache("/channels/new", routes);
    expect(screen.getAllByText(en.desktopOnly.title).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: en.desktopOnly.copy })).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.channels.form.submit })).toBeNull();
    expect(
      screen.queryByRole("radio", { name: new RegExp(`^${en.channels.policy.anonymous}`) }),
    ).toBeNull();
  });

  it.each([true, false])(
    "/channels/new: an admin has the form on Web (touch %s)",
    async (coarse) => {
      stubPointer(coarse);
      await renderRouteWithCache("/channels/new", routes);
      expect(screen.queryByText(en.desktopOnly.title)).toBeNull();
      expect(screen.getByRole("button", { name: en.channels.form.submit })).toBeTruthy();
    },
  );

  it("/channels/new: a member connects their own agent on touch", async () => {
    stubPointer(true);
    await renderRouteWithCache("/channels/new", routes, { me: MEMBER });
    expect(screen.queryByText(en.desktopOnly.title)).toBeNull();
    expect(screen.getByRole("button", { name: en.channels.form.submit })).toBeTruthy();
    const agent = screen.getByRole("combobox", { name: new RegExp(en.channels.form.agentLabel) });
    expect(await optionValues(agent)).toEqual(expect.arrayContaining(["ag2"]));
  });

  it("/channels/<id>: a member's own connection keeps its actions on touch", async () => {
    stubPointer(true);
    await renderRouteWithCache("/channels/ch2", routes, { me: MEMBER });
    expect(await screen.findByRole("button", { name: d.disable })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: d.tabs.settings }));
    expect(screen.getByRole("button", { name: d.save })).toBeTruthy();
    expect(screen.getByRole("button", { name: d.delete })).toBeTruthy();
    expect(screen.queryByText(d.onComputer)).toBeNull();
  });
});
