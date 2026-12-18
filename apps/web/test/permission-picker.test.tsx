import { ComposerBox } from "@capybara-hq/design";
import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import {
  modeMenuFromPickers,
  usePermissionChoice,
} from "../src/components/conversation/PermissionPicker";
import { GrantDialog } from "../src/components/Grant";
import type { PermissionPreview, PermissionProfile } from "../src/lib/permissions";
import { invalidateDeviceModes } from "../src/lib/query/admin";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, stubApi } from "./support/api";
import {
  AGENTS,
  CONV,
  consentReachOf,
  DEVICES,
  FakeEventSource,
  LIMITS,
  MODELS,
  noProjects,
  permissionAvailability,
  permissionPreview,
  permissionsView,
  snapshotDefaults,
} from "./support/conversation";
import { resetNavigation, router } from "./support/navigation";
import { orgSettingsReply } from "./support/org-settings";
import { grantRoutes, machine, outsideRow, ownerDevice } from "./support/owner";
import { preloadRoute, renderRouteWithCache } from "./support/query";
import { ME, pageElement, renderPage, testQueryClient } from "./support/render";
import { expectNoFirstPaintFetch } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
beforeAll(() => preloadRoute("/", "/chat/c1"));
beforeEach(() => {
  resetNavigation("/");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

const MEMBER = { ...ME, memberships: ME.memberships.map((m) => ({ ...m, role: "member" })) };
const previewUrl = (deviceId: string, project?: string) =>
  `GET /api/v1/orgs/o1/conversation-permission-preview?deviceId=${deviceId}${
    project === undefined ? "" : `&project=${project}`
  }`;

type Where = {
  deviceId?: string;
  project?: string;
  deviceLabel?: string;
  initial?: PermissionProfile;
};

/** The real composer box with the permission choice in its slot, as a page passes it. */
function Harness({ deviceId, project, deviceLabel = "Laptop", initial }: Where) {
  const choice = usePermissionChoice({
    orgId: "o1",
    deviceId,
    project,
    deviceLabel,
    context: "new",
    ...(initial !== undefined ? { initial } : {}),
  });
  const effort = {
    label: "Effort",
    value: "High",
    groups: [{ items: [{ id: "high", label: "High", checked: true }] }],
    onPick: () => {},
  };
  return (
    <>
      <ComposerBox
        segments={[]}
        onSubmit={() => {}}
        onChange={() => {}}
        placeholder="Message"
        onAttach={() => {}}
        pickers={{
          device: { label: "Device", value: deviceLabel, groups: [], onPick: () => {} },
          permission: choice.picker,
          model: {
            label: "Model",
            value: "gpt-6",
            groups: [{ items: [{ id: "gpt-6", label: "gpt-6", checked: true }] }],
            onPick: () => {},
          },
          effort,
        }}
        mode={modeMenuFromPickers(choice.picker, { keys: ["⇧", "Tab"], text: "to switch" })}
        send={{ mode: "send", onClick: () => {} }}
      />
      <output data-testid="selection">{JSON.stringify(choice.selection ?? null)}</output>
      {choice.dialog}
    </>
  );
}

function mount(
  where: Where,
  preview: Partial<PermissionPreview> | null = {},
  opts: { locale?: "zh" | "en"; me?: typeof ME } = {},
) {
  const calls = stubApi(
    where.deviceId === undefined
      ? { "GET /api/v1/orgs/o1/settings": () => json(200, orgSettingsReply()) }
      : preview === null
        ? {}
        : {
            ...grantRoutes(`/api/v1/orgs/o1/devices/${where.deviceId}`),
            [previewUrl(where.deviceId, where.project)]: () =>
              json(
                200,
                permissionPreview({
                  deviceId: where.deviceId as string,
                  project: where.project ?? null,
                  ...preview,
                }),
              ),
          },
  );
  const client = testQueryClient();
  const r = renderPage(<Harness {...where} />, { client, locale: opts.locale ?? "en", ...opts });
  const rerender = (next: Where) =>
    r.rerender(
      pageElement(<Harness {...next} />, { client, locale: opts.locale ?? "en", ...opts }),
    );
  return { calls, client, rerender };
}

const permissionButton = () => screen.getByRole("button", { name: /^Permissions: / });
const selection = () => JSON.parse(screen.getByTestId("selection").textContent ?? "{}");
async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(permissionButton());
  return screen.getByRole("menu");
}
/** The profile rows (the effort segments are menu items radios too). */
const rows = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitemradio")
    .filter((el) => el.getAttribute("data-part") === "menu-item");
const full = (menu: HTMLElement) => within(menu).getByRole("menuitemradio", { name: /^Auto/ });

describe("the permission choice in the composer", () => {
  it("uses the current platform and organization profile subset without a device", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/settings": () =>
        json(200, {
          settings: { allowedProfiles: ["request-approval", "full-access"] },
          deployment: { allowedProfiles: { value: ["request-approval", "approve-for-me"] } },
        }),
    });
    renderPage(<Harness />);
    await waitFor(() => expect(selection()).toEqual({ profile: "request-approval" }));
    const menu = await openMenu(userEvent.setup());
    expect(rows(menu)).toHaveLength(1);
    expect(rows(menu)[0]?.textContent).toContain("Request approval");
  });

  it("Request / Approve / Full use one neutral treatment in the mode menu before send", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1" });
    expect(screen.getByRole("button", { name: "Device: Laptop" })).toBeTruthy();
    const pickers = document.querySelector('[data-part="composer-pickers"]') as HTMLElement;
    // the left keeps the device and a compact model · effort chip; the mode button holds the rest
    expect(
      within(pickers)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Model: gpt-6 High"]);
    const mode = document.querySelector('[data-part="composer-mode"]') as HTMLElement;
    expect(within(mode).getByRole("button").getAttribute("aria-label")).toBe(
      "Permissions: Approve for me",
    );
    // the default is Approve for me
    expect(selection()).toEqual({ profile: "approve-for-me" });
    const menu = await openMenu(user);
    await waitFor(() => expect(full(menu).getAttribute("aria-disabled")).toBeNull());
    const items = rows(menu);
    expect(items.map((i) => i.querySelector('[data-part="menu-desc"]') !== null)).toEqual([
      true,
      true,
      true,
    ]);
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(
      items.map((i) => [
        within(i).getByText(/^(Request approval|Approve for me|Auto)$/).textContent,
        i.querySelector("[data-icon]")?.getAttribute("data-icon"),
      ]),
    ).toEqual([
      ["Request approval", "hand"],
      ["Approve for me", "shield-check"],
      ["Auto", "lock-open"],
    ]);
    // one look for all three: no tone, badge, style or accent on any row (Full included)
    const look = (i: HTMLElement) =>
      JSON.stringify({
        cls: i.className,
        tone: i.getAttribute("data-tone"),
        style: i.getAttribute("style"),
        badge: i.querySelector(".cb-badge, [data-tone]") !== null,
        icon: i.querySelector(".cb-icon")?.getAttribute("class"),
        desc: i.querySelector('[data-part="menu-desc"]')?.className,
      });
    expect(new Set(items.map(look)).size).toBe(1);
    expect(menu.querySelectorAll('[data-icon="check"]')).toHaveLength(1);
    expect(items[1]?.querySelector('[data-icon="check"]')).not.toBeNull();
    expect(
      items.map(
        (i) => document.getElementById(i.getAttribute("aria-describedby") ?? "")?.textContent,
      ),
    ).toEqual([
      "Asks you before every step",
      "A review model decides for you and asks when unsure",
      "No more asking, except for keys or others' approval",
    ]);
    // the head hints the shortcut; no explanation closes the menu, not even for an unprobed device
    expect(within(menu).getByText("to switch")).toBeTruthy();
    expect([...menu.querySelectorAll("kbd")].map((key) => key.textContent)).toEqual(["⇧", "Tab"]);
    expect(menu.querySelectorAll('[data-part="menu-note"]')).toHaveLength(0);
    // only profiles belong here
    expect(within(menu).queryByRole("group", { name: "Effort" })).toBeNull();
  });

  it("keyboard picks a row; its checkmark and the button follow", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1" });
    permissionButton().focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    expect(document.activeElement?.textContent).toContain("Request approval");
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(permissionButton().getAttribute("aria-label")).toBe("Permissions: Request approval");
    expect(selection()).toEqual({ profile: "request-approval" });
    const menu = await openMenu(user);
    expect(rows(menu)[0]?.getAttribute("aria-checked")).toBe("true");
    expect(menu.querySelectorAll('[data-icon="check"]')).toHaveLength(1);
  });

  it("speaks Chinese with the approved copy", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1" }, {}, { locale: "zh" });
    await user.click(screen.getByRole("button", { name: /^权限: / }));
    const menu = screen.getByRole("menu");
    expect(
      rows(menu).map((i) => [
        i.querySelector(".cb-cmenu-text")?.textContent,
        i.querySelector('[data-part="menu-desc"]')?.textContent,
      ]),
    ).toEqual([
      ["请求批准", "每一步都先问你"],
      ["帮我批准", "审查模型替你判断，拿不准再问你"],
      ["自动模式", "不再询问，需要密钥或他人批准时除外"],
    ]);
    expect(menu.textContent).not.toMatch(/agent/i);
  });
});

