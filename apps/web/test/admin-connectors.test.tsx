// The admin console's 连接器 tab (spec 2026-11-10-admin-agents-connectors §3.4, §3.5, §5): every
// org's connectors with the org / status filters and the name search, the read-only detail with
// 停用 / 启用 and 删除, and the mutations' cache invalidation.
import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ADMIN_PAGES } from "../src/components/admin-nav";
import { SEARCH_DEBOUNCE_MS } from "../src/components/paged-table";
import { activeAdminOf } from "../src/components/shell/nav";
import { APP_PAGES } from "../src/components/shell/path";
import { adminConnectorsQuery } from "../src/lib/query/admin-items";
import { bodyOf, json, kernelPage, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { personAvatarSrc, personInitial } from "./support/person";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { pickOption } from "./support/select";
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

const C = en.adminItems.connectors;
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const T = "2026-11-06T00:00:00.000Z";
const NOT_ADMIN = { ...ME, account: { ...ME.account, isSuperAdmin: false } };

const ORGS = kernelPage(
  [
    { id: "o1", slug: "acme", name: "Acme", memberCount: 3, createdAt: T },
    { id: "o2", slug: "beta", name: "Beta", memberCount: 4, createdAt: T },
  ],
  { limitDefaults: {} },
);

const row = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  orgId: "o1",
  orgName: "Acme",
  name: "Jira",
  slug: "jira",
  connector: "mcp",
  status: "active",
  platformTemplateId: "ct1",
  templateName: "jira-kit",
  catalogItemId: null,
  toolCount: 4,
  toolsSyncedAt: T,
  createdBy: "u1",
  createdByName: "Grant",
  createdByAvatarUrl: "/api/v1/accounts/u1/avatar?v=abc123",
  createdAt: T,
  updatedAt: T,
  ...over,
});
const ROWS = [
  row(),
  row({
    id: "c2",
    orgId: "o2",
    orgName: "Beta",
    name: "Billing API",
    slug: "billing",
    connector: "openapi",
    status: "disabled",
    platformTemplateId: null,
    templateName: null,
    toolCount: 0,
    toolsSyncedAt: null,
    createdByName: "Lin",
    createdByAvatarUrl: null,
  }),
];
const DETAIL = {
  ...row(),
  endpoint: { url: "https://jira.example.test/mcp", spec: { size: 1200, sha256: "abc123" } },
  auth: { type: "bearer", ownership: "personal" },
  tools: [
    { name: "search", title: "Search issues", status: "enabled", defaultPolicy: "allow" },
    { name: "create", title: null, status: "pending_review", defaultPolicy: "ask" },
    { name: "purge", title: "Purge", status: "disabled", defaultPolicy: "deny" },
  ],
};

const LIST = "/api/v1/admin/connectors";
/** Page 1 of the unfiltered list (the page's first read). */
const FIRST_PAGE = { page: 1, size: 20 as const, filters: { orgId: "", status: "", q: "" } };
const base: Routes = {
  "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: ORGS.items }),
  [`GET ${LIST}`]: () => json(200, kernelPage(ROWS)),
  [`GET ${LIST}/c1`]: () => json(200, { connector: DETAIL }),
};

