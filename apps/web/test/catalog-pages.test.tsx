import {
  describeMixedSection,
  describeNestedBox,
  findMixedSections,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTranslator } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enCatalog from "../messages/en.json";
import zhCatalog from "../messages/zh.json";
import { defaultSlug, slugOf } from "../src/components/CatalogInstallWizard";
import { PERMISSION_REVIEW_FIXTURE } from "../src/dev/catalog/permission-review";
import { SuperAdminPageCatalog } from "../src/dev/catalog/super-admin-pages";
import { withProductName } from "../src/i18n/product";
import type { PermissionInventoryEntry } from "../src/lib/admin-permission-inventory";
import {
  MARKETPLACE_ERROR_KINDS,
  MARKETPLACE_SKIP_REASONS,
  marketplaceErrorKind,
  type PluginInstall,
  TRANSLATION_CODE_PLACEHOLDERS,
  TRANSLATION_CODES,
  TRANSLATION_DETAIL_KEYS,
  TRANSLATION_GROUPS,
} from "../src/lib/catalog";
import type { Me } from "../src/lib/session";
import { bodyOf, json, kernelPage, lastStubRoutes, stubApi as stubApiOnly } from "./support/api";
import { CONSENT, openUpdateDetails } from "./support/consent";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME, renderPage } from "./support/render";
import { expectNoFirstPaintFetch, type Routes } from "./support/server";
import { NOT_READY } from "./support/shell";
import { stubMobileTouch, stubPointer, stubWindowWidth } from "./support/width";

// the request config fills {product} with the platform name; unset here: the built-in one
const en = withProductName(enCatalog, null);
const zh = withProductName(zhCatalog, null);

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
// The admin pages take their query and params from the address (a first load of that path)
/** `/admin/plugins/import` with the address's query (a first load). */
const importPath = () => `/admin/plugins/import${window.location.search}`;
/** `/admin/marketplace` with the address's query (a first load). */
const entriesPath = () => `/admin/marketplace${window.location.search}`;
/** `/admin/plugins/<id>` (a first load). */
const adminItemPath = () => `/admin/plugins/${encodeURIComponent(params.current.itemId ?? "")}`;
const params = { current: {} as Record<string, string> };
/**
 * The admin 插件 pages also read the head's counts (the pending plugins and requests), the items
 * and the orgs: answered empty unless a test stubs them.
 */
const ADMIN_DEFAULTS: Routes = {
  // The admin plugin detail's components table reads the platform components (its scope column)
  "GET /api/v1/admin/components?kind=skill": () => json(200, { components: [] }),
  "GET /api/v1/admin/components?kind=connector_template": () => json(200, { components: [] }),
  "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
  "GET /api/v1/admin/components?kind=agent_template": () => json(200, { components: [] }),
  "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: [] }),
  // The deployment's extensions: each plugin's extension state and the Deployment extensions
  "GET /api/v1/admin/extensions": () => json(200, { extensions: [], drainSeconds: 30 }),
  "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
  "GET /api/v1/admin/catalog/items?pending=true": () => json(200, { items: [], nextOffset: null }),
  "GET /api/v1/admin/extension-permissions": () => json(200, { entries: [], missingRequired: [] }),
  "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [] }),
  // The org 插件 pages: the org's extensions (org admins; their config) and the marketplace
  // entries (org admins; the 市场 tab)
  "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
  "GET /api/v1/orgs/o1/marketplaces/entries": () => json(200, { items: [] }),
  // The Plugins list's sections (org admins): the default providers and the file previewers
  "GET /api/v1/orgs/o1/extension-points": () => json(200, { points: [] }),
  "GET /api/v1/orgs/o1/file-previewers": () => json(200, { items: [] }),
  "GET /api/v1/orgs/o1/plugin-installs": () => json(200, { installs: [] }),
  // The org plugin detail's components in the org (their switches)
  "GET /api/v1/orgs/o1/components": () => json(200, { components: [] }),
  // The org plugin detail's connectors section (the connectors made from its templates)
  "GET /api/v1/orgs/o1/connectors": () => json(200, { connectors: [] }),
  // The plugin `INSTALL` is an install of (its detail page shows the installs)
  "GET /api/v1/orgs/o1/catalog/11111111-1111-4111-8111-111111111111": () =>
    json(200, {
      item: orgItem({
        name: "crm",
        state: "on",
        installed: { pluginInstallId: "i1", version: "1.0.0", upgradeAvailable: null },
      }),
      hasIcon: false,
      extension: null,
      templates: [],
      dependencies: [],
      skills: [],
      agents: [],
    }),
};
const stubApi = (routes: Routes) =>
  stubApiOnly({
    ...ADMIN_DEFAULTS,
    // a test's own item list also answers the unpaged reads
    ...(routes["GET /api/v1/admin/catalog/items"] !== undefined &&
    routes["GET /api/v1/admin/catalog/items?pending=true"] === undefined
      ? {
          "GET /api/v1/admin/catalog/items?pending=true": ADMIN_DEFAULTS[
            "GET /api/v1/admin/catalog/items?pending=true"
          ] as Routes[string],
        }
      : {}),
    ...routes,
  });
vi.mock("next/navigation", () => ({
  useParams: () => params.current,
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

type RenderOpts = Parameters<typeof renderRouteWithCache>[2];
/** `/plugins` as a first load: the layout prefetches from the latest `stubApi` routes. */
const renderPlugins = (opts: RenderOpts = {}) =>
  renderRouteWithCache("/plugins", lastStubRoutes(), opts);
const renderDiscovery = (opts: RenderOpts = {}) =>
  renderRouteWithCache("/marketplace", lastStubRoutes(), opts);
/** `/plugins/<id>` as a first load: the layout prefetches from the latest `stubApi` routes. */
const renderItem = (opts: RenderOpts = {}) =>
  renderRouteWithCache(`/plugins/${params.current.itemId ?? ""}`, lastStubRoutes(), opts);
/** `/plugins/<ID>` as a first load, where this org's installs of the plugin are shown. */
const renderInstalls = (opts: RenderOpts = {}) => {
  params.current = { itemId: ID };
  return renderItem(opts);
};
/** `/plugins/<id>/enable` as a first load: the layout prefetches from the latest `stubApi` routes. */
const renderInstall = (opts: RenderOpts = {}) =>
  renderRouteWithCache(`/plugins/${params.current.itemId ?? ""}/enable`, lastStubRoutes(), opts);

const msgs = { zh, en } as const;
/** The design ObjectRow's menu trigger (design i18n `shell.moreActions`). */
const RAW_MORE = { zh: "更多操作", en: "More actions" } as const;
const LOCALES = ["zh", "en"] as const;
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
/** An accessible name that starts with `label` (optional fields append "(optional)"). */
const startsWith = (label: string) => (name: string) => name.startsWith(label);
/** The elements that are not in a page head's path (it starts with the org's name). */
const outsidePath = (els: HTMLElement[]) => els.filter((el) => el.closest("nav") === null);

const ORG = "/api/v1/orgs/o1";
const ID = "11111111-1111-4111-8111-111111111111";
const MEMBER: Me = {
  ...ME,
  memberships: [{ ...ME.memberships[0], role: "member" } as Me["memberships"][number]],
};

beforeEach(() => {
  resetNavigation("/");
  params.current = {};
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function orgItem(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    name: "pdf-tools",
    publisher: "Acme",
    displayName: null,
    description: "PDF helpers",
    scope: "optional",
    builtin: false,
    disabled: false,
    latestVersion: "1.0.0",
    versions: ["1.0.0"],
    source: "file",
    updatedAt: "2026-10-22T00:00:00.000Z",
    state: "off",
    switchable: true,
    notDeployed: false,
    installed: null,
    request: null,
    componentCounts: { extension: 0, skills: 1, connectorTemplates: 0, agentTemplates: 0 },
    sourceFormat: "capybara",
    ...over,
  };
}

/** The input the wizard sent with the switch (`PUT …/switch { enabled: true, inputs }`). */
const switchInputs = (calls: { method: string; body: unknown }[]) => {
  const b = bodyOf(calls.find((c) => c.method === "PUT") as Parameters<typeof bodyOf>[0]) as {
    enabled: boolean;
    inputs: unknown;
  };
  expect(b.enabled).toBe(true);
  return b.inputs;
};

/** Lets pending reads and effects run (a read after mount would show up in the calls). */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

/**
 * A client navigation to `path` with an empty cache whose `held` read answers only on `release()`:
 * the template's loading state is drawn until then.
 */
async function renderHeld(path: string, routes: Routes, held: string) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const answer = routes[held];
  if (answer === undefined) throw new Error(`no route ${held}`);
  await renderRouteEmptyCache(path, {
    ...routes,
    [held]: async (c) => {
      await gate;
      return answer(c);
    },
  });
  return { release: () => act(async () => release()) };
}

const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PREVIEW = {
  installId: "i1",
  name: "crm",
  version: "1.0.0",
  components: [{ kind: "skill", ref: "notes", created: true }],
  kept: [{ kind: "extension", ref: "crm", reason: "pre_existing" }],
  agents: [{ id: "a1", name: "Sales bot", uses: [{ kind: "skill", ref: "notes" }] }],
};

/** A long, multi-line description: detail pages show it in full (fix round 1). */
const LONG =
  "Use when a meeting ends.\nIt writes the minutes, lists the decisions and the follow-ups, and names who owns each one, so nothing said in the room is lost on the way out of it.";

/** The plugin table's row of `name` (its Package cell's title). */
const _tableRow = (table: HTMLElement, name: string) =>
  within(table).getByText(name, { exact: true }).closest("tr") as HTMLElement;
/** The card of `name` in a card list (its title). */
const cardOf = (list: HTMLElement, name: string) =>
  within(list).getByText(name, { exact: true }).closest("li") as HTMLElement;
/** The detail's switch of the plugin itself (the Overview's BundleSection). */
const bundleSwitch = (locale: "zh" | "en", name: string) =>
  screen.findByRole("switch", { name: fill(msgs[locale].plugins.bundle.switchLabel, { name }) });
/** The catalog detail of `item` (no extension unless given). */
const detailOf = (item: Record<string, unknown>, extension: string | null = null) =>
  json(200, {
    item,
    hasIcon: false,
    extension,
    templates: [],
    dependencies: [],
    skills: [],
    agents: [],
  });
/** `/plugins/<ID>` as a first load (`?tab=` when given, also in the address). */
const renderDetail = (opts: RenderOpts = {}, tab?: string) => {
  params.current = { itemId: ID };
  const path = `/plugins/${ID}${tab !== undefined ? `?tab=${tab}` : ""}`;
  window.history.replaceState(null, "", path);
  return renderRouteWithCache(path, lastStubRoutes(), opts);
};
const ON = { pluginInstallId: "i1", version: "1.0.0", upgradeAvailable: null };

describe("/plugins: the org's plugins as cards (#1766)", () => {
  it.each(LOCALES)("org admins: each card's availability and status (%s)", async (locale) => {
    const p = msgs[locale].plugins;
    const items = [
      orgItem({ id: "a", name: "off" }),
      orgItem({ id: "b", name: "builtin", builtin: true, scope: "all", state: "on" }),
      orgItem({ id: "c", name: "everyone", scope: "all", state: "on", switchable: true }),
      orgItem({ id: "d", name: "on", state: "on", installed: ON }),
      orgItem({ id: "e", name: "offered", scope: "named", state: "not_offered" }),
      orgItem({
        id: "f",
        name: "asked",
        scope: "named",
        state: "not_offered",
        request: { id: "r1", kind: "access", createdAt: "2026-10-22T00:00:00.000Z" },
      }),
      orgItem({ id: "g", name: "needs", state: "needs_config" }),
      orgItem({ id: "h", name: "broken", state: "needs_config", installed: ON }),
      orgItem({ id: "k", name: "failed", state: "on", installed: ON, setup: "install_failed" }),
      orgItem({ id: "m", name: "mine", owner: { kind: "org", orgId: "o1", name: "Acme" } }),
    ];
    stubApi({ [`GET ${ORG}/catalog`]: () => json(200, { items }) });
    await renderPlugins({ locale });
    expect(template("ListPage")).not.toBeNull();
    const list = await screen.findByRole("list", { name: p.title });
    const has = (name: string, text: string) =>
      expect(cardOf(list, name).textContent).toContain(text);
    has("off", p.state.off);
    has("off", p.availability.choice);
    // A builtin plugin: on in every org, always on (said once, by its state)
    has("builtin", p.status.locked);
    has("everyone", p.availability.all);
    has("everyone", p.status.enabled);
    has("on", p.status.enabled);
    has("offered", p.state.not_offered);
    has("asked", p.state.requested);
    // Needs configuration only once installed (not installed it is off); its Fix goes to the
    // plugin, where its extension page holds the configuration
    has("needs", p.state.off);
    has("broken", p.status.needsConfig);
    const fix = (name: string) =>
      within(cardOf(list, name)).getByRole("link", { name: p.action.fix }).getAttribute("href");
    expect(fix("broken")).toBe("/plugins/h");
    // A failed setup's Fix goes to the detail, where the install shows the error
    has("failed", p.status.setupFailed);
    expect(fix("failed")).toBe("/plugins/k");
    has("mine", p.availability.ownUpload);
    // Enable (the retired Imported tab's action) on a plugin offered to the org and still off
    const enable = (name: string) =>
      within(cardOf(list, name)).queryByRole("link", { name: p.action.enable });
    expect(enable("off")?.getAttribute("href")).toBe("/plugins/a/enable");
    expect(enable("on")).toBeNull();
    expect(enable("asked")).toBeNull();
    expect(within(list).queryAllByRole("switch")).toHaveLength(0);
  });

  it("the list loads whole: every plugin is a card, with no pager", async () => {
    const items = Array.from({ length: 25 }, (_, i) =>
      orgItem({ id: `p${i + 1}`, name: `plugin-${String(i + 1).padStart(2, "0")}` }),
    );
    stubApi({ [`GET ${ORG}/catalog`]: () => json(200, { items }) });
    await renderPlugins();
    const list = await screen.findByRole("list", { name: en.plugins.title });
    expect(within(list).getAllByRole("listitem")).toHaveLength(25);
    expect(screen.queryByRole("button", { name: /next/i })).toBeNull();
  });

  it("a card's name links to the plugin's detail", async () => {
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem({ id: "a", name: "notes" })] }),
    });
    await renderPlugins();
    const list = await screen.findByRole("list", { name: en.plugins.title });
    expect(
      within(cardOf(list, "notes")).getByRole("link", { name: "notes" }).getAttribute("href"),
    ).toBe("/plugins/a");
  });

  it.each(LOCALES)(
    "cards needing attention come first: needs configuration and an extension turned off fix on the extension page (%s)",
    async (locale) => {
      const p = msgs[locale].plugins;
      const own = (plugin: string, itemId: string, over: Record<string, unknown>) => ({
        plugin,
        version: "1.0.0",
        enabled: true,
        configurable: true,
        permissions: [],
        provides: [],
        needsConfig: false,
        available: true,
        switchable: true,
        catalogItem: { itemId, scope: "optional" },
        canonicalItemId: itemId,
        sourceItemIds: [itemId],
        pluginUsable: true,
        ...over,
      });
      stubApi({
        [`GET ${ORG}/catalog`]: () =>
          json(200, {
            items: [
              orgItem({ id: "a", name: "fine", state: "on", installed: ON }),
              orgItem({ id: "b", name: "stopped", state: "on", installed: ON }),
              orgItem({ id: "c", name: "unset", state: "on", installed: ON }),
            ],
          }),
        [`GET ${ORG}/extensions`]: () =>
          json(200, {
            extensions: [
              own("fine-ext", "a", {}),
              own("stopped-ext", "b", { enabled: false }),
              own("unset-ext", "c", { needsConfig: true, overrideState: "following" }),
            ],
          }),
      });
      await renderPlugins({ locale });
      const list = await screen.findByRole("list", { name: p.title });
      const cards = within(list).getAllByRole("listitem");
      const at = (name: string) => cards.indexOf(cardOf(list, name));
      expect(at("fine")).toBeGreaterThan(at("stopped"));
      expect(at("fine")).toBeGreaterThan(at("unset"));
      const fix = (name: string) =>
        within(cardOf(list, name)).getByRole("link", { name: p.action.fix }).getAttribute("href");
      expect(within(cardOf(list, "stopped")).getByText(p.status.extensionOff)).toBeTruthy();
      expect(fix("stopped")).toBe("/plugins/extensions/stopped-ext");
      expect(within(cardOf(list, "unset")).getByText(p.status.needsConfig)).toBeTruthy();
      expect(fix("unset")).toBe("/plugins/extensions/unset-ext");
      expect(within(cardOf(list, "fine")).getByText(p.status.enabled)).toBeTruthy();
    },
  );

  // Workspace nav decision 2026-12-05: no pointer to the Appearance settings under the sections
  it("the page carries no pointer to the organization's Appearance settings", async () => {
    stubApi({ [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem({ id: "a" })] }) });
    await renderPlugins();
    await screen.findByRole("list", { name: en.plugins.title });
    expect(
      screen
        .queryAllByRole("link")
        .some((l) => /\/settings\/appearance$/.test(l.getAttribute("href") ?? "")),
    ).toBe(false);
  });

  it("the search filters the cards by name, and a search with no match can be cleared", async () => {
    stubApi({
      [`GET ${ORG}/catalog`]: () =>
        json(200, {
          items: [orgItem({ id: "a", name: "notes" }), orgItem({ id: "b", name: "crm" })],
        }),
    });
    await renderPlugins();
    const list = await screen.findByRole("list", { name: en.plugins.title });
    const user = userEvent.setup();
    const search = screen.getByRole("searchbox", { name: en.plugins.search });
    await user.type(search, "crm");
    await waitFor(() => expect(within(list).queryByText("notes")).toBeNull());
    expect(within(list).getByText("crm")).toBeTruthy();
    await user.type(search, "zzz");
    const clear = await screen.findByRole("button", { name: en.plugins.clearSearch });
    clear.focus();
    const matches = clear.matches.bind(clear);
    vi.spyOn(clear, "matches").mockImplementation(
      (selector) => selector === ":focus-visible" || matches(selector),
    );
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(search);
    expect(
      within(await screen.findByRole("list", { name: en.plugins.title })).getByText("notes"),
    ).toBeTruthy();
  });

  it.each(LOCALES)(
    "Extension inventory: each scoped extension is a card linking to its own page (%s)",
    async (locale) => {
      const p = msgs[locale].orgCapability.extensions;
      const ext = (over: Record<string, unknown>) => ({
        plugin: "x",
        displayName: null,
        version: "1.0.0",
        enabled: true,
        configurable: false,
        permissions: [],
        provides: [],
        needsConfig: false,
        available: true,
        switchable: true,
        ...over,
      });
      stubApi({
        [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem({ name: "notes" })] }),
        [`GET ${ORG}/extensions`]: () =>
          json(200, {
            extensions: [
              // Same rank, opposite orders in pinyin and default English collation.
              ext({ plugin: "zhong", displayName: { zh: "中", en: "中" }, catalogItem: null }),
              ext({ plugin: "an", displayName: { zh: "安", en: "安" }, catalogItem: null }),
              // declared in the startup configuration: no catalog item
              ext({ plugin: "sso", catalogItem: null, pluginUsable: null }),
              // required, no plugin of its own: managed in the deployment's settings
              ext({ plugin: "store", catalogItem: null, required: true, switchable: false }),
              // required, but the org must configure it: that is said, not hidden as managed
              ext({
                plugin: "vault",
                catalogItem: null,
                required: true,
                switchable: false,
                needsConfig: true,
                overrideState: "following",
              }),
              // a scoped package extension appears alongside deployment extensions
              ext({
                plugin: "notes-ext",
                catalogItem: { itemId: ID, scope: "optional" },
                canonicalItemId: ID,
                pluginUsable: true,
              }),
            ],
          }),
      });
      await renderRouteWithCache("/plugins/extensions", lastStubRoutes(), { locale });
      const list = await screen.findByRole("list", { name: p.title });
      expect(within(list).getAllByRole("listitem")).toHaveLength(6);
      const labels = within(list)
        .getAllByRole("link")
        .map((link) => link.textContent);
      expect(labels.filter((label) => label === "安" || label === "中")).toEqual(
        locale === "zh" ? ["安", "中"] : ["中", "安"],
      );
      expect(
        within(cardOf(list, "vault")).getByText(msgs[locale].extensions.needsConfig),
      ).toBeTruthy();
      expect(within(list).getByText("notes-ext")).toBeTruthy();
      expect(within(list).getByText("store")).toBeTruthy();
      expect(
        within(cardOf(list, "sso")).getByRole("link", { name: "sso" }).getAttribute("href"),
      ).toBe("/plugins/extensions/sso");
    },
  );

  it("an old #plugin=<name> link (the retired /extensions Sheet) goes on to the extension's page", async () => {
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem({ name: "crm" })] }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "crm",
              version: "1.0.0",
              enabled: true,
              configurable: false,
              permissions: [],
              provides: [],
              needsConfig: false,
              catalogItem: { itemId: ID, scope: "optional" },
              canonicalItemId: ID,
              switchable: true,
              pluginUsable: true,
            },
          ],
        }),
    });
    window.history.replaceState(null, "", "/plugins#plugin=crm");
    await renderPlugins();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/plugins/extensions/crm"));
  });

  // Native mobile shell (design §6.72): readable, no admin configuration
  it("in the mobile shell an org admin reads the cards without upload, Fix or the admin sections", async () => {
    stubMobileTouch();
    const ON = { version: "1.0.0", upgradeAvailable: null };
    stubApi({
      [`GET ${ORG}/catalog`]: () =>
        json(200, {
          items: [orgItem({ id: "h", name: "broken", state: "needs_config", installed: ON })],
        }),
    });
    await renderPlugins();
    const list = await screen.findByRole("list", { name: en.plugins.title });
    expect(within(cardOf(list, "broken")).getByText(en.plugins.status.needsConfig)).toBeTruthy();
    expect(within(list).queryByRole("link", { name: en.plugins.action.fix })).toBeNull();
    expect(screen.queryByRole("button", { name: en.plugins.upload.action })).toBeNull();
    expect(screen.queryByText(en.filePreviewers.title)).toBeNull();
  });

  it.each([true, false])(
    "on Web (touch %s) an org admin has the upload and Fix",
    async (coarse) => {
      stubPointer(coarse);
      const ON = { version: "1.0.0", upgradeAvailable: null };
      stubApi({
        [`GET ${ORG}/catalog`]: () =>
          json(200, {
            items: [orgItem({ id: "h", name: "broken", state: "needs_config", installed: ON })],
          }),
      });
      await renderPlugins();
      const list = await screen.findByRole("list", { name: en.plugins.title });
      expect(within(list).getByRole("link", { name: en.plugins.action.fix })).toBeTruthy();
      expect(screen.getByRole("button", { name: en.plugins.upload.action })).toBeTruthy();
    },
  );

  it("a member reads the cards without upload, the market tab, actions or the admin sections", async () => {
    const browser = stubApi({ [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }) });
    const { calls } = await renderPlugins({ me: MEMBER });
    const list = await screen.findByRole("list", { name: en.plugins.title });
    expect(within(list).queryByRole("link", { name: en.plugins.action.enable })).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("button", { name: en.plugins.upload.action })).toBeNull();
    const nav = document.querySelector('[data-part="settings-nav"]') as HTMLElement;
    expect(
      within(nav).getByRole("link", { name: en.nav.plugins }).getAttribute("aria-current"),
    ).toBe("page");
    await settle();
    // the admins' reads stay out: the marketplace entries, default providers and previewers
    const admin = (c: { url: string }) =>
      /\/(marketplaces|extension-points|file-previewers)/.test(c.url);
    expect([...calls, ...browser].filter(admin)).toEqual([]);
  });

  it("a member's card links to the plugin's page, which members read (spec §1 \"Members\")", async () => {
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem({ id: "a", name: "notes" })] }),
    });
    await renderPlugins({ me: MEMBER });
    const list = await screen.findByRole("list", { name: en.plugins.title });
    expect(
      within(cardOf(list, "notes")).getByRole("link", { name: "notes" }).getAttribute("href"),
    ).toBe("/plugins/a");
  });

  it.each([
    ["guest", { ...ME, memberships: [{ ...ME.memberships[0], role: "guest" }] } as Me],
  ] as const)("a %s gets the no-access state and the route reads nothing", async (_, me) => {
    const browser = stubApi({ [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }) });
    const { calls } = await renderPlugins({ me });
    expect((await screen.findAllByText(en.roles.noAccess.title)).length).toBeGreaterThan(0);
    await settle();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    // neither the route table (the server phase) nor the view reads the Plugins surface
    const surface = (c: { url: string }) =>
      /\/(catalog|extensions|marketplaces|extension-points|file-previewers)/.test(c.url);
    expect(calls.filter(surface)).toEqual([]);
    expect(browser.filter(surface)).toEqual([]);
  });

  it("external discovery shows the source icon or the package initial", async () => {
    const p = en.plugins;
    const base = {
      sourceId: "official",
      sourceName: "Official",
      version: "1.2.0",
      summary: { en: "Web tools" },
      minKernel: null,
      homepage: null,
      permissions: null,
      source: { npm: { package: "@x/jina", version: "1.2.0", integrity: "sha512-x" } },
      compatible: true,
      importable: true,
      adopted: null,
      newerAvailable: false,
      contentChanged: false,
    };
    const icon = `${ORG}/marketplaces/official/icons/${"a".repeat(64)}`;
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
      [`GET ${ORG}/marketplaces/entries`]: () =>
        json(200, {
          items: [
            { ...base, name: "jina", icon },
            { ...base, name: "plain", icon: null },
          ],
        }),
    });
    await renderDiscovery();
    const list = await screen.findByRole("list", { name: p.market.title });
    const rows = within(list).getAllByRole("listitem") as HTMLElement[];
    const src = (name: string) =>
      (rows.find((r) => within(r).queryByText(name) !== null) as HTMLElement)
        .querySelector("img")
        ?.getAttribute("src") ?? null;
    expect(src("jina")).toBe(icon);
    expect(src("plain")).toBeNull();
  });
  it("org admins: external discovery lists requestable entries and explains when browsing is off", async () => {
    const p = en.plugins;
    const entry = {
      sourceId: "official",
      sourceName: "Official",
      name: "jina",
      version: "1.2.0",
      summary: { en: "Web tools" },
      minKernel: null,
      homepage: null,
      permissions: null,
      source: { npm: { package: "@x/jina", version: "1.2.0", integrity: "sha512-x" } },
      compatible: true,
      importable: true,
      adopted: null,
      newerAvailable: false,
      contentChanged: false,
    };
    const calls = stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
      [`GET ${ORG}/marketplaces/entries`]: () => json(200, { items: [entry] }),
      [`POST ${ORG}/marketplace-requests`]: () => json(201, { request: { id: "r1" } }),
    });
    await renderDiscovery();
    const user = userEvent.setup();

    const list = await screen.findByRole("list", { name: p.market.title });
    await user.click(within(list).getByRole("button", { name: p.action.requestImport }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
        marketplaceId: "official",
        name: "jina",
        version: "1.2.0",
      }),
    );
    expect(await within(list).findByText(p.state.requested)).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    // External browsing off: discovery explains the platform restriction.
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
      [`GET ${ORG}/marketplaces/entries`]: () =>
        json(404, { error: { code: "not_found", message: "x" } }),
    });
    await renderDiscovery();
    await settle();
    expect(screen.getByText(en.orgCapability.market.discoveryUnavailable)).toBeTruthy();
  });

  it.each(LOCALES)(
    "external discovery localizes the display name and summary (%s)",
    async (locale) => {
      const p = msgs[locale].plugins;
      const entry = (over: Record<string, unknown>) => ({
        sourceId: "official",
        sourceName: "Official",
        name: "jina",
        version: "1.2.0",
        summary: { en: "Web tools", zh: "网页工具" },
        displayName: { zh: "吉娜", en: "Jina" },
        minKernel: null,
        homepage: null,
        permissions: null,
        source: { npm: { package: "@x/jina", version: "1.2.0", integrity: "sha512-x" } },
        compatible: true,
        importable: true,
        adopted: null,
        newerAvailable: false,
        contentChanged: false,
        ...over,
      });
      stubApi({
        [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
        [`GET ${ORG}/marketplaces/entries`]: () =>
          json(200, {
            items: [
              entry({}),
              entry({ name: "exa", displayName: null, summary: { en: "Search" } }),
            ],
          }),
      });
      await renderDiscovery({ locale });
      const list = await screen.findByRole("list", { name: p.market.title });
      const jina = within(list)
        .getByText(locale === "zh" ? "吉娜" : "Jina")
        .closest("li") as HTMLElement;
      expect(within(jina).getByText(locale === "zh" ? "网页工具" : "Web tools")).toBeTruthy();
      const exa = within(list).getByText("exa").closest("li") as HTMLElement;
      expect(within(exa).getByText("Search")).toBeTruthy();
    },
  );

  it("external discovery offers the newest version and can request older versions", async () => {
    const p = en.plugins;
    const entry = (version: string) => ({
      sourceId: "official",
      sourceName: "Official",
      name: "jina",
      version,
      summary: { en: "Web tools" },
      minKernel: null,
      homepage: null,
      permissions: null,
      source: { npm: { package: "@x/jina", version, integrity: "sha512-x" } },
      compatible: true,
      importable: true,
      adopted: null,
      newerAvailable: false,
      contentChanged: false,
    });
    const calls = stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
      [`GET ${ORG}/marketplaces/entries`]: () =>
        json(200, { items: [entry("1.1.0"), entry("1.10.0"), entry("1.2.0")] }),
      [`POST ${ORG}/marketplace-requests`]: () => json(201, { request: { id: "r1" } }),
    });
    await renderDiscovery();
    const user = userEvent.setup();
    const list = await screen.findByRole("list", { name: p.market.title });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText(/v1\.10\.0/)).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: p.action.requestImport }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({ version: "1.10.0" }),
    );
    expect(await within(list).findByText(p.state.requested)).toBeTruthy();
    // the older versions are in the row's menu
    await user.click(within(list).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: p.market.otherVersions }));
    const older = await screen.findByRole("menuitem", {
      name: fill(p.market.requestVersion, { version: "v1.2.0" }),
    });
    expect(
      screen.getByRole("menuitem", { name: fill(p.market.requestVersion, { version: "v1.1.0" }) }),
    ).toBeTruthy();
    older.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(bodyOf(calls.filter((c) => c.method === "POST").at(-1))).toMatchObject({
        version: "1.2.0",
      }),
    );
  });

  it("external discovery labels deprecated versions and allows requests for eligible prereleases", async () => {
    const p = en.plugins;
    const entry = (version: string, deprecated: { reason: string | null } | null = null) => ({
      sourceId: "official",
      sourceName: "Official",
      name: "jina",
      version,
      summary: { en: "Web tools" },
      minKernel: null,
      homepage: null,
      permissions: null,
      source: { npm: { package: "@x/jina", version, integrity: "sha512-x" } },
      deprecated,
      compatible: true,
      importable: true,
      adopted: null,
      newerAvailable: false,
      contentChanged: false,
    });
    const calls = stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
      [`GET ${ORG}/marketplaces/entries`]: () =>
        json(200, {
          items: [entry("2.0.0", { reason: "use 1.x" }), entry("1.1.0-rc.0"), entry("1.0.0")],
        }),
      [`POST ${ORG}/marketplace-requests`]: () => json(201, { request: { id: "r1" } }),
    });
    await renderDiscovery();
    const user = userEvent.setup();

    const list = await screen.findByRole("list", { name: p.market.title });
    expect(within(list).getByText(/v1\.0\.0/)).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: p.market.otherVersions }));
    const gone = await screen.findByRole("menuitem", {
      name: fill(p.market.deprecatedReason, { version: "v2.0.0", reason: "use 1.x" }),
    });
    expect(gone.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.getByRole("menuitem", {
        name: fill(p.market.requestVersion, { version: "v1.1.0-rc.0" }),
      }),
    ).toBeTruthy();
    gone.focus();
    await user.keyboard("{Enter}");
    await settle();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("/plugins/[itemId]: the Overview's plugin switch", () => {
  it("switching an optional plugin on without input sends the switch { enabled: true }", async () => {
    let on = false;
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ state: on ? "on" : "off", name: "notes", installed: on ? ON : null })),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () => {
        on = true;
        return json(200, { item: orgItem({ state: "on", name: "notes" }) });
      },
    });
    await renderDetail({ locale: "zh" });
    const toggle = await bundleSwitch("zh", "notes");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await userEvent.setup().click(toggle);
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true }),
    );
    await waitFor(async () =>
      expect((await bundleSwitch("zh", "notes")).getAttribute("aria-checked")).toBe("true"),
    );
  });

  it("a plugin with an extension or connector templates goes through its review page first", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(
          orgItem({
            name: "worker",
            componentCounts: { extension: 1, skills: 0, connectorTemplates: 0, agentTemplates: 0 },
          }),
        ),
    });
    await renderDetail();
    await userEvent.setup().click(await bundleSwitch("en", "worker"));
    expect(router.push).toHaveBeenCalledWith(`/plugins/${ID}/enable`);
  });

  it("the direct switch toasts what arrived with Undo, which switches off without the skills dialog", async () => {
    const p = zh.plugins;
    let on = false;
    const skills = ["a", "b", "c", "d"].map((n) => ({
      id: n,
      scope: "org",
      agentId: null,
      name: n,
      description: "",
      currentVersion: 1,
      createdBy: "a1",
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
      origin: "platform",
      plugin: "notes",
    }));
    const counts = { extension: 0, skills: 4, connectorTemplates: 0, agentTemplates: 0 };
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ state: on ? "on" : "off", name: "notes", componentCounts: counts })),
      [`GET ${ORG}/skills`]: () => json(200, { skills }),
      [`PUT ${ORG}/catalog/${ID}/switch`]: (c) => {
        on = (bodyOf(c) as { enabled: boolean }).enabled;
        return json(200, { item: orgItem({ state: on ? "on" : "off", name: "notes" }) });
      },
    });
    await renderDetail({ locale: "zh" });
    const user = userEvent.setup();
    await user.click(await bundleSwitch("zh", "notes"));
    expect(
      await screen.findByText(
        fill(p.toast.enabledWith, { name: "notes", what: fill(p.toast.part.skills, { n: 4 }) }),
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: p.toast.undo }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === "PUT").map(bodyOf)).toEqual([
        { enabled: true },
        { enabled: false },
      ]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText(fill(p.toast.disabled, { name: "notes" }))).toBeTruthy();
  });

  it("the switch waits while its call runs and cannot be pressed again until it answers", async () => {
    let answer: () => void = () => {};
    const held = new Promise<void>((r) => {
      answer = r;
    });
    let on = false;
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ state: on ? "on" : "off", name: "notes" })),
      [`PUT ${ORG}/catalog/${ID}/switch`]: async () => {
        await held;
        on = true;
        return json(200, { item: orgItem({ state: "on", name: "notes" }) });
      },
    });
    await renderDetail({ locale: "zh" });
    const user = userEvent.setup();
    const toggle = await bundleSwitch("zh", "notes");
    await user.click(toggle);
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(true));
    await user.click(toggle);
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    await act(async () => answer());
    await waitFor(async () =>
      expect((await bundleSwitch("zh", "notes")).getAttribute("aria-checked")).toBe("true"),
    );
  });

  it("turning off with nothing to lose is the intro sentence and the two buttons", async () => {
    const p = en.plugins;
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ name: "crm", state: "on", installed: ON })),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () =>
        json(200, {
          preview: { ...PREVIEW, components: [], kept: [], agents: [] },
          confirm: "h1",
        }),
    });
    await renderDetail();
    await userEvent.setup().click(await bundleSwitch("en", "crm"));
    const dialog = await screen.findByRole("dialog");
    // the components go offline, the config is kept (extension switch spec 2026-12-02 §3.4)
    expect(within(dialog).getByText(p.switchOff.intro)).toBeTruthy();
    expect(within(dialog).queryAllByRole("heading", { level: 3 })).toHaveLength(0);
    expect(within(dialog).getByRole("button", { name: p.switchOff.cancel })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: p.switchOff.confirm })).toBeTruthy();
    // the spec's bundle action words
    expect(msgs.en.plugins.switchOff.confirm).toBe("Disable plugin");
    expect(msgs.zh.plugins.switchOff.confirm).toBe("停用插件");
  });

  it("switching off shows what it takes away, the agents included, then confirms with its hash", async () => {
    const p = en.plugins;
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ name: "crm", state: "on", installed: ON })),
      [`PUT ${ORG}/catalog/${ID}/switch`]: (c) =>
        (bodyOf(c) as { confirm?: string }).confirm === undefined
          ? json(200, { preview: PREVIEW, confirm: "h1" })
          : json(200, { item: orgItem({ name: "crm", state: "off" }) }),
    });
    await renderDetail();
    const user = userEvent.setup();
    await user.click(await bundleSwitch("en", "crm"));
    const dialog = await screen.findByRole("dialog");
    // the impact as titled groups of rows: "Agents affected", "Removed" (no character markers)
    expect(
      within(dialog)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(expect.arrayContaining([p.switchOff.agents, p.switchOff.removed]));
    const agents = within(dialog).getByRole("list", { name: p.switchOff.agents });
    expect(within(agents).getByText("Sales bot")).toBeTruthy();
    const removed = within(dialog).getByRole("list", { name: p.switchOff.removed });
    const notes = within(removed).getByText("notes").closest("li") as HTMLElement;
    expect(within(notes).getByText(en.catalog.plugins.componentKind.skill)).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/[·−] /);
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: p.switchOff.confirm }));
    await waitFor(() =>
      expect(bodyOf(calls.filter((c) => c.method === "PUT")[1])).toEqual({
        enabled: false,
        confirm: "h1",
      }),
    );
    expect(bodyOf(calls.filter((c) => c.method === "PUT")[0])).toEqual({ enabled: false });
  });

  it("switching off lists the plugin's connectors as disabled with it (settings kept), not removed", async () => {
    const p = en.plugins;
    const preview = {
      ...PREVIEW,
      components: [
        { kind: "connector", ref: "docs", created: true },
        { kind: "skill", ref: "notes", created: true },
      ],
      kept: [
        { kind: "connector", ref: "docs", reason: "disabled_with_plugin" },
        { kind: "extension", ref: "crm", reason: "pre_existing" },
      ],
    };
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ name: "crm", state: "on", installed: ON })),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () => json(200, { preview, confirm: "h1" }),
    });
    await renderDetail();
    await userEvent.setup().click(await bundleSwitch("en", "crm"));
    const dialog = await screen.findByRole("dialog");
    const disabled = within(dialog).getByRole("list", { name: p.switchOff.disabled });
    expect(within(disabled).getByText("docs")).toBeTruthy();
    expect(within(dialog).getByText(p.switchOff.disabledNote)).toBeTruthy();
    expect(
      within(disabled).getByText(en.catalog.plugins.report.reason.disabled_with_plugin),
    ).toBeTruthy();
    const removed = within(dialog).getByRole("list", { name: p.switchOff.removed });
    expect(within(removed).queryByText("docs")).toBeNull();
    expect(within(removed).getByText("notes")).toBeTruthy();
  });

  it("switching off a plugin with skills says every agent loses them: confirmed first without an install, in the preview with one", async () => {
    const p = zh.plugins;
    const skill = (id: string, name: string, over: Record<string, unknown> = {}) => ({
      id,
      scope: "org",
      agentId: null,
      name,
      description: "",
      currentVersion: 1,
      createdBy: "a1",
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
      origin: "platform",
      plugin: "superpowers",
      ...over,
    });
    const skills = [
      skill("s1", "brainstorming"),
      skill("s2", "writing-plans"),
      skill("s3", "csv", { plugin: "other" }),
      skill("s4", "guide", { builtin: true }),
    ];
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ name: "superpowers", state: "on", installed: null })),
      [`GET ${ORG}/skills`]: () => json(200, { skills }),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () =>
        json(200, { item: orgItem({ name: "superpowers", state: "off" }) }),
    });
    await renderDetail({ locale: "zh" });
    const user = userEvent.setup();
    await user.click(await bundleSwitch("zh", "superpowers"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("它的 2 个技能将从所有智能体中移除。")).toBeTruthy();
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: p.switchOff.confirm }));
    await waitFor(() =>
      expect(bodyOf(calls.filter((c) => c.method === "PUT")[0])).toEqual({ enabled: false }),
    );
    cleanup();
    vi.unstubAllGlobals();

    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ name: "superpowers", state: "on", installed: ON })),
      [`GET ${ORG}/skills`]: () => json(200, { skills }),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () => json(200, { preview: PREVIEW, confirm: "h1" }),
    });
    await renderDetail({ locale: "zh" });
    await user.click(await bundleSwitch("zh", "superpowers"));
    const preview = await screen.findByRole("dialog");
    expect(within(preview).getByText("它的 2 个技能将从所有智能体中移除。")).toBeTruthy();
    expect(within(preview).getByRole("list", { name: p.switchOff.removed })).toBeTruthy();
  });

  it.each(LOCALES)(
    "a builtin plugin's switch is on, disabled, and says why (%s)",
    async (locale) => {
      const p = msgs[locale].plugins;
      const calls = stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () =>
          detailOf(
            orgItem({ name: "core", builtin: true, scope: "all", state: "on", switchable: false }),
          ),
      });
      await renderDetail({ locale });
      const toggle = await bundleSwitch(locale, "core");
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect((toggle as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText(p.bundle.locked)).toBeTruthy();
      await userEvent.setup().click(toggle);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
    },
  );

  it.each(LOCALES)("a failed setup says so and points to the install (%s)", async (locale) => {
    const p = msgs[locale].plugins;
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(orgItem({ name: "crm", state: "on", installed: ON, setup: "install_failed" })),
    });
    await renderDetail({ locale });
    expect(await screen.findByText(p.bundle.setupFailed)).toBeTruthy();
    expect(screen.getByText(p.bundle.setupFailedNext)).toBeTruthy();
  });

  it("org admins: 申请 asks for a plugin that is not offered (access)", async () => {
    const p = en.plugins;
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        detailOf(
          orgItem({ name: "offered", scope: "named", state: "not_offered", switchable: false }),
        ),
      [`POST ${ORG}/catalog/${ID}/requests`]: () => json(201, { request: { id: "r1" } }),
    });
    await renderDetail();
    expect(((await bundleSwitch("en", "offered")) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.setup().click(screen.getByRole("button", { name: p.action.request }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ kind: "access" }),
    );
  });
});

