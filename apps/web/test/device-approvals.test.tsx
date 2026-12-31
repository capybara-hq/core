import {
  describeCompactViolation,
  findCompactViolations,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import { hostDecisionsQuery, machineQuery } from "../src/lib/query/owner";
import { bodyOf, type Call, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { machine, ownerRoutes } from "./support/owner";
import { hydrateRouteWithCache, renderRouteWithCache } from "./support/query";
import { renderPage } from "./support/render";
import { expectNoFirstPaintFetch } from "./support/server";
import { stubWindowWidth } from "./support/width";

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
  appliedNetwork: null,
  hosts: [],
  outsideSandbox: true,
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
  provider: {
    id: owner ? "device-local" : "device-docker",
    displayName: { en: "Computer" },
    declarations: {
      owner,
      outsideSandbox: owner,
      hostServices: owner,
      privateHosts: owner,
      egressAllowlist: !owner,
    },
  },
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
  limits: { cpu: 2, memoryMb: 2048, diskMb: 10240 },
  keepAwake: owner ? "while-busy" : null,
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
    ...ownerRoutes(`${BASE}/e1`),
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
    expect(within(about).queryByText(E.declarations.egressAllowlist)).toBeNull();
    expect(about.textContent).toContain(E.overview.rules.metadataValue);
    expect(about.textContent).toContain("~/.capybara/workspace/e1");
    // running outside the sandbox is off until the owner turns it on, on the computer
    expect(about.textContent).toContain(E.overview.rules.outsideValue);
    expect(E.overview.rules.outsideValue).toMatch(/^Off until/);
    expect(E.overview.rules.extraDirValue).toContain("revoked");
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it.each([
    ["en", "cgroup", "Process isolation", "cgroup", "until reboot"],
    ["en", "process-group", "Process isolation", "Process group", "until reboot"],
    ["zh", "cgroup", "进程隔离", "cgroup", "重启"],
    ["zh", "process-group", "进程隔离", "进程组", "重启"],
  ] as const)(
    "discloses %s process isolation for %s on the owner's computer",
    async (locale, containment, label, mode, residual) => {
      const machine = { ...dev(true).machine, id: "private-machine-id", containment };
      await render(dev(true, { machine }), { locale });
      const about = document.getElementById("about") as HTMLElement;
      const programs = within(about)
        .getByText((locale === "zh" ? Z : E).overview.rules.groupPrograms)
        .closest("li");
      expect(programs?.textContent).toContain(label);
      expect(programs?.textContent).toContain(mode);
      expect(programs?.textContent?.includes(residual)).toBe(containment === "process-group");
      expect(about.textContent).not.toContain(machine.id);
      expect(about.textContent).not.toContain("process-group");
      expect(findNestedBoxes(document.body)).toEqual([]);
    },
  );

  it.each([
    [true, null],
    [true, undefined],
    [true, "unrecognized"],
    [false, "process-group"],
  ] as const)(
    "does not infer isolation from OS or connection (owner %s, report %s)",
    async (owner, containment) => {
      await render(dev(owner, { machine: { ...dev(true).machine, containment } }));
      const about = document.getElementById("about") as HTMLElement;
      expect(about.textContent).not.toContain("Process isolation");
      expect(about.textContent).not.toContain("until reboot");
    },
  );

  it("a device without an owner keeps the network section and has no approvals", async () => {
    await render(dev(false));
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(document.getElementById("network")).not.toBeNull();
    expect(document.getElementById("approvals")).toBeNull();
    expect(document.getElementById("about")?.textContent).not.toContain(E.overview.rules.consent);
    expect(screen.getByText(E.declarations.egressAllowlist)).toBeTruthy();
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

it.each([
  ["zh", true],
  ["en", true],
  ["zh", false],
  ["en", undefined],
] as const)(
  "retirement hides internal IDs and submits only the snapshot (%s, sign-in %s)",
  async (locale, retirementRequiresSignIn) => {
    const copy = locale === "zh" ? zh.owner : en.owner;
    const retirement = { machineId: "old", fence: "old-fence" };
    await render(dev(true), {
      locale,
      routes: {
        [`GET ${BASE}/e1/machine-consents`]: () =>
          json(200, {
            machineId: retirementRequiresSignIn ? retirement.machineId : "replacement",
            retirement,
            retirementGroup: {
              origin: "enrollment",
              hasUnknownEpoch: false,
              operations: 1,
              debts: 0,
              services: 0,
              privateHosts: 0,
            },
            retirementRequiresSignIn,
            pending: false,
            consents: [],
            ceiling: null,
          }),
        [`POST ${BASE}/e1/retire-old-work`]: () =>
          json(201, { outcome: "owner_acknowledged_uncertain" }),
      },
    });
    expect(await screen.findByText(copy.reboot)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: copy.retire }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(copy.retireWarning.replace("{product}", "Capybara"));
    expect(dialog.textContent).toContain(
      retirementRequiresSignIn ? copy.retireCurrent : copy.retirePrevious,
    );
    expect(dialog.textContent?.includes(copy.retireSignIn)).toBe(retirementRequiresSignIn === true);
    if (retirementRequiresSignIn) {
      expect(dialog.textContent).toContain(locale === "zh" ? "须重新登录" : "Sign in again");
      expect(dialog.textContent).toContain(
        locale === "zh" ? "权限将被撤销" : "permissions will be revoked",
      );
    }
    expect(document.body.textContent).not.toContain("old-fence");
    expect(dialog.textContent).not.toContain("e1");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: copy.retire }));
    await waitFor(() =>
      expect(bodyOf(of("POST", `${BASE}/e1/retire-old-work`)[0])).toEqual(retirement),
    );
  },
);
it("retires cloud debt with the returned opaque snapshot and null enrollment", async () => {
  const retirement = { machineId: null, fence: "ab".repeat(32) };
  await render(dev(false), {
    routes: {
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(200, {
          retirement,
          retirementGroup: {
            origin: "cloud",
            hasUnknownEpoch: false,
            operations: 1,
            debts: 0,
            services: 0,
            privateHosts: 0,
          },
          pending: false,
          consents: [],
          ceiling: null,
          machineId: null,
        }),
      [`POST ${BASE}/e1/retire-old-work`]: () =>
        json(409, { error: { code: "conflict", message: "stale" } }),
    },
  });
  const user = userEvent.setup();
  await user.click(await screen.findByText(en.owner.retire));
  expect(screen.queryByText(en.owner.reboot)).toBeNull();
  expect((await screen.findByRole("dialog")).textContent).toContain(en.owner.retireCloud);
  await user.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: en.owner.retire }),
  );
  await waitFor(() =>
    expect(bodyOf(of("POST", `${BASE}/e1/retire-old-work`)[0])).toEqual(retirement),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
it("requires a separate confirmation for each enrollment and identifies unknown cutover work", async () => {
  const decisions = [
    { machineId: "original-machine", fence: "first-fence" },
    { machineId: null, fence: "cutover-fence" },
  ];
  let next = 0;
  const path = `${BASE}/e1/retire-old-work`;
  await render(dev(true), {
    routes: {
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(200, {
          ...machine,
          retirement: decisions[next],
          retirementGroup: {
            origin: next ? "unknown-at-cutover" : "enrollment",
            operations: next ? 0 : 3,
            debts: next ? 1 : 0,
            services: 0,
            privateHosts: 0,
            hasUnknownEpoch: next === 1,
          },
        }),
      [`POST ${path}`]: () => {
        next++;
        return json(201, { outcome: "owner_acknowledged_uncertain" });
      },
    },
  });
  const user = userEvent.setup();
  const button = { name: en.owner.retire };
  for (const [i, decision] of decisions.entries()) {
    const origin = i ? en.owner.retireCutover : en.owner.retirePrevious;
    expect(await screen.findByText(origin, { exact: false })).toBeTruthy();
    expect(of("POST", path)).toHaveLength(i);
    await user.click(screen.getByRole("button", button));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(origin);
    expect(dialog.textContent).toContain(i ? "1 other stop record" : "3 commands");
    expect(dialog.textContent?.includes(en.owner.retireEpochUnknown)).toBe(i === 1);
    expect(dialog.textContent).not.toContain(decision.fence);
    expect(dialog.textContent).not.toContain("original-machine");
    await user.click(within(dialog).getByRole("button", button));
    await waitFor(() => expect(bodyOf(of("POST", path)[i])).toEqual(decision));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }
  await waitFor(() => expect(screen.queryByRole("button", button)).toBeNull());
});

it("explains unsupported retirement without offering a decision or fetching approvals", async () => {
  await render(dev(true), {
    routes: {
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(200, { ...machine, retirementUnsupported: true }),
    },
  });
  expect(await screen.findByText(en.errors.device.retirement_unsupported)).toBeTruthy();
  expect(screen.queryByText(en.owner.retire)).toBeNull();
  expect(of("GET", `${BASE}/e1/host-decisions`)).toHaveLength(0);
});
it("warns before lowering one local maximum and sends only that reduction", async () => {
  await render(dev(true), { routes: { [`POST ${BASE}/e1/lower-ceiling`]: () => json(201, {}) } });
  const user = userEvent.setup();
  await user.click((await screen.findAllByText(en.owner.lower))[0] as HTMLElement);
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("change the setting locally");
  await user.click(within(dialog).getByRole("button", { name: en.owner.lower }));
  await waitFor(() =>
    expect(bodyOf(of("POST", `${BASE}/e1/lower-ceiling`)[0])).toEqual({
      machineId: "m1",
      epoch: "enrolled",
      ceilingRevision: 1,
      outsideSandbox: false,
    }),
  );
});
it.each(["conflict", "pending"])(
  "pauses host decisions during a ceiling reduction and resumes after acknowledgment (%s first)",
  async (first) => {
    let phase: "ready" | "pending" | "applied" = "ready";
    const ceiling = { ...machine.ceiling, revision: 2, outsideSandbox: false };
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = await render(dev(true), {
      routes: {
        "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
        [`POST ${BASE}/e1/lower-ceiling`]: () => {
          phase = "pending";
          return json(201, { pending: true, ceiling });
        },
        [`GET ${BASE}/e1/machine-consents`]: async () => {
          if (phase === "ready") return json(200, machine);
          if (phase === "pending" && first === "conflict") await hold;
          return json(200, { ...machine, ceiling, pending: phase === "pending" });
        },
        [`GET ${BASE}/e1/host-decisions`]: async () => {
          if (phase === "pending") {
            if (first === "pending") await hold;
            return json(409, { error: { code: "conflict", message: "stale" } });
          }
          const service = phase === "ready" ? "browser.old" : "browser.main";
          return json(200, {
            pending: [
              { intentId: phase, service, digest: "sha256:abc", expiresAt: Date.now() + 60000 },
            ],
          });
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("browser.old")).toBeTruthy();
    await user.click(screen.getAllByText(en.owner.lower)[0] as HTMLElement);
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: en.owner.lower }),
    );
    try {
      if (first === "pending") {
        expect(await screen.findByText(en.owner.pending)).toBeTruthy();
      } else {
        const key = hostDecisionsQuery("o1", "e1", machine).queryKey;
        await waitFor(() => expect(client.getQueryState(key)?.status).toBe("error"));
      }
      await waitFor(() => expect(screen.queryByText("browser.old")).toBeNull());
      expect(document.getElementById("permissions-error")).toBeNull();
    } finally {
      release();
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText(en.owner.pending)).toBeTruthy();
    expect(screen.queryByText(en.owner.unavailable)).toBeNull();
    expect(screen.queryByText(en.errors.conflict)).toBeNull();
    expect(screen.queryByText("browser.old")).toBeNull();

    const refresh = () => client.invalidateQueries({ queryKey: keys.org("o1").device("e1") });
    const reads = of("GET", `${BASE}/e1/host-decisions`).length;
    await act(refresh);
    expect(of("GET", `${BASE}/e1/host-decisions`)).toHaveLength(reads);

    phase = "applied";
    await act(refresh);
    expect(await screen.findByText("browser.main")).toBeTruthy();
    expect(screen.queryByText(en.owner.pending)).toBeNull();
    expect(screen.getByText(en.owner.blocked)).toBeTruthy();
    expect(document.getElementById("permissions-error")).toBeNull();
  },
);

it.each([
  { status: 200, labels: 200 },
  { status: 403, labels: 200 },
  { status: 500, labels: 200 },
  { status: 200, labels: 403 },
  { status: 200, labels: 500 },
])(
  "hydrates owner host decisions ($status) and service labels ($labels) without a browser read",
  async ({ status, labels }) => {
    const device = `${BASE}/e1`;
    const browser = expectNoFirstPaintFetch();
    const readLabels = vi.fn(() =>
      labels === 200
        ? json(200, {
            extensions: [{ plugin: "browser", displayName: { en: "Browser", zh: "浏览器" } }],
          })
        : json(labels, {
            error: { code: labels === 403 ? "forbidden" : "internal", message: "failed" },
          }),
    );
    const { html, errors, unmount } = await hydrateRouteWithCache(
      "/devices/e1",
      {
        [`GET ${device}`]: () => json(200, { device: dev(true) }),
        [`GET ${device}/projects`]: () => json(200, { projects: [], base: null, supported: true }),
        [`GET ${HOSTS}`]: () => json(200, { items: [] }),
        ...ownerRoutes(device),
        "GET /api/v1/orgs/o1/extensions": readLabels,
        [`GET ${device}/host-decisions`]: () =>
          status === 200
            ? json(200, {
                pending: [
                  {
                    intentId: "live",
                    service: "browser.main",
                    digest: "sha256:abc",
                    expiresAt: Date.now() + 60000,
                  },
                ],
              })
            : json(status, {
                error: { code: status === 403 ? "forbidden" : "internal", message: "failed" },
              }),
      },
      {},
    );
    try {
      expect(errors).toEqual([]);
      expect(readLabels).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      expect(browser).toEqual([]);
      const title =
        status !== 200 ? en.owner.unavailable : labels === 200 ? "Browser" : "browser.main";
      expect(html).toContain(title);
      expect(screen.getByText(title)).toBeTruthy();
      if (status !== 200) expect(screen.getByRole("button", { name: en.owner.retry })).toBeTruthy();
    } finally {
      unmount();
    }
  },
);

it.each([403, 500])("does not re-read a hydrated machine failure (%i)", async (status) => {
  const { calls: server } = await render(dev(true), {
    routes: {
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(status, {
          error: { code: status === 403 ? "forbidden" : "internal", message: "failed" },
        }),
    },
  });
  expect(server.some((c) => c.url.endsWith("/host-decisions"))).toBe(false);
  expect(calls).toEqual([]);
  if (status === 500) expect(screen.getByText(en.owner.unavailable)).toBeTruthy();
});

it("reuses fresh host decisions across overview tabs for the same enrollment", async () => {
  await render(dev(true));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("tab", { name: E.detail.tabProjects }));
  await user.click(screen.getByRole("tab", { name: E.detail.tabOverview }));
  expect(await screen.findByText(en.owner.ceiling)).toBeTruthy();
  expect(of("GET", `${BASE}/e1/host-decisions`)).toHaveLength(0);
});

