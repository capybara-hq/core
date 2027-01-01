import { formSectionLayout } from "@capybara-hq/design";
// The admin console reads from the query cache the layout prefetched (web query cache spec §3):
// first paint complete without a browser read, the loading state on an empty cache, the
// super-admin gate (only the session is read below it), R5's failures and the mutations'
// cache updates.
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { bodyOf, json, kernelPage, noContent, stubApi } from "./support/api";
import { openUpdateDetails } from "./support/consent";
import { resetNavigation, router } from "./support/navigation";
import {
  hydrateRouteWithCache,
  renderRouteEmptyCache,
  renderRouteWithCache,
} from "./support/query";
import { ME } from "./support/render";
import { expectNoFirstPaintFetch, type Routes } from "./support/server";
import { stubInView, stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const T = "2026-10-19T12:00:00.000Z";
const NOT_ADMIN = { ...ME, account: { ...ME.account, isSuperAdmin: false } };
const failing = () => json(500, { error: { code: "internal", message: "x" } });
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const noAccess = () => template("StatusPage")?.getAttribute("data-kind") === "no-access";

const ACCOUNT = (id: string, name: string) => ({
  id,
  displayName: name,
  email: null,
  status: "active",
  isSuperAdmin: id === "a1",
  createdAt: T,
});
const SETTINGS = {
  orgCreation: "anyone",
  runConcurrencyOverrides: { o2: 3 },
  priceCurrency: "USD",
  sandboxLimitOverrides: {},
  customConnectors: "allow",
  customSkills: "allow",
  devicesNetwork: {
    mode: "allowlist",
    hosts: [],
    sources: { mode: "default", hosts: "default" },
    locked: { mode: false, hosts: false },
  },
};

const SHA = "a".repeat(64);
const ext = (over: Record<string, unknown> = {}) => ({
  name: "demo",
  provides: [],
  version: "1.0.0",
  source: "install",
  sha256: SHA,
  status: "disabled",
  desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
  replicas: [],
  permissions: [],
  added: [],
  addedItems: [],
  warnings: [],
  removed: [],
  reviewHash: "0123456789abcdef",
  sensitive: false,
  configurable: true,
  configValid: true,
  removable: true,
  required: false,
  installSource: "file",
  ...over,
});
const CONFIG = {
  plugin: "demo",
  version: "1.0.0",
  configurable: true,
  schema: { type: "object", properties: { region: { type: "string" } } },
  fields: [
    { path: "region", secret: false, hot: false, source: "file", readonly: true, value: "eu-1" },
  ],
  valid: true,
  validated: true,
  issues: [],
};

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const catalogItem = (over: Record<string, unknown> = {}) => ({
  id: ITEM_ID,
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
  installs: 2,
  source: "marketplace",
  marketplaceId: "official",
  latestMarketplaceVersion: "1.0.0",
  newerInMarketplace: false,
  contentChanged: false,
  componentCounts: { extension: 0, skills: 1, connectorTemplates: 0, agentTemplates: 0 },
  sourceFormat: "capybara",
  updatedAt: T,
  ...over,
});
const MARKETPLACE = {
  id: "official",
  name: "Capybara official marketplace",
  url: "https://example.com/index.json",
  mirrors: [],
  builtin: true,
  enabled: true,
  disabledByConfig: false,
  hasToken: false,
  lastRefreshedAt: null,
  lastStatus: "never",
  lastError: null,
  entryCount: 1,
};
const ENTRY = {
  sourceId: "official",
  sourceName: "Official",
  name: "crm",
  version: "1.0.0",
  summary: { en: "CRM plugin" },
  minKernel: null,
  homepage: null,
  permissions: null,
  source: {
    npm: { package: "@acme/plugin-crm", version: "1.0.0", integrity: `sha512-${"a".repeat(86)}==` },
  },
  compatible: true,
  importable: true,
  adopted: null,
  newerAvailable: false,
  contentChanged: false,
};
const PREPARED = {
  stagingId: "st1",
  permissionsMismatch: null,
  review: {
    name: "crm",
    version: "1.0.0",
    packageName: "@acme/plugin-crm",
    publisher: "Acme",
    description: "CRM plugin",
    connectorTemplates: [],
    skills: [],
    agents: [],
    dependencies: [],
    source: { kind: "npm", ref: "@acme/plugin-crm@1.0.0" },
    provenance: { checked: false, reason: "none" },
    contentDigest: "d".repeat(64),
    sensitive: false,
    reviewHash: "h1",
  },
};

const ROUTES: Routes = {
  "GET /api/v1/admin/components?kind=skill": () => json(200, { components: [] }),
  "GET /api/v1/admin/components?kind=connector_template": () => json(200, { components: [] }),
  "GET /api/v1/admin/components?kind=agent_template": () => json(200, { components: [] }),
  "GET /api/v1/admin/catalog/items": () => json(200, { items: [catalogItem()], nextOffset: null }),
  "GET /api/v1/admin/catalog/items?pending=true": () => json(200, { items: [], nextOffset: null }),
  [`GET /api/v1/admin/catalog/items/${ITEM_ID}`]: () =>
    json(200, {
      item: { ...catalogItem(), packageName: null, deletedAt: null },
      versions: [
        {
          version: "1.0.0",
          source: "file",
          sourceRef: "upload",
          integrity: null,
          contentDigest: null,
          sourceDetail: null,
          manifest: {
            name: "crm",
            version: "1.0.0",
            publisher: "Acme",
            description: "CRM plugin",
            dependencies: [{ name: "crm-core", version: "^1.0.0" }],
          },
          size: 1024,
          extensionSha256: null,
          importedAt: T,
        },
      ],
      hasIcon: false,
    }),
  "GET /api/v1/admin/extension-permissions": () => json(200, { entries: [], missingRequired: [] }),
  "GET /api/v1/admin/catalog/requests": () =>
    json(200, {
      requests: [
        {
          id: "r1",
          orgId: "o1",
          orgName: "Acme",
          item: { id: ITEM_ID, name: "crm", displayName: null },
          kind: "access",
          entry: null,
          status: "pending",
          note: "",
          reason: null,
          requestedBy: "a2",
          requestedByName: "Mia",
          decidedBy: null,
          decidedAt: null,
          stagingId: null,
          createdAt: T,
        },
      ],
    }),
  "GET /api/v1/admin/marketplaces": () => json(200, { items: [MARKETPLACE], offline: false }),
  "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [ENTRY] }),
  "GET /api/v1/admin/catalog/imports/st1": () => json(200, PREPARED),
  // the staged crm is installed: its review is the update's, prefetched with its preview
  "GET /api/v1/admin/catalog/imports/st1/update-preview": () =>
    json(200, {
      itemId: ITEM_ID,
      name: "crm",
      from: "1.0.0",
      to: "1.1.0",
      components: [],
      extension: null,
      connectorOrgs: [],
      scopeInstalls: [],
      diffHash: "d".repeat(64),
    }),
  "GET /api/v1/admin/extensions": () => json(200, { extensions: [ext()], drainSeconds: 45 }),
  "GET /api/v1/admin/extensions/counts/orgs": () =>
    json(200, { counts: [{ name: "demo", enabledOrgs: 1 }] }),
  "GET /api/v1/admin/extensions/demo/config": () => json(200, CONFIG),
  "GET /api/v1/admin/extension-permissions/demo/kills": () => json(200, { kills: [] }),
  "GET /api/v1/admin/extensions/demo/guides": () => json(200, { guides: [] }),
  "GET /api/v1/admin/inbox": () =>
    json(200, {
      items: [
        {
          type: "scope_sync_failed",
          id: `${ITEM_ID}/o2`,
          createdAt: T,
          failure: {
            item: { id: ITEM_ID, name: "crm", displayName: null },
            org: { id: "o2", name: "Beta" },
            op: "install",
            code: "plugin.skill_conflict",
            message: "A skill named pdf already exists",
            failedAt: T,
          },
        },
      ],
      truncated: false,
      total: 1,
      byType: {
        catalog_request: 0,
        permission_confirmation: 0,
        scope_sync_failed: 1,
        extension_disabled: 0,
        ownership_transferred: 0,
      },
    }),
  "GET /api/v1/admin/inbox/count": () => json(200, { total: 2 }),
  "GET /api/v1/admin/overview": () => json(200, { orgs: 2, accounts: 7, attentionTotal: 3 }),
  "GET /api/v1/admin/overview/attention": () =>
    json(200, {
      extensions: [],
      updates: [
        {
          itemId: ITEM_ID,
          name: "crm",
          displayName: null,
          icon: null,
          version: "1.0.0",
          marketplaceVersion: "1.1.0",
          marketplaceId: "official",
          marketplaceName: "Capybara Official",
        },
      ],
      providers: [],
      outbox: [],
      queue: [],
      more: { extensions: 0, updates: 0, providers: 0, outbox: 0, queue: 0 },
      unavailable: [],
    }),
  "GET /api/v1/admin/overview/usage": () =>
    json(200, {
      from: "2026-11-03T16:00:00.000Z",
      to: "2026-11-10T16:00:00.000Z",
      tz: "Asia/Shanghai",
      days: ["04", "05", "06", "07", "08", "09", "10"].map((d, i) => ({
        date: `2026-11-${d}`,
        runs: 10 + i,
        tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, embedding: 0 },
        images: 0,
        cost: { amounts: { USD: "0.25" }, unpricedTokens: 0, historicalUnknownTokens: 0 },
      })),
      cost: { amounts: { USD: "1.75" }, unpricedTokens: 0, historicalUnknownTokens: 0 },
      orgs: [
        {
          orgId: "o1",
          name: "Acme",
          runs: 91,
          tokens: 8400,
          cost: { amounts: { USD: "1.75" }, unpricedTokens: 0, historicalUnknownTokens: 0 },
        },
      ],
      otherOrgs: {
        count: 0,
        runs: 0,
        tokens: 0,
        images: 0,
        cost: { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 0 },
      },
    }),
  "GET /api/v1/admin/extension-isolation": () => json(200, { state: "not_configured" }),
  "GET /api/v1/admin/overview/health": () =>
    json(200, {
      kernel: { version: "0.1.0" },
      replicas: [
        {
          id: "r1",
          roles: ["api", "worker", "gateway"],
          version: "0.1.0",
          startedAt: T,
          httpReplicaId: null,
        },
      ],
      roles: { api: 1, worker: 1, gateway: 1 },
      queues: [
        {
          name: "cap-kernel-runs",
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          failedLastDay: 0,
        },
      ],
      channels: { online: 0, offline: 0, webhook: 0, disabled: 0, error: 0 },
      devices: { online: 0, dialIn: 0, byProvider: [] },
      sandboxes: { running: 0, suspended: 0, byProvider: [] },
      unavailable: [],
    }),
  "GET /api/v1/admin/audit": () =>
    json(200, {
      items: [
        {
          id: "5",
          at: T,
          actor: { id: "a1", name: "Grant", email: null },
          viaToken: false,
          viaAgent: false,
          action: "marketplace.added",
          target: "official",
          targetLabel: null,
          targetDeleted: false,
        },
      ],
      page: 1,
      size: 20,
      total: 1,
      totalCapped: false,
      asOf: "5",
      newer: 0,
    }),
  "GET /api/v1/admin/accounts": () =>
    json(200, kernelPage([ACCOUNT("a1", "Grant"), ACCOUNT("a2", "Alice")], { total: 21 })),
  "GET /api/v1/admin/orgs/directory": () =>
    json(200, { orgs: [{ id: "o2", slug: "beta", name: "Beta" }] }),
  "GET /api/v1/admin/orgs": () =>
    json(
      200,
      kernelPage([{ id: "o2", slug: "beta", name: "Beta", memberCount: 4, createdAt: T }], {
        limitDefaults: {
          runConcurrency: 10,
          sandbox: { cpu: 1, memoryMb: 2048 },
          subagents: {
            maxDepth: 3,
            maxConcurrentPerConversation: 4,
            maxDispatchesPerRun: 50,
            maxTokensPerRun: 5_000_000,
          },
        },
      }),
    ),
  "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
  "GET /api/v1/platform/theme": () => json(200, null),
  "GET /api/v1/admin/settings": () => json(200, SETTINGS),
  "GET /api/v1/admin/login-sources": () => json(200, { items: [] }),
  "GET /api/v1/admin/ui/arrangement": () => json(200, { slots: [] }),
  // 外观: the themes and the current org's
  "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
  "GET /api/v1/orgs/o1/themes": () =>
    json(200, { themes: [], resolved: null, org: { id: null, personal: "allowed" } }),
  "GET /api/v1/admin/capability-availability/model-provider": () => json(200, { providers: [] }),
  "GET /api/v1/admin/models": () => json(200, { providers: [], prices: [], currency: "EUR" }),
  "GET /api/v1/admin/model-purposes": () => json(200, { purposes: [] }),
};

