// @vitest-environment jsdom
// The route table (web query cache spec §3.1) and the page states of `usePageQuery` (§3.3).

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { hydrate, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../src/lib/api";
import { permissionInventoryQuery } from "../src/lib/query/admin";
import { orgCatalogItemQuery } from "../src/lib/query/catalog";
import { orgExtensionsQuery } from "../src/lib/query/channels";
import { makeQueryClient, reviveDehydrated } from "../src/lib/query/client";
import { orgComponentsQuery } from "../src/lib/query/components";
import { connectorsQuery } from "../src/lib/query/conversation";
import { defineQuery } from "../src/lib/query/define";
import { keys } from "../src/lib/query/keys";
import { usePageQuery } from "../src/lib/query/page-query";
import { matchRoute, ROUTES } from "../src/lib/query/routes";
import { pluginInstallsQuery } from "../src/lib/query/settings";
import { prefetchRoute } from "../src/lib/server/query";
import { json, stubApi } from "./support/api";
import { machine, ownerRoutes } from "./support/owner";
import { ME } from "./support/render";

vi.mock("server-only", () => ({}));
// `entry` replaces the matched route entry while set (a test's own `then`).
const override = vi.hoisted(() => ({
  entry: null as null | import("../src/lib/query/routes").RouteEntry,
}));
vi.mock("../src/lib/query/routes", async (original) => {
  const routes = await original<typeof import("../src/lib/query/routes")>();
  return {
    ...routes,
    matchRoute: (path: string) => {
      const m = routes.matchRoute(path);
      return m !== null && override.entry !== null ? { ...m, entry: override.entry } : m;
    },
  };
});
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

afterEach(() => vi.unstubAllGlobals());

const kernelError = (status: number, code: string) =>
  json(status, { error: { code, message: code } });

const APP = join(import.meta.dirname, "../src/app");

/** The app-dir pattern of every `page.tsx` under a route group (`/agents/[id]`, `/` for the root). */
function pagePatterns(group: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, segs: string[]) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, [...segs, name]);
      else if (name === "page.tsx") out.push(`/${segs.join("/")}`);
    }
  };
  walk(join(APP, group), []);
  return out;
}

/** A concrete path for a pattern: each dynamic segment becomes `x<n>`. */
const pathOf = (pattern: string) => {
  let n = 0;
  return pattern.replace(/\[(\.\.\.)?[^\]]+\]/g, () => `x${++n}`);
};