describe("/plugins/extensions/[name]: the extension's own page", () => {
  const EXT = {
    plugin: "crm",
    displayName: null,
    version: "1.0.0",
    enabled: true,
    configurable: false,
    permissions: [],
    provides: [],
    needsConfig: false,
    catalogItem: { itemId: ID, scope: "optional" },
    canonicalItemId: ID,
    switchable: true,
    pluginUsable: true,
  };
  const item = (over: Record<string, unknown> = {}) =>
    detailOf(orgItem({ name: "crm", state: "on", installed: ON, ...over }), "crm");
  const extSwitch = (locale: "zh" | "en" = "en") =>
    screen.findByRole("switch", {
      name: fill(msgs[locale].plugins.extensionTab.status.switchLabel, { name: "crm" }),
    });
  const renderExtension = (opts: RenderOpts = {}) => {
    params.current = { name: "crm" };
    window.history.replaceState(null, "", "/plugins/extensions/crm");
    return renderRouteWithCache("/plugins/extensions/crm", lastStubRoutes(), opts);
  };

  it("the extension page is the switch, then the details, with no tab row", async () => {
    stubApi({ [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }) });
    await renderExtension();
    expect(await extSwitch()).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(
      screen.getByRole("heading", { name: en.plugins.extensionTab.details.title }),
    ).toBeTruthy();
    // the page never installs the plugin: the plugin's own section is its package page's
    expect(screen.queryByRole("region", { name: en.plugins.bundle.title })).toBeNull();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
  });

  it("the switch and its confirmation name the extension by its plugin's display name, the id only in the facts", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        item({ displayName: { en: "CRM Suite", zh: "CRM 套件" } }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
    });
    await renderExtension();
    const toggle = await screen.findByRole("switch", {
      name: fill(en.plugins.extensionTab.status.switchLabel, { name: "CRM Suite" }),
    });
    expect(screen.getByRole("heading", { name: "CRM Suite", level: 1 })).toBeTruthy();
    // the nameplate names the package it ships in
    expect(
      screen.getByText(fill(en.extensionPage.inPackage, { package: "CRM Suite" })),
    ).toBeTruthy();
    const facts = screen.getByRole("region", { name: en.plugins.extensionTab.details.title });
    expect(within(facts).getByText("crm", { exact: true })).toBeTruthy();
    await userEvent.setup().click(toggle);
    expect(
      await screen.findByRole("dialog", {
        name: fill(en.extensions.switchOff.title, { name: "CRM Suite" }),
      }),
    ).toBeTruthy();
  });

  it("a plugin whose install failed says so on its extension's page, linking to the plugin page", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => item({ setup: "install_failed" }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
    });
    await renderExtension();
    expect(await screen.findByText(en.plugins.extensionTab.setupFailed)).toBeTruthy();
    const back = screen.getByRole("link", { name: en.plugins.extensionTab.openOverview });
    expect(back.getAttribute("href")).toBe(`/plugins/${ID}`);
  });

  it("switching an extension off asks first, with no plugin preview, then writes the switch alone", async () => {
    const calls = stubApi({
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
      [`PUT ${ORG}/extensions/crm`]: () => json(200, { extension: { ...EXT, enabled: false } }),
    });
    await renderExtension();
    const user = userEvent.setup();
    await user.click(await extSwitch());
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(en.extensions.switchOff.body)).toBeTruthy();
    expect(within(dialog).queryByText(/Sales bot/)).toBeNull();
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: en.extensions.switchOff.confirm }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === "PUT").map(bodyOf)).toEqual([{ enabled: false }]),
    );
    expect(calls.some((c) => c.url.includes("/catalog/") && c.method === "PUT")).toBe(false);
  });

  it.each(LOCALES)(
    "a required extension's switch is read-only and says it is required (%s)",
    async (locale) => {
      const calls = stubApi({
        [`GET ${ORG}/extensions`]: () =>
          json(200, {
            extensions: [
              {
                ...EXT,
                required: true,
                catalogItem: { itemId: ID, scope: "all" },
                canonicalItemId: ID,
                switchable: false,
                pluginUsable: null,
              },
            ],
          }),
      });
      await renderExtension({ locale });
      const toggle = await extSwitch(locale);
      expect((toggle as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText(msgs[locale].plugins.extensionTab.required)).toBeTruthy();
      await userEvent.setup().click(toggle);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
    },
  );

  it.each(LOCALES)(
    "an extension of an `all` plugin that is not builtin has a working switch (%s)",
    async (locale) => {
      stubApi({
        [`GET ${ORG}/extensions`]: () =>
          json(200, {
            extensions: [
              { ...EXT, catalogItem: { itemId: ID, scope: "all" }, canonicalItemId: ID },
            ],
          }),
      });
      await renderExtension({ locale });
      const toggle = await extSwitch(locale);
      expect((toggle as HTMLButtonElement).disabled).toBe(false);
    },
  );

  it.each(LOCALES)("with the plugin off the switch waits for the plugin (%s)", async (locale) => {
    stubApi({
      [`GET ${ORG}/extensions`]: () =>
        json(200, { extensions: [{ ...EXT, enabled: false, pluginUsable: false }] }),
    });
    await renderExtension({ locale });
    expect(((await extSwitch(locale)) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(msgs[locale].plugins.extensionTab.pluginOff)).toBeTruthy();
  });

  it.each(LOCALES)(
    "the plugin page says when the extension needs configuration or is off, linking to the extension page (%s)",
    async (locale) => {
      const p = msgs[locale].plugins;
      let ext: Record<string, unknown> = { ...EXT, enabled: false };
      stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () => item(),
        [`GET ${ORG}/extensions`]: () => json(200, { extensions: [ext] }),
      });
      await renderDetail({ locale });
      const off = await screen.findByRole("link", { name: p.status.extensionOff });
      expect(off.getAttribute("href")).toBe("/plugins/extensions/crm");
      cleanup();
      ext = { ...EXT, needsConfig: true };
      await renderDetail({ locale });
      const needs = await screen.findByRole("link", { name: p.status.needsConfig });
      expect(needs.getAttribute("href")).toBe("/plugins/extensions/crm");
      const status = screen.getByRole("region", { name: p.bundle.title });
      expect(within(status).getAllByRole("link")).toEqual([needs]);
    },
  );

  it.each(LOCALES)(
    "only a reader without the switch needs the separate enabled status (%s)",
    async (locale) => {
      const p = msgs[locale].plugins;
      stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () => item(),
        [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
      });
      await renderDetail({ locale, me: MEMBER });
      const reader = await screen.findByRole("region", { name: p.bundle.title });
      expect(within(reader).queryByRole("switch")).toBeNull();
      expect(within(reader).getByText(p.status.enabled)).toBeTruthy();
      cleanup();
      await renderDetail({ locale });
      expect((await bundleSwitch(locale, "crm")).getAttribute("aria-checked")).toBe("true");
      const status = screen.getByRole("region", { name: p.bundle.title });
      expect(within(status).queryByText(p.status.enabled)).toBeNull();
    },
  );

  it("a plugin the platform keeps on (not built in) says why its switch is locked", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => item({ switchable: false }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
    });
    await renderDetail({});
    const toggle = await bundleSwitch("en", "crm");
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(en.plugins.bundle.lockedByPlatform)).toBeTruthy();
  });

  it("an old ?tab=extension link waits for the extensions, then goes on to the extension page with its query and hash", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => item(),
      [`GET ${ORG}/extensions`]: async () => {
        await held;
        return json(200, { extensions: [EXT] });
      },
    });
    params.current = { itemId: ID };
    window.history.replaceState(
      null,
      "",
      `/plugins/${ID}?tab=extension&from=inbox#capability-directory`,
    );
    await renderRouteEmptyCache(`/plugins/${ID}?tab=extension&from=inbox`, lastStubRoutes(), {});
    await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
    // the overview never paints first
    expect(screen.queryByRole("region", { name: en.plugins.bundle.title })).toBeNull();
    release();
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/plugins/extensions/crm?from=inbox#capability-directory",
      ),
    );
    window.history.replaceState(null, "", "/");
  });

  it("its org configuration was prefetched by the route table", async () => {
    const OVR = `${ORG}/extensions/crm/overrides`;
    const configurable = { ...EXT, configurable: true, overrideState: "following" };
    stubApi({
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [configurable] }),
      [`GET ${OVR}`]: () =>
        json(200, {
          state: "following",
          valid: true,
          issues: [],
          fields: [{ path: "baseUrl", secret: false, platform: { value: "https://p.example" } }],
        }),
    });
    const { calls } = await renderExtension();
    // the route table read the form's data on the server
    expect(
      calls.some((c) => c.method === "GET" && c.url.endsWith("/extensions/crm/overrides")),
    ).toBe(true);
    expect(await screen.findByLabelText("baseUrl")).toBeTruthy();
  });

  it("a deployment extension's switch uses its display name", async () => {
    stubApi({
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              ...EXT,
              plugin: "dir-sso",
              displayName: { en: "Directory sign-in", zh: "通讯录登录" },
              catalogItem: null,
              canonicalItemId: null,
              pluginUsable: null,
            },
          ],
        }),
    });
    await renderRouteWithCache("/plugins/extensions/dir-sso", lastStubRoutes(), { locale: "zh" });
    expect(
      await screen.findByRole("switch", {
        name: fill(zh.plugins.extensionTab.status.switchLabel, { name: "通讯录登录" }),
      }),
    ).toBeTruthy();
  });

  it("an extension several plugins ship: the plugin page's facts link to its page", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => item(),
      // the kernel's sources: this plugin is one of two
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            { ...EXT, pluginUsable: null, canonicalItemId: null, sourceItemIds: [ID, "other"] },
          ],
        }),
    });
    await renderDetail({});
    const link = await screen.findByRole("link", { name: en.plugins.details.sharedExtension });
    expect(link.getAttribute("href")).toBe("/plugins/extensions/crm");
    expect(tabNames()).toEqual(ORG_ADMIN_TABS);
  });

  it("the one source plugin links to its extension page from the facts; no extension tab", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => item(),
      [`GET ${ORG}/extensions`]: () =>
        json(200, { extensions: [{ ...EXT, canonicalItemId: ID, sourceItemIds: [ID] }] }),
    });
    await renderDetail({});
    const link = await screen.findByRole("link", { name: en.extensionPage.open });
    expect(link.getAttribute("href")).toBe("/plugins/extensions/crm");
    expect(tabNames()).toEqual(ORG_ADMIN_TABS);
    expect(screen.queryByRole("link", { name: en.plugins.details.sharedExtension })).toBeNull();
  });
});

/** The names of the page's tabs. */
const tabNames = () => screen.getAllByRole("tab").map((x) => x.textContent);
/** An org admin's tabs on a platform plugin: no Versions (the platform's), no extension tab. */
const ORG_ADMIN_TABS = [
  en.plugins.detail.tabs.overview,
  en.plugins.detail.tabs.components,
  en.plugins.detail.tabs.permissions,
];

describe("/plugins/[itemId]: the package page's tabs (plugin package and extension spec §1)", () => {
  const EXT = {
    plugin: "crm",
    displayName: null,
    version: "1.0.0",
    enabled: true,
    configurable: true,
    overrideState: "following",
    permissions: [
      {
        category: "network",
        sensitive: true,
        items: ["api.crm.example"],
        entries: [{ value: "api.crm.example", sensitive: true }],
      },
    ],
    provides: ["tool@1"],
    needsConfig: false,
    catalogItem: { itemId: ID, scope: "optional" },
    canonicalItemId: ID,
    sourceItemIds: [ID],
    switchable: true,
    pluginUsable: true,
  };
  const DETAIL = (extension: string | null = "crm", over: Record<string, unknown> = {}) => ({
    item: orgItem({ name: "crm", state: "on", installed: ON }),
    hasIcon: false,
    extension,
    templates: [],
    dependencies: [],
    skills: ["skills/notes"],
    agents: [],
    ...over,
  });
  /** The org admins' routes: a member's page must ask none of them (Review Focus 2). */
  const ADMIN_ONLY = [/\/plugin-installs/, /\/extensions\/[^/]+\/(overrides|directory)/];
  const adminReads = (urls: string[]) => urls.filter((u) => ADMIN_ONLY.some((x) => x.test(u)));
  const sectionsClean = () => {
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  };

  it.each(LOCALES)(
    "an org admin sees localized plugin status and install details in form sections (%s)",
    async (locale) => {
      const messages = locale === "zh" ? zh : en;
      stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL()),
        [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
        [`GET ${ORG}/plugin-installs`]: () =>
          json(200, {
            installs: [
              {
                id: "i1",
                itemId: ID,
                name: "crm",
                version: "1.0.0",
                status: "on",
                installedBy: null,
                upgradeAvailable: null,
                installedAt: "2026-10-22T00:00:00.000Z",
                deploymentPending: false,
                error: null,
                components: [],
              } satisfies PluginInstall,
            ],
          }),
      });
      await renderDetail({ locale });
      const status = await screen.findByRole("region", { name: messages.plugins.bundle.title });
      expect(within(status).getByRole("switch")).toBeTruthy();
      expect(
        within(status)
          .getByRole("link", { name: messages.extensionPage.open })
          .getAttribute("href"),
      ).toBe("/plugins/extensions/crm");
      expect(screen.getByRole("region", { name: messages.plugins.details.title })).toBeTruthy();
      const installs = await screen.findByRole("region", {
        name: messages.plugins.detail.installs,
      });
      expect(installs.textContent).toContain(`${messages.catalog.plugins.status.on} · `);
      expect(document.querySelectorAll('[data-part="content-section"]')).toHaveLength(0);
      sectionsClean();
    },
  );

  it("a member sees a pending setup once alongside the extension link", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(
          200,
          DETAIL("crm", {
            item: orgItem({ name: "crm", state: "on", installed: ON, setup: "pending" }),
          }),
        ),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
    });
    await renderDetail({ me: { ...MEMBER, account: { ...MEMBER.account, isSuperAdmin: false } } });
    const status = await screen.findByRole("region", { name: en.plugins.bundle.title });
    expect(within(status).getByText(en.plugins.status.settingUp)).toBeTruthy();
    expect(within(status).getByRole("link", { name: en.extensionPage.open })).toBeTruthy();
    expect(screen.queryByText("api.crm.example")).toBeNull();
    expect(screen.queryAllByRole("switch")).toEqual([]);
  });

  it.each(LOCALES)(
    "extension-only details omit both empty component messages (%s)",
    async (locale) => {
      stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL("crm", { skills: [] })),
        [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
        [`GET ${ORG}/components?itemId=${ID}`]: () => json(200, { components: [] }),
      });
      await renderDetail({ locale, me: MEMBER }, "components");
      const m = msgs[locale];
      const block = await screen.findByRole("region", { name: m.catalog.components.extension });
      expect(within(block).getByRole("link", { name: m.extensionPage.open })).toBeTruthy();
      expect(screen.queryByText(m.orgComponents.inOrg)).toBeNull();
      expect(screen.queryByText(m.orgComponents.noneInOrg)).toBeNull();
      expect(screen.queryByText(locale === "zh" ? /^没有技能、/ : /^No skills,/)).toBeNull();
      expect(screen.queryAllByRole("switch")).toEqual([]);
    },
  );

  it.each([200, 503])(
    "an empty package distinguishes no org components from a failed read (%s)",
    async (status) => {
      stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL(null, { skills: [] })),
        [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
        [`GET ${ORG}/components?itemId=${ID}`]: () =>
          json(status, status === 200 ? { components: [] } : { error: { code: "internal" } }),
      });
      await renderDetail({ me: MEMBER }, "components");
      expect(
        await screen.findByText(
          status === 200 ? en.orgComponents.noneInOrg : en.orgComponents.unavailable,
        ),
      ).toBeTruthy();
      expect(screen.queryByText(/^No extension, /)).toBeNull();
      if (status !== 200) expect(screen.queryByText(en.orgComponents.noneInOrg)).toBeNull();
    },
  );

  it("组件: the extension row says its state and opens the extension page", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL()),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
    });
    await renderDetail({}, "components");
    const block = await screen.findByRole("region", { name: en.catalog.components.extension });
    expect(
      within(block).getByRole("link", { name: en.extensionPage.open }).getAttribute("href"),
    ).toBe("/plugins/extensions/crm");
    expect(screen.getByText(en.catalog.components.skills)).toBeTruthy();
    sectionsClean();
  });

  it("权限 (org admins): the declared permissions read-only and the version the platform approved", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(
          200,
          DETAIL("crm", {
            fullAccessDisclosure: {
              approvedRevision: { version: "1.0.0" },
              realms: ["server"],
              reasons: ["declared"],
              approverAuthority: "super_admin",
              approvedAt: "2026-12-01T00:00:00.000Z",
            },
          }),
        ),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              ...EXT,
              permissions: [
                ...EXT.permissions,
                { category: "tools", items: ["read"], sensitive: false },
              ],
              toolDefaults: { read: "allow" },
            },
          ],
        }),
    });
    const { calls } = await renderDetail(
      { me: { ...ME, account: { ...ME.account, isSuperAdmin: false } } },
      "permissions",
    );
    expect(calls.filter((c) => c.url.includes("/admin/"))).toEqual([]);
    const declared = await screen.findByRole("region", {
      name: en.packagePermissions.declared.title,
    });
    expect(within(declared).getByText("api.crm.example")).toBeTruthy();
    await userEvent.click(within(declared).getByRole("button", { name: "1 other permission" }));
    expect(within(declared).getByText(en.packagePermissions.toolSilent)).toBeTruthy();
    const realms = screen.getByRole("region", { name: en.packagePermissions.realms.title });
    expect(within(realms).getByText(en.packagePermissions.realms.mode["full-access"])).toBeTruthy();
    // the platform's approval: the version, who approved it and when
    const grants = screen.getByRole("region", { name: en.packagePermissions.grants.title });
    const approver = within(grants).getByText(en.pluginFullAccessDisclosure.approvedBy);
    expect(approver.closest("dl")?.getAttribute("data-wrap")).toBe("true");
    expect(
      within(grants).getByText(en.pluginFullAccessDisclosure.authority.super_admin),
    ).toBeTruthy();
    expect(within(grants).getByText(en.pluginFullAccessDisclosure.approvedAt)).toBeTruthy();
    expect(grants.textContent?.match(/v1\.0\.0/g)).toHaveLength(1);
    // consent is the platform's: no confirm action here
    expect(screen.queryByRole("link", { name: en.packagePermissions.grants.confirm })).toBeNull();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    sectionsClean();
  });

  it("a plugin shipping no extension opens: no extension link, no extension row, 权限 says it declares none (Review Focus 3)", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL(null)),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
    });
    await renderDetail();
    expect(await screen.findByRole("heading", { level: 1, name: "crm" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: en.extensionPage.open })).toBeNull();
    expect(tabNames()).toEqual(ORG_ADMIN_TABS);
    cleanup();
    await renderDetail({}, "components");
    await screen.findByText(en.catalog.components.skills);
    expect(screen.queryByRole("region", { name: en.catalog.components.extension })).toBeNull();
    cleanup();
    await renderDetail({}, "permissions");
    expect(await screen.findByText(en.packagePermissions.declared.noExtension)).toBeTruthy();
  });

  it("an extension several plugins ship is linked from 组件 to its own page (Review Focus 3)", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL()),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [{ ...EXT, canonicalItemId: null, sourceItemIds: [ID, "other"] }],
        }),
    });
    await renderDetail({}, "components");
    const block = await screen.findByRole("region", { name: en.catalog.components.extension });
    expect(
      within(block).getByRole("link", { name: en.extensionPage.open }).getAttribute("href"),
    ).toBe("/plugins/extensions/crm");
  });

  it("a member reads 概览 and 组件: no switch, no 权限 tab, no installs, no admin-only read (Review Focus 2)", async () => {
    // the kernel's member projection of the extensions: no permissions
    const { permissions: _, ...projected } = EXT;
    const browser = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL()),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [projected] }),
    });
    const { calls } = await renderDetail({ me: MEMBER });
    const status = await screen.findByRole("region", { name: en.plugins.bundle.title });
    expect(within(status).getByText(en.plugins.bundle.memberReadOnly)).toBeTruthy();
    expect(
      within(status).getByRole("link", { name: en.extensionPage.open }).getAttribute("href"),
    ).toBe("/plugins/extensions/crm");
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(screen.queryByRole("region", { name: en.plugins.detail.installs })).toBeNull();
    expect(tabNames()).toEqual([
      en.plugins.detail.tabs.overview,
      en.plugins.detail.tabs.components,
    ]);
    sectionsClean();
    cleanup();
    // Components: states without switches
    const more = await renderDetail({ me: MEMBER }, "components");
    expect(await screen.findByText(en.catalog.components.skills)).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    sectionsClean();
    cleanup();
    // an address asking for Permissions shows the overview: members have no permission view
    const asked = await renderDetail({ me: MEMBER }, "permissions");
    expect(await screen.findByRole("region", { name: en.plugins.bundle.title })).toBeTruthy();
    expect(screen.queryByRole("region", { name: en.packagePermissions.declared.title })).toBeNull();
    await settle();
    const urls = [...calls, ...more.calls, ...asked.calls, ...browser].map((c) => c.url);
    expect(adminReads(urls)).toEqual([]);
    expect(urls.filter((url) => /\/admin\/|\/secrets|\/config/.test(url))).toEqual([]);
    expect(screen.queryByText("api.crm.example")).toBeNull();
    expect(browser.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("a member's ?tab=extension link goes on to the extension page, query and hash kept (Review Focus 1)", async () => {
    const { permissions: _, ...projected } = EXT;
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL()),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [projected] }),
    });
    params.current = { itemId: ID };
    window.history.replaceState(
      null,
      "",
      `/plugins/${ID}?tab=extension&from=inbox#capability-tool`,
    );
    await renderRouteWithCache(`/plugins/${ID}?tab=extension&from=inbox`, lastStubRoutes(), {
      me: MEMBER,
    });
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/plugins/extensions/crm?from=inbox#capability-tool",
      ),
    );
    window.history.replaceState(null, "", "/");
  });

  it("an org admin's ?tab=extension link still goes on to the extension page, query and hash kept (Review Focus 1)", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, DETAIL()),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [EXT] }),
    });
    params.current = { itemId: ID };
    window.history.replaceState(
      null,
      "",
      `/plugins/${ID}?tab=extension&from=inbox#capability-tool`,
    );
    await renderRouteWithCache(`/plugins/${ID}?tab=extension&from=inbox`, lastStubRoutes(), {});
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/plugins/extensions/crm?from=inbox#capability-tool",
      ),
    );
    window.history.replaceState(null, "", "/");
  });
});

const extension = (over: Record<string, unknown> = {}) => ({
  name: "crm",
  version: "1.0.0",
  sha256: "a".repeat(64),
  action: "install",
  deployed: false,
  currentVersion: null,
  currentSha256: null,
  permissions: [
    {
      category: "provides",
      sensitive: true,
      items: ["device-provider@1"],
      entries: [{ value: "device-provider@1", sensitive: true, reason: "device_provider" }],
    },
    {
      category: "tables",
      sensitive: false,
      items: ["crm_contacts"],
      entries: [{ value: "crm_contacts", sensitive: false }],
    },
  ],
  added: [],
  addedItems: [],
  removed: [],
  warnings: [],
  reviewHash: "p1",
  sensitive: true,
  ...over,
});

const REVIEW = {
  name: "crm",
  version: "1.0.0",
  packageName: "@acme/plugin-crm",
  publisher: "Acme",
  description: "CRM plugin",
  extension: extension(),
  connectorTemplates: [
    {
      id: "gh",
      displayName: { zh: "GitHub", en: "GitHub" },
      description: "",
      plugin: "connector-mcp",
      connector: "mcp",
      endpoint: { url: "https://mcp.example.com" },
      auth: { type: "bearer", ownership: "org" },
      editableEndpoint: ["url"],
      endpointChecked: true,
    },
  ],
  skills: [
    {
      name: "pdf-tools",
      description: "PDF helpers",
      body: "# PDF",
      path: "skills/pdf-tools",
      files: 2,
    },
  ],
  dependencies: [
    { name: "crm-core", range: "^1.0.0", resolved: "1.2.0" },
    { name: "crm-extra", range: "^2.0.0", resolved: null },
  ],
  source: { kind: "npm", ref: "@acme/plugin-crm@1.0.0" },
  provenance: { checked: false, reason: "the registry has no provenance for this version" },
  contentDigest: "d".repeat(64),
  sensitive: true,
  reviewHash: "h1",
};

