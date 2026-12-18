// The device confirmation page `/devices/link` (environments spec §6.2, §13.3):
// `capybara-device login` opens `/devices/link?code=XXXX-XXXX`; the signed-in person compares the
// code with the terminal, picks the org, the dial-in provider and a new or existing device of it, reads the disclosure
// and confirms or denies.

import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { envView } from "./support/conversation";
import { resetNavigation, router } from "./support/navigation";
import { ownerRoutes } from "./support/owner";
import {
  renderAuthRouteWithCache,
  renderRouteEmptyCache,
  renderRouteWithCache,
} from "./support/query";
import { ME } from "./support/render";
import { expectNoFirstPaintFetch, type Routes } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const navigateBrowser = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/browser", () => ({ navigateBrowser }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const CODE = "BCDF-GHJK";
const PAGE = `/devices/link?code=${CODE}`;
const PENDING = `/api/v1/device/pending/${CODE}`;
const D = en.deviceLink;
const msgs = { zh, en } as const;

const MACHINE = { name: "grant-mbp", os: "darwin", arch: "arm64", programVersion: "0.1.0" };
const PROVIDERS_URL = (org: string) =>
  `/api/v1/device/providers?orgId=${org}&userCode=${encodeURIComponent(CODE)}`;
/** One dial-in provider on in the org, with one of the person's devices of it. */
const SSH = {
  plugin: "device-ssh",
  displayName: { en: "SSH devices", zh: "SSH 设备" },
  devices: [{ id: "d1", name: "Old laptop" }],
};
const LOCAL = {
  plugin: "@local",
  displayName: { en: "Local device", zh: "本地设备" },
  devices: [{ id: "d7", name: "Desk" }],
};
const providers =
  (...items: unknown[]) =>
  () =>
    json(200, { providers: items });
const ROUTES: Routes = {
  "GET /api/v1/me": () => json(200, ME),
  [`GET ${PENDING}`]: () => json(200, { machine: MACHINE, expiresAt: "2026-11-08T08:10:00.000Z" }),
  [`GET ${PROVIDERS_URL("o1")}`]: providers(SSH),
};
const unauthenticated = () => json(401, { error: { code: "auth.required", message: "x" } });
/** The label of the option a select shows now. */
const chosen = (select: HTMLElement) =>
  select.querySelector('[data-current="true"]')?.textContent ?? null;
const settle = () => act(async () => new Promise((r) => setTimeout(r, 20)));

