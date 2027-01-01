// The role pass (web-order spec §9): every page a role may not open shows the one no-access state
// before loading anything; every role that may open it gets the page.
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "../messages/zh.json";
import NewAgentPage from "../src/app/(app)/agents/new/page";
import ModelsSettingsPage from "../src/app/(app)/capabilities/models/page";
import ChannelDetailPage from "../src/app/(app)/channels/[id]/page";
import NewChannelPage from "../src/app/(app)/channels/new/page";
import ChannelsPage from "../src/app/(app)/channels/page";
import ConnectorInstallPage from "../src/app/(app)/connectors/install/page";
import EvalCasePage from "../src/app/(app)/evals/[setId]/cases/[caseId]/page";
import EvalSetPage from "../src/app/(app)/evals/[setId]/page";
import EvalRunWizardPage from "../src/app/(app)/evals/[setId]/run/page";
import NewEvalSetPage from "../src/app/(app)/evals/new/page";
import EvalsPage from "../src/app/(app)/evals/page";
import EvalRunPage from "../src/app/(app)/evals/runs/[runId]/page";
import PluginEnablePage from "../src/app/(app)/plugins/[itemId]/enable/page";
import PluginItemPage from "../src/app/(app)/plugins/[itemId]/page";
import DeploymentExtensionPage from "../src/app/(app)/plugins/extensions/[name]/page";
import PluginsPage from "../src/app/(app)/plugins/page";
import OrgAuditPage from "../src/app/(app)/settings/audit/page";
import MembersPage from "../src/app/(app)/settings/members/page";
import OrganizationPage from "../src/app/(app)/settings/organization/page";
import SandboxPage from "../src/app/(app)/settings/sandbox/page";
import TokensPage from "../src/app/(app)/settings/tokens/page";
import SkillPage from "../src/app/(app)/skills/[id]/page";
import SkillsPage from "../src/app/(app)/skills/page";
import TrajectoryPage from "../src/app/(app)/trajectories/[conversationId]/page";
import TrajectoriesPage from "../src/app/(app)/trajectories/page";
import { HydrateCache } from "../src/components/HydrateCache";
import { NoAccess } from "../src/components/NoAccess";
import { setApiTransport } from "../src/lib/api";
import type { OrgRole } from "../src/lib/members";
import { makeQueryClient } from "../src/lib/query/client";
import { meQuery, readinessQuery } from "../src/lib/query/shell";
import { dehydrateFor, prefetchRoute } from "../src/lib/server/query";
import type { Me } from "../src/lib/session";
import { agentFormDefaults } from "./support/agents";
import { memberDirectory } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME, renderPage } from "./support/render";
import { pickOption } from "./support/select";
import type { Routes } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  useParams: () => ({
    id: "x1",
    setId: "s1",
    caseId: "c1",
    runId: "r1",
    itemId: "i1",
    conversationId: "cv1",
  }),
  useSearchParams: () => new URLSearchParams(),
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ROLES = ["guest", "member", "admin", "owner"] as const;
const RANK = { guest: 0, member: 1, admin: 2, owner: 3 } as const;

export const meAs = (role: OrgRole, superAdmin = false): Me => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: superAdmin },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});

