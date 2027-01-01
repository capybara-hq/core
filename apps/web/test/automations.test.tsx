import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { NetworkAccessSection } from "../src/components/automation-form/GrantsSections";
import type { Me } from "../src/lib/session";
import {
  bodyOf,
  json,
  kernelPage,
  lastStubRoutes,
  memberDirectory,
  noContent,
  stubApi,
} from "./support/api";
import { enter } from "./support/input";
import { resetNavigation, router } from "./support/navigation";
import { grantRoutes } from "./support/owner";
import { personAvatarSrc } from "./support/person";
import { preloadRoute, renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME, renderPage } from "./support/render";
import { pickOption } from "./support/select";
import { expectNoFirstPaintFetch } from "./support/server";
import { expectTimeZoneHydration } from "./support/time-zone-hydration";
import { stubWindowWidth } from "./support/width";

// `/automations` reads the remembered view's cookie (calendar spec §4.1): none here, the list.
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ORG = "/api/v1/orgs/o1";
const BASE = `${ORG}/automations`;
const T = "2026-11-11T08:00:00.000Z";
const E = en.automations;
const Z = zh.automations;

const asRole = (role: "owner" | "admin" | "member" | "guest"): Me => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});

const AGENT = {
  id: "ag1",
  orgId: "o1",
  ownerAccountId: "a1",
  visibility: "org",
  currentVersion: 1,
  definition: {
    name: "Helper",
    instructions: "Be helpful.",
    model: { provider: "model-fake", model: "fake-1" },
    fallback: null,
  },
  updatedAt: T,
};
const MODELS = {
  providers: [
    {
      provider: "model-fake",
      models: [{ id: "fake-1", displayName: "Fake 1", parameters: [] }],
    },
  ],
};

const task = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  orgId: "o1",
  accountId: "a1",
  agentId: "ag1",
  name: "Daily report",
  prompt: "Summarize yesterday.",
  trigger: { kind: "cron", expr: "0 9 * * 1-5", timeZone: "Asia/Shanghai" },
  mode: "new",
  conversationId: null,
  chat: null,
  model: null,
  effort: null,
  deviceId: null,
  status: "active",
  pauseReason: null,
  pausedBy: null,
  nextRunAt: "2026-11-12T01:00:12.000Z",
  jitterSeconds: 12,
  expiresAt: null,
  consecutiveFailures: 0,
  lastRun: null,
  createdAt: T,
  updatedAt: T,
  ...over,
});

const run = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  taskId: "s1",
  orgId: "o1",
  scheduledFor: T,
  firedAt: T,
  trial: false,
  conversationId: "c1",
  runId: "run1",
  status: "completed",
  skipReason: null,
  error: null,
  missingGrants: [],
  ...over,
});

const ok = (body: unknown) => () => json(200, body);

const tool = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  title: null,
  source: "builtin",
  connectorId: null,
  grantable: true,
  reason: null,
  ...over,
});
const TOOLS = [
  tool("WebSearch", { title: "Web search" }),
  tool("Bash"),
  tool("mcp__crm__delete", {
    source: "connector",
    connectorId: "c9",
    grantable: false,
    reason: "needs_role",
  }),
  tool("SkillWrite", { grantable: false, reason: "not_grantable" }),
];

/** What the task pages read besides the task itself. */
const common = {
  [`GET ${ORG}/agents`]: ok({ agents: [AGENT] }),
  [`GET ${ORG}/models?kind=chat`]: ok(MODELS),
  [`GET ${ORG}/members/directory`]: ok(
    memberDirectory([
      {
        account: { id: "a1", displayName: "Grant", email: null, avatarUrl: null },
        role: "owner",
        joinedAt: T,
      },
      {
        account: {
          id: "a2",
          displayName: "Mei",
          email: null,
          avatarUrl: "/api/v1/accounts/a2/avatar?v=abc123",
        },
        role: "member",
        joinedAt: T,
      },
    ]),
  ),
  [`GET ${BASE}/chat-targets`]: ok({
    items: [
      {
        connectionId: "cn1",
        connectionName: "Lark bot",
        plugin: "lark",
        agentId: "ag2",
        chatId: "oc_1",
        chatType: "dm",
        label: "Lark bot",
      },
    ],
  }),
  [`GET ${BASE}/event-sources`]: ok({ items: [] }),
  // no source directs events to me: no Acceptance rules action in the head
  [`GET ${BASE}/acceptance`]: ok({ items: [], directedDefault: "auto" }),
  [`GET ${ORG}/devices`]: ok({ items: [] }),
  [`GET ${BASE}/grantable-tools?agentId=ag1`]: ok({ items: TOOLS }),
  [`GET ${BASE}/grantable-tools?agentId=ag2`]: ok({ items: TOOLS }),
  [`GET ${ORG}/settings`]: ok({
    settings: { toolSearch: "on", automations: { enabled: true, minIntervalMinutes: 60 } },
  }),
  // my preferences: no zone of my own (the browser's applies)
  "GET /api/v1/me/preferences": ok({ timeZone: null }),
};

const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const actionRow = () => screen.queryByRole("region", { name: "Pending changes" });

// The routes' page modules load outside the 5 s per-test timeout: the first test rendering a
// route does not pay Vite's cold transform under parallel load (issue #1582).
beforeAll(() =>
  preloadRoute("/automations", "/automations/new", "/automations/s1", "/settings/automations"),
);