beforeEach(() => {
  resetNavigation("/admin");
});
afterEach(cleanup);

const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

/** An empty-cache client navigation to `path` whose `held` read answers only on `release()`. */
async function renderHeld(
  path: string,
  held: string,
  routes: Routes = ROUTES,
  opts: Parameters<typeof renderRouteEmptyCache>[2] = {},
) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const answer = routes[held];
  if (answer === undefined) throw new Error(`no route ${held}`);
  const r = await renderRouteEmptyCache(
    path,
    {
      ...routes,
      [held]: async (c) => {
        await gate;
        return answer(c);
      },
    },
    opts,
  );
  return { ...r, release: () => act(async () => release()) };
}

/** The template `name` is drawn busy and `text` (from the data) is not there yet. */
async function expectLoading(name: string, text: string) {
  await vi.waitFor(() => {
    if (template(name) === null) throw new Error("no page");
  });
  expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
  expect(screen.queryByText(text)).toBeNull();
}

describe("first paint comes from the hydrated cache (no browser read)", () => {
  it("/admin: the numbers, the inbox counts and the audit events paint from the hydrated cache; only 待处理's lists and 运行状况 are read after mount", async () => {
    const O = en.admin.overview;
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin", ROUTES);
    expect(screen.getByText("7")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
    // the audit section is ready on the first paint
    const audit = screen.getByText(O.audit.title).closest('[data-part="overview-section"]');
    expect(audit?.hasAttribute("data-state")).toBe(false);
    expect(within(audit as HTMLElement).getByText("Grant")).toBeTruthy();
    // 待处理 draws its skeleton: its lists were not prefetched
    const attention = screen
      .getAllByText(O.attention.title)
      .map((el) => el.closest('[data-part="overview-section"]'))
      .find((el) => el !== null);
    expect(attention?.getAttribute("data-state")).toBe("loading");
    // so does 运行状况: not prefetched either (Redis and PG counts, polled in the page)
    const health = screen
      .getByText(O.health.title)
      .closest('[data-part="overview-section"]') as HTMLElement;
    expect(health.getAttribute("data-state")).toBe("loading");
    expect(health.querySelector("[aria-busy='true']")).not.toBeNull();
    // and 用量 (an aggregate over the week, may take seconds on a cold cache)
    const usage = screen
      .getByText(O.usage.title)
      .closest('[data-part="overview-section"]') as HTMLElement;
    expect(usage.getAttribute("data-state")).toBe("loading");
    expect(usage.querySelector("[aria-busy='true']")).not.toBeNull();
    await settle();
    // (the browser stub answers nothing here, so each read is retried once)
    expect(new Set(browser.map((c) => new URL(c.url, "http://x").pathname))).toEqual(
      new Set([
        "/api/v1/admin/overview/attention",
        "/api/v1/admin/extension-isolation",
        "/api/v1/admin/overview/health",
        "/api/v1/admin/overview/usage",
      ]),
    );
  });

  it("/admin: 待处理 shows its skeleton, then its lists (the inbox from the cache)", async () => {
    const O = en.admin.overview.attention;
    stubApi(ROUTES);
    await renderRouteWithCache("/admin", ROUTES);
    const box = () =>
      screen
        .getAllByText(O.title)
        .map((el) => el.closest('[data-part="overview-section"]'))
        .find((el): el is HTMLElement => el !== null) as HTMLElement;
    expect(box().getAttribute("data-state")).toBe("loading");
    expect(box().querySelector("[aria-busy='true']")).not.toBeNull();
    expect(await within(box()).findByText("v1.0.0 → v1.1.0")).toBeTruthy();
    expect(within(box()).getByText(O.inboxTypes.scope_sync_failed)).toBeTruthy();
  });

  it("/admin: 运行状况 shows its skeleton, then the replicas and queues", async () => {
    const H = en.admin.overview.health;
    stubApi(ROUTES);
    await renderRouteWithCache("/admin", ROUTES);
    const box = () =>
      screen.getByText(H.title).closest('[data-part="overview-section"]') as HTMLElement;
    expect(box().getAttribute("data-state")).toBe("loading");
    expect(await within(box()).findByText(H.queues.runs)).toBeTruthy();
    expect(within(box()).getByText("v0.1.0")).toBeTruthy();
  });

  it("/admin: 用量 shows its skeleton, then the chart and the ranking; 近 7 天运行 follows it", async () => {
    const U = en.admin.overview.usage;
    stubApi(ROUTES);
    const { container } = await renderRouteWithCache("/admin", ROUTES);
    const box = () =>
      screen.getByText(U.title).closest('[data-part="overview-section"]') as HTMLElement;
    expect(box().getAttribute("data-state")).toBe("loading");
    const runs = within(
      container.querySelector('[data-part="stat-cards"]') as HTMLElement,
    ).getByText(en.admin.overview.metrics.runs7d).parentElement as HTMLElement;
    expect(within(runs).getByText("—")).toBeTruthy();
    expect(await within(box()).findByRole("table", { name: U.ranking.title })).toBeTruthy();
    expect(box().querySelector('[data-part="trend-chart"]')).not.toBeNull();
    expect(within(runs).getByText("91")).toBeTruthy();
  });

  it("/admin: a server in another zone than the browser: 用量 is read once, in the browser's zone", async () => {
    const U = en.admin.overview.usage;
    const browserZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const serverZone = browserZone === "Pacific/Kiritimati" ? "America/Adak" : "Pacific/Kiritimati";
    const calls = stubApi(ROUTES);
    const { container, errors, html, unmount } = await hydrateRouteWithCache("/admin", ROUTES, {
      clock: { now: Date.now(), timeZone: serverZone },
    });
    // the server render draws the skeleton and the stat's dash (it does not know the reader's zone)
    expect(html).toContain("—");
    expect(errors).toEqual([]);
    expect(
      await within(container).findByRole("table", { name: U.ranking.title }, { timeout: 3000 }),
    ).toBeTruthy();
    const usage = calls
      .map((c) => new URL(c.url, "http://x"))
      .filter((u) => u.pathname === "/api/v1/admin/overview/usage");
    expect(usage.map((u) => u.searchParams.get("tz"))).toEqual([browserZone]);
    unmount();
  });

  it("/admin/accounts: a first render from the hydrated cache makes no browser read (pagination when a page follows)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/accounts", ROUTES);
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.getByRole("button", { name: /next/i })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/orgs: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/orgs", ROUTES);
    expect(screen.getByText("Beta")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/settings and /admin/capabilities/models: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/settings", ROUTES);
    expect(screen.getByDisplayValue("USD")).toBeTruthy();
    cleanup();
    await renderRouteWithCache("/admin/capabilities/models", ROUTES);
    expect(screen.getByText(en.models.admin.noProviders)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it.each([
    ["/admin", "GET /api/v1/admin/overview", "OverviewPage", "7"],
    [
      "/admin/accounts",
      "GET /api/v1/admin/accounts",
      "ListPage",
      "Alice",
      en.admin.accounts.description,
    ],
    ["/admin/orgs", "GET /api/v1/admin/orgs", "ListPage", "Beta", en.admin.orgs.hint],
    [
      "/admin/settings",
      "GET /api/v1/admin/settings",
      "FormPage",
      en.admin.settings.orgCreation.anyone,
    ],
    [
      "/admin/capabilities/models",
      "GET /api/v1/admin/models",
      "SettingsPage",
      en.models.admin.noProviders,
    ],
  ])(
    "%s: an empty cache shows the template's loading state, then the data",
    async (path, held, name, text, description?: string) => {
      const { release } = await renderHeld(path, held);
      await expectLoading(name, text);
      if (description !== undefined) {
        expect(screen.getByText(description).getAttribute("data-part")).toBe(
          "page-header-description",
        );
      }
      await release();
      expect(await screen.findByText(text)).toBeTruthy();
      await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
    },
  );

  it("/admin: while the numbers load the sections and the footnote stay and the numbers are four stat slots", async () => {
    const { release } = await renderHeld("/admin", "GET /api/v1/admin/overview");
    await expectLoading("OverviewPage", "7");
    expect(screen.getByText(en.admin.overview.footnote)).toBeTruthy();
    expect(document.querySelectorAll('[data-part="stat-card"]')).toHaveLength(4);
    expect(await screen.findByText("Grant")).toBeTruthy();
    await release();
  });

  it("/admin/settings: the loading sections mirror the settings controls", async () => {
    const { release } = await renderHeld("/admin/settings", "GET /api/v1/admin/settings");
    await expectLoading("FormPage", en.admin.settings.orgCreation.anyone);
    // three policies, the device network and
    // the appearance theme cards, then the plugin UI code switch row
    expect(document.querySelectorAll('[data-part="loading-radios"]')).toHaveLength(5);
    const loop = screen.getByRole("heading", { name: en.loopDetection.title }).closest("section");
    expect(loop?.querySelectorAll('[data-part="loading-field"]')).toHaveLength(5);
    expect(loop?.querySelectorAll('[data-box="block"][style*="32px"]')).toHaveLength(2);
    expect(screen.getByRole("heading", { name: en.modelBudgets.title })).toBeTruthy();
    const retention = screen.getByRole("heading", { name: en.retention.title }).closest("section");
    expect(retention?.querySelectorAll('[data-part="loading-field"]')).toHaveLength(4);
    expect(
      screen.getByRole("heading", { name: en.admin.settings.loginMethodsMoved.title }),
    ).toBeTruthy();
    expect(document.querySelectorAll(".cb-form-section")).toHaveLength(16);
    await release();
  });

  it.each([
    ["/admin/capabilities/models?tab=purposes", "GET /api/v1/admin/models", 11],
    ["/admin/marketplace/sources", "GET /api/v1/admin/marketplaces", 0],
  ])(
    "%s: the loading page announces once (its sections inside one busy region)",
    async (path, held, sections) => {
      const { release } = await renderHeld(path, held);
      await vi.waitFor(() => {
        if (document.querySelector("[aria-busy='true']") === null) throw new Error("not loading");
      });
      expect(document.querySelectorAll(".cb-form-section").length).toBe(sections);
      // one busy announcer (the toasts' live region is no announcer of the page)
      expect(document.querySelectorAll("[role='status'][aria-busy='true']")).toHaveLength(1);
      expect(screen.getAllByText("Loading")).toHaveLength(1);
      await release();
    },
  );

  it("/admin/capabilities/models: the loading service list announces once", async () => {
    const { release } = await renderHeld("/admin/capabilities/models", "GET /api/v1/admin/models");
    await vi.waitFor(() => {
      if (document.querySelector("[aria-busy='true']") === null) throw new Error("not loading");
    });
    expect(document.querySelectorAll('[data-part="form-section"]')).toHaveLength(1);
    expect(document.querySelector('[data-part="table"]')).toBeNull();
    expect(document.querySelectorAll("[role='status'][aria-busy='true']")).toHaveLength(1);
    expect(screen.getAllByText("Loading")).toHaveLength(1);
    await release();
  });

  it("/admin/capabilities/models: the purposes load as the kernel's eleven sections beside the capability menu", async () => {
    const { release } = await renderHeld(
      "/admin/capabilities/models?tab=purposes",
      "GET /api/v1/admin/model-purposes",
    );
    await vi.waitFor(() => {
      if (document.querySelector("[aria-busy='true']") === null) throw new Error("not loading");
    });
    const sections = document.querySelectorAll<HTMLElement>(".cb-form-section");
    expect(sections).toHaveLength(11);
    expect(formSectionLayout(sections[0] as HTMLElement)).toBe("stacked");
    await release();
  });

  it("/admin/settings: a save writes the answered settings into the cache (nothing read again)", async () => {
    const calls = stubApi({
      ...ROUTES,
      "PUT /api/v1/admin/settings": (c) => json(200, { ...SETTINGS, ...(bodyOf(c) as object) }),
    });
    const { client } = await renderRouteWithCache("/admin/settings", ROUTES);
    const u = userEvent.setup();
    await u.clear(screen.getByDisplayValue("USD"));
    await u.type(screen.getByRole("textbox", { name: en.admin.settings.currency.label }), "EUR");
    await u.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await vi.waitFor(() =>
      expect(client.getQueryData(["deployment", "settings"])).toMatchObject({
        priceCurrency: "EUR",
      }),
    );
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["PUT /api/v1/admin/settings"]);
  });

  it("/admin/settings: a save invalidates the models page (its currency) and /me when org creation changes", async () => {
    const calls = stubApi({
      ...ROUTES,
      "PUT /api/v1/admin/settings": (c) => json(200, { ...SETTINGS, ...(bodyOf(c) as object) }),
    });
    const { client } = await renderRouteWithCache("/admin/settings", ROUTES);
    await client.prefetchQuery({
      queryKey: ["deployment", "adminModels"],
      queryFn: () => ({ providers: [], prices: [], currency: "USD" }),
    });
    const u = userEvent.setup();
    await u.click(
      screen.getByRole("radio", {
        name: new RegExp(`^${en.admin.settings.orgCreation.super_admin}`),
      }),
    );
    await u.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await vi.waitFor(() =>
      expect(client.getQueryState(["deployment", "adminModels"])?.isInvalidated).toBe(true),
    );
    // /me (whether the account may create an org) is on screen: it is read again
    await vi.waitFor(() =>
      expect(calls.map((c) => `${c.method} ${c.url}`)).toContain("GET /api/v1/me"),
    );
    expect(calls[0]?.method).toBe("PUT");
  });

  it("/admin/orgs: saving an org's limits invalidates that org's settings and the models page", async () => {
    stubApi({
      ...ROUTES,
      "PUT /api/v1/admin/settings": () => json(200, SETTINGS),
    });
    const { client } = await renderRouteWithCache("/admin/orgs", ROUTES);
    for (const queryKey of [
      ["org", "o2", "orgSettings"],
      ["deployment", "adminModels"],
    ])
      await client.prefetchQuery({ queryKey, queryFn: () => ({}) });
    const u = userEvent.setup();
    const row = screen.getByText("Beta").closest("tr") as HTMLElement;
    await u.click(within(row).getByRole("button", { name: "Row actions" }));
    await u.click(await screen.findByRole("menuitem", { name: en.admin.orgs.edit }));
    const dialog = await screen.findByRole("dialog");
    await u.click(within(dialog).getByRole("button", { name: en.admin.orgs.dialog.save }));
    await vi.waitFor(() =>
      expect(client.getQueryState(["org", "o2", "orgSettings"])?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(["deployment", "adminModels"])?.isInvalidated).toBe(true);
  });

  it("requires an explicit erasure confirmation and opens the receipt by its opaque id", async () => {
    const receipt = {
      id: "41c06acb-c207-4497-a74e-fb043625fdc4",
      stage: "pending",
      blockedReason: null,
    };
    const enabled = {
      ...ROUTES,
      "GET /api/v1/admin/accounts": () =>
        json(200, kernelPage([ACCOUNT("a2", "Alice")], { erasureEnabled: true })),
      "POST /api/v1/admin/accounts/a2/erasure": () => json(202, receipt),
    };
    const calls = stubApi(enabled);
    await renderRouteWithCache("/admin/accounts?eraseAccount=a2", enabled);
    const dialog = screen.getByRole("dialog", { name: "Permanently erase Alice?" });
    expect(calls).toHaveLength(0);
    await userEvent
      .setup()
      .click(within(dialog).getByRole("button", { name: en.admin.accounts.erasure.action }));
    expect(bodyOf(calls.find((call) => call.method === "POST"))).toEqual({ confirm: true });
    expect(router.replace).toHaveBeenCalledWith(`/admin/accounts?erasure=${receipt.id}`);
  });

  it("reads a completed receipt after the account has been removed", async () => {
    const id = "41c06acb-c207-4497-a74e-fb043625fdc4";
    expectNoFirstPaintFetch();
    await renderRouteWithCache(`/admin/accounts?erasure=${id}`, {
      ...ROUTES,
      "GET /api/v1/admin/accounts": () => json(200, kernelPage([], { erasureEnabled: false })),
      [`GET /api/v1/admin/account-erasures/${id}`]: () =>
        json(200, {
          id,
          stage: "done",
          blockedReason: null,
          scopeBoundaries: ["third-party-conversation-content"],
        }),
    });
    expect(screen.getByText(en.admin.accounts.erasure.done)).toBeTruthy();
    expect(screen.getByText(en.admin.accounts.erasure.thirdPartyContent)).toBeTruthy();
  });

  it("records evidence from the receipt for the displayed blocker only", async () => {
    const id = "41c06acb-c207-4497-a74e-fb043625fdc4";
    const blocker = "catalog-or-tool-ownership-unverified";
    const path = `/api/v1/admin/erasure-requests/${id}`;
    let verified = false;
    const routes = {
      ...ROUTES,
      [`GET ${path}`]: () =>
        json(200, { id, stage: "pending", blockedReason: verified ? null : blocker }),
      [`POST ${path}/external-disposition`]: () => {
        verified = true;
        return noContent();
      },
    };
    const calls = stubApi(routes);
    await renderRouteWithCache(`/admin/erasure-requests/${id}`, routes);
    const t = en.admin.erasureEvidence;
    expect(calls).toHaveLength(0);
    expect(screen.getByRole("heading", { name: t.blockers[blocker] })).toBeTruthy();
    const record = screen.getByRole("button", { name: t.record });
    expect(record).toHaveProperty("disabled", true);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: t.evidence }), "ops-278");
    await user.type(screen.getByRole("textbox", { name: t.reason }), "Checked catalog ownership");
    await user.click(record);
    expect(bodyOf(calls.find((call) => call.method === "POST"))).toEqual({
      blocker,
      evidence: "ops-278",
      reason: "Checked catalog ownership",
    });
    expect(await screen.findByText(t.unavailable)).toBeTruthy();
  });

  it("/admin/accounts: creating an account reads the page shown again and invalidates the overview", async () => {
    let created = false;
    const calls = stubApi({
      ...ROUTES,
      "GET /api/v1/admin/accounts": () =>
        json(
          200,
          kernelPage([
            ACCOUNT("a1", "Grant"),
            ACCOUNT("a2", "Alice"),
            ...(created ? [ACCOUNT("a9", "Zoe")] : []),
          ]),
        ),
      "POST /api/v1/admin/accounts": () => {
        created = true;
        return json(201, { account: ACCOUNT("a9", "Zoe") });
      },
    });
    const { client } = await renderRouteWithCache("/admin/accounts", ROUTES);
    await client.prefetchQuery({
      queryKey: ["deployment", "adminOverview"],
      queryFn: () => ({
        orgs: 0,
        accounts: 0,
        attentionTotal: 0,
      }),
    });
    const u = userEvent.setup();
    await u.click(screen.getByRole("button", { name: en.admin.accounts.new }));
    const f = en.admin.accounts.form;
    await u.type(screen.getByRole("textbox", { name: new RegExp(f.login) }), "zoe");
    await u.type(screen.getByLabelText(new RegExp(f.password)), "secret-pass");
    await u.type(screen.getByRole("textbox", { name: new RegExp(f.displayName) }), "Zoe");
    await u.click(screen.getByRole("button", { name: f.submit }));
    expect(await screen.findByText("Zoe")).toBeTruthy();
    // the new account's page is unknown: the page shown is read again; the overview (not on
    // screen) is marked for its next read
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/v1/admin/accounts",
      "GET /api/v1/admin/accounts?page=1&size=20",
    ]);
    expect(client.getQueryState(["deployment", "adminOverview"])?.isInvalidated).toBe(true);
  });

  it("/admin/plugins: the deployment extensions from the hydrated cache, with no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/plugins", ROUTES);
    // demo has no catalog item: a row of the Deployment extensions block
    const table = screen.getByRole("table", { name: en.catalog.admin.deployment.title });
    expect(within(table).getByText("demo")).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/plugins/extensions/[name]: the extension, config and browser kills with no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/admin/plugins/extensions/demo", {
      ...ROUTES,
      "GET /api/v1/admin/extension-permissions/demo/kills": () =>
        json(200, {
          kills: [
            {
              id: "307e6395-11ec-4a54-9cd5-16f1180d0fe4",
              plugin: "demo",
              version: "0.9.0",
              sha512: "a".repeat(128),
              generation: 1,
              builds: ["b".repeat(64)],
              suspectedCompromise: false,
              windowStart: T,
              windowEnd: T,
              computedAt: T,
            },
          ],
        }),
    });
    expect((screen.getByLabelText("region") as HTMLInputElement).value).toBe("eu-1");
    const kills = screen.getByRole("table", { name: en.admin.extensions.browserKills.title });
    expect(within(kills).getByText("v0.9.0")).toBeTruthy();
    expect(calls.filter((c) => c.url.endsWith("/demo/kills"))).toHaveLength(1);
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/plugins/extensions/[name]: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld(
      "/admin/plugins/extensions/demo",
      "GET /api/v1/admin/extensions",
    );
    await expectLoading("DetailPage", "v1.0.0");
    // the head keeps its path and the extension badge; the body is the run state (the switch over
    // five facts: state, replicas, version, how it runs, the package), then the extension details
    expect(screen.getByText(en.extensionPage.badge)).toBeTruthy();
    const facts = [...document.querySelectorAll('[data-part="loading-key-value"]')].map(
      (kv) => kv.querySelectorAll('[data-part="key-value-row"]').length,
    );
    expect(facts).toEqual([5, 4]);
    await release();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
    expect(screen.getAllByText(/1\.0\.0/).length).toBeGreaterThan(0);
  });

  it("/admin/plugins/extensions/[name]: a config the kernel fails is the section's own error, not read again on mount; retry reads it", async () => {
    const browser = stubApi({
      "GET /api/v1/admin/extensions/demo/config": () => json(200, CONFIG),
    });
    await renderRouteWithCache("/admin/plugins/extensions/demo", {
      ...ROUTES,
      "GET /api/v1/admin/extensions/demo/config": failing,
    });
    expect(screen.getByText("demo", { selector: "h1" })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
    await userEvent.setup().click(screen.getByRole("button", { name: en.admin.extensions.retry }));
    expect(await screen.findByLabelText("region")).toBeTruthy();
    expect(browser.map((c) => c.url)).toEqual(["/api/v1/admin/extensions/demo/config"]);
  });

  it("/admin/plugins/extensions/[name]: an extension not in the list is not found", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/plugins/extensions/ghost", {
      ...ROUTES,
      "GET /api/v1/admin/extensions/ghost/config": () =>
        json(404, { error: { code: "extension.not_found", message: "x" } }),
    });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("404");
  });

  it("/admin/plugins/extensions/[name]: an extension with a canonical plugin draws its own page, no forward", async () => {
    const routes = {
      ...ROUTES,
      "GET /api/v1/admin/extensions": () =>
        json(200, { extensions: [ext({ canonicalItemId: ITEM_ID })], drainSeconds: 45 }),
    };
    stubApi(routes);
    await renderRouteWithCache("/admin/plugins/extensions/demo", routes);
    expect(template("DetailPage")).not.toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("enabling an extension writes it into the cached list and invalidates the org's readiness", async () => {
    const enabled = ext({
      status: "enabled",
      desired: { version: "1.0.0", sha256: SHA, state: "enabled" },
    });
    const browser = stubApi({
      ...ROUTES,
      "POST /api/v1/admin/extensions/demo/enable": () => json(200, enabled),
    });
    const { client } = await renderRouteWithCache("/admin/plugins/extensions/demo", ROUTES);
    await userEvent.setup().click(
      screen.getByRole("switch", {
        name: en.admin.extensions.tab.status.switchLabel.replace("{name}", "demo"),
      }),
    );
    await vi.waitFor(() =>
      expect(
        (
          client.getQueryData(["deployment", "extensions"]) as {
            extensions: { status: string }[];
          }
        ).extensions[0]?.status,
      ).toBe("enabled"),
    );
    expect(client.getQueryState(["org", "o1", "readiness"])?.isInvalidated).toBe(true);
    expect(router.refresh).not.toHaveBeenCalled();
    // the list is not read again (the answer is the extension)
    expect(browser.map((c) => `${c.method} ${c.url}`)).not.toContain(
      "GET /api/v1/admin/extensions",
    );
    expect(browser.map((c) => c.method)).toContain("POST");
  });

  it("/admin/plugins: a first render from the hydrated cache makes no browser read (sources from the marketplaces)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/plugins", ROUTES);
    expect(screen.getByText(/ · \d+ orgs? using it$/)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/plugins: marketplaces the kernel fails only drop the source labels (not read again on mount)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/plugins", {
      ...ROUTES,
      "GET /api/v1/admin/marketplaces": failing,
    });
    expect(screen.getByText(/ · \d+ orgs? using it$/)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/plugins/[itemId]: a first render from the hydrated cache makes no browser read (dependencies, sources)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(`/admin/plugins/${ITEM_ID}`, ROUTES);
    expect(screen.getByRole("heading", { name: "crm" })).toBeTruthy();
    expect(screen.getByText(/crm-core/)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/plugins/[itemId]: a missing item is the not-found state in the shell; a failing catalog only leaves dependencies unchecked", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache(`/admin/plugins/${ITEM_ID}`, {
      ...ROUTES,
      [`GET /api/v1/admin/catalog/items/${ITEM_ID}`]: () =>
        json(404, { error: { code: "catalog.item_not_found", message: "x" } }),
    });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("404");
    cleanup();
    await renderRouteWithCache(`/admin/plugins/${ITEM_ID}`, {
      ...ROUTES,
      "GET /api/v1/admin/catalog/items": failing,
    });
    expect(screen.getByText(/crm-core/)).toBeTruthy();
    expect(screen.queryByText(/not in the catalog/)).toBeNull();
  });

  it("/admin/inbox: a first render from the hydrated cache makes no browser read; 前往处理 opens the item's page", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/inbox", ROUTES);
    expect(screen.getAllByText(`${en.admin.inbox.sync.label} · crm`).length).toBeGreaterThan(0);
    // the first item is selected: its message, and the way to where it is acted on
    expect(screen.getByText("A skill named pdf already exists")).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
    await userEvent.setup().click(screen.getByRole("button", { name: en.admin.inbox.open }));
    expect(router.push).toHaveBeenCalledWith(`/admin/plugins/${ITEM_ID}`);
  });

  it("/admin/inbox: an empty inbox is the template's empty state", async () => {
    await renderRouteWithCache("/admin/inbox", {
      ...ROUTES,
      "GET /api/v1/admin/inbox": () => json(200, { items: [], truncated: false, total: 0 }),
    });
    expect(screen.getByText(en.admin.inbox.empty)).toBeTruthy();
  });

  it("/admin/inbox: a truncated inbox counts the total, not the shown rows", async () => {
    const full = await ROUTES["GET /api/v1/admin/inbox"]?.({} as never);
    const body = (await (full as Response).json()) as { items: unknown[] };
    await renderRouteWithCache("/admin/inbox", {
      ...ROUTES,
      "GET /api/v1/admin/inbox": () => json(200, { ...body, truncated: true, total: 150 }),
    });
    expect(screen.getByText(en.admin.inbox.truncated)).toBeTruthy();
    expect(screen.getByText("150")).toBeTruthy();
  });

  it("/admin/plugins/pending: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/plugins/pending", ROUTES);
    expect(screen.getAllByText("Acme · crm").length).toBeGreaterThan(0);
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/plugins/import: no staging starts at the source step; ?staging= opens the review from the cache", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/plugins/import", ROUTES);
    expect(
      screen.getByLabelText(en.catalog.admin.review.sourceLabel, { exact: false }),
    ).toBeTruthy();
    cleanup();
    const { calls } = await renderRouteWithCache("/admin/plugins/import?staging=st1", ROUTES);
    expect(calls.map((c) => c.url)).toContain("/api/v1/admin/catalog/imports/st1");
    // the package line sits in the update review's collapsed details
    await openUpdateDetails();
    expect(screen.getByText("@acme/plugin-crm", { exact: false })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/plugins/import: an expired staging is the page's own problem with a restart, not a not-found", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/plugins/import?staging=gone", {
      ...ROUTES,
      "GET /api/v1/admin/catalog/imports/gone": () =>
        json(404, { error: { code: "plugin.staging_not_found", message: "gone" } }),
    });
    expect(screen.getByText(en.catalog.admin.review.gone)).toBeTruthy();
    expect(screen.getByRole("button", { name: en.catalog.admin.review.restart })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it.each([
    ["/admin/plugins", "GET /api/v1/admin/catalog/items", "ListPage", "using it"],
    [
      `/admin/plugins/${ITEM_ID}`,
      `GET /api/v1/admin/catalog/items/${ITEM_ID}`,
      "DetailPage",
      "Acme",
    ],
    ["/admin/plugins/pending", "GET /api/v1/admin/catalog/requests", "ListPage", "Acme · crm"],
    [
      "/admin/plugins/import?staging=st1",
      "GET /api/v1/admin/catalog/imports/st1",
      "WizardPage",
      "@acme/plugin-crm",
    ],
  ])(
    "%s: an empty cache shows the template's loading state, then the data",
    async (path, held, name, text) => {
      const { release } = await renderHeld(path, held);
      await expectLoading(name, text);
      await release();
      if (name === "WizardPage") await openUpdateDetails();
      expect((await screen.findAllByText(text, { exact: false })).length).toBeGreaterThan(0);
      await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
    },
  );

  it("/admin/plugins/[itemId]: the loading detail is one column: the facts, then the components", async () => {
    const { release } = await renderHeld(
      `/admin/plugins/${ITEM_ID}`,
      `GET /api/v1/admin/catalog/items/${ITEM_ID}`,
    );
    await expectLoading("DetailPage", "Acme");
    expect(document.querySelectorAll('[data-part="loading-card"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-part="loading-inspector-row"]')).toHaveLength(0);
    const facts = document.querySelector('[data-part="content"] [data-part="loading-key-value"]');
    expect(facts?.querySelectorAll('[data-part="key-value-row"]')).toHaveLength(8);
    await release();
  });

  it("/admin/plugins/import?staging=: the loading review is a stack (no wizard card)", async () => {
    const { release } = await renderHeld(
      "/admin/plugins/import?staging=st1",
      "GET /api/v1/admin/catalog/imports/st1",
    );
    await expectLoading("WizardPage", "@acme/plugin-crm");
    expect(document.querySelector('[data-template="WizardPage"] [data-part="card"]')).toBeNull();
    expect(document.querySelectorAll('[data-part="loading-field"]')).toHaveLength(0);
    await release();
  });

  it("/admin/plugins/pending: a decision invalidates the requests and the overview", async () => {
    const calls = stubApi({
      ...ROUTES,
      "POST /api/v1/admin/catalog/requests/r1/decide": () =>
        json(200, { request: { id: "r1", status: "approved" } }),
    });
    const { client } = await renderRouteWithCache("/admin/plugins/pending", ROUTES);
    await client.prefetchQuery({
      queryKey: ["deployment", "adminOverview"],
      queryFn: () => ({
        orgs: 0,
        accounts: 0,
        attentionTotal: 1,
      }),
    });
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: en.catalog.admin.pending.approve }));
    await vi.waitFor(() =>
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(
        expect.arrayContaining([
          "POST /api/v1/admin/catalog/requests/r1/decide",
          "GET /api/v1/admin/catalog/requests?status=pending",
        ]),
      ),
    );
    expect(client.getQueryState(["deployment", "adminOverview"])?.isInvalidated).toBe(true);
  });

  it("/admin/marketplace/sources: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/marketplace/sources", ROUTES);
    expect(screen.getByText("Capybara")).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/marketplace: the entries for the query's source and search come from the cache", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache(
      "/admin/marketplace?sourceId=official&q=%20crm%20",
      ROUTES,
    );
    expect(calls.map((c) => c.url)).toContain(
      "/api/v1/admin/marketplaces/entries?sourceId=official&q=crm",
    );
    expect(screen.getByText("crm")).toBeTruthy();
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("crm");
    await settle();
    expect(browser).toEqual([]);
  });

  it("/admin/marketplace: clearing empty results drops both the initial source and query", async () => {
    const path = "/admin/marketplace?sourceId=official&q=missing&keep=1#results";
    window.history.replaceState(null, "", path);
    await renderRouteWithCache(path, {
      ...ROUTES,
      "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [] }),
    });
    const browser = stubApi(ROUTES);
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: en.common.paging.clearFilters }));
    expect(await screen.findByText("crm")).toBeTruthy();
    expect(browser.map((call) => call.url)).toEqual(["/api/v1/admin/marketplaces/entries"]);
    expect(window.location.search + window.location.hash).toBe("?keep=1#results");
  });

  it("/admin/marketplace: typing in the search reads in the browser, its own cache entry", async () => {
    const { client } = await renderRouteWithCache("/admin/marketplace", ROUTES);
    const browser = stubApi({
      "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [] }),
    });
    await userEvent.setup().type(screen.getByRole("searchbox"), "zzz");
    await vi.waitFor(() =>
      expect(browser.map((c) => c.url)).toEqual(["/api/v1/admin/marketplaces/entries?q=zzz"]),
    );
    expect(await screen.findByText(en.catalog.admin.entries.noResults)).toBeTruthy();
    const clear = screen.getByRole("button", { name: en.common.paging.clearFilters });
    clear.focus();
    const matches = clear.matches.bind(clear);
    vi.spyOn(clear, "matches").mockImplementation((s) => s === ":focus-visible" || matches(s));
    await userEvent.setup().keyboard("{Enter}");
    const search = screen.getByRole("searchbox");
    expect(document.activeElement).toBe(search);
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getByText("crm")).toBeTruthy();
    // the unfiltered entries stay in their own entry
    expect(
      (client.getQueryData(["deployment", "marketplaceEntries", "", ""]) as { items: unknown[] })
        .items,
    ).toHaveLength(1);
  });

  it("/admin/marketplace/sources: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld(
      "/admin/marketplace/sources",
      "GET /api/v1/admin/marketplaces",
    );
    await expectLoading("ListPage", "CRM plugin");
    const official = en.catalog.admin.marketplaces.official;
    expect(screen.queryByText(official)).toBeNull();
    await release();
    expect(await screen.findByText(official)).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/admin/marketplace: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld(
      "/admin/marketplace",
      "GET /api/v1/admin/marketplaces/entries",
    );
    await expectLoading("ListPage", "CRM plugin");
    await release();
    expect(await screen.findByText("CRM plugin")).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/admin/marketplace/sources: turning a marketplace off reads the list again and invalidates the entries", async () => {
    const calls = stubApi({
      ...ROUTES,
      "PATCH /api/v1/admin/marketplaces/official": () =>
        json(200, { ...MARKETPLACE, enabled: false }),
    });
    const { client } = await renderRouteWithCache("/admin/marketplace/sources", ROUTES);
    await client.prefetchQuery({
      queryKey: ["deployment", "marketplaceEntries", "", ""],
      queryFn: () => ({ items: [] }),
    });
    const m = en.catalog.admin.marketplaces;
    await userEvent
      .setup()
      .click(screen.getByRole("switch", { name: m.enabledLabel.replace("{name}", m.official) }));
    // the card's change reads the list again and marks the entries stale
    await vi.waitFor(() =>
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        "PATCH /api/v1/admin/marketplaces/official",
        "GET /api/v1/admin/marketplaces",
      ]),
    );
    expect(client.getQueryState(["deployment", "marketplaceEntries", "", ""])?.isInvalidated).toBe(
      true,
    );
  });

  it("a failing required read is the error state with a retry, not an empty page (not read again on mount)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/orgs", { ...ROUTES, "GET /api/v1/admin/settings": failing });
    expect(template("StatusPage")).not.toBeNull();
    expect(screen.queryByText("Beta")).toBeNull();
    await settle();
    expect(browser).toEqual([]);
  });
});