let calls: string[] = [];
/** `METHOD path` (no query) → JSON body; anything else answers 404. */
let routes: Record<string, unknown> = {};
const reply = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push(`${method} ${url}`);
      const key = `${method} ${url.split("?")[0]}`;
      if (key in routes) {
        const body = routes[key];
        return body === null ? new Response(null, { status: 204 }) : reply(200, body);
      }
      return reply(404, { error: { code: "not_found", message: "x" } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A page that reads through the query cache: the layout's prefetch of `path`, then the view. */
type RoutePage = { route: string; page: () => ReactNode | Promise<ReactNode> };
const route = (path: string, page: () => ReactNode | Promise<ReactNode>): RoutePage => ({
  route: path,
  page,
});
const params = <T,>(p: T) => ({ params: Promise.resolve(p) });
/** `params` plus an empty address query, for the pages that read their paging from it. */
const paramsAndSearch = <T,>(p: T) => ({ ...params(p), searchParams: Promise.resolve({}) });

/**
 * Runs the layout's prefetch of a route page for `me` (the session reads answer, every other read
 * is a 404) and renders the page inside the hydrated cache. Returns the reads past the session's.
 */
async function runRoutePage(page: RoutePage, me: Me): Promise<{ reads: string[] }> {
  const reads: string[] = [];
  setApiTransport(
    async (path) => {
      if (path === "/api/v1/me") return reply(200, me);
      if (path === "/api/v1/orgs/o1/readiness")
        return reply(200, {
          modelProvider: "ready",
          orgFixableProviders: [],
          unusableProviders: [],
          agents: 1,
        });
      reads.push(path);
      return reply(404, { error: { code: "not_found", message: "x" } });
    },
    { everywhere: true },
  );
  let element: ReactNode;
  let state: ReturnType<typeof dehydrateFor>;
  try {
    const qc = makeQueryClient();
    await qc.fetchQuery(meQuery());
    await qc.fetchQuery(readinessQuery("o1"));
    await prefetchRoute(qc, page.route, { me, orgId: "o1" });
    element = await page.page();
    state = JSON.parse(JSON.stringify(dehydrateFor(qc))) as ReturnType<typeof dehydrateFor>;
  } finally {
    setApiTransport(null);
  }
  renderPage(<HydrateCache state={state}>{element}</HydrateCache>, { locale: "zh", me });
  return { reads };
}

const PAGES: [string, ComponentType | RoutePage, "member" | "admin", string][] = [
  ["/agents/new", route("/agents/new", () => NewAgentPage()), "member", zh.roles.need.member],
  [
    // with a template: the layout prefetches its item and the org's extensions
    "/connectors/install?template=t1",
    route("/connectors/install?template=t1", () =>
      ConnectorInstallPage({ searchParams: Promise.resolve({ template: "t1" }) }),
    ),
    "admin",
    zh.roles.need.admin,
  ],
  // members use the channel pages (workspace nav spec §4.1)
  ["/channels", route("/channels", () => ChannelsPage()), "member", zh.roles.need.member],
  [
    "/channels/new",
    route("/channels/new", () => NewChannelPage({ searchParams: Promise.resolve({}) })),
    "member",
    zh.roles.need.member,
  ],
  [
    "/channels/x1",
    route("/channels/x1", () => ChannelDetailPage(params({ id: "x1" }))),
    "member",
    zh.roles.need.member,
  ],
  ["/evals", route("/evals", () => EvalsPage()), "admin", zh.roles.need.admin],
  ["/evals/new", route("/evals/new", () => NewEvalSetPage({})), "admin", zh.roles.need.admin],
  [
    "/evals/s1",
    route("/evals/s1", () => EvalSetPage(paramsAndSearch({ setId: "s1" }))),
    "admin",
    zh.roles.need.admin,
  ],
  [
    "/evals/s1/run",
    route("/evals/s1/run", () => EvalRunWizardPage(params({ setId: "s1" }))),
    "admin",
    zh.roles.need.admin,
  ],
  [
    "/evals/s1/cases/c1",
    route("/evals/s1/cases/c1", () => EvalCasePage(params({ setId: "s1", caseId: "c1" }))),
    "admin",
    zh.roles.need.admin,
  ],
  [
    "/evals/runs/r1",
    route("/evals/runs/r1", () => EvalRunPage(paramsAndSearch({ runId: "r1" }))),
    "admin",
    zh.roles.need.admin,
  ],
  [
    "/capabilities/models",
    route("/capabilities/models", () => ModelsSettingsPage({})),
    "admin",
    zh.roles.need.admin,
  ],
  ["/settings/tokens", route("/settings/tokens", () => TokensPage()), "admin", zh.roles.need.admin],
  [
    "/settings/audit",
    route("/settings/audit", () => OrgAuditPage({ searchParams: Promise.resolve({}) })),
    "admin",
    zh.roles.need.admin,
  ],
  [
    "/settings/organization",
    route("/settings/organization", () => OrganizationPage()),
    "member",
    zh.roles.need.member,
  ],
  [
    "/settings/members",
    route("/settings/members", () => MembersPage({ searchParams: Promise.resolve({}) })),
    "member",
    zh.roles.need.member,
  ],
  [
    "/settings/sandbox",
    route("/settings/sandbox", () => SandboxPage()),
    "member",
    zh.roles.need.member,
  ],
  ["/skills", route("/skills", () => SkillsPage()), "member", zh.roles.need.member],
  [
    "/skills/x1",
    route("/skills/x1", () => SkillPage(params({ id: "x1" }))),
    "member",
    zh.roles.need.member,
  ],
  // Members read the plugins list (workspace nav spec §4.2), a plugin's package page and its
  // extension page (plugin package and extension spec §1 "Members"); enabling stays the org
  // admin's: below it the no-access state and no reads
  ["/plugins", route("/plugins", () => PluginsPage()), "member", zh.roles.need.member],
  [
    "/plugins/i1",
    route("/plugins/i1", () => PluginItemPage(params({ itemId: "i1" }))),
    "member",
    zh.roles.need.member,
  ],
  [
    "/plugins/extensions/web-search",
    route("/plugins/extensions/web-search", () =>
      DeploymentExtensionPage(params({ name: "web-search" })),
    ),
    "member",
    zh.roles.need.member,
  ],
  [
    "/plugins/i1/enable",
    route("/plugins/i1/enable", () => PluginEnablePage(params({ itemId: "i1" }))),
    "admin",
    zh.roles.need.admin,
  ],
  [
    "/trajectories",
    route("/trajectories", () => TrajectoriesPage({ searchParams: Promise.resolve({}) })),
    "member",
    zh.roles.need.member,
  ],
  [
    "/trajectories/cv1",
    route("/trajectories/cv1", () => TrajectoryPage(params({ conversationId: "cv1" }))),
    "member",
    zh.roles.need.member,
  ],
];

const noAccess = () =>
  document.querySelector('[data-template="StatusPage"][data-kind="no-access"]');

describe("NoAccess names the page by its nav label", () => {
  it.each([
    ["/channels", zh.nav.channels],
    ["/capabilities/models/model-fake", zh.capabilityEntry.models],
    ["/capabilities/web-tools", zh.capabilityEntry.webTools],
    ["/capabilities/context", zh.capabilityEntry.context],
    ["/settings/organization", zh.nav.settings],
    // New conversation has no nav message of its own: the head says no access
    ["/", zh.roles.noAccess.title],
    ["/p/example-board/board", zh.roles.noAccess.title],
  ])("%s → %s", (path, title) => {
    resetNavigation(path);
    renderPage(<NoAccess need="member" />, { locale: "zh", me: meAs("guest") });
    expect(screen.getByRole("heading", { level: 1, name: title })).toBeTruthy();
    const label = title === zh.roles.noAccess.title ? zh.roles.noAccess.thisPage : title;
    const reason = zh.roles.noAccess.description
      .replace("{page}", label)
      .replace("{role}", zh.roles.need.member);
    expect(screen.getByText(reason)).toBeTruthy();
  });
});

describe("a super admin who is only a member of the org has no plugin management", () => {
  // The kernel's org guard checks only the org role (no super admin bypass), so the UI gates the
  // same way: enabling is the no-access state with no reads; the package and extension pages are
  // a member's read-only views, which read no org admin's route
  const ADMIN_ONLY = [/\/plugin-installs/, /\/extensions\/[^/]+\/(overrides|directory)/];
  const surface = PAGES.filter(([path]) => path.startsWith("/plugins/"));
  for (const [path, Page, min] of surface) {
    const denied = min === "admin";
    it(`${path} · member + super admin → ${denied ? "no access, nothing loaded" : "read-only, no admin reads"}`, async () => {
      resetNavigation(path);
      if (!("route" in Page)) throw new Error(`${path} is a route page`);
      const { reads } = await runRoutePage(Page, meAs("member", true));
      if (denied) {
        expect(reads).toEqual([]);
        expect(noAccess()).toBeTruthy();
        await Promise.resolve();
        expect(calls).toEqual([]);
        return;
      }
      expect(noAccess()).toBeNull();
      expect(reads.length).toBeGreaterThan(0);
      expect([...reads, ...calls].filter((r) => ADMIN_ONLY.some((x) => x.test(r)))).toEqual([]);
    });
  }
});

describe("role gate: pages a role may not open", () => {
  for (const [path, Page, min, need] of PAGES) {
    for (const role of ROLES) {
      const denied = RANK[role] < RANK[min];
      it(`${path} · ${role} → ${denied ? "no access, nothing loaded" : "the page"}`, async () => {
        resetNavigation(path);
        if ("route" in Page) {
          const { reads } = await runRoutePage(Page, meAs(role));
          if (denied) {
            expect(reads).toEqual([]);
            expect(noAccess()).toBeTruthy();
            expect(document.querySelector('[data-part="status-need"]')?.textContent).toBe(
              `需要：${need}`,
            );
            await Promise.resolve();
            expect(calls).toEqual([]);
          } else {
            expect(noAccess()).toBeNull();
            // past the gate: the layout prefetched the page's data
            expect(reads.length).toBeGreaterThan(0);
          }
          return;
        }
        renderPage(<Page />, { locale: "zh", me: meAs(role) });
        if (denied) {
          expect(noAccess()).toBeTruthy();
          expect(screen.getByRole("heading", { level: 2, name: zh.roles.noAccess.title }));
          expect(document.querySelector('[data-part="status-need"]')?.textContent).toBe(
            `需要：${need}`,
          );
          expect(screen.getByText(zh.roles.noAccess.askOrg)).toBeTruthy();
          expect(screen.queryByRole("button", { name: zh.common.retry })).toBeNull();
          await Promise.resolve();
          expect(calls).toEqual([]);
        } else {
          expect(noAccess()).toBeNull();
          // the page really loads: it asks the kernel for its data
          await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
        }
      });
    }
  }
});

/** The `routes` body map as server routes (a `null` body is a 204). */
const served = (): Routes =>
  Object.fromEntries(
    Object.entries(routes).map(([k, body]) => [
      k,
      () => (body === null ? new Response(null, { status: 204 }) : reply(200, body)),
    ]),
  );

const AGENT = (id: string, owner = "someone") => ({
  id,
  orgId: "o1",
  visibility: "org",
  ownerAccountId: owner,
  currentVersion: 1,
  profile: {
    avatar: null,
    description: "",
    quickActions: [],
    updatedAt: "2026-11-04T10:00:00.000Z",
  },
  definition: { name: `Agent ${id}`, instructions: "", model: { provider: "p", model: "m" } },
  updatedAt: "2026-10-01T00:00:00Z",
});
const O = "/api/v1/orgs/o1";
/** What `/agents` reads besides the agents for members up: the members and the templates. */
const agentsPageReads = (): Record<string, unknown> => ({
  [`GET ${O}/members/directory`]: { members: [] },
  [`GET ${O}/agent-templates`]: { templates: [] },
  [`GET ${O}/components`]: { components: [] },
});

describe("role-dependent actions", () => {
  for (const role of ROLES) {
    const canCreate = role !== "guest";
    it(`/agents · ${role}: 新建 Agent ${canCreate ? "shown" : "hidden"}`, async () => {
      routes = { [`GET ${O}/agents`]: { agents: [] }, ...agentsPageReads() };
      resetNavigation("/agents");
      await renderRouteWithCache("/agents", served(), { locale: "zh", me: meAs(role) });
      await screen.findByText(zh.agents.empty);
      expect(screen.queryAllByRole("link", { name: zh.agents.new }).length > 0).toBe(canCreate);
    });
  }
});

const MODELS = {
  providers: [
    {
      provider: "p",
      models: [{ id: "m", label: "M", capabilities: {}, params: [] }],
    },
  ],
};
const NO_INVITES = { items: [], page: 1, size: 20, total: 0, totalCapped: false };
const MEMBERS = {
  page: 1,
  size: 20,
  total: 3,
  totalCapped: false,
  items: [
    {
      account: { id: "a1", displayName: "Grant", email: null },
      role: "admin",
      joinedAt: "2026-10-01T00:00:00Z",
      anonymous: false,
    },
    {
      account: { id: "a2", displayName: "Mia", email: null },
      role: "member",
      joinedAt: "2026-10-01T00:00:00Z",
      anonymous: false,
    },
    {
      account: { id: "anon", displayName: "Anonymous", email: null },
      role: "guest",
      joinedAt: "2026-10-01T00:00:00Z",
      anonymous: true,
    },
  ],
};

/** The agent head's ⋯ menu (更多操作): opens it and reads its items, then closes it. */
async function moreItems(): Promise<string[]> {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: zh.common.moreActions }));
  const items = (await screen.findAllByRole("menuitem")).map((i) => i.textContent ?? "");
  await user.keyboard("{Escape}");
  return items;
}
/** 更改所有者 from the agent head's ⋯ menu. */
async function changeOwner(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole("button", { name: zh.common.moreActions }));
  await user.click(await screen.findByRole("menuitem", { name: zh.agents.page.reassign }));
}