describe("unavailable choices and their reasons", () => {
  it("no device: every profile is selectable; Auto asks the device-less question and sends no consent", async () => {
    const user = userEvent.setup();
    const { calls } = mount({});
    const menu = await openMenu(user);
    expect(rows(menu).map((r) => r.getAttribute("aria-disabled"))).toEqual([null, null, null]);
    await user.click(full(menu));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Use Auto?")).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Platform and connector actions run without asking, and are recorded.",
    );
    expect(dialog.textContent).toContain(
      "Approvals that need someone else, and secrets only you can enter, still come to you.",
    );
    expect(dialog.textContent).not.toContain("Commands still run in the sandbox");
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    expect(selection()).toEqual({ profile: "full-access" });
    expect(calls.map(({ url }) => url)).toEqual(["/api/v1/orgs/o1/settings"]);
  });

  it.each([
    [
      "the outside-sandbox ceiling is off",
      { outsideSandboxCeiling: false, availability: permissionAvailability("supported") },
    ],
    [
      "the runtime cannot run outside the sandbox",
      {
        availability: {
          state: "supported" as const,
          declarations: {
            owner: false,
            hostServices: false,
            privateHosts: false,
            egressAllowlist: true,
            outsideSandbox: false,
          },
        },
      },
    ],
  ] as [string, Partial<PermissionPreview>][])(
    "%s: Auto stays available (it never depends on a ceiling)",
    async (_name, preview) => {
      const user = userEvent.setup();
      const { calls } = mount({ deviceId: "d1" }, preview);
      await waitFor(() => expect(calls).toHaveLength(1));
      const menu = await openMenu(user);
      await waitFor(() => expect(full(menu).getAttribute("aria-disabled")).toBeNull());
      expect(menu.textContent).not.toContain("Not allowed on this device");
    },
  );

  it("an unsupported provider keeps every profile selectable and says why in one notice line", async () => {
    const user = userEvent.setup();
    mount(
      { deviceId: "d1" },
      {
        availability: {
          state: "unsupported",
          reason: "Provider does not support permission-scoped operations",
          cause: { kind: "provider-outdated", plugin: "sandbox-docker", version: "0.4.1" },
        },
      },
    );
    const menu = await openMenu(user);
    await waitFor(() => expect(menu.textContent).toContain("needs an update"));
    expect(rows(menu).map((r) => r.getAttribute("aria-disabled"))).toEqual([null, null, null]);
    expect(menu.textContent).toContain(
      "This device's sandbox plugin (sandbox-docker 0.4.1) needs an update before device tools can run; a super admin updates it in Plugins.",
    );
    expect(menu.textContent).not.toContain("Provider does not support");
    expect(menu.textContent).not.toContain("Not supported on this device");
  });

  it("a runtime that cannot enforce its sandbox says so in the notice, never in a tag", async () => {
    const user = userEvent.setup();
    mount(
      { deviceId: "d1" },
      {
        availability: {
          state: "unsupported",
          reason: "raw runtime reason",
          cause: { kind: "runtime" },
        },
      },
    );
    const menu = await openMenu(user);
    await waitFor(() =>
      expect(menu.textContent).toContain("This device's runtime can't enforce its sandbox"),
    );
    expect(rows(menu).map((r) => r.getAttribute("aria-disabled"))).toEqual([null, null, null]);
    expect(menu.textContent).not.toContain("raw runtime reason");
  });

  it("a supported device shows no notice", async () => {
    const user = userEvent.setup();
    const { calls } = mount(
      { deviceId: "d1" },
      { availability: permissionAvailability("supported") },
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    const menu = await openMenu(user);
    expect(menu.textContent).not.toContain("needs an update");
    expect(menu.textContent).not.toContain("can't enforce its sandbox");
  });

  it("a provider without an egress allowlist keeps every profile selectable", async () => {
    const user = userEvent.setup();

    const { calls } = mount(
      { deviceId: "d1" },
      {
        availability: {
          state: "supported",
          declarations: {
            owner: false,
            outsideSandbox: false,
            hostServices: false,
            privateHosts: false,
            egressAllowlist: false,
          },
        },
      },
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    const menu = await openMenu(user);
    await waitFor(() => expect(full(menu).getAttribute("aria-disabled")).toBeNull());
    expect(rows(menu).map((r) => r.getAttribute("aria-disabled"))).toEqual([null, null, null]);
  });

  it("an unprobed device stays selectable with no note, without any provisioning", async () => {
    const user = userEvent.setup();
    const { calls } = mount({ deviceId: "d1" });
    await waitFor(() => expect(calls).toHaveLength(1));
    const menu = await openMenu(user);
    expect(rows(menu).every((r) => r.getAttribute("aria-disabled") === null)).toBe(true);
    expect(menu.querySelectorAll('[data-part="menu-note"]')).toHaveLength(0);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "/api/v1/orgs/o1/conversation-permission-preview?deviceId=d1"],
    ]);
  });

  it("Full waits for the device check before it can be chosen", async () => {
    const user = userEvent.setup();
    stubApi({ [previewUrl("d1")]: () => new Promise<Response>(() => {}) });
    renderPage(<Harness deviceId="d1" />, { client: testQueryClient() });
    const menu = await openMenu(user);
    expect(rows(menu).map((r) => r.getAttribute("aria-disabled"))).toEqual([null, null, "true"]);
    expect(within(menu).getAllByText("Checking this device…")).toHaveLength(1);
    expect(within(full(menu)).getByText("Checking this device…")).toBeTruthy();
  });

  it("a preview without its consent reach is a failed check: Auto stays unavailable", async () => {
    const user = userEvent.setup();
    stubApi({
      [previewUrl("d1")]: () => {
        const { consentReach: _gone, ...bare } = permissionPreview({ deviceId: "d1" });
        return json(200, bare);
      },
    });
    renderPage(<Harness deviceId="d1" />, { client: testQueryClient() });
    const menu = await openMenu(user);
    await waitFor(() =>
      expect(within(full(menu)).getByText("Couldn't check this device")).toBeTruthy(),
    );
    expect(full(menu).getAttribute("aria-disabled")).toBe("true");
  });
});

