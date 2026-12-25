import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkTokens,
  compositeOver,
  contrastRatio,
  oklabL,
  parseTokens,
  renderThemeTokensTs,
  renderTokensCss,
  renderTokensTs,
} from "../src/tokens.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/tokens/${name}`, import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const JSON_PATH = "docs/design/tokens.json";
const CSS_PATH = "packages/design/src/styles/tokens.css";
const TS_PATH = "packages/design/src/tokens.ts";
const SDK_PATH = "packages/plugin-sdk/src/theme-tokens.generated.ts";

/** Loosely typed colors and lists of tokens.json, for the separation fixtures. */
type LooseColors = {
  color: Record<"bg" | "sidebar" | "hover" | "selected" | "sidebar-active", { light: string }>;
  contrast: unknown[];
  separation: unknown[];
};

/** Loosely typed tokens.json, for mutating fixtures. */
type Loose = {
  color: { bg: { dark: string } };
  size: { control: { dense: number } };
  shadow: { "shadow-1": { dark?: string } };
  contrast: unknown[];
};

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});
const copyOf = (name: string): string => {
  const d = mkdtempSync(join(tmpdir(), "capybara-tokens-"));
  tmp.push(d);
  cpSync(fixture(name), d, { recursive: true });
  return d;
};

describe("checkTokens", () => {
  it("valid fixture -> no findings", () => {
    expect(checkTokens(fixture("valid"))).toEqual([]);
  });

  it("a hand-edited tokens.css -> one tokens-stale on tokens.css", () => {
    const f = checkTokens(fixture("stale"));
    expect(f.map((x) => x.rule)).toEqual(["tokens-stale"]);
    expect(f[0]?.file).toMatch(/tokens\.css$/);
    expect(f[0]?.message).toContain("run pnpm gen:tokens");
  });

  it("a hand-edited tokens.ts -> one tokens-stale on tokens.ts", () => {
    const root = copyOf("valid");
    const ts = join(root, TS_PATH);
    writeFileSync(ts, readFileSync(ts, "utf8").replace('"bg",', '"bg",\n  "extra",'));
    const f = checkTokens(root);
    expect(f.map((x) => x.rule)).toEqual(["tokens-stale"]);
    expect(f[0]?.file).toMatch(/tokens\.ts$/);
  });

  it("a hand-edited SDK theme-tokens file -> one tokens-stale naming that file", () => {
    const root = copyOf("valid");
    const ts = join(root, SDK_PATH);
    writeFileSync(ts, readFileSync(ts, "utf8").replace('"bg":', '"bg-extra":'));
    const f = checkTokens(root);
    expect(f.map((x) => x.rule)).toEqual(["tokens-stale"]);
    expect(f[0]?.file).toMatch(/theme-tokens\.generated\.ts$/);
  });

  it("a missing generated file -> tokens-stale", () => {
    const root = copyOf("valid");
    rmSync(join(root, CSS_PATH));
    expect(checkTokens(root).map((x) => x.rule)).toEqual(["tokens-stale"]);
  });

  it("a color without its light value -> one tokens-invalid naming the path", () => {
    const f = checkTokens(fixture("invalid"));
    expect(f.map((x) => x.rule)).toEqual(["tokens-invalid"]);
    expect(f[0]?.message).toContain("color.panel.light");
    expect(f[0]?.file).toMatch(/tokens\.json$/);
  });

  it("a touch override of a token the base scale lacks -> one tokens-invalid naming the path", () => {
    const f = checkTokens(fixture("touch-unknown-override"));
    expect(f.map((x) => x.rule)).toEqual(["tokens-invalid"]);
    expect(f[0]?.message).toContain("touch.size.control.huge");
    expect(f[0]?.message).toContain("overrides no token");
  });

  it("a touch type size below 13 -> one tokens-touch-type naming the step", () => {
    const f = checkTokens(fixture("touch-small-type"));
    expect(f.map((x) => x.rule)).toEqual(["tokens-touch-type"]);
    expect(f[0]?.message).toContain("touch.size.type.body");
    expect(f[0]?.message).toContain("13");
  });

  it("a pair below its floor -> one tokens-contrast naming pair, theme, ratio and floor", () => {
    const f = checkTokens(fixture("low-contrast"));
    expect(f.map((x) => x.rule)).toEqual(["tokens-contrast"]);
    expect(f[0]?.message).toContain("muted on bg (light)");
    expect(f[0]?.message).toContain("4.5");
  });

  it("an rgba ground is composited over bg: a pair failing after compositing -> tokens-contrast", () => {
    const root = copyOf("valid");
    const j = JSON.parse(readFileSync(join(root, JSON_PATH), "utf8"));
    // ink over a near-opaque ink-colored tint is unreadable in both themes once composited.
    j.color["tint-test"] = {
      dark: "rgba(230,230,227,.9)",
      light: "rgba(26,26,24,.9)",
      purpose: "Test tint",
    };
    j.contrast.push(["ink", "tint-test", 4.5]);
    writeFileSync(join(root, JSON_PATH), JSON.stringify(j, null, 2));
    const { tokens } = parseTokens(JSON.stringify(j), "tokens.json");
    if (!tokens) throw new Error("mutated fixture must parse");
    writeFileSync(join(root, CSS_PATH), renderTokensCss(tokens));
    writeFileSync(join(root, TS_PATH), renderTokensTs(tokens));
    writeFileSync(join(root, SDK_PATH), renderThemeTokensTs(tokens));
    const f = checkTokens(root);
    expect(f.map((x) => x.rule)).toEqual(["tokens-contrast", "tokens-contrast"]);
    expect(f[0]?.message).toContain("ink on tint-test (dark)");
    expect(f[0]?.message).toContain("over bg");
  });

  it("a passing rgba pair (composited over bg) -> no finding", () => {
    const root = copyOf("valid");
    const j = JSON.parse(readFileSync(join(root, JSON_PATH), "utf8"));
    j.color["tint-test"] = {
      dark: "rgba(63,212,131,.08)",
      light: "rgba(22,128,63,.10)",
      purpose: "Test tint",
    };
    j.contrast.push(["ink", "tint-test", 4.5]);
    const { tokens } = parseTokens(JSON.stringify(j), "tokens.json");
    if (!tokens) throw new Error("mutated fixture must parse");
    writeFileSync(join(root, JSON_PATH), JSON.stringify(j, null, 2));
    writeFileSync(join(root, CSS_PATH), renderTokensCss(tokens));
    writeFileSync(join(root, TS_PATH), renderTokensTs(tokens));
    writeFileSync(join(root, SDK_PATH), renderThemeTokensTs(tokens));
    expect(checkTokens(root)).toEqual([]);
  });

  /** Rewrites a fixture copy's tokens.json through `fn` and regenerates its two outputs. */
  const rewrite = (root: string, fn: (j: LooseColors) => void) => {
    const j = JSON.parse(readFileSync(join(root, JSON_PATH), "utf8"));
    fn(j);
    const { tokens, findings } = parseTokens(JSON.stringify(j), "tokens.json");
    if (!tokens) throw new Error(`mutated fixture must parse: ${JSON.stringify(findings)}`);
    writeFileSync(join(root, JSON_PATH), JSON.stringify(j, null, 2));
    writeFileSync(join(root, CSS_PATH), renderTokensCss(tokens));
    writeFileSync(join(root, TS_PATH), renderTokensTs(tokens));
    writeFileSync(join(root, SDK_PATH), renderThemeTokensTs(tokens));
  };
  /** The approved light grounds (translucent ink overlays) on the lighter light palette. */
  const newLight = (j: LooseColors) => {
    j.color.bg.light = "#FAF9F6";
    j.color.sidebar.light = "#F3F2EE";
    j.color.hover.light = "rgba(26,26,24,0.04)";
    j.color.selected.light = "rgba(26,26,24,0.07)";
    j.color["sidebar-active"].light = "rgba(26,26,24,0.09)";
  };

  it("the old light palette -> tokens-separation and tokens-separation-order (light only)", () => {
    const f = checkTokens(fixture("low-separation"));
    expect(f.map((x) => x.rule)).toEqual([
      "tokens-separation",
      "tokens-separation",
      "tokens-separation",
      "tokens-separation-order",
    ]);
    expect(f[0]?.message).toContain("hover on bg (light)");
    expect(f[0]?.message).toContain("0.90");
    expect(f[1]?.message).toContain("hover on sidebar (light)");
    expect(f[2]?.message).toContain("selected on sidebar (light)");
    expect(f[3]?.message).toContain("selected on sidebar (light)");
    expect(f.every((x) => !x.message.includes("(dark)"))).toBe(true);
  });

  it("the approved light palette -> no separation finding", () => {
    const root = copyOf("low-separation");
    rewrite(root, newLight);
    expect(checkTokens(root)).toEqual([]);
  });

  it("selected no further from a surface than hover -> tokens-separation-order only", () => {
    const root = copyOf("low-separation");
    rewrite(root, (j) => {
      newLight(j);
      j.color.selected.light = "rgba(26,26,24,0.04)";
    });
    const f = checkTokens(root);
    expect([...new Set(f.map((x) => x.rule))]).toEqual(["tokens-separation-order"]);
    expect(f.map((x) => x.message.split(" differs")[0])).toEqual([
      "selected on bg (light)",
      "selected on panel (light)",
      "selected on sidebar (light)",
    ]);
  });

  it("a contrast pair with a surface composites over that surface, not bg", () => {
    const root = copyOf("low-separation");
    rewrite(root, (j) => {
      newLight(j);
      // A darker sidebar: muted on selected still passes over bg but fails over the sidebar.
      j.color.sidebar.light = "#C8C7C2";
      j.separation = [];
      j.contrast.push(["muted", "selected", 4.5], ["muted", "selected", 4.5, "sidebar"]);
    });
    const f = checkTokens(root);
    expect(f.map((x) => x.rule)).toEqual(["tokens-contrast"]);
    expect(f[0]?.message).toContain("muted on selected over sidebar (light)");
    expect(f[0]?.message).toContain("composited over sidebar");
  });

  it("the repository's tokens are well-formed, generated and pass contrast", () => {
    expect(checkTokens(repoRoot)).toEqual([]);
  });
});

