import { cleanup, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import OrgModelsView from "../src/app/(app)/capabilities/models/view";
import type { OrgReadiness } from "../src/lib/agents";
import type { Me } from "../src/lib/session";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { NOT_READY, renderFrame, shellOf } from "./support/shell";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

// Task 14 of the 2026-11-16 design review: one place to set up a model. The setup checklist, the
// run row's fix entry and the models pages lead to /admin/capabilities/models (super admins: deploy and configure
// a model service) and /capabilities/models (org admins: turn a deployed one on in the org, or fill its
// config). Model providers are opt-in per org: readiness `org_fixable` while the platform offers one
// this org has not switched on (or that waits for the org's config).

const NOT_ENABLED: OrgReadiness = {
  ...NOT_READY,
  modelProvider: "org_fixable",
  orgFixableProviders: [{ provider: "anthropic", reason: "not_enabled", needsOrgConfig: false }],
  unusableProviders: [],
  agents: 0,
};
const MODEL_READY: OrgReadiness = {
  ...NOT_READY,
  modelProvider: "ready",
  orgFixableProviders: [],
  unusableProviders: [],
  agents: 0,
};

const orgAdmin: Me = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "admin" }],
};
const member: Me = {
  ...orgAdmin,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};

const provides = (point: string) => ({
  category: "provides",
  sensitive: false,
  items: [point],
  entries: [{ value: point, sensitive: false }],
});

/** A model service the platform deployed and offers this org, off here until the org enables it. */
const anthropic = (over: Record<string, unknown> = {}) => ({
  plugin: "anthropic",
  displayName: { zh: "Anthropic 模型", en: "Anthropic models" },
  icon: null,
  version: "0.1.0",
  enabled: false,
  configurable: false,
  permissions: [provides("model-provider@2")],
  available: true,
  required: false,
  catalogItem: { itemId: "i1", scope: "optional" },
  canonicalItemId: "i1",
  switchable: true,
  provides: ["model-provider@2"],
  overrideState: "none",
  needsConfig: false,
  ...over,
});

/** An extension that provides no models: never a row of Model services. */
const SEARCH = {
  ...anthropic(),
  plugin: "web-search-x",
  displayName: null,
  permissions: [provides("web-search@1")],
  provides: ["web-search@1"],
};

const CHAT = {
  id: "claude-x",
  displayName: "Claude X",
  contextWindow: 1000,
  maxOutputTokens: 100,
  capabilities: { tools: true, vision: false, reasoning: false },
  parameters: [],
};

/**
 * The org's kernel for /capabilities/models: the extension list holds `exts`; turning one on answers it
 * enabled and from then on the org's readiness, models and catalog have it.
 */
function orgKernel(exts: Record<string, unknown>[], start: OrgReadiness = NOT_ENABLED) {
  const state = { on: false, readiness: start };
  const list = () =>
    exts.map((e) => (e.plugin === "anthropic" && state.on ? { ...e, enabled: true } : e));
  const calls = stubApi({
    "GET /api/v1/orgs/o1/readiness": () => json(200, state.readiness),
    "GET /api/v1/orgs/o1/model-purposes": () => json(200, { purposes: [] }),
    "GET /api/v1/orgs/o1/models": () =>
      json(200, { providers: state.on ? [{ provider: "anthropic", models: [CHAT] }] : [] }),
    "GET /api/v1/orgs/o1/models/catalog": () =>
      json(200, {
        providers: state.on
          ? [
              {
                provider: "anthropic",
                plugin: "anthropic",
                status: "ok",
                displayName: { zh: "Anthropic 模型", en: "Anthropic models" },
                models: [CHAT],
              },
            ]
          : [],
      }),
    "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: list() }),
    // the overridable deployment fields of the one service that has any
    "GET /api/v1/orgs/o1/extensions/anthropic/overrides": () =>
      json(200, {
        state: "following",
        valid: false,
        issues: [],
        fields: [{ path: "apiKey", secret: true, platform: { set: false } }],
      }),
    "PUT /api/v1/orgs/o1/extensions/anthropic/overrides": () =>
      json(200, {
        state: "copy",
        valid: true,
        issues: [],
        fields: [{ path: "apiKey", secret: true, platform: { set: false }, org: { set: true } }],
      }),
    // what the shell reads again when an extension changes (its UI contributions)
    "GET /api/v1/orgs/o1/ui/contributions": () => json(200, { items: [] }),
    "PUT /api/v1/orgs/o1/extensions/anthropic": (c) => {
      const body = bodyOf(c) as { enabled?: boolean };
      if (body.enabled === true) {
        state.on = true;
        state.readiness = MODEL_READY;
      }
      return json(200, { extension: list().find((e) => e.plugin === "anthropic") });
    },
  });
  return { calls, state };
}

const gets = (calls: Call[], url: string) =>
  calls.filter((c) => c.method === "GET" && c.url === url).length;