it("renders the seeded owner catalog without browser reads", async () => {
  const { DevicePageCatalog } = await import("../src/dev/catalog/device-page");
  const browser = expectNoFirstPaintFetch();
  renderPage(<DevicePageCatalog />);
  expect(await screen.findByText("nas.lan")).toBeTruthy();
  expect(browser).toEqual([]);
});

it.each(["cached", "in-flight prefetch", "same revision after pending"])(
  "rechecks %s host decisions on overview remount after an independent machine refresh",
  async (source) => {
    let phase: "initial" | "prefetch" | "remount" = "initial";
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldRead = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const newRead = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    const hosts = hostDecisionsQuery("o1", "e1", machine);
    const { client } = await render(dev(true), {
      routes: {
        "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
        [`GET ${BASE}/e1/machine-consents`]: () =>
          json(
            200,
            source === "same revision after pending"
              ? { ...machine, pending: phase === "prefetch" }
              : phase === "remount"
                ? {
                    ...machine,
                    ceiling: { ...machine.ceiling, revision: 2, outsideSandbox: false },
                  }
                : machine,
          ),
        [`GET ${BASE}/e1/host-decisions`]: async () => {
          const start = phase;
          if (start === "prefetch") await oldRead;
          if (start === "remount") {
            await newRead;
            if (source === "in-flight prefetch")
              return json(409, { error: { code: "conflict", message: "stale" } });
          }
          const service = start === "remount" ? "browser.new" : "browser.old";
          return json(200, {
            pending: [
              { intentId: start, service, digest: "sha256:abc", expiresAt: Date.now() + 60000 },
            ],
          });
        },
      },
    });
    const user = userEvent.setup();
    expect(await screen.findByText("browser.old")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: E.detail.tabProjects }));
    expect(screen.queryByText("browser.old")).toBeNull();
    phase = "prefetch";
    if (source === "same revision after pending") {
      await client.fetchQuery({ ...machineQuery("o1", "e1"), staleTime: 0 });
    }
    const prefetch =
      source !== "cached" ? client.prefetchQuery({ ...hosts, staleTime: 0 }) : Promise.resolve();
    try {
      if (source !== "cached") {
        expect(client.getQueryState(hosts.queryKey)?.fetchStatus).toBe("fetching");
      }
      phase = "remount";
      await client.fetchQuery({ ...machineQuery("o1", "e1"), staleTime: 0 });
      const reads = of("GET", `${BASE}/e1/host-decisions`).length;
      await user.click(screen.getByRole("tab", { name: E.detail.tabOverview }));
      expect(
        await screen.findByText(
          source === "same revision after pending" ? en.owner.ceiling : en.owner.blocked,
        ),
      ).toBeTruthy();
      expect(screen.queryByText("browser.old")).toBeNull();
      releaseOld();
      await act(() => prefetch);
      expect(screen.queryByText("browser.old")).toBeNull();
      expect(screen.queryByRole("button", { name: en.owner.allow })).toBeNull();
      expect(screen.queryByRole("button", { name: en.owner.deny })).toBeNull();
      expect(of("GET", `${BASE}/e1/host-decisions`)).toHaveLength(reads + 1);
    } finally {
      releaseOld();
      releaseNew();
    }
    if (source === "in-flight prefetch") {
      expect(await screen.findByText(en.errors.conflict)).toBeTruthy();
      expect(screen.getByRole("button", { name: en.owner.retry })).toBeTruthy();
    } else {
      expect(await screen.findByText("browser.new")).toBeTruthy();
    }
    expect(screen.queryByText("browser.old")).toBeNull();
  },
);