beforeEach(() => {
  resetNavigation("/admin/connectors");
  window.history.replaceState(null, "", "/admin/connectors");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A first load of `path` against `base` plus `routes`; the browser's reads are returned. */
async function open(path: string, routes: Routes = {}) {
  window.history.replaceState(null, "", path);
  const all = { ...base, ...routes };
  const calls = stubApi(all);
  const view = await renderRouteWithCache(path, all);
  return { ...view, calls };
}

describe("/admin/connectors", () => {
  it("lists name, org, kind, template, status, tools, last sync and creator; no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/connectors", base);
    const table = await screen.findByRole("table", { name: C.listLabel });
    expect(browser).toEqual([]);
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(headers).toEqual([
      C.columns.name,
      C.columns.org,
      C.columns.kind,
      C.columns.from,
      C.columns.status,
      C.columns.tools,
      C.columns.synced,
      C.columns.createdBy,
    ]);
    const first = within(table).getByText("Jira").closest("tr") as HTMLElement;
    expect(personAvatarSrc(first)).toBe("/api/v1/accounts/u1/avatar?v=abc123");
    const lin = within(table).getByText("Billing API").closest("tr") as HTMLElement;
    expect(personAvatarSrc(lin)).toBeNull();
    expect(personInitial(lin)).toBe("L");
    expect(within(first).getByText("Acme")).toBeTruthy();
    expect(within(first).getByText("mcp")).toBeTruthy();
    expect(within(first).getByText("jira-kit")).toBeTruthy();
    expect(within(first).getByText(C.status.active)).toBeTruthy();
    expect(within(first).getByText("4")).toBeTruthy();
    expect(first.querySelector("time")).not.toBeNull();
    expect(within(first).getByText("Grant")).toBeTruthy();
    const second = within(table).getByText("Billing API").closest("tr") as HTMLElement;
    expect(within(second).getByText("openapi")).toBeTruthy();
    expect(within(second).getByText(C.status.disabled)).toBeTruthy();
    expect(within(second).getByText(C.never)).toBeTruthy();
    expect(second.querySelector("time")).toBeNull();
    // the header tabs: 连接器 active, 模板 a link
    const items = screen.getByRole("link", { name: en.adminItems.tabs.connectors });
    expect([items.getAttribute("href"), items.getAttribute("aria-current")]).toEqual([
      "/admin/connectors",
      "page",
    ]);
    expect(
      screen.getByRole("link", { name: en.adminItems.tabs.templates }).getAttribute("href"),
    ).toBe("/admin/connectors/templates");
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(zh.adminItems.connectors.status).toEqual({ active: "启用", disabled: "停用" });
  });

  it("a connector the kernel created shows the system as its creator, in the list and the detail", async () => {
    const system = row({ createdBy: null, createdByName: null, createdByAvatarUrl: null });
    await open("/admin/connectors", {
      [`GET ${LIST}`]: () => json(200, kernelPage([system])),
    });
    const table = await screen.findByRole("table", { name: C.listLabel });
    const tr = within(table).getByText("Jira").closest("tr") as HTMLElement;
    expect(within(tr).getByText(C.system)).toBeTruthy();
    expect(personAvatarSrc(tr)).toBeNull();
    cleanup();
    await open("/admin/connectors/c1", {
      [`GET ${LIST}/c1`]: () => json(200, { connector: { ...DETAIL, ...system } }),
    });
    expect(await screen.findByText(C.system)).toBeTruthy();
    expect(zh.adminItems.connectors.system).toBe("系统");
  });

  it("a row opens the connector's detail", async () => {
    await open("/admin/connectors");
    const user = userEvent.setup();
    await user.click(await screen.findByText("Billing API"));
    expect(router.push).toHaveBeenCalledWith("/admin/connectors/c2");
  });

  it("the org and status filters sit in the filter row; a change reads page 1 without the snapshot", async () => {
    const { calls } = await open("/admin/connectors?page=2&asOf=x");
    const user = userEvent.setup();
    const org = await screen.findByRole("combobox", { name: C.filters.org });
    const status = screen.getByRole("combobox", { name: C.filters.status });
    expect(org.textContent).toContain(C.filters.allOrgs);
    expect(status.textContent).toContain(C.filters.allStatuses);
    expect(screen.queryByText(C.filters.status, { selector: "label" })).toBeNull();
    expect(screen.queryByRole("button", { name: en.common.paging.clearFilters })).toBeNull();
    await pickOption(org, "o2", user);
    expect(window.location.search).toBe("?orgId=o2");
    await waitFor(() =>
      expect(calls.map((c) => c.url)).toContain(`${LIST}?page=1&size=20&orgId=o2`),
    );
    await pickOption(screen.getByRole("combobox", { name: C.filters.status }), "disabled", user);
    expect(window.location.search).toBe("?orgId=o2&status=disabled");
    await waitFor(() =>
      expect(calls.map((c) => c.url)).toContain(`${LIST}?page=1&size=20&orgId=o2&status=disabled`),
    );
    await user.type(screen.getByRole("searchbox", { name: C.search }), "bil");
    await waitFor(() => expect(window.location.search).toBe("?orgId=o2&status=disabled&q=bil"));
    await waitFor(() =>
      expect(calls.map((c) => c.url)).toContain(
        `${LIST}?page=1&size=20&orgId=o2&status=disabled&q=bil`,
      ),
    );
    // Clear filters drops them all
    await user.click(screen.getByRole("button", { name: en.common.paging.clearFilters }));
    expect(window.location.search).toBe("");
  });

  it("a filtered first load reads that filter on the server", async () => {
    window.history.replaceState(null, "", "/admin/connectors?orgId=o1&status=active&q=ji");
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache(
      "/admin/connectors?orgId=o1&status=active&q=ji",
      base,
    );
    expect(browser).toEqual([]);
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=1&size=20&orgId=o1&status=active&q=ji`);
  });

  it("the address's page and size are read on the server: the first paint makes no browser read", async () => {
    window.history.replaceState(null, "", "/admin/connectors?page=3&size=100");
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/admin/connectors?page=3&size=100", {
      ...base,
      [`GET ${LIST}`]: () => json(200, kernelPage([ROWS[1]], { page: 3, size: 100, total: 201 })),
    });
    expect(browser).toEqual([]);
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=3&size=100`);
    expect(await screen.findByText("Billing API")).toBeTruthy();
  });

  it("Next reads page 2 and writes it to the address", async () => {
    const { calls } = await open("/admin/connectors", {
      [`GET ${LIST}`]: (c) =>
        c.url.includes("page=2")
          ? json(200, kernelPage([ROWS[1]], { page: 2, total: 21 }))
          : json(200, kernelPage([ROWS[0]], { total: 21 })),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /next/i }));
    expect(await screen.findByText("Billing API")).toBeTruthy();
    expect(window.location.search).toBe("?page=2");
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=2&size=20`);
  });

  it("compact: the next page is read from the list's end, no pagination", async () => {
    stubWindowWidth(390);
    stubInView();
    const { calls } = await open("/admin/connectors", {
      [`GET ${LIST}`]: (c) =>
        c.url.includes("page=2")
          ? json(200, kernelPage([ROWS[1]], { page: 2, total: 21 }))
          : json(200, kernelPage([ROWS[0]], { total: 21 })),
    });
    expect(await screen.findByText("Billing API")).toBeTruthy();
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=2&size=20`);
    expect(screen.queryByRole("navigation", { name: "Pagination" })).toBeNull();
  });

  it("compact: a failed next page shows Retry, which reads it again", async () => {
    stubWindowWidth(390);
    stubInView();
    let fail = true;
    await open("/admin/connectors", {
      [`GET ${LIST}`]: (c) => {
        if (!c.url.includes("page=2")) return json(200, kernelPage([ROWS[0]], { total: 21 }));
        return fail
          ? json(500, { error: { code: "internal", message: "boom" } })
          : json(200, kernelPage([ROWS[1]], { page: 2, total: 21 }));
      },
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("Billing API")).toBeNull();
    fail = false;
    await userEvent.setup().click(retry);
    expect(await screen.findByText("Billing API")).toBeTruthy();
  });

  it("empty: no org has added a connector yet", async () => {
    await open("/admin/connectors", {
      [`GET ${LIST}`]: () => json(200, kernelPage([])),
    });
    expect(await screen.findByText(C.empty)).toBeTruthy();
    expect(zh.adminItems.connectors.empty).toBe("还没有组织添加连接器");
  });

  it("an empty cache shows the table's loading state, then the rows", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/admin/connectors", {
      ...base,
      [`GET ${LIST}`]: async () => {
        await gate;
        return json(200, kernelPage(ROWS));
      },
    });
    await vi.waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
    await act(async () => release());
    expect(await screen.findByText("Jira")).toBeTruthy();
  });

  it("a non super admin gets no access and no admin read", async () => {
    const calls = stubApi({});
    await renderRouteWithCache("/admin/connectors", base, { me: NOT_ADMIN });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    expect(calls).toEqual([]);
  });
});

