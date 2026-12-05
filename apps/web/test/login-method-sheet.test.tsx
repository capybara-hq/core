import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { SLACK_CONFIG, SLACK_LOGIN_SOURCE, slackAdminExtension } from "./support/slack-extension";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

beforeEach(() => window.history.replaceState(null, "", "/"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const M = en.loginSources.methods;
const S = en.extensionCapability.sheet;
const API = "/api/v1/admin/extensions/slack";
const fill = (s: string, vars: Record<string, string>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

function routes(extra: Record<string, () => Response> = {}) {
  return stubApi({
    "GET /api/v1/admin/platform/icons": () => json(200, { icons: [] }),
    "GET /api/v1/platform/theme": () => json(200, null),
    "GET /api/v1/admin/settings": () =>
      json(200, {
        orgCreation: "anyone",
        runConcurrencyOverrides: {},
        priceCurrency: "USD",
        sandboxLimitOverrides: {},
        customConnectors: "allow",
        customSkills: "allow",
        clientExtensions: { enabled: true, disabled: [] },
      }),
    "GET /api/v1/admin/components?kind=theme": () => json(200, { components: [] }),
    "GET /api/v1/admin/ui/arrangement": () => json(200, { slots: [] }),
    "GET /api/v1/admin/extensions": () =>
      json(200, { extensions: [slackAdminExtension()], drainSeconds: 30 }),
    "GET /api/v1/admin/login-sources": () => json(200, { items: [SLACK_LOGIN_SOURCE] }),
    [`GET ${API}/config`]: () => json(200, SLACK_CONFIG),
    [`GET ${API}/org-overrides`]: () => json(200, { overrides: [] }),
    [`PUT ${API}/config`]: () => json(200, SLACK_CONFIG),
    ...extra,
  });
}

/** 部署设置 with Slack's 登录 Sheet opened from 登录方式. (english-comments-ok: zh UI label) */
async function openSheet() {
  resetNavigation("/admin/settings");
  await renderRouteWithCache("/admin/settings", lastStubRoutes(), { locale: "en" });
  const section = (await screen.findByRole("heading", { name: M.title })).closest(
    "section",
  ) as HTMLElement;
  const user = userEvent.setup();
  await user.click(
    within(section).getByRole("button", { name: fill(M.openLabel, { name: "Slack" }) }),
  );
  const sheet = await screen.findByRole("dialog", { name: "Slack" });
  return { sheet, user };
}

describe("the 登录 Sheet on 部署设置 › 登录方式 (spec §4, decision 3)", () => {
  it("clicking a login method opens its 登录 Sheet: the switch, then the login fields", async () => {
    routes();
    const { sheet } = await openSheet();
    expect(within(sheet).getByRole("region", { name: S.loginRegion })).toBeTruthy();
    expect(within(sheet).getByRole("switch")).toBeTruthy();
    const config = within(sheet).getByRole("region", { name: S.loginConfig });
    expect(await within(config).findByLabelText("clientId")).toBeTruthy();
    // only the login capability's fields: the directory and the shared URL stay on the page
    expect(within(sheet).queryByLabelText("teamId")).toBeNull();
    expect(within(sheet).queryByLabelText("apiUrl")).toBeNull();
    // the other capabilities are named, on the extension page
    expect(sheet.textContent).toContain(en.extensionCapability.title.channel);
    expect(sheet.textContent).toContain(en.extensionCapability.title.directory);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("the Sheet saves the login fields from its footer, only their paths", async () => {
    const calls = routes();
    const { sheet, user } = await openSheet();
    const clientId = (await within(sheet).findByLabelText("clientId")) as HTMLInputElement;
    await user.clear(clientId);
    await user.type(clientId, "c2");
    await user.click(within(sheet).getByRole("button", { name: en.admin.extensions.config.save }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect((bodyOf(calls.find((c) => c.method === "PUT")) as { values: unknown }).values).toEqual({
      clientId: "c2",
    });
  });

  it("the Sheet links to the page's login section", async () => {
    routes();
    const { sheet } = await openSheet();
    const href = `/admin/plugins/extensions/slack#capability-identity-source`;
    const links = within(sheet)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(links.filter((h) => h === href).length).toBeGreaterThanOrEqual(2);
    expect(
      within(sheet)
        .getByRole("link", { name: fill(S.openPage, { name: "Slack" }) })
        .getAttribute("href"),
    ).toBe(href);
  });

  it("the Sheet's login fields say their read failed and read again on 重试", async () => {
    let fail = true;
    routes({
      [`GET ${API}/config`]: () =>
        fail
          ? json(500, { error: { code: "internal", message: "boom" } })
          : json(200, SLACK_CONFIG),
    });
    const { sheet, user } = await openSheet();
    const config = within(sheet).getByRole("region", { name: S.loginConfig });
    expect(await within(config).findByText(en.admin.extensions.loadFailed)).toBeTruthy();
    fail = false;
    await user.click(within(config).getByRole("button", { name: en.admin.extensions.retry }));
    expect(await within(config).findByLabelText("clientId")).toBeTruthy();
  });
});
