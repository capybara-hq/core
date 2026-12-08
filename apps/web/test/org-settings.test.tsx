import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type {
  getOrgSettings,
  OrgEffectiveNetwork,
  OrgSandboxLimits,
  OrgSettings,
  OrgSettingsDeployment,
  updateOrgSettings,
} from "../src/lib/org-settings";
import { keys } from "../src/lib/query/keys";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { enter } from "./support/input";
import { resetNavigation } from "./support/navigation";
import { ORG_SETTINGS, orgSettingsReply } from "./support/org-settings";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { pickOption } from "./support/select";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const MEMBER: Me = {
  ...ME,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};
const SETTINGS = "/api/v1/orgs/o1/settings";
const CONTRIBUTIONS = "/api/v1/orgs/o1/ui/contributions";
const NETWORK = "/api/v1/orgs/o1/network-allowances";

const actionRow = (locale: "zh" | "en") =>
  screen.queryByRole("region", { name: locale === "zh" ? "待提交改动" : "Pending changes" });

// The routes' page modules load outside the 5 s per-test timeout: the first test rendering a
// route does not pay Vite's cold transform under parallel load (issue #1582).
beforeAll(() => preloadRoute("/settings/organization"));

beforeEach(() => resetNavigation("/settings/organization"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("requires the current settings contract on GET and PATCH", () => {
  type Read = Awaited<ReturnType<typeof getOrgSettings>>;
  type Update = Awaited<ReturnType<typeof updateOrgSettings>>;
  type SandboxSettings = {
    deployment: OrgSettingsDeployment;
    sandboxLimits: OrgSandboxLimits;
    effectiveNetwork: OrgEffectiveNetwork;
  };
  expectTypeOf<Pick<Read, keyof SandboxSettings>>().toEqualTypeOf<SandboxSettings>();
  expectTypeOf<Update>().toEqualTypeOf<Omit<Read, "fileLibraryBytes" | "modelBudgetUsage">>();
});

describe("组织设置（SettingsPage）", () => {
  it.each(LOCALES)(
    "shows the org's storage usage after an admin saves settings (%s)",
    async (locale) => {
      const o = msgs[locale].orgSettings;
      const label = locale === "en" ? "File library storage" : "文件库存储用量";
      stubApi({
        [`GET ${SETTINGS}`]: () => json(200, orgSettingsReply({ fileLibraryBytes: 1536 })),
        [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
        [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
        [`PATCH ${SETTINGS}`]: (c) =>
          json(200, orgSettingsReply({ settings: bodyOf(c) as Partial<OrgSettings> })),
      });
      await renderRouteWithCache("/settings/organization", lastStubRoutes(), { locale });
      expect(await screen.findByText(label)).toBeTruthy();
      expect(screen.getByText("1.5 KB")).toBeTruthy();

      const user = userEvent.setup();
      await user.click(screen.getByRole("radio", { name: new RegExp(`^${o.toolSearch.off}`) }));
      await user.click(screen.getByRole("button", { name: o.save }));
      expect(await screen.findByText(o.saved)).toBeTruthy();
      expect(screen.getByText("1.5 KB")).toBeTruthy();
    },
  );

  it("shows zero storage to an admin", async () => {
    stubApi({
      [`GET ${SETTINGS}`]: () => json(200, orgSettingsReply({ fileLibraryBytes: 0 })),
      [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
      [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes());
    expect(await screen.findByText("0 B")).toBeTruthy();
  });

  it("hides storage usage from members even if the settings response includes it", async () => {
    stubApi({
      [`GET ${SETTINGS}`]: () => json(200, orgSettingsReply({ fileLibraryBytes: 1536 })),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { me: MEMBER });
    await screen.findByText(en.orgSettings.readonly);
    expect(screen.queryByText("File library storage")).toBeNull();
    expect(screen.queryByText("1.5 KB")).toBeNull();
  });

  it.each(LOCALES)(
    "管理员：关闭工具搜索 → 出现 ActionRow → 保存 PATCH settings（%s）",
    async (locale) => {
      const m = msgs[locale];
      const o = m.orgSettings;
      const calls = stubApi({
        [`GET ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
        [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
        [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
        [`PATCH ${SETTINGS}`]: (c) =>
          json(200, orgSettingsReply({ settings: bodyOf(c) as Partial<OrgSettings> })),
      });
      const { container } = await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
        locale,
      });
      expect(container.querySelector('[data-template="SettingsPage"]')).not.toBeNull();
      // 二级导航与个人设置页一致，当前项为组织设置
      const current = container.querySelector('.cb-settings-nav [aria-current="page"]');
      expect(current?.textContent).toBe(m.connections.nav.general);
      expect(current?.getAttribute("href")).toBe("/settings/organization");
      const on = await screen.findByRole("radio", { name: new RegExp(`^${o.toolSearch.on}`) });
      expect(on).toHaveProperty("checked", true);
      expect(actionRow(locale)).toBeNull();
      const user = userEvent.setup();
      await user.click(screen.getByRole("radio", { name: new RegExp(`^${o.toolSearch.off}`) }));
      const row = actionRow(locale);
      expect(row).not.toBeNull();
      await user.click(within(row as HTMLElement).getByRole("button", { name: o.save }));
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ toolSearch: "off" });
      expect(await screen.findByText(o.saved)).toBeTruthy();
      await vi.waitFor(() => expect(actionRow(locale)).toBeNull());
      expect(
        screen.getByRole("radio", { name: new RegExp(`^${o.toolSearch.off}`) }),
      ).toHaveProperty("checked", true);
    },
  );

  it.each(LOCALES)(
    "admin: the Platform tool select (on by default) saves read-only (%s)",
    async (locale) => {
      const o = msgs[locale].orgSettings;
      const calls = stubApi({
        [`GET ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
        [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
        [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
        [`PATCH ${SETTINGS}`]: (c) =>
          json(200, orgSettingsReply({ settings: bodyOf(c) as Partial<OrgSettings> })),
      });
      await renderRouteWithCache("/settings/organization", lastStubRoutes(), { locale });
      const select = await screen.findByRole("combobox", { name: o.platformTool.label });
      expect(select.textContent).toContain(o.platformTool.on);
      expect(screen.getByText(o.platformTool.help)).toBeTruthy();
      await pickOption(select, o.platformTool["read-only"]);
      const row = actionRow(locale);
      expect(row).not.toBeNull();
      await userEvent
        .setup()
        .click(within(row as HTMLElement).getByRole("button", { name: o.save }));
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
        platformTool: "read-only",
      });
    },
  );

  it("org settings nav groups and admin-only items", async () => {
    const groups = (c: HTMLElement) =>
      [...c.querySelectorAll(".cb-settings-nav")].map((n) => n.textContent ?? "");
    stubApi({
      [`GET ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
      [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
      [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    });
    const nav = en.connections.nav;
    const admin = await renderRouteWithCache("/settings/organization", lastStubRoutes());
    await screen.findByRole("radio", { name: new RegExp(`^${en.orgSettings.toolSearch.on}`) });
    const text = groups(admin.container).join(" ");
    const order = [nav.groupOrg, nav.general, nav.members, nav.groupCapabilities, nav.sandbox];
    expect(screen.queryByRole("link", { name: nav.models })).toBeNull();
    let at = -1;
    for (const w of order) {
      const i = text.indexOf(w, at + 1);
      expect(i, w).toBeGreaterThan(at);
      at = i;
    }
    cleanup();
    stubApi({
      [`GET ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
      [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
      [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { me: MEMBER });
    await screen.findByText(en.orgSettings.readonly);
    expect(screen.getByRole("link", { name: nav.members })).toBeTruthy();
    expect(screen.getByRole("link", { name: nav.sandbox })).toBeTruthy();
    for (const hidden of [nav.models, nav.tokens, nav.audit]) {
      expect(screen.queryByRole("link", { name: hidden })).toBeNull();
    }
  });

  it("二级导航：成员起有「成员」；访客打不开组织设置（没有访问权限）", async () => {
    stubApi({
      [`GET ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
      [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
      [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { me: MEMBER });
    const link = await screen.findByRole("link", { name: en.connections.nav.members });
    expect(link.getAttribute("href")).toBe("/settings/members");
    cleanup();
    stubApi({
      [`GET ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
      [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
      [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), {
      me: { ...ME, memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "guest" }] },
    });
    expect(
      document.querySelector('[data-template="StatusPage"][data-kind="no-access"]'),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: en.connections.nav.members })).toBeNull();
  });

  it("普通成员：只读（单选不可用、说明只有管理员能改），没有 ActionRow", async () => {
    stubApi({
      [`GET ${SETTINGS}`]: () => json(200, orgSettingsReply({ settings: { toolSearch: "off" } })),
    });
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { me: MEMBER });
    const off = await screen.findByRole("radio", {
      name: new RegExp(`^${en.orgSettings.toolSearch.off}`),
    });
    expect(off).toHaveProperty("checked", true);
    expect(off).toHaveProperty("disabled", true);
    expect(screen.getByText(en.orgSettings.readonly)).toBeTruthy();
    expect(actionRow("en")).toBeNull();
  });
});

describe("External sharing switch", () => {
  const stubSharing = (platform: "allow" | "deny", org?: "on" | "off") =>
    stubApi({
      [`GET ${SETTINGS}`]: () =>
        json(
          200,
          orgSettingsReply({
            settings: org === undefined ? {} : { externalSharing: org },
            deployment: { externalSharing: { value: platform, source: "default" } },
          }),
        ),
      [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
      [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
      [`PATCH ${SETTINGS}`]: (c) =>
        json(
          200,
          orgSettingsReply({
            settings: {
              ...(org === undefined ? {} : { externalSharing: org }),
              ...(bodyOf(c) as Partial<OrgSettings>),
            },
            deployment: { externalSharing: { value: platform, source: "default" } },
          }),
        ),
    });

  it.each(LOCALES)(
    "the platform denies it: the switch is off and disabled with the reason (%s)",
    async (locale) => {
      const o = msgs[locale].orgSettings.externalSharing;
      stubSharing("deny", "on");
      await renderRouteWithCache("/settings/organization", lastStubRoutes(), { locale });
      const sw = await screen.findByRole("switch", { name: o.label });
      expect(sw).toHaveProperty("disabled", true);
      expect(sw.getAttribute("aria-checked")).toBe("false");
      expect(screen.getByText(o.platformDenied)).toBeTruthy();
      expect(actionRow(locale)).toBeNull();
    },
  );

  it("turning it on saves PATCH { externalSharing: on }", async () => {
    const calls = stubSharing("allow", "off");
    await renderRouteWithCache("/settings/organization", lastStubRoutes());
    const sw = await screen.findByRole("switch", { name: en.orgSettings.externalSharing.label });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    const user = userEvent.setup();
    await user.click(sw);
    const row = actionRow("en");
    expect(row).not.toBeNull();
    await user.click(within(row as HTMLElement).getByRole("button", { name: en.orgSettings.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ externalSharing: "on" });
  });

  it("a member sees it read-only", async () => {
    stubSharing("allow", "on");
    await renderRouteWithCache("/settings/organization", lastStubRoutes(), { me: MEMBER });
    const sw = await screen.findByRole("switch", { name: en.orgSettings.externalSharing.label });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(sw).toHaveProperty("disabled", true);
  });
});

it("clears organization overrides, shows settled usage and distinguishes an inherited cap from zero", async () => {
  const reply = orgSettingsReply({
    settings: { modelBudgets: { org: { tokens: 12 } }, memberRunConcurrency: 0 },
    deployment: { memberRunConcurrency: 5 },
    effectiveModelBudgets: { org: { tokens: 12 }, member: {} },
    modelBudgetUsage: {
      priceCurrency: "EUR",
      periodStart: "2026-12-01T00:00:00Z",
      resetAt: "2027-01-01T00:00:00Z",
      coverageStart: "2026-12-02T00:00:00Z",
      org: {
        tokens: "900",
        amounts: { EUR: "1.000000000000000001" },
        unpricedTokens: "5",
        historicalUnknownTokens: "9",
      },
      member: null,
    },
  });
  const calls = stubApi({
    [`GET ${SETTINGS}`]: () => json(200, reply),
    [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
    [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    [`PATCH ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
  });
  const { client } = await renderRouteWithCache("/settings/organization", lastStubRoutes());
  const memberKey = keys.org("o1").memberBudget("a2");
  const otherKey = keys.org("o2").memberBudget("a2");
  client.setQueryData(memberKey, {});
  client.setQueryData(otherKey, {});
  expect(await screen.findByText("Priced usage · 1.000000000000000001 EUR")).toBeTruthy();
  expect(screen.getByText(/5 unpriced tokens and 9 tokens/)).toBeTruthy();
  expect(screen.getByText("Tokens · 12")).toBeTruthy();
  const tokenLimit = screen.getByRole("textbox", { name: "Organization budget · Token limit" });
  fireEvent.change(tokenLimit, { target: { value: "" } });
  const cap = screen.getByRole("textbox", { name: en.modelBudgets.concurrency });
  expect(cap).toHaveProperty("value", "0");
  fireEvent.change(cap, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: en.orgSettings.save }));
  await vi.waitFor(() => expect(client.getQueryState(memberKey)?.isInvalidated).toBe(true));
  expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
    modelBudgets: null,
    memberRunConcurrency: null,
  });
  expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);
});

it("shows the effective retention and clears only the edited organization override", async () => {
  const deployment = { retention: { conversationDays: 30, auditDays: null, usageDays: null } };
  const calls = stubApi({
    [`GET ${SETTINGS}`]: () =>
      json(200, {
        ...orgSettingsReply({ settings: { retention: { conversationDays: 90, usageDays: 20 } } }),
        deployment: { ...ORG_SETTINGS.deployment, ...deployment },
        effectiveRetention: { conversationDays: 30, auditDays: null, usageDays: 20 },
      }),
    [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
    [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    [`PATCH ${SETTINGS}`]: () =>
      json(
        200,
        orgSettingsReply({
          settings: { retention: { usageDays: 20 } },
          deployment,
          effectiveRetention: { conversationDays: 30, auditDays: null, usageDays: 20 },
        }),
      ),
  });
  await renderRouteWithCache("/settings/organization", lastStubRoutes());
  const field = await screen.findByRole("textbox", { name: "Conversation retention (days)" });
  expect(field).toHaveProperty("value", "90");
  expect(field.getAttribute("aria-describedby")).toBeTruthy();
  expect(screen.getByText(/Platform 30 days.*Current effective period 30 days/)).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Platform audit retention (days)" })).toBeNull();
  const user = userEvent.setup();
  await user.clear(field);
  await enter(user, field, "0");
  expect(screen.getByRole("button", { name: en.orgSettings.save })).toHaveProperty(
    "disabled",
    true,
  );
  await user.clear(field);
  await user.click(screen.getByRole("button", { name: en.orgSettings.save }));
  expect(await screen.findByText(en.orgSettings.saved)).toBeTruthy();
  expect(calls.filter((c) => c.method === "PATCH").map(bodyOf)).toEqual([
    { retention: { conversationDays: null } },
  ]);
});

it("lets an organization cancel a shortening and asks again before submitting approval", async () => {
  const calls = stubApi({
    [`GET ${SETTINGS}`]: () => json(200, ORG_SETTINGS),
    [`GET ${CONTRIBUTIONS}`]: () => json(200, { items: [] }),
    [`GET ${NETWORK}`]: () => json(200, { allowances: [] }),
    [`PATCH ${SETTINGS}`]: (call) =>
      (bodyOf(call) as { confirmRetentionShortening?: true }).confirmRetentionShortening
        ? json(
            200,
            orgSettingsReply({
              settings: { retention: { auditDays: 10 } },
              effectiveRetention: { conversationDays: null, auditDays: 10, usageDays: null },
            }),
          )
        : json(409, { error: { code: "retention.confirmation_required", message: "Confirm" } }),
  });
  await renderRouteWithCache("/settings/organization", lastStubRoutes());
  const user = userEvent.setup();
  const field = await screen.findByRole("textbox", { name: "Organization audit retention (days)" });
  await enter(user, field, "10");
  await user.click(screen.getByRole("button", { name: en.orgSettings.save }));
  const dialog = await screen.findByRole("dialog", { name: "Shorten data retention?" });
  await user.click(within(dialog).getByRole("button", { name: en.common.cancel }));
  expect(screen.queryByRole("dialog", { name: "Shorten data retention?" })).toBeNull();
  expect(field).toHaveProperty("value", "10");
  expect(calls.filter((c) => c.method === "PATCH").map(bodyOf)).toEqual([
    { retention: { auditDays: 10 } },
  ]);

  await user.click(screen.getByRole("button", { name: en.orgSettings.save }));
  const reopened = await screen.findByRole("dialog", { name: "Shorten data retention?" });
  await user.click(within(reopened).getByRole("button", { name: "Confirm shorter retention" }));
  expect(await screen.findByText(en.orgSettings.saved)).toBeTruthy();
  expect(calls.filter((c) => c.method === "PATCH").map(bodyOf)).toEqual([
    { retention: { auditDays: 10 } },
    { retention: { auditDays: 10 } },
    { retention: { auditDays: 10 }, confirmRetentionShortening: true },
  ]);
});
