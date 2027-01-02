import { cleanup, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { setupRouteOf } from "../src/components/shell/setup";
import { navigateBrowser } from "../src/lib/browser";
import { directDraftKey, readDirectDraft, saveDirectDraft } from "../src/lib/direct-draft";
import { agentsQuery } from "../src/lib/query/agents";
import { orgSettingsQuery } from "../src/lib/query/settings";
import { resetSession } from "../src/lib/query/workspace";
import type { Me } from "../src/lib/session";
import { broadcastSession } from "../src/lib/session-sync";
import { bodyOf, json, noContent, stubApi } from "./support/api";
import { CONV } from "./support/conversation";
import { pathname, resetNavigation, router } from "./support/navigation";
import { currentPageClient, ME } from "./support/render";
import {
  NOT_READY,
  OPTIONAL_PENDING,
  ORG_FIXABLE,
  PROVIDER_ONLY,
  READY,
  renderFrame as render,
  shellOf,
} from "./support/shell";
import { stubMobileTouch, stubPointer } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("../src/lib/browser", () => ({ navigateBrowser: vi.fn() }));

// Acceptance round 2, D + D2: the guided setup layout. While the current org has no usable model or
// no agent, workspace routes render in the setup layout (the shell's geometry with the setup
// sidebar: no workspace navigation, no conversations); the admin console keeps its own context; the
// checklist differs by role. The frame comes from the layout's props (web-SSR spec §3–§4).

const s = zh.chat.setup;
const sl = zh.setupLayout;

/** The frame for `me` with the org's readiness (not ready by default). */
const renderFrame = (o: { me?: Me; readiness?: typeof READY } = {}) =>
  render(shellOf(o.me ?? ME, { readiness: o.readiness ?? NOT_READY }));

const setupPage = () => document.querySelector('[data-template="SetupPage"]');
const setupSidebar = () => document.querySelector('[data-part="sidebar"][data-context="setup"]');
const workSidebar = () => document.querySelector('[data-part="sidebar"][data-context="work"]');
const step = (label: string) =>
  within(screen.getByRole("main")).getByText(label).closest("li") as HTMLElement;
const memberMe = (role: string, superAdmin = false): Me => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: superAdmin },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});

