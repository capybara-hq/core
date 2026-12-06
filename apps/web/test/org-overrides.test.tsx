import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("../src/lib/browser", () => ({ navigateBrowser: vi.fn() }));

const BASE = "/api/v1/orgs/o1";
const OVERRIDES = `${BASE}/extensions/bailian/overrides`;
const msgs = { zh, en } as const;
const MEMBER: Me = {
  ...ME,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};

/** An extension whose deployment config has overridable fields, as the org's list answers it. */
const BAILIAN = {
  plugin: "bailian",
  displayName: { zh: "百炼", en: "Bailian" },
  version: "1.0.0",
  enabled: true,
  configurable: true,
  permissions: [
    {
      category: "provides",
      sensitive: false,
      items: ["model-provider@2"],
      entries: [{ value: "model-provider@2", sensitive: false }],
    },
  ],
  provides: ["model-provider@2"],
  overrideState: "following",
  needsConfig: false,
};

const SCHEMA = {
  type: "object",
  properties: {
    baseUrl: { type: "string", "x-ui": { label: { zh: "接口地址", en: "Endpoint URL" } } },
    apiKey: { type: "string", "x-secret": true },
    orgToken: { type: "string", "x-secret": true },
  },
  required: ["baseUrl", "apiKey"],
};
/** With the kernel's schema: only overridable fields; orgToken is optional. */
const WITH_SCHEMA = {
  state: "following",
  valid: true,
  issues: [],
  schema: SCHEMA,
  fields: [
    { path: "baseUrl", secret: false, platform: { value: "https://p.example" } },
    { path: "apiKey", secret: true, platform: { set: true } },
    { path: "orgToken", secret: true, platform: { set: true } },
  ],
};

const FOLLOWING = {
  state: "following",
  valid: true,
  issues: [],
  fields: [
    {
      path: "baseUrl",
      secret: false,
      platform: { value: "https://platform.example" },
    },
    { path: "apiKey", secret: true, platform: { set: true } },
  ],
};

const COPY = {
  state: "copy",
  createdAt: "2026-11-05T08:00:00.000Z",
  valid: true,
  issues: [],
  fields: [
    {
      path: "baseUrl",
      secret: false,
      platform: { value: "https://platform.example" },
      org: { value: "https://own.example" },
      differs: true,
    },
    {
      path: "apiKey",
      secret: true,
      platform: { set: true },
      org: { set: true },
    },
  ],
};

