import { describe, expect, it } from "vitest";
import { orgAccentStylesheet } from "../../src/client/client-files.js";

const accent = '[data-part="org-style-accent"]';
const color = "background-color: #06a";
const rule = (declarations: string, selector = accent) => `${selector} { ${declarations} }`;
const layer = (contents: string) => `@layer extensions { ${contents} }`;
const assets = new Set(["decor/accent.png"]);

describe("orgAccentStylesheet", () => {
  it.each([
    ["another attribute selector", layer(rule(color, '[role="dialog"]'))],
    ["a universal selector", layer(rule(color, "*"))],
    ["a body descendant", layer(rule(color, `body ${accent}`))],
    [":has()", layer(rule(color, `${accent}:has([role="dialog"])`))],
    ["a selector list", layer(rule(color, `${accent}, [role="dialog"]`))],
    ["a child combinator", layer(rule(color, `${accent} > span`))],
    ["a sibling combinator", layer(rule(color, `${accent} ~ span`))],
    [
      "a rule between two layers",
      `${layer(rule(color))} [role="dialog"] { display: none } @layer other {}`,
    ],
    ["multiple rules", layer(`${rule(color)} ${rule(color)}`)],
    [
      "@property",
      `@property --accent { syntax: "<color>"; inherits: true; } ${layer(rule(color))}`,
    ],
    ["@media", layer(`@media all { ${rule(color)} }`)],
    ["@supports", layer(`@supports (color: red) { ${rule(color)} }`)],
    ["@font-face", layer(`@font-face { font-family: accent; } ${rule(color)}`)],
    ["an external URL", layer(rule("background-image: url(https://example.com/accent.png)"))],
    ["a protocol-relative URL", layer(rule("background-image: url(//example.com/accent.png)"))],
    ["a data URL", layer(rule("background-image: url(data:image/png;base64,AA)"))],
    [
      "an asset path that leaves the directory",
      layer(rule("background-image: url(../assets/../../accent.png)")),
    ],
    ["an unlisted asset", layer(rule("background-image: url(../assets/other.png)"))],
    ["generated text", layer(rule('content: "Re-authentication complete"'))],
    ["fixed positioning", layer(rule("position: fixed"))],
    ["inset", layer(rule("inset: 0"))],
    ["width", layer(rule("width: 100vw"))],
    ["height", layer(rule("height: 100vh"))],
    ["opacity", layer(rule("opacity: 0"))],
    ["visibility", layer(rule("visibility: hidden"))],
    ["display", layer(rule("display: none"))],
    ["clip-path", layer(rule("clip-path: inset(100%)"))],
    ["mask", layer(rule("mask: none"))],
    ["transform", layer(rule("transform: scale(0)"))],
    ["filter", layer(rule("filter: opacity(0)"))],
    ["z-index", layer(rule("z-index: 9999"))],
    ["!important", layer(rule(`${color} !important`))],
    ["a comment", layer(rule("background-color: /* comment */ #06a"))],
    ["a simple escape", layer(rule(String.raw`background\-color: #06a`))],
    ["a Unicode escape in a property", layer(rule(String.raw`\62 ackground-color: #06a`))],
  ])("rejects %s", (_name, css) => {
    expect(orgAccentStylesheet(css, assets)).toBe(false);
  });

  it("allows a color and a listed local image on the accent", () => {
    expect(
      orgAccentStylesheet(
        layer(rule(`${color}; background-image: url(../assets/decor/accent.png)`)),
        assets,
      ),
    ).toBe(true);
  });
});
