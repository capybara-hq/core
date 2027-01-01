// Platform tool spec §14.5 item 2: an account created with a generated initial password sets its
// own on /change-password before anything else.
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { bodyOf, json, stubApi } from "./support/api";
import { ME, renderPage } from "./support/render";
import { serverRoutes } from "./support/server";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  usePathname: () => "/change-password",
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {} }),
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
const navigateBrowser = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/browser", () => ({ navigateBrowser }));

const { default: ChangePasswordLayout } = await import("../src/app/(auth)/change-password/layout");
const { default: ChangePasswordView } = await import("../src/app/(auth)/change-password/view");

const pending = { ...ME, account: { ...ME.account, mustChangePassword: true } };

beforeEach(() => navigateBrowser.mockReset());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("/change-password decides on the server", () => {
  it("signed out goes to sign-in; nothing to change goes home; a pending change renders", async () => {
    serverRoutes({
      "GET /api/v1/me": () =>
        json(401, { error: { code: "auth.required", message: "signed out" } }),
    });
    await expect(ChangePasswordLayout({ children: <p>page body</p> })).rejects.toThrow(
      "REDIRECT /login?returnTo=%2Fchange-password",
    );
    serverRoutes({ "GET /api/v1/me": () => json(200, ME) });
    await expect(ChangePasswordLayout({ children: <p>page body</p> })).rejects.toThrow(
      /^REDIRECT \/$/,
    );
    serverRoutes({ "GET /api/v1/me": () => json(200, pending) });
    await expect(ChangePasswordLayout({ children: <p>page body</p> })).resolves.toBeTruthy();
  });
});

/**
 * Fills the three fields. Each value is pasted (one input event), not typed key by key: every
 * keystroke re-renders the whole AuthPage, and the 54 keystrokes per case took over 5 s under a full
 * parallel run (#988). `delay: null` waits on no timer between user-event's steps.
 */
async function fill(
  user: ReturnType<typeof userEvent.setup>,
  current: string,
  next: string,
  confirm: string,
) {
  for (const [label, text] of [
    [en.changePassword.current, current],
    [en.changePassword.next, next],
    [en.changePassword.confirm, confirm],
  ] as const) {
    await user.click(screen.getByLabelText(label));
    await user.paste(text);
  }
}

describe("the change-password form", () => {
  it.each([
    { focus: "submit", bottom: 345, scroll: true },
    { focus: "submit", bottom: 310, scroll: false },
    { focus: "confirm", bottom: 345, scroll: false },
  ])("keeps $focus focused after Enter (bottom $bottom)", async ({ focus, bottom, scroll }) => {
    vi.stubGlobal("innerWidth", 640);
    vi.stubGlobal("innerHeight", 320);
    const calls = stubApi({});
    renderPage(<ChangePasswordView />, { locale: "en" });
    const user = userEvent.setup({ delay: null });
    await fill(user, "Gen3ratedPassw0rdXyz", "my own passphrase", "my own passphrasf");
    const confirm = screen.getByLabelText(en.changePassword.confirm);
    const submit = screen.getByRole("button", { name: en.changePassword.submit });
    // jsdom has no layout. The inline error adds a line and a gap above the button.
    vi.spyOn(submit, "getBoundingClientRect").mockImplementation(() => {
      const edge = screen.queryByText(en.changePassword.mismatch) ? bottom : bottom - 36;
      return new DOMRect(160, edge - 44, 320, 44);
    });
    if (focus === "submit") await user.tab();
    const focused = focus === "submit" ? submit : confirm;
    expect(document.activeElement).toBe(focused);
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    await user.keyboard("{Enter}");
    expect(await screen.findByText(en.changePassword.mismatch)).toBeTruthy();
    expect(document.activeElement).toBe(focused);
    expect(calls).toEqual([]);
    if (scroll) {
      expect(reveal).toHaveBeenCalledTimes(1);
      expect(reveal.mock.contexts[0]).toBe(submit);
      expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
    } else {
      expect(reveal).not.toHaveBeenCalled();
    }
  });

  it("rejects a pointer submission with mismatched passwords without scrolling", async () => {
    vi.stubGlobal("innerHeight", 320);
    const calls = stubApi({});
    renderPage(<ChangePasswordView />, { locale: "en" });
    const user = userEvent.setup({ delay: null });
    await fill(user, "Gen3ratedPassw0rdXyz", "my own passphrase", "my own passphrasf");
    const submit = screen.getByRole("button", { name: en.changePassword.submit });
    vi.spyOn(submit, "getBoundingClientRect").mockReturnValue(new DOMRect(160, 301, 320, 44));
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    await user.click(submit);
    expect(await screen.findByText(en.changePassword.mismatch)).toBeTruthy();
    expect(reveal).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each(["lost", "moved", "blurred", "pointer"] as const)(
    "restores only lost keyboard focus after a failed save (%s)",
    async (focus) => {
      let reply!: (response: Response) => void;
      const result = new Promise<Response>((resolve) => {
        reply = resolve;
      });
      stubApi({ "PUT /api/v1/me/password": () => result });
      renderPage(<ChangePasswordView />, { locale: "en" });
      const user = userEvent.setup({ delay: null });
      await fill(user, "fixture initial", "fixture replacement", "fixture replacement");
      const submit = screen.getByRole("button", { name: en.changePassword.submit });
      const confirm = screen.getByLabelText(en.changePassword.confirm);
      submit.focus();
      await user.keyboard("{Enter}");
      expect(submit.getAttribute("aria-busy")).toBe("true");
      // jsdom cannot blur a disabled button, so make it focusable for this event.
      submit.removeAttribute("disabled");
      submit.blur();
      submit.setAttribute("disabled", "");
      expect(document.activeElement).toBe(document.body);
      if (focus === "moved" || focus === "blurred") confirm.focus();
      if (focus === "blurred") confirm.blur();
      if (focus === "pointer") await user.click(document.body);
      const expected = focus === "lost" ? submit : document.activeElement;
      reply(json(503, { error: { code: "unavailable", message: "offline" } }));
      await screen.findByRole("alert");
      expect(document.activeElement).toBe(expected);
    },
  );

  it("saves the new password, then loads home as a new document", async () => {
    const calls = stubApi({ "PUT /api/v1/me/password": () => new Response(null, { status: 204 }) });
    renderPage(<ChangePasswordView />, { locale: "en" });
    const user = userEvent.setup({ delay: null });
    await fill(user, "Gen3ratedPassw0rdXyz", "my own passphrase", "my own passphrase");
    await user.click(screen.getByRole("button", { name: en.changePassword.submit }));
    await vi.waitFor(() => expect(navigateBrowser).toHaveBeenCalledWith("/"));
    expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
      currentPassword: "Gen3ratedPassw0rdXyz",
      newPassword: "my own passphrase",
    });
  });
});
