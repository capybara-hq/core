// Role pass item 9: leave an organization, delete it, service tokens.
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { navigateBrowser } from "../src/lib/browser";
import type { OrgRole } from "../src/lib/members";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { ORG_SETTINGS } from "./support/org-settings";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { optionValues, pickOption } from "./support/select";
import { renderFrame, shellOf } from "./support/shell";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("../src/lib/browser", () => ({ navigateBrowser: vi.fn() }));

const O = "/api/v1/orgs/o1";
const meAs = (role: OrgRole): Me => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});
const member = (id: string, role: OrgRole) => ({
  accountId: id,
  displayName: id,
  email: null,
  avatarUrl: null,
  role,
  anonymous: false,
});

beforeEach(() => {
  resetNavigation("/");
  vi.mocked(navigateBrowser).mockReset();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("退出组织", () => {
  const api = (members: unknown[] = []) =>
    stubApi({
      [`GET ${O}/members/directory`]: () => json(200, { members }),
      [`POST ${O}/leave`]: () => noContent(),
      "PUT /api/v1/me/current-org": () => noContent(),
      "POST /api/v1/auth/logout": () => noContent(),
    });
  async function openLeave() {
    const user = userEvent.setup();
    screen.getByText("page body");
    await user.click(screen.getByRole("button", { name: /当前组织：Acme/ }));
    await user.click(await screen.findByRole("menuitem", { name: zh.orgLifecycle.leave.action }));
    return screen.findByRole("dialog", { name: zh.orgLifecycle.leave.title });
  }

  for (const role of ["guest", "member", "admin"] as const) {
    it(`${role}: the org menu offers 退出组织…; leaving keeps the sign-in and opens the chooser`, async () => {
      const calls = api();
      const me = meAs(role);
      const view = renderFrame(shellOf(me));
      const dialog = await openLeave();
      expect(within(dialog).getByText(zh.orgLifecycle.leave.description)).toBeTruthy();
      await userEvent
        .setup()
        .click(within(dialog).getByRole("button", { name: zh.orgLifecycle.leave.confirm }));
      // the kernel cleared the current org: the server renders the chooser at /
      await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
      expect(router.push).not.toHaveBeenCalled();
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      // the dialog stays pending until the new frame arrives
      expect(
        within(screen.getByRole("dialog", { name: zh.orgLifecycle.leave.title }))
          .getByRole("button", { name: zh.orgLifecycle.leave.confirm })
          .getAttribute("aria-busy"),
      ).toBe("true");
      view.update(shellOf({ ...me, memberships: [], currentOrgId: null }));
      expect(screen.getByRole("heading", { name: zh.orgChooser.titleNone })).toBeTruthy();
      expect(calls.some((c) => c.url === "/api/v1/auth/logout")).toBe(false);
    });
  }

  it("leaving one of two orgs switches to the other", async () => {
    const me: Me = {
      ...meAs("member"),
      memberships: [
        { orgId: "o1", slug: "acme", name: "Acme", role: "member" },
        { orgId: "o2", slug: "beta", name: "Beta", role: "member" },
      ],
    };
    const calls = api();
    const view = renderFrame(shellOf(me));
    const dialog = await openLeave();
    await userEvent
      .setup()
      .click(within(dialog).getByRole("button", { name: zh.orgLifecycle.leave.confirm }));
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
    const put = calls.find((c) => c.method === "PUT" && c.url === "/api/v1/me/current-org");
    expect(bodyOf(put)).toEqual({ orgId: "o2" });
    expect(calls.some((c) => c.url === "/api/v1/auth/logout")).toBe(false);
    view.update(shellOf({ ...me, memberships: me.memberships.slice(1), currentOrgId: "o2" }));
    expect(screen.getByRole("button", { name: /当前组织：Beta/ })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the only owner is told to transfer ownership first: no confirm button", async () => {
    api([member("a1", "owner"), member("a2", "member")]);
    renderFrame(shellOf(meAs("owner")));
    const dialog = await openLeave();
    expect(await within(dialog).findByText(zh.orgLifecycle.leave.lastOwner)).toBeTruthy();
    expect(
      within(dialog).queryByRole("button", { name: zh.orgLifecycle.leave.confirm }),
    ).toBeNull();
    // nothing destructive can happen here: not a dangerous dialog, one 知道了 that closes it
    expect(zh.orgLifecycle.leave.gotIt).toBe("知道了");
    expect(dialog.getAttribute("data-danger")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: zh.common.cancel })).toBeNull();
    await userEvent
      .setup()
      .click(within(dialog).getByRole("button", { name: zh.orgLifecycle.leave.gotIt }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a failed owner count shows the error, not a bare confirm button", async () => {
    stubApi({
      [`GET ${O}/members/directory`]: () =>
        json(500, { error: { code: "internal", message: "boom" } }),
    });
    renderFrame(shellOf(meAs("owner")));
    const dialog = await openLeave();
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(
      within(dialog).queryByRole("button", { name: zh.orgLifecycle.leave.confirm }),
    ).toBeNull();
  });

  it("an owner beside another owner may leave", async () => {
    api([member("a1", "owner"), member("a2", "owner")]);
    renderFrame(shellOf(meAs("owner")));
    const dialog = await openLeave();
    expect(
      await within(dialog).findByRole("button", { name: zh.orgLifecycle.leave.confirm }),
    ).toBeTruthy();
  });
});

describe("删除组织 (组织设置 · 通用)", () => {
  const api = () =>
    stubApi({
      [`GET ${O}/settings`]: () => json(200, ORG_SETTINGS),
      [`GET ${O}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${O}/network-allowances`]: () => json(200, { allowances: [] }),
      [`GET ${O}/deletion-preview`]: () => json(200, { count: 2, revision: "a".repeat(64) }),
      [`DELETE ${O}`]: () => noContent(),
    });
  for (const role of ["member", "admin", "owner"] as const) {
    const owner = role === "owner";
    it(`${role}: the danger zone is ${owner ? "shown" : "absent"}`, async () => {
      api();
      resetNavigation("/settings/organization");
      await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
        locale: "zh",
        me: meAs(role),
      });
      await screen.findByText(zh.orgSettings.toolSearch.title, { selector: "h2" });
      expect(screen.queryByRole("region", { name: zh.orgLifecycle.danger.title }) !== null).toBe(
        owner,
      );
    });
  }

  it("the owner types the slug to delete; then a full navigation to the chooser, the dialog busy until then", async () => {
    const calls = api();
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
      locale: "zh",
      me: meAs("owner"),
    });
    const user = userEvent.setup();
    const zone = await screen.findByRole("region", { name: zh.orgLifecycle.danger.title });
    // after the form sections, so the design puts it in their field column (spec §6.21)
    const first = (zone.parentElement as HTMLElement).querySelector(
      ':scope > [data-part="form-section"]',
    ) as Element;
    expect(first.compareDocumentPosition(zone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(within(zone).getByRole("button", { name: zh.orgLifecycle.delete.action }));
    const dialog = await screen.findByRole("dialog", { name: zh.orgLifecycle.delete.title });
    expect(await within(dialog).findByText(/尚有 2 个云资源/)).toBeTruthy();
    // a dangerous dialog: the ordinary frame, red only on the destructive button
    expect(dialog.getAttribute("data-danger")).toBe("true");
    const confirm = within(dialog).getByRole("button", { name: zh.orgLifecycle.delete.confirm });
    expect(confirm).toHaveProperty("disabled", true);
    await user.type(within(dialog).getByRole("textbox"), "acme");
    await user.click(confirm);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    // the kernel cleared the current org with the org: no PUT, no client navigation
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(
      within(screen.getByRole("dialog", { name: zh.orgLifecycle.delete.title }))
        .getByRole("button", { name: zh.orgLifecycle.delete.confirm })
        .getAttribute("aria-busy"),
    ).toBe("true");
  });
});

it("cloud cleanup never treats a missing count as zero and requires new consent on drift", async () => {
  let reads = 0;
  const calls = stubApi({
    [`GET ${O}/settings`]: () => json(200, ORG_SETTINGS),
    [`GET ${O}/ui/contributions`]: () => json(200, { items: [] }),
    [`GET ${O}/network-allowances`]: () => json(200, { allowances: [] }),
    [`GET ${O}/deletion-preview`]: () =>
      json(200, ++reads === 1 ? {} : { count: 3, revision: (reads === 2 ? "a" : "b").repeat(64) }),
    [`DELETE ${O}`]: () =>
      json(409, { error: { code: "org.deletion_preview_changed", message: "Changed" } }),
  });
  await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
    locale: "en",
    me: meAs("owner"),
  });
  const user = userEvent.setup();
  const open = await screen.findByRole("button", { name: en.orgLifecycle.delete.action });
  await user.click(open);
  await screen.findByText(en.orgLifecycle.delete.unavailable);
  const confirm = () => screen.getByRole("button", { name: en.orgLifecycle.delete.confirm });
  const input = () => within(screen.getByRole("dialog")).getByRole("textbox");
  await user.type(input(), "acme");
  expect(confirm()).toHaveProperty("disabled", true);
  await user.keyboard("{Escape}");
  await user.click(open);
  await screen.findByText(/Cleanup is unconfirmed for 3 cloud resources/);
  expect(screen.getByText(/7 days or 20 consecutive failures/)).toBeTruthy();
  expect(screen.getByText(/30 days after abandonment/)).toBeTruthy();
  await user.type(input(), "acme");
  await user.click(confirm());
  await screen.findByText(en.orgLifecycle.delete.changed);
  await screen.findByText(/Cleanup is unconfirmed for 3 cloud resources/);
  expect(input()).toHaveProperty("value", "");
  expect(confirm()).toHaveProperty("disabled", true);
  expect(calls.filter((c) => c.method === "DELETE").map(bodyOf)).toEqual([
    { count: 3, revision: "a".repeat(64) },
  ]);
});

