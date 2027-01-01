import { findMixedSections, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import WebCapabilityPage from "../src/app/(app)/admin/capabilities/[section]/page";
import PlatformMarketplacePage from "../src/app/(app)/admin/marketplace/page";
import {
  firstPlatformParam,
  platformMarketplaceFilters,
  platformWebTab,
} from "../src/lib/platform-capability-sections";
import { extensionChangeKeys, marketplaceEntriesQuery } from "../src/lib/query/admin";
import { platformCapabilityQuery } from "../src/lib/query/capability-admin";
import { matchRoute } from "../src/lib/query/routes";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME, testQueryClient } from "./support/render";
import { pickOption } from "./support/select";
import {
  SLACK_CHANNEL_SUMMARY,
  SLACK_CONFIG,
  SLACK_DIRECTORY_ORGS,
  SLACK_LOGIN_SOURCE,
  slackAdminExtension,
} from "./support/slack-extension";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const MODEL_LIST = "/admin/capabilities/models";
const MODEL_API = "/api/v1/admin/capability-availability/model-provider";
const WEB = "/admin/capabilities/web-tools";
const INVT = "/admin/plugins/extensions";
const DETAIL = "/admin/plugins/extensions/slack";
const STORAGE = "/admin/storage";
const API = "/api/v1/admin/extensions";
const AVAILABILITY = "/api/v1/admin/capability-availability/web-search";
const DEFAULTS = "/api/v1/admin/extension-points";
const extension = slackAdminExtension();
const copy = en.platformCapability;

const providerRoutes = [
  ["/admin/capabilities/channels", "channel"],
  ["/admin/capabilities/devices", "device-provider"],
  ["/admin/capabilities/directory", "directory"],
  ["/admin/capabilities/file-previews", "file-preview"],
  ["/admin/capabilities/context", "context"],
  ["/admin/capabilities/local-agents", "conversation-target"],
  ["/admin/capabilities/trigger-sources", "trigger-source"],
  ["/admin/push", "push-provider"],
] as const;

beforeAll(() =>
  preloadRoute(WEB, INVT, DETAIL, STORAGE, MODEL_LIST, ...providerRoutes.map(([route]) => route)),
);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(path: string, me = ME) {
  window.history.replaceState(null, "", path);
  resetNavigation(path);
  return renderRouteWithCache(path, lastStubRoutes(), { locale: "en", me });
}