it("keeps cached approvals hidden until the first fresh host response after pending", async () => {
  let pending = true;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const key = hostDecisionsQuery("o1", "e1", machine).queryKey;
  const { client } = await render(dev(true), {
    routes: {
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
      [`GET ${BASE}/e1/machine-consents`]: () => json(200, { ...machine, pending }),
      [`GET ${BASE}/e1/host-decisions`]: async () => {
        const service = pending ? "browser.old" : "browser.new";
        if (!pending) await hold;
        return json(200, {
          pending: [
            { intentId: service, service, digest: "sha256:abc", expiresAt: Date.now() + 60000 },
          ],
        });
      },
    },
  });
  expect(await screen.findByText(en.owner.pending)).toBeTruthy();
  // Simulate a separate consumer prefetching with the last ready enrollment.
  await client.prefetchQuery(hostDecisionsQuery("o1", "e1", machine));
  expect(client.getQueryState(key)?.status).toBe("success");
  expect(screen.queryByText("browser.old")).toBeNull();
  pending = false;
  try {
    await act(() => client.invalidateQueries({ queryKey: keys.org("o1").device("e1") }));
    await waitFor(() => expect(screen.queryByText(en.owner.pending)).toBeNull());
    await waitFor(() => expect(client.getQueryState(key)?.fetchStatus).toBe("fetching"));
    expect(screen.queryByText("browser.old")).toBeNull();
    expect(screen.queryByRole("button", { name: en.owner.allow })).toBeNull();
    expect(screen.queryByRole("button", { name: en.owner.deny })).toBeNull();
  } finally {
    release();
  }
  expect(await screen.findByText("browser.new")).toBeTruthy();
  expect(screen.queryByText("browser.old")).toBeNull();
});

