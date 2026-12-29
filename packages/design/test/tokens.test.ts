import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SIZES, TOKEN_NAMES } from "../src/index";

// tokens.css and tokens.ts are generated from docs/design/tokens.json (pnpm gen:tokens); check:tokens
// compares them byte for byte. These tests read the CSS the way a browser would.
const css = readFileSync(resolve(import.meta.dirname, "../src/styles/tokens.css"), "utf8");
type Themed = Record<string, { dark: string; light: string }>;
const json = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../docs/design/tokens.json"), "utf8"),
) as { color: Themed; shadow: Themed; size: unknown };

function themeTokens(theme: "dark" | "light"): Map<string, string> {
  const m = css.match(new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`));
  if (!m?.[1]) throw new Error(`tokens.css has no ${theme} theme block`);
  const out = new Map<string, string>();
  for (const [, name, value] of m[1].matchAll(/--cb-([a-z0-9-]+):\s*([^;]+);/g)) {
    out.set(name as string, (value as string).trim());
  }
  return out;
}

describe("tokens.css", () => {
  for (const theme of ["dark", "light"] as const) {
    it(`the ${theme} block holds every color and shadow with its tokens.json value`, () => {
      const block = themeTokens(theme);
      const expected = Object.fromEntries(
        Object.entries({ ...json.color, ...json.shadow }).map(([k, v]) => [k, v[theme]]),
      );
      expect(Object.fromEntries(block)).toEqual(expected);
    });
  }

  it("keeps the dark shell below the paper and selection translucent on raised surfaces", () => {
    const dark = themeTokens("dark");
    expect(Object.fromEntries(dark)).toMatchObject({
      sidebar: "#10100F",
      bg: "#161615",
      panel: "#1E1E1C",
      field: "#252523",
      raised: "#252523",
      "segment-active": "#474744",
      selected: "rgba(255,255,255,0.0784)",
    });
  });

  it("uses warm white for the light sidebar and a subtle current item", () => {
    expect(Object.fromEntries(themeTokens("light"))).toMatchObject({
      sidebar: "#F1F1EE",
      "sidebar-active": "rgba(26,26,24,0.068)",
      bg: "#FDFDFC",
      panel: "#F9F8F5",
      field: "#FFFFFF",
      raised: "#FFFFFF",
      accent: "#CC4609",
    });
  });

  it("TOKEN_NAMES equals the tokens.json color and shadow keys, in file order", () => {
    expect([...TOKEN_NAMES]).toEqual([...Object.keys(json.color), ...Object.keys(json.shadow)]);
  });

  it("SIZES equals the tokens.json size scales", () => {
    expect(SIZES).toEqual(json.size);
  });

  it("theme-independent variables", () => {
    for (const v of [
      "--cb-font:",
      "--cb-font-prose:",
      "--cb-z-dialog: 50",
      "--cb-motion: 120ms",
      "--cb-control-default: 28px",
      "--cb-layout-sidebar: 256px",
      "--cb-layout-content: 1120px",
    ]) {
      expect(css).toContain(v);
    }
  });

  it("the push motion tokens: the iOS navigation default, Material emphasized on Android", () => {
    const t = json as unknown as {
      motion: Record<string, string>;
      ease: Record<string, string>;
      platform: { android: { motion: Record<string, string>; ease: Record<string, string> } };
    };
    expect(t.motion.push).toBe("350ms");
    expect(t.ease.push).toBe("cubic-bezier(0.2, 0.9, 0.3, 1)");
    expect(t.platform.android.motion.push).toBe("300ms");
    expect(t.platform.android.ease.push).toBe("cubic-bezier(0.2, 0, 0, 1)");
    expect(css).toContain("--cb-motion-push: 350ms;");
    expect(css).toContain("--cb-ease-push: cubic-bezier(0.2, 0.9, 0.3, 1);");
    const android = css.match(/:root\[data-shell-platform="android"\]\s*\{([^}]*)\}/)?.[1];
    expect(android).toContain("--cb-motion-push: 300ms;");
    expect(android).toContain("--cb-ease-push: cubic-bezier(0.2, 0, 0, 1);");
  });
});

describe("the touch tokens", () => {
  it("are theme-independent variables beside the others", () => {
    for (const v of [
      "--cb-font-code:",
      "--cb-radius-pill: 999px",
      "--cb-layout-drawer: 320px",
      "--cb-touch-hit: 44px",
    ]) {
      expect(css).toContain(v);
    }
  });

  it("the float colors and shadow are themed, so TOKEN_NAMES lists them", () => {
    for (const name of ["float-ground", "float-line", "shadow-float-touch"]) {
      expect(TOKEN_NAMES).toContain(name);
    }
  });
});
