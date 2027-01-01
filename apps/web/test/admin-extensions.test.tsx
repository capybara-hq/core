import {
  describeMixedSection,
  describeNestedBox,
  findMixedSections,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type { ExtensionPermissionReview } from "../src/lib/permission-review";
import { extensionPermissionReviewQuery } from "../src/lib/query/admin";
import { bodyOf, type Call, json, lastStubRoutes, stubApi as stubFetch } from "./support/api";
import { CONSENT } from "./support/consent";
import { enter } from "./support/input";
import { resetNavigation, router } from "./support/navigation";
import { isolationCases } from "./support/personal-storage";
import { preloadRoute, renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { pickOption } from "./support/select";
import { expectNoFirstPaintFetch } from "./support/server";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const params = { current: { name: "demo" } as Record<string, string> };
/** An extension's page in the Plugins family. */
const detailPage = () => {
  const path = `/admin/plugins/extensions/${encodeURIComponent(params.current.name ?? "")}`;
  resetNavigation(path);
  return path;
};
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

const SHA = "a".repeat(64);
const HEARTBEAT = "2026-10-22T08:00:00.000Z";
const APPROVE_PAGE = "/admin/plugins/extensions/demo/permissions";
const PERMISSION_API = "/api/v1/admin/extension-permissions/demo";
const revision = { version: "1.0.0", sha512: "a".repeat(128) };
const permissionHash = `review:v1:${"b".repeat(64)}`;

function permissionReview(
  acknowledge: ExtensionPermissionReview["review"]["acknowledge"] = [],
  rows: ExtensionPermissionReview["review"]["display"]["rows"] = [],
  privateEndpoints: ExtensionPermissionReview["privateEndpoints"] = {
    declared: [],
    undeclared: [],
  },
): ExtensionPermissionReview {
  return {
    plugin: "demo",
    privateEndpoints,
    revision,
    confirmUrl: APPROVE_PAGE,
    isolation: "available",
    placement: {
      server: acknowledge.includes("server") ? "full-access" : "isolated",
      browser: acknowledge.includes("browser") ? "full-access" : "none",
      device: acknowledge.includes("device") ? "full-access" : "none",
    },
    review: {
      hash: permissionHash,
      acknowledge,
      display: {
        rows,
        missingPurposes: [],
        unknownKeys: [],
        removed: [],
        execution: { realms: Object.fromEntries(acknowledge.map((realm) => [realm, []])) },
        approvalScope: { mode: "optional", orgs: [] },
        publisher: { evidence: "none" },
        previous: null,
      },
    },
  };
}

type View = Record<string, unknown>;

/** 内核给的权限分组：`reasons` 里列出的项为敏感（原因码由内核判定，界面只渲染）。 */
function group(category: string, items: string[], reasons: Record<string, string> = {}) {
  const entries = items.map((value) =>
    reasons[value] === undefined
      ? { value, sensitive: false }
      : { value, sensitive: true, reason: reasons[value] },
  );
  return { category, sensitive: entries.some((e) => e.sensitive), items, entries };
}

/** `added` 与逐项的敏感标记（`addedItems`）。 */
function addedOf(keys: string[], reasons: Record<string, string> = {}) {
  return {
    added: keys,
    addedItems: keys.map((value) =>
      reasons[value] === undefined
        ? { value, sensitive: false }
        : { value, sensitive: true, reason: reasons[value] },
    ),
  };
}

function plugin(over: View = {}): View {
  return {
    name: "demo",
    version: "1.0.0",
    source: "install",
    sha256: SHA,
    status: "enabled",
    desired: { version: "1.0.0", sha256: SHA, state: "enabled" },
    provides: [],
    replicas: [
      {
        replicaId: "web-1-111-aaaaaa",
        version: "1.0.0",
        state: "loaded",
        reason: null,
        detail: null,
        heartbeatAt: HEARTBEAT,
      },
      {
        replicaId: "web-2-222-bbbbbb",
        version: "1.0.0",
        state: "loaded",
        reason: null,
        detail: null,
        heartbeatAt: HEARTBEAT,
      },
    ],
    permissions: [
      group("tools", ["echo"], { echo: "tools" }),
      group("network", ["api.example.com"]),
    ],
    added: [],
    addedItems: [],
    warnings: [],
    removed: [],
    reviewHash: "0123456789abcdef",
    sensitive: true,
    configurable: true,
    configValid: true,
    removable: true,
    required: false,
    installSource: "file",
    ...over,
  };
}

/** A required bootstrap plugin (an install record with source bootstrap, pre-approved). */
const S3 = plugin({
  name: "object-store-s3",
  version: "0.1.0",
  source: "install",
  installSource: "bootstrap",
  required: true,
  desired: { version: "0.1.0", sha256: SHA, state: "enabled" },
  status: "pending_config",
  permissions: [group("provides", ["object-store@1"], { "object-store@1": "object_store" })],
  removable: false,
});

// Both routes' page modules load outside the 5 s per-test timeout, so the first test rendering a
// route does not pay Vite's cold transform under parallel load (issue #1569).
beforeAll(() => preloadRoute("/admin/plugins", "/admin/plugins/extensions/demo"));

beforeEach(() => {
  resetNavigation("/admin/plugins");
  // The tab is written to the URL (`?tab=`): every test starts on a clean one.
  window.history.replaceState(null, "", "/");
  params.current = { name: "demo" };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A table's rows (the header row left out), as their first cell's name. */
/*
 * The table helpers find rows and tables with selectors, not role queries by name: a role query
 * computes the accessible name of every row it walks (all of the row's text), and on these pages
 * each call cost 50–100 ms of CPU, which parallel load stretched past the 5 s deadline (#1582).
 * They keep the role query's contract: exactly one match, or a throw.
 */
const ROW = 'tr, [role="row"]';
/** The data rows' names (the title cell), header row excluded, in order. */
const rowNames = (table: HTMLElement) =>
  [...table.querySelectorAll<HTMLElement>(ROW)]
    .filter((r) => r.querySelector(".cb-cell-title-name") !== null)
    .map((r) => r.querySelector(".cb-cell-title-name")?.textContent);
/** The one table row whose title cell matches `name`. */
const tableRow = (name: string): HTMLElement => {
  const re = new RegExp(name);
  const rows = [...document.querySelectorAll<HTMLElement>(ROW)].filter((r) =>
    re.test(r.querySelector(".cb-cell-title-name")?.textContent ?? ""),
  );
  if (rows.length !== 1) throw new Error(`expected one row named ${re}, found ${rows.length}`);
  return rows[0] as HTMLElement;
};

function stubApi(routes: Parameters<typeof stubFetch>[0]) {
  const list = routes["GET /api/v1/admin/extensions"];
  if (!list) throw new Error("The extension list fixture is required");
  return stubFetch({
    "GET /api/v1/admin/extensions/counts/orgs": async (call) => {
      const names = new URL(call.url, "http://localhost").searchParams.get("names")?.split(",");
      const { extensions } = (await (await list(call)).json()) as { extensions: View[] };
      return json(200, {
        counts: extensions
          .filter((extension) => names?.includes(String(extension.name)))
          .map(({ name, enabledOrgs = 0, orgsNeedingConfig }) => ({
            name,
            enabledOrgs,
            orgsNeedingConfig,
          })),
      });
    },
    ...routes,
  });
}

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const T = "2026-11-01T08:00:00.000Z";

/** A catalog item of the admin Plugins list. */
const catalogItem = (over: View = {}): View => ({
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
  source: "file",
  marketplaceId: null,
  latestMarketplaceVersion: null,
  newerInMarketplace: false,
  contentChanged: false,
  componentCounts: { extension: 1, skills: 0, connectorTemplates: 0, agentTemplates: 0 },
  sourceFormat: "capybara",
  updatedAt: T,
  ...over,
});

/** What the admin Plugins list reads besides the extensions (its head's counts and sections). */
function pluginsRoutes(items: View[] = []) {
  return {
    "GET /api/v1/admin/catalog/items": () => json(200, { items, nextOffset: null }),
    "GET /api/v1/admin/catalog/items?pending=true": () =>
      json(200, { items: [], nextOffset: null }),
    "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [] }),
    "GET /api/v1/admin/marketplaces": () => json(200, { items: [], offline: false }),
    "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: [] }),
  };
}

/**
 * The extension list, the deployment config of each (no platform guides) and what the admin
 * Plugins list reads (`items`: its catalog items; by default one plugin without an extension of
 * its own, since an empty catalog draws the list's empty state).
 */
function listRoutes(
  extensions: View[],
  items: View[] = [catalogItem()],
  bootstrapRefusals: View[] = [],
) {
  return stubApi({
    ...pluginsRoutes(items),
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    "GET /api/v1/admin/extensions": () =>
      json(200, { extensions, drainSeconds: 30, bootstrapRefusals }),
    ...Object.fromEntries(
      extensions.map((v) => [
        `GET /api/v1/admin/extension-permissions/${String(v.name)}/kills`,
        () => json(200, { kills: [] }),
      ]),
    ),
    ...Object.fromEntries(
      extensions.map((v) => [
        `GET /api/v1/admin/extensions/${String(v.name)}/guides`,
        () => json(200, { guides: [] }),
      ]),
    ),
    ...Object.fromEntries(
      extensions.map((v) => [
        `GET /api/v1/admin/extensions/${String(v.name)}/config`,
        () =>
          json(200, {
            plugin: v.name,
            version: "1.0.0",
            configurable: false,
            schema: null,
            fields: [],
            valid: true,
            validated: true,
            issues: [],
          }),
      ]),
    ),
  });
}

/** The Deployment extensions table (named by its `aria-label`, expanded or compact). */
const deploymentTable = (locale: "zh" | "en" = "en"): HTMLElement => {
  const label = CSS.escape(msgs[locale].catalog.admin.deployment.title);
  const tables = document.querySelectorAll<HTMLElement>(
    `table[aria-label="${label}"], [role="table"][aria-label="${label}"]`,
  );
  if (tables.length !== 1) throw new Error(`expected one deployment table, found ${tables.length}`);
  return tables[0] as HTMLElement;
};

describe("/admin/plugins: deployment extensions, the attention states and the capability filter", () => {
  it.each(LOCALES)(
    "shows refused bootstrap pins even with no catalog or install rows (%s)",
    async (locale) => {
      const reason = {
        code: "incompatible_extension_point",
        offered: "device-provider@1",
        accepted: "device-provider@2",
        message: "Revision refused.",
      };
      listRoutes(
        [],
        [],
        [{ name: "device-local", version: "0.1.0-rc.30", action: "refused", leftDisabled: reason }],
      );
      await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale });
      expect(
        await screen.findByText(
          fill(msgs[locale].admin.extensions.bootstrapRefused, {
            name: "device-local",
            version: "v0.1.0-rc.30",
            offered: reason.offered,
            accepted: reason.accepted,
          }),
        ),
      ).toBeTruthy();
    },
  );

  it.each(LOCALES)(
    "what needs attention is the Status column only, sorted first; locked rows say why (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const d = msgs[locale].catalog.admin.deployment;
      const diverged = plugin({
        name: "split",
        status: "failed",
        replicas: [
          { ...(plugin().replicas as View[])[0], state: "loaded" },
          {
            ...(plugin().replicas as View[])[1],
            state: "failed",
            reason: "setup_failed",
            detail: "boom",
          },
        ],
      });
      const off = plugin({
        name: "quiet",
        status: "disabled",
        desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
      });
      const core = plugin({ name: "core-ext", builtin: true, required: true, scope: "all" });
      // built in but not required: the kernel lets it be turned off, so no lock
      const preview = plugin({
        name: "preview-ext",
        builtin: true,
        required: false,
        installSource: "bootstrap",
      });
      const cfg = plugin({ name: "cfg", source: "config", installSource: null });
      listRoutes([plugin(), diverged, S3, off, core, preview, cfg]);
      await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale });
      expect(template("ListPage")).not.toBeNull();
      // No callout repeats what the Status column says (#1769)
      expect(document.querySelector(".cb-callout")).toBeNull();
      expect(within(tableRow("split")).getByText(p.status.failed)).toBeTruthy();
      // Needs attention first, then enabled, then disabled; by name within each
      const table = deploymentTable(locale);
      expect(rowNames(table)).toEqual([
        "object-store-s3",
        "split",
        "cfg",
        "core-ext",
        "demo",
        "preview-ext",
        "quiet",
      ]);
      const s3 = tableRow("object-store-s3");
      expect(within(s3).getByText(p.status.pending_config)).toBeTruthy();
      expect(s3.textContent).toContain(`${p.source.bootstrap} · ${p.required}`);
      expect(within(tableRow("demo")).getByText(p.status.enabled)).toBeTruthy();
      expect(tableRow("demo").textContent).toContain(p.source.install);
      expect(within(tableRow("quiet")).getByText(p.status.disabled)).toBeTruthy();
      // Required and config-declared rows: a disabled switch and why it is locked
      for (const [name, why] of [
        ["core-ext", d.locked.required],
        ["cfg", d.locked.config],
      ] as const) {
        const row = tableRow(name);
        const lock = within(row).getByRole("switch", { name: fill(d.lockedLabel, { name }) });
        expect(lock).toHaveProperty("disabled", true);
        expect(within(row).getByText(why)).toBeTruthy();
      }
      // a built-in extension that is not required: its state, no lock
      const builtin = tableRow("preview-ext");
      expect(within(builtin).queryByRole("switch")).toBeNull();
      expect(within(builtin).getByText(p.status.enabled)).toBeTruthy();
      expect(builtin.textContent).toContain(p.builtin);
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("a row opens the extension's own page in the Plugins family", async () => {
    listRoutes([plugin()]);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    await userEvent.setup().click(screen.getByText("demo", { selector: ".cb-cell-title-name" }));
    expect(router.push).toHaveBeenCalledWith("/admin/plugins/extensions/demo");
  });

  it("the capability filter narrows the plugins and the deployment extensions", async () => {
    const m = en.extensions;
    const own = plugin({ name: "crm-ext", canonicalItemId: ITEM_ID });
    listRoutes([plugin(), S3, own], [catalogItem()]);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    expect(rowNames(deploymentTable())).toEqual(["object-store-s3", "demo"]);
    // the plugin's own extension speaks for the plugin: not a deployment extension
    expect(screen.getByRole("table", { name: en.catalog.admin.title })).toBeTruthy();
    const user = userEvent.setup();
    const filter = screen.getAllByRole("combobox", { name: m.capabilityFilter })[0] as HTMLElement;
    await pickOption(filter, m.tabs.storage, user);
    expect(rowNames(deploymentTable())).toEqual(["object-store-s3"]);
    // crm's extension provides tools only: no plugin row under Storage
    expect(screen.queryByText("crm", { selector: ".cb-cell-title-name" })).toBeNull();
    await pickOption(filter, m.tabs.tools, user);
    expect(screen.getByText("crm", { selector: ".cb-cell-title-name" })).toBeTruthy();
  });

  it("the capability filter lives in the address: ?tab=<capability> opens filtered, a pick writes it", async () => {
    const m = en.extensions;
    window.history.replaceState(null, "", "/admin/plugins?tab=storage");
    try {
      listRoutes([plugin(), S3]);
      await renderRouteWithCache("/admin/plugins?tab=storage", lastStubRoutes());
      expect(rowNames(deploymentTable())).toEqual(["object-store-s3"]);
      const filter = screen.getAllByRole("combobox", {
        name: m.capabilityFilter,
      })[0] as HTMLElement;
      await pickOption(filter, m.tabs.all, userEvent.setup());
      expect(rowNames(deploymentTable())).toEqual(["object-store-s3", "demo"]);
      expect(window.location.search).toBe("");
      await pickOption(filter, m.tabs.tools, userEvent.setup());
      expect(window.location.search).toBe("?tab=tools");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("a built-in plugin whose extension is off on the platform reads Off, not locked on", async () => {
    const own = plugin({
      name: "preview-ext",
      canonicalItemId: "b1",
      builtin: true,
      required: false,
      status: "disabled",
      desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
    });
    listRoutes([own], [catalogItem({ id: "b1", name: "base", builtin: true })]);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const base = tableRow("base");
    expect(within(base).queryByRole("switch")).toBeNull();
    expect(
      within(base).getByRole("link", { name: en.plugins.status.extensionOff }).getAttribute("href"),
    ).toBe("/admin/plugins/extensions/preview-ext");
  });

  it("a plugin whose extension waits on the super admin links its status to the extension page", async () => {
    const p = en.admin.extensions;
    const own = plugin({ name: "crm-ext", canonicalItemId: ITEM_ID, status: "pending_config" });
    listRoutes([own], [catalogItem(), catalogItem({ id: "b1", name: "base", builtin: true })]);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes());
    const crm = tableRow("crm");
    expect(
      within(crm).getByRole("link", { name: p.status.pending_config }).getAttribute("href"),
    ).toBe("/admin/plugins/extensions/crm-ext");
    // a built-in plugin: the disabled switch, built in and always on
    const base = tableRow("base");
    expect(
      within(base).getByRole("switch", {
        name: fill(en.plugins.status.lockedLabel, { name: "base" }),
      }),
    ).toHaveProperty("disabled", true);
    expect(within(base).getByText(en.plugins.status.locked)).toBeTruthy();
    // its status link is the one way to the extension: no callout repeats it
    expect(document.querySelector(".cb-callout")).toBeNull();
  });

  it("one deployment extension needs attention: its row says so, no callout", async () => {
    listRoutes([plugin(), S3]);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale: "zh" });
    expect(
      within(tableRow("object-store-s3")).getByText(zh.admin.extensions.status.pending_config),
    ).toBeTruthy();
    expect(document.querySelector(".cb-callout")).toBeNull();
  });

  it.each(LOCALES)(
    "the elected provider is not running: the list row is in conflict and the page says the capability has no running provider (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const e2b = plugin({
        name: "object-store-oss",
        displayName: { zh: "OSS 存储", en: "OSS storage" },
        status: "conflict",
        permissions: [group("provides", ["object-store@1"])],
        replicas: [
          {
            replicaId: "web-1-111-aaaaaa",
            version: "1.0.0",
            state: "pending",
            reason: "conflict",
            detail: "object-store-s3 is not loaded, so object-store@1 has no running provider",
            heartbeatAt: HEARTBEAT,
          },
        ],
        conflict: {
          extensionPoint: "object-store@1",
          providers: [
            { name: "object-store-s3", displayName: { zh: "S3 存储", en: "S3 storage" } },
          ],
          unprovided: true,
        },
      });
      listRoutes([e2b]);
      await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale });
      const store = msgs[locale].extensions.capability.objectStore;
      const oss = tableRow(locale === "zh" ? "OSS 存储" : "OSS storage");
      expect(within(oss).getByText(p.status.conflict)).toBeTruthy();
      expect(document.querySelector(".cb-callout")).toBeNull();
      cleanup();
      params.current = { name: "object-store-oss" };
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      const line = fill(p.detail.noProviderLine, {
        point: store,
        others: locale === "zh" ? "S3 存储" : "S3 storage",
        name: locale === "zh" ? "OSS 存储" : "OSS storage",
      });
      expect(await screen.findByText(line)).toBeTruthy();
    },
  );

  it.each(LOCALES)(
    "an enabled extension whose orgs must configure their own reads running · orgs configure with the count; one that is off does not (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      listRoutes([
        plugin({ name: "demo", orgsNeedingConfig: 3 }),
        plugin({
          name: "quiet",
          status: "disabled",
          orgsNeedingConfig: 2,
          desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
        }),
      ]);
      await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale });
      const text = fill(p.status.runningOrgsConfigure, { count: 3 });
      expect(within(tableRow("demo")).getByText(text)).toBeTruthy();
      expect(within(tableRow("quiet")).queryByText(/\(2\)|（2）/)).toBeNull();
      expect(within(tableRow("quiet")).getByText(p.status.disabled)).toBeTruthy();
      // the extension's page says the same in its running state (from the org counts)
      cleanup();
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      expect(await screen.findByText(text)).toBeTruthy();
    },
  );
});

