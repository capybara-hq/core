import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { QueryObserver } from "@tanstack/react-query";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { cdnOriginOf, isCdnOrigin } from "../src/lib/admin";
import { deploymentSettingsQuery } from "../src/lib/query/admin";
import { keys } from "../src/lib/query/keys";
import { orgSettingsQuery } from "../src/lib/query/settings";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { enter } from "./support/input";
import { resetNavigation } from "./support/navigation";
import { ORG_SETTINGS } from "./support/org-settings";
import { preloadRoute, renderRouteWithCache } from "./support/query";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const N = en.admin.settings.deviceNetwork;
type Network = import("../src/lib/org-settings").DevicesNetworkView;
const NETWORK: Network = {
  mode: "allowlist",
  hosts: ["a.example.org"],
  sources: { mode: "default", hosts: "db" },
  locked: { mode: false, hosts: false },
};

const SETTINGS = {
  officialPublisherProof: "require",
  orgCreation: "anyone",
  runConcurrencyOverrides: {},
  priceCurrency: "USD",
  sandboxLimitOverrides: {},
  customConnectors: "allow",
  customSkills: "allow",
  clientExtensions: { enabled: true, disabled: [] as string[] },
  devicesNetwork: NETWORK,
};

const routeMap = (network: Network = NETWORK) => ({
  "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
  "GET /api/v1/platform/theme": () => json(200, null),
  "GET /api/v1/admin/settings": () => json(200, { ...SETTINGS, devicesNetwork: network }),
  "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
  "GET /api/v1/admin/login-sources": () => json(200, { items: [] }),
  "GET /api/v1/admin/ui/arrangement": () => json(200, { slots: [] }),
  "GET /api/v1/admin/extensions": () => json(200, { extensions: [], drainSeconds: 30 }),
  "PUT /api/v1/admin/settings": (c: Call) => {
    const body = bodyOf(c) as { devicesNetwork?: Partial<Network> };
    return json(200, {
      ...SETTINGS,
      devicesNetwork: { ...network, ...body.devicesNetwork },
    });
  },
});

const routes = (network?: Network) => stubApi(routeMap(network));

const sectionOf = async (title: string) =>
  (await screen.findByRole("heading", { name: title })).closest("section") as HTMLElement;

const radioIn = (group: HTMLElement, label: string) =>
  within(group).getByRole("radio", {
    name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  }) as HTMLInputElement;

// The routes' page modules load outside the 5 s per-test timeout: the first test rendering a
// route does not pay Vite's cold transform under parallel load (issue #1582).
beforeAll(() => preloadRoute("/admin/settings"));

