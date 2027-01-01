import { formSectionLayout } from "@capybara-hq/design";
import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { activeNavOf } from "../src/components/shell/nav";
import type { Me } from "../src/lib/session";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { modelServiceExtension } from "./support/model-services";
import { resetNavigation } from "./support/navigation";
import { preloadRoute, renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { fieldOptionLabels, pickOption } from "./support/select";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const ROW_ACTIONS = { zh: "行操作", en: "Row actions" } as const;
/** The design ActionRow's count (design i18n `shell.unsavedOne`). */
const UNSAVED_ONE = { zh: "1 处未保存的修改", en: "1 unsaved change" } as const;
/** `models.purpose.savedAll` for one purpose (ICU plural in en). */
const SAVED_ONE = { zh: "已保存 1 个用途。", en: "Saved 1 purpose." } as const;
const NOT_ADMIN: Me = { ...ME, account: { ...ME.account, isSuperAdmin: false } };
const template = (name: string) => document.querySelector(`[data-template="${name}"]`);
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

const caps = (over: Record<string, boolean> = {}) => ({
  tools: true,
  vision: false,
  reasoning: false,
  midConversationSystem: true,
  ...over,
});

const EFFORT = {
  key: "effort",
  standard: "effort",
  schema: { type: "string", enum: ["low", "high"] },
  label: { zh: "思考深度", en: "Effort" },
};

const ALPHA = {
  provider: "alpha",
  plugin: "alpha",
  status: "ok",
  models: [
    {
      id: "alpha-large",
      displayName: "Alpha Large",
      contextWindow: 200_000,
      maxOutputTokens: 8_000,
      capabilities: caps({ vision: true, reasoning: true }),
      parameters: [EFFORT],
    },
    {
      id: "alpha-small",
      displayName: "Alpha Small",
      cache: { mechanism: "explicit", ttlOptions: [300, 3600] },
      contextWindow: 32_000,
      maxOutputTokens: 4_000,
      capabilities: caps(),
      parameters: [],
    },
  ],
};

const BROKEN = {
  provider: "broken",
  plugin: "broken",
  status: "error",
  error: "Model provider broken failed to list its models",
  models: [],
};

const PRICE = {
  provider: "alpha",
  model: "alpha-large",
  inputPerMTok: 3,
  outputPerMTok: 15,
  cacheReadPerMTok: 0.3,
  cacheWritePerMTok: null,
};

const target = (model: string, params: Record<string, unknown> = {}) => ({
  model: { provider: "alpha", model },
  params,
});

const EVAL_DESCRIPTION = { zh: "评委用途说明。", en: "Details for the judge purpose." };
const PLUGIN_DESCRIPTION = { zh: "概括组织笔记。", en: "Summarize organization notes." };
const EVAL_UNSET_WARNING = {
  zh: "还没有设置评测评委：评测不能使用评委。",
  en: "No eval judge is set: evals cannot use a judge.",
};

const evalView = (over: Record<string, unknown> = {}) => ({
  purpose: "eval",
  kind: "chat",
  label: { zh: "评测评委", en: "Eval judge" },
  description: EVAL_DESCRIPTION,
  declaredBy: "kernel",
  declaredByName: null,
  default: null,
  override: null,
  effective: null,
  unsetWarning: EVAL_UNSET_WARNING,
  ...over,
});

const pluginView = (over: Record<string, unknown> = {}) => ({
  purpose: "notes.summarize",
  kind: "chat",
  label: { zh: "摘要", en: "Summarize" },
  description: PLUGIN_DESCRIPTION,
  declaredBy: "notes",
  declaredByName: { zh: "笔记", en: "Notes" },
  default: null,
  override: null,
  effective: null,
  unsetWarning: null,
  ...over,
});

const OWN = { provider: "org-owned", plugin: "own", status: "org_configured", models: [] };
const ADMIN_MODELS = { providers: [ALPHA, BROKEN, OWN], prices: [PRICE], currency: "EUR" };
const MODEL_SERVICES = [
  modelServiceExtension("alpha"),
  modelServiceExtension("broken"),
  modelServiceExtension("own"),
  modelServiceExtension("pending", { status: "pending_config" }),
];

function adminRoutes(extra: Record<string, (c: Call) => Response> = {}) {
  return stubApi({
    "GET /api/v1/admin/capability-availability/model-provider": () => json(200, { providers: [] }),
    "GET /api/v1/admin/models": () => json(200, ADMIN_MODELS),
    "GET /api/v1/admin/model-purposes": () => json(200, { purposes: [evalView(), pluginView()] }),
    "GET /api/v1/admin/extensions": () =>
      json(200, { extensions: MODEL_SERVICES, drainSeconds: 30 }),
    "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [] }),
    ...extra,
  });
}

/** The page's one ActionRow (spec §4.4): one save for every changed purpose. */
const actionRow = () =>
  within(
    (() => {
      const el = document.querySelector('[data-part="action-row"]');
      if (!el) throw new Error("no action row");
      return el as HTMLElement;
    })(),
  );

/** The titles the stubbed purposes carry (both locales): sections are found by title, ids never show. */
const PURPOSE_TITLES: Record<string, string[]> = {
  eval: ["评测评委", "Eval judge"],
  image: ["图片生成", "Image generation"],
  title: ["会话标题", "Conversation titles"],
  compaction: ["摘要压缩", "Compaction"],
  "notes.summarize": ["摘要", "Summarize"],
  subagent_fast: ["Sub-agent: fast"],
  subagent_standard: ["Sub-agent: standard"],
  subagent_capable: ["Sub-agent: capable"],
};

/** A purpose's box: its own FormSection, named by the purpose's label. */
const purposeRow = (purpose: string): HTMLElement | null => {
  const titles = PURPOSE_TITLES[purpose] ?? [];
  return (
    [...document.querySelectorAll<HTMLElement>('[data-part="form-section"]')].find((el) =>
      titles.includes(el.getAttribute("aria-label") ?? ""),
    ) ?? null
  );
};

/** The purpose's folded parameters: the Disclosure's summary button. */
const paramsToggle = (box: ReturnType<typeof within>, locale: "zh" | "en" = "en") =>
  box.getByRole("button", {
    name: new RegExp(`^${msgs[locale].models.purpose.paramsAllDefault.split(" · ")[0]} · `),
  });

const purposeBox = async (purpose: string) =>
  within(
    await vi.waitFor(() => {
      const el = purposeRow(purpose);
      if (!el) throw new Error(`no purpose ${purpose}`);
      return el;
    }),
  );

beforeAll(() =>
  preloadRoute(
    "/admin/capabilities/models",
    "/admin/capabilities/models/alpha",
    "/capabilities/models",
  ),
);
beforeEach(() => {
  resetNavigation("/admin/capabilities/models");
  // The tabs and the open provider live in the address: every test starts on a bare one
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("导航", () => {
  it("/capabilities/models belongs to Customize", () => {
    expect(activeNavOf("/capabilities/models")).toBe("personalize");
    expect(activeNavOf("/admin/capabilities/models")).toBe("admin");
  });
});

describe("Admin model services and provider details", () => {
  it.each(LOCALES)(
    "shows the provider’s model capabilities, context windows and prices (%s)",
    async (locale) => {
      const m = msgs[locale];
      adminRoutes();
      const { container } = await renderRouteWithCache(
        "/admin/capabilities/models/alpha",
        lastStubRoutes(),
        {
          locale,
        },
      );
      // The sidebar provides navigation; the provider has its own detail frame.
      expect(template("DetailPage")).not.toBeNull();
      expect(container.querySelector(".cb-settings-nav")).toBeNull();
      const table = await screen.findByRole("table", { name: "alpha" });
      const large = within(table).getByText("Alpha Large").closest("tr") as HTMLElement;
      // Each capability is a non-breaking unit of text.
      const caps = [m.models.capability.tools, m.models.capability.vision];
      // the model name wraps too; the capabilities cell is the wrapping list
      const capsCell = [...large.querySelectorAll('td[data-wrap="true"]')].find((td) =>
        td.querySelector('[data-part="cell-list-item"]'),
      ) as HTMLElement;
      expect(capsCell.textContent).toBe([...caps, m.models.capability.reasoning].join(" · "));
      expect(
        [...capsCell.querySelectorAll('[data-part="cell-list-item"]')].map((i) => i.textContent),
      ).toEqual([`${caps[0]} ·`, `${caps[1]} ·`, m.models.capability.reasoning]);
      // The capability cell wraps to show every capability.
      expect(capsCell.getAttribute("data-wrap")).toBe("true");
      // The price columns are narrowed to their figures so the table fits the 1120 content width
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        const th = within(table).getByRole("columnheader", { name: m.models.admin.columns[k] });
        expect(th.style.width).toBe("80px");
      }
      // The model column keeps a 240 px minimum so names are not cut to "deepseek/dee"
      const head = within(table).getByRole("columnheader", { name: m.models.admin.columns.model });
      expect(head.style.width).toBe("240px");
      expect(within(large).getByText("200,000")).toBeTruthy();
      expect(within(large).getByText("3")).toBeTruthy();
      expect(within(large).getByText("15")).toBeTruthy();
      expect(within(large).getByText("0.3")).toBeTruthy();
      expect(within(large).getByText(m.models.admin.sameAsInput)).toBeTruthy();
      const small = within(table).getByText("Alpha Small").closest("tr") as HTMLElement;
      expect(within(small).getAllByText("—").length).toBeGreaterThanOrEqual(2);
      // The price note uses the currency from deployment settings.
      expect(
        screen.getByText(fill(m.models.admin.providers.description, { currency: "EUR" })),
      ).toBeTruthy();
    },
  );

  it.each(LOCALES)("shows a failed connection and opens its configuration (%s)", async (locale) => {
    const m = msgs[locale];
    adminRoutes();
    await renderRouteWithCache("/admin/capabilities/models/broken", lastStubRoutes(), { locale });
    expect(screen.getByRole("heading", { level: 1, name: "broken" })).toBeTruthy();
    expect(
      screen.getByText(fill(m.models.admin.providerError, { provider: "broken" })),
    ).toBeTruthy();
    expect(screen.queryByText(BROKEN.error)).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText(BROKEN.error)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    const contextual = screen.getByRole("button", { name: m.models.admin.detail.checkConfig });
    expect(contextual.getAttribute("data-variant")).toBe("default");
    await user.click(contextual);
    expect(await screen.findByRole("dialog", { name: "broken" })).toBeTruthy();
  });

  it.each(LOCALES)(
    "explains organization-managed connections and offers platform setup (%s)",
    async (locale) => {
      const m = msgs[locale];
      adminRoutes({
        "GET /api/v1/admin/extensions/own/config": () =>
          json(200, {
            plugin: "own",
            version: "1.0.0",
            configurable: true,
            schema: {
              type: "object",
              properties: { endpoint: { type: "string", title: "Endpoint" } },
            },
            fields: [
              { path: "endpoint", secret: false, hot: true, source: "unset", readonly: false },
            ],
            valid: true,
            validated: true,
            issues: [],
          }),
        "GET /api/v1/admin/extensions/own/org-overrides": () => json(200, { overrides: [] }),
      });
      resetNavigation("/admin/capabilities/models/own");
      await renderRouteWithCache("/admin/capabilities/models/own", lastStubRoutes(), { locale });
      const d = m.models.admin.detail;
      expect(screen.getByText(fill(d.orgConfigured, { provider: "own" }))).toBeTruthy();
      const header = within(screen.getByRole("banner"));
      expect(header.getByRole("link", { name: m.path.admin.models }).getAttribute("href")).toBe(
        "/admin/capabilities/models",
      );
      expect(header.getByText("own · v1.0.0")).toBeTruthy();
      expect(header.getByRole("link", { name: d.extension }).getAttribute("href")).toBe(
        "/admin/plugins/extensions/own",
      );
      expect(screen.queryByRole("table")).toBeNull();
      const user = userEvent.setup();
      const contextual = screen.getByRole("button", { name: d.configurePlatform });
      expect(contextual.getAttribute("data-variant")).toBe("default");
      await user.click(contextual);
      const dialog = await screen.findByRole("dialog", { name: "own" });
      expect(await within(dialog).findByRole("textbox", { name: /Endpoint/ })).toBeTruthy();
      await user.keyboard("{Escape}");
      await user.click(header.getByRole("button", { name: d.configure }));
      expect(await screen.findByRole("dialog", { name: "own" })).toBeTruthy();
    },
  );

  it("the model service Sheet says its config read failed and reads again on 重试", async () => {
    let fail = true;
    const config = {
      plugin: "own",
      version: "1.0.0",
      configurable: true,
      schema: { type: "object", properties: { endpoint: { type: "string", title: "Endpoint" } } },
      fields: [{ path: "endpoint", secret: false, hot: true, source: "unset", readonly: false }],
      valid: true,
      validated: true,
      issues: [],
    };
    adminRoutes({
      "GET /api/v1/admin/extensions/own/config": () =>
        fail ? json(500, { error: { code: "internal", message: "boom" } }) : json(200, config),
      "GET /api/v1/admin/extensions/own/org-overrides": () => json(200, { overrides: [] }),
    });
    resetNavigation("/admin/capabilities/models/own");
    await renderRouteWithCache("/admin/capabilities/models/own", lastStubRoutes(), {
      locale: "en",
    });
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: en.models.admin.detail.configurePlatform }),
    );
    const dialog = await screen.findByRole("dialog", { name: "own" });
    expect(await within(dialog).findByText(en.admin.extensions.loadFailed)).toBeTruthy();
    fail = false;
    await user.click(within(dialog).getByRole("button", { name: en.admin.extensions.retry }));
    expect(await within(dialog).findByRole("textbox", { name: /Endpoint/ })).toBeTruthy();
  });

  it.each(["unknown", "market-only"])(
    "returns not-found for an uninstalled provider: %s",
    async (plugin) => {
      adminRoutes({
        "GET /api/v1/admin/marketplaces/entries": () =>
          json(200, { items: [{ name: "market-only" }] }),
      });
      const route = `/admin/capabilities/models/${plugin}`;
      await expect(renderRouteWithCache(route, lastStubRoutes())).rejects.toThrow(
        "NEXT_HTTP_ERROR_FALLBACK;404",
      );
    },
  );

  it("uses the admin access gate before resolving the provider", async () => {
    adminRoutes();
    const { calls } = await renderRouteWithCache(
      "/admin/capabilities/models/unknown",
      lastStubRoutes(),
      {
        me: NOT_ADMIN,
      },
    );
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    expect(calls.some((call) => call.url.includes("/admin/"))).toBe(false);
  });

  it.each(LOCALES)(
    "edits a declared cache-write tier and shows its saved price (%s)",
    async (locale) => {
      const m = msgs[locale];
      const p = m.models.admin.price;
      const next = {
        provider: "alpha",
        model: "alpha-small",
        inputPerMTok: 0.25,
        outputPerMTok: 1.25,
        cacheReadPerMTok: null,
        cacheWritePerMTok: null,
        cacheWritePerMTokByTtl: { 3600: 2.5 },
      };
      const calls = adminRoutes({
        "PUT /api/v1/admin/model-prices": () =>
          json(200, { prices: [PRICE, next], currency: "EUR" }),
      });
      await renderRouteWithCache("/admin/capabilities/models/alpha", lastStubRoutes(), { locale });
      const table = await screen.findByRole("table", { name: "alpha" });
      const inTable = within(table);
      const row = () => inTable.getByText("Alpha Small").closest("tr") as HTMLElement;
      const user = userEvent.setup();
      await user.click(within(row()).getByRole("button", { name: ROW_ACTIONS[locale] }));
      await user.click(
        await screen.findByRole("menuitem", { name: m.models.admin.menu.editPrice }),
      );
      await user.type(await inTable.findByRole("textbox", { name: p.input }), "0.25");
      await user.type(inTable.getByRole("textbox", { name: p.output }), "1.25");
      const tierLabel =
        locale === "en"
          ? "Cache write, 3600 s (per million tokens)"
          : "缓存写，3600 秒（每百万 token）";
      const tier = inTable.getByRole("textbox", { name: tierLabel });
      await user.type(tier, "-1");
      const save = inTable.getByRole("button", {
        name: fill(p.saveLabel, { model: "Alpha Small" }),
      }) as HTMLButtonElement;
      expect(save.disabled).toBe(true);
      await user.clear(tier);
      await user.type(tier, "2.5");
      await user.click(save);
      await vi.waitFor(() => expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual(next));
      expect(await screen.findByText(fill(p.saved, { model: "Alpha Small" }))).toBeTruthy();
      await vi.waitFor(() => expect(inTable.queryByRole("textbox", { name: p.input })).toBeNull());
      expect(within(row()).getByText("0.25")).toBeTruthy();
      expect(within(row()).getByText("1.25")).toBeTruthy();
      expect(
        within(row()).getByText(locale === "en" ? "3600 s · 2.5" : "3600 秒 · 2.5"),
      ).toBeTruthy();
    },
  );

  it("clears a saved tier that the provider no longer declares", async () => {
    const p = en.models.admin.price;
    const calls = adminRoutes({
      "GET /api/v1/admin/models": () =>
        json(200, { ...ADMIN_MODELS, prices: [{ ...PRICE, cacheWritePerMTokByTtl: { 300: 0 } }] }),
      "PUT /api/v1/admin/model-prices": () => json(200, { prices: [PRICE], currency: "EUR" }),
    });
    await renderRouteWithCache("/admin/capabilities/models/alpha", lastStubRoutes());
    const table = await screen.findByRole("table", { name: "alpha" });
    const inTable = within(table);
    const row = inTable.getByText("Alpha Large").closest("tr") as HTMLElement;
    expect(within(row).getByText("300 s · 0")).toBeTruthy();
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: ROW_ACTIONS.en }));
    await user.click(await screen.findByRole("menuitem", { name: en.models.admin.menu.editPrice }));
    const tier = inTable.getByRole("textbox", {
      name: fill(p.cacheTier, { ttl: 300 }),
    }) as HTMLInputElement;
    expect(tier.value).toBe("0");
    await user.clear(tier);
    await user.click(
      inTable.getByRole("button", { name: fill(p.saveLabel, { model: "Alpha Large" }) }),
    );
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        ...PRICE,
        cacheWritePerMTokByTtl: {},
      }),
    );
  });

  it("disables saving invalid prices or prices without an output rate", async () => {
    const p = en.models.admin.price;
    const calls = adminRoutes();
    await renderRouteWithCache("/admin/capabilities/models/alpha", lastStubRoutes());
    const table = await screen.findByRole("table", { name: "alpha" });
    const inTable = within(table);
    const row = inTable.getByText("Alpha Small").closest("tr") as HTMLElement;
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: ROW_ACTIONS.en }));
    await user.click(await screen.findByRole("menuitem", { name: en.models.admin.menu.editPrice }));
    const input = await inTable.findByRole("textbox", { name: p.input });
    await user.type(input, "-1");
    const save = inTable.getByRole("button", {
      name: fill(p.saveLabel, { model: "Alpha Small" }),
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(inTable.getByText(`${p.invalid}`)).toBeTruthy();
    await user.clear(input);
    await user.type(input, "1");
    expect(save.disabled).toBe(true);
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
  });

  it("clears a model’s prices with a null price", async () => {
    const calls = adminRoutes({
      "PUT /api/v1/admin/model-prices": () => json(200, { prices: [], currency: "EUR" }),
    });
    await renderRouteWithCache("/admin/capabilities/models/alpha", lastStubRoutes());
    const table = await screen.findByRole("table", { name: "alpha" });
    const row = () => within(table).getByText("Alpha Large").closest("tr") as HTMLElement;
    const user = userEvent.setup();
    await user.click(within(row()).getByRole("button", { name: ROW_ACTIONS.en }));
    await user.click(
      await screen.findByRole("menuitem", { name: en.models.admin.menu.clearPrice }),
    );
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        provider: "alpha",
        model: "alpha-large",
        price: null,
      }),
    );
    await vi.waitFor(() => expect(within(row()).queryByText("15")).toBeNull());
  });

  it.each(LOCALES)(
    "renders localized purpose descriptions and clears the judge warning after saving (%s)",
    async (locale) => {
      const m = msgs[locale];
      const calls = adminRoutes({
        "PUT /api/v1/admin/model-purposes/eval": (c) => {
          const t = (bodyOf(c) as { target: unknown }).target;
          return json(200, {
            purpose: evalView({
              default: t,
              effective: t,
              unsetWarning: t === null ? EVAL_UNSET_WARNING : null,
            }),
          });
        },
      });
      await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes(), {
        locale,
      });
      expect(await screen.findByText(EVAL_UNSET_WARNING[locale])).toBeTruthy();
      // The eval row carries the warning (a warn line with its icon), not a line above the rows
      expect((await purposeBox("eval")).getByText(EVAL_UNSET_WARNING[locale])).toBeTruthy();
      const plugin = await purposeBox("notes.summarize");
      expect(plugin.getByText(PLUGIN_DESCRIPTION[locale])).toBeTruthy();
      const ev = await purposeBox("eval");
      expect(ev.getByText(EVAL_DESCRIPTION[locale])).toBeTruthy();
      // Purpose ids are internal: never on the page
      expect(document.querySelector('[data-part="item-list-code"]')).toBeNull();
      expect(document.body.textContent).not.toContain("notes.summarize");
      // No save per purpose: the page has one ActionRow, shown once something changed
      expect(ev.queryByRole("button")).toBeNull();
      expect(document.querySelector('[data-part="action-row"]')).toBeNull();
      const user = userEvent.setup();
      await pickOption(
        ev.getByRole("combobox", { name: m.models.purpose.model }),
        "alpha/alpha-large",
        user,
      );
      // The chosen model's parameters (ModelParams) fold away, closed by default
      const toggle = paramsToggle(ev, locale);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.textContent).toContain(m.models.purpose.paramsAllDefault);
      expect(ev.queryByRole("radiogroup")).toBeNull();
      await user.click(toggle);
      const effort = ev.getByRole("radiogroup", { name: locale === "zh" ? "思考深度" : "Effort" });
      await user.click(within(effort).getByRole("radio", { name: m.agents.params.effort.high }));
      // the summary counts the parameters set away from the default
      expect(paramsToggle(ev, locale).textContent).toContain(
        fill(m.models.purpose.paramsCustomized, { n: 1 }),
      );
      expect(actionRow().getByText(UNSAVED_ONE[locale])).toBeTruthy();
      await user.click(actionRow().getByRole("button", { name: m.models.purpose.save }));
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
          target: target("alpha-large", { effort: "high" }),
        }),
      );
      // Only the changed purpose is written
      expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
      await vi.waitFor(() => expect(screen.queryByText(EVAL_UNSET_WARNING[locale])).toBeNull());
      expect(await screen.findByText(SAVED_ONE[locale])).toBeTruthy();
      await vi.waitFor(() => expect(document.querySelector('[data-part="action-row"]')).toBeNull());
    },
  );

  it("validation_failed: a parameter error opens the folded parameters and shows under its field", async () => {
    adminRoutes({
      "PUT /api/v1/admin/model-purposes/eval": () =>
        json(400, {
          error: {
            code: "validation_failed",
            message: "invalid",
            details: [{ path: "target.params.effort", message: "bad" }],
          },
        }),
    });
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes());
    const ev = await purposeBox("eval");
    const user = userEvent.setup();
    await pickOption(
      ev.getByRole("combobox", { name: en.models.purpose.model }),
      "alpha/alpha-large",
      user,
    );
    await user.click(paramsToggle(ev));
    await user.click(
      within(ev.getByRole("radiogroup", { name: "Effort" })).getByRole("radio", { name: "Low" }),
    );
    // folded again before the save: the error has to open it
    await user.click(paramsToggle(ev));
    expect(ev.queryByRole("radiogroup")).toBeNull();
    await user.click(actionRow().getByRole("button", { name: en.models.purpose.save }));
    expect(await ev.findByText(`${en.agents.params.invalid}`)).toBeTruthy();
    expect(paramsToggle(ev).getAttribute("aria-expanded")).toBe("true");
    expect(ev.getByRole("radiogroup", { name: "Effort" })).toBeTruthy();
    // The failed purpose stays changed: the ActionRow keeps it and counts the error
    expect(actionRow().getByText(UNSAVED_ONE.en)).toBeTruthy();
  });

  it("omits the description line for a plugin purpose without a description", async () => {
    adminRoutes({
      "GET /api/v1/admin/model-purposes": () =>
        json(200, { purposes: [pluginView({ description: null })] }),
    });
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes());
    expect(await screen.findByRole("heading", { name: "Summarize" })).toBeTruthy();
    const section = purposeRow("notes.summarize");
    expect(section).not.toBeNull();
    expect(section?.querySelector(".cb-form-section-description")).toBeNull();
  });

  it("非超级管理员：没有访问权限，不请求后台接口", async () => {
    const calls = stubApi({});
    await renderRouteWithCache("/admin/capabilities/models", lastStubRoutes(), { me: NOT_ADMIN });
    expect(template("StatusPage")?.getAttribute("data-kind")).toBe("no-access");
    expect(calls).toEqual([]);
  });
});

