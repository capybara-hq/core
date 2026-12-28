// test-plugins-check: ignore-file (the plugin paths here point into the fixtures, not at plugins/)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { checkTestingImports, checkTestPlugins } from "../src/test-plugins.js";

/** The fixtures below predate the official-plugin rule: their plugins count as core-allowed. */
const LEGACY = { allowedInCore: ["alpha", "beta", "gamma"] };

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/test-plugins/${name}`, import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/** 1-based line of the `// MARK <name>` comment. */
function marked(file: string, name: string): number {
  const i = readFileSync(file, "utf8")
    .split("\n")
    .findIndex((l) => l.includes(`// MARK ${name}`));
  if (i < 0) throw new Error(`no MARK ${name} in ${file}`);
  return i + 1;
}

describe("checkTestPlugins", () => {
  it("passes when every referenced plugin is mapped or declared, ignoring look-alikes", () => {
    expect(checkTestPlugins(fixture("clean"), LEGACY)).toEqual([]);
  });

  it("reports undeclared, dynamic and stale / unknown / redundant mapping entries", () => {
    const root = fixture("violations");
    const test = join(root, "packages/core/test/uses.test.ts");
    const mapping = join(root, "tools/ci/test-plugins.json");
    const f = checkTestPlugins(root, LEGACY);

    const inTest = f.filter((x) => x.file === test).sort((a, b) => a.line - b.line);
    expect(inTest.map((x) => [x.rule, x.line])).toEqual([
      ["test-plugin-undeclared", marked(test, "import-beta")],
      ["test-plugin-undeclared", marked(test, "root-beta")],
      ["test-plugin-dynamic", marked(test, "dynamic")],
    ]);
    expect(inTest[0]?.message).toContain('add "beta" to "packages/core/test"');

    const inMapping = f.filter((x) => x.file === mapping);
    expect(inMapping.every((x) => x.rule === "test-plugin-mapping")).toBe(true);
    const messages = inMapping.map((x) => x.message);
    expect(messages).toEqual([
      expect.stringContaining("no file under packages/core/test references plugins/alpha"),
      expect.stringContaining('"delta" is not a directory under plugins/'),
      expect.stringContaining("already depends on plugins/gamma"),
      expect.stringContaining('"packages/nope/test" must be an existing'),
    ]);
    expect(f).toHaveLength(inTest.length + inMapping.length);
  });

  it("test-plugins-official: core tests load only model-fake", () => {
    const root = fixture("official");
    const uses = join(root, "packages/core/test/uses.test.ts");
    const boot = join(root, "packages/core/test/boot.test.ts");
    const findings = checkTestPlugins(root).filter((x) => x.rule === "test-plugins-official");
    expect(findings.map((x) => [x.file, x.line])).toEqual([
      [boot, 1],
      [uses, marked(uses, "slack")],
    ]);
    expect(findings[0]?.message).toContain("plugins/slack");
    expect(findings[0]?.message).toContain("model-fake");
  });
});

describe("checkTestingImports", () => {
  it("reports a package's src, bin or scripts importing @capybara-hq/testing, not a comment or a test file", () => {
    const root = fixture("violations");
    const src = join(root, "packages/core/src/index.ts");
    const bin = join(root, "packages/core/bin/cli.mjs");
    expect(checkTestingImports(root).map((x) => [x.file, x.rule, x.line])).toEqual([
      [src, "testing-import-in-source", marked(src, "static-import")],
      [src, "testing-import-in-source", marked(src, "dynamic-import")],
      [bin, "testing-import-in-source", marked(bin, "template-import")],
    ]);
  });

  it("passes a source that only mentions it", () => {
    expect(checkTestingImports(fixture("clean"))).toEqual([]);
  });
});

describe("the real repo", () => {
  // Full workspace scans slow down under parallel I/O. Keep them in bounded suite setup
  // so the test timeout covers only the assertions, as in test-portfolio.test.ts.
  let plugins: ReturnType<typeof checkTestPlugins>;
  let imports: ReturnType<typeof checkTestingImports>;
  beforeAll(() => {
    plugins = checkTestPlugins(repoRoot);
    imports = checkTestingImports(repoRoot);
  });

  it("passes checkTestPlugins", () => {
    expect(plugins).toEqual([]);
  });

  it("passes checkTestingImports", () => {
    expect(imports).toEqual([]);
  });
});