beforeEach(() => resetNavigation("/admin/settings"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Public access for devices without an owner", () => {
  it("locks both network controls until the platform save completes", async () => {
    const api = routeMap();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stubApi({
      ...api,
      "PUT /api/v1/admin/settings": async (call) => {
        await held;
        return api["PUT /api/v1/admin/settings"](call);
      },
    });
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(N.title);
    const user = userEvent.setup();
    await user.clear(within(section).getByRole("textbox"));
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    try {
      await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
      expect(radioIn(section, N.open).disabled).toBe(true);
      expect((within(section).getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(true);
    } finally {
      release();
    }
    expect(await screen.findByText(en.admin.settings.saved)).toBeTruthy();
    expect(radioIn(section, N.open).disabled).toBe(false);
  });

  it("keeps both controls locked through an active organization settings refresh", async () => {
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const refresh = vi.fn(() => held);
    stubApi({ ...routeMap(), "GET /api/v1/orgs/o1/settings": refresh });
    const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(N.title);
    const query = orgSettingsQuery("o1");
    client.setQueryData(query.queryKey, {
      ...ORG_SETTINGS,
      effectiveNetwork: { mode: "allowlist", hosts: NETWORK.hosts },
    });
    const observer = new QueryObserver(client, { ...query, refetchOnMount: false });
    const unsubscribe = observer.subscribe(() => {});
    try {
      const user = userEvent.setup();
      await user.clear(within(section).getByRole("textbox"));
      expect(refresh).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      expect(radioIn(section, N.open).disabled).toBe(true);
      expect((within(section).getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(true);
      release(json(200, ORG_SETTINGS));
      expect(await screen.findByText(en.admin.settings.saved)).toBeTruthy();
      expect(observer.getCurrentResult().data?.effectiveNetwork).toEqual({
        mode: "allowlist",
        hosts: [],
      });
    } finally {
      release(json(200, ORG_SETTINGS));
      unsubscribe();
    }
  });

  it("keeps a saved empty platform list when an older settings read arrives late", async () => {
    routes();
    const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(N.title);
    const user = userEvent.setup();
    await user.clear(within(section).getByRole("textbox"));
    const queryKey = deploymentSettingsQuery().queryKey;
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const stale = vi.fn(() => held);
    lastStubRoutes()["GET /api/v1/admin/settings"] = stale;
    const oldRead = client.refetchQueries({ queryKey, exact: true });
    try {
      await waitFor(() => expect(stale).toHaveBeenCalled());
      await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
      expect(await screen.findByText(en.admin.settings.saved)).toBeTruthy();
    } finally {
      release(json(200, SETTINGS));
      await oldRead;
    }
    expect(client.getQueryData(queryKey)).toMatchObject({ devicesNetwork: { hosts: [] } });
  });

  it("sends an explicit empty list and invalidates the affected views across organizations", async () => {
    const calls = routes();
    const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const watched = ["o1", "o2"].flatMap((id) => {
      const k = keys.org(id);
      return [
        k.orgSettings(),
        k.orgSecurity(),
        k.devices(),
        k.device("d"),
        k.permissionPreview("d", "p"),
        k.conversation("c").device(),
        k.conversation("c").permissions(),
      ];
    });
    for (const key of watched) client.setQueryData(key, {});
    const section = await sectionOf(N.title);
    expect(document.getElementById("outside-sandbox")).toBeNull();
    const user = userEvent.setup();
    await user.clear(within(section).getByRole("textbox"));
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      devicesNetwork: { hosts: [] },
    });
    await waitFor(() =>
      expect(watched.every((key) => client.getQueryState(key)?.isInvalidated)).toBe(true),
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it.each(["env", "file", "nacos"] as const)(
    "locks hosts from %s independently and sends only the mode",
    async (source) => {
      const calls = routes({
        ...NETWORK,
        sources: { mode: "db", hosts: source },
        locked: { mode: false, hosts: true },
      });
      await renderRouteWithCache("/admin/settings", lastStubRoutes());
      const section = await sectionOf(N.title);
      expect(section.textContent).toContain("devices.network.hosts");
      expect(within(section).getByRole("textbox")).toHaveProperty("disabled", true);
      const user = userEvent.setup();
      await user.click(radioIn(section, N.open));
      await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
      await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        devicesNetwork: { mode: "open" },
      });
    },
  );

  it("keeps a locked mode fixed and edits the stored hosts in Chinese", async () => {
    const calls = routes({
      ...NETWORK,
      mode: "open",
      sources: { mode: "file", hosts: "db" },
      locked: { mode: true, hosts: false },
    });
    await renderRouteWithCache("/admin/settings", lastStubRoutes(), { locale: "zh" });
    const section = await sectionOf(zh.admin.settings.deviceNetwork.title);
    expect(section.textContent).toContain("devices.network.mode");
    expect(radioIn(section, zh.admin.settings.deviceNetwork.allowlist).disabled).toBe(true);
    const input = within(section).getByRole("textbox");
    expect(input).toHaveProperty("value", "a.example.org");
    const user = userEvent.setup();
    await enter(user, input, "\nB.example.org, a.example.org");
    await user.click(screen.getByRole("button", { name: zh.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      devicesNetwork: { hosts: ["a.example.org", "b.example.org"] },
    });
  });
  it("blocks invalid platform hosts", async () => {
    const calls = routes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const user = userEvent.setup();
    const input = within(await sectionOf(N.title)).getByRole("textbox");
    await user.clear(input);
    await enter(user, input, "127.0.0.1");
    expect(screen.getByRole("button", { name: en.admin.settings.save })).toHaveProperty(
      "disabled",
      true,
    );
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });
});

describe("Permission profile and reach ceilings on /admin/settings", () => {
  it("saves the allowed profile subset and device reach together", async () => {
    const profiles = ["request-approval", "approve-for-me", "full-access"];
    const answer = {
      ...SETTINGS,
      devicesAllowedProfiles: { value: profiles, source: "default" },
      devicesProjectReach: { ceiling: "machine", source: { ceiling: "default" } },
    };
    const calls = stubApi({
      ...routeMap(),
      "GET /api/v1/admin/settings": () => json(200, answer),
      "PUT /api/v1/admin/settings": () => json(200, answer),
    });
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const allowedSection = await sectionOf(en.admin.settings.allowedProfiles.title);
    const projectReachSection = await sectionOf(en.admin.settings.projectReach.title);
    const required = within(allowedSection).getByRole("switch", {
      name: en.chat.permission.profile.requestApproval,
    });
    expect(required).toHaveProperty("disabled", true);
    const user = userEvent.setup();
    await user.click(
      within(allowedSection).getByRole("switch", {
        name: en.chat.permission.profile.fullAccess,
      }),
    );
    await user.click(radioIn(projectReachSection, en.orgSecurity.workspace));
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toMatchObject({
      devicesAllowedProfiles: { value: ["request-approval", "approve-for-me"] },
      devicesProjectReach: { ceiling: "workspace" },
    });
  });
});

it("saves the official marketplace publisher policy as a platform setting", async () => {
  const calls = routes();
  await renderRouteWithCache("/admin/settings", lastStubRoutes());
  const labels = en.admin.settings.publisherProof;
  const section = await sectionOf(labels.title);
  expect(radioIn(section, labels.require).checked).toBe(true);
  const user = userEvent.setup();
  await user.click(radioIn(section, labels["pin-only"]));
  await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
  await waitFor(() =>
    expect(bodyOf(calls.find((call) => call.method === "PUT"))).toEqual({
      officialPublisherProof: "pin-only",
    }),
  );
});

describe("External sharing on /admin/settings", () => {
  const S = en.admin.settings.sharing;
  type Src = "env" | "file" | "nacos" | "db" | "default";
  const stubSharing = (source: Src = "default") =>
    stubApi({
      ...routeMap(),
      "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
      "GET /api/v1/platform/theme": () => json(200, null),
      "GET /api/v1/admin/settings": () =>
        json(200, {
          ...SETTINGS,
          externalSharing: { value: "deny", source },
          shareMaxExpiryDays: { value: 30, source },
          htmlRenderCdnAllowlist: ["https://unpkg.com"],
        }),
      "PUT /api/v1/admin/settings": (c: Call) =>
        json(200, { ...SETTINGS, ...(bodyOf(c) as object) }),
    });

  it("saves the switch, the maximum and the whole allowlist", async () => {
    const calls = stubSharing();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(S.title);
    const user = userEvent.setup();
    await user.click(within(section).getByRole("switch", { name: S.external }));
    const days = within(section).getByRole("spinbutton", { name: S.maxExpiryDays });
    await user.clear(days);
    await enter(user, days, "7");
    const list = within(section).getByRole("textbox", { name: S.cdnAllowlist });
    // Pasting the complete origin exercises one input event on the full form.
    await user.click(list);
    await user.paste("\nHTTPS://CDN.Example.com:8443");
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      externalSharing: "allow",
      shareMaxExpiryDays: 7,
      htmlRenderCdnAllowlist: ["https://unpkg.com", "https://cdn.example.com:8443"],
    });
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("an allowlist entry is checked trimmed and lower-cased, as it is sent", () => {
    expect(isCdnOrigin(" HTTPS://Cdn.Example.COM:8443 ")).toBe(true);
    expect(cdnOriginOf(" HTTPS://Cdn.Example.COM ")).toBe("https://cdn.example.com");
    expect(isCdnOrigin("HTTP://cdn.example.com")).toBe(false);
  });

  it("the allowlist editor rejects HTTP origins and blocks saving", async () => {
    const calls = stubSharing();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(S.title);
    const user = userEvent.setup();
    const list = within(section).getByRole("textbox", { name: S.cdnAllowlist });
    await user.click(list);
    await user.paste("\nhttp://insecure.example.com");
    expect(
      within(section).getByText(S.invalidOrigin.replace("{origin}", "http://insecure.example.com")),
    ).toBeTruthy();
    const save = screen.getByRole("button", { name: en.admin.settings.save });
    expect(save).toHaveProperty("disabled", true);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it.each(["env", "file", "nacos"] as const)("a %s source is read-only", async (source) => {
    stubSharing(source);
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(S.title);
    expect(within(section).getByRole("switch", { name: S.external })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(section).getByRole("spinbutton", { name: S.maxExpiryDays })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(section).getByText(/sharing\.external/)).toBeTruthy();
  });
});

it("saves a zero token ceiling and exact default-currency spend", async () => {
  const calls = routes();
  await renderRouteWithCache("/admin/settings", lastStubRoutes());
  const user = userEvent.setup();
  await enter(
    user,
    await screen.findByRole("textbox", { name: "Maximum organization budget · Token limit" }),
    "0",
  );
  const amount = "98765432101234567890.123456789012345678";
  await enter(
    user,
    screen.getByRole("textbox", { name: "Default member budget · Spend limit" }),
    amount,
  );
  await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
  expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
    modelBudgets: {
      orgCeiling: { tokens: 0 },
      memberDefault: { spend: { amount, currency: "USD" } },
    },
  });
});

it("clears the stored spend while keeping an explicit zero token limit and invalidates budgets in every org", async () => {
  const calls = stubApi({
    ...routeMap(),
    "GET /api/v1/admin/settings": () =>
      json(200, {
        ...SETTINGS,
        modelBudgets: { orgCeiling: { tokens: 0, spend: { amount: "1.25", currency: "EUR" } } },
      }),
  });
  const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
  const budgetKeys = [keys.org("o1").orgSettings(), keys.org("o2").memberBudget("a2")];
  for (const key of budgetKeys) client.setQueryData(key, {});
  const user = userEvent.setup();
  await user.clear(
    await screen.findByRole("textbox", { name: "Maximum organization budget · Spend limit" }),
  );
  await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
  expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
    modelBudgets: { orgCeiling: { tokens: 0 } },
  });
  await waitFor(() =>
    expect(budgetKeys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true]),
  );
});

it("invalidates organization and member budget reads when only the pricing currency changes", async () => {
  routes();
  const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
  const budgetKeys = [keys.org("o1").orgSettings(), keys.org("o2").memberBudget("a2")];
  for (const key of budgetKeys) client.setQueryData(key, {});
  const user = userEvent.setup();
  const currency = await screen.findByRole("textbox", { name: en.admin.settings.currency.label });
  await user.clear(currency);
  await enter(user, currency, "EUR");
  await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
  await waitFor(() =>
    expect(budgetKeys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true]),
  );
});

