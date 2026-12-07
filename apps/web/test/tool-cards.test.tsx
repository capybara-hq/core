import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ApprovalCard } from "../src/components/ApprovalCard";
import { ConnectCard } from "../src/components/ConnectCard";
import { InitialPasswordReveal } from "../src/components/InitialPasswordReveal";
import { InvitationLinkReveal } from "../src/components/InvitationLinkReveal";
import { QuestionCard } from "../src/components/QuestionCard";
import { navigateBrowser } from "../src/lib/browser";
import type { InputForm, ToolInfo } from "../src/lib/conversations";
import { PeopleContext, type PeopleMap } from "../src/lib/people";
import { buildAnswer, initialDraft, OTHER } from "../src/lib/questions";
import type { ApprovalItem, QuestionItem } from "../src/lib/timeline";
import { bodyOf, json, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { ME, renderPage, testQueryClient } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("../src/lib/browser", async (original) => ({
  ...(await original<typeof import("../src/lib/browser")>()),
  navigateBrowser: vi.fn(),
}));

const EXPIRES = "2026-10-19T12:00:00.000Z";

const APPROVAL = {
  id: "ap1",
  conversationId: "c1",
  runId: "r1",
  callId: "call_1",
  toolKey: "mcp__fixture__delete_item",
  toolName: "delete_item",
  connector: { id: "app1", name: "Fixture", slug: "fixture" },
  agent: { id: "ag1", name: "Echo agent" },
  input: { id: "x1" },
  requestedFor: "a1",
  scopes: ["once", "session", "always"],
  approverRole: null,
  status: "pending",
  scope: null,
  decidedBy: null,
  decidedAt: null,
  expiresAt: EXPIRES,
  createdAt: EXPIRES,
  conversationPath: "/chat/c1",
  initiatorAccountId: "a1",
};

const INFO: ToolInfo = {
  key: "mcp__fixture__delete_item",
  title: "Delete item",
  kind: "connector",
  icon: { kind: "name", name: "connector" },
  sandbox: false,
  keyArgs: ["id"],
  inputView: null,
  tool: "delete_item",
  source: { kind: "connector", id: "app1", name: "Fixture" },
};

/**
 * The named button once it is enabled. A pending approval card draws its buttons disabled until
 * the approval is read, and a click on a disabled button does nothing: under load the read can
 * land after user-event clicks, so a case waits for the read, not only for the button (#988).
 */
const findEnabledButton = (name: string | RegExp, root: HTMLElement = document.body) =>
  vi.waitFor(() => {
    const button = within(root).getByRole("button", { name }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    return button;
  });

beforeEach(() => resetNavigation("/chat/c1"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ApprovalCard (design ApprovalBlock)", () => {
  const item = (decided: ApprovalItem["decided"] = null): ApprovalItem => ({
    approvalId: "ap1",
    callId: "call_1",
    toolKey: "mcp__fixture__delete_item",
    input: { reason: "cleanup", id: "x1" },
    expiresAt: EXPIRES,
    policy: "connector",
    decided,
    decidedAt: decided ? "2026-10-19T10:41:00.000Z" : null,
  });

  it("shows the tool, its key and every argument (key arguments first) and the asking rule", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL }) });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={item()} info={INFO} />, {
      locale: "zh",
    });
    await findEnabledButton("本会话内都批准");
    expect(screen.getByText("Fixture [delete_item]")).toBeTruthy();
    expect(screen.getByText("mcp__fixture__delete_item")).toBeTruthy();
    const keys = [...container.querySelectorAll('[data-part="kv-key"]')].map((k) => k.textContent);
    expect(keys).toEqual(["id", "reason"]);
    expect(screen.getByText(zh.approval.policy.connector)).toBeTruthy();
  });

  it("a Platform confirmation shows the operation, the summary in the UI language and only once", async () => {
    const platform = {
      ...APPROVAL,
      toolKey: "Platform:marketplaces.add",
      toolName: "Platform",
      connector: null,
      input: { action: "call", operation: "marketplaces.add", params: { url: "https://x" } },
      summary: { zh: "添加市场源 https://x", en: "Add marketplace source https://x" },
      scopes: ["once"],
    };
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: platform }) });
    const platformItem = { ...item(), toolKey: "Platform", input: platform.input };
    const { container } = renderPage(<ApprovalCard orgId="o1" item={platformItem} />, {
      locale: "zh",
    });
    await findEnabledButton("批准");
    expect(screen.getByText("Platform [marketplaces.add]")).toBeTruthy();
    expect(screen.getByText("添加市场源 https://x")).toBeTruthy();
    expect(container.querySelector('[data-part="summary"]')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "本会话内都批准" })).toBeNull();
    expect(screen.queryByRole("button", { name: "总是批准" })).toBeNull();
  });

  describe("a reveal is read by call, once", () => {
    const CALL = { conversationId: "c1", runId: "r1", callId: "call_1" };
    const CALL_BASE = "/api/v1/orgs/o1/conversations/c1/runs/r1/calls/call_1";

    it("the initial password is read on a click; it is shown in a secret field, never fetched before", async () => {
      const calls = stubApi({
        [`POST ${CALL_BASE}/initial-password`]: () =>
          json(200, { accountId: "acc9", login: "alice", password: "Gen3ratedPassw0rdXyz" }),
      });
      renderPage(<InitialPasswordReveal orgId="o1" call={CALL} />, { locale: "zh" });
      const show = await screen.findByRole("button", { name: zh.approval.initialPassword.show });
      expect(calls.filter((c) => c.method === "POST")).toEqual([]);
      await userEvent.setup().click(show);
      const field = await screen.findByLabelText("alice 的初始密码");
      expect((field as HTMLInputElement).value).toBe("Gen3ratedPassw0rdXyz");
      expect(screen.queryByRole("button", { name: zh.approval.initialPassword.show })).toBeNull();
    });

    it("SSO resumes only the initial password reveal that requested it, once", async () => {
      let fresh = false;
      let returnTo = "";
      const initialPassword = `${CALL_BASE}/initial-password`;
      const ssoLocation = "https://idp.example/authorize";
      const originalPath = "/chat/c1";
      const calls = stubApi({
        [`POST ${initialPassword}`]: () =>
          fresh
            ? json(200, { accountId: "acc9", login: "alice", password: "GeneratedPassword123" })
            : json(403, {
                error: {
                  code: "auth.reauth_required",
                  message: "Verify again",
                  details: [{ methods: ["fixture-sso"] }],
                },
              }),
        "GET /api/v1/auth/sources": () =>
          json(200, { sources: [{ plugin: "fixture-sso", label: { en: "Example SSO" } }] }),
        "POST /api/v1/auth/sso/fixture-sso/start": (call) => {
          returnTo = (bodyOf(call) as { returnTo: string }).returnTo;
          return json(200, { location: ssoLocation });
        },
      });
      const renderReveals = () =>
        renderPage(
          <>
            <InitialPasswordReveal orgId="o1" call={{ ...CALL, callId: "other" }} />
            <InitialPasswordReveal orgId="o1" call={CALL} />
          </>,
        );
      window.history.replaceState(null, "", originalPath);
      vi.mocked(navigateBrowser).mockClear();
      sessionStorage.clear();

      try {
        const original = renderReveals();
        const [, show] = await screen.findAllByRole("button", {
          name: en.approval.initialPassword.show,
        });
        if (show === undefined) throw new Error("Expected two initial password reveals");
        fireEvent.click(show);
        const dialog = within(
          await screen.findByRole("dialog", { name: en.reauthentication.title }),
        );
        fireEvent.click(await dialog.findByRole("button", { name: "Continue with Example SSO" }));
        await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledOnce());
        expect(navigateBrowser).toHaveBeenCalledWith(ssoLocation);
        expect(returnTo).toMatch(/^\/chat\/c1\?reauthAttempt=[0-9a-f-]+$/);

        original.unmount();
        fresh = true;
        window.history.replaceState(null, "", `${returnTo}&reauth=ok`);
        const resumed = renderReveals();
        const field = await screen.findByLabelText(
          en.approval.initialPassword.label.replace("{login}", "alice"),
        );
        expect(field).toHaveProperty("value", "GeneratedPassword123");
        expect(router.replace).toHaveBeenCalledWith(originalPath);
        resumed.unmount();

        renderReveals();
        expect(
          await screen.findAllByRole("button", { name: en.approval.initialPassword.show }),
        ).toHaveLength(2);
        expect(calls.filter((c) => c.url.endsWith("/initial-password")).map((c) => c.url)).toEqual([
          initialPassword,
          initialPassword,
        ]);
      } finally {
        window.history.replaceState(null, "", originalPath);
      }
    });

    it("the initial password read already: the error says so, the button goes", async () => {
      stubApi({
        [`POST ${CALL_BASE}/initial-password`]: () =>
          json(404, {
            error: { code: "account.initial_password_unavailable", message: "No initial password" },
          }),
      });
      renderPage(<InitialPasswordReveal orgId="o1" call={CALL} />, { locale: "en" });
      await userEvent
        .setup()
        .click(await screen.findByRole("button", { name: en.approval.initialPassword.show }));
      expect(await screen.findByText(en.errors.account.initial_password_unavailable)).toBeTruthy();
      expect(screen.queryByRole("button", { name: en.approval.initialPassword.show })).toBeNull();
    });

    it("the invitation link is read on a click; a path answer is shown on this origin", async () => {
      const calls = stubApi({
        [`POST ${CALL_BASE}/invitation-link`]: () => json(200, { url: "/invite/cap_inv_Abc123" }),
      });
      renderPage(<InvitationLinkReveal orgId="o1" call={CALL} />, { locale: "zh" });
      const show = await screen.findByRole("button", { name: zh.approval.invitationLink.show });
      expect(calls.filter((c) => c.method === "POST")).toEqual([]);
      await userEvent.setup().click(show);
      const field = await screen.findByLabelText(zh.approval.invitationLink.label);
      expect((field as HTMLInputElement).value).toBe(
        `${window.location.origin}/invite/cap_inv_Abc123`,
      );
      expect(screen.queryByRole("button", { name: zh.approval.invitationLink.show })).toBeNull();
    });

    it("the invitation link read already: the error says so, the button goes", async () => {
      stubApi({
        [`POST ${CALL_BASE}/invitation-link`]: () =>
          json(404, { error: { code: "invitation.link_unavailable", message: "No link" } }),
      });
      renderPage(<InvitationLinkReveal orgId="o1" call={CALL} />, { locale: "en" });
      await userEvent
        .setup()
        .click(await screen.findByRole("button", { name: en.approval.invitationLink.show }));
      expect(await screen.findByText(en.errors.invitation.link_unavailable)).toBeTruthy();
      expect(screen.queryByRole("button", { name: en.approval.invitationLink.show })).toBeNull();
    });
  });

  it.each([
    ["once", "批准"],
    ["session", "本会话内都批准"],
    ["always", "总是批准"],
  ] as const)("approving with scope %s posts it", async (scope, label) => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, {
          approval: { ...APPROVAL, status: "approved", scope, decidedBy: "a1", decidedAt: EXPIRES },
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} info={INFO} />, { locale: "zh" });
    await userEvent.setup().click(await findEnabledButton(label));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ decision: "approve", scope });
    // the viewer is a person too: the localized "You" beside their avatar, the initial from their own name
    const line = await vi.waitFor(() => {
      const l = document.querySelector('[data-part="tool-line"]');
      expect(l?.textContent).toMatch(/你 批准了 Fixture \[delete_item\]/);
      return l as HTMLElement;
    });
    expect(line.querySelector('[data-part="person-name-text"]')?.textContent).toBe("你");
    expect(line.querySelector('[data-part="avatar"]')?.textContent).toBe("G");
  });

  it("a decision in the conversation invalidates the inbox and its count (the inbox list is not left stale)", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, {
          approval: { ...APPROVAL, status: "approved", scope: "once", decidedBy: "a1" },
        }),
    });
    const client = testQueryClient();
    // the inbox and the sidebar's count are cached (as after a visit to /inbox)
    client.setQueryData(["org", "o1", "inbox"], { items: [] });
    client.setQueryData(["org", "o1", "inboxCount"], { count: 1 });
    renderPage(<ApprovalCard orgId="o1" item={item()} info={INFO} />, { locale: "en", client });
    await userEvent.setup().click(await findEnabledButton("Approve"));
    await vi.waitFor(() =>
      expect(client.getQueryState(["org", "o1", "inbox"])?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(["org", "o1", "inboxCount"])?.isInvalidated).toBe(true);
    expect(client.getQueryData(["org", "o1", "approval", "ap1"])).toMatchObject({
      status: "approved",
    });
  });

  it("a role escalation offers only once; deny sends the reason", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: { ...APPROVAL, requestedFor: null, scopes: ["once"], approverRole: "admin" },
        }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, { approval: { ...APPROVAL, status: "denied", decidedBy: "a1" } }),
    });
    renderPage(<ApprovalCard orgId="o1" item={item()} info={INFO} />, { locale: "en" });
    await findEnabledButton("Approve");
    expect(screen.queryByRole("button", { name: /for this conversation/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Always/ })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Deny…" }));
    await user.type(screen.getByRole("textbox", { name: "Reason for denying" }), "not now");
    await user.click(screen.getByRole("button", { name: "Deny" }));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "deny",
      reason: "not now",
    });
  });

  it.each(["zh", "en"] as const)(
    "a viewer who can't decide (404) only waits (%s)",
    async (locale) => {
      const m = locale === "zh" ? zh : en;
      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(404, { error: { code: "approval.not_found", message: "x" } }),
      });
      renderPage(<ApprovalCard orgId="o1" item={item()} info={INFO} />, { locale });
      expect(
        await screen.findByText(
          m.approval.otherApproverFor
            .replace("{tool}", "Fixture [delete_item]")
            .replace("{key}", "mcp__fixture__delete_item"),
        ),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: /批准|Approve/ })).toBeNull();
    },
  );

  const PEOPLE = {
    someone: { id: "someone", name: "李四", avatarUrl: "/api/v1/accounts/someone/avatar?v=1" },
    acc_zhang: { id: "acc_zhang", name: "张三", avatarUrl: null },
  };
  const inThread = (node: ReactElement, people: PeopleMap = PEOPLE) => (
    <PeopleContext.Provider value={people}>{node}</PeopleContext.Provider>
  );
  const decidedBy = (byAccountId: string | null): ApprovalItem["decided"] => ({
    approvalId: "ap1",
    callId: "call_1",
    decision: "denied",
    byAccountId,
    reason: "too risky",
  });

  it("decided by another account: their name and avatar, never the id; no member list read", () => {
    const calls = stubApi({});
    const { container } = renderPage(
      inThread(<ApprovalCard orgId="o1" item={item(decidedBy("someone"))} info={INFO} />),
      { locale: "zh", me: ME },
    );
    const line = container.querySelector('[data-role="approval"]') as HTMLElement;
    expect(line.textContent).toContain("李四");
    expect(line.textContent).not.toContain("someone");
    expect(line.querySelector('img[src="/api/v1/accounts/someone/avatar?v=1"]')).not.toBeNull();
    expect(screen.getByText(/「too risky」/)).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it("decided by the viewer reads 你; decided by nobody reads 系统", () => {
    stubApi({});
    const mine = renderPage(
      inThread(<ApprovalCard orgId="o1" item={item(decidedBy(ME.account.id))} info={INFO} />),
      { locale: "zh", me: ME },
    );
    expect(mine.container.textContent).toContain("你");
    cleanup();
    const system = renderPage(
      inThread(<ApprovalCard orgId="o1" item={item(decidedBy(null))} info={INFO} />),
      { locale: "zh", me: ME },
    );
    expect(system.container.textContent).toContain("系统");
  });

  it("decided by an account absent from the people reads Former member", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(404, { error: { code: "approval.not_found", message: "x" } }),
    });
    const { container } = renderPage(
      inThread(<ApprovalCard orgId="o1" item={item(decidedBy("gone"))} info={INFO} />, {}),
      { locale: "en", me: ME },
    );
    await vi.waitFor(() => expect(container.textContent).toContain(en.people.departed));
    expect(container.textContent).not.toContain("gone");
  });

  it("a viewer who can't decide is told who is awaited by name, from the people", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(404, { error: { code: "approval.not_found", message: "x" } }),
    });
    renderPage(
      inThread(
        <ApprovalCard
          orgId="o1"
          item={{ ...item(), approver: { kind: "account", accountId: "acc_zhang" } }}
          info={INFO}
        />,
      ),
      { locale: "zh", me: ME },
    );
    // one sentence with the person (avatar and name) in it
    const line = await vi.waitFor(() => {
      const l = document.querySelector('[data-role="approval"]');
      expect(l?.querySelector('[data-part="person-name-text"]')?.textContent).toBe("张三");
      return l as HTMLElement;
    });
    expect(
      line.textContent?.replace(line.querySelector('[data-part="avatar"]')?.textContent ?? "", ""),
    ).toBe("Fixture [delete_item]（mcp__fixture__delete_item）需要审批，等待 张三 处理。");
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/orgs/o1/approvals/ap1"]);
  });

  it("a viewer who can't decide, waiting on a person who left, reads a former member", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(404, { error: { code: "approval.not_found", message: "x" } }),
    });
    const { container } = renderPage(
      inThread(
        <ApprovalCard
          orgId="o1"
          item={{ ...item(), approver: { kind: "account", accountId: "acc_gone" } }}
          info={INFO}
        />,
        {},
      ),
      { locale: "en", me: ME },
    );
    await vi.waitFor(() =>
      expect(container.querySelector('[data-part="person-name-text"]')?.textContent).toBe(
        en.people.departed,
      ),
    );
    expect(container.textContent).not.toContain("acc_gone");
  });

  it("an approval escalated by role names the role, without reading the member list", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(404, { error: { code: "approval.not_found", message: "x" } }),
    });
    renderPage(
      <ApprovalCard
        orgId="o1"
        item={{ ...item(), approver: { kind: "role", role: "admin" } }}
        info={INFO}
      />,
      { locale: "en", me: ME },
    );
    expect(
      await screen.findByText(
        "Fixture [delete_item] (mcp__fixture__delete_item) needs approval; waiting for an org admin.",
      ),
    ).toBeTruthy();
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/orgs/o1/approvals/ap1"]);
  });
});

