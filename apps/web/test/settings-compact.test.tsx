// The org settings tables at 390: members, tokens, automations and the audit log declare their compact
// rows (title, subtitle, trailing; responsive spec §4.2), and the audit log pages by infinite scroll.
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import type { Me } from "../src/lib/session";
import { json, kernelPage, lastStubRoutes, memberDirectory, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { stubWindowWidth } from "./support/width";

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

const O = "/api/v1/orgs/o1";
const T = "2026-11-10T08:00:00.000Z";
const admin: Me = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "admin" }],
};

/** An IntersectionObserver that reports every observed element as in view at once. */
class InView {
  constructor(private readonly cb: IntersectionObserverCallback) {}
  observe(target: Element) {
    this.cb(
      [{ target, isIntersecting: true } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
  disconnect() {}
  unobserve() {}
}

beforeEach(() => {
  stubWindowWidth(390);
  vi.stubGlobal("IntersectionObserver", InView);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const compact = () => within(document.querySelector('[data-part="table-compact"]') as HTMLElement);
const part = (name: string) =>
  Array.from(document.querySelectorAll(`[data-part="compact-${name}"]`)).map((e) => e.textContent);

describe("org settings tables at 390", () => {
  it("members: the name leads, the email under it, the role at the end", async () => {
    resetNavigation("/settings/members");
    stubApi({
      [`GET ${O}/members`]: () =>
        json(
          200,
          kernelPage([
            {
              account: { id: "a2", displayName: "Bob", email: "bob@corp.example", avatarUrl: null },
              role: "member",
              joinedAt: T,
              anonymous: false,
            },
          ]),
        ),
      [`GET ${O}/invitations`]: () => json(200, kernelPage([])),
    });
    await renderRouteWithCache("/settings/members", lastStubRoutes(), { me: admin });
    await screen.findByText("Bob");
    const identity = compact().getByRole("button", {
      name: "Bob",
      description: "bob@corp.example",
    });
    expect(within(identity).getByText("bob@corp.example")).toBeTruthy();
    expect(part("subtitle")).toEqual([]);
    const trailing = document.querySelector('[data-part="compact-trailing"]') as HTMLElement;
    expect(within(trailing).getByRole("combobox")).toBeTruthy();
    expect(part("trailing").join()).toContain(en.members.roles.member);
    expect(compact().queryByText(en.members.columns.joined)).toBeNull();
  });

  it("tokens: the name leads, the role under it, the expiry at the end", async () => {
    resetNavigation("/settings/tokens");
    stubApi({
      [`GET ${O}/service-tokens`]: () =>
        json(200, {
          tokens: [
            {
              id: "t1",
              kind: "service",
              accountId: null,
              orgId: "o1",
              role: "member",
              name: "ci",
              createdAt: T,
              lastUsedAt: null,
              expiresAt: null,
            },
          ],
        }),
    });
    await renderRouteWithCache("/settings/tokens", lastStubRoutes(), { me: admin });
    await screen.findByText("ci");
    expect(part("subtitle")).toContain(en.members.roles.member);
    expect(part("trailing")).toContain(en.tokens.noExpiry);
  });

  it("audit: the action leads, the actor under it, the target as meta, the time at the end", async () => {
    resetNavigation("/settings/audit");
    window.history.replaceState(null, "", "/settings/audit");
    stubApi({
      [`GET ${O}/audit`]: () =>
        json(200, {
          items: [
            {
              id: "9",
              at: T,
              actor: { id: "a1", name: "Grant", email: null, avatarUrl: null },
              viaToken: false,
              viaAgent: false,
              action: "org.created",
              target: "x",
              targetLabel: "Acme",
              targetDeleted: false,
            },
          ],
          page: 1,
          size: 20,
          total: 1,
          totalCapped: false,
          asOf: "9",
          newer: 0,
        }),
      [`GET ${O}/audit/actors`]: () => json(200, { accounts: [], tokens: [], truncated: false }),
    });
    await renderRouteWithCache("/settings/audit", lastStubRoutes(), { me: admin });
    await screen.findAllByText("Grant");
    expect(part("title").join()).toContain(en.admin.audit.actions.orgCreated);
    expect(part("subtitle").join()).toMatch(/^G?Grant$/);
    expect(part("meta").join()).toContain("Acme");
    expect(part("trailing").join()).toMatch(/^2026-/);
  });

  it("automations: the task leads, its owner under it, the state at the end", async () => {
    resetNavigation("/settings/automations");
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
    stubApi({
      [`GET ${O}/settings`]: () => json(200, { settings }),
      [`GET ${O}/automations/event-sources`]: () => json(200, { items: [] }),
      [`GET ${O}/automations`]: () =>
        json(
          200,
          kernelPage([
            {
              id: "s1",
              orgId: "o1",
              accountId: "a2",
              agentId: "ag1",
              name: "Daily report",
              prompt: "x",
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
              nextRunAt: T,
              jitterSeconds: 0,
              expiresAt: null,
              consecutiveFailures: 0,
              lastRun: null,
              createdAt: T,
              updatedAt: T,
            },
          ]),
        ),
      [`GET ${O}/agents`]: () =>
        json(200, { agents: [{ id: "ag1", definition: { name: "Helper" } }] }),
      [`GET ${O}/members/directory`]: () =>
        json(
          200,
          memberDirectory([
            {
              account: { id: "a2", displayName: "Mei", email: null, avatarUrl: null },
              role: "member",
              joinedAt: T,
              anonymous: false,
            },
          ]),
        ),
    });
    await renderRouteWithCache("/settings/automations", lastStubRoutes(), { me: admin });
    await screen.findByText("Daily report");
    expect(part("title").join()).toContain("Daily report");
    expect(await screen.findByText("Mei")).toBeTruthy();
    // the owner is the subtitle, the agent the meta part after it
    expect(part("subtitle").join()).toContain("Mei");
    expect(part("subtitle").join()).not.toContain("Helper");
    expect(await vi.waitFor(() => part("meta").join())).toContain("Helper");
    expect(part("trailing").join()).toContain(en.automations.state.active);
    expect(compact().queryByText(en.automations.columns.lastResult)).toBeNull();
  });
  describe("audit paging at 390", () => {
    const EVENT = (id: string, name: string) => ({
      id,
      at: T,
      actor: { id: "a1", name, email: null, avatarUrl: null },
      viaToken: false,
      viaAgent: false,
      action: "org.created",
      target: "x",
      targetLabel: null,
      targetDeleted: false,
    });
    const PAGE = (items: ReturnType<typeof EVENT>[], page: number) => ({
      items,
      page,
      size: 20,
      total: 21,
      totalCapped: false,
      asOf: "29",
      newer: 0,
    });
    const FIRST = PAGE(
      Array.from({ length: 20 }, (_, i) => EVENT(String(29 - i), "First")),
      1,
    );
    const ACTORS = { accounts: [], tokens: [], truncated: false };
    const SECOND = `${O}/audit?page=2&size=20&asOf=29`;

    it("reads the next page under the snapshot as the end comes into view and stops at the end of the list", async () => {
      resetNavigation("/settings/audit");
      window.history.replaceState(null, "", "/settings/audit");
      const browser = stubApi({
        [`GET ${SECOND}`]: () => json(200, PAGE([EVENT("9", "Second")], 2)),
      });
      await renderRouteWithCache(
        "/settings/audit",
        {
          [`GET ${O}/audit`]: () => json(200, FIRST),
          [`GET ${O}/audit/actors`]: () => json(200, ACTORS),
        },
        { me: admin },
      );
      expect((await screen.findAllByText("Second")).length).toBeGreaterThan(0);
      expect(browser.map((c) => c.url)).toEqual([SECOND]);
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      // appended: the address stays on page 1
      expect(window.location.search).toBe("");
    });

    it("a failed read shows the error with Retry, and Retry reads the page again", async () => {
      resetNavigation("/settings/audit");
      window.history.replaceState(null, "", "/settings/audit");
      let attempts = 0;
      const browser = stubApi({
        [`GET ${SECOND}`]: () => {
          attempts += 1;
          return attempts === 1
            ? json(403, { error: { code: "forbidden", message: "no" } })
            : json(200, PAGE([EVENT("9", "Second")], 2));
        },
      });
      await renderRouteWithCache(
        "/settings/audit",
        {
          [`GET ${O}/audit`]: () => json(200, FIRST),
          [`GET ${O}/audit/actors`]: () => json(200, ACTORS),
        },
        { me: admin },
      );
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(screen.queryByText("Second")).toBeNull();
      await userEvent.setup().click(retry);
      expect((await screen.findAllByText("Second")).length).toBeGreaterThan(0);
      expect(browser).toHaveLength(2);
    });
  });
});
