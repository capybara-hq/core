import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { adminDeleteDataPreflightQuery } from "../src/lib/query/admin";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

/**
 * The super admin's view of an extension's dedicated database login (provisioning spec "The start
 * gate", "Purge needs a separate durable confirmation"): "Database
 * login not ready" with the cause and Retry, the login fact, "Uninstall and delete data" typed by
 * the name, the kept-data page of an uninstalled extension, and the kept-data block of the list.
 */

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));
const SHA = "a".repeat(64);

type View = Record<string, unknown>;

const login = (over: View = {}): View => ({
  desired: "active",
  state: "ready",
  errorCode: null,
  generation: 3,
  provisionedAt: "2026-12-01T00:00:00.000Z",
  ...over,
});

function plugin(over: View = {}): View {
  return {
    name: "demo",
    version: "1.0.0",
    source: "install",
    sha256: SHA,
    status: "enabled",
    desired: { version: "1.0.0", sha256: SHA, state: "enabled" },
    replicas: [],
    provides: [],
    permissions: [],
    added: [],
    addedItems: [],
    warnings: [],
    removed: [],
    reviewHash: "0123456789abcdef",
    sensitive: false,
    configurable: false,
    configValid: true,
    removable: true,
    required: false,
    installSource: "file",
    uiDropped: [],
    sourceItemIds: [],
    canonicalItemId: null,
    dbLogin: login(),
    ...over,
  };
}

const CONFIG = (name: string) => ({
  plugin: name,
  version: "1.0.0",
  configurable: false,
  schema: null,
  fields: [],
  valid: true,
  validated: true,
  issues: [],
});

/** The routes of an extension page: the list (with `dataKept`), the counts, config and guides. */
function routes(
  extensions: View[],
  dataKept: View[] = [],
  extra: Record<string, (c: Call) => Response> = {},
) {
  const names = [...extensions, ...dataKept].map((v) => String(v.name));
  return stubApi({
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    "GET /api/v1/admin/extensions": () => json(200, { extensions, drainSeconds: 30, dataKept }),
    "GET /api/v1/admin/extensions/counts/orgs": () =>
      json(200, { counts: extensions.map((e) => ({ name: e.name, enabledOrgs: 0 })) }),
    ...Object.fromEntries(
      names.flatMap((n) => [
        [`GET /api/v1/admin/extensions/${n}/guides`, () => json(200, { guides: [] })],
        [`GET /api/v1/admin/extension-permissions/${n}/kills`, () => json(200, { kills: [] })],
        [
          `GET /api/v1/admin/extensions/${n}/delete-data`,
          () => {
            const installed = extensions.find((e) => e.name === n);
            return json(200, {
              blockers: [],
              installed: installed !== undefined,
              enabled: (installed?.desired as { state?: string } | null)?.state === "enabled",
            });
          },
        ],
        [
          `GET /api/v1/admin/extensions/${n}/config`,
          () =>
            extensions.some((e) => e.name === n)
              ? json(200, CONFIG(n))
              : json(404, { error: { code: "extension.not_found", message: "gone" } }),
        ],
      ]),
    ),
    ...extra,
  });
}

const pageOf = (name: string, search = "") => {
  const path = `/admin/plugins/extensions/${name}`;
  resetNavigation(path);
  window.history.replaceState(null, "", `${path}${search}`);
  return path;
};

/** "Uninstall and delete data" from the head's ⋯ menu (decision 3). */
async function openDeleteData(user: ReturnType<typeof userEvent.setup>, label: string) {
  const more = [en.common.moreActions, zh.common.moreActions];
  await user.click(await screen.findByRole("button", { name: (n) => more.includes(n) }));
  await user.click(await screen.findByRole("menuitem", { name: label }));
}

