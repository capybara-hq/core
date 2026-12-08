import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import AdminUsagePage from "../src/app/(app)/admin/usage/page";
import type { AdminUsageDay, AdminUsageWeek } from "../src/lib/admin";
import { meQuery } from "../src/lib/query/shell";
import { json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { ME, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, embedding: 0 };
const cost = { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 0 };
const report: AdminUsageWeek = {
  computedAt: "2026-03-10T16:00:00.000Z",
  from: "2026-03-04T05:00:00.000Z",
  to: "2026-03-11T04:00:00.000Z",
  tz: "America/New_York",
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

function renderUsage(isSuperAdmin = true) {
  const client = testQueryClient();
  client.setQueryData(meQuery().queryKey, {
    ...ME,
    account: { ...ME.account, isSuperAdmin },
  });
  return renderPage(<AdminUsagePage />, { client });
}

beforeEach(() => resetNavigation("/admin/usage"));
afterEach(cleanup);

describe("/admin/usage", () => {
  it("uses the browser's zone and identifies the sources of an empty report", async () => {
    const calls = stubApi({ "GET /api/v1/admin/overview/usage": () => json(200, report) });
    renderUsage();

    expect(await screen.findByText(t.empty)).toBeTruthy();
    expect(screen.queryByRole("table", { name: t.ranking.title })).toBeNull();
    expect(await screen.findByText("Run history and recorded model usage.")).toBeTruthy();
    expect(screen.getByText("No extension counter sources.")).toBeTruthy();
    const request = calls.find((call) => call.url.includes("/admin/overview/usage"));
    expect(new URL(request?.url ?? "", "http://local").searchParams.get("tz")).toBe(
      new Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
  });

  it("shows when the report is unavailable and retries", async () => {
    let fail = true;
    stubApi({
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

  it("does not read a deployment report for an org admin", async () => {
    const calls = stubApi({
      "GET /api/v1/admin/overview/usage": () => json(200, report),
    });
    renderUsage(false);
    expect(await screen.findByText(en.roles.noAccess.title)).toBeTruthy();
    expect(calls.some((call) => call.url.includes("/admin/overview/usage"))).toBe(false);
  });
});
