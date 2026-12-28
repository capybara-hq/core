import { formSectionLayout } from "@capybara-hq/design";
import { findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { RESET_POLL_DEADLINE_MS, RESET_POLL_MS, resetPollInterval } from "../src/lib/devices";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { permissionsView } from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { machine, ownerRoutes } from "./support/owner";
import { personAvatarSrc } from "./support/person";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { expectNoFirstPaintFetch } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const BASE = "/api/v1/orgs/o1/devices";
const PROJECTS = `${BASE}/e1/projects`;
const T = "2026-11-07T08:00:00.000Z";
const E = en.devices;
const Z = zh.devices;

const REPORT = {
  revision: "r1",
  description: {
    en: "Runs in a Docker container on the platform",
    zh: "在平台的 Docker 容器里运行",
  },
  home: null,
  limits: [] as { label: { en: string; zh?: string }; value: { en: string; zh?: string } }[],
  reset: true,
};
const MACHINE = {
  id: "m1",
  name: "grant-mbp",
  os: "darwin",
  programVersion: "0.4.0",
  lastSeenAt: T,
};

/** The kernel's effective sandbox view (`DeviceSandboxView`): following its org's open network. */
const sandbox = (over: Record<string, unknown> = {}) => ({
  network: "open",
  appliedNetwork: null,
  hosts: [],
  outsideSandbox: false,
  pendingNextUse: false,
  pendingFilesReset: false,
  recent: [],
  ...over,
});

/** A device as the kernel sends it; `provider: "device-local"` makes it a dial-in one. */
const dev = (over: Record<string, unknown> = {}) => {
  const dialIn = over.provider === "device-local";
  return {
    id: "e1",
    name: "Build box",
    isDefault: false,
    ownerKind: "personal",
    dialIn,
    available: true,
    report: REPORT,
    online: dialIn ? true : null,
    machine: dialIn ? MACHINE : null,
    sandbox: sandbox(),
    filesLost: false,
    instance: null,
    limits: { cpu: 2, memoryMb: 2048, diskMb: 10240 },
    keepAwake: dialIn ? "while-busy" : null,
    createdAt: T,
    ...over,
    provider: {
      id: over.provider ?? "sandbox-docker",
      displayName: dialIn
        ? { en: "Local machine", zh: "本机" }
        : { en: "Docker devices", zh: "Docker 设备" },
      declarations: {
        owner: dialIn,
        outsideSandbox: dialIn,
        privateHosts: dialIn,
        hostServices: dialIn,
        egressAllowlist: !dialIn,
      },
    },
  };
};

const project = (name: string, path: string) => ({ name, path, createdAt: T });
const projectList = (over: Record<string, unknown> = {}) => ({
  projects: [project("api", "/workspace/api")],
  base: "/workspace",
  supported: true,
  ...over,
});

let calls: Call[] = [];
const renderDevice = async (
  device: unknown,
  opts: {
    locale?: "zh" | "en";
    routes?: Record<string, () => Response | Promise<Response>>;
  } = {},
) => {
  calls = stubApi({
    [`GET ${BASE}/e1`]: () => json(200, { device }),
    [`GET ${PROJECTS}`]: () => json(200, projectList()),
    ...ownerRoutes(`${BASE}/e1`),
    [`GET ${BASE}/e1/private-hosts`]: () => json(200, { items: [] }),
    [`PATCH ${BASE}/e1`]: () => json(200, { device }),
    ...opts.routes,
  });
  return renderRouteWithCache("/devices/e1", lastStubRoutes(), {
    ...(opts.locale ? { locale: opts.locale } : {}),
  });
};
const tabs = () => screen.getAllByRole("tab").map((t) => t.textContent);
const openTab = async (name: string) => {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("tab", { name }));
  return user;
};
const lastCall = (key: string) =>
  calls.filter((c) => `${c.method} ${c.url.split("?")[0]}` === key).at(-1);
/** The KeyValue row whose key is `key`. */
const factRow = (key: string) =>
  [...document.querySelectorAll('[data-part="key-value-row"]')].find(
    (r) => r.querySelector("dt")?.textContent === key,
  ) as HTMLElement | undefined;
