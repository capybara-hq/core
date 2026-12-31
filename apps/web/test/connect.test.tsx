import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { ConnectCard } from "../src/components/ConnectCard";
import { navigateBrowser } from "../src/lib/browser";
import { parseConnectResult, useConnectResultToast } from "../src/lib/connect";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { findCard, footControls, MORE, openCardMenu } from "./support/cards";
import { resetNavigation, router, useSearchParams } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME, pageElement, renderPage } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("../src/lib/browser", () => ({ navigateBrowser: vi.fn() }));

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const AUTH_URL = "https://auth.example.com/authorize?state=s1";
const T = "2026-10-19T12:00:00.000Z";

const oauthApp = (status: "connected" | "missing") => ({
  id: "app1",
  slug: "docs",
  name: "Docs",
  connector: "mcp",
  endpoint: {},
  auth: { type: "oauth_code", ownership: "personal" },
  status: "active",
  createdAt: T,
  updatedAt: T,
  tools: [],
  credential: { ownership: "personal", status },
});

const item = {
  kind: "connect" as const,
  key: "e1",
  callId: "c",
  connectorId: "app1",
  connectorName: "Docs",
  requestId: "c1/1",
};

beforeEach(() => {
  resetNavigation();
  vi.mocked(navigateBrowser).mockClear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("parseConnectResult", () => {
  it("connected / oauth_error 解析并从查询串去掉，其他参数保留；未知错误码归为 unknown", () => {
    expect(parseConnectResult("?connected=app1&x=1")).toEqual({
      result: { kind: "connected" },
      cleanedSearch: "?x=1",
    });
    expect(parseConnectResult("?oauth_error=access_denied")).toEqual({
      result: { kind: "error", code: "access_denied" },
      cleanedSearch: "",
    });
    expect(parseConnectResult("?oauth_error=<script>").result).toEqual({
      kind: "error",
      code: "unknown",
    });
    expect(parseConnectResult("?a=b")).toEqual({ result: null, cleanedSearch: "?a=b" });
  });
});

describe("ConnectCard for OAuth connectors", () => {
  it("does not offer a disabled connector even when a credential remains", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () =>
        json(200, { connector: { ...oauthApp("connected"), status: "disabled" } }),
    });
    renderPage(<ConnectCard orgId="o1" item={item} />);
    expect(await screen.findByText("Docs is unavailable.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it("dismissal survives remount only for this viewer and request", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: oauthApp("missing") }),
    });
    const user = userEvent.setup();
    const card = <ConnectCard orgId="o1" item={{ ...item, requestId: "c1/9" }} />;
    renderPage(card);
    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    cleanup();
    renderPage(card);
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    cleanup();
    renderPage(card, { me: { ...ME, account: { ...ME.account, id: "a2" } } });
    expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
    cleanup();
    renderPage(<ConnectCard orgId="o1" item={item} />);
    expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
  });
  it.each(LOCALES)(
    "「连接」以当前页为 returnTo 调 connect，再整页跳到授权地址（%s）",
    async (locale) => {
      window.history.replaceState(null, "", `/${locale}/chat/c1`);
      const calls = stubApi({
        "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: oauthApp("missing") }),
        "POST /api/v1/orgs/o1/connectors/app1/connect": () =>
          json(200, { authorizationUrl: AUTH_URL }),
      });
      renderPage(<ConnectCard orgId="o1" item={item} />, { locale });
      await userEvent
        .setup()
        .click(await screen.findByRole("button", { name: msgs[locale].connect.action }));
      await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith(AUTH_URL));
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
        returnTo: `/${locale}/chat/c1`,
      });
      expect(router.push).not.toHaveBeenCalled();
    },
  );

  it("授权地址不是 http(s) 时不跳转", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: oauthApp("missing") }),
      "POST /api/v1/orgs/o1/connectors/app1/connect": () =>
        json(200, { authorizationUrl: "javascript:alert(1)" }),
    });
    renderPage(<ConnectCard orgId="o1" item={item} />);
    await userEvent.setup().click(await screen.findByRole("button", { name: en.connect.action }));
    expect(await screen.findByText(en.connect.result.unknown)).toBeTruthy();
    expect(navigateBrowser).not.toHaveBeenCalled();
  });

  it("connect 失败：toast 显示译文，不跳转", async () => {
    stubApi({
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: oauthApp("missing") }),
      "POST /api/v1/orgs/o1/connectors/app1/connect": () =>
        json(404, { error: { code: "connector.not_found", message: "x" } }),
    });
    renderPage(<ConnectCard orgId="o1" item={item} />);
    await userEvent.setup().click(await screen.findByRole("button", { name: en.connect.action }));
    await vi.waitFor(() => expect(screen.getByRole("status")).toBeTruthy());
    expect(navigateBrowser).not.toHaveBeenCalled();
  });
});