it.each(["host 403", "host 500", "machine 500", "pending", "replacement"])(
  "discards an open approval on %s and requires a new confirmation for the same service",
  async (reason) => {
    let phase: "initial" | "interrupted" | "recovered" = "initial";
    const expiresAt = Date.now() + 60000;
    const { client } = await render(dev(true), {
      routes: {
        "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
        [`GET ${BASE}/e1/machine-consents`]: () =>
          phase === "interrupted" && reason === "machine 500"
            ? json(500, { error: { code: "internal", message: "failed" } })
            : json(200, { ...machine, pending: phase === "interrupted" && reason === "pending" }),
        [`GET ${BASE}/e1/host-decisions`]: () => {
          if (phase === "interrupted" && reason.startsWith("host")) {
            return reason === "host 403"
              ? json(403, { error: { code: "forbidden", message: "failed" } })
              : json(500, { error: { code: "internal", message: "failed" } });
          }
          const intentId =
            phase === "recovered" || (phase === "interrupted" && reason === "replacement")
              ? "new"
              : "old";
          return json(200, {
            pending: [{ intentId, service: "browser.main", digest: "sha256:abc", expiresAt }],
          });
        },
        [`POST ${BASE}/e1/host-decisions`]: () => json(201, {}),
      },
    });
    const user = userEvent.setup();
    const refresh = () => client.invalidateQueries({ queryKey: keys.org("o1").device("e1") });
    await user.click(await screen.findByRole("button", { name: en.owner.allow }));
    const dialog = await screen.findByRole("dialog");
    await act(refresh);
    expect(screen.getByRole("dialog")).toBe(dialog);
    phase = "interrupted";
    await act(refresh);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    if (reason !== "replacement") {
      expect(screen.queryByText("browser.main")).toBeNull();
      expect(screen.queryByRole("button", { name: en.owner.deny })).toBeNull();
    }
    phase = "recovered";
    if (reason === "pending" || reason === "replacement") {
      await act(refresh);
    } else {
      expect(screen.getByText(en.owner.unavailable)).toBeTruthy();
      await user.click(screen.getByRole("button", { name: en.owner.retry }));
    }
    expect(await screen.findByText("browser.main")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(en.owner.unavailable)).toBeNull();
    expect(of("POST", `${BASE}/e1/host-decisions`)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: en.owner.deny }));
    await waitFor(() =>
      expect(bodyOf(of("POST", `${BASE}/e1/host-decisions`)[0])).toEqual({
        intentId: "new",
        allow: false,
      }),
    );
  },
);

