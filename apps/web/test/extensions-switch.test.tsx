import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type { Me } from "../src/lib/session";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { expectNoFirstPaintFetch } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const msgs = { zh, en } as const;
const BASE = "/api/v1/orgs/o1";

/** An extension of an installed plugin, on in the org. */
const TODO = {
  plugin: "todo",
  version: "1.0.0",
  enabled: true,
  configurable: false,
  permissions: [],
  available: true,
  status: "enabled",
  required: false,
  catalogItem: { itemId: "i1", scope: "optional" },
  canonicalItemId: "i1",
  switchable: true,
  pluginUsable: true,
  overrideState: "none",
  needsConfig: false,
  provides: ["tool@1"],
};

/** Declared in the startup config: no plugin path, its own page on the Plugins surface. */
const LOCAL = { ...TODO, plugin: "local-ext", catalogItem: null, pluginUsable: null };

/** The plugin `todo` ships in (the canonical plugin of its extension page). */
const ITEM = {
  id: "i1",
  name: "todo",
  publisher: "Acme",
  displayName: null,
  description: "",
  scope: "optional",
  builtin: false,
  disabled: false,
  latestVersion: "1.0.0",
  versions: ["1.0.0"],
  source: "file",
  updatedAt: "2026-10-22T00:00:00.000Z",
  state: "on",
  switchable: true,
  notDeployed: false,
  installed: { pluginInstallId: "pi1", version: "1.0.0", upgradeAvailable: null },
  request: null,
  componentCounts: { extension: 1, skills: 0, connectorTemplates: 0, agentTemplates: 0, themes: 0 },
  sourceFormat: "capybara",
};

const api = (extensions: unknown[] = [TODO, LOCAL], item: object = ITEM) =>
  stubApi({
    [`GET ${BASE}/extensions`]: () => json(200, { extensions }),
    [`PUT ${BASE}/extensions/todo`]: (c) =>
      json(200, { extension: { ...TODO, ...(bodyOf(c) as object) } }),
    [`PUT ${BASE}/extensions/local-ext`]: (c) =>
      json(200, { extension: { ...LOCAL, ...(bodyOf(c) as object) } }),
    [`GET ${BASE}/catalog/i1`]: () =>
      json(200, {
        item,
        hasIcon: false,
        extension: "todo",
        templates: [],
        dependencies: [],
        skills: [],
        agents: [],
      }),
    [`GET ${BASE}/components?itemId=i1`]: () => json(200, { components: [] }),
    [`GET ${BASE}/connectors`]: () => json(200, { connectors: [] }),
    [`GET ${BASE}/plugin-installs`]: () => json(200, { installs: [] }),
    "GET /api/v1/auth/sources": () => json(200, { sources: [] }),
  });

const admin: Me = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "admin" }],
};
const member: Me = {
  ...admin,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};

const LOCAL_PATH = "/plugins/extensions/local-ext";