beforeEach(() => resetNavigation("/automations"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/automations (my automations)", () => {
  const routes = {
    ...common,
    [`GET ${BASE}`]: ok(
      kernelPage([
        task(),
        task({
          id: "s2",
          name: "Weekly sync",
          trigger: { kind: "cron", expr: "30 8 * * 1", timeZone: "UTC" },
          status: "paused",
          pauseReason: "failures",
          nextRunAt: null,
          consecutiveFailures: 5,
          lastRun: { status: "failed", skipReason: null, at: T },
        }),
      ]),
    ),
  };

  it("lists the tasks from the hydrated cache with no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/automations?view=list", routes);
    expect(template("ListPage")).not.toBeNull();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    const first = within(rows[0] as HTMLElement);
    expect(first.getByText("Daily report")).toBeTruthy();
    expect(first.getByText("Helper")).toBeTruthy();
    expect(first.getByText("Weekdays at 09:00 (Asia/Shanghai)")).toBeTruthy();
    expect(first.getByText(E.state.active)).toBeTruthy();
    const second = within(rows[1] as HTMLElement);
    expect(second.getByText("Every Monday at 08:30 (UTC)")).toBeTruthy();
    expect(second.getByText(E.state.paused.failures)).toBeTruthy();
    expect(second.getByText("Failed 5 times in a row")).toBeTruthy();
    expect(first.getByText(E.noResult)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("an acceptance automation carries the tag and names the source whose work it accepts", async () => {
    const accepting = {
      ...common,
      [`GET ${BASE}`]: ok(
        kernelPage([
          task({
            id: "s3",
            name: "Collab · Helper",
            origin: "acceptance",
            mode: "subject",
            nextRunAt: null,
            trigger: { kind: "event", source: "collab", types: ["item.assigned"], filter: [] },
          }),
        ]),
      ),
      [`GET ${BASE}/event-sources`]: ok({
        items: [{ source: "collab", name: { zh: "协作", en: "Collab Tracker" }, events: [] }],
      }),
    };
    stubApi(accepting);
    await renderRouteWithCache("/automations?view=list", accepting);
    expect(await screen.findByText("Accepts events from Collab Tracker")).toBeTruthy();
    const row = within(screen.getAllByRole("row")[1] as HTMLElement);
    expect(row.getByText(E.acceptanceTag)).toBeTruthy();
  });

  it("zh: the schedule in words and the 自动化 title", async () => {
    stubApi(routes);
    await renderRouteWithCache("/automations?view=list", routes, { locale: "zh" });
    expect(screen.getByRole("heading", { level: 1, name: Z.title })).toBeTruthy();
    expect(screen.getByText("工作日 09:00（Asia/Shanghai）")).toBeTruthy();
    expect(screen.getByText("每周一 08:30（UTC）")).toBeTruthy();
  });

  it("an empty cache shows the template's loading state, then the rows", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/automations?view=list", {
      ...routes,
      [`GET ${BASE}`]: async () => {
        await held;
        return routes[`GET ${BASE}`]();
      },
    });
    await vi.waitFor(() => expect(template("ListPage")).not.toBeNull());
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByText("Daily report")).toBeNull();
    await act(async () => release());
    expect(await screen.findByText("Daily report")).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("no tasks: the empty state offers a new task", async () => {
    stubApi({ ...common, [`GET ${BASE}`]: ok(kernelPage([])) });
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    expect(screen.getByText(E.empty)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: E.new }).length).toBeGreaterThan(0);
  });

  it("pausing from the row menu invalidates the list (read again)", async () => {
    let paused = false;
    const calls = stubApi({
      ...common,
      [`GET ${BASE}`]: () =>
        json(200, kernelPage([task(paused ? { status: "paused", pauseReason: "creator" } : {})])),
      [`POST ${BASE}/s1/pause`]: () => {
        paused = true;
        return json(200, { task: task({ status: "paused", pauseReason: "creator" }) });
      },
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Row actions" }));
    await user.click(await screen.findByRole("menuitem", { name: E.actions.pause }));
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/s1/pause"))).toBe(true);
    expect(await screen.findByText(E.state.paused.creator)).toBeTruthy();
    expect(
      calls.filter((c) => c.method === "GET" && c.url === `${BASE}?page=1&size=20`).length,
    ).toBeGreaterThan(0);
  });

  it("deleting an acceptance automation says it does not stop the work and links to the rules", async () => {
    stubApi({
      ...common,
      [`GET ${BASE}`]: ok(
        kernelPage([
          task({
            origin: "acceptance",
            mode: "subject",
            nextRunAt: null,
            trigger: { kind: "event", source: "collab", types: ["item.assigned"], filter: [] },
          }),
        ]),
      ),
      [`GET ${BASE}/event-sources`]: ok({ items: [] }),
    });
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Row actions" }));
    await user.click(await screen.findByRole("menuitem", { name: E.actions.delete }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(E.actions.deleteAcceptanceBody, { exact: false })).toBeTruthy();
    const link = dialog.getByRole("link", { name: E.actions.deleteAcceptanceLink });
    expect(link.getAttribute("href")).toBe("/automations?rules=1");
  });

  it("deleting a person's own task does not mention acceptance rules", async () => {
    stubApi({ ...common, [`GET ${BASE}`]: ok(kernelPage([task()])) });
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Row actions" }));
    await user.click(await screen.findByRole("menuitem", { name: E.actions.delete }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByRole("link", { name: E.actions.deleteAcceptanceLink })).toBeNull();
  });

  describe("paged by number", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => task({ id: `p${i}`, name: `Task ${i}` }));
    const at = (path: string) => {
      window.history.replaceState(null, "", path);
      resetNavigation("/automations");
    };
    afterEach(() => window.history.replaceState(null, "", "/automations"));

    it("the address's page and size are read by the layout, with no browser read", async () => {
      at("/automations?view=list&page=2&size=50");
      const browser = expectNoFirstPaintFetch();
      const { calls } = await renderRouteWithCache("/automations?view=list&page=2&size=50", {
        ...common,
        [`GET ${BASE}`]: ok(
          kernelPage([task({ name: "Late task" })], { page: 2, size: 50, total: 51 }),
        ),
      });
      expect(screen.getByText("Late task")).toBeTruthy();
      expect(calls.filter((c) => c.url.startsWith(`${BASE}?`)).map((c) => c.url)).toContain(
        `${BASE}?page=2&size=50`,
      );
      await settle();
      expect(browser).toEqual([]);
    });

    it("next reads page 2 and writes it to the address, the view kept", async () => {
      at("/automations?view=list");
      const r = { ...common, [`GET ${BASE}`]: ok(kernelPage(twenty, { total: 21 })) };
      await renderRouteWithCache("/automations?view=list", r);
      const calls = stubApi({
        ...r,
        [`GET ${BASE}?page=2&size=20`]: ok(
          kernelPage([task({ id: "p20", name: "Task 20" })], { page: 2, total: 21 }),
        ),
      });
      await userEvent.setup().click(screen.getByRole("button", { name: /next/i }));
      expect(await screen.findByText("Task 20")).toBeTruthy();
      expect(calls.map((c) => c.url)).toContain(`${BASE}?page=2&size=20`);
      const address = new URLSearchParams(window.location.search);
      expect(address.get("view")).toBe("list");
      expect(address.get("page")).toBe("2");
    });
  });

  it("a guest sees the no-access state and nothing is read", async () => {
    const calls = stubApi({});
    await renderRouteWithCache("/automations", {}, { me: asRole("guest") });
    expect(screen.getByText(en.roles.noAccess.title)).toBeTruthy();
    await settle();
    expect(calls).toEqual([]);
  });
});

