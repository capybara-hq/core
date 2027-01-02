// The organization settings pages read from the query cache the layout prefetched (web query
// cache spec §3): first paint complete without a browser read, the loading state on an empty
// cache, the gate cases, the failure modes of R5 and the mutations' cache updates.
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import type { OrgSettingsResponse } from "../src/lib/org-settings";
import { bodyOf, json, kernelPage, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { orgSettingsReply } from "./support/org-settings";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { expectNoFirstPaintFetch, type Routes } from "./support/server";
import { NOT_READY } from "./support/shell";
import { expectTimeZoneHydration } from "./support/time-zone-hydration";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const O = "/api/v1/orgs/o1";
const T = "2026-10-19T12:00:00.000Z";
const as = (role: string) => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});
const failing = () => json(500, { error: { code: "internal", message: "x" } });

const MEMBERS = [
  {
    account: { id: "a1", displayName: "Grant", email: null },
    role: "owner",
    joinedAt: T,
    anonymous: false,
  },
  {
    account: { id: "a2", displayName: "Bob", email: "bob@corp.example" },
    role: "member",
    joinedAt: T,
    anonymous: false,
  },
];
const INVITATION = {
  id: "i1",
  orgId: "o1",
  role: "member",
  createdBy: "a1",
  createdAt: T,
  expiresAt: "2026-10-27T00:00:00.000Z",
  acceptedAt: null,
  revokedAt: null,
  status: "pending",
};
const personalApp = (id: string, name: string) => ({
  id,
  slug: id,
  name,
  connector: "mcp",
  endpoint: {},
  auth: { type: "oauth_code", ownership: "personal" },
  status: "active",
  createdAt: T,
  updatedAt: T,
  tools: [],
  credential: { ownership: "personal", status: "missing" },
});
const IDENTITY = {
  source: "fake-im:t1",
  externalId: "u-alice",
  email: "alice@corp.example",
  emailVerified: true,
  displayName: "Alice Wong",
  avatarUrl: null,
  linkedVia: "bind",
  createdAt: T,
};

const ROUTES: Routes = {
  [`GET ${O}/settings`]: () =>
    json(
      200,
      orgSettingsReply({
        settings: { toolSearch: "off", locale: "en", deviceNetwork: { hosts: [] } },
        deployment: {
          deviceNetwork: {
            mode: "open",
            hosts: [],
            sources: { mode: "default", hosts: "default" },
            locked: { mode: false, hosts: false },
          },
        },
        sandboxLimits: { cpu: 2, memoryMb: 4096, source: "deployment" },
        fileLibraryBytes: 1536,
        effectiveNetwork: { mode: "allowlist", hosts: [] },
      }),
    ),
  [`GET ${O}/ui/contributions`]: () => json(200, { items: [] }),
  [`GET ${O}/network-allowances`]: () => json(200, { allowances: [] }),
  [`GET ${O}/members`]: () => json(200, kernelPage(MEMBERS)),
  [`GET ${O}/invitations`]: () => json(200, kernelPage([INVITATION])),
  [`GET ${O}/model-purposes`]: () => json(200, { purposes: [] }),
  [`GET ${O}/models`]: () => json(200, { providers: [] }),
  [`GET ${O}/models/catalog`]: () => json(200, { providers: [] }),
  [`GET ${O}/plugin-installs`]: () => json(200, { installs: [] }),
  [`GET ${O}/extensions`]: () => json(200, { extensions: [] }),
  [`GET ${O}/catalog`]: () => json(200, { items: [] }),
  [`GET ${O}/marketplaces/entries`]: () => json(200, { items: [] }),
  [`GET ${O}/file-previewers`]: () => json(200, { items: [] }),
  [`GET ${O}/ui/arrangement`]: () => json(200, { slots: [] }),
  [`GET ${O}/extension-points`]: () => json(200, { points: [] }),
  [`GET ${O}/service-tokens`]: () => json(200, { tokens: [] }),
  [`GET ${O}/audit`]: () =>
    json(200, { items: [], page: 1, size: 20, total: 0, totalCapped: false, asOf: "0", newer: 0 }),
  [`GET ${O}/audit/actors`]: () => json(200, { accounts: [], tokens: [], truncated: false }),
  [`GET ${O}/connectors`]: () =>
    json(200, {
      connectors: [
        personalApp("c1", "Docs"),
        personalApp("c2", "Wiki"),
        { ...personalApp("c3", "Shared"), auth: { type: "oauth_code", ownership: "shared" } },
      ],
    }),
  [`GET ${O}/connectors/c1`]: () => json(200, { connector: personalApp("c1", "Docs") }),
  [`GET ${O}/connectors/c2`]: () => json(200, { connector: personalApp("c2", "Wiki") }),
  [`GET ${O}/me/tool-grants`]: () => json(200, { grants: [] }),
  "GET /api/v1/me/identities": () => json(200, { identities: [IDENTITY] }),
  "GET /api/v1/auth/sources": () => json(200, { sources: [{ plugin: "fake-im" }] }),
};