beforeEach(() => {
  resetNavigation("/capabilities/models");
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the opt-in provider case, end to end in the web app", () => {
  it("the setup step opens the service list and enabling a provider makes the model ready", async () => {
    const { calls } = orgKernel([anthropic(), SEARCH]);
    // the setup home: the model step is the org admin's to do, with the not-enabled copy
    resetNavigation("/");
    const home = renderFrame(shellOf(orgAdmin, { readiness: NOT_ENABLED }));
    const main = within(screen.getByRole("main"));
    const step = main.getByText(zh.setupLayout.steps.model).closest("li") as HTMLElement;
    expect(step.getAttribute("data-state")).toBe("todo");
    expect(within(step).getByText(zh.chat.setup.model.enableDescription)).toBeTruthy();
    const go = within(step).getByRole("link", { name: zh.chat.setup.model.enableAction });
    expect(go.getAttribute("href")).toBe("/capabilities/models");
    // never the misleading "a super admin must set up a model service"
    expect(screen.queryByText(zh.setupLayout.model.needsDeploymentAdmin)).toBeNull();
    expect(screen.queryByText(zh.setupLayout.waitingDeployment)).toBeNull();
    home.unmount();

    // the step page in the setup frame: the warn line and the service with its switch
    resetNavigation("/capabilities/models");
    renderFrame(shellOf(orgAdmin, { readiness: NOT_ENABLED }), <OrgModelsView />);
    expect(await screen.findByText(zh.models.org.providers.orgFixable)).toBeTruthy();
    const services = await screen.findByRole("list", { name: zh.models.org.providers.title });
    // only the model services: the search extension is not a row
    expect(within(services).queryByText("web-search-x")).toBeNull();
    const row = within(services).getByText("Anthropic 模型").closest("li") as HTMLElement;
    expect(within(row).getByText(zh.extensions.disabled)).toBeTruthy();
    const sidebarModel = () =>
      [...document.querySelectorAll<HTMLElement>('[data-part="step-item"]')].find((el) =>
        el.textContent?.includes(zh.setupLayout.steps.model),
      );
    expect(sidebarModel()?.getAttribute("data-state")).not.toBe("done");

    const user = userEvent.setup();
    await user.click(
      within(row).getByRole("switch", {
        name: zh.models.org.providers.enableLabel.replace("{plugin}", "Anthropic 模型"),
      }),
    );
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true }),
    );
    // The refreshed catalog contributes the model count and the provider detail link.
    await vi.waitFor(() => expect(sidebarModel()?.getAttribute("data-state")).toBe("done"));
    expect(gets(calls, "/api/v1/orgs/o1/readiness")).toBeGreaterThan(0);
    await vi.waitFor(() =>
      expect(screen.queryByText(zh.models.org.providers.orgFixable)).toBeNull(),
    );
    const onRow = within(
      within(screen.getByRole("list", { name: zh.models.org.providers.title }))
        .getByText("Anthropic 模型")
        .closest("li") as HTMLElement,
    );
    await vi.waitFor(() => expect(onRow.getByText("1 个模型")).toBeTruthy());
    const on = onRow.getByRole("switch", {
      name: zh.models.org.providers.enableLabel.replace("{plugin}", "Anthropic 模型"),
    });
    expect(on.getAttribute("aria-checked")).toBe("true");
    expect(onRow.getByRole("link", { name: "Anthropic 模型" }).getAttribute("href")).toBe(
      "/capabilities/models/anthropic",
    );
  });

  it("enabling a service invalidates readiness, models, catalog and purposes", async () => {
    const { calls } = orgKernel([anthropic()]);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: NOT_ENABLED,
    });
    const before = calls.length;
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("switch", {
        name: en.models.org.providers.enableLabel.replace("{plugin}", "Anthropic models"),
      }),
    );
    const after = () => calls.slice(before).map((c) => `${c.method} ${c.url}`);
    await vi.waitFor(() =>
      expect(after()).toEqual(
        expect.arrayContaining([
          "PUT /api/v1/orgs/o1/extensions/anthropic",
          "GET /api/v1/orgs/o1/models",
          "GET /api/v1/orgs/o1/models/catalog",
          "GET /api/v1/orgs/o1/model-purposes",
        ]),
      ),
    );
    expect(
      await screen.findByText(en.extensions.enabledToast.replace("{plugin}", "Anthropic models")),
    ).toBeTruthy();
  });
});