describe("parseTokens", () => {
  const valid = readFileSync(join(fixture("valid"), JSON_PATH), "utf8");
  const mutate = (fn: (j: Loose) => void): string => {
    const j = JSON.parse(valid);
    fn(j);
    return JSON.stringify(j);
  };

  it("accepts the valid fixture", () => {
    const r = parseTokens(valid, "tokens.json");
    expect(r.findings).toEqual([]);
    expect(r.tokens?.version).toBe(1);
  });

  it.each([
    [
      "a lowercase hex color",
      (j: Loose) => {
        j.color.bg.dark = "#0a0a0a";
      },
      "color.bg.dark",
    ],
    [
      "a size that is not a positive integer",
      (j: Loose) => {
        j.size.control.dense = 0;
      },
      "size.control.dense",
    ],
    [
      "a contrast pair naming an unknown token",
      (j: Loose) => {
        j.contrast.push(["nope", "bg", 4.5]);
      },
      "nope",
    ],
    [
      "a separation entry naming an unknown token",
      (j: Loose) => {
        (j as unknown as LooseColors).separation = [["hover-nope", "bg", 2.5]];
      },
      "hover-nope",
    ],
    [
      "a contrast surface naming an unknown token",
      (j: Loose) => {
        j.contrast.push(["ink", "bg", 4.5, "surface-nope"]);
      },
      "surface-nope",
    ],
    [
      "a missing shadow theme",
      (j: Loose) => {
        delete j.shadow["shadow-1"].dark;
      },
      "shadow.shadow-1.dark",
    ],
    [
      "an easing that is not a keyword or cubic-bezier",
      (j: Loose) => {
        (j as unknown as { ease: unknown }).ease = { push: "spring(1)" };
      },
      "ease.push",
    ],
    [
      "a platform override of a token the top level lacks",
      (j: Loose) => {
        (j as unknown as { platform: unknown }).platform = {
          android: { motion: { nope: "300ms" } },
        };
      },
      "platform.android.motion.nope",
    ],
    [
      "an unknown platform",
      (j: Loose) => {
        (j as unknown as { platform: unknown }).platform = { web: { motion: {} } };
      },
      "platform.web",
    ],
    [
      "invalid JSON",
      () => {
        throw new Error("replaced below");
      },
      "JSON",
    ],
  ])("rejects %s", (_name, fn, needle) => {
    let text: string;
    try {
      text = mutate(fn);
    } catch {
      text = "{ not json";
    }
    const r = parseTokens(text, "tokens.json");
    expect(r.findings.map((x) => x.rule)).toContain("tokens-invalid");
    expect(r.findings.map((x) => x.message).join("\n")).toContain(needle);
  });
});

