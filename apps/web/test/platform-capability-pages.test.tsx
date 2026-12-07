import { findMixedSections, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import {
  SLACK_CHANNEL_SUMMARY,
  SLACK_CONFIG,
  SLACK_DIRECTORY_ORGS,
  SLACK_LOGIN_SOURCE,
  slackAdminExtension,
} from "./support/slack-extension";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const WEB = "/admin/capabilities/web-tools";
const INVT = "/admin/plugins/extensions";
const DETAIL = "/admin/plugins/extensions/slack";
const STORAGE = "/admin/storage";
const API = "/api/v1/admin/extensions";
const AVAILABILITY = "/api/v1/admin/capability-availability/web-search";
const DEFAULTS = "/api/v1/admin/extension-points";
const extension = slackAdminExtension();
const copy = en.platformCapability;

beforeAll(() => preloadRoute(WEB, INVT, DETAIL, STORAGE));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(path: string, me = ME) {
  resetNavigation(path);
  return renderRouteWithCache(path, lastStubRoutes(), { locale: "en", me });
}

describe("platform capability pages", () => {
  it("refreshes the saved default and the provider row after a pause", async () => {
    let enabled = true;
    const pause = Promise.withResolvers<void>();
    const row = () => ({ point: "web-search", extension: "slack", enabled, effective: enabled });
    const calls = stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
      [`GET ${AVAILABILITY}`]: () => json(200, { providers: [row()] }),
      [`PUT ${AVAILABILITY}/slack`]: async () => {
        await pause.promise;
        enabled = false;
        return json(200, row());
      },
      [`GET ${DEFAULTS}`]: () =>
        json(200, {
          points: [
            {
              point: "web-search",
              candidates: enabled ? ["slack"] : [],
              default: "slack",
              effective: enabled ? "slack" : null,
            },
          ],
        }),
    });
    const { container } = await open(WEB);
    const toggle = await screen.findByRole("switch", { name: "Allow Slack" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(copy.web.default, { exact: true })).not.toBeNull();
    expect(findMixedSections(container)).toEqual([]);
    expect(findNestedBoxes(container)).toEqual([]);
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(true));
    pause.resolve();
    expect(await screen.findByText(copy.web.unavailableDefault)).not.toBeNull();
    expect(screen.getByRole("switch", { name: "Allow Slack" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(bodyOf(calls.find((call) => call.method === "PUT"))).toEqual({ enabled: false });
    expect(calls.filter((call) => call.method === "GET" && call.url === DEFAULTS)).toHaveLength(1);
    expect(calls.filter((call) => call.method === "GET" && call.url === AVAILABILITY)).toHaveLength(
      1,
    );
  });

  it("gates the platform projection on reload and in the mounted view", async () => {
    const calls = stubApi({});
    const view = await open(WEB, { ...ME, account: { ...ME.account, isSuperAdmin: false } });
    expect(view.calls.filter((call) => call.url.startsWith("/api/v1/admin/"))).toEqual([]);
    expect(calls.filter((call) => call.url.startsWith("/api/v1/admin/"))).toEqual([]);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("links a stopped extension to its existing remediation page", async () => {
    const stopped = slackAdminExtension({
      status: "disabled",
      replicas: [],
      desired: { version: "1.4.0", sha256: "a".repeat(64), state: "disabled" },
    });
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [stopped], drainSeconds: 30 }),
      [`GET ${API}/slack/config`]: () => json(200, SLACK_CONFIG),
      [`GET ${API}/slack`]: () => json(200, stopped),
      [`GET ${API}/slack/directory/orgs`]: () => json(200, SLACK_DIRECTORY_ORGS),
      [`GET ${API}/slack/channel-connections/summary`]: () => json(200, SLACK_CHANNEL_SUMMARY),
      [`GET ${API}/slack/org-overrides`]: () => json(200, { overrides: [] }),
      [`GET ${API}/counts/orgs`]: () => json(200, { counts: [{ name: "slack", enabledOrgs: 1 }] }),
      [`GET ${API}/slack/guides`]: () => json(200, { guides: [] }),
      "GET /api/v1/admin/catalog/items": () => json(200, { items: [], nextOffset: null }),
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, { entries: [], missingRequired: [] }),
      "GET /api/v1/admin/extension-permissions/slack/kills": () => json(200, { kills: [] }),
      "GET /api/v1/admin/login-sources": () => json(200, { items: [SLACK_LOGIN_SOURCE] }),
    });
    const { navigate } = await open(INVT);
    const href = (await screen.findByRole("link", { name: /Slack/ })).getAttribute("href");
    expect(href).toBe(DETAIL);
    await navigate(DETAIL);
    expect(await screen.findByRole("heading", { name: "Slack", level: 1 })).not.toBeNull();
    expect(
      await screen.findByRole("region", { name: en.admin.extensions.tab.status.title }),
    ).not.toBeNull();
  });

  it("labels the selected store by registration and presents its configuration link", async () => {
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [extension], drainSeconds: 30 }),
      "GET /api/v1/admin/overview/storage": () =>
        json(200, { extension: "slack", configurationHref: DETAIL }),
    });
    await open(STORAGE);
    expect(await screen.findByText(copy.storage.registered)).not.toBeNull();
    expect(screen.getByText(copy.storage.backendUnchecked)).not.toBeNull();
    expect(
      screen.getByRole("link", { name: copy.storage.configuration }).getAttribute("href"),
    ).toBe(DETAIL);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("offers extension remediation when the answering replica has no selected store", async () => {
    stubApi({
      [`GET ${API}`]: () => json(200, { extensions: [], drainSeconds: 30 }),
      "GET /api/v1/admin/overview/storage": () =>
        json(503, { error: { code: "storage.unavailable", message: "No store" } }),
    });
    await open(STORAGE);
    expect(await screen.findByText(copy.storage.unregistered)).not.toBeNull();
    expect(
      screen.getByRole("link", { name: en.capabilityEntry.extensions }).getAttribute("href"),
    ).toBe(INVT);
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
