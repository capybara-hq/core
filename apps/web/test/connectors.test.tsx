import { findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import ConnectorDetailPage from "../src/app/(app)/connectors/[connectorId]/page";
import { navigateBrowser } from "../src/lib/browser";
import { keys } from "../src/lib/query/keys";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { cardMenuLabels, findCard, footControls, MORE, openCardMenu } from "./support/cards";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { pickOption } from "./support/select";
import { expectNoFirstPaintFetch, onServer, type renderRoute } from "./support/server";
import { NOT_READY, renderFrame, shellOf } from "./support/shell";
import { stubMobileTouch, stubPointer } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("../src/lib/browser", () => ({ navigateBrowser: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
type RenderOpts = Parameters<typeof renderRoute>[2];
/** `/connectors` as a first load: the layout prefetches from the latest `stubApi` routes. */
const renderList = (opts: RenderOpts = {}) =>
  renderRouteWithCache("/connectors", lastStubRoutes(), opts);
const detailPage = () =>
  ConnectorDetailPage({
    params: Promise.resolve({ connectorId: "app1" }),
    searchParams: Promise.resolve({}),
  });
/** `/connectors/app1` as a first load: the layout prefetches from the latest `stubApi` routes. */
const renderDetail = (opts: RenderOpts = {}) =>
  renderRouteWithCache("/connectors/app1", lastStubRoutes(), opts);

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const T = "2026-10-19T12:00:00.000Z";
const MEMBER: Me = {
  ...ME,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};

const summary = (over: Record<string, unknown> = {}) => ({
  id: "app1",
  slug: "fixture",
  name: "Fixture",
  connector: "mcp",
  endpoint: { url: "http://127.0.0.1:9/mcp" },
  auth: { type: "none" },
  status: "active",
  git: null,
  gitPushPolicy: "ask",
  createdAt: T,
  updatedAt: T,
  ...over,
});

const tool = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  key: `mcp__fixture__${name}`,
  description: `${name} things`,
  inputSchema: {},
  annotations: null,
  status: "enabled",
  defaultPolicy: "ask",
  specHash: "h",
  issue: null,
  source: "connector",
  ...over,
});

const detail = (over: Record<string, unknown> = {}) => ({
  ...summary(),
  tools: [tool("search", { defaultPolicy: "allow" }), tool("delete_item")],
  credential: { ownership: null, status: "connected" },
  ...over,
});

beforeEach(() => {
  resetNavigation("/connectors");
  vi.mocked(navigateBrowser).mockReset();
});
/** Lets pending reads and effects run (a read after mount would show up in the calls). */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const COMPONENTS = "GET /api/v1/orgs/o1/components?kind=connector_template";
/** The design package's names of a ToolPolicyList row's select and switch (`toolPolicy.*`). */
const DESIGN = {
  zh: { policyOf: "{tool} 的策略", enableOf: "启用 {tool}" },
  en: { policyOf: "Policy for {tool}", enableOf: "Enable {tool}" },
} as const;
const policyOf = (tool: string, locale: "zh" | "en" = "en") =>
  DESIGN[locale].policyOf.replace("{tool}", tool);
const enableOf = (tool: string, locale: "zh" | "en" = "en") =>
  DESIGN[locale].enableOf.replace("{tool}", tool);

describe("连接器列表（ListPage，卡片）", () => {
  it.each(LOCALES)(
    "shows the description, connector cards and add link for admins (%s)",
    async (locale) => {
      const m = msgs[locale];
      stubApi({
        "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [summary()] }),
        [COMPONENTS]: () => json(200, { components: [] }),
      });
      const { container } = await renderList({ locale });
      expect(container.querySelector('[data-template="ListPage"]')).not.toBeNull();
      expect(screen.getByText(m.connectors.description)).toBeTruthy();
      const list = await screen.findByRole("list", { name: m.connectors.title });
      const card = within(list).getByRole("listitem");
      expect(card.textContent).toContain(m.connectors.auth.none);
      expect(within(card).getByText(m.connectors.status.active)).toBeTruthy();
      expect(screen.getByRole("link", { name: m.connectors.new }).getAttribute("href")).toBe(
        "/connectors/install",
      );
      expect(within(card).getByRole("link", { name: "Fixture" }).getAttribute("href")).toBe(
        "/connectors/app1",
      );
    },
  );

  it.each(LOCALES)(
    "shows the same description and empty state for members (%s)",
    async (locale) => {
      const m = msgs[locale].connectors;
      stubApi({
        "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [] }),
        [COMPONENTS]: () => json(200, { components: [] }),
      });
      await renderList({ me: MEMBER, locale });
      expect(screen.getByText(m.description)).toBeTruthy();
      expect(await screen.findByText(m.empty)).toBeTruthy();
      expect(screen.queryByRole("link", { name: m.new })).toBeNull();
      expect(screen.queryByRole("button", { name: m.new })).toBeNull();
    },
  );
});

describe("/connectors: a card per connector and per template of a plugin on in the org", () => {
  const ITEM = "11111111-1111-4111-8111-111111111111";
  const ICON = `/api/v1/orgs/o1/catalog/${ITEM}/icon?v=0.1.0`;
  /** An offered connector template (Slack, shipped off: defaultEnabled false). */
  const template = (over: Record<string, unknown> = {}) => ({
    kind: "connector_template",
    id: "t-slack",
    name: "slack",
    displayName: { zh: "Slack 工作区", en: "Slack workspace" },
    description: "Read and post Slack messages.",
    plugin: "slack",
    itemId: ITEM,
    version: "0.1.0-rc.4",
    scopeMode: "follow",
    switch: null,
    on: false,
    locked: false,
    pluginOn: true,
    switchable: true,
    platformDefault: false,
    linkedIds: [],
    owner: { kind: "platform" },
    icon: ICON,
    ...over,
  });
  const OAUTH = {
    type: "oauth_code",
    ownership: "personal",
    discovery: "manual",
    client: "manual",
  };
  const BEARER = { type: "bearer", ownership: "personal" };
  const cardOf = async (name: string, label = en.connectors.title) => {
    const list = await screen.findByRole("list", { name: label });
    const card = within(list)
      .getAllByRole("listitem")
      .find((li) => within(li).queryByText(name, { exact: true }) !== null);
    if (card === undefined) throw new Error(`no card ${name}`);
    return card as HTMLElement;
  };
  const imageOf = (card: HTMLElement) =>
    card.querySelector('[data-part="mark-image"]')?.getAttribute("src") ?? null;

  it.each(LOCALES)(
    "an org admin sees a template that is off as a card: display name, plugin icon, 未启用 and 启用 (%s)",
    async (locale) => {
      const m = msgs[locale];
      const browser = expectNoFirstPaintFetch();
      await renderRouteWithCache(
        "/connectors",
        {
          "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [] }),
          [COMPONENTS]: () => json(200, { components: [template()] }),
        },
        { locale },
      );
      const name = locale === "zh" ? "Slack 工作区" : "Slack workspace";
      const card = await cardOf(name, m.connectors.title);
      expect(screen.queryByText(m.connectors.empty)).toBeNull();
      expect(imageOf(card)).toBe(ICON);
      expect(card.textContent).toContain(m.orgComponents.kind.connector_template);
      expect(card.textContent).toContain("slack");
      expect(within(card).getByText(m.orgComponents.state.off)).toBeTruthy();
      expect(
        within(card).getByRole("button", { name: m.orgComponents.action.enable }),
      ).toBeTruthy();
      await settle();
      expect(browser).toEqual([]);
    },
  );

  // Native mobile shell (design §6.72): readable, no admin configuration
  it("in the mobile shell an org admin has no New, Enable or configuration items; a fine pointer has them", async () => {
    const routes = {
      "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [summary()] }),
      [COMPONENTS]: () => json(200, { components: [template()] }),
    };
    stubMobileTouch();
    await renderRouteWithCache("/connectors", routes);
    const card = await cardOf("Slack workspace");
    expect(within(card).queryByRole("button", { name: en.orgComponents.action.enable })).toBeNull();
    expect(screen.queryByRole("link", { name: en.connectors.new })).toBeNull();
    expect(screen.queryByRole("button", { name: en.connectors.settings.delete })).toBeNull();
    expect(screen.queryByRole("button", { name: /More|更多/ })).toBeNull();
    cleanup();
    stubPointer(false);
    await renderRouteWithCache("/connectors", routes);
    const again = await cardOf("Slack workspace");
    expect(
      within(again).getByRole("button", { name: en.orgComponents.action.enable }),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: en.connectors.new })).toBeTruthy();
  });

  it("template cards sort by the page's locale, not the runtime's (server and browser agree)", async () => {
    // Under the zh (pinyin) collation the Sheets name sorts first; in code point order Drive does.
    const drive = template({
      id: "t-drive",
      name: "google-drive",
      displayName: { zh: "Google 云端硬盘", en: "Google Drive" },
    });
    const sheets = template({
      id: "t-sheets",
      name: "google-sheets",
      displayName: { zh: "Google 表格", en: "Google Sheets" },
    });
    await renderRouteWithCache(
      "/connectors",
      {
        "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [] }),
        [COMPONENTS]: () => json(200, { components: [drive, sheets] }),
      },
      { locale: "zh" },
    );
    const list = await screen.findByRole("list", { name: zh.connectors.title });
    const titles = within(list)
      .getAllByRole("listitem")
      .map((li) => li.textContent ?? "");
    const at = (name: string) => titles.findIndex((t) => t.includes(name));
    expect(at("Google 表格")).toBeGreaterThanOrEqual(0);
    expect(at("Google 表格")).toBeLessThan(at("Google 云端硬盘"));
  });

  it("启用 switches the template on and stays here: its connector card arrives with the list", async () => {
    let on = false;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, {
          connectors: on
            ? [
                summary({
                  id: "c-slack",
                  name: "Slack workspace",
                  platformTemplateId: "t-slack",
                  auth: { type: "bearer", ownership: "org" },
                  setup: "needs_config",
                }),
              ]
            : [],
        }),
      [COMPONENTS]: () => json(200, { components: [template({ on, switch: on || null })] }),
      "PUT /api/v1/orgs/o1/components/connector_template/t-slack/switch": () => {
        on = true;
        return json(200, { component: { ...template(), on: true, switch: true } });
      },
    });
    await renderList();
    const card = await cardOf("Slack workspace");
    await userEvent
      .setup()
      .click(within(card).getByRole("button", { name: en.orgComponents.action.enable }));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true });
    // the connector made from it, needs-configuration with configure; no page to enter input on
    const made = await screen.findByText(en.connectors.setup.needsConfig);
    expect(made).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([
    ["admin", true],
    ["member", false],
  ] as const)("a needs_config connector card for an org %s", async (_role, admin) => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, {
          connectors: [
            summary({
              id: "c-drive",
              name: "Google 云端硬盘",
              platformTemplateId: "t-drive",
              // a personal OAuth connector whose org client is missing
              auth: OAUTH,
              setup: "needs_config",
            }),
          ],
        }),
      [COMPONENTS]: () => json(200, { components: [] }),
      "GET /api/v1/orgs/o1/connectors/c-drive": () =>
        json(200, {
          connector: {
            ...detail({ id: "c-drive", name: "Google 云端硬盘", auth: OAUTH }),
            setup: "needs_config",
            credential: { ownership: "personal", status: "missing" },
          },
        }),
    });
    await renderList(admin ? {} : { me: MEMBER });
    const card = await cardOf("Google 云端硬盘");
    if (admin) {
      expect(within(card).getByText(en.connectors.setup.needsConfig)).toBeTruthy();
      expect(
        within(card)
          .getByRole("link", { name: en.connectors.setup.configure })
          .getAttribute("href"),
      ).toBe("/connectors/c-drive?tab=credentials");
      // never a member's connect on a connector nobody can call yet
      expect(within(card).queryByRole("button", { name: en.connections.oauthConnect })).toBeNull();
    } else {
      expect(within(card).getByText(en.connectors.setup.needsAdmin)).toBeTruthy();
      expect(within(card).queryByRole("button")).toBeNull();
      expect(within(card).queryByRole("link", { name: en.connectors.setup.configure })).toBeNull();
    }
  });

  it.each(LOCALES)("a needs_config card speaks the page's language (%s)", async (locale) => {
    const m = msgs[locale];
    stubApi({
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, {
          connectors: [
            summary({ auth: { type: "bearer", ownership: "org" }, setup: "needs_config" }),
          ],
        }),
      [COMPONENTS]: () => json(200, { components: [] }),
    });
    await renderList({ locale });
    const card = await cardOf("Fixture", m.connectors.title);
    expect(within(card).getByText(m.connectors.setup.needsConfig)).toBeTruthy();
    expect(within(card).getByRole("link", { name: m.connectors.setup.configure })).toBeTruthy();
  });

  it("a template on without a connector says so, with 创建连接器 for org admins; a template with a connector is that connector's card", async () => {
    let made = false;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, {
          connectors: [
            summary({ id: "c-gh", name: "GitHub", platformTemplateId: "t-gh", icon: ICON }),
            ...(made
              ? [
                  summary({
                    id: "c-slack",
                    name: "Slack connector",
                    platformTemplateId: "t-slack",
                    setup: "needs_config",
                    auth: { type: "bearer", ownership: "org" },
                  }),
                ]
              : []),
          ],
        }),
      [COMPONENTS]: () =>
        json(200, {
          components: [
            template({ on: true, switch: true }),
            template({ id: "t-gh", name: "gh", displayName: { zh: "GitHub", en: "GitHub" } }),
            // a plugin that is off in the org: no card
            template({
              id: "t-crm",
              name: "crm",
              displayName: { zh: "CRM", en: "CRM" },
              pluginOn: false,
            }),
          ],
        }),
      "PUT /api/v1/orgs/o1/components/connector_template/t-slack/switch": () => {
        made = true;
        return json(200, { component: { ...template(), on: true, switch: true } });
      },
    });
    await renderList();
    const slack = await cardOf("Slack workspace");
    // not a dead "on": what is missing, and the way to make it
    expect(within(slack).queryByText(en.plugins.state.on)).toBeNull();
    expect(within(slack).getByText(en.connectors.setup.noConnector)).toBeTruthy();
    expect(within(slack).getByText(en.connectors.setup.noConnectorHint)).toBeTruthy();
    expect(within(slack).queryByRole("link", { name: en.connectors.setup.configure })).toBeNull();
    expect(
      within(slack).queryByRole("button", { name: en.orgComponents.action.enable }),
    ).toBeNull();
    await userEvent
      .setup()
      .click(within(slack).getByRole("button", { name: en.orgComponents.action.createConnector }));
    // the switch-on again, which makes the connector; its card replaces the template's
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true });
    expect(await cardOf("Slack connector")).toBeTruthy();
    const list = screen.getByRole("list", { name: en.connectors.title });
    expect(within(list).getAllByText("GitHub")).toHaveLength(1);
    expect(within(list).queryByText("CRM")).toBeNull();
    const gh = await cardOf("GitHub");
    expect(within(gh).getByRole("link", { name: "GitHub" }).getAttribute("href")).toBe(
      "/connectors/c-gh",
    );
    expect(imageOf(gh)).toBe(ICON);
  });

  it.each(LOCALES)(
    "shows an unavailable notice for a built-in template without a connector (%s)",
    async (locale) => {
      const m = msgs[locale];
      await renderRouteWithCache(
        "/connectors",
        {
          "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [] }),
          [COMPONENTS]: () =>
            json(200, { components: [template({ on: true, locked: true, switchable: false })] }),
        },
        { locale },
      );
      const name = locale === "zh" ? "Slack 工作区" : "Slack workspace";
      const card = await cardOf(name, m.connectors.title);
      expect(
        within(card).queryByRole("button", { name: m.orgComponents.action.createConnector }),
      ).toBeNull();
      expect(within(card).getByText(m.connectors.setup.unavailable)).toBeTruthy();
      expect(within(card).getByText(m.connectors.setup.unavailableHint)).toBeTruthy();
    },
  );

  it("members read the template cards without actions", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [] }),
      [COMPONENTS]: () =>
        json(200, {
          components: [
            template(),
            template({
              id: "t-gh",
              name: "gh",
              displayName: { zh: "GitHub", en: "GitHub" },
              on: true,
            }),
          ],
        }),
    });
    await renderList({ me: MEMBER });
    const slack = await cardOf("Slack workspace");
    expect(within(slack).getByText(en.orgComponents.state.off)).toBeTruthy();
    expect(within(slack).queryByRole("button")).toBeNull();
    const gh = await cardOf("GitHub");
    // on without a connector: waiting for an admin, nothing to press
    expect(within(gh).getByText(en.connectors.setup.needsAdmin)).toBeTruthy();
    expect(within(gh).queryByRole("button")).toBeNull();
  });

  it.each(LOCALES)(
    "template and connector cards show the description in the page language; a plain one in both (%s)",
    async (locale) => {
      const m = msgs[locale];
      const zhOrEn = (zhText: string, enText: string) => (locale === "zh" ? zhText : enText);
      stubApi({
        "GET /api/v1/orgs/o1/connectors": () =>
          json(200, {
            connectors: [
              summary({
                id: "c-gh",
                name: "GitHub",
                platformTemplateId: "t-gh",
                description: null,
                templateDescription: "Issues and pull requests.",
                templateDescriptionZh: "议题与拉取请求。",
              }),
              summary({
                id: "c-jira",
                name: "Jira",
                platformTemplateId: "t-jira",
                templateDescription: "Jira issues.",
                templateDescriptionZh: null,
              }),
              // its own description comes before its template's
              summary({
                id: "c-wiki",
                name: "Wiki",
                platformTemplateId: "t-wiki",
                description: "Our wiki space.",
                templateDescription: "Confluence pages.",
                templateDescriptionZh: "Confluence 页面。",
              }),
              summary({ id: "c-own", name: "Own server" }),
            ],
          }),
        [COMPONENTS]: () =>
          json(200, {
            components: [
              template({
                description: "Read and post Slack messages.",
                descriptionZh: "读写 Slack 消息。",
              }),
              template({
                id: "t-drive",
                name: "drive",
                displayName: { zh: "云盘", en: "Drive" },
                description: "Files in Drive.",
                descriptionZh: null,
              }),
            ],
          }),
      });
      await renderList({ locale });
      const title = m.connectors.title;
      const slack = await cardOf(zhOrEn("Slack 工作区", "Slack workspace"), title);
      expect(
        within(slack).getByText(zhOrEn("读写 Slack 消息。", "Read and post Slack messages.")),
      ).toBeTruthy();
      expect(
        within(slack).queryByText(zhOrEn("Read and post Slack messages.", "读写 Slack 消息。")),
      ).toBeNull();
      const drive = await cardOf(zhOrEn("云盘", "Drive"), title);
      expect(within(drive).getByText("Files in Drive.")).toBeTruthy();
      const gh = await cardOf("GitHub", title);
      expect(
        within(gh).getByText(zhOrEn("议题与拉取请求。", "Issues and pull requests.")),
      ).toBeTruthy();
      expect(
        within(gh).queryByText(zhOrEn("Issues and pull requests.", "议题与拉取请求。")),
      ).toBeNull();
      const jira = await cardOf("Jira", title);
      expect(within(jira).getByText("Jira issues.")).toBeTruthy();
      const wiki = await cardOf("Wiki", title);
      expect(within(wiki).getByText("Our wiki space.")).toBeTruthy();
      expect(within(wiki).queryByText(zhOrEn("Confluence 页面。", "Confluence pages."))).toBeNull();
      // a custom connector has no description: its card's text is its name and facts only
      const own = await cardOf("Own server", title);
      expect(own.querySelector('[data-part="object-card-description"]')).toBeNull();
    },
  );

  it("a personal OAuth connector: one button each; 连接 starts the connect flow; once connected 权限, the rest in ⋯", async () => {
    let connected = false;
    const personal = summary({ id: "c-slack", name: "Slack", auth: OAUTH, icon: ICON });
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [personal] }),
      "GET /api/v1/orgs/o1/connectors/c-slack": () =>
        json(200, {
          connector: {
            ...detail(),
            ...personal,
            credential: { ownership: "personal", status: connected ? "connected" : "missing" },
          },
        }),
      [COMPONENTS]: () => json(200, { components: [] }),
      "POST /api/v1/orgs/o1/connectors/c-slack/connect": () =>
        json(200, { authorizationUrl: "https://slack.example/oauth?x=1" }),
      "DELETE /api/v1/orgs/o1/connectors/c-slack/credentials/me": () => {
        connected = false;
        return noContent();
      },
    });
    await renderList({ me: MEMBER });
    const card = await cardOf("Slack");
    expect(within(card).getByText(en.connections.missing)).toBeTruthy();
    // a member without a guide: 连接 alone, no menu
    expect(footControls(card)).toEqual([en.connections.oauthConnect]);
    await userEvent
      .setup()
      .click(within(card).getByRole("button", { name: en.connections.oauthConnect }));
    await vi.waitFor(() =>
      expect(navigateBrowser).toHaveBeenCalledWith("https://slack.example/oauth?x=1"),
    );
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/connect"))).toBe(true);
    cleanup();
    connected = true;
    const { client } = await renderRouteWithCache("/connectors", lastStubRoutes(), { me: MEMBER });
    const menu = keys.org("o1").mentionableConnectors("agent1");
    client.setQueryData(menu, []);
    const again = await cardOf("Slack");
    expect(within(again).getByText(en.connections.connected)).toBeTruthy();
    expect(footControls(again)).toEqual([en.connectors.cards.permissions, MORE.en]);
    expect(await cardMenuLabels(again)).toEqual([
      en.connections.reconnect,
      en.connections.disconnect,
    ]);
    // 断开连接 acts at once (only the viewer's connection, 连接 restores it): DELETE, a toast, read again
    const items = await openCardMenu(again);
    const before = calls.length;
    await userEvent
      .setup()
      .click(items.find((i) => i.textContent === en.connections.disconnect) as HTMLElement);
    expect(await screen.findByText('Disconnected "Slack".')).toBeTruthy();
    expect(calls.slice(before).map((c) => `${c.method} ${c.url}`)).toEqual([
      "DELETE /api/v1/orgs/o1/connectors/c-slack/credentials/me",
      "GET /api/v1/orgs/o1/connectors/c-slack",
    ]);
    expect(client.getQueryState(menu)?.isInvalidated).toBe(true);
    expect(await within(again).findByText(en.connections.missing)).toBeTruthy();
    expect(footControls(again)).toEqual([en.connections.oauthConnect]);
  });

  it("org admins: 管理凭据 (the 凭据 tab) in ⋯, or 修改配置 without credentials; never two buttons", async () => {
    const personal = summary({ id: "c-slack", name: "Slack", auth: OAUTH });
    const shared = summary({ id: "c-wiki", name: "Wiki", slug: "wiki" });
    let connected = false;
    stubApi({
      "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [personal, shared] }),
      "GET /api/v1/orgs/o1/connectors/c-slack": () =>
        json(200, {
          connector: {
            ...detail(),
            ...personal,
            credential: { ownership: "personal", status: connected ? "connected" : "missing" },
          },
        }),
      [COMPONENTS]: () => json(200, { components: [] }),
    });
    await renderList();
    // a shared connector: ⋯ alone, holding edit configuration (a link to settings) and delete
    const wiki = await cardOf("Wiki");
    expect(footControls(wiki)).toEqual([MORE.en]);
    const wikiItems = await openCardMenu(wiki);
    expect(wikiItems.map((i) => i.textContent)).toEqual([
      en.connections.editConfig,
      en.connectors.settings.delete,
    ]);
    expect(wikiItems[0]?.getAttribute("href")).toBe("/connectors/c-wiki?tab=settings");
    await userEvent.setup().keyboard("{Escape}");
    // not connected: 连接, and 修改配置 stays in ⋯ (a menu of one beside the primary)
    const slack = await cardOf("Slack");
    expect(footControls(slack)).toEqual([en.connections.oauthConnect, MORE.en]);
    const items = await openCardMenu(slack);
    expect(items.map((i) => i.textContent)).toEqual([
      en.connections.manageCredentials,
      en.connectors.settings.delete,
    ]);
    expect(items[0]?.getAttribute("href")).toBe("/connectors/c-slack?tab=credentials");
    await userEvent.setup().keyboard("{Escape}");
    cleanup();
    connected = true;
    await renderRouteWithCache("/connectors", lastStubRoutes());
    const again = await cardOf("Slack");
    expect(footControls(again)).toEqual([en.connectors.cards.permissions, MORE.en]);
    expect(await cardMenuLabels(again)).toEqual([
      en.connections.reconnect,
      en.connections.manageCredentials,
      en.connections.disconnect,
      en.connectors.settings.delete,
    ]);
  });

  it.each(LOCALES)(
    "删除 in ⋯: org admins confirm by name, the connector is deleted and the list read again (%s)",
    async (locale) => {
      const m = msgs[locale];
      let gone = false;
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors": () =>
          json(200, { connectors: gone ? [] : [summary({ id: "c-wiki", name: "Wiki" })] }),
        "DELETE /api/v1/orgs/o1/connectors/c-wiki": () => {
          gone = true;
          return noContent();
        },
        [COMPONENTS]: () => json(200, { components: [] }),
      });
      await renderList({ locale });
      const card = await cardOf("Wiki", m.connectors.title);
      const items = await openCardMenu(card, MORE[locale]);
      const del = items.find((i) => i.textContent === m.connectors.settings.delete);
      expect(del).toBeTruthy();
      const user = userEvent.setup();
      await user.click(del as HTMLElement);
      const dialog = await screen.findByRole("dialog");
      const confirm = within(dialog).getByRole("button", { name: m.connectors.settings.delete });
      expect(confirm).toHaveProperty("disabled", true);
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);
      await user.type(within(dialog).getByRole("textbox"), "Wiki");
      await user.click(confirm);
      await vi.waitFor(() =>
        expect(
          calls.some((c) => c.method === "DELETE" && c.url.endsWith("/connectors/c-wiki")),
        ).toBe(true),
      );
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await vi.waitFor(() => expect(screen.queryByText("Wiki")).toBeNull());
    },
  );

  it("删除 in ⋯ is absent for members", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, { connectors: [summary({ id: "c-wiki", name: "Wiki" })] }),
      [COMPONENTS]: () => json(200, { components: [] }),
    });
    await renderList({ me: MEMBER });
    const card = await cardOf("Wiki");
    expect(within(card).queryByRole("button", { name: MORE.en })).toBeNull();
    expect(within(card).queryByText(en.connectors.settings.delete)).toBeNull();
  });

  it("a personal credential connector: 连接 opens the credential sheet in place; once connected ⋯ 更新凭据 / 清除凭据", async () => {
    let connected = false;
    const personal = summary({ id: "c-api", name: "Docs API", auth: BEARER });
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [personal] }),
      "GET /api/v1/orgs/o1/connectors/c-api": () =>
        json(200, {
          connector: {
            ...detail(),
            ...personal,
            credential: { ownership: "personal", status: connected ? "connected" : "missing" },
          },
        }),
      [COMPONENTS]: () => json(200, { components: [] }),
      "PUT /api/v1/orgs/o1/connectors/c-api/credentials/me": () => {
        connected = true;
        return noContent();
      },
    });
    await renderList({ me: MEMBER });
    const card = await cardOf("Docs API");
    expect(footControls(card)).toEqual([en.connections.oauthConnect]);
    const user = userEvent.setup();
    await user.click(within(card).getByRole("button", { name: en.connections.oauthConnect }));
    const sheet = await screen.findByRole("dialog", { name: "Enter your credential for Docs API" });
    const save = within(sheet).getByRole("button", { name: en.connections.save });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await user.type(within(sheet).getByLabelText(en.connectors.form.tokenLabel), "tok");
    await user.click(save);
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ token: "tok" });
    expect(await within(card).findByText(en.connections.connected)).toBeTruthy();
    expect(footControls(card)).toEqual([en.connectors.cards.permissions, MORE.en]);
    expect(await cardMenuLabels(card)).toEqual([
      en.connections.updateCredential,
      en.connections.clearCredential,
    ]);
  });

  it("权限: one row per tool grouped read-only / may write, default marked, locks shown, only changes saved", async () => {
    const personal = summary({ id: "c-slack", name: "Slack", auth: OAUTH });
    const P = en.connectors.permissions;
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [personal] }),
      "GET /api/v1/orgs/o1/connectors/c-slack": () =>
        json(200, {
          connector: {
            ...detail(),
            ...personal,
            credential: { ownership: "personal", status: "connected" },
          },
        }),
      [COMPONENTS]: () => json(200, { components: [] }),
      "GET /api/v1/orgs/o1/connectors/c-slack/tool-policies/me": () =>
        json(200, {
          tools: [
            {
              name: "read_channel",
              key: "mcp__slack__read_channel",
              title: "Read channel",
              description: "Read.",
              defaultPolicy: "allow",
              annotationPolicy: "allow",
              policy: null,
              locked: null,
            },
            {
              name: "send_message",
              key: "mcp__slack__send_message",
              title: "Send message",
              description: "Send.",
              defaultPolicy: "ask",
              annotationPolicy: "ask",
              policy: null,
              locked: null,
            },
            {
              name: "delete_message",
              key: "mcp__slack__delete_message",
              title: "Delete message",
              description: "Delete.",
              defaultPolicy: "ask",
              annotationPolicy: "ask",
              policy: null,
              locked: "disabled",
            },
          ],
        }),
      "PUT /api/v1/orgs/o1/connectors/c-slack/tool-policies/me": () => json(200, { tools: [] }),
    });
    await renderList();
    const user = userEvent.setup();
    await user.click(
      within(await cardOf("Slack")).getByRole("button", { name: en.connectors.cards.permissions }),
    );
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText(P.hint)).toBeTruthy();
    const readList = await within(sheet).findByRole("list", { name: P.groups.read });
    const writeList = within(sheet).getByRole("list", { name: P.groups.write });
    expect(within(readList).getByText("Read channel")).toBeTruthy();
    expect(within(readList).queryByText("Send message")).toBeNull();
    expect(within(sheet).queryAllByRole("checkbox")).toHaveLength(0);
    // the org turned delete_message off: locked, its select off
    expect(within(writeList).getByText(P.locked.disabled)).toBeTruthy();
    expect(within(writeList).getByRole("combobox", { name: /Delete message/ })).toHaveProperty(
      "disabled",
      true,
    );
    const send = within(writeList).getByRole("combobox", { name: /Send message/ });
    expect(send.textContent).toContain(P.defaultMark.replace("{label}", P.ask));
    await user.click(send);
    await user.click(screen.getByRole("option", { name: P.deny }));
    await user.click(within(sheet).getByRole("button", { name: P.save }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        tools: { send_message: "deny" },
      }),
    );
    expect(await screen.findByText(P.saved)).toBeTruthy();
  });

  it.each(LOCALES)(
    "权限: Git 推送 shows the org default and the viewer's repositories; 清除 saves null (%s)",
    async (locale) => {
      const m = msgs[locale];
      const P = m.connectors.permissions;
      const personal = summary({ id: "c-gh", name: "GitHub", auth: OAUTH });
      const NAME = "git_push:github.com/acme/app";
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [personal] }),
        "GET /api/v1/orgs/o1/connectors/c-gh": () =>
          json(200, {
            connector: {
              ...detail(),
              ...personal,
              credential: { ownership: "personal", status: "connected" },
            },
          }),
        [COMPONENTS]: () => json(200, { components: [] }),
        "GET /api/v1/orgs/o1/connectors/c-gh/tool-policies/me": () =>
          json(200, {
            tools: [],
            gitPush: {
              orgDefault: "ask",
              grants: [{ name: NAME, host: "github.com", repo: "acme/app", policy: "allow" }],
            },
          }),
        "PUT /api/v1/orgs/o1/connectors/c-gh/tool-policies/me": () =>
          json(200, { tools: [], gitPush: { orgDefault: "ask", grants: [] } }),
      });
      await renderList({ locale });
      const user = userEvent.setup();
      await user.click(
        within(await cardOf("GitHub", m.connectors.title)).getByRole("button", {
          name: m.connectors.cards.permissions,
        }),
      );
      const sheet = await screen.findByRole("dialog");
      expect(await within(sheet).findByText(P.gitPush.hint.replace("{label}", P.ask))).toBeTruthy();
      const list = within(sheet).getByRole("list", { name: P.gitPush.title });
      expect(within(list).getByText("github.com/acme/app")).toBeTruthy();
      expect(within(list).getByText(P.allow)).toBeTruthy();
      await user.click(within(list).getByRole("button", { name: P.gitPush.clear }));
      expect(within(list).getByText(P.gitPush.clearing)).toBeTruthy();
      await user.click(within(sheet).getByRole("button", { name: P.save }));
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ tools: { [NAME]: null } }),
      );
    },
  );

  it("?tab=settings (a card's 修改配置) opens the connector's 设置 tab", async () => {
    resetNavigation("/connectors/app1");
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
    });
    await renderRouteWithCache("/connectors/app1?tab=settings", lastStubRoutes());
    expect(
      await screen.findByRole("tab", { name: en.connectors.detail.tabs.settings }),
    ).toHaveProperty("ariaSelected", "true");
    expect(screen.getByRole("button", { name: en.connectors.settings.save })).toBeTruthy();
  });

  it("the connector detail leads with its template's plugin icon", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail({ icon: ICON }) }),
    });
    await renderDetail();
    expect(await screen.findByRole("heading", { level: 1, name: "Fixture" })).toBeTruthy();
    const mark = document.querySelector('[data-part="object-mark"]');
    expect(mark?.querySelector('[data-part="mark-image"]')?.getAttribute("src")).toBe(ICON);
  });

  it.each(LOCALES)(
    "the connector detail leads its facts with its template's description in the page language (%s)",
    async (locale) => {
      stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () =>
          json(200, {
            connector: detail({
              templateDescription: "Fixture tools.",
              templateDescriptionZh: "测试工具。",
            }),
          }),
      });
      await renderDetail({ locale });
      expect(await screen.findByRole("heading", { level: 1, name: "Fixture" })).toBeTruthy();
      expect(screen.getByText(locale === "zh" ? "测试工具。" : "Fixture tools.")).toBeTruthy();
      expect(screen.queryByText(locale === "zh" ? "Fixture tools." : "测试工具。")).toBeNull();
    },
  );

  it("guests see the connectors only: no template read", async () => {
    const GUEST_ME: Me = {
      ...ME,
      memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "guest" }],
    };
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, { connectors: [summary({ platformTemplateId: "t-gh", icon: ICON })] }),
      [COMPONENTS]: () => json(200, { components: [template()] }),
    });
    await renderList({ me: GUEST_ME });
    expect(imageOf(await cardOf("Fixture"))).toBe(ICON);
    await settle();
    expect(screen.queryByText("Slack workspace")).toBeNull();
    expect(calls.map((c) => c.url)).not.toContain(
      "/api/v1/orgs/o1/components?kind=connector_template",
    );
  });
});