describe("platform capability pages", () => {
  it("refreshes the saved default and the provider row after a pause", async () => {
    let enabled = true;
    let finishPause!: () => void;
    const pause = new Promise<void>((resolve) => {
      finishPause = resolve;
    });
    const row = () => ({ point: "web-search", extension: "slack", enabled, effective: enabled });
    const calls = stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
      [`GET ${AVAILABILITY}`]: () => json(200, { providers: [row()] }),
      [`PUT ${AVAILABILITY}/slack`]: async () => {
        await pause;
        enabled = false;
        return json(200, row());
      },
      [`GET ${DEFAULTS}`]: () =>
        json(200, {
          points: [
            {
              point: "web-search",
              candidates: enabled ? ["slack"] : [],
              default: "slack",
              effective: enabled ? "slack" : null,
            },
          ],
        }),
    });
    const { container } = await open(WEB);
    const toggle = await screen.findByRole("switch", { name: "Allow Slack" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(copy.web.default, { exact: true })).not.toBeNull();
    expect(findMixedSections(container)).toEqual([]);
    expect(findNestedBoxes(container)).toEqual([]);
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(true));
    finishPause();
    expect(
      await screen.findByText(copy.web.unavailableDefault.replace("{name}", "Slack")),
    ).not.toBeNull();
    expect(screen.getByRole("switch", { name: "Allow Slack" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(bodyOf(calls.find((call) => call.method === "PUT"))).toEqual({ enabled: false });
    expect(calls.filter((call) => call.method === "GET" && call.url === DEFAULTS)).toHaveLength(1);
    expect(calls.filter((call) => call.method === "GET" && call.url === AVAILABILITY)).toHaveLength(
      1,
    );
  });

  it.each(providerRoutes)(
    "preloads and renders the provider control for %s",
    async (route, point) => {
      const path = `/api/v1/admin/capability-availability/${point}`;
      const browser = stubApi({
        [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
        [`GET ${path}`]: () =>
          json(200, { providers: [{ point, extension: "slack", enabled: true, effective: true }] }),
        [`GET ${API}/slack/channel-connections/summary`]: () => json(200, SLACK_CHANNEL_SUMMARY),
        [`GET ${API}/slack/directory/orgs`]: () => json(200, SLACK_DIRECTORY_ORGS),
      });
      const { calls, container } = await open(route);
      expect(await screen.findByRole("switch", { name: "Allow Slack" })).not.toBeNull();
      expect(calls.filter((call) => call.url === path)).toHaveLength(1);
      expect(browser.filter((call) => call.url === path)).toEqual([]);
      expect(findMixedSections(container)).toEqual([]);
      expect(findNestedBoxes(container)).toEqual([]);
    },
  );

  it("distinguishes an unavailable provider from one paused by the platform", async () => {
    const path = "/api/v1/admin/capability-availability/device-provider";
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
      [`GET ${path}`]: () =>
        json(200, {
          providers: [
            { point: "device-provider", extension: "slack", enabled: true, effective: false },
            { point: "device-provider", extension: "paused", enabled: false, effective: false },
          ],
        }),
    });
    await open("/admin/capabilities/devices");
    // on but not serving: the state word says it; off: the switch alone says it (spec §6.33a)
    const unavailable = await screen.findByText(copy.unavailable);
    expect(unavailable.getAttribute("data-tone")).toBe("warn");
    const rows = within(screen.getByRole("list", { name: copy.providers })).getAllByRole(
      "listitem",
    );
    const paused = rows.find((row) => within(row).queryByRole("link", { name: "paused" }));
    expect(paused?.querySelector('[data-part="provider-state"]')).toBeNull();
    expect(paused?.querySelector('[data-part="provider-meta"]')?.textContent).toBe(
      copy.devices.notSelectable,
    );
    expect(screen.getByRole("switch", { name: "Allow paused" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(screen.getByRole("switch", { name: "Allow Slack" }).getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("uses the first repeated market filter and web tab for both page props and prefetch", async () => {
    const filters = { sourceId: ["official", "other"], q: [" search ", "ignore"] };
    const marketUrl = new URLSearchParams([
      ["sourceId", "official"],
      ["sourceId", "other"],
      ["q", " search "],
      ["q", "ignore"],
    ]);
    expect(
      (await PlatformMarketplacePage({ searchParams: Promise.resolve(filters) })).props,
    ).toEqual(platformMarketplaceFilters(marketUrl));
    expect(platformMarketplaceFilters(marketUrl)).toEqual({ sourceId: "official", q: "search" });
    const fetchTab = await WebCapabilityPage({
      params: Promise.resolve({ section: "web-tools" }),
      searchParams: Promise.resolve({ tab: ["fetch", "search"] }),
    });
    expect(fetchTab.props.webTab).toBe(
      platformWebTab(firstPlatformParam(new URLSearchParams("tab=fetch&tab=search"), "tab")),
    );
    expect(fetchTab.props.webTab).toBe("fetch");
    const prefetched = (path: string) => {
      const route = matchRoute(path);
      if (route === null) throw new Error(`Unknown route ${path}`);
      return route.entry
        .queries({
          params: route.params,
          search: route.search,
          me: ME,
          orgId: ME.currentOrgId,
          locale: "en",
          cookie: () => undefined,
          now: 0,
        })
        .map((query) => query.queryKey);
    };
    expect(prefetched(`/admin/marketplace?${marketUrl}`)).toContainEqual(
      marketplaceEntriesQuery("official", "search").queryKey,
    );
    expect(prefetched(`${WEB}?tab=fetch&tab=search`)).toContainEqual(
      platformCapabilityQuery("web-fetch").queryKey,
    );
  });

  it("gates the platform projection on reload and in the mounted view", async () => {
    const calls = stubApi({});
    const view = await open(WEB, { ...ME, account: { ...ME.account, isSuperAdmin: false } });
    expect(view.calls.filter((call) => call.url.startsWith("/api/v1/admin/"))).toEqual([]);
    expect(calls.filter((call) => call.url.startsWith("/api/v1/admin/"))).toEqual([]);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("links a stopped extension to its existing remediation page", async () => {
    const stopped = slackAdminExtension({
      status: "disabled",
      replicas: [],
      desired: { version: "1.4.0", sha256: "a".repeat(64), state: "disabled" },
    });
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [stopped], drainSeconds: 30 }),
      [`GET ${API}/slack/config`]: () => json(200, SLACK_CONFIG),
      [`GET ${API}/slack`]: () => json(200, stopped),
      [`GET ${API}/slack/directory/orgs`]: () => json(200, SLACK_DIRECTORY_ORGS),
      [`GET ${API}/slack/channel-connections/summary`]: () => json(200, SLACK_CHANNEL_SUMMARY),
      [`GET ${API}/slack/org-overrides`]: () => json(200, { overrides: [] }),
      [`GET ${API}/counts/orgs`]: () => json(200, { counts: [{ name: "slack", enabledOrgs: 1 }] }),
      [`GET ${API}/slack/guides`]: () => json(200, { guides: [] }),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, { entries: [], missingRequired: [] }),
      "GET /api/v1/admin/extension-permissions/slack/kills": () => json(200, { kills: [] }),
      "GET /api/v1/admin/login-sources": () => json(200, { items: [SLACK_LOGIN_SOURCE] }),
    });
    const { navigate } = await open(INVT);
    const href = (await screen.findByRole("link", { name: /Slack/ })).getAttribute("href");
    expect(href).toBe(DETAIL);
    // The name column fits its content beside the wrap columns, so names stay whole (#1770)
    const nameHeader = screen
      .getAllByRole("columnheader")
      .find((th) => th.textContent === en.capabilityEntry.extensions);
    expect(nameHeader?.getAttribute("data-fit")).toBe("true");
    await navigate(DETAIL);
    expect(await screen.findByRole("heading", { name: "Slack", level: 1 })).not.toBeNull();
    expect(
      await screen.findByRole("region", { name: en.admin.extensions.tab.status.title }),
    ).not.toBeNull();
  });

  it("lists canonical models from availability even when the ancillary model or extension row is absent", async () => {
    const declaring = (name: string, status: string) =>
      slackAdminExtension({
        name,
        displayName: { en: name, zh: name },
        status,
        provides: ["model-provider@2"],
        permissions: [{ category: "provides", sensitive: false, items: ["model-provider@2"] }],
        desired: {
          version: "1.0.0",
          sha256: "a".repeat(64),
          state: status === "disabled" ? "disabled" : "enabled",
        },
      });
    const eligible = (name: string, enabled: boolean) => ({
      point: "model-provider",
      extension: name,
      enabled,
      effective: enabled,
    });
    const calls = stubApi({
      [`GET ${API}`]: () =>
        json(200, {
          extensions: [
            declaring("model-off", "disabled"),
            declaring("model-rejected", "pending_approval"),
            declaring("model-paused", "enabled"),
          ],
          drainSeconds: 30,
        }),
      [`GET ${MODEL_API}`]: () =>
        json(200, {
          providers: [
            eligible("model-paused", false),
            eligible("catalog-failed", true),
            eligible("registered-only", true),
          ],
        }),
      "GET /api/v1/admin/models": () =>
        json(200, {
          currency: "USD",
          prices: [],
          providers: [
            {
              provider: "catalog-failed",
              plugin: "catalog-failed",
              status: "error",
              models: [],
              error: "private vendor text",
            },
          ],
        }),
      "GET /api/v1/admin/model-purposes": () => json(200, { purposes: [] }),
      "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [] }),
    });
    const { calls: initial } = await open(MODEL_LIST);
    const list = await screen.findByRole("list", { name: en.models.admin.setup.title });
    expect(
      within(list)
        .getAllByRole("switch")
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual(["Allow catalog-failed", "Allow model-paused", "Allow registered-only"]);
    expect(
      within(list).getByRole("switch", { name: "Allow model-paused" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(within(list).getByText(en.models.serviceStatus.connectionFailed)).not.toBeNull();
    expect(within(list).queryByText(/private vendor text/)).toBeNull();
    // the installed services that do not serve fold into the same list after the providers,
    // without a switch (provider list design 2026-12-10, decision 2)
    const names = within(list)
      .getAllByRole("listitem")
      .map((row) => row.querySelector('[data-part="provider-name"]')?.textContent);
    expect(names.slice(3).sort()).toEqual(["model-off", "model-rejected"]);
    for (const row of within(list).getAllByRole("listitem").slice(3)) {
      expect(within(row).queryByRole("switch")).toBeNull();
    }
    expect(within(list).getByRole("link", { name: "registered-only" }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/registered-only",
    );
    // only the installed service the super admin disabled offers Enable, never a provider row
    expect(
      within(list)
        .getAllByRole("button", { name: /enable/i })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Enable model-off"]);
    expect(
      [...initial, ...calls].some((call) =>
        call.url.startsWith("/api/v1/admin/marketplaces/entries"),
      ),
    ).toBe(true);
  });

  it("resets extension filters and paging without removing unrelated address fields", async () => {
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [slackAdminExtension({})], drainSeconds: 30 }),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
    });
    const path = `${INVT}?q=zzz&state=enabled&capability=point%3Apush-provider&page=2&size=50&keep=1`;
    await open(path);
    // The navigation mock clears fragments on setup. Add this page's own anchor afterwards.
    window.history.replaceState(null, "", `${path}#results`);
    const user = userEvent.setup();
    const empty = document.querySelector<HTMLElement>('[data-empty="no-results"]');
    if (!empty) throw new Error("Expected filtered extension results");
    const clear = within(empty).getByRole("button", { name: "Clear filters" });
    clear.focus();
    const matches = clear.matches.bind(clear);
    vi.spyOn(clear, "matches").mockImplementation(
      (selector) => selector === ":focus-visible" || matches(selector),
    );
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("searchbox"));
    expect(window.location.search + window.location.hash).toBe("?size=50&keep=1#results");
  });

  it("finds live packages beyond the initial catalog page and keeps links when a name lookup fails", async () => {
    const linked = slackAdminExtension({ sourceItemIds: ["past-first-page", "lookup-failed"] });
    const catalog = "/api/v1/admin/catalog/items";
    stubApi({
      [`GET ${API}`]: () =>
        json(200, {
          extensions: [
            linked,
            slackAdminExtension({
              name: "unrelated",
              displayName: { en: "Unrelated extension", zh: "无关扩展" },
            }),
          ],
          drainSeconds: 30,
        }),
      [`GET ${catalog}`]: () => json(200, { items: [], nextOffset: 1000 }),
      [`GET ${catalog}/past-first-page`]: () =>
        json(200, {
          item: {
            id: "past-first-page",
            name: "team-address-book",
            displayName: { en: "Team address book", zh: "团队通讯录" },
          },
        }),
      [`GET ${catalog}/lookup-failed`]: () =>
        json(404, { error: { code: "catalog.item_not_found" } }),
    });
    const { calls } = await open(`${INVT}?q=Team%20address%20book`);
    expect(
      (await screen.findAllByRole("link", { name: "Team address book" }))[0]?.getAttribute("href"),
    ).toBe("/admin/plugins/past-first-page");
    expect(document.querySelector('a[href="/admin/plugins/lookup-failed"]')).not.toBeNull();
    expect(screen.queryByRole("link", { name: /Unrelated extension/ })).toBeNull();
    expect(calls.filter((call) => call.url === `${catalog}/past-first-page`)).toHaveLength(1);
  });

  it("invalidates deployment provider rows after an extension lifecycle write without a current org", async () => {
    const client = testQueryClient();
    const query = platformCapabilityQuery("model-provider");
    client.setQueryData(query.queryKey, { providers: [] });
    await Promise.all(
      extensionChangeKeys(null).map((queryKey) => client.invalidateQueries({ queryKey })),
    );
    expect(client.getQueryState(query.queryKey)?.isInvalidated).toBe(true);
  });

  it("labels the selected store by registration and presents its configuration link", async () => {
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
      "GET /api/v1/admin/overview/storage": () =>
        json(200, { extension: "slack", configurationHref: DETAIL }),
    });
    await open(STORAGE);
    expect(await screen.findByText(copy.storage.registered)).not.toBeNull();
    expect(screen.getByText(copy.storage.backendUnchecked)).not.toBeNull();
    expect(
      screen.getByRole("link", { name: copy.storage.configuration }).getAttribute("href"),
    ).toBe(DETAIL);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("draws the store as one provider row of facts with its state word and no switch", async () => {
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
      "GET /api/v1/admin/overview/storage": () =>
        json(200, { extension: "slack", configurationHref: DETAIL }),
    });
    const { container } = await open(STORAGE);
    const list = await screen.findByRole("list", { name: copy.providers });
    const row = within(list).getByRole("listitem");
    expect(row.querySelector('[data-part="provider-meta"]')?.textContent).toBe(
      [copy.storage.extensionEnabled, copy.storage.registered, copy.storage.backendUnchecked].join(
        " · ",
      ),
    );
    expect(row.querySelector('[data-part="provider-state"]')?.textContent).toBe(copy.available);
    expect(row.querySelector('[data-part="provider-switch"]')).toBeNull();
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it("platform web tools: a default provider select saves on change, the rows say 默认 and 当前生效", async () => {
    const providers = [
      { point: "web-search", extension: "slack", enabled: true, effective: true },
      { point: "web-search", extension: "jina", enabled: true, effective: true },
    ];
    let saved: string | null = null;
    const calls = stubApi({
      [`GET ${API}`]: () =>
        json(200, {
          extensions: [
            extension,
            slackAdminExtension({ name: "jina", displayName: { en: "Jina", zh: "Jina" } }),
          ],
          drainSeconds: 30,
        }),
      [`GET ${AVAILABILITY}`]: () => json(200, { providers }),
      [`GET ${DEFAULTS}`]: () =>
        json(200, {
          points: [
            {
              point: "web-search",
              candidates: ["jina", "slack"],
              default: saved,
              effective: saved ?? "slack",
            },
          ],
        }),
      [`PUT ${DEFAULTS}/web-search/default`]: (req) => {
        saved = (JSON.parse(String(req.body)) as { extension: string | null }).extension;
        return new Response(null, { status: 204 });
      },
    });
    const { container } = await open(WEB);
    const select = await screen.findByRole("combobox", { name: copy.web.defaultTitle });
    expect(screen.getByText(copy.web.effectiveOnly.replace("{name}", "Slack"))).not.toBeNull();
    // set default and clear default left the rows: no row action
    const list = screen.getByRole("list", { name: copy.providers });
    expect(within(list).queryAllByRole("button")).toEqual([]);
    await pickOption(select, "jina");
    await waitFor(() =>
      expect(bodyOf(calls.find((call) => call.method === "PUT"))).toEqual({ extension: "jina" }),
    );
    await waitFor(() => {
      const jina = within(screen.getByRole("list", { name: copy.providers }))
        .getAllByRole("listitem")
        .find((row) => within(row).queryByRole("link", { name: "Jina" }));
      expect(jina?.querySelector('[data-part="provider-meta"]')?.textContent).toBe(
        `${copy.web.default} · ${copy.web.effective}`,
      );
    });
    expect(findMixedSections(container)).toEqual([]);
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it("channels: a provider's meta is its version and its connection summary", async () => {
    const path = "/api/v1/admin/capability-availability/channel";
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
      [`GET ${path}`]: () =>
        json(200, {
          providers: [{ point: "channel", extension: "slack", enabled: true, effective: true }],
        }),
      [`GET ${API}/slack/channel-connections/summary`]: () => json(200, SLACK_CHANNEL_SUMMARY),
    });
    await open("/admin/capabilities/channels");
    const list = await screen.findByRole("list", { name: copy.providers });
    await waitFor(() =>
      expect(
        within(list).getByRole("listitem").querySelector('[data-part="provider-meta"]')
          ?.textContent,
      ).toBe("v1.4.0 · 5 in 3 organizations"),
    );
    // on and serving: no state word
    expect(
      within(list).getByRole("listitem").querySelector('[data-part="provider-state"]'),
    ).toBeNull();
  });

  it("offers extension remediation when the answering replica has no selected store", async () => {
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [], drainSeconds: 30 }),
      "GET /api/v1/admin/overview/storage": () =>
        json(503, { error: { code: "storage.unavailable", message: "No store" } }),
    });
    await open(STORAGE);
    expect(await screen.findByText(copy.storage.unregistered)).not.toBeNull();
    expect(
      screen.getByRole("link", { name: en.capabilityEntry.extensions }).getAttribute("href"),
    ).toBe(INVT);
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
