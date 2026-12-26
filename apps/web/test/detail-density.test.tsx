import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { renderEditAgent } from "./support/agents";
import { json, kernelPage, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { stubInView, stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const org = "/api/v1/orgs/o1";
const at = "2026-11-10T08:00:00.000Z";
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function readAgent(description: string) {
  resetNavigation("/agents/ag1");
  const agent = {
    id: "ag1",
    orgId: "o1",
    ownerAccountId: "other",
    visibility: "org",
    currentVersion: 1,
    memberIds: null,
    needsReassignment: false,
    createdAt: at,
    updatedAt: at,
    profile: { avatar: null, description, quickActions: [], updatedAt: at },
    definition: { name: "Helper", instructions: "Be helpful.", tools: [] },
  };
  return renderEditAgent({
    routes: { [`GET ${org}/agents/ag1`]: () => json(200, { agent }) },
    me: {
      ...ME,
      account: { ...ME.account, isSuperAdmin: false },
      memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
    },
  });
}

it("keeps one expandable agent summary beside the chat action across sections", async () => {
  const description = `${"Notes and research. ".repeat(20)}总结`;
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
    return this.getAttribute("data-part") === "page-header-description" ? 1000 : 0;
  });
  const view = await readAgent(description);
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  expect(screen.getAllByText(description)).toHaveLength(1);
  const header = within(document.querySelector('[data-part="page-header"]') as HTMLElement);
  const toggle = header.getByRole("button", { name: description, expanded: false });
  const chat = header.getByRole("link", { name: en.agents.page.startChat });
  const user = userEvent.setup();
  toggle.focus();
  await user.keyboard("{Enter}");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(header.getByRole("link", { name: en.agents.page.startChat })).toBe(chat);
  await user.keyboard("{Escape}");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle);
  await view.navigate("/agents/ag1?s=quick-actions");
  expect(
    screen.getByRole("region", { name: en.agents.page.sections["quick-actions"] }),
  ).toBeTruthy();
  expect(screen.getByText(description).closest('[data-part="page-header"]')).toBeTruthy();
});

it("omits empty agent summaries and keeps the primary action", async () => {
  await readAgent("  ");
  expect(
    document.querySelector(
      '[data-part="settings-description"],[data-part="page-header-description"]',
    ),
  ).toBeNull();
  expect(screen.getByRole("link", { name: en.agents.page.startChat }).getAttribute("href")).toBe(
    "/?agent=ag1",
  );
});

it("appends compact audit events under the original snapshot and opens full target details", async () => {
  const path = "/settings/audit";
  resetNavigation(path);
  window.history.replaceState(null, "", path);
  stubWindowWidth(320);
  stubInView();
  const event = {
    at,
    actor: null,
    viaToken: false,
    viaAgent: false,
    action: "org.created",
    target: `target-${"x".repeat(120)}`,
    targetLabel: `${"Quarterly notes ".repeat(9)}2026`,
    targetDeleted: false,
  };
  const rawAction = `plugin.${"long".repeat(40)}`;
  const first = Array.from({ length: 20 }, (_, i) => ({
    ...event,
    id: String(40 - i),
    targetLabel: `Notes ${i}`,
    action: rawAction,
    targetDeleted: true,
  }));
  const routes = {
    [`GET ${org}/audit`]: () => json(200, kernelPage(first, { total: 21, asOf: "40", newer: 0 })),
    [`GET ${org}/audit?page=2&size=20&asOf=40`]: () =>
      json(200, kernelPage([{ ...event, id: "20" }], { page: 2, total: 21, asOf: "40", newer: 0 })),
    [`GET ${org}/audit/actors`]: () => json(200, { accounts: [], tokens: [], truncated: false }),
  };
  stubApi(routes);
  await renderRouteWithCache(path, routes, { locale: "en" });
  const table = within(screen.getByRole("table", { name: en.orgAudit.title }));
  const target = await table.findByText(event.targetLabel);
  expect(table.getByText("Notes 0")).toBeTruthy();
  expect(window.location.search).toBe("");
  const row = target.closest('[data-part="compact-row"]') as HTMLElement;
  expect(row.querySelector('[data-part="compact-title"]')?.textContent).toBe(
    en.admin.audit.actions.orgCreated,
  );
  const user = userEvent.setup();
  row.focus();
  await user.keyboard("{Enter}");
  const sheet = within(await screen.findByRole("dialog"));
  expect(sheet.getByText(event.targetLabel)).toBeTruthy();
  expect(sheet.getByText(event.target)).toBeTruthy();
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
  await user.click(table.getByText("Notes 0"));
  const previous = within(await screen.findByRole("dialog"));
  expect(previous.getByText(rawAction)).toBeTruthy();
  expect(previous.getByText(en.admin.audit.targetDeleted)).toBeTruthy();
  expect(previous.queryByText(event.targetLabel)).toBeNull();
});