describe("Auto consent", () => {
  async function chooseFull(user: ReturnType<typeof userEvent.setup>) {
    const menu = await openMenu(user);
    await waitFor(() => expect(full(menu).getAttribute("aria-disabled")).toBeNull());
    await user.click(full(menu));
    return screen.getByRole("dialog");
  }

  it("asks about the displayed device, naming running outside the sandbox when the device allows it; cancel changes nothing", async () => {
    const user = userEvent.setup();
    mount(
      { deviceId: "d1", project: "core", deviceLabel: "MacBook-Pro.local" },
      { availability: permissionAvailability("supported"), outsideSandboxCeiling: true },
    );
    const dialog = await chooseFull(user);
    expect(within(dialog).getByText("Use Auto on MacBook-Pro.local?")).toBeTruthy();
    expect(
      within(dialog)
        .getAllByText(/./)
        .map((el) => el.textContent),
    ).toContain(
      "Commands still run in the sandbox; the agent's requests to go beyond it (including running commands outside the sandbox) are approved automatically and recorded. Platform and connector actions also run without asking, and are recorded.",
    );
    expect(dialog.textContent).toContain(
      "Protected paths and platform and organization denials still apply. Credential reads outside the sandbox and sub-agents' requests to run outside it still go to the review model. Approvals that need someone else, and secrets only you can enter, still come to you.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(selection()).toEqual({ profile: "approve-for-me" });
    expect(permissionButton().getAttribute("aria-label")).toBe("Permissions: Approve for me");
  });

  // the owner's own device: Auto takes effect at once, with the sandbox-only scope
  it.each(["en", "zh"] as const)(
    "on the owner's device Auto applies without a dialog, sandbox only (%s)",
    async (locale) => {
      const user = userEvent.setup();
      const base = permissionPreview({ availability: permissionAvailability("supported") });
      mount(
        { deviceId: "d1", deviceLabel: "MacBook-Pro.local" },
        {
          availability: permissionAvailability("supported"),
          outsideSandboxCeiling: false,
          owner: true,
          consentReach: { ...base.consentReach, outsideSandbox: true },
        },
        { locale },
      );
      await user.click(
        screen.getByRole("button", { name: locale === "en" ? /^Permissions: / : /^权限: / }),
      );
      const fullOption = within(screen.getByRole("menu")).getByRole("menuitemradio", {
        name: locale === "en" ? /^Auto/ : /^自动模式/,
      });
      await waitFor(() => expect(fullOption.getAttribute("aria-disabled")).toBeNull());
      await user.click(fullOption);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(selection()).toEqual({
        profile: "full-access",
        consentScopeRevision: base.scopeRevision,
        deviceGrant: {
          machineId: "m1",
          epoch: "enrolled",
          ceilingRevision: 1,
          expectedRevision: 0,
          scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
        },
      });
      const copy = locale === "en" ? en : zh;
      // no inline scope line: the scope is shown inside the mode menu, with the device link
      expect(screen.queryByText(copy.owner.scopeSandbox)).toBeNull();
      await user.click(
        screen.getByRole("button", { name: locale === "en" ? /^Permissions: / : /^权限: / }),
      );
      const menu = screen.getByRole("menu");
      expect(within(menu).getByText(copy.owner.scopeSandbox)).toBeTruthy();
      expect(
        within(menu).getByRole("menuitem", { name: copy.chat.permission.manageDevice }),
      ).toBeTruthy();
      if (locale === "zh") expect(document.body.textContent).not.toMatch(/agent|企业/i);
    },
  );

  it("names running outside the sandbox from the consent reach while the runtime is unprobed", async () => {
    const user = userEvent.setup();
    const covered = permissionPreview({ availability: permissionAvailability("unprobed") });
    mount(
      { deviceId: "d1", deviceLabel: "MacBook-Pro.local" },
      {
        availability: permissionAvailability("unprobed"),
        outsideSandboxCeiling: true,
        consentReach: { ...covered.consentReach, outsideSandbox: true },
      },
    );
    const dialog = await chooseFull(user);
    expect(dialog.textContent).toContain(
      "the agent's requests to go beyond it (including running commands outside the sandbox) are approved automatically",
    );
  });

  it("leaves running outside the sandbox out when the consent reach does not cover it, whatever the runtime reports", async () => {
    const user = userEvent.setup();
    const supported = permissionPreview({ availability: permissionAvailability("supported") });
    mount(
      { deviceId: "d1", deviceLabel: "MacBook-Pro.local" },
      {
        availability: permissionAvailability("supported"),
        outsideSandboxCeiling: true,
        consentReach: { ...supported.consentReach, outsideSandbox: false },
      },
    );
    const dialog = await chooseFull(user);
    expect(dialog.textContent).toContain(
      "Commands still run in the sandbox; the agent's requests to go beyond it are approved automatically",
    );
    expect(dialog.textContent).not.toContain("outside the sandbox)");
  });

  it.each([
    [
      "the ceiling is off",
      {
        availability: permissionAvailability("supported"),
        outsideSandboxCeiling: false,
        consentReach: consentReachOf(false),
      },
    ],
    [
      "the device is a cloud instance",
      {
        availability: {
          state: "supported" as const,
          declarations: {
            owner: false,
            hostServices: false,
            privateHosts: false,
            egressAllowlist: true,

            outsideSandbox: false,
          },
        },
        outsideSandboxCeiling: true,
        consentReach: consentReachOf(false),
      },
    ],
  ] as [string, Partial<PermissionPreview>][])(
    "the shorter dialog leaves running outside the sandbox out when %s (zh)",
    async (_name, preview) => {
      const user = userEvent.setup();
      mount({ deviceId: "d1", deviceLabel: "云设备" }, preview as never, { locale: "zh" });
      await user.click(screen.getByRole("button", { name: /^权限: / }));
      const fullOption = within(screen.getByRole("menu")).getByRole("menuitemradio", {
        name: /^自动模式/,
      });
      await waitFor(() => expect(fullOption.getAttribute("aria-disabled")).toBeNull());
      await user.click(fullOption);
      const dialog = screen.getByRole("dialog");
      expect(within(dialog).getByText("在 云设备 上使用自动模式？")).toBeTruthy();
      expect(dialog.textContent).toContain(
        "命令仍在沙箱中运行；智能体超出沙箱的请求会自动批准并记录。",
      );
      expect(dialog.textContent).not.toContain("沙箱外运行命令");
      expect(dialog.textContent).toContain("受保护的路径、平台和组织的禁止项仍然有效。");
      expect(dialog.textContent).not.toMatch(/agent|企业/i);
    },
  );

  it.each([
    [["*.example.org"], ["*.example.org", "api.example.org"]],
    [["*.example.org", "api.example.org"], ["*.example.org"]],
  ])(
    "uses the server's scope and availability after an organization refresh (%#)",
    async (configured, equivalent) => {
      const user = userEvent.setup();
      const supported: PermissionPreview["availability"] = {
        state: "supported",
        declarations: {
          owner: false,
          hostServices: false,
          privateHosts: false,
          egressAllowlist: true,
          outsideSandbox: false,
        },
      };
      // PermissionFacts.scope for d1, no project and zero authority revisions.
      // Widening the org policy advances only the org Full revision to one.
      const original = {
        consentIdentity: "d94dff6b3e51e2121a00c30bc180054ebd697da4c0cc349b5a44049028889c65",
        scopeRevision: "75170c1764bf74fa508711312efe31887854c70274d2cdf9321856ce0dddea5b",
      };
      const widened = {
        consentIdentity: "444ac8b2cddf58bfaa52dc2a88f388d281b3b194bb5ff3206536fa739d562938",
        scopeRevision: "010c66eed9ae255a1a2c1812f33d3f02e9efa33613e9320fd3c8c50e76974867",
      };
      const preview = (
        hosts: string[],
        revision: typeof original,
        availability: PermissionPreview["availability"] = supported,
      ) => ({
        ...permissionPreview({
          owner: false,
          availability,
          allowedProfiles: ["request-approval", "approve-for-me", "full-access"],
          outsideSandboxCeiling: false,
          consentReach: {
            networkCeiling: "allowlist",
            networkMode: "allowlist",
            outsideSandbox: false,
            hostCeiling: { kind: "hosts", hosts: [] },
          },
        }),
        ...revision,
        sandbox: {
          boundary: "instance",
          networkMode: "allowlist",
          networkCeiling: "allowlist",
          hosts,
          outsideSandbox: false,
          perCallHosts: false,
          loopbackPorts: false,
          layer: { network: "org", outsideSandbox: "provider" },
        },
      });
      const { client } = mount({ deviceId: "d1" }, preview(configured, original));
      const dialog = await chooseFull(user);
      await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
      const key = keys.org("o1").permissionPreview("d1");
      expect(client.getQueryData(key)).toMatchObject({
        sandbox: { hosts: configured },
        consentReach: { hostCeiling: { kind: "hosts", hosts: [] } },
      });
      let response = preview(equivalent, original);
      const calls = stubApi({ [previewUrl("d1")]: () => json(200, response) });
      await act(async () => {
        await invalidateDeviceModes(client, "o1");
      });
      expect(client.getQueryData(key)).toEqual(response);
      expect(selection()).toEqual({
        profile: "full-access",
        consentScopeRevision: original.scopeRevision,
      });
      response = preview(["*.example.org", "other.org"], widened, supported);
      await act(async () => {
        await invalidateDeviceModes(client, "o1");
      });
      await waitFor(() => expect(selection()).toEqual({ profile: "approve-for-me" }));
      response = preview(["*.example.org", "other.org"], widened, {
        state: "unsupported",
        cause: { kind: "runtime" },
        reason:
          "This provider cannot enforce the public network allowlist. Choose a provider that supports allowlists.",
      });
      await act(async () => {
        await invalidateDeviceModes(client, "o1");
      });
      await waitFor(() => expect(client.getQueryData(key)).toEqual(response));
      expect((await openMenu(user)).textContent).toContain("runtime can't enforce its sandbox");
      expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "GET"]);
    },
  );

  it("confirming records the displayed scope revision with Full", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1" }, { scopeRevision: "scope-7" });
    const dialog = await chooseFull(user);
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    expect(selection()).toEqual({ profile: "full-access", consentScopeRevision: "scope-7" });
    expect(permissionButton().getAttribute("aria-label")).toBe("Permissions: Auto");
    // Full is drawn as any other selection: the checkmark only
    const menu = await openMenu(user);
    expect(full(menu).getAttribute("aria-checked")).toBe("true");
    expect(full(menu).getAttribute("data-tone")).toBeNull();
  });

  it("asks only on the first selection: Full again on the same device and scope needs no dialog", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1" }, { scopeRevision: "scope-7" });
    const dialog = await chooseFull(user);
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    let menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitemradio", { name: "Approve for me" }));
    expect(selection()).toEqual({ profile: "approve-for-me" });
    menu = await openMenu(user);
    await user.click(full(menu));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(selection()).toEqual({ profile: "full-access", consentScopeRevision: "scope-7" });
  });

  it("Shift+Tab in the composer cycles the profiles; reaching Full asks first", async () => {
    const user = userEvent.setup();
    const { calls } = mount({ deviceId: "d1" });
    await waitFor(() => expect(calls).toHaveLength(1));
    screen.getByRole("textbox").focus();
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    // Approve for me -> Auto: the confirmation opens, nothing granted yet
    const dialog = await screen.findByRole("dialog");
    expect(selection()).toEqual({ profile: "approve-for-me" });
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    expect(selection().profile).toBe("full-access");
    screen.getByRole("textbox").focus();
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(selection()).toEqual({ profile: "request-approval" });
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(selection()).toEqual({ profile: "approve-for-me" });
  });

  it("another device clears Full to Approve; a harmless rename keeps it; a non-Full choice survives", async () => {
    const user = userEvent.setup();
    const { rerender } = mount({ deviceId: "d1" });
    stubApi({
      [previewUrl("d1")]: () => json(200, permissionPreview({ deviceId: "d1" })),
      [previewUrl("d2")]: () => json(200, permissionPreview({ deviceId: "d2" })),
      [previewUrl("d1", "core")]: () =>
        json(200, permissionPreview({ deviceId: "d1", project: "core", scopeRevision: "scope-2" })),
    });
    const dialog = await chooseFull(user);
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    expect(selection().profile).toBe("full-access");
    // the same identity and scope under another name: consent stays
    rerender({ deviceId: "d1", deviceLabel: "Renamed laptop" });
    expect(selection()).toEqual({ profile: "full-access", consentScopeRevision: "scope-1" });
    // another device: back to Approve for me, even after returning to the first one
    rerender({ deviceId: "d2" });
    await waitFor(() => expect(selection()).toEqual({ profile: "approve-for-me" }));
    rerender({ deviceId: "d1" });
    expect(selection()).toEqual({ profile: "approve-for-me" });
    // a different scope revision on the same device clears it too
    const again = await chooseFull(user);
    await user.click(within(again).getByRole("button", { name: "Use Auto" }));
    rerender({ deviceId: "d1", project: "core" });
    await waitFor(() => expect(selection()).toEqual({ profile: "approve-for-me" }));
    // a non-Full choice stays chosen across devices
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitemradio", { name: "Request approval" }));
    rerender({ deviceId: "d2" });
    expect(selection()).toEqual({ profile: "request-approval" });
  });
});