describe("连接器详情（DetailPage）", () => {
  it.each(LOCALES)("wraps facts and edits tool policy (%s)", async (locale) => {
    const m = msgs[locale];
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
      "PATCH /api/v1/orgs/o1/connectors/app1": (c) => {
        const body = bodyOf(c) as { tools: Record<string, Record<string, string>> };
        const patch = body.tools.delete_item ?? {};
        return json(200, {
          connector: detail({
            tools: [tool("search", { defaultPolicy: "allow" }), tool("delete_item", patch)],
          }),
        });
      },
    });
    const { container } = await renderDetail({ locale });
    expect(container.querySelector('[data-template="DetailPage"]')).not.toBeNull();
    expect(screen.queryByRole("combobox", { name: policyOf("delete_item", locale) })).toBeNull();
    const tabs = screen.getByRole("tablist", { name: m.connectors.detail.tabsLabel });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((x) => x.textContent),
    ).toEqual([
      `${m.connectors.detail.tabs.tools}2`,
      m.connectors.detail.tabs.review,
      m.connectors.detail.tabs.credentials,
      m.connectors.detail.tabs.settings,
    ]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("switch", { name: enableOf("delete_item", locale) }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      tools: { delete_item: { status: "disabled" } },
    });
    // the facts are the column's first block (no right pane): connector, endpoint, auth,
    // credential; the slug is the head's count and is not repeated
    expect(screen.queryByRole("complementary")).toBeNull();
    const facts = document.querySelector('[data-part="detail-facts"]') as HTMLElement;
    expect(document.querySelector('[data-part="content"]')?.firstElementChild).toBe(facts);
    expect(within(facts).getByText("http://127.0.0.1:9/mcp")).toBeTruthy();
    expect(facts.querySelector('[data-part="key-value"]')?.getAttribute("data-wrap")).toBe("true");
    expect(facts.querySelectorAll('[data-part="key-value-row"]')).toHaveLength(4);
    expect(within(facts).queryByText("fixture")).toBeNull();
  });

  it.each(LOCALES)(
    "opens tool details by name and filters read and write groups (%s)",
    async (locale) => {
      const m = msgs[locale];
      const reads = [
        "read_channel",
        "read_thread",
        "search_messages",
        "search_users",
        "list_files",
      ];
      const writes = ["send_message", "schedule_message", "create_canvas", "add_reaction"];
      stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () =>
          json(200, {
            connector: detail({
              tools: [
                ...reads.map((n) =>
                  tool(n, {
                    annotations: { readOnlyHint: true },
                    defaultPolicy: "allow",
                    ...(n === "read_channel" ? { title: "Read channel" } : {}),
                  }),
                ),
                ...writes.map((n) => tool(n)),
              ],
            }),
          }),
      });
      await renderDetail({ locale });
      const g = m.connectors.tools.groups;
      const read = await screen.findByRole("list", { name: g.read });
      const write = screen.getByRole("list", { name: g.write });
      expect(within(read).getAllByRole("listitem")).toHaveLength(5);
      expect(within(write).getAllByRole("listitem")).toHaveLength(4);
      // each group is a Subsection with its count
      const heads = [...document.querySelectorAll('[data-part="subsection"]')].map((x) => [
        x.querySelector('[data-part="subsection-title"]')?.textContent,
        x.querySelector('[data-part="subsection-count"]')?.textContent,
      ]);
      expect(heads).toEqual([
        [g.read, "5"],
        [g.write, "4"],
      ]);
      // The compact row shows the declared title or bare name until details open.
      const titled = within(read).getByText("Read channel");
      expect(titled.getAttribute("title")).toBe("mcp__fixture__read_channel\nread_channel things");
      expect(within(write).getByText("send_message").getAttribute("title")).toBe(
        "mcp__fixture__send_message\nsend_message things",
      );
      expect(screen.queryByText(/mcp__fixture__/)).toBeNull();
      // the description is not a second visible line
      expect(screen.queryByText("send_message things")).toBeNull();
      // nine tools: a filter over both groups, by display name or bare name
      const user = userEvent.setup();
      await user.click(titled);
      const info = await screen.findByRole("dialog");
      expect(info.querySelector("code")?.textContent).toBe("mcp__fixture__read_channel");
      expect(within(info).getByText("read_channel things")).toBeTruthy();
      await user.keyboard("{Escape}");
      const search = screen.getByRole("searchbox", { name: m.connectors.tools.search });
      await user.type(search, "message");
      expect(
        within(screen.getByRole("list", { name: g.read })).getAllByRole("listitem"),
      ).toHaveLength(1);
      expect(
        within(screen.getByRole("list", { name: g.write })).getAllByRole("listitem"),
      ).toHaveLength(2);
      await user.clear(search);
      await user.type(search, "read channel");
      expect(screen.getByText("Read channel")).toBeTruthy();
      expect(screen.queryByRole("list", { name: g.write })).toBeNull();
      await user.clear(search);
      await user.type(search, "nothing like this");
      expect(screen.getByText(m.connectors.tools.noMatch)).toBeTruthy();
      expect(findNestedBoxes(document.body)).toEqual([]);
    },
  );

  it.each(LOCALES)(
    "凭据页签：组织凭据未设置 → 填令牌保存 PUT credentials/org（%s）",
    async (locale) => {
      const m = msgs[locale];
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () =>
          json(200, {
            connector: detail({
              auth: { type: "bearer", ownership: "org" },
              credential: { ownership: "org", status: "missing" },
            }),
          }),
        "PUT /api/v1/orgs/o1/connectors/app1/credentials/org": () => noContent(),
      });
      await renderDetail({ locale });
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("tab", { name: m.connectors.detail.tabs.credentials }),
      );
      expect(
        screen.getByText(m.connectors.credential.missing, { selector: "[data-status]" }),
      ).toBeTruthy();
      await user.type(screen.getByLabelText(m.connectors.form.tokenLabel), "tok");
      await user.click(screen.getByRole("button", { name: m.connectors.credential.save }));
      const put = calls.find((c) => c.method === "PUT");
      expect(bodyOf(put)).toEqual({ token: "tok" });
      // saving a credential invalidates the connector: its status is read again
      await vi.waitFor(() =>
        expect(
          calls.filter((c) => c.method === "GET" && c.url === "/api/v1/orgs/o1/connectors/app1"),
        ).toHaveLength(1),
      );
      // 保存成功后清空输入框（凭据值不留在页面上）
      await vi.waitFor(() =>
        expect(screen.getByLabelText(m.connectors.form.tokenLabel)).toHaveProperty("value", ""),
      );
    },
  );

  it.each(LOCALES)(
    "设置页签：删除需输入连接器名确认（DangerConfirm），删除后回到列表（%s）",
    async (locale) => {
      const m = msgs[locale];
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
        "DELETE /api/v1/orgs/o1/connectors/app1": () => noContent(),
      });
      await renderDetail({ locale });
      const user = userEvent.setup();
      await user.click(await screen.findByRole("tab", { name: m.connectors.detail.tabs.settings }));
      await user.click(screen.getByRole("button", { name: m.connectors.settings.delete }));
      const dialog = await screen.findByRole("dialog");
      const confirm = within(dialog).getByRole("button", { name: m.connectors.settings.delete });
      expect(confirm).toHaveProperty("disabled", true);
      await user.type(within(dialog).getByRole("textbox"), "Fixture");
      await user.click(confirm);
      expect(calls.some((c) => c.method === "DELETE")).toBe(true);
      await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/connectors"));
    },
  );

  it("a member can read tool status and cannot change it or delete the connector", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(200, {
          connector: detail({
            tools: [
              tool("search", { defaultPolicy: "allow" }),
              tool("delete_item", { status: "disabled" }),
            ],
          }),
        }),
    });
    await renderDetail({ me: MEMBER });
    expect(await screen.findByText("search")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: en.connectors.detail.refresh })).toBeNull();
    const off = screen.getByText("delete_item").closest("li") as HTMLElement;
    expect(within(off).getByText(en.connectors.tools.disabled)).toBeTruthy();
    expect(screen.getByText(en.connectors.tools.hintRead)).toBeTruthy();
    await userEvent
      .setup()
      .click(screen.getByRole("tab", { name: en.connectors.detail.tabs.settings }));
    expect(screen.queryByRole("button", { name: en.connectors.settings.delete })).toBeNull();
  });
});

