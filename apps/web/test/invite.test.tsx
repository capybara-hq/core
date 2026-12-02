import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enCatalog from "../messages/en.json";
import zhCatalog from "../messages/zh.json";
import { withProductName } from "../src/i18n/product";
import { bodyOf, json, lastStubRoutes, noContent, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderAuthRouteWithCache } from "./support/query";
import { ME } from "./support/render";

// the request config fills {product} with the platform name; unset here: the built-in one
const en = withProductName(enCatalog, null);
const zh = withProductName(zhCatalog, null);

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
const navigateBrowser = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/browser", () => ({ navigateBrowser }));

const PAGE = "/invite/cap_inv_tok";
/** Lets pending renders, effects and reads run. */
/** The theme choice not taken: clicking it renders the page again. */
const otherTheme = () =>
  screen.getAllByRole("radio").find((r) => !(r as HTMLInputElement).checked) as HTMLElement;
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

const msgs = { zh, en } as const;
const PREVIEW = "/api/v1/invitations/cap_inv_tok";
const ACCEPT = `${PREVIEW}/accept`;
const INVITE = {
  org: { id: "o9", name: "Initech" },
  role: "guest",
  expiresAt: "2026-10-29T00:00:00.000Z",
};
const unauthenticated = () => json(401, { error: { code: "auth.required", message: "x" } });
const refreshFails = () => json(401, { error: { code: "auth.refresh_invalid", message: "x" } });

beforeEach(() => {
  resetNavigation("/invite/cap_inv_tok");
  navigateBrowser.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("接受邀请页（AuthPage）", () => {
  it.each(["zh", "en"] as const)(
    "signed in: shows the org and role; accept → POST accept → switch to the org → home, the new conversation (%s)",
    async (locale) => {
      const m = msgs[locale];
      const calls = stubApi({
        [`GET ${PREVIEW}`]: () => json(200, INVITE),
        "GET /api/v1/me": () => json(200, ME),
        [`POST ${ACCEPT}`]: () => json(200, { account: { id: "a1" }, orgId: "o9", role: "guest" }),
        "PUT /api/v1/me/current-org": () => noContent(),
      });
      const { container } = await renderAuthRouteWithCache(PAGE, lastStubRoutes(), { locale });
      expect(container.querySelector('[data-template="AuthPage"]')).not.toBeNull();
      expect(await screen.findByText(m.invite.subtitle.replace("{org}", "Initech"))).toBeTruthy();
      expect(screen.getByText(m.members.roles.guest)).toBeTruthy();
      // 接受之前不发 POST
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
      const accept = screen.getByRole("button", { name: m.invite.accept });
      expect(accept.getAttribute("data-variant")).toBe("primary");
      await userEvent.setup().click(accept);
      // A new current org: the whole document is reloaded (ruling R4).
      await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
      expect(router.replace).not.toHaveBeenCalled();
      // #1226: a render before the new document reads nothing again (the used invitation
      // answers 409)
      await userEvent.setup().click(otherTheme());
      await settle();
      expect(calls.filter((c) => c.method === "GET")).toEqual([]);
      expect(bodyOf(calls.find((c) => c.url === ACCEPT))).toEqual({});
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ orgId: "o9" });
    },
  );

  it("未登录：「登录后接受」去登录页并带回本页", async () => {
    const m = en.invite;
    stubApi({
      [`GET ${PREVIEW}`]: () => json(200, INVITE),
      "GET /api/v1/me": unauthenticated,
      "POST /api/v1/auth/refresh": refreshFails,
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    expect(await screen.findByText(m.signInHint)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: m.signIn }));
    expect(router.push).toHaveBeenCalledWith(
      `/login?returnTo=${encodeURIComponent("/invite/cap_inv_tok")}`,
    );
  });

  it("signed out: create an account and join → POST accept with the sign-up → switch to the org → home", async () => {
    const m = en.invite;
    const calls = stubApi({
      [`GET ${PREVIEW}`]: () => json(200, INVITE),
      "GET /api/v1/me": unauthenticated,
      "POST /api/v1/auth/refresh": refreshFails,
      [`POST ${ACCEPT}`]: () => json(200, { account: { id: "a7" }, orgId: "o9", role: "guest" }),
      "PUT /api/v1/me/current-org": () => noContent(),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: m.signupToggle }));
    await user.type(screen.getByLabelText(m.loginLabel), "carol");
    await user.type(screen.getByLabelText(m.passwordLabel), "a-very-long-password");
    await user.type(screen.getByLabelText(m.displayNameLabel), "Carol");
    await user.click(screen.getByRole("button", { name: m.signup }));
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
    // #1226: until the new document arrives the page may render again (here a theme switch); it
    // never reads the (now used) invitation again: that read answered 409 and logged an error
    await user.click(otherTheme());
    await settle();
    expect(calls.filter((c) => c.method === "GET")).toEqual([]);
    expect(screen.getByRole("button", { name: m.signup }).getAttribute("aria-busy")).toBe("true");
    expect(bodyOf(calls.find((c) => c.url === ACCEPT))).toEqual({
      login: "carol",
      password: "a-very-long-password",
      displayName: "Carol",
    });
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ orgId: "o9" });
  });

  it("注册失败（用户名已占用）：显示错误，留在本页", async () => {
    const m = en.invite;
    stubApi({
      [`GET ${PREVIEW}`]: () => json(200, INVITE),
      "GET /api/v1/me": unauthenticated,
      "POST /api/v1/auth/refresh": refreshFails,
      [`POST ${ACCEPT}`]: () => json(409, { error: { code: "account.login_taken", message: "x" } }),
    });
    await renderAuthRouteWithCache(PAGE, lastStubRoutes());
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: m.signupToggle }));
    await user.type(screen.getByLabelText(m.loginLabel), "admin");
    await user.type(screen.getByLabelText(m.passwordLabel), "a-very-long-password");
    await user.type(screen.getByLabelText(m.displayNameLabel), "Carol");
    await user.click(screen.getByRole("button", { name: m.signup }));
    expect(await screen.findByText(`${en.errors.account.login_taken}`)).toBeTruthy();
    expect(navigateBrowser).not.toHaveBeenCalled();
  });

  it.each([
    ["invitation.invalid", 404],
    ["invitation.expired", 410],
    ["invitation.used", 409],
  ] as const)(
    "an invalid link (%s): the reason and a way home, no accept",
    async (code, status) => {
      stubApi({
        [`GET ${PREVIEW}`]: () => json(status, { error: { code, message: "x" } }),
        "GET /api/v1/me": () => json(200, ME),
      });
      await renderAuthRouteWithCache(PAGE, lastStubRoutes());
      expect(await screen.findByText(en.invite.invalidTitle)).toBeTruthy();
      const [group, key] = code.split(".") as ["invitation", "invalid" | "expired" | "used"];
      expect(screen.getByText(`${en.errors[group][key]}`)).toBeTruthy();
      expect(screen.queryByRole("button", { name: en.invite.accept })).toBeNull();
      await userEvent.setup().click(screen.getByRole("button", { name: en.invite.goHome }));
      expect(navigateBrowser).toHaveBeenCalledWith("/");
    },
  );
});
