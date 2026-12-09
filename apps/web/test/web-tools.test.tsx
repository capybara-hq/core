import { findMixedSections, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type { ExtensionPointDefault } from "../src/lib/extensions";
import { keys } from "../src/lib/query/keys";
import { renderEditAgent } from "./support/agents";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { optionValues, pickOption } from "./support/select";
import { expectNoFirstPaintFetch, sessionRoutes } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const msgs = { zh, en } as const;
const ORG = "/api/v1/orgs/o1";
const T = "2026-11-04T08:00:00.000Z";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const webExtension = (plugin: string) => ({
  plugin,
  version: "0.1.0",
  enabled: true,
  configurable: false,
  permissions: [],
  provides: [],
});

const WEB_TOOLS = "/capabilities/web-tools";
const DEFAULTS = `${ORG}/extension-points`;
const searchPoint = (over: Partial<ExtensionPointDefault> = {}): ExtensionPointDefault => ({
  point: "web-search",
  candidates: ["fake-web", "fake-web-2"],
  default: null,
  effective: null,
  effectiveSource: null,
  ...over,
});
const routesFor = (points: ExtensionPointDefault[]) => ({
  [`GET ${ORG}/extensions`]: () =>
    json(200, { extensions: [webExtension("fake-web"), webExtension("fake-web-2")] }),
  [`GET ${DEFAULTS}`]: () => json(200, { points }),
});
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("org Web Tools default providers", () => {
  beforeEach(() => resetNavigation(WEB_TOOLS));

  it.each(["zh", "en"] as const)(
    "shows a missing preference and saves independent search and fetch defaults (%s)",
    async (locale) => {
      const m = msgs[locale].orgCapability.webTools;
      const points = [
        searchPoint(),
        searchPoint({
          point: "web-fetch",
          candidates: ["fake-web", "fake-web-fetch"],
          default: "fake-web",
          effective: "fake-web",
          effectiveSource: "org_default",
        }),
      ];
      const save = (point: string) => (call: Parameters<typeof bodyOf>[0]) => {
        const { extension } = bodyOf(call) as { extension: string };
        const index = points.findIndex((p) => p.point === point);
        points[index] = searchPoint({
          ...points[index],
          default: extension,
          effective: extension,
          effectiveSource: "org_default",
        });
        return noContent();
      };
      const calls = stubApi({
        ...routesFor(points),
        [`PUT ${DEFAULTS}/web-search/default`]: save("web-search"),
        [`PUT ${DEFAULTS}/web-fetch/default`]: save("web-fetch"),
      });
      await renderRouteWithCache(WEB_TOOLS, lastStubRoutes(), { locale });
      const select = () => screen.getByRole("combobox", { name: m.defaultLabel });
      expect(select()).toHaveProperty("value", "");
      expect(screen.getByText(m.noEffective)).toBeTruthy();

      const user = userEvent.setup();
      await pickOption(select(), "fake-web-2", user);
      await vi.waitFor(() => expect(select()).toHaveProperty("value", "fake-web-2"));
      expect(screen.queryByText(m.noEffective)).toBeNull();

      await user.click(screen.getByRole("tab", { name: m.fetch }));
      expect(select()).toHaveProperty("value", "fake-web");
      expect(await optionValues(select(), user)).toEqual(["", "fake-web", "fake-web-fetch"]);
      await pickOption(select(), "fake-web-fetch", user);
      await vi.waitFor(() => expect(select()).toHaveProperty("value", "fake-web-fetch"));

      await user.click(screen.getByRole("tab", { name: m.search }));
      expect(select()).toHaveProperty("value", "fake-web-2");
      expect(
        calls.filter((call) => call.method === "PUT").map((call) => [call.url, bodyOf(call)]),
      ).toEqual([
        [`${DEFAULTS}/web-search/default`, { extension: "fake-web-2" }],
        [`${DEFAULTS}/web-fetch/default`, { extension: "fake-web-fetch" }],
      ]);
    },
  );

  it("lists the providers in one provider list without a switch, 默认 and 当前生效 as meta", async () => {
    stubApi(
      routesFor([
        searchPoint({ default: "fake-web", effective: "fake-web", effectiveSource: "org_default" }),
      ]),
    );
    const { container } = await renderRouteWithCache(WEB_TOOLS, lastStubRoutes(), {
      locale: "en",
    });
    const m = en.orgCapability.webTools;
    const list = screen.getByRole("list", { name: m.providers });
    const rows = within(list).getAllByRole("listitem");
    expect(
      rows.map((row) => row.querySelector('[data-part="provider-meta"]')?.textContent),
    ).toEqual([`${m.defaultMark} · ${m.effectiveMark}`, undefined]);
    expect(within(list).queryByRole("switch")).toBeNull();
    expect(within(list).getByRole("link", { name: "fake-web-2" })).toBeTruthy();
    expect(findMixedSections(container)).toEqual([]);
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it("explains an ineligible stored default without offering it as a choice", async () => {
    const m = en.orgCapability.webTools;
    const routes = routesFor([
      searchPoint({
        candidates: ["fake-web", "fake-web-3"],
        default: "fake-web-2",
      }),
    ]);
    stubApi(routes);
    await renderRouteWithCache(WEB_TOOLS, routes);
    const select = screen.getByRole("combobox", { name: m.defaultLabel });
    expect(select).toHaveProperty("value", "");
    expect(await optionValues(select)).toEqual(["", "fake-web", "fake-web-3"]);
    expect(screen.getByText(m.unavailable.replace("{name}", "fake-web-2"))).toBeTruthy();
    expect(screen.getByText(m.noEffective)).toBeTruthy();
  });

  it("names the sole effective candidate and offers no selector for a point without providers", async () => {
    const m = en.orgCapability.webTools;
    const routes = routesFor([
      searchPoint({
        candidates: ["fake-web"],
        effective: "fake-web",
        effectiveSource: "sole_candidate",
      }),
    ]);
    stubApi(routes);
    await renderRouteWithCache(WEB_TOOLS, routes);
    expect(screen.getByText(m.onlyCandidate.replace("{name}", "fake-web"))).toBeTruthy();
    expect(await optionValues(screen.getByRole("combobox", { name: m.defaultLabel }))).toEqual([
      "",
      "fake-web",
    ]);
    await userEvent.setup().click(screen.getByRole("tab", { name: m.fetch }));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText(m.empty)).toBeTruthy();
  });

  it("hydrates the defaults and extension names without repeating either request on the browser", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache(WEB_TOOLS, routesFor([searchPoint()]));
    expect(calls.map((call) => call.url)).toEqual(
      expect.arrayContaining([DEFAULTS, `${ORG}/extensions`]),
    );
    expect(
      screen.getByRole("region", { name: en.orgCapability.webTools.defaultTitle }),
    ).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });

  it("loads both queries in an empty browser cache", async () => {
    const { calls } = await renderRouteEmptyCache(
      WEB_TOOLS,
      routesFor([
        searchPoint({
          default: "fake-web",
          effective: "fake-web",
          effectiveSource: "org_default",
        }),
      ]),
    );
    const select = await screen.findByRole("combobox", {
      name: en.orgCapability.webTools.defaultLabel,
    });
    expect(select).toHaveProperty("value", "fake-web");
    expect(calls.map((call) => call.url)).toEqual(
      expect.arrayContaining([DEFAULTS, `${ORG}/extensions`]),
    );
  });

  it("choosing a default invalidates the points and their availability", async () => {
    stubApi({
      ...routesFor([searchPoint()]),
      [`PUT ${DEFAULTS}/web-search/default`]: () => noContent(),
    });
    const { client } = await renderRouteWithCache(WEB_TOOLS, lastStubRoutes());
    const spy = vi.spyOn(client, "invalidateQueries");
    await pickOption(
      screen.getByRole("combobox", { name: en.orgCapability.webTools.defaultLabel }),
      "fake-web-2",
    );
    const k = keys.org("o1");
    await vi.waitFor(() =>
      expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual(
        expect.arrayContaining([k.extensionPointDefaults(), k.extensionPointsAvailable()]),
      ),
    );
  });

  it("enabling an extension on its tab invalidates the default providers", async () => {
    stubApi({
      [`GET ${ORG}/extensions`]: () =>
        json(200, { extensions: [{ ...webExtension("fake-web"), enabled: false }] }),
      [`GET ${ORG}/extension-points`]: () => json(200, { points: [] }),
      [`PUT ${ORG}/extensions/fake-web`]: () => json(200, { extension: webExtension("fake-web") }),
    });
    resetNavigation("/plugins/extensions/fake-web");
    const { client } = await renderRouteWithCache("/plugins/extensions/fake-web", lastStubRoutes());
    const spy = vi.spyOn(client, "invalidateQueries");
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("switch", {
        name: en.plugins.extensionTab.status.switchLabel.replace("{name}", "fake-web"),
      }),
    );
    const k = keys.org("o1");
    await vi.waitFor(() =>
      expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual(
        expect.arrayContaining([k.extensionPointDefaults(), k.extensionPointsAvailable()]),
      ),
    );
  });
});