describe("the route table", () => {
  it("every page.tsx under (app) and (auth) matches exactly one route entry", () => {
    const patterns = [...pagePatterns("(app)"), ...pagePatterns("(auth)")];
    expect(patterns.length).toBeGreaterThan(50);
    for (const pattern of patterns) {
      expect(
        ROUTES.filter((r) => r.pattern === pattern),
        pattern,
      ).toHaveLength(1);
      expect(matchRoute(pathOf(pattern))?.entry.pattern, pattern).toBe(pattern);
    }
    // and no entry without its page
    expect(ROUTES.map((r) => r.pattern).sort()).toEqual([...patterns].sort());
  });

  it("static segments win", () => {
    expect(matchRoute("/agents/new")?.entry.pattern).toBe("/agents/new");
    const m = matchRoute("/agents/a1?tab=runs");
    expect(m?.entry.pattern).toBe("/agents/[id]");
    expect(m?.params.id).toBe("a1");
    expect(m?.search.get("tab")).toBe("runs");
    expect(matchRoute("/evals/runs/r1")?.entry.pattern).toBe("/evals/runs/[runId]");
    expect(matchRoute("/evals/s1/run")?.entry.pattern).toBe("/evals/[setId]/run");
    expect(matchRoute("/chat/c%201")?.params.conversationId).toBe("c 1");
  });

  it("prefetches usage only for an explicit org and a pinned UTC window as a super admin", () => {
    const path = "/admin/capacity";
    const to = "2025-12-13T16:00:00.000Z";
    const reads = (suffix: string, me = ME) => {
      const match = matchRoute(path + suffix);
      if (!match) throw new Error("Missing capacity route");
      return match.entry
        .queries?.({
          me,
          orgId: null,
          params: {},
          search: match.search,
          locale: "en",
          cookie: () => undefined,
          now: Date.parse(to),
        })
        .map((q) => q.queryKey);
    };
    const d = keys.deployment();
    const valid = `?orgId=o2&to=${to}&page=3&size=50`;
    expect(reads(valid, { ...ME, account: { ...ME.account, isSuperAdmin: false } })).toEqual([]);
    for (const suffix of [
      "",
      "?orgId=o2",
      `?to=${to}`,
      `${valid}&orgId=o3`,
      "?orgId=o2&to=2999-01-01T00:00:00Z",
    ]) {
      expect(reads(suffix)).toEqual([d.adminOrgs()]);
    }
    expect(reads(valid)).toEqual([d.adminOrgs(), d.extensionUsage("o2", to, 3, 50)]);
  });

  it("prefetches the provider detail’s reads only for super admins", () => {
    const match = matchRoute("/admin/capabilities/models/model-fake");
    expect(match?.entry.pattern).toBe("/admin/capabilities/models/[plugin]");
    expect(match?.params.plugin).toBe("model-fake");
    if (match === null) throw new Error("Missing provider detail route");
    const ctx = {
      params: match.params,
      search: match.search,
      orgId: "o1",
      locale: "en" as const,
      cookie: () => undefined,
      now: 0,
    };
    const deployment = keys.deployment();
    expect(match.entry.queries?.({ ...ctx, me: ME }).map((query) => query.queryKey)).toEqual([
      deployment.adminModels(),
      deployment.extensions(),
      deployment.adminPurposes(),
    ]);
    const me = { ...ME, account: { ...ME.account, isSuperAdmin: false } };
    expect(match.entry.queries?.({ ...ctx, me })).toEqual([]);
  });

  it("prefetches a deployment extension's page only for super admins", () => {
    const match = matchRoute("/admin/plugins/extensions/demo");
    expect(match?.entry.pattern).toBe("/admin/plugins/extensions/[name]");
    if (match === null) throw new Error("Missing deployment extension route");
    const ctx = {
      params: match.params,
      search: match.search,
      orgId: "o1",
      locale: "en" as const,
      cookie: () => undefined,
      now: 0,
    };
    const deployment = keys.deployment();
    expect(match.entry.queries?.({ ...ctx, me: ME }).map((query) => query.queryKey)).toEqual([
      deployment.extensions(),
      deployment.extensionConfig("demo"),
    ]);
    const me = { ...ME, account: { ...ME.account, isSuperAdmin: false } };
    expect(match.entry.queries?.({ ...ctx, me })).toEqual([]);
  });

  it("the plugin page has no extension step; ?tab=permissions also reads the permission inventory", () => {
    const deployment = keys.deployment();
    const keysOf = (path: string) => {
      const match = matchRoute(path);
      expect(match?.entry.pattern).toBe("/admin/plugins/[itemId]");
      if (match === null) throw new Error("Missing plugin page route");
      expect(match.entry.then).toBeUndefined();
      const ctx = {
        params: match.params,
        search: match.search,
        orgId: "o1",
        locale: "en" as const,
        cookie: () => undefined,
        now: 0,
      };
      const me = { ...ME, account: { ...ME.account, isSuperAdmin: false } };
      expect(match.entry.queries?.({ ...ctx, me })).toEqual([]);
      const member = {
        ...me,
        memberships: me.memberships.map((m) => ({ ...m, role: "member" as const })),
      };
      expect(match.entry.queries?.({ ...ctx, me: member })).toEqual([]);
      return (match.entry.queries?.({ ...ctx, me: ME }) ?? []).map((x) => x.queryKey);
    };
    // an old ?tab=extension link reads no extension configuration: the extension page does
    expect(keysOf("/admin/plugins/item-1?tab=extension")).not.toContainEqual(
      deployment.extensionConfig("demo"),
    );
    expect(keysOf("/admin/plugins/item-1")).toContainEqual(deployment.components("theme"));
    expect(keysOf("/admin/plugins/item-1")).not.toContainEqual(permissionInventoryQuery().queryKey);
    expect(keysOf("/admin/plugins/item-1?tab=permissions")).toContainEqual(
      permissionInventoryQuery().queryKey,
    );
  });

  it("the org plugin and extension pages prefetch member reads for members, the installs for org admins only", () => {
    const asMember = {
      ...ME,
      memberships: ME.memberships.map((m) => ({ ...m, role: "member" as const })),
    };
    const asGuest = {
      ...ME,
      memberships: ME.memberships.map((m) => ({ ...m, role: "guest" as const })),
    };
    const ctxOf = (path: string) => {
      const match = matchRoute(path);
      if (match === null) throw new Error(`Missing route ${path}`);
      return {
        match,
        ctx: {
          params: match.params,
          search: match.search,
          orgId: "o1",
          locale: "en" as const,
          cookie: () => undefined,
          now: 0,
        },
      };
    };
    // an old ?tab=extension link reads what the plugin page reads: it goes on to the extension page
    const plugin = ctxOf("/plugins/i1?tab=extension");
    expect(plugin.match.entry.pattern).toBe("/plugins/[itemId]");
    const memberReads = [
      orgCatalogItemQuery("o1", "i1").queryKey,
      orgComponentsQuery("o1", { itemId: "i1" }).queryKey,
      connectorsQuery("o1").queryKey,
      orgExtensionsQuery("o1").queryKey,
    ];
    expect(plugin.match.entry.queries?.({ ...plugin.ctx, me: asGuest })).toEqual([]);
    // a member: no installs (`org.extensions.manage`)
    expect(
      plugin.match.entry.queries?.({ ...plugin.ctx, me: asMember }).map((x) => x.queryKey),
    ).toEqual(memberReads);
    expect(plugin.match.entry.queries?.({ ...plugin.ctx, me: ME }).map((x) => x.queryKey)).toEqual([
      ...memberReads,
      pluginInstallsQuery("o1").queryKey,
    ]);

    const page = ctxOf("/plugins/extensions/crm");
    expect(page.match.entry.pattern).toBe("/plugins/extensions/[name]");
    expect(page.match.entry.queries?.({ ...page.ctx, me: asGuest })).toEqual([]);
    for (const me of [asMember, ME]) {
      expect(page.match.entry.queries?.({ ...page.ctx, me }).map((x) => x.queryKey)).toEqual([
        orgExtensionsQuery("o1").queryKey,
      ]);
    }
  });

  it("a member's extension page prefetch reads no org admin's route: no org copy, no directory sync state", async () => {
    // Slack-like: a channel, a login and a directory, with overridable fields (the member list
    // carries `overrideState`: the kernel's projection drops only permissions and client data)
    const ext = {
      plugin: "slack",
      displayName: null,
      version: "1.0.0",
      enabled: true,
      configurable: true,
      provides: ["channel@1", "identity-source@1", "directory@1"],
      overrideState: "copy",
      needsConfig: false,
      catalogItem: { itemId: "i1", scope: "optional" },
      canonicalItemId: "i1",
      switchable: true,
      pluginUsable: true,
    };
    const asMember = {
      ...ME,
      memberships: ME.memberships.map((m) => ({ ...m, role: "member" as const })),
    };
    const O = "/api/v1/orgs/o1";
    const routes = {
      [`GET ${O}/extensions`]: () => json(200, { extensions: [ext] }),
      [`GET ${O}/catalog/i1`]: () => json(404, { error: { code: "x", message: "x" } }),
      [`GET ${O}/channels`]: () => json(200, { channels: [] }),
      [`GET ${O}/agents`]: () => json(200, { agents: [] }),
      [`GET ${O}/settings`]: () => json(200, { settings: {} }),
      "GET /api/v1/auth/sources": () => json(200, { sources: [] }),
      [`GET ${O}/extensions/slack/overrides`]: () => json(200, { state: "copy", fields: [] }),
      [`GET ${O}/extensions/slack/directory`]: () => json(200, { state: null }),
    };
    const paths = async (me: typeof ME) => {
      const calls = stubApi(routes);
      await prefetchRoute(makeQueryClient(), "/plugins/extensions/slack", { me, orgId: "o1" });
      return calls.map((c) => new URL(c.url, "http://x").pathname).sort();
    };
    expect(await paths(asMember)).toEqual(
      [
        `${O}/extensions`,
        `${O}/catalog/i1`,
        `${O}/channels`,
        `${O}/agents`,
        `${O}/settings`,
        "/api/v1/auth/sources",
      ].sort(),
    );
    // an org admin reads the org copy and the directory sync state too
    const admin = await paths(ME);
    expect(admin).toContain(`${O}/extensions/slack/overrides`);
    expect(admin).toContain(`${O}/extensions/slack/directory`);
  });

  it("prefetches the org model detail for organization admins", () => {
    const match = matchRoute("/capabilities/models/model-fake");
    expect(match?.entry.pattern).toBe("/capabilities/models/[plugin]");
    expect(match?.params.plugin).toBe("model-fake");
    if (match === null) throw new Error("Missing organization model detail route");
    const ctx = {
      params: match.params,
      search: match.search,
      orgId: "o1",
      locale: "en" as const,
      cookie: () => undefined,
      now: 0,
    };
    const org = keys.org("o1");
    expect(match.entry.queries?.({ ...ctx, me: ME }).map((query) => query.queryKey)).toEqual([
      org.modelsCatalog(),
      org.orgExtensions(),
      org.orgPurposes(),
    ]);
    const me = {
      ...ME,
      memberships: ME.memberships.map((membership) => ({ ...membership, role: "member" as const })),
    };
    expect(match.entry.queries?.({ ...ctx, me })).toEqual([]);
  });

  it("an unknown path under (app) resolves to [...rest]", async () => {
    const m = matchRoute("/nope/deeper");
    expect(m?.entry.pattern).toBe("/[...rest]");
    expect(m?.params.rest).toBe("nope/deeper");
    expect(m?.entry.none).toBe("unknown route: 404");
    await expect(prefetchRoute(makeQueryClient(), "/nope", { me: ME, orgId: "o1" })).resolves.toBe(
      "unknown",
    );
    await expect(
      prefetchRoute(makeQueryClient(), "/agents", { me: ME, orgId: "o1" }),
    ).resolves.toBe("ok");
  });

  it("the old /environments and /device pages are gone: the app's 404 (the catch-all)", () => {
    for (const path of ["/environments", "/environments/e1", "/device", "/device?code=BCDF-GHJK"])
      expect(matchRoute(path)?.entry.pattern).toBe("/[...rest]");
  });

  it("/devices/link is the sign-in confirmation, not a device id", () => {
    const m = matchRoute("/devices/link?code=BCDF-GHJK");
    expect(m?.entry.pattern).toBe("/devices/link");
    expect(m?.search.get("code")).toBe("BCDF-GHJK");
    expect(matchRoute("/devices/d1")?.entry.pattern).toBe("/devices/[id]");
    expect(matchRoute("/devices")?.entry.pattern).toBe("/devices");
  });

  it.each([
    { pending: true },
    { retirement: { machineId: "m0", fence: "old" } },
    { ceiling: null },
    { machineId: null },
  ])("skips host prefetch for an unsettled machine %j", async (state) => {
    const D = "/api/v1/orgs/o1/devices/d1";
    const calls = stubApi({
      [`GET ${D}`]: () =>
        json(200, { device: { id: "d1", provider: { declarations: { owner: true } } } }),
      [`GET ${D}/projects`]: () => json(200, { projects: [], base: null, supported: true }),
      ...ownerRoutes(D),
      [`GET ${D}/machine-consents`]: () => json(200, { ...machine, ...state }),
      [`GET ${D}/private-hosts`]: () => json(200, { items: [] }),
    });
    await prefetchRoute(makeQueryClient(), "/devices/d1", { me: ME, orgId: "o1" });
    expect(calls.map((c) => c.url)).not.toContain(`${D}/host-decisions`);
  });

  it.each([
    { owner: false, loggedOut: false, hosts: false },
    { owner: true, loggedOut: true, hosts: true },
    { owner: true, loggedOut: false, hosts: true },
  ])(
    "the device page gates private hosts and grant reads (owner=$owner, loggedOut=$loggedOut)",
    async ({ owner, loggedOut, hosts }) => {
      const D = "/api/v1/orgs/o1/devices/d1";
      const calls = stubApi({
        [`GET ${D}`]: () =>
          json(200, {
            device: { id: "d1", provider: { declarations: { owner } }, dialIn: owner, loggedOut },
          }),
        [`GET ${D}/projects`]: () => json(200, { projects: [], base: null, supported: true }),
        ...ownerRoutes(D),
        [`GET ${D}/private-hosts`]: () => json(200, { items: [] }),
      });
      const qc = makeQueryClient();
      await expect(prefetchRoute(qc, "/devices/d1", { me: ME, orgId: "o1" })).resolves.toBe("ok");
      const expected = [D, `${D}/projects`];
      if (hosts) expected.push(`${D}/private-hosts`);
      expected.push(`${D}/machine-consents`);
      if (owner) expected.push(`${D}/host-decisions`, `${D}/delegations`);
      expect(calls.map((c) => c.url).sort()).toEqual(expected.sort());
    },
  );
});

