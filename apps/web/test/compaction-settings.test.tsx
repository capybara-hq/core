import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

/**
 * 对话压缩 on both settings pages (context compaction spec §4.8): the platform's defaults on
 * /admin/settings, and the organization's override with the "follow the platform" state on
 * /settings/organization.
 */

const T = en.compaction;
const PLATFORM = {
  enabled: true,
  threshold: 0.9,
  keepRecentTurns: 4,
  reserveTokens: 12_000,
  maxOutputTokens: 20_000,
  idleEnabled: true,
  idleMinTokensFloor: 200_000,
  idleMinWindowRatio: 0.3,
  idleDelayMinutes: 30,
};

const DEPLOYMENT = {
  deviceNetwork: {
    mode: "open",
    hosts: [],
    sources: { mode: "default", hosts: "default" },
    locked: { mode: false, hosts: false },
  },
  compaction: PLATFORM,
};

const ADMIN_SETTINGS = {
  orgCreation: "anyone",
  runConcurrencyOverrides: {},
  priceCurrency: "USD",
  sandboxLimitOverrides: {},
  customConnectors: "allow",
  customSkills: "allow",
  clientExtensions: { enabled: true, disabled: [] as string[] },
  compaction: PLATFORM,
};

const adminRoutes = () =>
  stubApi({
    "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
    "GET /api/v1/platform/theme": () => json(200, null),
    "GET /api/v1/admin/settings": () => json(200, ADMIN_SETTINGS),
    "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
    "GET /api/v1/admin/login-sources": () => json(200, { items: [] }),
    "GET /api/v1/admin/ui/arrangement": () => json(200, { slots: [] }),
    "GET /api/v1/admin/extensions": () => json(200, { extensions: [], drainSeconds: 30 }),
    "PUT /api/v1/admin/settings": (c: Call) => {
      const body = bodyOf(c) as { compaction?: Record<string, unknown> };
      return json(200, {
        ...ADMIN_SETTINGS,
        ...body,
        compaction: { ...PLATFORM, ...body.compaction },
      });
    },
  });

const orgRoutes = (settings: Record<string, unknown>) =>
  stubApi({
    "GET /api/v1/orgs/o1/settings": () =>
      json(200, {
        settings,
        deployment: DEPLOYMENT,
        effectiveNetwork: { mode: "open", hosts: [] },
      }),
    "GET /api/v1/orgs/o1/ui/contributions": () => json(200, { items: [] }),
    "GET /api/v1/orgs/o1/network-allowances": () => json(200, { allowances: [] }),
    "PATCH /api/v1/orgs/o1/settings": (c: Call) =>
      json(200, {
        settings: bodyOf(c),
        deployment: DEPLOYMENT,
        effectiveNetwork: { mode: "open", hosts: [] },
      }),
  });

const sectionOf = async (title: string) =>
  (await screen.findByRole("heading", { name: title })).closest("section") as HTMLElement;
const textbox = (section: HTMLElement, label: string) =>
  within(section).getByRole("textbox", { name: label }) as HTMLInputElement;

