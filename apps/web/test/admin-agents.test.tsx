// The admin console's 智能体 tab (spec 2026-11-10-admin-agents-connectors §3.2, §3.3, §5): every
// org's agents with the org filter and the name search, the read-only detail with 转移所有者 and
// 删除, and the admin item queries both kinds share (the connector ones are Task 6's pages).
import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ADMIN_PAGES } from "../src/components/admin-nav";
import { SEARCH_DEBOUNCE_MS } from "../src/components/paged-table";
import { activeAdminOf } from "../src/components/shell/nav";
import { APP_PAGES } from "../src/components/shell/path";
import { adminAvatarValue } from "../src/lib/admin-items";
import {
  adminAgentQuery,
  adminAgentsQuery,
  adminConnectorQuery,
  adminConnectorsQuery,
  adminOrgMembersQuery,
} from "../src/lib/query/admin-items";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, kernelPage, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { personAvatarSrc, personInitial } from "./support/person";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { optionLabels, pickOption } from "./support/select";
import { expectNoFirstPaintFetch, type Routes } from "./support/server";
import { stubInView, stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const A = en.adminItems.agents;
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const T = "2026-11-06T00:00:00.000Z";
const NOT_ADMIN = { ...ME, account: { ...ME.account, isSuperAdmin: false } };

const ORGS = kernelPage(
  [
    { id: "o1", slug: "acme", name: "Acme", memberCount: 3, createdAt: T },
    { id: "o2", slug: "beta", name: "Beta", memberCount: 4, createdAt: T },
  ],
  { limitDefaults: {} },
);

const row = (over: Record<string, unknown> = {}) => ({
  id: "ag1",
  orgId: "o1",
  orgName: "Acme",
  name: "Researcher",
  avatar: { kind: "preset", id: "capybara" },
  ownerAccountId: "u1",
  ownerName: "Grant",
  ownerAvatarUrl: "/api/v1/accounts/u1/avatar?v=abc123",
  needsReassignment: true,
  visibility: "private",
  createdFrom: { templateId: "t1", name: "research-kit" },
  skillsOff: 2,
  updatedAt: T,
  ...over,
});
const ROWS = [
  row(),
  row({
    id: "ag2",
    orgId: "o2",
    orgName: "Beta",
    name: "Writer",
    avatar: { kind: "upload", uploadId: "up1" },
    ownerAccountId: "u2",
    ownerName: "Lin",
    ownerAvatarUrl: null,
    needsReassignment: false,
    visibility: "members",
    createdFrom: null,
    skillsOff: 0,
  }),
];
const DETAIL = {
  ...row(),
  profile: {
    description: "Finds and reads papers.",
    quickActions: [{ label: "Summarize" }, { label: "Find papers" }],
  },
  memberIds: null,
  definition: {
    name: "Researcher",
    instructions: "You research things.\nAlways cite your sources.",
    model: { provider: "openai-compatible", model: "deepseek-chat" },
    fallback: null,
    modelParams: { effort: "high" },
    disabledSkills: [{ kind: "plugin", plugin: "docs", skills: "all" }],
    subagents: { general: true, agents: [{ agentId: "ag2", as: "writer", description: "Writes" }] },
    pendingConnectors: [{ key: "gh", label: "GitHub", source: { template: "ct1" } }],
  },
  versions: 3,
  createdAt: T,
  skills: [
    { id: "sk2", name: "my-notes", scope: "agent" },
    { id: "sk1", name: "web-research", scope: "org" },
  ],
  connectors: [
    { id: "c1", name: "Jira", slug: "jira", status: "disabled", setup: "ready", icon: null },
    {
      id: "c2",
      name: "Slack",
      slug: "slack",
      status: "active",
      setup: "ready",
      icon: "/api/v1/admin/catalog/items/i1/icon?v=1.0.0",
    },
    { id: "c3", name: "Wiki", slug: "wiki", status: "active", setup: "needs_config", icon: null },
  ],
};
const MEMBERS = {
  members: [
    {
      account: {
        id: "u1",
        displayName: "Grant",
        email: null,
        avatarUrl: "/api/v1/accounts/u1/avatar?v=abc123",
      },
      role: "owner",
      joinedAt: T,
      anonymous: false,
    },
    {
      account: { id: "u3", displayName: "Mia", email: "mia@acme.test", avatarUrl: null },
      role: "member",
      joinedAt: T,
      anonymous: false,
    },
    {
      account: { id: "g1", displayName: "Anonymous guest", email: null, avatarUrl: null },
      role: "guest",
      joinedAt: T,
      anonymous: true,
    },
  ],
};

const LIST = "/api/v1/admin/agents";
const base: Routes = {
  "GET /api/v1/admin/orgs/directory": () => json(200, { orgs: ORGS.items }),
  [`GET ${LIST}`]: () => json(200, kernelPage(ROWS)),
  [`GET ${LIST}/ag1`]: () => json(200, { agent: DETAIL }),
  "GET /api/v1/admin/orgs/o1/members": () => json(200, MEMBERS),
};

beforeEach(() => {
  resetNavigation("/admin/agents");
  window.history.replaceState(null, "", "/admin/agents");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A first load of `path` against `base` plus `routes`; the browser's reads are returned. */
async function open(path: string, routes: Routes = {}) {
  window.history.replaceState(null, "", path);
  const all = { ...base, ...routes };
  const calls = stubApi(all);
  const view = await renderRouteWithCache(path, all);
  return { ...view, calls };
}

describe("/admin/agents", () => {
  it("lists name, org, owner with 待重新指派, visibility, template and updated; no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/agents", base);
    const table = await screen.findByRole("table", { name: A.listLabel });
    expect(browser).toEqual([]);
    const first = within(table).getByText("Researcher").closest("tr") as HTMLElement;
    expect(within(first).getByText("Acme")).toBeTruthy();
    expect(within(first).getByText("Grant")).toBeTruthy();
    expect(personAvatarSrc(first)).toBe("/api/v1/accounts/u1/avatar?v=abc123");
    const lin = within(table).getByText("Writer").closest("tr") as HTMLElement;
    expect(personAvatarSrc(lin)).toBeNull();
    expect(personInitial(lin)).toBe("L");
    expect(within(first).getByText(A.needsReassignment)).toBeTruthy();
    expect(within(first).getByText(A.visibility.private)).toBeTruthy();
    expect(within(first).getByText("research-kit")).toBeTruthy();
    // how many skills on in its org it turns off
    expect(within(first).getByText("2")).toBeTruthy();
    expect(first.querySelector("time")).not.toBeNull();
    // the avatar: a preset as itself, an upload (org-scoped) as the initial
    expect(first.querySelector('[data-part="avatar"]')?.getAttribute("data-kind")).toBe("preset");
    const second = within(table).getByText("Writer").closest("tr") as HTMLElement;
    expect(second.querySelector('[data-part="avatar"]')?.getAttribute("data-kind")).toBe("initial");
    expect(within(second).queryByText(A.needsReassignment)).toBeNull();
    expect(within(second).getByText(A.visibility.members)).toBeTruthy();
    // the header tabs: 智能体 active, 模板 a link
    const items = screen.getByRole("link", { name: en.adminItems.tabs.agents });
    expect([items.getAttribute("href"), items.getAttribute("aria-current")]).toEqual([
      "/admin/agents",
      "page",
    ]);
    expect(
      screen.getByRole("link", { name: en.adminItems.tabs.templates }).getAttribute("href"),
    ).toBe("/admin/agents/templates");
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(zh.adminItems.agents.needsReassignment).toBe("待重新指派");
    expect(zh.adminItems.agents.visibility).toEqual({
      private: "私有",
      org: "组织",
      members: "指定成员",
    });
  });

  it("a row opens the agent's detail", async () => {
    await open("/admin/agents");
    const user = userEvent.setup();
    await user.click(await screen.findByText("Writer"));
    expect(router.push).toHaveBeenCalledWith("/admin/agents/ag2");
  });

  it("the org filter sits in the filter row: unlabelled, named for assistive tech, read on page 1", async () => {
    const { calls } = await open("/admin/agents?page=2&asOf=x");
    const user = userEvent.setup();
    const org = await screen.findByRole("combobox", { name: A.filters.org });
    // the filter row's select draws no visible label of its own
    expect(screen.queryByText(A.filters.org, { selector: "label" })).toBeNull();
    expect(org.textContent).toContain(A.filters.allOrgs);
    expect(screen.queryByRole("button", { name: en.common.paging.clearFilters })).toBeNull();
    await pickOption(org, "o2", user);
    // back to page 1, the snapshot dropped
    expect(window.location.search).toBe("?orgId=o2");
    await waitFor(() =>
      expect(calls.map((c) => c.url)).toContain(`${LIST}?page=1&size=20&orgId=o2`),
    );
    expect(screen.getByRole("button", { name: en.common.paging.clearFilters })).toBeTruthy();
    expect(zh.common.paging.clearFilters).toBe("清除筛选");
  });

  it("the head's search writes the address after typing stops, on page 1", async () => {
    const { calls } = await open("/admin/agents?orgId=o2&page=3");
    // The search waits for typing to stop: fake timers run that wait, so load cannot outlast it
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.type(screen.getByRole("searchbox", { name: A.search }), "res");
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
      await waitFor(() => expect(window.location.search).toBe("?orgId=o2&q=res"));
      await waitFor(() =>
        expect(calls.map((c) => c.url)).toContain(`${LIST}?page=1&size=20&orgId=o2&q=res`),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("Clear filters drops every filter and the search", async () => {
    await open("/admin/agents?orgId=o1&q=wri&page=2");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: en.common.paging.clearFilters }));
    expect(window.location.search).toBe("");
    expect((screen.getByRole("searchbox", { name: A.search }) as HTMLInputElement).value).toBe("");
  });

  it("returns keyboard focus to search when the no-results button disappears", async () => {
    await open("/admin/agents?q=absent", {
      [`GET ${LIST}`]: () => json(200, kernelPage([])),
    });
    const empty = (await screen.findByText(A.noMatch)).closest<HTMLElement>(
      '[data-empty="no-results"]',
    );
    if (!empty) throw new Error("Missing no-results panel");
    const clear = within(empty).getByRole("button", { name: en.common.paging.clearFilters });
    clear.focus();
    const matches = clear.matches.bind(clear);
    vi.spyOn(clear, "matches").mockImplementation((s) => s === ":focus-visible" || matches(s));
    await userEvent.setup().keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: A.search }));
  });

  it("a filtered first load reads that filter on the server", async () => {
    window.history.replaceState(null, "", "/admin/agents?orgId=o1&q=wri");
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/admin/agents?orgId=o1&q=wri", base);
    expect(browser).toEqual([]);
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=1&size=20&orgId=o1&q=wri`);
  });

  it("the address's page and size are read on the server: the first paint makes no browser read", async () => {
    window.history.replaceState(null, "", "/admin/agents?page=2&size=50");
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/admin/agents?page=2&size=50", {
      ...base,
      [`GET ${LIST}`]: () => json(200, kernelPage([ROWS[1]], { page: 2, size: 50, total: 51 })),
    });
    expect(browser).toEqual([]);
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=2&size=50`);
    expect(await screen.findByText("Writer")).toBeTruthy();
    expect(screen.getByText("51")).toBeTruthy();
  });

  it("Next reads page 2 and writes it to the address (no snapshot)", async () => {
    const { calls } = await open("/admin/agents", {
      [`GET ${LIST}`]: (c) =>
        c.url.includes("page=2")
          ? json(200, kernelPage([ROWS[1]], { page: 2, total: 21 }))
          : json(200, kernelPage([ROWS[0]], { total: 21 })),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /next/i }));
    expect(await screen.findByText("Writer")).toBeTruthy();
    expect(window.location.search).toBe("?page=2");
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=2&size=20`);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("compact: the next page is read from the list's end, no pagination", async () => {
    stubWindowWidth(390);
    stubInView();
    const { calls } = await open("/admin/agents", {
      [`GET ${LIST}`]: (c) =>
        c.url.includes("page=2")
          ? json(200, kernelPage([ROWS[1]], { page: 2, total: 21 }))
          : json(200, kernelPage([ROWS[0]], { total: 21 })),
    });
    expect(await screen.findByText("Writer")).toBeTruthy();
    expect(screen.getByText("Researcher")).toBeTruthy();
    expect(calls.map((c) => c.url)).toContain(`${LIST}?page=2&size=20`);
    expect(screen.queryByRole("navigation", { name: "Pagination" })).toBeNull();
    // appending leaves the address alone
    expect(window.location.search).toBe("");
  });

  it("compact: a failed next page shows Retry, which reads it again", async () => {
    stubWindowWidth(390);
    stubInView();
    let fail = true;
    await open("/admin/agents", {
      [`GET ${LIST}`]: (c) => {
        if (!c.url.includes("page=2")) return json(200, kernelPage([ROWS[0]], { total: 21 }));
        return fail
          ? json(500, { error: { code: "internal", message: "boom" } })
          : json(200, kernelPage([ROWS[1]], { page: 2, total: 21 }));
      },
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("Writer")).toBeNull();
    fail = false;
    await userEvent.setup().click(retry);
    expect(await screen.findByText("Writer")).toBeTruthy();
  });

  it("an invalidation reads the page shown again", async () => {
    let rows: unknown[] = ROWS;
    const { client } = await open("/admin/agents", {
      [`GET ${LIST}`]: () => json(200, kernelPage(rows)),
    });
    expect(await screen.findByText("Writer")).toBeTruthy();
    // Writer is deleted elsewhere; the list is invalidated
    rows = [ROWS[0]];
    await act(() => client.invalidateQueries({ queryKey: keys.deployment().adminAgentsAll() }));
    await waitFor(() => expect(screen.queryByText("Writer")).toBeNull());
    expect(screen.getByText("Researcher")).toBeTruthy();
  });

  it("empty: no org has created an agent yet", async () => {
    await open("/admin/agents", { [`GET ${LIST}`]: () => json(200, kernelPage([])) });
    expect(await screen.findByText(A.empty)).toBeTruthy();
    expect(zh.adminItems.agents.empty).toBe("还没有组织创建智能体");
  });

  it("an empty cache shows the table's loading state, then the rows", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/admin/agents", {
      ...base,
      [`GET ${LIST}`]: async () => {
        await gate;
        return json(200, kernelPage(ROWS));
      },
    });
    await vi.waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
    await act(async () => release());
    expect(await screen.findByText("Researcher")).toBeTruthy();
  });

  it("a non super admin gets no access and no admin read", async () => {
    const calls = stubApi({});
    await renderRouteWithCache("/admin/agents", base, { me: NOT_ADMIN });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    expect(calls).toEqual([]);
  });
});

describe("/admin/agents/[id]", () => {
  it("shows the facts, the full instructions and the quick action labels; no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/admin/agents/ag1", base);
    expect(await screen.findByRole("heading", { level: 1, name: "Researcher" })).toBeTruthy();
    expect(browser).toEqual([]);
    expect(template("DetailPage")).not.toBeNull();
    const body = document.body.textContent ?? "";
    expect(body).toContain("You research things.");
    expect(body).toContain("Always cite your sources.");
    expect(screen.getByText("Summarize")).toBeTruthy();
    expect(screen.getByText("Find papers")).toBeTruthy();
    expect(screen.getByText("Finds and reads papers.")).toBeTruthy();
    expect(screen.getByText("Acme")).toBeTruthy();
    expect(screen.getByText(A.needsReassignment)).toBeTruthy();
    expect(screen.getByText(A.visibility.private)).toBeTruthy();
    expect(screen.getByText("research-kit")).toBeTruthy();
    const skills = screen.getByRole("region", { name: A.detail.sections.skills });
    expect(within(skills).getByText("Closed skills · 2")).toBeTruthy();
    expect(within(skills).getByRole("heading", { name: A.detail.skillScope.org })).toBeTruthy();
    expect(within(skills).getByRole("heading", { name: A.detail.skillScope.agent })).toBeTruthy();
    expect(within(skills).getByText("my-notes")).toBeTruthy();
    expect(within(skills).getByText("web-research")).toBeTruthy();
    const connectors = screen.getByRole("list", { name: A.detail.sections.connectors });
    const connectorText = within(connectors)
      .getAllByRole("listitem")
      .map((r) => r.textContent ?? "");
    expect(connectorText[0]).toContain("Jira");
    expect(connectorText[0]).toContain(A.detail.connectorStatus.disabled);
    expect(connectorText[1]).toContain("Slack");
    expect(connectorText[1]).toContain(A.detail.connectorStatus.active);
    // the pending connector stays in its own list
    const pending = screen.getByRole("list", { name: A.detail.sections.pending });
    expect(within(pending).getByText("GitHub")).toBeTruthy();
    expect(within(connectors).queryByText("GitHub")).toBeNull();
    expect(screen.getByText("writer")).toBeTruthy();
    expect(screen.getByRole("button", { name: A.actions.transfer })).toBeTruthy();
    expect(screen.getByRole("button", { name: A.actions.delete }).dataset.variant).toBe("danger");
    // the path links back to the list
    expect(screen.getByRole("link", { name: en.path.admin.agents }).getAttribute("href")).toBe(
      "/admin/agents",
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    // an agent's owner is its 所有者 in zh (maintainer decision V, messages-parity.test.ts)
    expect(zh.adminItems.agents.actions).toEqual({ transfer: "转移所有者", delete: "删除" });
  });

  it("connector rows: the icon (else the initial), the name linking to its admin detail, the slug and a warn state", async () => {
    await renderRouteWithCache("/admin/agents/ag1", base);
    const connectors = await screen.findByRole("list", { name: A.detail.sections.connectors });
    const [jira, slack, wiki] = within(connectors).getAllByRole("listitem") as HTMLElement[];
    for (const [r, id, name] of [
      [jira, "c1", "Jira"],
      [slack, "c2", "Slack"],
      [wiki, "c3", "Wiki"],
    ] as const) {
      expect(
        within(r as HTMLElement)
          .getByRole("link", { name })
          .getAttribute("href"),
      ).toBe(`/admin/connectors/${id}`);
    }
    // the slug on the title's line, in the mono id style
    expect(within(slack as HTMLElement).getByText("slack").dataset.part).toBe("item-list-code");
    // the icon the kernel resolved; without one the initial stands in
    expect(slack?.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/admin/catalog/items/i1/icon?v=1.0.0",
    );
    expect(jira?.querySelector("img")).toBeNull();
    expect(within(jira as HTMLElement).getByText("J")).toBeTruthy();
    // active plain; disabled and needs-config in warn
    const state = (r: HTMLElement | undefined, label: string) =>
      within(r as HTMLElement).getByText(label).dataset.tone;
    expect(state(slack, A.detail.connectorStatus.active)).toBe("default");
    expect(state(jira, A.detail.connectorStatus.disabled)).toBe("warn");
    expect(state(wiki, A.detail.connectorStatus.needsConfig)).toBe("warn");
    // the pending connectors and the sub-agents draw the same rows; another agent links to its page
    const pending = screen.getByRole("list", { name: A.detail.sections.pending });
    expect(within(pending).getByText("ct1").dataset.part).toBe("item-list-code");
    const sub = screen.getByRole("list", { name: A.detail.sections.subagents });
    expect(within(sub).getByRole("link", { name: "writer" }).getAttribute("href")).toBe(
      "/admin/agents/ag2",
    );
    expect(within(sub).getByText(A.detail.subagents.on)).toBeTruthy();
  });

  it("folds long instructions and more than eight skills and uses one-line empty states", async () => {
    const instructions = Array.from({ length: 9 }, (_, i) => `Instruction ${i + 1}`).join("\n");
    const skills = Array.from({ length: 17 }, (_, i) => ({
      id: `skill-${i}`,
      name: `Skill ${i + 1}`,
      scope: i < 14 ? "org" : "agent",
    }));
    await open("/admin/agents/ag1", {
      [`GET ${LIST}/ag1`]: () =>
        json(200, {
          agent: {
            ...DETAIL,
            profile: { ...DETAIL.profile, quickActions: [] },
            definition: { ...DETAIL.definition, instructions, subagents: undefined },
            skills,
          },
        }),
    });
    const user = userEvent.setup();
    expect(screen.queryByText("Skill 9")).toBeNull();
    expect(screen.getByText("Skill 8")).toBeTruthy();
    expect(screen.queryByText(/Instruction 9/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show 9 more skills" }));
    await user.click(screen.getByRole("button", { name: "Show full instructions" }));
    expect(screen.getByText("Skill 17")).toBeTruthy();
    expect(screen.getByText(/Instruction 9/)).toBeTruthy();
    for (const message of [A.detail.quickActionsEmpty, A.detail.subagentsNone]) {
      expect(screen.getByText(message).dataset.part).toBe("content-section-empty");
    }
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("a missing agent is the not-found state", async () => {
    await open("/admin/agents/nope", {
      [`GET ${LIST}/nope`]: () =>
        json(404, { error: { code: "agent.not_found", message: "Agent not found" } }),
    });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("404");
  });

  it("转移所有者 lists the org's members without anonymous guests and posts { accountId }", async () => {
    let detail = DETAIL;
    const { calls } = await open("/admin/agents/ag1", {
      [`GET ${LIST}/ag1`]: () => json(200, { agent: detail }),
      [`POST ${LIST}/ag1/owner`]: () => {
        detail = { ...DETAIL, ownerAccountId: "u3", ownerName: "Mia", needsReassignment: false };
        return json(200, { agent: detail });
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: A.actions.transfer }));
    const dialog = await screen.findByRole("dialog", { name: A.transfer.title });
    const select = await within(dialog).findByRole("combobox", { name: A.transfer.owner });
    // each option leads with the member's circle: an image (no text) or the initial
    expect(await optionLabels(select, user)).toEqual(["Grant", "MMia · mia@acme.test"]);
    await pickOption(select, "u3", user);
    await user.click(within(dialog).getByRole("button", { name: A.transfer.submit }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const post = calls.find((c) => c.method === "POST");
    expect(bodyOf(post)).toEqual({ accountId: "u3" });
    // the detail is read again (invalidated) and shows the new owner
    expect(await screen.findByText("Mia")).toBeTruthy();
    expect(screen.queryByText(A.needsReassignment)).toBeNull();
  });

  it("删除 names the org and the owner, deletes and goes back to the list", async () => {
    const { calls } = await open("/admin/agents/ag1", {
      [`DELETE ${LIST}/ag1`]: () => new Response(null, { status: 204 }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: A.actions.delete }));
    const dialog = await screen.findByRole("dialog", {
      name: fill(A.delete.title, { name: "Researcher" }),
    });
    expect(dialog.textContent).toContain(fill(A.delete.hint, { org: "Acme", owner: "Grant" }));
    await user.click(within(dialog).getByRole("button", { name: A.delete.confirm }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/admin/agents"));
    expect(calls.some((c) => c.method === "DELETE" && c.url === `${LIST}/ag1`)).toBe(true);
  });
});

describe("admin item queries", () => {
  it("the admin console draws a theme avatar as an image", () => {
    const url = "/api/v1/themes/th1/1.0.0/assets/avatars%2Fmascot.png";
    expect(
      adminAvatarValue({
        kind: "theme",
        themeId: "th1",
        version: "1.0.0",
        preset: "mascot",
        file: "avatars/mascot.png",
        url,
      }),
    ).toEqual({ kind: "image", src: url });
  });

  it("agent keys and URLs: each page and filter its own entry", async () => {
    const calls = stubApi({
      [`GET ${LIST}`]: () => json(200, kernelPage([])),
      [`GET ${LIST}/ag1`]: () => json(200, { agent: DETAIL }),
      "GET /api/v1/admin/orgs/o1/members": () => json(200, MEMBERS),
    });
    const d = keys.deployment();
    const args = { page: 2, size: 50 as const, filters: { orgId: "o1", q: " res " } };
    const q = adminAgentsQuery(args);
    expect(q.queryKey).toEqual(d.adminAgents(args));
    expect(q.queryKey.slice(0, d.adminAgentsAll().length)).toEqual(d.adminAgentsAll());
    await (q.queryFn as () => Promise<unknown>)();
    expect(calls.at(-1)?.url).toBe(`${LIST}?page=2&size=50&orgId=o1&q=res`);
    await (
      adminAgentsQuery({ page: 1, size: 20, filters: { orgId: "", q: "" } })
        .queryFn as () => Promise<unknown>
    )();
    expect(calls.at(-1)?.url).toBe(`${LIST}?page=1&size=20`);
    expect(await (adminAgentQuery("ag1").queryFn as () => Promise<unknown>)()).toEqual(DETAIL);
    await (adminOrgMembersQuery("o1").queryFn as () => Promise<unknown>)();
    expect(calls.at(-1)?.url).toBe("/api/v1/admin/orgs/o1/members");
  });

  it("connector keys and URLs: page, org, status, search (an unknown status is no filter)", async () => {
    const C = "/api/v1/admin/connectors";
    const calls = stubApi({
      [`GET ${C}`]: () => json(200, kernelPage([])),
      [`GET ${C}/c1`]: () => json(200, { connector: { id: "c1" } }),
    });
    const d = keys.deployment();
    const args = {
      page: 3,
      size: 20 as const,
      filters: { orgId: "o2", status: "disabled", q: "gh " },
    };
    const q = adminConnectorsQuery(args);
    expect(q.queryKey).toEqual(d.adminConnectors(args));
    expect(q.queryKey.slice(0, d.adminConnectorsAll().length)).toEqual(d.adminConnectorsAll());
    await (q.queryFn as () => Promise<unknown>)();
    expect(calls.at(-1)?.url).toBe(`${C}?page=3&size=20&orgId=o2&status=disabled&q=gh`);
    await (
      adminConnectorsQuery({ page: 1, size: 20, filters: { orgId: "", status: "bogus", q: "" } })
        .queryFn as () => Promise<unknown>
    )();
    expect(calls.at(-1)?.url).toBe(`${C}?page=1&size=20`);
    expect(adminConnectorQuery("c1").queryKey).toEqual(d.adminConnector("c1"));
    expect(await (adminConnectorQuery("c1").queryFn as () => Promise<unknown>)()).toEqual({
      id: "c1",
    });
  });
});

describe("admin nav and paths", () => {
  it("highlights 智能体 on the list, its detail and the template pages", () => {
    for (const p of [
      "/admin/agents",
      "/admin/agents/ag1",
      "/admin/agents/templates",
      "/admin/agents/templates/a1",
    ]) {
      expect(activeAdminOf(p, [...ADMIN_PAGES])).toBe("agents");
    }
  });

  it("the agent pages are app pages (path segments link to them)", () => {
    expect(APP_PAGES).toContain("/admin/agents");
    expect(APP_PAGES).toContain("/admin/agents/[id]");
  });
});
