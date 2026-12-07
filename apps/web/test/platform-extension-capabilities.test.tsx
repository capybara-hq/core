import {
  describeMixedSection,
  describeNestedBox,
  findMixedSections,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import {
  SLACK_CHANNEL_SUMMARY,
  SLACK_CONFIG,
  SLACK_DIRECTORY_ORGS,
  SLACK_LOGIN_SOURCE,
  slackAdminExtension,
} from "./support/slack-extension";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const C = en.extensionCapability;
const TAB = en.admin.extensions.tab;
const PAGE = "/admin/plugins/extensions/slack";
const API = "/api/v1/admin/extensions/slack";
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

/** Slack's deployment extension page (no plugin package) with everything its sections read. */
function routes(
  over: { ext?: Record<string, unknown>; config?: unknown } = {},
  extra: Record<string, (c: Call) => Response> = {},
) {
  const ext = slackAdminExtension(over.ext);
  return stubApi({
    "GET /api/v1/admin/extension-permissions": () =>
      json(200, { entries: [], missingRequired: [] }),
    "GET /api/v1/admin/extensions": () => json(200, { extensions: [ext], drainSeconds: 30 }),
    "GET /api/v1/admin/extensions/counts/orgs": () =>
      json(200, { counts: [{ name: "slack", enabledOrgs: 3 }] }),
    [`GET ${API}`]: () => json(200, ext),
    "GET /api/v1/admin/extension-permissions/slack/kills": () => json(200, { kills: [] }),
    [`GET ${API}/guides`]: () => json(200, { guides: [] }),
    [`GET ${API}/config`]: () => json(200, over.config ?? SLACK_CONFIG),
    [`GET ${API}/org-overrides`]: () => json(200, { overrides: [] }),
    [`GET ${API}/channel-connections/summary`]: () => json(200, SLACK_CHANNEL_SUMMARY),
    [`GET ${API}/directory/orgs`]: () => json(200, SLACK_DIRECTORY_ORGS),
    "GET /api/v1/admin/login-sources": () => json(200, { items: [SLACK_LOGIN_SOURCE] }),
    ...extra,
  });
}

async function open() {
  resetNavigation(PAGE);
  const r = await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" });
  await screen.findByRole("region", { name: C.title["identity-source"] });
  return r;
}

const headings = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

describe("the platform extension page of a multi-capability extension (spec §1)", () => {
  it("draws 运行状态, 渠道, 登录, 通讯录, 各组织的同步, 配置, 扩展详情 in order for Slack", async () => {
    routes();
    await open();
    const titles = [
      TAB.status.title,
      C.title.channel,
      C.title["identity-source"],
      C.title.directory,
      C.directory.flushTitle,
      C.title.config,
      en.plugins.extensionTab.details.title,
    ];
    expect(headings().filter((h) => titles.includes(h ?? ""))).toEqual(titles);
    for (const id of [
      "capability-channel",
      "capability-identity-source",
      "capability-directory",
      "capability-directory-orgs",
      "capability-config",
      "extension-details",
    ])
      expect(document.getElementById(id)).not.toBeNull();
    // one section kind on the tab: no ContentSection, no box inside a box
    expect(document.querySelector('[data-part="content-section"]')).toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
  });

  it("login fields sit in 登录 and are marked platform only once", async () => {
    routes();
    await open();
    const login = screen.getByRole("region", { name: C.title["identity-source"] });
    expect(within(login).getByLabelText("openidUrl")).toBeTruthy();
    expect(within(login).getByLabelText("clientId")).toBeTruthy();
    expect(within(login).queryByLabelText("apiUrl")).toBeNull();
    expect(within(login).queryByLabelText("teamId")).toBeNull();
    // the level is the section's sentence, not a per-field suffix
    expect(login.textContent).toContain(C.level.platform);
    expect(within(login).queryByText(en.configForm.level.platform, { exact: false })).toBeNull();
    // the field both capabilities read is in 配置, the directory fields in 通讯录 (english-comments-ok: zh UI label)
    const shared = screen.getByRole("region", { name: C.title.config });
    expect(within(shared).getByLabelText("apiUrl")).toBeTruthy();
    const directory = screen.getByRole("region", { name: C.title.directory });
    expect(within(directory).getByLabelText("teamId")).toBeTruthy();
    // the page's login section leads back to the order list on 部署设置 (english-comments-ok: zh UI label)
    expect(within(login).getByRole("link", { name: C.login.orderLink }).getAttribute("href")).toBe(
      "/admin/settings#login-methods",
    );
  });

  it("the channel section sums connections across orgs and names the failing one", async () => {
    routes();
    await open();
    const channel = screen.getByRole("region", { name: C.title.channel });
    expect(channel.textContent).toContain("5");
    expect(channel.textContent).toContain("Globex");
    expect(channel.textContent).toContain("Sales bot");
  });

  it("directory section lists only orgs needing attention; no sync button on the platform tab", async () => {
    routes();
    await open();
    const directory = screen.getByRole("region", { name: C.title.directory });
    const attention = await within(directory).findByRole("list", {
      name: C.directory.attention,
    });
    expect(within(attention).getByText("Globex")).toBeTruthy();
    expect(within(attention).getByText("Initech")).toBeTruthy();
    expect(within(attention).queryByText("Acme")).toBeNull();
    // the sync overview is the section's first status line, not a titled part: the only heading
    // inside is the platform defaults
    const parts = [...directory.querySelectorAll('[data-part="subsection-title"]')].map(
      (h) => h.textContent,
    );
    expect(parts[0]).toBe(C.directory.defaults);
    expect(parts).not.toContain("Sync overview");
    expect(parts).not.toContain("Sync per organization");
    const body = directory.querySelector('[data-part="form-section-body"]') ?? directory;
    expect(body.textContent?.indexOf("next sync")).toBeLessThan(
      body.textContent?.indexOf(C.directory.defaults) ?? 0,
    );
    // decision 2: the super admin never starts an org's sync
    expect(screen.queryByRole("button", { name: new RegExp(en.extensions.sync) })).toBeNull();
    // every org's sync is the flush section after 通讯录 (english-comments-ok: zh UI label)
    const orgs = screen.getByRole("region", { name: C.directory.flushTitle });
    const table = within(orgs).getByRole("table", { name: C.directory.flushTitle });
    expect(within(table).getByText("Acme")).toBeTruthy();
    expect(within(table).getByText("42")).toBeTruthy();
  });

  it("replica list is closed when healthy and open with a failed replica (decision 5)", async () => {
    const title = en.admin.extensions.detail.replicasTitle;
    routes();
    await open();
    expect(screen.getByRole("button", { name: title, expanded: false })).toBeTruthy();
    expect(screen.getByText(fill(TAB.replicasHealthy, { ok: 2, n: 2 }))).toBeTruthy();
    cleanup();
    const healthy = slackAdminExtension().replicas;
    routes({
      ext: {
        status: "failed",
        replicas: [
          healthy[0],
          { ...healthy[1], state: "failed", reason: "setup_failed", detail: "boom" },
        ],
      },
    });
    await open();
    expect(screen.getByRole("button", { name: title, expanded: true })).toBeTruthy();
    expect(screen.getByRole("list", { name: title })).toBeTruthy();
  });

  it("a section's save sends only its field paths (decision 1)", async () => {
    const calls = routes(
      {},
      {
        // The answer moves only the directory's value and a stored issue outside the login
        // section; the view's validation state changes with it.
        [`PUT ${API}/config`]: () =>
          json(200, {
            ...SLACK_CONFIG,
            fields: SLACK_CONFIG.fields.map((f) =>
              f.path === "directory.teamId" ? { ...f, value: "T2" } : f,
            ),
            valid: false,
            validated: false,
            issues: [{ path: "apiUrl", segments: ["apiUrl"], message: "expected url" }],
          }),
      },
    );
    await open();
    const directory = screen.getByRole("region", { name: C.title.directory });
    const user = userEvent.setup();
    const team = within(directory).getByLabelText("teamId") as HTMLInputElement;
    await user.clear(team);
    await user.type(team, "T2");
    // an edit in another section stays a draft there
    const login = screen.getByRole("region", { name: C.title["identity-source"] });
    const clientId = within(login).getByLabelText("clientId") as HTMLInputElement;
    await user.type(clientId, "x");
    await user.click(
      within(directory).getByRole("button", { name: en.admin.extensions.config.save }),
    );
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.method === "PUT");
    expect((bodyOf(put) as { values: Record<string, unknown> }).values).toEqual({
      "directory.teamId": "T2",
    });
    // the answer is in the cache: every section now says the config was not validated
    await vi.waitFor(() =>
      expect(screen.getAllByText(en.admin.extensions.config.notValidated).length).toBeGreaterThan(
        0,
      ),
    );
    expect((within(login).getByLabelText("clientId") as HTMLInputElement).value).toBe("c1x");
  });

  it("a save's issues on another section's fields name the field and its section", async () => {
    routes(
      {},
      {
        [`PUT ${API}/config`]: () =>
          json(400, {
            error: {
              code: "extension.config_invalid",
              message: "invalid",
              details: [{ path: "clientId", segments: ["clientId"], message: "required" }],
            },
          }),
      },
    );
    await open();
    const directory = screen.getByRole("region", { name: C.title.directory });
    const user = userEvent.setup();
    const team = within(directory).getByLabelText("teamId") as HTMLInputElement;
    await user.clear(team);
    await user.type(team, "T2");
    await user.click(
      within(directory).getByRole("button", { name: en.admin.extensions.config.save }),
    );
    const line = fill(en.configForm.issueIn, {
      field: "clientId",
      section: C.title["identity-source"],
      message: en.configForm.errors.required,
    });
    expect(await within(directory).findByText(line)).toBeTruthy();
  });

  it("an unhinted package draws one 配置 section", async () => {
    const schema = {
      type: "object",
      properties: { region: { type: "string" }, token: { type: "string", "x-secret": true } },
    };
    routes({
      ext: { provides: ["tools@1", "web-search@1"] },
      config: {
        ...SLACK_CONFIG,
        schema,
        fields: [
          {
            path: "region",
            secret: false,
            hot: false,
            source: "db",
            readonly: false,
            value: "eu",
            level: "platform",
          },
          {
            path: "token",
            secret: true,
            hot: false,
            source: "unset",
            readonly: false,
            set: false,
            level: "platform",
          },
        ],
      },
    });
    resetNavigation(PAGE);
    await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" });
    const config = await screen.findByRole("region", { name: C.title.config });
    expect(within(config).getByLabelText("region")).toBeTruthy();
    expect(document.querySelectorAll('[id^="capability-"]')).toHaveLength(1);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
  });
});