describe("one box is enough (acceptance item AB)", () => {
  const noNested = () => expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);

  it("/admin/capabilities/models: purpose sections stack beside the capability menu", async () => {
    const three = [
      evalView(),
      evalView({ purpose: "title", label: { zh: "会话标题", en: "Conversation titles" } }),
      pluginView(),
    ];
    adminRoutes({
      "GET /api/v1/admin/model-purposes": () => json(200, { purposes: three }),
    });
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes());
    const ev = await purposeBox("eval");
    const sections = [...document.querySelectorAll<HTMLElement>('[data-part="form-section"]')];
    expect(sections.map((s) => s.getAttribute("aria-label"))).toEqual([
      "Eval judge",
      "Conversation titles",
      "Summarize",
    ]);
    // The capability menu occupies the side column.
    expect(new Set(sections.map((s) => s.parentElement)).size).toBe(1);

    expect(formSectionLayout(sections[0] as HTMLElement)).toBe("stacked");
    // The page description and the purpose description appear in their respective headings.
    expect(screen.getByText(en.models.admin.pageDescription)).toBeTruthy();
    const head = sections[0]?.querySelector('[data-part="form-section-head"]') as HTMLElement;
    expect(within(head).getByText(EVAL_DESCRIPTION.en)).toBeTruthy();
    // the warning stays in the purpose's card, the model select in it
    const card = sections[0]?.querySelector('[data-part="form-card"]') as HTMLElement;
    expect(within(card).getByText(EVAL_UNSET_WARNING.en)).toBeTruthy();
    expect(within(card).getByRole("combobox", { name: en.models.purpose.model })).toBeTruthy();
    // no model chosen: no parameters to fold
    expect(ev.queryByRole("button", { name: /Parameters/ })).toBeNull();
    // the models tab is not drawn
    expect(screen.queryByRole("table")).toBeNull();
    noNested();
  });

  it("/admin/capabilities/models purpose defaults: a chosen model's parameters fold, closed, with no box inside", async () => {
    adminRoutes({
      "GET /api/v1/admin/model-purposes": () =>
        json(200, {
          purposes: [
            evalView({
              default: target("alpha-large", { effort: "high" }),
              effective: target("alpha-large", { effort: "high" }),
            }),
            evalView({
              purpose: "title",
              label: { zh: "会话标题", en: "Conversation titles" },
              default: target("alpha-small"),
              effective: target("alpha-small"),
            }),
          ],
        }),
    });
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes());
    const ev = await purposeBox("eval");
    const toggle = paramsToggle(ev);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain(fill(en.models.purpose.paramsCustomized, { n: 1 }));
    // a model that declares no parameters draws no disclosure
    expect((await purposeBox("title")).queryByRole("button", { name: /Parameters/ })).toBeNull();
    // two sections: stacked
    expect(
      formSectionLayout(document.querySelector('[data-part="form-section"]') as HTMLElement),
    ).toBe("stacked");
    const user = userEvent.setup();
    await user.click(toggle);
    expect(ev.getByRole("radiogroup", { name: "Effort" })).toBeTruthy();
    noNested();
  });

  it("/admin/capabilities/models purpose defaults while loading: the purposes stack beside the menu", async () => {
    stubApi({
      "GET /api/v1/admin/models": () => json(200, ADMIN_MODELS),
      "GET /api/v1/admin/model-purposes": () => new Promise<Response>(() => {}),
      "GET /api/v1/admin/extensions": () => json(200, { extensions: [], drainSeconds: 30 }),
      "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [] }),
    });
    await renderRouteEmptyCache("/admin/capabilities/models?tab=purposes", lastStubRoutes());
    const first = await vi.waitFor(() => {
      const el = document.querySelector('[data-part="form-section"]');
      if (el === null) throw new Error("no loading sections yet");
      return el as HTMLElement;
    });
    expect(document.querySelectorAll('[data-part="form-section"]')).toHaveLength(11);
    expect(formSectionLayout(first)).toBe("stacked");
    noNested();
  });

  it("lists installed providers once and opens a separate detail from the title link", async () => {
    adminRoutes();
    const { navigate } = await renderRouteWithCache("/admin/capabilities/models", lastStubRoutes());
    const list = screen.getByRole("list", { name: en.models.admin.setup.title });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    expect(within(rows[0] as HTMLElement).getByText("2 models")).toBeTruthy();
    expect(
      within(rows[1] as HTMLElement)
        .getByText(en.models.serviceStatus.connectionFailed)
        .getAttribute("data-tone"),
    ).toBe("fail");
    expect(
      within(rows[2] as HTMLElement).getByText(en.models.serviceStatus.orgConfigured),
    ).toBeTruthy();
    expect(
      within(rows[3] as HTMLElement).getByText(en.admin.extensions.status.pending_config),
    ).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      screen.queryByText(fill(en.models.admin.providers.description, { currency: "EUR" })),
    ).toBeNull();
    const href = within(list).getByRole("link", { name: "alpha" }).getAttribute("href");
    expect(href).toBe("/admin/capabilities/models/alpha");
    expect((rows[0] as HTMLElement).querySelector('[data-part="provider-meta"]')?.textContent).toBe(
      "alpha · v1.0.0",
    );
    expect(document.querySelector('[data-columns="list-detail"]')).toBeNull();

    await navigate(href as string);
    expect(screen.queryByRole("list", { name: en.models.admin.setup.title })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "alpha" })).toBeTruthy();
    const chat = screen.getByRole("region", { name: en.models.kind.chat });
    expect(chat.getAttribute("data-variant")).toBe("divided");
    // its count and bulk switches sit in the heading row, not in a table toolbar
    expect(chat.querySelector('[data-part="table-toolbar"]')).toBeNull();
    const head = chat.querySelector('[data-part="subsection-head"]') as HTMLElement;
    expect(within(head).getByText("2")).toBeTruthy();
    // both bulk buttons share one variant: a disabled one reads as off, never as the primary
    const bulk = [en.models.catalog.turnAllOff, en.models.catalog.turnAllOn].map((name) =>
      within(head).getByRole("button", { name }),
    );
    expect(bulk.map((b) => b.getAttribute("data-variant"))).toEqual(["default", "default"]);
    // the model name wraps inside its cell, which never widens the table (not a wrap column)
    const name = within(chat).getByText("Alpha Large");
    expect(name.getAttribute("data-pre")).toBe("true");
    expect(name.closest("td")?.getAttribute("data-wrap")).toBeNull();
    expect(within(chat).getByRole("table", { name: "alpha" })).toBeTruthy();
    noNested();
  });

  it("loads one service list without a split pane or an inline model table", async () => {
    stubApi({
      "GET /api/v1/admin/models": () => new Promise<Response>(() => {}),
      "GET /api/v1/admin/model-purposes": () => json(200, { purposes: [] }),
      "GET /api/v1/admin/extensions": () => json(200, { extensions: [], drainSeconds: 30 }),
      "GET /api/v1/admin/marketplaces/entries": () => json(200, { items: [] }),
    });
    await renderRouteEmptyCache("/admin/capabilities/models", lastStubRoutes());
    expect(await screen.findByText(en.models.admin.setup.title)).toBeTruthy();
    expect(document.querySelectorAll('[data-part="form-section"]')).toHaveLength(1);
    expect(document.querySelector('[data-part="table"]')).toBeNull();
    noNested();
  });

  it("/capabilities/models: purpose sections stack beside the settings navigation", async () => {
    resetNavigation("/capabilities/models");
    stubApi({
      "GET /api/v1/orgs/o1/model-purposes": () => json(200, { purposes: [evalView()] }),
      "GET /api/v1/orgs/o1/models": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/models/catalog": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
    });
    await renderRouteWithCache("/capabilities/models?tab=purposes", lastStubRoutes());
    const ev = await purposeBox("eval");
    expect(ev.getByText(EVAL_UNSET_WARNING.en)).toBeTruthy();
    const section = purposeRow("eval") as HTMLElement;
    const card = section.querySelector('[data-part="form-card"]') as HTMLElement;
    expect(card.querySelector('[data-part="card"]')).toBeNull();
    expect(formSectionLayout(section)).toBe("stacked");
    expect(screen.getByText(en.models.org.pageDescription)).toBeTruthy();
    noNested();
  });
});