/** The admin console's pages (the gate from the query cache). */
const CACHED: string[] = [
  "/admin",
  "/admin/accounts",
  "/admin/orgs",
  "/admin/settings",
  "/admin/capabilities/models",
  "/admin/plugins",
  "/admin/plugins/extensions/demo",
  `/admin/plugins/${ITEM_ID}`,
  "/admin/plugins/import",
  "/admin/plugins/pending",
  "/admin/marketplace/sources",
  "/admin/marketplace",
  "/admin/inbox",
];

describe("the super-admin gate", () => {
  it.each(CACHED)("%s: a non-admin gets no access and only the session is read", async (path) => {
    const r = await renderRouteWithCache(path, ROUTES, { me: NOT_ADMIN });
    expect(new Set(r.calls.map((c) => c.url))).toEqual(
      new Set(["/api/v1/me", "/api/v1/orgs/o1/readiness"]),
    );
    expect(noAccess()).toBe(true);
  });

  it.each(CACHED)("%s: an admin needs no org", async (path) => {
    const r = await renderRouteWithCache(path, ROUTES, { me: { ...ME, currentOrgId: null } });
    expect(noAccess()).toBe(false);
    expect(r.calls.map((c) => c.url)).toContain("/api/v1/me");
    expect(document.querySelector("[data-template]")).not.toBeNull();
  });
});

