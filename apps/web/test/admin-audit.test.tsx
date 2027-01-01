// `/admin/audit` (spec 2026-11-11-admin-overview-design.md §6.4, decision D2; table pagination
// spec §2, §3): the platform's audit log (or an org's through the Org filter), newest first, read
// page by page on a snapshot with the filter bar; the page and the filters live in the address;
// super admins only; its sidebar entry.
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ADMIN_PAGES } from "../src/components/admin-nav";
import { activeAdminOf, useAdminGroups } from "../src/components/shell/nav";
import { APP_PAGES } from "../src/components/shell/path";
import { type Call, json, kernelPage, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { personAvatarSrc } from "./support/person";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { expectNoFirstPaintFetch } from "./support/server";
import { stubInView, stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const T = "2026-11-10T08:00:00.000Z";
const A = "/api/v1/admin/audit";
const NOT_ADMIN = { ...ME, account: { ...ME.account, isSuperAdmin: false } };
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const event = (
  id: string,
  action: string,
  actor: string | null,
  over: { targetLabel?: string | null; targetDeleted?: boolean; target?: string | null } = {},
) => ({
  id,
  at: T,
  actor:
    actor === null
      ? null
      : {
          id: `a-${actor}`,
          name: actor,
          email: null,
          avatarUrl: actor === "Grant" ? "/api/v1/accounts/a-Grant/avatar?v=abc123" : null,
        },
  viaToken: false,
  viaAgent: false,
  action,
  target: `target-${id}`,
  targetLabel: null,
  targetDeleted: false,
  ...over,
});
/** A page of the log as the kernel answers it (snapshot "9" unless said otherwise). */
const answer = (items: ReturnType<typeof event>[], over: Record<string, unknown> = {}) => ({
  items,
  page: 1,
  size: 20,
  total: items.length,
  totalCapped: false,
  asOf: "9",
  newer: 0,
  ...over,
});
const FIRST = answer([
  event("9", "deployment.settings.updated", "Grant", { targetLabel: "Deployment" }),
  event("8", "marketplace.added", null),
]);
const ACTORS = {
  accounts: [
    { id: "a-Grant", name: "Grant", email: null, avatarUrl: null },
    { id: "a-Alice", name: "Alice", email: null, avatarUrl: null },
  ],
  tokens: [{ id: "t1", name: "ci-deploy", accountId: null }],
  truncated: false,
};
const ORGS = kernelPage([{ id: "o1", name: "Acme" }], { limitDefaults: {} });
/** The routes the page reads: the log (by `respond`), its actors and the orgs. */
const routes = (respond: (c: Call) => Response | Promise<Response>) => ({
  [`GET ${A}`]: respond,
  [`GET ${A}/actors`]: () => json(200, ACTORS),
  "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: ORGS.items }),
});
const search = (c: Call) => new URL(c.url, "http://x").searchParams;
const pageReads = (calls: Call[]) =>
  calls.filter((c) => c.url.split("?")[0] === A).map((c) => search(c));

beforeEach(() => {
  resetNavigation("/admin/audit");
  window.history.replaceState(null, "", "/admin/audit");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/admin/audit（ListPage）", () => {
  it("a first render from the hydrated cache makes no browser read: rows, names, the count", async () => {
    const Z = zh.admin.audit;
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(
      "/admin/audit",
      routes(() => json(200, { ...FIRST, total: 1284 })),
      { locale: "zh" },
    );
    expect(browser).toEqual([]);
    expect(template("ListPage")).not.toBeNull();
    const table = screen.getByRole("table", { name: Z.listLabel });
    expect(within(table).getByText(Z.actions.deploymentSettingsUpdated)).toBeTruthy();
    expect(within(table).getByText(Z.system)).toBeTruthy();
    // the target's name, its id on hover; an unnamed target shows its id
    expect(within(table).getByText("Deployment").getAttribute("title")).toBe("target-9");
    expect(within(table).getByText("target-8")).toBeTruthy();
    // the actor is a person display: the avatar image; the kernel row has none
    const grantRow = within(table).getByText("Deployment").closest("tr") as HTMLElement;
    expect(personAvatarSrc(grantRow)).toBe("/api/v1/accounts/a-Grant/avatar?v=abc123");
    const systemRow = within(table).getByText("target-8").closest("tr") as HTMLElement;
    expect(systemRow.querySelector('[data-part="person-name"]')).toBeNull();
    // the head counts the matching events; the filters name themselves
    expect(screen.getByText("1,284")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: Z.filters.time }).textContent).toContain(
      Z.filters.ranges.all,
    );
    expect(screen.getByRole("combobox", { name: Z.filters.org }).textContent).toContain(
      Z.filters.platformOnly,
    );
    // no filter set: no Clear filters
    expect(screen.queryByRole("button", { name: Z.filters.clear })).toBeNull();
  });

  it("filters in the address are read on the server: the first paint makes no browser read", async () => {
    const path = "/admin/audit?actor=a-Alice&action=plugin.&orgId=o1&q=gh&range=7d";
    window.history.replaceState(null, "", path);
    const server: URLSearchParams[] = [];
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(
      path,
      routes((c) => {
        server.push(search(c));
        return json(200, answer([event("7", "plugin.org_installed", "Alice")]));
      }),
      { locale: "en" },
    );
    expect(browser).toEqual([]);
    const read = server[0] as URLSearchParams;
    expect(read.get("actor")).toBe("a-Alice");
    expect(read.get("action")).toBe("plugin.");
    expect(read.get("orgId")).toBe("o1");
    expect(read.get("q")).toBe("gh");
    // the preset became `from`, 7 days back
    const from = Date.parse(read.get("from") ?? "");
    expect(Math.abs(Date.now() - 7 * 86_400_000 - from)).toBeLessThan(60_000);
    // the selects show the address's values; Clear filters is offered
    const F = en.admin.audit.filters;
    expect(screen.getByRole("combobox", { name: F.actor }).textContent).toContain("Alice");
    expect(screen.getByRole("combobox", { name: F.action }).textContent).toContain(
      F.areaAll.replace("{area}", F.areas.plugin),
    );
    expect(screen.getByRole("combobox", { name: F.org }).textContent).toContain("Acme");
    expect(screen.getByRole("combobox", { name: F.time }).textContent).toContain(F.ranges.last7d);
    expect(screen.getByRole("button", { name: F.clear })).toBeTruthy();
  });

  it("a filter change writes the address and goes back to page 1 without the snapshot", async () => {
    window.history.replaceState(null, "", "/admin/audit?page=2&asOf=9");
    const page2 = answer([event("5", "extension.installed", "Alice")], { page: 2, total: 21 });
    const r = routes(() => json(200, page2));
    await renderRouteWithCache("/admin/audit?page=2&asOf=9", r, { locale: "en" });
    const calls = stubApi(r);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: en.admin.audit.filters.actor }));
    await user.click(await screen.findByRole("option", { name: "ci-deploy" }));
    expect(window.location.search).toBe("?actor=token%3At1");
    await vi.waitFor(() => expect(pageReads(calls).length).toBeGreaterThan(0));
    // exactly one read: page 1 of the new filter, live (no snapshot)
    expect(calls.map((c) => c.url)).toEqual([`${A}?page=1&size=20&actor=token%3At1`]);
  });

  it("next reads page 2 under the first page's snapshot and writes it to the address", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) =>
      event(String(40 - i), "marketplace.added", "Grant"),
    );
    const r = routes((c) =>
      search(c).get("page") === "2"
        ? json(200, answer([event("20", "extension.installed", "Alice")], { page: 2, total: 21 }))
        : json(200, answer(twenty, { total: 21, asOf: "40" })),
    );
    await renderRouteWithCache("/admin/audit", r, { locale: "en" });
    const calls = stubApi(r);
    // "21 total · page 1 / 2"
    await userEvent.setup().click(screen.getByRole("button", { name: /next/i }));
    const table = screen.getByRole("table", { name: en.admin.audit.listLabel });
    expect(await within(table).findByText("Alice")).toBeTruthy();
    expect(window.location.search).toBe("?page=2&asOf=40");
    // page 2 was prefetched under the snapshot (or read now): never without it
    for (const s of pageReads(calls).filter((x) => x.get("page") === "2")) {
      expect(s.get("asOf")).toBe("40");
    }
  });

  it("a cut list of actors says so in a last, disabled option", async () => {
    const r = {
      ...routes(() => json(200, FIRST)),
      [`GET ${A}/actors`]: () => json(200, { ...ACTORS, truncated: true }),
    };
    await renderRouteWithCache("/admin/audit", r, { locale: "zh" });
    const F = zh.admin.audit.filters;
    await userEvent.setup().click(screen.getByRole("combobox", { name: F.actor }));
    const options = await screen.findAllByRole("option");
    const last = options.at(-1) as HTMLElement;
    expect(last.textContent).toContain(F.actorsTruncated);
    expect(last.getAttribute("aria-disabled")).toBe("true");
  });

  it("over the count's cap the head reads 10,000+", async () => {
    await renderRouteWithCache(
      "/admin/audit",
      routes(() => json(200, { ...FIRST, total: 10_000, totalCapped: true })),
      { locale: "en" },
    );
    expect(screen.getByText("10,000+")).toBeTruthy();
  });

  it.each(["model-fake", "Model Fake", null])(
    "shows the raw audit target once and preserves a distinct label (%s)",
    async (targetLabel) => {
      const target = "model-fake";
      const item = event("9", "catalog.removed", "Grant", {
        target,
        targetLabel,
        targetDeleted: true,
      });
      await renderRouteWithCache(
        "/admin/audit",
        routes(() => json(200, answer([item]))),
        {
          locale: "en",
        },
      );
      const table = screen.getByRole("table", { name: en.admin.audit.listLabel });
      const row = within(table)
        .getByText(targetLabel ?? target)
        .closest("tr") as HTMLElement;
      await userEvent.setup().click(row);
      const detail = within(await screen.findByRole("dialog"));
      expect(detail.getAllByText(target)).toHaveLength(1);
      if (targetLabel && targetLabel !== target) expect(detail.getByText(targetLabel)).toBeTruthy();
      expect(detail.getByText(en.admin.audit.targetDeleted)).toBeTruthy();
    },
  );

  it("a deleted target shows its name with 已删除; a missing target is a dash", async () => {
    await renderRouteWithCache(
      "/admin/audit",
      routes(() =>
        json(
          200,
          answer([
            event("9", "catalog.removed", "Grant", { targetLabel: "GitHub", targetDeleted: true }),
            event("8", "bootstrap.completed", null, { target: null }),
          ]),
        ),
      ),
      { locale: "zh" },
    );
    const table = screen.getByRole("table", { name: zh.admin.audit.listLabel });
    const row = within(table).getByText("GitHub").closest("tr") as HTMLElement;
    expect(within(row).getByText(zh.admin.audit.targetDeleted)).toBeTruthy();
    const system = within(table).getByText(zh.admin.audit.actions.bootstrapCompleted);
    expect(within(system.closest("tr") as HTMLElement).getByText("—")).toBeTruthy();
  });

  it("rows added since the snapshot: the new-rows line, and 刷新 reads page 1 of a new snapshot", async () => {
    window.history.replaceState(null, "", "/admin/audit?page=2&asOf=9");
    const r = routes((c) =>
      search(c).get("asOf") === null
        ? json(200, answer([event("12", "marketplace.removed", "Grant")], { asOf: "12" }))
        : json(
            200,
            answer([event("3", "marketplace.added", "Alice")], { page: 2, total: 21, newer: 3 }),
          ),
    );
    await renderRouteWithCache("/admin/audit?page=2&asOf=9", r, { locale: "zh" });
    const Z = zh.admin.audit;
    expect(screen.getByText(Z.newer.replace("{count}", "3"))).toBeTruthy();
    const calls = stubApi(r);
    await userEvent.setup().click(screen.getByRole("button", { name: Z.refresh }));
    const table = screen.getByRole("table", { name: Z.listLabel });
    expect(await within(table).findByText(Z.actions.marketplaceRemoved)).toBeTruthy();
    expect(window.location.search).toBe("");
    expect(pageReads(calls).some((s) => s.get("page") === "1" && s.get("asOf") === null)).toBe(
      true,
    );
    expect(screen.queryByText(Z.newer.replace("{count}", "3"))).toBeNull();
  });

  it("the no-results action clears the named filters and returns keyboard focus to search", async () => {
    window.history.replaceState(null, "", "/admin/audit?actor=a-Alice&q=slack");
    const r = routes((c) =>
      search(c).get("actor") === null ? json(200, FIRST) : json(200, answer([])),
    );
    await renderRouteWithCache("/admin/audit?actor=a-Alice&q=slack", r, { locale: "zh" });
    const Z = zh.admin.audit;
    const F = Z.filters;
    const names = [
      F.item.replace("{name}", F.actor).replace("{value}", "Alice"),
      F.item.replace("{name}", Z.columns.target).replace("{value}", "slack"),
    ].join(" · ");
    expect(screen.getByText(names)).toBeTruthy();
    stubApi(r);
    // the filter bar's Clear filters and the no-results state's: the latter
    const clear = screen.getAllByRole("button", { name: F.clear });
    expect(clear).toHaveLength(2);
    const button = clear[1] as HTMLElement;
    button.focus();
    const matches = button.matches.bind(button);
    vi.spyOn(button, "matches").mockImplementation((s) => s === ":focus-visible" || matches(s));
    await userEvent.setup().keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: F.search }));
    const table = screen.getByRole("table", { name: Z.listLabel });
    expect(await within(table).findByText(Z.actions.deploymentSettingsUpdated)).toBeTruthy();
    expect(window.location.search).toBe("");
    expect(screen.getByRole("searchbox", { name: F.search })).toHaveProperty("value", "");
  });

  it("compact: the next page is read from the list's end under the snapshot, no pagination", async () => {
    stubWindowWidth(390);
    stubInView();
    const twenty = Array.from({ length: 20 }, (_, i) =>
      event(String(40 - i), "marketplace.added", "Grant"),
    );
    const r = routes((c) =>
      search(c).get("page") === "2"
        ? json(200, answer([event("20", "extension.installed", "Alice")], { page: 2, total: 21 }))
        : json(200, answer(twenty, { total: 21, asOf: "40" })),
    );
    const calls = stubApi(r);
    await renderRouteWithCache("/admin/audit", r, { locale: "en" });
    const table = screen.getByRole("table", { name: en.admin.audit.listLabel });
    expect(await within(table).findByText("Alice")).toBeTruthy();
    expect(table.getAttribute("data-summary")).toBe("event");
    // appended: the first page stays, the address is unchanged
    expect(screen.getAllByText("Grant").length).toBeGreaterThan(0);
    expect(window.location.search).toBe("");
    const second = pageReads(calls).find((s) => s.get("page") === "2");
    expect(second?.get("asOf")).toBe("40");
  });

  it("an empty log is the list's empty state", async () => {
    stubApi(routes(() => json(200, answer([], { asOf: "0" }))));
    await renderRouteWithCache("/admin/audit", lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(en.admin.audit.empty)).toBeTruthy();
  });

  it("an empty cache shows the template's loading state, then the data", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache(
      "/admin/audit",
      routes(async () => {
        await gate;
        return json(200, FIRST);
      }),
    );
    await vi.waitFor(() => expect(template("ListPage")).not.toBeNull());
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByText("Deployment")).toBeNull();
    release();
    expect(await screen.findByText("Deployment")).toBeTruthy();
  });

  it("非超级管理员：没有访问权限，不请求后台接口", async () => {
    const calls = stubApi({});
    await renderRouteWithCache("/admin/audit", lastStubRoutes(), { locale: "zh", me: NOT_ADMIN });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    expect(calls).toEqual([]);
  });
});

