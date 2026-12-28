import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import SandboxSettingsView from "../src/app/(app)/settings/sandbox/view";
import type { OrgSettings, OrgSettingsDeployment } from "../src/lib/org-settings";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { ORG_SETTINGS, orgSettingsReply } from "./support/org-settings";
import { renderRouteWithCache } from "./support/query";
import { READY } from "./support/readiness";
import { ME, pageElement, renderPage, testQueryClient } from "./support/render";
import { NOT_READY } from "./support/shell";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const SETTINGS = "/api/v1/orgs/o1/settings";

const DEPLOYMENT: OrgSettingsDeployment = {
  ...ORG_SETTINGS.deployment,
  deviceNetwork: {
    ...ORG_SETTINGS.deployment.deviceNetwork,
    mode: "allowlist",
    hosts: ["*.example.org"],
  },
};
const OPEN_NETWORK = { mode: "open" as const, hosts: [] };
const answer = (settings: Partial<OrgSettings>, deployment: OrgSettingsDeployment) =>
  orgSettingsReply({
    settings,
    deployment,
    effectiveNetwork: {
      mode: "allowlist",
      hosts: settings.deviceNetwork?.hosts ?? deployment.deviceNetwork.hosts,
    },
  });

const actionRow = (locale: "zh" | "en") =>
  screen.queryByRole("region", { name: locale === "zh" ? "待提交改动" : "Pending changes" });

const sectionOf = async (title: string) =>
  (await screen.findByRole("heading", { name: title })).closest("section") as HTMLElement;

const MEMBER = {
  ...ME,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};

/** A stubbed org settings read and PATCH: the answer carries the merged settings. */
const stub = (settings: Partial<OrgSettings>, deployment: OrgSettingsDeployment = DEPLOYMENT) => {
  let current = settings;
  const calls = stubApi({
    [`GET ${SETTINGS}`]: () => json(200, answer(current, deployment)),
    [`PATCH ${SETTINGS}`]: (c) => {
      const next: Record<string, unknown> = { ...current, ...(bodyOf(c) as object) };
      // null follows the platform: the field is cleared
      for (const [k, v] of Object.entries(next)) if (v === null) delete next[k];
      current = next;
      return json(200, answer(current, deployment));
    },
  });
  return calls;
};

const save = async (locale: "zh" | "en" = "en") => {
  const o = msgs[locale].orgSettings;
  await userEvent
    .setup()
    .click(within(actionRow(locale) as HTMLElement).getByRole("button", { name: o.save }));
};