describe("/admin/plugins/extensions/[name]: the extension page's content", () => {
  it.each(LOCALES)(
    "one column: the deployment switch, the configuration, then the facts with replicas, permissions folded (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const tt = p.tab;
      const m = msgs[locale].extensions;
      detailRoutes(plugin(), servingGrantRoute("demo", "1.0.0", "file"));
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      expect(template("DetailPage")).not.toBeNull();
      // no tab row for one view, no package or plugin switch of its own
      expect(screen.queryByRole("tablist")).toBeNull();
      const toggle = await screen.findByRole("switch", {
        name: fill(tt.status.switchLabel, { name: "demo" }),
      });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(screen.getByRole("heading", { name: tt.status.title })).toBeTruthy();
      // no deployment config and no capability with a panel: no capability section
      expect(document.querySelector('[id^="capability-"]')).toBeNull();
      // no approval waiting: no permission review section
      expect(screen.queryByRole("heading", { name: tt.permissions.title })).toBeNull();
      // 运行状态: the replicas "2 / 2 healthy", the list folded while none is in trouble; the (english-comments-ok: zh UI label)
      // facts keep the source and the digest
      expect(screen.getByText(tt.details.replicas)).toBeTruthy();
      expect(screen.getByText(fill(tt.replicasHealthy, { ok: 2, n: 2 }))).toBeTruthy();
      expect(screen.getByText(SHA.slice(0, 16))).toBeTruthy();
      expect(
        screen.getByRole("button", { name: p.detail.replicasTitle, expanded: false }),
      ).toBeTruthy();
      expect(screen.queryByRole("list", { name: p.detail.replicasTitle })).toBeNull();
      // The permissions are folded, with the running revision's grant identified above them.
      expect(
        await screen.findByText(fill(msgs[locale].extensionPage.runsUnder, { version: "v1.0.0" })),
      ).toBeTruthy();
      const summary = screen.getByRole("button", {
        expanded: false,
        name: new RegExp(m.category.tools),
      });
      expect(summary.textContent).toContain(m.sensitive);
      await userEvent.setup().click(summary);
      expect(
        screen.getByRole("region", { name: m.permissionsLabel.replace("{plugin}", "demo") }),
      ).toBeTruthy();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("diverged replicas read as healthy of all in the status, the list open", async () => {
    detailRoutes(
      plugin({
        status: "failed",
        replicas: [
          { ...(plugin().replicas as View[])[0], state: "loaded" },
          { ...(plugin().replicas as View[])[1], state: "failed", reason: "setup_failed" },
        ],
      }),
    );
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    expect(
      await screen.findByText(fill(en.admin.extensions.tab.replicasHealthy, { ok: 1, n: 2 })),
    ).toBeTruthy();
    expect(
      screen.getByRole("list", { name: en.admin.extensions.detail.replicasTitle }),
    ).toBeTruthy();
  });

  it.each(LOCALES)(
    "a single-provider conflict reads conflict (not dependency) and names the provider to disable (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const e2b = plugin({
        name: "object-store-oss",
        displayName: { zh: "OSS 存储", en: "OSS storage" },
        status: "conflict",
        permissions: [group("provides", ["object-store@1"])],
        replicas: [
          {
            replicaId: "web-1-111-aaaaaa",
            version: "1.0.0",
            state: "pending",
            reason: "conflict",
            detail: "extension point object-store@1 is provided by more than one extension",
            heartbeatAt: HEARTBEAT,
          },
        ],
        conflict: {
          extensionPoint: "object-store@1",
          providers: [
            { name: "object-store-s3", displayName: { zh: "S3 存储", en: "S3 storage" } },
          ],
        },
      });
      params.current = { name: "object-store-oss" };
      detailRoutes(e2b);
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      expect((await screen.findAllByText(p.status.conflict)).length).toBeGreaterThan(0);
      expect(screen.queryByText(p.status.dependency)).toBeNull();
      const line = fill(p.detail.conflictLine, {
        point: msgs[locale].extensions.capability.objectStore,
        others: locale === "zh" ? "S3 存储" : "S3 storage",
        name: locale === "zh" ? "OSS 存储" : "OSS storage",
      });
      expect(screen.getByText(line)).toBeTruthy();
      if (locale === "zh") {
        expect(p.status.conflict).toBe("冲突");
        expect(line).toBe(
          "对象存储只能启用一个提供方：S3 存储已启用，先停用它，OSS 存储就会加载。",
        );
      }
      expect(screen.getAllByText(p.detail.replicaReason.conflict).length).toBeGreaterThan(0);
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it.each(LOCALES)(
    "a second object store while another is enabled: the switch is off and disabled, the line names the one to disable first and links to it (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const e2b = plugin({
        name: "object-store-oss",
        displayName: { zh: "OSS 存储", en: "OSS storage" },
        status: "disabled",
        desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
        replicas: [],
        permissions: [group("provides", ["object-store@1"])],
        enableBlocked: {
          extensionPoint: "object-store@1",
          enabled: { name: "object-store-s3", displayName: { zh: "S3 存储", en: "S3 storage" } },
        },
      });
      params.current = { name: "object-store-oss" };
      const calls = detailRoutes(e2b);
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      const line = fill(p.detail.enableBlocked, {
        point: msgs[locale].extensions.capability.objectStore,
        other: locale === "zh" ? "S3 存储" : "S3 storage",
        name: locale === "zh" ? "OSS 存储" : "OSS storage",
      });
      if (locale === "zh") {
        expect(line).toBe("对象存储只能启用一个提供方：请先停用 S3 存储，再启用 OSS 存储。");
      }
      expect(await screen.findByText(line)).toBeTruthy();
      const toggle = screen.getByRole("switch", {
        name: fill(p.tab.status.switchLabel, {
          name: locale === "zh" ? "OSS 存储" : "OSS storage",
        }),
      });
      expect(toggle).toHaveProperty("disabled", true);
      await userEvent.setup().click(toggle);
      expect(calls.some((c) => c.method === "POST")).toBe(false);
      const link = screen.getByRole("link", {
        name: fill(p.detail.openOther, { name: locale === "zh" ? "S3 存储" : "S3 storage" }),
      });
      expect(link.getAttribute("href")).toBe("/admin/plugins/extensions/object-store-s3");
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("an enable the kernel refuses for a single-provider point shows the actionable line, not a raw error", async () => {
    const disabled = plugin({
      status: "disabled",
      desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
      replicas: [],
      permissions: [group("provides", ["object-store@1"])],
    });
    detailRoutes(disabled, {
      "POST /api/v1/admin/extensions/demo/enable": () =>
        json(409, {
          error: {
            code: "extension.single_provider_enabled",
            message: "Only one extension may provide object-store@1",
            details: [
              {
                extensionPoint: "object-store@1",
                enabled: {
                  name: "other-store",
                  displayName: { zh: "别的存储", en: "Other storage" },
                },
              },
            ],
          },
        }),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const p = en.admin.extensions;
    const user = userEvent.setup();
    const toggle = await screen.findByRole("switch", {
      name: fill(p.tab.status.switchLabel, { name: "demo" }),
    });
    await user.click(toggle);
    const line = fill(p.detail.enableBlocked, {
      point: en.extensions.capability.objectStore,
      other: "Other storage",
      name: "demo",
    });
    expect(await screen.findByText(line)).toBeTruthy();
    expect(toggle).toHaveProperty("disabled", true);
    expect(
      screen
        .getByRole("link", { name: fill(p.detail.openOther, { name: "Other storage" }) })
        .getAttribute("href"),
    ).toBe("/admin/plugins/extensions/other-store");
  });

  it.each(LOCALES)(
    "a capability a required plugin holds: the switch is off and the line says it can't be replaced (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const s3Name = { zh: "S3 对象存储", en: "S3 object store" };
      const other = plugin({
        name: "object-store-other",
        displayName: { zh: "另一个对象存储", en: "Other object store" },
        status: "disabled",
        desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
        replicas: [],
        permissions: [group("provides", ["object-store@1"])],
        enableBlocked: {
          extensionPoint: "object-store@1",
          enabled: { name: "object-store-s3", displayName: s3Name },
          required: true,
        },
      });
      params.current = { name: "object-store-other" };
      detailRoutes(other);
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      const line = fill(p.detail.enableBlockedRequired, {
        point: msgs[locale].extensions.capability.objectStore,
        other: s3Name[locale],
      });
      if (locale === "zh") {
        expect(line).toBe("对象存储由部署必需的插件「S3 对象存储」提供，不能替换。");
      }
      expect(await screen.findByText(line)).toBeTruthy();
      expect(screen.getByRole("switch")).toHaveProperty("disabled", true);
    },
  );

  it("an enable refused because a required plugin holds the point shows the can't-replace line", async () => {
    const disabled = plugin({
      status: "disabled",
      desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
      replicas: [],
      permissions: [group("provides", ["object-store@1"])],
    });
    detailRoutes(disabled, {
      "POST /api/v1/admin/extensions/demo/enable": () =>
        json(409, {
          error: {
            code: "extension.single_provider_required",
            message: "object-store@1 is provided by the required plugin S3 object store",
            details: [
              {
                extensionPoint: "object-store@1",
                enabled: {
                  name: "object-store-s3",
                  displayName: { zh: "S3 对象存储", en: "S3 object store" },
                },
                required: true,
              },
            ],
          },
        }),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const p = en.admin.extensions;
    await userEvent.setup().click(await screen.findByRole("switch"));
    const line = fill(p.detail.enableBlockedRequired, {
      point: en.extensions.capability.objectStore,
      other: "S3 object store",
    });
    expect(await screen.findByText(line)).toBeTruthy();
  });

  it("the configuration: a nested object is a subsection inside the one section box (acceptance item AB)", async () => {
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo/config": () =>
        json(200, {
          plugin: "demo",
          version: "1.0.0",
          configurable: true,
          schema: {
            type: "object",
            properties: {
              region: { type: "string" },
              limits: { type: "object", properties: { burst: { type: "integer" } } },
            },
          },
          fields: [
            {
              path: "region",
              secret: false,
              hot: false,
              source: "db",
              readonly: false,
              value: "eu",
            },
            { path: "limits.burst", secret: false, hot: false, source: "unset", readonly: false },
          ],
          valid: true,
          validated: true,
          issues: [],
        }),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const limits = await screen.findByRole("region", { name: "limits" });
    expect(limits.getAttribute("data-part")).toBe("subsection");
    expect(within(limits).getByLabelText(/^burst/)).toBeTruthy();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it.each(LOCALES)(
    "clear configuration: only with a stored config; asks with the name, DELETEs, the view replaced (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const view = plugin({ name: "openai-compatible", displayName: null });
      const schema = {
        type: "object",
        properties: { baseUrl: { type: "string" }, region: { type: "string" } },
        required: ["baseUrl"],
      };
      const configView = (stored: boolean) => ({
        plugin: "openai-compatible",
        version: "1.0.0",
        configurable: true,
        schema,
        fields: [
          stored
            ? {
                path: "baseUrl",
                secret: false,
                hot: false,
                source: "db",
                readonly: false,
                value: "https://a.example",
              }
            : { path: "baseUrl", secret: false, hot: false, source: "unset", readonly: false },
          { path: "region", secret: false, hot: false, source: "env", readonly: true, value: "eu" },
        ],
        valid: stored,
        validated: true,
        issues: stored
          ? []
          : [{ path: "baseUrl", segments: ["baseUrl"], message: "expected string" }],
        orgMustConfigure: [],
      });
      params.current = { name: "openai-compatible" };
      const calls = detailRoutes(view, {
        "GET /api/v1/admin/extensions/openai-compatible/config": () =>
          json(200, configView(!calls.some((c) => c.method === "DELETE"))),
        "DELETE /api/v1/admin/extensions/openai-compatible/config": () =>
          json(200, configView(false)),
      });
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      const user = userEvent.setup();
      // the head's ⋯ menu with one actionable item (the uninstall waits for the switch) draws it
      // directly: a secondary action, never the primary
      const clear = await screen.findByRole("button", { name: p.config.clear });
      expect(clear.getAttribute("data-variant")).toBe("default");
      await user.click(clear);
      const dialog = await screen.findByRole("dialog", {
        name: fill(p.config.clearConfirm.title, { name: "openai-compatible" }),
      });
      expect(within(dialog).getByText(p.config.clearConfirm.hint)).toBeTruthy();
      const confirm = within(dialog).getByRole("button", { name: p.config.clearConfirm.confirm });
      expect(confirm).toHaveProperty("disabled", true);
      await enter(user, within(dialog).getByRole("textbox"), "openai-compatible");
      await user.click(confirm);
      await vi.waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
      expect(await screen.findByText(p.config.cleared)).toBeTruthy();
      // the answer replaces the cached view: nothing stored, so no clear action any more
      await vi.waitFor(() =>
        expect(screen.queryByRole("button", { name: p.config.clear })).toBeNull(),
      );
      // the extensions are read again after the clear
      await vi.waitFor(() => {
        const after = calls.slice(calls.findIndex((c) => c.method === "DELETE"));
        expect(
          after.some(
            (c) => c.method === "GET" && c.url.split("?")[0] === "/api/v1/admin/extensions",
          ),
        ).toBe(true);
      });
    },
  );

  it("a pending required plugin with a failing save: one warn notice, the field error in the page's words", async () => {
    const p = en.admin.extensions;
    const cf = en.configForm;
    const view = plugin({
      name: "openai-compatible",
      installSource: "bootstrap",
      required: true,
      status: "pending_config",
      configValid: false,
    });
    params.current = { name: "openai-compatible" };
    const calls = detailRoutes(view, {
      "GET /api/v1/admin/extensions/openai-compatible/config": () =>
        json(200, {
          plugin: "openai-compatible",
          version: "1.0.0",
          configurable: true,
          schema: {
            type: "object",
            properties: {
              endpoints: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: { name: { type: "string" }, baseUrl: { type: "string" } },
                  required: ["name", "baseUrl"],
                },
              },
            },
            required: ["endpoints"],
          },
          fields: [
            { path: "endpoints", secret: false, hot: false, source: "unset", readonly: false },
          ],
          valid: false,
          validated: true,
          issues: [{ path: "endpoints", segments: ["endpoints"], message: "expected array" }],
        }),
      "PUT /api/v1/admin/extensions/openai-compatible/config": () =>
        json(400, {
          error: {
            code: "extension.config_invalid",
            message: "invalid",
            details: [
              {
                path: "endpoints.0.baseUrl",
                segments: ["endpoints", 0, "baseUrl"],
                message: "invalid url",
              },
            ],
          },
        }),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
    const list = await screen.findByRole("group", { name: "endpoints" });
    const notice = screen.getByText(fill(p.config.pendingMissing, { fields: "endpoints" }));
    expect(notice.closest('[data-part="callout"]')?.getAttribute("data-tone")).toBe("warn");
    expect(screen.queryByText("expected array")).toBeNull();
    const save = screen.getByRole("button", { name: p.config.save }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const user = userEvent.setup();
    await user.click(within(list).getByRole("button", { name: new RegExp(cf.add) }));
    await user.type(within(list).getByLabelText(/^name/), "vllm");
    await user.type(within(list).getByLabelText(/^baseUrl/), "nope");
    expect(save.disabled).toBe(false);
    await user.click(save);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(await screen.findByText(cf.errors.invalid)).toBeTruthy();
    expect(screen.queryByText("invalid url")).toBeNull();
    expect(screen.getByText(p.config.saveInvalid)).toBeTruthy();
  });

  it("an approval waiting links to the revision-bound review", async () => {
    const tt = en.admin.extensions.tab;
    const pending = plugin({
      status: "pending_approval",
      ...addedOf(["echo"], { echo: "tools" }),
    });
    detailRoutes(pending);
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    expect(await screen.findByRole("heading", { name: tt.permissions.title })).toBeTruthy();
    expect(screen.getByText(en.admin.extensions.approve.pendingShort)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: en.admin.extensions.approve.title }).getAttribute("href"),
    ).toBe(APPROVE_PAGE);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("shows the operator command when a startup-config extension needs approval", async () => {
    detailRoutes(plugin({ source: "config", status: "pending_approval" }));
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    expect(await screen.findByText("capybara extensions review")).toBeTruthy();
    expect(screen.queryByRole("link", { name: en.admin.extensions.approve.title })).toBeNull();
  });

  it("at 390 the page holds no box inside a box and its switch is usable", async () => {
    stubWindowWidth(390);
    detailRoutes(plugin());
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    expect(await screen.findByRole("switch")).toHaveProperty("disabled", false);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });
});

/**
 * The extension page's blocks in document order (layout A): the deployment status, the deployment
 * configuration, the extension details; and whether a facts list stands before the first.
 */
function extensionTabOrder() {
  const status = document.getElementById("extension-status") as HTMLElement;
  // the first capability section; without one, status then details
  const config = document.querySelector('[id^="capability-"]') ?? null;
  const details = screen
    .getByRole("heading", { name: en.plugins.extensionTab.details.title })
    .closest("section") as HTMLElement;
  const before = (a: Node, b: Node) =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const facts = [...document.querySelectorAll('[data-part="key-value"], dl')];
  return {
    ordered:
      config === null ? before(status, details) : before(status, config) && before(config, details),
    factsBefore: facts.filter((f) => before(f, status)).length,
  };
}

describe("/admin/plugins/extensions/[name]: the extension page of a plugin's own extension", () => {
  const CONFIG_PATH = "/api/v1/admin/extensions/crm-ext/config";
  const own = plugin({ name: "crm-ext", canonicalItemId: ITEM_ID, sourceItemIds: [ITEM_ID] });
  const WITH_EXTENSION = {
    name: "crm",
    version: "1.0.0",
    publisher: "Acme",
    description: "CRM",
    extension: {
      manifest: {
        name: "crm-ext",
        version: "1.0.0",
        provides: ["thing@1"],
        requires: [],
        optional: [],
        permissions: {},
      },
    },
  };
  function itemRoutes(
    inventory: unknown = { entries: [], missingRequired: [] },
    extra: Record<string, (c: Call) => Response> = {},
    opts: {
      manifest?: unknown;
      extensions?: unknown[];
      displayName?: unknown;
      item?: View;
      config?: unknown;
    } = {},
  ) {
    return stubApi({
      ...pluginsRoutes([catalogItem()]),
      "GET /api/v1/admin/components?kind=skill": () => json(200, { components: [] }),
      "GET /api/v1/admin/components?kind=connector_template": () => json(200, { components: [] }),
      "GET /api/v1/admin/components?kind=agent_template": () => json(200, { components: [] }),
      "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
      [`GET /api/v1/admin/catalog/items/${ITEM_ID}`]: () =>
        json(200, {
          item: {
            ...catalogItem(opts.displayName === undefined ? {} : { displayName: opts.displayName }),
            ...opts.item,
            packageName: null,
            deletedAt: null,
          },
          versions: [
            {
              version: "1.0.0",
              source: "file",
              sourceRef: "upload",
              integrity: null,
              contentDigest: null,
              sourceDetail: null,
              manifest: opts.manifest ?? {
                name: "crm",
                version: "1.0.0",
                publisher: "Acme",
                description: "CRM",
              },
              size: 1024,
              extensionSha256: null,
              importedAt: T,
            },
          ],
          hasIcon: false,
        }),
      "GET /api/v1/admin/extension-permissions": () => json(200, inventory),
      "GET /api/v1/admin/extension-permissions/crm-ext/kills": () => json(200, { kills: [] }),
      "GET /api/v1/admin/extensions": () =>
        json(200, { extensions: opts.extensions ?? [own], drainSeconds: 30 }),
      "GET /api/v1/admin/extensions/crm-ext": () => json(200, own),
      "GET /api/v1/admin/extensions/crm-ext/guides": () => json(200, { guides: [] }),
      "GET /api/v1/admin/extensions/crm-ext/org-overrides": () => json(200, { overrides: [] }),
      [`GET ${CONFIG_PATH}`]: () =>
        json(
          200,
          opts.config ?? {
            plugin: "crm-ext",
            version: "1.0.0",
            configurable: true,
            schema: { type: "object", properties: { baseUrl: { type: "string" } } },
            fields: [
              {
                path: "baseUrl",
                secret: false,
                hot: true,
                source: "db",
                readonly: false,
                value: "https://p.example",
              },
            ],
            valid: true,
            validated: true,
            issues: [],
          },
        ),
      // last: a test's own answer wins
      ...extra,
    });
  }
  const open = async () => {
    const path = "/admin/plugins/extensions/crm-ext";
    resetNavigation(path);
    window.history.replaceState(null, "", path);
    return renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
  };

  it("the extension page holds the deployment switch and the configuration the route table prefetched; it forwards nowhere", async () => {
    itemRoutes();
    const { calls } = await open();
    // the route table read the deployment configuration on the server
    expect(calls.some((c) => c.method === "GET" && c.url === CONFIG_PATH)).toBe(true);
    expect(screen.queryByRole("tab")).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    expect(
      screen.getByRole("switch", {
        name: fill(en.admin.extensions.tab.status.switchLabel, { name: "crm-ext" }),
      }),
    ).toBeTruthy();
    expect((await screen.findByLabelText("baseUrl")) as HTMLInputElement).toBeTruthy();
  });

  it("a revision the grant model holds back: the callout above 部署状态 leads to the confirm page (#1512)", async () => {
    itemRoutes(
      {
        missingRequired: [],
        entries: [
          {
            plugin: "crm-ext",
            revision: { version: "1.1.0", sha512: "a".repeat(128) },
            source: "catalog",
            catalogItemId: ITEM_ID,
            required: false,
            status: "awaiting_acknowledgement",
            decision: {
              status: "awaiting_acknowledgement",
              wouldServe: false,
              missingPurposes: [],
              uncoveredForcing: { server: ["host.no-isolation"] },
            },
            grant: null,
            approved: { version: "1.0.0", sha512: "b".repeat(128), generation: 1 },
            candidate: { version: "1.1.0", sha512: "a".repeat(128) },
            placements: [],
          },
        ],
      },
      {
        "GET /api/v1/admin/extension-permissions/crm-ext/review": () =>
          json(200, {
            ...permissionReview(["server"]),
            plugin: "crm-ext",
            privateEndpoints: {
              declared: [],
              undeclared: [{ alias: "minio", origin: "http://minio.internal:9000" }],
            },
          }),
      },
    );
    await open();
    const need = en.catalog.admin.permissionInventory.need;
    const line = `${fill(need.callout, {
      version: "v1.1.0",
      need: fill(need.fullAccess, { realms: "the server" }),
    })}${fill(need.keepsRunning, { approved: "v1.0.0" })}`;
    expect(await screen.findByText(line)).toBeTruthy();
    // and, once the revision's review is read, the aliases it does not declare (#1536)
    expect(
      await screen.findByText(
        /1 private endpoint alias lists this plugin.*refuses requests through undeclared aliases/,
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: need.confirm }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/crm-ext/permissions",
    );
  });

  it("layout A: deployment status, then configuration, then the extension details; no plugin facts above", async () => {
    itemRoutes();
    await open();
    await screen.findByLabelText("baseUrl");
    expect(extensionTabOrder()).toEqual({ ordered: true, factsBefore: 0 });
    // the plugin's facts stay on its package page
    expect(screen.queryByText(en.catalog.admin.detail.fields.publisher)).toBeNull();
    expect(screen.queryByText(en.catalog.admin.detail.fields.orgs)).toBeNull();
  });

  it("the nameplate names the plugin package the extension ships in", async () => {
    itemRoutes(undefined, {}, { displayName: { en: "CRM Suite", zh: "CRM 套件" } });
    await open();
    expect(
      await screen.findByText(fill(en.extensionPage.inPackage, { package: "CRM Suite" })),
    ).toBeTruthy();
    expect(screen.queryByText("Deployment extension")).toBeNull();
  });

  it("the head: the path through the package, the 扩展 badge and its line; no 升级; 运行方式, 插件包 with its newer version, the caption; 扩展详情 links to the package's 权限 tab", async () => {
    const granted = {
      plugin: "crm-ext",
      revision: { version: "1.0.0", sha512: "a".repeat(128) },
      source: "catalog",
      catalogItemId: ITEM_ID,
      required: false,
      status: "granted",
      decision: {
        status: "granted",
        wouldServe: true,
        missingPurposes: [],
      },
      grant: null,
      approved: null,
      candidate: null,
      placements: [
        {
          replicaId: "web-1-111-aaaaaa",
          version: "1.0.0",
          host: "available",
          placement: "isolated",
          uncovered: {},
          hostReasonRetired: false,
        },
      ],
    };
    itemRoutes(
      { missingRequired: [], entries: [granted] },
      {},
      {
        displayName: { en: "CRM Suite", zh: "CRM 套件" },
        item: {
          marketplaceId: "official",
          latestMarketplaceVersion: "1.2.0",
          newerInMarketplace: true,
        },
      },
    );
    await open();
    const x = en.extensionPage;
    const pkgHref = `/admin/plugins/${ITEM_ID}`;
    // the head: 平台 / 插件 / <package> / 扩展, the badge and the package line (english-comments-ok: zh UI labels)
    const path = await screen.findByRole("navigation", { name: "Path" });
    await within(path).findByRole("link", { name: "CRM Suite" });
    expect(within(path).getByRole("link", { name: "CRM Suite" }).getAttribute("href")).toBe(
      pkgHref,
    );
    const segs = [...path.querySelectorAll(".cb-pageheader-path-seg")].map((s) =>
      s.textContent?.trim(),
    );
    expect(segs.at(-1)).toBe(x.badge);
    expect(screen.getByText(fill(x.inPackage, { package: "CRM Suite" }))).toBeTruthy();
    // the version is the package's: no upgrade here (spec §2)
    expect(screen.queryByRole("link", { name: "Upgrade" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Upgrade" })).toBeNull();
    // 运行状态: how it runs, its package, the newer version and the caption (english-comments-ok: zh UI label)
    const status = document.getElementById("extension-status") as HTMLElement;
    expect(within(status).getByText(x.runMode)).toBeTruthy();
    expect(within(status).getByText(x.runModeValue.isolated)).toBeTruthy();
    expect(within(status).getByText(x.package)).toBeTruthy();
    expect(within(status).getByRole("link", { name: "CRM Suite" }).getAttribute("href")).toBe(
      pkgHref,
    );
    expect(status.textContent).toContain(fill(x.newerVersion, { version: "v1.2.0" }));
    expect(
      within(status).getByRole("link", { name: x.newerVersionLink }).getAttribute("href"),
    ).toBe(`${pkgHref}?tab=versions`);
    expect(within(status).getByText(x.followsPackage)).toBeTruthy();
    // 扩展详情: the grant it runs under and the package's 权限 tab, no permission list of its own (english-comments-ok: zh UI label)
    const details = document.getElementById("extension-details") as HTMLElement;
    expect(within(details).getByText(fill(x.runsUnder, { version: "v1.0.0" }))).toBeTruthy();
    expect(
      within(details).getByRole("link", { name: x.packagePermissions }).getAttribute("href"),
    ).toBe(`${pkgHref}?tab=permissions`);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
  });

  it("the head's ⋯ menu holds 清空配置 and 卸载扩展, which stays disabled with its reason while the extension runs", async () => {
    itemRoutes(
      undefined,
      {},
      {
        extensions: [{ ...own, dbLogin: { state: "ready" } }],
      },
    );
    await open();
    const p = en.admin.extensions;
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: en.common.moreActions }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      `${p.config.clear}${p.tab.clearHint}`,
      `${p.detail.actions.uninstall}${p.detail.uninstallNeedsDisable}`,
      p.dbLogin.deleteData.action,
    ]);
    const uninstall = items[1] as HTMLElement;
    expect(uninstall.getAttribute("aria-disabled")).toBe("true");
    // the status says it too (the menu leaves out a lone disabled item)
    const status = document.getElementById("extension-status") as HTMLElement;
    expect(within(status).getByText(p.detail.uninstallNeedsDisable)).toBeTruthy();
    // 清空配置 opens its confirmation (english-comments-ok: zh UI label)
    await user.click(items[0] as HTMLElement);
    expect(
      await screen.findByRole("dialog", {
        name: fill(p.config.clearConfirm.title, { name: "crm-ext" }),
      }),
    ).toBeTruthy();
  });

  it("the plugin page's extension row links to the extension page only while it is on the deployment", async () => {
    itemRoutes(undefined, {}, { manifest: WITH_EXTENSION });
    const path = `/admin/plugins/${ITEM_ID}`;
    resetNavigation(path);
    window.history.replaceState(null, "", path);
    await renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
    const link = await screen.findByRole("link", { name: en.extensionPage.open });
    expect(link.getAttribute("href")).toBe("/admin/plugins/extensions/crm-ext");
    cleanup();

    // off the deployment: the row stays, no link to a page that does not exist
    itemRoutes(undefined, {}, { manifest: WITH_EXTENSION, extensions: [] });
    resetNavigation(path);
    await renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
    expect(await screen.findAllByText("crm-ext")).not.toHaveLength(0);
    expect(screen.queryByRole("link", { name: en.extensionPage.open })).toBeNull();
    window.history.replaceState(null, "", "/");
  });

  it("an old /admin/plugins/<id>?tab=extension link lands on the extension page, its query and hash kept", async () => {
    itemRoutes();
    const path = `/admin/plugins/${ITEM_ID}?tab=extension&from=inbox`;
    resetNavigation(`/admin/plugins/${ITEM_ID}`);
    window.history.replaceState(null, "", `${path}#capability-directory`);
    await renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
    await vi.waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/admin/plugins/extensions/crm-ext?from=inbox#capability-directory",
      ),
    );
    // the plugin page has no extension tab
    expect(
      screen.queryByRole("tab", { name: new RegExp(en.catalog.admin.detail.tabs.permissions) }),
    ).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Extension" })).toBeNull();
    window.history.replaceState(null, "", "/");
  });

  /** Its extension shipped by several plugins: no canonical package, this plugin one source. */
  const shared = { ...own, canonicalItemId: null, sourceItemIds: [ITEM_ID, "other-item"] };

  it("a package shipping a shared extension: ?tab=extension lands on that extension's page, its query and hash kept (Review Focus 1)", async () => {
    itemRoutes(undefined, {}, { manifest: WITH_EXTENSION, extensions: [shared] });
    const path = `/admin/plugins/${ITEM_ID}?tab=extension&from=inbox`;
    resetNavigation(`/admin/plugins/${ITEM_ID}`);
    window.history.replaceState(null, "", `${path}#capability-directory`);
    await renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
    await vi.waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/admin/plugins/extensions/crm-ext?from=inbox#capability-directory",
      ),
    );
    window.history.replaceState(null, "", "/");
  });

  it("a package with no extension opens its package page; one shipping a shared extension links to it from 组件 (Review Focus 3)", async () => {
    // no extension: the package page, its tabs, no forward
    itemRoutes(undefined, {}, { extensions: [] });
    const path = `/admin/plugins/${ITEM_ID}`;
    resetNavigation(path);
    window.history.replaceState(null, "", path);
    await renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
    expect(
      await screen.findByRole("tab", { name: en.catalog.admin.detail.tabs.permissions }),
    ).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: en.extensionPage.open })).toBeNull();
    cleanup();

    // a shared extension: the line over the contents and the extension row both open its page
    itemRoutes(undefined, {}, { manifest: WITH_EXTENSION, extensions: [shared] });
    resetNavigation(path);
    await renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
    const open = await screen.findByRole("link", {
      name: en.catalog.admin.detail.openSharedExtension,
    });
    expect(open.getAttribute("href")).toBe("/admin/plugins/extensions/crm-ext");
    expect(screen.getByRole("link", { name: en.extensionPage.open }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/crm-ext",
    );
    window.history.replaceState(null, "", "/");
  });

  it("the package read still on its way holds the head (the template's loading head), then names the package", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    itemRoutes();
    const routes = lastStubRoutes();
    const item = routes[`GET /api/v1/admin/catalog/items/${ITEM_ID}`];
    if (item === undefined) throw new Error("no item route");
    const path = "/admin/plugins/extensions/crm-ext";
    resetNavigation(path);
    window.history.replaceState(null, "", path);
    const { calls } = await renderRouteEmptyCache(
      path,
      {
        ...routes,
        [`GET /api/v1/admin/catalog/items/${ITEM_ID}`]: async (c) => {
          await gate;
          return item(c);
        },
      },
      { locale: "en" },
    );
    // the extensions are read, the package not yet: still the loading head, no name in the path
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url === `/api/v1/admin/catalog/items/${ITEM_ID}`)).toBe(true),
    );
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    await act(async () => release());
    const nav = await screen.findByRole("navigation", { name: "Path" });
    await vi.waitFor(() =>
      expect(within(nav).getByRole("link", { name: "crm" }).getAttribute("href")).toBe(
        `/admin/plugins/${ITEM_ID}`,
      ),
    );
    expect(screen.getByRole("switch")).toBeTruthy();
  });

  it("扩展详情 without an inventory entry: no grant line (never the legacy snapshot), the link to the package's 权限 tab", async () => {
    itemRoutes(
      undefined,
      {},
      {
        extensions: [
          {
            ...own,
          },
        ],
      },
    );
    await open();
    const details = document.getElementById("extension-details") as HTMLElement;
    await within(details).findByRole("link", { name: en.extensionPage.packagePermissions });
    expect(details.textContent).not.toContain("v0.9.0");
    expect(within(details).queryByText(en.admin.extensions.approve.notApproved)).toBeNull();
    expect(within(details).queryByText(/^Runs under the grant of/)).toBeNull();
  });

  it("a failed package read draws the head without a package", async () => {
    itemRoutes(
      undefined,
      {
        [`GET /api/v1/admin/catalog/items/${ITEM_ID}`]: () =>
          json(500, { error: { code: "internal", message: "boom" } }),
      },
      {},
    );
    await open();
    const path = await screen.findByRole("navigation", { name: "Path" });
    await vi.waitFor(() => expect(path.textContent).toContain("crm-ext"));
    const segs = [...path.querySelectorAll(".cb-pageheader-path-seg")].map((s) =>
      s.textContent?.trim(),
    );
    expect(segs.at(-1)).toBe("crm-ext");
    expect(screen.queryByText(/An extension in the plugin package/)).toBeNull();
  });
});