describe("rendering", () => {
  it("renderTokensCss reproduces the valid fixture's tokens.css byte for byte", () => {
    const root = fixture("valid");
    const { tokens } = parseTokens(readFileSync(join(root, JSON_PATH), "utf8"), "tokens.json");
    expect(tokens).toBeDefined();
    if (!tokens) return;
    expect(renderTokensCss(tokens)).toBe(readFileSync(join(root, CSS_PATH), "utf8"));
    expect(renderTokensTs(tokens)).toBe(readFileSync(join(root, TS_PATH), "utf8"));
    expect(renderThemeTokensTs(tokens)).toBe(readFileSync(join(root, SDK_PATH), "utf8"));
  });

  it("renderTokensCss writes the touch fonts and the mobile sizes in two media blocks after the scheme blocks", () => {
    const root = fixture("valid");
    const { tokens } = parseTokens(readFileSync(join(root, JSON_PATH), "utf8"), "tokens.json");
    if (!tokens) throw new Error("valid fixture must parse");
    const out = renderTokensCss(tokens);
    const media = [...out.matchAll(/@media ([^{]*)\{\n([\s\S]*?)\n\}\n/g)];
    expect(media.map((m) => m[1]?.trim())).toEqual([
      "(pointer: coarse), (any-pointer: coarse) and (not (any-pointer: fine))",
      "(max-width: 599px), (pointer: coarse), (any-pointer: coarse) and (not (any-pointer: fine))",
    ]);
    expect(media[0]?.[2]).toBe(
      ["  :root {", "    --cb-font: system-ui, sans-serif;", "  }"].join("\n"),
    );
    expect(media[1]?.[2]).toBe(
      [
        "  :root {",
        "    --cb-type-body-size: 17px;",
        "    --cb-type-body-line: 24px;",
        "    --cb-control-dense: 44px;",
        "    --cb-radius-sm: 12px;",
        "  }",
      ].join("\n"),
    );
    expect(out.indexOf("@media")).toBeGreaterThan(out.indexOf(':root[data-theme="light"]'));
    expect(out).toContain("  --cb-touch-hit: 44px;");
    expect(renderTokensTs(tokens)).toContain("touch: { hit: 44 },");
  });

  it("renderTokensCss writes easing in :root and a block per platform override", () => {
    const root = fixture("valid");
    const j = JSON.parse(readFileSync(join(root, JSON_PATH), "utf8"));
    j.motion.push = "350ms";
    j.ease = { push: "cubic-bezier(0.2, 0.9, 0.3, 1)" };
    j.platform = {
      android: { motion: { push: "300ms" }, ease: { push: "cubic-bezier(0.2, 0, 0, 1)" } },
    };
    const { tokens, findings } = parseTokens(JSON.stringify(j), "tokens.json");
    expect(findings).toEqual([]);
    if (!tokens) return;
    const out = renderTokensCss(tokens);
    expect(out).toContain(
      "  --cb-motion-push: 350ms;\n  --cb-ease-push: cubic-bezier(0.2, 0.9, 0.3, 1);\n",
    );
    expect(
      out.endsWith(
        ':root[data-shell-platform="android"] {\n  --cb-motion-push: 300ms;\n  --cb-ease-push: cubic-bezier(0.2, 0, 0, 1);\n}\n',
      ),
    ).toBe(true);
  });

  it("the SDK file excludes avatar, preview-ground and color-mix tokens from the overridable list", () => {
    const text = readFileSync(join(repoRoot, JSON_PATH), "utf8");
    const { tokens } = parseTokens(text, "tokens.json");
    if (!tokens) throw new Error("repository tokens.json must parse");
    const ts = renderThemeTokensTs(tokens);
    const overridable = ts.slice(ts.indexOf("THEME_OVERRIDABLE"), ts.indexOf("THEME_CONTRAST"));
    expect(overridable).not.toContain("avatar-capybara-ground");
    expect(overridable).not.toContain("accent-tint");
    // the icon preview's grounds are the same in both themes: a theme never overrides them
    expect(overridable).not.toContain('"preview-light"');
    expect(overridable).not.toContain('"preview-dark"');
    expect(overridable).toContain('"bg"');
  });

  it("the SDK file carries the built-in font stacks (THEME_FONTS)", () => {
    const text = readFileSync(join(repoRoot, JSON_PATH), "utf8");
    const { tokens } = parseTokens(text, "tokens.json");
    if (!tokens) throw new Error("repository tokens.json must parse");
    const ts = renderThemeTokensTs(tokens);
    expect(ts).toContain(`  mono: ${JSON.stringify(tokens.font.mono)},`);
    expect(ts).toContain(`  prose: ${JSON.stringify(tokens.font.prose)},`);
  });

  it("tokens.ts carries no color values but the page background (PAGE_BACKGROUND)", () => {
    const text = readFileSync(join(repoRoot, JSON_PATH), "utf8");
    const { tokens } = parseTokens(text, "tokens.json");
    if (!tokens) throw new Error("repository tokens.json must parse");
    const ts = renderTokensTs(tokens);
    const bg = tokens.color.bg;
    expect(ts).toContain(
      `export const PAGE_BACKGROUND = { dark: "${bg?.dark}", light: "${bg?.light}" } as const;`,
    );
    const rest = ts.replace(/^export const PAGE_BACKGROUND = .*$/m, "");
    expect(rest).not.toMatch(/#[0-9A-Fa-f]{3,8}\b|rgba?\(|color-mix/);
  });
});

describe("contrastRatio", () => {
  it("white on black is 21", () => {
    expect(contrastRatio("#FFFFFF", "#000000")).toBeCloseTo(21, 2);
  });

  it("white on the light accent meets the spec §2.1 claim (4.72)", () => {
    expect(contrastRatio("#FFFFFF", "#CC4609")).toBeGreaterThanOrEqual(4.72);
  });

  it("compositeOver blends an rgba color over an opaque ground (and passes hex through)", () => {
    expect(compositeOver("rgba(255,255,255,.5)", "#000000")).toBe("#808080");
    expect(compositeOver("rgba(255,0,0,1)", "#00FF00")).toBe("#FF0000");
    expect(compositeOver("rgba(0,0,0,0)", "#F7F6F2")).toBe("#F7F6F2");
    expect(compositeOver("#123456", "#000000")).toBe("#123456");
    expect(compositeOver("color-mix(in srgb, red 10%, transparent)", "#000000")).toBeUndefined();
  });

  it("oklabL: white is 100, black is 0", () => {
    expect(oklabL("#FFFFFF")).toBeCloseTo(100, 3);
    expect(oklabL("#000000")).toBeCloseTo(0, 3);
  });

  it("is symmetric", () => {
    expect(contrastRatio("#5E5E5A", "#F7F6F2")).toBeCloseTo(contrastRatio("#F7F6F2", "#5E5E5A"));
  });
});

describe("built-in surface contrast", () => {
  const { color } = JSON.parse(readFileSync(join(repoRoot, JSON_PATH), "utf8"));
  for (const theme of ["dark", "light"] as const) {
    it(`keeps text readable on selected ${theme} surfaces`, () => {
      for (const surface of ["panel", "raised"]) {
        const selected = compositeOver(color.selected[theme], color[surface][theme]);
        if (!selected) throw new Error(`Cannot composite selection over ${surface}`);
        for (const role of ["ink", "muted", "fail"]) {
          expect(contrastRatio(color[role][theme], selected), role).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrastRatio(color.disabled[theme], selected)).toBeGreaterThanOrEqual(3);
      }
    });
  }
});
