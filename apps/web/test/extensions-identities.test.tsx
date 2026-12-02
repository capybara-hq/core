import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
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
  resetNavigation("/extensions");
  // The tab is written to the URL (`?tab=`): every test starts on a clean one.
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A web extension providing both web points: in 网页 once. */
const JINA = {
  ...CORE,
  plugin: "jina",
  displayName: { zh: "Jina", en: "Jina" },
  enabled: false,
  permissions: [
    {
      category: "provides",
      sensitive: false,
      items: ["web-search@1", "web-fetch@1"],
      entries: [
        { value: "web-search@1", sensitive: false },
        { value: "web-fetch@1", sensitive: false },
      ],
    },
  ],
  provides: ["web-search@1", "web-fetch@1"],
};
/** Spans two tabs: a model provider and a sandbox, plus agent tools. */
const DUO = {
  ...CORE,
  plugin: "duo",
  enabled: true,
  permissions: [
    {
      category: "provides",
      sensitive: false,
      items: ["model-provider@2", "device-provider@1"],
      entries: [
        { value: "model-provider@2", sensitive: false },
        { value: "device-provider@1", sensitive: false },
      ],
    },
    {
      category: "tools",
      sensitive: true,
      items: ["run"],
      entries: [{ value: "run", sensitive: true, reason: "tools" }],
    },
  ],
  provides: ["model-provider@2", "device-provider@1"],
};

const isDisabled = (el: HTMLElement) =>
  el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
/** The table's rows (the header row left out), as their first cell's name. */
const rowNames = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((r) => r.querySelector(".cb-cell-title-name")?.textContent);
/** Opens an extension's Sheet by clicking its row (its name). */
async function openSheet(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByText(name, { selector: ".cb-cell-title-name" }));
  return screen.findByRole("dialog", { name });
}

