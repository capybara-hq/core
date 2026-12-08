import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error the config is plain ESM without types
import config from "../next.config.mjs";

type Redirect = { source: string; destination: string; permanent: boolean };

describe("next.config redirects", () => {
  it("/chat redirects permanently to /, the new conversation (maintainer decision 2026-11-07)", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    expect(redirects).toContainEqual({ source: "/chat", destination: "/", permanent: true });
    // only the exact path: `/chat/<id>` stays the conversation page, and nothing redirects `/`
    expect(redirects.filter((r) => r.source.startsWith("/chat"))).toHaveLength(1);
    expect(redirects.filter((r) => r.source === "/")).toHaveLength(0);
  });

  it("/ is the new conversation's page; /chat has none, /chat/[conversationId] stays", () => {
    const app = join(dirname(fileURLToPath(import.meta.url)), "../src/app/(app)");
    expect(existsSync(join(app, "page.tsx"))).toBe(true);
    expect(existsSync(join(app, "chat/page.tsx"))).toBe(false);
    expect(existsSync(join(app, "chat/[conversationId]/page.tsx"))).toBe(true);
  });

  it("old personal settings paths redirect permanently to /account/…", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    for (const page of ["connections", "grants", "identities"]) {
      expect(redirects).toContainEqual({
        source: `/settings/${page}`,
        destination: `/account/${page}`,
        permanent: true,
      });
      expect(redirects).toContainEqual({
        source: `/:locale(zh|en)/settings/${page}`,
        destination: `/:locale/account/${page}`,
        permanent: true,
      });
    }
  });

  it("智能体模板 moved into /agents (ruling P4-14): the list to its 模板 tab, a detail to the template page", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    for (const [source, destination] of [
      ["/agent-templates", "/agents?tab=templates"],
      ["/:locale(zh|en)/agent-templates", "/:locale/agents?tab=templates"],
      ["/agent-templates/:id", "/agents/templates/:id"],
      ["/:locale(zh|en)/agent-templates/:id", "/:locale/agents/templates/:id"],
    ]) {
      // temporary (307): the old path never shipped, so no browser keeps the move
      expect(redirects).toContainEqual({ source, destination, permanent: false });
    }
    // no page answers there any more: the redirects are the only answer
    const app = join(dirname(fileURLToPath(import.meta.url)), "../src/app/(app)");
    expect(existsSync(join(app, "agent-templates"))).toBe(false);
  });

  it("/agents/templates without an id goes to the 模板 tab (307)", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    for (const [source, destination] of [
      ["/agents/templates", "/agents?tab=templates"],
      ["/:locale(zh|en)/agents/templates", "/:locale/agents?tab=templates"],
    ]) {
      expect(redirects).toContainEqual({ source, destination, permanent: false });
    }
  });

  it("the org's Extensions page moved into the Plugins surface for good, query kept (308)", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    expect(redirects).toContainEqual({
      source: "/extensions",
      destination: "/plugins",
      permanent: true,
    });
    expect(redirects).toContainEqual({
      source: "/:locale(zh|en)/extensions",
      destination: "/:locale/plugins",
      permanent: true,
    });
    // nothing else of the workspace under /extensions moves (the admin console's are below)
    expect(
      redirects.filter((r) => r.source.includes("extensions") && !r.source.includes("admin")),
    ).toHaveLength(2);
    // no page answers there any more: the redirect is the only answer
    const app = join(dirname(fileURLToPath(import.meta.url)), "../src/app/(app)");
    expect(existsSync(join(app, "extensions"))).toBe(false);
    expect(existsSync(join(app, "plugins/extensions/[name]/page.tsx"))).toBe(true);
  });

  it("the admin console's Extensions pages moved into the platform Plugins surface for good, query kept (308)", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    const admin = redirects.filter((r) => r.source.includes("admin/extensions"));
    expect(admin).toEqual([
      { source: "/admin/extensions", destination: "/admin/plugins", permanent: true },
      {
        source: "/admin/extensions/:name",
        destination: "/admin/plugins/extensions/:name",
        permanent: true,
      },
      {
        source: "/:locale(zh|en)/admin/extensions",
        destination: "/:locale/admin/plugins",
        permanent: true,
      },
      {
        source: "/:locale(zh|en)/admin/extensions/:name",
        destination: "/:locale/admin/plugins/extensions/:name",
        permanent: true,
      },
    ]);
    // no page answers there any more; an extension's page lives in the Plugins family and goes on
    // to its plugin's extension page when it has one
    const app = join(dirname(fileURLToPath(import.meta.url)), "../src/app/(app)");
    expect(existsSync(join(app, "admin/extensions"))).toBe(false);
    expect(existsSync(join(app, "admin/plugins/extensions/[name]/page.tsx"))).toBe(true);
  });

  it("hands legacy capabilities and marketplace addresses over to the canonical pages", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    for (const [source, target] of [
      ["/admin/plugins/market", "/admin/marketplace"],
      ["/admin/plugins/sources", "/admin/marketplace/sources"],
      ["/admin/models", "/admin/capabilities/models"],
      ["/admin/models/:plugin", "/admin/capabilities/models/:plugin"],
      ["/settings/models", "/capabilities/models"],
      ["/settings/models/:plugin", "/capabilities/models/:plugin"],
    ]) {
      expect(redirects).toContainEqual({ source, destination: target, permanent: false });
      expect(redirects).toContainEqual({
        source: `/:locale(zh|en)${source}`,
        destination: `/:locale${target}`,
        permanent: false,
      });
    }
    const login = redirects.filter(({ source }) => source.endsWith("/admin/settings"));
    expect(login).toHaveLength(2);
    for (const redirect of login) {
      expect(redirect).toMatchObject({
        has: [{ type: "query", key: "tab", value: "login(?:-methods)?" }],
        permanent: false,
      });
    }
  });

  it("keeps the connector install redirect", async () => {
    const redirects = (await config.redirects()) as Redirect[];
    expect(redirects.some((r) => r.source === "/:locale(zh|en)/apps/new")).toBe(true);
  });
});