describe("删除组织 errors", () => {
  it("a refusal shows the localized message in the dialog, not the kernel's English", async () => {
    stubApi({
      [`GET ${O}/settings`]: () => json(200, ORG_SETTINGS),
      [`GET ${O}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${O}/network-allowances`]: () => json(200, { allowances: [] }),
      [`GET ${O}/deletion-preview`]: () => json(200, { count: 2, revision: "a".repeat(64) }),
      [`DELETE ${O}`]: () =>
        json(403, { error: { code: "forbidden", message: "Insufficient organization role" } }),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
      locale: "zh",
      me: meAs("owner"),
    });
    const user = userEvent.setup();
    const zone = await screen.findByRole("region", { name: zh.orgLifecycle.danger.title });
    await user.click(within(zone).getByRole("button", { name: zh.orgLifecycle.delete.action }));
    const dialog = await screen.findByRole("dialog", { name: zh.orgLifecycle.delete.title });
    expect(await within(dialog).findByText(/尚有 2 个云资源/)).toBeTruthy();
    await user.type(within(dialog).getByRole("textbox"), "acme");
    await user.click(within(dialog).getByRole("button", { name: zh.orgLifecycle.delete.confirm }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).not.toContain("Insufficient organization role");
    expect(alert.textContent).toContain(zh.errors.forbidden);
    // the dialog stays open and nothing navigates
    expect(navigateBrowser).not.toHaveBeenCalled();
  });
});

describe("服务令牌", () => {
  const TOKEN = {
    id: "t1",
    kind: "service",
    accountId: null,
    orgId: "o1",
    role: "member",
    name: "ci",
    createdAt: "2026-10-01T00:00:00Z",
    lastUsedAt: null,
    expiresAt: null,
  };
  const api = () =>
    stubApi({
      [`GET ${O}/service-tokens`]: () => json(200, { tokens: [TOKEN] }),
      [`POST ${O}/service-tokens`]: () =>
        json(201, { token: "cap_svc_secret", record: { ...TOKEN, id: "t2", name: "deploy" } }),
      [`DELETE ${O}/service-tokens/t1`]: () => noContent(),
    });

  for (const role of ["guest", "member"] as const) {
    it(`${role}: no access, nothing loaded`, async () => {
      const calls = api();
      resetNavigation("/settings/tokens");
      await renderRouteWithCache("/settings/tokens", lastStubRoutes(), {
        locale: "zh",
        me: meAs(role),
      });
      expect(
        document.querySelector('[data-template="StatusPage"][data-kind="no-access"]'),
      ).toBeTruthy();
      expect(calls).toEqual([]);
    });
  }

  it("the settings nav lists 服务令牌 for admins only", async () => {
    api();
    resetNavigation("/settings/organization");
    stubApi({
      [`GET ${O}/settings`]: () => json(200, ORG_SETTINGS),
      [`GET ${O}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${O}/network-allowances`]: () => json(200, { allowances: [] }),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
      locale: "zh",
      me: meAs("member"),
    });
    await screen.findByRole("link", { name: zh.connections.nav.general });
    expect(screen.queryByRole("link", { name: zh.connections.nav.tokens })).toBeNull();
    cleanup();
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
      locale: "zh",
      me: meAs("admin"),
    });
    const link = await screen.findByRole("link", { name: zh.connections.nav.tokens });
    expect(link.getAttribute("href")).toBe("/settings/tokens");
  });

  it("an expired token says 已过期", async () => {
    stubApi({
      [`GET ${O}/service-tokens`]: () =>
        json(200, { tokens: [{ ...TOKEN, expiresAt: "2020-01-01T00:00:00Z" }] }),
    });
    resetNavigation("/settings/tokens");
    await renderRouteWithCache("/settings/tokens", lastStubRoutes(), {
      locale: "zh",
      me: meAs("admin"),
    });
    const table = await screen.findByRole("table", { name: zh.tokens.title });
    expect(within(table).getByText(zh.tokens.expired)).toBeTruthy();
  });

  it("repeats the service token request after password verification", async () => {
    let fresh = false;
    const calls = stubApi({
      [`GET ${O}/service-tokens`]: () => json(200, { tokens: [] }),
      [`POST ${O}/service-tokens`]: () =>
        fresh
          ? json(201, { token: "cap_svc_secret", record: TOKEN })
          : json(403, {
              error: {
                code: "auth.reauth_required",
                message: "Verify again",
                details: [{ methods: ["password"] }],
              },
            }),
      "POST /api/v1/auth/reauth": () => {
        fresh = true;
        return json(200, { ok: true });
      },
    });
    resetNavigation("/settings/tokens");
    await renderRouteWithCache("/settings/tokens", lastStubRoutes(), {
      locale: "zh",
      me: meAs("owner"),
    });
    fireEvent.click(await screen.findByRole("button", { name: zh.tokens.create }));
    const create = within(await screen.findByRole("dialog", { name: zh.tokens.createTitle }));
    fireEvent.change(create.getByRole("textbox", { name: zh.tokens.name }), {
      target: { value: "Backup" },
    });
    const submit = create.getByRole("button", { name: zh.tokens.createSubmit });
    expect(submit).toHaveProperty("disabled", false);
    fireEvent.click(submit);
    const dialog = within(await screen.findByRole("dialog", { name: zh.reauthentication.title }));
    fireEvent.change(dialog.getByLabelText(zh.reauthentication.password), {
      target: { value: "password" },
    });
    fireEvent.click(dialog.getByRole("button", { name: zh.reauthentication.verify }));
    const reveal = await screen.findByRole("textbox", { name: zh.tokens.value });
    expect(reveal).toHaveProperty("value", "cap_svc_secret");
    const posted = calls.filter((call) => call.method === "POST");
    expect(posted.map((call) => call.url)).toEqual([
      `${O}/service-tokens`,
      "/api/v1/auth/reauth",
      `${O}/service-tokens`,
    ]);
    expect(bodyOf(posted[2])).toEqual(bodyOf(posted[0]));
  });

  it("resumes an SSO verification once and reveals the service token in the dialog", async () => {
    const tokenPath = "/settings/tokens";
    const originalPath = `${tokenPath}?page=2&size=50&filter=${"s".repeat(550)}`;
    const restoredPath = `${tokenPath}?page=2&size=50`;
    let fresh = false;
    let returnTo = "";
    const calls = stubApi({
      [`GET ${O}/service-tokens`]: () => json(200, { tokens: [] }),
      [`POST ${O}/service-tokens`]: () =>
        fresh
          ? json(201, { token: "cap_svc_retried", record: TOKEN })
          : json(403, {
              error: {
                code: "auth.reauth_required",
                message: "Verify again",
                details: [{ methods: ["sample-sso"] }],
              },
            }),
      "GET /api/v1/auth/sources": () =>
        json(200, { sources: [{ plugin: "sample-sso", label: { zh: "示例", en: "Example" } }] }),
      "POST /api/v1/auth/sso/sample-sso/start": (call) => {
        returnTo = (bodyOf(call) as { returnTo: string }).returnTo;
        return json(200, { location: "https://idp.example/authorize" });
      },
    });
    const renderTokens = (path: string) =>
      renderRouteWithCache(path, lastStubRoutes(), { locale: "zh", me: meAs("owner") });
    resetNavigation(tokenPath);
    window.history.replaceState(null, "", originalPath);
    const original = await renderTokens(originalPath);
    fireEvent.click(await screen.findByRole("button", { name: zh.tokens.create }));
    const create = within(await screen.findByRole("dialog", { name: zh.tokens.createTitle }));
    fireEvent.change(create.getByRole("textbox", { name: zh.tokens.name }), {
      target: { value: "Backup" },
    });
    const submit = create.getByRole("button", { name: zh.tokens.createSubmit });
    expect(submit).toHaveProperty("disabled", false);
    await userEvent.setup().click(submit);
    await vi.waitFor(() =>
      expect(
        calls.filter((call) => call.method === "POST" && call.url === `${O}/service-tokens`),
      ).toHaveLength(1),
    );
    const dialog = within(await screen.findByRole("dialog", { name: zh.reauthentication.title }));
    fireEvent.click(await dialog.findByRole("button", { name: "继续使用 示例" }));
    await vi.waitFor(() =>
      expect(navigateBrowser).toHaveBeenCalledWith("https://idp.example/authorize"),
    );
    expect(returnTo).toMatch(/^\/settings\/tokens\?reauthAttempt=[0-9a-f-]+$/);
    original.unmount();
    fresh = true;
    const returned = `${returnTo}&reauth=ok`;
    try {
      window.history.replaceState(null, "", returned);
      const result = await renderTokens(returned);
      expect(await screen.findByRole("textbox", { name: zh.tokens.value })).toHaveProperty(
        "value",
        "cap_svc_retried",
      );
      expect(router.replace).toHaveBeenCalledWith(restoredPath);
      result.unmount();
      await renderTokens(returned);
      expect(await screen.findByRole("button", { name: zh.tokens.create })).toBeTruthy();
      const created = calls.filter(
        (call) => call.method === "POST" && call.url === `${O}/service-tokens`,
      );
      expect(created.map(bodyOf)).toEqual([
        { name: "Backup", role: "member" },
        { name: "Backup", role: "member" },
      ]);
    } finally {
      window.history.replaceState(null, "", tokenPath);
    }
  });

  for (const role of ["admin", "owner"] as const) {
    it(`${role}: lists, creates (roles up to its own, shown once) and revokes`, async () => {
      const calls = api();
      resetNavigation("/settings/tokens");
      await renderRouteWithCache("/settings/tokens", lastStubRoutes(), {
        locale: "zh",
        me: meAs(role),
      });
      const table = await screen.findByRole("table", { name: zh.tokens.title });
      expect(within(table).getByText("ci")).toBeTruthy();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: zh.tokens.create }));
      const dialog = await screen.findByRole("dialog", { name: zh.tokens.createTitle });
      const roleSelect = within(dialog).getByRole("combobox", { name: zh.tokens.role });
      expect(await optionValues(roleSelect, user)).toEqual(["guest", "member", "admin"]);
      await user.type(within(dialog).getByRole("textbox", { name: zh.tokens.name }), "deploy");
      await pickOption(roleSelect, "admin", user);
      await user.click(within(dialog).getByRole("button", { name: zh.tokens.createSubmit }));
      const field = (await within(dialog).findByRole("textbox", {
        name: zh.tokens.value,
      })) as HTMLInputElement;
      expect(field.value).toBe("cap_svc_secret");
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
        name: "deploy",
        role: "admin",
      });
      await user.click(within(dialog).getByRole("button", { name: zh.tokens.done }));
      // revoke from the row menu, after a confirmation
      await user.click(within(table).getAllByRole("button", { name: /行操作/ })[0] as HTMLElement);
      await user.click(await screen.findByRole("menuitem", { name: zh.tokens.revoke }));
      const confirm = await screen.findByRole("dialog", { name: zh.tokens.revokeTitle });
      await user.click(within(confirm).getByRole("button", { name: zh.tokens.revokeConfirm }));
      await vi.waitFor(() =>
        expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/t1"))).toBe(true),
      );
      // each change invalidates the tokens: they are read again after it
      await vi.waitFor(() =>
        expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
          `POST ${O}/service-tokens`,
          `GET ${O}/service-tokens`,
          `DELETE ${O}/service-tokens/t1`,
          `GET ${O}/service-tokens`,
        ]),
      );
    });
  }
});