beforeEach(() => {
  resetNavigation("/devices/link");
  navigateBrowser.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/devices/link", () => {
  it.each(["zh", "en"] as const)(
    "device page shows the code and the disclosure and confirms into a new device (%s)",
    async (locale) => {
      const m = msgs[locale].deviceLink;
      const calls = stubApi({
        ...ROUTES,
        "POST /api/v1/device/confirm": () => json(200, { deviceId: "d9", machineId: "issued-A" }),
      });
      const { container } = await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale });
      expect(container.querySelector('[data-template="AuthPage"]')).not.toBeNull();
      expect(await screen.findByText(CODE)).toBeTruthy();
      expect(screen.getByText("grant-mbp")).toBeTruthy();
      expect(screen.getByText("macOS · arm64")).toBeTruthy();
      expect(screen.getByText("v0.1.0")).toBeTruthy();
      expect(within(screen.getByRole("note")).getByText(m.disclosure)).toBeTruthy();
      // the new device's name defaults to the machine's
      expect(screen.getByRole("textbox", { name: m.name })).toHaveProperty("value", "grant-mbp");
      // one provider: nothing to choose
      expect(screen.queryByRole("combobox", { name: m.provider })).toBeNull();
      // nothing is sent before the person confirms
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
      const confirm = screen.getByRole("button", { name: m.confirm });
      expect(confirm.getAttribute("data-variant")).toBe("primary");
      await userEvent.setup().click(confirm);
      expect(await screen.findByText(m.doneTitle)).toBeTruthy();
      expect(screen.getByText(m.doneHint)).toBeTruthy();
      // a normal success shows no IDs or recovery text until the person opens the disclosure
      expect(screen.queryByText("issued-A")).toBeNull();
      expect(screen.queryByText(m.lostDelivery)).toBeNull();
      const recovery = screen.getByRole("button", { name: m.recoverySummary });
      expect(recovery.getAttribute("aria-expanded")).toBe("false");
      await userEvent.setup().click(recovery);
      expect(screen.getByText(m.lostDelivery)).toBeTruthy();
      expect(screen.getByText("issued-A")).toBeTruthy();
      expect(container.querySelector('[data-part="auth-card"]')?.getAttribute("data-result")).toBe(
        "success",
      );
      expect(container.querySelector('[data-part="auth-actions"]')).not.toBeNull();
      const post = calls.find((c) => c.method === "POST");
      expect(post?.url).toBe("/api/v1/device/confirm");
      expect(post?.headers.get("x-capybara-csrf")).toBe("1");
      expect(bodyOf(post)).toEqual({
        userCode: CODE,
        orgId: "o1",
        provider: "device-ssh",
        name: "grant-mbp",
      });
    },
  );

  it("confirming grants no outside-sandbox access: the body carries no ceiling, the page says so", async () => {
    const calls = stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": () => json(200, { deviceId: "d9", machineId: "issued-A" }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("Confirming does not let commands run outside the sandbox");
    expect(note.textContent).toContain("the machine shows no approval prompts");
    // no control on this page widens the machine
    for (const role of ["checkbox", "radio", "switch", "button"] as const) {
      expect(screen.queryByRole(role, { name: /Auto/ })).toBeNull();
    }
    await userEvent.setup().click(screen.getByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.doneTitle)).toBeTruthy();
    for (const c of calls.filter((x) => x.method === "POST")) {
      expect(String(c.body)).not.toMatch(/fullAccess|ownerCeiling|confirmWidening|mode/);
    }
  });

  it("org= preselects that org with 新建设备 named after the machine; one click confirms", async () => {
    const me = {
      ...ME,
      memberships: [
        ...ME.memberships,
        { orgId: "o2", slug: "beta", name: "Beta", role: "member" as const },
      ],
    };
    const calls = stubApi({
      ...ROUTES,
      "GET /api/v1/me": () => json(200, me),
      [`GET ${PROVIDERS_URL("o2")}`]: providers(SSH),
      "POST /api/v1/device/confirm": () => json(200, { deviceId: "d9", machineId: "issued-A" }),
    });
    await renderAuthRouteWithCache(`${PAGE}&org=o2`, lastStubRoutes());
    await screen.findByRole("combobox", { name: D.org });
    await vi.waitFor(() => expect(calls.some((c) => c.url === PROVIDERS_URL("o2"))).toBe(true));
    expect(chosen(screen.getByRole("combobox", { name: D.device }))).toBe(D.newDevice);
    expect(screen.getByRole("textbox", { name: D.name })).toHaveProperty("value", "grant-mbp");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    await userEvent.setup().click(screen.getByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.doneTitle)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      userCode: CODE,
      orgId: "o2",
      provider: "device-ssh",
      name: "grant-mbp",
    });
  });

  it("an org= the person is not in is ignored", async () => {
    const calls = stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": () => json(200, { deviceId: "d9", machineId: "issued-A" }),
    });
    await renderAuthRouteWithCache(`${PAGE}&org=zz`, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.doneTitle)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({ orgId: "o1" });
  });

  it("confirms into an existing device of the provider", async () => {
    const calls = stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": () => json(200, { deviceId: "d1", machineId: "issued-ssh" }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const user = userEvent.setup();
    const target = await screen.findByRole("combobox", { name: D.device });
    await user.click(target);
    await user.click(await screen.findByRole("option", { name: "Old laptop" }));
    // an existing device keeps its own name: no name field
    expect(screen.queryByRole("textbox", { name: D.name })).toBeNull();
    await user.click(screen.getByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.doneTitle)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      userCode: CODE,
      orgId: "o1",
      provider: "device-ssh",
      deviceId: "d1",
    });
    // the device is in the current org: the done state opens its page, a full navigation (the
    // workspace layout's import map runs only in a server-rendered document)
    await user.click(screen.getByRole("button", { name: D.openDevice }));
    expect(navigateBrowser).toHaveBeenCalledWith("/devices/d1");
    expect(router.replace).not.toHaveBeenCalledWith("/devices/d1");
  });

  it("confirming invalidates the org's devices and providers", async () => {
    const calls = stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": () => json(200, { deviceId: "d9", machineId: "issued-A" }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.doneTitle)).toBeTruthy();
    // the list was read again after the POST (invalidated while the form observed it)
    await vi.waitFor(() => {
      const names = calls.map((c) => `${c.method} ${c.url}`);
      expect(names.slice(names.indexOf("POST /api/v1/device/confirm"))).toContain(
        `GET ${PROVIDERS_URL("o1")}`,
      );
    });
  });

  it("confirm page offers a provider select when two dial-in providers are on", async () => {
    const calls = stubApi({
      ...ROUTES,
      [`GET ${PROVIDERS_URL("o1")}`]: providers(SSH, LOCAL),
      "POST /api/v1/device/confirm": () => json(200, { deviceId: "d7", machineId: "issued-other" }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const user = userEvent.setup();
    const provider = await screen.findByRole("combobox", { name: D.provider });
    // the first provider's devices
    expect(chosen(provider)).toBe("SSH devices");
    await user.click(screen.getByRole("combobox", { name: D.device }));
    expect(await screen.findByRole("option", { name: "Old laptop" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Desk" })).toBeNull();
    await user.keyboard("{Escape}");
    // another provider: its devices only, and the device choice starts again at a new device
    await user.click(provider);
    await user.click(await screen.findByRole("option", { name: "Local device" }));
    expect(chosen(screen.getByRole("combobox", { name: D.device }))).toBe(D.newDevice);
    await user.click(screen.getByRole("combobox", { name: D.device }));
    expect(await screen.findByRole("option", { name: "Desk" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Old laptop" })).toBeNull();
    await user.click(screen.getByRole("option", { name: "Desk" }));
    await user.click(screen.getByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.doneTitle)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      userCode: CODE,
      orgId: "o1",
      provider: "@local",
      deviceId: "d7",
    });
  });

  it("confirm page hides the provider select with one provider and sends it", async () => {
    const calls = stubApi({
      ...ROUTES,
      [`GET ${PROVIDERS_URL("o1")}`]: providers(LOCAL),
      "POST /api/v1/device/confirm": () => json(200, { deviceId: "d9", machineId: "issued-A" }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.doneTitle)).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: D.provider })).toBeNull();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({ provider: "@local" });
  });

  it("keeps tab selections separate and requires a new review when the displayed machine changes", async () => {
    const local = (id: string) => ({
      ...LOCAL,
      devices: [{ id: "d7", name: "Desk", machineId: id, selection: `ref-${id}` }],
    });
    const calls = stubApi({
      ...ROUTES,
      [`GET ${PROVIDERS_URL("o1")}`]: providers(local("original-A")),
      "POST /api/v1/device/confirm": () =>
        json(200, { pending: true, deviceId: "d7", predecessorId: "successor-B" }),
    });
    const tabA = await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const tabB = await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const user = userEvent.setup();
    async function choose(container: HTMLElement) {
      await user.click(within(container).getByRole("combobox", { name: D.device }));
      await user.click(await screen.findByRole("option", { name: "Desk" }));
    }
    await choose(tabA.container);
    await choose(tabB.container);
    const first = within(tabA.container);
    const second = within(tabB.container);
    expect(first.getByText("original-A")).toBeTruthy();
    expect(first.getByText("d7")).toBeTruthy();
    const update = (devices: ReturnType<typeof local>["devices"]) =>
      act(async () => {
        tabB.client.setQueryData(keys.deployment().deviceProviders("o1", CODE), {
          providers: [{ ...LOCAL, devices }],
        });
      });
    await update(local("successor-B").devices);
    expect(await second.findByText(D.reviewAgain)).toBeTruthy();
    expect(second.getByRole("button", { name: D.confirm })).toHaveProperty("disabled", true);
    expect(second.queryByRole("textbox", { name: D.name })).toBeNull();
    expect(first.getByText("original-A")).toBeTruthy();
    expect(first.getByRole("button", { name: D.confirm })).toHaveProperty("disabled", false);
    await choose(tabB.container);
    expect(second.getByText("successor-B")).toBeTruthy();
    await update([]);
    expect(await second.findByText(D.reviewAgain)).toBeTruthy();
    expect(second.getByRole("button", { name: D.confirm })).toHaveProperty("disabled", true);
    await update(local("successor-B").devices);
    await vi.waitFor(() =>
      expect(second.getByRole("button", { name: D.confirm })).toHaveProperty("disabled", true),
    );
    await choose(tabB.container);
    await user.click(second.getByRole("button", { name: D.confirm }));
    expect(await second.findByText(D.approvedTitle)).toBeTruthy();
    expect(second.getByText(D.approvedHint)).toBeTruthy();
    expect(second.queryByText(D.doneTitle)).toBeNull();
    expect(second.getByText(en.deviceIdentity.predecessorMachineId)).toBeTruthy();
    expect(second.queryByText(en.deviceIdentity.machineId)).toBeNull();
    expect(second.getByText("successor-B")).toBeTruthy();
    expect(second.queryByText("ref-successor-B")).toBeNull();
    expect(calls.filter((c) => c.method === "POST").map(bodyOf)).toEqual([
      {
        orgId: "o1",
        userCode: CODE,
        provider: LOCAL.plugin,
        deviceId: "d7",
        selection: "ref-successor-B",
      },
    ]);
  });

  it.each(["zh", "en"] as const)(
    "offers a local device without an active sign-in and attaches to it directly (%s)",
    async (locale) => {
      const m = msgs[locale].deviceLink;
      const calls = stubApi({
        ...ROUTES,
        [`GET ${PROVIDERS_URL("o1")}`]: providers({
          ...LOCAL,
          devices: [{ id: "d7", name: "Desk", attach: true }],
        }),
        "POST /api/v1/device/confirm": () => json(200, { deviceId: "d7", machineId: "issued-B" }),
      });
      await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale });
      const user = userEvent.setup();
      await user.click(await screen.findByRole("combobox", { name: m.device }));
      const label = m.attachOption.replace("{name}", "Desk");
      await user.click(await screen.findByRole("option", { name: label }));
      expect(screen.getByText(m.attachHint)).toBeTruthy();
      // it keeps its own name: no name field, and nothing to review against an old machine
      expect(screen.queryByRole("textbox", { name: m.name })).toBeNull();
      expect(screen.queryByText(m.reviewHint)).toBeNull();
      await user.click(screen.getByRole("button", { name: m.confirm }));
      expect(await screen.findByText(m.doneTitle)).toBeTruthy();
      await user.click(screen.getByRole("button", { name: m.recoverySummary }));
      expect(screen.getByText("issued-B")).toBeTruthy();
      expect(screen.queryByText(m.lostDelivery)).toBeNull();
      expect(calls.filter((c) => c.method === "POST").map(bodyOf)).toEqual([
        { userCode: CODE, orgId: "o1", provider: LOCAL.plugin, deviceId: "d7" },
      ]);
    },
  );

  it("submits the displayed predecessor reference and refuses a mismatched receipt", async () => {
    const calls = stubApi({
      ...ROUTES,
      [`GET ${PROVIDERS_URL("o1")}`]: providers({
        ...LOCAL,
        canCreate: false,
        devices: [{ id: "d7", name: "Desk", machineId: "original-A", selection: "ref-original-A" }],
      }),
      "POST /api/v1/device/confirm": () =>
        json(200, { pending: true, deviceId: "d7", predecessorId: "successor-B" }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const user = userEvent.setup();
    expect(screen.getByRole("button", { name: D.confirm })).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("combobox", { name: D.device }));
    await user.click(await screen.findByRole("option", { name: "Desk" }));
    expect(screen.getByText("original-A")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.reconcileReplacementHint)).toBeTruthy();
    expect(screen.queryByText(D.approvedTitle)).toBeNull();
    expect(calls.filter((c) => c.method === "POST").map(bodyOf)).toEqual([
      {
        userCode: CODE,
        orgId: "o1",
        provider: LOCAL.plugin,
        deviceId: "d7",
        selection: "ref-original-A",
      },
    ]);
  });

  it("keeps the original issued identity when provider data shows a same-name successor", async () => {
    const issued = { deviceId: "d9", machineId: "issued-A" };
    let confirmed = false;
    const successor = {
      ...LOCAL,
      devices: [
        { id: "d9", name: MACHINE.name, machineId: "successor-B", selection: "ref-successor-B" },
      ],
    };
    const calls = stubApi({
      ...ROUTES,
      [`GET ${PROVIDERS_URL("o1")}`]: () =>
        json(200, { providers: [confirmed ? successor : LOCAL] }),
      "POST /api/v1/device/confirm": () => {
        confirmed = true;
        return json(200, issued);
      },
    });
    const { client } = await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(screen.getByRole("button", { name: D.confirm }));
    await screen.findByText(D.doneTitle);
    await act(async () => {
      client.setQueryData(keys.deployment().deviceProviders("o1", CODE), {
        providers: [successor],
      });
    });
    await userEvent.setup().click(screen.getByRole("button", { name: D.recoverySummary }));
    expect(screen.getByText(en.deviceIdentity.machineId)).toBeTruthy();
    expect(screen.queryByText(en.deviceIdentity.predecessorMachineId)).toBeNull();
    expect(screen.getByText("o1")).toBeTruthy();
    expect(screen.getByText("d9")).toBeTruthy();
    const shownMachineId = screen.getByText(issued.machineId).textContent;
    expect(shownMachineId).toBe(issued.machineId);
    expect(screen.queryByText("successor-B")).toBeNull();
    expect(screen.getByText(D.lostDelivery)).toBeTruthy();
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
  });

  it("shows the exact same-name successor in Devices before any sign-out", async () => {
    const base = "/api/v1/orgs/o1/devices/d9";
    const device = envView("d9", MACHINE.name, {
      dialIn: true,
      provider: "device-local",
      machine: { ...MACHINE, id: "successor-B", lastSeenAt: null },
      keepAwake: "off",
    });
    const calls = stubApi({
      [`GET ${base}`]: () => json(200, { device }),
      ...ownerRoutes(base),
      [`GET ${base}/private-hosts`]: () => json(200, { items: [] }),
      [`GET ${base}/projects`]: () =>
        json(200, { projects: [], hidden: 0, supported: true, mode: "auto", base: null }),
    });
    await renderRouteWithCache("/devices/d9", lastStubRoutes());
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: en.devices.detail.signOutMachine }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(en.deviceIdentity.orgId)).toBeTruthy();
    expect(dialog.getByText(en.deviceIdentity.deviceId)).toBeTruthy();
    expect(dialog.getByText(en.deviceIdentity.machineId)).toBeTruthy();
    for (const id of ["o1", "d9", "successor-B"]) expect(dialog.getByText(id)).toBeTruthy();
    expect(dialog.queryByText("issued-A")).toBeNull();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it.each(["zh", "en"] as const)(
    "labels the replacement result machine ID as the predecessor (%s)",
    async (locale) => {
      const m = msgs[locale].deviceLink;
      const idLabels = msgs[locale].deviceIdentity;
      stubApi({
        ...ROUTES,
        [`GET ${PROVIDERS_URL("o1")}`]: providers({
          ...LOCAL,
          devices: [
            { id: "d7", name: "Desk", machineId: "original-A", selection: "ref-original-A" },
          ],
        }),
        "POST /api/v1/device/confirm": () =>
          json(200, { pending: true, deviceId: "d7", predecessorId: "original-A" }),
      });
      await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale });
      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: m.device }));
      await user.click(await screen.findByRole("option", { name: "Desk" }));
      await user.click(screen.getByRole("button", { name: m.confirm }));
      expect(await screen.findByText(m.approvedTitle)).toBeTruthy();
      expect(screen.getByText(idLabels.predecessorMachineId)).toBeTruthy();
      expect(screen.queryByText(idLabels.machineId)).toBeNull();
      expect(screen.getByText("original-A")).toBeTruthy();
    },
  );

  it.each(["zh", "en"] as const)(
    "keeps an unverifiable replacement separate from lost creation (%s)",
    async (locale) => {
      const m = msgs[locale].deviceLink;
      const lostReplacement = async () => {
        const calls = stubApi({
          ...ROUTES,
          [`GET ${PROVIDERS_URL("o1")}`]: providers({
            ...LOCAL,
            canCreate: false,
            devices: [
              { id: "d7", name: "Desk", machineId: "original-A", selection: "ref-original-A" },
            ],
          }),
          "POST /api/v1/device/confirm": () => {
            throw Error("response lost");
          },
        });
        await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale });
        const user = userEvent.setup();
        await user.click(screen.getByRole("combobox", { name: m.device }));
        await user.click(await screen.findByRole("option", { name: "Desk" }));
        await user.click(screen.getByRole("button", { name: m.confirm }));
        return calls;
      };
      const calls = await lostReplacement();
      expect(await screen.findByText(m.reconcileReplacementHint)).toBeTruthy();
      expect(screen.getByText(msgs[locale].deviceIdentity.predecessorMachineId)).toBeTruthy();
      // the reviewed identity stays; nothing claims issuance, retry or a fresh device
      for (const id of ["o1", "d7", "original-A"]) expect(screen.getByText(id)).toBeTruthy();
      expect(screen.queryByText(m.reconcileHint)).toBeNull();
      expect(screen.queryByText(m.doneTitle)).toBeNull();
      expect(screen.queryByText(m.lostDelivery)).toBeNull();
      expect(screen.queryByRole("button", { name: m.confirm })).toBeNull();
      expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
      cleanup();
      // a lost creation names no machine: it never borrows the reviewed one
      stubApi({
        ...ROUTES,
        "POST /api/v1/device/confirm": () => {
          throw Error("response lost");
        },
      });
      await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale });
      await userEvent.setup().click(screen.getByRole("button", { name: m.confirm }));
      expect(await screen.findByText(m.reconcileHint)).toBeTruthy();
      expect(screen.queryByText(m.reconcileReplacementHint)).toBeNull();
      expect(screen.queryByText("original-A")).toBeNull();
    },
  );

  it("stops for reconciliation when the creation response is lost", async () => {
    const calls = stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": () => {
        throw Error("response lost");
      },
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(screen.getByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.reconcileHint)).toBeTruthy();
    expect(screen.queryByRole("button", { name: D.confirm })).toBeNull();
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(1);
  });

  it("shows the required protocol for an outdated device", async () => {
    stubApi({
      ...ROUTES,
      [`GET ${PROVIDERS_URL("o1")}`]: () => json(200, { providers: [], requiredProtocol: "9" }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    expect(await screen.findByText(D.updateProgram.replace("{protocol}", "9"))).toBeTruthy();
    expect(screen.queryByText(D.noProvider)).toBeNull();
  });

  it("an org with no provider for this machine says so and cannot confirm", async () => {
    stubApi({ ...ROUTES, [`GET ${PROVIDERS_URL("o1")}`]: providers() });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    expect(await screen.findByText(D.noProvider)).toBeTruthy();
    expect(screen.getByRole("button", { name: D.confirm })).toHaveProperty("disabled", true);
  });

  it("device page shows the expired state for an unknown code", async () => {
    stubApi({
      ...ROUTES,
      [`GET ${PENDING}`]: () =>
        json(404, { error: { code: "device_sign_in.code_invalid", message: "unknown" } }),
    });
    const { container } = await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    expect(await screen.findByText(D.invalidTitle)).toBeTruthy();
    expect(container.querySelector('[data-part="auth-card"]')?.getAttribute("data-result")).toBe(
      "danger",
    );
    expect(screen.getByRole("alert").textContent).toBe(en.errors.device_sign_in.code_invalid);
    expect(screen.getByText(D.invalidHint)).toBeTruthy();
    expect(screen.queryByRole("button", { name: D.confirm })).toBeNull();
  });

  it("a confirm the kernel could not hand over shows the start-over state", async () => {
    stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": () =>
        json(503, { error: { code: "device_sign_in.unavailable", message: "x" } }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: D.confirm }));
    expect(await screen.findByText(D.invalidTitle)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe(en.errors.device_sign_in.unavailable);
  });

  it("a refused confirm (limit reached) stays on the page with the error copy", async () => {
    stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": () =>
        json(409, { error: { code: "device.limit_reached", message: "x" } }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: D.confirm }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      en.errors.device.limit_reached,
    );
    expect(screen.getByRole("button", { name: D.confirm })).toBeTruthy();
  });

  it("deny refuses the code and says so", async () => {
    const calls = stubApi({ ...ROUTES, "POST /api/v1/device/deny": () => noContent() });
    const { container } = await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: D.deny }));
    expect(await screen.findByText(D.deniedTitle)).toBeTruthy();
    expect(container.querySelector('[data-part="auth-card"]')?.getAttribute("data-result")).toBe(
      "neutral",
    );
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe("/api/v1/device/deny");
    expect(bodyOf(post)).toEqual({ userCode: CODE });
  });

  it("a confirm that finds the session gone signs in again, back here", async () => {
    stubApi({
      ...ROUTES,
      "POST /api/v1/device/confirm": unauthenticated,
      "POST /api/v1/auth/refresh": unauthenticated,
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: D.confirm }));
    await vi.waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(`/login?returnTo=${encodeURIComponent(PAGE)}`),
    );
  });

  it("without a code the page asks for the one shown in the terminal", async () => {
    stubApi(ROUTES);
    await renderAuthRouteWithCache("/devices/link", lastStubRoutes());
    const user = userEvent.setup();
    const field = await screen.findByRole("textbox", { name: D.code });
    const next = screen.getByRole("button", { name: D.continue });
    expect(next).toHaveProperty("disabled", true);
    await user.type(field, " bcdf-ghjk ");
    await user.click(next);
    expect(router.replace).toHaveBeenCalledWith(`/devices/link?code=${CODE}`);
  });

  it("/devices/link: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderAuthRouteWithCache(PAGE, ROUTES);
    expect(screen.getByText(CODE)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/devices/link: an empty cache shows the template's loading state, then the data", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache(PAGE, {
      ...ROUTES,
      [`GET ${PENDING}`]: async (c) => {
        await gate;
        return (ROUTES[`GET ${PENDING}`] as NonNullable<Routes[string]>)(c);
      },
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-template="AuthPage"]')).not.toBeNull(),
    );
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByText("grant-mbp")).toBeNull();
    await act(async () => release());
    expect(await screen.findByText("grant-mbp")).toBeTruthy();
  });
});