describe("连接器详情：复核页签（漂移检测）", () => {
  const changed = tool("getPet", {
    key: "mcp__fixture__getPet",
    status: "pending_review",
    description: "Get a pet",
    inputSchema: { type: "object", properties: { id: { type: "integer" } } },
    annotations: { readOnlyHint: true },
    connectorData: { method: "get", path: "/pets/{petId}" },
    reviewedAt: T,
    pending: {
      description: "Get a pet (v2)",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      annotations: { readOnlyHint: true },
      connectorData: { method: "get", path: "/animals/{petId}" },
      specHash: "h2",
    },
  });
  const added = tool("newOne", {
    key: "mcp__fixture__newOne",
    status: "pending_review",
    description: "Brand new",
    connectorData: null,
    reviewedAt: null,
    pending: null,
  });
  const gone = tool("oldOne", { key: "mcp__fixture__oldOne", status: "disabled", missing: true });

  it.each(LOCALES)(
    "列出新旧定义（描述、inputSchema、注解、路由数据）；批准 / 拒绝 → POST review（%s）",
    async (locale) => {
      const m = msgs[locale];
      const r = m.connectors.review;
      let tools = [changed, added, gone, tool("search")];
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail({ tools }) }),
        "POST /api/v1/orgs/o1/connectors/app1/tools/getPet/review": () => {
          tools = tools.map((x) =>
            x.name === "getPet" ? { ...x, status: "enabled", pending: null } : x,
          );
          return json(200, { connector: detail({ tools }) });
        },
        "POST /api/v1/orgs/o1/connectors/app1/tools/newOne/review": () =>
          json(409, { error: { code: "connector.tool_not_pending", message: "x" } }),
      });
      await renderDetail({ locale });
      const user = userEvent.setup();
      // 工具页签：待复核的工具显示状态而不是开关；不再提供的工具标注出来
      expect(await screen.findAllByText(`${m.connectors.tools.pendingReview}`)).toHaveLength(2);
      expect(screen.getByText(m.connectors.tools.missing)).toBeTruthy();
      expect(screen.getByRole("switch", { name: enableOf("oldOne", locale) })).toHaveProperty(
        "disabled",
        true,
      );
      // a pending tool's switch is locked and off; its note leads to the 复核 tab
      const pending = screen.getByRole("switch", { name: enableOf("getPet", locale) });
      expect(pending).toHaveProperty("disabled", true);
      expect(pending.getAttribute("aria-checked")).toBe("false");
      await user.click(
        screen.getByRole("button", {
          name: m.connectors.tools.openReviewLabel.replace("{tool}", "getPet"),
        }),
      );
      expect(
        screen
          .getByRole("tab", { name: `${m.connectors.detail.tabs.review}2` })
          .getAttribute("aria-selected"),
      ).toBe("true");

      // the card is named by the tool's display name; the key is its title's hover text
      const card = screen.getByRole("region", { name: "getPet" });
      expect(within(card).getByText("getPet").getAttribute("title")).toBe(
        "mcp__fixture__getPet\nGet a pet",
      );
      expect(within(card).queryByText("mcp__fixture__getPet")).toBeNull();
      expect(within(card).getByText(`${r.changedTool}`)).toBeTruthy();
      const field = (label: string, side: "current" | "new") =>
        within(card).getByRole("textbox", { name: `${label} · ${r[side]}` }) as HTMLTextAreaElement;
      expect(field(r.description, "current").value).toBe("Get a pet");
      expect(field(r.description, "new").value).toBe("Get a pet (v2)");
      expect(field(r.inputSchema, "current").value).toContain('"type": "integer"');
      expect(field(r.inputSchema, "new").value).toContain('"type": "string"');
      expect(field(r.inputSchema, "new").readOnly).toBe(true);
      expect(field(r.connectorData, "current").value).toContain("/pets/{petId}");
      expect(field(r.connectorData, "new").value).toContain("/animals/{petId}");
      // 有变化的项标出来，注解没变不标
      expect(within(card).getByText(r.changed.replace("{field}", r.connectorData))).toBeTruthy();
      expect(within(card).queryByText(r.changed.replace("{field}", r.annotations))).toBeNull();

      // 新工具：只有新定义
      const fresh = screen.getByRole("region", { name: "newOne" });
      expect(within(fresh).getByText(`${r.newTool}`)).toBeTruthy();
      expect(
        (
          within(fresh).getByRole("textbox", {
            name: `${r.description} · ${r.new}`,
          }) as HTMLTextAreaElement
        ).value,
      ).toBe("Brand new");
      expect(
        within(fresh).queryByRole("textbox", { name: `${r.description} · ${r.current}` }),
      ).toBeNull();

      // 不再提供的工具
      expect(screen.getByText("oldOne").getAttribute("title")).toContain("mcp__fixture__oldOne");

      await user.click(
        within(card).getByRole("button", {
          name: r.approveLabel.replace("{tool}", "getPet"),
        }),
      );
      expect(bodyOf(calls.find((c) => c.url.endsWith("/tools/getPet/review")))).toEqual({
        action: "approve",
      });
      await vi.waitFor(() => expect(screen.queryByRole("region", { name: "getPet" })).toBeNull());
      await user.click(
        screen.getByRole("button", {
          name: r.rejectLabel.replace("{tool}", "newOne"),
        }),
      );
      expect(bodyOf(calls.find((c) => c.url.endsWith("/tools/newOne/review")))).toEqual({
        action: "reject",
      });
      expect(await screen.findByText(m.errors.connector.tool_not_pending)).toBeTruthy();
    },
  );

  it.each(LOCALES)(
    "从未复核过的工具按新工具显示完整定义（不对比）；被拒的新工具仍可批准、不能在工具页签启用；不合规的新定义只能拒绝（%s）",
    async (locale) => {
      const m = msgs[locale];
      const r = m.connectors.review;
      const legacy = tool("fresh", {
        key: "mcp__fixture__fresh",
        status: "pending_review",
        description: "Fresh v1",
        reviewedAt: null,
        pending: {
          description: "Fresh v2",
          inputSchema: {},
          annotations: null,
          connectorData: null,
          specHash: "h3",
        },
      });
      const rejected = tool("nope", {
        key: "mcp__fixture__nope",
        status: "disabled",
        description: "Rejected once",
        reviewedAt: null,
        pending: null,
      });
      const broken = tool("broken", {
        key: "mcp__fixture__broken",
        status: "disabled",
        reviewedAt: T,
        issue: "Tool inputSchema must be an object",
        pending: {
          description: "Broken",
          inputSchema: [],
          annotations: null,
          connectorData: null,
          specHash: "h4",
        },
      });
      stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () =>
          json(200, { connector: detail({ tools: [legacy, rejected, broken] }) }),
      });
      await renderDetail({ locale });
      const user = userEvent.setup();
      expect(await screen.findByText(m.connectors.tools.neverReviewed)).toBeTruthy();
      expect(screen.getByRole("switch", { name: enableOf("nope", locale) })).toHaveProperty(
        "disabled",
        true,
      );
      // 页签计数：待复核的，加上带待复核新定义而停用的（不合规的 broken），让管理员注意到
      await user.click(screen.getByRole("tab", { name: `${m.connectors.detail.tabs.review}2` }));

      const fresh = screen.getByRole("region", { name: "fresh" });
      expect(within(fresh).getByText(`${r.newTool}`)).toBeTruthy();
      expect(
        (
          within(fresh).getByRole("textbox", {
            name: `${r.description} · ${r.new}`,
          }) as HTMLTextAreaElement
        ).value,
      ).toBe("Fresh v2");
      expect(
        within(fresh).queryByRole("textbox", { name: `${r.description} · ${r.current}` }),
      ).toBeNull();

      const rej = screen.getByRole("region", { name: "nope" });
      expect(within(rej).getByText(new RegExp(`${r.rejectedNewTool}$`))).toBeTruthy();
      expect(
        within(rej).getByRole("button", {
          name: r.approveLabel.replace("{tool}", "nope"),
        }),
      ).toBeTruthy();
      expect(
        within(rej).queryByRole("button", {
          name: r.rejectLabel.replace("{tool}", "nope"),
        }),
      ).toBeNull();

      const bad = screen.getByRole("region", { name: "broken" });
      expect(within(bad).getByText("Tool inputSchema must be an object")).toBeTruthy();
      expect(
        within(bad).getByRole("button", {
          name: r.approveLabel.replace("{tool}", "broken"),
        }),
      ).toHaveProperty("disabled", true);
      expect(
        within(bad).getByRole("button", {
          name: r.rejectLabel.replace("{tool}", "broken"),
        }),
      ).toHaveProperty("disabled", false);
    },
  );

  it("普通成员：只看对比，没有批准 / 拒绝；没有待复核时显示空状态", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(200, { connector: detail({ tools: [added] }) }),
    });
    await renderDetail({ me: MEMBER });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("tab", { name: `${en.connectors.detail.tabs.review}1` }),
    );
    expect(screen.getByRole("region", { name: "newOne" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.connectors.review.approve })).toBeNull();
    cleanup();
    stubApi({ "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }) });
    await renderDetail();
    await user.click(await screen.findByRole("tab", { name: en.connectors.detail.tabs.review }));
    expect(screen.getByText(en.connectors.review.empty)).toBeTruthy();
  });
});

