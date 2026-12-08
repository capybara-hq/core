// @vitest-environment jsdom
// Management pages are desktop-only on touch (mobile touch plan Task 29, maintainer decision 4):
// the route table flags them and a web test pins the prefixes. Presentation only. The plugins list
// and the channel pages are readable on touch (workspace nav spec, decision 5).
import { describe, expect, it } from "vitest";
import {
  DESKTOP_ONLY_PREFIXES,
  desktopOnlyFor,
  MEMBER_READABLE_ON_TOUCH,
  matchRoute,
  ROUTES,
} from "../src/lib/query/routes";
import { ME } from "./support/render";

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
const concrete = (pattern: string) =>
  pattern.replace(/\[\.\.\.(\w+)\]/g, "x/y").replace(/\[(\w+)\]/g, "x");

describe("desktopOnly routes", () => {
  it("pins the management route prefixes", () => {
    expect([...DESKTOP_ONLY_PREFIXES]).toEqual([
      "/plugins/[itemId]",
      "/plugins/extensions",
      "/marketplace",
      "/capabilities/models",
      "/capabilities/web-tools",
      "/capabilities/context",
      "/capabilities/trigger-sources",
      "/capabilities/file-previews",
      "/settings",
      "/evals",
      "/trajectories",
      "/admin",
    ]);
  });

  it("every route under a prefix is flagged, and no other route is", () => {
    for (const entry of ROUTES) {
      const flagged = DESKTOP_ONLY_PREFIXES.some((p) => under(entry.pattern, p));
      const membersRead = (MEMBER_READABLE_ON_TOUCH as readonly string[]).includes(entry.pattern);
      expect(entry.desktopOnly, entry.pattern).toBe(
        !flagged ? undefined : membersRead ? "orgAdmins" : true,
      );
    }
    // the table has routes under every prefix
    for (const p of DESKTOP_ONLY_PREFIXES)
      expect(
        ROUTES.some((r) => under(r.pattern, p)),
        p,
      ).toBe(true);
  });

  it.each([
    "/",
    "/chat/c1",
    "/conversations",
    "/inbox",
    "/agents",
    "/automations",
    "/files",
    "/skills",
    "/connectors",
    "/devices",
    "/plugins",
    "/channels",
    "/channels/c1",
    "/channels/new",
    "/p/x/y",
    ...ROUTES.filter((r) => under(r.pattern, "/account")).map((r) => concrete(r.pattern)),
  ])("%s is not desktop-only", (path) => {
    expect(matchRoute(path)?.entry.desktopOnly).not.toBe(true);
  });

  it.each([
    "/plugins/x",
    "/plugins/extensions",
    "/plugins/extensions/web-search",
    "/capabilities/file-previews",
  ])("%s is desktop-only for org admins alone: members read it on touch", (path) => {
    const entry = matchRoute(path)?.entry;
    if (entry === undefined) throw new Error(path);
    const as = (role: "member" | "admin" | "owner") => ({
      ...ME,
      memberships: ME.memberships.map((m) => ({ ...m, role })),
    });
    expect(entry.desktopOnly).toBe("orgAdmins");
    expect(desktopOnlyFor(entry, as("member"))).toBe(false);
    expect(desktopOnlyFor(entry, as("admin"))).toBe(true);
    expect(desktopOnlyFor(entry, as("owner"))).toBe(true);
  });

  it.each([
    "/plugins/x/enable",
    "/capabilities/models",
    "/capabilities/models/x",
    "/capabilities/web-tools",
    "/capabilities/context",
    "/capabilities/trigger-sources",
    "/settings/members",
    "/settings/organization",
    "/evals/s/cases/c",
    "/trajectories/c1",
    "/admin",
    "/admin/plugins/import",
    "/admin/p/x/y",
  ])("%s is desktop-only", (path) => {
    expect(matchRoute(path)?.entry.desktopOnly).toBe(true);
  });
});