function servingGrantRoute(plugin: string, version: string, source: "file" | "bootstrap") {
  const revision = { version, sha512: "a".repeat(128) };
  return {
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, {
        missingRequired: [],
        entries: [
          {
            plugin,
            revision,
            source,
            catalogItemId: null,
            required: source === "bootstrap",
            status: "granted",
            decision: { status: "granted", wouldServe: true, missingPurposes: [] },
            grant: null,
            approved: { ...revision, generation: 1 },
            candidate: null,
            placements: [],
          },
        ],
      }),
  };
}

/** The routes of an extension's page: the list (the page reads it from there, with drainSeconds) and its config. */
function detailRoutes(
  view: View,
  extra: Record<string, (c: Call) => Response | Promise<Response>> = {},
) {
  return stubApi({
    "GET /api/v1/admin/extensions": () => json(200, { extensions: [view], drainSeconds: 45 }),
    // the revision's grant state (the callout leading to the confirm page)
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    // the detail page reads the deployment config on the server too
    [`GET /api/v1/admin/extension-permissions/${String(view.name)}/kills`]: () =>
      json(200, { kills: [] }),
    [`GET /api/v1/admin/extensions/${String(view.name)}/guides`]: () => json(200, { guides: [] }),
    [`GET /api/v1/admin/extensions/${String(view.name)}/config`]: () =>
      json(200, {
        plugin: view.name,
        version: "1.0.0",
        configurable: false,
        schema: null,
        fields: [],
        valid: true,
        validated: true,
        issues: [],
      }),
    ...extra,
  });
}

