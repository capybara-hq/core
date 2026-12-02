import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTheme, parseTheme, THEME_COOKIE } from "../src/index";
import { browserScheme, SYSTEM_SCHEME_SCRIPT, schemeOf } from "../src/theme";

const clearCookie = () => {
  // biome-ignore lint/suspicious/noDocumentCookie: the test resets the visitor's choice
  document.cookie = `${THEME_COOKIE}=; max-age=0; path=/`;
};
const prefers = (light: boolean) =>
  vi.stubGlobal(
    "matchMedia",
    vi.fn((q: string) => ({ matches: light && q === "(prefers-color-scheme: light)" })),
  );

afterEach(() => {
  clearCookie();
  vi.unstubAllGlobals();
  document.documentElement.dataset.theme = "dark";
});

describe("theme", () => {
  it("parseTheme", () => {
    expect(parseTheme(undefined)).toBe("dark");
    expect(parseTheme("light")).toBe("light");
    expect(parseTheme("dark")).toBe("dark");
    expect(parseTheme("x")).toBe("dark");
  });

  it("applyTheme 设 data-theme 并写 Cookie", () => {
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(THEME_COOKIE).toBe("cb-theme");
    expect(document.cookie).toContain("cb-theme=light");
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.cookie).toContain("cb-theme=dark");
  });

  it("schemeOf: the visitor's choice, else the system's until they choose (#1226)", () => {
    expect(schemeOf("light", false)).toBe("light");
    expect(schemeOf("dark", true)).toBe("dark");
    expect(schemeOf(undefined, true)).toBe("light");
    expect(schemeOf(undefined, false)).toBe("dark");
    // an invalid value is no choice
    expect(schemeOf("x", true)).toBe("light");
    prefers(true);
    expect(browserScheme(undefined)).toBe("light");
    expect(browserScheme("dark")).toBe("dark");
  });

  it("the no-flash script follows the system scheme without a choice and writes no cookie (#1226)", () => {
    const run = () => new Function(SYSTEM_SCHEME_SCRIPT)();
    // the server rendered dark (no cookie): a light system turns the page light before paint
    prefers(true);
    run();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.cookie).not.toContain(THEME_COOKIE);
    // a dark system leaves it
    document.documentElement.dataset.theme = "dark";
    prefers(false);
    run();
    expect(document.documentElement.dataset.theme).toBe("dark");
    // a choice wins over the system: the server already rendered it
    applyTheme("dark");
    prefers(true);
    run();
    expect(document.documentElement.dataset.theme).toBe("dark");
    // no matchMedia: nothing happens, nothing throws
    clearCookie();
    vi.stubGlobal("matchMedia", undefined);
    expect(run).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