describe("prefetchRoute's then", () => {
  const key = keys.org("o1").agents();
  const first = defineQuery({
    key,
    fn: () => apiFetch<{ agents: unknown[] }>("/api/v1/orgs/o1/agents"),
    freshness: "orgConfig",
  });
  const entry = (then: () => Promise<void>) => ({
    pattern: "/agents",
    queries: () => [first as never],
    then,
  });
  afterEach(() => {
    override.entry = null;
  });

  it("a rejecting then does not fail the layout; its first wave stays cached", async () => {
    stubApi({ "GET /api/v1/orgs/o1/agents": () => json(200, { agents: [] }) });
    override.entry = entry(() => Promise.reject(new Error("then broke")));
    const qc = makeQueryClient();
    await expect(prefetchRoute(qc, "/agents", { me: ME, orgId: "o1" })).resolves.toBe("ok");
    expect(qc.getQueryData(key)).toEqual({ agents: [] });
  });

  it("the signed-out check still runs after a rejecting then", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/agents": () => kernelError(401, "auth.required"),
      "POST /api/v1/auth/refresh": () => kernelError(401, "auth.required"),
    });
    override.entry = entry(() => Promise.reject(new Error("then broke")));
    await expect(
      prefetchRoute(makeQueryClient(), "/agents", { me: ME, orgId: "o1" }),
    ).rejects.toThrow("REDIRECT /login?returnTo=%2Fagents");
  });
});