function routes(view: unknown, extra: Parameters<typeof stubApi>[0] = {}) {
  return stubApi({
    [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
    "GET /api/v1/auth/sources": () => json(200, { sources: [] }),
    [`GET ${BASE}/extensions`]: () => json(200, { extensions: [BAILIAN] }),
    [`GET ${OVERRIDES}`]: () => json(200, view),
    ...extra,
  });
}

/** The deployment extension's page on the Plugins surface: the extension page alone. */
const PAGE = "/plugins/extensions/bailian";

beforeEach(() => {
  resetNavigation(PAGE);
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Opens the extension page; `sheet` is its 模型服务 section (the org copy of its fields). (english-comments-ok: zh UI label) */
async function openSheet(locale: "zh" | "en" = "en") {
  await renderRouteWithCache(PAGE, lastStubRoutes(), { locale });
  const user = userEvent.setup();
  const sheet = await screen.findByRole("region", {
    name: msgs[locale].extensionCapability.title["model-provider"],
  });
  return { user, sheet };
}

describe("the org form of a two-level extension config (extension page)", () => {
  it.each(["zh", "en"] as const)(
    "following: no read-only field, one form, a secret shows who holds it and no value (%s)",
    async (locale) => {
      const m = msgs[locale];
      routes(FOLLOWING);
      const { sheet } = await openSheet(locale);
      await within(sheet).findByLabelText("baseUrl");
      expect(within(sheet).queryByLabelText("region")).toBeNull();
      for (const input of within(sheet).getAllByRole("textbox"))
        expect((input as HTMLInputElement).disabled).toBe(false);
      const baseUrl = within(sheet).getByLabelText("baseUrl") as HTMLInputElement;
      expect(baseUrl.disabled).toBe(false);
      expect(baseUrl.value).toBe("https://platform.example");
      // the platform's label on the followed field
      expect(within(sheet).getAllByText(new RegExp(m.configForm.platformSet)).length).toBe(1);
      expect(within(sheet).getByText(m.extensions.overrides.following)).toBeTruthy();
      expect(within(sheet).getByText(m.configForm.secretState.platform)).toBeTruthy();
      const key = within(sheet).getByLabelText(/^apiKey/) as HTMLInputElement;
      expect(key.value).toBe("");
      expect(sheet.textContent).not.toContain("sk-");
      // no copy yet: nothing to compare or drop
      expect(
        within(sheet).queryByRole("button", { name: m.extensions.overrides.compare }),
      ).toBeNull();
      expect(
        within(sheet).queryByRole("button", { name: m.extensions.overrides.clear }),
      ).toBeNull();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    },
  );

  it("the tab has the status first, then the one org configuration form, no read-only field", async () => {
    routes(FOLLOWING);
    const { sheet } = await openSheet("en");
    await within(sheet).findByLabelText("baseUrl");
    const t = en.plugins.extensionTab;
    // layout A: the switch's section, then the configuration, then the facts
    expect(
      screen
        .getAllByRole("heading", { level: 2 })
        .map((h) => h.textContent)
        .filter(
          (h) =>
            h === t.status.title ||
            h === en.extensionCapability.title["model-provider"] ||
            h === t.details.title,
        ),
    ).toEqual([t.status.title, en.extensionCapability.title["model-provider"], t.details.title]);
    expect(
      screen.getAllByRole("region", { name: en.extensionCapability.title["model-provider"] }),
    ).toHaveLength(1);
    for (const el of within(sheet).getAllByRole("textbox"))
      expect((el as HTMLInputElement).readOnly).toBe(false);
  });

  it("zh copy is exactly the accepted wording", () => {
    const o = zh.extensions.overrides;
    expect(zh.configForm.platformSet).toBe("平台配置");
    expect(o.following).toBe("跟随平台");
    expect(o.ownConfig).toBe("本组织使用自己的配置");
    expect(o.compare).toBe("与平台对比");
    expect(o.take).toBe("采用平台值");
    expect(o.clear).toBe("清空组织配置");
    expect(o.clearTitle).toBe("清空组织配置？");
    expect(o.resetDone).toBe("已清空组织配置");
    expect(o.clearBody).toBe("将删除本组织自己的配置（包括密钥），之后使用平台的配置。");
    expect(o.firstEdit).toBe("修改后本组织将使用自己的配置，需要填写自己的密钥。");
    expect(zh.configForm.secretState).toEqual({
      platform: "平台已配置",
      own: "本组织已配置",
      unset: "未配置",
    });
    expect(zh.configForm.level).toEqual({ platform: "仅平台", override: "组织可覆盖" });
    expect(en.configForm.level).toEqual({
      platform: "Platform only",
      override: "Org can override",
    });
    expect(zh.admin.extensions.status.runningOrgsConfigure).toContain("运行中 · 组织需各自配置");
  });

  it("saving the org copy: the first edit says the org needs its own keys, the empty secret is required in the same save, then the form shows the copy", async () => {
    const p = en.extensions.overrides;
    let view: unknown = FOLLOWING;
    const calls = routes(FOLLOWING, {
      [`GET ${OVERRIDES}`]: () => json(200, view),
      [`PUT ${OVERRIDES}`]: () => {
        view = COPY;
        return json(200, COPY);
      },
    });
    const { user, sheet } = await openSheet();
    const baseUrl = await within(sheet).findByLabelText("baseUrl");
    expect(within(sheet).queryByText(p.firstEdit)).toBeNull();
    await user.clear(baseUrl);
    await user.type(baseUrl, "https://own.example");
    expect(within(sheet).getByText(p.firstEdit)).toBeTruthy();
    // the secret is empty: the save waits for the org's own key
    const save = within(sheet).getByRole("button", { name: p.saveLabel }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await user.type(within(sheet).getByLabelText(/^apiKey/), "sk-own");
    expect(save.disabled).toBe(false);
    await user.click(save);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      values: { baseUrl: "https://own.example", apiKey: "sk-own" },
    });
    // the answer is a copy: the banner shows
    expect(await within(sheet).findByText(p.ownConfig)).toBeTruthy();
  });

  it.each(["zh", "en"] as const)(
    "compares localized fields and summaries and offers only set platform values (%s)",
    async (locale) => {
      const p = msgs[locale].extensions.overrides;
      const field = (path: string, org: unknown, platform?: unknown) => ({
        path,
        secret: false,
        org: { value: org },
        platform: platform === undefined ? {} : { value: platform },
        differs: true,
      });
      const view = {
        ...COPY,
        schema: {
          ...SCHEMA,
          properties: {
            ...SCHEMA.properties,
            apiKey: {
              ...SCHEMA.properties.apiKey,
              "x-ui": { label: { zh: "密钥", en: "API key" } },
            },
            models: {
              type: "array",
              "x-ui": { label: { zh: "模型列表", en: "Model list" } },
              items: {
                type: "object",
                properties: { id: { type: "string" }, name: { type: "string" } },
              },
            },
            routing: {
              type: "object",
              "x-ui": { label: { zh: "路由", en: "Routing" } },
              properties: {
                mode: {
                  type: "string",
                  enum: ["fast", "safe"],
                  "x-ui": {
                    label: { zh: "模式", en: "Mode" },
                    options: [
                      { value: "fast", label: { zh: "快速", en: "Fast" } },
                      { value: "safe", label: { zh: "稳妥", en: "Safe" } },
                    ],
                  },
                },
              },
            },
            enabled: { type: "boolean" },
            tags: { type: "array", items: { type: "string" } },
            options: { type: "object", additionalProperties: { type: "string" } },
            rules: { type: "array", items: { type: "object" } },
          },
        },
        fields: [
          field("baseUrl", "https://own.example", "https://platform.example"),
          field("models", [{ id: "gpt-4.1", name: "Alias" }, { label: "gpt-5" }]),
          field("routing.mode", "fast", "safe"),
          field("enabled", true, false),
          field("tags", ["alpha", "beta"], []),
          field("options", { first: "one", second: "two" }),
          field("rules", [{ limit: 1 }]),
          { path: "apiKey", secret: true, platform: { set: false }, org: { set: true } },
        ],
      };
      const calls = routes(view, { [`POST ${OVERRIDES}/take`]: () => json(200, view) });
      const { user, sheet } = await openSheet(locale);
      expect(await within(sheet).findByText(p.ownConfig)).toBeTruthy();
      await user.click(within(sheet).getByRole("button", { name: p.compare }));
      const diff = within(sheet).getByRole("region", { name: p.compare });
      const row = (title: string) => within(diff).getByText(title).closest("li") as HTMLElement;
      const org = (value: string) => p.orgValue.replace("{value}", value);
      const platform = (value: string) => p.platformValue.replace("{value}", value);
      const endpoint = within(row(locale === "zh" ? "接口地址" : "Endpoint URL"));
      expect(endpoint.getByText(org("https://own.example"))).toBeTruthy();
      expect(endpoint.getByText(platform("https://platform.example"))).toBeTruthy();
      const models = within(row(locale === "zh" ? "模型列表" : "Model list"));
      expect(
        models.getByText(org(locale === "zh" ? "2 项：gpt-4.1、gpt-5" : "2 items: gpt-4.1, gpt-5")),
      ).toBeTruthy();
      expect(models.getByText(platform(p.notSet))).toBeTruthy();
      expect(models.queryByRole("button", { name: p.take })).toBeNull();
      const mode = within(row(locale === "zh" ? "路由 · 模式" : "Routing · Mode"));
      expect(mode.getByText(org(locale === "zh" ? "快速" : "Fast"))).toBeTruthy();
      expect(mode.getByText(platform(locale === "zh" ? "稳妥" : "Safe"))).toBeTruthy();
      expect(within(row("enabled")).getByText(platform(p.no))).toBeTruthy();
      expect(within(row("enabled")).getByRole("button", { name: p.take })).toBeTruthy();
      expect(
        within(row("tags")).getByText(org(locale === "zh" ? "alpha、beta" : "alpha, beta")),
      ).toBeTruthy();
      expect(
        within(row("options")).getByText(org(locale === "zh" ? "2 个字段" : "2 fields")),
      ).toBeTruthy();
      expect(within(row("rules")).getByText(org(locale === "zh" ? "1 项" : "1 item"))).toBeTruthy();
      const secret = row(locale === "zh" ? "密钥" : "API key");
      expect(
        [...(secret.querySelector('[data-part="item-list-meta"]')?.children ?? [])].map(
          (line) => line.textContent,
        ),
      ).toEqual([org(p.configured), platform(p.unconfigured)]);
      expect(within(secret).queryByRole("button", { name: p.take })).toBeNull();
      expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
      await user.click(endpoint.getByRole("button", { name: p.take }));
      await vi.waitFor(() =>
        expect(calls.some((c) => c.url.endsWith("/overrides/take"))).toBe(true),
      );
      expect(bodyOf(calls.find((c) => c.url.endsWith("/overrides/take")))).toEqual({
        paths: ["baseUrl"],
      });
    },
  );

  it.each([
    ["configured", COPY.fields, "clearBody"],
    [
      "unconfigured",
      COPY.fields.map((f) => ({ ...f, platform: f.secret ? { set: false } : {} })),
      "clearBodyUnconfigured",
    ],
    ["unknown", [], "clearBody"],
  ] as const)(
    "confirms clearing the copy when the platform config is %s",
    async (_state, fields, body) => {
      const p = en.extensions.overrides;
      const copy = { ...COPY, fields };
      let view: unknown = copy;
      const calls = routes(copy, {
        [`GET ${OVERRIDES}`]: () => json(200, view),
        [`DELETE ${OVERRIDES}`]: () => {
          view = FOLLOWING;
          return json(200, FOLLOWING);
        },
      });
      const { user, sheet } = await openSheet();
      await user.click(await within(sheet).findByRole("button", { name: "Clear org config" }));
      const dialog = await screen.findByRole("dialog", { name: "Clear the org config?" });
      expect(within(dialog).getByText(p[body])).toBeTruthy();
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);
      await user.click(within(dialog).getByRole("button", { name: "Clear org config" }));
      await vi.waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
      expect(await within(sheet).findByText(p.following)).toBeTruthy();
      expect(await screen.findByText("Cleared the org config")).toBeTruthy();
    },
  );

  it("a member reads the page without the org configuration: no overrides read, no form or switch", async () => {
    const calls = routes(FOLLOWING);
    const { calls: server } = await renderRouteWithCache(PAGE, lastStubRoutes(), {
      locale: "en",
      me: MEMBER,
    });
    // the last section drawn: every section's read has been asked for
    expect(
      await screen.findByRole("region", { name: en.plugins.extensionTab.details.title }),
    ).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(screen.queryAllByRole("textbox")).toEqual([]);
    expect(screen.queryByText(en.extensions.overrides.ownConfig)).toBeNull();
    // the org copy is an org admin's route (`org.extensions.manage`)
    for (const c of [...calls, ...server]) expect(c.url.endsWith("/overrides")).toBe(false);
  });

  it("the kernel's needsConfig says the org configuration comes first, the switch stays usable", async () => {
    routes(FOLLOWING, {
      [`GET ${BASE}/extensions`]: () =>
        json(200, { extensions: [{ ...BAILIAN, enabled: false, needsConfig: true }] }),
    });
    await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(en.extensions.configFirstHint)).toBeTruthy();
    const sw = screen.getByRole("switch", {
      name: en.plugins.extensionTab.status.switchLabel.replace("{name}", "Bailian"),
    }) as HTMLButtonElement;
    expect(sw.disabled).toBe(false);
    expect(sw.getAttribute("aria-checked")).toBe("false");
  });

  it("drawn from the kernel's schema: its labels, an optional secret stays optional ", async () => {
    const p = en.extensions.overrides;
    const calls = routes(WITH_SCHEMA, {
      [`PUT ${OVERRIDES}`]: () => json(200, COPY),
    });
    const { user, sheet } = await openSheet();
    const url = await within(sheet).findByLabelText(/^Endpoint URL/);
    await user.type(url, "/v2");
    const save = within(sheet).getByRole("button", { name: p.saveLabel }) as HTMLButtonElement;
    // apiKey is required, orgToken is not: typing the key is enough
    expect(save.disabled).toBe(true);
    await user.type(within(sheet).getByLabelText(/^apiKey/), "sk-own");
    expect(save.disabled).toBe(false);
    await user.click(save);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      values: { baseUrl: "https://p.example/v2", apiKey: "sk-own" },
    });
  });

  it("a refetch of an unchanged view keeps the typed draft", async () => {
    const p = en.extensions.overrides;
    const calls = routes(FOLLOWING);
    await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" }).then(
      async ({ client }) => {
        const user = userEvent.setup();
        const sheet = await screen.findByRole("region", {
          name: en.extensionCapability.title["model-provider"],
        });
        const url = (await within(sheet).findByLabelText("baseUrl")) as HTMLInputElement;
        await user.type(url, "/v2");
        const reads = () => calls.filter((c) => c.method === "GET" && c.url.endsWith("/overrides"));
        const before = reads().length;
        await client.invalidateQueries({
          queryKey: keys.org("o1").orgExtensionOverrides("bailian"),
        });
        await vi.waitFor(() => expect(reads().length).toBe(before + 1));
        expect((within(sheet).getByLabelText("baseUrl") as HTMLInputElement).value).toBe(
          "https://platform.example/v2",
        );
        expect(within(sheet).getByText(p.firstEdit)).toBeTruthy();
      },
    );
  });

  it("unconfigured platform with optional minItems array: no red missing errors, save enables, and failed save shows new issues", async () => {
    const p = en.extensions.overrides;
    const openaiSchema = {
      type: "object",
      properties: {
        apiKey: {
          type: "string",
          "x-secret": true,
          "x-ui": { label: { zh: "API 密钥", en: "API key" } },
        },
        models: {
          type: "array",
          minItems: 1,
          "x-ui": { label: { zh: "模型", en: "Models" } },
          items: {
            type: "object",
            properties: {
              id: { type: "string", "x-ui": { label: { zh: "模型 ID", en: "Model ID" } } },
              effortLevels: {
                type: "array",
                minItems: 1,
                "x-ui": { label: { zh: "思考深度档位", en: "Effort levels" } },
                items: { type: "string" },
              },
            },
            required: ["id"],
          },
        },
      },
      required: ["apiKey", "models"],
    };
    const unconfigured = {
      state: "following",
      valid: false,
      issues: [
        { path: "apiKey", segments: ["apiKey"], message: "expected string" },
        { path: "models", segments: ["models"], message: "too small (minimum 1)" },
      ],
      schema: openaiSchema,
      fields: [
        { path: "apiKey", secret: true, platform: { set: false } },
        { path: "models", secret: false, platform: {} },
      ],
    };
    let failNext = true;
    const calls = routes(unconfigured, {
      [`PUT ${OVERRIDES}`]: () => {
        if (failNext) {
          failNext = false;
          return json(400, {
            error: {
              code: "extension.config_invalid",
              message: "Invalid config",
              details: [{ path: "apiKey", segments: ["apiKey"], message: "invalid value" }],
            },
          });
        }
        return json(200, COPY);
      },
    });
    const { user, sheet } = await openSheet("en");
    const apiKey = (await within(sheet).findByLabelText(/^API key/)) as HTMLInputElement;
    // Secret input prevents browser password autofill.
    expect(apiKey.autocomplete).toBe("new-password");
    // Missing-value issues from the unconfigured platform do not show as red field errors.
    expect(within(sheet).queryByText(en.configForm.errors.invalid)).toBeNull();
    expect(within(sheet).queryByText(en.configForm.errors.required)).toBeNull();
    expect(within(sheet).queryByText(en.configForm.errors.addOne)).toBeNull();

    // Fill apiKey and add one model while leaving optional effortLevels empty.
    await user.type(apiKey, "sk-org-key");
    await user.click(within(sheet).getByRole("button", { name: "Add Models" }));
    await user.type(within(sheet).getByLabelText(/^Model ID/), "gpt-5");

    expect(within(sheet).queryByText(en.configForm.errors.invalid)).toBeNull();
    expect(within(sheet).queryByText(en.configForm.errors.addOne)).toBeNull();
    const save = within(sheet).getByRole("button", { name: p.saveLabel }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);

    // First save fails: server issue shows on apiKey.
    await user.click(save);
    expect(await within(sheet).findByText(en.configForm.errors.invalid)).toBeTruthy();

    // Editing apiKey clears the stale server issue and allows saving again.
    await user.type(apiKey, "-fixed");
    expect(within(sheet).queryByText(en.configForm.errors.invalid)).toBeNull();
    await user.click(save);
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect(bodyOf(calls.filter((c) => c.method === "PUT")[1])).toEqual({
      values: { apiKey: "sk-org-key-fixed", models: [{ id: "gpt-5" }] },
    });
  });
});