describe("provider icons (maintainer decision 2026-11-08)", () => {
  it("/admin/capabilities/models: a provider row draws its plugin's icon, one without its initial", async () => {
    const icon = "/api/v1/admin/catalog/items/i1/icon?v=1.0.0";
    adminRoutes({
      "GET /api/v1/admin/models": () =>
        json(200, {
          ...ADMIN_MODELS,
          providers: [
            { ...ALPHA, icon },
            { ...BROKEN, icon: null },
          ],
        }),
    });
    await renderRouteWithCache("/admin/capabilities/models", lastStubRoutes());
    const list = await screen.findByRole("list", { name: en.models.admin.setup.title });
    const tiles = [...list.querySelectorAll<HTMLElement>('[data-part="object-mark"]')];
    expect(tiles).toHaveLength(4);
    const img = tiles[0]?.querySelector('img[data-part="mark-image"]');
    expect(img?.getAttribute("src")).toBe(icon);
    expect(img?.getAttribute("alt")).toBe("");
    expect(tiles[1]?.querySelector("img")).toBeNull();
    expect(tiles[1]?.textContent).toBe("B");
  });
});

describe("sub-agent model tiers on the purposes page", () => {
  it.each(LOCALES)("the three tiers show the description from the API (%s)", async (locale) => {
    const description = { zh: "派发档位说明。", en: "Details for the dispatch tier." };
    resetNavigation("/capabilities/models");
    const tier = (purpose: string, en: string) =>
      evalView({ purpose, label: { zh: en, en }, description });
    stubApi({
      "GET /api/v1/orgs/o1/model-purposes": () =>
        json(200, {
          purposes: [
            evalView(),
            tier("subagent_fast", "Sub-agent: fast"),
            tier("subagent_standard", "Sub-agent: standard"),
            tier("subagent_capable", "Sub-agent: capable"),
          ],
        }),
      "GET /api/v1/orgs/o1/models": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/models/catalog": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
    });
    await renderRouteWithCache("/capabilities/models?tab=purposes", lastStubRoutes(), { locale });
    const box = (p: string) =>
      vi.waitFor(() => {
        const el = purposeRow(p);
        if (!el) throw new Error(`no purpose ${p}`);
        return el;
      });
    for (const p of ["subagent_fast", "subagent_standard", "subagent_capable"]) {
      expect((await box(p)).textContent).toContain(description[locale]);
    }
    expect((await box("eval")).textContent).not.toContain(description[locale]);
  });

  it.each(LOCALES)("the title purpose shows the description from the API (%s)", async (locale) => {
    const description = { zh: "会话标题用途说明。", en: "Details for conversation titles." };
    resetNavigation("/capabilities/models");
    stubApi({
      "GET /api/v1/orgs/o1/model-purposes": () =>
        json(200, {
          purposes: [
            evalView({
              purpose: "title",
              label: { zh: "会话标题", en: "Conversation titles" },
              description,
            }),
          ],
        }),
      "GET /api/v1/orgs/o1/models": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/models/catalog": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
    });
    await renderRouteWithCache("/capabilities/models?tab=purposes", lastStubRoutes(), { locale });
    expect((await purposeBox("title")).getByText(description[locale])).toBeTruthy();
  });
});

