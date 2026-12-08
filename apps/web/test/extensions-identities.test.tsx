import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { ORG_SETTINGS, orgSettingsReply } from "./support/org-settings";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { pickOption } from "./support/select";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const navigateBrowser = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/browser", () => ({ navigateBrowser }));

const msgs = { zh, en } as const;
/** A message with `{plugin}` filled in with fake-im. */
const fill = (s: string, plugin = "fake-im") => s.replace("{plugin}", plugin);
const BASE = "/api/v1/orgs/o1";

/**
 * The page's server reads that a test does not care about answer empty (the previewers, the
 * default providers, the login plugins).
 */
const api = (routes: Parameters<typeof stubApi>[0]) =>
  stubApi({
    [`GET ${BASE}/file-previewers`]: () => json(200, { items: [] }),
    [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
    [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
    "GET /api/v1/auth/sources": () => json(200, { sources: [] }),
    // the 渠道 and 通讯录 sections of fake-im's tab (english-comments-ok: zh UI label)
    [`GET ${BASE}/channels`]: () => json(200, { channels: [] }),
    [`GET ${BASE}/agents`]: () => json(200, { agents: [] }),
    [`GET ${BASE}/extensions/fake-im/directory`]: () =>
      json(200, { state: null, availability: "ready" }),
    [`GET ${BASE}/extensions/fake-im/overrides`]: () =>
      json(200, {
        state: "following",
        valid: true,
        issues: [],
        fields: [{ path: "url", secret: false, platform: { value: "http://dir.test" } }],
      }),
    ...routes,
  });
const MEMBER: Me = {
  ...ME,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};

const FAKE_IM = {
  plugin: "fake-im",
  version: "0.1.0",
  enabled: false,
  needsConfig: true,
  configurable: true,
  overrideState: "following",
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
    {
      category: "secrets",
      sensitive: true,
      items: ["org:token"],
      entries: [{ value: "org:token", sensitive: true, reason: "secrets" }],
    },
    {
      category: "tools",
      sensitive: true,
      items: ["post_announcement"],
      entries: [{ value: "post_announcement", sensitive: true, reason: "tools" }],
    },
  ],
  provides: ["channel@1", "directory@1"],
};
/** fake-im with a valid effective config: switchable. */
const FAKE_IM_SET = { ...FAKE_IM, needsConfig: false };
const CORE = {
  plugin: "core-dir",
  version: "1.0.0",
  enabled: true,
  configurable: false,
  permissions: [
    {
      category: "provides",
      sensitive: false,
      items: ["directory-core@1"],
      entries: [{ value: "directory-core@1", sensitive: false }],
    },
  ],
  provides: ["directory-core@1"],
};

beforeEach(() => {
  resetNavigation("/plugins");
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const isDisabled = (el: HTMLElement) =>
  el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";

/** A deployment extension's page (no canonical plugin): the extension page's content alone. */
const PAGE = (plugin = "fake-im") => `/plugins/extensions/${plugin}`;
async function renderTab(locale: "zh" | "en" = "en", plugin = "fake-im", me?: Me) {
  resetNavigation(PAGE(plugin));
  await renderRouteWithCache(PAGE(plugin), lastStubRoutes(), { locale, ...(me ? { me } : {}) });
  return screen.findByRole("region", { name: msgs[locale].plugins.extensionTab.status.title });
}

describe("the extension page (switch, org configuration, details)", () => {
  it.each(["zh", "en"] as const)(
    "the switch section first, then the org configuration, then the details with the permissions folded into one line (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      const p = msgs[locale].plugins.extensionTab;
      api({
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE] }),
      });
      const status = await renderTab(locale);
      expect(
        within(status).getByRole("switch", {
          name: fill(p.status.switchLabel.replace("{name}", "{plugin}")),
        }),
      ).toBeTruthy();
      const c = msgs[locale].extensionCapability.title;
      // fake-im's fields carry no capability hint: one 配置 section after 渠道 and 通讯录 (english-comments-ok: zh UI label)
      const config = screen.getByRole("region", { name: c.config });
      expect(await within(config).findByRole("textbox", { name: /^url/ })).toBeTruthy();
      expect(within(config).getByRole("button", { name: m.overrides.saveLabel })).toBeTruthy();
      // Layout A: the controls first, the facts after
      const order = screen
        .getAllByRole("heading", { level: 2 })
        .map((h) => h.textContent)
        .filter((t) =>
          [p.status.title, c.channel, c.directory, c.config, p.details.title].includes(t ?? ""),
        );
      expect(order).toEqual([p.status.title, c.channel, c.directory, c.config, p.details.title]);
      // a valid config: no notice
      expect(within(status).queryByText(m.configFirstHint)).toBeNull();
      const details = screen.getByRole("region", { name: p.details.title });
      expect(details.textContent).toContain(m.capability.channel);
      expect(details.textContent).toContain(m.capability.directory);
      // Folded: one line with the categories' counts and the 「敏感」 mark
      const summary = within(details).getByRole("button", { expanded: false });
      expect(summary.textContent).toContain(`${m.category.secrets} 1`);
      expect(summary.textContent).toContain(`${m.category.tools} 1`);
      expect(summary.textContent).toContain(m.sensitive);
      expect(within(details).queryByRole("region", { name: fill(m.permissionsLabel) })).toBeNull();
      const user = userEvent.setup();
      await user.click(summary);
      const perms = within(details).getByRole("region", { name: fill(m.permissionsLabel) });
      expect(within(perms).getAllByText(m.sensitive)).toHaveLength(2);
      // Only the 「敏感」 mark is yellow; a sensitive item is the plain muted list colour.
      expect(within(perms).getByText("· post_announcement").getAttribute("data-tone")).toBe(
        "muted",
      );
      for (const mark of within(perms).getAllByText(m.sensitive)) {
        expect(mark.getAttribute("data-tone")).toBe("warn");
      }
      expect(within(perms).getByRole("group", { name: m.category.tools })).toBeTruthy();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it.each(["zh", "en"] as const)(
    "switching on PUTs enabled at once; then 立即同步 is in the 通讯录 section (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      const calls = api({
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE] }),
        [`PUT ${BASE}/extensions/fake-im`]: (c) =>
          json(200, { extension: { ...FAKE_IM_SET, ...(bodyOf(c) as object) } }),
        [`POST ${BASE}/extensions/fake-im/directory/sync`]: () => json(202, { jobId: "j1" }),
      });
      const status = await renderTab(locale);
      expect(within(status).queryByRole("button", { name: fill(m.syncLabel) })).toBeNull();
      const user = userEvent.setup();
      await user.click(within(status).getByRole("switch"));
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true }),
      );
      expect(await screen.findByText(fill(m.enabledToast))).toBeTruthy();
      expect(screen.queryByRole("dialog")).toBeNull();
      const directory = screen.getByRole("region", {
        name: msgs[locale].extensionCapability.title.directory,
      });
      await user.click(await within(directory).findByRole("button", { name: fill(m.syncLabel) }));
      expect(await screen.findByText(m.syncStarted)).toBeTruthy();
      expect(calls.some((c) => c.method === "POST")).toBe(true);
    },
  );

  it.each(["zh", "en"] as const)(
    "部署上停用的插件：显示「不可用」，开关只读、保留组织的启用设置，没有配置与同步（%s）",
    async (locale) => {
      const m = msgs[locale].extensions;
      const calls = api({
        [`GET ${BASE}/extensions`]: () =>
          json(200, {
            extensions: [
              {
                ...FAKE_IM,
                enabled: true,
                configurable: false,
                permissions: [],
                available: false,
              },
            ],
          }),
      });
      const status = await renderTab(locale);
      const toggle = within(status).getByRole("switch");
      expect(isDisabled(toggle)).toBe(true);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      // A state, not a badge: attention text (warn)
      const state = within(status).getByText(m.unavailable);
      expect(state.closest(".cb-badge")).toBeNull();
      expect(state.getAttribute("data-tone")).toBe("warn");
      expect(within(status).getByText(m.unavailableHint)).toBeTruthy();
      await userEvent.setup().click(toggle);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      expect(screen.queryByRole("button", { name: fill(m.syncLabel) })).toBeNull();
      expect(
        screen.queryByRole("region", { name: msgs[locale].extensionCapability.title.config }),
      ).toBeNull();
    },
  );

  it.each(["zh", "en"] as const)(
    "a required bootstrap plugin: the switch is read-only (always on) with a note, no PUT (%s)",
    async (locale) => {
      const calls = api({
        [`GET ${BASE}/extensions`]: () =>
          json(200, {
            extensions: [
              {
                ...FAKE_IM,
                enabled: true,
                configurable: false,
                permissions: [],
                provides: [],
                required: true,
                needsConfig: false,
                overrideState: "none",
              },
            ],
          }),
      });
      const status = await renderTab(locale);
      const toggle = within(status).getByRole("switch");
      expect(isDisabled(toggle)).toBe(true);
      expect(within(status).getByText(msgs[locale].plugins.extensionTab.required)).toBeTruthy();
      await userEvent.setup().click(toggle);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
    },
  );

  it("missing dependency (extension.dependency_missing): the switch section shows the missing points", async () => {
    api({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET] }),
      [`PUT ${BASE}/extensions/fake-im`]: () =>
        json(409, {
          error: {
            code: "extension.dependency_missing",
            message: "x",
            details: [{ extensionPoint: "knowledge@1" }],
          },
        }),
    });
    const status = await renderTab();
    await userEvent.setup().click(within(status).getByRole("switch"));
    const alert = await within(status).findByRole("alert");
    expect(alert.textContent).toContain(en.extensions.dependencyMissing);
    expect(alert.textContent).toContain("knowledge@1");
  });

  it("still has dependents (extension.has_dependents): lists them and offers a forced disable", async () => {
    const calls = api({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [CORE] }),
      [`PUT ${BASE}/extensions/core-dir`]: (c) =>
        (bodyOf(c) as { force?: boolean }).force
          ? json(200, { extension: { ...CORE, enabled: false } })
          : json(409, {
              error: {
                code: "extension.has_dependents",
                message: "x",
                details: [
                  { plugin: "fake-im", extensionPoint: "directory-core@1" },
                  { plugin: "lark", extensionPoint: "directory-core@1" },
                ],
              },
            }),
    });
    const status = await renderTab("zh", "core-dir");
    const user = userEvent.setup();
    await user.click(within(status).getByRole("switch"));
    const ask = () =>
      screen.findByRole("dialog", {
        name: zh.extensions.switchOff.title.replace("{name}", "core-dir"),
      });
    await user.click(
      within(await ask()).getByRole("button", { name: zh.extensions.switchOff.confirm }),
    );
    const alert = await within(status).findByRole("alert");
    expect(alert.textContent).toContain(zh.extensions.hasDependents);
    expect(alert.textContent).toContain("fake-im");
    expect(alert.textContent).toContain("lark");
    await user.click(within(status).getByRole("button", { name: zh.extensions.forceDisable }));
    // the forced disable asks first too
    await user.click(
      within(await ask()).getByRole("button", { name: zh.extensions.switchOff.confirm }),
    );
    await vi.waitFor(() =>
      expect(bodyOf(calls.filter((c) => c.method === "PUT")[1])).toEqual({
        enabled: false,
        force: true,
      }),
    );
  });

  it.each(["zh", "en"] as const)(
    "off with the effective config invalid: the switch is on offer; the section says to fill in the org configuration below (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      const calls = api({
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM] }),
        [`PUT ${BASE}/extensions/fake-im`]: () =>
          json(200, { extension: { ...FAKE_IM, enabled: true } }),
      });
      const status = await renderTab(locale);
      const toggle = within(status).getByRole("switch");
      // switch on, then configure: as on the plugin's switch and the kernel route
      expect(isDisabled(toggle)).toBe(false);
      expect(within(status).getByText(m.configFirstHint).getAttribute("data-tone")).toBe("warn");
      const user = userEvent.setup();
      await user.click(toggle);
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true }),
      );
      await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
      // on, but still waiting for its config: the line stays
      expect(within(status).getByText(m.configFirstHint)).toBeTruthy();
      // One form, no save-and-enable: the overrides form has its own save
      const config = screen.getByRole("region", {
        name: msgs[locale].extensionCapability.title.config,
      });
      expect(await within(config).findByRole("textbox", { name: /^url/ })).toBeTruthy();
      expect(screen.getAllByRole("button", { name: m.overrides.saveLabel })).toHaveLength(1);
    },
  );

  it("the effective config invalid but nothing the org can override: needs config, no form, no fill-in hint", async () => {
    const platformOnly = { ...FAKE_IM, configurable: false, overrideState: "none" };
    api({ [`GET ${BASE}/extensions`]: () => json(200, { extensions: [platformOnly] }) });
    const status = await renderTab();
    expect(within(status).getByText(en.extensions.needsConfig)).toBeTruthy();
    expect(within(status).queryByText(en.extensions.configFirstHint)).toBeNull();
    expect(screen.queryByRole("region", { name: en.extensionCapability.title.config })).toBeNull();
  });

  it("an old #plugin=<name> link on /plugins goes on to that extension's page", async () => {
    resetNavigation("/plugins");
    api({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE] }),
      [`GET ${BASE}/catalog`]: () => json(200, { items: [] }),
      [`GET ${BASE}/marketplaces/entries`]: () => json(200, { items: [] }),
    });
    window.history.replaceState(null, "", "/plugins#plugin=fake-im");
    await renderRouteWithCache("/plugins", lastStubRoutes());
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith(PAGE("fake-im")));
  });
});