it.each(["allow", "deny"] as const)(
  "checks the latest cache before a stale %s click reaches the server",
  async (action) => {
    const intent = {
      intentId: "old",
      service: "browser.main",
      digest: "sha256:abc",
      expiresAt: Date.now() + 60000,
    };
    const { client } = await render(dev(true), {
      routes: {
        "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
        [`GET ${BASE}/e1/host-decisions`]: () => json(200, { pending: [intent] }),
        [`POST ${BASE}/e1/host-decisions`]: () => json(201, {}),
      },
    });
    const name = en.owner[action];
    let button = await screen.findByRole("button", { name });
    if (action === "allow") {
      fireEvent.click(button);
      button = within(await screen.findByRole("dialog")).getByRole("button", { name });
    }
    // TanStack batches observer notifications. Click before React replaces the old control.
    await act(async () => {
      if (action === "allow") {
        client.setQueryData(hostDecisionsQuery("o1", "e1", machine).queryKey, {
          pending: [{ ...intent, intentId: "new" }],
        });
      } else {
        client.setQueryData(keys.org("o1").deviceOwner("e1", "machine-consents"), {
          ...machine,
          pending: true,
        });
      }
      button.click();
    });
    if (action === "deny") expect(await screen.findByText(en.owner.pending)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(of("POST", `${BASE}/e1/host-decisions`)).toHaveLength(0);
  },
);

it("ignores a successful host read started before pending even when it finishes after recovery", async () => {
  let phase: "initial" | "pending" | "ready" = "initial";
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { client } = await render(dev(true), {
    routes: {
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
      [`GET ${BASE}/e1/machine-consents`]: () =>
        json(200, { ...machine, pending: phase === "pending" }),
      [`GET ${BASE}/e1/host-decisions`]: async () => {
        const service = phase === "ready" ? "browser.new" : "browser.old";
        if (phase === "pending") await hold;
        return json(200, {
          pending: [
            { intentId: service, service, digest: "sha256:abc", expiresAt: Date.now() + 60000 },
          ],
        });
      },
    },
  });
  expect(await screen.findByText("browser.old")).toBeTruthy();
  phase = "pending";
  const refresh = () => client.invalidateQueries({ queryKey: keys.org("o1").device("e1") });
  const first = refresh();
  try {
    expect(await screen.findByText(en.owner.pending)).toBeTruthy();
    phase = "ready";
    await act(refresh);
    expect(await screen.findByText("browser.new")).toBeTruthy();
  } finally {
    release();
    await act(() => first);
  }
  expect(screen.queryByText("browser.old")).toBeNull();
  expect(screen.getByText("browser.new")).toBeTruthy();
});

it.each([409, 500])("keeps a settled host decision error retryable (%i)", async (status) => {
  await render(dev(true), {
    routes: {
      [`GET ${BASE}/e1/host-decisions`]: () =>
        json(status, {
          error: { code: status === 409 ? "conflict" : "internal", message: "failed" },
        }),
    },
  });
  expect(await screen.findByText(en.owner.unavailable)).toBeTruthy();
  expect(screen.getByRole("button", { name: en.owner.retry })).toBeTruthy();
});

it("reviews the complete changed digest and decides only its pending intent", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  await render(dev(true), {
    routes: {
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
      [`GET ${BASE}/e1/host-decisions`]: () =>
        json(200, {
          pending: [
            { intentId: "no-expiry", service: "browser.worker", digest },
            { intentId: "review", service: "browser.main", digest, expiresAt: Date.now() + 60000 },
          ],
        }),
      [`POST ${BASE}/e1/host-decisions`]: () => json(201, {}),
    },
  });
  const user = userEvent.setup();
  expect(await screen.findByText("browser.worker")).toBeTruthy();
  expect(await screen.findByText(/local time · .* left/)).toBeTruthy();
  await user.click(await screen.findByText(en.owner.allow));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).not.toContain(digest);
  await user.click(within(dialog).getByRole("button", { name: en.owner.serviceDetails }));
  expect(dialog.textContent).toContain(digest);
  await user.click(within(dialog).getByRole("button", { name: en.owner.allow }));
  await waitFor(() =>
    expect(bodyOf(of("POST", `${BASE}/e1/host-decisions`)[0])).toEqual({
      intentId: "review",
      allow: true,
    }),
  );
});