describe("Auto chosen without a device", () => {
  it("falls back to the default when a device is then chosen, and asks again for it", async () => {
    const user = userEvent.setup();
    const { rerender } = mount({});
    const menu = await openMenu(user);
    await user.click(full(menu));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Use Auto" }));
    expect(selection()).toEqual({ profile: "full-access" });
    stubApi({ [previewUrl("d1")]: () => json(200, permissionPreview({ deviceId: "d1" })) });
    rerender({ deviceId: "d1" });
    await waitFor(() => expect(selection()).toEqual({ profile: "approve-for-me" }));
  });
});

describe("the notice on phones", () => {
  it("the permission menu shows the sandbox cause", async () => {
    const user = userEvent.setup();
    mount(
      { deviceId: "d1" },
      {
        availability: {
          state: "unsupported",
          reason: "raw",
          cause: { kind: "provider-outdated", plugin: "sandbox-docker", version: "0.4.1" },
        },
      },
    );
    await waitFor(() => expect(screen.getByTestId("selection")).toBeTruthy());
    const menu = await openMenu(user);
    await waitFor(() => expect(within(menu).getByText(/sandbox-docker 0.4.1/)).toBeTruthy());
    expect(rows(menu).map((r) => r.getAttribute("aria-disabled") === "true")).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe("a starting choice that arrives after mount (review M2)", () => {
  it("takes over a recorded profile read later, and a changed one again", async () => {
    const { rerender } = mount({});
    expect(selection()).toEqual({ profile: "approve-for-me" });
    rerender({ initial: "request-approval" });
    await waitFor(() => expect(selection()).toEqual({ profile: "request-approval" }));
    expect(permissionButton().getAttribute("aria-label")).toBe("Permissions: Request approval");
    // the same starting value again leaves the person's own pick alone
    const user = userEvent.setup();
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitemradio", { name: "Approve for me" }));
    rerender({ initial: "request-approval" });
    expect(selection()).toEqual({ profile: "approve-for-me" });
  });
});

describe("a recorded Auto is the current state, never a new consent (10C review Minor 1)", () => {
  it("shows Full checked but yields no selection; choosing Full again needs the dialog", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1", initial: "full-access" });
    expect(permissionButton().getAttribute("aria-label")).toBe("Permissions: Auto");
    // no consent was given here: nothing could send or PATCH Auto
    expect(screen.getByTestId("selection").textContent).toBe("null");
    let menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitemradio", { name: "Approve for me" }));
    expect(selection()).toEqual({ profile: "approve-for-me" });
    menu = await openMenu(user);
    await waitFor(() => expect(full(menu).getAttribute("aria-disabled")).toBeNull());
    await user.click(full(menu));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    expect(selection()).toEqual({ profile: "full-access", consentScopeRevision: "scope-1" });
  });
});

describe("the review model settings link", () => {
  it("an org admin gets the model purposes link", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1" });
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Set up the review model" }));
    expect(router.push).toHaveBeenCalledWith("/capabilities/models?tab=purposes");
  });

  it("a member gets no settings link", async () => {
    const user = userEvent.setup();
    mount({ deviceId: "d1" }, {}, { me: MEMBER });
    const menu = await openMenu(user);
    expect(within(menu).queryByRole("menuitem")).toBeNull();
  });
});

describe("phones: the options sheet", () => {
  it("lists the three choices with descriptions, disabled reasons and one checkmark", async () => {
    const user = userEvent.setup();
    mount({}, null, { locale: "zh" });
    await user.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
    const sheet = screen.getByRole("dialog");
    expect(
      [...sheet.querySelectorAll('[data-part="options-group"]')].map((g) =>
        g.getAttribute("data-group"),
      ),
    ).toEqual(["device", "model", "effort"]);
    expect(within(sheet).queryByRole("radiogroup", { name: "权限" })).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /^权限:/ }));
    const group = screen.getByRole("menu");
    const profiles = within(group).getAllByRole("menuitemradio");
    expect(profiles.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(group.querySelectorAll('[data-icon="check"]')).toHaveLength(1);
    await user.click(profiles[0]!);
    expect(selection()).toEqual({ profile: "request-approval" });
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });
});