describe("setup steps for the model by role", () => {
  beforeEach(() => resetNavigation("/"));
  const modelStep = (label = zh.setupLayout.steps.model) =>
    within(screen.getByRole("main")).getByText(label).closest("li") as HTMLElement;

  it.each([
    ["zh", ME, zh, "组织已有可用模型。"],
    ["en", member, en, "Your organization has a model ready to use."],
  ] as const)(
    "describes the completed model step while an agent is still needed (%s)",
    (locale, me, messages, copy) => {
      renderFrame(shellOf(me, { readiness: MODEL_READY }), undefined, { locale });
      const step = modelStep(messages.setupLayout.steps.model);
      expect(step.getAttribute("data-state")).toBe("done");
      expect(within(step).getByText(copy)).toBeTruthy();
      expect(within(step).queryByText(messages.chat.setup.model.description)).toBeNull();
      expect(within(step).queryByText(messages.chat.setup.model.askAdmin)).toBeNull();
      expect(within(step).queryByRole("link")).toBeNull();
    },
  );

  it("org_fixable: a member waits for an org admin, with no link", () => {
    renderFrame(shellOf(member, { readiness: NOT_ENABLED }));
    const step = modelStep();
    expect(within(step).queryByRole("link")).toBeNull();
    expect(within(step).getByText(zh.setupLayout.model.waitingForOrgAdmin)).toBeTruthy();
    expect(within(step).getByText(zh.chat.setup.model.askOrgAdmin)).toBeTruthy();
  });

  it("org_fixable: a super admin who owns the org turns it on in the org, not in the admin console", () => {
    renderFrame(shellOf(ME, { readiness: NOT_ENABLED }));
    const link = within(modelStep()).getByRole("link", { name: zh.chat.setup.model.enableAction });
    expect(link.getAttribute("href")).toBe("/capabilities/models");
  });

  it("org_fixable: a super admin who is a plain member waits like a member", () => {
    renderFrame(
      shellOf(
        { ...member, account: { ...member.account, isSuperAdmin: true } },
        {
          readiness: NOT_ENABLED,
        },
      ),
    );
    expect(within(modelStep()).queryByRole("link")).toBeNull();
    expect(within(modelStep()).getByText(zh.setupLayout.model.waitingForOrgAdmin)).toBeTruthy();
  });

  it("none: the super admin deploys one on /admin/capabilities/models; an org admin waits for a super admin", () => {
    renderFrame(
      shellOf(ME, {
        readiness: {
          ...NOT_READY,
          modelProvider: "none",
          orgFixableProviders: [],
          unusableProviders: [],
          agents: 0,
        },
      }),
    );
    const link = within(modelStep()).getByRole("link", { name: zh.chat.setup.model.action });
    expect(link.getAttribute("href")).toBe("/admin/capabilities/models");
    expect(within(modelStep()).getByText(zh.chat.setup.model.description)).toBeTruthy();
    cleanup();
    renderFrame(
      shellOf(orgAdmin, {
        readiness: {
          ...NOT_READY,
          modelProvider: "none",
          orgFixableProviders: [],
          unusableProviders: [],
          agents: 0,
        },
      }),
    );
    expect(within(modelStep()).queryByRole("link")).toBeNull();
    expect(within(modelStep()).getByText(zh.setupLayout.model.needsDeploymentAdmin)).toBeTruthy();
    expect(within(modelStep()).getByText(zh.chat.setup.model.askAdmin)).toBeTruthy();
  });
});

/** A provider on in the org whose platform key the vendor rejects (the Test1 case). */
const AUTH_FAILED = (orgCanFix: boolean): OrgReadiness => ({
  ...NOT_READY,
  modelProvider: "no_models",
  orgFixableProviders: [],
  unusableProviders: [
    {
      provider: "deepseek",
      displayName: { zh: "DeepSeek 模型", en: "DeepSeek models" },
      orgCanFix,
      reason: "list_failed",
      errorKind: "auth",
    },
  ],
  agents: 0,
});
/** A provider that lists, but no chat model is on in the org (the org switched them off). */
const NO_CHAT: OrgReadiness = {
  ...NOT_READY,
  modelProvider: "no_models",
  orgFixableProviders: [],
  unusableProviders: [
    { provider: "model-x", displayName: null, orgCanFix: true, reason: "no_chat_models" },
  ],
  agents: 0,
};