describe("/extensions (ListPage + DataTable by capability, details in a Sheet)", () => {
  it.each(["zh", "en"] as const)(
    "tabs carry counts; an extension spanning two tabs is in both and once in 全部; Jina once in 网页 (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      api({
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE, JINA, DUO] }),
      });
      const { container } = await renderRouteWithCache("/extensions", lastStubRoutes(), {
        locale,
      });
      expect(container.querySelector('[data-template="ListPage"]')).not.toBeNull();
      const tabs = screen.getByRole("tablist");
      const tab = (id: keyof typeof m.tabs) =>
        within(tabs).getByRole("tab", { name: new RegExp(`^${m.tabs[id]}`) });
      for (const [id, n] of [
        ["all", 4],
        ["model", 1],
        ["web", 1],
        ["connector", 0],
        ["deviceProvider", 1],
        ["storage", 0],
        // fake-im (channel, directory, tools) and core-dir (an unknown point) fall to the catch-all
        ["tools", 2],
      ] as const) {
        expect(tab(id).textContent).toContain(String(n));
      }
      expect(rowNames()).toHaveLength(4);
      // In 全部 duo shows everything it can do
      const duo = screen.getByRole("row", { name: /duo/ });
      expect(duo.textContent).toContain(m.capability.model);
      expect(duo.textContent).toContain(m.capability.deviceProvider);
      expect(duo.textContent).toContain(m.capability.tools);
      const user = userEvent.setup();
      // Under 沙箱 its row shows only what it provides there
      await user.click(tab("deviceProvider"));
      expect(rowNames()).toEqual(["duo"]);
      const sandboxRow = screen.getByRole("row", { name: /duo/ });
      expect(sandboxRow.textContent).toContain(m.capability.deviceProvider);
      expect(sandboxRow.textContent).not.toContain(m.capability.model);
      expect(window.location.search).toBe("?tab=deviceProvider");
      await user.click(tab("model"));
      expect(rowNames()).toEqual(["duo"]);
      await user.click(tab("web"));
      expect(rowNames()).toEqual(["Jina"]);
      const jina = screen.getByRole("row", { name: /Jina/ });
      expect(jina.textContent).toContain(m.capability.webSearch);
      expect(jina.textContent).toContain(m.capability.webFetch);
      await user.click(tab("connector"));
      expect(screen.getByText(m.emptyTab)).toBeTruthy();
      await user.click(tab("all"));
      expect(window.location.search).toBe("");
    },
  );

  it("?tab= opens that tab; search filters by name and id", async () => {
    api({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE, JINA, DUO] }),
    });
    resetNavigation("/extensions?tab=tools");
    await renderRouteWithCache("/extensions?tab=tools", lastStubRoutes());
    expect(screen.getByRole("tab", { selected: true }).textContent).toContain(
      en.extensions.tabs.tools,
    );
    expect(rowNames().sort()).toEqual(["core-dir", "fake-im"]);
    const user = userEvent.setup();
    await user.type(screen.getByRole("searchbox", { name: en.extensions.search }), "core");
    expect(rowNames()).toEqual(["core-dir"]);
  });

  it("the tab follows the address: a link to the bare page while 工具与界面 is open goes back to 全部", async () => {
    api({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE, JINA, DUO] }),
    });
    resetNavigation("/extensions");
    window.history.replaceState(null, "", "/extensions");
    const { navigate } = await renderRouteWithCache("/extensions", lastStubRoutes());
    await userEvent
      .setup()
      .click(screen.getByRole("tab", { name: new RegExp(`^${en.extensions.tabs.tools}`) }));
    expect(window.location.search).toBe("?tab=tools");
    expect(rowNames().sort()).toEqual(["core-dir", "fake-im"]);
    // the sidebar's 扩展: Next moves the address to the bare page and renders it again
    window.history.replaceState(null, "", "/extensions");
    await act(async () => navigate("/extensions"));
    expect(screen.getByRole("tab", { selected: true }).textContent).toContain(
      en.extensions.tabs.all,
    );
    expect(rowNames()).toHaveLength(4);
  });

  it("sorting: needs attention (待配置) first, then on, then off or unavailable, by name", async () => {
    const m = zh.extensions;
    api({
      [`GET ${BASE}/extensions`]: () =>
        json(200, {
          extensions: [
            { ...CORE, plugin: "zeta-off", enabled: false },
            { ...CORE, plugin: "beta-on" },
            { ...CORE, plugin: "gone", available: false },
            FAKE_IM,
            { ...CORE, plugin: "alpha-on" },
            { ...CORE, plugin: "alpha-off", enabled: false },
          ],
        }),
    });
    await renderRouteWithCache("/extensions", lastStubRoutes(), { locale: "zh" });
    expect(rowNames()).toEqual(["fake-im", "alpha-on", "beta-on", "alpha-off", "gone", "zeta-off"]);
    const fakeIm = screen.getByRole("row", { name: /fake-im/ });
    expect(within(fakeIm).getByText(m.needsConfig).getAttribute("data-tone")).toBe("warn");
  });

  it.each(["zh", "en"] as const)(
    "a row opens its Sheet: the overrides form on top, the state, the permissions folded into one line (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      api({
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE] }),
      });
      await renderRouteWithCache("/extensions", lastStubRoutes(), { locale });
      const user = userEvent.setup();
      const sheet = await openSheet(user, "fake-im");
      expect(await within(sheet).findByRole("textbox", { name: /^url/ })).toBeTruthy();
      expect(
        within(sheet).getByRole("button", { name: msgs[locale].extensions.overrides.saveLabel }),
      ).toBeTruthy();
      // The regions in order (spec §6.7): Config, Status, Permissions; no status line on a valid
      // config
      expect(
        within(sheet)
          .getAllByRole("heading", { level: 3 })
          .map((h) => h.textContent),
      ).toEqual([m.overrides.title, m.stateTitle, m.permissions]);
      expect(sheet.querySelector('[data-part="callout"]')).toBeNull();
      // Folded: one line with the categories' counts and the 「敏感」 mark
      const summary = within(sheet).getByRole("button", { expanded: false });
      expect(summary.textContent).toContain(`${m.category.secrets} 1`);
      expect(summary.textContent).toContain(`${m.category.tools} 1`);
      expect(summary.textContent).toContain(m.sensitive);
      // neither region repeats its heading: no 状态 key, no 权限 word in the folded line
      expect(within(sheet).queryByText(m.stateTitle, { selector: "dt" })).toBeNull();
      expect(summary.textContent?.includes(m.permissions)).toBe(false);
      expect(within(sheet).queryByRole("region", { name: fill(m.permissionsLabel) })).toBeNull();
      await user.click(summary);
      const perms = within(sheet).getByRole("region", { name: fill(m.permissionsLabel) });
      expect(within(perms).getAllByText(m.sensitive)).toHaveLength(2);
      // Only the 「敏感」 mark is yellow; a sensitive item is the plain muted list colour.
      expect(within(perms).getByText("· post_announcement").getAttribute("data-tone")).toBe(
        "muted",
      );
      for (const mark of within(perms).getAllByText(m.sensitive)) {
        expect(mark.getAttribute("data-tone")).toBe("warn");
      }
      expect(within(perms).getByText("· channel@1").getAttribute("data-tone")).toBe("muted");
      // One box (acceptance item AB): a row per category in the Sheet, never a card
      expect(within(perms).getByRole("group", { name: m.category.tools })).toBeTruthy();
      expect(sheet.querySelector('[data-part="card"]')).toBeNull();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it.each(["zh", "en"] as const)(
    "the row's switch PUTs enabled without opening the Sheet; then 立即同步 is in the Sheet (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      const calls = api({
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE] }),
        [`PUT ${BASE}/extensions/fake-im`]: (c) =>
          json(200, { extension: { ...FAKE_IM_SET, ...(bodyOf(c) as object) } }),
        [`POST ${BASE}/extensions/fake-im/directory/sync`]: () => json(202, { jobId: "j1" }),
      });
      await renderRouteWithCache("/extensions", lastStubRoutes(), { locale });
      const user = userEvent.setup();
      await user.click(screen.getByRole("switch", { name: fill(m.enableLabel) }));
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true }),
      );
      expect(await screen.findByText(fill(m.enabledToast))).toBeTruthy();
      expect(screen.queryByRole("dialog")).toBeNull();
      const sheet = await openSheet(user, "fake-im");
      await user.click(within(sheet).getByRole("button", { name: fill(m.syncLabel) }));
      expect(await screen.findByText(m.syncStarted)).toBeTruthy();
      expect(calls.some((c) => c.method === "POST")).toBe(true);
    },
  );

  it.each(["zh", "en"] as const)(
    "a member reads the same list: tabs and chips from `provides`, states, no switch; the Sheet has no config or permissions (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      const member = ({ overrideState: _o, permissions: _p, ...rest }: typeof FAKE_IM) => ({
        ...rest,
        needsConfig: false,
      });
      const calls = api({
        [`GET ${BASE}/extensions`]: () =>
          json(200, {
            extensions: [
              { ...member(FAKE_IM), provides: ["channel@1", "directory@1"] },
              {
                ...member(FAKE_IM),
                plugin: "jina",
                enabled: true,
                provides: ["web-search@1", "web-fetch@1"],
              },
            ],
          }),
      });
      await renderRouteWithCache("/extensions", lastStubRoutes(), { locale, me: MEMBER });
      expect(await screen.findByText(m.disabled)).toBeTruthy();
      expect(screen.getByText(msgs[locale].plugins.state.on)).toBeTruthy();
      expect(screen.queryByRole("switch")).toBeNull();
      const tabs = screen.getByRole("tablist");
      const tab = (id: keyof typeof m.tabs) =>
        within(tabs).getByRole("tab", { name: new RegExp(`^${m.tabs[id]}`) });
      expect(tab("all").textContent).toContain("2");
      expect(tab("web").textContent).toContain("1");
      expect(tab("tools").textContent).toContain("1");
      const jina = screen.getByRole("row", { name: /jina/ });
      expect(jina.textContent).toContain(m.capability.webSearch);
      expect(jina.textContent).toContain(m.capability.webFetch);
      expect(screen.getByRole("row", { name: /fake-im/ }).textContent).toContain(
        m.capability.channel,
      );
      const user = userEvent.setup();
      await user.click(tab("web"));
      expect(rowNames()).toEqual(["jina"]);
      await user.click(tab("all"));
      const sheet = await openSheet(user, "fake-im");
      // A member's Sheet: the 状态 region only (no config, no permissions)
      expect(
        within(sheet)
          .getAllByRole("heading", { level: 3 })
          .map((h) => h.textContent),
      ).toEqual([m.stateTitle]);
      expect(within(sheet).getByText(m.capabilitiesTitle)).toBeTruthy();
      expect(within(sheet).getByText(new RegExp(m.capability.directory))).toBeTruthy();
      expect(within(sheet).queryByText(m.permissions)).toBeNull();
      expect(within(sheet).queryByRole("textbox")).toBeNull();
      expect(calls.some((c) => String(c.url).includes("file-previewers"))).toBe(false);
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
                secrets: [],
                permissions: [],
                available: false,
              },
            ],
          }),
      });
      await renderRouteWithCache("/extensions", lastStubRoutes(), { locale });
      const toggle = await screen.findByRole("switch", { name: fill(m.enableLabel) });
      expect(isDisabled(toggle)).toBe(true);
      // A state, not a badge: attention text (warn), never orange.
      const state = screen.getByText(m.unavailable);
      expect(state.closest(".cb-badge")).toBeNull();
      expect(state.getAttribute("data-tone")).toBe("warn");
      // The state and the switch take their content's width, never an ellipsis (F13).
      expect(state.closest("td")?.getAttribute("data-fit")).toBe("true");
      expect(toggle.closest("td")?.getAttribute("data-fit")).toBe("true");
      const user = userEvent.setup();
      await user.click(toggle);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      const sheet = await openSheet(user, "fake-im");
      expect(within(sheet).getByText(m.unavailableHint)).toBeTruthy();
      expect(within(sheet).queryByRole("button", { name: fill(m.syncLabel) })).toBeNull();
    },
  );

  it.each(["zh", "en"] as const)(
    "a required bootstrap plugin: the switch is read-only (always on) with a note, no PUT (%s)",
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
                secrets: [],
                permissions: [],
                provides: [],
                required: true,
                needsConfig: false,
              },
            ],
          }),
      });
      await renderRouteWithCache("/extensions", lastStubRoutes(), { locale });
      const toggle = await screen.findByRole("switch", { name: fill(m.enableLabel) });
      expect(isDisabled(toggle)).toBe(true);
      // On in every org: 已启用 · 平台统一 with the hint, no badge
      const state = screen.getByText(msgs[locale].plugins.state.platform);
      expect(state.closest(".cb-badge")).toBeNull();
      const user = userEvent.setup();
      await user.click(toggle);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      const sheet = await openSheet(user, "fake-im");
      expect(within(sheet).getByText(m.platformHint)).toBeTruthy();
    },
  );

  it("on states read as on the plugins page: a builtin plugin's extension is 已启用 · 平台统一, an `all` one 平台默认启用 (#1226)", async () => {
    api({
      [`GET ${BASE}/extensions`]: () =>
        json(200, {
          extensions: [
            // a builtin plugin's extension: locked on by its plugin, not required
            {
              ...FAKE_IM_SET,
              enabled: true,
              required: false,
              switchable: false,
              catalogItem: { itemId: "i1", scope: "all" },
            },
            { ...CORE, switchable: true, catalogItem: { itemId: "i2", scope: "all" } },
          ],
        }),
    });
    await renderRouteWithCache("/extensions", lastStubRoutes(), { locale: "zh" });
    const rowOf = async (name: string) =>
      (await screen.findByText(name, { selector: ".cb-cell-title-name" })).closest(
        "tr",
      ) as HTMLElement;
    expect(within(await rowOf("fake-im")).getByText(zh.plugins.state.platform)).toBeTruthy();
    expect(
      within(await rowOf("core-dir")).getByText(zh.plugins.state.platformDefault),
    ).toBeTruthy();
  });

  it("missing dependency (extension.dependency_missing): the Sheet opens with the missing points", async () => {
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
    await renderRouteWithCache("/extensions", lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("switch", { name: "Enable fake-im" }));
    const sheet = await screen.findByRole("dialog", { name: "fake-im" });
    const alert = await within(sheet).findByRole("alert");
    expect(alert.textContent).toContain(en.extensions.dependencyMissing);
    expect(alert.textContent).toContain("knowledge@1");
    // The refused switch needs attention: its row says so and sorts first
    const row = screen.getByRole("row", { name: /fake-im/ });
    expect(within(row).getByText(en.extensions.enableFailed).getAttribute("data-tone")).toBe(
      "fail",
    );
  });

  it("still has dependents (extension.has_dependents): lists them and offers a forced disable", async () => {
    const calls = api({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [CORE] }),
      [`GET ${BASE}/extensions/core-dir/tools`]: () => json(200, { tools: [] }),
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
    await renderRouteWithCache("/extensions", lastStubRoutes(), { locale: "zh" });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("switch", { name: "启用 core-dir" }));
    const ask = (name = zh.extensions.switchOff.title.replace("{name}", "core-dir")) =>
      screen.findByRole("dialog", { name });
    await user.click(
      within(await ask()).getByRole("button", { name: zh.extensions.switchOff.confirm }),
    );
    const sheet = await screen.findByRole("dialog", { name: "core-dir" });
    const alert = await within(sheet).findByRole("alert");
    expect(alert.textContent).toContain(zh.extensions.hasDependents);
    expect(alert.textContent).toContain("fake-im");
    expect(alert.textContent).toContain("lark");
    await user.click(within(sheet).getByRole("button", { name: zh.extensions.forceDisable }));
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
    "off with the effective config invalid: 待配置, the switch is on offer and stays 待配置 once on; the Sheet says to configure (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      const calls = api({
        [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM] }),
        [`PUT ${BASE}/extensions/fake-im`]: () =>
          json(200, { extension: { ...FAKE_IM, enabled: true } }),
      });
      await renderRouteWithCache("/extensions", lastStubRoutes(), { locale });
      const toggle = await screen.findByRole("switch", { name: fill(m.enableLabel) });
      // switch on, then configure: as on the Plugins page and the kernel route
      expect(isDisabled(toggle)).toBe(false);
      expect(screen.getByText(m.needsConfig)).toBeTruthy();
      const user = userEvent.setup();
      await user.click(toggle);
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true }),
      );
      await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
      // on, but still waiting for its config: the state says so
      expect(screen.getByText(m.needsConfig)).toBeTruthy();
      const sheet = await openSheet(user, "fake-im");
      const notice = within(sheet).getByText(m.configFirstHint);
      expect(notice.closest('[data-part="callout"]')?.getAttribute("data-tone")).toBe("warn");
      // One form, no save-and-enable: the overrides form has its own save
      expect(await within(sheet).findByRole("textbox", { name: /^url/ })).toBeTruthy();
      expect(within(sheet).getAllByRole("button", { name: m.overrides.saveLabel })).toHaveLength(1);
    },
  );

  it.each([
    ["admin", true],
    ["member", false],
  ] as const)(
    "a needs-config row for an org %s: 待配置 + 配置, or 待管理员配置 alone",
    async (_role, admin) => {
      const m = zh.extensions;
      api({ [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM, CORE] }) });
      await renderRouteWithCache("/extensions", lastStubRoutes(), {
        locale: "zh",
        ...(admin ? {} : { me: MEMBER }),
      });
      const row = await screen.findByRole("row", { name: /fake-im/ });
      const core = screen.getByRole("row", { name: /core-dir/ });
      expect(within(core).queryByRole("button", { name: m.configure })).toBeNull();
      if (admin) {
        expect(within(row).getByText(m.needsConfig)).toBeTruthy();
        const configure = within(row).getByRole("button", { name: m.configure });
        expect(configure.getAttribute("data-no-open")).toBe("true");
        configure.focus();
        await userEvent.setup().keyboard("{Enter}");
        expect(await screen.findByRole("dialog", { name: "fake-im" })).toBeTruthy();
      } else {
        expect(within(row).getByText(m.needsAdmin)).toBeTruthy();
        expect(within(row).queryByText(m.needsConfig)).toBeNull();
        expect(within(row).queryByRole("button")).toBeNull();
      }
    },
  );

  it("on with the effective config invalid and a copy to fill in: the Sheet says so", async () => {
    api({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [{ ...FAKE_IM, enabled: true }] }),
    });
    await renderRouteWithCache("/extensions", lastStubRoutes());
    const sheet = await openSheet(userEvent.setup(), "fake-im");
    expect(within(sheet).getByText(en.extensions.configFirstHint)).toBeTruthy();
  });

  it("the effective config invalid but nothing the org can override: no hint", async () => {
    const platformOnly = { ...FAKE_IM, configurable: false, overrideState: "none" };
    api({ [`GET ${BASE}/extensions`]: () => json(200, { extensions: [platformOnly] }) });
    await renderRouteWithCache("/extensions", lastStubRoutes());
    expect(await screen.findByText(en.extensions.needsConfig)).toBeTruthy();
    const sheet = await openSheet(userEvent.setup(), "fake-im");
    expect(within(sheet).queryByText(en.extensions.configFirstHint)).toBeNull();
  });

  it("a valid effective config: the switch is on offer, no hint", async () => {
    api({ [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET] }) });
    await renderRouteWithCache("/extensions", lastStubRoutes());
    const toggle = await screen.findByRole("switch", { name: "Enable fake-im" });
    expect(isDisabled(toggle)).toBe(false);
    expect(screen.queryByText(en.extensions.needsConfig)).toBeNull();
    const sheet = await openSheet(userEvent.setup(), "fake-im");
    expect(within(sheet).queryByText(en.extensions.configFirstHint)).toBeNull();
  });

  it("#plugin=<name> opens that extension's Sheet, and closing it clears the hash", async () => {
    api({ [`GET ${BASE}/extensions`]: () => json(200, { extensions: [FAKE_IM_SET, CORE] }) });
    window.history.replaceState(null, "", "/#plugin=fake-im");
    await renderRouteWithCache("/extensions", lastStubRoutes());
    const sheet = await screen.findByRole("dialog", { name: "fake-im" });
    expect(within(sheet).getByText(en.extensions.stateTitle)).toBeTruthy();
    await userEvent.setup().keyboard("{Escape}");
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "fake-im" })).toBeNull());
    expect(window.location.hash).toBe("");
  });

  it("the org settings nav has no 扩展 (it is the workspace page)", async () => {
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