beforeEach(() => {
  resetNavigation("/admin/plugins");
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the extension page: Database login not ready", () => {
  it.each(LOCALES)(
    "a failed login keeps the extension off: the notice names the cause, Retry asks the kernel again (%s)",
    async (locale) => {
      const d = msgs[locale].admin.extensions.dbLogin;
      const calls = routes(
        [
          plugin({
            status: "failed",
            dbLogin: login({ state: "failed", errorCode: "isolated_auth" }),
          }),
        ],
        [],
        { "POST /api/v1/admin/extensions/demo/db-login/retry": () => json(200, { generation: 4 }) },
      );
      await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale });
      expect(await screen.findByText(d.notReady)).toBeTruthy();
      expect(screen.getByText(fill(d.cause, { cause: d.causes.isolated_auth }))).toBeTruthy();
      // the login fact says it failed
      expect(screen.getByText(d.fact).style.width).toBe(locale === "zh" ? "10ch" : "14ch");
      expect(screen.getAllByText(d.state.failed).length).toBeGreaterThan(0);
      await userEvent.setup().click(screen.getByRole("button", { name: d.retry }));
      await vi.waitFor(() =>
        expect(
          calls.filter((c) => c.method === "POST" && c.url.endsWith("/demo/db-login/retry")),
        ).toHaveLength(1),
      );
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it.each([
    ["pending", login({ state: "pending" }), "pending"],
    [
      "purge_settling",
      login({ desired: "purged", state: "pending", errorCode: "purge_settling" }),
      "purge_settling",
    ],
    [
      "purge_unconfirmed",
      login({ desired: "purged", state: "failed", errorCode: "purge_unconfirmed" }),
      "purge_unconfirmed",
    ],
    ["an unknown code", login({ state: "failed", errorCode: "brand_new_code" }), null],
  ] as const)(
    "an enabled extension whose login is %s: the notice with its cause",
    async (_, l, key) => {
      const d = en.admin.extensions.dbLogin;
      routes([plugin({ status: "converging", dbLogin: l })]);
      await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale: "en" });
      expect(await screen.findByText(d.notReady)).toBeTruthy();
      const cause = key === null ? "brand_new_code" : d.causes[key];
      expect(screen.getByText(fill(d.cause, { cause }))).toBeTruthy();
      expect(screen.getByRole("button", { name: d.retry })).toBeTruthy();
    },
  );

  it("no login row yet: the notice says when one is made, and offers no retry (nothing to retry)", async () => {
    const d = en.admin.extensions.dbLogin;
    routes([plugin({ status: "converging", dbLogin: null })]);
    await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(d.notReady)).toBeTruthy();
    expect(screen.getByText(fill(d.cause, { cause: d.causes.none }))).toBeTruthy();
    expect(screen.queryByRole("button", { name: d.retry })).toBeNull();
    expect(screen.getByText(d.state.none)).toBeTruthy();
  });

  it("a ready login: no notice, the fact says ready", async () => {
    const d = en.admin.extensions.dbLogin;
    routes([plugin()]);
    await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(d.fact)).toBeTruthy();
    expect(screen.getByText(d.state.ready)).toBeTruthy();
    expect(screen.queryByText(d.notReady)).toBeNull();
  });

  it("a disabled extension with a disabled login: no notice (the login follows the switch)", async () => {
    const d = en.admin.extensions.dbLogin;
    routes([
      plugin({
        status: "disabled",
        desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
        dbLogin: login({ desired: "disabled", state: "disabled" }),
      }),
    ]);
    await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(d.fact)).toBeTruthy();
    // the status mark says Disabled too
    expect(screen.getAllByText(d.state.disabled).length).toBeGreaterThan(1);
    expect(screen.queryByText(d.notReady)).toBeNull();
  });

  it("a degraded view (no dbLogin, its status unreadable): no fact, no notice, no delete-data action", async () => {
    const d = en.admin.extensions.dbLogin;
    const { dbLogin: _, ...degraded } = plugin();
    routes([degraded]);
    await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale: "en" });
    await screen.findByRole("switch");
    expect(screen.queryByText(d.fact)).toBeNull();
    expect(screen.queryByText(d.notReady)).toBeNull();
    expect(screen.queryByRole("button", { name: d.deleteData.action })).toBeNull();
    // the head's ⋯ menu holds only the disabled uninstall, so it is not drawn
    expect(screen.queryByRole("button", { name: en.common.moreActions })).toBeNull();
  });
});