describe("/automations/new", () => {
  it("creates a task from a preset: cron, browser zone and the approved tools", async () => {
    resetNavigation("/automations/new");
    const calls = stubApi({
      ...common,
      [`POST ${BASE}`]: () => json(201, { task: task({ id: "s9" }) }),
      [`GET ${BASE}`]: ok(kernelPage([])),
    });
    await renderRouteWithCache("/automations/new", lastStubRoutes());
    expect(template("FormPage")).not.toBeNull();
    const create = screen.getByRole("button", { name: E.form.create });
    expect(create).toHaveProperty("disabled", true);
    const user = userEvent.setup();
    await enter(user, screen.getByRole("textbox", { name: E.form.name }), "Morning brief");
    await enter(user, screen.getByRole("textbox", { name: E.form.prompt }), "What's new?");
    await pickOption(
      screen.getByRole("combobox", { name: E.form.preset }),
      E.form.presets.weekdays,
      user,
    );
    // only the grantable tools are offered, by title
    await pickOption(screen.getByRole("combobox", { name: E.form.addTool }), "Web search", user);
    await user.click(screen.getByRole("button", { name: E.form.add }));
    await user.click(screen.getByRole("button", { name: E.form.create }));
    const body = bodyOf(calls.find((c) => c.method === "POST" && c.url === BASE)) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      agentId: "ag1",
      name: "Morning brief",
      prompt: "What's new?",
      trigger: { kind: "cron", expr: "0 9 * * 1-5" },
      mode: "new",
      grants: [{ toolKey: "WebSearch" }],
    });
    expect(typeof body.timeZone).toBe("string");
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/automations/s9"));
  });

  it("Network access: domains become network:<host> grants; a refusal shows the kernel's reason", async () => {
    resetNavigation("/automations/new");
    const calls = stubApi({
      ...common,
      [`POST ${BASE}`]: () =>
        json(400, {
          error: {
            code: "automation.grant_not_allowed",
            message: "network:api.example.com: only an org admin can allow this host",
          },
        }),
      [`GET ${BASE}`]: ok(kernelPage([])),
    });
    await renderRouteWithCache("/automations/new", lastStubRoutes());
    const user = userEvent.setup();
    await enter(user, screen.getByRole("textbox", { name: E.form.name }), "Export");
    await enter(user, screen.getByRole("textbox", { name: E.form.prompt }), "Export it");
    const domain = screen.getByRole("textbox", { name: E.form.domain });
    const addDomain = screen.getByRole("button", { name: E.form.addDomain });
    const controls = domain.closest('[data-part="field-control"]');
    expect(controls?.contains(addDomain)).toBe(true);
    expect(domain.getAttribute("placeholder")).toBe("example.com");
    const description = () =>
      document.getElementById(domain.getAttribute("aria-describedby") ?? "");
    expect(description()?.textContent).toBe(E.form.addDomainHelp);
    expect(addDomain).toHaveProperty("disabled", true);
    await enter(user, domain, "*.example.com");
    await user.click(addDomain);
    expect(description()?.textContent).toBe(E.form.networkWildcard);
    expect(controls?.contains(description())).toBe(false);
    await user.clear(domain);
    await enter(user, domain, "API.example.com");
    await user.keyboard("{Enter}");
    const list = within(screen.getByRole("list", { name: E.form.networkLabel }));
    expect(list.getByText("api.example.com")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: E.form.create }));
    const body = bodyOf(calls.find((c) => c.method === "POST" && c.url === BASE)) as Record<
      string,
      unknown
    >;
    expect(body.grants).toEqual([{ toolKey: "network:api.example.com" }]);
    expect(await screen.findByText(E.form.networkRefused)).toBeTruthy();
    expect(screen.getByText(/only an org admin can allow this host/)).toBeTruthy();
    // removing it from the list
    await user.click(list.getByRole("button", { name: E.form.remove }));
    expect(screen.getByText(E.form.networkEmpty)).toBeTruthy();
  });

  it("a chat target fixes the agent to its connection's and goes in the body", async () => {
    resetNavigation("/automations/new");
    const calls = stubApi({
      ...common,
      [`GET ${ORG}/agents`]: ok({
        agents: [AGENT, { ...AGENT, id: "ag2", definition: { ...AGENT.definition, name: "Bot" } }],
      }),
      [`POST ${BASE}`]: () => json(201, { task: task({ id: "s9" }) }),
      [`GET ${BASE}`]: ok(kernelPage([])),
    });
    await renderRouteWithCache("/automations/new", lastStubRoutes());
    const user = userEvent.setup();
    await enter(user, screen.getByRole("textbox", { name: E.form.name }), "Chat brief");
    await enter(user, screen.getByRole("textbox", { name: E.form.prompt }), "Go.");
    await user.click(screen.getByRole("radio", { name: new RegExp(`^${E.form.mode.chat}`) }));
    await pickOption(
      screen.getByRole("combobox", { name: E.form.chatTarget }),
      "Lark bot (Direct message)",
      user,
    );
    expect(screen.getByRole("combobox", { name: E.form.agent }).textContent).toContain("Bot");
    // a chat task runs with its conversation's model: no model section
    expect(screen.queryByRole("combobox", { name: E.form.modelLabel })).toBeNull();
    await user.click(screen.getByRole("button", { name: E.form.create }));
    const body = bodyOf(calls.find((c) => c.method === "POST" && c.url === BASE)) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      agentId: "ag2",
      mode: "chat",
      chat: { connectionId: "cn1", chatId: "oc_1", chatType: "dm" },
    });
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("effort");
  });

  it("the end date is the end of that day in my account's zone; a one-off sends none", async () => {
    resetNavigation("/automations/new");
    const calls = stubApi({
      ...common,
      "GET /api/v1/me/preferences": ok({ timeZone: "America/New_York" }),
      [`POST ${BASE}`]: () => json(201, { task: task({ id: "s9" }) }),
      [`GET ${BASE}`]: ok(kernelPage([])),
    });
    await renderRouteWithCache("/automations/new", lastStubRoutes());
    expect(screen.getByText(E.form.zoneCreate.replace("{zone}", "America/New_York"))).toBeTruthy();
    const user = userEvent.setup();
    await enter(user, screen.getByRole("textbox", { name: E.form.name }), "Brief");
    await enter(user, screen.getByRole("textbox", { name: E.form.prompt }), "Go.");
    await user.type(
      screen.getByLabelText(new RegExp(`^${E.form.expires}`)) as HTMLInputElement,
      "2026-12-31",
    );
    await user.click(screen.getByRole("button", { name: E.form.create }));
    const posts = () => calls.filter((c) => c.method === "POST" && c.url === BASE);
    // 23:59:59 in New York (EST), whatever the browser's zone
    expect(bodyOf(posts()[0])).toMatchObject({ expiresAt: "2027-01-01T04:59:59.000Z" });

    // the same draft as a one-off: no end date goes out
    resetNavigation("/automations/new");
    cleanup();
    await renderRouteWithCache("/automations/new", lastStubRoutes());
    await enter(user, screen.getByRole("textbox", { name: E.form.name }), "Once");
    await enter(user, screen.getByRole("textbox", { name: E.form.prompt }), "Go.");
    await user.type(
      screen.getByLabelText(new RegExp(`^${E.form.expires}`)) as HTMLInputElement,
      "2026-12-31",
    );
    await pickOption(
      screen.getByRole("combobox", { name: E.form.preset }),
      E.form.presets.once,
      user,
    );
    await user.type(screen.getByLabelText(new RegExp(`^${E.form.at}`)), "2030-01-01T09:00");
    await user.click(screen.getByRole("button", { name: E.form.create }));
    const once = bodyOf(posts()[1]) as Record<string, unknown>;
    expect(once).toMatchObject({ trigger: { kind: "once" } });
    expect(once).not.toHaveProperty("expiresAt");
  });

  it("turned off by the org: a notice and a form that can't create", async () => {
    resetNavigation("/automations/new");
    stubApi({
      ...common,
      [`GET ${ORG}/settings`]: ok({
        settings: { toolSearch: "on", automations: { enabled: false, minIntervalMinutes: 60 } },
      }),
    });
    await renderRouteWithCache("/automations/new", lastStubRoutes());
    expect(screen.getByText(E.turnedOff)).toBeTruthy();
    expect(screen.getByRole("textbox", { name: E.form.name })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: E.form.create })).toHaveProperty("disabled", true);
    expect(screen.getByText(E.form.minInterval.replace("{n}", "60"))).toBeTruthy();
  });

  it("a guest sees the no-access state", async () => {
    stubApi({});
    await renderRouteWithCache("/automations/new", {}, { me: asRole("guest") });
    expect(screen.getByText(en.roles.noAccess.title)).toBeTruthy();
  });
});