describe("ApprovalCard: a network ask (network ask spec §6.5)", () => {
  const NET = {
    ...APPROVAL,
    toolKey: "Bash",
    toolName: "Bash",
    connector: null,
    input: { command: "npm install" },
    kind: "network",
    scopes: ["once"],
    detail: {
      deviceId: "d1",
      hosts: [
        { host: "registry.npmjs.org", port: 443 },
        { host: "files.slack.com.evil.io", port: 443 },
      ],
      command: "npm install",
      description: "Install the dependencies",
    },
  };
  const netItem = (decided: ApprovalItem["decided"] = null): ApprovalItem => ({
    approvalId: "ap1",
    callId: "call_1",
    toolKey: "Bash",
    input: { command: "npm install", description: "Install the dependencies" },
    expiresAt: EXPIRES,
    network: { hosts: ["registry.npmjs.org", "files.slack.com.evil.io"] },
    decided,
    decidedAt: decided ? "2026-10-19T10:41:00.000Z" : null,
  });

  it("asks for the hosts and posts the checked ones with the scope", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: NET }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, {
          approval: {
            ...NET,
            status: "approved",
            scope: "once",
            decidedBy: ME.account.id,
            decidedAt: EXPIRES,
            detail: { ...NET.detail, grantedHosts: ["registry.npmjs.org"], outcome: "once" },
          },
        }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={netItem()} />, {
      locale: "zh",
    });
    const once = await findEnabledButton("这次允许");
    expect(once.getAttribute("data-variant")).toBe("primary");
    // the ask offers only "once" here: no "add to this device's list" button
    expect(screen.queryByRole("button", { name: /加入此设备的列表/ })).toBeNull();
    expect(
      screen.getByText("这条命令被这台设备的网络规则拦下了：Install the dependencies"),
    ).toBeTruthy();
    // the registrable domain is prominent: a lookalike shows evil.io
    const registrable = [...container.querySelectorAll('[data-part="registrable"]')].map(
      (e) => e.textContent,
    );
    expect(registrable).toEqual(["npmjs.org", "evil.io"]);
    // no tool policy note on a network ask
    expect(container.querySelector('[data-part="card-note"]')).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: "files.slack.com.evil.io" }));
    await user.click(once);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "once",
      hosts: ["registry.npmjs.org"],
    });
    expect(await screen.findByText(/已允许（这次）/)).toBeTruthy();
  });

  it("a list-only network ask offers add to this device's list and posts scope always", async () => {
    const calls = stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: {
            ...NET,
            scopes: ["always"],
            detail: { ...NET.detail, appliesAt: "next-use" },
          },
        }),
      "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
        json(200, { approval: { ...NET, status: "approved", scope: "always" } }),
    });
    const { container } = renderPage(<ApprovalCard orgId="o1" item={netItem()} />, {
      locale: "en",
    });
    const add = await findEnabledButton("Add to this device's list");
    expect(screen.queryByRole("button", { name: "Allow this time" })).toBeNull();
    expect(container.querySelector('[data-part="network-on-machine"]')).toBeNull();
    const user = userEvent.setup();
    await user.click(add);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      decision: "approve",
      scope: "always",
      hosts: ["registry.npmjs.org", "files.slack.com.evil.io"],
    });
  });

  // browser use spec §7.1: a device service's ask names the agent's browser, offers only always
  it.each([
    ["zh", "智能体的浏览器想访问 example.org", "开放网络模式下不会再询问", "加入此设备的列表"],
    [
      "en",
      "The agent's browser wants to reach example.org",
      "Open network mode stops these asks",
      "Add to this device's list",
    ],
  ] as const)(
    "a device service's ask words the browser's copy (%s)",
    async (locale, title, note, add) => {
      const SVC = {
        ...NET,
        toolKey: "plugin__browser__navigate",
        toolName: "navigate",
        input: { url: "https://example.org/" },
        scopes: ["always"],
        detail: {
          kind: "service",
          deviceId: "d1",
          service: "browser",
          url: null,
          hosts: ["example.org"],
          appliesAt: "next-use",
        },
      };
      stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: SVC }) });
      const { container } = renderPage(
        <ApprovalCard
          orgId="o1"
          item={{
            ...netItem(),
            toolKey: "plugin__browser__navigate",
            input: { url: "https://example.org/" },
            network: { hosts: ["example.org"] },
          }}
        />,
        { locale },
      );
      expect(await findEnabledButton(add)).toBeTruthy();
      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getByText(note)).toBeTruthy();
      // no command block, and "once" is never offered
      expect(container.querySelector('[data-part="network-command"]')).toBeNull();
      expect(
        screen.queryByRole("button", { name: locale === "zh" ? "这次允许" : "Allow this time" }),
      ).toBeNull();
    },
  );

  it.each(["en", "zh"] as const)(
    "a stale list-only ask refused by the device names why and what to do (%s)",
    async (locale) => {
      const m = locale === "zh" ? zh : en;
      stubApi({
        "GET /api/v1/orgs/o1/approvals/ap1": () =>
          json(200, {
            approval: {
              ...NET,
              scopes: ["always"],
              detail: { ...NET.detail, appliesAt: "next-use" },
            },
          }),
        "POST /api/v1/orgs/o1/approvals/ap1/decision": () =>
          json(400, {
            error: {
              code: "device.network_not_allowed",
              message: "kernel text",
              details: [{ reason: "follows_org" }],
            },
          }),
      });
      renderPage(<ApprovalCard orgId="o1" item={netItem()} />, { locale });
      const add = await findEnabledButton(
        locale === "zh" ? /加入此设备的列表/ : "Add to this device's list",
      );
      await userEvent.setup().click(add);
      expect(await screen.findByText(m.errors.device.network_not_allowed.follows_org)).toBeTruthy();
      expect(screen.queryByText(m.errors.device.network_not_allowed.default)).toBeNull();
    },
  );

  it("decided from the log, it reads the approval for the granted hosts (this time)", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: {
            ...NET,
            status: "approved",
            scope: "once",
            decidedBy: ME.account.id,
            decidedAt: EXPIRES,
            detail: {
              ...NET.detail,
              grantedHosts: ["registry.npmjs.org"],
              outcome: "once",
            },
          },
        }),
    });
    renderPage(
      <ApprovalCard
        orgId="o1"
        item={netItem({
          approvalId: "ap1",
          callId: "call_1",
          decision: "approved",
          scope: "once",
          byAccountId: ME.account.id,
        })}
      />,
      { locale: "zh", me: ME },
    );
    expect(await screen.findByText(/已允许（这次）/)).toBeTruthy();
    expect(screen.getByText(/registry\.npmjs\.org/)).toBeTruthy();
  });

  it("a pending card shows no device-change attempt line (the deployment never widens a device)", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, {
          approval: {
            ...NET,
            detail: { ...NET.detail, attempt: { outcome: "unknown", message: "x" } },
          },
        }),
    });
    renderPage(<ApprovalCard orgId="o1" item={netItem()} />, { locale: "zh" });
    await findEnabledButton("这次允许");
    expect(screen.queryByText(/设备没有确认这次网络规则的修改/)).toBeNull();
  });

  it("skipped: one line", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(200, { approval: { ...NET, status: "skipped", decidedBy: ME.account.id } }),
    });
    renderPage(
      <ApprovalCard
        orgId="o1"
        item={netItem({
          approvalId: "ap1",
          callId: "call_1",
          decision: "skipped",
          byAccountId: ME.account.id,
        })}
      />,
      { locale: "en", me: ME },
    );
    expect(await screen.findByText(/^Skipped/)).toBeTruthy();
  });

  it("a viewer who is not the device owner (404) only waits", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/approvals/ap1": () =>
        json(404, { error: { code: "approval.not_found", message: "x" } }),
    });
    renderPage(<ApprovalCard orgId="o1" item={netItem()} />, { locale: "zh" });
    expect(
      await screen.findByText(
        "智能体想访问 registry.npmjs.org, files.slack.com.evil.io，等待设备所有者处理。",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "这次允许" })).toBeNull();
  });
});

