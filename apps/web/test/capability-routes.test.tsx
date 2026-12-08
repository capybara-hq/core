import { describe, expect, it } from "vitest";
import {
  activeCapabilitySection,
  canReadOrgSurface,
  ORG_CAPABILITY_SECTIONS,
  ORG_CUSTOMIZE_RESOURCES,
  PLATFORM_CAPABILITY_SECTIONS,
} from "../src/lib/capability-routes";
import { adminExtensionHref, extensionHref, retiredTabTarget } from "../src/lib/plugin-surface";
import { matchRoute } from "../src/lib/query/routes";
import { routeWithLocation } from "../src/lib/routes";
import { ME } from "./support/render";

describe("capability routes", () => {
  it("keeps platform sections in the approved order", () => {
    expect(PLATFORM_CAPABILITY_SECTIONS.map(({ id }) => id)).toEqual([
      "models",
      "channels",
      "webTools",
      "devices",
      "loginMethods",
      "directory",
      "filePreviews",
      "context",
      "localAgents",
      "triggerSources",
    ]);
  });

  it("matches descendants without taking neighboring routes", () => {
    expect(
      activeCapabilitySection(
        "/admin/capabilities/models/acme?tab=price#details",
        PLATFORM_CAPABILITY_SECTIONS,
      )?.id,
    ).toBe("models");
    expect(
      activeCapabilitySection(
        "/admin/capabilities/web-tools?tab=fetch",
        PLATFORM_CAPABILITY_SECTIONS,
      )?.id,
    ).toBe("webTools");
    expect(
      activeCapabilitySection("/admin/capabilities/models-legacy", PLATFORM_CAPABILITY_SECTIONS),
    ).toBeUndefined();
    expect(
      activeCapabilitySection("/plugins/extensions/fake%20im", ORG_CUSTOMIZE_RESOURCES)?.id,
    ).toBe("extensions");
    expect(activeCapabilitySection("/plugins/extensions-next", ORG_CUSTOMIZE_RESOURCES)?.id).toBe(
      "plugins",
    );
    expect(activeCapabilitySection("/channels/new", ORG_CAPABILITY_SECTIONS)?.id).toBe("channels");
  });

  it("keeps resource and capability permissions scoped to the current org", () => {
    const me = {
      ...ME,
      currentOrgId: "read",
      memberships: [
        { orgId: "read", name: "Reader", slug: "read", role: "member" },
        { orgId: "manage", name: "Manager", slug: "manage", role: "admin" },
      ],
    };
    const allowed = (entries: typeof ORG_CAPABILITY_SECTIONS | typeof ORG_CUSTOMIZE_RESOURCES) =>
      [...entries].filter(({ min }) => canReadOrgSurface(me, "read", min)).map(({ id }) => id);
    expect(allowed(ORG_CUSTOMIZE_RESOURCES)).toEqual([
      "plugins",
      "extensions",
      "skills",
      "connectors",
    ]);
    expect(allowed(ORG_CAPABILITY_SECTIONS)).toEqual(["channels", "filePreviews"]);
    expect(canReadOrgSurface(me, "manage", "admin")).toBe(false);
    expect(canReadOrgSurface(null, "read", "member")).toBe(false);
  });

  it("prefetches member-visible plugin data and withholds the org model admin queries", () => {
    const me = {
      ...ME,
      account: { ...ME.account, isSuperAdmin: false },
      memberships: ME.memberships.map((membership) => ({ ...membership, role: "member" })),
    };
    const queries = (path: string) => {
      const match = matchRoute(path);
      if (match === null) throw new Error(`No route for ${path}`);
      return match.entry
        .queries({
          me,
          orgId: me.currentOrgId,
          params: match.params,
          search: match.search,
          locale: "en",
          now: 0,
          cookie: () => undefined,
        })
        .map(({ queryKey }) => queryKey);
    };
    for (const path of [
      "/capabilities/models/example?tab=price",
      "/capabilities/web-tools?tab=fetch",
      "/capabilities/context",
      "/capabilities/trigger-sources",
      "/marketplace?tab=discover",
      "/settings/members?tab=directory",
      "/admin/capabilities",
      "/admin/capabilities/models/example",
      "/admin/capabilities/login-methods",
      "/admin/push",
      "/admin/storage",
      "/admin/marketplace",
      "/admin/plugins/extensions",
    ]) {
      expect(queries(path), path).toEqual([]);
    }
    expect(queries("/plugins/extensions")).toEqual([
      ["org", me.currentOrgId, "orgExtensions"],
      ["org", me.currentOrgId, "catalog"],
    ]);
    expect(queries("/plugins")).toEqual([
      ["org", me.currentOrgId, "catalog"],
      ["org", me.currentOrgId, "orgExtensions"],
    ]);
  });

  it("keeps encoded extension names and preserves handoff query and fragment", () => {
    expect(extensionHref({ plugin: "A/B" })).toBe("/plugins/extensions/A%2FB");
    expect(adminExtensionHref({ name: "A/B" })).toBe("/admin/plugins/extensions/A%2FB");
    expect(
      routeWithLocation("/admin/marketplace", "?sourceId=central&q=hello%20world", "#results"),
    ).toBe("/admin/marketplace?sourceId=central&q=hello%20world#results");
    expect(
      retiredTabTarget("/plugins/extensions/fake-im", "?tab=extension&q=hello", "#config"),
    ).toBe("/plugins/extensions/fake-im?q=hello#config");
  });
});