it.each(["zh", "en"] as const)(
  "labels the default workspace and blocks a conversation revoke without a profile revision (%s)",
  async (locale) => {
    const copy = locale === "zh" ? zh.owner : en.owner;
    await render(dev(true), {
      locale,
      routes: {
        "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
        [`GET ${BASE}/e1/delegations`]: () =>
          json(200, {
            delegations: [
              {
                id: "grant",
                revision: 1,
                conversationId: "missing",
                taskId: null,
                profile: null,
                profileRevision: null,
                stopPending: false,
                revokedAt: null,
                targetTitle: null,
                scope: {
                  kinds: ["host-service"],
                  services: ["local-agents.agents"],
                  hosts: [],
                  directories: [],
                  serviceScopes: {
                    "local-agents.agents": {
                      agents: ["claude"],
                      modes: ["manual"],
                      roots: ["~/.capybara/workspace/e1", "~/project"],
                    },
                  },
                },
              },
            ],
          }),
      },
    });
    expect(await screen.findByText(copy.conversation)).toBeTruthy();
    const scope = await screen.findByText(/~\/project/);
    expect(scope.textContent).toContain(locale === "zh" ? "默认工作区" : "Default workspace");
    expect(scope.textContent).not.toContain("workspace/e1");
    expect(screen.getByRole("button", { name: copy.turnOff }).hasAttribute("disabled")).toBe(true);
  },
);