/** Lets pending reads and effects run (a read after mount would show up in the calls). */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

/** A client navigation to `path` with an empty cache whose `held` read answers on `release()`. */
async function renderHeld(path: string, held: string, routes: Routes = ROUTES) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const answer = routes[held];
  if (answer === undefined) throw new Error(`no route ${held}`);
  const r = await renderRouteEmptyCache(path, {
    ...routes,
    [held]: async (c) => {
      await gate;
      return answer(c);
    },
  });
  return { ...r, release: () => act(async () => release()) };
}

/** Waits for `name`'s template, then checks it is busy and `text` is not shown yet. */
async function expectLoading(name: string, text: string) {
  await vi.waitFor(() => {
    if (template(name) === null) throw new Error("no page");
  });
  expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
  expect(screen.queryByText(text)).toBeNull();
}

const EXTENSION = {
  plugin: "todo",
  displayName: { zh: "待办", en: "Todo" },
  version: "1.0.0",
  enabled: true,
  available: true,
  configurable: false,
  permissions: [],
  provides: [],
};
const PREVIEWER = {
  plugin: "todo",
  id: "md",
  title: { zh: "Markdown", en: "Markdown" },
  accepts: { extensions: ["md"] },
  position: 0,
  disabled: false,
};

const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const noAccess = () => template("StatusPage")?.getAttribute("data-kind") === "no-access";

beforeEach(() => resetNavigation("/settings/organization"));
afterEach(cleanup);

