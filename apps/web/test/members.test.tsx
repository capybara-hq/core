import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { SEARCH_DEBOUNCE_MS } from "../src/components/paged-table";
import type { Me } from "../src/lib/session";
import {
  bodyOf,
  type Call,
  json,
  kernelPage,
  lastStubRoutes,
  noContent,
  stubApi,
} from "./support/api";
import { enter } from "./support/input";
import { resetNavigation } from "./support/navigation";
import { personAvatarSrc, personInitial } from "./support/person";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { pickOption } from "./support/select";
import { stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const BASE = "/api/v1/orgs/o1";
/** DataTable 行菜单按钮（设计系统文案 table.rowActions）。 */
const ROW_ACTIONS = { zh: "行操作", en: "Row actions" } as const;

/** The design CopyCode's button names (its own i18n). */
const COPY = {
  zh: { copy: "复制", copied: "已复制" },
  en: { copy: "Copy", copied: "Copied" },
} as const;

const asRole = (role: string): Me => ({
  ...ME,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});

const MEMBERS = [
  {
    account: {
      id: "a1",
      displayName: "Grant",
      email: null,
      avatarUrl: "/api/v1/accounts/a1/avatar?v=abc123",
    },
    role: "owner",
    joinedAt: "2026-10-01T00:00:00.000Z",
    anonymous: false,
  },
  {
    account: { id: "a2", displayName: "Bob", email: "bob@corp.example", avatarUrl: null },
    role: "member",
    joinedAt: "2026-10-02T00:00:00.000Z",
    anonymous: false,
  },
  {
    account: { id: "a3", displayName: "IM visitor", email: null, avatarUrl: null },
    role: "guest",
    joinedAt: "2026-10-03T00:00:00.000Z",
    anonymous: true,
  },
];

const PENDING = {
  id: "i1",
  orgId: "o1",
  role: "member",
  createdBy: "a1",
  createdAt: "2026-10-20T00:00:00.000Z",
  expiresAt: "2026-10-27T00:00:00.000Z",
  acceptedAt: null,
  revokedAt: null,
  status: "pending",
};

async function expectOnlyBudget(row: HTMLElement, locale: "en" | "zh") {
  const user = userEvent.setup();
  await user.click(within(row).getByRole("button", { name: ROW_ACTIONS[locale] }));
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    msgs[locale].modelBudgets.member,
  ]);
  await user.keyboard("{Escape}");
}

const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

// The routes' page modules load outside the 5 s per-test timeout: the first test rendering a
// route does not pay Vite's cold transform under parallel load (issue #1582).
beforeAll(() => preloadRoute("/settings/members"));

