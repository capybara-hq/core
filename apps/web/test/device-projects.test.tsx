import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { ownerRoutes } from "./support/owner";
import { preloadRoute, renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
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
const P = en.devices.projects;

const sandbox = (over: Record<string, unknown> = {}) => ({
  network: "open",
  networkCeiling: "open",
  hosts: [],
  ownNetwork: null,
  allowedDomains: [],
  outsideSandbox: false,
  layer: { network: null, outsideSandbox: "provider" },
  pendingNextUse: false,
  pendingFilesReset: false,
  recent: [],
  ...over,
});
const cloud = (over: Record<string, unknown> = {}) => ({
  id: "e1",
  name: "Build box",
  isDefault: true,
  ownerKind: "personal",
  dialIn: false,
  provider: { id: "sandbox-docker", displayName: null, declarations: { owner: false } },
  available: true,
  report: null,
  online: null,
  machine: null,
  network: null,
  filesLost: false,
  instance: null,
  limits: {
    cpu: 2,
    memoryMb: 2048,
    diskMb: 10240,
  },
  sandbox: sandbox(),
  keepAwake: over.dialIn === true ? "while-busy" : null,
  createdAt: T,
  ...over,
});
const local = (over: Record<string, unknown> = {}) =>
  cloud({
    name: "Laptop",
    dialIn: true,
    provider: { id: "@local", displayName: null, declarations: { owner: true } },
    online: true,
    machine: {
      id: "m1",
      name: "grant-mbp",
      os: "darwin",
      programVersion: "0.5.0",
      lastSeenAt: T,
    },
    network: { features: ["policyOpId", "projects"], policy: { mode: "auto", allowedDomains: [] } },
    sandbox: sandbox({
      ownNetwork: "open",
      outsideSandbox: true,
      layer: { network: null, outsideSandbox: null },
    }),
    ...over,
  });

const project = (name: string, path: string) => ({ name, path, createdAt: T });
const projectList = (over: Record<string, unknown> = {}) => ({
  projects: [project("api", "/workspace/api"), project("web", "/workspace/web")],
  base: "/workspace",
  supported: true,
  ...over,
});

const routes = (device: unknown, list: unknown = projectList()) => ({
  [`GET ${BASE}/e1`]: () => json(200, { device }),
  [`GET ${PROJECTS}`]: () => json(200, list),
  ...ownerRoutes(`${BASE}/e1`),
  [`GET ${BASE}/e1/private-hosts`]: () => json(200, { items: [] }),
});
// Drains the effects and promise callbacks already queued: a fetch a render starts is issued
// synchronously, so "nothing was fetched" needs no timer, only the queue emptied.
const settle = async () => {
  await act(async () => {});
  await act(async () => {});
};
const renderDetail = (opts: Parameters<typeof renderRouteWithCache>[2] = {}) =>
  renderRouteWithCache("/devices/e1", lastStubRoutes(), opts);
/** The device page's Projects tab. */
const openProjects = async () => {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("tab", { name: E.detail.tabProjects }));
  return user;
};
const projectsSection = () =>
  screen.findByRole("region", { name: P.title }) as Promise<HTMLElement>;
const gets = (calls: Call[], url: string) =>
  calls.filter((c) => c.method === "GET" && c.url.split("?")[0] === url).length;