const available = (search: boolean, fetch: boolean) => () =>
  json(200, {
    points: [
      { point: "web-search", available: search },
      { point: "web-fetch", available: fetch },
    ],
  });

const agentWith = (disabledTools: unknown[]) => ({
  id: "ag1",
  orgId: "o1",
  ownerAccountId: "a1",
  visibility: "private",
  currentVersion: 2,
  memberIds: null,
  needsReassignment: false,
  createdAt: T,
  updatedAt: T,
  profile: { avatar: null, description: "", quickActions: [], updatedAt: T },
  definition: {
    name: "Reader",
    instructions: "Read.",
    model: { provider: "model-fake", model: "fake-1" },
    fallback: null,
    modelParams: {},
    fallbackParams: {},
    disabledTools,
    toolPolicies: {},
  },
});

const CAPS = { tools: true, vision: false, reasoning: false };
const MODELS = {
  providers: [
    {
      provider: "model-fake",
      models: [{ id: "fake-1", displayName: "Fake 1", capabilities: CAPS, parameters: [] }],
    },
  ],
};

describe("agent page Tools section: web tools", () => {
  beforeEach(() => resetNavigation("/agents/ag1"));

  it.each(["zh", "en"] as const)(
    "listed only when their point is available, on by default; unticking turns it off (%s)",
    async (locale) => {
      const m = msgs[locale].agents.form;
      const tools = [{ kind: "builtin", name: "AskUserQuestion" }];
      const calls = stubApi({
        ...sessionRoutes(),
        [`GET ${ORG}/agents/ag1`]: () => json(200, { agent: agentWith(tools) }),
        [`GET ${ORG}/models`]: () => json(200, MODELS),
        [`GET ${ORG}/extension-points/available`]: available(true, false),
        [`PATCH ${ORG}/agents/ag1`]: () => json(200, { agent: agentWith(tools), warnings: [] }),
      });
      await renderEditAgent({ section: "tools", locale });
      const search = await screen.findByRole("checkbox", { name: m.builtin.WebSearch });
      expect(search).toHaveProperty("checked", true);
      expect(screen.queryByRole("checkbox", { name: m.builtin.WebFetch })).toBeNull();

      const user = userEvent.setup();
      await user.click(search);
      await user.click(screen.getByRole("button", { name: m.submit }));
      await vi.waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
      const body = bodyOf(calls.find((c) => c.method === "PATCH")) as {
        definition: { disabledTools: unknown[] };
      };
      expect(body.definition.disabledTools).toEqual([
        { kind: "builtin", name: "AskUserQuestion" },
        { kind: "builtin", name: "WebSearch" },
      ]);
    },
  );

  it("an agent that turned WebFetch off keeps it listed, unticked, while no provider serves it", async () => {
    const m = en.agents.form;
    const tools = [
      { kind: "builtin", name: "AskUserQuestion" },
      { kind: "builtin", name: "WebFetch" },
    ];
    stubApi({
      ...sessionRoutes(),
      [`GET ${ORG}/agents/ag1`]: () => json(200, { agent: agentWith(tools) }),
      [`GET ${ORG}/models`]: () => json(200, MODELS),
      [`GET ${ORG}/extension-points/available`]: available(false, false),
    });
    await renderEditAgent({ section: "tools" });
    const fetch = await screen.findByRole("checkbox", { name: m.builtin.WebFetch });
    expect(fetch).toHaveProperty("checked", false);
    expect(screen.queryByRole("checkbox", { name: m.builtin.WebSearch })).toBeNull();
  });

  it("the availability is part of the first paint (no browser read)", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderEditAgent({
      section: "tools",
      routes: {
        [`GET ${ORG}/agents/ag1`]: () =>
          json(200, { agent: agentWith([{ kind: "builtin", name: "AskUserQuestion" }]) }),
        [`GET ${ORG}/models`]: () => json(200, MODELS),
        [`GET ${ORG}/extension-points/available`]: available(true, true),
      },
    });
    expect(calls.map((c) => c.url)).toContain(`${ORG}/extension-points/available`);
    expect(screen.getByRole("checkbox", { name: en.agents.form.builtin.WebFetch })).toBeTruthy();
    await settle();
    expect(browser).toEqual([]);
  });
});

