import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type { Me } from "../src/lib/session";
import { json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const msgs = { zh, en } as const;
const BASE = "/api/v1/orgs/o1";

/** An extension installed on the platform but not loaded: its deployment API key is missing. */
const KEYED = {
  plugin: "keyed-ai",
  version: "1.0.0",
  enabled: false,
  configurable: false,
  permissions: [],
  available: false,
  status: "pending_config",
  reason: "needs_deployment_config",
  provides: ["model-provider@2"],
};

const api = () =>
  stubApi({
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: [KEYED] }),
    [`GET ${BASE}/file-previewers`]: () => json(200, { items: [] }),
    [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
    [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
    "GET /api/v1/auth/sources": () => json(200, { sources: [] }),
  });

const as = (role: "owner" | "admin" | "member", superAdmin: boolean): Me => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: superAdmin },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});

const PATH = "/plugins/extensions/keyed-ai";

beforeEach(() => {
  resetNavigation(PATH);
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The extension page's status section. */
const statusSection = () =>
  screen.findByRole("region", { name: en.plugins.extensionTab.status.title });

/** Spec §14.2 problem 1 / §14.5 item 4: the extension's tab shows why, and the next step by role. */
describe("the extension page: an unavailable extension shows its reason", () => {
  it.each(["zh", "en"] as const)(
    "it says unavailable with the reason; the super admin gets the admin console link (%s)",
    async (locale) => {
      const m = msgs[locale].extensions;
      api();
      await renderRouteWithCache(PATH, lastStubRoutes(), { locale, me: as("owner", true) });
      const status = await screen.findByRole("region", {
        name: msgs[locale].plugins.extensionTab.status.title,
      });
      const label = m.unavailableWith.replace("{reason}", m.reasons.needs_deployment_config);
      expect(within(status).getByText(label).getAttribute("data-tone")).toBe("warn");
      expect(within(status).getByText(m.unavailableNext.superAdmin)).toBeTruthy();
      expect(
        within(status).getByRole("link", { name: m.openAdmin }).getAttribute("href"),
      ).toContain("/admin/plugins/extensions/keyed-ai");
      expect(within(status).getByRole("switch").hasAttribute("disabled")).toBe(true);
    },
  );

  it("an org admin gets their step and no admin console link", async () => {
    const m = en.extensions;
    api();
    await renderRouteWithCache(PATH, lastStubRoutes(), { locale: "en", me: as("admin", false) });
    const status = await statusSection();
    expect(within(status).getByText(m.unavailableNext.orgAdmin)).toBeTruthy();
    expect(within(status).queryByRole("link", { name: m.openAdmin })).toBeNull();
  });
});

describe("plugin icons (maintainer decision 2026-11-08)", () => {
  const icon = `${BASE}/catalog/i1/icon?v=1.0.0`;
  const routes = () =>
    stubApi({
      [`GET ${BASE}/extensions`]: () =>
        json(200, {
          extensions: [
            { ...KEYED, icon },
            { ...KEYED, plugin: "plain-ext", icon: null },
          ],
        }),
      [`GET ${BASE}/catalog`]: () => json(200, { items: [] }),
      [`GET ${BASE}/marketplaces/entries`]: () => json(200, { items: [] }),
      [`GET ${BASE}/file-previewers`]: () => json(200, { items: [] }),
      [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
      [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
      "GET /api/v1/auth/sources": () => json(200, { sources: [] }),
    });

  it("the scoped inventory shows each extension’s icon or initial", async () => {
    resetNavigation("/plugins/extensions");
    routes();
    await renderRouteWithCache("/plugins/extensions", lastStubRoutes(), {
      locale: "en",
      me: as("admin", false),
    });
    const card = (await screen.findByText("keyed-ai", { exact: true })).closest(
      "li",
    ) as HTMLElement;
    const img = card.querySelector('img[data-part="mark-image"]');
    expect(img?.getAttribute("src")).toBe(icon);
    expect(img?.getAttribute("alt")).toBe("");
    const plain = screen.getByText("plain-ext", { exact: true }).closest("li") as HTMLElement;
    expect(plain.querySelector('img[data-part="mark-image"]')).toBeNull();
  });

  it("the extension's page draws the icon on its nameplate", async () => {
    routes();
    await renderRouteWithCache(PATH, lastStubRoutes(), { locale: "en", me: as("admin", false) });
    await statusSection();
    expect(document.querySelector(`img[data-part="mark-image"][src="${icon}"]`)).not.toBeNull();
  });
});