beforeEach(() => resetNavigation());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("对话压缩 settings", () => {
  it("platform: shows the idle fields; turning idleEnabled off disables the size fields and saves only it", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(T.title);
    expect(textbox(section, T.idleMinTokensFloor.label).value).toBe("200000");
    expect(textbox(section, T.idleMinWindowRatio.label).value).toBe("0.3");
    expect(textbox(section, T.idleMinTokensFloor.label).disabled).toBe(false);

    const user = userEvent.setup();
    await user.click(within(section).getByRole("switch", { name: T.idleEnabled.label }));
    expect(textbox(section, T.idleMinTokensFloor.label).disabled).toBe(true);
    expect(textbox(section, T.idleMinWindowRatio.label).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      compaction: { idleEnabled: false },
    });
  });

  it("platform: the idle delay shows 30, follows idleEnabled and saves only itself", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(T.title);
    const delay = textbox(section, T.idleDelayMinutes.label);
    expect(delay.value).toBe("30");
    expect(delay.disabled).toBe(false);
    const user = userEvent.setup();
    await user.clear(delay);
    await user.type(delay, "60");
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      compaction: { idleDelayMinutes: 60 },
    });
    await user.click(within(section).getByRole("switch", { name: T.idleEnabled.label }));
    expect(textbox(section, T.idleDelayMinutes.label).disabled).toBe(true);
  });

  it("platform: an idle delay outside 5 to 1440 is not committed", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(T.title);
    const delay = textbox(section, T.idleDelayMinutes.label);
    const user = userEvent.setup();
    await user.clear(delay);
    await user.type(delay, "2");
    await user.tab();
    expect(textbox(section, T.idleDelayMinutes.label).value).toBe("30");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("org: follows the platform's idle delay and saves an override", async () => {
    resetNavigation("/settings/organization");
    const calls = orgRoutes({ toolSearch: "on" });
    await renderRouteWithCache("/settings/organization", lastStubRoutes());
    const section = await sectionOf(T.title);
    expect(textbox(section, T.idleDelayMinutes.label).value).toBe("30");
    expect(textbox(section, T.idleDelayMinutes.label).disabled).toBe(true);
    const user = userEvent.setup();
    await user.click(within(section).getByRole("checkbox", { name: T.follow }));
    const delay = textbox(section, T.idleDelayMinutes.label);
    await user.clear(delay);
    await user.type(delay, "90");
    const row = screen.getByRole("region", { name: "Pending changes" });
    await user.click(within(row).getByRole("button", { name: en.orgSettings.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      compaction: { idleDelayMinutes: 90 },
    });
  });

  it("the idle copy is mode-neutral in both locales", () => {
    expect(T.idleEnabled.label).toBe("Compact idle conversations in the background");
    expect(zh.compaction.idleEnabled.label).toBe("空闲时在后台压缩");
    expect(T.idleEnabled.hint).toContain(
      "With a compaction model set, this runs after the idle delay below",
    );
    expect(zh.compaction.idleEnabled.hint).toContain(
      "配置了摘要压缩模型时，在下面的空闲时长后压缩",
    );
    expect(T.idleDelayMinutes.label).toBe("Compact after idle for (minutes)");
    expect(zh.compaction.idleDelayMinutes.label).toBe("空闲多久后压缩（分钟）");
  });

  it("platform: an idle floor below the range is not committed", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(T.title);
    const floor = textbox(section, T.idleMinTokensFloor.label);
    const user = userEvent.setup();
    await user.clear(floor);
    await user.type(floor, "1000");
    await user.tab();
    expect(textbox(section, T.idleMinTokensFloor.label).value).toBe("200000");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("org: follows the platform's idle fields and saves an override of the ratio", async () => {
    resetNavigation("/settings/organization");
    const calls = orgRoutes({ toolSearch: "on" });
    await renderRouteWithCache("/settings/organization", lastStubRoutes());
    const section = await sectionOf(T.title);
    expect(textbox(section, T.idleMinWindowRatio.label).value).toBe("0.3");
    expect(textbox(section, T.idleMinWindowRatio.label).disabled).toBe(true);
    const user = userEvent.setup();
    await user.click(within(section).getByRole("checkbox", { name: T.follow }));
    const ratio = textbox(section, T.idleMinWindowRatio.label);
    await user.clear(ratio);
    await user.type(ratio, "0.5");
    const row = screen.getByRole("region", { name: "Pending changes" });
    await user.click(within(row).getByRole("button", { name: en.orgSettings.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      compaction: { idleMinWindowRatio: 0.5 },
    });
  });

  it("platform: saves only the changed threshold and refreshes the cached org settings", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
    // an org's settings carry the platform compaction values the org page follows
    client.setQueryData(keys.org("o1").orgSettings(), { settings: {} });
    const section = await sectionOf(T.title);
    const threshold = textbox(section, T.threshold.label);
    expect(threshold.value).toBe("0.9");
    expect(textbox(section, T.keepRecentTurns.label).value).toBe("4");

    const user = userEvent.setup();
    await user.clear(threshold);
    await user.type(threshold, "0.7");
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      compaction: { threshold: 0.7 },
    });
    await waitFor(() =>
      expect(client.getQueryState(keys.org("o1").orgSettings())?.isInvalidated).toBe(true),
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("platform: an out-of-range draft is not committed and reverts on blur", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(T.title);
    const threshold = textbox(section, T.threshold.label);
    const user = userEvent.setup();
    await user.clear(threshold);
    await user.type(threshold, "0.99");
    expect(threshold.value).toBe("0.99");
    await user.tab();
    expect(textbox(section, T.threshold.label).value).toBe("0.9");
    // nothing to save: the page has no pending changes
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(screen.queryByRole("button", { name: en.admin.settings.save })).toBeTruthy();
  });

  it("org: follows the platform (fields read-only) until the checkbox is turned off", async () => {
    resetNavigation("/settings/organization");
    const calls = orgRoutes({ toolSearch: "on" });
    await renderRouteWithCache("/settings/organization", lastStubRoutes());
    const section = await sectionOf(T.title);
    const follow = within(section).getByRole("checkbox", { name: T.follow }) as HTMLInputElement;
    expect(follow.checked).toBe(true);
    expect(textbox(section, T.threshold.label).value).toBe("0.9");
    expect(textbox(section, T.threshold.label).disabled).toBe(true);

    const user = userEvent.setup();
    await user.click(follow);
    expect(follow.checked).toBe(false);
    expect(textbox(section, T.threshold.label).disabled).toBe(false);
    // turning follow off and on again without an edit is no change at all
    await user.click(follow);
    expect(follow.checked).toBe(true);
    expect(screen.queryByRole("region", { name: "Pending changes" })).toBeNull();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    await user.click(follow);
    const threshold = textbox(section, T.threshold.label);
    await user.clear(threshold);
    await user.type(threshold, "0.6");
    const row = screen.getByRole("region", { name: "Pending changes" });
    await user.click(within(row).getByRole("button", { name: en.orgSettings.save }));
    // only the field the admin edited: the rest keep following the platform, so a later
    // platform change (such as reserveTokens) still reaches the org
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      compaction: { threshold: 0.6 },
    });
  });

  it("org: an existing override wins and checking follow clears it", async () => {
    resetNavigation("/settings/organization");
    const calls = orgRoutes({ toolSearch: "on", compaction: { threshold: 0.6 } });
    await renderRouteWithCache("/settings/organization", lastStubRoutes());
    const section = await sectionOf(T.title);
    const follow = within(section).getByRole("checkbox", { name: T.follow }) as HTMLInputElement;
    expect(follow.checked).toBe(false);
    // the org's threshold wins; the fields it leaves out follow the platform
    expect(textbox(section, T.threshold.label).value).toBe("0.6");
    expect(textbox(section, T.reserveTokens.label).value).toBe("12000");

    const user = userEvent.setup();
    await user.click(follow);
    const row = screen.getByRole("region", { name: "Pending changes" });
    await user.click(within(row).getByRole("button", { name: en.orgSettings.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ compaction: null });
  });
});