describe("usePageQuery", () => {
  const key = [...keys.org("o").all, "agents", "a1"];
  const agentQuery = defineQuery({
    key,
    fn: () => apiFetch<{ id: string }>("/api/v1/orgs/o/agents/a1"),
    freshness: "orgConfig",
  });

  it("stale data then a 404 is notFound", async () => {
    stubApi({ "GET /api/v1/orgs/o/agents/a1": () => kernelError(404, "agent.not_found") });
    const client = makeQueryClient();
    // what a server prefetch long ago left: stale by now, so the mount refetches
    hydrate(
      client,
      reviveDehydrated({
        mutations: [],
        queries: [
          {
            queryKey: key,
            queryHash: JSON.stringify(key),
            dehydratedAt: Date.now() - 60_000,
            state: {
              data: { id: "a1" },
              dataUpdateCount: 1,
              dataUpdatedAt: Date.now() - 60_000,
              error: null,
              errorUpdateCount: 0,
              errorUpdatedAt: 0,
              fetchFailureCount: 0,
              fetchFailureReason: null,
              fetchMeta: null,
              isInvalidated: false,
              status: "success",
              fetchStatus: "idle",
            },
          },
        ],
      }),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => usePageQuery(agentQuery), { wrapper });
    expect(result.current).toEqual({ kind: "ready", data: { id: "a1" }, refreshing: true });
    await waitFor(() => expect(result.current).toEqual({ kind: "notFound" }));
  });

  it("no data yet is loading; another failure is an error with the kernel code and a retry", async () => {
    let status = 503;
    stubApi({
      "GET /api/v1/orgs/o/agents/a1": () =>
        status === 200 ? json(200, { id: "a1" }) : kernelError(status, "upstream_failed"),
    });
    const client = makeQueryClient();
    client.setDefaultOptions({ queries: { retry: false } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => usePageQuery(agentQuery), { wrapper });
    expect(result.current).toEqual({ kind: "loading" });
    await waitFor(() => expect(result.current.kind).toBe("error"));
    const state = result.current as { kind: "error"; code: string; retry(): void };
    expect(state.code).toBe("upstream_failed");
    status = 200;
    state.retry();
    await waitFor(() =>
      expect(result.current).toEqual({ kind: "ready", data: { id: "a1" }, refreshing: false }),
    );
  });
});