describe("/admin/plugins/import (WizardPage)", () => {
  it.each(LOCALES)("the review lists agent templates with tier and tools (%s)", async (locale) => {
    const c = msgs[locale].catalog.components;
    stubApi({
      "POST /api/v1/admin/catalog/import/npm": () =>
        json(200, {
          stagingId: "st1",
          review: {
            ...REVIEW,
            agentTemplates: [
              {
                name: "reviewer",
                path: "agents/reviewer.md",
                description: "Reviews work.",
                instructions: "Review it carefully.",
                model: "fast",
                connectors: [],
                tools: ["Read", "Bash"],
              },
              {
                name: "planner",
                path: "agents/planner.md",
                description: "Plans.",
                instructions: "Plan.",
                model: "inherit",
                connectors: [],
              },
            ],
          },
        }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
    const user = userEvent.setup();
    const r = msgs[locale].catalog.admin.review;
    await user.click(await screen.findByRole("radio", { name: new RegExp(`^${r.sourceNpm}`) }));
    await user.type(
      screen.getByRole("textbox", { name: msgs[locale].admin.extensions.wizard.npmPackage }),
      "@acme/plugin-crm",
    );
    await user.click(screen.getByRole("button", { name: r.fetch }));
    const agents = await screen.findByRole("region", { name: c.agentTemplates });
    const tier = msgs[locale].agents.form.subagents.tier;
    const reviewer = within(agents).getByRole("group", { name: "reviewer" });
    expect(within(reviewer).getByText(tier.fast)).toBeTruthy();
    expect(within(reviewer).getByText("Read")).toBeTruthy();
    expect(within(reviewer).getByText("Bash")).toBeTruthy();
    const planner = within(agents).getByRole("group", { name: "planner" });
    expect(within(planner).getByText(tier.inherit)).toBeTruthy();
    expect(within(planner).getByText(c.agentToolsInherit)).toBeTruthy();
  });

  it.each(LOCALES)(
    "one review: extension action and sensitive items, skills, templates, resolved and unresolved dependencies; confirm needs the sensitive ack and posts { reviewHash } (%s)",
    async (locale) => {
      const r = msgs[locale].catalog.admin.review;
      const c = msgs[locale].catalog.components;
      const w = msgs[locale].admin.extensions.wizard;
      const calls = stubApi({
        "POST /api/v1/admin/catalog/import/npm": () =>
          json(200, { stagingId: "st1", review: REVIEW }),
        "POST /api/v1/admin/catalog/imports/st1/confirm": () =>
          json(201, { item: { id: ID, name: "crm" }, deploy: null }),
      });
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
      expect(template("WizardPage")).not.toBeNull();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("radio", { name: new RegExp(`^${r.sourceNpm}`) }));
      await user.type(screen.getByRole("textbox", { name: w.npmPackage }), "@acme/plugin-crm");
      await user.click(screen.getByRole("button", { name: r.fetch }));
      const ext = await screen.findByRole("region", { name: c.extension });
      // the head: the version chip and one sensitive total; the sensitive group's row in the section
      expect(screen.getByText(fill(r.action.install, { version: "v1.0.0" }))).toBeTruthy();
      expect(screen.getByText(fill(r.sensitiveCount, { n: 1 }))).toBeTruthy();
      expect(within(ext).getAllByText(msgs[locale].extensions.sensitive).length).toBeGreaterThan(0);
      const skills = screen.getByRole("region", { name: c.skills });
      const skill = within(skills).getByRole("group", { name: "pdf-tools" });
      expect(within(skill).getByText(fill(c.skillFiles, { n: 2 }))).toBeTruthy();
      const templates = screen.getByRole("region", { name: c.templates });
      expect(within(templates).getByText(r.needsOrgCredential)).toBeTruthy();
      // the host line (with the org-editable note) opens the full endpoint under the row
      await user.click(within(templates).getByRole("button", { name: new RegExp(r.orgCanChange) }));
      expect(within(templates).getByText(fill(r.editable, { paths: "url" }))).toBeTruthy();
      const deps = screen.getByRole("region", { name: c.dependencies });
      expect(
        within(deps).getByText(
          fill(c.dependencyResolved, { name: "crm-core", range: "^1.0.0", version: "v1.2.0" }),
        ),
      ).toBeTruthy();
      expect(
        within(deps).getByText(
          fill(c.dependencyUnresolved, { name: "crm-extra", range: "^2.0.0" }),
        ),
      ).toBeTruthy();
      // One box (acceptance item AB): the extension is a subsection whose permissions are rows,
      // the templates are rows; no card holds another box
      const sub = within(ext).getByRole("region", { name: REVIEW.extension.name });
      expect(sub.getAttribute("data-part")).toBe("subsection");
      expect(
        within(
          within(sub).getByRole("region", {
            name: fill(msgs[locale].extensions.permissionsLabel, { plugin: REVIEW.extension.name }),
          }),
        ).getByRole("list", { name: msgs[locale].extensions.permissions }),
      ).toBeTruthy();
      expect(within(templates).getByRole("list", { name: c.templates })).toBeTruthy();
      // the review is not inside a card (the scope card below it is the only box on the page)
      expect(sub.closest('[data-part="card"]')).toBeNull();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
      // The address names the staged import (a reload comes back to this review), written in place:
      // no router navigation, which would remount the wizard under a step taken meanwhile
      expect(window.location.pathname + window.location.search).toBe(
        "/admin/plugins/import?staging=st1",
      );
      expect(router.replace).not.toHaveBeenCalled();

      const confirm = screen.getByRole("button", { name: r.confirm }) as HTMLButtonElement;
      expect(confirm.disabled).toBe(true);
      // Confirming always installs the extension on the deployment: no choice any more
      expect(screen.getByText(r.deployOn)).toBeTruthy();
      expect(confirm.disabled).toBe(true);
      await user.click(screen.getByRole("checkbox", { name: CONSENT }));
      expect(confirm.disabled).toBe(false);
      await user.click(confirm);
      await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
      expect(bodyOf(calls.find((x) => x.url.endsWith("/confirm")))).toEqual({
        reviewHash: "h1",
        // the confirm step's default scope (no request asked for it)
        scope: "optional",
      });
    },
  );

  it("install has two steps; scope and the sensitive ack sit under the review", async () => {
    const r = en.catalog.admin.review;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st20");
    const calls = stubApi({
      "GET /api/v1/admin/catalog/imports/st20": () =>
        json(200, { stagingId: "st20", review: REVIEW }),
      "POST /api/v1/admin/catalog/imports/st20/confirm": () =>
        json(201, { item: { id: ID, name: "crm" }, deploy: null }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    // the steps: choose, then review and confirm (no third step)
    expect(await screen.findByText(r.steps.reviewConfirm)).toBeTruthy();
    // the scope fields sit under the review body, the sensitive ack with them
    expect(
      screen.getByRole("radiogroup", { name: en.catalog.admin.scopeDialog.scopeLabel }),
    ).toBeTruthy();
    const install = screen.getByRole("button", { name: r.confirm }) as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: CONSENT }));
    expect(install.disabled).toBe(false);
    await user.click(install);
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
    expect(bodyOf(calls.find((x) => x.url.endsWith("/confirm")))).toEqual({
      reviewHash: "h1",
      scope: "optional",
    });
  });

  it("?staging=<id>: shows the review prepared on another page; a plugin without an extension confirms with the review hash only", async () => {
    const r = en.catalog.admin.review;
    const review = { ...REVIEW, extension: undefined, sensitive: false, dependencies: [] };
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st2");
    const calls = stubApi({
      "GET /api/v1/admin/catalog/imports/st2": () =>
        json(200, {
          stagingId: "st2",
          review,
          permissionsMismatch: { missing: ["tools", "secrets"], extra: ["storage"] },
        }),
      "POST /api/v1/admin/catalog/imports/st2/confirm": () =>
        json(201, { item: { id: ID, name: "crm" }, deploy: null }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    // An empty section is not drawn: the closing line names it, the muted secondary text
    const none = await screen.findByText(/^No extension, /);
    expect(screen.queryByRole("region", { name: en.catalog.components.extension })).toBeNull();
    expect(none.getAttribute("data-variant")).toBe("small");
    // The marketplace's permission mismatch comes with the staged review
    expect(screen.getByText(fill(r.mismatchMissing, { keys: "tools, secrets" }))).toBeTruthy();
    expect(screen.getByText(fill(r.mismatchExtra, { keys: "storage" }))).toBeTruthy();
    // on the import page (no box around the review) the mismatch is the tinted warn callout
    const mismatch = screen.getByText(r.mismatch).closest('[data-part="callout"]') as HTMLElement;
    expect(mismatch.getAttribute("data-tone")).toBe("warn");
    expect(mismatch.hasAttribute("data-framed")).toBe(false);
    // Prepared elsewhere: no way back to the source step
    expect(screen.queryByRole("button", { name: en.admin.extensions.wizard.back })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: r.confirm }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
    expect(bodyOf(calls.find((x) => x.url.endsWith("/confirm")))).toEqual({
      reviewHash: "h1",
      scope: "optional",
    });
  });

  it("?staging=<id> expired or confirmed: says so; starting over shows the source step", async () => {
    const r = en.catalog.admin.review;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=gone");
    stubApi({
      "GET /api/v1/admin/catalog/imports/gone": () =>
        json(404, { error: { code: "plugin.staging_not_found", message: "x" } }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    expect(await screen.findByText(`${en.errors.plugin.staging_not_found}`)).toBeTruthy();
    expect(screen.getByText(r.gone)).toBeTruthy();
    expect(screen.queryByRole("radio", { name: new RegExp(`^${r.sourceNpm}`) })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: r.restart }));
    expect(await screen.findByRole("radio", { name: new RegExp(`^${r.sourceNpm}`) })).toBeTruthy();
    expect(screen.queryByText(r.gone)).toBeNull();
    expect(router.replace).toHaveBeenCalledWith("/admin/plugins/import");
  });

  it("a failed deploy after confirm shows the code, the message and the note, with a link to the item", async () => {
    const r = en.catalog.admin.review;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st3");
    stubApi({
      "GET /api/v1/admin/catalog/imports/st3": () =>
        json(200, {
          stagingId: "st3",
          review: { ...REVIEW, sensitive: false, extension: extension({ sensitive: false }) },
        }),
      "POST /api/v1/admin/catalog/imports/st3/confirm": () =>
        json(201, {
          item: { id: ID, name: "crm" },
          deploy: {
            name: "crm",
            action: "install",
            version: "1.0.0",
            sha256: "a".repeat(64),
            result: "failed",
            code: "extension.migration_failed",
            message: "relation exists",
          },
        }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: r.confirm }));
    expect(
      await screen.findByText(
        fill(r.deployFailed, {
          name: "crm",
          version: "v1.0.0",
          code: "extension.migration_failed",
        }),
      ),
    ).toBeTruthy();
    expect(screen.getByText("relation exists")).toBeTruthy();
    expect(screen.getByRole("link", { name: r.openItem }).getAttribute("href")).toBe(
      `/admin/plugins/${ID}`,
    );
    expect(router.push).not.toHaveBeenCalled();
  });

  it("the source step: card radios and the 选择文件 drop zone with the chosen file in it", async () => {
    stubApi({ "GET /api/v1/me": () => json(200, ME) });
    await renderRouteWithCache(importPath(), lastStubRoutes(), { locale: "zh" });
    const r = zh.catalog.admin.review;
    const group = await screen.findByRole("radiogroup", { name: r.sourceLabel });
    expect(group.getAttribute("data-variant")).toBe("card");
    expect(within(group).getByText(r.sourceGitHint)).toBeTruthy();
    const zone = document.querySelector('[data-part="file-picker"]') as HTMLElement;
    expect(
      within(zone).getByRole("button", { name: zh.admin.extensions.wizard.choose }),
    ).toBeTruthy();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.setup().upload(input, new File([new Uint8Array([1, 2, 3])], "todo.tgz"));
    expect(within(zone).getByText("todo.tgz")).toBeTruthy();
  });

  it("an upload without a plugin manifest shows the invalid-package error prominently", async () => {
    stubApi({
      "GET /api/v1/me": () => json(200, ME),
      "POST /api/v1/admin/catalog/import/file": () =>
        json(422, {
          error: {
            code: "catalog.invalid_manifest",
            message: "x",
            details: ["missing .capybara-plugin/plugin.json"],
          },
        }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await screen.findByRole("radio", {
      name: new RegExp(`^${escapeRe(en.catalog.admin.review.sourceFile)}`),
    });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(input, new File([new Uint8Array([1, 2, 3])], "old.tgz"));
    await user.click(screen.getByRole("button", { name: en.catalog.admin.review.fetch }));
    expect(await screen.findByText(`${en.errors.catalog.invalid_manifest}`)).toBeTruthy();
    expect(screen.getByText("missing .capybara-plugin/plugin.json")).toBeTruthy();
    // no detail follows, so the message is a full sentence rather than ending in a colon
    expect(en.errors.catalog.invalid_manifest.endsWith(".")).toBe(true);
  });
});

describe("/admin/plugins/import: install a new plugin, update an installed one (one wizard)", () => {
  /** The platform's catalog item `crm` (installed at 1.0.0). */
  const INSTALLED = {
    id: ID,
    name: "crm",
    publisher: "Acme",
    displayName: null,
    description: "",
    scope: "optional",
    scopeOrgs: [],
    builtin: false,
    disabled: false,
    shownToOthers: true,
    enabledOrgs: 1,
    pending: false,
    latestVersion: "1.0.0",
    versions: ["1.0.0"],
    installs: 1,
    source: "marketplace",
    marketplaceId: "official",
    latestMarketplaceVersion: "2.0.0",
    newerInMarketplace: true,
    contentChanged: false,
    componentCounts: { extension: 1, skills: 1, connectorTemplates: 0, agentTemplates: 0 },
    sourceFormat: "capybara",
    updatedAt: "2026-10-22T00:00:00.000Z",
  };
  const REVIEW2 = { ...REVIEW, version: "2.0.0", reviewHash: "h2" };
  const UPDATE_PREVIEW = (diffHash = "d".repeat(64)) => ({
    itemId: ID,
    name: "crm",
    from: "1.0.0",
    to: "2.0.0",
    components: [
      {
        kind: "skill",
        id: "s1",
        name: "pdf-tools",
        change: "upgrade",
        from: "1.0.0",
        to: "2.0.0",
        updatedOnOwn: false,
        ownScope: false,
        pinnedOrgs: [],
      },
      {
        kind: "skill",
        id: null,
        name: "csv-tools",
        change: "added",
        from: null,
        to: "2.0.0",
        updatedOnOwn: false,
        ownScope: false,
        pinnedOrgs: [],
      },
    ],
    extension: { from: "1.0.0", to: "2.0.0", orgs: ["o1"], needsApproval: false },
    connectorOrgs: [
      {
        orgId: "o1",
        connectors: [],
        created: [
          {
            templateId: "linear",
            displayName: { zh: "Linear", en: "Linear" },
            setup: "needs_config",
          },
        ],
        deferred: [],
      },
    ],
    scopeInstalls: [],
    diffHash,
  });
  /** The routes of an installed plugin's staged 2.0.0 (`st7`). */
  const updateRoutes = (over: Routes = {}): Routes => ({
    "GET /api/v1/admin/catalog/items": () => json(200, { items: [INSTALLED], nextOffset: null }),
    "GET /api/v1/admin/orgs/directory": () =>
      json(200, { orgs: [{ id: "o1", slug: "acme", name: "Acme" }] }),
    "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
    "GET /api/v1/admin/catalog/imports/st7": () => json(200, { stagingId: "st7", review: REVIEW2 }),
    "GET /api/v1/admin/catalog/imports/st7/update-preview": () => json(200, UPDATE_PREVIEW()),
    ...over,
  });
  const posts = (calls: { method: string; url: string }[]) =>
    calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`);
  const previewReads = (calls: { method: string; url: string }[]) =>
    calls.filter((c) => c.url.endsWith("/update-preview"));

  it("the import review shows each private endpoint alias: configured, not configured, undeclared (#1536)", async () => {
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
    stubApi(
      updateRoutes({
        "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
        "GET /api/v1/admin/catalog/imports/st7": () =>
          json(200, {
            stagingId: "st7",
            review: {
              ...REVIEW2,
              sensitive: false,
              extension: {
                ...REVIEW2.extension,
                action: "keep",
                sensitive: false,
                revision: {
                  ...PERMISSION_REVIEW_FIXTURE,
                  display: {
                    ...PERMISSION_REVIEW_FIXTURE.display,
                    rows: [
                      ...PERMISSION_REVIEW_FIXTURE.display.rows,
                      ...["object-store", "search"].map((alias) => ({
                        key: `permissions.net.privateendpoints:${alias}`,
                        family: "permissions.net.privateendpoints",
                        zh: "访问内部服务",
                        en: "Reaches an internal service",
                        risk: "sensitive" as const,
                        reason: null,
                        change: "added" as const,
                      })),
                    ],
                  },
                },
                privateEndpoints: {
                  declared: [
                    { alias: "object-store", origin: "http://store.internal:9000" },
                    { alias: "search", origin: null },
                  ],
                  undeclared: [{ alias: "minio", origin: "http://minio.internal:9000" }],
                },
              },
            },
          }),
      }),
    );
    await renderRouteWithCache(importPath(), lastStubRoutes(), { locale: "en" });
    const copy = en.catalog.admin.permissionReview.privateEndpoint;
    expect(
      await screen.findByText(
        fill(copy.configured, { alias: "object-store", origin: "http://store.internal:9000" }),
      ),
    ).toBeTruthy();
    expect(screen.getByText(fill(copy.notConfigured, { alias: "search" }))).toBeTruthy();
    expect(
      screen.getByText(fill(copy.configKey, { example: "search", plugin: REVIEW2.extension.name })),
    ).toBeTruthy();
    expect(
      screen.getByText(
        fill(copy.undeclared, { alias: "minio", origin: "http://minio.internal:9000" }),
      ),
    ).toBeTruthy();
  });

  it.each(["confirm", "update"] as const)(
    "binds one acknowledgement of every realm to the revision review for %s",
    async (operation) => {
      window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
      const endpoint = `/api/v1/admin/catalog/imports/st7/${operation}`;
      const updates = operation === "update";
      const calls = stubApi(
        updateRoutes({
          ...(!updates && {
            "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
          }),
          "GET /api/v1/admin/catalog/imports/st7": () =>
            json(200, {
              stagingId: "st7",
              review: {
                ...REVIEW2,
                sensitive: false,
                extension: {
                  ...REVIEW2.extension,
                  action: "keep",
                  sensitive: false,
                  revision: PERMISSION_REVIEW_FIXTURE,
                },
              },
            }),
          [`POST ${endpoint}`]: () =>
            json(200, {
              item: { id: ID, name: "crm" },
              deploy: null,
              update: { version: "2.0.0" },
            }),
        }),
      );
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale: "en" });
      const copy = en.catalog.admin.permissionReview;
      const changes = await screen.findByRole("region", { name: copy.changes });
      const lines = [
        within(changes).getByText(copy.broadened),
        within(changes).getByText(copy.publisherChanged),
        within(changes).getByText(
          "The plugin is now offered to a wider set of organizations (Organizations choose).",
        ),
        within(changes).getByText(copy.purposeChanged),
      ];
      for (const [earlier, later] of lines.slice(1).map((line, i) => [lines[i], line])) {
        expect(
          (earlier?.compareDocumentPosition(later as Node) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      }
      // one acknowledgement naming both realms, in the action row beside the confirm (#1512)
      const ack = screen.getByRole<HTMLInputElement>("checkbox", {
        name: CONSENT,
      });
      // the consent sits in the content above the confirm, never in a collapsed section
      expect(ack.closest('[data-part="action-row"]')).toBeNull();
      expect(ack.closest("[aria-expanded]")).toBeNull();
      expect(ack.checked).toBe(false);
      const confirm = screen.getByRole<HTMLButtonElement>("button", {
        name: updates ? updateTo() : en.catalog.admin.review.confirm,
      });
      expect(confirm.disabled).toBe(true);
      const user = userEvent.setup();
      await user.click(ack);
      expect(confirm.disabled).toBe(false);
      await user.click(confirm);
      await waitFor(() => {
        const posted = calls.find((call) => call.method === "POST" && call.url === endpoint);
        expect(bodyOf(posted)).toMatchObject({
          reviewHash: REVIEW2.reviewHash,
          fullAccessAcknowledgement: {
            reviewHash: PERMISSION_REVIEW_FIXTURE.hash,
            realms: ["server", "device"],
          },
        });
      });
    },
  );

  /** The update's one primary: "Update to v2.0.0". */
  const updateTo = (locale: "en" | "zh" = "en") =>
    fill(msgs[locale].catalog.update.confirmTo, { version: "v2.0.0" });

  it.each(LOCALES)(
    "an installed plugin: one review page with the change marks, the impact and one confirm sending both hashes (%s)",
    async (locale) => {
      const r = msgs[locale].catalog.admin.review;
      const u = msgs[locale].catalog.update;
      const c = msgs[locale].catalog.components;
      const base = UPDATE_PREVIEW();
      window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
      const calls = stubApi(
        updateRoutes({
          "GET /api/v1/admin/catalog/imports/st7": () =>
            json(200, {
              stagingId: "st7",
              review: {
                ...REVIEW2,
                skills: [
                  ...REVIEW2.skills,
                  {
                    name: "csv-tools",
                    description: "CSV helpers",
                    body: "# CSV",
                    path: "skills/csv-tools",
                    files: 1,
                  },
                ],
              },
            }),
          // a removed agent template too: the package no longer holds it
          "GET /api/v1/admin/catalog/imports/st7/update-preview": () =>
            json(200, {
              ...base,
              components: [
                // pdf-tools was updated on its own and has its own scope
                ...base.components.map((c) =>
                  c.name === "pdf-tools" ? { ...c, updatedOnOwn: true, ownScope: true } : c,
                ),
                {
                  kind: "agent_template",
                  id: "a1",
                  name: "old-reviewer",
                  change: "removed",
                  from: "1.0.0",
                  to: null,
                  updatedOnOwn: false,
                  ownScope: false,
                  pinnedOrgs: [],
                },
              ],
            }),
          "POST /api/v1/admin/catalog/imports/st7/update": () =>
            json(201, {
              item: { ...INSTALLED, latestVersion: "2.0.0" },
              update: {
                itemId: ID,
                version: "2.0.0",
                components: [],
                extension: null,
                connectorOrgs: [],
              },
            }),
        }),
      );
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
      expect(
        await screen.findByRole("heading", { name: fill(u.pageTitle, { name: "crm" }) }),
      ).toBeTruthy();
      // two steps, like an install: choose the package, then review and confirm
      expect(screen.getByText(r.steps.reviewConfirm)).toBeTruthy();
      // the head reads installed → staged (and so does the extension's move in the impact section)
      await screen.findByRole("region", { name: u.after });
      await openUpdateDetails();
      expect(
        screen.getAllByText(fill(r.versionChange, { from: "v1.0.0", to: "v2.0.0" })),
      ).toHaveLength(2);
      // the rows carry the update's marks: pdf-tools upgraded, csv-tools added, and the removed
      // agent template a row of its own
      const skills = await screen.findByRole("region", { name: c.skills });
      await waitFor(() => {
        const row = (name: string) => within(skills).getByText(name).closest("li") as HTMLElement;
        expect(within(row("pdf-tools")).getByText(u.change.upgrade)).toBeTruthy();
        expect(within(row("csv-tools")).getByText(u.change.added)).toBeTruthy();
      });
      const agents = screen.getByRole("region", { name: c.agentTemplates });
      const removed = within(agents).getByText("old-reviewer").closest("li") as HTMLElement;
      expect(within(removed).getByText(u.change.removed)).toBeTruthy();
      // no components table: the marks are on the rows
      expect(screen.queryByRole("table")).toBeNull();
      // the impact section: the extension's move and per org the connectors created, with the pending count
      const after = screen.getByRole("region", { name: u.after });
      expect(
        within(after).getByText(fill(u.versions, { from: "v1.0.0", to: "v2.0.0" })),
      ).toBeTruthy();
      expect(within(after).getByText("Acme")).toBeTruthy();
      const tu = createTranslator({ locale, messages: msgs[locale], namespace: "catalog.update" });
      expect(
        within(after).getByText(tu("createdNote", { names: "Linear", pending: 1 })),
      ).toBeTruthy();
      // the components table's notes the row marks do not carry: updated on its own, own scope
      const own = within(after).getByRole("list", { name: u.groups.own });
      const ownRow = within(own).getByText("pdf-tools").closest("li") as HTMLElement;
      expect(within(ownRow).getByText(u.marks.updatedOnOwn)).toBeTruthy();
      expect(within(ownRow).getByText(u.marks.ownScope)).toBeTruthy();
      expect(within(after).getByText(u.marksHint)).toBeTruthy();
      expect(screen.getByText(fill(u.hint, { version: "v2.0.0" }))).toBeTruthy();
      // the confirm approves the reviewed permissions: no "waits for approval" notice
      expect(screen.queryByText(u.needsApproval)).toBeNull();
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
      const user = userEvent.setup();
      const confirm = screen.getByRole("button", { name: updateTo(locale) }) as HTMLButtonElement;
      // the update installs a sensitive extension: the ack first
      expect(confirm.disabled).toBe(true);
      await user.click(screen.getByRole("checkbox", { name: CONSENT }));
      expect(confirm.disabled).toBe(false);
      await user.click(confirm);
      await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
      expect(posts(calls)).toEqual([`POST /api/v1/admin/catalog/imports/st7/update`]);
      expect(bodyOf(calls.find((c) => c.url.endsWith("/st7/update")))).toEqual({
        reviewHash: "h2",
        diffHash: "d".repeat(64),
      });
      expect(
        await screen.findByText(fill(u.done, { name: "crm", version: "v2.0.0" })),
      ).toBeTruthy();
    },
  );

  /** A staged 2.0.0 whose extension upgrades the installed one, adding `addedItems`. */
  const upgradeReview = (over: Record<string, unknown>) => ({
    ...REVIEW2,
    sensitive: false,
    extension: extension({
      version: "2.0.0",
      action: "upgrade",
      deployed: true,
      currentVersion: "1.0.0",
      sensitive: true,
      ...over,
    }),
  });

  it("an upgrade adding nothing sensitive asks for no ack: the installed extension's sensitive items were seen before", async () => {
    const _u = en.catalog.update;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
    stubApi(
      updateRoutes({
        "GET /api/v1/admin/catalog/imports/st7": () =>
          json(200, {
            stagingId: "st7",
            review: upgradeReview({
              added: ["tables:crm_notes"],
              addedItems: [{ value: "tables:crm_notes", sensitive: false }],
            }),
          }),
      }),
    );
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const confirm = (await screen.findByRole("button", { name: updateTo() })) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    expect(screen.queryByRole("checkbox", { name: CONSENT })).toBeNull();
  });

  it.each([
    [
      "a sensitive permission",
      {
        added: ["provides:channel@1"],
        addedItems: [{ value: "provides:channel@1", sensitive: true, reason: "channel" }],
      },
    ],
    [
      "a migration warning",
      {
        warnings: [
          {
            kind: "destructive_migration",
            sensitive: true,
            file: "0002_drop.sql",
            line: 1,
            statement: "DROP TABLE x",
          },
        ],
      },
    ],
  ])("an upgrade adding %s asks for the ack", async (_what, over) => {
    const u = en.catalog.update;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
    stubApi(
      updateRoutes({
        "GET /api/v1/admin/catalog/imports/st7": () =>
          json(200, { stagingId: "st7", review: upgradeReview(over) }),
      }),
    );
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const confirm = (await screen.findByRole("button", { name: updateTo() })) as HTMLButtonElement;
    await screen.findByRole("region", { name: u.after });
    await openUpdateDetails();
    await screen.findByText("csv-tools");
    expect(confirm.disabled).toBe(true);
    await userEvent.setup().click(screen.getByRole("checkbox", { name: CONSENT }));
    expect(confirm.disabled).toBe(false);
  });

  /** Chooses an npm package on the source step (the package name box is replaced). */
  const chooseNpm = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    const r = en.catalog.admin.review;
    const w = en.admin.extensions.wizard;
    await user.click(await screen.findByRole("radio", { name: new RegExp(`^${r.sourceNpm}`) }));
    const box = screen.getByRole("textbox", { name: w.npmPackage });
    await user.clear(box);
    await user.type(box, name);
    await user.click(screen.getByRole("button", { name: r.fetch }));
  };

  it("an update started, back, then a package that is not installed: the install flow, not the frozen update mode", async () => {
    const r = en.catalog.admin.review;
    const w = en.admin.extensions.wizard;
    let n = 0;
    stubApi(
      updateRoutes({
        "POST /api/v1/admin/catalog/import/npm": () => {
          n += 1;
          return json(200, {
            stagingId: n === 1 ? "st7" : "st30",
            review: n === 1 ? REVIEW2 : { ...REVIEW, name: "fresh", reviewHash: "h30" },
          });
        },
        "GET /api/v1/admin/catalog/imports/st30": () =>
          json(200, { stagingId: "st30", review: { ...REVIEW, name: "fresh", reviewHash: "h30" } }),
      }),
    );
    window.history.replaceState(null, "", "/admin/plugins/import");
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await chooseNpm(user, "@acme/plugin-crm");
    expect(
      await screen.findByRole("heading", {
        name: fill(en.catalog.update.pageTitle, { name: "crm" }),
      }),
    ).toBeTruthy();
    // the update's review, then back to the source step
    await screen.findByRole("button", { name: updateTo() });
    await user.click(screen.getByRole("button", { name: w.back }));
    await chooseNpm(user, "@acme/plugin-fresh");
    expect(await screen.findByRole("button", { name: r.confirm })).toBeTruthy();
    expect(screen.queryByRole("button", { name: updateTo() })).toBeNull();
  });

  it("a failed install, back, then an installed plugin: the update flow, not the frozen install mode", async () => {
    const r = en.catalog.admin.review;
    let n = 0;
    stubApi(
      updateRoutes({
        "POST /api/v1/admin/catalog/import/npm": () => {
          n += 1;
          return json(200, {
            stagingId: n === 1 ? "st31" : "st7",
            review: n === 1 ? { ...REVIEW, name: "fresh", reviewHash: "h31" } : REVIEW2,
          });
        },
        "POST /api/v1/admin/catalog/imports/st31/confirm": () =>
          json(500, { error: { code: "internal", message: "boom" } }),
      }),
    );
    window.history.replaceState(null, "", "/admin/plugins/import");
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await chooseNpm(user, "@acme/plugin-fresh");
    await user.click(await screen.findByRole("checkbox", { name: CONSENT }));
    await user.click(screen.getByRole("button", { name: r.confirm }));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: r.confirm }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    await user.click(screen.getByRole("button", { name: en.admin.extensions.wizard.back }));
    await chooseNpm(user, "@acme/plugin-crm");
    expect(
      await screen.findByRole("heading", {
        name: fill(en.catalog.update.pageTitle, { name: "crm" }),
      }),
    ).toBeTruthy();
    expect(await screen.findByRole("button", { name: updateTo() })).toBeTruthy();
  });

  it("cancel on the update's review changes nothing: back to the plugin, no write", async () => {
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
    const calls = stubApi(updateRoutes());
    await renderRouteWithCache(importPath(), lastStubRoutes());
    await openUpdateDetails();
    await screen.findByText("csv-tools");
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: en.admin.extensions.wizard.cancel }));
    expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`);
    expect(posts(calls)).toEqual([]);
    // the preview came with the page (prefetched with the staged review): no browser read
    expect(previewReads(calls)).toEqual([]);
  });

  it("a stale preview is read again and confirmed with its new diffHash", async () => {
    const u = en.catalog.update;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
    let previews = 0;
    let confirms = 0;
    const calls = stubApi(
      updateRoutes({
        "GET /api/v1/admin/catalog/imports/st7/update-preview": () => {
          previews += 1;
          return json(200, UPDATE_PREVIEW(String(previews).repeat(64)));
        },
        "POST /api/v1/admin/catalog/imports/st7/update": () => {
          confirms += 1;
          return confirms === 1
            ? json(409, { error: { code: "plugin.upgrade_stale", message: "x" } })
            : json(201, {
                item: INSTALLED,
                update: {
                  itemId: ID,
                  version: "2.0.0",
                  components: [],
                  extension: null,
                  connectorOrgs: [],
                },
              });
        },
      }),
    );
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await openUpdateDetails();
    await screen.findByText("csv-tools");
    await user.click(screen.getByRole("checkbox", { name: CONSENT }));
    await user.click(screen.getByRole("button", { name: updateTo() }));
    expect(await screen.findByText(u.stale)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: updateTo() }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
    const sent = calls.filter((c) => c.url.endsWith("/st7/update")).map((c) => bodyOf(c));
    expect(sent).toEqual([
      { reviewHash: "h2", diffHash: "1".repeat(64) },
      { reviewHash: "h2", diffHash: "2".repeat(64) },
    ]);
  });

  it("the update failing after the import says plainly what remains: the version imported, the platform on its version", async () => {
    const r = en.catalog.admin.review;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
    stubApi(
      updateRoutes({
        "POST /api/v1/admin/catalog/imports/st7/update": () =>
          json(409, {
            error: {
              code: "plugin.imported_not_updated",
              message: "x",
              details: [
                {
                  version: "2.0.0",
                  from: "1.0.0",
                  code: "plugin.upgrade_failed",
                },
              ],
            },
          }),
      }),
    );
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await openUpdateDetails();
    await screen.findByText("csv-tools");
    await user.click(screen.getByRole("checkbox", { name: CONSENT }));
    await user.click(screen.getByRole("button", { name: updateTo() }));
    expect(
      await screen.findByText(
        fill(en.catalog.update.importedNotUpdated, {
          version: "v2.0.0",
          from: "v1.0.0",
          code: "plugin.upgrade_failed",
        }),
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: r.openItem }).getAttribute("href")).toBe(
      `/admin/plugins/${ID}`,
    );
    expect((screen.getByRole("button", { name: updateTo() }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each(LOCALES)(
    "a new plugin: 安装插件, the scope under the review; cancel writes nothing (%s)",
    async (locale) => {
      const r = msgs[locale].catalog.admin.review;
      const w = msgs[locale].admin.extensions.wizard;
      window.history.replaceState(null, "", "/admin/plugins/import?staging=st8");
      const calls = stubApi({
        "GET /api/v1/admin/catalog/imports/st8": () =>
          json(200, { stagingId: "st8", review: REVIEW }),
      });
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
      expect(await screen.findByRole("heading", { name: r.title })).toBeTruthy();
      expect(screen.getByText(r.steps.reviewConfirm)).toBeTruthy();
      const user = userEvent.setup();
      expect(await screen.findByRole("radiogroup")).toBeTruthy();
      expect(screen.getByRole("button", { name: r.confirm })).toBeTruthy();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
      await user.click(screen.getByRole("button", { name: w.cancel }));
      expect(router.push).toHaveBeenLastCalledWith("/admin/plugins");
      expect(posts(calls)).toEqual([]);
      expect(previewReads(calls)).toEqual([]);
    },
  );

  it("the plugin list: an installed plugin with a newer marketplace version has one 更新到, which stages it and opens the wizard", async () => {
    const calls = stubApi({
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [INSTALLED], nextOffset: null }),
      "GET /api/v1/admin/marketplaces": () => json(200, { offline: false, items: [] }),
      "POST /api/v1/admin/marketplaces/official/entries/crm/import": () =>
        json(200, { stagingId: "st7", review: REVIEW2 }),
    });
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const table = await screen.findByRole("table", { name: en.catalog.admin.title });
    const row = within(table).getByText("crm", { exact: true }).closest("tr") as HTMLElement;
    const user = userEvent.setup();
    // the row menu holds the update (the row itself opens the plugin)
    await user.click(within(row).getByRole("button", { name: "Row actions" }));
    await user.click(
      await screen.findByRole("menuitem", {
        name: fill(en.catalog.admin.detail.actions.update, { version: "v2.0.0" }),
      }),
    );
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/admin/plugins/import?staging=st7"),
    );
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ version: "2.0.0" });
  });

  // A confirmed staging is gone in the kernel: reading it again is a 404, and the page used to do
  // that while the navigation was still landing (a red error card flashed). The wizard must stop
  // reading what its confirm consumed.
  it("a confirmed update does not read the consumed staging again: no refetch, no error flash", async () => {
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st7");
    let previews = 0;
    const calls = stubApi(
      updateRoutes({
        "GET /api/v1/admin/catalog/imports/st7/update-preview": () => {
          previews += 1;
          return previews === 1
            ? json(200, UPDATE_PREVIEW())
            : json(404, { error: { code: "plugin.staging_not_found", message: "x" } });
        },
        "POST /api/v1/admin/catalog/imports/st7/update": () =>
          json(201, {
            item: { ...INSTALLED, latestVersion: "2.0.0" },
            update: {
              itemId: ID,
              version: "2.0.0",
              components: [],
              extension: null,
              connectorOrgs: [],
            },
          }),
      }),
    );
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await openUpdateDetails();
    await screen.findByText("csv-tools");
    await user.click(screen.getByRole("checkbox", { name: CONSENT }));
    await user.click(screen.getByRole("button", { name: updateTo() }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
    // read once with the page (on the server), never again in the browser
    expect(previews).toBe(1);
    expect(previewReads(calls)).toEqual([]);
    expect(screen.queryByText(`${en.errors.plugin.staging_not_found}`)).toBeNull();
  });

  it("a confirmed install does not turn into an update of the item it just created: no preview read, no error flash", async () => {
    const r = en.catalog.admin.review;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st9");
    let installed = false;
    const calls = stubApi({
      "GET /api/v1/admin/catalog/imports/st9": () =>
        json(200, {
          stagingId: "st9",
          review: { ...REVIEW, sensitive: false, extension: extension({ sensitive: false }) },
        }),
      "POST /api/v1/admin/catalog/imports/st9/confirm": () => {
        installed = true;
        return json(201, { item: { id: ID, name: "crm" }, deploy: null });
      },
      // the catalog now holds the item the confirm created
      "GET /api/v1/admin/catalog/items": () =>
        json(200, { items: installed ? [INSTALLED] : [], nextOffset: null }),
      "GET /api/v1/admin/catalog/imports/st9/update-preview": () =>
        json(404, { error: { code: "plugin.staging_not_found", message: "x" } }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: r.confirm }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
    expect(previewReads(calls)).toEqual([]);
    expect(screen.queryByText(`${en.errors.plugin.staging_not_found}`)).toBeNull();
    // the wizard stays the install wizard while the navigation lands
    expect(screen.queryByRole("button", { name: updateTo() })).toBeNull();
    expect(screen.getByRole("button", { name: r.confirm })).toBeTruthy();
  });
});

describe("descriptions in the UI language (descriptionZh)", () => {
  it.each(LOCALES)(
    "the import review shows the description in the UI language (%s)",
    async (locale) => {
      stubApi({
        "POST /api/v1/admin/catalog/import/npm": () =>
          json(200, { stagingId: "st1", review: { ...REVIEW, descriptionZh: "客户管理插件" } }),
      });
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
      const user = userEvent.setup();
      const r = msgs[locale].catalog.admin.review;
      await user.click(await screen.findByRole("radio", { name: new RegExp(`^${r.sourceNpm}`) }));
      await user.type(
        screen.getByRole("textbox", { name: msgs[locale].admin.extensions.wizard.npmPackage }),
        "@acme/plugin-crm",
      );
      await user.click(screen.getByRole("button", { name: r.fetch }));
      expect(await screen.findByText(locale === "zh" ? "客户管理插件" : "CRM plugin")).toBeTruthy();
    },
  );

  it.each(LOCALES)(
    "the plugin page shows the description in the UI language (%s)",
    async (locale) => {
      const want = locale === "zh" ? "PDF 助手" : "PDF helpers";
      const zhItem = orgItem({ descriptionZh: "PDF 助手" });
      params.current = { itemId: ID };
      stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () =>
          json(200, {
            item: zhItem,
            hasIcon: false,
            extension: null,
            templates: [],
            dependencies: [],
            skills: [],
            agents: [],
          }),
        [`GET ${ORG}/plugin-installs`]: () => json(200, { installs: [] }),
        [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
      });
      await renderItem({ locale });
      expect(await screen.findByText(want)).toBeTruthy();
    },
  );
});

describe("/plugins/[itemId]/enable (one review page)", () => {
  /** A connector template of the review tests (an MCP endpoint, no editable fields). */
  const reviewTpl = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    displayName: { zh: `${id}-zh`, en: id },
    description: "",
    plugin: "connector-mcp",
    connector: "mcp",
    endpoint: { url: "https://mcp.example.com" },
    editableEndpoint: [],
    auth: { type: "none" },
    ownership: "org",
    defaultOff: false,
    connected: false,
    ...extra,
  });
  /** An uninstalled plugin with these templates, its switch answering `answer`. */
  const stubReview = (
    templates: unknown[],
    over: Record<string, unknown> = {},
    answer: () => Response = () => json(200, { item: orgItem({ name: "github", state: "on" }) }),
    reads: { extensions?: unknown[]; components?: unknown[] } = {},
  ) =>
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, {
          item: orgItem({ name: "github" }),
          hasIcon: false,
          extension: null,
          templates,
          dependencies: [],
          skills: [],
          agents: [],
          ...over,
        }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: reads.extensions ?? [] }),
      [`GET ${ORG}/components?itemId=${ID}`]: () =>
        json(200, { components: reads.components ?? [] }),
      [`PUT ${ORG}/catalog/${ID}/switch`]: answer,
    });

  it.each([
    { scope: "optional", approved: true, visible: true },
    { scope: "optional", approved: false, visible: false },
    { scope: "all", approved: true, visible: false },
    { scope: "named", approved: false, visible: false },
  ])(
    "shows the disclosure only for an optional plugin with an approval ($scope, $approved)",
    async ({ scope, approved, visible }) => {
      params.current = { itemId: ID };
      const copy = en.pluginFullAccessDisclosure;
      const calls = stubReview([], {
        item: orgItem({
          scope,
          ...(scope === "named" && { disabled: true, state: "unavailable", switchable: false }),
        }),
        extension: "pdf-tools",
        fullAccessDisclosure: approved
          ? {
              approvedRevision: { version: "2.0.0" },
              realms: ["browser", "device"],
              reasons: ["client_code", "device_host"],
              approverAuthority: "super_admin",
              approvedAt: "2026-12-05T00:00:00.000Z",
            }
          : null,
      });
      await renderInstall();
      await screen.findByRole("button", { name: en.catalog.org.install.submit });
      if (visible) {
        const region = screen.getByRole("region", { name: copy.title });
        expect(within(region).getByText(copy.realms).closest("dl")?.getAttribute("data-wrap")).toBe(
          "true",
        );
        expect(within(region).getByText("v2.0.0")).toBeTruthy();
        expect(within(region).getByText(copy.reason.client_code)).toBeTruthy();
        expect(within(region).getByText(copy.reason.device_host)).toBeTruthy();
        expect(within(region).getByText(copy.authority.super_admin)).toBeTruthy();
        expect(within(region).queryByRole("checkbox")).toBeNull();
      } else {
        expect(screen.queryByRole("region", { name: copy.title })).toBeNull();
      }
      expect(calls.some((call) => call.method === "PUT")).toBe(false);
    },
  );

  it("enabling is one review page: the templates it creates with their needs and icons, 启用 and no input", async () => {
    params.current = { itemId: ID };
    const t = en.catalog.org.install;
    const r = en.catalog.admin.review;
    const GH_ICON = `/api/v1/orgs/o1/connector-templates/tpl-gh/icon?v=1.0.0`;
    const calls = stubReview(
      [
        reviewTpl("gh", { auth: { type: "bearer", ownership: "org" }, icon: GH_ICON }),
        reviewTpl("drive", { auth: { type: "oauth_code", client: "manual" } }),
        reviewTpl("pat", { connected: true }),
        reviewTpl("bigquery", { defaultOff: true, on: false }),
        reviewTpl("plain"),
      ],
      {
        item: orgItem({
          name: "github",
          description: "GitHub for agents. It reads issues and pull requests.",
        }),
        dependencies: [{ name: "crm-core", range: "^1.0.0" }],
        extension: "github",
        skills: ["skills/triage"],
        agents: ["agents/reviewer.md"],
      },
      undefined,
      {
        extensions: [
          { plugin: "github", version: "1.0.0", provides: ["tools@1"], needsConfig: true },
        ],
        components: [
          { kind: "skill", name: "triage", description: "Triage the queue." },
          { kind: "agent_template", name: "reviewer", description: "Reviews pull requests." },
        ],
      },
    );
    await renderInstall();
    const list = await screen.findByRole("list", { name: en.catalog.components.templates });
    const c = en.catalog.components;
    // the head: name, version, publisher and the description with its full text
    expect(screen.getAllByText("github")).toHaveLength(2);
    expect(screen.getByText("v1.0.0")).toBeTruthy();
    // the publisher, apart from the org (also "Acme") the page path starts with
    expect(outsidePath(screen.getAllByText("Acme"))).toHaveLength(1);
    expect(screen.getByRole("button", { name: r.fullDescription })).toBeTruthy();
    // skills and agent templates with their descriptions, from the org's components
    const [triage, ...otherSkills] = within(
      screen.getByRole("list", { name: c.skills }),
    ).getAllByRole("listitem");
    expect(otherSkills).toEqual([]);
    expect(within(triage as HTMLElement).getByText("triage")).toBeTruthy();
    expect(within(triage as HTMLElement).getByText("Triage the queue.")).toBeTruthy();
    const [reviewer] = within(screen.getByRole("list", { name: c.agentTemplates })).getAllByRole(
      "listitem",
    );
    expect(within(reviewer as HTMLElement).getByText("reviewer")).toBeTruthy();
    expect(within(reviewer as HTMLElement).getByText("Reviews pull requests.")).toBeTruthy();
    expect(within(reviewer as HTMLElement).queryByText(r.agentNeeds)).toBeNull();
    // the org has no tool data: the agent template claims nothing about its tools
    expect(screen.queryByText(c.agentToolsInherit)).toBeNull();
    // the extension: what it provides and, since it needs config, the note
    expect(screen.getByText("tools@1")).toBeTruthy();
    expect(screen.getByText(r.configAfterEnable)).toBeTruthy();
    // the next step names the extension page (the plugin page has no extension tab)
    expect(en.catalog.admin.review.configAfterEnable).toContain("extension page");
    expect(zh.catalog.admin.review.configAfterEnable).toContain("扩展页");
    // the dependencies are installed with it
    expect(screen.getByText(c.dependenciesWith)).toBeTruthy();
    expect(screen.getByText("crm-core")).toBeTruthy();
    expect(screen.getByText("^1.0.0")).toBeTruthy();
    expect(template("WizardPage")).not.toBeNull();
    // one step only (no step bar), nothing to fill in or pick
    expect(document.querySelector("[data-part='step-count']")).toBeNull();
    expect(document.querySelector("ol.cb-steps")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    // every template is a row with the state it has once enabled, default-off one included
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(5);
    const stateOf = (i: number) => rows[i]?.textContent ?? "";
    expect(stateOf(0)).toContain(t.state.needs_credential);
    expect(stateOf(1)).toContain(t.state.needs_client);
    expect(stateOf(2)).toContain(t.state.kept);
    expect(stateOf(3)).toContain(t.state.off);
    expect(stateOf(4)).toContain(t.state.ready);
    expect(rows[0]?.querySelector("img")?.getAttribute("src")).toBe(GH_ICON);
    // connectors that need setup are configured on the connectors page afterwards
    expect(screen.getByText(t.needsConfigNote)).toBeTruthy();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    await userEvent.setup().click(screen.getByRole("button", { name: t.submit }));
    // an extension without a canonical plugin goes on to its own page on the Plugins surface
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/plugins/extensions/github"));
    const put = bodyOf(calls.find((c) => c.method === "PUT") as Parameters<typeof bodyOf>[0]);
    expect(put).toEqual({ enabled: true });
  });

  it("the review speaks Chinese: 启用, the zh names and the needs", async () => {
    params.current = { itemId: ID };
    const t = zh.catalog.org.install;
    stubReview(
      [
        reviewTpl("gh", {
          auth: { type: "bearer", ownership: "org" },
          description: "GitHub tools.",
          descriptionZh: "GitHub 工具。",
        }),
      ],
      {
        item: orgItem({
          name: "github",
          description: "GitHub tools.",
          descriptionZh: "GitHub 助手",
        }),
      },
    );
    await renderInstall({ locale: "zh" });
    const list = await screen.findByRole("list", { name: zh.catalog.components.templates });
    expect(screen.getByText("GitHub 助手")).toBeTruthy();
    expect(within(list).getByText("gh-zh")).toBeTruthy();
    // the description opens under the row's endpoint line
    await userEvent.setup().click(within(list).getByText("mcp.example.com"));
    expect(await within(list).findByText("GitHub 工具。")).toBeTruthy();
    expect(within(list).getByText(t.state.needs_credential)).toBeTruthy();
    expect(screen.getByRole("button", { name: "启用" })).toBeTruthy();
    expect(t.submit).toBe("启用");
  });

  it("the enable review shows agent connector needs with localized own-template names", async () => {
    params.current = { itemId: ID };
    stubReview([reviewTpl("gh"), reviewTpl("drive")], {
      agents: ["agents/reviewer.md"],
      agentConnectorNeeds: {
        "agents/reviewer.md": [
          { template: "gh" },
          { template: "github:drive" },
          { template: "other:gh" },
          { label: "Reporting", host: "example.com:8443" },
          { label: "Internal reports" },
        ],
      },
    });
    await renderInstall({ locale: "zh" });
    const c = zh.catalog.components;
    const agents = await screen.findByRole("region", { name: c.agentTemplates });
    const reviewer = within(within(agents).getByRole("group", { name: "reviewer" }));
    const r = zh.catalog.admin.review;
    expect(reviewer.getByText(r.agentNeeds)).toBeTruthy();
    expect(reviewer.getByText("gh-zh")).toBeTruthy();
    expect(reviewer.getByText("drive-zh")).toBeTruthy();
    expect(reviewer.getByText("other:gh")).toBeTruthy();
    expect(
      reviewer.getByText(
        fill(r.agentNeedsDescribed, { label: "Reporting", host: "example.com:8443" }),
      ),
    ).toBeTruthy();
    expect(reviewer.getByText("Internal reports")).toBeTruthy();
  });

  it("a dependency failure names it and says it was rolled back", async () => {
    params.current = { itemId: ID };
    const t = en.catalog.org.install;
    stubReview([], { dependencies: [{ name: "crm-core", range: "^1.0.0" }] }, () =>
      json(502, {
        error: {
          code: "plugin.install_failed",
          message: "x",
          details: [{ step: "skills", code: "internal", dependency: "crm-core", rolledBack: true }],
        },
      }),
    );
    await renderInstall();
    await userEvent.setup().click(await screen.findByRole("button", { name: t.submit }));
    expect(
      await screen.findByText(
        `${fill(t.failed, { step: t.step.skills, code: "internal" })} ${fill(t.failedIn, { dependency: "crm-core" })}`,
      ),
    ).toBeTruthy();
  });
  it("a 409 catalog.dependency_unresolved names the dependency and its range", async () => {
    params.current = { itemId: ID };
    const t = en.catalog.org.install;
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, {
          item: orgItem({ name: "crm" }),
          hasIcon: false,
          extension: null,
          templates: [],
          dependencies: [{ name: "crm-core", range: "^1.0.0" }],
          skills: ["skills/notes"],
          agents: [],
        }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () =>
        json(409, {
          error: {
            code: "catalog.dependency_unresolved",
            message: "x",
            details: [{ dependency: "crm-core", range: "^1.0.0" }],
          },
        }),
    });
    await renderInstall();
    expect(screen.getByText(en.catalog.components.dependenciesWith)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: t.submit }));
    expect(await screen.findByText(`${en.errors.catalog.dependency_unresolved}`)).toBeTruthy();
    expect(
      screen.getByText(
        `${fill(en.catalog.components.errorDependency, { dependency: "crm-core ^1.0.0" })}`,
      ),
    ).toBeTruthy();
  });

  it("an extension has no wizard step: nothing but the connectors is sent; success goes to the installed plugins", async () => {
    params.current = { itemId: ID };
    const t = en.catalog.org.install;
    const calls = stubApi({
      [`GET ${ORG}/readiness`]: () =>
        json(200, {
          modelProvider: "ready",
          orgFixableProviders: [],
          unusableProviders: [],
          agents: 1,
        }),
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, {
          item: orgItem({ name: "crm" }),
          hasIcon: false,
          extension: "crm",
          templates: [],
          dependencies: [],
          skills: [],
          agents: [],
        }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "crm",
              displayName: { zh: "客户系统", en: "CRM Suite" },
              version: "1.0.0",
              enabled: false,
              configurable: false,
              permissions: [],
              provides: [],
            },
          ],
        }),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () =>
        json(200, { item: orgItem({ name: "crm", state: "on" }) }),
    });
    const { client } = await renderInstall();
    // the list is cached (as after a visit to /plugins)
    client.setQueryData(["org", "o1", "catalog"], { items: [] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: t.submit }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/plugins/${ID}`));
    // the install invalidates pluginChangeKeys: the cached catalog is marked stale, the shown
    // item, the org's extensions and its readiness are read again
    expect(client.getQueryState(["org", "o1", "catalog"])?.isInvalidated).toBe(true);
    await waitFor(() =>
      expect(new Set(calls.filter((c) => c.method === "GET").map((c) => c.url))).toEqual(
        new Set([
          `${ORG}/catalog/${ID}`,
          `${ORG}/components?itemId=${ID}`,
          `${ORG}/extensions`,
          `${ORG}/readiness`,
        ]),
      ),
    );
    expect(switchInputs(calls)).toBeUndefined();
  });

  it("an installed extension that still needs config sends the person on to its extension page", async () => {
    params.current = { itemId: ID };
    const t = en.catalog.org.install;
    stubApi({
      [`GET ${ORG}/readiness`]: () =>
        json(200, { modelProvider: "ready", orgFixableProviders: [], agents: 1 }),
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, {
          item: orgItem({ name: "crm" }),
          hasIcon: false,
          extension: "crm",
          templates: [],
          dependencies: [],
          skills: [],
          agents: [],
        }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "crm",
              version: "1.0.0",
              enabled: false,
              configurable: true,
              permissions: [],
              provides: [],
              overrideState: "following",
              needsConfig: true,
              catalogItem: { itemId: ID, scope: "optional" },
              canonicalItemId: ID,
              switchable: true,
              pluginUsable: true,
            },
          ],
        }),
      [`PUT ${ORG}/catalog/${ID}/switch`]: () =>
        json(200, { item: orgItem({ name: "crm", state: "on" }) }),
    });
    await renderInstall();
    await userEvent.setup().click(await screen.findByRole("button", { name: t.submit }));
    // its extension's page, where the org configuration is
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/plugins/extensions/crm"));
  });
});

const INSTALL = {
  id: "i1",
  itemId: ID,
  name: "crm",
  version: "1.0.0",
  status: "on",
  installedBy: "a1",
  installedAt: "2026-10-22T00:00:00.000Z",
  error: null,
  components: [
    { kind: "extension", ref: "todo", created: false, skillVersion: null, dropped: false },
    { kind: "connector", ref: "c1", created: true, skillVersion: null, dropped: false },
    { kind: "skill", ref: "s1", created: true, skillVersion: null, dropped: false },
    { kind: "plugin", ref: "i2", created: true, skillVersion: null, dropped: false },
  ],
  upgradeAvailable: null,
  deploymentPending: false,
};
/** A dependency install `INSTALL` brought in (its `plugin` component). */
const DEP_INSTALL = {
  ...INSTALL,
  id: "i2",
  itemId: "22222222-2222-4222-8222-222222222222",
  name: "crm-core",
  components: [],
};

describe("/plugins/[itemId]: this org's installs (org admins)", () => {
  it.each(LOCALES)(
    "components with dependency installs by plugin name; cleaning up a failed install reports what was removed and kept, with reasons (%s)",
    async (locale) => {
      const a = msgs[locale].catalog.plugins;
      let gone = false;
      const calls = stubApi({
        [`GET ${ORG}/readiness`]: () =>
          json(200, {
            modelProvider: "ready",
            orgFixableProviders: [],
            unusableProviders: [],
            agents: 1,
          }),
        [`GET ${ORG}/plugin-installs`]: () =>
          json(200, {
            installs: gone ? [] : [{ ...INSTALL, status: "install_failed" }, DEP_INSTALL],
          }),
        [`DELETE ${ORG}/plugin-installs/i1`]: () => {
          gone = true;
          return json(200, {
            removed: [
              { kind: "connector", ref: "c1" },
              { kind: "plugin", ref: "i2" },
            ],
            kept: [
              { kind: "extension", ref: "todo", reason: "pre_existing" },
              { kind: "skill", ref: "s1", reason: "used_by_agents" },
            ],
          });
        },
      });
      await renderInstalls({ locale });
      expect(template("DetailPage")).not.toBeNull();
      const components = await screen.findByRole("list", { name: a.components });
      const dep = within(components).getByText("crm-core").closest("li") as HTMLElement;
      expect(within(dep).getByText(a.componentKind.plugin)).toBeTruthy();
      expect(within(dep).getByText(a.created)).toBeTruthy();
      // only this plugin's install: the dependency's install is on its own page
      expect(screen.queryByText(fill(a.dependencyOf, { names: "crm" }))).toBeNull();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: a.cleanup }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: a.confirm.confirm }));
      const report = await screen.findByRole("region", {
        name: fill(a.report.title, { name: "crm" }),
      });
      const row = (list: string, name: string) =>
        within(within(report).getByRole("list", { name: list }))
          .getByText(name)
          .closest("li") as HTMLElement;
      expect(within(row(a.report.removed, "c1")).getByText(a.componentKind.connector)).toBeTruthy();
      expect(
        within(row(a.report.removed, "crm-core")).getByText(a.componentKind.plugin),
      ).toBeTruthy();
      expect(
        within(row(a.report.kept, "todo")).getByText(a.report.reason.pre_existing),
      ).toBeTruthy();
      expect(
        within(row(a.report.kept, "s1")).getByText(a.report.reason.used_by_agents),
      ).toBeTruthy();
      expect(report.textContent).not.toMatch(/[·−] /);
      // the clean-up invalidates what a plugin change touches: the installs, the item and the
      // org's readiness (an extension it brought may have been a model provider) are read again
      await waitFor(() =>
        expect(new Set(calls.map((c) => `${c.method} ${c.url}`))).toEqual(
          new Set([
            `DELETE ${ORG}/plugin-installs/i1`,
            `GET ${ORG}/plugin-installs`,
            `GET ${ORG}/catalog/${ID}`,
            `GET ${ORG}/readiness`,
            // the plugin's components in the org
            `GET ${ORG}/components?itemId=${ID}`,
            // the contents' extension and the org's connectors from the plugin
            `GET ${ORG}/extensions`,
            `GET ${ORG}/connectors`,
          ]),
        ),
      );
      expect(calls[0]?.method).toBe("DELETE");
    },
  );

  it("a dependency install says which plugins installed it; a healthy install has no clean-up", async () => {
    const a = en.catalog.plugins;
    stubApi({
      [`GET ${ORG}/plugin-installs`]: () =>
        json(200, {
          installs: [
            { ...INSTALL, itemId: "other" },
            { ...DEP_INSTALL, itemId: ID },
          ],
        }),
    });
    await renderInstalls();
    expect(await screen.findByText(fill(a.dependencyOf, { names: "crm" }))).toBeTruthy();
    expect(screen.queryByRole("button", { name: a.cleanup })).toBeNull();
  });
});

const SOURCES = {
  offline: true,
  items: [
    {
      id: "official",
      name: "Capybara official marketplace",
      url: "https://catalog.capybarahq.com/v1/index.json",
      mirrors: [],
      builtin: true,
      enabled: false,
      disabledByConfig: true,
      hasToken: false,
      lastRefreshedAt: null,
      lastStatus: "never",
      lastError: null,
      entryCount: 0,
    },
    {
      id: "s2",
      name: "Acme",
      url: "https://catalog.acme.com/index.json",
      mirrors: [],
      builtin: false,
      enabled: true,
      disabledByConfig: false,
      hasToken: true,
      lastRefreshedAt: "2026-10-22T00:00:00.000Z",
      lastStatus: "error",
      lastError: "HTTP 500",
      entryCount: 3,
    },
  ],
};

describe("/admin/marketplace/sources: cards with a dialog", () => {
  const ACME_BASE = SOURCES.items[1] as (typeof SOURCES.items)[number];
  const OFFICIAL_BASE = SOURCES.items[0] as (typeof SOURCES.items)[number];
  const MANAGED = {
    ...ACME_BASE,
    id: "m1",
    name: "Managed",
    url: "https://git.acme.com/market.git",
    form: "git",
    ref: "main",
    lastCommit: null,
    managed: "config",
    username: "oauth2",
    hasToken: true,
    lastStatus: "ok",
    lastError: null,
  };
  const GIT = {
    ...ACME_BASE,
    id: "g1",
    name: "Acme git",
    url: "https://git.acme.com/acme/marketplace.git",
    form: "git",
    ref: "release",
    lastCommit: "0123456789abcdef0123456789abcdef01234567",
    username: null,
    hasToken: false,
    lastStatus: "ok",
    lastError: null,
    entryCount: 2,
  };
  const ACME = {
    ...ACME_BASE,
    form: "http",
    ref: null,
    lastCommit: null,
    username: null,
    managed: null,
  };
  const OFFICIAL = {
    ...OFFICIAL_BASE,
    form: "git",
    ref: null,
    lastCommit: null,
    username: null,
    managed: null,
    enabled: true,
    disabledByConfig: false,
  };
  const card = (name: string | RegExp) =>
    within(screen.getByRole("list", { name: en.catalog.admin.marketplaces.title }))
      .getByText(name)
      .closest("li") as HTMLElement;
  const open = (name: string | RegExp) =>
    userEvent.setup().click(within(card(name)).getByRole("button", { name: RAW_MORE.en }));
  const list = (items: unknown[], offline = false) => ({
    "GET /api/v1/admin/marketplaces": () => json(200, { offline, items }),
  });
  const s = en.catalog.admin.marketplaces;

  it.each(LOCALES)(
    "each source is a card with its kind, address, state and refresh (%s)",
    async (locale) => {
      const m = msgs[locale].catalog.admin.marketplaces;
      const calls = stubApi({
        ...list([OFFICIAL, { ...ACME, lastStatus: "ok", lastError: null }]),
        "POST /api/v1/admin/marketplaces/s2/refresh": () => json(200, ACME),
      });
      await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes(), { locale });
      expect(template("ListPage")).not.toBeNull();
      const acme = within(screen.getByRole("list", { name: m.title }))
        .getByText("Acme")
        .closest("li") as HTMLElement;
      expect(within(acme).getByText(/catalog\.acme\.com\/index\.json/)).toBeTruthy();
      expect(within(acme).getByText(m.formHttp, { exact: false })).toBeTruthy();
      // A short state at the head; the count and the refresh time lead the description
      expect(acme.querySelector('[data-part="object-card-state"]')?.textContent).toBe(
        m.statusValue.ok,
      );
      const summaryPrefix = fill(m.statusValue.summary, { n: 3, at: "@@" }).split(
        "@@",
      )[0] as string;
      expect(
        acme
          .querySelector('[data-part="object-card-description"]')
          ?.textContent?.startsWith(summaryPrefix),
      ).toBe(true);
      await userEvent.setup().click(within(acme).getByRole("button", { name: m.refresh }));
      await waitFor(() => expect(calls.some((c) => c.url.endsWith("/s2/refresh"))).toBe(true));
    },
  );

  it("a failing source says the error once, under its name; 详情 shows the raw text", async () => {
    stubApi(list([OFFICIAL, ACME]));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const acme = card("Acme");
    // The state is the short label; the sentence is the description, said once
    expect(acme.querySelector('[data-part="object-card-state"]')?.textContent).toBe(
      s.statusValue.failed,
    );
    expect(within(acme).getAllByText(s.statusValue.errors.http_status)).toHaveLength(1);
    expect(acme.querySelector('[data-part="object-card-description"]')?.textContent).toBe(
      s.statusValue.errors.http_status,
    );
    expect(within(acme).queryByText("HTTP 500")).toBeNull();
    await open("Acme");
    await userEvent.setup().click(screen.getByRole("menuitem", { name: s.details }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Raw error" }));
    expect(within(dialog).getByText("HTTP 500")).toBeTruthy();
  });

  it("the official card is read-only: enable and disable only, no edit or delete; offline says so", async () => {
    stubApi(list([OFFICIAL], false));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    expect(within(card(s.official)).getByText(s.officialNote)).toBeTruthy();
    // The switch is on the card; there is no menu (no edit, no delete)
    const official = card(s.official);
    const sw = within(official).getByRole("switch", {
      name: fill(s.enabledLabel, { name: s.official }),
    });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(within(official).queryByRole("button", { name: RAW_MORE.en })).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    // The deployment config turns it off: the offline note, no refresh, a read-only switch
    stubApi(list([{ ...OFFICIAL, enabled: false, disabledByConfig: true }], true));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const offlineCard = card(s.official);
    expect(within(offlineCard).getByText(s.offline)).toBeTruthy();
    expect(within(offlineCard).queryByRole("button", { name: s.refresh })).toBeNull();
    expect(within(offlineCard).queryByRole("button", { name: RAW_MORE.en })).toBeNull();
    const off = within(offlineCard).getByRole("switch") as HTMLButtonElement;
    expect(off.disabled).toBe(true);
    expect(off.getAttribute("aria-checked")).toBe("false");
  });

  it("a config-managed source has only its switch and refresh, and says it is managed", async () => {
    stubApi(list([MANAGED]));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    expect(within(card("Managed")).getByText(s.managed, { exact: false })).toBeTruthy();
    const managed = card("Managed");
    const sw = within(managed).getByRole("switch") as HTMLButtonElement;
    expect(sw.disabled).toBe(false);
    expect(within(managed).queryByRole("button", { name: RAW_MORE.en })).toBeNull();
  });

  it("the card's switch sends enabled", async () => {
    const calls = stubApi({
      ...list([OFFICIAL, ACME]),
      "PATCH /api/v1/admin/marketplaces/s2": () => json(200, { ...ACME, enabled: false }),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    await userEvent
      .setup()
      .click(
        within(card("Acme")).getByRole("switch", { name: fill(s.enabledLabel, { name: "Acme" }) }),
      );
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ enabled: false });
  });

  it("a failing refresh and a failing toggle show an error toast", async () => {
    stubApi({
      ...list([OFFICIAL, ACME]),
      "POST /api/v1/admin/marketplaces/s2/refresh": () =>
        json(502, { error: { code: "internal", message: "refresh boom" } }),
      "PATCH /api/v1/admin/marketplaces/s2": () =>
        json(500, { error: { code: "internal", message: "toggle boom" } }),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(within(card("Acme")).getByRole("button", { name: s.refresh }));
    const [first] = await screen.findAllByRole("alert");
    // both failures read the same (an internal error) and an equal toast folds into the one
    // there, so the first is closed before the toggle fails
    await user.click(within(first as HTMLElement).getByRole("button"));
    await waitFor(() => expect(screen.queryAllByRole("alert")).toHaveLength(0));
    await user.click(
      within(card("Acme")).getByRole("switch", { name: fill(s.enabledLabel, { name: "Acme" }) }),
    );
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(1));
  });

  it("a git source shows its ref and last commit; skipped entries are counted and listed", async () => {
    stubApi(
      list([
        {
          ...GIT,
          skipped: [
            { name: "npm-thing", reason: "claude_npm_unpinned" },
            { name: "Bad Name", reason: "invalid_name" },
          ],
        },
      ]),
    );
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const c = card("Acme git");
    expect(within(c).getByText(new RegExp(fill(s.gitInfo, { ref: "release" })))).toBeTruthy();
    expect(within(c).getByText(new RegExp(fill(s.lastCommit, { commit: "0123456" })))).toBeTruthy();
    expect(within(c).getByText(/2 entries were skipped by the last refresh/)).toBeTruthy();
    // the Details dialog lists every skipped entry with its reason
    await open("Acme git");
    await userEvent.setup().click(screen.getByRole("menuitem", { name: s.details }));
    const dialog = await screen.findByRole("dialog");
    for (const [name, reason] of [
      ["npm-thing", s.skipped.reasons.claude_npm_unpinned],
      ["Bad Name", s.skipped.reasons.invalid_name],
    ] as const) {
      expect(within(dialog).getByText(fill(s.skipped.line, { name, reason }))).toBeTruthy();
    }
  });

  it("a long skipped list is listed in full in 详情", async () => {
    const many = Array.from({ length: 25 }, () => ({ name: "dup", reason: "invalid_entry" }));
    stubApi(list([{ ...GIT, skipped: many }]));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    await open("Acme git");
    await userEvent.setup().click(screen.getByRole("menuitem", { name: s.details }));
    const dialog = await screen.findByRole("dialog");
    const line = fill(s.skipped.line, { name: "dup", reason: s.skipped.reasons.invalid_entry });
    expect(within(dialog).getAllByText(line)).toHaveLength(25);
  });

  it("编辑 opens the dialog prefilled; saving with an empty token keeps it", async () => {
    const calls = stubApi({
      ...list([OFFICIAL, ACME]),
      "PATCH /api/v1/admin/marketplaces/s2": () => json(200, { ...ACME, name: "Acme 2" }),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    await open("Acme");
    const user = userEvent.setup();
    await user.click(screen.getByRole("menuitem", { name: s.edit }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByRole("textbox", { name: s.name }) as HTMLInputElement).value).toBe(
      "Acme",
    );
    expect((within(dialog).getByRole("textbox", { name: s.url }) as HTMLInputElement).value).toBe(
      ACME.url,
    );
    // Nothing changed: no save
    expect(
      (within(dialog).getByRole("button", { name: s.save }) as HTMLButtonElement).disabled,
    ).toBe(true);
    const name = within(dialog).getByRole("textbox", { name: s.name });
    await user.clear(name);
    await user.type(name, "Acme 2");
    await user.click(within(dialog).getByRole("button", { name: s.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ name: "Acme 2" });
  });

  it("a typed token is sent; 清除令牌 sends null", async () => {
    const calls = stubApi({
      ...list([ACME]),
      "PATCH /api/v1/admin/marketplaces/s2": () => json(200, ACME),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    await open("Acme");
    const user = userEvent.setup();
    await user.click(screen.getByRole("menuitem", { name: s.edit }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: s.clearToken }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ token: null });
    // clearing the token saves in place: the dialog stays open
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("删除 asks to type the name, then deletes", async () => {
    const calls = stubApi({
      ...list([ACME]),
      "DELETE /api/v1/admin/marketplaces/s2": () => new Response(null, { status: 204 }),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    await open("Acme");
    const user = userEvent.setup();
    await user.click(screen.getByRole("menuitem", { name: s.remove }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "Acme");
    await user.click(within(dialog).getByRole("button", { name: s.removeConfirm.confirm }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
  });

  it("添加市场源 opens an empty dialog; a git repository sends form and ref; the username follows the host", async () => {
    const calls = stubApi({
      ...list([OFFICIAL]),
      "POST /api/v1/admin/marketplaces": () => json(201, { ...GIT, id: "g2" }),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.catalog.admin.actions.addSource }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByRole("textbox", { name: s.name }) as HTMLInputElement).value).toBe(
      "",
    );
    // An http marketplace has no username or ref field
    expect(within(dialog).queryByRole("textbox", { name: startsWith(s.username) })).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: s.formGit }));
    const url = within(dialog).getByRole("textbox", { name: startsWith(s.url) });
    const username = within(dialog).getByRole("textbox", {
      name: startsWith(s.username),
    }) as HTMLInputElement;
    await user.type(url, "https://bitbucket.org/acme/m.git");
    expect(username.value).toBe("x-token-auth");
    await user.clear(url);
    await user.type(url, "acme/plugins");
    expect(username.value).toBe("");
    await user.type(within(dialog).getByRole("textbox", { name: s.name }), "Team");
    await user.type(within(dialog).getByRole("textbox", { name: startsWith(s.ref) }), "main");
    await user.click(within(dialog).getByRole("button", { name: s.addConfirm }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      name: "Team",
      url: "acme/plugins",
      form: "git",
      ref: "main",
    });
  });

  it("Enter in the add dialog saves, like the primary button", async () => {
    const calls = stubApi({
      ...list([OFFICIAL]),
      "POST /api/v1/admin/marketplaces": () => json(201, { ...ACME, id: "h3" }),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.catalog.admin.actions.addSource }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox", { name: s.name }), "Team");
    await user.type(
      within(dialog).getByRole("textbox", { name: startsWith(s.url) }),
      "https://m.example.com/index.json{Enter}",
    );
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
  });

  it("详情 holds the official source's mirrors and a managed source's token note", async () => {
    stubApi(list([{ ...OFFICIAL, mirrors: ["https://mirror.example.com/m.json"] }, MANAGED]));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const user = userEvent.setup();
    // A menu of one item is that button on the card
    await user.click(within(card(s.official)).getByRole("button", { name: s.details }));
    expect(await screen.findByText(`${s.mirrors}: https://mirror.example.com/m.json`)).toBeTruthy();
    await user.keyboard("{Escape}");
    await user.click(within(card("Managed")).getByRole("button", { name: s.details }));
    expect(await screen.findByText(s.managedTokenSet)).toBeTruthy();
  });

  it("an http marketplace sends no form or ref; a typed username is never overwritten", async () => {
    const calls = stubApi({
      ...list([OFFICIAL]),
      "POST /api/v1/admin/marketplaces": () => json(201, { ...ACME, id: "h2" }),
    });
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.catalog.admin.actions.addSource }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox", { name: s.name }), "Http");
    await user.type(
      within(dialog).getByRole("textbox", { name: startsWith(s.url) }),
      "https://x.com/m.json",
    );
    await user.click(within(dialog).getByRole("button", { name: s.addConfirm }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      name: "Http",
      url: "https://x.com/m.json",
    });
  });

  it("a typed git username is never overwritten by a suggestion", async () => {
    stubApi(list([OFFICIAL]));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.catalog.admin.actions.addSource }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: s.formGit }));
    await user.type(within(dialog).getByRole("textbox", { name: startsWith(s.username) }), "mine");
    await user.type(
      within(dialog).getByRole("textbox", { name: startsWith(s.url) }),
      "https://bitbucket.org/acme/m.git",
    );
    expect(
      (within(dialog).getByRole("textbox", { name: startsWith(s.username) }) as HTMLInputElement)
        .value,
    ).toBe("mine");
  });

  it("the search filters the sources by name or address", async () => {
    stubApi(list([OFFICIAL, ACME]));
    await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes());
    const user = userEvent.setup();
    await user.type(screen.getByRole("searchbox", { name: s.search }), "acme.com");
    expect(screen.queryByText(s.official)).toBeNull();
    expect(screen.getByText("Acme")).toBeTruthy();
    await user.clear(screen.getByRole("searchbox", { name: s.search }));
    await user.type(screen.getByRole("searchbox", { name: s.search }), "nothing-here");
    expect(screen.getByText(s.noMatch)).toBeTruthy();
    const clear = screen.getByRole("button", { name: s.clearSearch });
    clear.focus();
    const matches = clear.matches.bind(clear);
    vi.spyOn(clear, "matches").mockImplementation((s) => s === ":focus-visible" || matches(s));
    await userEvent.setup().keyboard("{Enter}");
    const search = screen.getByRole("searchbox");
    expect(document.activeElement).toBe(search);
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Acme")).toBeTruthy();
  });
});