describe("platform setup guides on the extension page (place extension-deployment)", () => {
  const GUIDES = "/api/v1/admin/extensions/demo/guides";
  const CHECKS = `${GUIDES}/demo-key/checks`;
  const RUN = `${CHECKS}/demo-key/run`;
  const guide = {
    itemId: "i1",
    plugin: "demo",
    version: "1.0.0",
    id: "demo-key",
    place: "extension-deployment",
    locale: "en",
    title: "Connect the push service",
    modes: [],
    mode: null,
    audiences: [],
    audience: "admin",
    blocks: [
      { kind: "markdown", text: "Save the key in the deployment config." },
      { kind: "check", id: "demo-key", label: "The push service accepts the key" },
    ],
    checks: [{ id: "demo-key", label: "The push service accepts the key", source: "plugin" }],
    unresolved: [],
    hash: "b".repeat(64),
    target: null,
  };

  it("the page shows each guide in its section with live rows run against the deployment", async () => {
    params.current = { name: "demo" };
    const calls = detailRoutes(plugin(), {
      [`GET ${GUIDES}`]: () => json(200, { guides: [guide] }),
      [`GET ${CHECKS}`]: () => json(200, { results: { "demo-key": { status: "not_run" } } }),
      [`POST ${RUN}`]: () =>
        json(200, {
          result: {
            status: "failing",
            reason: { en: "The push service refused the key [REDACTED]." },
            checkedAt: HEARTBEAT,
          },
        }),
    });
    const { container } = await renderRouteWithCache(detailPage(), lastStubRoutes(), {
      locale: "en",
    });
    expect(await screen.findByText("Connect the push service")).toBeTruthy();
    expect(screen.getByText(en.setupGuide.deploymentHint)).toBeTruthy();
    // a row without a fresh result runs once, with no target in the body
    const row = await screen.findByRole("group", { name: "The push service accepts the key" });
    await vi.waitFor(() =>
      expect(within(row).getByText("The push service refused the key [REDACTED].")).toBeTruthy(),
    );
    const runs = calls.filter((c) => c.method === "POST" && c.url === RUN);
    expect(runs.map(bodyOf)).toEqual([{}]);
    // the guides and the states came with the page (no browser read of them)
    expect(calls.filter((c) => c.method === "GET" && c.url.startsWith(GUIDES))).toEqual([]);
    // no "ask the agent to help" action (the org's setup operations do not reach a platform guide)
    expect(screen.queryByRole("button", { name: en.setupGuide.askAgent.action })).toBeNull();
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it("an extension without platform guides shows only its config", async () => {
    params.current = { name: "demo" };
    detailRoutes(plugin(), { [`GET ${GUIDES}`]: () => json(200, { guides: [] }) });
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
    // no deployment config: no section says so, the page goes from the status to the details
    await screen.findByRole("heading", { name: en.plugins.extensionTab.details.title });
    expect(screen.queryByText(en.admin.extensions.config.none)).toBeNull();
    expect(document.querySelector('[id^="capability-"]')).toBeNull();
    expect(screen.queryByText(en.setupGuide.title)).toBeNull();
  });
});

describe("plugin icons on the admin extension pages (maintainer decision 2026-11-08)", () => {
  const ICON = "/api/v1/admin/catalog/items/i1/icon?v=1.0.0";

  it("a deployment extension row draws its plugin's icon on the name tile; one without an icon its initial", async () => {
    listRoutes([plugin({ icon: ICON }), plugin({ name: "quiet", icon: null })]);
    await renderRouteWithCache("/admin/plugins", lastStubRoutes(), { locale: "en" });
    const demo = tableRow("demo").querySelector(".cb-cell-initial") as HTMLElement;
    const img = demo.querySelector('img[data-part="mark-image"]');
    expect(img?.getAttribute("src")).toBe(ICON);
    expect(img?.getAttribute("alt")).toBe("");
    const quiet = tableRow("quiet").querySelector(".cb-cell-initial") as HTMLElement;
    expect(quiet.querySelector("img")).toBeNull();
    expect(quiet.textContent).toBe("Q");
  });

  it("the detail page's head draws the icon", async () => {
    listRoutes([plugin({ icon: ICON })]);
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const avatar = document.querySelector('[data-part="page-header-avatar"]') as HTMLElement;
    expect(avatar.querySelector('img[data-part="mark-image"]')?.getAttribute("src")).toBe(ICON);
  });
});

describe("/admin/plugins/extensions/[name]: deployment state, permissions and configuration", () => {
  beforeAll(() => preloadRoute(APPROVE_PAGE));
  it.each(LOCALES)(
    "a required bootstrap plugin: a locked switch, no uninstall or upgrade, and its running grant (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      params.current = { name: "object-store-s3" };
      detailRoutes(S3, servingGrantRoute("object-store-s3", "0.1.0", "bootstrap"));
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      expect(template("DetailPage")).not.toBeNull();
      await screen.findByText(p.tab.locked.required);
      const toggle = screen.getByRole("switch", {
        name: fill(p.tab.status.switchLabel, { name: "object-store-s3" }),
      });
      expect(toggle).toHaveProperty("disabled", true);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(screen.getByText(`${p.source.bootstrap} · ${p.required}`)).toBeTruthy();
      expect(screen.queryByRole("button", { name: p.detail.actions.uninstall })).toBeNull();
      expect(screen.queryByText(p.detail.uninstallNeedsDisable)).toBeNull();
      // the version follows the package: no upgrade on the extension page (spec §2)
      expect(screen.queryByRole("link", { name: /^(Upgrade|升级)$/ })).toBeNull();
      expect(screen.queryByRole("button", { name: msgs[locale].common.moreActions })).toBeNull();
      expect(
        await screen.findByText(fill(msgs[locale].extensionPage.runsUnder, { version: "v0.1.0" })),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: p.approve.submit })).toBeNull();
    },
  );

  it("an optional bootstrap plugin is managed like any install record", async () => {
    detailRoutes(
      plugin({
        installSource: "bootstrap",
        desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
        status: "disabled",
      }),
    );
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const p = en.admin.extensions;
    expect(await screen.findByText(p.source.bootstrap)).toBeTruthy();
    expect(screen.queryByText(p.tab.locked.required)).toBeNull();
    const toggle = screen.getByRole("switch", {
      name: fill(p.tab.status.switchLabel, { name: "demo" }),
    });
    expect(toggle).toHaveProperty("disabled", false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    // off: 卸载扩展 is the head's ⋯ menu item (a lone destructive item stays in its menu) (english-comments-ok: zh UI label)
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.common.moreActions }));
    const item = await screen.findByRole("menuitem", { name: p.detail.actions.uninstall });
    expect(item.getAttribute("aria-disabled")).toBeNull();
    await user.click(item);
    expect(
      await screen.findByRole("dialog", {
        name: fill(p.detail.uninstallConfirm.title, { name: "demo" }),
      }),
    ).toBeTruthy();
  });

  it("a built-in extension that is not required: built in is a fact, the switch works and turning it off asks first", async () => {
    let current = plugin({ builtin: true, required: false, installSource: "bootstrap" });
    const calls = detailRoutes(current, {
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, { entries: [], missingRequired: [] }),
      "GET /api/v1/admin/extensions": () => json(200, { extensions: [current], drainSeconds: 45 }),
      "POST /api/v1/admin/extensions/demo/disable": () => {
        current = plugin({
          builtin: true,
          required: false,
          installSource: "bootstrap",
          status: "converging",
          desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
        });
        return json(200, current);
      },
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const p = en.admin.extensions;
    const toggle = await screen.findByRole("switch", {
      name: fill(p.tab.status.switchLabel, { name: "demo" }),
    });
    expect(toggle).toHaveProperty("disabled", false);
    expect(screen.queryByText(p.tab.locked.required)).toBeNull();
    expect(screen.getByText(p.builtin)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(toggle);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: p.detail.disableConfirm.confirm }));
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url.endsWith("/demo/disable") && c.method === "POST")).toBe(true),
    );
  });

  it("layout A on the deployment extension page: status, configuration, then details, no facts above", async () => {
    detailRoutes(plugin());
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    await screen.findByRole("switch");
    await screen.findByRole("heading", { name: en.plugins.extensionTab.details.title });
    expect(extensionTabOrder()).toEqual({ ordered: true, factsBefore: 0 });
  });

  it("the page's sections have unique ids", async () => {
    detailRoutes(plugin({ status: "pending_approval", added: ["tools:x"] }));
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    await screen.findByRole("switch");
    const ids = [...document.querySelectorAll("[id]")].map((e) => e.id);
    expect(ids.length).toBe(new Set(ids).size);
  });

  it("a config-declared extension: a locked switch that says to change the startup config; no upgrade or uninstall", async () => {
    detailRoutes(plugin({ source: "config", sha256: null, desired: null, removable: false }));
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const p = en.admin.extensions;
    await screen.findByText(p.tab.locked.config);
    expect(screen.getByRole("switch")).toHaveProperty("disabled", true);
    expect(screen.queryByRole("link", { name: "Upgrade" })).toBeNull();
    expect(screen.queryByRole("button", { name: en.common.moreActions })).toBeNull();
    expect(screen.queryByText(p.detail.uninstallNeedsDisable)).toBeNull();
  });

  it.each(LOCALES)(
    "diverged replicas: the failed one with its translated reason and heartbeat; a failed new version and the old one still serving both show (%s)",
    async (locale) => {
      const view = plugin({
        status: "failed",
        replicas: [
          { ...(plugin().replicas as View[])[0], servingVersion: null },
          {
            ...(plugin().replicas as View[])[1],
            version: "2.0.0",
            state: "failed",
            reason: "setup_failed",
            detail: "connect ECONNREFUSED",
            servingVersion: "1.0.0",
          },
        ],
      });
      detailRoutes(view);
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      const p = msgs[locale].admin.extensions;
      const reason = p.detail.replicaReason.setup_failed;
      // the failed-replica lines fold into the replicas list, open on trouble (spec §5)
      const replicas = await screen.findByRole("list", { name: p.detail.replicasTitle });
      expect(
        screen.queryByText(fill(p.detail.failedReplica, { replica: "web-2-222-bbbbbb", reason })),
      ).toBeNull();
      expect(within(replicas).getByText("web-1-111-aaaaaa")).toBeTruthy();
      expect(within(replicas).getByText("web-2-222-bbbbbb")).toBeTruthy();
      const failed = within(replicas)
        .getAllByRole("listitem")
        .find((li) => (li.textContent ?? "").includes("web-2-222-bbbbbb")) as HTMLElement;
      expect(failed.getAttribute("data-invalid")).toBe("true");
      expect(within(failed).getByText(p.status.failed)).toBeTruthy();
      // the meta: the localized reason only, the versions, the heartbeat
      expect(within(failed).getByText(reason)).toBeTruthy();
      expect(within(replicas).queryByText(/setup_failed/)).toBeNull();
      const serving = fill(p.detail.stillServing, { version: "v1.0.0" });
      expect(failed.textContent).toContain(serving);
      // the raw text is one click away, never inline
      expect(screen.queryByText(/connect ECONNREFUSED/)).toBeNull();
      await userEvent
        .setup()
        .click(within(failed).getByRole("button", { name: p.detail.rawDetail }));
      expect(screen.getByText("connect ECONNREFUSED")).toBeTruthy();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("turning the switch off asks with the drain time limit; confirming POSTs disable and shows the replicas taking it", async () => {
    // the page renders again on the server after the change: the list then answers with the new state
    let current = plugin();
    const calls = detailRoutes(plugin(), {
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, { entries: [], missingRequired: [] }),
      "GET /api/v1/admin/extensions": () => json(200, { extensions: [current], drainSeconds: 45 }),
      "POST /api/v1/admin/extensions/demo/disable": () => {
        current = plugin({
          status: "converging",
          desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
        });
        return json(200, current);
      },
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const p = en.admin.extensions;
    const user = userEvent.setup();
    await user.click(await screen.findByRole("switch"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(fill(p.detail.drainHint, { seconds: 45 }))).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: p.detail.disableConfirm.confirm }));
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url.endsWith("/demo/disable") && c.method === "POST")).toBe(true),
    );
    expect(await screen.findByText(p.detail.converging)).toBeTruthy();
  });

  it("a deployment extension without a package: the path is 平台 / 插件 / <name>, no package line", async () => {
    detailRoutes(plugin());
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
    const path = await screen.findByRole("navigation", { name: "Path" });
    const segs = [...path.querySelectorAll(".cb-pageheader-path-seg")].map((s) =>
      s.textContent?.trim(),
    );
    // … / 插件 / demo: the plugins page links back, the extension's name is the last segment (english-comments-ok: zh UI label)
    expect(segs.at(-1)).toBe("demo");
    const links = within(path)
      .getAllByRole("link")
      .map((l) => l.getAttribute("href"));
    expect(links.at(-1)).toBe("/admin/plugins");
    expect(screen.getAllByText(en.extensionPage.badge).length).toBeGreaterThan(0);
    expect(screen.queryByText(/An extension in the plugin package/)).toBeNull();
  });

  it.each([
    ["off (no desired state, status disabled)", "disabled", false],
    ["on (no desired state, status enabled)", "enabled", true],
  ] as const)(
    "without a desired state the menu's uninstall and the status line agree: %s",
    async (_, status, on) => {
      detailRoutes(plugin({ desired: null, status }));
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
      const p = en.admin.extensions;
      const toggle = await screen.findByRole("switch");
      expect(toggle.getAttribute("aria-checked")).toBe(String(on));
      if (on) {
        expect(screen.getByText(p.detail.uninstallNeedsDisable)).toBeTruthy();
        // the only item is the disabled uninstall: no menu
        expect(screen.queryByRole("button", { name: en.common.moreActions })).toBeNull();
      } else {
        expect(screen.queryByText(p.detail.uninstallNeedsDisable)).toBeNull();
        await userEvent.setup().click(screen.getByRole("button", { name: en.common.moreActions }));
        const item = await screen.findByRole("menuitem", { name: p.detail.actions.uninstall });
        expect(item.getAttribute("aria-disabled")).toBeNull();
      }
    },
  );

  it("an enabled install: uninstall needs it off first (the status says so, no uninstall button); no upgrade", async () => {
    detailRoutes(plugin());
    await renderRouteWithCache(detailPage(), lastStubRoutes());
    const p = en.admin.extensions;
    await screen.findByText(p.detail.uninstallNeedsDisable);
    expect(screen.queryByRole("button", { name: p.detail.actions.uninstall })).toBeNull();
    // a menu of one disabled item is not drawn (design spec §6.7)
    expect(screen.queryByRole("button", { name: en.common.moreActions })).toBeNull();
    expect(screen.queryByRole("link", { name: "Upgrade" })).toBeNull();
    // a deployment extension has no package: no package row, no caption (english-comments-ok: zh UI label)
    expect(screen.queryByText(en.extensionPage.package)).toBeNull();
    expect(screen.queryByText(en.extensionPage.followsPackage)).toBeNull();
  });

  it("requires a fresh platform decision for a withdrawn credential", async () => {
    const key = "permissions.credentialPlacements:tenant";
    const reviewHash = `restore:v1:${"b".repeat(64)}`;
    const review = permissionReview(
      [],
      [
        {
          key,
          platformCredential: true,
          family: "permissions.credentialPlacements",
          risk: "sensitive",
          en: "Compare tenants",
          zh: "核对租户",
          reason: null,
          change: "withdrawn",
        },
      ],
    );
    const restoration = {
      hash: reviewHash,
      generation: 1,
      disabledKeys: [key],
      choices: [{ key }],
    };
    const calls = detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () => json(200, { ...review, restoration }),
      [`POST ${PERMISSION_API}/restore`]: () => json(200, { restored: [key] }),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    fireEvent.click(await screen.findByRole("button", { name: `Restore ${key}` }));
    const dialog = within(screen.getByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Restore permissions" });
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(
      dialog.getByRole("checkbox", { name: en.catalog.admin.permissionReview.platformConsent }),
    );
    expect(confirm).toHaveProperty("disabled", false);
    fireEvent.click(confirm);
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.url.endsWith("/restore")))).toMatchObject({
        fullAccessAcknowledgement: { reviewHash, realms: [], platformCredentialKeys: [key] },
      }),
    );
  });

  it("offers individual restoration and confirms full access before restoring a batch", async () => {
    const server = "execution.full-access:server";
    const cache = "permissions.kv";
    const reviewHash = `restore:v1:${"b".repeat(64)}`;
    let restoration:
      | undefined
      | {
          hash: string;
          generation: number;
          disabledKeys: string[];
          choices: { key: string; realm?: "server" }[];
        } = {
      hash: reviewHash,
      generation: 1,
      disabledKeys: [server, cache],
      choices: [{ key: server, realm: "server" }, { key: cache }],
    };
    const calls = detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () => json(200, { ...permissionReview([]), restoration }),
      [`POST ${PERMISSION_API}/restore`]: () => {
        restoration = undefined;
        return json(200, { restored: [server, cache] });
      },
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    expect(screen.getByRole("button", { name: `Restore ${cache}` })).toBeTruthy();
    const restoreAll = screen.getByRole("button", { name: "Restore all revoked keys" });
    fireEvent.click(restoreAll);
    const dialog = within(screen.getByRole("dialog"));
    const confirm = dialog.getByRole("button", { name: "Restore permissions" });
    expect(confirm).toHaveProperty("disabled", true);
    expect(calls.some((call) => call.url.endsWith("/restore"))).toBe(false);
    fireEvent.click(dialog.getByRole("checkbox"));
    expect(confirm).toHaveProperty("disabled", false);
    fireEvent.click(confirm);
    await vi.waitFor(() => expect(restoreAll.isConnected).toBe(false));
    expect(bodyOf(calls.find((call) => call.url.endsWith("/restore")))).toEqual({
      revision,
      reviewHash,
      generation: 1,
      disabledKeys: [server, cache],
      keys: [server, cache],
      fullAccessAcknowledgement: { reviewHash, realms: ["server"] },
    });
  });

  it("withdraws cached storage readiness after a failed refresh or an omitted field", async () => {
    const base = { ...permissionReview(), isolation: "not_configured" };
    const verified = {
      ...base,
      personalStorage: { state: "verified", plugin: "object-store-s3", version: revision.version },
    };
    let failed = false;
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () => (failed ? json(403, {}) : json(200, verified)),
    });
    const { client } = await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    const { queryKey } = extensionPermissionReviewQuery("demo");
    const running = /separate container on this replica/;
    await screen.findByText(running);
    failed = true;
    await act(async () => client.refetchQueries({ queryKey }));
    await screen.findByText(/could not verify the required object store on this replica/i);
    const copy = en.catalog.admin.permissionReview;
    expect(screen.getByText(copy.serverUnverified)).toBeTruthy();
    for (const text of [
      en.admin.overview.isolation.storageUnavailable,
      copy.placement.server.unavailable,
      copy.placement.server.isolated,
      copy.isolatedMark,
      copy.unavailableMark,
    ])
      expect(screen.queryByText(text)).toBeNull();
    expect(screen.queryByText(running)).toBeNull();
    await act(async () => {
      client.setQueryData(queryKey, verified);
    });
    await screen.findByText(running);
    await act(async () => {
      client.setQueryData(queryKey, base);
    });
    await vi.waitFor(() => expect(screen.queryByText(running)).toBeNull());
    expect(screen.queryByText(/required object store/i)).toBeNull();
    expect(screen.getByText(en.admin.overview.isolation.personalModeTitle)).toBeTruthy();
  });

  it.each(["en", "zh"] as const)(
    "shows the full plugin identifier next to its review version in %s",
    async (locale) => {
      detailRoutes(plugin(), {
        "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
        [`GET ${PERMISSION_API}/review`]: () => json(200, permissionReview(["server"])),
      });
      await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes(), { locale });
      const labels = (locale === "en" ? en : zh).catalog.admin.permissionReview;
      const facts = (await screen.findByText(labels.versionKey)).closest("dl") as HTMLElement;
      expect(within(facts).getByText("demo")).toBeTruthy();
      expect(within(facts).getByText(labels.pluginKey)).toBeTruthy();
      expect(facts.dataset.wrap).toBe("true");
    },
  );

  it.each(["en", "zh"] as const)(
    "explains the storage boundary on review in %s",
    async (locale) => {
      detailRoutes(plugin(), {
        "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
        [`GET ${PERMISSION_API}/review`]: () =>
          json(200, {
            ...permissionReview(),
            isolation: "not_configured",
            personalStorage: { state: "unavailable", plugin: "object-store-s3" },
          }),
      });
      await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes(), { locale });
      const boundary = await screen.findByText(/gVisor/);
      expect(boundary.textContent).toMatch(
        locale === "en"
          ? /restricted container shares the Docker Desktop VM kernel.*no gVisor.*control of Docker.*full access.*control the trial/i
          : /受限容器.*共享 Docker Desktop 虚拟机的内核.*不提供 gVisor.*控制 Docker.*完全访问权限.*控制试用环境/,
      );
    },
  );

  it.each(isolationCases)(
    "keeps general isolation $state separate from storage $personalStorage",
    async ({ state, personalStorage, expected }) => {
      detailRoutes(plugin(), {
        "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
        [`GET ${PERMISSION_API}/review`]: () =>
          json(200, {
            ...permissionReview(personalStorage ? [] : ["server"]),
            isolation: state,
            personalStorage,
          }),
      });
      await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
      await screen.findByRole("button", { name: en.admin.extensions.approve.submit });
      const labels = en.admin.overview.isolation;
      const scope = screen;
      for (const text of [
        labels.personalModeTitle,
        labels.personalModeBody.replace("{product}", "Capybara"),
      ]) {
        expect(scope.queryAllByText(text)).toHaveLength(state === "not_configured" ? 1 : 0);
      }

      expect(
        scope.queryAllByText(
          /required object store .*v1\.0\.0.*separate container on this replica/i,
        ),
      ).toHaveLength(expected === "verified" ? 1 : 0);
      expect(
        scope.queryAllByText(/required object store is unavailable on this replica/i),
      ).toHaveLength(expected === "unavailable" ? 1 : 0);
      expect(scope.queryByText(/could not verify the required object store/i)).toBeNull();
      expect(scope.queryAllByText(/gVisor/)).toHaveLength(expected ? 1 : 0);
      const server = en.catalog.admin.permissionReview.placement.server;
      expect(
        scope.getByText(
          !personalStorage
            ? server["full-access"]
            : expected === "unavailable"
              ? server.unavailable
              : server.isolated,
        ),
      ).toBeTruthy();
    },
  );

  it("approves the exact revision with one acknowledgement naming every realm, in the action row (#1512)", async () => {
    const calls = detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () => json(200, permissionReview(["server", "device"])),
      [`POST ${PERMISSION_API}/approve`]: () =>
        json(200, { plugin: "demo", revision, grant: { status: "granted", generation: 1 } }),
    });
    const { client } = await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    const submit = await screen.findByRole("button", { name: en.admin.extensions.approve.submit });
    const user = userEvent.setup();
    const copy = en.catalog.admin.permissionReview;
    // one checkbox, its sentence naming both realms, in the content right above Approve
    const checks = screen.getAllByRole("checkbox");
    expect(checks).toHaveLength(1);
    const check = screen.getByRole("checkbox", {
      name: CONSENT,
    });
    expect(check.closest('[data-part="action-row"]')).toBeNull();
    expect(check.closest("[aria-expanded]")).toBeNull();
    // where each realm runs, not the host's state
    expect(screen.getByText(copy.placement.server["full-access"])).toBeTruthy();
    expect(screen.getByText(copy.placement.device["full-access"])).toBeTruthy();
    expect(screen.getByText(copy.placement.browser.none)).toBeTruthy();
    expect(submit).toHaveProperty("disabled", true);
    await user.click(check);
    expect(submit).toHaveProperty("disabled", false);
    // a live isolation change does not drop the acknowledgement of the same review
    await act(async () => {
      client.setQueryData(extensionPermissionReviewQuery("demo").queryKey, {
        ...permissionReview(["server", "device"]),
        isolation: "failing",
      });
    });
    expect((check as HTMLInputElement).checked).toBe(true);
    await user.click(submit);
    await vi.waitFor(() => {
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
        revision,
        reviewHash: permissionHash,
        fullAccessAcknowledgement: { reviewHash: permissionHash, realms: ["server", "device"] },
      });
    });
    await vi.waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/admin/plugins/extensions/demo"),
    );
  });

  it("shows an isolated server and a full-access device as separate lines and names each host service (5.1e PR 4b)", async () => {
    const review = permissionReview(["device"]);
    review.review.display.execution.realms = {
      device: ["permissions.deviceaccess.host:agents", "permissions.deviceaccess.host:indexer"],
    };
    const calls = detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () => json(200, review),
      [`POST ${PERMISSION_API}/approve`]: () =>
        json(200, { plugin: "demo", revision, grant: { status: "granted", generation: 1 } }),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    const submit = await screen.findByRole("button", { name: en.admin.extensions.approve.submit });
    const copy = en.catalog.admin.permissionReview;
    // the server and the device each get their own line, never one "isolated" label for the plugin
    expect(screen.getByText(copy.placement.server.isolated)).toBeTruthy();
    expect(screen.getByText(copy.placement.device["full-access"])).toBeTruthy();
    expect(screen.getAllByText(copy.isolatedMark)).toHaveLength(1);
    expect(screen.getAllByText(copy.risk.fullAccess).length).toBeGreaterThan(0);
    // each host service by name, running as the device's owner outside the sandbox
    for (const service of ["agents", "indexer"])
      expect(screen.getByText(copy.reason.hostService.replace("{service}", service))).toBeTruthy();
    // one consent, naming the device's full access, bound to the review's hash
    const check = screen.getByRole("checkbox", { name: CONSENT });
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(check.closest("label")?.textContent ?? "").toContain(copy.realmAck.device);
    const user = userEvent.setup();
    await user.click(check);
    await user.click(submit);
    await vi.waitFor(() => {
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
        revision,
        reviewHash: permissionHash,
        fullAccessAcknowledgement: { reviewHash: permissionHash, realms: ["device"] },
      });
    });
  });

  it("lists the silent invocation permission with a link to the registered tool", async () => {
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () =>
        json(
          200,
          permissionReview(
            [],
            [
              {
                key: "permissions.tools:lookup",
                family: "permissions.tools",
                risk: "standard",
                en: "Read project data.",
                zh: "读取项目数据。",
                reason: null,
                change: "added",
              },
              {
                key: "permissions.tools.silent:lookup",
                family: "permissions.tools.silent",
                risk: "sensitive",
                en: "Read project data without interrupting the search.",
                zh: "无需确认即可读取项目数据。",
                reason: null,
                change: "added",
              },
            ],
          ),
        ),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    expect(screen.getByText("Runs without asking")).toBeTruthy();
    expect(screen.getByText("Read project data without interrupting the search.")).toBeTruthy();
    const href = screen.getByRole("link", { name: "lookup" }).getAttribute("href");
    expect(href?.startsWith("#")).toBe(true);
    expect(document.getElementById(href?.slice(1) ?? "")?.textContent).toBe("lookup");
  });

  it("a first render of the confirm page from the hydrated cache makes no browser read", async () => {
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () => json(200, permissionReview(["server"])),
    });
    const routes = lastStubRoutes();
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(APPROVE_PAGE, routes);
    expect(screen.getByText(en.catalog.admin.permissionReview.placementTitle)).toBeTruthy();
    expect(browser).toEqual([]);
  });

  it("offers recovery when the permission review package is unavailable", async () => {
    let repaired = false;
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () =>
        repaired
          ? json(200, permissionReview([]))
          : json(409, {
              error: { code: "extension.permission_review_unavailable", message: "unavailable" },
            }),
    });
    await renderRouteEmptyCache(APPROVE_PAGE, lastStubRoutes());
    expect(await screen.findByText(/restore the plugin package/i)).toBeTruthy();
    expect(screen.queryByText(en.errors.page.title)).toBeNull();
    repaired = true;
    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText(en.catalog.admin.permissionReview.placementTitle)).toBeTruthy();
  });

  it("an empty cache shows the template's loading state, then the review", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: async () => {
        await gate;
        return json(200, permissionReview(["server"]));
      },
    });
    await renderRouteEmptyCache(APPROVE_PAGE, lastStubRoutes());
    const title = en.catalog.admin.permissionReview.placementTitle;
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).not.toBeNull());
    expect(screen.queryByText(title)).toBeNull();
    await act(async () => release());
    expect(await screen.findByText(title)).toBeTruthy();
  });

  it("groups permissions by purpose and family; standard ones fold with their counts; no checkbox without full access", async () => {
    const tool = (name: string) => ({
      key: `permissions.tools:${name}`,
      family: "permissions.tools",
      zh: "操作浏览器",
      en: "Drives the browser",
      risk: "standard" as const,
      reason: null,
      change: "added" as const,
    });
    const rows = [
      tool("browser_click"),
      tool("browser_type"),
      tool("browser_open"),
      {
        key: "permissions.secrets",
        family: "permissions.secrets",
        zh: "读取令牌",
        en: "Reads the token",
        risk: "sensitive" as const,
        reason: "Reads deployment secrets",
        change: "added" as const,
      },
    ];
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () => json(200, permissionReview([], rows)),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    const copy = en.catalog.admin.permissionReview;
    const submit = await screen.findByRole("button", { name: en.admin.extensions.approve.submit });
    // nothing to acknowledge: no checkbox, Approve enabled at once
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(submit).toHaveProperty("disabled", false);
    // the sensitive row is open under the attention card
    expect(screen.getByText(copy.attentionTitle)).toBeTruthy();
    expect(screen.getByText("Reads the token")).toBeTruthy();
    // the three tools are one closed line counting entries and purposes
    const summary = screen.getByRole("button", {
      name: new RegExp(`${copy.risk.standard} · 3 entries, 1 purpose`),
    });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Drives the browser")).toBeNull();
    await userEvent.setup().click(summary);
    expect(screen.getAllByText("Drives the browser")).toHaveLength(1);
    expect(screen.getByText("browser_click")).toBeTruthy();
    expect(screen.getByText("browser_type")).toBeTruthy();
  });

  describe("private endpoint aliases beside the review (#1536)", () => {
    const aliasRow = {
      key: "permissions.net.privateendpoints:object-store",
      family: "permissions.net.privateendpoints",
      zh: "访问内部存储",
      en: "Reaches the internal store",
      risk: "sensitive" as const,
      reason: null,
      change: "added" as const,
    };
    const open = async (
      privateEndpoints: ExtensionPermissionReview["privateEndpoints"],
      locale: "en" | "zh" = "en",
    ) => {
      detailRoutes(plugin(), {
        "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
        [`GET ${PERMISSION_API}/review`]: () =>
          json(200, permissionReview([], [aliasRow], privateEndpoints)),
      });
      await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes(), { locale });
      return (locale === "en" ? en : zh).catalog.admin.permissionReview.privateEndpoint;
    };

    it("a declared alias shows the origin the deployment configures for it", async () => {
      const copy = await open({
        declared: [{ alias: "object-store", origin: "http://store.internal:9000" }],
        undeclared: [],
      });
      expect(
        await screen.findByText(
          fill(copy.configured, { alias: "object-store", origin: "http://store.internal:9000" }),
        ),
      ).toBeTruthy();
      expect(screen.getByText(copy.originNote)).toBeTruthy();
      expect(screen.queryByText(fill(copy.notConfigured, { alias: "object-store" }))).toBeNull();
    });

    it("a declared alias not configured for the plugin says so and names the config key (zh)", async () => {
      const copy = await open(
        { declared: [{ alias: "object-store", origin: null }], undeclared: [] },
        "zh",
      );
      expect(
        await screen.findByText(fill(copy.notConfigured, { alias: "object-store" })),
      ).toBeTruthy();
      expect(
        screen.getByText(fill(copy.configKey, { example: "object-store", plugin: "demo" })),
      ).toBeTruthy();
      expect(copy.notConfigured).toContain("未为此插件配置");
    });

    it("an undeclared alias warns with its fix and does not block the approval", async () => {
      const copy = await open({
        declared: [{ alias: "object-store", origin: "http://store.internal:9000" }],
        undeclared: [{ alias: "minio", origin: "http://minio.internal:9000" }],
      });
      const warning = await screen.findByText(
        fill(copy.undeclared, { alias: "minio", origin: "http://minio.internal:9000" }),
      );
      expect(warning.closest('[data-tone="warn"]')).not.toBeNull();
      // nothing to acknowledge here: Approve stays available
      expect(
        screen.getByRole("button", { name: en.admin.extensions.approve.submit }),
      ).toHaveProperty("disabled", false);
    });
  });

  it("a revision missing purposes reads only: the note replaces the consent and 批准 stays off", async () => {
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () =>
        json(200, {
          ...permissionReview(["server"]),
          review: {
            ...permissionReview(["server"]).review,
            blocked: "missing purposes: permissions.secrets; republish with purposes",
            display: {
              ...permissionReview(["server"]).review.display,
              missingPurposes: ["permissions.secrets"],
            },
          },
        }),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    const p = en.admin.extensions.approve;
    const submit = await screen.findByRole("button", { name: p.submit });
    expect(screen.getByText(p.blockedNote)).toBeTruthy();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(submit).toHaveProperty("disabled", true);
  });

  it("one consent covers full access and the platform credential decision, both sent", async () => {
    const key = "permissions.credentialPlacements:tenant";
    const calls = detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo": () => json(200, plugin()),
      [`GET ${PERMISSION_API}/review`]: () =>
        json(
          200,
          permissionReview(
            ["server"],
            [
              {
                key,
                platformCredential: true,
                family: "permissions.credentialPlacements",
                risk: "sensitive",
                en: "Compare tenants",
                zh: "核对租户",
                reason: null,
                change: "added",
              },
            ],
          ),
        ),
      [`POST ${PERMISSION_API}/approve`]: () =>
        json(200, { plugin: "demo", revision, grant: { status: "granted", generation: 1 } }),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    const submit = await screen.findByRole("button", { name: en.admin.extensions.approve.submit });
    // one merged consent that names both the realm and the platform credentials
    const consent = screen.getByRole("checkbox", { name: CONSENT });
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(consent.getAttribute("aria-label") ?? consent.closest("label")?.textContent).toMatch(
      /platform credentials/,
    );
    expect(submit).toHaveProperty("disabled", true);
    fireEvent.click(consent);
    expect(submit).toHaveProperty("disabled", false);
    fireEvent.click(submit);
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((call) => call.url.endsWith("/approve")))).toMatchObject({
        fullAccessAcknowledgement: {
          reviewHash: permissionHash,
          realms: ["server"],
          platformCredentialKeys: [key],
        },
      }),
    );
  });
  it("a stale approval refreshes the review and clears its acknowledgement", async () => {
    const pending = plugin({ status: "pending_approval" });
    const calls = detailRoutes(pending, {
      "GET /api/v1/admin/extensions/demo": () => json(200, pending),
      [`GET ${PERMISSION_API}/review`]: () => json(200, permissionReview(["server"])),
      [`POST ${PERMISSION_API}/approve`]: () =>
        json(409, { error: { code: "extension.permission_review_stale", message: "stale" } }),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes(), { locale: "zh" });
    const p = zh.admin.extensions.approve;
    const user = userEvent.setup();
    const submit = await screen.findByRole("button", { name: p.submit });
    const check = screen.getByRole("checkbox");
    expect(submit).toHaveProperty("disabled", true);
    await user.click(check);
    await user.click(submit);
    expect(await screen.findByText(new RegExp(escapeRe(p.stale)))).toBeTruthy();
    const reviews = () => calls.filter((c) => c.url === `${PERMISSION_API}/review`).length;
    const before = reviews();
    await user.click(screen.getByRole("button", { name: p.refresh }));
    await vi.waitFor(() => expect(reviews()).toBeGreaterThan(before));
    expect(check).toHaveProperty("checked", false);
    expect(submit).toHaveProperty("disabled", true);
  });

  it("still requires acknowledgement of a destructive migration warning", async () => {
    const pending = plugin({
      status: "pending_approval",
      warnings: [
        {
          kind: "destructive_migration",
          sensitive: true,
          file: "0002_drop.sql",
          line: 1,
          statement: "DROP TABLE plugin_demo.old",
        },
      ],
    });
    detailRoutes(pending, {
      "GET /api/v1/admin/extensions/demo": () => json(200, pending),
      [`GET ${PERMISSION_API}/review`]: () => json(200, permissionReview()),
    });
    await renderRouteWithCache(APPROVE_PAGE, lastStubRoutes());
    const p = en.admin.extensions.approve;
    const user = userEvent.setup();
    expect(await screen.findByText("DROP TABLE plugin_demo.old")).toBeTruthy();
    const submit = screen.getByRole("button", { name: p.submit });
    expect(submit).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("checkbox", { name: CONSENT }));
    expect(submit).toHaveProperty("disabled", false);
  });

  it("added permissions are marked from the kernel's per-item flags with the reason's words (the UI decides nothing)", async () => {
    const pending = plugin({
      status: "pending_approval",
      ...addedOf(["permissions.tools:echo", "permissions.network:x.example.com"], {
        "permissions.tools:echo": "tools",
      }),
    });
    detailRoutes(pending);
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "zh" });
    expect(
      await screen.findByText(`+ permissions.tools:echo · ${zh.extensions.review.reason.tools}`),
    ).toBeTruthy();
    expect(screen.getByText("+ permissions.network:x.example.com")).toBeTruthy();
  });

  it("converging: the budget is 20 real polls, 3 s apart (the list entry it starts from is none)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let polls = 0;
      detailRoutes(plugin({ status: "converging" }), {
        "GET /api/v1/admin/extensions/demo": () => {
          polls++;
          return json(200, plugin({ status: "converging" }));
        },
      });
      await renderRouteWithCache(detailPage(), lastStubRoutes());
      expect(await screen.findByText(en.admin.extensions.detail.converging)).toBeTruthy();
      // nothing read before the first period
      await vi.advanceTimersByTimeAsync(2900);
      expect(polls).toBe(0);
      for (let i = 0; i < 25; i++) await vi.advanceTimersByTimeAsync(3000);
      expect(polls).toBe(20);
      await vi.advanceTimersByTimeAsync(9000);
      expect(polls).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it("converging after an action: its answer is no poll, the budget is still 20 real reads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let polls = 0;
      const converging = plugin({
        status: "converging",
        desired: { version: "1.0.0", sha256: SHA, state: "disabled" },
      });
      detailRoutes(plugin(), {
        "POST /api/v1/admin/extensions/demo/disable": () => json(200, converging),
        "GET /api/v1/admin/extensions/demo": () => {
          polls++;
          return json(200, converging);
        },
      });
      await renderRouteWithCache(detailPage(), lastStubRoutes());
      const p = en.admin.extensions;
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.click(await screen.findByRole("switch"));
      const dialog = await screen.findByRole("dialog");
      await user.click(
        within(dialog).getByRole("button", { name: p.detail.disableConfirm.confirm }),
      );
      expect(await screen.findByText(p.detail.converging)).toBeTruthy();
      for (let i = 0; i < 26; i++) await vi.advanceTimersByTimeAsync(3000);
      expect(polls).toBe(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it("converging: only GET /:name is polled; a failed poll keeps the last data", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let polls = 0;
      const calls = detailRoutes(plugin({ status: "converging" }), {
        "GET /api/v1/admin/extensions/demo": () => {
          polls++;
          return polls === 1
            ? json(503, { error: { code: "upstream_unavailable", message: "down" } })
            : json(200, plugin({ status: "enabled" }));
        },
      });
      await renderRouteWithCache(detailPage(), lastStubRoutes());
      const p = en.admin.extensions;
      expect(await screen.findByText(p.detail.converging)).toBeTruthy();
      await vi.advanceTimersByTimeAsync(3100);
      await vi.waitFor(() => expect(polls).toBe(1));
      // a failure: the last data (converging) stays, no error page
      expect(screen.getByText(p.detail.converging)).toBeTruthy();
      expect(screen.getByRole("button", { name: p.detail.replicasTitle })).toBeTruthy();
      await vi.advanceTimersByTimeAsync(3100);
      await vi.waitFor(() => expect(screen.queryByText(p.detail.converging)).toBeNull());
      // the list is not read again: only this extension is polled
      expect(calls.filter((c) => c.url === "/api/v1/admin/extensions").length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(LOCALES)(
    "config: read-only fields name their source and cannot change; secrets are never echoed, only set or cleared; a save sends only the changes (%s)",
    async (locale) => {
      const p = msgs[locale].admin.extensions;
      const sf = msgs[locale].configForm;
      const calls = detailRoutes(plugin(), {
        "GET /api/v1/admin/extensions/demo/guides": () => json(200, { guides: [] }),
        "GET /api/v1/admin/extensions/demo/config": () =>
          json(200, {
            plugin: "demo",
            version: "1.0.0",
            configurable: true,
            schema: {
              type: "object",
              properties: {
                region: { type: "string" },
                greeting: { type: "string", default: "hi" },
                token: { type: "string", "x-secret": true },
                limits: { type: "object", properties: { burst: { type: "integer" } } },
              },
            },
            fields: [
              {
                path: "region",
                secret: false,
                hot: false,
                source: "file",
                readonly: true,
                value: "eu-1",
              },
              {
                path: "greeting",
                secret: false,
                hot: true,
                source: "default",
                readonly: false,
                value: "hi",
              },
              { path: "token", secret: true, hot: false, source: "db", readonly: false, set: true },
              { path: "limits.burst", secret: false, hot: false, source: "unset", readonly: false },
            ],
            valid: true,
            validated: true,
            issues: [],
          }),
        "PUT /api/v1/admin/extensions/demo/config": (c) =>
          json(200, {
            plugin: "demo",
            version: "1.0.0",
            configurable: true,
            schema: null,
            fields: [],
            valid: true,
            validated: true,
            issues: [],
            echo: bodyOf(c),
          }),
      });
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      const user = userEvent.setup();
      const region = (await screen.findByLabelText("region")) as HTMLInputElement;
      expect(region.disabled).toBe(true);
      expect(region.value).toBe("eu-1");
      expect(
        screen.getAllByText(locale === "zh" ? /来自配置文件/ : /From the config file/).length,
      ).toBeGreaterThan(0);
      // a secret: no value echoed, a password box, can be cleared
      const token = screen.getByLabelText("token") as HTMLInputElement;
      expect(token.type).toBe("password");
      expect(token.value).toBe("");
      expect(
        screen.getByRole("button", { name: fill(sf.clearLabel, { field: "token" }) }),
      ).toBeTruthy();
      // change a hot field, clear the secret, fill a nested field
      const greeting = screen.getByLabelText("greeting") as HTMLInputElement;
      await user.clear(greeting);
      await user.type(greeting, "hello");
      await user.click(
        screen.getByRole("button", { name: fill(sf.clearLabel, { field: "token" }) }),
      );
      await user.type(screen.getByLabelText("burst"), "5");
      await user.click(screen.getByRole("button", { name: p.config.save }));
      await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        values: { greeting: "hello", token: null, "limits.burst": 5 },
      });
    },
  );

  it("replacing a set secret: the identical view back still resets the form (not dirty, input empty)", async () => {
    const p = en.admin.extensions;
    // a plain secret already set: saving a new value returns the same view as before
    const view = {
      plugin: "demo",
      version: "1.0.0",
      configurable: true,
      schema: { type: "object", properties: { token: { type: "string", "x-secret": true } } },
      fields: [
        { path: "token", secret: true, hot: false, source: "db", readonly: false, set: true },
      ],
      valid: true,
      validated: true,
      issues: [],
    };
    const calls = detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo/guides": () => json(200, { guides: [] }),
      "GET /api/v1/admin/extensions/demo/config": () => json(200, view),
      "PUT /api/v1/admin/extensions/demo/config": () => json(200, view),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
    const user = userEvent.setup();
    const sf = en.configForm;
    await user.click(
      await screen.findByRole("button", { name: fill(sf.replaceLabel, { field: "token" }) }),
    );
    await user.type(screen.getByLabelText("token"), "sk-new");
    const save = screen.getByRole("button", { name: p.config.save }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await user.click(save);
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "PUT").length).toBe(1));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ values: { token: "sk-new" } });
    await vi.waitFor(() =>
      expect((screen.getByLabelText("token") as HTMLInputElement).value).toBe(""),
    );
    expect(
      (screen.getByRole("button", { name: p.config.save }) as HTMLButtonElement).disabled,
    ).toBe(true);
    // back to "set, keep": Replace is offered again
    expect(
      screen.getByRole("button", { name: fill(sf.replaceLabel, { field: "token" }) }),
    ).toBeTruthy();
  });

  /**
   * The pending-config detail page of a plugin without startup-config hints: a required repeater
   * `endpoints` (each a name and a base URL) and a secret record `apiKeys`, nothing set. Returns
   * the stub calls.
   */
  const renderPendingConfig = async () => {
    const calls = detailRoutes(plugin({ status: "pending_config", configValid: false }), {
      "GET /api/v1/admin/extensions/demo/guides": () => json(200, { guides: [] }),
      "GET /api/v1/admin/extensions/demo/config": () =>
        json(200, {
          plugin: "demo",
          displayName: null,
          version: "1.0.0",
          configurable: true,
          schema: {
            type: "object",
            properties: {
              endpoints: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: { name: { type: "string" }, baseUrl: { type: "string" } },
                  required: ["name", "baseUrl"],
                },
              },
              apiKeys: {
                type: "object",
                propertyNames: { type: "string" },
                additionalProperties: { type: "string" },
                "x-secret": true,
              },
            },
            required: ["endpoints"],
          },
          fields: [
            { path: "endpoints", secret: false, hot: false, source: "unset", readonly: false },
            {
              path: "apiKeys",
              secret: true,
              hot: false,
              source: "unset",
              readonly: false,
              set: false,
            },
          ],
          valid: false,
          validated: true,
          issues: [{ path: "endpoints", segments: ["endpoints"], message: "expected array" }],
        }),
      "PUT /api/v1/admin/extensions/demo/config": () =>
        json(200, {
          plugin: "demo",
          version: "1.0.0",
          configurable: true,
          schema: null,
          fields: [],
          valid: true,
          validated: true,
          issues: [],
        }),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
    return calls;
  };

  it("pending config without hints: opens on the form and lists what is missing, without an error", async () => {
    const p = msgs.en.admin.extensions;
    await renderPendingConfig();
    expect(
      await screen.findByText(fill(p.config.pendingMissing, { fields: "endpoints" })),
    ).toBeTruthy();
    // pristine and merely pending: the notice only, no red line and no field error (never the
    // kernel's raw text)
    expect(screen.queryByText("expected array")).toBeNull();
    expect(screen.queryByText(p.config.invalid)).toBeNull();
    expect(screen.queryByText(msgs.en.configForm.errors.addOne)).toBeNull();
    // no startup-config field: no read-only hint
    expect(screen.queryByText(p.config.hint)).toBeNull();
  });

  it("pending config without hints: endpoints as a repeater, keys as a record, saved as entered", async () => {
    const p = msgs.en.admin.extensions;
    const calls = await renderPendingConfig();
    await screen.findByText(fill(p.config.pendingMissing, { fields: "endpoints" }));
    const user = userEvent.setup();
    // one input event per field (a paste) rather than one per character: every input re-renders
    // the whole page, and 35 keystrokes in a row passed the 5 s deadline under load (issue #1569)
    const enter = async (field: HTMLElement, text: string) => {
      await user.click(field);
      await user.paste(text);
    };
    const list = screen.getByRole("group", { name: "endpoints" });
    await user.click(within(list).getByRole("button", { name: /Add/ }));
    await enter(within(list).getByLabelText(/^name/), "vllm");
    await enter(within(list).getByLabelText(/^baseUrl/), "http://vllm.internal/v1");
    const keys = screen.getByRole("group", { name: "apiKeys" });
    await user.click(within(keys).getByRole("button", { name: /Add/ }));
    await enter(within(keys).getByLabelText("Key 1"), "vllm");
    await enter(within(keys).getByLabelText("Value 1"), "sk-1");
    await user.click(screen.getByRole("button", { name: p.config.save }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      values: {
        endpoints: [{ name: "vllm", baseUrl: "http://vllm.internal/v1" }],
        apiKeys: { vllm: "sk-1" },
      },
    });
  });
});

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("two-level extension config on the admin side", () => {
  const LAYERED = {
    plugin: "demo",
    version: "1.0.0",
    configurable: true,
    schema: {
      type: "object",
      properties: {
        region: { type: "string" },
        baseUrl: { type: "string" },
        internal: { type: "string" },
      },
    },
    fields: [
      {
        path: "region",
        secret: false,
        hot: false,
        source: "db",
        readonly: false,
        value: "eu",
        level: "platform",
      },
      {
        path: "baseUrl",
        secret: false,
        hot: false,
        source: "db",
        readonly: false,
        value: "https://p",
        level: "override",
      },
      {
        path: "internal",
        secret: false,
        hot: false,
        source: "db",
        readonly: false,
        value: "x",
        level: "platform",
      },
    ],
    valid: true,
    validated: true,
    issues: [],
    orgMustConfigure: [],
  };
  const COPIES = {
    overrides: [
      {
        orgId: "o2",
        orgName: "Globex",
        createdAt: "2026-11-05T08:00:00.000Z",
        differing: ["baseUrl"],
        secrets: [{ path: "apiKey", set: true }],
      },
    ],
  };

  it.each(LOCALES)(
    "the config tab tags each field platform-only or org-overridable (%s)",
    async (locale) => {
      const m = msgs[locale];
      detailRoutes(plugin(), {
        "GET /api/v1/admin/extensions/demo/guides": () => json(200, { guides: [] }),
        "GET /api/v1/admin/extensions/demo/config": () => json(200, LAYERED),
        "GET /api/v1/admin/extensions/demo/org-overrides": () => json(200, { overrides: [] }),
      });
      await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale });
      await screen.findByLabelText("region");
      for (const level of ["platform", "override"] as const)
        expect(
          screen.getAllByText(m.configForm.level[level], { exact: false }).length,
        ).toBeGreaterThan(0);
    },
  );

  it("the config tab lists the orgs that hold a copy: when, what differs, secrets by state, nothing to edit", async () => {
    const m = en.admin.extensions.orgCopies;
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo/guides": () => json(200, { guides: [] }),
      "GET /api/v1/admin/extensions/demo/config": () => json(200, LAYERED),
      "GET /api/v1/admin/extensions/demo/org-overrides": () => json(200, COPIES),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
    const list = await screen.findByRole("list", { name: m.title });
    expect(within(list).getByText("Globex")).toBeTruthy();
    expect(within(list).getByText(fill(m.differing, { fields: "baseUrl" }))).toBeTruthy();
    expect(within(list).getByText(fill(m.set, { path: "apiKey" }))).toBeTruthy();
    expect(within(list).queryByRole("button")).toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("no org has a copy: says so", async () => {
    detailRoutes(plugin(), {
      "GET /api/v1/admin/extensions/demo/guides": () => json(200, { guides: [] }),
      "GET /api/v1/admin/extensions/demo/config": () => json(200, LAYERED),
      "GET /api/v1/admin/extensions/demo/org-overrides": () => json(200, { overrides: [] }),
    });
    await renderRouteWithCache(detailPage(), lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(en.admin.extensions.orgCopies.empty)).toBeTruthy();
  });
});