beforeEach(() => {
  resetNavigation(LOCAL_PATH);
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const puts = (calls: Call[]) => calls.filter((c) => c.method === "PUT");

/** Extension switch spec 2026-12-02: the switch starts or stops the extension, never its plugin. */
describe("the extension page: the extension's own switch", () => {
  it.each(["zh", "en"] as const)(
    "switching off asks once, with no uninstall preview, then writes the switch alone (%s)",
    async (locale) => {
      const m = msgs[locale];
      const calls = api();
      await renderRouteWithCache(LOCAL_PATH, lastStubRoutes(), { locale, me: admin });
      const user = userEvent.setup();
      await user.click(await screen.findByRole("switch"));
      const dialog = await screen.findByRole("dialog", {
        name: m.extensions.switchOff.title.replace("{name}", "local-ext"),
      });
      expect(within(dialog).getByText(m.extensions.switchOff.body)).toBeTruthy();
      expect(within(dialog).queryByText(m.plugins.switchOff.removed)).toBeNull();
      expect(puts(calls)).toEqual([]);
      await user.click(
        within(dialog).getByRole("button", { name: m.extensions.switchOff.confirm }),
      );
      await vi.waitFor(() =>
        expect(puts(calls).map((c) => [c.url, bodyOf(c)])).toEqual([
          [`${BASE}/extensions/local-ext`, { enabled: false }],
        ]),
      );
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      // never the plugin's switch (its package is only read, for the head)
      expect(calls.some((c) => c.method !== "GET" && c.url.includes("/catalog/"))).toBe(false);
    },
  );

  it("the extension page of a plugin's extension switches the extension only, never the catalog switch", async () => {
    resetNavigation("/plugins/extensions/todo");
    const calls = api();
    await renderRouteWithCache("/plugins/extensions/todo", lastStubRoutes(), {
      locale: "en",
      me: admin,
    });
    const status = await screen.findByRole("region", {
      name: en.plugins.extensionTab.status.title,
    });
    const user = userEvent.setup();
    await user.click(within(status).getByRole("switch"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: en.extensions.switchOff.confirm }));
    await vi.waitFor(() =>
      expect(puts(calls).map((c) => c.url)).toEqual([`${BASE}/extensions/todo`]),
    );
    expect(calls.some((c) => c.url.endsWith("/switch"))).toBe(false);
  });

  it("cancelling the confirmation writes nothing", async () => {
    const calls = api();
    await renderRouteWithCache(LOCAL_PATH, lastStubRoutes(), { locale: "en", me: admin });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("switch"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: en.extensions.switchOff.cancel }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(puts(calls)).toEqual([]);
  });

  it("switching on writes at once, without a confirmation", async () => {
    const calls = api([TODO, { ...LOCAL, enabled: false }]);
    await renderRouteWithCache(LOCAL_PATH, lastStubRoutes(), { locale: "en", me: admin });
    expect(await screen.findByText(en.plugins.extensionTab.stopped)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("switch"));
    await vi.waitFor(() => expect(puts(calls).map(bodyOf)).toEqual([{ enabled: true }]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["zh", "en"] as const)(
    "a required or builtin extension's switch is disabled and says why (%s)",
    async (locale) => {
      const m = msgs[locale];
      api([{ ...LOCAL, required: true, switchable: false }]);
      await renderRouteWithCache(LOCAL_PATH, lastStubRoutes(), { locale, me: admin });
      expect((await screen.findByRole("switch")).hasAttribute("disabled")).toBe(true);
      expect(screen.getByText(m.plugins.extensionTab.required)).toBeTruthy();
      cleanup();
      api([{ ...LOCAL, switchable: false }]);
      await renderRouteWithCache(LOCAL_PATH, lastStubRoutes(), { locale, me: admin });
      expect((await screen.findByRole("switch")).hasAttribute("disabled")).toBe(true);
      expect(screen.getByText(m.extensions.platformHint)).toBeTruthy();
    },
  );

  it.each(["zh", "en"] as const)(
    "with its plugin off the switch waits for the plugin page: the extension page never installs the plugin (%s)",
    async (locale) => {
      const m = msgs[locale];
      resetNavigation("/plugins/extensions/todo");
      api([{ ...TODO, enabled: false, pluginUsable: false }], {
        ...ITEM,
        state: "off",
        installed: null,
      });
      await renderRouteWithCache("/plugins/extensions/todo", lastStubRoutes(), {
        locale,
        me: admin,
      });
      const status = await screen.findByRole("region", {
        name: m.plugins.extensionTab.status.title,
      });
      expect(within(status).getByRole("switch").hasAttribute("disabled")).toBe(true);
      expect(within(status).getByText(m.plugins.extensionTab.pluginOff)).toBeTruthy();
      expect(
        within(status)
          .getByRole("link", { name: m.plugins.extensionTab.openOverview })
          .getAttribute("href"),
      ).toBe("/plugins/i1");
    },
  );
});

describe("/plugins/extensions/[name]: the deployment extension's page", () => {
  it("guests get the no-access state and nothing is read", async () => {
    const guest: Me = {
      ...admin,
      memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "guest" }],
    };
    const { calls } = await renderRouteWithCache(LOCAL_PATH, {}, { locale: "en", me: guest });
    expect(await screen.findByText(en.roles.noAccess.title)).toBeTruthy();
    expect(calls.some((c) => c.url.includes("/extensions"))).toBe(false);
  });

  it("members read it: the state in words, no switch, and nothing written (Review Focus 2)", async () => {
    // the kernel's member projection: no permissions; overridable fields still say so
    const { permissions: _, ...projected } = { ...LOCAL, overrideState: "following" };
    const calls = api([TODO, projected]);
    const { calls: server } = await renderRouteWithCache(LOCAL_PATH, lastStubRoutes(), {
      locale: "en",
      me: member,
    });
    expect(await screen.findByRole("heading", { name: "local-ext", level: 1 })).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(
      screen.getByRole("region", { name: en.plugins.extensionTab.status.title }).textContent,
    ).toContain(en.extensionPage.member.readOnly);
    // the last section is drawn: every section's read has been asked for
    await vi.waitFor(() =>
      expect(
        screen.getByRole("region", { name: en.plugins.extensionTab.details.title }),
      ).toBeTruthy(),
    );
    const urls = [...server, ...calls].map((c) => c.url);
    // no org copy, no directory state, no installs: org admins' routes
    expect(urls.filter((u) => /overrides|directory|plugin-installs/.test(u))).toEqual([]);
    expect(puts(calls)).toEqual([]);
  });

  it("a first render from the hydrated cache makes no browser read", async () => {
    api();
    const routes = lastStubRoutes();
    await renderRouteWithCache(LOCAL_PATH, routes, { locale: "en", me: admin });
    const browser = expectNoFirstPaintFetch();
    expect(await screen.findByRole("heading", { name: "local-ext", level: 1 })).toBeTruthy();
    expect(screen.getByRole("switch")).toBeTruthy();
    expect(browser).toEqual([]);
  });

  it("an empty cache shows the template's loading state, then the data", async () => {
    api();
    const routes = lastStubRoutes();
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache(
      LOCAL_PATH,
      {
        ...routes,
        [`GET ${BASE}/extensions`]: async (c) => {
          await held;
          return (routes[`GET ${BASE}/extensions`] as (c: unknown) => Response)(c);
        },
      },
      { locale: "en", me: admin },
    );
    await vi.waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
    expect(screen.queryByRole("switch")).toBeNull();
    await act(async () => release());
    expect(await screen.findByRole("switch")).toBeTruthy();
  });

  it("an extension the org does not see is the not-found state", async () => {
    api([TODO]);
    await renderRouteWithCache(LOCAL_PATH, lastStubRoutes(), { locale: "en", me: admin });
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