describe("marketplaces: the two tabs share one head", () => {
  const ENTRY = {
    sourceId: "s2",
    sourceName: "Acme",
    name: "cat-a",
    version: "1.0.0",
    summary: { en: "Cat A" },
    minKernel: null,
    homepage: null,
    permissions: null,
    source: { npm: { package: "@acme/cat-a", version: "1.0.0", integrity: "sha512-x" } },
    compatible: true,
    importable: true,
    adopted: null,
    newerAvailable: false,
    contentChanged: false,
  };
  const head = () => document.querySelector('[data-part="page-header"]') as HTMLElement;

  it.each(LOCALES)(
    "the two Marketplace tabs share a heading and keep search with the filters (%s)",
    async (locale) => {
      const m = msgs[locale].catalog.admin;
      const market = msgs[locale].platformCapability.market;
      const title = msgs[locale].capabilityEntry.marketplace;
      stubApi({
        "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
        "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [ENTRY] }),
      });
      await renderRouteWithCache("/admin/marketplace/sources", lastStubRoutes(), { locale });
      const sourcesHead = head();
      expect(within(sourcesHead).getByRole("heading", { name: title })).toBeTruthy();
      // On medium and expanded layouts the search sits in the filter row.
      expect(within(sourcesHead).queryByRole("searchbox")).toBeNull();
      const row = document.querySelector('[data-part="list-filters"]') as HTMLElement;
      expect(within(row).getByRole("searchbox", { name: m.marketplaces.search })).toBeTruthy();
      cleanup();

      resetNavigation("/admin/marketplace");
      await renderRouteWithCache(entriesPath(), lastStubRoutes(), { locale });
      const entriesHead = head();
      expect(within(entriesHead).getByRole("heading", { name: title })).toBeTruthy();
      const tabs = within(
        entriesHead.querySelector('[data-part="page-header-tabs"]') as HTMLElement,
      )
        .getAllByRole("link")
        .map((a) => a.textContent);
      expect(tabs).toEqual([market.browse, market.sources]);
      // with tabs too the search leads the filter row; the tabs stay alone (#54 option A)
      expect(within(entriesHead).queryByRole("searchbox")).toBeNull();
      const field = screen.getByRole("searchbox", { name: m.entries.search });
      expect(field.closest('[data-part="list-search"]')).not.toBeNull();
    },
  );

  it.each(LOCALES)("the empty entries list points to 添加市场源 (%s)", (locale) => {
    const m = msgs[locale].catalog.admin;
    expect(m.entries.empty).toContain(
      locale === "zh" ? `「${m.actions.sources}」` : m.actions.sources,
    );
  });
});

