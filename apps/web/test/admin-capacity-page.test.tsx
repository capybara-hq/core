import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { hourEnd, usageUrl } from "../src/lib/extension-usage";
import { type Call, json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { pickOption } from "./support/select";
import { expectNoFirstPaintFetch } from "./support/server";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const path = "/admin/capacity";
const api = "/api/v1/admin/overview/extension-usage";
const to = "2025-12-13T16:00:00.000Z";
const url = `${path}?orgId=a&to=${to}`;
const t = en.admin.extensionUsage;
const query = (c: Call) => new URL(c.url, "http://local").searchParams;
function reportCall(calls: Call[]) {
  const call = calls.find((c) => c.url.includes(api));
  if (!call) throw new Error("Missing report read");
  return call;
}
function answer(c: Call) {
  const q = query(c),
    orgId = q.get("orgId"),
    end = q.get("to");
  if (!end) throw new Error("Missing UTC end");
  const hour = new Date(Date.parse(end) - 3600000).toISOString();
  const row = {
    orgId,
    hour,
    plugin: `${orgId}-search`,
    busyLaneSeconds: 2.5,
    invocations: 3,
    streamFrames: 6,
    netBytesIn: 99,
    netBytesOut: 88,
    brokerCallbacks: { net: 9, kv: 5 },
  };
  return json(200, {
    orgId,
    from: new Date(Date.parse(end) - 86400000).toISOString(),
    to: end,
    page: Number(q.get("page")),
    size: Number(q.get("size")),
    total: 1,
    items: [row],
  });
}
const routes = (respond: (c: Call) => Response | Promise<Response> = answer) => ({
  "GET /api/v1/admin/orgs/directory": () =>
    json(200, {
      orgs: [
        { id: "a", name: "Acme" },
        { id: "b", name: "Beta" },
      ],
    }),
  [`GET ${api}`]: respond,
});
function at(p: string) {
  window.history.replaceState(null, "", p);
}
beforeEach(() => {
  resetNavigation(path);
  at(url);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("does not read either admin endpoint for an org owner", async () => {
  const browser = stubApi({});
  const { calls } = await renderRouteWithCache(
    url,
    {},
    { me: { ...ME, account: { ...ME.account, isSuperAdmin: false } } },
  );
  expect([...browser, ...calls].some((c) => c.url.includes("/admin/"))).toBe(false);
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("waits for explicit selection and pins the completed UTC hour in the URL before reading", async () => {
  at(path);
  const { calls } = await renderRouteEmptyCache(path, routes());
  const selector = await screen.findByRole("combobox", { name: t.org });
  expect(calls.some((c) => c.url.includes(api))).toBe(false);
  await pickOption(selector, "b");
  expect(await screen.findByText("b-search")).toBeTruthy();
  const q = query(reportCall(calls));
  expect(q.get("to")).toMatch(/T\d\d:00:00.000Z$/);
  expect(new URLSearchParams(location.search).get("to")).toBe(q.get("to"));
  expect(q.get("orgId")).toBe("b");
});

it("hydrates the Chinese table without another read and opens keyboard-accessible details", async () => {
  const browser = expectNoFirstPaintFetch();
  await renderRouteWithCache(url, routes(), { locale: "zh" });
  expect(browser).toEqual([]);
  expect(screen.getByText(zh.admin.extensionUsage.description)).toBeTruthy();
  const row = screen.getByText("a-search").closest("tr");
  if (!row) throw new Error("Missing table row");
  expect(row.textContent).toContain("2025-12-13 15:00");
  row.focus();
  const user = userEvent.setup();
  await user.keyboard("{Enter}");
  const detail = within(await screen.findByRole("dialog"));
  expect(detail.getByText("kv")).toBeTruthy();
  expect(detail.getByText("9")).toBeTruthy();
  expect(detail.getByText("99")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(row));
});

it("drops old rows on org and time changes, resets page and follows history", async () => {
  const start = `${url}&page=2&size=50`;
  at(start);
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  const browser = stubApi(
    routes((c) =>
      query(c).get("orgId") === "b" && query(c).get("to") === to ? pending : answer(c),
    ),
  );
  const { navigate } = await renderRouteWithCache(start, routes());
  const user = userEvent.setup();
  await pickOption(screen.getByRole("combobox", { name: t.org }), "b", user);
  await waitFor(() => expect(browser.some((c) => c.url.includes(api))).toBe(true));
  expect(screen.queryByText("a-search")).toBeNull();
  const next = query(reportCall(browser));
  expect([next.get("orgId"), next.get("page"), next.get("size")]).toEqual(["b", "1", "50"]);
  await user.click(screen.getByRole("button", { name: t.prev }));
  expect(await screen.findByText("2025-12-12 15:00")).toBeTruthy();
  resolve(answer(reportCall(browser)));
  at(start);
  await navigate(start);
  expect(await screen.findByText("a-search")).toBeTruthy();
  expect(screen.queryByText("b-search")).toBeNull();
});

it("keeps missing hours empty and retries failed reads", async () => {
  let fail = true;
  await renderRouteEmptyCache(
    url,
    routes(() =>
      fail
        ? json(503, { error: { code: "admin.usage_unavailable", message: "timeout" } })
        : json(200, { items: [], total: 0, page: 1, size: 20, orgId: "a", to }),
    ),
  );
  const retry = await screen.findByRole("button", { name: t.retry });
  fail = false;
  await userEvent.setup().click(retry);
  expect(await screen.findByText(t.empty)).toBeTruthy();
});

it("keeps the org, hour and busy seconds visible in compact rows", async () => {
  stubWindowWidth(390);
  await renderRouteWithCache(url, routes());
  expect(await screen.findByText("a-search")).toBeTruthy();
  expect(screen.getByText("Acme")).toBeTruthy();
  expect(screen.getByText("12-13 15:00 UTC")).toBeTruthy();
  expect(screen.getByText("2.5 s busy")).toBeTruthy();
});

it("pins a complete hour across local midnight and refuses misaligned or ambiguous windows", () => {
  const now = Date.parse("2026-01-01T00:37:11+08:00");
  expect(hourEnd(now)).toBe("2025-12-31T16:00:00.000Z");
  for (const value of ["2025-12-31T16:12:00Z", "2025-02-30T00:00:00Z", `${to}&to=${to}`]) {
    expect(usageUrl(new URLSearchParams(`orgId=a&to=${value}`), now).filters.to).toBe("");
  }
});

it("refreshes the same window without changing the address", async () => {
  const browser = stubApi(routes());
  await renderRouteWithCache(url, routes());
  await userEvent.setup().click(screen.getByRole("button", { name: t.refresh }));
  await waitFor(() => expect(browser.some((c) => c.url.includes(api))).toBe(true));
  expect(query(reportCall(browser)).get("to")).toBe(to);
  expect(location.pathname + location.search).toBe(url);
});

it("clears the compact detail and rows when history selects a different organization", async () => {
  stubApi(routes());
  stubWindowWidth(390);
  const { navigate } = await renderRouteWithCache(url, routes());
  const user = userEvent.setup();
  await user.click(await screen.findByText("a-search"));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  const next = `${path}?orgId=b&to=${to}`;
  at(next);
  await navigate(next);
  expect(await screen.findByText("b-search")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("a-search")).toBeNull();
});
