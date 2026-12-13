import { findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { bodyOf, type Call, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { fakePasskey, signingRequest, signingRoutes } from "./support/signing";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

// Device model simplification (#1556, spec 6.8): a device with an owner shows its approvals and
// keep awake instead of the network setting.

const BASE = "/api/v1/orgs/o1/devices";
const HOSTS = `${BASE}/e1/private-hosts`;
const T = "2026-12-11T08:00:00.000Z";
const E = en.devices;
const Z = zh.devices;

const sandbox = {
  network: "open",
  networkCeiling: "open",
  hosts: [],
  ownNetwork: null,
  allowedDomains: [],
  outsideSandbox: true,
  layer: { network: null, outsideSandbox: null },
  pendingNextUse: false,
  pendingFilesReset: false,
  recent: [],
};

/** A device as the kernel sends it: `owner` makes it a capybara-device computer. */
const dev = (owner: boolean, over: Record<string, unknown> = {}) => ({
  id: "e1",
  name: "MacBook",
  isDefault: false,
  ownerKind: "personal",
  provider: owner ? "device-local" : "device-docker",
  providerDisplayName: owner ? { en: "capybara-device" } : { en: "Docker" },
  dialIn: owner,
  available: true,
  report: {
    revision: "r1",
    description: { en: "A computer connected by its owner" },
    home: "/Users/grant",
    limits: [],
    reset: false,
  },
  online: owner ? true : null,
  machine: owner
    ? { id: "m1", name: "grant-mbp", os: "darwin", programVersion: "0.5.0", lastSeenAt: T }
    : null,
  sandbox,
  filesLost: false,
  instance: null,
  limits: { cpu: 2, memoryMb: 2048, diskMb: 10240, network: { kind: "open-public", hosts: [] } },
  keepAwake: owner ? "while-busy" : null,
  hostServices: owner ? { state: "on", services: [] } : null,
  createdAt: T,
  ...over,
});

const host = (id: string, name: string) => ({
  id,
  host: name,
  approvalId: `ap-${id}`,
  grantedBy: "a1",
  createdAt: T,
});

let calls: Call[] = [];
const render = (
  device: unknown,
  opts: {
    locale?: "zh" | "en";
    routes?: Record<string, (c: Call) => Response | Promise<Response>>;
  } = {},
) => {
  calls = stubApi({
    [`GET ${BASE}/e1`]: () => json(200, { device }),
    [`GET ${BASE}/e1/projects`]: () =>
      json(200, { projects: [], base: "/Users/grant", supported: true }),
    ...signingRoutes(`${BASE}/e1`),
    [`GET ${HOSTS}`]: () => json(200, { items: [host("h1", "nas.lan"), host("h2", "10.0.0.5")] }),
    [`PATCH ${BASE}/e1`]: () => json(200, { device }),
    ...opts.routes,
  });
  return renderRouteWithCache("/devices/e1", lastStubRoutes(), {
    ...(opts.locale ? { locale: opts.locale } : {}),
  });
};
const of = (method: string, url: string) =>
  calls.filter((c) => c.method === method && c.url.split("?")[0] === url);

beforeEach(() => resetNavigation("/devices/e1"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the approvals of a device with an owner", () => {
  it("uses compact text for empty grants and computer permissions", async () => {
    await render(dev(true));
    for (const id of ["delegations", "consents"]) {
      const section = document.getElementById(id) as HTMLElement;
      const empty = await within(section).findByText(en.signing.none);
      expect(empty.closest('[data-part="empty-state"]')).toBeNull();
    }
  });

  it("owner device shows approvals, not network", async () => {
    await render(dev(true));
    const section = await screen.findByRole("region", { name: E.approvals.title });
    expect(await within(section).findByText("nas.lan")).toBeTruthy();
    expect(within(section).getByText("10.0.0.5")).toBeTruthy();
    expect(document.getElementById("network")).toBeNull();
    expect(screen.queryByRole("radio", { name: new RegExp(`^${E.network.open}`) })).toBeNull();
    // what the device may do, in the rule table's words
    const about = document.getElementById("about") as HTMLElement;
    expect(within(about).getByText(E.overview.rules.title)).toBeTruthy();
    expect(about.textContent).toContain(E.overview.rules.metadataValue);
    expect(about.textContent).toContain("~/.capybara/workspace/e1");
    // running outside the sandbox is off until the owner turns it on, on the computer
    expect(about.textContent).toContain(E.overview.rules.outsideValue);
    expect(E.overview.rules.outsideValue).toMatch(/^Off until/);
    expect(E.overview.rules.extraDirValue).toContain("24 hours");
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("a device without an owner keeps the network section and has no approvals", async () => {
    await render(dev(false));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(document.getElementById("network")).not.toBeNull();
    expect(document.getElementById("approvals")).toBeNull();
    expect(document.getElementById("about")?.textContent).not.toContain(E.overview.rules.title);
    expect(of("GET", HOSTS)).toHaveLength(0);
  });

  it("no remembered private host draws the empty state", async () => {
    await render(dev(true), { routes: { [`GET ${HOSTS}`]: () => json(200, { items: [] }) } });
    const section = await screen.findByRole("region", { name: E.approvals.title });
    expect(await within(section).findByText(E.approvals.empty)).toBeTruthy();
  });

  it("revoke calls DELETE and invalidates", async () => {
    let revoked = false;
    await render(dev(true), {
      routes: {
        [`GET ${HOSTS}`]: () =>
          json(200, { items: revoked ? [host("h2", "10.0.0.5")] : [host("h1", "nas.lan")] }),
        [`DELETE ${HOSTS}/h1`]: () => {
          revoked = true;
          return noContent();
        },
      },
    });
    const user = userEvent.setup();
    const section = await screen.findByRole("region", { name: E.approvals.title });
    const before = of("GET", HOSTS).length;
    await user.click(
      await within(section).findByRole("button", {
        name: E.approvals.revokeLabel.replace("{host}", "nas.lan"),
      }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "nas.lan");
    await user.click(within(dialog).getByRole("button", { name: E.approvals.revoke }));
    await vi.waitFor(() => expect(of("DELETE", `${HOSTS}/h1`)).toHaveLength(1));
    // the list is read again (its key invalidated), and the device key with it
    await vi.waitFor(() => expect(of("GET", HOSTS).length).toBeGreaterThan(before));
    await vi.waitFor(() => expect(within(section).queryByText("nas.lan")).toBeNull());
  });

  it("a failed revoke shows the mapped refusal in the dialog", async () => {
    await render(dev(true), {
      locale: "zh",
      routes: {
        [`DELETE ${HOSTS}/h1`]: () =>
          json(404, { error: { code: "device.private_host_not_found", message: "gone" } }),
      },
    });
    const user = userEvent.setup();
    const section = await screen.findByRole("region", { name: Z.approvals.title });
    await user.click(
      await within(section).findByRole("button", {
        name: Z.approvals.revokeLabel.replace("{host}", "nas.lan"),
      }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "nas.lan");
    await user.click(within(dialog).getByRole("button", { name: Z.approvals.revoke }));
    expect(await within(dialog).findByText(zh.errors.device.private_host_not_found)).toBeTruthy();
  });
});

const DIGEST = `sha256:${"ab12cd34ef56".repeat(5)}abcd`;

describe("host services (device model simplification §6.8)", () => {
  it("lists the services the computer allows, read only, with how to revoke them", async () => {
    await render(
      dev(true, { hostServices: { state: "on", services: [{ id: "browser", digest: DIGEST }] } }),
    );
    const section = await screen.findByRole("region", { name: E.approvals.title });
    const list = within(section).getByRole("list", { name: E.approvals.services });
    expect(within(list).getByText("browser")).toBeTruthy();
    // the digest only abbreviated
    expect(section.textContent).not.toContain(DIGEST);
    expect(section.textContent).toContain("sha256:ab12cd34ef56…");
    expect(within(list).queryByRole("button")).toBeNull();
    expect(within(section).getByText(E.approvals.servicesNote)).toBeTruthy();
  });

  it("the rules' host-services line follows the computer's answer", async () => {
    const R = E.overview.rules;
    for (const [state, text] of [
      ["on", R.servicesOn],
      ["off", R.servicesOff],
      ["never", R.servicesNever],
      [null, R.servicesUnknown],
    ] as const) {
      await render(dev(true, { hostServices: { state, services: [] } }));
      await screen.findByRole("region", { name: E.approvals.title });
      expect(document.getElementById("about")?.textContent).toContain(text);
      cleanup();
    }
    expect(R.servicesNever).toContain("capybara-device services enable");
    // spec §6.1: allowed services still ask on their first start; off asks when a plugin first asks
    expect(R.servicesOn).toBe("Allowed by the owner; each service still asks on its first start");
    expect(R.servicesOff).toBe(
      "The computer asks its owner when a plugin first asks to run a program",
    );
  });

  it.each(["off", "never", null] as const)(
    "no services list unless the owner allows them (%s)",
    async (state) => {
      await render(
        dev(true, { hostServices: { state, services: [{ id: "browser", digest: DIGEST }] } }),
      );
      await screen.findByRole("region", { name: E.approvals.title });
      expect(screen.queryByRole("list", { name: E.approvals.services })).toBeNull();
    },
  );

  it("a device without an owner lists no host services", async () => {
    await render(dev(false));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(screen.queryByRole("list", { name: E.approvals.services })).toBeNull();
  });
});

describe("a host revoked elsewhere", () => {
  it("a 404 on revoke reads the list again, so the stale row goes", async () => {
    let gone = false;
    await render(dev(true), {
      routes: {
        [`GET ${HOSTS}`]: () =>
          json(200, { items: gone ? [host("h2", "10.0.0.5")] : [host("h1", "nas.lan")] }),
        [`DELETE ${HOSTS}/h1`]: () => {
          gone = true;
          return json(404, { error: { code: "device.private_host_not_found", message: "gone" } });
        },
      },
    });
    const user = userEvent.setup();
    const section = await screen.findByRole("region", { name: E.approvals.title });
    const before = of("GET", HOSTS).length;
    await user.click(
      await within(section).findByRole("button", {
        name: E.approvals.revokeLabel.replace("{host}", "nas.lan"),
      }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "nas.lan");
    await user.click(within(dialog).getByRole("button", { name: E.approvals.revoke }));
    expect(await within(dialog).findByText(en.errors.device.private_host_not_found)).toBeTruthy();
    await vi.waitFor(() => expect(of("GET", HOSTS).length).toBeGreaterThan(before));
    await vi.waitFor(() => expect(within(section).queryByText("nas.lan")).toBeNull());
  });
});

describe("keep awake", () => {
  it("keep awake select only for owner devices", async () => {
    await render(dev(true));
    const select = await screen.findByRole("combobox", { name: E.keepAwake.label });
    expect(select.textContent).toContain(E.keepAwake.options["while-busy"]);
    cleanup();
    await render(dev(false));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(screen.queryByRole("combobox", { name: E.keepAwake.label })).toBeNull();
    expect(document.getElementById("keep-awake")).toBeNull();
  });

  it("a pick saves keepAwake with PATCH and invalidates the device", async () => {
    await render(dev(true));
    const before = of("GET", `${BASE}/e1`).length;
    const select = await screen.findByRole("combobox", { name: E.keepAwake.label });
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: E.keepAwake.options.connected }));
    await vi.waitFor(() => expect(of("PATCH", `${BASE}/e1`)).toHaveLength(1));
    expect(bodyOf(of("PATCH", `${BASE}/e1`)[0])).toEqual({ keepAwake: "connected" });
    // the device is read again
    await vi.waitFor(() => expect(of("GET", `${BASE}/e1`).length).toBeGreaterThan(before));
  });

  it("a refusal shows its copy", async () => {
    await render(dev(true), {
      routes: {
        [`PATCH ${BASE}/e1`]: () =>
          json(400, { error: { code: "device.setting_not_allowed", message: "no" } }),
      },
    });
    const select = await screen.findByRole("combobox", { name: E.keepAwake.label });
    fireEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: E.keepAwake.options.off }));
    expect(await screen.findByText(en.errors.device.setting_not_allowed)).toBeTruthy();
  });
});

it("logged out device shows the keys view", async () => {
  await render(dev(true, { loggedOut: true }));
  expect(await screen.findByText(en.signing.loginHint)).toBeTruthy();
});
it("device page lists a page-started signing request", async () => {
  const req = await signingRequest("machine-consent");
  await render(dev(true), {
    routes: {
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(200, {
          keys: [{ keyId: "other", fingerprint: "fp" }],
          keysEpoch: "current",
          signedSubjects: [],
          consent: { outsideSandbox: "off", hostServices: "off", services: [] },
        }),
      [`GET ${BASE}/e1/signing-requests`]: () => json(200, { signingRequests: [req] }),
    },
  });
  expect(await screen.findByText(req.statement.text.en)).toBeTruthy();
});
it("key remove signs a key-remove statement", async () => {
  fakePasskey();
  const keys = ["kid", "other"].map((keyId) => ({
    keyId,
    clientName: keyId,
    credentialId: "AQ",
    fingerprint: `${keyId}-fp`,
    pinnedDeviceIds: ["e1"],
  }));
  const { client } = await render(dev(true), {
    routes: {
      "GET /api/v1/orgs/o1/signing-keys": () => json(200, { keys }),
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(200, { keys, keysEpoch: "current", signedSubjects: [] }),
      "DELETE /api/v1/orgs/o1/signing-keys/kid": () => noContent(),
    },
  });
  const user = userEvent.setup();
  const [remove] = await screen.findAllByText("Remove");
  if (!remove) throw new Error("Missing Remove");
  await user.click(remove);
  await user.click(await screen.findByRole("button", { name: "Sign" }));
  await waitFor(() =>
    expect(bodyOf(calls.find((c) => c.method === "DELETE"))).toMatchObject({
      approvals: [{ statement: { kind: "key-remove", subject: "kid", keysEpoch: "current" } }],
    }),
  );
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state.variables),
    ),
  ).not.toContain("authenticatorData");
});

it("removes an applied machine permission with a signed removal", async () => {
  fakePasskey();
  const keys = [
    {
      keyId: "other",
      clientName: "Passkey",
      fingerprint: "abc",
      credentialId: "AQ",
      pinnedDeviceIds: ["e1"],
    },
  ];
  const subject = JSON.stringify({ switch: "outside-sandbox" });
  await render(dev(true), {
    routes: {
      "GET /api/v1/orgs/o1/signing-keys": () => json(200, { keys }),
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(200, {
          keys,
          keysEpoch: "current",
          signedSubjects: [subject],
          consent: { outsideSandbox: "on", hostServices: "off", services: [] },
        }),
      [`DELETE ${BASE}/e1/machine-consents`]: () => noContent(),
    },
  });
  const area = await screen.findByRole("region", { name: en.signing.consents });
  const user = userEvent.setup();
  await user.click(within(area).getByText("Remove"));
  await user.click(await screen.findByRole("button", { name: "Sign" }));
  await waitFor(() =>
    expect(bodyOf(calls.find((c) => c.method === "DELETE"))).toMatchObject({
      statement: { kind: "machine-consent-remove", subject },
    }),
  );
});