describe("setup steps while providers are on but give no model (no_models)", () => {
  beforeEach(() => resetNavigation("/"));
  const modelStep = () =>
    within(screen.getByRole("main"))
      .getByText(zh.setupLayout.steps.model)
      .closest("li") as HTMLElement;
  const sidebarModel = () =>
    [...document.querySelectorAll<HTMLElement>('[data-part="step-item"]')].find((el) =>
      el.textContent?.includes(zh.setupLayout.steps.model),
    ) as HTMLElement;
  const problem = "DeepSeek 模型 列模型失败（密钥无效）";

  it("a rejected platform key: not done; a super admin fixes it on /admin/capabilities/models, the reason names the provider", () => {
    renderFrame(shellOf(ME, { readiness: AUTH_FAILED(false) }));
    const step = modelStep();
    expect(step.getAttribute("data-state")).toBe("todo");
    expect(sidebarModel().getAttribute("data-state")).toBe("todo");
    const link = within(step).getByRole("link", { name: zh.chat.setup.model.fixAction });
    expect(link.getAttribute("href")).toBe("/admin/capabilities/models");
    expect(
      within(step).getByText(zh.chat.setup.model.noModelsAdminFix.replace("{problem}", problem)),
    ).toBeTruthy();
    // the agent step still waits for a model
    expect(screen.getAllByText(zh.setupLayout.agent.needsModel).length).toBeGreaterThan(0);
  });

  it("a rejected key the org may replace with its own: the org admin fixes it on /capabilities/models", () => {
    renderFrame(shellOf(orgAdmin, { readiness: AUTH_FAILED(true) }));
    const step = modelStep();
    const link = within(step).getByRole("link", { name: zh.chat.setup.model.fixAction });
    expect(link.getAttribute("href")).toBe("/capabilities/models");
    expect(
      within(step).getByText(zh.chat.setup.model.noModelsOrgFix.replace("{problem}", problem)),
    ).toBeTruthy();
  });

  it("a rejected platform key the org cannot replace: an org admin waits for a super admin, the sidebar says why", () => {
    renderFrame(shellOf(orgAdmin, { readiness: AUTH_FAILED(false) }));
    const step = modelStep();
    expect(within(step).queryByRole("link")).toBeNull();
    expect(step.getAttribute("data-state")).not.toBe("done");
    expect(within(step).getByText(zh.setupLayout.model.needsDeploymentAdmin)).toBeTruthy();
    expect(
      within(step).getByText(zh.chat.setup.model.noModelsAskAdmin.replace("{problem}", problem)),
    ).toBeTruthy();
    expect(sidebarModel().getAttribute("data-state")).toBe("waiting");
    expect(sidebarModel().textContent).toContain(
      zh.setupLayout.model.noModelsWaiting
        .replace("{problem}", problem)
        .replace("{wait}", zh.setupLayout.model.needsDeploymentAdmin),
    );
  });

  it("a provider paused by the platform explains the pause to an org admin", () => {
    renderFrame(
      shellOf(orgAdmin, {
        readiness: {
          ...NO_CHAT,
          unusableProviders: [
            { provider: "model-x", displayName: null, orgCanFix: false, reason: "platform_paused" },
          ],
        },
      }),
    );
    const step = modelStep();
    expect(within(step).queryByRole("link")).toBeNull();
    expect(within(step).getByText(zh.setupLayout.model.needsDeploymentAdmin)).toBeTruthy();
    const reason = zh.setupLayout.model.problem.platformPaused.replace("{provider}", "model-x");
    expect(
      within(step).getByText(zh.chat.setup.model.noModelsAskAdmin.replace("{problem}", reason)),
    ).toBeTruthy();
  });

  it("no chat model on in the org: a member waits for an org admin; English names the provider by id without a display name", () => {
    renderFrame(shellOf(member, { readiness: NO_CHAT }));
    const step = modelStep();
    expect(within(step).queryByRole("link")).toBeNull();
    expect(within(step).getByText(zh.setupLayout.model.waitingForOrgAdmin)).toBeTruthy();
    expect(
      within(step).getByText(
        zh.chat.setup.model.noModelsAskOrgAdmin.replace("{problem}", "model-x 没有可用的对话模型"),
      ),
    ).toBeTruthy();
    cleanup();
    renderFrame(shellOf(orgAdmin, { readiness: NO_CHAT }), undefined, { locale: "en" });
    expect(
      screen.getByText(
        en.chat.setup.model.noModelsOrgFix.replace(
          "{problem}",
          "model-x has no chat model available",
        ),
      ),
    ).toBeTruthy();
  });
});