it("asks for confirmation before shortening platform retention and resubmits the same settings", async () => {
  const retention = {
    conversationDays: null,
    auditDays: null,
    usageDays: null,
    platformAuditDays: 90,
  };
  const calls = stubApi({
    ...routeMap(),
    "GET /api/v1/admin/settings": () => json(200, { ...SETTINGS, retention }),
    "PUT /api/v1/admin/settings": (c) => {
      const body = bodyOf(c) as { confirmRetentionShortening?: true };
      return body.confirmRetentionShortening
        ? json(200, { ...SETTINGS, retention: { ...retention, platformAuditDays: 30 } })
        : json(409, { error: { code: "retention.confirmation_required", message: "Confirm" } });
    },
  });
  await renderRouteWithCache("/admin/settings", lastStubRoutes());
  const field = await screen.findByRole("textbox", { name: "Platform audit retention (days)" });
  const user = userEvent.setup();
  await user.clear(field);
  await enter(user, field, "30");
  await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
  const confirm = await screen.findByRole("dialog", { name: "Shorten data retention?" });
  expect(within(confirm).getByText(/future sweeps/i)).toBeTruthy();
  expect(calls.filter((c) => c.method === "PUT").map(bodyOf)).toEqual([
    { retention: { platformAuditDays: 30 } },
  ]);
  await user.click(within(confirm).getByRole("button", { name: "Confirm shorter retention" }));
  expect(await screen.findByText(en.admin.settings.saved)).toBeTruthy();
  expect(calls.filter((c) => c.method === "PUT").map(bodyOf)).toEqual([
    { retention: { platformAuditDays: 30 } },
    { retention: { platformAuditDays: 30 }, confirmRetentionShortening: true },
  ]);
});