beforeEach(() => resetNavigation("/settings/sandbox"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Sandbox settings", () => {
  it("opens sandbox settings for an organization admin during setup", async () => {
    stub({});
    await renderRouteWithCache("/settings/sandbox", lastStubRoutes(), {
      me: { ...MEMBER, memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "admin" }] },
      readiness: NOT_READY,
    });
    expect(await sectionOf(en.orgSettings.deviceNetwork.title)).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("keeps the saved restriction when a previous open org read arrives late", async () => {
    const deployment = {
      ...DEPLOYMENT,
      deviceNetwork: { ...DEPLOYMENT.deviceNetwork, ...OPEN_NETWORK },
    };
    stub({}, deployment);
    const { client } = await renderRouteWithCache("/settings/sandbox", lastStubRoutes());
    const section = await sectionOf(en.orgSettings.deviceNetwork.title);
    const user = userEvent.setup();
    await user.click(
      within(section).getByRole("radio", { name: en.orgSettings.deviceNetwork.restrict }),
    );
    await user.clear(within(section).getByRole("textbox"));
    const queryKey = keys.org("o1").orgSettings();
    let release!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const stale = vi.fn(() => held);
    lastStubRoutes()[`GET ${SETTINGS}`] = stale;
    const oldRead = client.refetchQueries({ queryKey, exact: true });
    try {
      await vi.waitFor(() => expect(stale).toHaveBeenCalled());
      await save();
      expect(await screen.findByText(en.sandboxSettings.saved)).toBeTruthy();
    } finally {
      release(json(200, { ...answer({}, deployment), effectiveNetwork: OPEN_NETWORK }));
      await oldRead;
    }
    expect(client.getQueryData(queryKey)).toMatchObject({
      effectiveNetwork: { mode: "allowlist", hosts: [] },
      settings: { deviceNetwork: { hosts: [] } },
    });
  });

  it.each(LOCALES)("sizes network labels for the translated field names (%s)", async (locale) => {
    stub({});
    await renderRouteWithCache("/settings/sandbox", lastStubRoutes(), { locale });
    const network = msgs[locale].orgSettings.deviceNetwork;
    const section = await sectionOf(network.title);
    for (const label of [network.platform, network.effective]) {
      expect(within(section).getByText(label).style.width).toBe(locale === "zh" ? "12ch" : "16ch");
    }
  });

  it.each(LOCALES)(
    "an admin explicitly blocks public access without changing other settings (%s)",
    async (locale) => {
      const m = msgs[locale];
      const calls = stub({});
      const { container, client } = await renderRouteWithCache(
        "/settings/sandbox",
        lastStubRoutes(),
        { locale },
      );
      const current = container.querySelector('.cb-settings-nav [aria-current="page"]');
      expect(current?.textContent).toBe(m.connections.nav.sandbox);
      expect(current?.getAttribute("href")).toBe("/settings/sandbox");
      expect(screen.queryByText(m.orgSettings.toolSearch.title)).toBeNull();
      const section = await sectionOf(m.orgSettings.deviceNetwork.title);
      expect(
        within(section).queryByRole("button", { name: m.orgSettings.deviceNetwork.followPlatform }),
      ).toBeNull();
      const k = keys.org("o1");
      const watched = [
        k.devices(),
        k.device("d"),
        k.permissionPreview("d", "p"),
        k.orgSecurity(),
        k.conversation("c").device(),
        k.conversation("c").permissions(),
      ];
      const other = keys.org("o2").devices();
      for (const key of [...watched, other]) client.setQueryData(key, {});
      const user = userEvent.setup();
      await user.click(
        within(section).getByRole("radio", { name: m.orgSettings.deviceNetwork.restrict }),
      );
      await user.clear(within(section).getByRole("textbox"));
      await save(locale);
      expect(await screen.findByText(m.sandboxSettings.saved)).toBeTruthy();
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
        deviceNetwork: { hosts: [] },
      });
      expect(watched.every((key) => client.getQueryState(key)?.isInvalidated)).toBe(true);
      expect(client.getQueryState(other)?.isInvalidated).toBe(false);
      expect(within(section).getByText(m.orgSettings.deviceNetwork.blocked)).toBeTruthy();
    },
  );
  it.each(LOCALES)("a member sees current access without editors (%s)", async (locale) => {
    const calls = stub({ deviceNetwork: { hosts: ["one.example.org"] } });
    await renderRouteWithCache("/settings/sandbox", lastStubRoutes(), { locale, me: MEMBER });
    const section = await sectionOf(msgs[locale].orgSettings.deviceNetwork.title);
    expect(section.textContent).toContain("one.example.org");
    for (const role of ["button", "radio", "textbox"])
      expect(within(section).queryByRole(role)).toBeNull();
    expect(actionRow(locale)).toBeNull();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
  it("discards the draft and confirmation when an admin loses the role", async () => {
    const initial = { deviceNetwork: { hosts: ["one.example.org"] } };
    const calls = stub(initial);
    const client = testQueryClient();
    client.setQueryData(keys.account("self").me(), ME);
    client.setQueryData(keys.org("o1").readiness(), READY);
    client.setQueryData(keys.org("o1").orgSettings(), answer(initial, DEPLOYMENT));
    const { rerender } = renderPage(<SandboxSettingsView />, { client });
    const o = en.orgSettings.deviceNetwork;
    const section = await sectionOf(o.title);
    const user = userEvent.setup();
    await user.clear(within(section).getByRole("textbox"));
    await user.click(within(section).getByRole("button", { name: o.followPlatform }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    rerender(pageElement(<SandboxSettingsView />, { client, me: MEMBER }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(actionRow("en")).toBeNull();
    rerender(pageElement(<SandboxSettingsView />, { client, me: ME }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(((await screen.findByRole("textbox")) as HTMLTextAreaElement).value).toBe(
      "one.example.org",
    );
    expect(actionRow("en")).toBeNull();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
  it.each(LOCALES)("following needs confirmation and sends null (%s)", async (locale) => {
    const o = msgs[locale].orgSettings.deviceNetwork;
    const calls = stub({ deviceNetwork: { hosts: [] } });
    await renderRouteWithCache("/settings/sandbox", lastStubRoutes(), { locale });
    const section = await sectionOf(o.title);
    const user = userEvent.setup();
    await user.click(within(section).getByRole("button", { name: o.followPlatform }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(o.followPlatformBody)).toBeTruthy();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: o.followPlatform }));
    expect(await screen.findByText(o.followPlatformDone)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ deviceNetwork: null });
    expect(within(section).queryByRole("button", { name: o.followPlatform })).toBeNull();
    expect(section.textContent).toContain("*.example.org");
  });
  it("keeps the stored draft after a failed write and never displays it as effective", async () => {
    const o = en.orgSettings.deviceNetwork;
    const calls = stubApi({
      [`GET ${SETTINGS}`]: () => json(200, answer({ deviceNetwork: { hosts: [] } }, DEPLOYMENT)),
      [`PATCH ${SETTINGS}`]: () =>
        json(400, {
          error: { code: "org.sandbox_egress_not_allowed", message: "Outside the platform list" },
        }),
    });
    await renderRouteWithCache("/settings/sandbox", lastStubRoutes());
    const section = await sectionOf(o.title);
    const input = within(section).getByRole("textbox");
    const user = userEvent.setup();
    await user.click(input);
    await user.paste("new.example.net, NEW.example.net");
    await save();
    expect(await screen.findByText(o.outsideCeiling)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      deviceNetwork: { hosts: ["new.example.net"] },
    });
    expect(input).toHaveProperty("value", "new.example.net, NEW.example.net");
    expect(within(section).getByText(o.blocked)).toBeTruthy();
  });
  it.each([
    "localhost",
    "127.0.0.1",
    Array.from({ length: 201 }, (_, i) => `${i}.example.org`).join(","),
  ])("blocks invalid host input %#", async (text) => {
    const calls = stub({ deviceNetwork: { hosts: [] } });
    await renderRouteWithCache("/settings/sandbox", lastStubRoutes());
    const input = within(await sectionOf(en.orgSettings.deviceNetwork.title)).getByRole("textbox");
    const user = userEvent.setup();
    await user.click(input);
    await user.paste(text);
    expect(screen.getByRole("button", { name: en.orgSettings.save })).toHaveProperty(
      "disabled",
      true,
    );
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
  it("ignores legacy links including repeated and comma-separated hosts", async () => {
    const calls = stub({ deviceNetwork: { hosts: ["x.example.org"] } });
    await renderRouteWithCache(
      "/settings/sandbox?allowHost=one.example,two.example&allowHost=three.example",
      lastStubRoutes(),
    );
    const section = await sectionOf(en.orgSettings.deviceNetwork.title);
    expect(within(section).getByRole("textbox")).toHaveProperty("value", "x.example.org");
    expect(actionRow("en")).toBeNull();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it.each(LOCALES)(
    "shows effective resources and their source for new sandboxes（%s）",
    async (locale) => {
      const o = msgs[locale].orgSettings.limits;
      stubApi({
        [`GET ${SETTINGS}`]: () =>
          json(
            200,
            orgSettingsReply({
              settings: { toolSearch: "on" },
              deployment: DEPLOYMENT,
              effectiveNetwork: OPEN_NETWORK,
              sandboxLimits: { cpu: 2.5, memoryMb: 4096, source: "override" },
            }),
          ),
      });
      await renderRouteWithCache("/settings/sandbox", lastStubRoutes(), { locale });
      expect(await screen.findByText(o.title)).toBeTruthy();
      expect(screen.getByText(o.cpuValue.replace("{cpu}", "2.5"))).toBeTruthy();
      expect(screen.getByText(o.memoryValue.replace("{mb}", "4096"))).toBeTruthy();
      expect(screen.getByText(o.source.override)).toBeTruthy();
      expect(screen.getByText(o.newOnly)).toBeTruthy();
      // The resource section is read-only.
      expect(screen.queryByRole("spinbutton")).toBeNull();
      expect(actionRow(locale)).toBeNull();
    },
  );

  it("shows the deployment as the source of inherited sandbox resources", async () => {
    stub({ toolSearch: "on" });
    await renderRouteWithCache("/settings/sandbox", lastStubRoutes());
    expect(await screen.findByText(en.orgSettings.limits.source.deployment)).toBeTruthy();
  });
});
