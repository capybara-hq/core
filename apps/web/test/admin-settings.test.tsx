import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { cdnOriginOf, isCdnOrigin } from "../src/lib/admin";
import { keys } from "../src/lib/query/keys";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { enter } from "./support/input";
import { resetNavigation } from "./support/navigation";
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

/**
 * The device sandbox settings on the admin settings page: running outside the sandbox
 * (`devicesOutsideSandbox`, allowed or off) and the device network (`devicesNetwork`, a default and
 * a ceiling, each open or allowlist), each with its source line (env / file / nacos / db /
 * default; a startup-config value is read-only), and a save that invalidates every org's settings
 * and devices. A signed-in super admin may set them either way; only an API token or the Platform
 * tool may narrow alone (a kernel rule, tested there).
 */

const A = en.admin.settings.outsideSandbox;
const N = en.admin.settings.deviceNetwork;

type Source = "env" | "file" | "nacos" | "db" | "default";
type Outside = { permission: "allowed" | "off"; source: Source };
type Network = {
  default: "open" | "allowlist";
  ceiling: "open" | "allowlist";
  sources: { default: Source; ceiling: Source };
};

const NETWORK: Network = {
  default: "open",
  ceiling: "open",
  sources: { default: "default", ceiling: "default" },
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
  devicesOutsideSandbox: { permission: "allowed", source: "default" } as Outside,
  devicesNetwork: NETWORK,
};

const routeMap = (
  outside: Outside = SETTINGS.devicesOutsideSandbox,
  network: Network = NETWORK,
) => ({
  "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
  "GET /api/v1/platform/theme": () => json(200, null),
  "GET /api/v1/admin/settings": () =>
    json(200, { ...SETTINGS, devicesOutsideSandbox: outside, devicesNetwork: network }),
  "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
  "GET /api/v1/admin/login-sources": () => json(200, { items: [] }),
  "GET /api/v1/admin/ui/arrangement": () => json(200, { slots: [] }),
  "GET /api/v1/admin/extensions": () => json(200, { extensions: [], drainSeconds: 30 }),
  "PUT /api/v1/admin/settings": (c: Call) => {
    const body = bodyOf(c) as {
      devicesOutsideSandbox?: { permission?: string };
      devicesNetwork?: { default?: string; ceiling?: string };
    };
    return json(200, {
      ...SETTINGS,
      devicesOutsideSandbox: {
        permission: body.devicesOutsideSandbox?.permission ?? outside.permission,
        source: "db",
      },
      devicesNetwork: { ...network, ...body.devicesNetwork },
    });
  },
});

const routes = (outside?: Outside, network?: Network) => stubApi(routeMap(outside, network));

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

describe("Run outside the sandbox on /admin/settings", () => {
  it("turning it off saves devicesOutsideSandbox and invalidates every org's settings and devices", async () => {
    const calls = routes();
    const { client } = await renderRouteWithCache("/admin/settings", lastStubRoutes());
    client.setQueryData(keys.org("o1").orgSettings(), { settings: {} });
    client.setQueryData(keys.org("o1").devices(), { devices: [] });
    const section = await sectionOf(A.title);
    const user = userEvent.setup();
    expect(radioIn(section, A.allowed).checked).toBe(true);
    expect(within(section).getByText(`Source: ${A.sources.default}`)).toBeTruthy();
    await user.click(radioIn(section, A.off));
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      devicesOutsideSandbox: { permission: "off" },
    });
    await waitFor(() =>
      expect(client.getQueryState(keys.org("o1").orgSettings())?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(keys.org("o1").devices())?.isInvalidated).toBe(true);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it.each(["env", "file", "nacos", "db", "default"] as const)(
    "the source line names where the switch comes from (%s)",
    async (source) => {
      const locked = source === "env" || source === "file" || source === "nacos";
      routes({ permission: locked ? "off" : "allowed", source });
      await renderRouteWithCache("/admin/settings", lastStubRoutes());
      const section = await sectionOf(A.title);
      for (const radio of within(section).getAllByRole("radio")) {
        expect((radio as HTMLInputElement).disabled).toBe(locked);
      }
      const expected = locked
        ? `${A.sources[source]} · devices.outsideSandbox`
        : `Source: ${A.sources[source]}`;
      expect(within(section).getByText(expected)).toBeTruthy();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("a startup-config value is read-only with its source in Chinese too", async () => {
    routes({ permission: "off", source: "file" });
    await renderRouteWithCache("/admin/settings", lastStubRoutes(), { locale: "zh" });
    const z = zh.admin.settings.outsideSandbox;
    const section = await sectionOf(z.title);
    for (const radio of within(section).getAllByRole("radio")) {
      expect((radio as HTMLInputElement).disabled).toBe(true);
    }
    expect(within(section).getByText(`${z.sources.file} · devices.outsideSandbox`)).toBeTruthy();
  });

  it("a signed-in super admin may raise it: the page sends permission allowed", async () => {
    const calls = routes({ permission: "off", source: "db" });
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(A.title);
    const user = userEvent.setup();
    expect(radioIn(section, A.off).checked).toBe(true);
    // The narrow-only rule (an API token or the Platform tool may only turn it off) lives in the
    // kernel; a session PUT may raise, and this asserts the real write the page makes.
    await user.click(radioIn(section, A.allowed));
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      devicesOutsideSandbox: { permission: "allowed" },
    });
  });
});

describe("Device network on /admin/settings", () => {
  it("narrowing the ceiling to the allowlist takes the default with it; one PUT", async () => {
    const calls = routes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(N.title);
    const ceiling = within(section).getByRole("radiogroup", { name: N.ceiling });
    const def = within(section).getByRole("radiogroup", { name: N.default });
    expect(radioIn(ceiling, N.open).checked).toBe(true);
    expect(radioIn(def, N.open).checked).toBe(true);
    const user = userEvent.setup();
    await user.click(radioIn(ceiling, N.allowlist));
    expect(radioIn(def, N.allowlist).checked).toBe(true);
    expect(radioIn(def, N.open).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      devicesNetwork: { default: "allowlist", ceiling: "allowlist" },
    });
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("a default change sends only the default", async () => {
    const calls = routes();
    await renderRouteWithCache("/admin/settings", lastStubRoutes());
    const section = await sectionOf(N.title);
    const def = within(section).getByRole("radiogroup", { name: N.default });
    await userEvent.setup().click(radioIn(def, N.allowlist));
    await userEvent.setup().click(screen.getByRole("button", { name: en.admin.settings.save }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      devicesNetwork: { default: "allowlist" },
    });
  });

  it("a ceiling set in the startup config is read-only with its source; the default stays editable", async () => {
    routes(undefined, {
      default: "allowlist",
      ceiling: "allowlist",
      sources: { default: "db", ceiling: "env" },
    });
    await renderRouteWithCache("/admin/settings", lastStubRoutes(), { locale: "zh" });
    const z = zh.admin.settings.deviceNetwork;
    const section = await sectionOf(z.title);
    const ceiling = within(section).getByRole("radiogroup", { name: z.ceiling });
    for (const radio of within(ceiling).getAllByRole("radio"))
      expect((radio as HTMLInputElement).disabled).toBe(true);
    expect(
      within(section).getByText(`${z.ceiling}：${z.sources.env} · devices.network.ceiling`),
    ).toBeTruthy();
    const def = within(section).getByRole("radiogroup", { name: z.default });
    // the default may not be above the ceiling
    expect(radioIn(def, z.open).disabled).toBe(true);
    expect(radioIn(def, z.allowlist).disabled).toBe(false);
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
