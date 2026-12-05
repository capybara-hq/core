import {
  describeMixedSection,
  describeNestedBox,
  findMixedSections,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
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

function routes(extra: Record<string, (c: Call) => Response> = {}) {
  return stubApi({
    [`GET ${BASE}/file-previewers`]: () => json(200, { items: [] }),
    [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
    [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: [SLACK] }),
    [`GET ${BASE}/extensions/slack/overrides`]: () => json(200, FOLLOWING),
    [`GET ${BASE}/extensions/slack/directory`]: () => json(200, { state: FAILED_SYNC }),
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

async function open() {
  resetNavigation(PAGE);
  await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" });
  return screen.findByRole("region", { name: C.title.directory });
}

describe("the org Extension tab of a multi-capability extension (spec §1, §2)", () => {
  it("org tab shows this org's channel connections with 新建连接", async () => {
    routes();
    await open();
    const channels = screen.getByRole("region", { name: C.title.channel });
    expect(await within(channels).findByText("Support bot")).toBeTruthy();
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