describe("/automations/[id]", () => {
  const routes = (over: Record<string, unknown> = {}) => ({
    ...common,
    [`GET ${BASE}/s1`]: ok({ task: task(over) }),
    [`GET ${BASE}/s1/runs`]: ok({
      items: [
        run(),
        run({
          id: "r2",
          status: "skipped",
          skipReason: "overlap",
          conversationId: null,
          firedAt: null,
        }),
        run({ id: "r3", missingGrants: ["Bash", "mcp__crm__delete", "connection:github"] }),
        // calls the command review held: shown on the run, never offered as a grant
        run({ id: "r4", missingGrants: ["review:command", "review:write"] }),
      ],
    }),
    [`GET ${BASE}/s1/grants`]: ok({
      items: [{ toolKey: "WebSearch", specHash: "h", connectorId: null, stale: true }],
    }),
  });

  beforeEach(() => resetNavigation("/automations/s1"));

  it("hydrates the schedule even if the browser omits its saved time zone", async () => {
    await expectTimeZoneHydration("/automations/s1", routes(), "Asia/Shanghai");
  });

  it.each(["new", "conversation", "conflict", "outside conflict"])(
    "binds unattended access to the saved %s task revision and edits its scope",
    async (scenario) => {
      const mode = scenario.endsWith("conflict") ? "new" : scenario;
      let stale = false;
      const base = `${ORG}/devices/d1`;
      const grant = {
        id: "old",
        revision: 4,
        taskId: "s1",
        conversationId: null,
        stopPending: false,
        revokedAt: null,
        scope: {
          kinds: ["private-host"],
          hosts: ["printer:443"],
          directories: [],
          services: [],
          serviceScopes: {},
          taskRevision: 3,
        },
      };
      const api = {
        ...routes({
          mode,
          deviceId: mode === "new" ? "d1" : null,
          conversationId: mode === "conversation" ? "c1" : null,
          deviceGrantRevision: 3,
        }),
        [`GET ${ORG}/conversations/c1/device`]: ok({
          device: {
            id: "d1",
            name: "Laptop",
            ownerKind: "personal",
            provider: { declarations: { owner: true } },
          },
        }),
        [`GET ${ORG}/conversations`]: ok({ conversations: [{ id: "c1", title: "Chat" }] }),
        ...grantRoutes(base),
        [`GET ${ORG}/devices`]: ok({
          items: [
            {
              id: "d1",
              name: "Laptop",
              ownerKind: "personal",
              provider: { declarations: { owner: true } },
            },
          ],
        }),
        [`GET ${base}/delegations`]: () =>
          json(200, { delegations: [stale ? { ...grant, revision: 5, revokedAt: T } : grant] }),
        [`POST ${base}/delegations`]: () => {
          if (scenario === "outside conflict")
            return json(409, { error: { code: "outside_grant_conflict", message: "Conflict" } });
          stale = scenario === "conflict";
          return stale
            ? json(409, { error: { code: "conflict", message: "Changed" } })
            : json(200, {});
        },
      };
      const calls = stubApi(api);
      await renderRouteWithCache("/automations/s1", api);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: en.owner.edit }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByText("Daily report")).toBeTruthy();
      expect(dialog.queryByText(/duration|renew|expires|\bs1\b|\bd1\b/i)).toBeNull();
      await user.click(dialog.getByRole("button", { name: en.owner.details }));
      await user.click(dialog.getByText(en.owner.outsideSandbox));
      expect(dialog.getByText(en.owner.enableOutsideDevice)).toBeTruthy();
      await user.type(dialog.getByRole("textbox", { name: en.owner.directory }), "/srv/docs");
      await user.click(dialog.getByText(en.owner.local));
      const root = dialog.getByRole("textbox", { name: en.owner.root }) as HTMLInputElement;
      expect(root.value).toBe("");
      expect(root.placeholder).toBe("Default workspace");
      expect(dialog.getByText(/Default workspace/)).toBeTruthy();
      expect(dialog.queryByText(/workspace\/d1/)).toBeNull();
      if (scenario === "conversation") await user.type(root, "~/project");
      const submit = dialog.getByRole("button", { name: en.owner.grant });
      await vi.waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
      await user.click(submit);
      await vi.waitFor(() =>
        expect(
          bodyOf(calls.find((c) => c.method === "POST" && c.url.endsWith("/delegations"))),
        ).toMatchObject({
          taskId: "s1",
          taskUpdatedAt: T,
          expectedTaskRevision: 3,
          outsideConsent: { enabled: false, revision: 0, enable: true },
          kinds: expect.arrayContaining(["outside-sandbox"]),
          serviceScopes: {
            "local-agents.agents": {
              roots: [scenario === "conversation" ? "~/project" : "~/.capybara/workspace/d1"],
            },
          },
          directories: ["/srv/docs"],
          expectedRevision: 4,
          hosts: ["printer:443"],
        }),
      );
      if (scenario === "outside conflict")
        expect(await screen.findByText(en.errors.outside_grant_conflict)).toBeTruthy();
      if (scenario === "conflict") {
        expect(await screen.findByText(en.owner.stale)).toBeTruthy();
        expect(await screen.findByText(en.owner.taskBlocked)).toBeTruthy();
        expect(screen.queryByRole("dialog")).toBeNull();
      }
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    },
  );

  it("renders the task, grants and run history from the cache with no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/automations/s1", routes());
    expect(template("FormPage")).not.toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Daily report" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: E.form.name }) as HTMLInputElement).value).toBe(
      "Daily report",
    );
    const granted = screen.getByRole("list", { name: E.form.toolsLabel });
    expect(granted.textContent).toContain("Web search");
    // the tool changed since it was approved
    expect(within(granted).getByText(E.form.stale)).toBeTruthy();
    // the refused tools the task still lacks: add one, say why another can't be, connect
    const missing = within(screen.getByRole("list", { name: E.form.missingTitle }));
    expect(missing.getAllByRole("button", { name: E.form.addMissing })).toHaveLength(1);
    expect(missing.getByText(E.form.refusal.needs_role)).toBeTruthy();
    expect(missing.getByRole("link", { name: "Connect github" })).toBeTruthy();
    // the compact DOM is also labelled as a table (both forms render): pick the real <table>
    const runs = within(
      screen
        .getAllByRole("table", { name: E.runs.label })
        .find((el) => el.tagName === "TABLE") as HTMLElement,
    );
    expect(runs.getByText(E.runs.skip.overlap)).toBeTruthy();
    expect(runs.getByText("Refused: Bash, mcp__crm__delete, connection:github")).toBeTruthy();
    expect(runs.getByText(`${E.runs.held.command} ${E.runs.held.write}`)).toBeTruthy();
    expect(missing.queryByText(/review:/)).toBeNull();
    // the compact-only reason column has no wide header, so a reason shows once
    expect(runs.queryByRole("columnheader", { name: E.runs.columns.reason })).toBeNull();
    expect(runs.getAllByText(E.runs.skip.overlap)).toHaveLength(1);
    await settle();
    expect(browser.map((c) => c.url)).toEqual([]);
  });

  it("an empty cache shows the form's loading state, then the task", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const r = routes();
    await renderRouteEmptyCache("/automations/s1", {
      ...r,
      [`GET ${BASE}/s1`]: async () => {
        await held;
        return r[`GET ${BASE}/s1`]();
      },
    });
    await vi.waitFor(() => expect(template("FormPage")).not.toBeNull());
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    await act(async () => release());
    expect(await screen.findByRole("heading", { level: 1, name: "Daily report" })).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("saving sends only the changed fields and invalidates the task (read again)", async () => {
    const calls = stubApi({
      ...routes(),
      [`PATCH ${BASE}/s1`]: (c) =>
        json(200, { task: task({ ...(bodyOf(c) as object), updatedAt: "2026-11-11T09:00:00Z" }) }),
      [`GET ${BASE}`]: ok(kernelPage([])),
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    const user = userEvent.setup();
    const name = screen.getByRole("textbox", { name: E.form.name });
    await user.clear(name);
    await enter(user, name, "Daily digest");
    await pickOption(screen.getByRole("combobox", { name: E.form.effort }), "High", user);
    expect(actionRow()).not.toBeNull();
    await user.click(within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      name: "Daily digest",
      effort: "high",
    });
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === "GET" && c.url === `${BASE}/s1`).length).toBe(1),
    );
  });

  it("Run now and Trial run post the run; a refused tool is added to the grants", async () => {
    const calls = stubApi({
      ...routes(),
      [`POST ${BASE}/s1/run`]: () => json(202, { run: run({ id: "r9", status: "pending" }) }),
      [`POST ${BASE}/s1/grants`]: (c) =>
        json(200, {
          items: (bodyOf(c) as { grants: { toolKey: string }[] }).grants.map((g) => ({
            ...g,
            specHash: "h",
            connectorId: null,
          })),
        }),
      [`GET ${BASE}`]: ok(kernelPage([])),
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: E.actions.runNow }));
    await user.click(screen.getByRole("button", { name: E.actions.trialRun }));
    const runs = calls.filter((c) => c.method === "POST" && c.url.endsWith("/run"));
    expect(runs.map((c) => bodyOf(c))).toEqual([{}, { trial: true }]);
    await user.click(screen.getByRole("button", { name: E.form.addMissing }));
    expect(bodyOf(calls.find((c) => c.url.endsWith("/grants") && c.method === "POST"))).toEqual({
      grants: [{ toolKey: "Bash" }],
    });
  });

  it("guards consecutive domain submissions before mutation notifications and unlocks on failure", async () => {
    let reject: () => void = () => {};
    const held = new Promise<void>((_, fail) => {
      reject = () => fail(new Error("Host not allowed"));
    });
    const add = vi.fn().mockReturnValueOnce(held);
    // Keep pending false to model the gap before the mutation observer notifies the page.
    renderPage(<NetworkAccessSection granted={[]} refused={[]} onAdd={add} onRemove={vi.fn()} />);
    const domain = screen.getByRole("textbox", { name: E.form.domain });
    fireEvent.change(domain, { target: { value: "api.example.com" } });
    const button = screen.getByRole("button", { name: E.form.addDomain });
    fireEvent.click(button);
    fireEvent.change(domain, { target: { value: "files.example.com" } });
    fireEvent.keyDown(domain, { key: "Enter" });
    expect(domain).toHaveProperty("value", "files.example.com");
    expect(add).toHaveBeenCalledTimes(1);
    expect(button).toHaveProperty("disabled", true);
    await act(async () => reject());
    expect(button).toHaveProperty("disabled", false);
    fireEvent.keyDown(domain, { key: "Enter" });
    expect(add).toHaveBeenLastCalledWith("network:files.example.com");
    expect(domain).toHaveProperty("value", "");
    // The creation form stages grants synchronously, without a mutation.
    fireEvent.change(domain, { target: { value: "third.example.com" } });
    fireEvent.keyDown(domain, { key: "Enter" });
    expect(add).toHaveBeenCalledTimes(3);
  });

  it("keeps the next domain when Enter immediately follows a removal", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const add = vi.fn();
    const remove = vi.fn().mockReturnValueOnce(held);
    renderPage(
      <NetworkAccessSection
        granted={["network:api.example.com"]}
        refused={[]}
        onAdd={add}
        onRemove={remove}
      />,
    );
    const domain = screen.getByRole("textbox", { name: E.form.domain });
    fireEvent.click(screen.getByRole("button", { name: E.form.remove }));
    fireEvent.change(domain, { target: { value: "files.example.com" } });
    fireEvent.keyDown(domain, { key: "Enter" });
    expect(remove).toHaveBeenCalledWith("network:api.example.com");
    expect(domain).toHaveProperty("value", "files.example.com");
    expect(add).not.toHaveBeenCalled();
    await act(async () => release());
    fireEvent.keyDown(domain, { key: "Enter" });
    expect(add).toHaveBeenCalledWith("network:files.example.com");
  });

  it("Enter keeps the next domain intact while a grant is pending and ignores blank input", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stubApi({
      ...routes(),
      [`POST ${BASE}/s1/grants`]: async () => {
        await held;
        return json(200, {
          items: [{ toolKey: "network:api.example.com", specHash: "network", connectorId: null }],
        });
      },
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    const user = userEvent.setup();
    const domain = screen.getByRole("textbox", { name: E.form.domain });
    const add = screen.getByRole("button", { name: E.form.addDomain });
    await enter(user, domain, "api.example.com");
    await user.click(add);
    try {
      await enter(user, domain, "files.example.com");
      expect(add).toHaveProperty("disabled", true);
      await user.keyboard("{Enter}");
      expect(domain).toHaveProperty("value", "files.example.com");
    } finally {
      await act(async () => release());
    }
    await waitFor(() => expect(add).toHaveProperty("disabled", false));
    await user.clear(domain);
    await user.keyboard(" {Enter}");
    expect(screen.queryByText(E.form.networkInvalid)).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("a domain the latest run was refused is added as a network grant; granted domains are listed apart", async () => {
    const calls = stubApi({
      ...routes(),
      [`GET ${BASE}/s1/runs`]: ok({
        items: [run({ id: "r3", missingGrants: ["network:files.slack.com"] })],
      }),
      [`GET ${BASE}/s1/grants`]: ok({
        items: [
          { toolKey: "WebSearch", specHash: "h", connectorId: null, stale: false },
          { toolKey: "network:api.example.com", specHash: "network", connectorId: null },
        ],
      }),
      [`POST ${BASE}/s1/grants`]: (c) =>
        json(200, {
          items: (bodyOf(c) as { grants: { toolKey: string }[] }).grants.map((g) => ({
            ...g,
            specHash: "network",
            connectorId: null,
          })),
        }),
      [`DELETE ${BASE}/s1/grants/${encodeURIComponent("network:api.example.com")}`]: () =>
        new Response(null, { status: 204 }),
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    const domains = within(await screen.findByRole("list", { name: E.form.networkLabel }));
    expect(domains.getByText("api.example.com")).toBeTruthy();
    // the tools list does not show the domain
    const tools = within(screen.getByRole("list", { name: E.form.toolsLabel }));
    expect(tools.queryByText(/api\.example\.com/)).toBeNull();
    const missing = within(screen.getByRole("list", { name: E.form.networkMissing }));
    const user = userEvent.setup();
    await user.click(missing.getByRole("button", { name: E.form.addMissing }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.url.endsWith("/grants") && c.method === "POST"))).toEqual({
        grants: [{ toolKey: "network:files.slack.com" }],
      }),
    );
    await user.click(domains.getByRole("button", { name: E.form.remove }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
  });

  it("delete asks first, then leaves for the list", async () => {
    const calls = stubApi({
      ...routes(),
      [`DELETE ${BASE}/s1`]: () => noContent(),
      [`GET ${BASE}`]: ok(kernelPage([])),
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: E.actions.delete }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: E.actions.delete }));
    expect(calls.some((c) => c.method === "DELETE" && c.url === `${BASE}/s1`)).toBe(true);
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/automations"));
  });

  it("a pause refetch keeps unsaved edits; the form's own save starts over", async () => {
    let state: Record<string, unknown> = {};
    const calls = stubApi({
      ...routes(),
      [`GET ${BASE}/s1`]: () => json(200, { task: task(state) }),
      [`POST ${BASE}/s1/pause`]: () => {
        state = { status: "paused", pauseReason: "creator", updatedAt: "2026-11-11T09:00:00Z" };
        return json(200, { task: task(state) });
      },
      [`PATCH ${BASE}/s1`]: (c) => {
        state = { ...state, ...(bodyOf(c) as object), updatedAt: "2026-11-11T10:00:00Z" };
        return json(200, { task: task(state) });
      },
      [`GET ${BASE}`]: ok(kernelPage([])),
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    const user = userEvent.setup();
    const name = screen.getByRole("textbox", { name: E.form.name });
    await user.clear(name);
    await enter(user, name, "Unsaved name");
    await user.click(screen.getByRole("button", { name: E.actions.pause }));
    expect(await screen.findByRole("button", { name: E.actions.resume })).toBeTruthy();
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === "GET" && c.url === `${BASE}/s1`).length).toBe(1),
    );
    expect((screen.getByRole("textbox", { name: E.form.name }) as HTMLInputElement).value).toBe(
      "Unsaved name",
    );
    await user.click(within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ name: "Unsaved name" });
    // saved: the draft starts over from the answer, nothing left to save
    await vi.waitFor(() =>
      expect(
        within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }),
      ).toHaveProperty("disabled", true),
    );
    expect((screen.getByRole("textbox", { name: E.form.name }) as HTMLInputElement).value).toBe(
      "Unsaved name",
    );
  });

  it("an end date is saved as the end of that day in the task zone", async () => {
    const calls = stubApi({
      ...routes(),
      [`PATCH ${BASE}/s1`]: (c) =>
        json(200, { task: task({ ...(bodyOf(c) as object), updatedAt: "2026-11-11T09:00:00Z" }) }),
      [`GET ${BASE}`]: ok(kernelPage([])),
      [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
      [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    const user = userEvent.setup();
    const end = screen.getByLabelText(new RegExp(`^${E.form.expires}`)) as HTMLInputElement;
    await user.type(end, "2026-12-31");
    await user.click(within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      expiresAt: "2026-12-31T15:59:59.000Z",
    });
  });

  it("an org admin on the task of a creator who left: the notice names a former member", async () => {
    stubApi(routes({ accountId: "gone" }));
    await renderRouteWithCache("/automations/s1", lastStubRoutes(), { me: asRole("admin") });
    const notice = await screen.findByRole("note");
    expect(within(notice).getByText(en.people.departed)).toBeTruthy();
    expect(notice.textContent).not.toContain("gone");
  });

  it("an org admin on another member's task: read-only, pause in the action row, no run", async () => {
    stubApi(routes({ accountId: "a2" }));
    await renderRouteWithCache("/automations/s1", lastStubRoutes(), { me: asRole("admin") });
    const notice = screen.getByRole("note");
    // one sentence with the person in it (zh punctuation follows the message, not fragments)
    expect(notice.textContent).toBe(E.form.readOnlyOwner.replace("{name}", "Mei"));
    expect(within(notice).getByText("Mei")).toBeTruthy();
    expect(personAvatarSrc(notice)).toBe("/api/v1/accounts/a2/avatar?v=abc123");
    expect(screen.getByRole("textbox", { name: E.form.name })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: E.actions.runNow })).toBeNull();
    expect(screen.queryByRole("button", { name: E.form.save })).toBeNull();
    expect(screen.getByRole("button", { name: E.actions.pause })).toBeTruthy();
    expect(screen.queryByRole("button", { name: E.form.remove })).toBeNull();
  });

  it("a guest sees the no-access state", async () => {
    stubApi({});
    await renderRouteWithCache("/automations/s1", {}, { me: asRole("guest") });
    expect(screen.getByText(en.roles.noAccess.title)).toBeTruthy();
  });
});