describe("agents: edit, read-only and 更改所有者", () => {
  const agentPage = async (
    role: OrgRole,
    owner: string,
    extra: Record<string, unknown> = {},
    search = "",
  ) => {
    routes = {
      [`GET ${O}/agents/x1`]: { agent: { ...AGENT("x1", owner), ...extra } },
      [`GET ${O}/models`]: MODELS,
      [`GET ${O}/connectors`]: { connectors: [] },
      [`GET ${O}/skills`]: { skills: [] },
      [`GET ${O}/agents/x1/skills`]: { skills: [] },
      [`GET ${O}/channels`]: { channels: [] },
      [`GET ${O}/members/directory`]: memberDirectory(MEMBERS.items),
      [`POST ${O}/agents/x1/owner`]: { agent: AGENT("x1", "a2") },
    };
    resetNavigation("/agents/x1");
    await renderRouteWithCache(
      `/agents/x1${search}`,
      { ...agentFormDefaults("x1"), ...served() },
      { locale: "zh", me: meAs(role) },
    );
  };

  for (const role of ROLES) {
    const edits = role === "admin" || role === "owner";
    it(`/agents/<id> of someone else · ${role}: ${edits ? "the form" : "read-only"}`, async () => {
      // the read-only sections: the model shows without the providers list
      await agentPage(role, "someone", {}, edits ? "" : "?s=model");
      if (edits) {
        expect(await screen.findByRole("textbox", { name: zh.agents.form.nameLabel })).toBeTruthy();
        // 运行记录, 更改所有者 and 另存为模板 sit in the head's ⋯ menu beside 开始对话
        expect(await moreItems()).toEqual([
          zh.agents.runHistory,
          zh.agents.page.reassign,
          zh.agents.saveAs.action,
        ]);
      } else {
        expect(await screen.findByText("p / m")).toBeTruthy();
        expect(screen.queryByRole("button", { name: zh.agents.form.submit })).toBeNull();
        expect(screen.queryByRole("button", { name: zh.common.moreActions })).toBeNull();
        expect(screen.queryByText(zh.agents.page.reassign)).toBeNull();
      }
    });
  }

  it("a member who owns the agent edits it, without 更改所有者 (运行记录 alone is a button)", async () => {
    await agentPage("member", "a1");
    expect(await screen.findByRole("textbox", { name: zh.agents.form.nameLabel })).toBeTruthy();
    // no menu of one: the lone 运行记录 stays a button
    expect(screen.queryByRole("button", { name: zh.common.moreActions })).toBeNull();
    expect(screen.getByRole("link", { name: zh.agents.runHistory })).toBeTruthy();
    expect(screen.queryByText(zh.agents.page.reassign)).toBeNull();
    expect(screen.queryByText(zh.agents.saveAs.action)).toBeNull();
  });

  it("a guest who still owns an agent cannot edit it (agents.create is member up)", async () => {
    await agentPage("guest", "a1");
    expect(await screen.findByText(zh.agents.readOnly)).toBeTruthy();
  });

  it("an admin changes the owner: picks a member (no anonymous guests) and posts it", async () => {
    await agentPage("admin", "someone");
    const user = userEvent.setup();
    await changeOwner(user);
    const dialog = await screen.findByRole("dialog", { name: zh.agents.reassign.title });
    const select = await within(dialog).findByRole("combobox", { name: zh.agents.reassign.owner });
    expect(within(select).queryByRole("option", { name: /Anonymous/ })).toBeNull();
    await pickOption(select, "a2", user);
    await user.click(within(dialog).getByRole("button", { name: zh.agents.reassign.submit }));
    await vi.waitFor(() => expect(calls).toContain(`POST ${O}/agents/x1/owner`));
    expect(await screen.findByText(zh.agents.reassign.done)).toBeTruthy();
    // the agent is read again (and the agents list, when it is cached)
    await vi.waitFor(() =>
      expect(calls.slice(calls.indexOf(`POST ${O}/agents/x1/owner`))).toContain(
        `GET ${O}/agents/x1`,
      ),
    );
  });

  it("an agent that needs reassignment can be confirmed to its current owner", async () => {
    await agentPage("admin", "a2", { needsReassignment: true });
    const user = userEvent.setup();
    await changeOwner(user);
    const dialog = await screen.findByRole("dialog", { name: zh.agents.reassign.title });
    await within(dialog).findByRole("combobox", { name: zh.agents.reassign.owner });
    const submit = within(dialog).getByRole("button", { name: zh.agents.reassign.submit });
    expect(submit).toHaveProperty("disabled", false);
    await user.click(submit);
    await vi.waitFor(() => expect(calls).toContain(`POST ${O}/agents/x1/owner`));
  });

  it("without needsReassignment the current owner is not a change", async () => {
    await agentPage("admin", "a2");
    const user = userEvent.setup();
    await changeOwner(user);
    const dialog = await screen.findByRole("dialog", { name: zh.agents.reassign.title });
    await within(dialog).findByRole("combobox", { name: zh.agents.reassign.owner });
    expect(within(dialog).getByRole("button", { name: zh.agents.reassign.submit })).toHaveProperty(
      "disabled",
      true,
    );
  });

  // The card's ⋯ (ruling P4-16 as amended): 设置 for whoever may change it, 运行记录 for org admins
  // and a member owner; the owner is changed on the agent page only, never from the list
  // (acceptance item P), for any role. A menu of one is a second button.
  const cardCases: [OrgRole, string, string[]][] = [
    ["guest", "someone", []],
    ["member", "someone", []],
    ["member", "a1", [zh.agents.settings, zh.agents.runHistory]],
    ["admin", "someone", [zh.agents.settings, zh.agents.runHistory]],
    ["owner", "someone", [zh.agents.settings, zh.agents.runHistory]],
  ];
  for (const [role, owner, items] of cardCases) {
    it(`agent card · ${role}${owner === "a1" ? " (its owner)" : ""}: 开始会话, the card opens the agent, ⋯ ${items.length === 0 ? "none" : items.join(" / ")}`, async () => {
      routes = { [`GET ${O}/agents`]: { agents: [AGENT("ag1", owner)] }, ...agentsPageReads() };
      resetNavigation("/agents");
      await renderRouteWithCache("/agents", served(), { locale: "zh", me: meAs(role) });
      const card = (await screen.findByText("Agent ag1")).closest("li") as HTMLElement;
      // the whole card opens the agent's page (read-only for whoever may only use it)
      expect(within(card).getByRole("link", { name: "Agent ag1" }).getAttribute("href")).toBe(
        "/agents/ag1",
      );
      expect(within(card).getByRole("link", { name: zh.agents.chat }).getAttribute("href")).toBe(
        "/?agent=ag1",
      );
      const more = within(card).queryByRole("button", { name: "更多操作" });
      if (items.length === 0) {
        expect(more).toBeNull();
        expect(within(card).queryAllByRole("button")).toEqual([]);
        return;
      }
      const user = userEvent.setup();
      await user.click(more as HTMLElement);
      const menu = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
      // the leading items; 另存为模板 (org admins) may follow them
      expect(menu.slice(0, items.length)).toEqual(items);
      expect(screen.queryByRole("menuitem", { name: zh.agents.page.reassign })).toBeNull();
      await user.keyboard("{Escape}");
    });
  }

  for (const role of ROLES) {
    const member = role !== "guest";
    it(`/agents · ${role}: ${member ? "the tabs 智能体 / 模板" : "the agents only, no tabs (guests cannot create)"}`, async () => {
      routes = { [`GET ${O}/agents`]: { agents: [AGENT("ag1")] }, ...agentsPageReads() };
      resetNavigation("/agents?tab=templates");
      await renderRouteWithCache("/agents?tab=templates", served(), {
        locale: "zh",
        me: meAs(role),
      });
      if (member) {
        expect(await screen.findByRole("tab", { name: /模板/ })).toBeTruthy();
        expect(screen.getByRole("tab", { name: /模板/ }).getAttribute("aria-selected")).toBe(
          "true",
        );
        expect(await screen.findByText(zh.agents.templates.empty)).toBeTruthy();
      } else {
        // the address asks for the templates, a guest gets the agents
        expect(await screen.findByText("Agent ag1")).toBeTruthy();
        expect(screen.queryByRole("tab")).toBeNull();
        expect(calls.some((c) => c.includes("/agent-templates"))).toBe(false);
      }
    });
  }
});

