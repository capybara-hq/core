import { expect, it } from "vitest";
import { clientCssProblem, SETUP_GUIDE_LIMITS, validateSetupGuide } from "../src/index.js";

/**
 * The checks of a plugin package read text nobody approved yet, on the event loop. Each input here
 * is as large as the file may be and took seconds to minutes when a check backtracked. The bound is
 * far above what one pass takes (milliseconds) and far below what backtracking takes.
 */
const BOUND_MS = 2000;
const CSS_BYTES = 256 * 1024;

const fill = (unit: string, bytes: number) => unit.repeat(Math.floor(bytes / unit.length));
const timed = <T>(run: () => T): T => {
  const start = performance.now();
  const result = run();
  expect(performance.now() - start).toBeLessThan(BOUND_MS);
  return result;
};

const spaces = fill(" ", CSS_BYTES - 100);
it.each([
  ["spaces in an open url(", `a{b:url(${spaces}`],
  ["spaces inside a url", `a{b:url(x${spaces}x)}}`],
  ["spaces inside a quoted url", `a{b:url("x${spaces}x")}}`],
  ["url( repeated", fill("url(", CSS_BYTES - 100)],
  ['url(" repeated', fill('url("', CSS_BYTES - 100)],
  ["comments never closed", fill("/* ", CSS_BYTES - 100)],
])("refuses a stylesheet in one pass: %s", (_name, css) => {
  expect(timed(() => clientCssProblem(`@layer extensions { ${css}`, new Set()))).toBeDefined();
});

const guide = (body: string) =>
  validateSetupGuide({ place: "channel-connection", id: "g", en: `# T\n\n${body}\n` })
    .filter((i) => i.level === "error")
    .map((i) => i.message)
    .join("\n");
const GUIDE_BYTES = SETUP_GUIDE_LIMITS.docBytes - 100;

it("refuses a check line of blanks that cannot match", () => {
  const line = `::check [${fill(" ", GUIDE_BYTES)}\u2028x`;
  expect(timed(() => guide(line))).toMatch(/a check line is/);
});

it("reads a line of fence characters that opens no fence", () => {
  timed(() => guide(`${fill("`", GUIDE_BYTES)}\u2028x`));
});

it.each(["*a_", "a**b", "*a_ "])("refuses a stretch of emphasis markers: %s", (unit) => {
  expect(timed(() => guide(fill(unit, GUIDE_BYTES)))).toMatch(/g\S*:3: more than 1000 emphasis/);
});

it("counts emphasis markers per stretch, so a long guide with blank lines passes", () => {
  const stretch = fill("*a* ", 2000);
  expect(guide(Array.from({ length: 20 }, () => stretch).join("\n\n"))).toBe("");
});