/** A made-up extension of a made-up point: no section may key on its name (Review Focus 4). */
describe("the extension page skeleton of an extension the web does not know", () => {
  const ACME = "/api/v1/admin/extensions/acme-thing";
  const guide = (id: string, capability: string | null) => ({
    itemId: "item-acme",
    plugin: "acme-thing",
    version: "0.1.0",
    id,
    place: "extension-deployment",
    locale: "en",
    title: `Guide ${id}`,
    modes: [],
    mode: null,
    audiences: ["admin"],
    audience: "admin",
    blocks: [{ kind: "markdown", text: `Steps of ${id}.` }],
    checks: [],
    unresolved: [],
    hash: `h-${id}`,
    target: null,
    capability,
  });
  function acmeRoutes(guides: unknown[]) {
    const ext = slackAdminExtension({
      name: "acme-thing",
      displayName: null,
      provides: ["thing@1"],
      permissions: [
        {
          category: "provides",
          sensitive: false,
          items: ["thing@1"],
          entries: [{ value: "thing@1", sensitive: false }],
        },
      ],
    });
    const field = (path: string, over: Record<string, unknown>) => ({
      path,
      secret: false,
      hot: false,
      source: "db",
      readonly: false,
      level: "platform",
      ...over,
    });
    return stubApi({
      "GET /api/v1/admin/extension-permissions": () =>
        json(200, { entries: [], missingRequired: [] }),
      "GET /api/v1/admin/extensions": () => json(200, { extensions: [ext], drainSeconds: 30 }),
      "GET /api/v1/admin/extensions/counts/orgs": () =>
        json(200, { counts: [{ name: "acme-thing", enabledOrgs: 1 }] }),
      [`GET ${ACME}`]: () => json(200, ext),
      "GET /api/v1/admin/extension-permissions/acme-thing/kills": () => json(200, { kills: [] }),
      [`GET ${ACME}/guides`]: () => json(200, { guides }),
      [`GET ${ACME}/guides/setup/checks`]: () => json(200, { results: {} }),
      [`GET ${ACME}/guides/other/checks`]: () => json(200, { results: {} }),
      [`GET ${ACME}/org-overrides`]: () => json(200, { overrides: [] }),
      [`GET ${ACME}/config`]: () =>
        json(200, {
          plugin: "acme-thing",
          version: "0.1.0",
          configurable: true,
          schema: {
            type: "object",
            properties: {
              endpoint: { type: "string" },
              apiKey: { type: "string", "x-secret": true },
            },
          },
          fields: [
            field("endpoint", { value: "https://acme.example" }),
            field("apiKey", { secret: true, set: true }),
          ],
          valid: true,
          validated: true,
          issues: [],
        }),
    });
  }
  const openAcme = async () => {
    const path = "/admin/plugins/extensions/acme-thing";
    resetNavigation(path);
    await renderRouteWithCache(path, lastStubRoutes(), { locale: "en" });
    return screen.findAllByText("Guide setup");
  };

  it("draws 运行状态 · its capability (fields, then the guide naming it) · 扩展详情", async () => {
    acmeRoutes([guide("setup", "thing@1")]);
    await openAcme();
    const sections = [...document.querySelectorAll("section[id]")].map((s) => s.id);
    // one capability section for the point, nothing named after the extension, no config or setup-guide section
    expect(sections.filter((id) => id.startsWith("capability-"))).toEqual(["capability-thing"]);
    expect(sections.some((id) => id.startsWith("extension-guide-"))).toBe(false);
    expect(sections.some((id) => id.includes("acme"))).toBe(false);
    const thing = document.getElementById("capability-thing") as HTMLElement;
    // the fields, then the guide, inside the capability's section
    const endpoint = within(thing).getByLabelText("endpoint");
    const guideTitle = within(thing).getByText("Guide setup");
    expect(
      endpoint.compareDocumentPosition(guideTitle) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(document.getElementById("extension-details")).not.toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
  });

  it("a guide that names no provided capability stays in 接入指南 after the sections", async () => {
    acmeRoutes([guide("setup", "thing@1"), guide("other", null)]);
    await openAcme();
    const other = document.getElementById("extension-guide-other") as HTMLElement;
    expect(within(other).getByText("Guide other")).toBeTruthy();
    const thing = document.getElementById("capability-thing") as HTMLElement;
    expect(within(thing).queryByText("Guide other")).toBeNull();
    expect(thing.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });
});
