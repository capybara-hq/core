import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import SecuritySettingsView from "../src/app/(app)/settings/security/view";
import type { OrgSecurityView, SecurityTool } from "../src/lib/org-security";
import { NO_FILTERS, pagedUrlOf } from "../src/lib/paged-url";
import { keys } from "../src/lib/query/keys";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { renderRouteWithCache } from "./support/query";
import { READY } from "./support/readiness";
import { ME, renderPage, testQueryClient } from "./support/render";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const PATH = "/api/v1/orgs/o1/settings/security";
const REVISION = "a".repeat(64);

const response: OrgSecurityView = {
  revision: REVISION,
  allowedProfiles: {
    configured: null,
    platform: ["request-approval"],
    effective: ["request-approval"],
    source: "db",
  },
  gitPushDenials: ["owner/repo"],
  items: [
    { toolKey: "Bash", source: "builtin", policy: "allow", unattendedPolicy: "deny" },
    { toolKey: "retired", source: "unavailable", policy: "deny", unattendedPolicy: "allow" },
  ],
  page: 1,
  size: 20,
  total: 2,
  totalCapped: false,
};

function show(locale: "en" | "zh") {
  const client = testQueryClient();
  client.setQueryData(keys.account("self").me(), ME);
  client.setQueryData(keys.org("o1").readiness(), READY);
  renderPage(<SecuritySettingsView initial={pagedUrlOf({}, NO_FILTERS)} />, { locale, client });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("organization security controls", () => {
  it.each(["en", "zh"] as const)("labels both compact controls in %s", async (locale) => {
    stubWindowWidth(320);
    const t = (locale === "en" ? en : zh).orgSecurity;
    stubApi({
      [`GET ${PATH}`]: () =>
        json(200, {
          ...response,
          items: [
            {
              toolKey: "lookup",
              source: "extension",
              defaultPolicy: "ask",
              policy: "allow",
              unattendedPolicy: "ask",
            },
            response.items[0],
          ],
        }),
    });
    show(locale);
    const row = await screen.findByRole("row", { name: /lookup/ });
    expect(within(row).getByText(`${t.extension} · ${t.toolDefaultAsk}`)).toBeTruthy();
    for (const label of [t.policy, t.unattendedPolicy]) {
      const control = within(row).getByLabelText(label);
      expect(control).toBe(within(row).getByRole("combobox", { name: `lookup — ${label}` }));
    }
    const builtin = screen.getByRole("row", { name: /Bash/ });
    expect(within(builtin).getByText(t.builtin)).toBeTruthy();
    expect(builtin.textContent).not.toContain("·");
  });

  it.each([
    { width: 1440, label: "Policy", policy: "ask", unattendedPolicy: "deny" },
    { width: 320, label: "Policy", policy: "ask", unattendedPolicy: "deny" },
    { width: 320, label: "Unattended", policy: "allow", unattendedPolicy: "ask" },
  ])(
    "saves only the changed $label at $width px",
    async ({ width, label, policy, unattendedPolicy }) => {
      stubWindowWidth(width);
      const calls = stubApi({
        [`GET ${PATH}`]: () => json(200, response),
        [`PATCH ${PATH}`]: () => json(200, { revision: "b".repeat(64) }),
      });
      show("en");
      expect(await screen.findByRole("heading", { name: "Organization security" })).toBeTruthy();
      // a settings page among its siblings: the settings menu stays, with Security current (#1725)
      expect(document.querySelector('.cb-settings-nav [aria-current="page"]')?.textContent).toBe(
        "Security",
      );
      expect(screen.getByText("retired")).toBeTruthy();
      expect(screen.getByText("Unavailable")).toBeTruthy();
      expect(screen.queryByText("Approve for me")).toBeNull();

      fireEvent.keyDown(screen.getByRole("combobox", { name: `Bash — ${label}` }), {
        key: "ArrowUp",
      });
      fireEvent.click(screen.getByRole("option", { name: "Ask each time" }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => {
        const patch = calls.find((call) => call.method === "PATCH");
        expect(patch && bodyOf(patch)).toEqual({
          expectedRevision: REVISION,
          tools: [{ toolKey: "Bash", policy, unattendedPolicy }],
        });
      });
    },
  );

  it("shows the extension default beside the organization's policy without editing it", async () => {
    stubApi({
      [`GET ${PATH}`]: () =>
        json(200, {
          ...response,
          total: 1,
          items: [
            {
              toolKey: "plugin__calendar__lookup",
              source: "extension",
              defaultPolicy: "ask",
              policy: "allow",
              unattendedPolicy: "allow",
            },
          ],
        }),
    });
    show("en");
    const row = await screen.findByRole("row", { name: /plugin__calendar__lookup/ });
    expect(within(row).getByText("Asks")).toBeTruthy();
    expect(within(row).getAllByRole("combobox")).toHaveLength(2);
  });

  it("shows git restrictions without an obsolete project ceiling in Chinese", async () => {
    stubApi({ [`GET ${PATH}`]: () => json(200, response) });
    show("zh");
    expect(await screen.findByRole("heading", { name: "组织安全" })).toBeTruthy();
    expect(document.getElementById("org-security-reach")).toBeNull();
    const repositories = screen.getByRole("textbox", {
      name: "仓库列表",
      description: zh.orgSecurity.gitHelp,
    });
    expect(screen.getByDisplayValue("owner/repo")).toBe(repositories);
    expect(screen.getAllByText(zh.orgSecurity.git)).toHaveLength(1);
    fireEvent.change(repositories, { target: { value: "invalid" } });
    expect(repositories.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("textbox", { description: /禁止推送到所有仓库/ })).toBe(repositories);
    fireEvent.change(repositories, { target: { value: "owner/repo" } });
    expect(repositories.hasAttribute("aria-invalid")).toBe(false);
    expect(screen.getByRole("textbox", { description: zh.orgSecurity.gitHelp })).toBe(repositories);
  });

  it("leads to the device network settings with a text link, never a button (#1773)", async () => {
    stubApi({ [`GET ${PATH}`]: () => json(200, response) });
    show("en");
    const link = await screen.findByRole("link", { name: en.orgSecurity.network });
    expect(link.getAttribute("href")).toBe("/settings/sandbox");
    expect(link.getAttribute("data-part")).toBe("text-link");
    expect(link.classList.contains("cb-btn")).toBe(false);
    // "Follow platform" resets the form's value: it stays a button
    const profiles = screen.getByRole("region", { name: en.orgSecurity.profiles });
    expect(within(profiles).getByRole("button", { name: en.orgSecurity.inherit })).toBeTruthy();
  });
});

describe("organization security tools: pages by number (table pagination spec §2.3)", () => {
  const TOOLS: SecurityTool[] = Array.from({ length: 45 }, (_, i) => ({
    toolKey: `tool${String(i + 1).padStart(2, "0")}`,
    source: "builtin",
    policy: "allow",
    unattendedPolicy: "allow",
  }));
  /** The security route paged by the address's page and size. */
  const paged = (c: Call) => {
    const u = new URL(c.url, "http://kernel");
    const page = Number(u.searchParams.get("page") ?? 1);
    const size = Number(u.searchParams.get("size") ?? 20);
    return json(200, {
      ...response,
      items: TOOLS.slice((page - 1) * size, page * size),
      page,
      size,
      total: TOOLS.length,
    });
  };
  const reads = (calls: Call[]) =>
    calls.filter((c) => c.method === "GET" && c.url.startsWith(PATH)).map((c) => c.url);
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("the address's page is read on the server; the first paint makes no browser read", async () => {
    window.history.replaceState(null, "", "/settings/security?page=2");
    const browser = stubApi({ [`GET ${PATH}`]: paged });
    const { calls } = await renderRouteWithCache("/settings/security?page=2", lastStubRoutes());
    expect(await screen.findByText("tool21")).toBeTruthy();
    expect(screen.queryByText("tool01")).toBeNull();
    expect(reads(calls)).toEqual([`${PATH}?page=2&size=20`]);
    await waitFor(() => expect(reads(browser)).toEqual([]));
  });

  it("the table's pagination replaces Previous / Next under the table and reads the next page", async () => {
    window.history.replaceState(null, "", "/settings/security");
    const browser = stubApi({ [`GET ${PATH}`]: paged });
    await renderRouteWithCache("/settings/security", lastStubRoutes());
    const table = await screen.findByRole("table", { name: en.orgSecurity.tools });
    expect(within(table).getByText("tool01")).toBeTruthy();
    const pager = screen.getByRole("navigation", { name: "Pagination" });
    expect(pager.textContent).toContain("page 1 / 3");
    // the hand-drawn buttons are gone: the only Next is the pager's
    expect(screen.getAllByRole("button", { name: "Next" })).toHaveLength(1);
    await userEvent.setup().click(within(pager).getByRole("button", { name: "Next" }));
    expect(await screen.findByText("tool21")).toBeTruthy();
    expect(reads(browser)).toContain(`${PATH}?page=2&size=20`);
    expect(new URLSearchParams(window.location.search).get("page")).toBe("2");
  });
});
