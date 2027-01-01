import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import AdminUsagePage from "../src/app/(app)/admin/usage/page";
import type { AdminUsageDay, AdminUsageWeek } from "../src/lib/admin";
import { meQuery } from "../src/lib/query/shell";
import { adminUsageCountersQuery } from "../src/lib/query/usage-counters";
import { json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { ME, pageElement, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => import("./support/navigation"));

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, embedding: 0 };
const cost = { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 0 };
const browserZone = "America/New_York";
const report: AdminUsageWeek = {
  computedAt: "2026-03-10T16:00:00.000Z",
  from: "2026-03-04T05:00:00.000Z",
  to: "2026-03-11T04:00:00.000Z",
  tz: browserZone,
  days: [4, 5, 6, 7, 8, 9, 10].map(
    (day): AdminUsageDay => ({
      date: `2026-03-${String(day).padStart(2, "0")}`,
      runs: 0,
      tokens,
      images: 0,
      cost,
    }),
  ),
  retentionCoverage: { usageIncompleteSince: null, runsIncompleteSince: null },
  cost,
  orgs: [],
  otherOrgs: { count: 0, runs: 0, tokens: 0, images: 0, cost },
};
const t = en.admin.overview.usage;
const counters = en.admin.counterUsage;
const orgDirectory = () => json(200, { orgs: [{ id: "org-a", name: "Org A" }] });

function renderUsage(isSuperAdmin = true) {
  const client = testQueryClient();
  client.setQueryData(meQuery().queryKey, {
    ...ME,
    account: { ...ME.account, isSuperAdmin },
  });
  return renderPage(<AdminUsagePage />, { client });
}

