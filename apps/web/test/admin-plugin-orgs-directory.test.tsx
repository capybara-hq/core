import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { type Call, json, kernelPage, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { SLACK_DIRECTORY_ORGS, slackAdminExtension } from "./support/slack-extension";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const params = { current: {} as Record<string, string> };
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

beforeEach(() => window.history.replaceState(null, "", "/"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const D = en.extensionCapability.directory;
const ID = "11111111-1111-4111-8111-111111111111";
const PATH = `/admin/plugins/${ID}`;
const T = "2026-10-22T00:00:00.000Z";

/** The Slack plugin: every org (scope all), its extension providing a directory. */
const ITEM = {
  id: ID,
  name: "slack",
  publisher: "Capybara",
  displayName: null,
  description: "Slack",
  scope: "all",
  scopeOrgs: [],
  builtin: false,
  disabled: false,
  shownToOthers: true,
  enabledOrgs: 21,
  pending: false,
  permissionsHash: null,
  latestVersion: "1.4.0",
  versions: ["1.4.0"],
  installs: 21,
  source: "file",
  marketplaceId: null,
  latestMarketplaceVersion: null,
  newerInMarketplace: false,
  contentChanged: false,
  componentCounts: { extension: 1, skills: 0, connectorTemplates: 0, agentTemplates: 0 },
  sourceFormat: "capybara",
  updatedAt: T,
};

const DETAIL = {
  item: { ...ITEM, packageName: "@capybara-hq/plugin-slack", deletedAt: null },
  versions: [
    {
      version: "1.4.0",
      source: "file",
      sourceRef: null,
      integrity: null,
      contentDigest: null,
      sourceDetail: null,
      manifest: { name: "slack", version: "1.4.0", publisher: "Capybara", description: "" },
      size: 1024,
      extensionSha256: "a".repeat(64),
      importedAt: T,
    },
  ],
  hasIcon: false,
};

const org = (id: string, slug: string, name: string) => ({
  id,
  slug,
  name,
  memberCount: 3,
  createdAt: T,
});

function routes(extra: Record<string, (c: Call) => Response> = {}) {
  const ext = slackAdminExtension({ canonicalItemId: ID, sourceItemIds: [ID] });
  return stubApi({
    "GET /api/v1/admin/components?kind=skill": () => json(200, { components: [] }),
    "GET /api/v1/admin/components?kind=connector_template": () => json(200, { components: [] }),
    "GET /api/v1/admin/components?kind=agent_template": () => json(200, { components: [] }),
    "GET /api/v1/admin/extensions": () => json(200, { extensions: [ext], drainSeconds: 30 }),
    "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: [] }),
    "GET /api/v1/admin/catalog/items": () => json(200, { items: [ITEM], nextOffset: null }),
    "GET /api/v1/admin/catalog/items?pending=true": () =>
      json(200, { items: [], nextOffset: null }),
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [] }),
    "GET /api/v1/admin/marketplaces": () => json(200, { offline: true, items: [] }),
    [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, DETAIL),
    "GET /api/v1/admin/orgs": (c) =>
      c.url.includes("page=2")
        ? json(200, kernelPage([org("o21", "zeta", "Zeta")], { page: 2, total: 21 }))
        : json(
            200,
            kernelPage(
              [org("o1", "acme", "Acme"), org("o2", "globex", "Globex"), org("o4", "beta", "Beta")],
              { total: 21 },
            ),
          ),
    "GET /api/v1/admin/extensions/slack/directory/orgs": () => json(200, SLACK_DIRECTORY_ORGS),
    ...extra,
  });
}

describe("directory sync per org on the plugin's 组织 tab (spec §1, decision 2)", () => {
  it("orgs tab shows directory columns, paged with the page in the address", async () => {
    const calls = routes();
    params.current = { itemId: ID };
    window.history.replaceState(null, "", `${PATH}?tab=orgs`);
    resetNavigation(`${PATH}?tab=orgs`);
    await renderRouteWithCache(`${PATH}?tab=orgs`, lastStubRoutes(), { locale: "en" });
    const table = await screen.findByRole("table", { name: en.catalog.admin.detail.tabs.scope });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual(
      expect.arrayContaining([
        D.columns.config,
        D.columns.people,
        D.columns.last,
        D.columns.result,
      ]),
    );
    const row = (name: string) =>
      within(table).getByText(name, { exact: true }).closest("tr") as HTMLElement;
    await within(row("Acme")).findByText("42");
    expect(within(row("Acme")).getByText(D.config.platform)).toBeTruthy();
    expect(within(row("Acme")).getByText(D.outcome.synced)).toBeTruthy();
    // a failure names its outcome and reason; an org keeping its own copy says since when
    expect(within(row("Globex")).getByText(D.outcome.failed)).toBeTruthy();
    expect(within(row("Globex")).getByText(D.code.list_failed)).toBeTruthy();
    expect(row("Globex").textContent).toContain(D.config.ownShort);
    // an org the directory has no row for
    expect(within(row("Beta")).getByText(D.notEnabled)).toBeTruthy();
    // read only: no sync on the platform side
    expect(
      within(table).queryByRole("button", { name: new RegExp(en.extensions.sync) }),
    ).toBeNull();
    // 21 orgs: the next page is read under the table's own address names
    await userEvent.setup().click(screen.getByRole("button", { name: /next/i }));
    expect(await within(table).findByText("Zeta")).toBeTruthy();
    expect(calls.some((c) => c.url.startsWith("/api/v1/admin/orgs?page=2"))).toBe(true);
    expect(window.location.search).toContain("orgsPage=2");
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  async function openOrgs() {
    params.current = { itemId: ID };
    window.history.replaceState(null, "", `${PATH}?tab=orgs`);
    resetNavigation(`${PATH}?tab=orgs`);
    await renderRouteWithCache(`${PATH}?tab=orgs`, lastStubRoutes(), { locale: "en" });
    const table = await screen.findByRole("table", { name: en.catalog.admin.detail.tabs.scope });
    return (name: string) =>
      within(table).getByText(name, { exact: true }).closest("tr") as HTMLElement;
  }

  it("a cut-off directory list reads Unknown for the orgs it did not reach", async () => {
    // every page names a next one: the list stops at its page cap
    routes({
      "GET /api/v1/admin/extensions/slack/directory/orgs": () =>
        json(200, { ...SLACK_DIRECTORY_ORGS, next: "more" }),
    });
    const row = await openOrgs();
    await within(row("Acme")).findByText("42");
    expect(within(row("Beta")).getByText(D.unknown)).toBeTruthy();
    expect(within(row("Beta")).queryByText(D.notEnabled)).toBeNull();
  });

  it("a failed directory read says so with 重试 and reads again", async () => {
    let fail = true;
    routes({
      "GET /api/v1/admin/extensions/slack/directory/orgs": () =>
        fail
          ? json(500, { error: { code: "internal", message: "boom" } })
          : json(200, SLACK_DIRECTORY_ORGS),
    });
    const row = await openOrgs();
    expect(await screen.findByText(D.loadFailed)).toBeTruthy();
    expect(within(row("Beta")).queryByText("…")).toBeNull();
    fail = false;
    await userEvent.setup().click(screen.getByRole("button", { name: D.retry }));
    await within(row("Acme")).findByText("42");
    expect(within(row("Beta")).getByText(D.notEnabled)).toBeTruthy();
    expect(screen.queryByText(D.loadFailed)).toBeNull();
  });
});
