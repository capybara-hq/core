import {
  describeMixedSection,
  describeNestedBox,
  findMixedSections,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { type Call, json, kernelPage, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import {
  SLACK_CHANNEL_SUMMARY,
  SLACK_CONFIG,
  SLACK_DIRECTORY_ORGS,
  SLACK_LOGIN_SOURCE,
  slackAdminExtension,
} from "./support/slack-extension";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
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

const C = en.extensionCapability;
const D = C.directory;
const ID = "11111111-1111-4111-8111-111111111111";
const PLUGIN_PATH = `/admin/plugins/${ID}`;
const EXTENSION_PATH = "/admin/plugins/extensions/slack";
const API = "/api/v1/admin/extensions/slack";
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

/** 21 orgs' directory rows: the first three of the fixture, then plain synced ones. */
const MANY_DIRECTORY_ORGS = {
  items: [
    ...SLACK_DIRECTORY_ORGS.items,
    ...Array.from({ length: 18 }, (_, i) => ({
      ...SLACK_DIRECTORY_ORGS.items[0],
      orgId: `o${i + 4}`,
      orgName: `Org ${String(i + 4).padStart(2, "0")}`,
      people: 1,
    })),
  ],
  next: null,
};

/** The plugin package page and its extension's page (Slack ships in its own plugin). */
function routes(extra: Record<string, (c: Call) => Response> = {}) {
  const ext = slackAdminExtension({ canonicalItemId: ID, sourceItemIds: [ID] });
  return stubApi({
    "GET /api/v1/admin/components?kind=skill": () => json(200, { components: [] }),
    "GET /api/v1/admin/components?kind=connector_template": () => json(200, { components: [] }),
    "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
    "GET /api/v1/admin/components?kind=agent_template": () => json(200, { components: [] }),
    "GET /api/v1/admin/extensions": () => json(200, { extensions: [ext], drainSeconds: 30 }),
    "GET /api/v1/admin/extensions/counts/orgs": () =>
      json(200, { counts: [{ name: "slack", enabledOrgs: 3 }] }),
    [`GET ${API}`]: () => json(200, ext),
    [`GET ${API}/guides`]: () => json(200, { guides: [] }),
    "GET /api/v1/admin/extension-permissions/slack/kills": () => json(200, { kills: [] }),
    [`GET ${API}/config`]: () => json(200, SLACK_CONFIG),
    [`GET ${API}/org-overrides`]: () => json(200, { overrides: [] }),
    [`GET ${API}/channel-connections/summary`]: () => json(200, SLACK_CHANNEL_SUMMARY),
    [`GET ${API}/directory/orgs`]: () => json(200, SLACK_DIRECTORY_ORGS),
    "GET /api/v1/admin/login-sources": () => json(200, { items: [SLACK_LOGIN_SOURCE] }),
    "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: [] }),
    "GET /api/v1/admin/catalog/items": () => json(200, { items: [ITEM], nextOffset: null }),
    "GET /api/v1/admin/catalog/items?pending=true": () =>
      json(200, { items: [], nextOffset: null }),
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    "GET /api/v1/admin/catalog/requests": () => json(200, { requests: [] }),
    "GET /api/v1/admin/marketplaces": () => json(200, { offline: true, items: [] }),
    [`GET /api/v1/admin/catalog/items/${ID}`]: () => json(200, DETAIL),
    "GET /api/v1/admin/orgs": () =>
      json(
        200,
        kernelPage(
          [org("o1", "acme", "Acme"), org("o2", "globex", "Globex"), org("o4", "beta", "Beta")],
          { total: 3 },
        ),
      ),
    ...extra,
  });
}

async function openExtension() {
  resetNavigation(EXTENSION_PATH);
  window.history.replaceState(null, "", EXTENSION_PATH);
  await renderRouteWithCache(EXTENSION_PATH, lastStubRoutes(), { locale: "en" });
  return screen.findByRole("region", { name: D.flushTitle });
}

describe("the package's 范围 tab carries no run state (plugin package and extension spec §1)", () => {
  it("?tab=orgs reads as 范围: the orgs the scope gives the plugin to, no directory columns", async () => {
    routes();
    window.history.replaceState(null, "", `${PLUGIN_PATH}?tab=orgs`);
    resetNavigation(`${PLUGIN_PATH}?tab=orgs`);
    await renderRouteWithCache(`${PLUGIN_PATH}?tab=orgs`, lastStubRoutes(), { locale: "en" });
    const table = await screen.findByRole("table", { name: en.catalog.admin.detail.tabs.scope });
    await within(table).findByText("Acme");
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual([
      en.catalog.admin.detail.orgColumns.name,
      en.catalog.admin.detail.orgColumns.slug,
    ]);
    for (const column of [D.columns.config, D.columns.people, D.columns.last, D.columns.result])
      expect(headers).not.toContain(column);
  });
});

describe("各组织的同步 on the extension page of a plugin's own extension (spec §3, decision 2)", () => {
  it("follows 通讯录 with every org's sync, paged with the page in the address", async () => {
    const calls = routes({ [`GET ${API}/directory/orgs`]: () => json(200, MANY_DIRECTORY_ORGS) });
    const orgs = await openExtension();
    // right after 通讯录 (english-comments-ok: zh UI label)
    const directory = screen.getByRole("region", { name: C.title.directory });
    expect(directory.compareDocumentPosition(orgs) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    const sections = [...document.querySelectorAll("section[id]")].map((s) => s.id);
    expect(sections[sections.indexOf("capability-directory") + 1]).toBe(
      "capability-directory-orgs",
    );
    const table = within(orgs).getByRole("table", { name: D.flushTitle });
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual([
      D.columns.org,
      D.columns.config,
      D.columns.people,
      D.columns.last,
      D.columns.result,
    ]);
    const row = (name: string) =>
      within(table).getByText(name, { exact: true }).closest("tr") as HTMLElement;
    expect(within(row("Acme")).getByText("42")).toBeTruthy();
    expect(within(row("Acme")).getByText(D.config.platform)).toBeTruthy();
    expect(within(row("Acme")).getByText(D.outcome.synced)).toBeTruthy();
    // a failure names its outcome and reason; an org keeping its own copy says since when
    expect(within(row("Globex")).getByText(D.outcome.failed)).toBeTruthy();
    expect(within(row("Globex")).getByText(D.code.list_failed)).toBeTruthy();
    expect(row("Globex").textContent).toContain(D.config.ownShort);
    // read only: no sync on the platform side
    expect(within(orgs).queryByRole("button", { name: new RegExp(en.extensions.sync) })).toBeNull();
    // 21 orgs: the next page under the section's own address names, read from the cached list
    await userEvent.setup().click(within(orgs).getByRole("button", { name: /next/i }));
    expect(await within(table).findByText("Org 21")).toBeTruthy();
    expect(window.location.search).toContain("dirOrgsPage=2");
    // the page is the cached list's: no second read
    expect(calls.filter((c) => c.url.startsWith(`${API}/directory/orgs`)).length).toBeLessThan(2);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
  });

  it("a cut-off list says how many orgs it counted", async () => {
    // every page names a next one: the list stops at its page cap
    routes({
      [`GET ${API}/directory/orgs`]: () => json(200, { ...SLACK_DIRECTORY_ORGS, next: "more" }),
    });
    const orgs = await openExtension();
    await within(orgs).findAllByText("Acme");
    expect(orgs.textContent).toMatch(/\(only the first \d+ organizations counted\)/);
  });

  it("a failed read says so with a retry and reads again", async () => {
    let fail = true;
    routes({
      [`GET ${API}/directory/orgs`]: () =>
        fail
          ? json(500, { error: { code: "internal", message: "boom" } })
          : json(200, SLACK_DIRECTORY_ORGS),
    });
    const orgs = await openExtension();
    const retry = await within(orgs).findByRole("button", { name: /retry/i });
    fail = false;
    await userEvent.setup().click(retry);
    const table = within(orgs).getByRole("table", { name: D.flushTitle });
    expect(await within(table).findByText("Acme")).toBeTruthy();
  });
});