describe("the extension page: uninstall and delete data", () => {
  it.each(LOCALES)(
    "typed by the name, it confirms once and opens the extension's page for the progress (%s)",
    async (locale) => {
      const d = msgs[locale].admin.extensions.dbLogin.deleteData;
      const calls = routes([plugin()], [], {
        "POST /api/v1/admin/extensions/demo/delete-data": () => json(202, { generation: 5 }),
      });
      await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale });
      const user = userEvent.setup();
      await openDeleteData(user, d.action);
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(fill(d.title, { name: "demo" }))).toBeTruthy();
      // it is on: the dialog says what turning it off does, as the plain disable does
      expect(await within(dialog).findByText(fill(d.disableHint, { seconds: 30 }))).toBeTruthy();
      expect(within(dialog).getByText(d.irreversible)).toBeTruthy();
      const confirm = within(dialog).getByRole("button", { name: d.confirm });
      expect(confirm).toHaveProperty("disabled", true);
      await user.type(within(dialog).getByRole("textbox"), "demo");
      await user.click(confirm);
      await vi.waitFor(() =>
        expect(router.push).toHaveBeenCalledWith("/admin/plugins/extensions/demo"),
      );
      const posts = calls.filter((c) => c.method === "POST" && c.url.endsWith("/demo/delete-data"));
      expect(posts).toHaveLength(1);
      expect(bodyOf(posts[0])).toEqual({ confirm: "demo" });
    },
  );

  it.each(LOCALES)(
    "a catalog plugin of any owner still ships it: listed with a link to its own page, the confirm stays off (%s)",
    async (locale) => {
      const d = msgs[locale].admin.extensions.dbLogin.deleteData;
      const entry = (itemId: string, owner: View, builtin = false) => ({
        reason: "catalog",
        itemId,
        name: "demo",
        displayName: null,
        owner,
        builtin,
      });
      const calls = routes([plugin()], [], {
        "GET /api/v1/admin/extensions/demo/delete-data": () =>
          json(200, {
            blockers: [
              entry("i-platform", { kind: "platform" }),
              entry("i-theirs", { kind: "org", orgId: "o2", name: "Globex" }),
              entry("i-builtin", { kind: "platform" }, true),
            ],
            installed: true,
            enabled: true,
          }),
      });
      await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale });
      const user = userEvent.setup();
      await openDeleteData(user, d.action);
      const dialog = await screen.findByRole("dialog");
      expect(await within(dialog).findByText(d.blockedTitle)).toBeTruthy();
      // it is on: its plugins' delete needs it off first
      expect(within(dialog).getByText(d.blocked.offFirst)).toBeTruthy();
      expect(
        within(dialog).getAllByText(
          fill(d.blocked.plugin, { plugin: "demo", owner: d.owner.platform }),
        ),
      ).toHaveLength(2);
      expect(
        within(dialog).getByText(fill(d.blocked.plugin, { plugin: "demo", owner: "Globex" })),
      ).toBeTruthy();
      expect(within(dialog).getByText(d.blocked.builtin)).toBeTruthy();
      const links = within(dialog)
        .getAllByRole("link", { name: d.blocked.openPlugin })
        .map((a) => a.getAttribute("href"));
      expect(links).toEqual(["/admin/plugins/i-platform", "/admin/plugins/i-theirs"]);
      await user.type(within(dialog).getByRole("textbox"), "demo");
      expect(within(dialog).getByRole("button", { name: d.confirm })).toHaveProperty(
        "disabled",
        true,
      );
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    },
  );

  it("a refusal stays in the dialog in words", async () => {
    const d = en.admin.extensions.dbLogin.deleteData;
    routes([plugin()], [], {
      "POST /api/v1/admin/extensions/demo/delete-data": () =>
        json(409, {
          error: {
            code: "extension.purge_incomplete",
            message: "half",
            details: [{ done: ["disabled"], cause: "internal" }],
          },
        }),
    });
    await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale: "en" });
    const user = userEvent.setup();
    await openDeleteData(user, d.action);
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "demo");
    await user.click(within(dialog).getByRole("button", { name: d.confirm }));
    expect(await within(dialog).findByText(en.errors.extension.purge_incomplete)).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("the Platform handoff link (?deleteData=1) opens the confirmation; nothing is sent", async () => {
    const d = en.admin.extensions.dbLogin.deleteData;
    const calls = routes([plugin()]);
    await renderRouteWithCache(pageOf("demo", "?deleteData=1"), lastStubRoutes(), {
      locale: "en",
    });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(fill(d.title, { name: "demo" }))).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    // closing it takes the parameter out of the address
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(router.replace).toHaveBeenCalledWith("/admin/plugins/extensions/demo");
  });

  it.each([
    ["required", { required: true, removable: false }],
    ["shipped by a built-in plugin", { builtin: true }],
    ["config-declared", { source: "config", installSource: null, desired: null }],
  ] as const)("no delete-data action for an extension %s", async (_, over) => {
    routes([plugin(over)]);
    await renderRouteWithCache(pageOf("demo"), lastStubRoutes(), { locale: "en" });
    await screen.findByRole("switch");
    expect(
      screen.queryByRole("button", { name: en.admin.extensions.dbLogin.deleteData.action }),
    ).toBeNull();
    // nothing to act on in the head's ⋯ menu (a lone disabled uninstall is not drawn)
    expect(screen.queryByRole("button", { name: en.common.moreActions })).toBeNull();
  });
});