describe("unsaved org configuration on /plugins/extensions/[name] (the leave guard)", () => {
  const unload = () => {
    const ev = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  const edit = async (user: ReturnType<typeof userEvent.setup>, sheet: HTMLElement) => {
    const baseUrl = await within(sheet).findByLabelText("baseUrl");
    await user.clear(baseUrl);
    await user.type(baseUrl, "https://own.example");
  };

  it("beforeunload asks only while the form is dirty, and no longer after a save", async () => {
    let view: unknown = FOLLOWING;
    routes(FOLLOWING, {
      [`GET ${OVERRIDES}`]: () => json(200, view),
      [`PUT ${OVERRIDES}`]: () => {
        view = COPY;
        return json(200, COPY);
      },
    });
    const { user, sheet } = await openSheet();
    await within(sheet).findByLabelText("baseUrl");
    expect(unload()).toBe(false);
    await edit(user, sheet);
    expect(unload()).toBe(true);
    await user.type(within(sheet).getByLabelText(/^apiKey/), "sk-own");
    await user.click(
      within(sheet).getByRole("button", { name: en.extensions.overrides.saveLabel }),
    );
    expect(await within(sheet).findByText(en.extensions.overrides.ownConfig)).toBeTruthy();
    await vi.waitFor(() => expect(unload()).toBe(false));
  });

  it("an in-app link is held while dirty, then followed after Discard", async () => {
    routes(FOLLOWING);
    const { user, sheet } = await openSheet();
    await edit(user, sheet);
    const a = document.createElement("a");
    a.setAttribute("href", "/plugins");
    a.textContent = "Plugins";
    document.body.append(a);
    try {
      const ev = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      act(() => {
        a.dispatchEvent(ev);
      });
      expect(ev.defaultPrevented).toBe(true);
      const dialog = await screen.findByRole("dialog", { name: en.leaveGuard.title });
      expect(router.push).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: en.leaveGuard.discard }));
      expect(router.push).toHaveBeenCalledWith("/plugins");
      expect(unload()).toBe(false);
    } finally {
      a.remove();
    }
  });

  it("a form that goes away while dirty leaves no guard armed", async () => {
    routes(FOLLOWING);
    await renderRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" }).then(
      async ({ client }) => {
        const user = userEvent.setup();
        const sheet = await screen.findByRole("region", {
          name: en.extensionCapability.title["model-provider"],
        });
        await edit(user, sheet);
        expect(unload()).toBe(true);
        // the extension becomes unavailable: its configuration section is gone
        act(() => {
          client.setQueryData(keys.org("o1").orgExtensions(), {
            extensions: [{ ...BAILIAN, available: false, reason: "failed" }],
          });
        });
        await vi.waitFor(() =>
          expect(
            screen.queryByRole("region", { name: en.extensionCapability.title["model-provider"] }),
          ).toBeNull(),
        );
        expect(unload()).toBe(false);
      },
    );
  });
});