beforeEach(() => {
  resetNavigation("/");
  vi.mocked(navigateBrowser).mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("retains drafts on same-account reauthentication but removes them on an SSO account change", async () => {
  const key = directDraftKey(ME.account.id, "o1", "c1");
  const frame = renderFrame();
  saveDirectDraft(key, ["unsent"]);
  frame.unmount();
  await resetSession(currentPageClient(), () => {});
  broadcastSession("signed-in");
  const same = renderFrame();
  expect(readDirectDraft(key)).toEqual(["unsent"]);
  same.unmount();
  // An SSO redirect can replace the session without a local sign-in broadcast.
  renderFrame({ me: { ...ME, account: { ...ME.account, id: "other" } } });
  expect(readDirectDraft(key)).toEqual([]);
});

describe("setup layout scope", () => {
  it.each(["enabled", "history"] as const)(
    "keeps owned direct history accessible without a Bot or model (%s)",
    async (directChat) => {
      // Readiness may still say enabled during rollback. The read-only row
      // selects the classic work sidebar once the conversation is resolved.
      stubApi({
        "GET /api/v1/orgs/o1/conversations/c1": () =>
          json(200, CONV("c1", { entry: "direct", agentId: null, directReadOnly: true })),
      });
      resetNavigation("/chat/c1");
      renderFrame({ readiness: { ...NOT_READY, directChat } });
      await screen.findByText("page body");
      expect(setupSidebar()).toBeNull();
      expect(workSidebar()).not.toBeNull();
      expect(screen.getByText("page body")).toBeTruthy();
    },
  );

  it("opens owned direct history in the workspace after resolving an enabled deep link", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/conversations/c1": () =>
        json(200, CONV("c1", { entry: "direct", agentId: null, devicePolicy: "none" })),
    });
    resetNavigation("/chat/c1");
    renderFrame({ readiness: { ...NOT_READY, directChat: "enabled" } });
    expect(document.querySelector('[data-part="sidebar"]')).toBeNull();
    expect(await screen.findByText("page body")).toBeTruthy();
    expect(setupSidebar()).toBeNull();
    expect(workSidebar()).toBeNull();
    expect(document.querySelector('.cb-ws [data-part="sidebar"]')).not.toBeNull();
  });

  it("not ready on /: the setup home in the setup sidebar's frame, with the org and the account", async () => {
    renderFrame();
    expect(screen.getByRole("heading", { level: 1, name: s.title })).toBeTruthy();
    expect(setupPage()).not.toBeNull();
    expect(setupSidebar()).not.toBeNull();
    expect(workSidebar()).toBeNull();
    expect(screen.queryByRole("region", { name: "会话" })).toBeNull();
    expect(screen.queryByText("page body")).toBeNull();
    const org = setupSidebar()?.querySelector('[data-part="org-switcher"]') as HTMLElement;
    expect(org.textContent).toContain("Acme");
    // the path `<slug> / <setup title>` has two segments: no path row (layered shell spec §3); the
    // description, the checklist
    expect(screen.queryByRole("navigation", { name: "路径" })).toBeNull();
    expect(screen.getByText(s.description)).toBeTruthy();
    expect(step(sl.steps.model).getAttribute("data-state")).toBe("todo");
    // the count is over the required steps (no "organization created" item); the checklist card
    // has no title of its own (the page title already says 开始之前)
    expect(screen.getByText(zh.home.setup.progress.replace("{done}", "0").replace("{total}", "2")));
    // the count is the page head's (beside the h1); the checklist card has no header band
    expect(
      document.querySelector('[data-template="OverviewPage"] .cb-pageheader-count')?.textContent,
    ).toBe(zh.home.setup.progress.replace("{done}", "0").replace("{total}", "2"));
    expect(document.querySelector('[data-template="OverviewPage"] .cb-card-head')).toBeNull();
    // the account menu holds sign-out
    await userEvent.setup().click(screen.getByRole("button", { name: "账户: Grant" }));
    expect(await screen.findByRole("menuitem", { name: zh.common.logout })).toBeTruthy();
    // no status bar: the menu's foot reads the version
    expect(document.querySelector('[data-part="menu-foot"]')?.textContent).toMatch(/^v9\.9\.9/);
  });

  it("a provider the org can switch on (org_fixable): the model step stays to do", () => {
    renderFrame({ readiness: ORG_FIXABLE });
    expect(setupPage()).not.toBeNull();
    expect(step(sl.steps.model).getAttribute("data-state")).toBe("todo");
  });

  it("not ready on /: the same setup home, never a composer", () => {
    resetNavigation("/");
    renderFrame();
    expect(screen.getByRole("heading", { level: 1, name: s.title })).toBeTruthy();
    expect(document.querySelector('[data-template="ConversationPage"]')).toBeNull();
  });

  it("ready: the shell renders, no setup layout", () => {
    renderFrame({ readiness: READY });
    expect(screen.getByText("page body")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeTruthy();
    expect(setupPage()).toBeNull();
  });

  it("a workspace route that is not a step never shows its page or the shell while not ready", () => {
    // The layout redirects it to / on the server (app-layout.test); the frame never navigates.
    resetNavigation("/settings/automations");
    renderFrame();
    expect(screen.queryByText("page body")).toBeNull();
    expect(setupPage()).not.toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("a step page (/capabilities/models) renders inside the setup frame; the sidebar leads back", () => {
    resetNavigation("/capabilities/models");
    renderFrame();
    expect(screen.getByText("page body")).toBeTruthy();
    expect(setupPage()).not.toBeNull();
    expect(workSidebar()).toBeNull();
    const home = setupSidebar()?.querySelector('[data-part="nav-item"]') as HTMLElement;
    expect(home.textContent).toBe("开始之前");
    expect(home.getAttribute("href")).toBe("/");
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("/admin keeps the admin console context while not ready", () => {
    resetNavigation("/admin/plugins");
    renderFrame();
    expect(screen.getByText("page body")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "主导航" });
    expect(within(nav).getByRole("link", { name: zh.admin.nav.plugins })).toBeTruthy();
    expect(setupPage()).toBeNull();
  });

  it("the org switch in the setup sidebar works", async () => {
    const me = {
      ...ME,
      memberships: [...ME.memberships, { orgId: "o2", slug: "b", name: "Beta", role: "member" }],
    };
    const calls = stubApi({ "PUT /api/v1/me/current-org": () => noContent() });
    renderFrame({ me });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "当前组织：Acme，切换组织" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Beta" }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ orgId: "o2" }),
    );
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
  });

  it("routes: home, steps, redirects and the admin console", () => {
    // the setup home is the workspace's home, the new conversation at `/` (the old `/chat` is
    // redirected there by next.config first, so the frame never sees it)
    expect(setupRouteOf("/")).toBe("home");
    expect(setupRouteOf("/chat")).toBe("redirect");
    expect(setupRouteOf("/capabilities/models/model-fake")).toBe("step");
    for (const p of [
      "/capabilities/models",
      "/settings/members",
      "/agents/new",
      "/agents/a1",
      "/channels/new",
      "/channels",
      "/channels/ch1",
      "/plugins",
      "/plugins/x",
      "/plugins/x/enable",
      "/plugins/extensions/web-search",
      "/account/connections",
      "/settings/sandbox",
      "/settings/organization",
      "/settings/appearance",
      "/settings/navigation",
      "/settings/tokens",
      "/settings/shares",
      "/settings/audit",
      "/connectors",
      "/connectors/install",
      "/connectors/c1",
      "/skills",
      "/skills/s1",
      "/devices",
      "/devices/d1",
    ])
      expect(setupRouteOf(p), p).toBe("step");
    // the retired /extensions redirects to /plugins before the layout runs: no setup step of its own
    for (const p of [
      "/agents",
      "/skillsx",
      "/chat/c1",
      "/settings/automations",
      "/settingsx",
      "/extensions",
    ])
      expect(setupRouteOf(p), p).toBe("redirect");
    expect(setupRouteOf("/admin")).toBe("outside");
    expect(setupRouteOf("/admin/plugins")).toBe("outside");
  });
});

describe("one step list: the setup home's card and the sidebar agree", () => {
  const sidebarSteps = () =>
    [...document.querySelectorAll<HTMLElement>('[data-part="step-item"]')].map((el) => ({
      label: el.querySelector(".cb-sidebar-label")?.textContent ?? "",
      done: el.getAttribute("data-state") === "done",
      optional: el.getAttribute("data-optional") === "true",
    }));
  for (const [who, me, readiness] of [
    ["super admin", ME, NOT_READY],
    ["org admin", memberMe("admin"), PROVIDER_ONLY],
    ["org admin, a provider to switch on", memberMe("admin"), ORG_FIXABLE],
    ["member", memberMe("member"), PROVIDER_ONLY],
    ["guest", memberMe("guest"), NOT_READY],
  ] as const) {
    it(`${who}: the same labels, order and states; the count over the required steps`, () => {
      renderFrame({ me, readiness });
      const main = screen.getByRole("main");
      const side = sidebarSteps();
      const required = side.filter((x) => !x.optional);
      const card = within(main)
        .getAllByRole("listitem")
        .filter((li) => li.hasAttribute("data-state"));
      expect(card).toHaveLength(required.length);
      required.forEach((r, i) => {
        expect(card[i]?.textContent).toContain(r.label);
        expect(card[i]?.getAttribute("data-state") === "done").toBe(r.done);
      });
      const done = required.filter((r) => r.done).length;
      expect(
        within(main).getByText(
          zh.home.setup.progress
            .replace("{done}", String(done))
            .replace("{total}", String(required.length)),
        ),
      ).toBeTruthy();
      const later = side.filter((x) => x.optional).map((x) => x.label);
      const list = screen.queryByRole("list", { name: zh.home.setup.later });
      expect(
        list === null
          ? []
          : within(list)
              .getAllByRole("link")
              .map((l) => l.querySelector('[data-part="title"]')?.textContent ?? l.textContent),
      ).toEqual(later.map((l) => expect.stringContaining(l)));
    });
  }
});

describe("optional setup steps", () => {
  it.each([
    [
      "admin",
      [
        ["members", "邀请成员", "/settings/members", "user"],
        ["sandbox", "让智能体能动手", "/settings/sandbox", "terminal"],
        ["connectors", "接入工具和数据", "/connectors", "connector"],
        ["channels", "连接渠道", "/channels/new", "channel"],
        ["skills", "添加技能", "/skills", "skills"],
      ],
    ],
    [
      "member",
      [
        ["connections", "连接个人账号", "/account/connections", "lock"],
        ["device", "连接自己的电脑", "/devices", "cpu"],
      ],
    ],
    ["guest", []],
  ] as const)("shows the %s steps in order on the home and sidebar", (role, expected) => {
    renderFrame({ me: memberMe(role) });
    const list = screen.queryByRole("list", { name: zh.home.setup.later });
    const links = list === null ? [] : within(list).getAllByRole("link");
    const sidebar = setupSidebar()?.querySelectorAll(
      '[data-part="step-item"][data-optional="true"]',
    );
    expect(links).toHaveLength(expected.length);
    expect(sidebar).toHaveLength(expected.length);
    expect(list === null).toBe(expected.length === 0);
    expected.forEach(([id, label, href, icon], index) => {
      const link = links[index] as HTMLElement;
      const item = sidebar?.[index];
      expect(link.textContent).toBe(label);
      expect(link.getAttribute("href")).toBe(href);
      const row = link.closest("li") as HTMLElement;
      expect(row.querySelector(`[data-icon="${icon}"]`)).not.toBeNull();
      expect(within(row).getByText(zh.home.setup.laterHint[id])).toBeTruthy();
      expect(row.getAttribute("data-wrap-description")).toBe("true");
      expect(item?.getAttribute("data-rove")).toBe(id);
      expect(item?.querySelector(".cb-sidebar-label")?.textContent).toBe(label);
      expect(item?.getAttribute("href")).toBe(href);
      expect(item?.querySelector(`[data-icon="${icon}"]`)).not.toBeNull();
    });
  });
});

describe("onboarding progress", () => {
  const progress = { ...OPTIONAL_PENDING, connections: true, members: true };
  const active = { ...READY, optional: progress, checklistDismissed: false };
  const entry = (done: number, total: number) =>
    screen.getByRole("button", { name: `上手清单 ${done} / ${total}` });
  const dismissPath = "/api/v1/orgs/o1/readiness/dismiss";
  const readinessPath = "/api/v1/orgs/o1/readiness";

  it("marks completed optional steps on the setup home and sidebar while keeping their links", () => {
    renderFrame({ me: memberMe("member"), readiness: { ...NOT_READY, optional: progress } });
    const list = within(screen.getByRole("list", { name: zh.home.setup.later }));
    const completed = list.getByRole("link", { name: sl.steps.connections });
    expect(completed.getAttribute("href")).toBe("/account/connections");
    const row = completed.closest("li") as HTMLElement;
    expect(within(row).getByText("已完成")).toBeTruthy();
    expect(row.querySelector('[data-icon="check"]')).not.toBeNull();
    expect(list.getByText("去设置")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "可以稍后再做 · 已完成 1 / 2" })).toBeTruthy();
    expect(screen.getByText("建好智能体后，这份清单会留在侧栏的“上手清单”里。")).toBeTruthy();
    const sidebarItem = setupSidebar()?.querySelector('[data-rove="connections"]');
    expect(sidebarItem?.getAttribute("data-state")).toBe("done");
    expect(sidebarItem?.querySelector('[data-icon="check"]')).not.toBeNull();
    expect(screen.queryByRole("button", { name: /上手清单/ })).toBeNull();
  });

  it("carries optional progress into the workspace when the agent is created", () => {
    const me = memberMe("member");
    const view = renderFrame({ me, readiness: { ...PROVIDER_ONLY, optional: progress } });
    expect(setupPage()).not.toBeNull();
    expect(screen.queryByRole("button", { name: /上手清单/ })).toBeNull();
    view.update(shellOf(me, { readiness: active }));
    expect(setupPage()).toBeNull();
    expect(entry(1, 2)).toBeTruthy();
  });

  const agentPath = "/api/v1/orgs/o1/agents";
  const settingsPath = "/api/v1/orgs/o1/settings";
  const assistant = { id: "alpha", definition: { name: "Alpha" } };
  const policyRoutes = {
    [`GET ${agentPath}`]: () => json(200, { agents: [assistant] }),
    [`GET ${settingsPath}`]: () => json(200, { settings: { platformTool: "on" } }),
  };

  it.each([
    ["admin", 5, "邀请成员", "添加技能", "/skills"],
    ["member", 2, "连接个人账号", "连接自己的电脑", "/devices"],
  ] as const)(
    "shows the %s checklist with a status for completed steps",
    async (role, total, done, todo, href) => {
      stubApi(policyRoutes);
      renderFrame({ me: memberMe(role), readiness: active });
      await userEvent.click(entry(1, total));
      const dialog = within(screen.getByRole("dialog", { name: "上手清单" }));
      const completed = within(dialog.getByText(done).closest("li") as HTMLElement);
      expect(completed.getByText("已完成")).toBeTruthy();
      expect(completed.queryByRole("link")).toBeNull();
      const pending = within(dialog.getByText(todo).closest("li") as HTMLElement);
      expect(pending.getByRole("link", { name: "自己设置" }).getAttribute("href")).toBe(href);
    },
  );

  it.each([
    ["zh", "admin", ["members", "sandbox", "connectors", "channels", "skills"]],
    ["en", "admin", ["members", "sandbox", "connectors", "channels", "skills"]],
    ["zh", "member", ["connections", "device"]],
    ["en", "member", ["connections", "device"]],
  ] as const)(
    "shows checklist step paths and self links in %s for %s",
    async (locale, role, ids) => {
      const calls = stubApi(policyRoutes);
      const m = locale === "zh" ? zh : en;
      const labels = m.shell.onboarding;
      render(
        shellOf(memberMe(role), { readiness: { ...active, optional: OPTIONAL_PENDING } }),
        undefined,
        { locale },
      );
      expect(calls).toEqual([]);
      await userEvent.click(
        screen.getByRole("button", { name: `${labels.title} 0 / ${ids.length}` }),
      );
      const dialog = within(screen.getByRole("dialog", { name: labels.title }));
      const links = await dialog.findAllByRole("link", { name: labels.assist });
      expect(links).toHaveLength(ids.length);
      ids.forEach((id, i) => {
        const href = links[i]?.getAttribute("href") ?? "";
        expect(href).toBe(`/onboarding/${id}`);
        const row = within(dialog.getByText(m.setupLayout.steps[id]).closest("li") as HTMLElement);
        expect(row.getByRole("link", { name: labels.self })).toBeTruthy();
      });
      expect(calls.every((call) => call.method === "GET")).toBe(true);
    },
  );

  it.each([
    ["the org turns Platform off", "off", {}],
    ["the org makes Platform read-only", "read-only", {}],
    ["the org setting is unknown", undefined, {}],
    [
      "the default agent excludes Platform",
      "on",
      { disabledTools: [{ kind: "builtin", name: "Platform" }] },
    ],
    ["the default agent denies Platform", "on", { toolPolicies: { Platform: "deny" } }],
  ] as const)("only offers self setup when %s", async (_why, platformTool, definition) => {
    stubApi({
      [`GET ${settingsPath}`]: () => json(200, { settings: { platformTool } }),
      [`GET ${agentPath}`]: () =>
        json(200, {
          agents: [assistant, { id: "recent", definition: { name: "Recent", ...definition } }],
        }),
    });
    const { client } = render(
      shellOf(memberMe("member"), {
        readiness: active,
        groups: { groups: [], recentAgentIds: ["recent"], archivedCount: 0, next: null },
      }),
    );
    await userEvent.click(entry(1, 2));
    await vi.waitFor(() => {
      expect(client.getQueryState(agentsQuery("o1").queryKey)?.status).toBe("success");
      expect(client.getQueryState(orgSettingsQuery("o1").queryKey)?.status).toBe("success");
    });
    const dialog = within(screen.getByRole("dialog", { name: "上手清单" }));
    expect(dialog.queryByRole("link", { name: "让智能体帮我" })).toBeNull();
    expect(dialog.getByRole("link", { name: "自己设置" }).getAttribute("href")).toBe("/devices");
  });

  it.each([
    ["all steps are done", "member", { ...active, optional: { ...progress, device: true } }],
    ["dismissed", "admin", { ...active, checklistDismissed: true }],
    ["guest", "guest", active],
  ] as const)("hides the workspace entry when %s", (_why, role, readiness) => {
    renderFrame({ me: memberMe(role), readiness });
    expect(workSidebar()).not.toBeNull();
    expect(screen.queryByRole("button", { name: /上手清单/ })).toBeNull();
  });

  it("persists dismissal and refreshes the organization readiness", async () => {
    let dismissed = false;
    const calls = stubApi({
      ...policyRoutes,
      [`POST ${dismissPath}`]: () => {
        dismissed = true;
        return noContent();
      },
      [`GET ${readinessPath}`]: () => json(200, { ...active, checklistDismissed: dismissed }),
    });
    const me = memberMe("member");
    renderFrame({ me, readiness: active });
    await userEvent.click(entry(1, 2));
    await userEvent.click(screen.getByRole("button", { name: "不再显示" }));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: /上手清单/ })).toBeNull());
    expect(
      calls
        .filter(({ url }) => url.startsWith(readinessPath))
        .map(({ method, url }) => `${method} ${url}`),
    ).toEqual([`POST ${dismissPath}`, `GET ${readinessPath}`]);
    cleanup();
    renderFrame({ me, readiness: { ...active, checklistDismissed: dismissed } });
    expect(screen.queryByRole("button", { name: /上手清单/ })).toBeNull();
  });

  it("refreshes completion after returning from a checklist destination", async () => {
    resetNavigation("/devices");
    const me = memberMe("member");
    const calls = stubApi({
      [`GET ${readinessPath}`]: () =>
        json(200, { ...active, optional: { ...progress, device: true } }),
    });
    const view = renderFrame({ me, readiness: active });
    expect(entry(1, 2)).toBeTruthy();
    pathname.current = "/";
    view.update(shellOf(me, { readiness: active }));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: /上手清单/ })).toBeNull());
    expect(calls.filter((c) => c.url === readinessPath)).toHaveLength(1);
  });
});