describe("Loop detection settings", () => {
  it("platform submits only the edited count and drops an invalid draft", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(en.loopDetection.title);
    const field = textbox(section, en.loopDetection.sameToolThreshold);
    expect(field.value).toBe("5");
    const user = userEvent.setup();
    await user.clear(field);
    await user.type(field, "1");
    await user.tab();
    expect(field.value).toBe("5");
    await user.clear(field);
    await user.type(field, "33");
    await user.tab();
    expect(field.value).toBe("5");
    await user.clear(field);
    await user.type(field, "8");
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        loopDetection: { sameToolThreshold: 8 },
      }),
    );
  });

  it("keeps the side model off until explicitly enabled", async () => {
    resetNavigation("/admin/settings");
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(en.loopDetection.title);
    const interval = textbox(section, en.loopDetection.noProgressSteps);
    expect(interval.disabled).toBe(true);
    const user = userEvent.setup();
    await user.click(
      within(section).getByRole("switch", { name: en.loopDetection.sideModelEnabled }),
    );
    expect(interval.disabled).toBe(false);
    expect(interval.value).toBe("12");
    await user.clear(interval);
    await user.type(interval, "20");
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        loopDetection: { sideModelEnabled: true, noProgressSteps: 20 },
      }),
    );
  });

  it("org can restore inheritance for all loop settings", async () => {
    resetNavigation("/settings/organization");
    const calls = orgRoutes({ toolSearch: "on", loopDetection: { alternatingCycles: 7 } });
    await renderRouteWithCache("/settings/organization", lastStubRoutes());
    const section = await sectionOf(en.loopDetection.title);
    const field = textbox(section, en.loopDetection.alternatingCycles);
    expect(field.value).toBe("7");
    const user = userEvent.setup();
    await user.click(within(section).getByRole("checkbox", { name: en.loopDetection.follow }));
    expect(field.value).toBe("4");
    expect(field.disabled).toBe(true);
    const row = screen.getByRole("region", { name: "Pending changes" });
    await user.click(within(row).getByRole("button", { name: en.orgSettings.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ loopDetection: null });
  });
});
