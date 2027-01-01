import { findMixedSections, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { hintKeys } from "../src/components/shell/use-invalidation-stream";
import { desktopOnlyFor, matchRoute } from "../src/lib/query/routes";
import type { Me } from "../src/lib/session";
import { bodyOf, json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { openSelect, optionOf } from "./support/select";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const ORG = "/api/v1/orgs/o1";
const MANAGEMENT_TOUCH_PATHS = [
  "/capabilities/models",
  "/capabilities/models/acme",
  "/capabilities/web-tools?tab=fetch",
  "/capabilities/context",
  "/capabilities/trigger-sources",
];
const ADMIN_ONLY = [
  "/marketplace",
  "/marketplace?tab=discover",
  "/capabilities/models",
  "/capabilities/models/acme",
  "/capabilities/web-tools?tab=fetch",
  "/capabilities/context",
  "/capabilities/trigger-sources",
  "/settings/members?tab=directory",
];
const MEMBER_READS = [
  ["/plugins/extensions", "orgExtensions", "catalog"],
  ["/capabilities/file-previews", "orgFilePreviewers", "orgExtensions"],
] as const;

beforeAll(async () => {
  await preloadRoute(
    "/plugins",
    "/plugins/extensions/fake-im",
    ...ADMIN_ONLY,
    ...MEMBER_READS.map(([path]) => path),
  );
});

afterEach(cleanup);

const viewer = (role: "admin" | "member" | "guest"): Me => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: ME.memberships.map((membership) => ({ ...membership, role })),
});

function queries(path: string, role: "admin" | "member" | "guest") {
  const match = matchRoute(path);
  if (match === null) throw new Error(`No route for ${path}`);
  const me = viewer(role);
  return match.entry.queries({
    me,
    orgId: me.currentOrgId,
    params: match.params,
    search: match.search,
    locale: "en",
    now: 0,
    cookie: () => undefined,
  });
}

describe("org capability prefetch", () => {
  it.each(ADMIN_ONLY)("does not prepare admin-only reads for a member at %s", (path) => {
    expect(queries(path, "member")).toEqual([]);
    expect(queries(path, "admin").length).toBeGreaterThan(0);
  });

  it.each(MEMBER_READS)(
    "reads the scoped projection for members and withholds it from guests at %s",
    (path, ...keys) => {
      expect(queries(path, "member").map((query) => query.queryKey)).toEqual(
        keys.map((key) => ["org", "o1", key]),
      );
      expect(queries(path, "guest")).toEqual([]);
    },
  );
});

describe("org capability touch routes", () => {
  it.each(MANAGEMENT_TOUCH_PATHS)("requires a desktop at %s", (path) => {
    const match = matchRoute(path);
    if (match === null) throw new Error(`No route for ${path}`);
    expect(desktopOnlyFor(match.entry, viewer("admin"))).toBe(true);
  });

  it("lets an org admin read the marketplace on touch", () => {
    const match = matchRoute("/marketplace");
    if (match === null) throw new Error("Missing marketplace route");
    expect(desktopOnlyFor(match.entry, viewer("admin"))).toBe(false);
  });

  it("lets a member read file previews and use channels on touch", () => {
    const preview = matchRoute("/capabilities/file-previews")?.entry;
    const channels = matchRoute("/channels")?.entry;
    if (preview === undefined || channels === undefined) throw new Error("Missing routes");
    expect(desktopOnlyFor(preview, viewer("admin"))).toBe(true);
    expect(desktopOnlyFor(preview, viewer("member"))).toBe(false);
    expect(desktopOnlyFor(channels, viewer("admin"))).toBe(false);
    expect(desktopOnlyFor(channels, viewer("member"))).toBe(false);
  });
});

const adminRead = (call: { url: string }) =>
  call.url.startsWith(ORG) && !call.url.endsWith("/readiness");