beforeEach(() => {
  resetNavigation("/settings/members");
  window.history.replaceState(null, "", "/settings/members");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("成员页（SettingsPage）", () => {
  it.each(LOCALES)(
    "匿名访客行：带「匿名访客」Badge，角色控件禁用，没有移出与转让（%s）",
    async (locale) => {
      const m = msgs[locale].members;
      stubApi({
        [`GET ${BASE}/members`]: () => json(200, kernelPage(MEMBERS)),
        [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
      });
      const { container } = await renderRouteWithCache("/settings/members", lastStubRoutes(), {
        locale,
      });
      // The settings frame with its sub-nav, like the other /settings pages (audit U8)
      expect(container.querySelector('[data-template="SettingsPage"]')).not.toBeNull();
      const current = container.querySelector('.cb-settings-nav [aria-current="page"]');
      expect(current?.textContent).toBe(msgs[locale].connections.nav.members);
      expect(current?.getAttribute("href")).toBe("/settings/members");
      expect(await screen.findByText("IM visitor")).toBeTruthy();
      const anon = rowOf("IM visitor");
      expect(within(anon).getByText(m.anonymous)).toBeTruthy();
      const anonRole = within(anon).getByRole("combobox", {
        name: m.roleOf.replace("{name}", "IM visitor"),
      });
      expect(anonRole).toHaveProperty("disabled", true);
      await expectOnlyBudget(anon, locale);
      // 普通成员：角色可改，有行菜单
      const bob = rowOf("Bob");
      expect(within(bob).queryByText(m.anonymous)).toBeNull();
      expect(
        within(bob).getByRole("combobox", { name: m.roleOf.replace("{name}", "Bob") }),
      ).toHaveProperty("disabled", false);
      expect(within(bob).getByRole("button", { name: ROW_ACTIONS[locale] })).toBeTruthy();
    },
  );

  it.each([320, 720])("keeps roles unavailable until the search settles at %ipx", async (width) => {
    stubWindowWidth(width);
    let answer!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const requested = vi.fn(() => pending);
    const calls = stubApi({
      [`GET ${BASE}/members`]: ({ url }) =>
        url.includes("q=Bob") ? requested() : json(200, kernelPage(MEMBERS)),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { me: asRole("admin") });
    const role = () =>
      screen.getByRole("combobox", { name: en.members.roleOf.replace("{name}", "Bob") });
    await screen.findByText("Bob");
    expect(role()).toHaveProperty("disabled", false);
    vi.useFakeTimers();
    try {
      fireEvent.change(screen.getByRole("searchbox", { name: en.members.search }), {
        target: { value: "Bob" },
      });
      expect(requested).not.toHaveBeenCalled();
      expect(role()).toHaveProperty("disabled", true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
      });
      expect(requested).toHaveBeenCalled();
      expect(role()).toHaveProperty("disabled", true);
      fireEvent.click(role());
      expect(screen.queryByRole("listbox")).toBeNull();
    } finally {
      vi.useRealTimers();
      answer(json(200, kernelPage(MEMBERS.filter((m) => m.account.id === "a2"))));
    }
    await vi.waitFor(() => expect(screen.queryByText("IM visitor")).toBeNull());
    expect(role()).toHaveProperty("disabled", false);
    await userEvent.setup().click(role());
    expect(await screen.findByRole("listbox")).toBeTruthy();
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("groups the email with its name action only when the separate email column is absent", async () => {
    const win = stubWindowWidth(390);
    stubApi({
      [`GET ${BASE}/members`]: () => json(200, kernelPage(MEMBERS)),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { me: asRole("admin") });
    const email = "bob@corp.example";
    const button = await screen.findByRole("button", { name: "Bob" });
    const address = screen.getByText(email);
    expect(button.contains(address)).toBe(true);
    expect(button.getAttribute("aria-describedby")).toBe(address.id);
    const user = userEvent.setup();
    await user.click(address);
    const dialog = await screen.findByRole("dialog", { name: "Bob" });
    expect(within(dialog).getByText(email)).toBeTruthy();
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement === button).toBe(true));
    win.setWidth(600);
    const cell = await screen.findByText(email);
    expect(cell.closest("td")).toBeTruthy();
    expect(cell.closest("button")).toBeNull();
  });

  it("each member row leads with the avatar image, or the initial without one", async () => {
    stubApi({
      [`GET ${BASE}/members`]: () => json(200, kernelPage(MEMBERS)),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { me: asRole("admin") });
    await screen.findByText("Bob");
    expect(personAvatarSrc(rowOf("Grant"))).toBe("/api/v1/accounts/a1/avatar?v=abc123");
    expect(personAvatarSrc(rowOf("Bob"))).toBeNull();
    expect(personInitial(rowOf("Bob"))).toBe("B");
  });

  it("管理员把成员改为访客：PATCH members/:id，行内角色随之更新（members invalidated: read again）", async () => {
    const m = en.members;
    let members = MEMBERS;
    const calls = stubApi({
      [`GET ${BASE}/members`]: () => json(200, kernelPage(members)),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
      [`PATCH ${BASE}/members/a2`]: (c) => {
        members = MEMBERS.map((x) => (x.account.id === "a2" ? { ...x, role: "guest" } : x));
        return json(200, { accountId: "a2", ...(bodyOf(c) as object) });
      },
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { me: asRole("admin") });
    await screen.findByText("Bob");
    const select = within(rowOf("Bob")).getByRole("combobox", {
      name: m.roleOf.replace("{name}", "Bob"),
    }) as HTMLButtonElement;
    await pickOption(select, "guest");
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ role: "guest" }),
    );
    expect(
      await screen.findByText(
        m.roleChanged.replace("{name}", "Bob").replace("{role}", m.roles.guest),
      ),
    ).toBeTruthy();
    expect(select.value).toBe("guest");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `PATCH ${BASE}/members/a2`,
      `GET ${BASE}/members?page=1&size=20`,
    ]);
  });

  it("管理员：所有者行的角色控件禁用、没有移出；自己这一行也不能改；没有「转让所有权」", async () => {
    const m = en.members;
    const admin: Me = {
      ...asRole("admin"),
      account: { ...ME.account, id: "a2", displayName: "Bob" },
    };
    stubApi({
      [`GET ${BASE}/members`]: () =>
        json(
          200,
          kernelPage(MEMBERS.map((x) => (x.account.id === "a2" ? { ...x, role: "admin" } : x))),
        ),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { me: admin });
    await screen.findByText("IM visitor");
    const owner = rowOf("Grant");
    expect(
      within(owner).getByRole("combobox", { name: m.roleOf.replace("{name}", "Grant") }),
    ).toHaveProperty("disabled", true);
    await expectOnlyBudget(owner, "en");
    // The current account can manage its budget but cannot change its own role.
    const self = rowOf("Bob");
    // "(you)" is the secondary text, never part of the name the avatar initial reads
    expect(self.querySelector('[data-part="person-name-secondary"]')?.textContent).toBe(
      `(${m.you})`,
    );
    expect(personInitial(self)).toBe("B");
    expect(
      within(self).getByRole("combobox", { name: m.roleOf.replace("{name}", "Bob") }),
    ).toHaveProperty("disabled", true);
    await expectOnlyBudget(self, "en");
    expect(screen.queryByRole("menuitem", { name: m.menu.transfer })).toBeNull();
  });

  it.each(LOCALES)("移出成员要二次确认：确认后 DELETE，行消失（%s）", async (locale) => {
    const m = msgs[locale].members;
    let members = MEMBERS;
    const calls = stubApi({
      [`GET ${BASE}/members`]: () => json(200, kernelPage(members)),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
      [`DELETE ${BASE}/members/a2`]: () => {
        members = MEMBERS.filter((x) => x.account.id !== "a2");
        return noContent();
      },
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { locale });
    await screen.findByText("Bob");
    const user = userEvent.setup();
    await user.click(within(rowOf("Bob")).getByRole("button", { name: ROW_ACTIONS[locale] }));
    await user.click(await screen.findByRole("menuitem", { name: m.menu.remove }));
    const dialog = await screen.findByRole("dialog", {
      name: m.confirm.removeTitle.replace("{name}", "Bob"),
    });
    // 确认之前不发 DELETE
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: m.confirm.remove }));
    await vi.waitFor(() => expect(screen.queryByText("Bob")).toBeNull());
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("所有者转让所有权：确认后 POST transfer，再重读成员", async () => {
    const m = en.members;
    let members = MEMBERS;
    const calls = stubApi({
      [`GET ${BASE}/members`]: () => json(200, kernelPage(members)),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
      [`POST ${BASE}/transfer`]: () => {
        members = MEMBERS.map((x) =>
          x.account.id === "a2"
            ? { ...x, role: "owner" }
            : x.account.id === "a1"
              ? { ...x, role: "admin" }
              : x,
        );
        return noContent();
      },
    });
    const { container } = await renderRouteWithCache("/settings/members", lastStubRoutes());
    await screen.findByText("Bob");
    const user = userEvent.setup();
    await user.click(within(rowOf("Bob")).getByRole("button", { name: ROW_ACTIONS.en }));
    await user.click(await screen.findByRole("menuitem", { name: m.menu.transfer }));
    const dialog = await screen.findByRole("dialog", {
      name: m.confirm.transferTitle.replace("{name}", "Bob"),
    });
    await user.click(within(dialog).getByRole("button", { name: m.confirm.transfer }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ toAccountId: "a2" }),
    );
    await vi.waitFor(() =>
      expect(
        (
          within(rowOf("Bob")).getByRole("combobox", {
            name: m.roleOf.replace("{name}", "Bob"),
          }) as HTMLButtonElement
        ).value,
      ).toBe("owner"),
    );
    expect(container).toBeTruthy();
  });

  it("after a transfer, owner-only actions are gone at once, before the refreshed session arrives", async () => {
    const m = en.members;
    let members = MEMBERS;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const page = {
      [`GET ${BASE}/members`]: () => json(200, kernelPage(members)),
      [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
    };
    const calls = stubApi({
      ...page,
      [`POST ${BASE}/transfer`]: () => {
        members = MEMBERS.map((x) =>
          x.account.id === "a2"
            ? { ...x, role: "owner" }
            : x.account.id === "a1"
              ? { ...x, role: "admin" }
              : x,
        );
        return noContent();
      },
      // the session read again (my role changed) answers late
      "GET /api/v1/me": async () => {
        await held;
        return json(200, asRole("admin"));
      },
    });
    await renderRouteWithCache("/settings/members", page);
    const user = userEvent.setup();
    await user.click(within(rowOf("Bob")).getByRole("button", { name: ROW_ACTIONS.en }));
    await user.click(await screen.findByRole("menuitem", { name: m.menu.transfer }));
    const dialog = await screen.findByRole("dialog", {
      name: m.confirm.transferTitle.replace("{name}", "Bob"),
    });
    await user.click(within(dialog).getByRole("button", { name: m.confirm.transfer }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const bob = within(rowOf("Bob")).getByRole("combobox", {
      name: m.roleOf.replace("{name}", "Bob"),
    }) as HTMLButtonElement;
    expect(bob.value).toBe("owner");
    // an admin may not change an owner's role, nor grant owner
    expect(bob.disabled).toBe(true);
    const mine = within(rowOf("Grant")).getByRole("combobox", {
      name: m.roleOf.replace("{name}", "Grant"),
    }) as HTMLButtonElement;
    expect(mine.value).toBe("admin");
    // An admin can manage the new owner’s budget but cannot transfer or remove the owner.
    await expectOnlyBudget(rowOf("Bob"), "en");
    // the transfer invalidated the members and the session
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(
      expect.arrayContaining([`GET ${BASE}/members?page=1&size=20`, "GET /api/v1/me"]),
    );
    release();
  });

  it("普通成员：只读角色，没有邀请按钮、行菜单，也不请求邀请列表", async () => {
    const m = en.members;
    const calls = stubApi({
      [`GET ${BASE}/members`]: () => json(200, kernelPage(MEMBERS)),
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { me: asRole("member") });
    await screen.findByText("Bob");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(within(rowOf("Bob")).getByText(m.roles.member)).toBeTruthy();
    expect(screen.queryByRole("button", { name: m.invite })).toBeNull();
    expect(screen.queryByRole("button", { name: ROW_ACTIONS.en })).toBeNull();
    expect(calls.some((c) => c.url.endsWith("/invitations"))).toBe(false);
  });

  it.each(LOCALES)(
    "邀请：选角色与有效期 → 生成后显示可复制的链接 → 列表里出现待接受的邀请，可撤销（%s）",
    async (locale) => {
      const m = msgs[locale].members;
      let invitations: unknown[] = [];
      const calls = stubApi({
        [`GET ${BASE}/members`]: () => json(200, kernelPage(MEMBERS)),
        [`GET ${BASE}/invitations`]: () => json(200, kernelPage(invitations)),
        [`POST ${BASE}/invitations`]: (c) => {
          const body = bodyOf(c) as { role: string };
          invitations = [{ ...PENDING, role: body.role }];
          return json(201, { invitation: { ...PENDING, role: body.role }, token: "cap_inv_tok" });
        },
        [`DELETE ${BASE}/invitations/i1`]: () => {
          invitations = [
            { ...PENDING, role: "guest", status: "revoked", revokedAt: PENDING.createdAt },
          ];
          return noContent();
        },
      });
      await renderRouteWithCache("/settings/members", lastStubRoutes(), { locale });
      expect(await screen.findByText(m.invitations.empty)).toBeTruthy();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: m.invite }));
      const dialog = await screen.findByRole("dialog", { name: m.inviteDialog.title });
      await pickOption(
        within(dialog).getByRole("combobox", { name: m.inviteDialog.role }),
        "guest",
        user,
      );
      await pickOption(
        within(dialog).getByRole("combobox", { name: m.inviteDialog.expires }),
        "24",
        user,
      );
      await user.click(within(dialog).getByRole("button", { name: m.inviteDialog.create }));
      // the link is a CopyField: its label names the code line holding the link
      const field = await within(dialog).findByRole("group", { name: m.inviteDialog.link });
      const link = field.querySelector("code")?.textContent;
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
        role: "guest",
        expiresInHours: 24,
      });
      // no language in the link: the invitee's own language applies
      expect(link).toBe(`${window.location.origin}/invite/cap_inv_tok`);
      expect(within(dialog).queryByRole("textbox")).toBeNull();
      await user.click(within(field).getByRole("button", { name: COPY[locale].copy }));
      // userEvent.setup() brings its own clipboard stand-in
      expect(await navigator.clipboard.readText()).toBe(link);
      expect(await within(field).findByRole("button", { name: COPY[locale].copied })).toBeTruthy();
      await user.click(within(dialog).getByRole("button", { name: m.inviteDialog.done }));
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const row = (await screen.findByText(new RegExp(`${m.invitations.status.pending}$`))).closest(
        "tr",
      ) as HTMLElement;
      expect(within(row).getByText(m.roles.guest)).toBeTruthy();
      expect(row.querySelectorAll('td[data-fit="true"]')).toHaveLength(4);
      await user.click(within(row).getByRole("button", { name: ROW_ACTIONS[locale] }));
      await user.click(await screen.findByRole("menuitem", { name: m.invitations.revoke }));
      const revoked = (
        await screen.findByText(new RegExp(`${m.invitations.status.revoked}$`))
      ).closest("tr");
      expect(revoked).toBeTruthy();
      expect(revoked?.getAttribute("data-state") ?? "").not.toContain("disabled");
      expect(revoked?.querySelector("button")).toBeNull();
      expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    },
  );
});