describe("/capabilities/models for organization admins", () => {
  const orgRoutes = (purposes: unknown[], extra: Record<string, (c: Call) => Response> = {}) =>
    stubApi({
      "GET /api/v1/orgs/o1/model-purposes": () => json(200, { purposes }),
      "GET /api/v1/orgs/o1/models": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/models/catalog": () => json(200, { providers: [ALPHA] }),
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
      ...extra,
    });

  it.each(LOCALES)(
    "显示部署默认；覆盖 → PUT 组织接口；恢复默认 → target null（%s）",
    async (locale) => {
      const m = msgs[locale];
      const def = target("alpha-small");
      resetNavigation("/capabilities/models");
      const calls = orgRoutes([evalView({ default: def, effective: def })], {
        "PUT /api/v1/orgs/o1/model-purposes/eval": (c) => {
          const t = (bodyOf(c) as { target: unknown }).target;
          return json(200, {
            purpose: evalView({ default: def, override: t, effective: t ?? def }),
          });
        },
      });
      const { container } = await renderRouteWithCache(
        "/capabilities/models?tab=purposes",
        lastStubRoutes(),
        { locale },
      );
      expect(template("SettingsPage")).not.toBeNull();
      const current = container.querySelector('.cb-settings-nav [aria-current="page"]');
      expect(current?.textContent).toBe(m.connections.nav.models);
      expect(current?.getAttribute("href")).toBe("/capabilities/models");
      const ev = await purposeBox("eval");
      // The deployment default rides on the select's default option, not a line of its own
      const defText = fill(m.models.purpose.useDefault, { target: "alpha / Alpha Small" });
      const select = () => ev.getByRole("combobox", { name: m.models.purpose.model });
      expect(select().textContent).toContain(defText);
      expect(ev.queryByText(m.models.purpose.overridden)).toBeNull();
      expect(ev.queryByRole("button")).toBeNull();
      const user = userEvent.setup();
      await pickOption(
        ev.getByRole("combobox", { name: m.models.purpose.model }),
        "alpha/alpha-large",
        user,
      );
      await user.click(actionRow().getByRole("button", { name: m.models.purpose.save }));
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
          target: target("alpha-large"),
        }),
      );
      const overridden = await ev.findByText(m.models.purpose.overridden);
      // the answer is written into the cached purposes: nothing is read again
      expect(calls.filter((c) => c.method === "GET")).toEqual([]);
      // A state reads as muted text, never an accent badge
      expect(overridden.closest(".cb-badge")).toBeNull();
      // Restoring the default is choosing 「使用部署默认」 and saving
      await pickOption(ev.getByRole("combobox", { name: m.models.purpose.model }), "", user);
      await user.click(actionRow().getByRole("button", { name: m.models.purpose.save }));
      await vi.waitFor(() =>
        expect(bodyOf(calls.filter((c) => c.method === "PUT")[1])).toEqual({ target: null }),
      );
      await vi.waitFor(() => expect(ev.queryByText(m.models.purpose.overridden)).toBeNull());
      expect(
        (ev.getByRole("combobox", { name: m.models.purpose.model }) as HTMLButtonElement).value,
      ).toBe("");
      expect(select().textContent).toContain(defText);
    },
  );

  it("shows the unset warning from the API when neither deployment default nor org override is set", async () => {
    resetNavigation("/capabilities/models");
    orgRoutes([evalView()]);
    await renderRouteWithCache("/capabilities/models?tab=purposes", lastStubRoutes());
    expect(await screen.findByText(EVAL_UNSET_WARNING.en)).toBeTruthy();
    const ev = await purposeBox("eval");
    expect(ev.getByRole("combobox", { name: en.models.purpose.model }).textContent).toContain(
      fill(en.models.purpose.useDefault, { target: en.models.purpose.unset }),
    );
  });

  it("设置导航：管理员看到「模型用途」", async () => {
    resetNavigation("/capabilities/models");
    orgRoutes([evalView()]);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes());
    expect(await screen.findByRole("link", { name: en.connections.nav.models })).toBeTruthy();
  });
});