describe("marketplaceErrorKind", () => {
  it("maps the kernel's refresh errors to a kind; anything else is unknown", () => {
    const git = "https://github.com/capybara-hq/plugins.git: cannot list the refs of x";
    expect(
      marketplaceErrorKind(
        `${git}: Access to github.com is refused: it resolves to a private or reserved address (add the hostname to net.allowPrivateHosts to allow an internal host).`,
      ),
    ).toBe("private_address");
    expect(marketplaceErrorKind("https://x.com/m.json: Cannot resolve x.com.")).toBe("dns");
    expect(marketplaceErrorKind(`${git}: timed out after 30 s`)).toBe("timeout");
    expect(marketplaceErrorKind("https://x/m.json: the marketplace responded with HTTP 404")).toBe(
      "http_status",
    );
    expect(
      marketplaceErrorKind("https://x/m.json: the marketplace manifest is not valid JSON"),
    ).toBe("invalid");
    expect(marketplaceErrorKind("refresh aborted")).toBe("unknown");
  });

  it.each(LOCALES)("every kind has a sentence ending with a full stop (%s)", (locale) => {
    const errors = msgs[locale].catalog.admin.marketplaces.statusValue.errors;
    for (const k of MARKETPLACE_ERROR_KINDS) {
      expect(errors[k]).toMatch(locale === "zh" ? /。$/ : /\.$/);
    }
  });
});

describe("/admin/plugins and marketplace entries", () => {
  const item = (over: Record<string, unknown>) => ({
    id: ID,
    name: "cat-a",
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
    installs: 2,
    source: "marketplace",
    marketplaceId: "official",
    latestMarketplaceVersion: "2.0.0",
    newerInMarketplace: true,
    contentChanged: false,
    componentCounts: { extension: 0, skills: 1, connectorTemplates: 0, agentTemplates: 0 },
    sourceFormat: "capybara",
    updatedAt: "2026-10-22T00:00:00.000Z",
    ...over,
  });
  const entry = (over: Record<string, unknown> = {}) => ({
    sourceId: "official",
    sourceName: "Official",
    name: "cat-a",
    version: "2.0.0",
    summary: { en: "Cat A" },
    minKernel: null,
    homepage: null,
    permissions: { keys: ["tools"], sensitive: ["tools"] },
    source: {
      npm: {
        package: "@acme/plugin-cat-a",
        version: "2.0.0",
        integrity: `sha512-${"a".repeat(86)}==`,
      },
    },
    compatible: true,
    importable: true,
    adopted: { itemId: ID, versions: ["1.0.0"] },
    newerAvailable: true,
    contentChanged: false,
    ...over,
  });
  const version = (v: string, manifest: Record<string, unknown> = {}) => ({
    version: v,
    source: "file",
    sourceRef: "upload",
    integrity: null,
    contentDigest: null,
    sourceDetail: null,
    manifest: {
      name: "crm",
      version: v,
      publisher: "Acme",
      description: "CRM plugin",
      ...manifest,
    },
    size: 1024,
    extensionSha256: null,
    importedAt: "2026-10-22T00:00:00.000Z",
  });

  it("lets the plugin owner badge wrap long organization names", async () => {
    const name = "ResearchAndDevelopmentInternationalWorkspace";
    params.current = { itemId: ID };
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, {
          item: item({ owner: { kind: "org", orgId: "o1", name }, deletedAt: null }),
          versions: [version("1.0.0")],
          hasIcon: false,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes(), { locale: "en" });
    const badge = await screen.findByText(new RegExp(name), { selector: ".cb-badge" });
    expect(badge.getAttribute("data-wrap")).toBe("true");
  });

  it.each(LOCALES)(
    "the item detail shows the description in the UI language (%s)",
    async (locale) => {
      const want = locale === "zh" ? "客户管理插件" : "CRM plugin";
      const zhItem = item({
        name: "crm",
        description: "CRM plugin",
        descriptionZh: "客户管理插件",
      });
      params.current = { itemId: ID };
      stubApi({
        [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
          json(200, {
            item: { ...zhItem, packageName: null, deletedAt: null },
            versions: [version("1.0.0")],
            hasIcon: false,
          }),
        "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
        "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
      });
      await renderRouteWithCache(adminItemPath(), lastStubRoutes(), { locale });
      expect(await screen.findByText(want)).toBeTruthy();
    },
  );

  it("list: source and “update available”; the search narrows by name", async () => {
    const t = en.catalog;
    stubApi({
      "GET /api/v1/admin/catalog/items": () =>
        json(200, {
          items: [
            item({}),
            item({
              id: "m",
              name: "manual-skill",
              marketplaceId: null,
              latestMarketplaceVersion: null,
              newerInMarketplace: false,
            }),
            // installed by the bootstrap step: its own source, never "manual" (core#1226)
            item({
              id: "b",
              name: "preinstalled-store",
              source: "bootstrap",
              marketplaceId: null,
              latestMarketplaceVersion: null,
              newerInMarketplace: false,
            }),
          ],
          nextOffset: null,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
    });
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const list = await screen.findByRole("table", { name: t.admin.title });
    const row = (name: string) =>
      within(list).getByText(name, { exact: true }).closest("tr") as HTMLElement;
    expect(within(row("cat-a")).getByText(new RegExp(t.source.official))).toBeTruthy();
    // a newer compatible version in its marketplace is the row's state
    const update = fill(t.admin.state.update, { version: "v2.0.0" });
    expect(within(row("cat-a")).getByText(update)).toBeTruthy();
    expect(within(row("manual-skill")).getByText(new RegExp(t.source.manual))).toBeTruthy();
    expect(within(row("manual-skill")).queryByText(update)).toBeNull();
    expect(within(row("manual-skill")).getByText(t.admin.state.running)).toBeTruthy();
    expect(
      within(row("preinstalled-store")).getByText(new RegExp(t.source.preinstalled)),
    ).toBeTruthy();
    expect(within(row("preinstalled-store")).queryByText(new RegExp(t.source.manual))).toBeNull();
    // The search narrows by name
    await userEvent.setup().type(screen.getByRole("searchbox", { name: t.admin.search }), "manual");
    expect(within(list).queryByText(/cat-a/)).toBeNull();
  });

  it("entries: incompatible marked; a git entry on a host outside allowedHosts names the host and cannot be imported; truncation hint", async () => {
    const c = en.catalog.admin.entries;
    stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, {
          items: [
            entry(),
            entry({ name: "old-a", version: "3.0.0", compatible: false, adopted: null }),
            entry({
              name: "git-a",
              version: "1.0.0",
              source: { git: { url: "https://github.com/acme/git-a.git" } },
              importable: false,
              reason: "host_not_allowed",
              adopted: null,
              newerAvailable: false,
            }),
          ],
          truncated: true,
        }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    expect(await screen.findByText(c.truncated)).toBeTruthy();
    // The standalone marketplace opens its Browse tab
    expect(
      screen
        .getByRole("link", { name: new RegExp(`^${en.platformCapability.market.browse}`) })
        .getAttribute("aria-current"),
    ).toBeTruthy();
    // object rows, not a table; no filter rail (the one radiogroup is the source scope)
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getAllByRole("radiogroup").map((g) => g.getAttribute("aria-label"))).toEqual([
      en.catalog.admin.filters.source,
    ]);
    const list = screen.getByRole("list", { name: c.title });
    const row = (name: string) => within(list).getByText(name).closest("li") as HTMLElement;
    expect(
      within(row("old-a")).getByText(
        new RegExp(escapeRe(fill(c.incompatible, { version: "v3.0.0" }))),
      ),
    ).toBeTruthy();
    const git = row("git-a");
    const notAllowed = fill(c.reason.host_not_allowed, { host: "github.com" });
    expect(within(git).getByText(notAllowed)).toBeTruthy();
    expect(within(git).getByText(/https:\/\/github\.com\/acme\/git-a\.git/)).toBeTruthy();
    // nothing to import: no row action
    expect(within(git).queryByRole("button", { name: c.import })).toBeNull();
    // the reason is the row's state; a menu holding only that disabled line is not drawn
    expect(within(git).queryByRole("button", { name: "More actions" })).toBeNull();
  });

  it("entries: a row's mark is the icon the kernel gives (installed or marketplace), else the initial", async () => {
    const c = en.catalog.admin.entries;
    stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, {
          items: [
            // imported: the catalog item's icon
            entry({ icon: `/api/v1/admin/catalog/items/${ID}/icon?v=1.0.0` }),
            // not imported: the marketplace's icon
            entry({
              name: "cat-m",
              adopted: null,
              newerAvailable: false,
              icon: `/api/v1/admin/marketplaces/official/icons/${"a".repeat(64)}`,
            }),
            // none: the initial
            entry({ name: "plain", adopted: null, newerAvailable: false, icon: null }),
          ],
          truncated: false,
        }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: c.title });
    const rows = within(list).getAllByRole("listitem") as HTMLElement[];
    const src = (name: string) => {
      const row = rows.find((r) => within(r).queryByText(name) !== null) as HTMLElement;
      return row.querySelector("img")?.getAttribute("src") ?? null;
    };
    expect(src("cat-a")).toBe(`/api/v1/admin/catalog/items/${ID}/icon?v=1.0.0`);
    expect(src("cat-m")).toBe(`/api/v1/admin/marketplaces/official/icons/${"a".repeat(64)}`);
    expect(src("plain")).toBeNull();
  });

  it("entries: importing stages the plugin and opens the import review; an integrity mismatch is a prominent error", async () => {
    const c = en.catalog.admin.entries;
    let fail = true;
    const calls = stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [entry({ adopted: null, newerAvailable: false })], truncated: false }),
      "POST /api/v1/admin/marketplaces/official/entries/cat-a/import": () =>
        fail
          ? json(502, { error: { code: "marketplace.integrity_mismatch", message: "x" } })
          : json(200, {
              stagingId: "st9",
              review: REVIEW,
              permissionsMismatch: { missing: ["tools"], extra: [] },
            }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: c.title });
    const user = userEvent.setup();
    const importIt = async () => {
      await user.click(
        await within(list).findByRole("button", {
          name: fill(c.importVersion, { version: "v2.0.0" }),
        }),
      );
    };
    await importIt();
    expect(await screen.findByText(`${en.errors.marketplace.integrity_mismatch}`)).toBeTruthy();
    fail = false;
    await importIt();
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/admin/plugins/import?staging=st9"),
    );
    expect(bodyOf(calls.filter((x) => x.method === "POST").at(-1))).toEqual({ version: "2.0.0" });
  });

  it.each(LOCALES)(
    "entries: a row shows the entry's display name, else its name, and the summary in the UI language (%s)",
    async (locale) => {
      stubApi({
        "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
        "GET /api/v1/admin/marketplaces/entries": () =>
          json(200, {
            items: [
              entry({
                displayName: { zh: "甲猫", en: "Cat A" },
                summary: { en: "Cat tools", zh: "猫工具" },
              }),
              entry({ name: "dog-b", displayName: null, summary: { en: "Dog tools" } }),
            ],
            truncated: false,
          }),
      });
      await renderRouteWithCache(entriesPath(), lastStubRoutes(), { locale });
      const list = await screen.findByRole("list", {
        name: msgs[locale].catalog.admin.entries.title,
      });
      const cat = within(list)
        .getByText(locale === "zh" ? "甲猫" : "Cat A")
        .closest("li") as HTMLElement;
      expect(within(cat).getByText(locale === "zh" ? "猫工具" : "Cat tools")).toBeTruthy();
      const dog = within(list).getByText("dog-b").closest("li") as HTMLElement;
      // no zh summary: the English one in both languages
      expect(within(dog).getByText("Dog tools")).toBeTruthy();
    },
  );

  it("entries: one row per plugin with its latest version; an installed plugin is updated (更新到), never imported alone; 其他版本 offers it only newer versions", async () => {
    const c = en.catalog.admin.entries;
    const at = (name: string, v: string, over: Record<string, unknown> = {}) =>
      entry({ name, version: v, adopted: null, newerAvailable: false, ...over });
    const old = { adopted: { itemId: ID, versions: ["1.0.0-rc.0"] } };
    const calls = stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, {
          items: [
            // imported at an older version; rc.10 is the newest (semver, not text order)
            at("cat-a", "1.0.0-rc.2", { ...old, newerAvailable: true }),
            at("cat-a", "1.0.0-rc.10", { ...old, newerAvailable: true }),
            at("cat-a", "1.0.0-rc.0", old),
            // never imported
            at("dog-b", "0.9.0"),
            at("dog-b", "1.0.0"),
            // imported at the latest
            at("eel-c", "2.0.0", { adopted: { itemId: "e1", versions: ["2.0.0"] } }),
            at("eel-c", "1.0.0", { adopted: { itemId: "e1", versions: ["2.0.0"] } }),
          ],
          truncated: false,
        }),
      "POST /api/v1/admin/marketplaces/official/entries/cat-a/import": () =>
        json(200, { stagingId: "st9", review: REVIEW }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: c.title });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    const row = (name: string) => within(list).getByText(name).closest("li") as HTMLElement;
    // installed at an older version: the state names it, the update button stages the latest for the wizard
    const cat = row("cat-a");
    expect(cat.querySelector('[data-part="object-card-state"]')?.textContent).toBe(
      fill(c.adopted, { version: "v1.0.0-rc.0" }),
    );
    // the state says it: no 有新版本 chip
    expect(within(cat).queryByText(en.catalog.newer)).toBeNull();
    const user = userEvent.setup();
    await user.click(
      within(cat).getByRole("button", { name: fill(c.update, { version: "v1.0.0-rc.10" }) }),
    );
    await waitFor(() =>
      expect(bodyOf(calls.filter((x) => x.method === "POST").at(-1))).toEqual({
        version: "1.0.0-rc.10",
      }),
    );
    // never installed: 未安装 and 安装 the latest
    const dog = row("dog-b");
    expect(within(dog).getByText(c.notAdopted)).toBeTruthy();
    expect(
      within(dog).getByRole("button", { name: fill(c.importVersion, { version: "v1.0.0" }) }),
    ).toBeTruthy();
    // installed at the latest: 已安装 and 查看
    const eel = row("eel-c");
    expect(within(eel).getByText(fill(c.adopted, { version: "v2.0.0" }))).toBeTruthy();
    expect(within(eel).getByRole("link", { name: c.view }).getAttribute("href")).toContain(
      "/admin/plugins/e1",
    );
    // 其他版本 of an installed plugin: only the versions newer than its own, as 更新到 (an older
    // one is a rollback on the plugin's 版本 tab, never an import alone)
    await user.click(within(cat).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: c.otherVersions }));
    const rc2 = await screen.findByRole("menuitem", {
      name: fill(c.update, { version: "v1.0.0-rc.2" }),
    });
    expect(
      screen.queryByRole("menuitem", { name: fill(c.adopted, { version: "v1.0.0-rc.0" }) }),
    ).toBeNull();
    rc2.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(bodyOf(calls.filter((x) => x.method === "POST").at(-1))).toEqual({
        version: "1.0.0-rc.2",
      }),
    );
  });

  it("entries: the newest stable version is the row's; prereleases and deprecated versions sit in 其他版本, deprecated ones not importable", async () => {
    const c = en.catalog.admin.entries;
    const at = (v: string, over: Record<string, unknown> = {}) =>
      entry({ name: "cat-a", version: v, adopted: null, newerAvailable: false, ...over });
    const calls = stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, {
          items: [
            at("3.0.0", { deprecated: { reason: "broken release" } }),
            at("2.1.0-rc.0", { deprecated: null }),
            at("2.0.0", { deprecated: null }),
            at("1.0.0", { deprecated: { reason: null } }),
          ],
          truncated: false,
        }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: c.title });
    const cat = within(list).getByText("cat-a").closest("li") as HTMLElement;
    expect(
      within(cat).getByRole("button", { name: fill(c.importVersion, { version: "v2.0.0" }) }),
    ).toBeTruthy();
    const user = userEvent.setup();
    await user.click(within(cat).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: c.otherVersions }));
    const rc = await screen.findByRole("menuitem", {
      name: fill(c.importVersion, { version: "v2.1.0-rc.0" }),
    });
    expect(rc.getAttribute("aria-disabled")).not.toBe("true");
    const three = screen.getByRole("menuitem", {
      name: fill(c.deprecatedReason, { version: "v3.0.0", reason: "broken release" }),
    });
    const one = screen.getByRole("menuitem", { name: fill(c.deprecated, { version: "v1.0.0" }) });
    expect(three.getAttribute("aria-disabled")).toBe("true");
    expect(one.getAttribute("aria-disabled")).toBe("true");
    three.focus();
    await user.keyboard("{Enter}");
    await settle();
    expect(calls.some((x) => x.method === "POST")).toBe(false);
  });

  it("entries: a plugin whose every version is deprecated reads 已废弃 and offers no import", async () => {
    const c = zh.catalog.admin.entries;
    stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, {
          items: [entry({ version: "2.0.0", adopted: null, deprecated: { reason: "停止维护" } })],
          truncated: false,
        }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes(), { locale: "zh" });
    const list = await screen.findByRole("list", { name: c.title });
    const cat = within(list).getByText("cat-a").closest("li") as HTMLElement;
    expect(
      within(cat).getByText(fill(c.deprecatedReason, { version: "v2.0.0", reason: "停止维护" })),
    ).toBeTruthy();
    expect(within(cat).queryByRole("button", { name: /v2\.0\.0/ })).toBeNull();
  });

  it("item detail: the agent templates of the latest version", async () => {
    params.current = { itemId: ID };
    const c = en.catalog.components;
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, {
          item: { ...item({ name: "crm" }), packageName: null, deletedAt: null },
          versions: [version("1.0.0", { agents: [{ path: "./agents/reviewer.md" }] })],
          hasIcon: false,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: c.agentTemplates });
    expect(within(list).getByText("reviewer")).toBeTruthy();
  });

  it("item detail: the components table of the latest version, the permissions count, dependencies with catalog resolution", async () => {
    params.current = { itemId: ID };
    const c = en.catalog.components;
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, {
          item: {
            ...item({ name: "crm", versions: ["1.0.0"], latestVersion: "1.0.0" }),
            packageName: "@acme/plugin-crm",
            deletedAt: null,
          },
          versions: [
            version("1.0.0", {
              skills: [{ path: "./skills/crm-notes" }],
              connectorTemplates: [{ path: "./connectors/docs.json" }],
              dependencies: [
                { name: "crm-core", version: "^1.0.0" },
                { name: "crm-extra", version: "^2.0.0" },
              ],
              extension: {
                entry: "./dist/index.mjs",
                manifest: {
                  name: "crm",
                  version: "1.0.0",
                  sdk: "^0.1.0-rc.0",
                  provides: [],
                  requires: [],
                  optional: [],
                  permissions: { tools: ["crm_search"], storage: true },
                  config: { deployment: [], org: [] },
                },
              },
            }),
          ],
          hasIcon: false,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () =>
        json(200, {
          items: [item({ id: "core-id", name: "crm-core", versions: ["1.2.0", "1.0.0"] })],
          nextOffset: null,
        }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    // The contents of the version: the extension, skills and connector templates in sections
    const d = en.catalog.admin.detail;
    const skills = await screen.findByRole("list", { name: c.skills });
    expect(within(skills).getByText("crm-notes")).toBeTruthy();
    const templates = screen.getByRole("list", { name: c.templates });
    expect(within(templates).getByText("docs")).toBeTruthy();
    // the declared permissions are the 权限 tab's, not a fact (english-comments-ok: zh UI label)
    expect(screen.getByRole("tab", { name: d.tabs.permissions })).toBeTruthy();
    const deps = screen.getByRole("region", { name: c.dependencies });
    const found = await within(deps).findByRole("link", { name: "crm-core" });
    expect(found.getAttribute("href")).toBe("/admin/plugins/core-id");
    expect(
      within(deps).getByText(fill(d.dependencyVersions, { versions: "1.2.0, 1.0.0" })),
    ).toBeTruthy();
    expect(within(deps).getByText(d.dependencyMissing)).toBeTruthy();
    expect(within(deps).getByText("crm-extra")).toBeTruthy();
  });

  describe("item detail: 删除 while the plugin's extension is enabled", () => {
    const sandboxItem = () =>
      json(200, {
        item: {
          ...item({ name: "sandbox-docker" }),
          packageName: "@capybara-hq/plugin-sandbox-docker",
          deletedAt: null,
        },
        versions: [
          version("1.0.0", {
            name: "sandbox-docker",
            extension: {
              entry: "./dist/index.mjs",
              manifest: {
                name: "sandbox-docker",
                version: "1.0.0",
                sdk: "^0.1.0-rc.0",
                provides: ["object-store@1"],
                requires: [],
                optional: [],
                permissions: {},
                config: { deployment: [], org: [] },
              },
            },
          }),
        ],
        hasIcon: false,
      });
    const extension = (state: "enabled" | "disabled") => ({
      name: "sandbox-docker",
      displayName: { zh: "Docker 沙箱", en: "Docker sandbox" },
      provides: ["device-provider@1"],
      version: "1.0.0",
      source: "install",
      installSource: "bootstrap",
      required: false,
      sha256: "a".repeat(64),
      status: state,
      desired: { version: "1.0.0", sha256: "a".repeat(64), state },
      replicas: [],
      permissions: [],
      added: [],
      addedItems: [],
      removed: [],
      warnings: [],
      reviewHash: "0",
      sensitive: false,
      configurable: false,
      configValid: true,
      removable: true,
    });
    const openDelete = async (locale: "zh" | "en") => {
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: RAW_MORE[locale] }));
      await user.click(
        await screen.findByRole("menuitem", { name: msgs[locale].catalog.admin.detail.delete }),
      );
      return { user, dialog: await screen.findByRole("dialog") };
    };

    it.each(LOCALES)(
      "enabled: the confirm names the extension, links to it and cannot be confirmed (%s)",
      async (locale) => {
        params.current = { itemId: ID };
        const d = msgs[locale].catalog.admin.detail;
        stubApi({
          [`GET /api/v1/admin/catalog/items/${ID}`]: sandboxItem,
          "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
          "GET /api/v1/admin/extensions/sandbox-docker": () => json(200, extension("enabled")),
        });
        await renderRouteWithCache(adminItemPath(), lastStubRoutes(), { locale });
        const { user, dialog } = await openDelete(locale);
        const label = locale === "zh" ? "Docker 沙箱" : "Docker sandbox";
        expect(
          await within(dialog).findByText(fill(d.deleteExtensionEnabled, { name: label })),
        ).toBeTruthy();
        if (locale === "zh") {
          expect(fill(d.deleteExtensionEnabled, { name: label })).toBe(
            "请先在扩展页停用「Docker 沙箱」，再删除插件。",
          );
        }
        const link = within(dialog).getByRole("link", { name: d.deleteConfirm.openExtension });
        expect(link.getAttribute("href")).toBe("/admin/plugins/extensions/sandbox-docker");
        await user.type(within(dialog).getByRole("textbox"), "sandbox-docker");
        const confirm = within(dialog).getByRole("button", { name: d.deleteConfirm.confirm });
        expect((confirm as HTMLButtonElement).disabled).toBe(true);
        expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
      },
    );

    it("the plugin's own extension: the link closes the dialog and goes to the extension page", async () => {
      params.current = { itemId: ID };
      const d = en.catalog.admin.detail;
      const own = { ...extension("enabled"), canonicalItemId: ID, sourceItemIds: [ID] };
      stubApi({
        [`GET /api/v1/admin/catalog/items/${ID}`]: sandboxItem,
        "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
        "GET /api/v1/admin/extensions/sandbox-docker": () => json(200, own),
        "GET /api/v1/admin/extensions": () => json(200, { extensions: [own], drainSeconds: 30 }),
        "GET /api/v1/admin/extensions/sandbox-docker/guides": () => json(200, { guides: [] }),
        "GET /api/v1/admin/extensions/counts/orgs": () => json(200, { counts: [] }),
      });
      await renderRouteWithCache(adminItemPath(), lastStubRoutes(), { locale: "en" });
      const { user, dialog } = await openDelete("en");
      const link = within(dialog).getByRole("link", { name: d.deleteConfirm.openExtension });
      expect(link.getAttribute("href")).toBe("/admin/plugins/extensions/sandbox-docker");
      await user.click(link);
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("disabled here but enabled meanwhile: the 409 shows the named message in the dialog", async () => {
      params.current = { itemId: ID };
      const d = zh.catalog.admin.detail;
      const calls = stubApi({
        [`GET /api/v1/admin/catalog/items/${ID}`]: sandboxItem,
        "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
        "GET /api/v1/admin/extensions/sandbox-docker": () => json(200, extension("disabled")),
        [`DELETE /api/v1/admin/catalog/items/${ID}`]: () =>
          json(409, {
            error: {
              code: "catalog.extension_enabled",
              message: "The extension is enabled",
              details: [
                {
                  extension: "sandbox-docker",
                  displayName: { zh: "Docker 沙箱", en: "Docker sandbox" },
                },
              ],
            },
          }),
      });
      await renderRouteWithCache(adminItemPath(), lastStubRoutes(), { locale: "zh" });
      const { user, dialog } = await openDelete("zh");
      expect(within(dialog).getByText(d.deleteConfirm.extensionNote)).toBeTruthy();
      await user.type(within(dialog).getByRole("textbox"), "sandbox-docker");
      await user.click(within(dialog).getByRole("button", { name: d.deleteConfirm.confirm }));
      expect(
        await within(dialog).findByText(fill(d.deleteExtensionEnabled, { name: "Docker 沙箱" })),
      ).toBeTruthy();
      expect(calls.some((c) => c.method === "DELETE")).toBe(true);
      expect(router.push).not.toHaveBeenCalledWith("/admin/plugins");
    });
  });

  it("item detail: the icon is a 40 px mark beside the title, an <img> of the kernel route, never inline", async () => {
    params.current = { itemId: ID };
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, {
          item: { ...item({ name: "gh" }), packageName: "@acme/gh", deletedAt: null },
          versions: [version("1.0.0", { name: "gh" })],
          hasIcon: true,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    await screen.findByRole("heading", { name: "gh" });
    const img = document.querySelector(
      '[data-part="page-header-avatar"] [data-part="object-mark"][data-size="40"] img',
    ) as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.src).toMatch(new RegExp(`/api/v1/admin/catalog/items/${ID}/icon$`));
    expect(document.querySelector("svg[data-directory-icon]")).toBeNull();
  });

  it("item detail: no icon (hasIcon false) renders no image; a plugin without an extension has no permissions", async () => {
    params.current = { itemId: ID };
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, {
          item: { ...item({ name: "crm" }), packageName: "@acme/crm", deletedAt: null },
          versions: [version("1.0.0")],
          hasIcon: false,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    expect(await screen.findByText("@acme/crm")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
    // no permission fact on the package page: its 权限 tab says the package has no extension (english-comments-ok: zh UI label)
    expect(
      screen.getByRole("tab", { name: en.catalog.admin.detail.tabs.permissions }),
    ).toBeTruthy();
  });

  it("opens marketplace source management from the Sources tab", async () => {
    stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [entry()], truncated: false }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const link = await screen.findByRole("link", { name: en.platformCapability.market.sources });
    expect(link.getAttribute("href")).toBe("/admin/marketplace/sources");
    expect(screen.queryByRole("link", { name: "Add marketplace source" })).toBeNull();
    expect(link.closest('[data-part="page-header"]')).not.toBeNull();
  });

  it("entries: the marketplaces are a scope (a Segmented here) only when there is more than one", async () => {
    const calls = stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [entry()], truncated: false }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const tabs = await screen.findByRole("radiogroup", { name: en.catalog.admin.filters.source });
    expect(within(tabs).getAllByRole("radio")).toHaveLength(3);
    await userEvent.setup().click(within(tabs).getAllByRole("radio")[2] as HTMLElement);
    await waitFor(() => expect(calls.some((c) => c.url.includes("sourceId=s2"))).toBe(true));
    cleanup();
    stubApi({
      "GET /api/v1/admin/marketplaces": () =>
        json(200, { ...SOURCES, items: SOURCES.items.slice(0, 1) }),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [entry()], truncated: false }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    await screen.findByText(/@acme\/plugin-cat-a/);
    expect(screen.queryByRole("radiogroup", { name: en.catalog.admin.filters.source })).toBeNull();
  });

  it.each([
    [390, "segmented"],
    [1440, "segmented"],
  ] as const)(
    "entries: the sources scope is segmented at both widths (%s)",
    async (width, part) => {
      stubWindowWidth(width);
      stubApi({
        "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
        "GET /api/v1/admin/marketplaces/entries": () =>
          json(200, { items: [entry()], truncated: false }),
      });
      await renderRouteWithCache(entriesPath(), lastStubRoutes());
      const group = await screen.findByRole("radiogroup", {
        name: en.catalog.admin.filters.source,
      });
      expect(group.getAttribute("data-part")).toBe(part);
      expect(within(group).getAllByRole("radio")).toHaveLength(3);
    },
  );

  it("entries search is debounced: typing sends one request with the keyword", async () => {
    const calls = stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [entry()], truncated: false }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    await screen.findByText(/@acme\/plugin-cat-a/);
    await userEvent
      .setup()
      .type(screen.getByRole("searchbox", { name: en.catalog.admin.entries.search }), "cat-a");
    await waitFor(() => expect(calls.some((c) => c.url.includes("q=cat-a"))).toBe(true));
    expect(calls.filter((c) => c.url.includes("q=")).map((c) => c.url)).toEqual([
      "/api/v1/admin/marketplaces/entries?q=cat-a",
    ]);
  });
});