beforeEach(() => {
  const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
    this: Intl.DateTimeFormat,
  ) {
    return { ...resolvedOptions.call(this), timeZone: browserZone };
  });
  resetNavigation("/admin/usage");
  window.history.replaceState(null, "", "/admin/usage");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("/admin/usage", () => {
  it("uses the browser's zone and identifies the sources of an empty report", async () => {
    const calls = stubApi({
      "GET /api/v1/admin/overview/usage": () => json(200, report),
      "GET /api/v1/admin/orgs/directory": orgDirectory,
    });
    renderUsage();

    expect(await screen.findByText(t.empty)).toBeTruthy();
    expect(screen.queryByRole("table", { name: t.ranking.title })).toBeNull();
    expect(await screen.findByText("Run history and recorded model usage.")).toBeTruthy();
    expect(await screen.findByText(counters.chooseOrg, { selector: "p" })).toBeTruthy();
    expect(calls.some((call) => call.url.includes("/usage-counters"))).toBe(false);
    const request = calls.find((call) => call.url.includes("/admin/overview/usage"));
    expect(new URL(request?.url ?? "", "http://local").searchParams.get("tz")).toBe(browserZone);
    expect(screen.getAllByText(en.path.admin.usage)).toHaveLength(1);
    expect(screen.getByText(t.page.platformHeading)).toBeTruthy();
    expect(screen.getByRole("list", { name: t.page.sourceList })).toBeTruthy();
    expect(
      screen.getByText(
        "Reporting window 2026-03-04 00:00 to 2026-03-11 00:00 (America/New_York). The end is exclusive.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Report computed at 2026-03-10 12:00.")).toBeTruthy();
  });

  it("omits the computation time when the report does not include one", async () => {
    const { computedAt: _, ...withoutTimestamp } = report;
    stubApi({
      "GET /api/v1/admin/orgs/directory": orgDirectory,
      "GET /api/v1/admin/overview/usage": () => json(200, withoutTimestamp),
    });
    renderUsage();
    expect(await screen.findByText(t.empty)).toBeTruthy();
    expect(screen.queryByText(/Report computed at/)).toBeNull();
  });

  it("shows when the report is unavailable and retries", async () => {
    let fail = true;
    stubApi({
      "GET /api/v1/admin/orgs/directory": orgDirectory,
      "GET /api/v1/admin/overview/usage": () =>
        fail
          ? json(503, { error: { code: "admin.usage_unavailable", message: "Usage timed out" } })
          : json(200, report),
    });
    renderUsage();
    const error = await screen.findByRole("alert");
    expect(within(error).getByText(t.failed)).toBeTruthy();

    fail = false;
    await userEvent.setup().click(within(error).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(t.empty)).toBeTruthy();
  });

  it("shows observations and diagnostics only for the selected organization", async () => {
    window.history.replaceState(null, "", "/admin/usage?orgId=org-a");
    const calls = stubApi({
      "GET /api/v1/admin/overview/usage": () => json(200, report),
      "GET /api/v1/admin/orgs/directory": orgDirectory,
      "GET /api/v1/admin/overview/usage-counters": () =>
        json(200, {
          orgId: "org-a",
          tz: browserZone,
          days: [],
          computedAt: report.computedAt,
          omittedSources: ["overflow-counter"],
          sources: [
            {
              extension: "audit-counter",
              status: "ready",
              latestObservationAt: report.computedAt,
              observations: [
                {
                  day: "2026-03-10",
                  metric: "documents",
                  unit: "files",
                  count: 43,
                  observedAt: report.computedAt,
                },
              ],
            },
            {
              extension: "empty-counter",
              status: "empty",
              latestObservationAt: null,
              observations: [],
            },
          ],
        }),
    });
    renderUsage();

    expect(await screen.findByText(counters.status.empty)).toBeTruthy();
    expect(screen.getByText("Sources beyond the 16-source limit: overflow-counter.")).toBeTruthy();
    await userEvent.setup().click(screen.getByText("Observations (1)"));
    const table = screen.getByRole("table", { name: "Observations from audit-counter" });
    const row = within(table).getByText("documents").closest('[role="row"],tr') as HTMLElement;
    row.focus();
    const user = userEvent.setup();
    await user.keyboard("{Enter}");
    const detail = within(
      await screen.findByRole("dialog", { name: "Observations from audit-counter" }),
    );
    expect(detail.getByText("documents").closest("dl")?.dataset.wrap).toBe("true");
    expect(detail.getByText("files")).toBeTruthy();
    expect(detail.getByText("43")).toBeTruthy();
    expect(detail.getByText("2026-03-10")).toBeTruthy();
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(row));
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(screen.getByText(t.empty)).toBeTruthy();
    const request = calls.find((call) => call.url.includes("/usage-counters"));
    const params = new URL(request?.url ?? "", "http://local").searchParams;
    expect(params.get("orgId")).toBe("org-a");
    expect(params.get("tz")).toBe(browserZone);
  });

  it("drops the open observation when the organization changes or the metric disappears", async () => {
    window.history.replaceState(null, "", "/admin/usage?orgId=org-a");
    stubApi({
      "GET /api/v1/admin/overview/usage": () => json(200, report),
      "GET /api/v1/admin/orgs/directory": () =>
        json(200, {
          orgs: [
            { id: "org-a", name: "Org A" },
            { id: "org-b", name: "Org B" },
          ],
        }),
    });
    const client = testQueryClient();
    client.setQueryData(meQuery().queryKey, {
      ...ME,
      account: { ...ME.account, isSuperAdmin: true },
    });
    const seed = (orgId: string, metric: string) => {
      client.setQueryData(adminUsageCountersQuery(orgId, browserZone).queryKey, {
        orgId,
        tz: browserZone,
        days: [],
        computedAt: report.computedAt,
        omittedSources: [],
        sources: [
          {
            extension: "shared",
            status: "ready",
            latestObservationAt: report.computedAt,
            observations: [
              {
                day: "2026-03-10",
                metric,
                unit: "files",
                count: orgId === "org-a" ? 43 : 91,
                observedAt: report.computedAt,
              },
            ],
          },
        ],
      });
    };
    seed("org-a", "documents");
    seed("org-b", "documents");
    const { rerender } = renderPage(<AdminUsagePage />, { client });
    const user = userEvent.setup();
    await user.click(await screen.findByText("Observations (1)"));
    await user.click(screen.getByText("documents"));
    expect(within(await screen.findByRole("dialog")).getByText("43")).toBeTruthy();
    window.history.replaceState(null, "", "/admin/usage?orgId=org-b");
    rerender(pageElement(<AdminUsagePage />, { client }));
    expect(await screen.findByText("91")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByText("documents"));
    expect(within(await screen.findByRole("dialog")).getByText("91")).toBeTruthy();
    seed("org-b", "images");
    expect(await screen.findByText("images")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    seed("org-b", "documents");
    await vi.waitFor(() => expect(screen.queryByText("images")).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not read a deployment report for an org admin", async () => {
    const calls = stubApi({
      "GET /api/v1/admin/overview/usage": () => json(200, report),
    });
    renderUsage(false);
    expect(await screen.findByText(en.roles.noAccess.title)).toBeTruthy();
    expect(calls.some((call) => call.url.includes("/admin/"))).toBe(false);
  });
});