describe("审计日志 in the admin sidebar", () => {
  it("comes right after 收件箱 and is active on /admin/audit", () => {
    function Admin() {
      const items = useAdminGroups().flatMap((g) => g.items);
      return (
        <pre data-testid="admin">{JSON.stringify(items.map((i) => [i.id, i.label, i.href]))}</pre>
      );
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Admin />
      </NextIntlClientProvider>,
    );
    const items = JSON.parse(screen.getByTestId("admin").textContent ?? "[]") as string[][];
    const at = items.findIndex((i) => i[0] === "audit");
    expect(items[at]).toEqual(["audit", zh.admin.nav.audit, "/admin/audit"]);
    expect(items[at - 1]?.[0]).toBe("inbox");
    expect(activeAdminOf("/admin/audit", [...ADMIN_PAGES])).toBe("audit");
    expect(APP_PAGES).toContain("/admin/audit");
  });
});

it("orphan candidates load only when opened and derive the search marker for manual investigation", async () => {
  const calls = stubApi({
    ...routes(() => json(200, answer([]))),
    [`GET ${A}/orphan-candidates`]: () =>
      json(200, {
        items: [
          {
            orphanId: "orphan-1",
            provider: "device-e2b",
            allocationId: "uuid",
            marker: "m-0123456789abcdef0123456789abcdef",
            resourceId: null,
            reason: "erasure_unresolved",
            createdAt: T,
            abandonedAt: T,
            engineId: "engine-uuid",
            deploymentId: "deployment-uuid",
            generation: "generation-uuid",
            role: "instance",
          },
          {
            orphanId: "orphan-2",
            provider: "device-e2b",
            allocationId: null,
            marker: null,
            resourceId: "sbx-resource",
            reason: "key_revoked",
            createdAt: null,
            abandonedAt: T,
            engineId: "engine-uuid",
            deploymentId: "deployment-uuid",
            generation: null,
            role: null,
          },
        ],
        more: false,
      }),
  });
  await renderRouteWithCache("/admin/audit", lastStubRoutes(), { locale: "en" });
  const button = await screen.findByRole("button", { name: en.admin.audit.orphans.title });
  expect(calls.some((c) => c.url.includes("orphan-candidates"))).toBe(false);
  await userEvent.setup().click(button);
  expect(await screen.findByText("m-0123456789abcdef0123456789abcdef")).toBeTruthy();
  expect(screen.getByText(en.admin.audit.orphans.hint)).toBeTruthy();
  expect(screen.getAllByText("engine-uuid")).toHaveLength(2);
  expect(screen.getByText("sbx-resource").closest("dl")?.dataset.wrap).toBe("true");
  expect(screen.getByText(en.admin.audit.orphans.reasons.key_revoked)).toBeTruthy();
});