describe("/settings/automations (org admins)", () => {
  const S = en.automationSettings;
  const SETTINGS = `${ORG}/settings`;
  const settings = {
    toolSearch: "on",
    automations: {
      enabled: true,
      minIntervalMinutes: 60,
      maxTasksPerMember: 20,
      maxTasksPerOrg: 200,
      maxRunsPerHour: 60,
      defaultExpiryDays: null,
      catchUpWindowMinutes: 60,
      unattendedAsk: "fail",
      pauseAfterFailures: 5,
    },
  };
  const routes = {
    ...common,
    [`GET ${SETTINGS}`]: ok({ settings }),
    [`GET ${BASE}?all=true&page=1&size=20`]: ok(kernelPage([task({ accountId: "a2" })])),
  };

  beforeEach(() => resetNavigation("/settings/automations"));

  it("renders the settings and every task from the cache with no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    const { container } = await renderRouteWithCache("/settings/automations", routes);
    expect(template("SettingsPage")).not.toBeNull();
    const current = container.querySelector('.cb-settings-nav [aria-current="page"]');
    expect(current?.textContent).toBe(en.connections.nav.automations);
    const tasks = within(screen.getByRole("table", { name: S.tasks }));
    expect(tasks.getByText("Daily report")).toBeTruthy();
    expect(tasks.getByText("Mei")).toBeTruthy();
    const meiRow = tasks.getByText("Mei").closest("tr") as HTMLElement;
    expect(personAvatarSrc(meiRow)).toBe("/api/v1/accounts/a2/avatar?v=abc123");
    await settle();
    expect(browser).toEqual([]);
  });

  it("every task is read page by page: the address's page and size on first paint, then next", async () => {
    window.history.replaceState(null, "", "/settings/automations?page=2&size=50");
    const browser = expectNoFirstPaintFetch();
    const twenty = Array.from({ length: 20 }, (_, i) =>
      task({ id: `p${i}`, name: `Task ${i}`, accountId: "a2" }),
    );
    const r = {
      ...routes,
      [`GET ${BASE}?all=true&page=2&size=50`]: ok(
        kernelPage(twenty, { page: 2, size: 50, total: 120 }),
      ),
    };
    const { calls } = await renderRouteWithCache("/settings/automations?page=2&size=50", r);
    expect(calls.map((c) => c.url)).toContain(`${BASE}?all=true&page=2&size=50`);
    const tasks = within(screen.getByRole("table", { name: S.tasks }));
    expect(tasks.getByText("Task 0")).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
    const next = stubApi({
      ...r,
      [`GET ${BASE}?all=true&page=3&size=50`]: ok(
        kernelPage([task({ id: "p99", name: "Task 99", accountId: "a2" })], {
          page: 3,
          size: 50,
          total: 120,
        }),
      ),
    });
    await userEvent.setup().click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText("Task 99")).toBeTruthy();
    expect(next.map((c) => c.url)).toContain(`${BASE}?all=true&page=3&size=50`);
    expect(new URLSearchParams(window.location.search).get("page")).toBe("3");
    window.history.replaceState(null, "", "/settings/automations");
  });

  it("an empty cache shows the settings' loading state, then the fields", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/settings/automations", {
      ...routes,
      [`GET ${SETTINGS}`]: async () => {
        await held;
        return json(200, { settings });
      },
    });
    await vi.waitFor(() => expect(template("SettingsPage")).not.toBeNull());
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    await act(async () => release());
    expect(await screen.findByRole("textbox", { name: S.maxRunsPerHour })).toBeTruthy();
  });

  it.each(["zh", "en"] as const)(
    "saves the §9 fields through the org settings PATCH, only the changed ones (%s)",
    async (locale) => {
      const s = (locale === "zh" ? zh : en).automationSettings;
      const calls = stubApi({
        ...routes,
        [`PATCH ${SETTINGS}`]: (c) => {
          const patch = (bodyOf(c) as { automations: object }).automations;
          return json(200, {
            settings: { ...settings, automations: { ...settings.automations, ...patch } },
          });
        },
      });
      await renderRouteWithCache("/settings/automations", lastStubRoutes(), { locale });
      const user = userEvent.setup();
      const toggle = screen.getByRole("switch", { name: s.enabled, description: s.enabledHint });
      expect(document.querySelectorAll(`label[for="${toggle.id}"]`)).toHaveLength(1);
      await user.click(toggle);
      await user.click(screen.getByRole("radio", { name: new RegExp(`^${s.ask.wait}`) }));
      const runs = screen.getByRole("textbox", { name: s.maxRunsPerHour });
      await user.clear(runs);
      await enter(user, runs, "30");
      await enter(user, screen.getByRole("textbox", { name: s.defaultExpiryDays }), "90");
      const row = screen.getByRole("region", {
        name: locale === "zh" ? "待提交改动" : "Pending changes",
      });
      await user.click(within(row).getByRole("button", { name: s.save }));
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
        automations: {
          enabled: false,
          unattendedAsk: "wait",
          maxRunsPerHour: 30,
          defaultExpiryDays: 90,
        },
      });
      expect(await screen.findByText(s.saved)).toBeTruthy();
    },
  );

  it("an invalid number blocks the save", async () => {
    stubApi(routes);
    await renderRouteWithCache("/settings/automations", lastStubRoutes());
    const user = userEvent.setup();
    const min = screen.getByRole("textbox", { name: S.minIntervalMinutes });
    await user.clear(min);
    await enter(user, min, "0");
    expect(screen.getByText(S.invalid)).toBeTruthy();
    expect(within(actionRow() as HTMLElement).getByRole("button", { name: S.save })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("a member sees the no-access state and the settings nav has no 自动化 item", async () => {
    const calls = stubApi({});
    await renderRouteWithCache("/settings/automations", {}, { me: asRole("member") });
    expect(screen.getByText(en.roles.noAccess.title)).toBeTruthy();
    await settle();
    expect(calls).toEqual([]);
  });
});

describe("/automations/[id] run reasons on a wide window", () => {
  it("a failed run's detail cell holds the ErrorDetail, and the first error line is not drawn", async () => {
    resetNavigation("/automations/s1");
    await renderRouteWithCache("/automations/s1", {
      ...common,
      [`GET ${BASE}/s1`]: ok({ task: task() }),
      [`GET ${BASE}/s1/grants`]: ok({ items: [] }),
      [`GET ${BASE}/s1/runs`]: ok({
        items: [run({ id: "r1", status: "failed", error: "boom\nstack line" })],
      }),
    });
    await screen.findByText(E.runs.status.failed);
    const wide = within(
      screen
        .getAllByRole("table", { name: E.runs.label })
        .find((el) => el.tagName === "TABLE") as HTMLElement,
    );
    expect(wide.queryByRole("columnheader", { name: E.runs.columns.reason })).toBeNull();
    expect(document.querySelectorAll("table [data-part=error-detail]")).toHaveLength(1);
    expect(wide.queryByText("boom")).toBeNull();
    expect(
      document.querySelector('table [data-part="error-detail"]')?.closest("td")?.dataset.wrap,
    ).toBe("true");
  });
});

describe("automations at 390", () => {
  beforeEach(() => void stubWindowWidth(390));

  it("the list rows show the name, the next run and the state", async () => {
    const routes = { ...common, [`GET ${BASE}`]: ok(kernelPage([task()])) };
    await renderRouteWithCache("/automations?view=list", routes);
    await screen.findByText("Daily report");
    const rows = document.querySelector('[data-part="table-compact"]') as HTMLElement;
    expect(rows).not.toBeNull();
    const view = within(rows);
    expect(view.getByText("Daily report")).toBeTruthy();
    expect(view.getByText(E.state.active)).toBeTruthy();
    expect(rows.querySelector('[data-part="compact-trailing"]')?.textContent).toContain(
      E.state.active,
    );
    expect(rows.querySelector('[data-part="compact-subtitle"]')).not.toBeNull();
    expect(view.queryByText("Weekdays at 09:00 (Asia/Shanghai)")).toBeNull();
  });

  it("the run table shows the time, the result and why a run failed or was skipped", async () => {
    const routes = {
      ...common,
      [`GET ${BASE}/s1`]: ok({ task: task() }),
      [`GET ${BASE}/s1/grants`]: ok({ items: [] }),
      [`GET ${BASE}/s1/runs`]: ok({
        items: [
          run({ id: "r1", status: "failed", conversationId: null, error: "boom\nstack line" }),
          run({ id: "r2", status: "skipped", conversationId: null, skipReason: "overlap" }),
        ],
      }),
    };
    resetNavigation("/automations/s1");
    await renderRouteWithCache("/automations/s1", routes);
    await screen.findByText(E.runs.status.failed);
    const compact = document.querySelector('[data-part="table-compact"]') as HTMLElement;
    expect(compact).not.toBeNull();
    expect(compact.querySelector('[data-part="compact-trailing"]')?.textContent).toContain(
      E.runs.status.failed,
    );
    expect(within(compact).getByText("boom")).toBeTruthy();
    expect(within(compact).queryByText(/stack line/)).toBeNull();
    expect(compact.querySelector('[data-part="error-detail-summary"]')).toBeNull();
    expect(compact.querySelector('[data-part="compact-subtitle"]')?.textContent).toBe("boom");
    expect(within(compact).getByText(E.runs.skip.overlap)).toBeTruthy();
  });
});

describe("plugin automation templates", () => {
  const TEMPLATE = {
    plugin: "ops",
    version: "1.0.0",
    name: "hourly-review",
    title: { en: "Hourly review", zh: "每小时复盘" },
    description: "Reviews every hour.",
    agent: "reviewer",
    prompt: "Review the last hour.",
    trigger: { kind: "event", types: ["alert.fired"], filter: [] },
    mode: "subject",
    grants: [{ toolKey: "ops__ack_alert", connector: "ops-bridge" }],
    unattendedAsk: "fail",
    coalesceSeconds: 5,
    hash: "sha256-t",
    activeAutomationId: null,
  };
  const listRoutes = (over: Record<string, unknown> = {}) => ({
    ...common,
    [`GET ${BASE}`]: ok(kernelPage([task()])),
    [`GET ${BASE}/templates`]: ok({ items: [TEMPLATE] }),
    [`POST ${BASE}/templates/preview`]: (c: { body: unknown }) => {
      const body = JSON.parse(String(c.body));
      return json(200, {
        template: TEMPLATE,
        agentPreview: null,
        previewHash: `sha256-t.${body.agent.kind === "new" ? "p1" : "existing"}`,
        grants: TEMPLATE.grants,
        prompt: TEMPLATE.prompt,
      });
    },
    [`POST ${BASE}/templates/activate`]: ok({ task: task({ id: "s9", origin: "plugin" }) }),
    ...over,
  });

  beforeEach(() => resetNavigation("/automations"));

  it("From plugins lists the templates; activating sends the preview's hash with a new agent", async () => {
    const calls = stubApi(listRoutes());
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    await userEvent.click(screen.getByRole("button", { name: E.templates.title }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("Hourly review")).toBeTruthy();
    await userEvent.click(dialog.getByRole("button", { name: E.templates.activate }));
    expect(await dialog.findByText("Review the last hour.")).toBeTruthy();
    expect(dialog.getByText("ops__ack_alert")).toBeTruthy();
    expect(dialog.getByRole("radio", { name: E.templates.agentNew })).toHaveProperty(
      "checked",
      true,
    );
    await userEvent.click(dialog.getByRole("button", { name: E.templates.confirm }));
    const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/templates/activate"));
    expect(bodyOf(post)).toEqual({
      plugin: "ops",
      name: "hourly-review",
      agent: { kind: "new" },
      previewHash: "sha256-t.p1",
    });
    expect(await screen.findByText(E.templates.activated)).toBeTruthy();
  });

  it("choosing one of my agents previews again with it", async () => {
    const calls = stubApi(listRoutes());
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    await userEvent.click(screen.getByRole("button", { name: E.templates.title }));
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(await dialog.findByRole("button", { name: E.templates.activate }));
    await dialog.findByText("Review the last hour.");
    await userEvent.click(dialog.getByRole("radio", { name: E.templates.agentExisting }));
    await userEvent.click(dialog.getByRole("button", { name: E.templates.confirm }));
    const previews = calls.filter((c) => c.url.endsWith("/templates/preview")).map(bodyOf);
    expect(previews.at(-1)).toMatchObject({ agent: { kind: "existing", agentId: "ag1" } });
    const post = calls.find((c) => c.url.endsWith("/templates/activate"));
    expect(bodyOf(post)).toMatchObject({
      agent: { kind: "existing", agentId: "ag1" },
      previewHash: "sha256-t.existing",
    });
  });

  it("a paused plugin automation says why", async () => {
    stubApi({
      ...common,
      [`GET ${BASE}`]: ok(
        kernelPage([task({ status: "paused", pauseReason: "plugin_off", nextRunAt: null })]),
      ),
    });
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    expect(screen.getAllByText(E.state.paused.plugin_off).length).toBeGreaterThan(0);
  });

  it("the task page offers a template update; Apply sends its hash", async () => {
    resetNavigation("/automations/s1");
    const over = {
      origin: "plugin",
      templateRef: { plugin: "ops", name: "hourly-review", version: "1.0.0", hash: "sha256-t" },
      templateUpdate: "available",
    };
    const calls = stubApi({
      ...common,
      [`GET ${BASE}/s1`]: ok({ task: task(over) }),
      [`GET ${BASE}/s1/runs`]: ok({ items: [] }),
      [`GET ${BASE}/s1/grants`]: ok({ items: [] }),
      [`GET ${BASE}/s1/template-update`]: ok({
        prompt: ["Summarize yesterday.", "Summarize the last two days."],
        grantsAdded: ["ops__new_tool"],
        grantsRemoved: [],
        hash: "sha256-u",
        version: "1.1.0",
      }),
      [`POST ${BASE}/s1/template-update`]: ok({ task: task({ ...over, templateUpdate: null }) }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    await userEvent.click(screen.getByRole("button", { name: E.templateUpdate.review }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("Summarize the last two days.")).toBeTruthy();
    expect(dialog.getByText("ops__new_tool")).toBeTruthy();
    await userEvent.click(dialog.getByRole("button", { name: E.templateUpdate.apply }));
    const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/template-update"));
    expect(bodyOf(post)).toEqual({ action: "apply", hash: "sha256-u" });
    expect(await screen.findByText(E.templateUpdate.applied)).toBeTruthy();
  });

  it("a stale preview on activation previews again, so Confirm sends the new hash", async () => {
    let previews = 0;
    const calls = stubApi(
      listRoutes({
        [`POST ${BASE}/templates/preview`]: () => {
          previews += 1;
          return json(200, {
            template: TEMPLATE,
            agentPreview: null,
            previewHash: `sha256-t.p${previews}`,
            grants: TEMPLATE.grants,
            prompt: TEMPLATE.prompt,
          });
        },
        [`POST ${BASE}/templates/activate`]: (c: { body: unknown }) =>
          JSON.parse(String(c.body)).previewHash === "sha256-t.p1"
            ? json(409, {
                error: { code: "automation.template_preview_stale", message: "Changed" },
              })
            : json(201, { task: task({ id: "s9", origin: "plugin" }) }),
      }),
    );
    await renderRouteWithCache("/automations?view=list", lastStubRoutes());
    await userEvent.click(screen.getByRole("button", { name: E.templates.title }));
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(await dialog.findByRole("button", { name: E.templates.activate }));
    await dialog.findByText("Review the last hour.");
    await userEvent.click(dialog.getByRole("button", { name: E.templates.confirm }));
    await waitFor(() => expect(previews).toBe(2));
    await userEvent.click(dialog.getByRole("button", { name: E.templates.confirm }));
    const posts = calls.filter((c) => c.url.endsWith("/templates/activate")).map(bodyOf);
    expect(posts.map((b) => (b as { previewHash: string }).previewHash)).toEqual([
      "sha256-t.p1",
      "sha256-t.p2",
    ]);
  });

  it("a template update shows the schedule change in words", async () => {
    resetNavigation("/automations/s1");
    const over = {
      origin: "plugin",
      templateRef: { plugin: "ops", name: "hourly-review", version: "1.0.0", hash: "sha256-t" },
      templateUpdate: "available",
    };
    stubApi({
      ...common,
      [`GET ${BASE}/s1`]: ok({ task: task(over) }),
      [`GET ${BASE}/s1/runs`]: ok({ items: [] }),
      [`GET ${BASE}/s1/grants`]: ok({ items: [] }),
      [`GET ${BASE}/s1/template-update`]: ok({
        trigger: [
          { kind: "event", source: "ops", types: ["alert.fired"] },
          { kind: "cron", expr: "30 9 * * *" },
        ],
        grantsAdded: [],
        grantsRemoved: [],
        hash: "sha256-u",
        version: "1.1.0",
      }),
    });
    await renderRouteWithCache("/automations/s1", lastStubRoutes());
    await userEvent.click(screen.getByRole("button", { name: E.templateUpdate.review }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText(/09:30/)).toBeTruthy();
    expect(dialog.getByText(/alert\.fired/)).toBeTruthy();
    expect(dialog.queryByText(/"kind"/)).toBeNull();
  });

  it("zh: the From plugins action and the template title", async () => {
    stubApi(listRoutes());
    await renderRouteWithCache("/automations?view=list", lastStubRoutes(), { locale: "zh" });
    await userEvent.click(screen.getByRole("button", { name: Z.templates.title }));
    expect(await screen.findByText("每小时复盘")).toBeTruthy();
  });
});