describe("inbox: catalog_request", () => {
  it("组织管理员批准成员的目录申请", async () => {
    const d = en.catalog.inbox;
    const request = {
      id: "r1",
      orgId: "o1",
      orgName: "Acme",
      kind: "enable",
      item: { id: ID, name: "pdf-tools", displayName: null },
      entry: null,
      status: "pending",
      note: "please",
      reason: null,
      requestedBy: "a2",
      requestedByName: "Mia",
      decidedBy: null,
      decidedAt: null,
      stagingId: null,
      createdAt: "2026-10-22T00:00:00.000Z",
    };
    let done = false;
    const routes = {
      [`GET ${ORG}/inbox`]: () =>
        json(200, {
          items: done
            ? []
            : [{ type: "catalog_request", id: "r1", createdAt: request.createdAt, request }],
          truncated: false,
        }),
      [`POST ${ORG}/catalog-requests/r1/decide`]: () => {
        done = true;
        return json(200, { request: { ...request, status: "approved" } });
      },
    };
    const calls = stubApi(routes);
    await renderRouteWithCache("/inbox", routes);
    expect(
      (await screen.findAllByText(fill(d.title, { name: "pdf-tools" }))).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("please")).toBeTruthy();
    expect(screen.getByText("Mia")).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: d.approve }));
    expect(await screen.findByText(d.approved)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ approve: true });
  });
});

describe("/plugins/extensions/[name]: switching on refused by the plugin", () => {
  it.each(LOCALES)("approval_required shows the translated reason (%s)", async (locale) => {
    const m = msgs[locale];
    stubApi({
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "crm-core",
              version: "1.0.0",
              enabled: false,
              configurable: false,
              permissions: [],
              provides: [],
              needsConfig: false,
              catalogItem: null,
              switchable: true,
            },
          ],
        }),
      [`PUT ${ORG}/extensions/crm-core`]: () =>
        json(403, { error: { code: "catalog.approval_required", message: "x" } }),
    });
    await renderRouteWithCache("/plugins/extensions/crm-core", lastStubRoutes(), { locale });
    expect(template("DetailPage")).not.toBeNull();
    // a deployment extension: no plugin switch of its own, only the extension's
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    await userEvent.setup().click(
      await screen.findByRole("switch", {
        name: fill(m.plugins.extensionTab.status.switchLabel, { name: "crm-core" }),
      }),
    );
    expect(await screen.findByText(`${m.errors.catalog.approval_required}`)).toBeTruthy();
    // the next step: the plugin page, where the plugin is turned on or requested
    const link = screen.getByRole("link", { name: m.plugins.extensionTab.openPlugin });
    expect(link.getAttribute("href")).toMatch(/\/plugins$/);
  });

  it("a refusal by one of several source plugins links to that plugin's page", async () => {
    const m = msgs.en;
    stubApi({
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "crm-core",
              version: "1.0.0",
              enabled: false,
              configurable: false,
              permissions: [],
              provides: [],
              needsConfig: false,
              catalogItem: { itemId: "crm", scope: "optional" },
              canonicalItemId: null,
              sourceItemIds: ["crm", "crm-pro"],
              pluginUsable: null,
              switchable: true,
            },
          ],
        }),
      [`PUT ${ORG}/extensions/crm-core`]: () =>
        json(409, { error: { code: "extension.plugin_not_installed", message: "x" } }),
    });
    await renderRouteWithCache("/plugins/extensions/crm-core", lastStubRoutes(), { locale: "en" });
    await userEvent.setup().click(
      await screen.findByRole("switch", {
        name: fill(m.plugins.extensionTab.status.switchLabel, { name: "crm-core" }),
      }),
    );
    const link = await screen.findByRole("link", { name: m.plugins.extensionTab.openPlugin });
    expect(link.getAttribute("href")).toMatch(/\/plugins\/crm$/);
  });
});

describe("安装向导的默认 slug", () => {
  it("连接器模板条目按条目名推导（不是连接器种类）；应用里的模板按模板 id", () => {
    expect(defaultSlug({ id: "connector" }, "github-mcp")).toBe("github_mcp");
    expect(defaultSlug({ id: "connector" }, "9-docs")).toBe("docs");
    expect(defaultSlug({ id: "crm-mcp" }, "crm")).toBe("crm_mcp");
    expect(slugOf("中文")).toBe("");
    expect(slugOf("a".repeat(30))).toHaveLength(24);
  });
});

describe("permission inventory views", () => {
  it("shows admission decisions and the keys that still serve after partial revocation", async () => {
    stubApi({});
    renderPage(<SuperAdminPageCatalog page="permission-inventory" />, { locale: "en" });
    expect(await screen.findByText("Republish with purposes")).toBeTruthy();
    expect(screen.getByText("Unsupported host")).toBeTruthy();
    // no replica has a supervisor: said once above the table, not under each replica (#1725)
    expect(
      screen.getByText(msgs.en.catalog.admin.permissionInventory.hostNoSupervisor),
    ).toBeTruthy();
    expect(screen.queryByText("gateway-1 has no isolation supervisor")).toBeNull();
    expect(screen.getByText("gateway-1 · v1.1.0 · Unavailable")).toBeTruthy();
    expect(screen.getByText("Server permissions that need approval")).toBeTruthy();
    expect(screen.getByText("host.no-isolation")).toBeTruthy();
    expect(screen.getByText("Partially revoked")).toBeTruthy();
    expect(screen.getByText("permissions.tools:publish_ticket")).toBeTruthy();
    expect(screen.getByText("Admission decision")).toBeTruthy();
    expect(screen.getByText("Admission blocked")).toBeTruthy();
    expect(screen.getAllByText("Admitted to serve")).toHaveLength(3);
    expect(
      screen
        .getByRole("link", { name: "Open extension settings to disable it" })
        .getAttribute("href"),
    ).toBe("/admin/plugins/extensions/ticket-triage");
    expect(screen.getByText("permissions.tools:read_ticket")).toBeTruthy();
  });

  it("opens a revision's details in a Sheet instead of inside its row (#1770)", async () => {
    stubApi({});
    renderPage(<SuperAdminPageCatalog page="permission-inventory" />, { locale: "en" });
    const p = msgs.en.catalog.admin.permissionInventory;
    const table = await screen.findByRole("table");
    // The row draws only the button: no source line and no digest that would widen the columns
    expect(within(table).queryByText("SHA-512")).toBeNull();
    expect(within(table).queryByText(fill(p.source, { source: "npm" }))).toBeNull();
    const row = within(table).getByText("team-reports").closest("tr") as HTMLElement;
    await userEvent.setup().click(within(row).getByRole("button", { name: p.artifact }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText(p.artifact)).toBeTruthy();
    expect(within(sheet).getByText("team-reports · v1.2.0")).toBeTruthy();
    expect(within(sheet).getByText(fill(p.source, { source: "npm" }))).toBeTruthy();
    expect(within(sheet).getByText("a".repeat(128))).toBeTruthy();
  });

  it("shows candidate revisions and excludes revisions that can serve in the pending queue", async () => {
    stubApi({});
    renderPage(<SuperAdminPageCatalog page="permission-pending" />, { locale: "en" });
    expect(await screen.findByText("activity-digest")).toBeTruthy();
    expect(screen.getByText("v1.3.0")).toBeTruthy();
    expect(screen.getByText("Republish with purposes")).toBeTruthy();
    expect(screen.getByText("Unsupported host")).toBeTruthy();
    expect(screen.queryByText("ticket-triage")).toBeNull();
  });
});

const inventoryEntry = (
  plugin: string,
  status: PermissionInventoryEntry["status"],
  decision: Partial<PermissionInventoryEntry["decision"]> = {},
): PermissionInventoryEntry => ({
  plugin,
  revision: { version: "0.1.0-rc.27", sha512: "a".repeat(128) },
  source: "catalog",
  catalogItemId: ID,
  required: false,
  status,
  decision: {
    status,
    wouldServe: false,
    missingPurposes: [],
    ...decision,
  },
  grant: null,
  approved: null,
  candidate: null,
  placements: [],
});

describe("/admin/plugins/pending: held-back revisions lead straight to the confirm page (#1512)", () => {
  it("a confirmable revision links to its confirm page; one missing purposes to the plugin", async () => {
    stubApi({
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, {
          missingRequired: [],
          entries: [
            inventoryEntry("browser", "realm_uncovered", {
              uncoveredForcing: { server: ["permissions.http:GET /a"] },
            }),
            inventoryEntry("memo", "missing_purposes", { missingPurposes: ["a", "b", "c"] }),
          ],
        }),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes(), { locale: "zh" });
    const rows = within(
      screen.getByRole("list", { name: zh.catalog.admin.pending.listLabel }),
    ).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(
      screen.getByRole("link", { name: new RegExp(`^${zh.catalog.admin.tabs.pending}`) })
        .textContent,
    ).toContain(String(rows.length));
    const need = zh.catalog.admin.permissionInventory.need;
    expect(await screen.findByText(fill(need.fullAccess, { realms: "服务器" }))).toBeTruthy();
    expect(screen.getByText(fill(need.republish, { count: 3 }))).toBeTruthy();
    expect(screen.getByRole("link", { name: need.confirm }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/browser/permissions",
    );
    expect(screen.getByRole("link", { name: need.view }).getAttribute("href")).toBe(
      `/admin/plugins/${ID}`,
    );
  });
});

describe("/admin/plugins/pending with nothing waiting", () => {
  it("one full-width empty state", async () => {
    stubApi({});
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    expect(await screen.findByText(en.catalog.admin.pending.empty)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(document.querySelector(".cb-body-rail")).toBeNull();
  });
});

describe("/admin/plugins/pending shows the requester", () => {
  it("a request row names its org, kind and requester; the tab 待确认 is active", async () => {
    stubApi({
      "GET /api/v1/admin/catalog/requests": () =>
        json(200, {
          requests: [
            {
              id: "r1",
              orgId: "o1",
              orgName: "Acme",
              kind: "access",
              item: { id: ID, name: "crm", displayName: null },
              entry: null,
              status: "pending",
              note: "",
              reason: null,
              requestedBy: "a2",
              requestedByName: "Mia",
              decidedBy: null,
              decidedAt: null,
              stagingId: null,
              createdAt: "2026-10-22T00:00:00.000Z",
            },
          ],
        }),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    const p = en.catalog.admin.pending;
    const requester = (await screen.findByText("Mia")).closest('[data-part="object-row-person"]');
    expect(requester).not.toBeNull();
    expect(requester?.closest(".cb-object-meta-text")?.textContent).toContain(p.requester);
    expect(screen.getByText(p.kind.access)).toBeTruthy();
    expect(screen.getByText("Acme · crm")).toBeTruthy();
    const tab = en.catalog.admin.tabs;
    expect(
      screen
        .getByRole("link", { name: new RegExp(`^${tab.pending}`) })
        .getAttribute("aria-current"),
    ).toBeTruthy();
  });
});

describe("phase A1: git marketplaces, source detail and provenance", () => {
  const GIT_SOURCE = {
    id: "g1",
    name: "Acme git",
    url: "https://git.acme.com/acme/marketplace.git",
    form: "git",
    ref: "release",
    lastCommit: "0123456789abcdef0123456789abcdef01234567",
    mirrors: [],
    builtin: false,
    enabled: true,
    disabledByConfig: false,
    hasToken: false,
    lastRefreshedAt: "2026-10-22T00:00:00.000Z",
    lastStatus: "ok",
    lastError: null,
    entryCount: 2,
  };

  const gitEntry = (over: Record<string, unknown>) => ({
    sourceId: "g1",
    sourceName: "Acme git",
    name: "x",
    version: "1.0.0",
    summary: { en: "X" },
    minKernel: null,
    homepage: null,
    permissions: null,
    source: { path: "./plugins/x" },
    compatible: true,
    importable: true,
    adopted: null,
    newerAvailable: false,
    contentChanged: false,
    ...over,
  });

  it("entries: git sources pinned or following a branch, a path entry, an http marketplace's path entry; content changed at the same version can be imported again", async () => {
    const c = en.catalog.admin.entries;
    const sha = "89abcdef0123456789abcdef0123456789abcdef";
    const calls = stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, { offline: false, items: [GIT_SOURCE] }),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, {
          items: [
            gitEntry({
              name: "pinned",
              source: { git: { url: "https://git.acme.com/a/pinned.git", commit: sha } },
            }),
            gitEntry({
              name: "follows",
              source: { git: { url: "https://git.acme.com/a/follows.git", ref: "main" } },
            }),
            gitEntry({
              name: "in-repo",
              adopted: { itemId: ID, versions: ["1.0.0"] },
              contentChanged: true,
            }),
            gitEntry({
              name: "http-path",
              sourceId: "s2",
              importable: false,
              reason: "path_needs_git_marketplace",
            }),
          ],
          truncated: false,
        }),
      "POST /api/v1/admin/marketplaces/g1/entries/in-repo/import": () =>
        json(200, { stagingId: "st7", review: REVIEW }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: c.title });
    const row = (name: string) => within(list).getByText(name).closest("li") as HTMLElement;
    const meta = (name: string) =>
      row(name).querySelector(".cb-object-card-meta")?.textContent ?? "";
    expect(meta("pinned")).toContain(fill(c.gitPinned, { commit: "89abcde" }));
    expect(meta("follows")).toContain(fill(c.gitFollows, { ref: "main" }));
    expect(meta("in-repo")).toContain(fill(c.pathSource, { path: "./plugins/x" }));
    expect(within(row("in-repo")).getByText(en.catalog.contentChanged)).toBeTruthy();
    expect(within(row("http-path")).getByText(c.reason.path_needs_git_marketplace)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(
      within(row("in-repo")).getByRole("button", {
        name: fill(c.importChanged, { version: "v1.0.0" }),
      }),
    );
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/admin/plugins/import?staging=st7"),
    );
    expect(bodyOf(calls.find((x) => x.method === "POST"))).toEqual({ version: "1.0.0" });
  });

  it("an entry import refused by the network rules shows the copy and a localized line naming the host", async () => {
    const message =
      "Access to git.internal is refused: it resolves to a private or reserved address (add the hostname to net.allowPrivateHosts to allow an internal host).";
    stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, { offline: false, items: [GIT_SOURCE] }),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [gitEntry({})], truncated: false }),
      "POST /api/v1/admin/marketplaces/g1/entries/x/import": () =>
        json(422, {
          error: {
            code: "marketplace.private_address",
            message,
            details: [{ host: "git.internal" }],
          },
        }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: en.catalog.admin.entries.title });
    const user = userEvent.setup();
    await user.click(
      within(list).getByRole("button", {
        name: fill(en.catalog.admin.entries.importVersion, { version: "v1.0.0" }),
      }),
    );
    expect(await screen.findByText(`${en.errors.marketplace.private_address}`)).toBeTruthy();
    expect(
      screen.getByText(`${fill(en.catalog.errorDetail.host, { host: "git.internal" })}`),
    ).toBeTruthy();
    // The kernel's English message is for logs and API users, not shown
    expect(screen.queryByText(`${message}`)).toBeNull();
  });

  it("a git redirect from a URL without .git adds a localized line saying to use the .git URL", async () => {
    stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, { offline: false, items: [GIT_SOURCE] }),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [gitEntry({})], truncated: false }),
      "POST /api/v1/admin/marketplaces/g1/entries/x/import": () =>
        json(422, {
          error: {
            code: "marketplace.redirect",
            message: "gitlab.com responded with a redirect (301); redirects are not followed.",
            details: [{ host: "gitlab.com", repo: "acme/tools", hint: "git_suffix" }],
          },
        }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: en.catalog.admin.entries.title });
    const user = userEvent.setup();
    await user.click(
      within(list).getByRole("button", {
        name: fill(en.catalog.admin.entries.importVersion, { version: "v1.0.0" }),
      }),
    );
    expect(await screen.findByText(`${en.errors.marketplace.redirect}`)).toBeTruthy();
    expect(screen.getByText(`${en.catalog.errorDetail.gitSuffix}`)).toBeTruthy();
  });

  it("an entry import of an invalid package lists each problem under the message", async () => {
    stubApi({
      "GET /api/v1/admin/marketplaces": () => json(200, { offline: false, items: [GIT_SOURCE] }),
      "GET /api/v1/admin/marketplaces/entries": () =>
        json(200, { items: [gitEntry({})], truncated: false }),
      "POST /api/v1/admin/marketplaces/g1/entries/x/import": () =>
        json(422, {
          error: {
            code: "catalog.invalid_manifest",
            message: "Invalid plugin package: no skill this platform can import",
            details: ["no skill this platform can import", "bad field"],
          },
        }),
    });
    await renderRouteWithCache(entriesPath(), lastStubRoutes());
    const list = await screen.findByRole("list", { name: en.catalog.admin.entries.title });
    const user = userEvent.setup();
    await user.click(
      within(list).getByRole("button", {
        name: fill(en.catalog.admin.entries.importVersion, { version: "v1.0.0" }),
      }),
    );
    expect(await screen.findByText(en.errors.catalog.invalid_manifest)).toBeTruthy();
    expect(screen.getByText("no skill this platform can import")).toBeTruthy();
    expect(screen.getByText("bad field")).toBeTruthy();
  });

  it.each(LOCALES)(
    "the review shows npm provenance and the git source; a build version and a repository mismatch are explained (%s)",
    async (locale) => {
      const r = msgs[locale].catalog.admin.review;
      const o = msgs[locale].catalog.origin;
      window.history.replaceState(null, "", "/admin/plugins/import?staging=st3");
      const commit = "fedcba9876543210fedcba9876543210fedcba98";
      stubApi({
        "GET /api/v1/admin/catalog/imports/st3": () =>
          json(200, {
            stagingId: "st3",
            review: {
              ...REVIEW,
              version: "1.0.0+git.fedcba987654",
              pluginVersion: "1.0.0",
              source: {
                kind: "marketplace",
                ref: "g1/crm",
                detail: {
                  host: "git.acme.com",
                  repo: "acme/marketplace",
                  path: "plugins/crm",
                  ref: "main",
                  commit,
                  followsBranch: true,
                },
              },
              provenance: {
                checked: true,
                repository: "https://github.com/acme/crm",
                commit,
                workflow: ".github/workflows/release.yml",
                buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
              },
              provenanceWarning: "repository_mismatch",
            },
          }),
      });
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
      const attested = await screen.findByText("https://github.com/acme/crm@fedcba9");
      expect(attested.parentElement?.textContent).toContain(r.unverified);
      expect(screen.getByText(r.provenanceMismatch)).toBeTruthy();
      const origin = `${fill(o.git, { location: "git.acme.com/acme/marketplace (plugins/crm)", commit: "fedcba9" })} · ${fill(o.followsBranch, { ref: "main" })}`;
      // the source is a fact (one key column), the two warnings one notice
      const originRow = screen.getByText(origin).closest('[data-part="key-value-row"]');
      expect(originRow?.querySelector("dt")?.textContent).toBe(r.facts.origin);
      const build = screen.getByText(
        fill(r.buildVersion, { version: "v1.0.0+git.fedcba987654", pluginVersion: "v1.0.0" }),
      );
      const notice = build.closest('[data-part="callout"]');
      expect(notice?.textContent).toContain(r.provenanceMismatch);
      // the consent area is a callout of its own; the notice is the only other one
      const notices = [...document.querySelectorAll('[data-part="callout"]')].filter(
        (callout) => !/Needs your consent|需要你的确认/.test(callout.textContent ?? ""),
      );
      expect(notices).toHaveLength(1);
    },
  );

  it("provenance not checked is shown only for npm sources", async () => {
    const r = en.catalog.admin.review;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st6");
    stubApi({
      "GET /api/v1/admin/catalog/imports/st6": () =>
        json(200, {
          stagingId: "st6",
          review: {
            ...REVIEW,
            source: { kind: "git", ref: "acme/crm" },
            provenance: { checked: false, reason: "not an npm package" },
          },
        }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    await screen.findByRole("region", { name: en.catalog.components.extension });
    expect(
      screen.queryByText(fill(r.facts.provenanceNotChecked, { reason: "not an npm package" })),
    ).toBeNull();
  });

  it("provenance not checked says why", async () => {
    const r = en.catalog.admin.review;
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st4");
    stubApi({
      "GET /api/v1/admin/catalog/imports/st4": () =>
        json(200, { stagingId: "st4", review: REVIEW }),
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    expect(
      await screen.findByText(
        fill(r.facts.provenanceNotChecked, {
          reason: "the registry has no provenance for this version",
        }),
      ),
    ).toBeTruthy();
  });

  it.each(LOCALES)(
    "import from git: url, ref and path go to import/git; a git failure names the repository and ref in localized copy (%s)",
    async (locale) => {
      const r = msgs[locale].catalog.admin.review;
      const ed = msgs[locale].catalog.errorDetail;
      let fail = true;
      const calls = stubApi({
        "POST /api/v1/admin/catalog/import/git": () =>
          fail
            ? json(502, {
                error: {
                  code: "marketplace.git_failed",
                  message: "the server refused to serve commit abc; pin a branch or tag tip",
                  details: [{ host: "github.com", repo: "acme/crm", ref: "v1.0.0" }],
                },
              })
            : json(200, { stagingId: "st5", review: REVIEW }),
      });
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
      const user = userEvent.setup();
      await user.click(await screen.findByRole("radio", { name: new RegExp(`^${r.sourceGit}`) }));
      await user.type(screen.getByRole("textbox", { name: r.gitUrl }), "acme/crm");
      await user.type(screen.getByRole("textbox", { name: startsWith(r.gitRef) }), "v1.0.0");
      await user.type(screen.getByRole("textbox", { name: startsWith(r.gitPath) }), "plugins/crm");
      await user.click(screen.getByRole("button", { name: r.fetch }));
      expect(await screen.findByText(`${msgs[locale].errors.marketplace.git_failed}`)).toBeTruthy();
      expect(
        screen.getByText(
          `${fill(ed.repo, { location: "github.com/acme/crm" })} · ${fill(ed.ref, { ref: "v1.0.0" })}`,
        ),
      ).toBeTruthy();
      expect(screen.queryByText(/the server refused to serve commit/)).toBeNull();
      fail = false;
      await user.click(screen.getByRole("button", { name: r.fetch }));
      await waitFor(() =>
        expect(window.location.pathname + window.location.search).toBe(
          "/admin/plugins/import?staging=st5",
        ),
      );
      expect(bodyOf(calls.filter((c) => c.method === "POST").at(-1))).toEqual({
        url: "acme/crm",
        ref: "v1.0.0",
        path: "plugins/crm",
      });
    },
  );

  it("item detail: content changed at the same version, and each version's origin", async () => {
    params.current = { itemId: ID };
    const d = en.catalog.admin.detail;
    const o = en.catalog.origin;
    const v = (version: string, over: Record<string, unknown>) => ({
      version,
      source: "git",
      sourceRef: "acme/crm",
      integrity: null,
      contentDigest: "e".repeat(64),
      sourceDetail: null,
      manifest: { name: "crm", version, publisher: "Acme", description: "" },
      size: 10,
      extensionSha256: null,
      importedAt: "2026-10-22T00:00:00.000Z",
      ...over,
    });
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, {
          item: {
            id: ID,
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
            versions: ["1.0.0", "0.9.0"],
            installs: 0,
            source: "git",
            marketplaceId: "g1",
            latestMarketplaceVersion: "1.0.0",
            newerInMarketplace: false,
            contentChanged: true,
            updatedAt: "2026-10-22T00:00:00.000Z",
            packageName: null,
            deletedAt: null,
          },
          versions: [
            v("1.0.0", {
              sourceDetail: {
                host: "github.com",
                repo: "acme/crm",
                path: ".",
                commit: "1111111222222233333334444444555555566666",
                followsBranch: false,
              },
            }),
            v("0.9.0", {
              source: "npm",
              sourceDetail: { registry: "https://registry.npmjs.org" },
            }),
          ],
          hasIcon: false,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, { offline: false, items: [GIT_SOURCE] }),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    expect(await screen.findByText(d.contentChanged)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("tab", { name: d.tabs.versions }));
    const table = screen.getByRole("table");
    expect(
      within(table).getByText(
        `${fill(o.git, { location: "github.com/acme/crm", commit: "1111111" })} · ${o.pinned}`,
      ),
    ).toBeTruthy();
    expect(
      within(table).getByText(fill(o.registry, { registry: "https://registry.npmjs.org" })),
    ).toBeTruthy();
    expect(within(table).getAllByText(en.catalog.versionSource.git).length).toBe(1);
  });

  it("catalog list: content changed is marked", async () => {
    stubApi({
      "GET /api/v1/admin/catalog/items": () =>
        json(200, {
          items: [
            {
              id: ID,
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
              source: "git",
              marketplaceId: "g1",
              latestMarketplaceVersion: "1.0.0",
              newerInMarketplace: false,
              contentChanged: true,
              componentCounts: {
                extension: 0,
                skills: 1,
                connectorTemplates: 0,
                agentTemplates: 0,
              },
              sourceFormat: "capybara",
              updatedAt: "2026-10-22T00:00:00.000Z",
            },
          ],
          nextOffset: null,
        }),
      "GET /api/v1/admin/marketplaces": () => json(200, { offline: false, items: [GIT_SOURCE] }),
    });
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const list = await screen.findByRole("table", { name: en.catalog.admin.title });
    expect(within(list).getByText(new RegExp(escapeRe(en.catalog.contentChanged)))).toBeTruthy();
  });
});

// The org plugin upgrade (its dialog and routes) is retired (ruling F2): a platform plugin moves
// with the admin platform update (admin-components.test.tsx).
describe("phase A1: the org plugin page and skill conflicts", () => {
  const DETAIL = {
    item: orgItem({
      name: "crm",
      latestVersion: "1.1.0",
      installed: { pluginInstallId: "i1", version: "1.0.0", upgradeAvailable: null },
    }),
    hasIcon: false,
    extension: null,
    templates: [],
    dependencies: [],
    skills: ["skills/notes", "skills/extra"],
    agents: [],
  };

  it("plugin page keeps one description in the heading across tabs and publisher in overview", async () => {
    params.current = { itemId: ID };
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, {
          ...DETAIL,
          item: { ...DETAIL.item, description: "Takes notes. Keeps them tidy." },
        }),
    });
    await renderItem();
    await screen.findByRole("region", { name: en.plugins.details.title });
    expect(screen.getAllByText(en.catalog.org.detail.fields.publisher)).toHaveLength(1);
    expect(outsidePath(screen.getAllByText("Acme"))).toHaveLength(1);
    expect(screen.getAllByText("Takes notes. Keeps them tidy.")).toHaveLength(1);
    cleanup();
    // The purpose stays visible above the components.
    await renderDetail({}, "components");
    await screen.findByText(en.catalog.components.skills);
    expect(screen.queryByText(en.catalog.org.detail.fields.publisher)).toBeNull();
    expect(document.querySelector('[data-part="page-header-description"]')?.textContent).toBe(
      "Takes notes. Keeps them tidy.",
    );
    expect(
      screen.queryByRole("button", { name: en.catalog.admin.review.fullDescription }),
    ).toBeNull();
  });

  it("plugin page: the plugin's agent templates are listed", async () => {
    params.current = { itemId: ID };
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, { ...DETAIL, agents: ["agents/reviewer.md", "agents/tester.md"] }),
    });
    await renderDetail({}, "components");
    const list = await screen.findByRole("list", { name: en.catalog.components.agentTemplates });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["reviewer", "tester"]);
    // the org has no tool data: no claim about the tools of the agent that dispatches it
    expect(screen.queryByText(en.catalog.components.agentToolsInherit)).toBeNull();
    expect(screen.queryByText(en.catalog.admin.review.tools)).toBeNull();
  });

  it.each(LOCALES)(
    "install wizard: a skill conflict names each skill and where it comes from (%s)",
    async (locale) => {
      params.current = { itemId: ID };
      const m = msgs[locale];
      stubApi({
        [`GET ${ORG}/catalog/${ID}`]: () =>
          json(200, { ...DETAIL, item: orgItem({ name: "crm" }), templates: [] }),
        [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
        [`PUT ${ORG}/catalog/${ID}/switch`]: () =>
          json(409, {
            error: {
              code: "plugin.skill_conflict",
              message: "x",
              details: [
                { skill: "notes", source: { kind: "org" } },
                { skill: "extra", source: { kind: "plugin", name: "other", version: "2.0.0" } },
                { skill: "more", source: { kind: "plugin", name: "legacy", version: "" } },
              ],
            },
          }),
      });
      await renderInstall({ locale });
      await screen.findByRole("button", { name: m.catalog.org.install.submit });
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: m.catalog.org.install.submit }));
      expect(await screen.findByText(`${m.errors.plugin.skill_conflict}`)).toBeTruthy();
      expect(
        screen.getByText(`${fill(m.catalog.components.skillConflictOrg, { skill: "notes" })}`),
      ).toBeTruthy();
      expect(
        screen.getByText(
          `${fill(m.catalog.components.skillConflictPlugin, { skill: "extra", plugin: "other v2.0.0" })}`,
        ),
      ).toBeTruthy();
      expect(
        screen.getByText(
          `${fill(m.catalog.components.skillConflictPlugin, { skill: "more", plugin: "legacy" })}`,
        ),
      ).toBeTruthy();
    },
  );
});