describe("连接器详情：OAuth 客户端轮换", () => {
  it.each(LOCALES)(
    "客户端凭据流：填 client id 与密钥（密码框）→ PUT credentials/org；成功后清空（%s）",
    async (locale) => {
      const m = msgs[locale];
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () =>
          json(200, {
            connector: detail({
              auth: { type: "oauth_client", ownership: "org", tokenUrl: "https://a/token" },
              credential: { ownership: "org", status: "connected" },
            }),
          }),
        "PUT /api/v1/orgs/o1/connectors/app1/credentials/org": () => noContent(),
      });
      await renderDetail({ locale });
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("tab", { name: m.connectors.detail.tabs.credentials }),
      );
      expect(screen.getByText(m.connectors.credential.rotateVerified)).toBeTruthy();
      const rotate = screen.getByRole("button", { name: m.connectors.credential.rotate });
      expect(rotate).toHaveProperty("disabled", true);
      await user.type(
        screen.getByRole("textbox", { name: m.connectors.oauth.clientIdLabel }),
        "cid2",
      );
      // 客户端凭据流必须带密钥
      expect(rotate).toHaveProperty("disabled", true);
      const secret = screen.getByLabelText(new RegExp(`^${m.connectors.oauth.clientSecretLabel}`));
      expect(secret.getAttribute("type")).toBe("password");
      await user.type(secret, "sec2");
      await user.click(rotate);
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        clientId: "cid2",
        clientSecret: "sec2",
      });
      await vi.waitFor(() => expect(secret).toHaveProperty("value", ""));
    },
  );

  it.each(LOCALES)(
    "授权码流（手填客户端）：提示新客户端不验证、填错会让所有成员重连；自动注册的客户端不能替换（%s）",
    async (locale) => {
      const m = msgs[locale];
      const code = (client: "manual" | "dcr") => ({
        type: "oauth_code",
        ownership: "personal",
        discovery: "mcp",
        client,
      });
      let client: "manual" | "dcr" = "manual";
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () =>
          json(200, {
            connector: detail({
              auth: code(client),
              credential: { ownership: "personal", status: "missing" },
            }),
          }),
        "PUT /api/v1/orgs/o1/connectors/app1/credentials/org": () => noContent(),
      });
      const { container } = await renderDetail({ locale });
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("tab", { name: m.connectors.detail.tabs.credentials }),
      );
      expect(screen.getByText(m.connectors.credential.rotateUnverified)).toBeTruthy();
      expect(screen.getByText(m.connectors.credential.personalHint)).toBeTruthy();
      expect(container.querySelectorAll('[data-variant="primary"]').length).toBeLessThanOrEqual(1);
      await user.type(
        screen.getByRole("textbox", { name: m.connectors.oauth.clientIdLabel }),
        "pub",
      );
      await user.click(screen.getByRole("button", { name: m.connectors.credential.rotate }));
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ clientId: "pub" });

      cleanup();
      client = "dcr";
      await renderDetail({ locale });
      await user.click(
        await screen.findByRole("tab", { name: m.connectors.detail.tabs.credentials }),
      );
      expect(screen.getByText(m.connectors.credential.clientDcr)).toBeTruthy();
      expect(screen.queryByRole("button", { name: m.connectors.credential.rotate })).toBeNull();
    },
  );
});