const plate = () => document.querySelector('[data-part="device-nameplate"]') as HTMLElement;
// Drains the effects and promise callbacks already queued: a fetch a render starts is issued
// synchronously, so "nothing was fetched" needs no timer, only the queue emptied.
const settle = async () => {
  await act(async () => {});
  await act(async () => {});
};
beforeEach(() => resetNavigation("/devices/e1"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("one device page for every provider", () => {
  it("the page has 概览 / 项目 and no per-provider section", async () => {
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(tabs()).toEqual([E.detail.tabOverview, E.detail.tabProjects]);
    expect(screen.queryByText(/capybara-device/)).toBeNull();
    expect(screen.queryByRole("button", { name: /断开|Disconnect this machine/ })).toBeNull();
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("the overview shows the provider's description and its limits read only", async () => {
    await renderDevice(
      dev({
        report: {
          ...REPORT,
          limits: [{ label: { en: "Network", zh: "网络" }, value: { en: "github.com" } }],
        },
      }),
    );
    expect(await screen.findByText(REPORT.description.en)).toBeTruthy();
    expect(factRow("Network")?.closest("dl")?.dataset.wrap).toBe("true");
    expect(factRow("Network")?.textContent).toContain("github.com");
    // The report remains read-only.
    const about = document.getElementById("about") as HTMLElement;
    expect(within(about).queryByRole("radiogroup")).toBeNull();
    expect(within(about).queryByRole("button")).toBeNull();
  });

  it("概览 shows a limit's value in the UI language, English when it has no translation", async () => {
    await renderDevice(
      dev({
        report: {
          ...REPORT,
          limits: [
            {
              label: { en: "Projects", zh: "项目" },
              value: { en: "/a, +2 more", zh: "/a，另有 2 个" },
            },
            { label: { en: "Network", zh: "网络" }, value: { en: "github.com" } },
          ],
        },
      }),
      { locale: "zh" },
    );
    expect((await screen.findByText("/a，另有 2 个")).textContent).toBe("/a，另有 2 个");
    expect(screen.queryByText("/a, +2 more")).toBeNull();
    expect(factRow("网络")?.textContent).toContain("github.com");
  });

  it("概览 speaks the UI language and has no limits block without limits", async () => {
    await renderDevice(dev(), { locale: "zh" });
    expect(await screen.findByText(REPORT.description.zh)).toBeTruthy();
    expect(screen.getByText(Z.declarations.owner)).toBeTruthy();
    expect(screen.getByText(Z.detail.filesAndSuspendNote)).toBeTruthy();
  });

  it.each([
    ["en", E],
    ["zh", Z],
  ] as const)(
    "explains the missing report before a cloud device first starts (%s)",
    async (locale, messages) => {
      await renderDevice(dev({ report: null }), { locale });
      expect(await screen.findByText(messages.overview.notStarted)).toBeTruthy();
      expect(screen.queryByText(messages.overview.noReport)).toBeNull();
    },
  );

  it.each([
    ["a suspended cloud device", { instance: { status: "suspended", lastUsedAt: T } }],
    ["a cloud device with lost files", { filesLost: true }],
    ["a dial-in device", { provider: "device-local" }],
  ] as const)("%s without a report says its provider did not answer", async (_name, device) => {
    await renderDevice(dev({ ...device, report: null }));
    expect(await screen.findByText(E.overview.noReport)).toBeTruthy();
    expect(screen.queryByText(E.overview.notStarted)).toBeNull();
  });

  it("signs out the confirmed enrollment without deleting the device", async () => {
    const route = `POST ${BASE}/e1/machines/${MACHINE.id}/revoke`;
    await renderDevice(dev({ provider: "device-local" }), {
      routes: { [route]: () => new Response(null, { status: 204 }) },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: E.detail.signOutMachine }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(lastCall(route)).toBeUndefined();
    await user.type(dialog.getByRole("textbox"), MACHINE.name);
    await user.click(dialog.getByRole("button", { name: E.detail.signOutMachine }));
    expect(lastCall(route)).toBeDefined();
    expect(lastCall(`DELETE ${BASE}/e1`)).toBeUndefined();
  });

  it("the nameplate names the provider; a dial-in device shows its machine's version", async () => {
    await renderDevice(dev({ provider: "device-local" }), { locale: "zh" });
    await screen.findByRole("tab", { name: Z.detail.tabOverview });
    expect(plate().textContent).toContain("本机");
    expect(plate().textContent).toContain("v0.4.0");
    expect(plate().textContent).toContain(Z.state.online);
  });

  it("a cloud device's nameplate shows its last use and no version", async () => {
    await renderDevice(dev({ instance: { status: "suspended", lastUsedAt: T } }));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(plate().textContent).toContain("Docker devices");
    expect(plate().textContent).toContain("—");
    expect(plate().textContent).toContain("2026");
    // the nameplate carries no sandbox mark (device model simplification §6.8)
    expect(plate().textContent).not.toContain(E.sandbox.mark.sandbox);
  });

  it("a provider not on in the org: one callout naming it, files kept", async () => {
    await renderDevice(dev({ available: false, report: null }), { locale: "zh" });
    expect(
      await screen.findByText(
        "这台设备的设备类型（Docker 设备）在这个组织里没有启用，文件保留着。",
      ),
    ).toBeTruthy();
    expect(plate().textContent).toContain(Z.state.unavailable);
  });

  it.each(["zh", "en"] as const)("shows the automatic cleanup warning in %s", async (locale) => {
    await renderDevice(
      dev({ provider: "device-local", machine: { ...MACHINE, debtKeyUnavailable: true } }),
      { locale },
    );
    const copy = locale === "zh" ? Z : E;
    expect(await screen.findByText(copy.detail.debtKeyUnavailable)).toBeTruthy();
  });

  it.each([false, undefined])("omits the automatic cleanup warning for %s", async (flag) => {
    await renderDevice(
      dev({ provider: "device-local", machine: { ...MACHINE, debtKeyUnavailable: flag } }),
      { locale: "en" },
    );
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(screen.queryByText(E.detail.debtKeyUnavailable)).toBeNull();
  });

  it.each([
    ["en", E],
    ["zh", Z],
  ] as const)(
    "keeps reconnect visible and secondary guidance on demand (%s)",
    async (locale, messages) => {
      await renderDevice(
        dev({ provider: "device-local", online: false, machine: null, loggedOut: true }),
        { locale },
      );
      const note = await screen.findByText(messages.detail.loggedOutNote);
      expect(note.textContent).toContain("capybara-device login");
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      const rename = screen.getByRole("button", { name: messages.detail.rename });
      const help = screen.getByRole("button", {
        name: messages.detail.loggedOutHelp,
        expanded: false,
      });
      expect(screen.queryByText(messages.detail.loggedOutDetails)).toBeNull();
      const user = userEvent.setup();
      help.focus();
      await user.keyboard("{Enter}");
      expect(screen.getAllByText(messages.detail.loggedOutDetails)).toHaveLength(1);
      expect(screen.getByRole("button", { name: messages.detail.rename })).toBe(rename);
      const awake = screen.getByRole("region", { name: messages.keepAwake.title });
      expect(awake.querySelector('[data-part="form-section-head"]')?.textContent).toBe(
        messages.keepAwake.title,
      );
      expect(within(awake).getByRole("combobox", { name: messages.keepAwake.label })).toBeTruthy();
    },
  );

  // #1556 e4: a logged-out machine is not an offline one, and the device can still be deleted
  it("a device whose computer logged out says so, distinct from offline, and keeps delete", async () => {
    await renderDevice(
      dev({ provider: "device-local", online: false, machine: null, loggedOut: true }),
      { locale: "zh" },
    );
    expect(await screen.findByText(Z.detail.loggedOutNote)).toBeTruthy();
    expect(plate().textContent).toContain(Z.state.loggedOut);
    expect(plate().textContent).not.toContain(Z.state.offline);
    expect(Z.state.loggedOut).toBe("已登出");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: Z.detail.delete }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("概览 is sections in columns: about, network, files, then the danger zone", async () => {
    await renderDevice(dev({ report: REPORT }));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    const ids = [...document.querySelectorAll('[data-part="form-section"]')].map((s) => s.id);
    expect(ids).toEqual(["about", "network", "files"]);
    const template = document.querySelector('[data-template="DetailPage"]') as HTMLElement;
    // three sections: the template stands them in two columns (spec §5.3 "Columns by count")
    expect(formSectionLayout(template)).toBe("columns");
    // the danger zone is the sections' sibling, so it lines up with their field column
    const zone = document.querySelector('[data-part="danger-zone"]') as HTMLElement;
    expect(zone.parentElement).toBe(document.getElementById("files")?.parentElement);
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("shows effective permissions and the service provider name", async () => {
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
      routes: {
        [`GET ${BASE}/e1/host-decisions`]: () =>
          json(200, {
            pending: [
              {
                intentId: "i",
                service: "local-agents.agents",
                digest: "sha256:test",
                expiresAt: 4102444800000,
              },
            ],
          }),
        "GET /api/v1/orgs/o1/extensions": () =>
          json(200, {
            extensions: [
              { plugin: "local-agents", displayName: { en: "Local agents", zh: "本地智能体" } },
            ],
          }),
      },
    });
    await screen.findByText("Local agents");
    expect(factRow(E.declarations.hostServices)?.closest("dl")?.dataset.wrap).toBe("true");
    expect(factRow(E.declarations.hostServices)?.textContent).toContain(E.declarations.no);
    expect(screen.getByText(en.owner.serviceDetails)).toBeTruthy();
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("explains how to resolve a dormant grant before enabling outside access", async () => {
    await renderDevice(dev({ provider: "device-local" }), {
      routes: {
        [`POST ${BASE}/e1/machine-consents`]: () =>
          json(409, { error: { code: "outside_grant_conflict", message: "Conflict" } }),
      },
    });
    const user = userEvent.setup();
    const [enableButton] = await screen.findAllByRole("button", { name: en.owner.enable });
    if (!enableButton) throw new Error("expected enable button");
    await user.click(enableButton);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: en.owner.enable }));
    expect(await screen.findByText(en.errors.outside_grant_conflict)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: en.owner.enable }).length).toBeGreaterThan(0);
  });

  it("an owner device starts with local permissions and grants", async () => {
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    await vi.waitFor(() =>
      expect([...document.querySelectorAll('[data-part="form-section"]')].map((s) => s.id)).toEqual(
        ["consents", "delegations", "about", "approvals", "keep-awake", "files"],
      ),
    );
    const template = document.querySelector('[data-template="DetailPage"]') as HTMLElement;
    expect(formSectionLayout(template)).toBe("columns");
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("adds an intranet host to a conversation's auto grant inline, without a dialog", async () => {
    const grant = {
      id: "g1",
      revision: 3,
      conversationId: "c1",
      taskId: null,
      profile: "approve-for-me",
      profileRevision: 5,
      targetTitle: "Report",
      stopPending: false,
      revokedAt: null,
      scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
    };
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
      routes: {
        [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
        [`POST ${BASE}/e1/delegations`]: () => json(201, {}),
        "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
          json(200, permissionsView({ rootConversationId: "c1" })),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText(en.owner.extra));
    // Inline mode does not duplicate withdrawHint or the grant summary shown by OwnerSections
    expect(screen.getAllByText(en.owner.withdrawHint)).toHaveLength(1);
    expect(screen.getAllByText(en.owner.baseline)).toHaveLength(1);
    await user.click(screen.getByText(en.owner.details));
    await user.type(screen.getByLabelText(en.owner.host), "printer.lan:9100");
    const submit = screen.getByRole("button", { name: en.owner.grant });
    await vi.waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
    await user.click(submit);
    expect(screen.queryByRole("dialog")).toBeNull();
    await vi.waitFor(() =>
      expect(bodyOf(lastCall(`POST ${BASE}/e1/delegations`))).toMatchObject({
        conversationId: "c1",
        profile: "approve-for-me",
        expectedProfileRevision: 5,
        expectedRevision: 3,
        machineId: "m1",
        kinds: ["private-host"],
        hosts: ["printer.lan:9100"],
      }),
    );
  });

  it("shows the conflict message and does not retry when an inline grant edit hits 409", async () => {
    const grant = {
      id: "g1",
      revision: 3,
      conversationId: "c1",
      taskId: null,
      profile: "approve-for-me",
      profileRevision: 5,
      targetTitle: "Report",
      stopPending: false,
      revokedAt: null,
      scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
    };
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
      routes: {
        [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
        [`POST ${BASE}/e1/delegations`]: () =>
          json(409, { error: { code: "conflict", message: "Changed" } }),
        "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
          json(200, permissionsView({ rootConversationId: "c1" })),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText(en.owner.extra));
    await user.click(screen.getByText(en.owner.details));
    await user.type(screen.getByLabelText(en.owner.host), "printer.lan:9100");
    const submit = screen.getByRole("button", { name: en.owner.grant });
    await vi.waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
    await user.click(submit);
    expect(await screen.findByText(en.owner.stale)).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/delegations"))).toHaveLength(
      1,
    );
  });

  it.each(["outside edit", "outside conflict"] as const)(
    "handles outside-sandbox consent in the inline editor (%s)",
    async (scenario) => {
      const grant = {
        id: "g1",
        revision: 3,
        conversationId: "c1",
        taskId: null,
        profile: "approve-for-me",
        profileRevision: 5,
        targetTitle: "Report",
        stopPending: false,
        revokedAt: null,
        scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
      };
      await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
        routes: {
          [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
          [`POST ${BASE}/e1/delegations`]: () =>
            scenario === "outside conflict"
              ? json(409, { error: { code: "outside_grant_conflict", message: "Conflict" } })
              : json(201, {}),
          "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
            json(200, permissionsView({ rootConversationId: "c1" })),
        },
      });
      const user = userEvent.setup();
      await user.click(await screen.findByText(en.owner.extra));
      await user.click(screen.getByText(en.owner.details));
      await user.click(screen.getByRole("checkbox", { name: en.owner.outsideSandbox }));
      expect(screen.getByText(en.owner.enableOutsideDevice)).toBeTruthy();
      const submit = screen.getByRole("button", { name: en.owner.grant });
      await vi.waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
      const beforeMachineReads = calls.filter((c) => c.url.endsWith("/machine-consents")).length;
      await user.click(submit);
      const writes = calls.filter((c) => c.method === "POST" && c.url.endsWith("/delegations"));
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      expect(bodyOf(writes[0])).toMatchObject({
        conversationId: "c1",
        profile: "approve-for-me",
        kinds: ["outside-sandbox"],
        outsideConsent: { enabled: false, revision: 0, enable: true },
      });
      if (scenario === "outside conflict") {
        expect(await screen.findByText(en.errors.outside_grant_conflict)).toBeTruthy();
        expect(screen.queryByText(en.owner.stale)).toBeNull();
      } else {
        await vi.waitFor(() =>
          expect(calls.filter((c) => c.url.endsWith("/machine-consents")).length).toBeGreaterThan(
            beforeMachineReads,
          ),
        );
      }
      expect(
        calls.filter((c) => c.method === "POST" && c.url.endsWith("/delegations")),
      ).toHaveLength(1);
    },
  );

  it.each(["private-host", "host-service"] as const)(
    "drops out-of-ceiling %s extras from inline edits with a short note",
    async (kind) => {
      const grant = {
        id: "g1",
        revision: 3,
        conversationId: "c1",
        taskId: null,
        profile: "approve-for-me",
        profileRevision: 5,
        targetTitle: "Report",
        stopPending: false,
        revokedAt: null,
        scope:
          kind === "private-host"
            ? {
                kinds: ["private-host"],
                directories: [],
                hosts: ["printer.lan:9100"],
                services: [],
                serviceScopes: {},
              }
            : {
                kinds: ["host-service"],
                directories: [],
                hosts: [],
                services: ["local-agents.agents"],
                serviceScopes: {
                  "local-agents.agents": {
                    initiators: ["agent"],
                    agents: ["claude"],
                    modes: ["manual"],
                    roots: ["~/.capybara/workspace/e1"],
                  },
                },
              },
      };
      const baseDevice = dev({ provider: "device-local", online: true, report: REPORT });
      const device =
        kind === "private-host"
          ? {
              ...baseDevice,
              provider: {
                ...baseDevice.provider,
                declarations: { ...baseDevice.provider.declarations, privateHosts: false },
              },
            }
          : baseDevice;
      await renderDevice(device, {
        routes: {
          [`GET ${BASE}/e1/machine-consents`]: () =>
            json(200, {
              ...machine,
              ceiling: { ...machine.ceiling, hostServices: kind !== "host-service" },
            }),
          [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
          [`POST ${BASE}/e1/delegations`]: () => json(201, {}),
          "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
          "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
            json(200, permissionsView({ rootConversationId: "c1" })),
        },
      });
      const user = userEvent.setup();
      await user.click(await screen.findByText(en.owner.extra));
      const droppedLabel = kind === "private-host" ? "printer.lan:9100" : "local-agents.agents";
      expect(
        await screen.findByText(en.owner.droppedCeiling.replace("{items}", droppedLabel)),
      ).toBeTruthy();
      expect(
        screen.queryByRole("checkbox", {
          name: en.owner.include.replace("{value}", droppedLabel),
        }),
      ).toBeNull();
      const submit = screen.getByRole("button", { name: en.owner.grant });
      await vi.waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
      await user.click(submit);
      await vi.waitFor(() =>
        expect(bodyOf(lastCall(`POST ${BASE}/e1/delegations`))).toMatchObject({
          conversationId: "c1",
          kinds: [],
          hosts: [],
          services: [],
          serviceScopes: {},
        }),
      );
    },
  );

  it("keeps kept hosts when device is unavailable (unknown declarations) and lets the server decide", async () => {
    const grant = {
      id: "g1",
      revision: 3,
      conversationId: "c1",
      taskId: null,
      profile: "approve-for-me",
      profileRevision: 5,
      targetTitle: "Report",
      stopPending: false,
      revokedAt: null,
      scope: {
        kinds: ["private-host"],
        directories: [],
        hosts: ["printer.lan:9100"],
        services: [],
        serviceScopes: {},
      },
    };
    await renderDevice(
      dev({ provider: "device-local", available: false, online: true, report: REPORT }),
      {
        routes: {
          [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
          [`POST ${BASE}/e1/delegations`]: () => json(201, {}),
          "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
            json(200, permissionsView({ rootConversationId: "c1" })),
        },
      },
    );
    const user = userEvent.setup();
    await user.click(await screen.findByText(en.owner.extra));
    expect(
      screen.queryByText(en.owner.droppedCeiling.replace("{items}", "printer.lan:9100")),
    ).toBeNull();
    expect(
      screen.getByRole("checkbox", {
        name: en.owner.include.replace("{value}", "printer.lan:9100"),
      }),
    ).toBeTruthy();
    const submit = screen.getByRole("button", { name: en.owner.grant });
    await vi.waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
    await user.click(submit);
    await vi.waitFor(() =>
      expect(bodyOf(lastCall(`POST ${BASE}/e1/delegations`))).toMatchObject({
        conversationId: "c1",
        kinds: ["private-host"],
        hosts: ["printer.lan:9100"],
      }),
    );
  });

  it("shows droppedCeiling note in the inline editor when kept outside-sandbox exceeds the ceiling", async () => {
    const grant = {
      id: "g1",
      revision: 3,
      conversationId: "c1",
      taskId: null,
      profile: "approve-for-me",
      profileRevision: 5,
      targetTitle: "Report",
      stopPending: false,
      revokedAt: null,
      scope: {
        kinds: ["outside-sandbox"],
        directories: [],
        hosts: [],
        services: [],
        serviceScopes: {},
      },
    };
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
      routes: {
        [`GET ${BASE}/e1/machine-consents`]: () =>
          json(200, {
            ...machine,
            ceiling: { ...machine.ceiling, outsideSandbox: false },
          }),
        [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
        "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
          json(200, permissionsView({ rootConversationId: "c1" })),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText(en.owner.extra));
    expect(
      await screen.findByText(en.owner.droppedCeiling.replace("{items}", en.owner.outsideSandbox)),
    ).toBeTruthy();
  });

  it("shows a reason when the inline Grant button is disabled because scopeRevision is null", async () => {
    const grant = {
      id: "g1",
      revision: 3,
      conversationId: "c1",
      taskId: null,
      profile: "full-access",
      profileRevision: 5,
      targetTitle: "Report",
      stopPending: false,
      revokedAt: null,
      scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
    };
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
      routes: {
        [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
        "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
          json(
            200,
            permissionsView({
              rootConversationId: "c1",
              profile: "full-access",
              scopeRevision: null,
            }),
          ),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText(en.owner.extra));
    expect(await screen.findByText(en.owner.scopeUnavailable)).toBeTruthy();
    expect(screen.getByRole("button", { name: en.owner.grant }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("shows the pending-stop reason rather than check failed in the inline editor while retiring", async () => {
    const grant = {
      id: "g1",
      revision: 3,
      conversationId: "c1",
      taskId: null,
      profile: "full-access",
      profileRevision: 5,
      targetTitle: "Report",
      stopPending: false,
      revokedAt: null,
      scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
    };
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
      routes: {
        [`GET ${BASE}/e1/machine-consents`]: () =>
          json(200, {
            machineId: null,
            ceiling: null,
            pending: false,
            consents: [],
            retirement: { machineId: "old", fence: "f1" },
          }),
        [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
        "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
          json(
            200,
            permissionsView({
              rootConversationId: "c1",
              profile: "full-access",
              scopeRevision: null,
            }),
          ),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText(en.owner.extra));
    const delegationsSection = document.getElementById("delegations") as HTMLElement;
    expect(
      within(delegationsSection).getByText(en.owner.pendingStop.replace("{product}", "Capybara")),
    ).toBeTruthy();
    expect(within(delegationsSection).queryByText(en.owner.unknown)).toBeNull();
    expect(within(delegationsSection).queryByText(en.owner.scopeUnavailable)).toBeNull();
    expect(
      within(delegationsSection)
        .getByRole("button", { name: en.owner.grant })
        .hasAttribute("disabled"),
    ).toBe(true);
  });

  it("does not re-consent full access when editing extras after the scope widened", async () => {
    const grant = {
      id: "g1",
      revision: 3,
      conversationId: "c1",
      taskId: null,
      profile: "full-access",
      profileRevision: 5,
      targetTitle: "Report",
      stopPending: false,
      revokedAt: null,
      scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
    };
    await renderDevice(dev({ provider: "device-local", online: true, report: REPORT }), {
      routes: {
        [`GET ${BASE}/e1/delegations`]: () => json(200, { delegations: [grant] }),
        [`POST ${BASE}/e1/delegations`]: () => json(201, {}),
        "GET /api/v1/orgs/o1/conversations/c1/permissions": () =>
          json(200, permissionsView({ rootConversationId: "c1", scopeRevision: "scope-2" })),
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByText(en.owner.extra));
    await user.click(screen.getByText(en.owner.details));
    await user.type(screen.getByLabelText(en.owner.host), "printer.lan:9100");
    const submit = screen.getByRole("button", { name: en.owner.grant });
    await vi.waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
    await user.click(submit);
    await vi.waitFor(() => {
      const body = bodyOf(lastCall(`POST ${BASE}/e1/delegations`));
      expect(body).toMatchObject({ profile: "approve-for-me" });
      expect(body).not.toHaveProperty("consentScopeRevision");
    });
  });

  it("项目 is one section, so it stands stacked across the width", async () => {
    await renderDevice(dev());
    await openTab(E.detail.tabProjects);
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-part="form-section"]')).toHaveLength(1),
    );
    const template = document.querySelector('[data-template="DetailPage"]') as HTMLElement;
    expect(formSectionLayout(template)).toBe("stacked");
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("概览 ends with the danger zone: one delete hint for every provider", async () => {
    await renderDevice(dev({ provider: "device-local", name: "Laptop" }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: E.detail.delete }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(E.detail.deleteHint.replace("{name}", "Laptop"));
  });

  it("the recent changes list network changes from → to, with who and where", async () => {
    const row = (from: unknown, to: unknown, via = "web") => ({
      at: T,
      kind: "network",
      network: { from, to },
      by: { id: "a1", name: "Ada", avatarUrl: "/api/v1/accounts/a1/avatar?v=abc" },
      via,
    });
    await renderDevice(
      dev({
        sandbox: sandbox({
          recent: [
            row({ mode: null, hosts: [] }, { mode: "allowlist", hosts: ["a.test", "b.test"] }),
            row({ mode: "open", hosts: [] }, { mode: "none", hosts: [] }, "agent"),
          ],
        }),
      }),
    );
    const list = await screen.findByRole("list", { name: E.recent.title });
    const N = E.network;
    expect(
      within(list).getByText(`${N.title}: ${N.follow} → ${N.allowlist} (a.test, b.test)`),
    ).toBeTruthy();
    expect(within(list).getByText(`${N.title}: ${N.open} → ${N.none}`)).toBeTruthy();
    const first = within(list).getAllByRole("listitem")[0] as HTMLElement;
    expect(personAvatarSrc(first)).toBe("/api/v1/accounts/a1/avatar?v=abc");
    expect(list.textContent).toContain(E.recent.via.web);
    expect(list.textContent).toContain(E.recent.via.agent);
  });
});

describe("Public access evidence", () => {
  it.each([
    [["*.example.org", "files.example.org"], ["*.example.org"]],
    [["*.example.org"], ["*.example.org", "files.example.org"]],
  ] as const)(
    "renders equivalent but distinct target and installed lists without a pending notice %#",
    async (hosts, installed) => {
      await renderDevice(
        dev({
          sandbox: sandbox({
            network: "allowlist",
            hosts,
            appliedNetwork: { mode: "allowlist", hosts: installed },
          }),
        }),
      );
      await openTab(E.detail.tabOverview);
      const section = document.getElementById("network") as HTMLElement;
      expect(within(section).queryByRole("radio")).toBeNull();
      expect(within(section).queryByRole("button")).toBeNull();
      expect(factRow(E.network.target)?.closest("dl")?.dataset.wrap).toBe("true");
      expect(factRow(E.network.target)?.querySelector("dd")?.textContent).toBe(hosts.join(", "));
      expect(factRow(E.network.applied)?.querySelector("dd")?.textContent).toBe(
        installed.join(", "),
      );
      expect(screen.queryByText(E.network.pendingNextUse)).toBeNull();
      expect(lastCall(`PATCH ${BASE}/e1`)).toBeUndefined();
    },
  );
  it.each(["en", "zh"] as const)(
    "keeps a pending widening separate from installed access (%s)",
    async (locale) => {
      const labels = (locale === "en" ? E : Z).network;
      await renderDevice(
        dev({
          sandbox: sandbox({
            appliedNetwork: { mode: "allowlist", hosts: ["files.example.org"] },
            pendingNextUse: true,
            pendingFilesReset: true,
          }),
        }),
        { locale },
      );
      await openTab((locale === "en" ? E : Z).detail.tabOverview);
      expect(factRow(labels.target)?.textContent).toContain(labels.open);
      expect(factRow(labels.applied)?.querySelector("dd")?.textContent).toBe("files.example.org");
      expect(screen.getByText(labels.pendingNextUse)).toBeTruthy();
      expect(screen.getByText(labels.pendingFilesReset)).toBeTruthy();
    },
  );
  it("distinguishes a closed target from missing installation evidence", async () => {
    await renderDevice(dev({ sandbox: sandbox({ network: "allowlist", hosts: [] }) }));
    await openTab(E.detail.tabOverview);
    expect(factRow(E.network.target)?.textContent).toContain(E.network.blocked);
    expect(factRow(E.network.applied)?.textContent).toContain(E.network.unknown);
  });
  it.each([null, { id: "missing", displayName: null, declarations: null }])(
    "keeps a report visible without inferring ownership when a provider is absent %#",
    async (provider) => {
      await renderDevice({ ...dev(), provider, available: false, sandbox: null, limits: null });
      await openTab(E.detail.tabOverview);
      expect(screen.getByText(REPORT.description.en)).toBeTruthy();
      expect(screen.getByText(E.state.unavailable)).toBeTruthy();
      expect(document.getElementById("network")).toBeNull();
      expect(document.getElementById("approvals")).toBeNull();
      expect(lastCall(`PATCH ${BASE}/e1`)).toBeUndefined();
    },
  );
});

describe("重建文件", () => {
  it("重建文件 only when the report allows it", async () => {
    await renderDevice(dev({ filesLost: true, report: { ...REPORT, reset: false } }));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(screen.queryByRole("button", { name: E.detail.resetFiles })).toBeNull();
    expect(screen.getByText(E.detail.filesLostNoReset)).toBeTruthy();
  });

  it("offers a file reset while a sandbox change is waiting for it", async () => {
    await renderDevice(dev({ sandbox: { ...dev().sandbox, pendingFilesReset: true } }));
    expect(await screen.findByRole("button", { name: E.detail.resetFiles })).toBeTruthy();
  });

  it("never without a report, nor while the provider is off", async () => {
    await renderDevice(dev({ filesLost: true, report: null }));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(screen.getByText(E.detail.filesLostNoReset)).toBeTruthy();
    expect(screen.queryByRole("button", { name: E.detail.resetFiles })).toBeNull();
    cleanup();
    await renderDevice(dev({ filesLost: true, available: false }));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(screen.queryByRole("button", { name: E.detail.resetFiles })).toBeNull();
  });
});

describe("项目", () => {
  it("项目 shows no hidden count and a provider refusal in the UI language", async () => {
    await renderDevice(dev(), {
      locale: "zh",
      routes: {
        [`GET ${PROJECTS}/candidates`]: () =>
          json(200, { candidates: [], base: "/workspace", supported: true }),
        [`POST ${PROJECTS}`]: () =>
          json(422, {
            error: {
              code: "device.project_refused",
              message: "Outside the container",
              details: [{ reason: { en: "Outside the container", zh: "不在容器里" } }],
            },
          }),
      },
    });
    const user = await openTab(Z.detail.tabProjects);
    const section = (await screen.findByRole("region", { name: Z.projects.title })) as HTMLElement;
    expect(within(section).getByText("api")).toBeTruthy();
    expect(section.textContent).not.toMatch(/隐藏/);
    await user.click(within(section).getByRole("button", { name: Z.projects.add }));
    const dialog = await screen.findByRole("dialog", { name: Z.projects.addTitle });
    // the base the kernel returned is the prefix
    expect(within(dialog).getByText("/workspace/")).toBeTruthy();
    const path = within(dialog).getByRole("textbox", { name: Z.projects.pathLabel });
    await user.type(path, "etc");
    await user.click(within(dialog).getByRole("button", { name: Z.projects.addSubmit }));
    expect(await within(dialog).findByText("不在容器里")).toBeTruthy();
    expect(path.getAttribute("aria-invalid")).toBe("true");
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("a device without project support says so without naming a kind of device", async () => {
    await renderDevice(dev({ provider: "device-local" }), {
      routes: { [`GET ${PROJECTS}`]: () => json(200, projectList({ supported: false })) },
    });
    await openTab(E.detail.tabProjects);
    const section = (await screen.findByRole("region", { name: E.projects.title })) as HTMLElement;
    expect(within(section).getByText(E.projects.unsupported)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: E.projects.add })).toBeNull();
  });
});

describe("polling after a file reset", () => {
  const at = 1_000_000;
  const state = (over: Record<string, unknown> = {}) => ({
    filesLost: false,
    sandbox: { pendingFilesReset: false },
    ...over,
  });

  it("polls while a reset is pending and stops once nothing waits for it", () => {
    expect(resetPollInterval(state({ filesLost: true }), at, at + 1)).toBe(RESET_POLL_MS);
    expect(resetPollInterval(state({ sandbox: { pendingFilesReset: true } }), at, at + 1)).toBe(
      RESET_POLL_MS,
    );
    expect(resetPollInterval(state(), at, at + 1)).toBe(false);
    expect(resetPollInterval(state({ filesLost: true }), null, at)).toBe(false);
    expect(resetPollInterval(undefined, at, at)).toBe(false);
  });

  it("never polls forever: a marker that stays set stops polling at the deadline", () => {
    const marked = state({ sandbox: { pendingFilesReset: true } });
    expect(resetPollInterval(marked, at, at + RESET_POLL_DEADLINE_MS - 1)).toBe(RESET_POLL_MS);
    expect(resetPollInterval(marked, at, at + RESET_POLL_DEADLINE_MS)).toBe(false);
  });
});

describe("the query cache", () => {
  it("first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderDevice(dev());
    expect(await screen.findByText(E.state.notStarted)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("empty cache shows the template loading with two tabs, then the nameplate", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache("/devices/e1", {
      [`GET ${PROJECTS}`]: () => json(200, projectList()),
      [`GET ${BASE}/e1`]: async () => {
        await held;
        return json(200, { device: dev() });
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-template="DetailPage"]')).not.toBeNull(),
    );
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(tabs()).toHaveLength(2);
    await act(async () => release());
    expect(await screen.findByRole("heading", { level: 1, name: "Build box" })).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });
});