const CLAUDE_REVIEW = {
  ...REVIEW,
  name: "superpowers",
  version: "7.0.1",
  packageName: null,
  publisher: "Jesse Vincent",
  description: "Skills for coding agents",
  license: "MIT",
  extension: undefined,
  sensitive: false,
  connectorTemplates: [],
  dependencies: [],
  source: { kind: "git", ref: "https://github.com/obra/superpowers.git" },
  provenance: { checked: false, reason: "not an npm package" },
  format: "claude-code",
  repository: "https://github.com/obra/superpowers",
  licenseText: "MIT License\n\nCopyright (c) 2025 Jesse Vincent",
  skills: [
    {
      name: "using-superpowers",
      description: "Use at the start of every conversation",
      body: "# Using superpowers",
      path: "skills/using-superpowers",
      files: 3,
    },
    {
      name: "brainstorming",
      description: "Use before creative work",
      body: "# Brainstorming\n\nAsk questions first.",
      path: "skills/brainstorming",
      files: 1,
    },
  ],
  translation: {
    format: "claude-code",
    manifestPath: ".claude-plugin/plugin.json",
    sessionStart: false,
    items: [
      {
        group: "imported",
        component: "skill",
        name: "brainstorming",
        path: "skills/brainstorming",
        code: "skill_imported",
      },
      {
        group: "converted",
        component: "mcpServer",
        name: "docs",
        code: "mcp_template",
        detail: { template: "docs", auth: "none" },
      },
      {
        group: "needsInput",
        component: "mcpServer",
        name: "github",
        code: "mcp_header_variable",
        detail: { header: "Authorization", variable: "GITHUB_TOKEN" },
      },
      {
        group: "ignored",
        component: "hook",
        name: "SessionStart",
        path: "hooks/hooks.json",
        code: "hooks_not_run",
        detail: { handlers: "command" },
      },
      {
        group: "ignored",
        component: "skill",
        name: "broken",
        path: "skills/broken",
        code: "skill_invalid",
        detail: { problem: "description is required" },
      },
      {
        group: "warnings",
        component: "skill",
        name: "brainstorming",
        path: "skills/brainstorming",
        code: "skill_ignored_restrictions",
        detail: { keys: "allowed-tools" },
      },
    ],
  },
};

/** The text of a report item line. */
const itemLine = (
  locale: (typeof LOCALES)[number],
  item: { component: string; name: string; code: string; detail?: Record<string, string> },
) => {
  const tr = msgs[locale].catalog.admin.review.translation;
  return fill(tr.item, {
    component: tr.components[item.component as keyof typeof tr.components],
    name: item.name,
    reason: fill(tr.codes[item.code as keyof typeof tr.codes], item.detail ?? {}),
  });
};