describe("agent page Tools section: the CurrentTime builtin", () => {
  beforeEach(() => resetNavigation("/agents/ag1"));

  it.each([
    ["zh", "获取当前时间"],
    ["en", "Current time"],
  ] as const)(
    "its row reads %s %s and is listed whatever providers exist",
    async (locale, label) => {
      expect(msgs[locale].agents.form.builtin.CurrentTime).toBe(label);
      stubApi({
        ...sessionRoutes(),
        [`GET ${ORG}/agents/ag1`]: () =>
          json(200, {
            agent: agentWith([{ kind: "builtin", name: "AskUserQuestion" }]),
          }),
        [`GET ${ORG}/models`]: () => json(200, MODELS),
        [`GET ${ORG}/extension-points/available`]: available(false, false),
      });
      await renderEditAgent({ section: "tools", locale });
      const row = await screen.findByRole("checkbox", { name: label });
      expect(row).toHaveProperty("checked", true);
    },
  );
});

describe("agent page Tools section: GenerateImage", () => {
  beforeEach(() => resetNavigation("/agents/ag1"));

  const render = async (mapped: boolean, disabled: unknown[]) => {
    stubApi({
      ...sessionRoutes(),
      [`GET ${ORG}/agents/ag1`]: () => json(200, { agent: agentWith(disabled) }),
      [`GET ${ORG}/models`]: () => json(200, MODELS),
      [`GET ${ORG}/extension-points/available`]: available(false, false),
      [`GET ${ORG}/model-purposes/available`]: () =>
        json(200, { purposes: [{ purpose: "image", available: mapped }] }),
    });
    await renderEditAgent({ section: "tools", locale: "en" });
    await screen.findByRole("checkbox", { name: en.agents.form.builtin.Bash });
  };
  const box = () => screen.queryByRole("checkbox", { name: en.agents.form.builtin.GenerateImage });

  it("ToolsSection hides GenerateImage while the image purpose is unmapped", async () => {
    await render(false, [{ kind: "builtin", name: "AskUserQuestion" }]);
    expect(box()).toBeNull();
  });

  it("shows it once mapped", async () => {
    await render(true, [{ kind: "builtin", name: "AskUserQuestion" }]);
    expect(await screen.findByRole("checkbox", { name: "Generate images" })).toHaveProperty(
      "checked",
      true,
    );
  });

  it("shows it when turned off", async () => {
    await render(false, [{ kind: "builtin", name: "GenerateImage" }]);
    expect(box()).toHaveProperty("checked", false);
  });

  it("has its label in both languages", () => {
    expect(zh.agents.form.builtin.GenerateImage).toBe("生成图片");
    expect(en.agents.form.builtin.GenerateImage).toBe("Generate images");
  });
});