describe("个人连接（SettingsPage, cards）", () => {
  const routes = (state: { connected: boolean }) => {
    const personal = { auth: { type: "basic", ownership: "personal" } };
    return {
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, { connectors: [summary(personal), summary({ id: "app2", name: "Org app" })] }),
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(200, {
          connector: detail({
            ...personal,
            credential: {
              ownership: "personal",
              status: state.connected ? "connected" : "missing",
            },
          }),
        }),
      "PUT /api/v1/orgs/o1/connectors/app1/credentials/me": () => {
        state.connected = true;
        return noContent();
      },
      "DELETE /api/v1/orgs/o1/connectors/app1/credentials/me": () => {
        state.connected = false;
        return noContent();
      },
    };
  };

  it.each(LOCALES)(
    "只列个人凭据型连接器，一张卡一个按钮；填写凭据在 Sheet 里 PUT credentials/me，已连接可从 ⋯ 清除（%s）",
    async (locale) => {
      const m = msgs[locale];
      const calls = stubApi(routes({ connected: false }));
      const { container } = await renderRouteWithCache("/account/connections", lastStubRoutes(), {
        locale,
      });
      expect(container.querySelector('[data-template="SettingsPage"]')).not.toBeNull();
      expect(container.querySelector('[data-part="settings-nav"]')).not.toBeNull();
      const card = await findCard(m.connections.nav.connections, "Fixture");
      // cards on the page ground: no box in a box, no page-level primary
      expect(findNestedBoxes(container)).toEqual([]);
      expect(container.querySelectorAll('[data-variant="primary"]').length).toBe(0);
      expect(card.id).toBe("connector-app1");
      expect(screen.queryByText("Org app")).toBeNull();
      expect(within(card).getByText(m.connections.missing)).toBeTruthy();
      expect(card.textContent).toContain(m.connectors.auth.basic);
      expect(footControls(card)).toEqual([m.connections.enterCredential]);
      const user = userEvent.setup();
      await user.click(within(card).getByRole("button", { name: m.connections.enterCredential }));
      const sheet = await screen.findByRole("dialog");
      await user.type(within(sheet).getByLabelText(m.connectors.form.usernameLabel), "me");
      await user.type(within(sheet).getByLabelText(m.connectors.form.passwordLabel), "pw");
      await user.click(within(sheet).getByRole("button", { name: m.connections.save }));
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        username: "me",
        password: "pw",
      });
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(await within(card).findByText(m.connections.connected)).toBeTruthy();
      expect(footControls(card)).toEqual([m.connections.updateCredential, MORE[locale]]);
      const items = await openCardMenu(card, MORE[locale]);
      expect(items.map((i) => i.textContent)).toEqual([
        m.connectors.cards.permissions,
        m.connections.clearCredential,
      ]);
      await user.click(items[1] as HTMLElement);
      expect(calls.some((c) => c.method === "DELETE")).toBe(true);
      expect(await within(card).findByText(m.connections.missing)).toBeTruthy();
      expect(footControls(card)).toEqual([m.connections.enterCredential]);
    },
  );

  it("更新凭据 opens the sheet over the saved credential; 权限 in ⋯ opens the permissions sheet", async () => {
    stubApi({
      ...routes({ connected: true }),
      "GET /api/v1/orgs/o1/connectors/app1/tool-policies/me": () => json(200, { tools: [] }),
    });
    await renderRouteWithCache("/account/connections", lastStubRoutes());
    const card = await findCard(en.connections.nav.connections, "Fixture");
    const user = userEvent.setup();
    await user.click(within(card).getByRole("button", { name: en.connections.updateCredential }));
    const sheet = await screen.findByRole("dialog", { name: "Update your credential for Fixture" });
    expect(within(sheet).getByText(en.connections.updateHint)).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: en.connections.cancel }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const items = await openCardMenu(card);
    await user.click(items[0] as HTMLElement);
    expect(
      await screen.findByRole("dialog", {
        name: en.connectors.permissions.title.replace("{name}", "Fixture"),
      }),
    ).toBeTruthy();
  });

  it("#connector-<id> (a conversation's 连接): the card carries the anchor and its credential sheet opens", async () => {
    stubApi(routes({ connected: false }));
    window.history.replaceState(null, "", "/account/connections#connector-app1");
    try {
      await renderRouteWithCache("/account/connections", lastStubRoutes());
      expect(
        await screen.findByRole("dialog", { name: "Enter your credential for Fixture" }),
      ).toBeTruthy();
      expect(document.getElementById("connector-app1")?.tagName).toBe("LI");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});

describe("连接器详情的工具栏刷新", () => {
  it("刷新期间按钮为加载中且不可再点；完成后用返回的连接器替换", async () => {
    let resolve: (r: Response) => void = () => {};
    const refreshed = new Promise<Response>((r) => {
      resolve = r;
    });
    const calls: { method: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push({ method });
        if (method === "POST" && String(input) === "/api/v1/orgs/o1/connectors/app1/refresh") {
          return refreshed;
        }
        if (String(input) === "/api/v1/orgs/o1/connectors/app1")
          return json(200, { connector: detail() });
        throw new Error(`unexpected ${method} ${String(input)}`);
      }),
    );
    await renderDetail();
    const button = await screen.findByRole("button", { name: en.connectors.detail.refresh });
    await userEvent.setup().click(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button).toHaveProperty("disabled", true);
    await act(async () =>
      resolve(
        json(200, { connector: detail({ tools: [tool("search")] }), issues: [], changes: {} }),
      ),
    );
    await vi.waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(screen.queryByText("delete_item")).toBeNull();
  });
});

