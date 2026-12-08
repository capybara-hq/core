// Customize shares one secondary menu across its workbench and capability pages.
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { pathLevel } from "../src/components/shell/levels";
import { activeNavOf, personalizePageOf } from "../src/components/shell/nav";
import type { OrgRole } from "../src/lib/members";
import { json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { stubPointer } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const ADMIN = [
  "/marketplace",
  "/plugins",
  "/plugins/extensions",
  "/skills",
  "/connectors",
  "/channels",
  "/capabilities/models",
  "/capabilities/web-tools",
  "/capabilities/file-previews",
  "/capabilities/context",
  "/capabilities/trigger-sources",
];
const MEMBER = [
  "/plugins",
  "/plugins/extensions",
  "/skills",
  "/connectors",
  "/channels",
  "/capabilities/file-previews",
];

beforeAll(() => preloadRoute("/skills", "/connectors"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Customize", () => {
  it("keeps the one sidebar entry current on each canonical route and detail", () => {
    for (const href of ["/capabilities", ...ADMIN]) {
      expect(pathLevel(href), href).toBe("first");
      expect(activeNavOf(href), href).toBe("personalize");
    }
    for (const href of [
      "/channels/new",
      "/plugins/extensions/model-fake",
      "/marketplace?tab=discover",
      "/capabilities/models/fake%2Fprovider",
      "/capabilities/web-tools?tab=fetch",
    ]) {
      expect(activeNavOf(href), href).toBe("personalize");
    }
    expect(activeNavOf("/admin/capabilities/models")).toBe("admin");
    expect(activeNavOf("/capabilities-extra")).toBe("");
  });

  it("identifies the most specific page within Customize", () => {
    expect(personalizePageOf("/channels/new")).toBe("channels");
    expect(personalizePageOf("/plugins/item/enable")).toBe("plugins");
    expect(personalizePageOf("/plugins/extensions/x")).toBe("extensions");
    expect(personalizePageOf("/capabilities/web-tools?tab=fetch")).toBe("webTools");
    expect(personalizePageOf("/admin/plugins")).toBeUndefined();
    expect(zh.nav.personalize).toBe("个性化");
  });

  const org = "/api/v1/orgs/o1";
  const routes = {
    [`GET ${org}/skills`]: () => json(200, { skills: [] }),
    [`GET ${org}/connectors`]: () => json(200, { connectors: [] }),
    [`GET ${org}/components`]: () => json(200, { components: [] }),
    [`GET ${org}/catalog`]: () => json(200, { items: [] }),
  };
  const viewer = (role: OrgRole) => ({
    ...ME,
    memberships: ME.memberships.map((membership) => ({ ...membership, role })),
  });

  it.each([
    ["/skills", "admin", false, ADMIN],
    ["/skills", "member", true, MEMBER],
    ["/connectors", "owner", true, ADMIN],
    ["/connectors", "member", false, MEMBER],
    ["/connectors", "guest", true, ["/connectors"]],
  ] as const)("%s shares the %s menu with touch=%s", async (path, role, touch, hrefs) => {
    resetNavigation(path);
    stubPointer(touch);
    stubApi(routes);
    await renderRouteWithCache(path, routes, { me: viewer(role) });
    const nav = document.querySelector<HTMLElement>('[data-part="settings-nav"]');
    if (nav === null) throw new Error("Missing Customize menu");
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(hrefs);
    expect(
      links
        .filter((link) => link.getAttribute("aria-current") === "page")
        .map((link) => link.getAttribute("href")),
    ).toEqual([path]);
    if (role === "guest") expect(within(nav).queryByText(en.capabilityEntry.hub)).toBeNull();
    else expect(within(nav).getByText(en.capabilityEntry.hub)).toBeTruthy();
  });

  it("keeps Skills unavailable to guests without reading the library", async () => {
    resetNavigation("/skills");
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache("/skills", routes, { me: viewer("guest") });
    expect(document.querySelector('[data-kind="no-access"]')).not.toBeNull();
    expect(screen.queryByRole("link", { name: en.capabilityEntry.skills })).toBeNull();
    expect([...calls, ...browser].some(({ url }) => url === `${org}/skills`)).toBe(false);
  });
});