const homeRoutes = () => ({
  "GET /api/v1/orgs/o1/conversations/groups": () => json(200, { groups: [] }),
  "GET /api/v1/orgs/o1/agents": () => json(200, AGENTS),
  "GET /api/v1/orgs/o1/models": () => json(200, MODELS),
  "GET /api/v1/orgs/o1/files/limits": () => json(200, LIMITS),
  "GET /api/v1/orgs/o1/settings": () =>
    json(200, {
      settings: {},
      deployment: {
        allowedProfiles: { value: ["request-approval", "approve-for-me", "full-access"] },
      },
    }),
  "GET /api/v1/orgs/o1/devices": () => json(200, DEVICES),
  "GET /api/v1/orgs/o1/conversation-targets": () => json(200, { targets: [] }),
  ...noProjects(),
});

const chatRoutes = (id = "c1", row: Record<string, unknown> = {}, view = permissionsView()) => ({
  ...snapshotDefaults(id),
  [`GET /api/v1/orgs/o1/conversations/${id}`]: () => json(200, CONV(id, row)),
  [`GET /api/v1/orgs/o1/conversations/${id}/events`]: () => json(200, { events: [] }),
  [`GET /api/v1/orgs/o1/conversations/${id}/permissions`]: () => json(200, view),
});

/** The locked mode button of the page's composer (the phone button holds the same props). */
const composerPermission = () =>
  document.querySelector<HTMLElement>('[data-part="composer-mode"] [data-locked="true"][title]');
/** The page composer's mode button. */
const modeButton = () =>
  within(document.querySelector('[data-part="composer-mode"]') as HTMLElement).getByRole("button");

describe("where the choice shows (editable in a new conversation and an owner's interactive root)", () => {
  it("a new conversation offers the choice, Approve for me by default, on desktop and phone", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/", homeRoutes(), { locale: "en" });
    expect(modeButton().getAttribute("aria-label")).toMatch(/^Permissions: Approve for me/);
    expect(composerPermission()).toBeNull();
    // with the top strip the phone's mode button is the same one: the settings chip holds the
    // model and the effort only
    const options = document.querySelector('[data-part="composer-options"]') as HTMLElement;
    expect(options.getAttribute("aria-label")).not.toContain("Approve for me");
    // the selected device's preview was prefetched: no browser read
    expect(browser).toEqual([]);
  });

  it("only offers the authoritative profile subset in an existing conversation", async () => {
    resetNavigation("/chat/c1");
    await renderRouteWithCache(
      "/chat/c1",
      chatRoutes(
        "c1",
        {},
        permissionsView({
          profile: "request-approval",
          allowedProfiles: ["request-approval", "full-access"],
          revision: 3,
        }),
      ),
    );
    const menu = await openMenu(userEvent.setup());
    expect(rows(menu)).toHaveLength(2);
    expect(within(menu).queryByRole("menuitemradio", { name: /^Approve for me/ })).toBeNull();
  });

  it("the owner of an interactive root edits the profile from the hydrated read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache(
      "/chat/c1",
      chatRoutes("c1", {}, permissionsView({ profile: "request-approval", revision: 3 })),
      { locale: "en" },
    );
    expect(modeButton().getAttribute("aria-label")).toMatch(/^Permissions: Request approval/);
    expect(composerPermission()).toBeNull();
    expect(browser).toEqual([]);
  });

  it("a sub-agent conversation shows the inherited profile read-only", async () => {
    await renderRouteWithCache(
      "/chat/c2",
      chatRoutes(
        "c2",
        { parentConversationId: "c1" },
        permissionsView({ profile: "full-access", rootConversationId: "c1" }),
      ),
      { locale: "zh" },
    );
    await screen.findAllByText("自动模式");
    expect(composerPermission()?.getAttribute("title")).toBe("自动模式: 跟随主对话的权限");
  });

  it("an automation's conversation says it keeps its own unattended approvals", async () => {
    await renderRouteWithCache(
      "/chat/c1",
      {
        ...chatRoutes("c1", { automationId: "t1" }),
        "GET /api/v1/orgs/o1/automations/t1": () =>
          json(404, { error: { code: "automation.not_found", message: "Automation not found" } }),
      },
      { locale: "en" },
    );
    await screen.findAllByText("Approve for me");
    expect(composerPermission()?.getAttribute("title")).toBe(
      "Approve for me: Automations keep their own unattended approval rules",
    );
  });

  it("a shared viewer sees no permission choice and never reads the owner's", async () => {
    const { calls } = await renderRouteWithCache(
      "/chat/c1",
      chatRoutes("c1", { accountId: "someone-else" }),
      { locale: "en" },
    );
    await act(async () => {});
    expect(screen.queryByText("Approve for me")).toBeNull();
    expect(calls.filter((c) => c.url.endsWith("/permissions"))).toEqual([]);
    expect(
      (document.querySelector('[data-part="composer-options"]') as HTMLElement).getAttribute(
        "aria-label",
      ),
    ).not.toContain("Approve");
  });
});