describe("accounts: pages are read in the browser", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("/admin/accounts: the first paint makes no browser read; Next reads page 2 into the address", async () => {
    window.history.replaceState(null, "", "/admin/accounts");
    const first = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/admin/accounts", ROUTES);
    expect(first).toEqual([]);
    // the head counts every account
    expect(screen.getByText("21")).toBeTruthy();
    const browser = stubApi({
      "GET /api/v1/admin/accounts": () =>
        json(200, kernelPage([ACCOUNT("a3", "Carol")], { page: 2, total: 21 })),
    });
    await userEvent.setup().click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText("Carol")).toBeTruthy();
    expect(window.location.search).toBe("?page=2");
    expect(browser.map((c) => c.url)).toEqual(["/api/v1/admin/accounts?page=2&size=20"]);
    expect(calls.filter((c) => c.url.startsWith("/api/v1/admin/accounts")).length).toBe(1);
  });

  it("/admin/accounts: the address's page and size are read on the server", async () => {
    window.history.replaceState(null, "", "/admin/accounts?page=2&size=50");
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/admin/accounts?page=2&size=50", {
      ...ROUTES,
      "GET /api/v1/admin/accounts": () =>
        json(200, kernelPage([ACCOUNT("a3", "Carol")], { page: 2, size: 50, total: 51 })),
    });
    expect(browser).toEqual([]);
    expect(calls.map((c) => c.url)).toContain("/api/v1/admin/accounts?page=2&size=50");
    expect(screen.getByText("Carol")).toBeTruthy();
  });

  it("/admin/accounts: an account to erase that is not on the page: Next page reads the next one", async () => {
    const path = "/admin/accounts?eraseAccount=a3";
    window.history.replaceState(null, "", path);
    const routes = {
      ...ROUTES,
      "GET /api/v1/admin/accounts": (c: { url: string }) =>
        c.url.includes("page=2")
          ? json(
              200,
              kernelPage([ACCOUNT("a3", "Carol")], { page: 2, total: 21, erasureEnabled: true }),
            )
          : json(
              200,
              kernelPage([ACCOUNT("a1", "Grant"), ACCOUNT("a2", "Alice")], {
                total: 21,
                erasureEnabled: true,
              }),
            ),
    };
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(path, routes);
    expect(browser).toEqual([]);
    const E = en.admin.accounts.erasure;
    const dialog = screen.getByRole("dialog", { name: E.action });
    expect(dialog.textContent).toContain(E.nextPage);
    const calls = stubApi(routes);
    await userEvent.setup().click(within(dialog).getByRole("button", { name: E.find }));
    expect(await screen.findByRole("dialog", { name: "Permanently erase Carol?" })).toBeTruthy();
    expect(window.location.search).toBe("?eraseAccount=a3&page=2");
    expect(calls.map((c) => c.url)).toContain("/api/v1/admin/accounts?page=2&size=20");
    expect(zh.admin.accounts.erasure.find).toBe("下一页");
  });

  it("compact: the next page is read from the list's end, no pagination", async () => {
    stubWindowWidth(390);
    stubInView();
    window.history.replaceState(null, "", "/admin/accounts");
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/accounts", ROUTES);
    const browser = stubApi({
      "GET /api/v1/admin/accounts": () =>
        json(200, kernelPage([ACCOUNT("a3", "Carol")], { page: 2, total: 21 })),
    });
    expect(await screen.findByText("Carol")).toBeTruthy();
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Pagination" })).toBeNull();
    expect(browser.map((c) => c.url)).toEqual(["/api/v1/admin/accounts?page=2&size=20"]);
  });

  it("compact: a failed next page shows Retry, which reads it again", async () => {
    stubWindowWidth(390);
    stubInView();
    window.history.replaceState(null, "", "/admin/accounts");
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/accounts", ROUTES);
    let fail = true;
    stubApi({
      "GET /api/v1/admin/accounts": () =>
        fail
          ? json(500, { error: { code: "internal", message: "boom" } })
          : json(200, kernelPage([ACCOUNT("a3", "Carol")], { page: 2, total: 21 })),
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("Carol")).toBeNull();
    fail = false;
    await userEvent.setup().click(retry);
    expect(await screen.findByText("Carol")).toBeTruthy();
  });
});