describe("org capability document loads", () => {
  it.each(ADMIN_ONLY)("makes no domain request for a member at %s", async (path) => {
    resetNavigation(path);
    const browser = stubApi({});
    const { calls } = await renderRouteWithCache(path, {}, { me: viewer("member") });
    expect(document.querySelector('[data-kind="no-access"]')).not.toBeNull();
    expect([...calls, ...browser].filter(adminRead)).toEqual([]);
  });

  it.each(["member", "guest"] as const)(
    "names directory sync and the admin requirement for a %s",
    async (role) => {
      const path = "/settings/members?tab=directory";
      resetNavigation(path);
      const browser = stubApi({});
      const { calls } = await renderRouteWithCache(path, {}, { me: viewer(role), locale: "en" });
      expect([...calls, ...browser].filter(adminRead)).toEqual([]);
      const denial = document.querySelector('[data-kind="no-access"]');
      expect(denial?.textContent).toContain(en.orgCapability.directory.title);
      expect(denial?.textContent).toContain(en.roles.need.admin);
      expect(denial?.textContent).not.toContain(en.nav.settings);
    },
  );

  it("does not open an administrator's staged upload from a member bookmark", async () => {
    const path = "/plugins?staging=staged-upload";
    resetNavigation(path);
    const routes = {
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
    };
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache(path, routes, { me: viewer("member") });
    expect(screen.getByText(en.plugins.empty)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      [...calls, ...browser]
        .filter(adminRead)
        .map(({ url }) => url)
        .sort(),
    ).toEqual([`${ORG}/catalog`, `${ORG}/extensions`]);
  });

  it("loads an existing staged upload as an administrator", async () => {
    const path = "/plugins?staging=staged-upload";
    resetNavigation(path);
    const stagedUpload = `${ORG}/catalog/uploads/staged-upload`;
    const routes = {
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
      [`GET ${stagedUpload}`]: () =>
        json(404, { error: { code: "plugin.staging_not_found", message: "Expired" } }),
    };
    const browser = stubApi(routes);
    await renderRouteWithCache(path, routes, { me: viewer("admin") });
    await waitFor(() =>
      expect(browser.some((call) => call.url === stagedUpload && call.method === "GET")).toBe(true),
    );
  });

  it("shows file previewers without controls for a member", async () => {
    const path = "/capabilities/file-previews";
    resetNavigation(path);
    const routes = {
      [`GET ${ORG}/file-previewers`]: () =>
        json(200, {
          items: [
            {
              id: "markdown",
              plugin: "reader",
              title: { en: "Markdown", zh: "Markdown" },
              accepts: { mimeTypes: ["text/markdown"], extensions: ["md"] },
              disabled: false,
            },
          ],
        }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [{ plugin: "reader", displayName: { en: "Reader", zh: "阅读器" } }],
        }),
    };
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache(path, routes, { me: viewer("member") });
    expect(await screen.findByText("Markdown")).toBeTruthy();
    // the source names the extension by its display name, not its id (#1725); the name links to it
    expect(screen.getByText("From Reader")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Markdown" }).getAttribute("href")).toBe(
      "/plugins/extensions/reader",
    );
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: /Move Markdown/ })).toBeNull();
    expect([...calls, ...browser].filter(adminRead).map(({ url }) => url)).toEqual([
      `${ORG}/file-previewers`,
      `${ORG}/extensions`,
    ]);
    expect(findMixedSections(document.body)).toEqual([]);
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("shows only the scoped extension list and no management controls for a member", async () => {
    const path = "/plugins/extensions?state=on&capability=web-fetch%401";
    window.history.replaceState(null, "", path);
    resetNavigation(path);
    const available = {
      plugin: "web",
      version: "1.0.0",
      enabled: true,
      available: true,
      needsConfig: false,
      displayName: { en: "Web Reader", zh: "Web Reader" },
      provides: ["web-fetch@1"],
      sourceItemIds: ["reader-package", "not-in-org-catalog"],
    };
    const routes = {
      [`GET ${ORG}/catalog`]: () =>
        json(200, {
          items: [{ id: "reader-package", name: "reader", displayName: { en: "Reader package" } }],
        }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            available,
            { ...available, plugin: "off-reader", displayName: null, enabled: false },
            { ...available, plugin: "search-only", displayName: null, provides: ["web-search@1"] },
            {
              ...available,
              plugin: "unoffered",
              displayName: null,
              enabled: false,
              pluginUsable: false,
            },
          ],
        }),
    };
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache(path, routes, { me: viewer("member") });
    const card = (await screen.findByText("Web Reader")).closest("li");
    expect(screen.queryByText("unoffered")).toBeNull();
    expect(screen.queryByText("off-reader")).toBeNull();
    expect(screen.queryByText("search-only")).toBeNull();
    // the card names its packages in the org's catalog; it links to the extension (#1766)
    expect(card?.textContent).toContain("Reader package");
    expect(screen.getByRole("link", { name: "Web Reader" }).getAttribute("href")).toBe(
      "/plugins/extensions/web",
    );
    expect(document.querySelector('a[href="/plugins/not-in-org-catalog"]')).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect([...calls, ...browser].filter(adminRead).map(({ url }) => url)).toEqual([
      `${ORG}/extensions`,
      `${ORG}/catalog`,
    ]);
  });

  it("names what an extension without extension points contributes, else nothing (#1725)", async () => {
    const path = "/plugins/extensions";
    window.history.replaceState(null, "", path);
    resetNavigation(path);
    const base = {
      version: "1.0.0",
      enabled: true,
      available: true,
      needsConfig: false,
      provides: [],
      sourceItemIds: [],
    };
    const routes = {
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              ...base,
              plugin: "todo",
              displayName: { en: "Todo", zh: "待办" },
              permissions: [
                { category: "tools", items: [] },
                { category: "ui", items: [] },
              ],
            },
            {
              ...base,
              plugin: "quiet",
              displayName: { en: "Quiet", zh: "Quiet" },
              permissions: [],
            },
          ],
        }),
    };
    stubApi(routes);
    await renderRouteWithCache(path, routes, { me: viewer("member"), locale: "en" });
    const todo = (await screen.findByText("Todo")).closest("li");
    const quiet = screen.getByText("Quiet").closest("li");
    const capability = en.extensions.capability;
    expect(todo?.textContent).toContain(`${capability.tools} · ${capability.ui}`);
    expect(quiet?.textContent).not.toContain(capability.tools);
    expect(quiet?.textContent).not.toContain("—");
  });

  it("keeps a direct member extension detail link and displays generic availability", async () => {
    const path = "/plugins/extensions/fake-im";
    resetNavigation(path);
    const routes = {
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "fake-im",
              version: "1.0.0",
              enabled: true,
              available: false,
              needsConfig: false,
              provides: ["directory@1"],
              pluginUsable: true,
              reason: "needs_deployment_config",
            },
          ],
        }),
    };
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache(path, routes, { me: viewer("member") });
    expect(await screen.findByRole("heading", { name: "fake-im", level: 1 })).toBeTruthy();
    expect(screen.getByText(en.extensions.unavailable)).toBeTruthy();
    expect(screen.queryByText(en.extensions.reasons.needs_deployment_config)).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect([...calls, ...browser].filter(adminRead).map(({ url }) => url)).toEqual([
      `${ORG}/extensions`,
    ]);
  });

  it("the marketplace is one list of discovery entries, with no Imported tab (#1766)", async () => {
    const path = "/marketplace";
    resetNavigation(path);
    const routes = {
      [`GET ${ORG}/marketplaces/entries`]: () =>
        json(200, {
          items: [
            {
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
            },
          ],
        }),
    };
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache(path, routes, { me: viewer("admin") });
    expect(await screen.findByText("jina")).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText(en.orgCapability.market.description)).toBeTruthy();
    expect([...calls, ...browser].filter(adminRead).map(({ url }) => url)).toEqual([
      `${ORG}/marketplaces/entries`,
    ]);
  });

  it("prefetches and runs directory sync from the Members tab for an admin", async () => {
    const path = "/settings/members?tab=directory";
    resetNavigation(path);
    const directory = `${ORG}/extensions/fake-im/directory`;
    let synced = false;
    const routes = {
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "fake-im",
              provides: ["directory@1"],
              enabled: true,
              available: true,
              needsConfig: false,
            },
          ],
        }),
      [`GET ${directory}`]: () =>
        json(200, {
          availability: "ready",
          state: synced
            ? {
                orgId: "o1",
                plugin: "fake-im",
                running: false,
                runningSince: null,
                lastStartedAt: "2026-12-08T00:00:00Z",
                lastFinishedAt: "2026-12-08T00:00:01Z",
                lastTrigger: "manual",
                lastOutcome: "synced",
                lastCounts: { added: 1, removed: 0, failed: 0, total: 1, skippedLastOwner: 0 },
                lastErrorCode: null,
                lastError: null,
                lastSuccessAt: "2026-12-08T00:00:01Z",
                consecutiveFailures: 0,
                people: 1,
              }
            : null,
        }),
      [`POST ${directory}/sync`]: () => {
        synced = true;
        return json(202, { jobId: "test-sync" });
      },
    };
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache(path, routes, { me: viewer("admin") });
    expect(calls.filter(adminRead).map(({ url }) => url)).toEqual([`${ORG}/extensions`, directory]);
    const sync = await screen.findByRole("button", { name: /sync.*fake-im/i });
    await userEvent.setup().click(sync);
    await waitFor(() =>
      expect(
        browser.some((call) => call.url === `${directory}/sync` && call.method === "POST"),
      ).toBe(true),
    );
    expect(await screen.findByText(en.extensionCapability.directory.org.lastRun)).toBeTruthy();
    expect(findMixedSections(document.body)).toEqual([]);
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("preserves directory history with no next-run or sync action while paused", async () => {
    const path = "/settings/members?tab=directory";
    resetNavigation(path);
    const directory = `${ORG}/extensions/fake-im/directory`;
    let availability = "paused";
    const routes = {
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "fake-im",
              provides: ["directory@1"],
              enabled: true,
              available: true,
              needsConfig: false,
            },
          ],
        }),
      [`GET ${directory}`]: () =>
        json(200, {
          availability,
          state: {
            orgId: "o1",
            plugin: "fake-im",
            running: false,
            runningSince: null,
            lastStartedAt: "2026-12-08T00:00:00Z",
            lastFinishedAt: "2026-12-08T00:00:01Z",
            lastTrigger: "manual",
            lastOutcome: "failed",
            lastCounts: null,
            lastErrorCode: "list_failed",
            lastError: "Read rejected",
            lastSuccessAt: "2026-12-07T00:00:01Z",
            consecutiveFailures: 1,
            people: 4,
          },
        }),
    };
    const browser = stubApi(routes);
    const { client } = await renderRouteWithCache(path, routes, { me: viewer("admin") });
    expect(await screen.findByText(en.extensionCapability.directory.org.lastSuccess)).toBeTruthy();
    expect(screen.getByText(en.extensionCapability.directory.org.people)).toBeTruthy();
    expect(screen.getByText(en.orgCapability.directory.paused)).toBeTruthy();
    expect(screen.queryByText(en.extensionCapability.directory.org.next)).toBeNull();
    expect(screen.queryByRole("button", { name: /sync/i })).toBeNull();
    expect(browser.some((call) => call.method === "POST")).toBe(false);
    availability = "ready";
    await act(async () => {
      await Promise.all(
        hintKeys("o1", "capabilities").map((queryKey) => client.invalidateQueries({ queryKey })),
      );
    });
    expect(await screen.findByRole("button", { name: en.extensions.sync })).toBeTruthy();
  });

  it("links to remediation when an installed model service cannot serve", async () => {
    const path = "/capabilities/models";
    resetNavigation(path);
    const routes = {
      [`GET ${ORG}/models`]: () => json(200, { providers: [] }),
      [`GET ${ORG}/models/catalog`]: () => json(200, { providers: [] }),
      [`GET ${ORG}/model-purposes`]: () => json(200, { purposes: [] }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "model-fake",
              version: "1.0.0",
              enabled: true,
              pluginUsable: true,
              needsConfig: false,
              available: true,
              provides: ["model-provider@2"],
            },
          ],
        }),
    };
    stubApi(routes);
    await renderRouteWithCache(path, routes, { me: viewer("admin") });
    expect(await screen.findByText(en.orgCapability.models.none)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: en.orgCapability.models.extensions }).getAttribute("href"),
    ).toBe("/plugins/extensions");
    expect(screen.queryByText(en.models.org.noInstalledProviders)).toBeNull();
  });

  it("shows a fallback for an unavailable saved web default and only offers eligible providers", async () => {
    const path = "/capabilities/web-tools?tab=fetch";
    resetNavigation(path);
    const routes = {
      [`GET ${ORG}/extension-points`]: () =>
        json(200, {
          points: [
            {
              point: "web-fetch",
              candidates: ["eligible"],
              default: "paused",
              effective: "eligible",
              effectiveSource: "platform_default",
            },
          ],
        }),
      [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
      [`PUT ${ORG}/extension-points/web-fetch/default`]: () => new Response(null, { status: 204 }),
    };
    const browser = stubApi(routes);
    await renderRouteWithCache(path, routes, { me: viewer("admin") });
    expect(
      screen.getByText("Your saved preference, paused, is currently unavailable."),
    ).toBeTruthy();
    expect(screen.getByText("Using the platform default, eligible.")).toBeTruthy();
    const user = userEvent.setup();
    const listbox = await openSelect(screen.getByRole("combobox"), user);
    expect(listbox.querySelector('[data-value="paused"]')).toBeNull();
    await user.click(optionOf(listbox, "eligible"));
    await waitFor(() => {
      expect(bodyOf(browser.find((call) => call.method === "PUT"))).toEqual({
        extension: "eligible",
      });
    });
    expect(findMixedSections(document.body)).toEqual([]);
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("saves the org trigger choice without dropping a stopped extension's preference", async () => {
    const path = "/capabilities/trigger-sources";
    resetNavigation(path);
    let off = ["local-stopped"];
    const routes = {
      [`GET ${ORG}/automations/event-sources/settings`]: () =>
        json(200, {
          items: [
            {
              source: "fake-trigger",
              name: { en: "Trigger", zh: "Trigger" },
              enabled: !off.includes("fake-trigger"),
              platformAllowed: false,
            },
          ],
          off,
        }),
      [`PATCH ${ORG}/settings`]: () => {
        off = [...off, "fake-trigger"];
        return json(200, { settings: { automations: { eventSourcesOff: off } } });
      },
    };
    const browser = stubApi(routes);
    await renderRouteWithCache(path, routes, { me: viewer("admin") });
    expect(screen.getByText(en.orgCapability.triggers.paused)).toBeTruthy();
    // on but paused by the platform: the state word says it (spec §6.33a)
    expect(
      screen
        .getByRole("listitem")
        .querySelector('[data-part="provider-state"]')
        ?.getAttribute("data-tone"),
    ).toBe("warn");
    expect(screen.queryByText("local-stopped")).toBeNull();
    await userEvent.setup().click(screen.getByRole("switch", { name: /Allow Trigger/ }));
    await waitFor(() => {
      expect(bodyOf(browser.find((call) => call.method === "PATCH"))).toEqual({
        automations: { eventSourcesOff: ["local-stopped", "fake-trigger"] },
      });
    });
  });
  it("lists the org context providers as provider rows with the org switch", async () => {
    const path = "/capabilities/context";
    resetNavigation(path);
    const routes = {
      [`GET ${ORG}/capability-availability/context`]: () =>
        json(200, {
          providers: [
            { point: "context", extension: "notes", enabled: true, effective: false },
            { point: "context", extension: "wiki", enabled: true, effective: true },
          ],
        }),
      [`GET ${ORG}/extensions`]: () =>
        json(200, {
          extensions: [
            {
              plugin: "wiki",
              version: "0.3.1",
              enabled: true,
              configurable: false,
              permissions: [],
              provides: [],
            },
          ],
        }),
    };
    stubApi(routes);
    await renderRouteWithCache(path, routes, { me: viewer("admin"), locale: "en" });
    const list = screen.getByRole("list", { name: en.orgCapability.context.providers });
    const [notes, wiki] = within(list).getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(notes.querySelector('[data-part="provider-state"]')?.textContent).toBe(
      en.platformCapability.unavailable,
    );
    expect(notes.querySelector('[data-part="provider-meta"]')?.textContent).toBe(
      en.orgCapability.context.paused,
    );
    expect(wiki.querySelector('[data-part="provider-state"]')).toBeNull();
    expect(wiki.querySelector('[data-part="provider-meta"]')?.textContent).toBe("v0.3.1");
    expect(
      within(wiki)
        .getByRole("switch", { name: "Use context from wiki" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(findMixedSections(document.body)).toEqual([]);
    expect(findNestedBoxes(document.body)).toEqual([]);
  });
});