describe("/capabilities/models: model services", () => {
  it("joins service status by plugin and links only enabled services to their own details", async () => {
    const service = (plugin: string, enabled: boolean) =>
      anthropic({ plugin, enabled, displayName: null });
    orgKernel([
      service("alpha", true),
      service("missing-config", true),
      service("broken", true),
      service("off", false),
    ]);
    stubApi({
      ...lastStubRoutes(),
      "GET /api/v1/orgs/o1/models/catalog": () =>
        json(200, {
          providers: [
            {
              plugin: "alpha",
              provider: "wire-alpha",
              status: "ok",
              models: [CHAT],
              icon: "/model-icon.svg",
            },
            {
              plugin: "missing-config",
              provider: "missing-config",
              status: "needs_config",
              models: [],
            },
            { plugin: "broken", provider: "broken", status: "error", models: [] },
          ],
        }),
    });
    const { navigate } = await renderRouteWithCache("/capabilities/models", lastStubRoutes());
    const list = await screen.findByRole("list", { name: en.models.org.providers.title });
    const row = (name: string) => within(within(list).getByText(name).closest("li") as HTMLElement);
    const alpha = row("alpha");
    expect(alpha.getByText("1 model")).toBeTruthy();
    expect(alpha.getByText("alpha · v0.1.0")).toBeTruthy();
    expect(alpha.getByText("alpha").closest("li")?.querySelector("img")?.getAttribute("src")).toBe(
      "/model-icon.svg",
    );
    expect(
      row("missing-config").getByText(en.extensions.needsConfig).getAttribute("data-tone"),
    ).toBe("accent");
    expect(
      row("broken").getByText(en.models.serviceStatus.connectionFailed).getAttribute("data-tone"),
    ).toBe("fail");
    expect(row("off").getByText(en.extensions.disabled).getAttribute("data-tone")).toBe("default");
    expect(row("off").queryByRole("link")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    const href = alpha.getByRole("link", { name: "alpha" }).getAttribute("href");
    expect(href).toBe("/capabilities/models/alpha");
    resetNavigation("/capabilities/models/alpha");
    await navigate("/capabilities/models/alpha");
    expect(screen.getByRole("table", { name: "alpha" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Claude X" })).toBeTruthy();
    expect(
      within(screen.getByRole("banner"))
        .getByRole("link", { name: en.path.org.models })
        .getAttribute("href"),
    ).toBe("/capabilities/models");
    expect(screen.queryByRole("columnheader", { name: en.models.admin.columns.input })).toBeNull();
  });

  it.each(["needs_config", "error"] as const)(
    "links to the extension page for configuration from the %s detail state",
    async (status) => {
      orgKernel([
        anthropic({
          enabled: true,
          configurable: true,
          overrideState: "following",
          pluginUsable: true,
        }),
      ]);
      stubApi({
        ...lastStubRoutes(),
        "GET /api/v1/orgs/o1/models/catalog": () =>
          json(200, {
            providers: [
              {
                plugin: "anthropic",
                provider: "anthropic",
                status,
                models: [],
                ...(status === "error" && { error: "Upstream listing failed" }),
              },
            ],
          }),
      });
      await renderRouteWithCache("/capabilities/models/anthropic", lastStubRoutes(), {
        me: orgAdmin,
        readiness: NOT_ENABLED,
      });
      const d = en.models.org.detail;
      const user = userEvent.setup();
      if (status === "needs_config") {
        expect(
          screen.getByText(d.needsConfig.replace("{provider}", "Anthropic models")),
        ).toBeTruthy();
        expect(
          screen.queryByText(
            en.models.admin.providerError.replace("{provider}", "Anthropic models"),
          ),
        ).toBeNull();
        const card = screen
          .getByText(d.needsConfig.replace("{provider}", "Anthropic models"))
          .closest('[data-part="card"]') as HTMLElement;
        expect(
          within(card)
            .getByRole("link", { name: en.models.org.providers.configure })
            .getAttribute("href"),
        ).toBe("/plugins/extensions/anthropic");
      } else {
        expect(
          screen.getByText(en.models.admin.providerError.replace("{provider}", "Anthropic models")),
        ).toBeTruthy();
        await user.click(screen.getByRole("button", { expanded: false }));
        expect(screen.getByText("Upstream listing failed")).toBeTruthy();
        expect(screen.getByRole("link", { name: d.checkConfig }).getAttribute("href")).toBe(
          "/plugins/extensions/anthropic",
        );
      }
      // configuration lives on the Plugins surface: no Sheet here
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("enables a previously disabled provider from its detail page", async () => {
    const { calls } = orgKernel([anthropic()]);
    await renderRouteWithCache("/capabilities/models/anthropic", lastStubRoutes(), {
      me: orgAdmin,
      readiness: NOT_ENABLED,
    });
    expect(
      screen.getByText(en.models.org.detail.disabled.replace("{provider}", "Anthropic models")),
    ).toBeTruthy();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: en.models.org.detail.enable }));
    expect(await screen.findByRole("table", { name: "Anthropic models" })).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ enabled: true });
  });

  it.each(["unknown", "hidden", "web-search-x"] as const)(
    "returns not-found for %s",
    async (plugin) => {
      orgKernel([anthropic({ plugin: "hidden", available: false }), SEARCH]);
      await expect(
        renderRouteWithCache(`/capabilities/models/${plugin}`, lastStubRoutes()),
      ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    },
  );

  it("the list links an overridable service to its extension page for configuration", async () => {
    orgKernel([
      anthropic({
        configurable: true,
        overrideState: "following",
        needsConfig: true,
        pluginUsable: true,
      }),
      anthropic({
        plugin: "local",
        displayName: null,
        configurable: true,
        overrideState: "following",
        catalogItem: null,
        canonicalItemId: null,
        pluginUsable: null,
      }),
    ]);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: NOT_ENABLED,
    });
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    const row = within(services).getByText("Anthropic models").closest("li") as HTMLElement;
    expect(within(row).getByText(en.extensions.disabled)).toBeTruthy();
    // the switch shows it off and is on offer: switch on, then configure (as on the Plugins page)
    const toggle = within(row).getByRole("switch", {
      name: en.models.org.providers.enableLabel.replace("{plugin}", "Anthropic models"),
    }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    // its one plugin's extension page; each Configure is named for its service
    const configureOf = (name: string) =>
      en.models.org.providers.configureLabel.replace("{plugin}", name);
    expect(
      within(row)
        .getByRole("link", { name: configureOf("Anthropic models") })
        .getAttribute("href"),
    ).toBe("/plugins/extensions/anthropic");
    // no canonical plugin: the deployment extension's own page
    const local = within(services).getByText("local").closest("li") as HTMLElement;
    expect(
      within(local)
        .getByRole("link", { name: configureOf("local") })
        .getAttribute("href"),
    ).toBe("/plugins/extensions/local");
    expect(within(local).getByRole("link", { name: configureOf("local") }).textContent).toBe(
      en.models.org.providers.configure,
    );
  });

  it("a refused switch-off shows its problem under that service's name, with its own Disable anyway", async () => {
    const calls = orgKernel([
      anthropic({ enabled: true, configurable: true, overrideState: "following" }),
      anthropic({ plugin: "local", displayName: null, enabled: true, canonicalItemId: null }),
    ]);
    const routes = lastStubRoutes();
    routes["PUT /api/v1/orgs/o1/extensions/anthropic"] = () =>
      json(409, {
        error: {
          code: "extension.has_dependents",
          message: "x",
          details: [{ plugin: "memory" }],
        },
      });
    await renderRouteWithCache("/capabilities/models", routes, {
      me: orgAdmin,
      readiness: NOT_ENABLED,
    });
    const user = userEvent.setup();
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    const row = within(services).getByText("Anthropic models").closest("li") as HTMLElement;
    await user.click(
      within(row).getByRole("switch", {
        name: en.models.org.providers.enableLabel.replace("{plugin}", "Anthropic models"),
      }),
    );
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: en.extensions.switchOff.confirm,
      }),
    );
    const force = await screen.findByRole("button", {
      name: en.extensions.forceDisableLabel.replace("{name}", "Anthropic models"),
    });
    expect(force.textContent).toBe(en.extensions.forceDisable);
    expect(screen.getByRole("heading", { name: "Anthropic models", level: 3 })).toBeTruthy();
    // the other service has no problem and no second force button
    expect(screen.getAllByRole("button", { name: /anyway/ })).toHaveLength(1);
    void calls;
  });

  it("a service the platform cannot run: its state, a disabled switch and no other action for an org admin", async () => {
    orgKernel([anthropic({ available: false, reason: "needs_deployment_config" })], {
      ...NOT_READY,
      modelProvider: "none",
      orgFixableProviders: [],
      unusableProviders: [],
      agents: 0,
    });
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: {
        ...NOT_READY,
        modelProvider: "none",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
      },
    });
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    const row = within(services).getByText("Anthropic models").closest("li") as HTMLElement;
    expect(
      within(row).getByText(
        en.extensions.unavailableWith.replace(
          "{reason}",
          en.extensions.reasons.needs_deployment_config,
        ),
      ),
    ).toBeTruthy();
    expect(within(row).queryByRole("button")).toBeNull();
    const locked = within(row).getByRole("switch") as HTMLButtonElement;
    expect(locked.disabled).toBe(true);
    expect(locked.getAttribute("aria-checked")).toBe("false");
    // the warn line is for org_fixable only
    expect(screen.queryByText(en.models.org.providers.orgFixable)).toBeNull();
  });

  it("links a super admin to platform settings for an unavailable service", async () => {
    orgKernel([anthropic({ available: false, reason: "needs_deployment_config" })]);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes());
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    expect(
      within(services).getByRole("link", { name: en.extensions.openAdmin }).getAttribute("href"),
    ).toBe("/admin/plugins/extensions/anthropic");
    expect(within(services).queryByRole("link", { name: "Anthropic models" })).toBeNull();
  });

  it("switching a service off asks first, without a preview; the dialog says the plugin stays installed", async () => {
    const on = anthropic({
      enabled: true,
      catalogItem: { itemId: "i1", scope: "all" },
      canonicalItemId: "i1",
      pluginUsable: true,
    });
    const calls = stubApi({
      "GET /api/v1/orgs/o1/readiness": () => json(200, MODEL_READY),
      "GET /api/v1/orgs/o1/model-purposes": () => json(200, { purposes: [] }),
      "GET /api/v1/orgs/o1/models": () => json(200, { providers: [] }),
      "GET /api/v1/orgs/o1/models/catalog": () => json(200, { providers: [] }),
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [on] }),
      "GET /api/v1/orgs/o1/ui/contributions": () => json(200, { items: [] }),
      "PUT /api/v1/orgs/o1/extensions/anthropic": () =>
        json(200, { extension: { ...on, enabled: false } }),
    });
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: MODEL_READY,
    });
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    const row = within(services).getByText("Anthropic models").closest("li") as HTMLElement;
    expect(within(row).getByText(en.plugins.state.platformDefault)).toBeTruthy();
    const toggle = within(row).getByRole("switch", {
      name: en.models.org.providers.enableLabel.replace("{plugin}", "Anthropic models"),
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    const user = userEvent.setup();
    await user.click(toggle);
    const dialog = await screen.findByRole("dialog", {
      name: en.extensions.switchOff.title.replace("{name}", "Anthropic models"),
    });
    expect(within(dialog).getByText(en.extensions.switchOff.body)).toBeTruthy();
    // nothing is written before the confirmation, and no uninstall preview is asked for
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
    expect(within(dialog).queryByText(en.plugins.switchOff.removed)).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: en.extensions.switchOff.confirm }));
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === "PUT").map(bodyOf)).toEqual([{ enabled: false }]),
    );
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("switching a service on needs no confirmation", async () => {
    const { calls } = orgKernel([anthropic({ pluginUsable: true })], MODEL_READY);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: MODEL_READY,
    });
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    const user = userEvent.setup();
    await user.click(
      within(services).getByRole("switch", {
        name: en.models.org.providers.enableLabel.replace("{plugin}", "Anthropic models"),
      }),
    );
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === "PUT").map(bodyOf)).toEqual([{ enabled: true }]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lists only services whose plugin is installed here, and links to the Plugins page for the others", async () => {
    orgKernel(
      [
        anthropic({ pluginUsable: true }),
        anthropic({ plugin: "openai", displayName: null, pluginUsable: false }),
        anthropic({
          plugin: "local",
          displayName: null,
          catalogItem: null,
          canonicalItemId: null,
          pluginUsable: null,
        }),
      ],
      MODEL_READY,
    );
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: MODEL_READY,
    });
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    expect(within(services).getByText("Anthropic models")).toBeTruthy();
    expect(within(services).getByText("local")).toBeTruthy();
    expect(within(services).queryByText("openai")).toBeNull();
    const more = screen.getByRole("link", { name: en.models.org.providers.morePlugins });
    expect(more.getAttribute("href")).toBe("/plugins");
  });

  it("no link to the Plugins page when every offered service is installed", async () => {
    orgKernel([anthropic({ pluginUsable: true })], MODEL_READY);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: MODEL_READY,
    });
    await screen.findByRole("list", { name: en.models.org.providers.title });
    expect(screen.queryByRole("link", { name: en.models.org.providers.morePlugins })).toBeNull();
  });

  it("only uninstalled services offered: the empty state links to the Plugins page", async () => {
    orgKernel([anthropic({ pluginUsable: false })], NOT_ENABLED);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), { me: orgAdmin });
    expect(await screen.findByText(en.models.org.noInstalledProviders)).toBeTruthy();
    expect(screen.getByRole("link", { name: en.models.org.toPlugins }).getAttribute("href")).toBe(
      "/plugins",
    );
  });

  it.each([
    ["a platform-wide (required) service", { required: true }],
    ["a service the org may not switch", { switchable: false }],
  ])("%s on in the org: its state on a disabled switch", async (_what, over) => {
    orgKernel([anthropic({ enabled: true, ...over })], MODEL_READY);
    await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
      me: orgAdmin,
      readiness: MODEL_READY,
    });
    const services = await screen.findByRole("list", { name: en.models.org.providers.title });
    const row = within(services).getByText("Anthropic models").closest("li") as HTMLElement;
    const locked = within(row).getByRole("switch") as HTMLButtonElement;
    expect(locked.disabled).toBe(true);
    expect(locked.getAttribute("aria-checked")).toBe("true");
  });

  it.each([
    ["a super admin", ME, true],
    ["an org admin", orgAdmin, false],
  ] as const)(
    "no model service on the platform: %s gets the deploy link: %s",
    async (_who, me, link) => {
      orgKernel([SEARCH], {
        ...NOT_READY,
        modelProvider: "none",
        orgFixableProviders: [],
        unusableProviders: [],
        agents: 0,
      });
      await renderRouteWithCache("/capabilities/models", lastStubRoutes(), {
        me,
        readiness: {
          ...NOT_READY,
          modelProvider: "none",
          orgFixableProviders: [],
          unusableProviders: [],
          agents: 0,
        },
      });
      expect(await screen.findByText(en.models.org.noProviders)).toBeTruthy();
      const to = screen.queryByRole("link", { name: en.models.org.toAdminModels });
      expect(to?.getAttribute("href") ?? null).toBe(link ? "/admin/capabilities/models" : null);
      expect(screen.queryByRole("list", { name: en.models.org.providers.title })).toBeNull();
    },
  );
});