it("loads a private budget only on opening its editor and clears the individual override", async () => {
  const path = `${BASE}/members/a2/model-budget`;
  const totals = {
    tokens: "212",
    amounts: { USD: "1.15" },
    unpricedTokens: "1",
    historicalUnknownTokens: "2",
  };
  const response = {
    budget: { tokens: 0 },
    effective: { tokens: 0 },
    modelBudgetUsage: {
      periodStart: "2026-12-01T00:00:00Z",
      resetAt: "2027-01-01T00:00:00Z",
      coverageStart: "2026-12-01T00:00:00Z",
      priceCurrency: "USD",
      member: totals,
      org: { ...totals, tokens: "999" },
    },
  };
  const calls = stubApi({
    [`GET ${BASE}/members`]: () => json(200, kernelPage(MEMBERS)),
    [`GET ${BASE}/invitations`]: () => json(200, kernelPage([])),
    [`GET ${path}`]: () => json(200, response),
    [`PATCH ${path}`]: () => json(200, { budget: null, effective: {} }),
  });
  await renderRouteWithCache("/settings/members", lastStubRoutes());
  await screen.findByText("Bob");
  expect(calls.some((c) => c.url === path)).toBe(false);
  const user = userEvent.setup();
  await user.click(within(rowOf("Bob")).getByRole("button", { name: ROW_ACTIONS.en }));
  await user.click(screen.getByRole("menuitem", { name: en.modelBudgets.member }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByText("Tokens used · 212")).toBeTruthy();
  expect(dialog.queryByText("Tokens used · 999")).toBeNull();
  await user.clear(dialog.getByRole("textbox", { name: "Member budget · Token limit" }));
  await user.click(dialog.getByRole("button", { name: en.modelBudgets.save }));
  expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ budget: null });
});