describe("/admin/connectors/[id]", () => {
  it("shows the facts, the endpoint view and the tools; no credential section; no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/connectors/c1", base);
    expect(await screen.findByRole("heading", { level: 1, name: "Jira" })).toBeTruthy();
    expect(browser).toEqual([]);
    expect(template("DetailPage")).not.toBeNull();
    expect(screen.getByText("Acme")).toBeTruthy();
    expect(screen.getByText("mcp")).toBeTruthy();
    expect(screen.getByText(C.fromPlatform)).toBeTruthy();
    // auth: type and ownership only
    expect(personAvatarSrc(document.body)).toBe("/api/v1/accounts/u1/avatar?v=abc123");
    expect(screen.getByText(C.detail.auth.bearer)).toBeTruthy();
    expect(screen.getByText(C.detail.ownership.personal)).toBeTruthy();
    // the endpoint view as given (large fields as size and sha256)
    const body = document.body.textContent ?? "";
    expect(body).toContain("https://jira.example.test/mcp");
    expect(body).toContain("abc123");
    // the tools: title or name, status and policy
    const tools = screen.getByRole("table", { name: C.detail.sections.tools });
    const text = within(tools)
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.textContent ?? "");
    expect(text[0]).toContain("Search issues");
    expect(text[0]).toContain(C.detail.toolStatus.enabled);
    expect(text[0]).toContain(C.detail.policy.allow);
    expect(text[1]).toContain("create");
    expect(text[1]).toContain(C.detail.toolStatus.pending_review);
    expect(text[1]).toContain(C.detail.policy.ask);
    expect(text[2]).toContain(C.detail.toolStatus.disabled);
    expect(text[2]).toContain(C.detail.policy.deny);
    // no credential section, nothing about a member's credential
    expect(screen.queryByText(/credential/i)).toBeNull();
    expect(screen.queryByText(/凭据/)).toBeNull();
    expect(screen.queryByRole("heading", { name: /credential/i })).toBeNull();
    // the actions: 停用 while active, 删除
    expect(screen.getByRole("button", { name: C.actions.disable })).toBeTruthy();
    expect(screen.queryByRole("button", { name: C.actions.enable })).toBeNull();
    expect(screen.getByRole("button", { name: C.actions.delete })).toBeTruthy();
    // the path links back to the list
    expect(screen.getByRole("link", { name: en.path.admin.connectors }).getAttribute("href")).toBe(
      "/admin/connectors",
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(zh.adminItems.connectors.actions).toEqual({
      disable: "停用",
      enable: "启用",
      delete: "删除",
    });
  });

  it("keeps keyboard focus in the tool filter sheet and shows fallback names once", async () => {
    stubWindowWidth(390);
    const user = userEvent.setup();
    await open("/admin/connectors/c1?q=absent-tool");
    const trigger = await screen.findByRole("button", { name: "Filters" });
    await user.click(trigger);
    const sheet = await screen.findByRole("dialog", { name: "Filters" });
    const clear = within(sheet).getByRole("button", { name: en.common.paging.clearFilters });
    clear.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(
      within(sheet).getByRole("combobox", { name: C.detail.toolsTable.status }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    const table = await screen.findByRole("table", { name: C.detail.sections.tools });
    expect(within(table).getAllByText("create")).toHaveLength(1);
    expect(within(table).getByText("search")).toBeTruthy();
  });

  it.each([0, 1])(
    "returns keyboard focus to tool search after clearing with button %i",
    async (index) => {
      const user = userEvent.setup();
      await open("/admin/connectors/c1?q=absent-tool");
      await screen.findByText(C.detail.toolsTable.noMatch);
      const clear = screen.getAllByRole("button", { name: en.common.paging.clearFilters })[index];
      if (!clear) throw new Error("Missing clear action");
      clear.focus();
      // jsdom does not track keyboard modality for :focus-visible.
      const matches = clear.matches.bind(clear);
      vi.spyOn(clear, "matches").mockImplementation((selector) =>
        selector === ":focus-visible" ? true : matches(selector),
      );
      await user.keyboard("{Enter}");
      expect(screen.getByText("Search issues")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole("searchbox"));
    },
  );

  it("loads a shared page and filters by tool name, identifier, status and policy", async () => {
    const tools = Array.from({ length: 44 }, (_, i) => ({
      name: `identifier_${i + 1}`,
      title: `Tool ${i + 1}`,
      status: i === 43 ? "disabled" : "enabled",
      defaultPolicy: i < 22 ? "allow" : "ask",
    }));
    await open("/admin/connectors/c1?page=2&defaultPolicy=ask", {
      [`GET ${LIST}/c1`]: () => json(200, { connector: { ...DETAIL, tools } }),
    });
    const table = await screen.findByRole("table", { name: C.detail.sections.tools });
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(within(table).getByText("Tool 44")).toBeTruthy();
    expect(within(table).queryByText("Tool 23")).toBeNull();
    const user = userEvent.setup();
    await pickOption(
      screen.getByRole("combobox", { name: C.detail.toolsTable.status }),
      "enabled",
      user,
    );
    expect(screen.queryByText("Tool 44")).toBeNull();
    expect(new URLSearchParams(window.location.search).get("status")).toBe("enabled");
    expect(new URLSearchParams(window.location.search).has("page")).toBe(false);
    expect(screen.getByText("Tool 23")).toBeTruthy();
    vi.useFakeTimers();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "IDENTIFIER_43" } });
    act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
    expect(new URLSearchParams(window.location.search).get("q")).toBe("IDENTIFIER_43");
    expect(screen.getByText("Tool 43")).toBeTruthy();
    expect(screen.queryByText("Tool 23")).toBeNull();
  });

  it("appends compact tool rows and opens the compact filters without hiding search", async () => {
    stubWindowWidth(390);
    stubInView();
    const tools = Array.from({ length: 22 }, (_, i) => ({
      name: `tool_${i + 1}`,
      title: `Tool ${i + 1}`,
      status: i === 21 ? "disabled" : "enabled",
      defaultPolicy: "allow",
    }));
    await open("/admin/connectors/c1", {
      [`GET ${LIST}/c1`]: () => json(200, { connector: { ...DETAIL, tools } }),
    });
    const table = await screen.findByRole("table", { name: C.detail.sections.tools });
    await within(table).findByText("Tool 22");
    expect(table.dataset.part).toBe("table-compact");
    expect(new URLSearchParams(window.location.search).has("page")).toBe(false);
    expect(screen.getByRole("searchbox", { name: C.detail.toolsTable.search })).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Filters" }));
    const sheet = await screen.findByRole("dialog", { name: "Filters" });
    await user.click(within(sheet).getByRole("combobox", { name: C.detail.toolsTable.status }));
    const picker = await screen.findByRole("listbox", { name: C.detail.toolsTable.status });
    await user.click(
      within(picker).getByText(`${C.detail.toolsTable.status} · ${C.detail.toolStatus.disabled}`),
    );
    await waitFor(() =>
      expect(screen.queryByRole("listbox", { name: C.detail.toolsTable.status })).toBeNull(),
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByText("Tool 1")).toBeNull();
    expect(await screen.findByText("Tool 22")).toBeTruthy();
  });

  it("a disabled connector offers 启用", async () => {
    await open("/admin/connectors/c1", {
      [`GET ${LIST}/c1`]: () => json(200, { connector: { ...DETAIL, status: "disabled" } }),
    });
    expect(await screen.findByRole("button", { name: C.actions.enable })).toBeTruthy();
    expect(screen.queryByRole("button", { name: C.actions.disable })).toBeNull();
  });

  it("a missing connector is the not-found state", async () => {
    await open("/admin/connectors/nope", {
      [`GET ${LIST}/nope`]: () =>
        json(404, { error: { code: "connector.not_found", message: "Connector not found" } }),
    });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("404");
  });

  it("停用 patches { status } and the detail and the list are read again", async () => {
    let status = "active";
    const { calls } = await open("/admin/connectors/c1", {
      [`GET ${LIST}/c1`]: () => json(200, { connector: { ...DETAIL, status } }),
      [`PATCH ${LIST}/c1`]: () => {
        status = "disabled";
        return json(200, { connector: { ...DETAIL, status } });
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: C.actions.disable }));
    expect(await screen.findByRole("button", { name: C.actions.enable })).toBeTruthy();
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toBe(`${LIST}/c1`);
    expect(bodyOf(patch)).toEqual({ status: "disabled" });
    // the detail was invalidated and read again
    const patchAt = calls.findIndex((c) => c.method === "PATCH");
    expect(
      calls.slice(patchAt + 1).filter((c) => c.method === "GET" && c.url === `${LIST}/c1`).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("启用 patches { status: active }", async () => {
    let status = "disabled";
    const { calls } = await open("/admin/connectors/c1", {
      [`GET ${LIST}/c1`]: () => json(200, { connector: { ...DETAIL, status } }),
      [`PATCH ${LIST}/c1`]: () => {
        status = "active";
        return json(200, { connector: { ...DETAIL, status } });
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: C.actions.enable }));
    expect(await screen.findByRole("button", { name: C.actions.disable })).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ status: "active" });
  });

  it("toggling marks the cached list and the detail stale (read again on the next visit)", async () => {
    let status = "active";
    const { client } = await open("/admin/connectors/c1", {
      [`GET ${LIST}/c1`]: () => json(200, { connector: { ...DETAIL, status } }),
      [`PATCH ${LIST}/c1`]: () => {
        status = "disabled";
        return json(200, { connector: { ...DETAIL, status } });
      },
    });
    // the list was read earlier (a visit to it); no page observes it now
    await client.prefetchQuery(adminConnectorsQuery(FIRST_PAGE));
    const listKey = adminConnectorsQuery(FIRST_PAGE).queryKey;
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(false);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: C.actions.disable }));
    await waitFor(() => expect(client.getQueryState(listKey)?.isInvalidated).toBe(true));
    // the open detail is read again at once
    expect(await screen.findByRole("button", { name: C.actions.enable })).toBeTruthy();
  });

  it("删除 names the org, deletes and goes back to the list", async () => {
    const { calls } = await open("/admin/connectors/c1", {
      [`DELETE ${LIST}/c1`]: () => new Response(null, { status: 204 }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: C.actions.delete }));
    const dialog = await screen.findByRole("dialog", {
      name: fill(C.delete.title, { name: "Jira" }),
    });
    expect(dialog.textContent).toContain(fill(C.delete.hint, { org: "Acme" }));
    await user.click(within(dialog).getByRole("button", { name: C.delete.confirm }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/admin/connectors"));
    expect(calls.some((c) => c.method === "DELETE" && c.url === `${LIST}/c1`)).toBe(true);
  });

  it("after 删除 the cached list is stale", async () => {
    const { client } = await open("/admin/connectors/c1", {
      [`DELETE ${LIST}/c1`]: () => new Response(null, { status: 204 }),
    });
    await client.prefetchQuery(adminConnectorsQuery(FIRST_PAGE));
    const listKey = adminConnectorsQuery(FIRST_PAGE).queryKey;
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: C.actions.delete }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: C.delete.confirm }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/admin/connectors"));
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(true);
  });
});

describe("admin nav and paths", () => {
  it("highlights 连接器 on the list, its detail and the template pages", () => {
    for (const p of [
      "/admin/connectors",
      "/admin/connectors/c1",
      "/admin/connectors/templates",
      "/admin/connectors/templates/a1",
    ]) {
      expect(activeAdminOf(p, [...ADMIN_PAGES])).toBe("connectors");
    }
  });

  it("the connector pages are app pages (path segments link to them)", () => {
    expect(APP_PAGES).toContain("/admin/connectors");
    expect(APP_PAGES).toContain("/admin/connectors/[id]");
  });
});