describe("first paint comes from the hydrated cache (no browser read)", () => {
  it("hydrates the organization time zone with the browser's list", async () => {
    await expectTimeZoneHydration("/settings/organization", ROUTES, "UTC");
  });

  it("/settings/organization and /settings/sandbox: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/settings/organization", ROUTES);
    expect(
      screen.getByRole("radio", { name: new RegExp(`^${en.orgSettings.toolSearch.off}`) }),
    ).toHaveProperty("checked", true);
    expect(screen.getByText("1.5 KB")).toBeTruthy();
    await settle();
    cleanup();
    await renderRouteWithCache("/settings/sandbox", ROUTES);
    expect(screen.getByText(en.orgSettings.deviceNetwork.blocked)).toBeTruthy();
    expect(screen.getByText(en.orgSettings.limits.title)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it.each([
    ["/settings/organization", en.orgSettings.toolSearch.offHint],
    ["/settings/sandbox", en.orgSettings.deviceNetwork.blocked],
  ])("%s: an empty cache shows the template's loading state, then the data", async (path, text) => {
    const { release } = await renderHeld(path, `GET ${O}/settings`);
    await expectLoading("SettingsPage", text);
    await release();
    expect(await screen.findByText(text)).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it.each([
    // the radio cards of tool search, and the compaction section's follow checkbox, its switch
    // and the idle compaction switch (its numbers are plain fields), the external sharing, prompt
    // suggestion and members' channel switches, the prompt cache section's follow checkbox and
    // switch, both loop detection switches, and the storage usage text for admins
    [
      "/settings/organization",
      `GET ${O}/settings`,
      { radios: 1, kv: 0, items: 0, switches: 8, groups: 0, hints: 1 },
    ],
    // the organization policy selector, the access summary and the
    // resources' key-value
    [
      "/settings/sandbox",
      `GET ${O}/settings`,
      { radios: 1, kv: 2, items: 0, switches: 0, groups: 0, hints: 0 },
    ],
    // the purposes tab: the kernel's eleven purposes, each its own section over its model select
    [
      "/capabilities/models?tab=purposes",
      `GET ${O}/model-purposes`,
      { radios: 0, kv: 0, items: 0, switches: 0, groups: 0, hints: 0 },
    ],
  ] as const)(
    "%s: the loading state draws the page's static shapes (Q6)",
    async (path, held, shapes) => {
      const { release } = await renderHeld(path, held);
      await vi.waitFor(() => {
        if (document.querySelector("[aria-busy='true']") === null) throw new Error("not loading");
      });
      expect(document.querySelectorAll('[data-part="loading-radios"]')).toHaveLength(shapes.radios);
      expect(document.querySelectorAll('[data-part="loading-key-value"]')).toHaveLength(shapes.kv);
      expect(
        document.querySelectorAll(
          '[data-part="loading-item-list"] > [data-part="loading-item-row"]',
        ),
      ).toHaveLength(shapes.items);
      expect(document.querySelectorAll('[data-box="block"][style*="32px"]')).toHaveLength(
        shapes.switches,
      );
      // extensions: each group's hint line and permission rows; plugins: each item's components
      expect(
        document.querySelectorAll(
          '[data-part="loading-item-group"] > [data-part="loading-item-row"]',
        ),
      ).toHaveLength(shapes.groups);
      expect(
        // the hint is Text variant="prose": its slot is at the prose-small line (the body size)
        document.querySelectorAll(
          '.cb-form-section-fields > [data-part="skeleton-text"][data-size="body"]',
        ),
      ).toHaveLength(shapes.hints);
      await release();
      await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
    },
  );

  it("/settings/organization: a member's loading tool search has the read-only note's slot, an owner's none", async () => {
    const card = () =>
      document.querySelector('[data-part="loading-radios"]')?.parentElement?.lastElementChild;
    const held = async (me?: ReturnType<typeof as>) => {
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      await renderRouteEmptyCache(
        "/settings/organization",
        {
          ...ROUTES,
          [`GET ${O}/settings`]: async (c) => {
            await gate;
            return (ROUTES[`GET ${O}/settings`] as NonNullable<Routes[string]>)(c);
          },
        },
        me ? { me } : {},
      );
      await vi.waitFor(() => {
        if (document.querySelector('[data-part="loading-radios"]') === null) throw new Error("no");
      });
      return () => act(async () => release());
    };
    const r1 = await held(as("member"));
    expect(card()?.getAttribute("data-size")).toBe("small");
    expect(screen.queryByRole("heading", { name: en.orgSettings.fileLibraryStorage })).toBeNull();
    await r1();
    cleanup();
    const r2 = await held();
    expect(card()?.getAttribute("data-part")).toBe("loading-radios");
    await r2();
  });

  it("/settings/organization: the loading page shows file storage for admins and the danger zone for owners", async () => {
    const loading = async (me: ReturnType<typeof as>) => {
      await renderRouteEmptyCache(
        "/settings/organization",
        { ...ROUTES, [`GET ${O}/settings`]: () => new Promise<Response>(() => {}) },
        { me },
      );
      await vi.waitFor(() => {
        if (document.querySelector('[data-part="loading-radios"]') === null) throw new Error("no");
      });
    };
    await loading(as("owner"));
    expect(document.querySelectorAll('[data-part="form-section"]')).toHaveLength(13);
    const retention = screen.getByRole("heading", { name: en.retention.title }).closest("section");
    expect(retention?.querySelectorAll('[data-part="loading-field"]')).toHaveLength(3);
    expect(screen.getByRole("heading", { name: en.modelBudgets.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.orgSettings.toolSearch.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.orgSettings.timeZone.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.orgSettings.platformTool.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.compaction.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.loopDetection.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.promptSuggestions.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.promptCache.title })).toBeTruthy();
    expect(screen.getByRole("heading", { name: en.orgSettings.fileLibraryStorage })).toBeTruthy();
    expect(document.querySelectorAll('[data-part="danger-zone"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: en.orgLifecycle.delete.action })).toBeTruthy();
    // one busy announcement for the page (the sections do not announce)
    const page = template("SettingsPage") as HTMLElement;
    expect(page.querySelectorAll('[role="status"]')).toHaveLength(1);
    cleanup();
    await loading(as("admin"));
    expect(screen.getByRole("heading", { name: en.orgSettings.fileLibraryStorage })).toBeTruthy();
    expect(document.querySelectorAll('[data-part="danger-zone"]')).toHaveLength(0);
  });

  it("/settings/organization: a failed read is the error state; retry reads it again", async () => {
    let fail = true;
    const answer = ROUTES[`GET ${O}/settings`] as NonNullable<Routes[string]>;
    const routes: Routes = {
      ...ROUTES,
      [`GET ${O}/settings`]: (c) => (fail ? failing() : answer(c)),
    };
    const calls = stubApi(routes);
    await renderRouteWithCache("/settings/organization", routes);
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("maintenance");
    await settle();
    expect(calls).toEqual([]);
    fail = false;
    await userEvent.setup().click(screen.getByRole("button", { name: en.errors.page.retry }));
    expect(await screen.findByText(en.orgSettings.toolSearch.offHint)).toBeTruthy();
  });

  it("saving the sandbox settings writes the answer into the cache the general page shares (no read)", async () => {
    const calls = stubApi({
      ...ROUTES,
      [`PATCH ${O}/settings`]: (c) =>
        json(
          200,
          orgSettingsReply({
            settings: { toolSearch: "off", locale: "en", ...(bodyOf(c) as object) },
            sandboxLimits: { cpu: 3, memoryMb: 8192, source: "override" },
            effectiveNetwork: { mode: "allowlist", hosts: ["example.com"] },
          }),
        ),
    });
    const { client } = await renderRouteWithCache("/settings/sandbox", ROUTES);
    const user = userEvent.setup();
    const tools = (
      await screen.findByRole("heading", { name: en.orgSettings.deviceNetwork.title })
    ).closest("section") as HTMLElement;
    await user.click(within(tools).getByRole("textbox"));
    await user.paste("example.com");
    const row = screen.getByRole("region", { name: "Pending changes" });
    await user.click(within(row).getByRole("button", { name: en.orgSettings.save }));
    expect(await screen.findByText(en.sandboxSettings.saved)).toBeTruthy();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`PATCH ${O}/settings`]);
    const cached = client.getQueryData<OrgSettingsResponse>(["org", "o1", "orgSettings"]);
    expect(cached?.settings).toMatchObject({ deviceNetwork: { hosts: ["example.com"] } });
    expect(cached?.sandboxLimits).toEqual({ cpu: 3, memoryMb: 8192, source: "override" });
    expect(cached?.effectiveNetwork).toEqual({ mode: "allowlist", hosts: ["example.com"] });
    expect(cached?.fileLibraryBytes).toBe(1536);
  });

  it("/settings/members: a first render from the hydrated cache makes no browser read (members and, for an admin, the invitations)", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/settings/members", ROUTES);
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(screen.getByText(en.members.invitations.status.pending)).toBeTruthy();
    expect(calls.map((c) => c.url)).toContain(`${O}/invitations?page=1&size=20`);
    await settle();
    expect(browser).toEqual([]);
  });

  it("/settings/members: a member reads no invitations", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/settings/members", ROUTES, { me: as("member") });
    expect(screen.getByText("Bob")).toBeTruthy();
    expect(calls.some((c) => c.url.startsWith(`${O}/invitations`))).toBe(false);
    expect(screen.queryByText(en.members.invitations.title)).toBeNull();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/settings/members: invitations the kernel fails draw the table's error; retry reads them in the browser", async () => {
    let fail = true;
    const answer = ROUTES[`GET ${O}/invitations`] as NonNullable<Routes[string]>;
    const routes: Routes = {
      ...ROUTES,
      [`GET ${O}/invitations`]: (c) => (fail ? failing() : answer(c)),
    };
    const browser = stubApi(routes);
    await renderRouteWithCache("/settings/members", routes);
    expect(screen.getByText("Bob")).toBeTruthy();
    await settle();
    // the hydrated error is not read again on mount
    expect(browser).toEqual([]);
    fail = false;
    await userEvent.setup().click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText(en.members.invitations.status.pending)).toBeTruthy();
    expect(browser.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${O}/invitations?page=1&size=20`,
    ]);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("/settings/members: a failing member list is the error state, not an empty page", async () => {
    stubApi(ROUTES);
    await renderRouteWithCache("/settings/members", { ...ROUTES, [`GET ${O}/members`]: failing });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("maintenance");
    expect(screen.queryByText("Bob")).toBeNull();
  });

  it("/settings/members: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld("/settings/members", `GET ${O}/members`);
    await expectLoading("SettingsPage", "Bob");
    await release();
    expect(await screen.findByText("Bob")).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/capabilities/models: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/capabilities/models", ROUTES);
    // the 模型 tab (the default) of an org with no providers
    expect(screen.getByText(en.orgCapability.models.none)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it.each([
    ["/capabilities/models", `GET ${O}/model-purposes`, en.orgCapability.models.none],
    ["/capabilities/models", `GET ${O}/models`, en.orgCapability.models.none],
    ["/capabilities/models", `GET ${O}/models/catalog`, en.orgCapability.models.none],
    ["/capabilities/models?tab=purposes", `GET ${O}/models/catalog`, en.models.org.pageDescription],
  ])(
    "%s: an empty cache shows the template's loading state, then the data (held: %s)",
    async (path, held, text) => {
      const { release } = await renderHeld(path, held);
      await vi.waitFor(() => {
        if (template("SettingsPage") === null) throw new Error("no page");
      });
      expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
      await release();
      await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
      expect(screen.getByText(text)).toBeTruthy();
    },
  );

  it("/capabilities/models?tab=purposes: the purposes load as the kernel's eleven sections", async () => {
    const { release } = await renderHeld(
      "/capabilities/models?tab=purposes",
      `GET ${O}/model-purposes`,
    );
    await vi.waitFor(() => {
      if (document.querySelector("[aria-busy='true']") === null) throw new Error("not loading");
    });
    expect(document.querySelectorAll(".cb-form-section")).toHaveLength(11);
    // the tab's description is real while the purposes load
    expect(screen.getByText(en.models.org.pageDescription)).toBeTruthy();
    await release();
  });

  it("/settings/tokens: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/settings/tokens", ROUTES);
    expect(screen.getByText(en.tokens.empty)).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/settings/tokens: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld("/settings/tokens", `GET ${O}/service-tokens`);
    await expectLoading("SettingsPage", en.tokens.empty);
    await release();
    expect(await screen.findByText(en.tokens.empty)).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/plugins/extensions: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/plugins/extensions", {
      ...ROUTES,
      [`GET ${O}/extensions`]: () => json(200, { extensions: [EXTENSION] }),
    });
    expect(screen.getByRole("link", { name: /Todo/ })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  const APPEARANCE: Routes = {
    ...ROUTES,
    [`GET ${O}/themes`]: () =>
      json(200, { themes: [], resolved: null, org: { id: null, personal: "allowed" } }),
    [`GET ${O}/components?kind=theme`]: () => json(200, { components: [] }),
    "GET /api/v1/platform/theme": () => json(200, null),
  };

  it("/capabilities/file-previews: previewers come from the hydrated cache", async () => {
    resetNavigation("/capabilities/file-previews");
    const browser = expectNoFirstPaintFetch();
    await renderRouteWithCache("/capabilities/file-previews", {
      ...APPEARANCE,
      [`GET ${O}/file-previewers`]: () => json(200, { items: [PREVIEWER] }),
    });
    expect(screen.getByRole("switch", { name: /Markdown/ })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("/settings/appearance: reads no file previewers", async () => {
    resetNavigation("/settings/appearance");
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache("/settings/appearance", APPEARANCE);
    expect(screen.getByRole("heading", { name: en.appearance.title, level: 1 })).toBeTruthy();
    expect([...calls, ...browser].some((call) => call.url === `${O}/file-previewers`)).toBe(false);
  });

  it("/plugins: an empty cache shows the template's loading state, then the data", async () => {
    const { release } = await renderHeld("/plugins", `GET ${O}/catalog`);
    await expectLoading("ListPage", en.plugins.empty);
    await release();
    expect(await screen.findByText(en.plugins.empty)).toBeTruthy();
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
  });

  it("/plugins/extensions/[name]: turning an extension off writes it into the cache and invalidates what it brings", async () => {
    resetNavigation("/plugins/extensions/todo");
    const routes: Routes = {
      ...ROUTES,
      [`GET ${O}/extensions`]: () => json(200, { extensions: [EXTENSION] }),
    };
    const calls = stubApi({
      ...routes,
      [`GET ${O}/readiness`]: () =>
        json(200, {
          modelProvider: "ready",
          orgFixableProviders: [],
          unusableProviders: [],
          agents: 1,
        }),
      [`PUT ${O}/extensions/todo`]: () =>
        json(200, { extension: { ...EXTENSION, enabled: false } }),
    });
    const { client } = await renderRouteWithCache("/plugins/extensions/todo", routes);
    // the models and purposes are cached (as after a visit to /capabilities/models)
    client.setQueryData(["org", "o1", "models"], { providers: [] });
    client.setQueryData(["org", "o1", "orgPurposes"], { purposes: [] });
    const user = userEvent.setup();
    const sw = screen.getByRole("switch", {
      name: en.plugins.extensionTab.status.switchLabel.replace("{name}", "Todo"),
    });
    await user.click(sw);
    // switching off asks first (extension switch spec 2026-12-02 §3.4)
    const ask = await screen.findByRole("dialog");
    expect(within(ask).getByText(en.extensions.switchOff.body)).toBeTruthy();
    await user.click(within(ask).getByRole("button", { name: en.extensions.switchOff.confirm }));
    await vi.waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByText(en.plugins.extensionTab.stopped)).toBeTruthy();
    // the list is not read again (the answer is the extension); the shown readiness is, and the
    // cached models and purposes are stale
    const urls = calls.map((c) => `${c.method} ${c.url}`);
    expect(urls[0]).toBe(`PUT ${O}/extensions/todo`);
    expect(urls).toContain(`GET ${O}/readiness`);
    expect(urls).not.toContain(`GET ${O}/extensions`);
    expect(client.getQueryState(["org", "o1", "models"])?.isInvalidated).toBe(true);
    expect(client.getQueryState(["org", "o1", "orgPurposes"])?.isInvalidated).toBe(true);
  });
});

/** The pages that read through the query cache: path, the role they need, whether a setup step. */
const ROUTE_GATES: [string, "member" | "admin", boolean][] = [
  // the org settings render in the setup frame (#1226)
  ["/settings/organization", "member", true],
  ["/settings/sandbox", "member", true],
  ["/settings/members", "member", true],
  ["/capabilities/models", "admin", true],
  // a setup step since the 2026-11-07 acceptance: connecting a channel needs its extension on;
  // the Plugins surface is the org admin's (org usability spec)
  // members read the plugins list (workspace nav spec §4.2)
  ["/plugins", "member", true],
  ["/settings/tokens", "admin", true],
  ["/settings/audit", "admin", true],
];

describe("the org settings in the setup frame (#1226)", () => {
  it("open in the setup frame with their sub-nav; automations are disabled with the reason", async () => {
    await renderRouteWithCache("/settings/audit", ROUTES, { readiness: NOT_READY });
    await settle();
    expect(router.replace).not.toHaveBeenCalled();
    const nav = screen.getByRole("navigation", { name: "Settings navigation" });
    expect(within(nav).getByRole("link", { name: en.connections.nav.general })).toBeTruthy();
    expect(
      within(nav).getByRole("link", { name: en.connections.nav.security }).getAttribute("href"),
    ).toBe("/settings/security");
    const automations = within(nav).getByRole("link", {
      name: `${en.connections.nav.automations}, ${en.connections.nav.automationsNeedAgent}`,
    });
    expect(automations.getAttribute("aria-disabled")).toBe("true");
    expect(automations.hasAttribute("href")).toBe(false);
  });
});

describe("the gates", () => {
  const restrictedSettings = [
    ["appearance", en.appearance.title, "member"],
    ["sandbox", en.sandboxSettings.title, "member"],
    ["members", en.members.title, "member"],
    ["navigation", en.navSettings.title, "admin"],
    ["tokens", en.tokens.title, "admin"],
    ["shares", en.shares.list.title, "admin"],
    ["security", en.orgSecurity.title, "admin"],
    ["automations", en.automationSettings.title, "admin"],
  ] as const;

  it.each(restrictedSettings)(
    "names the restricted %s page without loading it",
    async (page, title, min) => {
      const path = `/settings/${page}`;
      resetNavigation(path);
      const browser = stubApi(ROUTES);
      const { calls } = await renderRouteWithCache(path, ROUTES, {
        locale: "en",
        me: as(min === "admin" ? "member" : "guest"),
      });
      expect(noAccess()).toBe(true);
      expect(screen.getByRole("heading", { level: 1, name: title })).toBeTruthy();
      const reason = en.roles.noAccess.description
        .replace("{page}", title)
        .replace("{role}", en.roles.need[min]);
      expect(screen.getByText(reason)).toBeTruthy();
      expect(new Set([...calls, ...browser].map((c) => c.url))).toEqual(
        new Set(["/api/v1/me", `${O}/readiness`]),
      );
    },
  );

  it.each(ROUTE_GATES)(
    "%s: below its role no access and nothing read; no org renders nothing; setup",
    async (path, min, step) => {
      const denied = min === "admin" ? as("member") : as("guest");
      const r = await renderRouteWithCache(path, ROUTES, { me: denied });
      expect(new Set(r.calls.map((c) => c.url))).toEqual(new Set(["/api/v1/me", `${O}/readiness`]));
      expect(noAccess()).toBe(true);
      cleanup();
      const none = await renderRouteWithCache(path, ROUTES, { me: { ...ME, currentOrgId: null } });
      expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
      expect(document.body.textContent).toBe("");
      cleanup();
      await renderRouteWithCache(path, ROUTES, { readiness: NOT_READY });
      if (step) {
        expect(template("StatusPage")).toBeNull();
        expect(document.querySelector("h1")).not.toBeNull();
        await settle();
        expect(router.replace).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
      }
    },
  );
});