describe("an uninstalled extension whose data is kept", () => {
  const kept = (over: View = {}): View => ({
    name: "gone",
    dbLogin: login({ desired: "disabled", state: "disabled", provisionedAt: null, ...over }),
  });

  it.each(LOCALES)(
    "its page says the data is kept and deletes it after the typed confirmation (%s)",
    async (locale) => {
      const k = msgs[locale].admin.extensions.dbLogin.kept;
      const d = msgs[locale].admin.extensions.dbLogin.deleteData;
      const calls = routes([], [kept()], {
        "POST /api/v1/admin/extensions/gone/delete-data": () => json(202, { generation: 7 }),
      });
      await renderRouteWithCache(pageOf("gone"), lastStubRoutes(), { locale });
      expect(await screen.findByText(k.description)).toBeTruthy();
      expect(screen.getByText(k.state.kept)).toBeTruthy();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: k.action }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(fill(d.titleKept, { name: "gone" }))).toBeTruthy();
      expect(within(dialog).queryByText(fill(d.disableHint, { seconds: 30 }))).toBeNull();
      await user.type(within(dialog).getByRole("textbox"), "gone");
      await user.click(within(dialog).getByRole("button", { name: d.confirmKept }));
      await vi.waitFor(() =>
        expect(
          calls.filter((c) => c.method === "POST" && c.url.endsWith("/gone/delete-data")),
        ).toHaveLength(1),
      );
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("a deletion settling: says so with the cause, no second delete", async () => {
    const d = en.admin.extensions.dbLogin;
    routes([], [kept({ desired: "purged", state: "pending", errorCode: "purge_settling" })]);
    await renderRouteWithCache(pageOf("gone"), lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(d.kept.state.purging)).toBeTruthy();
    expect(screen.getByText(fill(d.cause, { cause: d.causes.purge_settling }))).toBeTruthy();
    expect(screen.queryByRole("button", { name: d.kept.action })).toBeNull();
  });

  it("a failed deletion: the cause and Retry", async () => {
    const d = en.admin.extensions.dbLogin;
    const calls = routes(
      [],
      [kept({ desired: "purged", state: "failed", errorCode: "owned_outside_schema" })],
      { "POST /api/v1/admin/extensions/gone/db-login/retry": () => json(200, { generation: 8 }) },
    );
    await renderRouteWithCache(pageOf("gone"), lastStubRoutes(), { locale: "en" });
    expect(
      await screen.findByText(fill(d.cause, { cause: d.causes.owned_outside_schema })),
    ).toBeTruthy();
    expect(screen.getByText(d.kept.state.purgeFailed)).toBeTruthy();
    expect(screen.getByText(d.kept.purgeFailedHint)).toBeTruthy();
    expect(screen.queryByRole("button", { name: d.kept.action })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: d.retry }));
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/gone/db-login/retry"))).toBe(
        true,
      ),
    );
  });

  it("an unknown name with no kept data is not found", async () => {
    routes([], [], {
      "GET /api/v1/admin/extensions/nothing/config": () =>
        json(404, { error: { code: "extension.not_found", message: "gone" } }),
    });
    await renderRouteWithCache(pageOf("nothing"), lastStubRoutes(), { locale: "en" });
    expect(await screen.findByRole("heading", { level: 1, name: en.notFound.title })).toBeTruthy();
  });

  function retainedOnly() {
    routes([], [kept()], {
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
      "GET /api/v1/admin/catalog/items?pending=true": () =>
        json(200, { items: [], nextOffset: null }),
      "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [] }),
      "GET /api/v1/admin/marketplaces": () => json(200, { items: [], offline: false }),
      "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: [] }),
    });
  }

  it("shows retained data instead of the empty plugins page when nothing is installed", async () => {
    retainedOnly();
    await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale: "en" });
    expect(screen.queryByText(en.catalog.admin.empty)).toBeNull();
    expect(
      screen.getByRole("table", { name: en.admin.extensions.dbLogin.kept.listTitle }),
    ).toBeTruthy();
  });

  it("waits for extensions and offers retry on failure without declaring the page empty", async () => {
    retainedOnly();
    const k = en.admin.extensions.dbLogin.kept;
    let finish!: (response: Response) => void;
    const read = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    let available = false;
    const extensions = vi
      .fn()
      .mockReturnValueOnce(read)
      .mockImplementation(() =>
        available
          ? json(200, { extensions: [], drainSeconds: 30, dataKept: [kept()] })
          : json(503, { error: { code: "internal", message: "offline" } }),
      );
    await renderRouteEmptyCache(
      "/admin/plugins",
      {
        ...lastStubRoutes(),
        "GET /api/v1/admin/extensions": extensions,
      },
      { locale: "en" },
    );
    await screen.findByRole("status", { name: en.common.loading });
    expect(screen.queryByText(en.catalog.admin.empty)).toBeNull();
    finish(json(503, { error: { code: "internal", message: "offline" } }));
    expect(await screen.findByText(k.loadError)).toBeTruthy();
    expect(screen.queryByText(en.catalog.admin.empty)).toBeNull();
    available = true;
    await userEvent.setup().click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByRole("table", { name: k.listTitle })).toBeTruthy();
    expect(screen.queryByText(k.loadError)).toBeNull();
  });

  it("disables confirmation when refreshing a cached clear preflight fails", async () => {
    let fail = false;
    const d = en.admin.extensions.dbLogin;
    routes([], [kept()], {
      "GET /api/v1/admin/extensions/gone/delete-data": () =>
        fail
          ? json(503, { error: { code: "internal", message: "offline" } })
          : json(200, { blockers: [], installed: false, enabled: false }),
    });
    const { client } = await renderRouteWithCache(pageOf("gone"), lastStubRoutes(), {
      locale: "en",
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: d.kept.action }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "gone" } });
    const confirm = dialog.getByRole("button", { name: d.deleteData.confirmKept });
    await vi.waitFor(() => expect(confirm).toHaveProperty("disabled", false));
    fail = true;
    await client.refetchQueries({ queryKey: adminDeleteDataPreflightQuery("gone").queryKey });
    await dialog.findByRole("alert");
    expect(confirm).toHaveProperty("disabled", true);
  });

  it("the Plugins list shows them in their own block; a row opens the page", async () => {
    const k = en.admin.extensions.dbLogin.kept;
    stubApi({
      "GET /api/v1/admin/catalog/items": () =>
        json(200, {
          items: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              name: "crm",
              publisher: "Acme",
              displayName: null,
              description: "",
              scope: "optional",
              scopeOrgs: [],
              builtin: false,
              disabled: false,
              shownToOthers: true,
              enabledOrgs: 0,
              pending: false,
              latestVersion: "1.0.0",
              versions: ["1.0.0"],
              installs: 0,
              source: "file",
              marketplaceId: null,
              latestMarketplaceVersion: null,
              newerInMarketplace: false,
              contentChanged: false,
              componentCounts: {
                extension: 0,
                skills: 0,
                connectorTemplates: 0,
                agentTemplates: 0,
              },
              sourceFormat: "capybara",
              updatedAt: "2026-11-01T08:00:00.000Z",
            },
          ],
          nextOffset: null,
        }),
      "GET /api/v1/admin/catalog/items?pending=true": () =>
        json(200, { items: [], nextOffset: null }),
      "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [] }),
      "GET /api/v1/admin/marketplaces": () => json(200, { items: [], offline: false }),
      "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: [] }),
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, { entries: [], missingRequired: [] }),
      "GET /api/v1/admin/extensions": () =>
        json(200, {
          extensions: [],
          drainSeconds: 30,
          dataKept: [
            kept(),
            { ...kept({ desired: "purged", state: "pending" }), name: "going" },
            { ...kept({ desired: "purged", state: "failed" }), name: "stuck" },
            { ...kept({ state: "failed" }), name: "broken" },
          ],
        }),
    });
    await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale: "en" });
    const table = await screen.findByRole("table", { name: k.listTitle });
    const going = within(table).getByRole("row", { name: /going/ });
    expect(within(going).getByText(k.state.purging)).toBeTruthy();
    expect(within(going).getByRole("link", { name: k.details }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/going",
    );
    expect(within(table).getByText(k.state.purgeFailed)).toBeTruthy();
    expect(within(table).getByText(k.state.loginFailed)).toBeTruthy();
    expect(within(table).getByRole("link", { name: k.manage }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/gone",
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    const gone = within(table).getByRole("row", { name: /gone/ });
    expect(within(gone).getByText(k.state.kept)).toBeTruthy();
    await userEvent.setup().click(within(gone).getByText("gone"));
    await vi.waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/admin/plugins/extensions/gone"),
    );
  });
});