describe("/admin/capabilities/models: model services", () => {
  const SHA = "a".repeat(64);
  const deployed = (over: Record<string, unknown> = {}) => ({
    name: "anthropic",
    displayName: { zh: "Anthropic 模型", en: "Anthropic models" },
    provides: ["model-provider@2"],
    icon: null,
    version: "0.1.0",
    source: "install",
    installSource: "file",
    sha256: SHA,
    status: "pending_config",
    desired: null,
    replicas: [],
    permissions: [provides("model-provider@2")],
    added: [],
    addedItems: [],
    removed: [],
    warnings: [],
    reviewHash: "0123",
    sensitive: false,
    configurable: true,
    configValid: false,
    removable: true,
    required: false,
    ...over,
  });
  const entry = (name: string, keys: string[], over: Record<string, unknown> = {}) => ({
    sourceId: "official",
    sourceName: "Official",
    name,
    version: "1.0.0",
    summary: { en: `${name} summary` },
    displayName: null,
    minKernel: null,
    homepage: null,
    permissions: { keys, sensitive: [] },
    source: { npm: { package: `@capybara-hq/plugin-${name}`, version: "1.0.0" } },
    compatible: true,
    importable: true,
    adopted: null,
    newerAvailable: false,
    contentChanged: false,
    ...over,
  });

  function adminKernel(extensions: unknown[], items: unknown[]) {
    return stubApi({
      "GET /api/v1/admin/capability-availability/model-provider": () =>
        json(200, { providers: [] }),
      "GET /api/v1/admin/models": () => json(200, { providers: [], prices: [], currency: "EUR" }),
      "GET /api/v1/admin/model-purposes": () => json(200, { purposes: [] }),
      "GET /api/v1/admin/extensions": () => json(200, { extensions, drainSeconds: 30 }),
      "GET /api/v1/admin/marketplaces/entries": () => json(200, { items }),
      "GET /api/v1/admin/extensions/anthropic/config": () =>
        json(200, {
          plugin: "anthropic",
          version: "0.1.0",
          configurable: true,
          schema: {
            type: "object",
            properties: { baseUrl: { type: "string", title: "Base URL" } },
          },
          fields: [{ path: "baseUrl", secret: false, hot: true, source: "unset", readonly: false }],
          valid: true,
          validated: true,
          issues: [],
        }),
      "GET /api/v1/admin/extensions/anthropic/org-overrides": () => json(200, { overrides: [] }),
      "POST /api/v1/admin/marketplaces/official/entries/openai/import": () =>
        json(200, { stagingId: "st1" }),
    });
  }

  beforeEach(() => resetNavigation("/admin/capabilities/models"));

  it("links installed services to details and keeps their configure and marketplace install actions", async () => {
    const calls = adminKernel(
      [deployed(), { ...deployed(), name: "search", displayName: null, permissions: [] }],
      [
        entry("openai", ["provides:model-provider@2"]),
        // already installed, not a model service, or not importable: not offered
        entry("anthropic", ["provides:model-provider@2"], {
          adopted: { itemId: "i1", versions: ["1.0.0"] },
        }),
        entry("lark", ["provides:channel@1"]),
        entry("old", ["provides:model-provider@1"], { compatible: false }),
      ],
    );
    await renderRouteWithCache("/admin/capabilities/models", lastStubRoutes());
    const list = await screen.findByRole("list", { name: en.models.admin.setup.title });
    const titles = [...list.querySelectorAll(".cb-item-list-title")].map((e) => e.textContent);
    expect(titles).toEqual(["Anthropic models", "openai"]);
    const anthropicRow = within(list).getByText("Anthropic models").closest("li") as HTMLElement;
    expect(
      within(anthropicRow).getByRole("link", { name: "Anthropic models" }).getAttribute("href"),
    ).toBe("/admin/capabilities/models/anthropic");
    expect(within(anthropicRow).getByText(en.admin.extensions.status.pending_config)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(
      within(anthropicRow).getByRole("button", {
        name: en.models.admin.setup.configureLabel.replace("{plugin}", "Anthropic models"),
      }),
    );
    const sheet = await screen.findByRole("dialog", { name: "Anthropic models" });
    expect(await within(sheet).findByRole("textbox", { name: /Base URL/ })).toBeTruthy();
    await user.keyboard("{Escape}");

    const openaiRow = [...list.querySelectorAll("li")].find(
      (li) => li.querySelector(".cb-item-list-title")?.textContent === "openai",
    ) as HTMLElement;
    expect(within(openaiRow).getByText(en.models.admin.setup.notInstalled)).toBeTruthy();
    await user.click(
      within(openaiRow).getByRole("button", {
        name: en.models.admin.setup.installLabel.replace("{plugin}", "openai"),
      }),
    );
    await vi.waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/admin/plugins/import?staging=st1"),
    );
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/openai/import"))).toBe(true);
    // non-empty list shows no marketplace pointer below it (only the empty state links there)
    expect(screen.queryByRole("link", { name: en.models.admin.toMarket })).toBeNull();
  });

  it("a deployed service the super admin disabled has 启用 on its row (the extension page's enable)", async () => {
    const disabled = deployed({
      status: "disabled",
      desired: { version: "0.1.0", sha256: SHA, state: "disabled" },
    });
    adminKernel([disabled], []);
    await renderRouteWithCache("/admin/capabilities/models", lastStubRoutes());
    const calls = stubApi({
      ...lastStubRoutes(),
      "POST /api/v1/admin/extensions/anthropic/enable": () =>
        json(200, { ...disabled, desired: { version: "0.1.0", sha256: SHA, state: "enabled" } }),
    });
    const list = await screen.findByRole("list", { name: en.models.admin.setup.title });
    const row = within(list).getByText("Anthropic models").closest("li") as HTMLElement;
    await userEvent.setup().click(
      within(row).getByRole("button", {
        name: en.models.admin.setup.enableLabel.replace("{plugin}", "Anthropic models"),
      }),
    );
    await vi.waitFor(() =>
      expect(
        calls.some((c) => c.method === "POST" && c.url.endsWith("/extensions/anthropic/enable")),
      ).toBe(true),
    );
    // an enabled service has no such button
    cleanup();
    adminKernel([deployed({ status: "enabled" })], []);
    await renderRouteWithCache("/admin/capabilities/models", lastStubRoutes());
    const again = await screen.findByRole("list", { name: en.models.admin.setup.title });
    expect(
      within(again).queryByRole("button", {
        name: en.models.admin.setup.enableLabel.replace("{plugin}", "Anthropic models"),
      }),
    ).toBeNull();
  });

  it("no model service anywhere: the list's empty state links to the marketplace", async () => {
    adminKernel([], [entry("lark", ["provides:channel@1"])]);
    await renderRouteWithCache("/admin/capabilities/models", lastStubRoutes());
    expect(await screen.findByText(en.models.admin.noProviders)).toBeTruthy();
    expect(screen.queryByText(en.platformCapability.empty)).toBeNull();
    const links = screen.getAllByRole("link", { name: en.models.admin.toMarket });
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/admin/marketplace"]);
  });
});