it.each([390, 800, 1440])(
  "shows the grant title, scope, revision-bound off and offline stopping at %i px",
  async (width) => {
    stubWindowWidth(width);
    const grant = {
      id: "g",
      revision: 4,
      conversationId: "c",
      taskId: null,
      profile: "full-access",
      profileRevision: 0,
      stopPending: false,
      revokedAt: null,
      targetTitle: "Project notes",
      scope: {
        kinds: ["host-service"],
        directories: [],
        hosts: [],
        services: ["browser.worker"],
        serviceScopes: { "browser.worker": {} },
      },
    };
    let stopped = false;
    await render(dev(true), {
      routes: {
        "GET /api/v1/orgs/o1/extensions": () =>
          json(200, {
            extensions: [{ plugin: "browser", displayName: { en: "Browser", zh: "浏览器" } }],
          }),
        [`GET ${BASE}/e1/delegations`]: () =>
          json(200, {
            delegations: [stopped ? { ...grant, revokedAt: T, stopPending: true } : grant],
          }),
        [`DELETE ${BASE}/e1/delegations/g`]: () => {
          stopped = true;
          return noContent();
        },
      },
    });
    expect(await screen.findByText("Project notes")).toBeTruthy();
    expect(await screen.findByText("Sandbox access · Browser")).toBeTruthy();
    expect(screen.queryByText(/browser\.worker/)).toBeNull();
    if (width === 390)
      expect(findCompactViolations(document.body).map(describeCompactViolation)).toEqual([]);
    expect(findNestedBoxes(document.body)).toEqual([]);
    expect(screen.queryByText(/renew|local time · .* left/i)).toBeNull();
    expect(screen.getByText(en.owner.extra)).toBeTruthy();
    await userEvent.setup().click(screen.getByText(en.owner.turnOff));
    await waitFor(() =>
      expect(bodyOf(of("DELETE", `${BASE}/e1/delegations/g`)[0])).toEqual({
        expectedRevision: 4,
        expectedProfileRevision: 0,
      }),
    );
    expect(await screen.findByText(en.owner.stopping)).toBeTruthy();
    expect(screen.queryByText(en.owner.turnOff)).toBeNull();
  },
);