function ResultProbe() {
  useConnectResultToast();
  return null;
}

describe("回跳结果提示", () => {
  it.each(LOCALES)("connected：成功提示，并清掉地址栏的参数（%s）", async (locale) => {
    window.history.replaceState(null, "", `/${locale}/chat/c1?connected=app1&keep=1#x`);
    renderPage(<ResultProbe />, { locale });
    expect(await screen.findByText(msgs[locale].connect.result.connected)).toBeTruthy();
    expect(window.location.search).toBe("?keep=1");
    expect(window.location.pathname).toBe(`/${locale}/chat/c1`);
    expect(window.location.hash).toBe("#x");
  });

  it.each(LOCALES)("oauth_error：只显示自己的译文（%s）", async (locale) => {
    window.history.replaceState(null, "", "/account/connections?oauth_error=access_denied");
    renderPage(<ResultProbe />, { locale });
    expect(await screen.findByText(msgs[locale].connect.result.error.access_denied)).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  it("on a Next history entry (state marked __NA) the router's search params lose the result too", async () => {
    window.history.replaceState({ __NA: true }, "", "/chat/c1?connected=app1&keep=1");
    function Probe() {
      useConnectResultToast();
      return <output>{useSearchParams().toString()}</output>;
    }
    const { rerender } = renderPage(<Probe />);
    expect(await screen.findByText(en.connect.result.connected)).toBeTruthy();
    // the double's search params are read at render: draw again after the effect's write
    rerender(pageElement(<Probe />));
    expect(screen.getByText("keep=1")).toBeTruthy();
  });

  it("未知错误码显示通用文案，不渲染原文", async () => {
    window.history.replaceState(null, "", "/x?oauth_error=boom%20raw%20text");
    renderPage(<ResultProbe />);
    expect(await screen.findByText(en.connect.result.unknown)).toBeTruthy();
    expect(screen.queryByText(/boom/)).toBeNull();
  });
});

describe("个人连接页：OAuth 连接器", () => {
  it.each(LOCALES)("连接 / 重新连接 / 断开连接（%s）", async (locale) => {
    const m = msgs[locale];
    window.history.replaceState(null, "", `/${locale}/account/connections`);
    let status: "connected" | "missing" = "missing";
    const calls = stubApi({
      "GET /api/v1/orgs/o1/connectors": () =>
        json(200, {
          connectors: [{ ...oauthApp("missing"), tools: undefined, credential: undefined }],
        }),
      "GET /api/v1/orgs/o1/connectors/app1": () => json(200, { connector: oauthApp(status) }),
      "POST /api/v1/orgs/o1/connectors/app1/connect": () =>
        json(200, { authorizationUrl: AUTH_URL }),
      "DELETE /api/v1/orgs/o1/connectors/app1/credentials/me": () => {
        status = "missing";
        return noContent();
      },
    });
    const { container } = await renderRouteWithCache("/account/connections", lastStubRoutes(), {
      locale,
    });
    const card = await findCard(m.connections.nav.connections, "Docs");
    // 没有 token 输入框；页面没有主操作；一张卡一个按钮
    expect(within(card).queryByLabelText(m.connectors.form.tokenLabel)).toBeNull();
    expect(container.querySelectorAll('[data-variant="primary"]').length).toBe(0);
    expect(footControls(card)).toEqual([m.connections.oauthConnect]);
    const user = userEvent.setup();
    await user.click(within(card).getByRole("button", { name: m.connections.oauthConnect }));
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith(AUTH_URL));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      returnTo: `/${locale}/account/connections`,
    });

    // 已连接：权限；⋯ 重新连接 + 断开连接
    cleanup();
    status = "connected";
    await renderRouteWithCache("/account/connections", lastStubRoutes(), { locale });
    const again = await findCard(m.connections.nav.connections, "Docs");
    expect(footControls(again)).toEqual([m.connectors.cards.permissions, MORE[locale]]);
    const items = await openCardMenu(again, MORE[locale]);
    expect(items.map((i) => i.textContent)).toEqual([
      m.connections.reconnect,
      m.connections.disconnect,
    ]);
    await user.click(items[1] as HTMLElement);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    expect(
      await within(again).findByRole("button", { name: m.connections.oauthConnect }),
    ).toBeTruthy();
  });
});
