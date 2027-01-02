// `/settings/audit`: the org's audit log (org admins, SettingsPage), newest first, read page by
// page on a snapshot with the filter bar (table pagination spec §2, §3); members get no access and
// read nothing; the org settings nav lists it for admins.
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { APP_PAGES } from "../src/components/shell/path";
import { AUDIT_ACTION_KEYS } from "../src/lib/audit-actions";
import { json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { expectNoFirstPaintFetch } from "./support/server";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const O = "/api/v1/orgs/o1";
const T = "2026-11-10T08:00:00.000Z";
const as = (role: string) => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const event = (id: string, action: string, actor: string | null, viaAgent = false) => ({
  id,
  at: T,
  actor: actor === null ? null : { id: `a-${actor}`, name: actor, email: null, avatarUrl: null },
  viaToken: false,
  viaAgent,
  action,
  target: `target-${id}`,
  targetLabel: null,
  targetDeleted: false,
});
/** A page of the log as the kernel answers it. */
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
const FIRST = answer(
  [event("9", "org.settings_updated", "Grant", true), event("8", "org.created", null)],
  { total: 21 },
);
const ACTORS = {
  accounts: [{ id: "a-Grant", name: "Grant", email: null, avatarUrl: null }],
  tokens: [],
  truncated: false,
};

beforeEach(() => {
  resetNavigation("/settings/audit");
  window.history.replaceState(null, "", "/settings/audit");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/settings/audit (org admins)", () => {
  it("keeps all four compact event cells and opens long actions by keyboard", async () => {
    stubWindowWidth(320);
    const action = `extension.${"untranslated".repeat(6)}`;
    const item = { ...event("9", action, "Grant", true), viaToken: true };
    const via = `${en.admin.audit.viaAgent} · ${en.admin.audit.viaToken}`;
    const routes = {
      [`GET ${O}/audit`]: () => json(200, answer([item])),
      [`GET ${O}/audit/actors`]: () => json(200, ACTORS),
    };
    await renderRouteWithCache("/settings/audit", routes, { locale: "en", me: as("admin") });
    const table = screen.getByRole("table", { name: en.orgAudit.title });
    expect(table.getAttribute("data-summary")).toBe("event");
    expect(within(table).getAllByRole("columnheader")).toHaveLength(4);
    const row = within(table).getByRole("row", { name: /untranslated/ });
    const cells = within(row).getAllByRole("cell");
    expect(cells.map((cell) => cell.dataset.part)).toEqual([
      "compact-title",
      "compact-subtitle",
      "compact-meta",
      "compact-trailing",
    ]);
    expect(cells[0]?.textContent).toBe(action);
    expect(cells[1]?.textContent).toContain("Grant");
    expect(cells[1]?.textContent).toContain(via);
    expect(cells[2]?.textContent).toBe("target-9");
    expect(cells[3]?.querySelector("time")?.dateTime).toBe(T);
    row.focus();
    await userEvent.setup().keyboard("{Enter}");
    const detail = within(await screen.findByRole("dialog"));
    expect(detail.getByText(action)).toBeTruthy();
    expect(detail.getByText("Grant")).toBeTruthy();
    expect(detail.getByText(via)).toBeTruthy();
  });

  it("lists the org's events from the hydrated cache with no browser read; 下一页 reads page 2", async () => {
    const A = zh.admin.audit;
    const routes = {
      [`GET ${O}/audit`]: () => json(200, FIRST),
      [`GET ${O}/audit/actors`]: () => json(200, ACTORS),
    };
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/settings/audit", routes, { locale: "zh", me: as("admin") });
    expect(template("SettingsPage")).not.toBeNull();
    const table = screen.getByRole("table", { name: zh.orgAudit.title });
    // org actions are labeled; the agent flag under the actor
    expect(within(table).getByText(A.actions.orgSettingsUpdated)).toBeTruthy();
    expect(within(table).queryByText("org.settings_updated")).toBeNull();
    expect(within(table).getByText(A.viaAgent)).toBeTruthy();
    expect(within(table).getByText(A.system)).toBeTruthy();
    expect(browser).toEqual([]);
    // the nav marks Audit log; the head counts the events; no Org filter on the org's page
    expect(screen.getByRole("link", { name: zh.connections.nav.audit })).toBeTruthy();
    expect(screen.getByText("21")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: A.filters.org })).toBeNull();
    // Next reads page 2 under the snapshot
    const calls = stubApi({
      ...routes,
      [`GET ${O}/audit?page=2&size=20&asOf=9`]: () =>
        json(200, answer([event("7", "extension.enabled", "Alice")], { page: 2, total: 21 })),
    });
    await userEvent.setup().click(screen.getByRole("button", { name: /下一页/ }));
    expect(await within(table).findByText("Alice")).toBeTruthy();
    expect(within(table).getByText(A.actions.extensionEnabled)).toBeTruthy();
    expect(window.location.search).toBe("?page=2&asOf=9");
    expect(calls.every((c) => !c.url.includes("page=2") || c.url.includes("asOf=9"))).toBe(true);
  });

  it("自定义: two date fields; the days become the local midnights in the address", async () => {
    const routes = {
      [`GET ${O}/audit`]: () => json(200, FIRST),
      [`GET ${O}/audit/actors`]: () => json(200, ACTORS),
    };
    await renderRouteWithCache("/settings/audit", routes, { locale: "en", me: as("admin") });
    const calls = stubApi(routes);
    const F = en.admin.audit.filters;
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: F.time }));
    await user.click(await screen.findByRole("option", { name: F.ranges.custom }));
    expect(new URLSearchParams(window.location.search).get("range")).toBe("custom");
    fireEvent.change(screen.getByLabelText(F.from), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText(F.to), { target: { value: "2026-11-30" } });
    const address = new URLSearchParams(window.location.search);
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    // the instant's local date and hour in the reader's zone
    const local = (name: "from" | "to") => {
      const ms = Date.parse(address.get(name) ?? "");
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        hourCycle: "h23",
      }).format(ms);
    };
    // `from` is the first day's midnight, `to` (exclusive) the midnight after the last day
    expect(local("from")).toBe("2026-11-01, 00");
    expect(local("to")).toBe("2026-12-01, 00");
    expect((screen.getByLabelText(F.to) as HTMLInputElement).value).toBe("2026-11-30");
    await vi.waitFor(() =>
      expect(calls.some((c) => c.url.includes("to=") && c.url.includes("from="))).toBe(true),
    );
  });

  it("an empty log is the table's empty state", async () => {
    stubApi({
      [`GET ${O}/audit`]: () => json(200, answer([], { asOf: "0" })),
      [`GET ${O}/audit/actors`]: () => json(200, ACTORS),
    });
    await renderRouteWithCache("/settings/audit", lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(en.orgAudit.empty)).toBeTruthy();
  });

  it.each(["guest", "member"])(
    "names the audit log for a denied %s without reading it",
    async (role) => {
      const browser = stubApi({});
      const { calls } = await renderRouteWithCache("/settings/audit", lastStubRoutes(), {
        locale: "zh",
        me: as(role),
      });
      expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
      expect(screen.getByRole("heading", { level: 1, name: zh.orgAudit.title })).toBeTruthy();
      const reason = zh.roles.noAccess.description
        .replace("{page}", zh.orgAudit.title)
        .replace("{role}", zh.roles.need.admin);
      expect(screen.getByText(reason)).toBeTruthy();
      expect([...calls, ...browser].some((call) => call.url.includes("/audit"))).toBe(false);
    },
  );

  it("an unknown action is shown as written", async () => {
    stubApi({
      [`GET ${O}/audit`]: () => json(200, answer([event("1", "org.future_thing", "Grant")])),
      [`GET ${O}/audit/actors`]: () => json(200, ACTORS),
    });
    await renderRouteWithCache("/settings/audit", lastStubRoutes(), { locale: "zh" });
    expect(await screen.findByText("org.future_thing")).toBeTruthy();
  });

  it("every labeled action has zh and en copy", () => {
    for (const key of Object.values(AUDIT_ACTION_KEYS)) {
      expect(zh.admin.audit.actions, key).toHaveProperty(key);
      expect(en.admin.audit.actions, key).toHaveProperty(key);
    }
  });

  it("is a known app page", () => {
    expect(APP_PAGES).toContain("/settings/audit");
  });
});