describe("QuestionCard (design QuestionBlock)", () => {
  const FORM: InputForm = {
    title: { zh: "部署选项", en: "Deploy options" },
    fields: [
      {
        key: "env",
        label: { zh: "环境", en: "Environment" },
        schema: { type: "string", enum: ["staging", "prod"] },
        allowOther: true,
        required: true,
      },
      { key: "notify", label: { zh: "通知", en: "Notify" }, schema: { type: "boolean" } },
      { key: "note", label: { en: "Note" } as never, schema: { type: "string" } },
    ],
  };
  const item = (answered: QuestionItem["answered"] = null): QuestionItem => ({
    questionId: "q1",
    callId: "call_1",
    form: FORM,
    expiresAt: EXPIRES,
    answered,
  });

  it("options with Other, a switch and text; required is checked; Answer posts", async () => {
    const calls = stubApi({
      "POST /api/v1/orgs/o1/questions/q1/answer": () =>
        json(200, { question: { id: "q1", status: "answered" } }),
    });
    renderPage(<QuestionCard orgId="o1" item={item()} />, { locale: "en" });
    expect(screen.getByText("Deploy options")).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Answer" }));
    expect(calls).toHaveLength(0);
    await user.click(screen.getByRole("radio", { name: "prod" }));
    await user.click(screen.getByRole("switch", { name: "Notify" }));
    await user.type(screen.getByRole("textbox", { name: "Note" }), "hello");
    await user.click(screen.getByRole("button", { name: "Answer" }));
    expect(bodyOf(calls[0])).toEqual({ answer: { env: "prod", notify: true, note: "hello" } });
    expect(await screen.findByText(/prod/)).toBeTruthy();
  });

  it("a question answered by another account shows their name and avatar; one who left reads Former member", () => {
    const answered = (byAccountId: string): QuestionItem["answered"] => ({
      questionId: "q1",
      callId: "call_1",
      answer: { env: "prod", notify: false },
      byAccountId,
      outcome: "answered",
    });
    const people = {
      a2: { id: "a2", name: "Bo", avatarUrl: "/api/v1/accounts/a2/avatar?v=1" },
    };
    const known = renderPage(
      <PeopleContext.Provider value={people}>
        <QuestionCard orgId="o1" item={item(answered("a2"))} />
      </PeopleContext.Provider>,
      { locale: "en", me: ME },
    );
    expect(known.container.textContent).toContain("Bo");
    expect(known.container.textContent).not.toContain("a2");
    expect(
      known.container.querySelector('img[src="/api/v1/accounts/a2/avatar?v=1"]'),
    ).not.toBeNull();
    cleanup();
    const gone = renderPage(<QuestionCard orgId="o1" item={item(answered("a3"))} />, {
      locale: "en",
      me: ME,
    });
    expect(gone.container.textContent).toContain(en.people.departed);
    expect(gone.container.textContent).not.toContain("a3");
  });

  describe("a watched wait (browser long waits spec §5.5)", () => {
    const WAIT_FORM: InputForm = {
      title: {
        zh: "智能体正在等待：页面出现“支付成功”",
        en: "The agent is waiting until the page says Paid",
      },
      fields: [
        {
          key: "end",
          label: { zh: "结束等待", en: "End the wait" },
          schema: { type: "string", enum: ["end"] },
          required: true,
          choices: [{ value: "end", label: { zh: "结束等待", en: "End wait" } }],
        },
      ],
    };
    const wait = (answered: QuestionItem["answered"] = null): QuestionItem => ({
      questionId: "q1",
      callId: "call_1",
      form: WAIT_FORM,
      expiresAt: EXPIRES,
      watch: true,
      answered,
    });
    const ended = (outcome: "woken" | "expired"): QuestionItem["answered"] => ({
      questionId: "q1",
      callId: "call_1",
      answer: null,
      byAccountId: null,
      outcome,
    });

    it("shows the title, the deadline and one end button that answers", async () => {
      const calls = stubApi({
        "POST /api/v1/orgs/o1/questions/q1/answer": () =>
          json(200, { question: { id: "q1", status: "answered" } }),
      });
      renderPage(<QuestionCard orgId="o1" item={wait()} />, { locale: "en" });
      expect(screen.getByText("The agent is waiting until the page says Paid")).toBeTruthy();
      expect(screen.getByText(/Waiting until/)).toBeTruthy();
      expect(screen.queryByRole("radio")).toBeNull();
      await userEvent.setup().click(screen.getByRole("button", { name: "End wait" }));
      expect(bodyOf(calls[0])).toEqual({ answer: { end: "end" } });
    });

    it("woken reads Wait ended; expired reads Wait timed out", () => {
      renderPage(<QuestionCard orgId="o1" item={wait(ended("woken"))} />, { locale: "zh" });
      expect(screen.getByText("等待已结束")).toBeTruthy();
      cleanup();
      renderPage(<QuestionCard orgId="o1" item={wait(ended("expired"))} />, { locale: "en" });
      expect(screen.getByText("Wait timed out")).toBeTruthy();
    });
  });

  it("answered from the log collapses to question and answer; expired says so", () => {
    renderPage(
      <QuestionCard
        orgId="o1"
        item={item({
          questionId: "q1",
          callId: "call_1",
          answer: { env: "prod", notify: false },
          byAccountId: "a1",
          outcome: "answered",
        })}
      />,
      { locale: "zh" },
    );
    expect(screen.getByText("环境：prod")).toBeTruthy();
    expect(screen.getByText("通知：否")).toBeTruthy();
    cleanup();
    renderPage(
      <QuestionCard
        orgId="o1"
        item={item({
          questionId: "q1",
          callId: "call_1",
          answer: null,
          byAccountId: null,
          outcome: "expired",
        })}
      />,
      { locale: "zh" },
    );
    expect(screen.getByText("已过期")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "回答" })).toBeNull();
  });

  it("skipped by a message reads as skipped by the viewer; cancelled reads as cancelled, not skipped", () => {
    const done = (outcome: "skipped" | "cancelled", byAccountId: string | null) =>
      item({
        questionId: "q1",
        callId: "call_1",
        answer: null,
        byAccountId,
        outcome,
        ...(outcome === "skipped" ? { skippedBySeq: 9 } : {}),
      });
    const state = (c: HTMLElement) =>
      c.querySelector('[data-part="question-done"]')?.getAttribute("data-state");
    const zhSkip = renderPage(<QuestionCard orgId="o1" item={done("skipped", ME.account.id)} />, {
      locale: "zh",
    });
    expect(state(zhSkip.container)).toBe("skipped");
    // the viewer is drawn as a person: their initial (G) beside the localized "You"
    expect(zhSkip.container.textContent).toContain("已跳过：直接回复了消息 · G你");
    cleanup();
    const enSkip = renderPage(<QuestionCard orgId="o1" item={done("skipped", ME.account.id)} />, {
      locale: "en",
    });
    expect(enSkip.container.textContent).toContain("Skipped: replied with a message · GYou");
    cleanup();
    const zhCancel = renderPage(<QuestionCard orgId="o1" item={done("cancelled", null)} />, {
      locale: "zh",
    });
    expect(state(zhCancel.container)).toBe("cancelled");
    expect(zhCancel.container.textContent).toContain("已取消");
    expect(zhCancel.container.textContent).not.toContain("已跳过");
    expect(screen.queryByRole("button", { name: "回答" })).toBeNull();
  });

  it("URL elicitation: the full address as a link in a new window, then I'm done answers", async () => {
    const calls = stubApi({
      "POST /api/v1/orgs/o1/questions/q1/answer": () =>
        json(200, { question: { id: "q1", status: "answered" } }),
    });
    const url = "https://auth.example.com/connect?state=abc";
    renderPage(
      <QuestionCard
        orgId="o1"
        item={{ ...item(), form: { title: "Connect your account", url, fields: [] } }}
      />,
      { locale: "en" },
    );
    const link = screen.getByRole("link", { name: url });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: "Open link" }));
    await user.click(screen.getByRole("button", { name: "I'm done" }));
    expect(bodyOf(calls[0])).toEqual({ answer: {} });
  });

  it("a url that isn't http(s) is never linked", () => {
    renderPage(
      <QuestionCard
        orgId="o1"
        item={{
          ...item(),
          form: { title: "Bad", url: "javascript:alert(1)", fields: [] },
        }}
      />,
      { locale: "en" },
    );
    expect(screen.queryByText("javascript:alert(1)")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("buildAnswer: Other in a multi select becomes the text; Other without text is missing", () => {
    const form: InputForm = {
      title: "x",
      fields: [
        {
          key: "env",
          label: "env",
          schema: { type: "string", enum: ["a"] },
          allowOther: true,
          required: true,
        },
        {
          key: "regions",
          label: "r",
          schema: { type: "string", enum: ["us"] },
          multiSelect: true,
          allowOther: true,
        },
      ],
    };
    const draft = initialDraft(form);
    draft.values.env = OTHER;
    draft.values.regions = ["us", OTHER];
    draft.other.regions = "apac";
    expect(buildAnswer(form, draft)).toEqual({
      answer: { regions: ["us", "apac"] },
      missing: ["env"],
    });
  });
});

describe("ConnectCard (design ConnectBlock)", () => {
  it.each(["zh", "en"] as const)(
    "a static-credential connector: Connect goes to the personal connections page (%s)",
    async (locale) => {
      const m = locale === "zh" ? zh : en;
      stubApi({
        "GET /api/v1/orgs/o1/connectors/app2": () =>
          json(200, {
            connector: { id: "app2", auth: { type: "bearer", ownership: "personal" } },
          }),
      });
      renderPage(
        <ConnectCard
          orgId="o1"
          item={{ callId: "c", connectorId: "app2", connectorName: "GitHub", closed: false }}
        />,
        { locale },
      );
      expect(screen.getByText(m.connect.description.replace("{connector}", "GitHub"))).toBeTruthy();
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: locale === "zh" ? "连接" : "Connect" }));
      await vi.waitFor(() =>
        expect(router.push).toHaveBeenCalledWith("/account/connections#connector-app2"),
      );
    },
  );

  it("after the run ended only the explanation stays", () => {
    renderPage(
      <ConnectCard
        orgId="o1"
        item={{ callId: "c", connectorId: "app2", connectorName: "GitHub", closed: true }}
      />,
      { locale: "en" },
    );
    expect(screen.getByText(en.connect.ended.replace("{connector}", "GitHub"))).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });
});