it.each(["revoked", "missing", "dated"])(
  "offers another authorization for the same Auto profile after %s",
  async (reason) => {
    resetNavigation("/chat/c1");
    const view = permissionsView({
      profile: "full-access",
      owner: true,
      deviceId: "e1",
      scopeRevision: "r1",
      availability: permissionAvailability("supported"),
    });
    const revoked = { conversationId: "c1", revokedAt: "2026-12-15T00:00:00Z", revision: 2 };
    const routes = {
      ...chatRoutes("c1", { deviceId: "e1" }, view),
      "GET /api/v1/orgs/o1/conversations/c1/device": () => json(200, { device: DEVICES.items[0] }),
      ...grantRoutes("/api/v1/orgs/o1/devices/e1"),
      "POST /api/v1/orgs/o1/devices/e1/delegations": () => json(201, {}),
      "GET /api/v1/orgs/o1/devices/e1/delegations": () =>
        json(200, {
          delegations:
            reason === "revoked"
              ? [revoked]
              : reason === "dated"
                ? [
                    {
                      ...revoked,
                      revokedAt: null,
                      requiresConfirmation: true,
                      scope: {
                        kinds: ["private-host"],
                        hosts: ["old.test:443"],
                        directories: [],
                        services: [],
                        serviceScopes: {},
                      },
                    },
                  ]
                : [],
        }),
      "PATCH /api/v1/orgs/o1/conversations/c1/permissions": () => json(200, { revision: 1 }),
    };
    const calls = stubApi(routes);
    await renderRouteWithCache("/chat/c1", routes);
    await waitFor(() => expect(modeButton().textContent).toContain("Auto mode off"));
    const user = userEvent.setup();
    await user.click(modeButton());
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitemradio", { name: /^Request approval/ })).toBeTruthy();
    await user.click(full(menu));
    // no confirmation dialog: the one transition goes out at once
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toMatchObject({
        profile: "full-access",
        expectedRevision: view.revision,
        deviceGrant: {
          expectedRevision: reason === "missing" ? 0 : 2,
          scope: { kinds: [], hosts: [] },
        },
      }),
    );
    expect(
      calls.filter(
        (c) => c.method === "PATCH" || (c.method === "POST" && c.url.endsWith("delegations")),
      ),
    ).toHaveLength(1);
  },
);

const liveGrantScenarios = ["switch", "off", "conflict", "read failed"];
it.each(liveGrantScenarios)(
  "uses the displayed grant and profile revisions on %s",
  async (action) => {
    resetNavigation("/chat/c1");
    const device = "/api/v1/orgs/o1/devices/e1";
    const permissions = "/api/v1/orgs/o1/conversations/c1/permissions";
    const view = permissionsView({
      profile: "full-access",
      revision: 7,
      owner: true,
      deviceId: "e1",
      scopeRevision: "r1",
      availability: permissionAvailability("supported"),
    });
    const grant = {
      id: "g",
      conversationId: "c1",
      profile: "full-access",
      profileRevision: 7,
      revision: 4,
      revokedAt: null,
      stopPending: false,
      scope: {
        kinds: ["private-host"],
        hosts: ["printer:443"],
        directories: [],
        services: [],
        serviceScopes: {},
      },
    };
    let changed = false;
    const routes = {
      ...chatRoutes("c1", { deviceId: "e1" }, view),
      "GET /api/v1/orgs/o1/conversations/c1/device": () => json(200, { device: DEVICES.items[0] }),
      ...grantRoutes(device),
      [`GET ${permissions}`]: () =>
        json(200, changed ? { ...view, profile: "request-approval", revision: 8 } : view),
      [`GET ${device}/delegations`]: () =>
        action === "read failed"
          ? json(503, { error: { code: "unavailable", message: "Unavailable" } })
          : json(200, {
              delegations: [
                changed
                  ? {
                      ...grant,
                      revision: 5,
                      profileRevision: 8,
                      revokedAt: "2026-12-15T00:00:00Z",
                      stopPending: true,
                    }
                  : grant,
              ],
            }),
      [`PATCH ${permissions}`]: () => {
        changed = true;
        return action === "conflict"
          ? json(409, { error: { code: "conflict", message: "Changed" } })
          : json(200, { revision: 8 });
      },
    };
    const calls = stubApi(routes);
    await renderRouteWithCache("/chat/c1", routes, { locale: "en" });
    const user = userEvent.setup();
    const writes = () =>
      calls.filter(
        (c) =>
          c.method === "PATCH" ||
          (c.method === "POST" && c.url.endsWith("/delegations")) ||
          c.method === "DELETE",
      );
    if (action === "read failed") {
      expect(await screen.findByText(en.chat.permission.grantUnavailable)).toBeTruthy();
      await user.click(modeButton());
      await user.click(
        within(screen.getByRole("menu")).getByRole("menuitemradio", { name: "Request approval" }),
      );
      await waitFor(() =>
        expect(bodyOf(writes()[0])).toEqual({ profile: "request-approval", expectedRevision: 7 }),
      );
      await waitFor(() => expect(modeButton().textContent).toContain("Request approval"));
      expect(writes()).toHaveLength(1);
      return;
    }
    if (action === "off") {
      // turning Auto off is choosing Request approval in the menu: no separate button or block
      expect(screen.queryByRole("button", { name: en.owner.turnOff })).toBeNull();
      await user.click(modeButton());
      await user.click(
        within(screen.getByRole("menu")).getByRole("menuitemradio", { name: "Request approval" }),
      );
      await waitFor(() =>
        expect(bodyOf(writes()[0])).toEqual({
          profile: "request-approval",
          expectedRevision: 7,
          expectedGrantRevision: 4,
        }),
      );
      expect(await screen.findByText(en.chat.permission.changed)).toBeTruthy();
      expect(en.chat.permission.changed).not.toMatch(/keeps its starting permissions/);
      // the stop-pending fact is the menu's notice, not a block above the composer
      expect(screen.queryByText(en.owner.stopping)).toBeNull();
      await user.click(modeButton());
      expect(await within(screen.getByRole("menu")).findByText(en.owner.stopping)).toBeTruthy();
    } else {
      // no block above the composer and no edit dialog; the scope and the device link are in the menu
      const extra = "Sandbox access plus printer:443";
      expect(screen.queryByText(extra)).toBeNull();
      expect(screen.queryByRole("link", { name: en.owner.manage })).toBeNull();
      expect(screen.queryByRole("button", { name: en.owner.edit })).toBeNull();
      await user.click(modeButton());
      expect(await within(screen.getByRole("menu")).findByText(extra)).toBeTruthy();
      expect(
        within(screen.getByRole("menu")).getByRole("menuitem", {
          name: en.chat.permission.manageDevice,
        }),
      ).toBeTruthy();
      await user.click(
        within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /^Approve for me/ }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() =>
        expect(bodyOf(writes()[0])).toEqual({
          profile: "approve-for-me",
          expectedRevision: 7,
          // the current scope as it is: a switch never widens it
          deviceGrant: {
            expectedRevision: 4,
            machineId: "m1",
            epoch: "enrolled",
            ceilingRevision: 1,
            scope: {
              kinds: ["private-host"],
              services: [],
              serviceScopes: {},
              hosts: ["printer:443"],
              directories: [],
            },
          },
        }),
      );
      if (action === "conflict") {
        // the stale answer shows the conflict message; nothing is sent again
        expect(await screen.findByText(en.chat.permission.conflict)).toBeTruthy();
        await waitFor(() => expect(modeButton().textContent).toContain("Request approval"));
      }
    }
    expect(writes()).toHaveLength(1);
  },
);

