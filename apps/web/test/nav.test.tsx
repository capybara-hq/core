import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ADMIN_PAGES, adminExtensionItems } from "../src/components/admin-nav";
import {
  ACCOUNT_HREFS,
  ORG_SETTINGS_HREFS,
  useAccountNav,
  useOrgSettingsNav,
} from "../src/components/settings-nav";
import {
  activeAdminOf,
  activeNavOf,
  type NavLevel,
  statusPrompt,
  useAdminGroups,
  useDrawerNav,
  useNav,
} from "../src/components/shell/nav";
import { SessionContext } from "../src/components/shell/session";
import { readinessQuery } from "../src/lib/query/shell";
import { json, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { ME, testQueryClient } from "./support/render";
import { NOT_READY, READY, renderFrame as renderShell, shellOf } from "./support/shell";
import { stubMobileTouch, stubPointer } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

beforeEach(() => {
  resetNavigation("/");
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Opens the sidebar's 更多 flyout (a menu to the right of the sidebar). */
async function openMore() {
  const nav = screen.getByRole("navigation", { name: "主导航" });
  await userEvent.setup().click(within(nav).getByRole("button", { name: "更多" }));
  return screen.findByRole("menu", { name: "更多" });
}

function Probe({ level, superAdmin }: { level: NavLevel; superAdmin: boolean }) {
  const { primary, more, adminHref } = useNav(0, level, false, superAdmin);
  return (
    <pre data-testid="ids">
      {JSON.stringify({
        primary: primary.map((n) => n.id),
        more: more.map((n) => n.id),
        adminHref: adminHref ?? null,
      })}
    </pre>
  );
}

function ids(level: NavLevel, superAdmin: boolean) {
  render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <Probe level={level} superAdmin={superAdmin} />
    </NextIntlClientProvider>,
  );
  return JSON.parse(screen.getByTestId("ids").textContent ?? "{}") as {
    primary: string[];
    more: string[];
    adminHref: string | null;
  };
}

describe("nav by level (role hiding is cosmetic; the kernel decides)", () => {
  // The inbox is the brand row's button (acceptance round 2, B2). No home item: New conversation is the home.
  // Customize follows Automations (workspace nav spec §1, 2026-12-05); a guest's leads to connectors.
  const primaryGuest = ["agents", "personalize"];
  // Automations for members up (guests can't create tasks; automations spec §10)
  const primary = ["agents", "automations", "personalize"];
  // More holds Files, Devices and (admins) Evals & runs; Channels and Plugins are Customize pages and
  // the org settings are the gear after the org switcher (workspace nav spec §1, §2)
  const member = ["files", "devices"];
  const admin = ["files", "devices", "evals"];
  const cases: [NavLevel, boolean, string[], string[]][] = [
    ["guest", false, primaryGuest, ["devices"]],
    ["member", false, primary, member],
    ["admin", false, primary, admin],
    ["guest", true, primaryGuest, ["devices"]],
    // a super admin who is only a member here: the kernel gates Plugins on the org role
    ["member", true, primary, member],
    ["admin", true, primary, admin],
  ];
  for (const [level, superAdmin, top, more] of cases) {
    it(`${level}${superAdmin ? " + super admin" : ""}`, () => {
      expect(ids(level, superAdmin)).toEqual({
        primary: top,
        more,
        adminHref: superAdmin ? "/admin" : null,
      });
    });
  }

  it("no item is the home page; 技能 and 连接器 are never in the 更多 flyout", () => {
    for (const level of ["guest", "member", "admin"] as const) {
      const { primary: top, more } = ids(level, true);
      cleanup();
      expect(top).not.toContain("overview");
      expect(more).not.toContain("overview");
      expect(more).not.toContain("personalize");
    }
  });

  it("the nav reads 智能体 自动化 个性化 after 新会话; members see 文件 设备 under 更多; org admins also 评测与运行", () => {
    function Labels({ level }: { level: NavLevel }) {
      const { primary, more } = useNav(0, level, false, false);
      return (
        <pre data-testid={level}>
          {JSON.stringify({
            primary: primary.map((n) => [n.label, n.icon, n.href]),
            more: more.map((n) => [n.label, n.icon, n.href]),
          })}
        </pre>
      );
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Labels level="member" />
        <Labels level="admin" />
      </NextIntlClientProvider>,
    );
    const read = (id: string) => JSON.parse(screen.getByTestId(id).textContent ?? "{}");
    expect(read("member")).toEqual({
      primary: [
        ["智能体", "agent", "/agents"],
        ["自动化", "clock", "/automations"],
        ["个性化", "sliders", "/plugins"],
      ],
      more: [
        ["文件", "file", "/files"],
        ["设备", "cpu", "/devices"],
      ],
    });
    // Customize opens the first entry of its menu the role sees: Marketplace for admins
    expect(read("admin").primary).toEqual([
      ["智能体", "agent", "/agents"],
      ["自动化", "clock", "/automations"],
      ["个性化", "sliders", "/marketplace"],
    ]);
    expect(read("admin").more).toEqual([
      ["文件", "file", "/files"],
      ["设备", "cpu", "/devices"],
      ["评测与运行", "evals", "/evals"],
    ]);
  });

  it("⌘K go-to lists 全部会话 after 收件箱 for every role and opens /conversations", () => {
    const picked: (() => void)[] = [];
    function Goto({ level }: { level: NavLevel }) {
      const { commands } = useNav(0, level, false, false);
      const items = commands.find((g) => g.label === zh.nav.goto)?.items ?? [];
      const all = items.find((i) => i.id === "goto-conversations");
      if (all) picked.push(all.onSelect);
      return <pre data-testid={level}>{JSON.stringify(items.map((i) => [i.id, i.label]))}</pre>;
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Goto level="guest" />
        <Goto level="member" />
      </NextIntlClientProvider>,
    );
    for (const level of ["guest", "member"]) {
      const ids: [string, string][] = JSON.parse(screen.getByTestId(level).textContent ?? "[]");
      const at = ids.findIndex(([id]) => id === "goto-inbox");
      expect(ids[at + 1]).toEqual(["goto-conversations", "全部会话"]);
    }
    picked[0]?.();
    expect(router.push).toHaveBeenCalledWith("/conversations");
  });

  it("⌘K actions follow the role: 新建 Agent from member, 添加连接器 for org admins only", () => {
    function Actions({ level }: { level: NavLevel }) {
      const { commands } = useNav(0, level, false, false);
      const actions = commands.find((g) => g.label === zh.nav.actions)?.items ?? [];
      return <pre data-testid={level}>{JSON.stringify(actions.map((i) => i.id))}</pre>;
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Actions level="guest" />
        <Actions level="member" />
        <Actions level="admin" />
      </NextIntlClientProvider>,
    );
    const read = (id: string) => JSON.parse(screen.getByTestId(id).textContent ?? "[]");
    expect(read("guest")).toEqual([]);
    expect(read("member")).toEqual(["new-agent"]);
    expect(read("admin")).toEqual(["new-agent", "new-app"]);
  });

  it("the admin context groups its pages: 运营 / 账号与组织 / 功能 / 设置 (no 扩展, 平台目录 or 市场)", () => {
    function Admin() {
      const groups = useAdminGroups();
      return (
        <pre data-testid="admin">
          {JSON.stringify(groups.map((g) => [g.label, g.items.map((i) => [i.label, i.href])]))}
        </pre>
      );
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Admin />
      </NextIntlClientProvider>,
    );
    expect(JSON.parse(screen.getByTestId("admin").textContent ?? "[]")).toEqual([
      [
        "运营",
        [
          ["概览", "/admin"],
          ["收件箱", "/admin/inbox"],
          ["审计日志", "/admin/audit"],
        ],
      ],
      [
        "账号与组织",
        [
          ["账号", "/admin/accounts"],
          ["组织", "/admin/orgs"],
        ],
      ],
      [
        "功能",
        [
          ["市场", "/admin/marketplace"],
          ["插件", "/admin/plugins"],
          ["扩展", "/admin/plugins/extensions"],
          ["智能体", "/admin/agents"],
          ["技能", "/admin/skills"],
          ["连接器", "/admin/connectors"],
          ["能力", "/admin/capabilities"],
        ],
      ],
      [
        "设置",
        [
          ["主题", "/admin/themes"],
          ["推送", "/admin/push"],
          ["存储", "/admin/storage"],
          ["用量", "/admin/usage"],
          ["扩展用量", "/admin/capacity"],
          ["部署设置", "/admin/settings"],
        ],
      ],
    ]);
    expect([zh.admin.nav.groups, en.admin.nav.groups]).toEqual([
      { operations: "运营", access: "账号与组织", functions: "功能", settings: "设置" },
      {
        operations: "Operations",
        access: "Access",
        functions: "Functions",
        settings: "Settings",
      },
    ]);
  });

  it("the extensions' platform pages follow 功能's core entries, with the plugin on a shared title", () => {
    const pages = adminExtensionItems(
      [
        { plugin: "acme", id: "board", title: { zh: "看板", en: "Board" } },
        { plugin: "beta", id: "board", title: { zh: "看板", en: "Board" } },
      ] as unknown as Parameters<typeof adminExtensionItems>[0],
      "zh",
    );
    function Admin() {
      const groups = useAdminGroups({}, pages);
      return (
        <pre data-testid="admin">
          {JSON.stringify(groups.map((g) => [g.id, g.items.map((i) => i.label)]))}
        </pre>
      );
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Admin />
      </NextIntlClientProvider>,
    );
    const groups = JSON.parse(screen.getByTestId("admin").textContent ?? "[]") as [
      string,
      string[],
    ][];
    expect(groups.find(([id]) => id === "functions")?.[1]).toEqual([
      "市场",
      "插件",
      "扩展",
      "智能体",
      "技能",
      "连接器",
      "能力",
      "看板 · acme",
      "看板 · beta",
    ]);
    expect(groups.map(([id]) => id)).toEqual(["operations", "access", "functions", "settings"]);
  });

  it("the instance links stay current on template tabs and detail pages", () => {
    const items = ADMIN_PAGES.map((p) => ({ ...p }));
    expect(activeAdminOf("/admin/agents", items)).toBe("agents");
    expect(activeAdminOf("/admin/agents/templates/a1", items)).toBe("agents");
    expect(activeAdminOf("/admin/connectors/templates", items)).toBe("connectors");
    expect(activeAdminOf("/admin/connectors/c1", items)).toBe("connectors");
    expect(activeAdminOf("/admin/plugins/extensions/x", items)).toBe("extensions");
    expect(activeAdminOf("/admin/plugins/package-id", items)).toBe("plugins");
    expect(activeAdminOf("/admin/marketplace/sources", items)).toBe("marketplace");
    expect(activeAdminOf("/admin/capabilities/models/example", items)).toBe("capabilities");
    expect(activeAdminOf("/admin/capabilities/web-tools", items)).toBe("capabilities");
    expect(activeAdminOf("/admin", items)).toBe("overview");
  });
});

describe("the compact drawer's navigation (useDrawerNav, mobile touch plan Task 28)", () => {
  const EXT = [
    {
      id: "acme/board",
      label: "看板",
      href: "/p/acme/board",
      compact: "kept" as const,
      section: "more" as const,
      icon: "extension" as const,
    },
    {
      id: "acme/wide",
      label: "宽表",
      href: "/p/acme/wide",
      compact: "hidden" as const,
      section: "more" as const,
      icon: "extension" as const,
    },
  ];
  function drawer(
    level: NavLevel,
    pending = { count: 0, more: false },
    superAdmin = false,
    locale: "zh" | "en" = "zh",
  ) {
    function DrawerProbe() {
      return (
        <pre data-testid="drawer">
          {JSON.stringify(useDrawerNav(level, pending, EXT, superAdmin))}
        </pre>
      );
    }
    render(
      <NextIntlClientProvider locale={locale} messages={locale === "zh" ? zh : en}>
        <DrawerProbe />
      </NextIntlClientProvider>,
    );
    const out = JSON.parse(screen.getByTestId("drawer").textContent ?? "{}");
    cleanup();
    return out as ReturnType<typeof useDrawerNav>;
  }

  it("a member: 收件箱 with the count, 智能体, 自动化; 个性化 on the first level; more holds an org page, 文件 设备", () => {
    const d = drawer("member", { count: 3, more: false });
    expect(d.sections.map((s) => [s.id, s.label, s.href])).toEqual([
      ["inbox", "收件箱", "/inbox"],
      ["agents", "智能体", "/agents"],
      ["automations", "自动化", "/automations"],
    ]);
    expect(d.sections[0]?.badge).toEqual({ count: 3 });
    expect(d.menuBadge).toEqual({ count: 3 });
    // Customize is a first-level row; the more level: More's plugin pages, then Files and Devices
    expect(d.primaryExtensions?.map((m) => [m.id, m.label, m.href])).toEqual([
      ["personalize", "个性化", "/plugins"],
    ]);
    expect(d.more.map((m) => m.href)).toEqual(["/p/acme/board", "/files", "/devices"]);
    expect(d.moreLabel).toBe("文件、设备…");
    expect(d.allConversations).toEqual({ label: "全部会话", href: "/conversations" });
    expect(d.newConversation).toEqual({ label: "新会话", href: "/" });
  });

  it("the management items never enter it, whatever the role", () => {
    const d = drawer("admin");
    const hrefs = [...d.sections, ...d.more].map((i) => i.href);
    for (const managed of ["/evals", "/settings"])
      expect(hrefs.some((h) => h.startsWith(managed))).toBe(false);
    expect(hrefs).not.toContain("/admin");
  });

  it("a guest: no 自动化 and no 技能; nothing pending, no badge", () => {
    const d = drawer("guest");
    expect(d.sections.map((s) => s.id)).toEqual(["inbox", "agents"]);
    expect(d.primaryExtensions?.map((m) => m.href)).toEqual(["/connectors"]);
    expect(d.more.map((m) => m.href)).toEqual(["/p/acme/board", "/devices"]);
    expect(d.sections[0]?.badge).toBeUndefined();
    expect(d.menuBadge).toBeUndefined();
  });

  it("a truncated inbox reads as more", () => {
    expect(drawer("member", { count: 100, more: true }).menuBadge).toEqual({
      count: 100,
      more: true,
    });
  });

  it("includes adminHint for super admins in zh and en, and omits it without super-admin access", () => {
    expect(drawer("member", undefined, true, "zh").adminHint).toBe("管理后台请在电脑上打开");
    expect(drawer("member", undefined, true, "en").adminHint).toBe(
      "Open the admin console on a computer",
    );
    expect(drawer("admin", undefined, false, "zh").adminHint).toBeUndefined();
    expect(drawer("member", undefined, false, "zh").adminHint).toBeUndefined();
    expect(drawer("guest", undefined, false, "zh").adminHint).toBeUndefined();
  });
});

describe("admin context counts", () => {
  it("收件箱 and 插件 carry their counts; a zero or unknown count shows none", () => {
    function Admin() {
      const items = useAdminGroups({ inbox: 3, plugins: 0 }).flatMap((g) => g.items);
      return (
        <pre data-testid="admin">
          {JSON.stringify(items.filter((i) => i.count !== undefined).map((i) => [i.id, i.count]))}
        </pre>
      );
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Admin />
      </NextIntlClientProvider>,
    );
    expect(JSON.parse(screen.getByTestId("admin").textContent ?? "[]")).toEqual([["inbox", 3]]);
  });
});

describe("org settings nav", () => {
  it("has neither 扩展 nor 已安装的插件 (they moved to the workspace 插件 and 扩展 pages)", () => {
    function Groups() {
      const groups = useOrgSettingsNav();
      return <pre data-testid="groups">{JSON.stringify(groups.flatMap((g) => g.items))}</pre>;
    }
    render(
      <QueryClientProvider client={testQueryClient()}>
        <SessionContext.Provider value={{ me: ME } as never}>
          <NextIntlClientProvider locale="zh" messages={zh}>
            <Groups />
          </NextIntlClientProvider>
        </SessionContext.Provider>
      </QueryClientProvider>,
    );
    const items = JSON.parse(screen.getByTestId("groups").textContent ?? "[]") as {
      id: string;
      href: string;
    }[];
    expect(items.map((i) => i.id)).toEqual([
      "organization",
      "appearance",
      "navigation",
      "members",
      "tokens",
      "shares",
      "audit",
      "sandbox",
      "security",
      "automations",
    ]);
    expect(items.some((i) => i.href === "/settings/extensions")).toBe(false);
    expect(items.some((i) => i.href === "/settings/plugins")).toBe(false);
    // every sub-nav page is in the path level's first level (levels.ts)
    expect(items.map((i) => i.href)).toEqual([...ORG_SETTINGS_HREFS]);
  });

  it("while the org is not ready, automations stay listed but disabled with the reason (#1226)", () => {
    function Groups() {
      const groups = useOrgSettingsNav();
      return <pre data-testid="groups">{JSON.stringify(groups.flatMap((g) => g.items))}</pre>;
    }
    const disabledOf = (readiness: typeof READY) => {
      const client = testQueryClient();
      client.setQueryData(readinessQuery("o1").queryKey, readiness);
      render(
        <QueryClientProvider client={client}>
          <SessionContext.Provider value={{ me: ME } as never}>
            <NextIntlClientProvider locale="zh" messages={zh}>
              <Groups />
            </NextIntlClientProvider>
          </SessionContext.Provider>
        </QueryClientProvider>,
      );
      const items = JSON.parse(screen.getByTestId("groups").textContent ?? "[]") as {
        id: string;
        disabled?: string;
      }[];
      cleanup();
      return items.filter((i) => i.disabled !== undefined);
    };
    expect(disabledOf(NOT_READY)).toEqual([
      expect.objectContaining({
        id: "automations",
        disabled: zh.connections.nav.automationsNeedAgent,
      }),
    ]);
    expect(disabledOf(READY)).toEqual([]);
  });

  it("the personal settings' nav is ACCOUNT_HREFS, the path level's first level", () => {
    function Groups() {
      const groups = useAccountNav();
      return <pre data-testid="groups">{JSON.stringify(groups.flatMap((g) => g.items))}</pre>;
    }
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Groups />
      </NextIntlClientProvider>,
    );
    const items = JSON.parse(screen.getByTestId("groups").textContent ?? "[]") as {
      href: string;
    }[];
    expect(items.map((i) => i.href)).toEqual([...ACCOUNT_HREFS]);
  });
});

describe("activeNavOf", () => {
  it.each([
    ["/onboarding/members", "new"],
    ["/settings/members", "settings"],
    ["/settings/organization", "settings"],
    ["/chat/abc", ""],
    ["/agents/a1", "agents"],
    // the template page sits under 智能体 (its 模板 tab; ruling P4-14)
    ["/agents/templates/t1", "agents"],
    ["/connectors/c1", "personalize"],
    ["/skills", "personalize"],
    ["/channels/c1", "personalize"],
    ["/devices", "devices"],
    ["/devices/e1", "devices"],
    ["/automations", "automations"],
    ["/automations/s1", "automations"],
    ["/files", "files"],
    ["/plugins", "personalize"],
    ["/plugins/i1/enable", "personalize"],
    // the deployment extension page is part of the Plugins surface
    ["/plugins/extensions/web-search", "personalize"],
    ["/trajectories/x", "evals"],
    ["/account/connections", ""],
    // the new conversation is the home at `/`: 新会话 is current; `/chat` redirects there first
    ["/", "new"],
    ["/chat", ""],
    // an extension page is its sidebar item (m1), decoded like the item ids
    ["/p/example-board/board", "ext:example-board/board"],
    ["/p/%40acme%2Fboard/main%20view", "ext:@acme/board/main view"],
  ])("%s → %s", (path, id) => {
    expect(activeNavOf(path)).toBe(id);
  });
});

describe("statusPrompt", () => {
  it.each([
    ["/", "grant@acme:~"],
    ["/agents/new", "grant@acme:~/agents/new"],
    ["/chat/9f60c1e6", "grant@acme:~/chat/9f60c1e6"],
    ["/admin", "grant@acme:/admin"],
    ["/admin/accounts", "grant@acme:/admin/accounts"],
  ])("%s → %s", (path, prompt) => {
    expect(statusPrompt("Grant", "acme", path)).toBe(prompt);
  });

  it("without a current org there is no @<slug>", () => {
    expect(statusPrompt("Grant", null, "/admin")).toBe("grant:/admin");
  });

  it("the login is lowercase, its spaces joined by hyphens", () => {
    expect(statusPrompt(" Grant  Wu ", "acme", "/")).toBe("grant-wu@acme:~");
  });
});

describe("AppFrame: the desktop-only notice on touch for Customize management pages", () => {
  const as = (role: "member" | "admin") => ({
    ...ME,
    account: { ...ME.account, isSuperAdmin: false },
    memberships: ME.memberships.map((m) => ({ ...m, role })),
  });
  const notice = () => screen.queryAllByText(zh.desktopOnly.title).length > 0;

  it.each(["/plugins/i1", "/plugins/extensions/web-search", "/capabilities/file-previews"])(
    "a member on touch reads %s (no configuration there)",
    (path) => {
      stubPointer(true, 390);
      resetNavigation(path);
      renderShell(shellOf(as("member")));
      expect(notice()).toBe(false);
      expect(screen.getByText("page body")).toBeTruthy();
    },
  );

  it.each([
    "/plugins/i1",
    "/plugins/extensions/web-search",
    "/plugins/i1/enable",
    "/capabilities/file-previews",
  ])("an org admin in the mobile shell gets the notice on %s", (path) => {
    stubMobileTouch(390);
    resetNavigation(path);
    renderShell(shellOf(as("admin")));
    expect(notice()).toBe(true);
    expect(screen.queryByText("page body")).toBeNull();
  });

  it.each(["/plugins/i1", "/plugins/extensions/web-search", "/capabilities/file-previews"])(
    "shows the permitted page on touch Web at %s",
    (path) => {
      stubPointer(true, 390);
      resetNavigation(path);
      renderShell(shellOf(as("admin")));
      expect(notice()).toBe(false);
      expect(screen.getByText("page body")).toBeTruthy();
    },
  );
  it("enabling a plugin stays desktop-only for a member in the mobile shell", () => {
    stubMobileTouch(390);
    resetNavigation("/plugins/i1/enable");
    renderShell(shellOf(as("member")));
    expect(notice()).toBe(true);
  });
});

describe("AppFrame contexts", () => {
  const renderFrame = () => renderShell(shellOf(ME));

  it("/admin/* renders the admin context: its items, the way back, no conversations", async () => {
    resetNavigation("/admin/marketplace");
    renderFrame();
    expect(screen.getByText("page body")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const plugins = within(nav).getByRole("link", { name: /^插件/ });
    expect(plugins.getAttribute("href")).toBe("/admin/plugins");
    expect(plugins.getAttribute("aria-current")).toBeNull();
    const market = within(nav).getByRole("link", { name: "市场" });
    expect(market.getAttribute("href")).toBe("/admin/marketplace");
    expect(market.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: /~\/acme/ }).getAttribute("href")).toBe("/");
    expect(screen.queryByRole("region", { name: "会话" })).toBeNull();
  });

  it("/admin/*: the Plugins item counts pending plugins, requests and revisions", async () => {
    stubApi({
      "GET /api/v1/admin/catalog/items?pending=true": () =>
        json(200, { items: [{ id: "i1", name: "browser" }], nextOffset: null }),
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, {
          entries: [{ plugin: "memory", candidate: null, decision: { wouldServe: false } }],
          missingRequired: [],
        }),
      "GET /api/v1/admin/catalog/requests": () =>
        json(200, { requests: [{ id: "r1" }, { id: "r2" }] }),
    });
    resetNavigation("/admin");
    renderFrame();
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const plugins = await within(nav).findByRole("link", { name: /^插件.*4/ });
    expect(plugins.getAttribute("href")).toBe("/admin/plugins");
  });

  it.each([
    ["/marketplace", "admin", "/marketplace"],
    ["/plugins/extensions/web-search", "member", "/plugins"],
    ["/capabilities/web-tools?tab=fetch", "admin", "/marketplace"],
    ["/capabilities/file-previews", "member", "/plugins"],
    ["/connectors", "guest", "/connectors"],
  ] as const)("Customize is the one current workspace item at %s for %s", (path, role, landing) => {
    stubPointer(false);
    resetNavigation(path);
    renderShell(
      shellOf({
        ...ME,
        memberships: ME.memberships.map((membership) => ({ ...membership, role })),
      }),
    );
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const customize = within(nav).getByRole("link", { name: zh.nav.personalize });
    expect(customize.getAttribute("href")).toBe(landing);
    expect(customize.getAttribute("aria-current")).toBe("page");
    const agents = within(nav).getByRole("link", { name: zh.nav.agents });
    expect(agents.getAttribute("aria-current")).toBeNull();
  });

  it("the new conversation is the home: on / 新会话 is the current nav item", () => {
    resetNavigation("/");
    renderFrame();
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const current = within(nav)
      .getAllByRole("link")
      .filter((l) => l.getAttribute("aria-current") === "page");
    expect(current.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([["新会话", "/"]]);
    expect(within(nav).queryByRole("link", { name: "首页" })).toBeNull();
  });

  it("no status bar: the account menu's foot reads the version and the time zone", async () => {
    resetNavigation("/agents/new");
    renderFrame();
    expect(screen.getByText("page body")).toBeTruthy();
    expect(screen.queryByRole("contentinfo")).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^账户: Grant/ }));
    const foot = document.querySelector('[data-part="menu-foot"]') as HTMLElement;
    expect(foot.textContent).toMatch(/^v9\.9\.9 · UTC[+-−]?\d*/);
    await user.keyboard("{Escape}");
    // the old footer item Settings is gone; Organization settings is the gear after the org switcher
    const nav = screen.getByRole("navigation", { name: "主导航" });
    expect(within(nav).queryByRole("link", { name: "设置" })).toBeNull();
    expect(document.querySelector('[data-part="org-settings"]')?.getAttribute("href")).toBe(
      "/settings/organization",
    );
    await openMore();
    expect(screen.queryByRole("menuitem", { name: "组织设置" })).toBeNull();
  });

  it("account menu has 语言 ▸, 个人设置 → /account/profile, 退出登录", async () => {
    resetNavigation("/");
    renderFrame();
    screen.getByText("page body");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^账户: Grant/ }));
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      zh.common.language,
      zh.shell.accountSettings,
      zh.common.logout,
    ]);
    // the org is shown and switched only by the sidebar's org switcher
    expect(screen.queryByRole("menuitem", { name: /组织/ })).toBeNull();
    const item = screen.getByRole("menuitem", { name: zh.shell.accountSettings });
    expect(item.getAttribute("href")).toBe("/account/profile");
  });

  it("the sidebar's account row draws the account's avatar route", () => {
    resetNavigation("/");
    const url = "/api/v1/accounts/a1/avatar?v=abc";
    renderShell(
      shellOf({
        ...ME,
        account: { ...ME.account, avatarUrl: url, avatarSource: { kind: "upload" } },
      }),
    );
    expect(document.querySelector(`img[src="${url}"]`)).not.toBeNull();
  });
});