describe("the approval block lists every scope only when allowed", () => {
  it("within one group, each scope is a button", async () => {
    stubApi({ "GET /api/v1/orgs/o1/approvals/ap1": () => json(200, { approval: APPROVAL }) });
    renderPage(
      <ApprovalCard
        orgId="o1"
        item={{
          approvalId: "ap1",
          callId: "call_1",
          toolKey: "mcp__fixture__delete_item",
          input: {},
          expiresAt: EXPIRES,
          decided: null,
          decidedAt: null,
        }}
      />,
      { locale: "en" },
    );
    const group = await screen.findByRole("group", { name: "Approval needed" });
    await findEnabledButton("Approve", group);
    expect(within(group).getAllByRole("button").length).toBeGreaterThanOrEqual(4);
  });
});

describe("QuestionCard: a single choice question", () => {
  it("shows AskUserQuestion's question as the title (the field draws no label of its own)", () => {
    renderPage(
      <QuestionCard
        orgId="o1"
        item={{
          questionId: "q2",
          callId: "c",
          expiresAt: EXPIRES,
          answered: null,
          form: {
            title: "Env",
            fields: [
              {
                key: "q0",
                label: "Which environment?",
                schema: { type: "string", enum: ["staging", "prod"] },
                allowOther: true,
                required: true,
              },
            ],
          },
        }}
      />,
      { locale: "en" },
    );
    expect(screen.getByText("Which environment?")).toBeTruthy();
  });
});
