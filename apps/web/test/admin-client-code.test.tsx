import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { declaredPermissions, type StaticExtensionManifest } from "../src/lib/catalog";
import type { ExtensionPermissionReview } from "../src/lib/permission-review";
import { keys } from "../src/lib/query/keys";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";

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
 * Client code on the admin console (client extensions spec §5.4, §10.2, §10.4): 插件界面代码 on
 * 平台设置 (the kill switch and the per-plugin list), 界面代码 on the extension detail (build,
 * files, sizes, reports, 停用界面代码), and the org-upload confirm's 客户端代码 group.
 */

const K = en.admin.settings.clientCode;
const C = en.admin.extensions.clientCode;
const SHA = "b".repeat(64);
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

const SETTINGS = {
  orgCreation: "anyone",
  runConcurrencyOverrides: {},
  priceCurrency: "USD",
  sandboxLimitOverrides: {},
  customConnectors: "allow",
  customSkills: "allow",
  clientExtensions: { enabled: true, disabled: [] as string[] },
};

const CLIENT = {
  build: SHA,
  files: [
    { path: "client.mjs", bytes: 2048 },
    { path: "styles/neon.css", bytes: 512 },
  ],
  apiVersion: 1,
};

function ext(over: Record<string, unknown> = {}) {
  return {
    name: "theme-neon",
    provides: [],
    displayName: { en: "Neon theme", zh: "霓虹主题" },
    version: "1.0.0",
    source: "install",
    installSource: "file",
    required: false,
    sha256: SHA,
    status: "enabled",
    desired: { version: "1.0.0", sha256: SHA, state: "enabled" },
    replicas: [],
    permissions: [
      {
        category: "client",
        sensitive: true,
        items: ["client code"],
        entries: [{ value: "client code", sensitive: true, reason: "client_code" }],
      },
    ],
    added: [],
    addedItems: [],
    removed: [],
    reviewHash: "0123456789abcdef",
    sensitive: true,
    warnings: [],
    configurable: false,
    configValid: true,
    removable: true,
    uiDropped: [],
    client: CLIENT,
    clientReports: [
      {
        orgId: "o1",
        contribution: "brand",
        kind: "render",
        count: 4,
        firstAt: "2026-11-08T08:00:00.000Z",
        lastAt: "2026-11-09T08:00:00.000Z",
        lastMessage: "Cannot read properties of undefined",
      },
    ],
    ...over,
  };
}

const settingsRoutes = (extra: Record<string, (c: Call) => Response> = {}) =>
  stubApi({
    "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
    "GET /api/v1/platform/theme": () => json(200, null),
    "GET /api/v1/admin/settings": () => json(200, SETTINGS),
    "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
    "GET /api/v1/admin/login-sources": () => json(200, { items: [] }),
    "GET /api/v1/admin/ui/arrangement": () => json(200, { slots: [] }),
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    "GET /api/v1/admin/extensions": () =>
      json(200, {
        extensions: [ext(), ext({ name: "plain", displayName: null, client: null })],
        drainSeconds: 30,
      }),
    "PUT /api/v1/admin/settings": (c) =>
      json(200, {
        ...SETTINGS,
        clientExtensions: {
          ...SETTINGS.clientExtensions,
          ...(bodyOf(c) as { clientExtensions: object }).clientExtensions,
        },
      }),
    ...extra,
  });

