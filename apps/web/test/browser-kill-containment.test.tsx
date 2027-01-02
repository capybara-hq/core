import * as design from "@capybara-hq/design";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { BrowserKillReportSheet } from "../src/components/plugins/BrowserKillReport";
import { BrowserKillsSection } from "../src/components/plugins/BrowserKillsSection";
import type { BrowserKillReport } from "../src/lib/browser-kill";
import { browserKillQuery, browserKillsQuery } from "../src/lib/query/admin";
import { keys } from "../src/lib/query/keys";
import { meQuery } from "../src/lib/query/shell";
import { saveReauthContinuation, takeReauthContinuation } from "../src/lib/reauthentication";
import { bodyOf, json, noContent, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { ME, pageElement, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  resetNavigation();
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
  affectedOrgIds: ["o1", "audit-only"],
  people: [{ accountId: "person-a", name: "Ada Lin", evidence: "loaded" }],
  tokens: [{ id: "token-a", accountId: "person-a" }],
  appSessions: [{ id: "session-a", accountId: "person-a" }],
  shares: [{ id: "share-a", accountId: "person-a", name: "Review notes", orgId: "o1" }],
  auditEvents: [{ id: "42", accountId: "person-a", orgId: null }],
};
const containPath = `${root}/kills/${report.id}/contain`;
const extensionPath = "/admin/plugins/extensions/atlas";
const revision = { version: report.version, sha512: report.sha512 };

function mount(
  suspectedCompromise: boolean,
  current: Partial<BrowserKillReport> = {},
  client = testQueryClient(),
) {
  const detail = { ...report, suspectedCompromise };
  client.setQueryData(meQuery().queryKey, ME);
  client.setQueryData(browserKillsQuery(plugin).queryKey, { kills: [detail] });
  client.setQueryData(browserKillQuery(plugin, report.id).queryKey, detail);
  const calls = stubApi({
    [`GET ${root}/kills`]: () => json(200, { kills: [detail] }),
    [`GET ${root}/kills/${report.id}`]: () => json(200, { ...detail, ...current }),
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
  it("forgets an external Escape vetoed while the kill report is under review", async () => {
    // Isolate the report's own close guard from the review dialog's separate Escape listener.
    const dialog = vi.spyOn(design, "Dialog").mockReturnValue(<span>{ui.review}</span>);
    const close = vi.fn();
    const client = testQueryClient();
    client.setQueryData(browserKillQuery(plugin, report.id).queryKey, report);
    stubApi({ [`GET ${root}/kills/${report.id}`]: () => json(200, report) });
    const page = (open: boolean) => (
      <>
        <button type="button">Reports</button>
        <button type="button">Outside</button>
        {open && (
          <BrowserKillReportSheet
            plugin={plugin}
            id={report.id}
            accountId={ME.account.id}
            onClose={close}
          />
        )}
      </>
    );
    try {
      const { rerender } = renderPage(page(false), { client });
      screen.getByRole("button", { name: "Reports" }).focus();
      const outside = screen.getByRole("button", { name: "Outside" });
      rerender(pageElement(page(true)));
      fireEvent.click(screen.getByRole("button", { name: ui.reviewAction }));
      expect(screen.getByText(ui.review)).toBeTruthy();
      outside.focus();
      vi.useFakeTimers();
      fireEvent.keyDown(outside, { key: "Escape" });
      expect(close).not.toHaveBeenCalled();
      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });
      rerender(pageElement(page(false)));
      await act(async () => {
        await vi.runOnlyPendingTimersAsync();
      });
      expect(document.activeElement).toBe(outside);
    } finally {
      vi.useRealTimers();
      dialog.mockRestore();
    }
  });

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

  it("invalidates audit and shared-file caches only in the affected organizations", async () => {
    const client = testQueryClient();
    const sharing = keys.org("o1");
    const conversation = sharing.conversation("c1");
    const auditOnly = keys.org("audit-only");
    const unrelated = keys.org("other");
    const invalidated = [
      keys.deployment().platformAuditAll(),
      sharing.orgAuditAll(),
      auditOnly.orgAuditAll(),
      sharing.shares("all"),
      sharing.libraryFileShares("f1"),
      sharing.files({}),
      conversation.files(),
      conversation.fileSharesAll(),
    ];
    const kept = [
      auditOnly.shares("all"),
      unrelated.orgAuditAll(),
      unrelated.conversation("c2").files(),
    ];
    for (const key of [...invalidated, ...kept]) client.setQueryData(key, []);
    mount(false, {}, client);
    const dialog = await openReview();
    fireEvent.click(dialog.getByRole("checkbox", { name: /Review notes/ }));
    fireEvent.click(dialog.getByRole("button", { name: ui.confirm }));
    await screen.findByText(ui.contained);
    for (const key of invalidated)
      expect(client.getQueryState(key)?.isInvalidated, String(key)).toBe(true);
    for (const key of kept)
      expect(client.getQueryState(key)?.isInvalidated, String(key)).toBe(false);
  });

  function resume(confirmed: {
    accounts: string[];
    tokens: string[];
    shares: string[];
    embedNotBefore: boolean;
  }) {
    const { returnTo } = saveReauthContinuation(
      {
        accountId: ME.account.id,
        path: extensionPath,
        operation: "contain-browser-kill",
      },
      { search: "", draft: { ...confirmed, reportId: report.id } },
    );
    window.history.replaceState(null, "", `${returnTo}&reauth=ok`);
  }

  it("leaves a different extension action's SSO callback for that action", async () => {
    const scope = {
      accountId: ME.account.id,
      path: extensionPath,
      operation: "delete-extension-data",
    };
    const continuation = { search: "", draft: "database" };
    const { returnTo } = saveReauthContinuation(scope, continuation);
    window.history.replaceState(null, "", `${returnTo}&reauth=ok`);
    const calls = mount(false);
    await screen.findByRole("table", { name: ui.title });
    expect(router.replace).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    const attempt = new URLSearchParams(window.location.search).get("reauthAttempt");
    expect(takeReauthContinuation(attempt ?? "", scope)).toEqual(continuation);
  });

  it("reads the current report after SSO and submits only surviving selected IDs", async () => {
    resume({
      accounts: ["person-a"],
      tokens: ["token-a"],
      shares: ["share-a"],
      embedNotBefore: true,
    });
    const calls = mount(false, { people: [], shares: [] });
    await screen.findByText(ui.contained);
    expect(router.replace).toHaveBeenCalledWith(extensionPath);
    expect(calls.filter((call) => call.url === containPath).map(bodyOf)).toEqual([
      { reportId: report.id, accounts: [], tokens: ["token-a"], shares: [], embedNotBefore: false },
    ]);
  });

  it("returns to confirmation without submitting when the SSO selection has been removed", async () => {
    resume({ accounts: ["person-a"], tokens: [], shares: ["share-a"], embedNotBefore: true });
    const calls = mount(true, { people: [], shares: [] });
    const dialog = within(await screen.findByRole("dialog", { name: ui.review }));
    expect(dialog.getByRole("checkbox", { name: /token-a/ })).toHaveProperty("checked", false);
    expect(dialog.getByRole("button", { name: ui.confirm })).toHaveProperty("disabled", true);
    expect(await dialog.findByText(ui.reportChanged)).toBeTruthy();
    expect(calls.filter((call) => call.url === containPath)).toEqual([]);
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