describe("the checklist by role", () => {
  it("a super admin deploys the model service on the admin console's models page", async () => {
    renderFrame();
    const model = step(sl.steps.model);
    expect(within(model).getByRole("link", { name: s.model.action }).getAttribute("href")).toBe(
      "/admin/capabilities/models",
    );
    // creating an agent waits for the model: only the reason, no disabled button, no 待办 label
    const agent = step(sl.steps.agent);
    expect(within(agent).queryByRole("button")).toBeNull();
    expect(within(agent).getByText(sl.agent.needsModel)).toBeTruthy();
    expect(within(agent).queryByText("待办")).toBeNull();
    expect(screen.queryByText(sl.waiting)).toBeNull();
  });

  it("a provider the org can switch on: org admins (a super admin who owns the org too) go to Settings → Models", () => {
    for (const me of [memberMe("admin"), memberMe("owner"), ME]) {
      renderFrame({ me, readiness: ORG_FIXABLE });
      const model = step(sl.steps.model);
      expect(
        within(model).getByRole("link", { name: s.model.enableAction }).getAttribute("href"),
      ).toBe("/capabilities/models");
      expect(within(model).getByText(s.model.enableDescription)).toBeTruthy();
      expect(screen.queryByText(sl.waitingDeployment)).toBeNull();
      expect(setupSidebar()?.querySelector('a[href="/capabilities/models"]')).not.toBeNull();
      cleanup();
    }
  });

  it("a provider on in the org that waits for the org's config: the org admin sets it up on Settings → Models", () => {
    renderFrame({
      me: memberMe("admin"),
      readiness: {
        ...NOT_READY,
        modelProvider: "org_fixable",
        orgFixableProviders: [
          { provider: "anthropic", reason: "needs_config", needsOrgConfig: true },
        ],
        unusableProviders: [],
        agents: 0,
      },
    });
    const model = step(sl.steps.model);
    expect(within(model).getByRole("link", { name: s.model.action }).getAttribute("href")).toBe(
      "/capabilities/models",
    );
    expect(within(model).queryByRole("link", { name: s.model.enableAction })).toBeNull();
    // the platform left the key empty: never "the platform provides models" (#1226)
    expect(within(model).getByText(s.model.ownKeyDescription)).toBeTruthy();
    expect(within(model).queryByText(s.model.enableDescription)).toBeNull();
  });

  it("every provider the org can switch on needs the org's own key: the copy says to add it, admin and member (#1226)", () => {
    const ownKey = {
      ...ORG_FIXABLE,
      orgFixableProviders: [
        { provider: "anthropic", reason: "not_enabled" as const, needsOrgConfig: true },
      ],
    };
    renderFrame({ me: memberMe("admin"), readiness: ownKey });
    let model = step(sl.steps.model);
    expect(within(model).getByText(s.model.ownKeyDescription)).toBeTruthy();
    expect(within(model).queryByText(s.model.enableDescription)).toBeNull();
    expect(
      within(model).getByRole("link", { name: s.model.enableAction }).getAttribute("href"),
    ).toBe("/capabilities/models");
    cleanup();
    renderFrame({ me: memberMe("member"), readiness: ownKey });
    model = step(sl.steps.model);
    expect(within(model).getByText(s.model.askOrgAdminOwnKey)).toBeTruthy();
    expect(within(model).queryByText(s.model.askOrgAdmin)).toBeNull();
  });

  it("a member waits for an org admin when the org can switch a provider on", () => {
    renderFrame({ me: memberMe("member"), readiness: ORG_FIXABLE });
    const model = step(sl.steps.model);
    expect(within(model).queryByRole("link")).toBeNull();
    expect(within(model).getByText(sl.model.waitingForOrgAdmin)).toBeTruthy();
    expect(within(model).getByText(s.model.askOrgAdmin)).toBeTruthy();
    expect(screen.getByText(sl.waiting)).toBeTruthy();
  });

  it("Settings → Models is the model step in the setup sidebar", () => {
    resetNavigation("/capabilities/models");
    renderFrame({ me: memberMe("admin"), readiness: ORG_FIXABLE });
    const current = setupSidebar()?.querySelector('[aria-current="page"]');
    expect(current?.textContent).toContain(sl.steps.model);
  });

  it("an org admin cannot fix a missing model provider: a deployment admin is needed", () => {
    renderFrame({ me: memberMe("admin") });
    const model = step(sl.steps.model);
    expect(within(model).queryByRole("button")).toBeNull();
    expect(within(model).getByText(sl.model.needsDeploymentAdmin)).toBeTruthy();
    // the role-specific line, with Refresh
    expect(screen.getByText(sl.waitingDeployment)).toBeTruthy();
    expect(screen.queryByText(sl.waiting)).toBeNull();
    expect(screen.getByRole("button", { name: sl.refresh })).toBeTruthy();
  });

  it("a member waits for a model and can refresh readiness", () => {
    renderFrame({ me: memberMe("member") });
    const model = step(sl.steps.model);
    expect(within(model).queryByRole("button")).toBeNull();
    expect(within(model).getByText(sl.model.waitingForAdmin)).toBeTruthy();
    expect(screen.getByText(sl.waiting)).toBeTruthy();
    expect(screen.getByRole("button", { name: sl.refresh })).toBeTruthy();
  });

  it("a member with a model creates the agent; a guest waits for an admin", async () => {
    renderFrame({ me: memberMe("member"), readiness: PROVIDER_ONLY });
    const agent = step(sl.steps.agent);
    expect(within(agent).getByRole("link", { name: s.agent.action }).getAttribute("href")).toBe(
      "/agents/new",
    );
    expect(screen.queryByText(sl.waiting)).toBeNull();
    cleanup();
    renderFrame({ me: memberMe("guest"), readiness: PROVIDER_ONLY });
    const waiting = step(sl.steps.agent);
    expect(within(waiting).queryByRole("button")).toBeNull();
    expect(within(waiting).getByText(sl.agent.waitingForAdmin)).toBeTruthy();
    expect(screen.getByText(sl.waiting)).toBeTruthy();
    expect(screen.queryByRole("list", { name: zh.home.setup.later })).toBeNull();
  });

  it("Refresh re-renders on the server; once ready the shell replaces the setup frame", async () => {
    const view = renderFrame({ me: memberMe("guest"), readiness: PROVIDER_ONLY });
    await userEvent.setup().click(screen.getByRole("button", { name: sl.refresh }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    view.update(shellOf(memberMe("guest"), { readiness: READY }));
    expect(screen.getByText("page body")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "主导航" })).toBeTruthy();
    expect(setupPage()).toBeNull();
  });

  it("in the setup frame each navigation refreshes once, never the first render; elsewhere none", () => {
    const go = (path: string) => {
      pathname.current = path;
    };
    resetNavigation("/capabilities/models");
    const view = renderFrame();
    expect(router.refresh).not.toHaveBeenCalled();
    // new props on the same route (a refresh's answer): no further refresh
    view.update(shellOf(ME, { readiness: NOT_READY }));
    expect(router.refresh).not.toHaveBeenCalled();
    go("/agents/new");
    view.update(shellOf(ME, { readiness: NOT_READY }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    view.update(shellOf(ME, { readiness: NOT_READY }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    go("/plugins");
    view.update(shellOf(ME, { readiness: NOT_READY }));
    expect(router.refresh).toHaveBeenCalledTimes(2);
    cleanup();
    // the admin console while not ready, and a ready shell: navigations do not refresh
    resetNavigation("/admin/plugins");
    const admin = renderFrame();
    go("/admin/accounts");
    admin.update(shellOf(ME, { readiness: NOT_READY }));
    expect(router.refresh).not.toHaveBeenCalled();
    cleanup();
    resetNavigation("/agents");
    const shell = renderFrame({ readiness: READY });
    go("/skills");
    shell.update(shellOf(ME, { readiness: READY }));
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("a navigation to a route that is no setup route goes home on the client, never refreshing into the server redirect", () => {
    // acceptance 2026-11-07: refreshing /extensions ran the layout's redirect inside the refresh,
    // which Next's router re-applied forever (a blank page navigating to / in a loop)
    resetNavigation("/channels/new");
    const view = renderFrame();
    pathname.current = "/settings/automations";
    view.update(shellOf(ME, { readiness: NOT_READY }));
    expect(router.replace).toHaveBeenCalledWith("/");
    expect(router.refresh).not.toHaveBeenCalled();
    // a setup step still refreshes
    pathname.current = "/plugins";
    view.update(shellOf(ME, { readiness: NOT_READY }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledTimes(1);
  });

  it("a super admin reaches the admin console from the setup sidebar", () => {
    renderFrame();
    expect(setupSidebar()?.querySelector('a[href="/admin"]')).not.toBeNull();
    cleanup();
    renderFrame({ me: memberMe("admin") });
    expect(setupSidebar()?.querySelector('a[href="/admin"]')).toBeNull();
  });

  it("completed model step links to the org models page for org admins (even super admins), else /admin/capabilities/models for super admins, else no link", () => {
    const cases: readonly [string, Me, string | null][] = [
      ["super admin + org owner", ME, "/capabilities/models"],
      ["super admin + org admin", memberMe("admin", true), "/capabilities/models"],
      ["super admin only (not org admin)", memberMe("member", true), "/admin/capabilities/models"],
      ["org admin", memberMe("admin"), "/capabilities/models"],
      ["member", memberMe("member"), null],
    ];
    for (const [label, me, expectedHref] of cases) {
      renderFrame({ me, readiness: PROVIDER_ONLY });
      expect(step(sl.steps.model).getAttribute("data-state"), label).toBe("done");
      const sidebarItem = [
        ...(setupSidebar()?.querySelectorAll<HTMLElement>('[data-part="step-item"]') ?? []),
      ].find((el) => el.textContent?.includes(sl.steps.model));
      expect(sidebarItem, label).toBeDefined();
      expect(sidebarItem?.getAttribute("data-state"), label).toBe("done");
      expect(sidebarItem?.getAttribute("href") ?? null, label).toBe(expectedHref);
      cleanup();
    }
  });
});

it.each([true, false])(
  "respects the management gate during setup on touch (native %s)",
  (native) => {
    if (native) stubMobileTouch(390);
    else stubPointer(true, 390);
    resetNavigation("/settings/organization");
    renderFrame();
    expect(setupPage()).not.toBeNull();
    expect(Boolean(document.querySelector('[data-part="desktop-only-gate"]'))).toBe(native);
    expect(Boolean(screen.queryByText("page body"))).toBe(!native);
  },
);