describe("the image purpose", () => {
  const IMG = {
    provider: "pix",
    plugin: "pix",
    status: "ok",
    models: [
      {
        id: "pix-1",
        displayName: "Pix One",
        kind: "image_generation",
        contextWindow: 0,
        maxOutputTokens: 0,
        capabilities: caps({ tools: false }),
        parameters: [],
      },
    ],
  };
  const IMAGE_WARNING = {
    zh: "有可用的图片生成模型，但还没设置：智能体不能生成图片。",
    en: "Image generation models are available, but no model is set: agents cannot generate images.",
  };
  const imageView = (over: Record<string, unknown> = {}) => ({
    purpose: "image",
    kind: "image_generation",
    label: { zh: "图片生成", en: "Image generation" },
    description: { zh: "图片生成用途说明。", en: "Details for image generation." },
    declaredBy: "kernel",
    declaredByName: null,
    default: null,
    override: null,
    effective: null,
    unsetWarning: null,
    ...over,
  });
  const routes = (view: Record<string, unknown>) =>
    adminRoutes({
      "GET /api/v1/admin/models": () => json(200, { ...ADMIN_MODELS, providers: [ALPHA, IMG] }),
      "GET /api/v1/admin/model-purposes": () => json(200, { purposes: [evalView(), view] }),
    });

  it("the image purpose offers only image models", async () => {
    routes(imageView());
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes(), {
      locale: "en",
    });
    const box = await purposeBox("image");
    const labels = fieldOptionLabels(box.getByRole("combobox", { name: en.models.purpose.model }));
    expect(labels.some((l) => l.includes("Pix One"))).toBe(true);
    expect(labels.some((l) => l.includes("Alpha"))).toBe(false);
  });

  it.each(LOCALES)("shows unsetWarning in the viewer locale when present (%s)", async (locale) => {
    routes(imageView({ unsetWarning: IMAGE_WARNING }));
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes(), {
      locale,
    });
    const box = await purposeBox("image");
    expect(box.getByText(IMAGE_WARNING[locale])).toBeTruthy();
  });

  it("hides the warning when unsetWarning is null", async () => {
    routes(imageView({ unsetWarning: null }));
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes(), {
      locale: "en",
    });
    const box = await purposeBox("image");
    expect(box.queryByText(IMAGE_WARNING.en)).toBeNull();
    cleanup();
    adminRoutes({
      "GET /api/v1/admin/model-purposes": () =>
        json(200, { purposes: [evalView({ unsetWarning: null }), imageView()] }),
    });
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes(), {
      locale: "en",
    });
    expect((await purposeBox("eval")).queryByText(EVAL_UNSET_WARNING.en)).toBeNull();
    expect((await purposeBox("image")).queryByText(IMAGE_WARNING.en)).toBeNull();
  });
});