beforeAll(() => preloadRoute("/devices/e1"));
beforeEach(() => resetNavigation("/devices/e1"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the projects read", () => {
  it("概览 holds no projects: they live on the 项目 tab", async () => {
    stubApi(routes(cloud()));
    await renderDetail();
    await screen.findByRole("tab", { name: E.detail.tabOverview });
    expect(screen.queryByRole("region", { name: P.title })).toBeNull();
  });

  it("first render from the hydrated cache makes no browser read (projects prefetched)", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/devices/e1", routes(cloud()));
    await openProjects();
    expect(await screen.findByText("api")).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("an empty cache reads the device and its projects, never the candidates", async () => {
    const { calls } = await renderRouteEmptyCache("/devices/e1", {
      ...routes(cloud()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
    });
    // the loading frame's tabs do nothing: wait for the device first
    await screen.findByRole("heading", { level: 1, name: "Build box" });
    await openProjects();
    expect(await screen.findByText("api")).toBeTruthy();
    await settle();
    expect(gets(calls, PROJECTS)).toBe(1);
    expect(gets(calls, `${PROJECTS}/candidates`)).toBe(0);
  });
});

describe("the 项目 tab", () => {
  it("lists the projects with 移除 each; the candidates are not read on page load", async () => {
    const calls = stubApi(routes(cloud()));
    await renderDetail();
    await openProjects();
    const section = await projectsSection();
    expect(within(section).getByText("api")).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Remove project api" })).toBeTruthy();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    await settle();
    expect(gets(calls, `${PROJECTS}/candidates`)).toBe(0);
  });

  it("adding sends the typed relative path (the base prefix is fixed) and refreshes the list", async () => {
    let added = false;
    const calls = stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}`]: () =>
        json(
          200,
          added
            ? projectList({
                projects: [...projectList().projects, project("app", "/workspace/src/app")],
              })
            : projectList(),
        ),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
      [`POST ${PROJECTS}`]: () => {
        added = true;
        return json(201, { project: project("app", "/workspace/src/app") });
      },
    });
    await renderDetail();
    const user = await openProjects();
    await user.click(within(await projectsSection()).getByRole("button", { name: P.add }));
    const dialog = await screen.findByRole("dialog", { name: P.addTitle });
    // the base is shown, never typed
    expect(within(dialog).getByText("/workspace/")).toBeTruthy();
    const path = within(dialog).getByRole("textbox", { name: P.pathLabel });
    await user.type(path, "src/app");
    // the name defaults to the last segment
    expect(
      (
        within(dialog).getByRole("textbox", {
          name: new RegExp(`^${P.nameLabel}`),
        }) as HTMLInputElement
      ).placeholder,
    ).toBe("app");
    const before = gets(calls, PROJECTS);
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ path: "src/app" });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // the add invalidates the list
    await vi.waitFor(() => expect(gets(calls, PROJECTS)).toBeGreaterThan(before));
    expect(await within(await projectsSection()).findByText("/workspace/src/app")).toBeTruthy();
  });

  it("the candidates are read only when the form opens, and picking one fills it", async () => {
    const calls = stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, {
          candidates: [
            { path: "/workspace/repo", relativePath: "repo", suggestedName: "repo" },
            { path: "/workspace/repo/pkg", relativePath: "repo/pkg", suggestedName: "pkg" },
          ],
          base: "/workspace",
          supported: true,
        }),
      [`POST ${PROJECTS}`]: () => json(201, { project: project("pkg", "/workspace/repo/pkg") }),
    });
    await renderDetail();
    const user = await openProjects();
    await settle();
    expect(gets(calls, `${PROJECTS}/candidates`)).toBe(0);
    await user.click(within(await projectsSection()).getByRole("button", { name: P.add }));
    const dialog = await screen.findByRole("dialog", { name: P.addTitle });
    await user.click(
      await within(dialog).findByRole("button", { name: "Use /workspace/repo/pkg" }),
    );
    // the dialog with its candidate list, over the settings section: never a box in a box
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(gets(calls, `${PROJECTS}/candidates`)).toBe(1);
    expect(
      (within(dialog).getByRole("textbox", { name: P.pathLabel }) as HTMLInputElement).value,
    ).toBe("repo/pkg");
    expect(
      (
        within(dialog).getByRole("textbox", {
          name: new RegExp(`^${P.nameLabel}`),
        }) as HTMLInputElement
      ).value,
    ).toBe("pkg");
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      path: "repo/pkg",
      name: "pkg",
    });
  });

  it("a refusal renders inline under the field and the list is unchanged", async () => {
    const calls = stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
      [`POST ${PROJECTS}`]: () =>
        json(422, {
          error: { code: "device.project_path_missing", message: "No such directory: nope" },
        }),
    });
    await renderDetail();
    const user = await openProjects();
    await user.click(within(await projectsSection()).getByRole("button", { name: P.add }));
    const dialog = await screen.findByRole("dialog", { name: P.addTitle });
    const path = within(dialog).getByRole("textbox", { name: P.pathLabel });
    await user.type(path, "nope");
    const before = gets(calls, PROJECTS);
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    // under the path field, in the reader's language, mapped from the code
    await vi.waitFor(() => expect(path.getAttribute("aria-describedby") ?? "").not.toBe(""));
    expect(await within(dialog).findByText(en.errors.device.project_path_missing)).toBeTruthy();
    expect(path.getAttribute("aria-invalid")).toBe("true");
    // the dialog stays, the list is not read again
    expect(screen.getByRole("dialog", { name: P.addTitle })).toBeTruthy();
    expect(gets(calls, PROJECTS)).toBe(before);
  });

  it("a machine's refusal shows its own reason; the project reach has no copy left", async () => {
    stubApi({
      ...routes(local()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
      [`POST ${PROJECTS}`]: () =>
        json(422, {
          error: {
            code: "device.project_refused",
            message: "Inside the device program's state",
            details: [{ reason: { en: "Inside the device program's state" } }],
          },
        }),
    });
    await renderDetail();
    const user = await openProjects();
    await user.click(within(await projectsSection()).getByRole("button", { name: P.add }));
    const dialog = await screen.findByRole("dialog", { name: P.addTitle });
    const path = within(dialog).getByRole("textbox", { name: P.pathLabel });
    await user.type(path, "state");
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    expect(await within(dialog).findByText("Inside the device program's state")).toBeTruthy();
    expect(path.getAttribute("aria-invalid")).toBe("true");
    // the kernel still emits project_outside_mode for devices without an owner until phase 4
    // (device model simplification §7), so its message stays
    expect("project_outside_mode" in en.errors.device).toBe(true);
  });

  it("a name refusal lands under the name field", async () => {
    stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
      [`POST ${PROJECTS}`]: () =>
        json(409, { error: { code: "device.project_name_taken", message: "taken" } }),
    });
    await renderDetail();
    const user = await openProjects();
    await user.click(within(await projectsSection()).getByRole("button", { name: P.add }));
    const dialog = await screen.findByRole("dialog", { name: P.addTitle });
    await user.type(within(dialog).getByRole("textbox", { name: P.pathLabel }), "api2");
    const name = within(dialog).getByRole("textbox", { name: new RegExp(`^${P.nameLabel}`) });
    await user.type(name, "api");
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    expect(await within(dialog).findByText(en.errors.device.project_name_taken)).toBeTruthy();
    expect(name.getAttribute("aria-invalid")).toBe("true");
  });

  it("a validation refusal lands under the field its detail names, in the reader's language", async () => {
    let field = "name";
    stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
      [`POST ${PROJECTS}`]: () =>
        json(400, {
          error: {
            code: "validation_failed",
            message: "Request validation failed",
            details: [{ path: field, message: "server text" }],
          },
        }),
    });
    await renderDetail();
    const user = await openProjects();
    await user.click(within(await projectsSection()).getByRole("button", { name: P.add }));
    const dialog = await screen.findByRole("dialog", { name: P.addTitle });
    const path = within(dialog).getByRole("textbox", { name: P.pathLabel });
    const name = within(dialog).getByRole("textbox", { name: new RegExp(`^${P.nameLabel}`) });
    await user.type(path, "app");
    await user.type(name, "bad");
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    expect(await within(dialog).findByText(en.errors.device.project_name_invalid)).toBeTruthy();
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(path.getAttribute("aria-invalid")).not.toBe("true");
    field = "path";
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    expect(
      await within(dialog).findByText(P.pathInvalid.replace("{prefix}", "/workspace/")),
    ).toBeTruthy();
    expect(path.getAttribute("aria-invalid")).toBe("true");
    expect(within(dialog).queryByText("server text")).toBeNull();
  });

  it("an absolute path is hinted before submitting, and nothing is sent", async () => {
    const calls = stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
      [`POST ${PROJECTS}`]: () => json(201, { project: project("app", "/workspace/app") }),
    });
    await renderDetail();
    const user = await openProjects();
    await user.click(within(await projectsSection()).getByRole("button", { name: P.add }));
    const dialog = await screen.findByRole("dialog", { name: P.addTitle });
    const path = within(dialog).getByRole("textbox", { name: P.pathLabel });
    await user.type(path, "/workspace/app");
    const hint = P.pathAbsolute.replace("{prefix}", "/workspace/");
    expect(await within(dialog).findByText(hint)).toBeTruthy();
    expect(path.getAttribute("aria-invalid")).toBe("true");
    await user.click(within(dialog).getByRole("button", { name: P.addSubmit }));
    await settle();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("the prefix is the base the kernel returns (a provider-reported home), never a guess", async () => {
    const calls = stubApi({
      ...routes(local(), projectList({ base: "/Users/grant", projects: [] })),
      [`POST ${PROJECTS}`]: () => json(201, { project: project("app", "/Users/grant/app") }),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/Users/grant", supported: true }),
    });
    await renderDetail({ locale: "zh" });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: zh.devices.detail.tabProjects }));
    const section = (await screen.findByRole("region", {
      name: zh.devices.projects.title,
    })) as HTMLElement;
    await user.click(within(section).getByRole("button", { name: zh.devices.projects.add }));
    const dialog = await screen.findByRole("dialog", { name: zh.devices.projects.addTitle });
    expect(within(dialog).getByText("/Users/grant/")).toBeTruthy();
    expect(within(dialog).queryByText("~/")).toBeNull();
    await user.type(within(dialog).getAllByRole("textbox")[0] as HTMLElement, "app");
    expect(dialog.textContent).toContain("/Users/grant/app");
    await user.click(within(dialog).getByRole("button", { name: zh.devices.projects.addSubmit }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
        path: "app",
        confirmedPath: "/Users/grant/app",
      }),
    );
  });

  it("a device without project support explains why and offers no form", async () => {
    stubApi(routes(local(), projectList({ projects: [], supported: false })));
    await renderDetail();
    await openProjects();
    const section = await projectsSection();
    expect(within(section).getByText(P.unsupported)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: P.add })).toBeNull();
  });

  it("a cloud device without project support says the same", async () => {
    stubApi(routes(cloud(), projectList({ projects: [], supported: false })));
    await renderDetail();
    await openProjects();
    const section = await projectsSection();
    expect(within(section).getByText(P.unsupported)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: P.add })).toBeNull();
  });

  it("removing asks first, then deletes and invalidates the list", async () => {
    let removed = false;
    const calls = stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}`]: () =>
        json(
          200,
          removed ? projectList({ projects: [project("web", "/workspace/web")] }) : projectList(),
        ),
      [`DELETE ${PROJECTS}/api`]: () => {
        removed = true;
        return new Response(null, { status: 204 });
      },
    });
    await renderDetail();
    const user = await openProjects();
    await user.click(
      within(await projectsSection()).getByRole("button", { name: "Remove project api" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Remove project api?" });
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: P.removeSubmit }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await vi.waitFor(() =>
      expect(within(screen.getByRole("region", { name: P.title })).queryByText("api")).toBeNull(),
    );
  });

  it("adding and removing invalidate the device's permission previews, never the suggestions", async () => {
    const calls = stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}/candidates`]: () =>
        json(200, { candidates: [], base: "/workspace", supported: true }),
      [`POST ${PROJECTS}`]: () => json(201, { project: project("app", "/workspace/src/app") }),
      [`DELETE ${PROJECTS}/api`]: () => new Response(null, { status: 204 }),
    });
    const { client } = await renderDetail();
    const k = keys.org("o1");
    // a preview of each project and of the device itself, cached by the composer
    const previews = [k.permissionPreview("e1", "api"), k.permissionPreview("e1")];
    const other = k.permissionPreview("e2", "api");
    for (const key of [...previews, other]) client.setQueryData(key, { cached: true });
    const user = await openProjects();
    const section = await projectsSection();
    await user.click(within(section).getByRole("button", { name: "Remove project api" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove project api?" });
    await user.click(within(dialog).getByRole("button", { name: P.removeSubmit }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    await vi.waitFor(() =>
      expect(previews.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true]),
    );
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    // the add does the same; the candidates were read once, by the form, never by the add
    for (const key of previews) client.setQueryData(key, { cached: true });
    await user.click(within(section).getByRole("button", { name: P.add }));
    const form = await screen.findByRole("dialog", { name: P.addTitle });
    await user.type(within(form).getByRole("textbox", { name: P.pathLabel }), "src/app");
    await user.click(within(form).getByRole("button", { name: P.addSubmit }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    await vi.waitFor(() =>
      expect(previews.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true]),
    );
    await settle();
    expect(gets(calls, `${PROJECTS}/candidates`)).toBe(1);
  });

  it("a projects read the kernel refuses draws nothing of the section", async () => {
    stubApi({
      ...routes(cloud()),
      [`GET ${PROJECTS}`]: () => json(404, { error: { code: "device.not_found", message: "no" } }),
    });
    await renderDetail();
    await openProjects();
    await settle();
    expect(screen.queryByRole("region", { name: P.title })).toBeNull();
  });
});

it("reconfirms only the exact path shown on an unconfirmed owner project", async () => {
  const calls = stubApi({
    ...routes(
      local(),
      projectList({ projects: [{ ...project("app", "/Users/me/app"), needsConfirmation: true }] }),
    ),
    [`POST ${PROJECTS}/confirm`]: () => json(201, {}),
  });
  await renderDetail();
  const user = await openProjects();
  expect((await projectsSection()).textContent).toContain("/Users/me/app");
  await user.click(await screen.findByRole("button", { name: P.reconfirm }));
  await vi.waitFor(() =>
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      name: "app",
      path: "/Users/me/app",
    }),
  );
});
