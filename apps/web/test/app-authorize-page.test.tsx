// The app consent page `/apps/authorize` (desktop client spec §6.5): the Capybara desktop app opens
// it in the system browser; the signed-in person signs the app in or cancels, and the page
// navigates to the redirect the kernel returned (never to the query's own).
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enCatalog from "../messages/en.json";
import zhCatalog from "../messages/zh.json";
import { withProductName } from "../src/i18n/product";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderAuthRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import type { Routes } from "./support/server";

// the request config fills {product} with the platform name; unset here: the built-in one
const en = withProductName(enCatalog, null);
const zh = withProductName(zhCatalog, null);

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const navigateBrowser = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/browser", () => ({ navigateBrowser }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const CHALLENGE = "a".repeat(43);
const QUERY = new URLSearchParams({
  client: "desktop",
  redirect_uri: "capybara://auth/callback",
  code_challenge: CHALLENGE,
  code_challenge_method: "S256",
  state: "st-1",
  name: "Ada's MacBook",
  app_version: "0.1.0",
});
const PAGE = `/apps/authorize?${QUERY.toString()}`;
const AUTHORIZE = "POST /api/v1/app-auth/authorize";
const BODY = {
  client: "desktop",
  redirectUri: "capybara://auth/callback",
  codeChallenge: CHALLENGE,
  codeChallengeMethod: "S256",
  state: "st-1",
  name: "Ada's MacBook",
  appVersion: "0.1.0",
};
const GRANTED = "capybara://auth/callback?code=cap_ac_x&state=st-1&iss=https%3A%2F%2Fa.example";
const msgs = { zh, en } as const;
const dialogTitle = en.reauthentication.title;
const SSO = "https://idp.example/authorize";
const requiresReauth = (methods: string[]) =>
  json(403, {
    error: { code: "auth.reauth_required", message: "Verify again", details: [{ methods }] },
  });

const ROUTES: Routes = {
  "GET /api/v1/me": () => json(200, ME),
  "GET /api/v1/meta": () => json(200, { name: "Example Corp" }),
  [AUTHORIZE]: () => json(200, { redirect: GRANTED }),
};