it.each(["zh", "en"] as const)(
  "an old reminder link only shows a timer for the pending host decision in %s",
  async (locale) => {
    const copy = (locale === "zh" ? zh : en).owner;
    const { client } = await render(dev(true), {
      locale,
      routes: {
        "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
        [`GET ${BASE}/e1/host-decisions`]: () =>
          json(200, {
            pending: [
              {
                intentId: "review",
                service: "browser.main",
                digest: "digest",
                expiresAt: Date.now() + 60000,
              },
            ],
          }),
        [`GET ${BASE}/e1/delegations`]: () =>
          json(200, {
            delegations: [
              {
                id: "withdrawn",
                conversationId: "c",
                revision: 2,
                revokedAt: T,
                stopPending: true,
              },
            ],
          }),
      },
    });
    expect(await screen.findByText(copy.stopping)).toBeTruthy();
    expect(await screen.findAllByText(/local time · .* left|本地时间.*剩余/)).toHaveLength(1);
    expect(screen.queryByText(/renew|续期/i)).toBeNull();
    expect(screen.queryByText(copy.edit)).toBeNull();
    await act(async () => {
      client.setQueryData(keys.org("o1").deviceOwner("e1", "delegations"), {
        delegations: [
          { id: "withdrawn", conversationId: "c", revision: 2, revokedAt: T, stopPending: false },
        ],
      });
    });
    expect(await screen.findByText(copy.empty)).toBeTruthy();
    expect(screen.queryByText(copy.stopping)).toBeNull();
    expect(calls.filter((c) => c.method !== "GET" && c.url.includes("/delegations"))).toEqual([]);
  },
);

it.each([
  { active: true, oldWork: false, blocked: false },
  { active: false, oldWork: false, blocked: false },
  { active: true, oldWork: true, blocked: true },
  { active: true, oldWork: true, blocked: false },
])(
  "hydrates passive local recovery for a service grant ($active) with old work ($oldWork) and blocked commands ($blocked)",
  async ({ active, oldWork, blocked }) => {
    const eligible = active && !oldWork;
    const device = `${BASE}/e1`;
    const browser = expectNoFirstPaintFetch();
    const status = vi.fn(() =>
      json(200, blocked ? { state: "commandBlocked" } : { state: "eligible", count: 3 }),
    );
    const { html, errors, unmount } = await hydrateRouteWithCache(
      "/devices/e1",
      {
        [`GET ${device}`]: () => json(200, { device: dev(true) }),
        [`GET ${device}/projects`]: () => json(200, { projects: [], base: null, supported: true }),
        [`GET ${HOSTS}`]: () => json(200, { items: [] }),
        ...ownerRoutes(device),
        [`GET ${device}/machine-consents`]: () =>
          json(200, {
            ...machine,
            retirementUnsupported: oldWork,
            consents: [
              {
                kind: "service",
                id: "grant",
                service: "local-agents.agents",
                revision: 1,
                filesDigest: "abc",
                revokedAt: active ? null : T,
              },
            ],
          }),
        [`GET ${device}/local-restart`]: status,
        "GET /api/v1/orgs/o1/extensions": () =>
          json(200, {
            extensions: [
              { plugin: "local-agents", displayName: { en: "Local tools", zh: "本地智能体" } },
            ],
          }),
      },
      {},
    );
    try {
      expect(errors).toEqual([]);
      expect(status).toHaveBeenCalledTimes(active ? 1 : 0);
      expect(browser).toEqual([]);
      expect(html.includes(E.restartPreparation.prepare)).toBe(eligible);
      expect(html.includes(E.restartFlow.commandBlocked)).toBe(blocked);
      expect(screen.queryByRole("button", { name: E.restartPreparation.prepare }) !== null).toBe(
        eligible,
      );
      expect(screen.queryByText(/Apple menu/)).toBeNull();
    } finally {
      unmount();
    }
  },
);