describe("trajectories: only the tabs the role can use", () => {
  for (const role of ["member", "admin", "owner"] as const) {
    const admin = role !== "member";
    it(`/trajectories · ${role}: ${admin ? "评测集 · 运行记录 tabs" : "运行记录 only"}`, async () => {
      routes = {
        [`GET ${O}/agents`]: { agents: [] },
        [`GET ${O}/trajectories`]: {
          items: [],
          page: 1,
          size: 20,
          total: 0,
          totalCapped: false,
          asOf: "2026-10-01T00:00:00.000Z",
          newer: 0,
        },
      };
      resetNavigation("/trajectories");
      await renderRouteWithCache("/trajectories", served(), { locale: "zh", me: meAs(role) });
      const h1 = screen.getByRole("heading", { level: 1 });
      expect(h1.textContent).toBe(admin ? zh.trajectories.title : zh.trajectories.tabs.runs);
      expect(screen.queryByRole("link", { name: new RegExp(zh.evals.tabs.sets) }) !== null).toBe(
        admin,
      );
    });
  }
});

describe("read-only pages say why (R3)", () => {
  for (const role of ["member", "admin"] as const) {
    it(`/settings/members · ${role}: ${role === "member" ? "a read-only line" : "no line"}`, async () => {
      routes = { [`GET ${O}/members`]: MEMBERS, [`GET ${O}/invitations`]: NO_INVITES };
      resetNavigation("/settings/members");
      await renderRouteWithCache("/settings/members", served(), { locale: "zh", me: meAs(role) });
      await screen.findByText("Mia");
      const line = zh.roles.readOnly.replace("{role}", zh.members.roles.member);
      expect(screen.queryByText(line) !== null).toBe(role === "member");
    });
  }
});
