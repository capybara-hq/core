import {
  describeMixedSection,
  describeNestedBox,
  findMixedSections,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { SLACK_API_URL, SLACK_DIRECTORY, SLACK_PROVIDES } from "./support/slack-extension";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const navigateBrowser = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/browser", () => ({ navigateBrowser }));

beforeEach(() => window.history.replaceState(null, "", "/"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const C = en.extensionCapability;
const BASE = "/api/v1/orgs/o1";
const PAGE = "/plugins/extensions/slack";
const T = "2026-12-01T08:00:00.000Z";

const SLACK = {
  plugin: "slack",
  displayName: { zh: "Slack", en: "Slack" },
  version: "1.4.0",
  enabled: true,
  needsConfig: false,
  configurable: true,
  overrideState: "following",
  permissions: [],
  provides: SLACK_PROVIDES,
  available: true,
  switchable: true,
};

/** The org's view of Slack's overridable fields: the API URL (shared) and the directory. */
const FOLLOWING = {
  state: "following",
  valid: true,
  issues: [],
  schema: {
    type: "object",
    properties: {
      apiUrl: SLACK_API_URL,
      directory: SLACK_DIRECTORY,
    },
  },
  fields: [
    { path: "apiUrl", secret: false, platform: { value: "https://slack.com/api" } },
    { path: "directory.teamId", secret: false, platform: { value: "T1" } },
    { path: "directory.interval", secret: false, platform: { value: 60 } },
  ],
};

const channel = (id: string, name: string, lastError: string | null) => ({
  id,
  orgId: "o1",
  plugin: "slack",
  name,
  agentId: "ag1",
  unboundPolicy: "bind",
  status: "active",
  inboundMode: "long_connection",
  processDisplay: null,
  webhookSupported: false,
  webhookUrl: null,
  lastError,
  hasError: lastError !== null,
  botUserId: null,
  tenantId: null,
  config: {},
  secrets: [],
  createdBy: "a1",
  createdAt: T,
  updatedAt: T,
});

const FAILED_SYNC = {
  orgId: "o1",
  plugin: "slack",
  runningSince: null,
  running: false,
  lastStartedAt: T,
  lastFinishedAt: T,
  lastTrigger: "schedule",
  lastOutcome: "failed",
  lastCounts: null,
  lastErrorCode: "list_failed",
  lastError: "slack: not_authed (team T1)",
  lastSuccessAt: null,
  consecutiveFailures: 2,
  people: 7,
};

function routes(extra: Record<string, (c: Call) => Response | Promise<Response>> = {}) {
  return stubApi({
    [`GET ${BASE}/file-previewers`]: () => json(200, { items: [] }),
    [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
    [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: [SLACK] }),
    [`GET ${BASE}/extensions/slack/overrides`]: () => json(200, FOLLOWING),
    [`GET ${BASE}/extensions/slack/directory`]: () =>
      json(200, { state: FAILED_SYNC, availability: "ready" }),
    [`GET ${BASE}/channels`]: () =>
      json(200, {
        channels: [channel("c1", "Support bot", null), channel("c2", "Sales bot", "invalid_auth")],
      }),
    [`GET ${BASE}/agents`]: () =>
      json(200, { agents: [{ id: "ag1", definition: { name: "Helper" } }] }),
    "GET /api/v1/auth/sources": () =>
      json(200, { sources: [{ plugin: "slack", label: { zh: "Slack", en: "Slack" } }] }),
    ...extra,
  });
}

function expectWrappingConnection(key: HTMLElement) {
  expect(key.closest('[data-part="key-value"]')?.getAttribute("data-wrap")).toBe("true");
  expect(key.style.width).toBe("11ch");
}

async function open() {
  resetNavigation(PAGE);
  await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" });
  return screen.findByRole("region", { name: C.title.directory });
}

describe("the org extension page of a multi-capability extension (spec §1, §2)", () => {
  it("org admins see wrapping channel connections and a link to create one", async () => {
    routes();
    await open();
    const channels = screen.getByRole("region", { name: C.title.channel });
    expectWrappingConnection(await within(channels).findByText("Support bot"));
    expect(within(channels).getByText("Sales bot")).toBeTruthy();
    // failing: a last error on a connection not switched off (its status stays active)
    expect(within(channels).getByText("invalid_auth")).toBeTruthy();
    expect(channels.textContent).toContain("Helper");
    expect(
      within(channels)
        .getByRole("link", { name: C.channel.org.new.replace("{name}", "Slack") })
        .getAttribute("href"),
    ).toBe("/channels/new?platform=slack");
    expect(
      within(channels).getByRole("link", { name: C.channel.org.open }).getAttribute("href"),
    ).toBe("/channels");
  });

  it("登录 is one read-only line (decision 4)", async () => {
    routes();
    await open();
    const login = screen.getByRole("region", { name: C.title["identity-source"] });
    expect(login.textContent).toContain(C.login.org.line.replace("{name}", "Slack"));
    expect(within(login).queryByRole("textbox")).toBeNull();
    expect(within(login).queryByRole("button")).toBeNull();
  });

  it("failed sync shows the reason, 立即同步 and the raw detail behind a disclosure", async () => {
    const calls = routes({
      [`POST ${BASE}/extensions/slack/directory/sync`]: () => json(202, { jobId: "j1" }),
    });
    const directory = await open();
    const callout = await within(directory).findByText(
      new RegExp(C.directory.code.list_failed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    expect(callout.closest('[data-part="callout"]')?.getAttribute("data-tone")).toBe("fail");
    // the raw text is one click away, never inline
    expect(within(directory).queryByText(/not_authed/)).toBeNull();
    const user = userEvent.setup();
    await user.click(within(directory).getByRole("button", { name: C.directory.org.raw }));
    expect(within(directory).getByText(/not_authed/)).toBeTruthy();
    await user.click(
      within(directory).getAllByRole("button", { name: en.extensions.sync })[0] as HTMLElement,
    );
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
  });

  it("after 立即同步 the state is read again until the run shows, at most 10 times", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let reads = 0;
      let started = false;
      routes({
        [`POST ${BASE}/extensions/slack/directory/sync`]: () => json(202, { jobId: "j1" }),
        [`GET ${BASE}/extensions/slack/directory`]: () => {
          reads++;
          return json(200, {
            availability: "ready",
            state: started
              ? { ...FAILED_SYNC, lastStartedAt: new Date().toISOString() }
              : FAILED_SYNC,
          });
        },
      });
      const directory = await open();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      // the failed run's callout offers Sync now
      const button = () =>
        within(directory).getAllByRole("button", { name: en.extensions.sync })[0] as HTMLElement;
      await vi.waitFor(() => expect(button()).toBeTruthy());
      // the queued run never shows: ten reads after the click, then no more
      const before = reads;
      await user.click(button());
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(3000);
      expect(reads - before).toBe(10);
      // a run that shows (started after the click) ends the reads at once
      started = true;
      const again = reads;
      await user.click(button());
      for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(3000);
      expect(reads - again).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("choosing own value in 通讯录 takes one copy of every overridable field (Review Focus 5)", async () => {
    let view: unknown = FOLLOWING;
    const calls = routes({
      [`GET ${BASE}/extensions/slack/overrides`]: () => json(200, view),
      [`PUT ${BASE}/extensions/slack/overrides`]: () => {
        view = {
          ...FOLLOWING,
          state: "copy",
          createdAt: T,
          fields: FOLLOWING.fields.map((f) => ({
            ...f,
            org: { value: f.path === "directory.teamId" ? "T2" : f.platform.value },
            differs: f.path === "directory.teamId",
          })),
        };
        return json(200, view);
      },
    });
    const directory = await open();
    const shared = screen.getByRole("region", { name: C.title.config });
    // the copy spans both sections: each says so
    for (const section of [directory, shared])
      expect(within(section).getByText(en.extensions.overrides.spansSections)).toBeTruthy();
    expect(within(shared).getByText(en.extensions.overrides.following)).toBeTruthy();
    const user = userEvent.setup();
    const team = (await within(directory).findByLabelText("teamId")) as HTMLInputElement;
    await user.clear(team);
    await user.type(team, "T2");
    expect(within(directory).getByText(en.extensions.overrides.firstEdit)).toBeTruthy();
    await user.click(
      within(directory).getByRole("button", { name: en.extensions.overrides.saveLabel }),
    );
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    // the section sends its own edit; the kernel seeds the copy from every platform value
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      values: { "directory.teamId": "T2" },
    });
    // one copy: the shared section now reads it too
    expect(await within(shared).findByText(en.extensions.overrides.ownConfig)).toBeTruthy();
    expect(within(directory).getByText(en.extensions.overrides.ownConfig)).toBeTruthy();
  });

  it("a save's issues on another section's fields name the field and its section", async () => {
    routes({
      [`PUT ${BASE}/extensions/slack/overrides`]: () =>
        json(400, {
          error: {
            code: "extension.config_invalid",
            message: "invalid",
            details: [{ path: "apiUrl", segments: ["apiUrl"], message: "invalid url" }],
          },
        }),
    });
    const directory = await open();
    const user = userEvent.setup();
    const team = (await within(directory).findByLabelText("teamId")) as HTMLInputElement;
    await user.clear(team);
    await user.type(team, "T2");
    await user.click(
      within(directory).getByRole("button", { name: en.extensions.overrides.saveLabel }),
    );
    const line = en.configForm.issueIn
      .replace("{field}", "apiUrl")
      .replace("{section}", C.title.config)
      .replace("{message}", en.configForm.errors.invalid);
    expect(await within(directory).findByText(line)).toBeTruthy();
  });

  it("the first save (following to copy) keeps another section's unsaved edit", async () => {
    let view: unknown = FOLLOWING;
    const calls = routes({
      [`GET ${BASE}/extensions/slack/overrides`]: () => json(200, view),
      [`PUT ${BASE}/extensions/slack/overrides`]: () => {
        view = {
          ...FOLLOWING,
          state: "copy",
          createdAt: T,
          fields: FOLLOWING.fields.map((f) => ({
            ...f,
            org: { value: f.path === "directory.teamId" ? "T2" : f.platform.value },
            differs: f.path === "directory.teamId",
          })),
        };
        return json(200, view);
      },
    });
    const directory = await open();
    const shared = screen.getByRole("region", { name: C.title.config });
    const user = userEvent.setup();
    const team = (await within(directory).findByLabelText("teamId")) as HTMLInputElement;
    await user.clear(team);
    await user.type(team, "T2");
    // a draft in the shared section, not saved
    const apiUrl = within(shared).getByLabelText("apiUrl") as HTMLInputElement;
    await user.clear(apiUrl);
    await user.type(apiUrl, "https://example.test/api");
    await user.click(
      within(directory).getByRole("button", { name: en.extensions.overrides.saveLabel }),
    );
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(await within(shared).findByText(en.extensions.overrides.ownConfig)).toBeTruthy();
    expect((within(shared).getByLabelText("apiUrl") as HTMLInputElement).value).toBe(
      "https://example.test/api",
    );
  });
});

const asMember = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" as const }],
};
/** The routes only an org admin may read (`org.extensions.manage`, `org.members.manage`). */
const ADMIN_ONLY = [/\/extensions\/[^/]+\/(overrides|directory)/, /\/plugin-installs/];
const adminReads = (urls: string[]) => urls.filter((u) => ADMIN_ONLY.some((x) => x.test(u)));

/** Slack as a member's list has it: the kernel's projection (no permissions or client data). */
const { permissions: _p, ...SLACK_MEMBER } = { ...SLACK, overrideState: "copy" };

/** A member's page of Slack, with the org's member switch for channels `memberConnect`. */
async function openAsMember(memberConnect: "on" | "off" = "on") {
  const calls = routes({
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: [SLACK_MEMBER] }),
    [`GET ${BASE}/settings`]: () =>
      json(200, { settings: memberConnect === "on" ? {} : { channelsMemberConnect: "off" } }),
    [`GET ${BASE}/channels`]: () =>
      json(200, {
        channels: [
          { ...channel("c1", "My bot", null), createdBy: "a1" },
          { ...channel("c2", "Their bot", null), createdBy: "someone-else" },
        ],
      }),
  });
  resetNavigation(PAGE);
  const server = await renderRouteWithCache(PAGE, lastStubRoutes(), {
    locale: "en",
    me: asMember,
  });
  const channels = await screen.findByRole("region", { name: C.title.channel });
  return { calls, server: server.calls, channels };
}

describe("a member's extension page (plugin package and extension spec §1, Review Focus 2)", () => {
  it("reads no org admin's route, server or browser, and shows no switch, config or permissions", async () => {
    const { calls, server } = await openAsMember();
    expect(await screen.findByRole("heading", { name: "Slack", level: 1 })).toBeTruthy();
    // its state in words, no switch, no form, no save
    const status = screen.getByRole("region", { name: en.plugins.extensionTab.status.title });
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(screen.queryAllByRole("textbox")).toEqual([]);
    expect(screen.queryByRole("button", { name: en.extensions.overrides.saveLabel })).toBeNull();
    expect(screen.queryByRole("button", { name: en.extensions.sync })).toBeNull();
    expect(screen.queryByRole("region", { name: C.title.config })).toBeNull();
    expect(within(status).getByText(en.extensionPage.member.readOnly)).toBeTruthy();
    // the directory says what it does; its sync state is the org admins'
    const directory = screen.getByRole("region", { name: C.title.directory });
    expect(within(directory).queryByRole("button")).toBeNull();
    // Extension details: no permissions
    const details = screen.getByRole("region", { name: en.plugins.extensionTab.details.title });
    expect(within(details).queryByText(en.plugins.extensionTab.details.permissions)).toBeNull();
    expect(within(details).queryByText(en.extensionPage.packagePermissions)).toBeNull();
    // the section reads have settled (the member's connections are drawn)
    expect(await screen.findByText("My bot")).toBeTruthy();
    expect(adminReads([...server, ...calls].map((c) => c.url))).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("members see only their own connections and can connect while the org allows it", async () => {
    const { channels } = await openAsMember("on");
    expectWrappingConnection(await within(channels).findByText("My bot"));
    expect(within(channels).queryByText("Their bot")).toBeNull();
    expect(within(channels).getByText(en.extensionPage.member.channels)).toBeTruthy();
    expect(
      within(channels)
        .getByRole("link", { name: C.channel.org.new.replace("{name}", "Slack") })
        .getAttribute("href"),
    ).toBe("/channels/new?platform=slack");
    expect(
      within(channels).getByRole("link", { name: C.channel.org.open }).getAttribute("href"),
    ).toBe("/channels");
  });

  it("渠道: with members' channels off there is no way to connect, only the channels page", async () => {
    const { channels } = await openAsMember("off");
    expect(await within(channels).findByText("My bot")).toBeTruthy();
    expect(
      within(channels).queryByRole("link", { name: C.channel.org.new.replace("{name}", "Slack") }),
    ).toBeNull();
    expect(within(channels).queryByText(en.extensionPage.member.channels)).toBeNull();
    expect(within(channels).getByRole("link", { name: C.channel.org.open })).toBeTruthy();
  });
});

describe("the org extension page's head and facts (plugin package and extension spec §1, §3, §4)", () => {
  const ITEM = {
    id: "i1",
    name: "slack",
    publisher: "Acme",
    displayName: { zh: "Slack 套件", en: "Slack Suite" },
    description: "",
    scope: "optional",
    builtin: false,
    disabled: false,
    latestVersion: "1.4.0",
    versions: ["1.4.0"],
    source: "file",
    updatedAt: T,
    state: "on",
    switchable: true,
    notDeployed: false,
    installed: null,
    request: null,
    componentCounts: { extension: 1, skills: 0, connectorTemplates: 0, agentTemplates: 0 },
    sourceFormat: "capybara",
  };
  const packaged = {
    ...SLACK,
    catalogItem: { itemId: "i1", scope: "optional" },
    canonicalItemId: "i1",
  };
  const detail = () =>
    json(200, {
      item: ITEM,
      hasIcon: false,
      extension: "slack",
      templates: [],
      dependencies: [],
      skills: [],
      agents: [],
    });

  it("the head waits for the package; a package the viewer cannot read gives the page without one", async () => {
    let answer: () => void = () => {};
    const held = new Promise<void>((r) => {
      answer = r;
    });
    routes({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [packaged] }),
      [`GET ${BASE}/catalog/i1`]: async () => {
        await held;
        return json(404, { error: { code: "catalog.item_not_found", message: "x" } });
      },
      [`GET ${BASE}/settings`]: () => json(200, { settings: {} }),
    });
    resetNavigation(PAGE);
    await renderRouteEmptyCache(PAGE, lastStubRoutes(), { locale: "en", me: asMember });
    await vi.waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
    // never the extension's name in the package's place
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    await act(async () => answer());
    expect(await screen.findByRole("heading", { name: "Slack", level: 1 })).toBeTruthy();
    const path = screen.getByRole("navigation", { name: "Path" });
    expect(within(path).queryByText(en.extensionPage.badge)).toBeNull();
    expect(
      screen.queryByText(en.extensionPage.inPackage.split("{package}")[0] as string, {
        exact: false,
      }),
    ).toBeNull();
    const details = screen.getByRole("region", { name: en.plugins.extensionTab.details.title });
    expect(within(details).queryByText(en.extensionPage.package)).toBeNull();
  });

  it.each([
    ["an org admin", undefined],
    ["a member", asMember],
  ] as const)("%s: the path goes through the package; 扩展详情 links to it", async (_, me) => {
    routes({
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [packaged] }),
      [`GET ${BASE}/catalog/i1`]: detail,
      [`GET ${BASE}/settings`]: () => json(200, { settings: {} }),
    });
    resetNavigation(PAGE);
    await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en", ...(me && { me }) });
    expect(
      await screen.findByText(en.extensionPage.inPackage.replace("{package}", "Slack Suite")),
    ).toBeTruthy();
    const path = screen.getByRole("navigation", { name: "Path" });
    expect(within(path).getByRole("link", { name: "Slack Suite" }).getAttribute("href")).toBe(
      "/plugins/i1",
    );
    expect(within(path).getByText(en.extensionPage.badge)).toBeTruthy();
    const details = screen.getByRole("region", { name: en.plugins.extensionTab.details.title });
    expect(within(details).getByRole("link", { name: "Slack Suite" }).getAttribute("href")).toBe(
      "/plugins/i1",
    );
    // an org admin: the grant it runs under and the package's Permissions tab, no list here
    const permissions = within(details).queryByRole("link", {
      name: en.extensionPage.packagePermissions,
    });
    if (me === undefined) {
      expect(permissions?.getAttribute("href")).toBe("/plugins/i1?tab=permissions");
      expect(details.textContent).toContain(en.extensionPage.runsUnder.split("{version}")[0]);
      expect(details.textContent).toContain("1.4.0");
    } else expect(permissions).toBeNull();
  });
});