describe("连接器详情切换组织", () => {
  it("switching org opens the new org's home with a full navigation; the old connector is never read with the new org", async () => {
    resetNavigation("/connectors/app1");
    const me = (current: string) => ({
      ...ME,
      currentOrgId: current,
      memberships: [...ME.memberships, { orgId: "o2", slug: "b", name: "Beta", role: "owner" }],
    });
    const calls = stubApi({
      "PUT /api/v1/me/current-org": () => noContent(),
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
    });
    const { element } = await onServer(detailPage, lastStubRoutes(), { me: me("o1") });
    renderFrame(shellOf(me("o1")), element, {
      locale: "en",
      version: "v0",
    });
    expect(await screen.findByRole("heading", { name: "Fixture" })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: /^Current organization: .*, switch organization$/ }),
    );
    // jsdom has no layout: pick the item with the keyboard (see design menu-submenu tests)
    (await screen.findByRole("menuitemradio", { name: "Beta" })).focus();
    await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
    expect(router.push).not.toHaveBeenCalled();
    // the old org's page stays until the new document replaces it
    expect(screen.getByRole("heading", { name: "Fixture" })).toBeTruthy();
    expect(calls.some((c) => c.url.includes("/orgs/o2/connectors"))).toBe(false);
  });
});

describe("the connectors pages render on the server (web-SSR spec §6)", () => {
  const GUEST = {
    ...ME,
    account: { ...ME.account, isSuperAdmin: false },
    memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "guest" }],
  };
  const routes = {
    "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [summary()] }),
    "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
    "GET /api/v1/orgs/o1/components?kind=connector_template": () => json(200, { components: [] }),
  };

  it("/connectors: a first render from the hydrated cache makes no browser read (guests too)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/connectors", routes, { me: GUEST });
    expect(within(screen.getByRole("list", { name: en.connectors.title })).getByText("Fixture"));
    await settle();
    expect(browser).toEqual([]);
  });

  it("/connectors: an empty cache shows the template's loading state, then the data", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/connectors", {
      "GET /api/v1/orgs/o1/connectors": async () => {
        await held;
        return json(200, { connectors: [summary()] });
      },
    });
    await vi.waitFor(() => {
      if (document.querySelector('[data-template="ListPage"]') === null) throw new Error("no page");
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.getByText(en.connectors.description)).toBeTruthy();
    expect(screen.queryByText("Fixture")).toBeNull();
    await act(async () => release());
    expect(await screen.findByText("Fixture")).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/connectors: no org renders nothing and setup allows the page", async () => {
    const none = await renderRouteWithCache("/connectors", routes, {
      me: { ...ME, currentOrgId: null },
    });
    expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
    expect(document.body.textContent).toBe("");
    cleanup();
    await renderRouteWithCache("/connectors", routes, { readiness: NOT_READY });
    expect(within(screen.getByRole("list", { name: en.connectors.title })).getByText("Fixture"));
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("/connectors/<id>: a first render from the hydrated cache makes no browser read (guests too)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/connectors/app1", routes, { me: GUEST });
    expect(screen.getByRole("heading", { level: 1, name: "Fixture" })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/connectors/<id>: an empty cache shows the template's loading state, then the data", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/connectors/app1", {
      "GET /api/v1/orgs/o1/connectors/app1": async () => {
        await held;
        return json(200, { connector: detail() });
      },
    });
    await vi.waitFor(() => {
      if (document.querySelector('[data-template="DetailPage"]') === null)
        throw new Error("no page");
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByRole("heading", { level: 1, name: "Fixture" })).toBeNull();
    // the facts block's four rows, then the tools tab's card (its title and, for a manager, an
    // action slot over the rows)
    const page = document.querySelector('[data-template="DetailPage"]') as HTMLElement;
    expect(page.querySelectorAll('[data-part="loading-shaped-card"]')).toHaveLength(1);
    expect(page.querySelector(".cb-body-inspector")).toBeNull();
    expect(
      page.querySelectorAll('[data-part="detail-facts"] [data-part="key-value-row"]'),
    ).toHaveLength(4);
    await act(async () => release());
    expect(await screen.findByRole("heading", { level: 1, name: "Fixture" })).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/connectors/<id>: a connector the kernel does not find is the not-found state in the shell", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/connectors/app1", {
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(404, { error: { code: "connector.not_found", message: "x" } }),
    });
    expect(screen.getByRole("heading", { level: 1, name: en.notFound.title })).toBeTruthy();
  });

  it("/connectors/<id>: no org renders nothing and setup allows the page", async () => {
    const none = await renderRouteWithCache("/connectors/app1", routes, {
      me: { ...ME, currentOrgId: null },
    });
    expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
    expect(document.body.textContent).toBe("");
    cleanup();
    await renderRouteWithCache("/connectors/app1", routes, { readiness: NOT_READY });
    expect(screen.getByRole("heading", { level: 1, name: "Fixture" })).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe("connector mutations update the cache", () => {
  const listState = (client: {
    getQueryState(k: unknown[]): { isInvalidated: boolean } | undefined;
  }) => client.getQueryState(["org", "o1", "connectors"])?.isInvalidated;

  it("saving the settings sets the cached connector and invalidates connectors", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
      "PATCH /api/v1/orgs/o1/connectors/app1": (c) =>
        json(200, { connector: detail(bodyOf(c) as Record<string, unknown>) }),
    });
    const { client } = await renderDetail();
    // the list is cached (as after a visit to /connectors)
    client.setQueryData(["org", "o1", "connectors"], { connectors: [summary()] });
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: en.connectors.detail.tabs.settings }));
    const name = screen.getByRole("textbox", {
      name: new RegExp(`^${en.connectors.form.nameLabel}`),
    });
    await user.clear(name);
    await user.type(name, "Renamed");
    await user.click(screen.getByRole("button", { name: en.connectors.settings.save }));
    await vi.waitFor(() =>
      expect(
        (client.getQueryData(["org", "o1", "connector", "app1"]) as { name: string }).name,
      ).toBe("Renamed"),
    );
    // the connector comes from the answer: it is not read again
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "PATCH /api/v1/orgs/o1/connectors/app1",
    ]);
    expect(listState(client)).toBe(true);
  });

  it.each(LOCALES)(
    "设置: the own description saves, the template's in the page language stands in as its placeholder; blank clears it (%s)",
    async (locale) => {
      const m = msgs[locale];
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () =>
          json(200, {
            connector: detail({
              description: null,
              templateDescription: "Fixture tools.",
              templateDescriptionZh: "测试工具。",
            }),
          }),
        "PATCH /api/v1/orgs/o1/connectors/app1": (c) =>
          json(200, { connector: detail(bodyOf(c) as Record<string, unknown>) }),
      });
      await renderDetail({ locale });
      const user = userEvent.setup();
      await user.click(await screen.findByRole("tab", { name: m.connectors.detail.tabs.settings }));
      const field = screen.getByRole("textbox", {
        name: new RegExp(`^${m.connectors.form.descriptionLabel}`),
      });
      expect(field.getAttribute("placeholder")).toBe(
        locale === "zh" ? "测试工具。" : "Fixture tools.",
      );
      expect(screen.getByText(m.connectors.settings.descriptionFallback)).toBeTruthy();
      await user.type(field, "  Our fixture  ");
      await user.click(screen.getByRole("button", { name: m.connectors.settings.save }));
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toMatchObject({
          description: "Our fixture",
        }),
      );
      // the answer has the own description: clearing it sends null
      expect(await screen.findByText(m.connectors.settings.saved)).toBeTruthy();
      await user.clear(field);
      await user.click(screen.getByRole("button", { name: m.connectors.settings.save }));
      await vi.waitFor(() =>
        expect(bodyOf(calls.filter((c) => c.method === "PATCH")[1])).toMatchObject({
          description: null,
        }),
      );
    },
  );

  it("Git 推送: an org admin picks the default; the answer replaces the cached connector", async () => {
    const GIT = { hosts: [{ host: "github.com", username: "x-access-token" }] };
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(200, { connector: detail({ git: GIT, gitPushPolicy: "ask" }) }),
      "PUT /api/v1/orgs/o1/connectors/app1/git-push-policy": (c) =>
        json(200, {
          connector: detail({ git: GIT, gitPushPolicy: (bodyOf(c) as { policy: string }).policy }),
        }),
    });
    const { client } = await renderDetail();
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: en.connectors.detail.tabs.settings }));
    // a shared credential: Ask asks every time (only a personal credential's member may always
    // allow a repository)
    expect(
      screen.getByText(en.connectors.gitPush.hintShared.replace("{hosts}", "github.com")),
    ).toBeTruthy();
    const select = screen.getByRole("combobox", {
      name: new RegExp(`^${en.connectors.gitPush.label}`),
    });
    await pickOption(select, "deny", user);
    const card = select.closest<HTMLElement>('[data-part="card"]') ?? document.body;
    await user.click(within(card).getByRole("button", { name: en.connectors.settings.save }));
    await vi.waitFor(() =>
      expect(
        (client.getQueryData(["org", "o1", "connector", "app1"]) as { gitPushPolicy: string })
          .gitPushPolicy,
      ).toBe("deny"),
    );
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "PUT /api/v1/orgs/o1/connectors/app1/git-push-policy",
    ]);
    expect(bodyOf(calls[0])).toEqual({ policy: "deny" });
  });

  it("Git 推送: the select follows a saved value that changes while the tab is open", async () => {
    const GIT = { hosts: [{ host: "github.com", username: "x-access-token" }] };
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(200, { connector: detail({ git: GIT, gitPushPolicy: "ask" }) }),
    });
    const { client } = await renderDetail();
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: en.connectors.detail.tabs.settings }));
    const select = () =>
      screen.getByRole("combobox", { name: new RegExp(`^${en.connectors.gitPush.label}`) });
    expect(select().textContent).toContain(en.connectors.policy.ask);
    act(() => {
      client.setQueryData(["org", "o1", "connector", "app1"], {
        ...detail({ git: GIT, gitPushPolicy: "deny" }),
      });
    });
    await vi.waitFor(() => expect(select().textContent).toContain(en.connectors.policy.deny));
  });

  it("Git 推送: members read the default; a connector without git hosts has no such card", async () => {
    const GIT = { hosts: [{ host: "github.com", username: "x-access-token" }] };
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(200, {
          connector: detail({
            git: GIT,
            gitPushPolicy: "allow",
            auth: { type: "bearer", ownership: "personal" },
          }),
        }),
    });
    await renderDetail({ me: MEMBER });
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: en.connectors.detail.tabs.settings }));
    // personal credentials: each member may always allow a repository
    expect(
      screen.getByText(en.connectors.gitPush.hint.replace("{hosts}", "github.com")),
    ).toBeTruthy();
    const select = screen.getByRole("combobox", {
      name: new RegExp(`^${en.connectors.gitPush.label}`),
    });
    expect(select).toHaveProperty("disabled", true);
    expect(select.textContent).toContain(en.connectors.policy.allow);
    cleanup();
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
    });
    await renderDetail();
    await userEvent
      .setup()
      .click(screen.getByRole("tab", { name: en.connectors.detail.tabs.settings }));
    expect(screen.queryByText(en.connectors.gitPush.title)).toBeNull();
  });

  it("deleting a connector invalidates connectors and forgets it once the page is left", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: detail() }),
      "DELETE /api/v1/orgs/o1/connectors/app1": () => noContent(),
    });
    const { client, unmount } = await renderDetail();
    client.setQueryData(["org", "o1", "connectors"], { connectors: [summary()] });
    const s = en.connectors.settings;
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: en.connectors.detail.tabs.settings }));
    await user.click(screen.getByRole("button", { name: s.delete }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "Fixture");
    await user.click(within(dialog).getByRole("button", { name: s.delete }));
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/connectors"));
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "DELETE /api/v1/orgs/o1/connectors/app1",
    ]);
    expect(listState(client)).toBe(true);
    // still cached while the page shows (no read before the navigation), gone once it is left
    expect(client.getQueryData(["org", "o1", "connector", "app1"])).toBeDefined();
    unmount();
    expect(client.getQueryState(["org", "o1", "connector", "app1"])).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "DELETE /api/v1/orgs/o1/connectors/app1",
    ]);
  });
});