beforeEach(() => resetNavigation("/admin/settings"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("插件界面代码 on /admin/settings", () => {
  it("the kill switch writes clientExtensions.enabled and invalidates the client set", async () => {
    const calls = settingsRoutes();
    const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
    client.setQueryData(keys.org("o1").clientExtensions(), { enabled: true, items: [] });
    client.setQueryData(keys.deployment().clientExtensions("theme-neon"), {
      enabled: true,
      items: [],
    });
    const section = (await screen.findByRole("heading", { name: K.title })).closest(
      "section",
    ) as HTMLElement;
    // one switch for all, one per plugin with client code (a plugin without any is not listed)
    expect(within(section).getByRole("switch", { name: K.all }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(
      within(section).getByRole("switch", { name: fill(K.pluginLabel, { name: "Neon theme" }) }),
    ).toBeTruthy();
    expect(within(section).queryByText("plain")).toBeNull();
    const neonRow = () =>
      within(section)
        .getByRole("switch", { name: fill(K.pluginLabel, { name: "Neon theme" }) })
        .closest("li") as HTMLElement;
    expect(within(neonRow()).getByText(K.pluginOnHint)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(within(section).getByRole("switch", { name: K.all }));
    expect(within(section).getByText(K.allOffHint)).toBeTruthy();
    // with every plugin's interface code off, no plugin row says it is running
    expect(within(neonRow()).queryByText(K.pluginOnHint)).toBeNull();
    expect(within(neonRow()).getByText(K.pluginAllOffHint)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      clientExtensions: { enabled: false },
    });
    await waitFor(() =>
      expect(client.getQueryState(keys.org("o1").clientExtensions())?.isInvalidated).toBe(true),
    );
    expect(
      client.getQueryState(keys.deployment().clientExtensions("theme-neon"))?.isInvalidated,
    ).toBe(true);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("a plugin's switch writes the disabled list; a stopped plugin stays listed (zh)", async () => {
    const calls = settingsRoutes({
      "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
      "GET /api/v1/platform/theme": () => json(200, null),
      "GET /api/v1/admin/settings": () =>
        json(200, { ...SETTINGS, clientExtensions: { enabled: true, disabled: ["gone"] } }),
    });
    await renderRouteWithCache("/admin/settings", lastStubRoutes(), { locale: "zh" });
    const z = zh.admin.settings.clientCode;
    const section = (await screen.findByRole("heading", { name: z.title })).closest(
      "section",
    ) as HTMLElement;
    // a plugin still listed as stopped, though not installed any more
    expect(
      within(section)
        .getByRole("switch", { name: fill(z.pluginLabel, { name: "gone" }) })
        .getAttribute("aria-checked"),
    ).toBe("false");
    const user = userEvent.setup();
    await user.click(
      within(section).getByRole("switch", { name: fill(z.pluginLabel, { name: "霓虹主题" }) }),
    );
    await user.click(screen.getByRole("button", { name: zh.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      clientExtensions: { disabled: ["gone", "theme-neon"] },
    });
  });
});

const ACME = {
  id: "o1",
  slug: "acme",
  name: "Acme",
  createdAt: "2026-11-01T00:00:00.000Z",
  memberCount: 3,
};

const detailRoutes = (
  view: Record<string, unknown>,
  extra: Record<string, (c: Call) => Response> = {},
) =>
  stubApi({
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    "GET /api/v1/admin/extensions": () => json(200, { extensions: [view], drainSeconds: 30 }),
    // the running state's org counts
    "GET /api/v1/admin/extensions/counts/orgs": () =>
      json(200, { counts: [{ name: "theme-neon", enabledOrgs: 0 }] }),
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
    "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
    "GET /api/v1/platform/theme": () => json(200, null),
    "GET /api/v1/admin/settings": () => json(200, SETTINGS),
    // the reports name orgs: the list is read with the extension
    "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: [ACME] }),
    "PUT /api/v1/admin/settings": (c) =>
      json(200, {
        ...SETTINGS,
        clientExtensions: {
          enabled: true,
          ...(bodyOf(c) as { clientExtensions: object }).clientExtensions,
        },
      }),
    ...extra,
  });

describe("client code on the extension's page (/admin/plugins/extensions/[name])", () => {
  beforeEach(() => resetNavigation("/admin/plugins/extensions/theme-neon"));

  it("the extension's page lists the build and reports and Stop client code writes disabled", async () => {
    const calls = detailRoutes(ext());
    const { client } = await renderRouteWithCache(
      "/admin/plugins/extensions/theme-neon",
      lastStubRoutes(),
    );
    client.setQueryData(keys.org("o1").clientExtensions(), { enabled: true, items: [] });
    expect(await screen.findByText(C.title)).toBeTruthy();
    // the settings were read on the server (the extension has client code): no browser read
    expect(calls.some((c) => c.url === "/api/v1/admin/settings" && c.method === "GET")).toBe(false);
    expect(screen.getByText(C.running)).toBeTruthy();
    expect(screen.getByText(SHA.slice(0, 12))).toBeTruthy();
    expect(screen.getByText("2 files · 2.5 KB")).toBeTruthy();
    const files = screen.getByRole("list", { name: C.filesTitle });
    expect(within(files).getByText("client.mjs")).toBeTruthy();
    expect(within(files).getByText("styles/neon.css")).toBeTruthy();
    const reports = screen.getByRole("list", { name: C.reportsTitle });
    const row = within(reports)
      .getAllByRole("listitem")
      .find((li) => /Cannot read properties/.test(li.textContent ?? ""));
    if (row === undefined) throw new Error("no report row");
    expect(within(row).getByText(C.kind.render)).toBeTruthy();
    expect(row.textContent).toContain("brand");
    expect(row.textContent).toContain("4");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: C.stop }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      clientExtensions: { disabled: ["theme-neon"] },
    });
    // the answer is the setting now: the state and the action flip
    expect(await screen.findByText(C.stoppedState)).toBeTruthy();
    expect(screen.getByRole("button", { name: C.resume })).toBeTruthy();
    expect(client.getQueryState(keys.org("o1").clientExtensions())?.isInvalidated).toBe(true);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("reports name the org; a deleted org has its own line, admin pages theirs", async () => {
    const report = (orgId: string | null, contribution: string) => ({
      orgId,
      contribution,
      kind: "render",
      count: 1,
      firstAt: "2026-11-08T08:00:00.000Z",
      lastAt: "2026-11-09T08:00:00.000Z",
      lastMessage: `failed in ${contribution}`,
    });
    const calls = detailRoutes(
      ext({
        clientReports: [report("o1", "brand"), report("o-gone", "hud"), report(null, "page")],
      }),
    );
    await renderRouteWithCache("/admin/plugins/extensions/theme-neon", lastStubRoutes());
    const reports = await screen.findByRole("list", { name: C.reportsTitle });
    const rowOf = (text: string) => {
      const row = within(reports)
        .getAllByRole("listitem")
        .find((li) => (li.textContent ?? "").includes(text));
      if (row === undefined) throw new Error(`no row ${text}`);
      return row;
    };
    // the org list was read on the server with the extension (reports name orgs)
    expect(calls.some((c) => c.url.startsWith("/api/v1/admin/orgs"))).toBe(false);
    expect(rowOf("failed in brand").textContent).toContain("Acme");
    expect(rowOf("failed in brand").textContent).not.toContain("o1");
    expect(rowOf("failed in hud").textContent).toContain(C.deletedOrg);
    expect(rowOf("failed in page").textContent).toContain(C.adminPages);
  });

  it("Resume client code takes a stopped plugin out of the list; no reports shows the empty line (zh)", async () => {
    const calls = detailRoutes(ext({ clientReports: [] }), {
      "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
      "GET /api/v1/platform/theme": () => json(200, null),
      "GET /api/v1/admin/settings": () =>
        json(200, {
          ...SETTINGS,
          clientExtensions: { enabled: true, disabled: ["other", "theme-neon"] },
        }),
    });
    await renderRouteWithCache("/admin/plugins/extensions/theme-neon", lastStubRoutes(), {
      locale: "zh",
    });
    const z = zh.admin.extensions.clientCode;
    expect(await screen.findByText(z.stoppedState)).toBeTruthy();
    expect(screen.getByText(z.noReports)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: z.resume }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      clientExtensions: { disabled: ["other"] },
    });
  });

  it("Stop client code reads the list fresh, so another super admin's change is kept", async () => {
    let reads = 0;
    const calls = detailRoutes(ext(), {
      // the page read [] on its first load; meanwhile someone stopped "other"
      "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
      "GET /api/v1/platform/theme": () => json(200, null),
      "GET /api/v1/admin/settings": () =>
        json(200, {
          ...SETTINGS,
          clientExtensions: { enabled: true, disabled: reads++ === 0 ? [] : ["other"] },
        }),
    });
    await renderRouteWithCache("/admin/plugins/extensions/theme-neon", lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: C.stop }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      clientExtensions: { disabled: ["other", "theme-neon"] },
    });
  });

  it("an extension without client code shows no client code section and reads no settings", async () => {
    const calls = detailRoutes(ext({ client: null, clientReports: [] }));
    await renderRouteWithCache("/admin/plugins/extensions/theme-neon", lastStubRoutes());
    await screen.findByRole("heading", { name: en.admin.extensions.tab.status.title });
    expect(screen.queryByText(C.title)).toBeNull();
    expect(calls.some((c) => c.url === "/api/v1/admin/settings")).toBe(false);
  });
});

describe("declaredPermissions (the org-upload confirm)", () => {
  const manifest = (
    permissions: StaticExtensionManifest["permissions"],
  ): StaticExtensionManifest => ({
    name: "theme-neon",
    version: "1.0.0",
    sdk: "^0.1.0",
    provides: [],
    requires: [],
    optional: [],
    permissions,
  });

  it("client code and components are sensitive groups of their own; views and embeds stay in ui", () => {
    const groups = declaredPermissions(
      manifest({
        client: true,
        ui: { views: ["board"], embeds: ["app"], components: ["brand", "hero"] },
      }),
      {
        entry: "./dist/client/client.mjs",
        styles: ["./dist/client/styles/neon.css"],
        assets: ["./dist/client/assets/logo.svg"],
      },
    );
    expect(groups).toEqual([
      { category: "ui", items: ["board", "app"], sensitive: false },
      { category: "components", items: ["brand", "hero"], sensitive: true },
      {
        category: "client",
        items: [
          "./dist/client/client.mjs",
          "./dist/client/styles/neon.css",
          "./dist/client/assets/logo.svg",
        ],
        sensitive: true,
      },
    ]);
  });

  it("device services are a sensitive group of their own", () => {
    expect(declaredPermissions(manifest({ deviceAccess: { services: ["browser"] } }))).toEqual([
      { category: "deviceAccess", items: ["browser"], sensitive: true },
    ]);
  });

  it("raw egress is a sensitive full-access group of its own", () => {
    const purpose = { zh: "原因", en: "Why" };
    expect(declaredPermissions(manifest({ fullAccess: { rawEgress: { purpose } } }))).toEqual([
      { category: "fullAccess", items: ["raw network egress"], sensitive: true },
    ]);
  });

  it("private endpoint aliases are a sensitive group of their own", () => {
    const purpose = { zh: "访问内部存储", en: "Reach the store" };
    expect(
      declaredPermissions(
        manifest({ net: { privateEndpoints: [{ alias: "object-store", purpose }] } }),
      ),
    ).toEqual([{ category: "privateEndpoints", items: ["object-store"], sensitive: true }]);
  });

  it("personal inbox items are a group of their own, not sensitive", () => {
    expect(declaredPermissions(manifest({ inbox: true }))).toEqual([
      { category: "inbox", items: ["personal inbox items"], sensitive: false },
    ]);
  });

  it("the read-only org facts are groups of their own, not sensitive", () => {
    expect(
      declaredPermissions(
        manifest({
          agents: { read: true },
          conversations: { subjects: true },
          people: { read: true },
        }),
      ),
    ).toEqual([
      { category: "agents", items: ["agents a member may use"], sensitive: false },
      { category: "conversations", items: ["conversations of its own subjects"], sensitive: false },
      { category: "people", items: ["members' names and avatars"], sensitive: false },
    ]);
  });

  it("emitted event types are a group of their own, not sensitive", () => {
    expect(declaredPermissions(manifest({ triggers: { emit: ["item.created"] } }))).toEqual([
      { category: "triggers", items: ["item.created"], sensitive: false },
    ]);
  });

  it("routes show their access; public and embed routes form their own groups", () => {
    const groups = declaredPermissions(
      manifest({
        http: [
          { method: "GET", path: "/items", access: "member" },
          { method: "PUT", path: "/settings", access: "admin" },
          { method: "POST", path: "/hook", access: "public" },
          { method: "GET", path: "/ui/data", access: "embed" },
        ],
      }),
    );
    expect(groups).toEqual([
      {
        category: "http",
        items: ["GET /items (member)", "PUT /settings (admin)"],
        sensitive: false,
      },
      {
        category: "publicRoutes",
        items: ["POST /hook (public)"],
        sensitive: false,
      },
      {
        category: "embedRoutes",
        items: ["GET /ui/data (embed)"],
        sensitive: false,
      },
    ]);
  });

  it("without the client section the group names the permission key", () => {
    expect(declaredPermissions(manifest({ client: true }))).toEqual([
      { category: "client", items: ["permissions.client"], sensitive: true },
    ]);
    expect(declaredPermissions(manifest({ tools: ["search"] }))).toEqual([
      { category: "tools", items: ["search"], sensitive: false },
    ]);
  });
});

describe("客户端代码 with sizes in the reviews", () => {
  it.each([false, true])(
    "the pending build review shows its files (scoped review: %s)",
    async (scoped) => {
      const scopeOrg = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
      const query = scoped ? `?scope=named&orgs=${scopeOrg}` : "";
      const back = "/admin/plugins/pending";
      const page =
        "/admin/plugins/extensions/theme-neon/permissions" +
        query +
        (scoped ? `&back=${encodeURIComponent(back)}` : "");
      const review: ExtensionPermissionReview = {
        plugin: "theme-neon",
        confirmUrl: page,
        ...(scoped && { scopeOrgNames: ["Design"] }),
        revision: { version: "2.0.0", sha512: "b".repeat(128) },
        isolation: "not_configured",
        placement: { server: "full-access", browser: "full-access", device: "none" },
        privateEndpoints: { declared: [], undeclared: [] },
        clientFiles: [
          { path: "./dist/client/client.mjs", size: 2048 },
          { path: "./dist/client/styles/neon.css", size: 512 },
        ],
        review: {
          hash: `review:v1:${SHA}`,
          acknowledge: ["browser"],
          display: {
            rows: [
              {
                key: "ui.component:brand",
                family: "ui.component",
                zh: "显示主题品牌",
                en: "Displays the theme's brand",
                risk: "standard",
                reason: null,
                change: "added",
              },
            ],
            missingPurposes: [],
            unknownKeys: [],
            removed: [],
            execution: { realms: { browser: ["permissions.client"] } },
            approvalScope: scoped
              ? { mode: "named", orgs: [scopeOrg] }
              : { mode: "optional", orgs: [] },
            publisher: { evidence: "none" },
            previous: null,
          },
        },
      };
      resetNavigation(page);
      window.history.replaceState(null, "", page);
      const calls = stubApi({
        [`GET /api/v1/admin/extension-permissions/theme-neon/review${query}`]: () =>
          json(200, review),
        "POST /api/v1/admin/extension-permissions/theme-neon/approve": () =>
          json(200, { grant: { status: "granted", generation: 2 } }),
        // The extension detail can still report the old build while the upgrade waits for approval.
        "GET /api/v1/admin/extensions/theme-neon": () =>
          json(200, ext({ client: { ...CLIENT, files: [{ path: "old.mjs", bytes: 100 }] } })),
      });
      await renderRouteWithCache(page, lastStubRoutes());
      const build = await screen.findByRole("region", { name: en.extensions.category.client });
      expect(within(build).getByText("· ./dist/client/client.mjs · 2 KB")).toBeTruthy();
      expect(within(build).getByText("· ./dist/client/styles/neon.css · 512 B")).toBeTruthy();
      expect(within(build).getByText("2 files, 2.5 KB in total")).toBeTruthy();
      expect(screen.queryByText(/old\.mjs/)).toBeNull();
      // nothing needs reading first, so the standard tier is open: the row names its family and key
      expect(screen.getByText(en.catalog.admin.permissionReview.family.ui_component)).toBeTruthy();
      expect(screen.getByText("brand")).toBeTruthy();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
      if (!scoped) return;
      expect(screen.getByText(en.admin.extensions.approve.targetScope)).toBeTruthy();
      expect(screen.getByText(`${en.catalog.scope.named} · Design`)).toBeTruthy();
      const user = userEvent.setup();
      const approve = screen.getByRole("button", { name: en.admin.extensions.approve.submit });
      expect((approve as HTMLButtonElement).disabled).toBe(true);
      await user.click(screen.getByRole("checkbox"));
      await user.click(approve);
      await waitFor(() =>
        expect(bodyOf(calls.find((call) => call.url.endsWith("/approve")))).toMatchObject({
          approvalScope: { mode: "named", orgs: [scopeOrg] },
          reviewHash: review.review.hash,
          fullAccessAcknowledgement: { reviewHash: review.review.hash, realms: ["browser"] },
        }),
      );
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith(back));
    },
  );

  it("the org extension page's permission review lists the running build's files with sizes", async () => {
    resetNavigation("/plugins/extensions/theme-neon");
    stubApi({
      "GET /api/v1/orgs/o1/extensions": () =>
        json(200, {
          extensions: [
            {
              plugin: "theme-neon",
              displayName: { en: "Neon theme", zh: "霓虹主题" },
              version: "1.0.0",
              enabled: true,
              configurable: false,
              config: null,
              secrets: [],
              provides: [],
              permissions: ext().permissions,
              client: {
                files: [{ path: "./dist/client/client.mjs", bytes: 2048 }],
                totalBytes: 2048,
                apiVersion: 1,
              },
            },
          ],
        }),
    });
    await renderRouteWithCache("/plugins/extensions/theme-neon", lastStubRoutes());
    const user = userEvent.setup();
    const sheet = await screen.findByRole("region", {
      name: en.plugins.extensionTab.details.title,
    });
    // the permissions are folded into one line: open them
    await user.click(
      within(sheet).getByRole("button", { name: new RegExp(en.extensions.sensitive) }),
    );
    expect(await within(sheet).findByText("· ./dist/client/client.mjs · 2 KB")).toBeTruthy();
    expect(within(sheet).getByText("1 file, 2 KB in total")).toBeTruthy();
  });
});
