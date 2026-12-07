import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { BrowserKillsSection } from "../src/components/plugins/BrowserKillsSection";
import type { BrowserKillReport } from "../src/lib/browser-kill";
import { browserKillQuery, browserKillsQuery } from "../src/lib/query/admin";
import { meQuery } from "../src/lib/query/shell";
import { saveReauthContinuation } from "../src/lib/reauthentication";
import { bodyOf, json, noContent, stubApi } from "./support/api";
import { ME, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

const plugin = "atlas";
const root = `/api/v1/admin/extension-permissions/${plugin}`;
const ui = en.admin.extensions.browserKills;
const report: BrowserKillReport = {
  id: "307e6395-11ec-4a54-9cd5-16f1180d0fe4",
  plugin,
  version: "1.2.0",
  sha512: "a".repeat(128),
  generation: 4,
  builds: ["b".repeat(64)],
  suspectedCompromise: false,
  windowStart: "2026-12-08T01:15:00Z",
  windowEnd: "2026-12-08T02:42:00Z",
  computedAt: "2026-12-08T02:43:00Z",
  affectedOrgIds: ["o1"],
  people: [{ accountId: "person-a", name: "Ada Lin", evidence: "loaded" }],
  tokens: [{ id: "token-a", accountId: "person-a" }],
  appSessions: [{ id: "session-a", accountId: "person-a" }],
  shares: [{ id: "share-a", accountId: "person-a", name: "Review notes", orgId: "o1" }],
  auditEvents: [{ id: "42", accountId: "person-a", orgId: null }],
};
const containPath = `${root}/kills/${report.id}/contain`;
const revision = { version: report.version, sha512: report.sha512 };

function mount(suspectedCompromise: boolean) {
  const detail = { ...report, suspectedCompromise };
  const client = testQueryClient();
  client.setQueryData(meQuery().queryKey, ME);
  client.setQueryData(browserKillsQuery(plugin).queryKey, { kills: [detail] });
  client.setQueryData(browserKillQuery(plugin, report.id).queryKey, detail);
  const calls = stubApi({
    [`GET ${root}/kills`]: () => json(200, { kills: [detail] }),
    [`GET ${root}/kills/${report.id}`]: () => json(200, detail),
    [`POST ${containPath}`]: () => noContent(),
    [`POST ${root}/revoke`]: () => json(200, {}),
  });
  renderPage(<BrowserKillsSection plugin={plugin} orgId="o1" revocable={revision} />, { client });
  return calls;
}

async function openReview() {
  const table = within(await screen.findByRole("table", { name: ui.title }));
  fireEvent.click(table.getByText("v1.2.0"));
  const sheet = within(await screen.findByRole("dialog", { name: ui.report }));
  expect(sheet.getByRole("link", { name: ui.eventLink }).getAttribute("href")).toBe(
    "/admin/audit?asOf=42",
  );
  fireEvent.click(sheet.getByRole("button", { name: ui.reviewAction }));
  return within(await screen.findByRole("dialog", { name: ui.review }));
}

describe("Browser kill containment", () => {
  it("starts an ordinary report unselected and allows revoking a token alone", async () => {
    const calls = mount(false);
    const dialog = await openReview();
    const confirm = dialog.getByRole("button", { name: ui.confirm });
    expect(confirm).toHaveProperty("disabled", true);
    expect(dialog.getByRole("checkbox", { name: "Ada Lin" })).toHaveProperty("checked", false);
    expect(dialog.getByRole("checkbox", { name: /Review notes/ })).toHaveProperty("checked", false);
    expect(dialog.queryByRole("textbox")).toBeNull();
    fireEvent.click(dialog.getByRole("checkbox", { name: /token-a/ }));
    expect(confirm).toHaveProperty("disabled", false);
    fireEvent.click(confirm);
    await screen.findByText(ui.contained);
    expect(calls.filter((call) => call.url === containPath).map(bodyOf)).toEqual([
      { reportId: report.id, accounts: [], tokens: ["token-a"], shares: [], embedNotBefore: false },
    ]);
  });

  it("resumes the confirmed selection once on the extension page after SSO", async () => {
    const confirmed = {
      reportId: report.id,
      accounts: ["person-a"],
      tokens: [],
      shares: ["share-a"],
      embedNotBefore: true,
    };
    const path = "/admin/plugins/extensions/atlas";
    const { returnTo } = saveReauthContinuation(
      { accountId: ME.account.id, path },
      { search: "", draft: confirmed },
    );
    window.history.replaceState(null, "", `${returnTo}&reauth=ok`);
    const calls = mount(false);
    await screen.findByText(ui.contained);
    expect(calls.filter((call) => call.url === containPath).map(bodyOf)).toEqual([confirmed]);
  });

  it("preselects a suspected report without submitting and uses the flag only when revoking", async () => {
    const calls = mount(true);
    await userEvent.click(await screen.findByRole("button", { name: ui.actions }));
    fireEvent.click(await screen.findByRole("menuitem", { name: ui.revokeGrant }));
    const revoke = within(await screen.findByRole("dialog", { name: ui.revokeTitle }));
    fireEvent.click(revoke.getByRole("switch", { name: ui.suspected }));
    fireEvent.click(revoke.getByRole("button", { name: ui.revokeGrant }));
    await screen.findByText(ui.revoked);
    const dialog = await openReview();
    expect(dialog.getByRole("checkbox", { name: "Ada Lin" })).toHaveProperty("checked", true);
    expect(dialog.getByRole("checkbox", { name: /token-a/ })).toHaveProperty("checked", true);
    expect(dialog.getByRole("checkbox", { name: /Review notes/ })).toHaveProperty("checked", true);
    expect(dialog.getByRole("button", { name: ui.confirm })).toHaveProperty("disabled", true);
    expect(calls.filter((call) => call.method === "POST").map(bodyOf)).toEqual([
      { revision, suspectedCompromise: true },
    ]);
  });
});