describe("phase B: Claude Code plugins on the import review", () => {
  const stage = (review: Record<string, unknown>) => {
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st9");
    return stubApi({
      "GET /api/v1/admin/catalog/imports/st9": () => json(200, { stagingId: "st9", review }),
      "POST /api/v1/admin/catalog/imports/st9/confirm": () =>
        json(201, { item: { id: ID, name: "superpowers" }, deploy: null }),
    });
  };

  it.each(LOCALES)(
    "the review lists the five groups with localized reasons, the format and the repository (%s)",
    async (locale) => {
      const tr = msgs[locale].catalog.admin.review.translation;
      stage(CLAUDE_REVIEW);
      await renderRouteWithCache(importPath(), lastStubRoutes(), { locale });
      const report = await screen.findByRole("region", { name: tr.title });
      expect(screen.getByText(tr.formatClaude)).toBeTruthy();
      await userEvent.setup().click(within(report).getByRole("button", { name: tr.details }));
      const rv = msgs[locale].catalog.admin.review;
      expect(
        screen.getByText(
          fill(rv.facts.repositoryValue, { repository: "https://github.com/obra/superpowers" }),
        ),
      ).toBeTruthy();
      const count = (g: string) =>
        CLAUDE_REVIEW.translation.items.filter((i) => i.group === g).length;
      expect(
        within(report).getByText(
          fill(msgs[locale].catalog.admin.review.translationSummary, {
            imported: count("imported"),
            converted: count("converted"),
            needsInput: count("needsInput"),
            ignored: count("ignored"),
            warnings: count("warnings"),
          }),
        ),
      ).toBeTruthy();
      // the warnings stand open in the report, the other groups are in the details
      for (const g of TRANSLATION_GROUPS) {
        const items = CLAUDE_REVIEW.translation.items.filter((x) => x.group === g);
        if (g === "warnings") {
          for (const i of items) expect(within(report).getByText(itemLine(locale, i))).toBeTruthy();
          continue;
        }
        if (items.length === 0) continue;
        const region = within(report).getByRole("region", {
          name: fill(tr.groupTitle, { group: tr.groups[g], n: items.length }),
        });
        for (const i of items) {
          expect(within(region).getByText(itemLine(locale, i))).toBeTruthy();
        }
      }
      // detail the message does not name is an extra line
      expect(within(report).getByText(fill(tr.detail.handlers, { value: "command" }))).toBeTruthy();
      expect(
        within(report).getByText(fill(tr.detail.problem, { value: "description is required" })),
      ).toBeTruthy();
    },
  );

  it("an item in a group this web does not know (a newer kernel) is listed under Other, not dropped (batch-3 m7)", async () => {
    const tr = en.catalog.admin.review.translation;
    stage({
      ...CLAUDE_REVIEW,
      translation: {
        ...CLAUDE_REVIEW.translation,
        items: [
          ...CLAUDE_REVIEW.translation.items,
          { group: "future", component: "skill", name: "later", code: "future_code" },
        ],
      },
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    await userEvent
      .setup()
      .click(
        await screen.findByRole("button", { name: en.catalog.admin.review.translation.details }),
      );
    const other = await screen.findByRole("region", {
      name: fill(tr.groupTitle, { group: tr.groups.other, n: 1 }),
    });
    expect(
      within(other).getByText(
        fill(tr.item, { component: tr.components.skill, name: "later", reason: "future_code" }),
      ),
    ).toBeTruthy();
  });

  it("a SKILL.md body, description or LICENSE with bidi or control characters carries a warning line (batch-3 m9)", async () => {
    const tr = en.catalog.admin.review.translation;
    const [using, brainstorming] = CLAUDE_REVIEW.skills;
    stage({
      ...CLAUDE_REVIEW,
      licenseText: "MIT License\u202e",
      skills: [
        { ...using, body: "# Using\u2066 superpowers" },
        { ...brainstorming, description: "Use\u0007 before" },
      ],
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const r = en.catalog.admin.review;
    await screen.findByRole("button", { name: r.licenseText });
    // the license fact and each skill carry a tag; the warning lines are with the texts (the
    // license Dialog, the SKILL.md disclosure)
    expect(screen.queryByText(tr.bidiWarning)).toBeNull();
    expect(screen.getAllByText(r.hiddenCharacters)).toHaveLength(3);
    await userEvent.setup().click(screen.getByRole("button", { name: r.licenseText }));
    const dialog = await screen.findByRole("dialog", { name: tr.license });
    expect(within(dialog).getByText(tr.bidiWarning)).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
    stage(CLAUDE_REVIEW);
    await renderRouteWithCache(importPath(), lastStubRoutes());
    await screen.findByRole("button", { name: r.licenseText });
    expect(screen.queryByText(tr.bidiWarning)).toBeNull();
    expect(screen.queryByText(en.catalog.admin.review.hiddenCharacters)).toBeNull();
  });

  it("empty groups are counted in the summary and not drawn", async () => {
    const tr = en.catalog.admin.review.translation;
    stage({
      ...CLAUDE_REVIEW,
      translation: {
        ...CLAUDE_REVIEW.translation,
        items: CLAUDE_REVIEW.translation.items.slice(0, 1),
      },
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const report = await screen.findByRole("region", { name: tr.title });
    expect(
      within(report).getByText(
        fill(en.catalog.admin.review.translationSummary, {
          imported: 1,
          converted: 0,
          needsInput: 0,
          ignored: 0,
          warnings: 0,
        }),
      ),
    ).toBeTruthy();
    await userEvent.setup().click(within(report).getByRole("button", { name: tr.details }));
    expect(within(report).queryByRole("region", { name: /Warnings/ })).toBeNull();
    expect(within(report).queryByText(tr.groupNone)).toBeNull();
  });

  it("no pinned suggestions: the review offers none and the confirm never sends pinnedSuggestions", async () => {
    const calls = stage(CLAUDE_REVIEW);
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    await screen.findByRole("region", { name: en.catalog.components.skills });
    expect(screen.queryByRole("checkbox", { name: /using-superpowers|brainstorming/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: en.catalog.admin.review.confirm }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ID}`));
    expect(bodyOf(calls.find((x) => x.url.endsWith("/confirm")))).toEqual({
      reviewHash: "h1",
      scope: "optional",
    });
  });

  it("a SessionStart hook reads as the session_start_hook warning; a stored session_start_pin_hint still reads", async () => {
    const tr = en.catalog.admin.review.translation;
    stage({
      ...CLAUDE_REVIEW,
      translation: {
        ...CLAUDE_REVIEW.translation,
        sessionStart: true,
        items: [
          ...CLAUDE_REVIEW.translation.items,
          {
            group: "warnings",
            component: "hook",
            name: "SessionStart",
            path: "hooks/hooks.json",
            code: "session_start_hook",
          },
          {
            group: "warnings",
            component: "hook",
            name: "SessionStart",
            path: "hooks/hooks.json",
            code: "session_start_pin_hint",
          },
        ],
      },
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    expect(await screen.findByText(new RegExp(escapeRe(tr.codes.session_start_hook)))).toBeTruthy();
    expect(screen.getByText(new RegExp(escapeRe(tr.codes.session_start_pin_hint)))).toBeTruthy();
    expect(tr.codes.session_start_hook).toBe(
      "In Claude Code this plugin runs a SessionStart hook, which usually adds instructions (often one of its skills) at the start of every session. Capybara does not run hooks. The plugin's skills are in every agent's catalog; if an agent must always follow what the hook adds, put its gist in the agent's instructions.",
    );
  });

  it("each skill's SKILL.md opens inline; the license's 全文 opens a Dialog", async () => {
    const r = en.catalog.admin.review;
    stage(CLAUDE_REVIEW);
    await renderRouteWithCache(importPath(), lastStubRoutes());
    const user = userEvent.setup();
    const license = await screen.findByRole("button", { name: r.licenseText });
    expect(screen.queryByText(/Copyright \(c\) 2025/)).toBeNull();
    await user.click(license);
    const dialog = await screen.findByRole("dialog", { name: r.translation.license });
    expect(within(dialog).getByText(/Copyright \(c\) 2025/)).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const skill = screen.getByRole("group", { name: "brainstorming" });
    expect(screen.queryByText(/Ask questions first/)).toBeNull();
    await user.click(within(skill).getByRole("button", { name: r.skillBody }));
    expect(screen.getByText(/Ask questions first/)).toBeTruthy();
  });

  it("a truncated license says so; both manifests say the Claude one was ignored", async () => {
    const tr = en.catalog.admin.review.translation;
    stage({
      ...REVIEW,
      extension: undefined,
      sensitive: false,
      format: "capybara",
      licenseTruncated: true,
      claudeManifestIgnored: true,
    });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    expect(await screen.findByText(tr.licenseTruncated)).toBeTruthy();
    expect(screen.getByText(tr.claudeManifestIgnored)).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.catalog.admin.review.licenseText })).toBeNull();
  });

  it("a native plugin review shows no translation section", async () => {
    const tr = en.catalog.admin.review.translation;
    stage({ ...REVIEW, extension: undefined, sensitive: false, format: "capybara" });
    await renderRouteWithCache(importPath(), lastStubRoutes());
    await screen.findByRole("region", { name: en.catalog.components.skills });
    expect(screen.queryByRole("region", { name: tr.title })).toBeNull();
    expect(screen.queryByText(tr.formatClaude)).toBeNull();
  });

  it("every TranslationCode, detail key and MarketplaceSkipReason has zh and en text with its placeholders", () => {
    const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const locale of LOCALES) {
      const tr = msgs[locale].catalog.admin.review.translation as unknown as {
        codes: Record<string, string>;
        detail: Record<string, string>;
        groups: Record<string, string>;
      };
      expect(Object.keys(tr.codes).sort()).toEqual([...TRANSLATION_CODES].sort());
      for (const code of TRANSLATION_CODES) {
        expect(vars(tr.codes[code] as string), `${locale} ${code}`).toEqual(
          [...TRANSLATION_CODE_PLACEHOLDERS[code]].sort(),
        );
      }
      for (const k of TRANSLATION_DETAIL_KEYS)
        expect(vars(tr.detail[k] as string)).toEqual(["value"]);
      for (const g of TRANSLATION_GROUPS) expect(tr.groups[g]).toBeTruthy();
      const reasons = msgs[locale].catalog.admin.marketplaces.skipped.reasons as Record<
        string,
        string
      >;
      expect(Object.keys(reasons).sort()).toEqual([...MARKETPLACE_SKIP_REASONS].sort());
    }
  });
});

describe("phase B: Claude Code plugins in the catalog and marketplaces", () => {
  const claudeItemDetail = (version: Record<string, unknown> = {}) =>
    json(200, {
      item: {
        id: ID,
        name: "superpowers",
        publisher: "Jesse Vincent",
        displayName: null,
        description: "",
        scope: "optional",
        scopeOrgs: [],
        builtin: false,
        disabled: false,
        shownToOthers: true,
        enabledOrgs: 0,
        pending: false,
        latestVersion: "7.0.1",
        versions: ["7.0.1"],
        installs: 0,
        source: "git",
        marketplaceId: null,
        latestMarketplaceVersion: null,
        newerInMarketplace: false,
        contentChanged: false,
        componentCounts: { extension: 0, skills: 1, connectorTemplates: 0, agentTemplates: 0 },
        sourceFormat: "capybara",
        updatedAt: "2026-10-22T00:00:00.000Z",
        packageName: null,
        deletedAt: null,
      },
      versions: [
        {
          version: "7.0.1",
          source: "git",
          sourceRef: "obra/superpowers",
          integrity: null,
          contentDigest: "e".repeat(64),
          sourceDetail: null,
          manifest: {
            name: "superpowers",
            version: "7.0.1",
            publisher: "Jesse Vincent",
            description: "",
            skills: [{ path: "./skills/brainstorming" }],
          },
          size: 10,
          extensionSha256: null,
          importedAt: "2026-10-22T00:00:00.000Z",
          sourceFormat: "claude-code",
          translation: CLAUDE_REVIEW.translation,
          licenseText: "MIT License",
          ...version,
        },
      ],
      hasIcon: false,
    });

  it("item detail: a Claude Code version shows its format, report and license; the versions table has a format column", async () => {
    params.current = { itemId: ID };
    const tr = en.catalog.admin.review.translation;
    const d = en.catalog.admin.detail;
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => claudeItemDetail(),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const report = await screen.findByRole("region", { name: tr.title });
    await userEvent.setup().click(within(report).getByRole("button", { name: tr.details }));
    expect(
      within(report).getByText(itemLine("en", CLAUDE_REVIEW.translation.items[0] as never)),
    ).toBeTruthy();
    // the head's Claude Code chip
    expect(screen.getByText(en.catalog.admin.chips.claudeCode)).toBeTruthy();
    const user = userEvent.setup();
    // the license is a fact whose full text opens a Dialog with the text
    await user.click(screen.getByRole("button", { name: en.catalog.admin.review.licenseText }));
    expect(within(await screen.findByRole("dialog")).getByText("MIT License")).toBeTruthy();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("tab", { name: d.tabs.versions }));
    const table = screen.getByRole("table", { name: d.versionColumns.version });
    expect(within(table).getByText(d.versionColumns.format)).toBeTruthy();
    expect(within(table).getByText(d.format.claudeCode)).toBeTruthy();
  });

  it("platform package keeps a long purpose in the heading, delete in the menu and license in the facts", async () => {
    params.current = { itemId: ID };
    const tr = en.catalog.admin.review.translation;
    const d = en.catalog.admin.detail;
    const detail = (await claudeItemDetail().json()) as { item: Record<string, unknown> };
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, { ...detail, item: { ...detail.item, description: LONG } }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    await screen.findByRole("region", { name: tr.title });
    // No right inspector: the single centred column
    expect(document.querySelector(".cb-body")?.getAttribute("data-layout")).toBe("single");
    expect(document.querySelector('[data-part="page-header-description"]')?.textContent).toBe(LONG);
    const block = document.querySelector('[data-part="detail-facts"]');
    expect(block?.textContent).not.toContain("Use when a meeting ends.");
    // Keep package metadata together, with prose values and an intrinsic label column.
    expect(block?.querySelector(".cb-card")).toBeTruthy();
    const facts = block?.querySelector('[data-part="key-value"]');
    expect(facts?.getAttribute("data-variant")).toBe("facts");
    expect(facts?.getAttribute("data-columns")).toBe("2");
    expect(facts?.textContent).toContain(d.fields.publisher);
    expect(facts?.textContent).toContain(d.fields.owner);
    // 删除 is a destructive item of the head's ⋯ menu, not a button in the page
    expect(screen.queryByRole("button", { name: d.delete })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: RAW_MORE.en }));
    const del = await screen.findByRole("menuitem", { name: d.delete });
    expect(del.getAttribute("data-danger")).toBe("true");
    await user.keyboard("{Escape}");
    // The license is a fact in the KeyValue, on every tab, not a folded section at the end
    const R = en.catalog.admin.review;
    expect(facts?.textContent).toContain(R.facts.license);
    expect(screen.getByRole("button", { name: R.licenseText })).toBeTruthy();
    expect(screen.queryByRole("button", { name: tr.license })).toBeNull();
    await user.click(screen.getByRole("tab", { name: d.tabs.versions }));
    expect(screen.getByRole("button", { name: R.licenseText })).toBeTruthy();
  });

  it("item detail: a version whose LICENSE was too long to store says so (batch-3 m6)", async () => {
    params.current = { itemId: ID };
    const tr = en.catalog.admin.review.translation;
    stubApi({
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        claudeItemDetail({ licenseText: null, licenseTruncated: true }),
      "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    expect(await screen.findByText(tr.licenseTruncated)).toBeTruthy();
    expect(screen.queryByRole("button", { name: tr.license })).toBeNull();
  });
});

describe("/plugins/[itemId]/enable renders on the server (web-SSR spec §6)", () => {
  const detail = {
    item: orgItem({ name: "crm" }),
    hasIcon: false,
    extension: null,
    templates: [],
    dependencies: [],
    skills: ["skills/notes"],
    agents: [],
  };
  const routes = {
    [`GET ${ORG}/catalog/${ID}`]: () => json(200, detail),
    [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
    [`GET ${ORG}/components?itemId=${ID}`]: () => json(200, { components: [] }),
  };
  const as = (role: "member" | "admin"): Me => ({
    ...ME,
    account: { ...ME.account, isSuperAdmin: false },
    memberships: [{ ...ME.memberships[0], role } as Me["memberships"][number]],
  });

  const path = `/plugins/${ID}/enable`;

  it("a first render from the hydrated cache makes no browser read; it is a setup step", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(path, routes, { readiness: NOT_READY });
    expect(screen.getByText("notes")).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld(path, routes, `GET ${ORG}/catalog/${ID}`);
    await vi.waitFor(() => {
      if (template("WizardPage") === null) throw new Error("no page");
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    await release();
    expect(await screen.findByText("notes")).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("the org extensions failing still renders the wizard; a missing item is the not-found state", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(path, {
      ...routes,
      [`GET ${ORG}/extensions`]: () => json(503, { error: { code: "internal" } }),
    });
    expect(template("WizardPage")).not.toBeNull();
    await settle();
    // a section that failed on the first load is not read again on mount
    expect(browser).toEqual([]);
    cleanup();
    await renderRouteWithCache(path, {
      [`GET ${ORG}/catalog/${ID}`]: () => json(404, { error: { code: "catalog.not_found" } }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
      [`GET ${ORG}/components?itemId=${ID}`]: () => json(200, { components: [] }),
    });
    expect(screen.getByRole("heading", { level: 1, name: en.notFound.title })).toBeTruthy();
  });

  it("a member gets no access and nothing is read; no org renders nothing", async () => {
    const member = await renderRouteWithCache(path, routes, { me: as("member") });
    expect(new Set(member.calls.map((c) => c.url))).toEqual(
      new Set(["/api/v1/me", `${ORG}/readiness`]),
    );
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    cleanup();
    const none = await renderRouteWithCache(path, routes, { me: { ...ME, currentOrgId: null } });
    expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
  });
});

describe("/plugins and /plugins/[itemId] render on the server (web-SSR spec §6)", () => {
  const detail = {
    item: orgItem({ name: "crm" }),
    hasIcon: false,
    extension: "crm",
    templates: [],
    dependencies: [],
    skills: [],
    agents: [],
  };
  const routes = {
    [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
    [`GET ${ORG}/catalog/${ID}`]: () => json(200, detail),
    // org admins also read the extensions, the marketplace entries and the installs
    [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
    [`GET ${ORG}/connectors`]: () => json(200, { connectors: [] }),
    [`GET ${ORG}/marketplaces/entries`]: () => json(200, { items: [] }),
    [`GET ${ORG}/plugin-installs`]: () => json(200, { installs: [] }),
    // the list's sections: the default providers and the file previewers
    [`GET ${ORG}/extension-points`]: () => json(200, { points: [] }),
    [`GET ${ORG}/file-previewers`]: () => json(200, { items: [] }),
    // the plugin's components in the org
    [`GET ${ORG}/components`]: () => json(200, { components: [] }),
  };
  const GUEST: Me = {
    ...ME,
    account: { ...ME.account, isSuperAdmin: false },
    memberships: [{ ...ME.memberships[0], role: "guest" } as Me["memberships"][number]],
  };

  it("/plugins: a first render from the hydrated cache makes no browser read; it is a setup step", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/plugins", routes, { readiness: NOT_READY });
    expect(within(screen.getByRole("list", { name: en.plugins.title })).getByText("pdf-tools"));
    await settle();
    expect(browser).toEqual([]);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("/plugins: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld("/plugins", routes, `GET ${ORG}/catalog`);
    await vi.waitFor(() => {
      if (template("ListPage") === null) throw new Error("no page");
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByText("pdf-tools")).toBeNull();
    await release();
    expect(await screen.findByText("pdf-tools")).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/plugins: a guest gets no access and nothing is read; no org renders nothing", async () => {
    const guest = await renderRouteWithCache("/plugins", routes, { me: GUEST });
    expect(new Set(guest.calls.map((c) => c.url))).toEqual(
      new Set(["/api/v1/me", `${ORG}/readiness`]),
    );
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    cleanup();
    const none = await renderRouteWithCache("/plugins", routes, {
      me: { ...ME, currentOrgId: null },
    });
    expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
    expect(document.body.textContent).toBe("");
  });

  it("/plugins/<id>: a first render from the hydrated cache makes no browser read; it is a setup step", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(`/plugins/${ID}`, routes, { readiness: NOT_READY });
    expect(screen.getByRole("heading", { level: 1, name: "crm" })).toBeTruthy();
    expect(screen.getByRole("region", { name: en.plugins.bundle.title })).toBeTruthy();
    // no connector from this plugin: no the org's connectors section
    expect(
      screen.queryByRole("region", { name: en.catalog.org.detail.connectors.title }),
    ).toBeNull();
    await settle();
    expect(browser).toEqual([]);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("/plugins/<id>: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld(`/plugins/${ID}`, routes, `GET ${ORG}/catalog/${ID}`);
    await vi.waitFor(() => {
      if (template("DetailPage") === null) throw new Error("no page");
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByRole("heading", { level: 1, name: "crm" })).toBeNull();
    // one column (layout A): the plugin's switch section, the publisher and owner, then the
    // component sections; no tab row until the extension is known, no inspector
    const page = template("DetailPage") as HTMLElement;
    expect(page.querySelector('[data-part="page-tabs"]')).toBeNull();
    expect(page.querySelectorAll('[data-part="loading-inspector-row"]')).toHaveLength(0);
    const facts = page.querySelector('[data-part="loading-key-value"]');
    expect(facts?.querySelectorAll('[data-part="key-value-row"]')).toHaveLength(2);
    await release();
    expect(await screen.findByRole("heading", { level: 1, name: "crm" })).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/plugins/<id>: an item the kernel does not find is the not-found state in the shell", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache(`/plugins/${ID}`, {
      ...routes,
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(404, { error: { code: "catalog.item_not_found", message: "x" } }),
    });
    expect(screen.getByRole("heading", { level: 1, name: en.notFound.title })).toBeTruthy();
  });

  it("/plugins/<id>: a guest gets no access and nothing is read; no org renders nothing", async () => {
    const guest = await renderRouteWithCache(`/plugins/${ID}`, routes, { me: GUEST });
    expect(new Set(guest.calls.map((c) => c.url))).toEqual(
      new Set(["/api/v1/me", `${ORG}/readiness`]),
    );
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    cleanup();
    const none = await renderRouteWithCache(`/plugins/${ID}`, routes, {
      me: { ...ME, currentOrgId: null },
    });
    expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
    expect(document.body.textContent).toBe("");
  });

  it("asking for access invalidates the catalog and the item: the item is read again", async () => {
    params.current = { itemId: ID };
    const offered = orgItem({ name: "crm", scope: "named", state: "not_offered" });
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, { ...detail, extension: null, item: offered }),
      [`POST ${ORG}/catalog/${ID}/requests`]: () =>
        json(201, { request: { id: "r1" }, created: true }),
    });
    const { client } = await renderItem();
    client.setQueryData(["org", "o1", "catalog"], { items: [orgItem()] });
    await userEvent.setup().click(screen.getByRole("button", { name: en.plugins.action.request }));
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === "GET").map((c) => c.url)).toEqual([
        `${ORG}/catalog/${ID}`,
      ]),
    );
    expect(client.getQueryState(["org", "o1", "catalog"])?.isInvalidated).toBe(true);
  });
});

describe("/admin/plugins: installed, detail with scope, pending", () => {
  const P = en.catalog.admin;
  const item = (over: Record<string, unknown> = {}) => ({
    id: ID,
    name: "jina",
    publisher: "Jina AI",
    displayName: null,
    description: "Web tools",
    scope: "optional",
    scopeOrgs: [],
    builtin: false,
    disabled: false,
    shownToOthers: true,
    enabledOrgs: 3,
    pending: false,
    latestVersion: "1.2.0",
    versions: ["1.2.0"],
    installs: 3,
    source: "marketplace",
    marketplaceId: "official",
    latestMarketplaceVersion: "1.3.0",
    newerInMarketplace: true,
    contentChanged: false,
    componentCounts: { extension: 0, skills: 1, connectorTemplates: 0, agentTemplates: 0 },
    sourceFormat: "capybara",
    updatedAt: "2026-10-22T00:00:00.000Z",
    ...over,
  });
  const BUILTIN = item({
    id: "22222222-2222-4222-8222-222222222222",
    name: "openai-compatible",
    scope: "all",
    builtin: true,
    newerInMarketplace: false,
    latestMarketplaceVersion: null,
  });
  const PENDING = item({
    id: "33333333-3333-4333-8333-333333333333",
    name: "object-store-s3",
    scope: "all",
    builtin: true,
    pending: true,
    newerInMarketplace: false,
  });
  const REQUEST = {
    id: "r1",
    orgId: "o2",
    orgName: "Beta",
    kind: "access",
    item: { id: ID, name: "jina", displayName: null },
    entry: null,
    status: "pending",
    note: "We need it",
    reason: null,
    requestedBy: "a2",
    requestedByName: "Mia",
    decidedBy: null,
    decidedAt: null,
    stagingId: null,
    createdAt: "2026-10-22T00:00:00.000Z",
  };
  const ORGS = kernelPage([
    { id: "o1", slug: "acme", name: "Acme", memberCount: 3, createdAt: "2026-10-01T00:00:00Z" },
    { id: "o2", slug: "beta", name: "Beta", memberCount: 4, createdAt: "2026-10-01T00:00:00Z" },
  ]);
  const detail = (i: ReturnType<typeof item>) => ({
    item: { ...i, packageName: "@jina-ai/capybara-plugin", deletedAt: null },
    versions: [
      {
        version: i.latestVersion,
        source: "marketplace",
        sourceRef: "official",
        integrity: null,
        contentDigest: null,
        sourceDetail: null,
        manifest: {
          name: i.name,
          version: i.latestVersion,
          publisher: "Jina AI",
          description: "",
          extension: {
            entry: "dist/index.js",
            manifest: {
              name: "jina-web",
              version: "1.2.0",
              sdk: "^0.1.0",
              provides: [],
              requires: [],
              optional: [],
              permissions: { tools: ["search"] },
            },
          },
          skills: [{ path: "./skills/web-research" }],
        },
        size: 1024,
        extensionSha256: "a".repeat(64),
        importedAt: "2026-10-22T00:00:00.000Z",
      },
    ],
    hasIcon: false,
  });
  const listRoutes = {
    "GET /api/v1/admin/extensions": () => json(200, { extensions: [], drainSeconds: 30 }),
    "GET /api/v1/admin/catalog/items": () =>
      json(200, {
        items: [
          item({
            componentCounts: { extension: 1, skills: 2, connectorTemplates: 0, agentTemplates: 1 },
          }),
          BUILTIN,
          PENDING,
          item({
            id: "44444444-4444-4444-8444-444444444444",
            name: "superpowers",
            sourceFormat: "claude-code",
            newerInMarketplace: false,
          }),
        ],
        nextOffset: null,
      }),
    "GET /api/v1/admin/catalog/items?pending=true": () =>
      json(200, { items: [PENDING], nextOffset: null }),
    "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [REQUEST] }),
    "GET /api/v1/admin/marketplaces": () => json(200, SOURCES),
    "GET /api/v1/admin/orgs": () => json(200, ORGS),
    "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: ORGS.items }),
  };

  it("list: the table loads whole and pages on the client; a search goes back to page 1", async () => {
    resetNavigation("/admin/plugins");
    const items = Array.from({ length: 25 }, (_, i) =>
      item({
        id: `00000000-0000-4000-8000-0000000000${String(i + 10)}`,
        name: `plugin-${String(i + 1).padStart(2, "0")}`,
        newerInMarketplace: false,
      }),
    );
    stubApi({
      ...listRoutes,
      "GET /api/v1/admin/catalog/items": () => json(200, { items, nextOffset: null }),
    });
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const list = await screen.findByRole("table", { name: P.title });
    expect(within(list).getByText("plugin-20")).toBeTruthy();
    expect(within(list).queryByText("plugin-21")).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /next/i }));
    expect(await within(list).findByText("plugin-25")).toBeTruthy();
    expect(window.location.search).toBe("?page=2");
    await user.type(screen.getByRole("searchbox"), "plugin-2");
    await vi.waitFor(() => expect(window.location.search).toBe(""));
    // plugin-20 to plugin-25 match: one page
    expect(within(list).getByText("plugin-20")).toBeTruthy();
    expect(within(list).queryByText("plugin-01")).toBeNull();
    await user.type(screen.getByRole("searchbox"), "nomatch");
    const clear = await screen.findByRole("button", { name: en.common.paging.clearFilters });
    clear.focus();
    const matches = clear.matches.bind(clear);
    vi.spyOn(clear, "matches").mockImplementation(
      (selector) => selector === ":focus-visible" || matches(selector),
    );
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("searchbox"));
    expect(await screen.findByText("plugin-01")).toBeTruthy();
    window.history.replaceState(null, "", "/");
  });

  const pendingTab = () =>
    screen.getByRole("link", { name: new RegExp(`^${escapeRe(P.tabs.pending)}`) });

  it("pending count includes all three sources and keeps only the revision for an overlapping plugin", async () => {
    stubApi({
      ...listRoutes,
      "GET /api/v1/admin/catalog/items?pending=true": () =>
        json(200, { items: [PENDING, item({ pending: true })], nextOffset: null }),
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, {
          entries: [
            inventoryEntry("jina", "missing_grant"),
            {
              ...inventoryEntry("browser", "granted", { wouldServe: true }),
              candidate: { version: "0.1.0-rc.27", sha512: "a".repeat(128) },
            },
          ],
          missingRequired: [],
        }),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    const list = await screen.findByRole("list", { name: P.pending.listLabel });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(pendingTab().textContent).toContain(String(rows.length));
    expect(
      within(list)
        .getByRole("link", { name: P.permissionInventory.need.confirm })
        .getAttribute("href"),
    ).toBe("/admin/plugins/extensions/jina/permissions");
  });

  it("counts an unreadable candidate and offers a retry", async () => {
    stubApi({
      ...listRoutes,
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, {
          entries: [
            {
              ...inventoryEntry("republish-install", "missing_purposes", {
                missingPurposes: ["k"],
              }),
              candidate: { version: "0.1.0-rc.30", sha512: "d".repeat(128) },
            },
            {
              ...inventoryEntry("blocked-install", "missing_grant"),
              candidate: {
                version: "0.1.0-rc.29",
                sha512: "c".repeat(128),
                reviewAfterInstall: true,
              },
            },
            {
              ...inventoryEntry("browser", "granted", { wouldServe: true }),
              candidate: {
                version: "0.1.0-rc.28",
                sha512: "b".repeat(128),
                unavailable: "unreadable",
              },
            },
          ],
          missingRequired: [],
        }),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    const list = await screen.findByRole("list", { name: P.pending.listLabel });
    expect(within(list).getByText(/package temporarily unavailable/i)).toBeTruthy();
    const republish = within(list).getByText("republish-install").closest("li");
    expect(republish?.textContent).toContain("0.1.0-rc.30");
    expect(republish?.textContent).toContain(P.permissionInventory.need.confirm);
    const blocked = within(list).getByText("blocked-install").closest("li");
    expect(blocked?.textContent).toContain("0.1.0-rc.27");
    expect(blocked?.textContent).not.toContain("0.1.0-rc.29");
    expect(pendingTab().textContent).toContain(
      String(within(list).getAllByRole("listitem").length),
    );
  });

  it("pending count stays hidden until inventory arrives", async () => {
    stubApi(listRoutes);
    const { release } = await renderHeld(
      "/admin/plugins",
      lastStubRoutes(),
      "GET /api/v1/admin/extension-permissions",
    );
    await screen.findByRole("table", { name: P.title });
    expect(pendingTab().textContent).not.toMatch(/\d/);
    await release();
    await waitFor(() => expect(pendingTab().textContent).toContain("2"));
  });

  it("pending count stays hidden when inventory fails", async () => {
    stubApi({
      ...listRoutes,
      "GET /api/v1/admin/extension-permissions": () => json(500, { code: "failed" }),
    });
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    expect(pendingTab().textContent).not.toMatch(/\d/);
  });

  it("list: installed and pending counts, inventory, upload and package states", async () => {
    stubApi(listRoutes);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const list = await screen.findByRole("table", { name: P.title });
    const tabs = within(document.querySelector('[data-part="page-header-tabs"]') as HTMLElement);
    const tab = (name: string) =>
      tabs.getByRole("link", { name: new RegExp(`^${escapeRe(name)}`) });
    expect(tab(P.tabs.installed).getAttribute("href")).toBe("/admin/plugins");
    expect(tab(P.tabs.installed).getAttribute("aria-current")).toBeTruthy();
    expect(tab(P.tabs.installed).textContent).toMatch(/4/);
    expect(screen.queryByRole("link", { name: P.tabs.market })).toBeNull();
    expect(tab(P.tabs.inventory).getAttribute("href")).toBe("/admin/plugins/inventory");
    // pending items + pending requests
    expect(tab(P.tabs.pending).getAttribute("href")).toBe("/admin/plugins/pending");
    expect(tab(P.tabs.pending).textContent).toMatch(/2/);
    expect(screen.queryByRole("link", { name: P.actions.sources })).toBeNull();
    expect(screen.getByRole("link", { name: P.actions.upload }).getAttribute("href")).toBe(
      "/admin/plugins/import",
    );
    const row = (name: string) =>
      within(list).getByText(name, { exact: true }).closest("tr") as HTMLElement;
    // availability: built in, else the scope and how many orgs use it
    expect(within(row("openai-compatible")).getByText(P.chips.builtin)).toBeTruthy();
    expect(within(row("jina")).queryByText(P.chips.builtin)).toBeNull();
    expect(within(row("jina")).getByText("Organizations choose · 3 orgs using it")).toBeTruthy();
    // a builtin row: the locked switch with "Built in · locked on"
    expect(
      within(row("openai-compatible")).getByRole("switch", {
        name: fill(en.plugins.status.lockedLabel, { name: "openai-compatible" }),
      }),
    ).toHaveProperty("disabled", true);
    expect(within(row("openai-compatible")).getByText(en.plugins.status.locked)).toBeTruthy();
    expect(within(row("jina")).getByText(fill(P.state.update, { version: "v1.3.0" }))).toBeTruthy();
    // the package line: version · source · components
    expect(
      within(row("jina")).getByText(/^v1\.2\.0 · .+ · 1 extension · 2 skills · 1 agent template$/),
    ).toBeTruthy();
    expect(within(row("superpowers")).getByText(new RegExp(P.chips.claudeCode))).toBeTruthy();
    expect(within(row("jina")).queryByText(new RegExp(P.chips.claudeCode))).toBeNull();
    // permissions to confirm: first, linking to the Pending tab
    expect(
      within(row("object-store-s3"))
        .getByRole("link", { name: P.state.pending })
        .getAttribute("href"),
    ).toBe("/admin/plugins/pending");
    expect(within(list).getAllByRole("row")[1]?.textContent).toContain("object-store-s3");
  });

  it("installed plugins are one record list (ListPage + DataTable), its rows opening the plugin", async () => {
    stubApi(listRoutes);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const list = await screen.findByRole("table", { name: P.title });
    const headers = within(list)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers.slice(0, 3)).toEqual([
      en.plugins.columns.package,
      en.plugins.columns.availability,
      en.plugins.columns.status,
    ]);
    await userEvent.setup().click(within(list).getByText("jina", { exact: true }));
    expect(router.push).toHaveBeenCalledWith(
      expect.stringMatching(/^\/admin\/plugins\/[0-9a-f-]+$/),
    );
  });

  it("a super admin sees the full-access warning and one confirmation for a pending version", async () => {
    const path = `/admin/plugins/${ID}?tab=permissions`;
    window.history.replaceState(null, "", path);
    const inventory = "/api/v1/admin/extension-permissions";
    const browser = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, detail(item({ platformVersion: "1.2.0" }))),
      [`GET ${inventory}`]: () =>
        json(200, {
          entries: [
            inventoryEntry("jina-web", "realm_uncovered", {
              uncoveredForcing: { server: ["http"] },
            }),
          ],
          missingRequired: [],
        }),
    });
    const { calls } = await renderRouteWithCache(path, lastStubRoutes());
    const labels = en.packagePermissions;
    expect(await screen.findByText(labels.realms.mode["full-access"])).toBeTruthy();
    expect(screen.getByRole("link", { name: labels.grants.confirm }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/jina-web/permissions",
    );
    expect(calls.filter((c) => c.url === inventory)).toHaveLength(1);
    expect(browser.filter((c) => c.url === inventory || c.method !== "GET")).toEqual([]);
  });

  it("detail: the Organizations tab of an all-orgs plugin reads every org page by page under its own address names", async () => {
    params.current = { itemId: ID };
    window.history.replaceState(null, "", `${adminItemPath()}?orgsPage=2`);
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () =>
        json(200, detail(item({ scope: "all", enabledOrgs: 21 }))),
      "GET /api/v1/admin/orgs": (c) =>
        c.url.includes("page=2&size=20")
          ? json(200, kernelPage([ORGS.items[1]], { page: 2, total: 21 }))
          : json(200, kernelPage(ORGS.items, { total: 21 })),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: new RegExp(P.detail.tabs.scope) }));
    const table = await screen.findByRole("table", { name: P.detail.tabs.scope });
    expect(await within(table).findByText("Beta")).toBeTruthy();
    expect(calls.map((c) => c.url)).toContain("/api/v1/admin/orgs?page=2&size=20");
    // the address's own names stay; Previous goes back to page 1 under them
    await user.click(screen.getByRole("button", { name: /previous/i }));
    expect(await within(table).findByText("Acme")).toBeTruthy();
    // page 1 leaves the address; the open tab stays in it
    expect(window.location.search).toBe("?tab=scope");
    window.history.replaceState(null, "", "/");
  });

  it("detail: 设置范围 previews the affected orgs and agents, then confirms with the scopeHash", async () => {
    params.current = { itemId: ID };
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, detail(item())),
      [`POST /api/v1/admin/catalog/items/${ID}/scope/preview`]: () =>
        json(200, {
          affected: [{ orgId: "o1", orgName: "Acme", agents: [{ id: "ag1", name: "Researcher" }] }],
          needsConfig: [],
          scopeHash: "sh1",
        }),
      [`PUT /api/v1/admin/catalog/items/${ID}/scope`]: () =>
        json(200, item({ scope: "named", scopeOrgs: ["o2"] })),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    // the tabs Components / Organizations / Versions; the contents list the extension and the skill
    expect(
      await screen.findByRole("tab", { name: new RegExp(P.detail.tabs.components) }),
    ).toBeTruthy();
    expect(screen.getByRole("tab", { name: new RegExp(P.detail.tabs.scope) })).toBeTruthy();
    expect(screen.getByRole("tab", { name: new RegExp(P.detail.tabs.versions) })).toBeTruthy();
    const skills = screen.getByRole("list", { name: en.catalog.components.skills });
    expect(within(skills).getByText("web-research")).toBeTruthy();
    expect(screen.getByText("jina-web")).toBeTruthy();
    // a newer marketplace version: one 更新到 (the import review and the update preview together)
    expect(
      screen.getByRole("button", { name: fill(P.detail.actions.update, { version: "v1.3.0" }) }),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: P.detail.actions.scope }));
    const dialog = await screen.findByRole("dialog");
    await user.click(
      within(dialog).getByRole("radio", { name: new RegExp(en.catalog.scope.named) }),
    );
    await user.click(await within(dialog).findByRole("checkbox", { name: "Beta" }));
    await user.click(within(dialog).getByRole("button", { name: P.scopeDialog.next }));
    expect(await within(dialog).findByText("Acme")).toBeTruthy();
    expect(within(dialog).getByText(/Researcher/)).toBeTruthy();
    const preview = calls.find((c) => c.url.endsWith("/scope/preview"));
    expect(bodyOf(preview)).toEqual({ scope: "named", orgs: ["o2"] });
    await user.click(within(dialog).getByRole("button", { name: P.scopeDialog.confirm }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/scope"))).toBe(true),
    );
    const put = calls.find((c) => c.method === "PUT" && c.url.endsWith("/scope"));
    expect(bodyOf(put)).toEqual({ scope: "named", orgs: ["o2"], scopeHash: "sh1" });
  });

  it("detail: a scope beyond the grant links to the target permission review", async () => {
    params.current = { itemId: ID };
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, detail(item())),
      [`POST /api/v1/admin/catalog/items/${ID}/scope/preview`]: () =>
        json(200, {
          affected: [],
          needsConfig: [],
          scopeHash: "sh1",
          scopeReview: { plugin: "jina-web", approvalScope: { mode: "all" } },
        }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: P.detail.actions.scope }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: new RegExp(en.catalog.scope.all) }));
    await user.click(within(dialog).getByRole("button", { name: P.scopeDialog.next }));
    const review = await within(dialog).findByRole("link", { name: P.scopeDialog.scopeReviewLink });
    expect(review.getAttribute("href")).toBe(
      `/admin/plugins/extensions/jina-web/permissions?scope=all&back=%2Fadmin%2Fplugins%2F${ID}`,
    );
    expect(
      (within(dialog).getByRole("button", { name: P.scopeDialog.confirm }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/scope"))).toBe(false);
  });

  it("detail: a scope review required at save time replaces confirmation with a review link", async () => {
    params.current = { itemId: ID };
    stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, detail(item())),
      [`POST /api/v1/admin/catalog/items/${ID}/scope/preview`]: () =>
        json(200, { affected: [], needsConfig: [], scopeHash: "sh1" }),
      [`PUT /api/v1/admin/catalog/items/${ID}/scope`]: () =>
        json(409, {
          error: {
            code: "plugin.scope_review_required",
            message: "Review the wider scope",
            details: [{ plugin: "jina-web", approvalScope: { mode: "all", orgs: [] } }],
          },
        }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: P.detail.actions.scope }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("radio", { name: new RegExp(en.catalog.scope.all) }));
    await user.click(dialog.getByRole("button", { name: P.scopeDialog.next }));
    await user.click(await dialog.findByRole("button", { name: P.scopeDialog.confirm }));
    const review = await dialog.findByRole("link", { name: P.scopeDialog.scopeReviewLink });
    expect(review.getAttribute("href")).toBe(
      `/admin/plugins/extensions/jina-web/permissions?scope=all&back=%2Fadmin%2Fplugins%2F${ID}`,
    );
    expect(dialog.getByText(P.scopeDialog.scopeReviewRequired)).toBeTruthy();
    expect(dialog.queryByText(P.scopeDialog.stale)).toBeNull();
  });

  it("detail: a builtin plugin has the 内置 chip and no 设置范围 or 停用", async () => {
    params.current = { itemId: BUILTIN.id };
    stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${BUILTIN.id}`]: () => json(200, detail(BUILTIN)),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    expect(await screen.findByText(P.chips.builtin)).toBeTruthy();
    expect(screen.queryByRole("button", { name: P.detail.actions.scope })).toBeNull();
    expect(screen.queryByRole("button", { name: P.detail.actions.disable })).toBeNull();
  });

  it("detail: 停用 previews what it takes away and sends the hash", async () => {
    params.current = { itemId: ID };
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, detail(item())),
      [`POST /api/v1/admin/catalog/items/${ID}/scope/preview`]: () =>
        json(200, {
          affected: [{ orgId: "o1", orgName: "Acme", agents: [] }],
          needsConfig: [],
          scopeHash: "dh1",
        }),
      [`PUT /api/v1/admin/catalog/items/${ID}/disabled`]: () => json(200, item({ disabled: true })),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: P.detail.actions.disable }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Acme")).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.url.endsWith("/scope/preview")))).toEqual({
      disabled: true,
    });
    await user.click(within(dialog).getByRole("button", { name: P.disableDialog.confirm }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/disabled"))).toBe(true),
    );
    expect(bodyOf(calls.find((c) => c.url.endsWith("/disabled")))).toEqual({
      disabled: true,
      scopeHash: "dh1",
    });
  });

  it("detail: a stale 设置范围 (409 plugin.scope_stale) previews again and the second confirm sends the new hash", async () => {
    params.current = { itemId: ID };
    let n = 0;
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, detail(item())),
      [`POST /api/v1/admin/catalog/items/${ID}/scope/preview`]: () => {
        n += 1;
        return json(200, {
          affected: n === 1 ? [] : [{ orgId: "o1", orgName: "Acme", agents: [] }],
          needsConfig: [],
          scopeHash: `sh${n}`,
        });
      },
      [`PUT /api/v1/admin/catalog/items/${ID}/scope`]: (c) =>
        (bodyOf(c) as { scopeHash: string }).scopeHash === "sh1"
          ? json(409, { error: { code: "plugin.scope_stale", message: "stale" } })
          : json(200, item({ scope: "all" })),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: P.detail.actions.scope }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: new RegExp(en.catalog.scope.all) }));
    await user.click(within(dialog).getByRole("button", { name: P.scopeDialog.next }));
    await user.click(await within(dialog).findByRole("button", { name: P.scopeDialog.confirm }));
    expect(await within(dialog).findByText(P.scopeDialog.stale)).toBeTruthy();
    expect(await within(dialog).findByText("Acme")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: P.scopeDialog.confirm }));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === "PUT").map((c) => bodyOf(c) as { scopeHash: string }),
      ).toEqual([
        { scope: "all", scopeHash: "sh1" },
        { scope: "all", scopeHash: "sh2" },
      ]),
    );
  });

  it("detail: a stale 停用 (409 plugin.scope_stale) previews again and the second confirm sends the new hash", async () => {
    params.current = { itemId: ID };
    let n = 0;
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, detail(item())),
      [`POST /api/v1/admin/catalog/items/${ID}/scope/preview`]: () => {
        n += 1;
        return json(200, {
          affected: n === 1 ? [] : [{ orgId: "o1", orgName: "Acme", agents: [] }],
          needsConfig: [],
          scopeHash: `dh${n}`,
        });
      },
      [`PUT /api/v1/admin/catalog/items/${ID}/disabled`]: (c) =>
        (bodyOf(c) as { scopeHash: string }).scopeHash === "dh1"
          ? json(409, { error: { code: "plugin.scope_stale", message: "stale" } })
          : json(200, item({ disabled: true })),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: P.detail.actions.disable }));
    const dialog = await screen.findByRole("dialog");
    const confirm = () => within(dialog).getByRole("button", { name: P.disableDialog.confirm });
    await waitFor(() => expect((confirm() as HTMLButtonElement).disabled).toBe(false));
    await user.click(confirm());
    expect(await within(dialog).findByText(P.scopeDialog.stale)).toBeTruthy();
    expect(await within(dialog).findByText("Acme")).toBeTruthy();
    await user.click(confirm());
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === "PUT").map((c) => bodyOf(c) as { scopeHash: string }),
      ).toEqual([
        { disabled: true, scopeHash: "dh1" },
        { disabled: true, scopeHash: "dh2" },
      ]),
    );
  });

  it("detail: when only 对其他组织显示 changes the scope is not sent again", async () => {
    params.current = { itemId: ID };
    const named = item({ scope: "named", scopeOrgs: ["o2"], shownToOthers: true });
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, detail(named)),
      [`POST /api/v1/admin/catalog/items/${ID}/scope/preview`]: () =>
        json(200, { affected: [], needsConfig: [], scopeHash: "s0" }),
      [`PUT /api/v1/admin/catalog/items/${ID}/shown`]: () =>
        json(200, { ...named, shownToOthers: false }),
    });
    await renderRouteWithCache(adminItemPath(), lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: P.detail.actions.scope }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("switch", { name: P.scopeDialog.shown }));
    await user.click(within(dialog).getByRole("button", { name: P.scopeDialog.next }));
    await user.click(await within(dialog).findByRole("button", { name: P.scopeDialog.confirm }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/shown"))).toBe(true));
    expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/scope"))).toBe(false);
    expect(bodyOf(calls.find((c) => c.url.endsWith("/shown")))).toEqual({ shownToOthers: false });
  });

  it.each([
    { source: "install", suffix: "/permissions" },
    { source: "config", suffix: "" },
  ])(
    "pending: extensions waiting to run link to their $source approval flow",
    async ({ source, suffix }) => {
      stubApi({
        ...listRoutes,
        "GET /api/v1/admin/extensions": () =>
          json(200, {
            extensions: [{ name: PENDING.name, source, desired: { state: "enabled" } }],
            drainSeconds: 30,
          }),
      });
      await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
      const review = await screen.findByRole("link", { name: P.pending.review });
      expect(review.getAttribute("href")).toBe(
        `/admin/plugins/extensions/object-store-s3${suffix}`,
      );
    },
  );

  const pendingReview = (display: Record<string, unknown> = {}) => ({
    revision: { version: "1.0.0", sha512: "s".repeat(128) },
    review: {
      hash: "permission-review",
      acknowledge: ["server"],
      display: {
        rows: [],
        missingPurposes: [],
        unknownKeys: [],
        removed: [],
        execution: { realms: { server: ["host.no-isolation"] }, server: "full-access" },
        approvalScope: { mode: "optional", orgs: [] },
        publisher: { evidence: "none" },
        previous: null,
        ...display,
      },
    },
  });

  it("pending: confirming permissions sends the reviewed revision and realms; rejecting a request sends the reason", async () => {
    const calls = stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${PENDING.id}/permission-review`]: () =>
        json(200, pendingReview()),
      [`POST /api/v1/admin/catalog/items/${PENDING.id}/confirm`]: () =>
        json(200, { ...PENDING, pending: false }),
      "POST /api/v1/admin/catalog/requests/r1/decide": () =>
        json(200, { request: { ...REQUEST, status: "rejected" } }),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    const user = userEvent.setup();
    const list = await screen.findByRole("list", { name: P.pending.listLabel });
    const s3 = within(list).getByText("object-store-s3").closest("li") as HTMLElement;
    await user.click(within(s3).getByRole("button", { name: P.pending.review }));
    const dialog = await screen.findByRole("dialog");
    const consent = await within(dialog).findByRole("checkbox");
    const confirm = within(dialog).getByRole("button", {
      name: P.pending.confirm,
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await user.click(consent);
    const inventoryReads = () =>
      calls.filter((c) => c.url.endsWith("/extension-permissions")).length;
    const before = inventoryReads();
    await user.click(confirm);
    await waitFor(() => expect(inventoryReads()).toBeGreaterThan(before));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/confirm"))).toBe(true));
    expect(bodyOf(calls.find((c) => c.url.endsWith("/confirm")))).toEqual({
      revision: { version: "1.0.0", sha512: "s".repeat(128) },
      reviewHash: "permission-review",
      fullAccessAcknowledgement: { reviewHash: "permission-review", realms: ["server"] },
    });
    const req = within(list).getByText(/Beta/).closest("li") as HTMLElement;
    await user.click(within(req).getByRole("button", { name: P.pending.reject }));
    const reject = await screen.findByRole("dialog");
    await user.type(within(reject).getByRole("textbox"), "Not now");
    await user.click(within(reject).getByRole("button", { name: P.pending.reject }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/decide"))).toBe(true));
    expect(bodyOf(calls.find((c) => c.url.endsWith("/decide")))).toEqual({
      approve: false,
      reason: "Not now",
    });
  });

  it("pending: raw egress shows its own sensitive reason and the declared purpose", async () => {
    const rawEgress = pendingReview({
      rows: [
        {
          key: "permissions.fullaccess.rawegress",
          zh: "WebSocket 长连接",
          en: "WebSocket long connection",
          risk: "fullAccess",
          reason: "raw_egress",
          change: "added",
        },
      ],
    });
    stubApi({
      ...listRoutes,
      [`GET /api/v1/admin/catalog/items/${PENDING.id}/permission-review`]: () =>
        json(200, rawEgress),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    const user = userEvent.setup();
    const list = await screen.findByRole("list", { name: P.pending.listLabel });
    const s3 = within(list).getByText("object-store-s3").closest("li") as HTMLElement;
    await user.click(within(s3).getByRole("button", { name: P.pending.review }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("WebSocket long connection")).toBeTruthy();
  });

  it("import review: a staging prepared for an org's request defaults to 指定组织 = that org; a lower version says it only joins the catalog", async () => {
    window.history.replaceState(null, "", "/admin/plugins/import?staging=st8");
    const calls = stubApi({
      ...listRoutes,
      "GET /api/v1/admin/catalog/requests": () =>
        json(200, {
          requests: [
            {
              ...REQUEST,
              kind: "import",
              item: null,
              entry: { marketplaceId: "official", name: "crm", version: "1.0.0" },
              stagingId: "st8",
            },
          ],
        }),
      "GET /api/v1/admin/catalog/imports/st8": () =>
        json(200, {
          stagingId: "st8",
          review: {
            ...REVIEW,
            sensitive: false,
            extension: extension({
              action: "keep",
              olderThanDeployed: true,
              sensitive: false,
              permissions: [],
            }),
          },
        }),
      "POST /api/v1/admin/catalog/imports/st8/confirm": () =>
        json(200, { item: item({ name: "crm" }), deploy: null }),
    });
    const { client } = await renderRouteWithCache(importPath(), lastStubRoutes());
    // the head's pending list as the nav would have it
    await client.prefetchQuery({
      queryKey: ["deployment", "catalogPending"],
      queryFn: () => ({ items: [], nextOffset: null }),
    });
    const user = userEvent.setup();
    await screen.findByRole("button", { name: P.review.confirm });
    expect(screen.getByText(P.review.olderThanDeployed)).toBeTruthy();
    expect(screen.getByText(fill(P.review.requestDefault, { org: "Beta" }))).toBeTruthy();
    const named = screen.getByRole("radio", { name: new RegExp(en.catalog.scope.named) });
    expect((named as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Beta" }) as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole("button", { name: P.review.confirm }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/st8/confirm"))).toBe(true));
    expect(bodyOf(calls.find((c) => c.url.endsWith("/st8/confirm")))).toMatchObject({
      scope: "named",
      orgs: ["o2"],
    });
    // the request it answered leaves 待确认 (and the nav count): both lists are invalidated
    await waitFor(() => {
      const after = calls.slice(calls.findIndex((c) => c.url.endsWith("/st8/confirm")));
      // read on this page: read again
      expect(after.map((c) => c.url)).toContain("/api/v1/admin/catalog/requests?status=pending");
      // not shown here: marked stale
      expect(client.getQueryState(["deployment", "catalogPending"])?.isInvalidated).toBe(true);
    });
  });

  it("pending: a blocked request links to its scope review and back to the request list", async () => {
    let reviewed = false;
    const calls = stubApi({
      ...listRoutes,
      "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [REQUEST] }),
      "POST /api/v1/admin/catalog/requests/r1/decide": () =>
        reviewed
          ? json(200, { request: { ...REQUEST, status: "approved" } })
          : json(409, {
              error: {
                code: "plugin.scope_review_required",
                message: "Review the wider scope",
                details: [{ plugin: "jina", approvalScope: { mode: "named", orgs: ["o2", "o1"] } }],
              },
            }),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: P.pending.approve }));
    const review = await screen.findByRole("link", { name: P.scopeDialog.scopeReviewLink });
    expect(review.getAttribute("href")).toBe(
      "/admin/plugins/extensions/jina/permissions?scope=named&orgs=o1&orgs=o2&back=%2Fadmin%2Fplugins%2Fpending",
    );
    expect(screen.getByText(P.pending.reviewRequired)).toBeTruthy();
    reviewed = true;
    const row = review.closest("li");
    if (!row) throw new Error("Missing the request row");
    await user.click(within(row).getByRole("button", { name: en.common.moreActions }));
    await user.click(await screen.findByRole("menuitem", { name: P.pending.approve }));
    expect(calls.filter((call) => call.url.endsWith("/decide")).map(bodyOf)).toEqual([
      { approve: true },
      { approve: true },
    ]);
  });

  it("pending: approving an import request opens the import review of its staging", async () => {
    const importRequest = {
      ...REQUEST,
      kind: "import",
      item: null,
      entry: { marketplaceId: "official", name: "slack", version: "0.4.0" },
    };
    stubApi({
      ...listRoutes,
      "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [importRequest] }),
      "POST /api/v1/admin/catalog/requests/r1/decide": () =>
        json(200, {
          request: importRequest,
          import: { stagingId: "st7", review: REVIEW, permissionsMismatch: null },
        }),
    });
    await renderRouteWithCache("/admin/plugins/pending", lastStubRoutes());
    const list = await screen.findByRole("list", { name: P.pending.listLabel });
    const req = within(list).getByText(/slack/).closest("li") as HTMLElement;
    await userEvent.setup().click(within(req).getByRole("button", { name: P.pending.approve }));
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/admin/plugins/import?staging=st7"),
    );
  });
});

/** The card whose name is exactly `name`, or null. */
const cardName = (name: string) =>
  [...document.querySelectorAll('[data-part="object-card-name"]')].find(
    (e) => e.textContent === name,
  ) ?? null;

describe("/plugins: cards without a configure action, market source filter", () => {
  it("a plugin whose extension needs configuration has no configure button on its card, only Fix linking to its extension page", async () => {
    const p = en.plugins;
    const ext = (itemId: string, name: string) => ({
      plugin: name,
      version: "1.0.0",
      enabled: true,
      configurable: true,
      permissions: [],
      provides: [],
      overrideState: "following",
      needsConfig: true,
      catalogItem: { itemId, scope: "optional" },
      canonicalItemId: itemId,
      switchable: true,
      pluginUsable: true,
    });
    stubApi({
      [`GET ${ORG}/catalog`]: () =>
        json(200, {
          items: [
            orgItem({
              id: "i",
              name: "cfg-on",
              state: "on",
              installed: { pluginInstallId: "i2", version: "1.0.0", upgradeAvailable: null },
              componentCounts: {
                extension: 1,
                skills: 0,
                connectorTemplates: 0,
                agentTemplates: 0,
              },
            }),
            orgItem({
              id: "g",
              name: "needs",
              state: "needs_config",
              installed: { pluginInstallId: "i3", version: "1.0.0", upgradeAvailable: null },
              componentCounts: {
                extension: 1,
                skills: 0,
                connectorTemplates: 1,
                agentTemplates: 0,
              },
            }),
          ],
        }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, { extensions: [ext("i", "cfg-on"), ext("g", "needs")] }),
    });
    await renderPlugins({ locale: "en" });
    const list = await screen.findByRole("list", { name: p.title });
    for (const [name, id] of [
      ["cfg-on", "i"],
      ["needs", "g"],
    ] as const) {
      const card = cardOf(list, name);
      expect(within(card).queryAllByRole("button")).toEqual([]);
      expect(within(card).getByText(p.status.needsConfig)).toBeTruthy();
      // the name opens the plugin; the one action is Fix, on the extension's page
      const links = within(card).getAllByRole("link");
      expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
        [name, `/plugins/${id}`],
        [p.action.fix, `/plugins/extensions/${name}`],
      ]);
    }
  });

  it("the org market filters by source derived from the entries", async () => {
    const p = en.plugins;
    const entry = (sourceId: string, sourceName: string, name: string) => ({
      sourceId,
      sourceName,
      name,
      version: "1.0.0",
      summary: { en: name },
      minKernel: null,
      homepage: null,
      permissions: null,
      source: { npm: { package: `@x/${name}`, version: "1.0.0", integrity: "sha512-x" } },
      compatible: true,
      importable: true,
      adopted: null,
      newerAvailable: false,
      contentChanged: false,
    });
    const all = [
      entry("src-off", "Official", "jina"),
      entry("src-obra", "Superpowers (obra)", "brainstorm"),
    ];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const calls = stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
      [`GET ${ORG}/marketplaces/entries`]: async (req: { url: string }) => {
        const id = new URL(req.url, "http://x").searchParams.get("sourceId");
        if (id === null) return json(200, { items: all });
        await gate;
        return json(200, { items: all.filter((e) => e.sourceId === id) });
      },
    });
    await renderDiscovery({ locale: "en" });
    const user = userEvent.setup();

    await screen.findByRole("list", { name: p.market.title });
    // the all-sources option first, then the sources by name
    const radios = (await screen.findAllByRole("radio")).map((r) => r.textContent);
    expect(radios).toEqual([p.market.allSources, "Official", "Superpowers (obra)"]);
    await user.click(screen.getByRole("radio", { name: "Superpowers (obra)" }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("sourceId=src-obra"))).toBe(true));
    // Before the filtered response nothing of the unfiltered list shows
    expect(cardName("jina")).toBeNull();
    expect(cardName("brainstorm")).toBeNull();
    release();
    await waitFor(() => expect(cardName("brainstorm")).not.toBeNull());
    expect(cardName("jina")).toBeNull();
  });

  it("a failed source read shows the error, never the unfiltered list", async () => {
    const p = en.plugins;
    const entry = (sourceId: string, sourceName: string, name: string) => ({
      sourceId,
      sourceName,
      name,
      version: "1.0.0",
      summary: { en: name },
      minKernel: null,
      homepage: null,
      permissions: null,
      source: { npm: { package: `@x/${name}`, version: "1.0.0", integrity: "sha512-x" } },
      compatible: true,
      importable: true,
      adopted: null,
      newerAvailable: false,
      contentChanged: false,
    });
    const all = [entry("src-off", "Official", "jina"), entry("src-obra", "Obra", "brainstorm")];
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [orgItem()] }),
      [`GET ${ORG}/marketplaces/entries`]: (req: { url: string }) =>
        req.url.includes("sourceId=")
          ? json(500, { error: { code: "internal", message: "boom" } })
          : json(200, { items: all }),
    });
    await renderDiscovery({ locale: "en" });
    const user = userEvent.setup();

    await screen.findByRole("list", { name: p.market.title });
    await user.click(screen.getByRole("radio", { name: "Obra" }));
    await waitFor(() => expect(cardName("jina")).toBeNull());
    expect(cardName("brainstorm")).toBeNull();
    expect(await screen.findByText(/boom|went wrong|error/i)).toBeTruthy();
  });
});

describe("dev catalog: the Plugins surface's detail pages draw from the seeded cache", () => {
  it.each([
    ["plugin", "region", en.plugins.bundle.title],
    ["extension", "region", en.plugins.extensionTab.status.title],
    ["deployment-extension", "region", en.extensionCapability.title["identity-source"]],
  ] as const)("pages/org-%s", async (page, role, name) => {
    const { AdminPageCatalog } = await import("../src/dev/catalog/admin-pages");
    const calls = expectNoFirstPaintFetch();
    renderPage(<AdminPageCatalog page={page} />, { locale: "en" });
    expect(await screen.findByRole(role, { name })).toBeTruthy();
    expect(template("DetailPage")).not.toBeNull();
    // everything the page draws is in the seeded cache
    expect(calls).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it.each([
    ["plugin", en.plugins.bundle.title],
    ["extension", en.extensionCapability.title.channel],
  ] as const)("pages/member-%s: a member's read-only view, no switch", async (page, name) => {
    const { MemberPageCatalog } = await import("../src/dev/catalog/member-pages");
    const calls = expectNoFirstPaintFetch();
    renderPage(<MemberPageCatalog page={page} />, { locale: "en" });
    expect(await screen.findByRole("region", { name })).toBeTruthy();
    expect(template("DetailPage")).not.toBeNull();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(calls).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });
});

it("shows the reviewed platform default even when a tool registered ask with a silent grant", async () => {
  renderPage(<SuperAdminPageCatalog page="plugin-permissions" />, { locale: "en" });
  const group = await screen.findByRole("region", { name: en.packagePermissions.declared.title });
  for (const [tool, status] of [
    ["list_models", en.packagePermissions.toolSilent],
    ["inspect_model", en.packagePermissions.toolAsksEachTime],
    ["refresh_models", en.packagePermissions.toolAsksEachTime],
  ] as const) {
    expect(within(group).getByText(tool).parentElement?.textContent).toContain(status);
  }
});