describe("members page: server paging (table pagination spec §2.3, §2.5)", () => {
  const MANY = Array.from({ length: 45 }, (_, i) => ({
    account: { id: `m${i + 1}`, displayName: `Member ${i + 1}`, email: null, avatarUrl: null },
    role: i === 0 ? "owner" : "member",
    joinedAt: "2026-10-01T00:00:00.000Z",
    anonymous: false,
  }));
  const INVITES = Array.from({ length: 25 }, (_, i) => ({ ...PENDING, id: `i${i + 1}` }));

  /** A kernel route paged by number: the address's page and size, `q` matching the name. */
  const paged =
    <T extends object>(all: T[]) =>
    (c: Call) => {
      const u = new URL(c.url, "http://kernel");
      const page = Number(u.searchParams.get("page") ?? 1);
      const size = Number(u.searchParams.get("size") ?? 20);
      const q = u.searchParams.get("q") ?? "";
      const name = (r: T) =>
        "account" in r ? (r.account as { displayName: string }).displayName : "";
      const rows = all.filter((r) => q === "" || name(r).includes(q));
      return json(200, {
        items: rows.slice((page - 1) * size, page * size),
        page,
        size,
        total: rows.length,
        totalCapped: false,
      });
    };
  const routes = () => ({
    [`GET ${BASE}/members`]: paged(MANY),
    [`GET ${BASE}/invitations`]: paged(INVITES),
  });
  const reads = (calls: Call[], path: string) =>
    calls.filter((c) => c.url.startsWith(`${BASE}/${path}`)).map((c) => c.url.split("?")[1]);
  /** Loads `/settings/members` with `search` in the address, as a document load. */
  async function load(search: string) {
    window.history.replaceState(null, "", `/settings/members${search}`);
    const browser = stubApi(routes());
    const view = await renderRouteWithCache(`/settings/members${search}`, lastStubRoutes(), {
      locale: "en",
    });
    return { browser, ...view };
  }
  afterEach(() => window.history.replaceState(null, "", "/settings/members"));

  it("the address's page and size are read on the server; the first paint makes no browser read", async () => {
    const { browser, calls } = await load("?size=50&invitesPage=2");
    // every member on page 1 at 50 rows
    expect(await screen.findByText("Member 45")).toBeTruthy();
    expect(screen.getByText("Member 21")).toBeTruthy();
    expect(reads(calls, "members")).toEqual(["page=1&size=50"]);
    expect(reads(calls, "invitations")).toEqual(["page=2&size=20"]);
    const invites = screen.getByRole("table", { name: en.members.invitations.title });
    // the header and the five invitations of page 2
    expect(within(invites).getAllByRole("row")).toHaveLength(6);
    await vi.waitFor(() => expect(browser).toEqual([]));
  });

  it("each table pages from its own place in the address: the members' pager leaves the invitations alone", async () => {
    const { browser } = await load("?page=3&invitesPage=2");
    expect(await screen.findByText("Member 41")).toBeTruthy();
    expect(screen.queryByText("Member 40")).toBeNull();
    const pagers = screen.getAllByRole("navigation", { name: "Pagination" });
    expect(pagers.map((n) => n.textContent)).toEqual([
      expect.stringContaining("page 3 / 3"),
      expect.stringContaining("page 2 / 2"),
    ]);
    const user = userEvent.setup();
    await user.click(within(pagers[0] as HTMLElement).getByRole("button", { name: "Previous" }));
    expect(await screen.findByText("Member 21")).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get("page")).toBe("2");
    expect(new URLSearchParams(window.location.search).get("invitesPage")).toBe("2");
    expect(reads(browser, "members")).toContain("page=2&size=20");
    expect(reads(browser, "invitations")).not.toContain("page=1&size=20");

    const before = reads(browser, "members").length;
    const invitesPager = screen.getAllByRole("navigation", {
      name: "Pagination",
    })[1] as HTMLElement;
    await user.click(within(invitesPager).getByRole("button", { name: "Previous" }));
    await vi.waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("invitesPage")).toBeNull(),
    );
    expect(reads(browser, "invitations")).toContain("page=1&size=20");
    expect(new URLSearchParams(window.location.search).get("page")).toBe("2");
    expect(reads(browser, "members")).toHaveLength(before);
  });

  it("enables settled roles for a shared search URL containing surrounding spaces", async () => {
    await load("?q=%20Member%2041%20");
    const role = within(rowOf("Member 41")).getByRole("combobox");
    expect(role).toHaveProperty("disabled", false);
  });

  it("the head's search reads page 1 of the matches on the server and leaves the page", async () => {
    const { browser } = await load("?page=2");
    expect(await screen.findByText("Member 21")).toBeTruthy();
    // The search waits for typing to stop: fake timers run that wait, so load cannot outlast it
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await enter(
        userEvent.setup({ advanceTimers: vi.advanceTimersByTime }),
        screen.getByRole("searchbox", { name: en.members.search }),
        "Member 4",
      );
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
      // Member 41 is on page 3 unfiltered: it shows only once the search was read
      expect(await screen.findByText("Member 41")).toBeTruthy();
      await vi.waitFor(() => expect(screen.queryByText("Member 21")).toBeNull());
      expect(reads(browser, "members").at(-1)).toBe("page=1&size=20&q=Member+4");
      const address = new URLSearchParams(window.location.search);
      expect(address.get("q")).toBe("Member 4");
      expect(address.get("page")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