beforeEach(() => {
  resetNavigation("/apps/authorize");
  navigateBrowser.mockReset();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/apps/authorize", () => {
  it("asks once, naming the machine, the platform and the account (zh)", async () => {
    const calls = stubApi(ROUTES);
    const { container } = await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale: "zh" });
    expect(container.querySelector('[data-template="AuthPage"]')).not.toBeNull();
    expect(await screen.findByText("在桌面端登录 Example Corp？")).toBeTruthy();
    expect(screen.getByText("Ada's MacBook")).toBeTruthy();
    expect(screen.getByText(ME.account.email ?? ME.account.displayName)).toBeTruthy();
    expect(screen.getByRole("button", { name: "登录" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it.each(["zh", "en"] as const)(
    "keeps the full consent details wrappable (%s)",
    async (locale) => {
      const email = "avery.chang@design-operations.example";
      const query = new URLSearchParams(QUERY);
      query.set("name", "Avery · Design team MacBook Pro");
      query.set("app_version", "0.1.0-rc.123456789");
      stubApi({
        ...ROUTES,
        "GET /api/v1/me": () => json(200, { ...ME, account: { ...ME.account, email } }),
      });
      await renderAuthRouteWithCache(`/apps/authorize?${query}`, lastStubRoutes(), { locale });
      const value = await screen.findByText(email);
      const details = value.closest("dl");
      expect(details?.dataset.wrap).toBe("true");
      const version = screen.getByText(msgs[locale].appAuth.appVersion);
      expect(version.style.width).toBe(locale === "zh" ? "10ch" : "11ch");
      expect(value.textContent).toBe(email);
      expect(value.title).toBe(email);
      expect(value.querySelector("wbr")?.nextSibling?.textContent).toBe(
        "@design-operations.example",
      );
      expect(details?.contains(screen.getByText("Avery · Design team MacBook Pro"))).toBe(true);
      expect(details?.contains(screen.getByText("v0.1.0-rc.123456789"))).toBe(true);
    },
  );

  it("keeps a display name containing @ intact when the account has no email", async () => {
    const account = { ...ME.account, email: null, displayName: "Avery @ Design" };
    stubApi({ ...ROUTES, "GET /api/v1/me": () => json(200, { ...ME, account }) });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const name = await screen.findByText(account.displayName);
    expect(name.querySelector("wbr")).toBeNull();
  });

  it("falls back to the product name when the platform has none (en)", async () => {
    stubApi({ ...ROUTES, "GET /api/v1/meta": () => json(200, { name: null }) });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText("Sign in to Capybara from the desktop app?")).toBeTruthy();
  });

  it.each(["zh", "en"] as const)("signing in posts the body and navigates (%s)", async (locale) => {
    const m = msgs[locale].appAuth;
    const calls = stubApi(ROUTES);
    await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale });
    await userEvent.setup().click(await screen.findByRole("button", { name: m.confirm }));
    expect(await screen.findByText(m.doneHint)).toBeTruthy();
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe("/api/v1/app-auth/authorize");
    expect(bodyOf(post)).toEqual(BODY);
    expect(navigateBrowser).toHaveBeenCalledExactlyOnceWith(GRANTED);
  });

  it("retries the original consent once after password reauthentication", async () => {
    let allowed = false;
    const calls = stubApi({
      ...ROUTES,
      [AUTHORIZE]: () =>
        allowed ? json(200, { redirect: GRANTED }) : requiresReauth(["password"]),
      "POST /api/v1/auth/reauth": () => {
        allowed = true;
        return json(200, { ok: true });
      },
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    fireEvent.click(await screen.findByRole("button", { name: en.appAuth.confirm }));
    const dialog = within(await screen.findByRole("dialog", { name: dialogTitle }));
    fireEvent.change(dialog.getByLabelText("Password"), { target: { value: "a password" } });
    fireEvent.click(dialog.getByRole("button", { name: "Verify" }));
    expect(await screen.findByText(en.appAuth.doneHint)).toBeTruthy();
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.url)).toEqual([
      "/api/v1/app-auth/authorize",
      "/api/v1/auth/reauth",
      "/api/v1/app-auth/authorize",
    ]);
    expect(posts.map(bodyOf)).toEqual([BODY, { password: "a password" }, BODY]);
    expect(navigateBrowser).toHaveBeenCalledExactlyOnceWith(GRANTED);
  });

  it("a wrong password stays in the dialog and cancelling does not send consent again", async () => {
    const calls = stubApi({
      ...ROUTES,
      [AUTHORIZE]: () => requiresReauth(["password"]),
      "POST /api/v1/auth/reauth": () =>
        json(401, { error: { code: "auth.invalid_credentials", message: "Wrong password" } }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    fireEvent.click(await screen.findByRole("button", { name: en.appAuth.confirm }));
    const dialog = within(await screen.findByRole("dialog", { name: dialogTitle }));
    fireEvent.change(dialog.getByLabelText(en.reauthentication.password), {
      target: { value: "wrong password" },
    });
    fireEvent.click(dialog.getByRole("button", { name: en.reauthentication.verify }));
    expect(await dialog.findByText(en.errors.auth.invalid_credentials)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: en.common.cancel }));
    expect(await screen.findByRole("button", { name: en.appAuth.confirm })).toBeTruthy();
    expect(calls.filter((call) => call.url === "/api/v1/app-auth/authorize")).toHaveLength(1);
    expect(navigateBrowser).not.toHaveBeenCalled();
  });

  it.each([
    { result: "success", suffix: "&reauth=ok", expected: true },
    { result: "provider refusal", suffix: "&error=sso.access_denied", expected: false },
    { result: "different account", suffix: "&reauth=ok", expected: false },
    { result: "different consent", suffix: "&reauth=ok", expected: false },
    { result: "expired continuation", suffix: "&reauth=ok", expected: false },
    { result: "still stale", suffix: "&reauth=ok", expected: true },
  ])(
    "resumes SSO consent only after a matching return ($result)",
    async ({ result, suffix, expected }) => {
      const state = "s".repeat(510);
      const query = new URLSearchParams(QUERY);
      query.set("state", state);
      const page = `/apps/authorize?${query.toString()}`;
      expect(page.length).toBeGreaterThan(500);
      const body = { ...BODY, state };
      let back = "/";
      const startCalls = stubApi({
        ...ROUTES,
        [AUTHORIZE]: () => requiresReauth(["sample-idp"]),
        "GET /api/v1/auth/sources": () =>
          json(200, {
            sources: [{ plugin: "sample-idp", label: { en: "Example SSO", zh: "示例" } }],
          }),
        "POST /api/v1/auth/sso/sample-idp/start": (call) => {
          const { returnTo } = bodyOf(call) as { returnTo: string };
          // The kernel replaces return paths over 500 characters with the homepage.
          back = returnTo.length <= 500 ? returnTo : "/";
          return json(200, { location: SSO });
        },
      });
      const original = await renderAuthRouteWithCache(page, lastStubRoutes());
      fireEvent.click(await screen.findByRole("button", { name: en.appAuth.confirm }));
      const dialog = within(await screen.findByRole("dialog", { name: dialogTitle }));
      expect(dialog.queryByLabelText(en.reauthentication.password)).toBeNull();
      fireEvent.click(await dialog.findByRole("button", { name: "Continue with Example SSO" }));
      await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledExactlyOnceWith(SSO));
      expect(bodyOf(startCalls.find((call) => call.url.endsWith("/start")))).toEqual({
        intent: "reauth",
        returnTo: expect.stringMatching(/^\/apps\/authorize\?reauthAttempt=[0-9a-f-]+$/),
      });
      original.unmount();
      navigateBrowser.mockClear();

      const resumed = stubApi({
        ...ROUTES,
        ...(result === "different account" && {
          "GET /api/v1/me": () => json(200, { ...ME, account: { ...ME.account, id: "other" } }),
        }),
        ...(result === "still stale" && {
          [AUTHORIZE]: () => requiresReauth(["sample-idp"]),
        }),
      });
      const matchingReturn = `${back}${suffix}`;
      const returned =
        result === "different consent" ? `${matchingReturn}&${QUERY.toString()}` : matchingReturn;
      if (result === "expired continuation") {
        const afterExpiry = Date.now() + 10 * 60 * 1000;
        vi.spyOn(Date, "now").mockReturnValue(afterExpiry);
      }
      try {
        const view = await renderAuthRouteWithCache(returned, lastStubRoutes());
        if (result === "success") {
          expect(await screen.findByText(en.appAuth.doneHint)).toBeTruthy();
          expect(navigateBrowser).toHaveBeenCalledExactlyOnceWith(GRANTED);
        } else {
          const copy =
            result === "provider refusal"
              ? en.reauthentication.ssoFailed
              : result === "still stale"
                ? en.errors.auth.reauth_required
                : result === "different consent"
                  ? en.appAuth.confirm
                  : en.appAuth.invalidTitle;
          expect(await screen.findByText(copy)).toBeTruthy();
          expect(navigateBrowser).not.toHaveBeenCalled();
          expect(screen.queryByRole("dialog", { name: dialogTitle })).toBeNull();
        }
        expect(resumed.filter((call) => call.method === "POST").map(bodyOf)).toEqual(
          expected ? [body] : [],
        );
        view.unmount();
        await renderAuthRouteWithCache(matchingReturn, lastStubRoutes());
        expect(await screen.findByText(en.appAuth.invalidTitle)).toBeTruthy();
        expect(resumed.filter((call) => call.method === "POST").map(bodyOf)).toEqual(
          expected ? [body] : [],
        );
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("after navigating the page says the app can be closed", async () => {
    stubApi(ROUTES);
    const { container } = await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale: "zh" });
    await userEvent.setup().click(await screen.findByRole("button", { name: "登录" }));
    expect(await screen.findByText("已返回 Capybara，可以关闭此页")).toBeTruthy();
    expect(container.querySelector('[data-part="auth-card"]')?.getAttribute("data-result")).toBe(
      "success",
    );
    expect(container.querySelector('[data-part="auth-actions"]')).toBeNull();
  });

  it("cancelling posts deny and navigates to the returned redirect", async () => {
    const denied = "capybara://auth/callback?error=access_denied&state=st-1&iss=x";
    const calls = stubApi({ ...ROUTES, [AUTHORIZE]: () => json(200, { redirect: denied }) });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: en.appAuth.cancel }));
    expect(await screen.findByText(en.appAuth.doneHint)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({ ...BODY, deny: true });
    expect(navigateBrowser).toHaveBeenCalledExactlyOnceWith(denied);
  });

  it.each([
    ["app_auth.redirect_uri_invalid", 400, en.appAuth.clients.desktop.redirectUriInvalid],
    ["app_auth.unavailable", 503, en.errors.app_auth.unavailable],
  ])("%s shows an error and never navigates", async (code, status, copy) => {
    stubApi({ ...ROUTES, [AUTHORIZE]: () => json(status, { error: { code, message: "x" } }) });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: en.appAuth.confirm }));
    expect(await screen.findByText(copy)).toBeTruthy();
    // cancelling with the same bad address ends the same way
    await user.click(screen.getByRole("button", { name: en.appAuth.cancel }));
    expect(await screen.findByText(copy)).toBeTruthy();
    expect(navigateBrowser).not.toHaveBeenCalled();
    expect(screen.queryByText(en.appAuth.doneHint)).toBeNull();
  });

  it("a missing parameter shows an error and calls no API", async () => {
    const bad = new URLSearchParams(QUERY);
    bad.delete("state");
    const calls = stubApi(ROUTES);
    const { container } = await renderAuthRouteWithCache(
      `/apps/authorize?${bad.toString()}`,
      lastStubRoutes(),
    );
    expect(await screen.findByText(en.appAuth.clients.desktop.invalidHint)).toBeTruthy();
    expect(container.querySelector('[data-part="auth-card"]')?.getAttribute("data-result")).toBe(
      "danger",
    );
    expect(screen.queryByRole("button", { name: en.appAuth.confirm })).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("names the mobile app on its consent and posts client mobile (zh)", async () => {
    const mobile = new URLSearchParams(QUERY);
    mobile.set("client", "mobile");
    mobile.set("name", "iPhone");
    mobile.set("app_version", "1.0.0");
    const calls = stubApi({ ...ROUTES, "GET /api/v1/meta": () => json(200, { name: "Acme" }) });
    await renderAuthRouteWithCache(`/apps/authorize?${mobile.toString()}`, lastStubRoutes(), {
      locale: "zh",
    });
    expect(await screen.findByText("在移动端登录 Acme？")).toBeTruthy();
    expect(screen.getByText(zh.appAuth.clients.mobile.subtitle)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByText(zh.appAuth.doneHint)).toBeTruthy();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toEqual({
      ...BODY,
      client: "mobile",
      name: "iPhone",
      appVersion: "1.0.0",
    });
  });

  it("a refused redirect names the mobile app in its error (en)", async () => {
    const mobile = new URLSearchParams(QUERY);
    mobile.set("client", "mobile");
    stubApi({
      ...ROUTES,
      [AUTHORIZE]: () =>
        json(400, { error: { code: "app_auth.redirect_uri_invalid", message: "x" } }),
    });
    await renderAuthRouteWithCache(`/apps/authorize?${mobile.toString()}`, lastStubRoutes());
    await userEvent.setup().click(await screen.findByRole("button", { name: en.appAuth.confirm }));
    expect(await screen.findByText(en.appAuth.clients.mobile.redirectUriInvalid)).toBeTruthy();
    expect(navigateBrowser).not.toHaveBeenCalled();
  });

  it("an unknown client shows the invalid hint and posts nothing", async () => {
    const bad = new URLSearchParams(QUERY);
    bad.set("client", "x");
    const calls = stubApi(ROUTES);
    await renderAuthRouteWithCache(`/apps/authorize?${bad.toString()}`, lastStubRoutes());
    expect(await screen.findByText(en.appAuth.invalidHint)).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.appAuth.confirm })).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("a signed-out browser goes to sign-in and back here", async () => {
    stubApi({
      ...ROUTES,
      "GET /api/v1/me": () => json(401, { error: { code: "auth.required", message: "x" } }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalled());
    expect(router.replace).toHaveBeenCalledWith(`/login?returnTo=${encodeURIComponent(PAGE)}`);
  });
});