describe("the compaction purpose", () => {
  const description = { zh: "摘要压缩用途说明。", en: "Details for compaction." };
  const compactionView = (over: Record<string, unknown> = {}) => ({
    purpose: "compaction",
    kind: "chat",
    label: { zh: "摘要压缩", en: "Compaction" },
    description,
    declaredBy: "kernel",
    declaredByName: null,
    default: null,
    override: null,
    effective: null,
    unsetWarning: null,
    ...over,
  });

  it.each(LOCALES)("lists it with its API description and saves it (%s)", async (locale) => {
    const calls = adminRoutes({
      "GET /api/v1/admin/model-purposes": () => json(200, { purposes: [compactionView()] }),
      "PUT /api/v1/admin/model-purposes/compaction": (c) => {
        const t = (bodyOf(c) as { target: unknown }).target;
        return json(200, { purpose: compactionView({ default: t, effective: t }) });
      },
    });
    await renderRouteWithCache("/admin/capabilities/models?tab=purposes", lastStubRoutes(), {
      locale,
    });
    const box = await purposeBox("compaction");
    expect(box.getByText(description[locale])).toBeTruthy();
    const user = userEvent.setup();
    await pickOption(
      box.getByRole("combobox", { name: msgs[locale].models.purpose.model }),
      "alpha/alpha-large",
      user,
    );
    await user.click(actionRow().getByRole("button", { name: msgs[locale].models.purpose.save }));
    await vi.waitFor(() =>
      expect(
        calls.some((c) => c.method === "PUT" && c.url.endsWith("/model-purposes/compaction")),
      ).toBe(true),
    );
  });
});