describe("org settings", () => {
  it("the org settings nav has no 扩展 (plugins are the workspace surface)", async () => {
    api({ [`GET ${BASE}/settings`]: () => json(200, ORG_SETTINGS) });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { me: MEMBER });
    await screen.findByText(en.orgSettings.readonly);
    expect(screen.queryByRole("link", { name: en.extensions.title })).toBeNull();
    expect(screen.getByRole("link", { name: en.connections.nav.sandbox })).toBeTruthy();
  });
});

describe("组织设置：IM 语言", () => {
  it.each(["zh", "en"] as const)("改 IM 语言 → PATCH { locale }（%s）", async (locale) => {
    const o = msgs[locale].orgSettings;
    const calls = api({
      [`GET ${BASE}/settings`]: () => json(200, ORG_SETTINGS),
      [`GET ${BASE}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${BASE}/network-allowances`]: () => json(200, { allowances: [] }),
      [`PATCH ${BASE}/settings`]: (c) =>
        json(200, orgSettingsReply({ settings: bodyOf(c) as { locale?: "zh" | "en" } })),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { locale });
    const select = await screen.findByRole("combobox", { name: o.locale.label });
    expect(select).toHaveProperty("value", "en");
    const user = userEvent.setup();
    await pickOption(select, "zh", user);
    const row = screen.getByRole("region", {
      name: locale === "zh" ? "待提交改动" : "Pending changes",
    });
    await user.click(within(row).getByRole("button", { name: o.save }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ locale: "zh" }),
    );
  });

  it("普通成员只读", async () => {
    api({
      [`GET ${BASE}/settings`]: () => json(200, orgSettingsReply({ settings: { locale: "zh" } })),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { me: MEMBER });
    const select = await screen.findByRole("combobox", { name: en.orgSettings.locale.label });
    expect(select).toHaveProperty("value", "zh");
    expect(select).toHaveProperty("disabled", true);
  });
});

const IDENTITY = {
  source: "fake-im:t1",
  externalId: "u-alice",
  email: "alice@corp.example",
  emailVerified: true,
  displayName: "Alice Wong",
  avatarUrl: null,
  linkedVia: "sso",
  createdAt: "2026-10-01T00:00:00Z",
  label: { zh: "假 IM", en: "Fake IM" },
  channel: true,
  login: "on",
};

/** An identity from an IM bind link while its platform's sign-in is on: it needs a link. */
const BOUND = {
  ...IDENTITY,
  externalId: "u-bound",
  email: null,
  displayName: "Bound Bob",
  linkedVia: "bind",
  login: "needs_link",
};

/** A channel-only platform (no sign-in), telegram-like. */
const TELEGRAM = {
  ...IDENTITY,
  source: "telegram:bot1",
  externalId: "tg-1",
  email: null,
  displayName: "Tg Tom",
  linkedVia: "bind",
  label: { zh: "Telegram", en: "Telegram" },
  login: "unsupported",
};

const IDP = { plugin: "fake-idp", label: { zh: "测试身份源", en: "Fake IdP" } };

describe("已绑定账号（SettingsPage）", () => {
  beforeEach(() => {
    resetNavigation("/account/identities");
    navigateBrowser.mockReset();
  });

  it.each(["zh", "en"] as const)(
    "列出账号（平台、租户、IM、登录）；解绑 → DELETE（%s）",
    async (locale) => {
      const m = msgs[locale].identities;
      let identities = [IDENTITY];
      const calls = api({
        "GET /api/v1/me/identities": () => json(200, { identities, linkable: [] }),
        "DELETE /api/v1/me/identities/fake-im%3At1/u-alice": () => {
          identities = [];
          return noContent();
        },
      });
      const { container } = await renderRouteWithCache("/account/identities", lastStubRoutes(), {
        locale,
      });
      expect(container.querySelector('[data-template="SettingsPage"]')).not.toBeNull();
      expect(screen.getByRole("heading", { level: 1, name: m.title })).toBeTruthy();
      const row = await screen.findByRole("row", { name: /Alice Wong/ });
      expect(within(row).getByText(IDENTITY.label[locale])).toBeTruthy();
      expect(within(row).getByText("t1")).toBeTruthy();
      expect(within(row).getByText(m.im.on)).toBeTruthy();
      expect(within(row).getByText(m.login.on)).toBeTruthy();
      expect(findNestedBoxes(container)).toEqual([]);
      const user = userEvent.setup();
      await user.click(
        within(row).getByRole("button", { name: locale === "zh" ? "行操作" : "Row actions" }),
      );
      await user.click(await screen.findByRole("menuitem", { name: m.unlink }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: m.unlink }));
      expect(await screen.findByText(m.empty)).toBeTruthy();
      expect(calls.some((c) => c.method === "DELETE")).toBe(true);
      // unlinking invalidates the identities: they are read again in the browser
      expect(calls.filter((c) => c.method === "GET").map((c) => c.url)).toEqual([
        "/api/v1/me/identities",
      ]);
    },
  );

  it.each(["zh", "en"] as const)(
    "shows 绑定 for an enabled source without an identity: a link intent, then the provider (%s)",
    async (locale) => {
      const m = msgs[locale].identities;
      const calls = api({
        "GET /api/v1/me/identities": () => json(200, { identities: [IDENTITY], linkable: [IDP] }),
        "POST /api/v1/auth/sso/fake-idp/start": () =>
          json(200, { location: "https://idp.example/authorize?state=s" }),
      });
      await renderRouteWithCache("/account/identities", lastStubRoutes(), { locale });
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("button", {
          name: m.link.replace("{platform}", IDP.label[locale]),
        }),
      );
      await vi.waitFor(() =>
        expect(navigateBrowser).toHaveBeenCalledWith("https://idp.example/authorize?state=s"),
      );
      const post = calls.find((c) => c.method === "POST");
      expect(post && bodyOf(post)).toEqual({ intent: "link", returnTo: "/account/identities" });
    },
  );

  it("启用登录 on a needs_link row starts a link intent for its platform", async () => {
    const calls = api({
      "GET /api/v1/me/identities": () => json(200, { identities: [IDENTITY, BOUND], linkable: [] }),
      "POST /api/v1/auth/sso/fake-im/start": () =>
        json(200, { location: "https://im.example/authorize" }),
    });
    await renderRouteWithCache("/account/identities", lastStubRoutes(), { locale: "zh" });
    const verified = await screen.findByRole("row", { name: /Alice Wong/ });
    expect(within(verified).queryByRole("button", { name: zh.identities.login.enable })).toBeNull();
    const bound = screen.getByRole("row", { name: /Bound Bob/ });
    await userEvent
      .setup()
      .click(within(bound).getByRole("button", { name: zh.identities.login.enable }));
    await vi.waitFor(() =>
      expect(navigateBrowser).toHaveBeenCalledWith("https://im.example/authorize"),
    );
    expect(
      calls.some((c) => c.method === "POST" && c.url === "/api/v1/auth/sso/fake-im/start"),
    ).toBe(true);
  });

  it("no 未验证 badge; 不支持 for telegram-like rows, 未开启 when the platform's sign-in is off", async () => {
    api({
      "GET /api/v1/me/identities": () =>
        json(200, {
          identities: [TELEGRAM, { ...BOUND, login: "off" }],
          linkable: [],
        }),
    });
    await renderRouteWithCache("/account/identities", lastStubRoutes(), { locale: "zh" });
    const tg = await screen.findByRole("row", { name: /Tg Tom/ });
    expect(within(tg).getByText(zh.identities.login.unsupported)).toBeTruthy();
    const bound = screen.getByRole("row", { name: /Bound Bob/ });
    expect(within(bound).getByText(zh.identities.login.off)).toBeTruthy();
    expect(screen.queryByText("未验证")).toBeNull();
    expect(screen.queryByRole("button", { name: zh.identities.login.enable })).toBeNull();
  });

  it.each([
    ["identity.taken", (m: typeof en.identities) => m.linkError.identity.taken],
    ["sso.unavailable", (m: typeof en.identities) => m.linkError.sso.unavailable],
    ["sso.session_mismatch", (m: typeof en.identities) => m.linkError.sso.session_mismatch],
    ["bogus", (m: typeof en.identities) => m.linkError.unknown],
  ] as const)("?error=%s shows its message", async (code, text) => {
    resetNavigation(`/account/identities?error=${code}`);
    api({
      "GET /api/v1/me/identities": () => json(200, { identities: [IDENTITY], linkable: [] }),
    });
    await renderRouteWithCache(`/account/identities?error=${code}`, lastStubRoutes());
    expect(
      await screen.findByText(text(en.identities).replace("{product}", "Capybara")),
    ).toBeTruthy();
  });

  it("最后一个登录方式（identity.last_login_method）：对话框里显示原因", async () => {
    api({
      "GET /api/v1/me/identities": () => json(200, { identities: [IDENTITY], linkable: [] }),
      "DELETE /api/v1/me/identities/fake-im%3At1/u-alice": () =>
        json(409, { error: { code: "identity.last_login_method", message: "x" } }),
    });
    await renderRouteWithCache("/account/identities", lastStubRoutes());
    const user = userEvent.setup();
    const row = await screen.findByRole("row", { name: /Alice Wong/ });
    await user.click(within(row).getByRole("button", { name: "Row actions" }));
    await user.click(await screen.findByRole("menuitem", { name: en.identities.unlink }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: en.identities.unlink }));
    expect(await within(dialog).findByText(`${en.errors.identity.last_login_method}`)).toBeTruthy();
  });
});