it.each(["machine", "delegations"] as const)(
  "gates auto modes in the picker while owner %s query loads",
  async (pendingQuery) => {
    resetNavigation("/chat/c1");
    const device = "/api/v1/orgs/o1/devices/e1";
    const view = permissionsView({
      profile: "request-approval",
      revision: 3,
      owner: true,
      deviceId: "e1",
      scopeRevision: "r1",
      availability: permissionAvailability("supported"),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const routes = {
      ...chatRoutes("c1", { deviceId: "e1" }, view),
      "GET /api/v1/orgs/o1/conversations/c1/device": () => json(200, { device: DEVICES.items[0] }),
      ...grantRoutes(device),
      [`GET ${device}/machine-consents`]: async () => {
        if (pendingQuery === "machine") await gate;
        return json(200, machine);
      },
      [`GET ${device}/delegations`]: async () => {
        if (pendingQuery === "delegations") await gate;
        return json(200, { delegations: [] });
      },
      "PATCH /api/v1/orgs/o1/conversations/c1/permissions": () => json(200, { revision: 4 }),
    };
    const calls = stubApi(routes);
    await renderRouteWithCache("/chat/c1", routes, { locale: "en" });
    const user = userEvent.setup();
    await user.click(modeButton());
    const menu = screen.getByRole("menu");
    const approve = within(menu).getByRole("menuitemradio", { name: /^Approve for me/ });
    const auto = full(menu);
    const ask = within(menu).getByRole("menuitemradio", { name: /^Request approval/ });
    expect(approve.getAttribute("aria-disabled")).toBe("true");
    expect(approve.textContent).toContain(en.chat.permission.reason.checking);
    expect(auto.getAttribute("aria-disabled")).toBe("true");
    expect(auto.textContent).toContain(en.chat.permission.reason.checking);
    expect(ask.getAttribute("aria-disabled")).not.toBe("true");
    await user.click(approve);
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
    await act(async () => {
      release();
    });
    await waitFor(() => expect(approve.getAttribute("aria-disabled")).not.toBe("true"));
    expect(auto.getAttribute("aria-disabled")).not.toBe("true");
    await user.click(approve);
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toMatchObject({
        profile: "approve-for-me",
        expectedRevision: 3,
      }),
    );
  },
);

it.each(["stopPending", "retirement"] as const)(
  "shows the pending-stop reason rather than check failed in the picker on %s",
  async (cause) => {
    resetNavigation("/chat/c1");
    const device = "/api/v1/orgs/o1/devices/e1";
    const view = permissionsView({
      profile: "request-approval",
      revision: 3,
      owner: true,
      deviceId: "e1",
      scopeRevision: "r1",
      availability: permissionAvailability("supported"),
    });
    const routes = {
      ...chatRoutes("c1", { deviceId: "e1" }, view),
      "GET /api/v1/orgs/o1/conversations/c1/device": () => json(200, { device: DEVICES.items[0] }),
      ...grantRoutes(device),
      [`GET ${device}/machine-consents`]: () =>
        json(
          200,
          cause === "retirement"
            ? {
                machineId: null,
                ceiling: null,
                pending: false,
                consents: [],
                retirement: { machineId: "old", fence: "f1" },
              }
            : machine,
        ),
      [`GET ${device}/delegations`]: () =>
        json(200, {
          delegations:
            cause === "stopPending"
              ? [
                  {
                    id: "g",
                    conversationId: "c1",
                    profile: "full-access",
                    profileRevision: 3,
                    revision: 4,
                    revokedAt: "2026-12-15T00:00:00Z",
                    stopPending: true,
                    scope: {
                      kinds: [],
                      hosts: [],
                      directories: [],
                      services: [],
                      serviceScopes: {},
                    },
                  },
                ]
              : [],
        }),
    };
    stubApi(routes);
    await renderRouteWithCache("/chat/c1", routes, { locale: "en" });
    const user = userEvent.setup();
    await user.click(modeButton());
    const menu = screen.getByRole("menu");
    const approve = within(menu).getByRole("menuitemradio", { name: /^Approve for me/ });
    const auto = full(menu);
    await waitFor(() =>
      expect(approve.textContent).toContain(en.chat.permission.reason.pendingStop),
    );
    expect(approve.getAttribute("aria-disabled")).toBe("true");
    expect(approve.textContent).not.toContain(en.chat.permission.reason.checkFailed);
    expect(auto.getAttribute("aria-disabled")).toBe("true");
    expect(auto.textContent).toContain(en.chat.permission.reason.pendingStop);
    expect(auto.textContent).not.toContain(en.chat.permission.reason.checkFailed);
  },
);

it.each([true, false])(
  "preserves or drops outside-sandbox on mode switch according to the server switch (on=%s)",
  async (switchOn) => {
    resetNavigation("/chat/c1");
    const device = "/api/v1/orgs/o1/devices/e1";
    const view = permissionsView({
      profile: "full-access",
      revision: 7,
      owner: true,
      deviceId: "e1",
      scopeRevision: "r1",
      availability: permissionAvailability("supported"),
    });
    const routes = {
      ...chatRoutes("c1", { deviceId: "e1" }, view),
      "GET /api/v1/orgs/o1/conversations/c1/device": () => json(200, { device: DEVICES.items[0] }),
      ...grantRoutes(device),
      [`GET ${device}/machine-consents`]: () =>
        json(200, {
          ...machine,
          consents: [outsideRow(2, switchOn ? null : "2026-12-15T00:00:00Z")],
        }),
      [`GET ${device}/delegations`]: () =>
        json(200, {
          delegations: [
            {
              id: "g",
              conversationId: "c1",
              profile: "full-access",
              profileRevision: 7,
              revision: 4,
              revokedAt: null,
              stopPending: false,
              scope: {
                kinds: ["outside-sandbox"],
                hosts: [],
                directories: [],
                services: [],
                serviceScopes: {},
              },
            },
          ],
        }),
      "PATCH /api/v1/orgs/o1/conversations/c1/permissions": () => json(200, { revision: 8 }),
    };
    const calls = stubApi(routes);
    await renderRouteWithCache("/chat/c1", routes, { locale: "en" });
    const user = userEvent.setup();
    await user.click(modeButton());
    const menu = screen.getByRole("menu");
    const droppedText = en.owner.droppedCeiling.replace("{items}", en.owner.outsideSandbox);
    if (switchOn) expect(within(menu).queryByText(droppedText)).toBeNull();
    else expect(within(menu).getByText(droppedText)).toBeTruthy();
    const approve = within(menu).getByRole("menuitemradio", {
      name: /^Approve for me/,
    });
    await waitFor(() => expect(approve.getAttribute("aria-disabled")).not.toBe("true"));
    await user.click(approve);
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1));
    const body = bodyOf(calls.find((c) => c.method === "PATCH"));
    if (switchOn) {
      expect(body).toMatchObject({
        profile: "approve-for-me",
        deviceGrant: {
          outsideConsent: { enabled: true, revision: 2 },
          scope: { kinds: ["outside-sandbox"] },
        },
      });
    } else {
      expect(body).toMatchObject({
        profile: "approve-for-me",
        deviceGrant: { scope: { kinds: [] } },
      });
      expect(body).not.toHaveProperty("deviceGrant.outsideConsent");
      expect(await screen.findByText(droppedText)).toBeTruthy();
    }
  },
);

it.each(["private-host", "host-service", "outside-sandbox"] as const)(
  "drops out-of-ceiling %s on picker mode switch and shows the droppedCeiling note",
  async (kind) => {
    resetNavigation("/chat/c1");
    const device = "/api/v1/orgs/o1/devices/e1";
    const view = permissionsView({
      profile: "full-access",
      revision: 7,
      owner: true,
      deviceId: "e1",
      scopeRevision: "r1",
      availability: {
        state: "supported",
        declarations: {
          owner: true,
          outsideSandbox: true,
          privateHosts: kind !== "private-host",
          hostServices: true,
          egressAllowlist: false,
        },
      },
    });
    const scope =
      kind === "private-host"
        ? {
            kinds: ["private-host"],
            hosts: ["printer.lan:9100"],
            directories: [],
            services: [],
            serviceScopes: {},
          }
        : kind === "host-service"
          ? {
              kinds: ["host-service"],
              hosts: [],
              directories: [],
              services: ["local-agents.agents"],
              serviceScopes: {
                "local-agents.agents": {
                  initiators: ["agent"],
                  agents: ["claude"],
                  modes: ["manual"],
                  roots: ["~/.capybara/workspace/e1"],
                },
              },
            }
          : {
              kinds: ["outside-sandbox"],
              hosts: [],
              directories: [],
              services: [],
              serviceScopes: {},
            };
    const routes = {
      ...chatRoutes("c1", { deviceId: "e1" }, view),
      "GET /api/v1/orgs/o1/conversations/c1/device": () => json(200, { device: DEVICES.items[0] }),
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
      ...grantRoutes(device),
      [`GET ${device}/machine-consents`]: () =>
        json(200, {
          ...machine,
          ceiling: {
            ...machine.ceiling,
            hostServices: kind !== "host-service",
            outsideSandbox: kind !== "outside-sandbox",
          },
          consents: [outsideRow(2, null)],
        }),
      [`GET ${device}/delegations`]: () =>
        json(200, {
          delegations: [
            {
              id: "g",
              conversationId: "c1",
              profile: "full-access",
              profileRevision: 7,
              revision: 4,
              revokedAt: null,
              stopPending: false,
              scope,
            },
          ],
        }),
      "PATCH /api/v1/orgs/o1/conversations/c1/permissions": () => json(200, { revision: 8 }),
    };
    const calls = stubApi(routes);
    await renderRouteWithCache("/chat/c1", routes, { locale: "en" });
    const user = userEvent.setup();
    await user.click(modeButton());
    const menu = screen.getByRole("menu");
    const expectedItem =
      kind === "private-host"
        ? "printer.lan:9100"
        : kind === "host-service"
          ? "local-agents.agents"
          : en.owner.outsideSandbox;
    const droppedText = en.owner.droppedCeiling.replace("{items}", expectedItem);
    expect(await within(menu).findByText(droppedText)).toBeTruthy();
    const approve = within(menu).getByRole("menuitemradio", { name: /^Approve for me/ });
    await waitFor(() => expect(approve.getAttribute("aria-disabled")).not.toBe("true"));
    await user.click(approve);
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1));
    const body = bodyOf(calls.find((c) => c.method === "PATCH"));
    expect(body).toMatchObject({
      profile: "approve-for-me",
      deviceGrant: {
        scope: { kinds: [], hosts: [], services: [], serviceScopes: {} },
      },
    });
    expect(body).not.toHaveProperty("deviceGrant.outsideConsent");
    expect(await screen.findByText(droppedText)).toBeTruthy();
  },
);

describe("outside consent in the grant dialog", () => {
  const base = "/api/v1/orgs/o1/devices/e1";
  async function review({
    locale = "en",
    provider = true,
    ceiling = true,
    active = false,
    existing = false,
  }: {
    locale?: "en" | "zh";
    provider?: boolean;
    ceiling?: boolean;
    active?: boolean;
    existing?: boolean;
  } = {}) {
    const t = (locale === "en" ? en : zh).owner;
    const client = testQueryClient();
    const confirm = vi.fn(),
      close = vi.fn();
    const current = {
      ...machine,
      ceiling: { ...machine.ceiling, outsideSandbox: ceiling },
      consents: [outsideRow(active ? 1 : 2, active ? null : "2026-12-15T00:00:00Z")],
    };
    const calls = stubApi({
      ...grantRoutes(base),
      [`GET ${base}`]: () => json(200, ownerDevice(provider)),
      [`GET ${base}/machine-consents`]: () => json(200, current),
      [`GET ${base}/delegations`]: () =>
        json(200, {
          delegations: [
            {
              id: "g",
              revision: 1,
              conversationId: "c1",
              revokedAt: null,
              scope: {
                kinds: ["outside-sandbox"],
                services: [],
                serviceScopes: {},
                hosts: [],
                directories: [],
              },
            },
          ],
        }),
    });
    renderPage(
      <GrantDialog
        orgId="o1"
        id="e1"
        name="Laptop"
        target={existing ? { conversationId: "c1" } : null}
        confirm={confirm}
        close={close}
      />,
      { client, locale },
    );
    const user = userEvent.setup();
    const submit = screen.getByRole("button", { name: t.grant });
    await user.click(screen.getByRole("button", { name: t.details }));
    const checkbox = screen.getByRole("checkbox", { name: t.outsideSandbox }) as HTMLInputElement;
    await waitFor(() =>
      expect(
        client.getQueryState(keys.org("o1").deviceOwner("e1", "machine-consents"))?.status,
      ).toBe("success"),
    );
    return { user, t, submit, checkbox, close, confirm, calls, client, current };
  }

  it.each(["en", "zh"] as const)(
    "discloses device scope outside the details and cancels in %s",
    async (locale) => {
      const { user, t, submit, checkbox, close, confirm, calls } = await review({ locale });
      await waitFor(() => expect(checkbox.disabled).toBe(false));
      expect(checkbox.checked).toBe(false);
      await user.click(checkbox);
      await user.click(screen.getByRole("button", { name: t.details }));
      expect(screen.getByText(t.enableOutsideDevice)).toBeTruthy();
      expect(submit.hasAttribute("disabled")).toBe(false);
      await user.click(screen.getByRole("button", { name: t.cancel }));
      expect(close).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
      expect(calls.every((c) => c.method === "GET")).toBe(true);
    },
  );
  it.each([true, false])("submits the displayed revision (active %s)", async (active) => {
    const { user, t, submit, checkbox, confirm } = await review({ active });
    await waitFor(() => expect(checkbox.disabled).toBe(false));
    await user.click(checkbox);
    expect(!!screen.queryByText(t.enableOutsideDevice)).toBe(!active);
    await user.click(submit);
    expect(confirm.mock.calls[0]?.[0].outsideConsent).toEqual(
      active ? { enabled: true, revision: 1 } : { enabled: false, revision: 2, enable: true },
    );
  });
  it.each(["switch", "provider"])("invalidates the review on a %s-only refresh", async (part) => {
    const { user, t, submit, checkbox, confirm, client, current } = await review();
    await waitFor(() => expect(checkbox.disabled).toBe(false));
    await user.click(checkbox);
    expect(submit.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      const org = keys.org("o1");
      if (part === "switch")
        client.setQueryData(org.deviceOwner("e1", "machine-consents"), {
          ...current,
          consents: [outsideRow(4, "2026-12-16T00:00:00Z")],
        });
      else client.setQueryData(org.device("e1"), ownerDevice(false));
    });
    expect(await screen.findByText(t.stale)).toBeTruthy();
    expect(submit.hasAttribute("disabled")).toBe(true);
    await user.click(submit);
    expect(confirm).not.toHaveBeenCalled();
  });
  it.each(["provider", "ceiling"])(
    "allows only removal when blocked by the %s",
    async (blocked) => {
      const { user, submit, checkbox, confirm } = await review({
        existing: true,
        active: true,
        provider: blocked !== "provider",
        ceiling: blocked !== "ceiling",
      });
      await waitFor(() => expect(checkbox.checked).toBe(true));
      expect(submit.hasAttribute("disabled")).toBe(true);
      await user.click(checkbox);
      expect(checkbox.disabled).toBe(true);
      await user.click(submit);
      expect(confirm.mock.calls[0]?.[0]).not.toHaveProperty("outsideConsent");
      expect(confirm.mock.calls[0]?.[0].scope.kinds).toEqual([]);
    },
  );
});
