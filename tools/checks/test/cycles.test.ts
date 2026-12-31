import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CYCLES_BASELINE, checkCycles, writeCyclesBaseline } from "../src/cycles.js";

const tempDirs: string[] = [];

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "capybara-cycles-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("checkCycles", () => {
  it("reports runtime circular imports across production files", () => {
    const dir = makeFixture({
      "packages/demo/src/a.ts": 'import { b } from "./b.js"; export const a = () => b();',
      "packages/demo/src/b.ts": 'import { a } from "./a.js"; export const b = () => a();',
    });
    const findings = checkCycles(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("circular-import");
    expect(findings[0]?.message).toContain("packages/demo/src/a.ts <-> packages/demo/src/b.ts");
  });

  it("ignores statement-level import type and export type declarations", () => {
    const dir = makeFixture({
      "packages/demo/src/a.ts": [
        'import type { B } from "./b.js";',
        "export type A = { b?: B };",
        "export const a = 1;",
      ].join("\n"),
      "packages/demo/src/b.ts": [
        'import { a } from "./a.js";',
        'export type { A } from "./a.js";',
        "export type B = number;",
        "export const b = a + 1;",
      ].join("\n"),
    });
    expect(checkCycles(dir)).toEqual([]);
  });

  it("treats import { type X } as a runtime edge under verbatimModuleSyntax", () => {
    const dir = makeFixture({
      "packages/demo/src/a.ts":
        'import { type B } from "./b.js"; export const a = 1; export type A = B;',
      "packages/demo/src/b.ts":
        'import { a } from "./a.js"; export type B = number; export const b = a + 1;',
    });
    const findings = checkCycles(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("circular-import");
    expect(findings[0]?.message).toContain("packages/demo/src/a.ts <-> packages/demo/src/b.ts");
  });

  it("resolves @/ alias imports in apps/web", () => {
    const dir = makeFixture({
      "apps/web/src/lib/a.ts": 'import { b } from "@/lib/b"; export const a = () => b();',
      "apps/web/src/lib/b.ts": 'import { a } from "@/lib/a"; export const b = () => a();',
    });
    const findings = checkCycles(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("circular-import");
    expect(findings[0]?.message).toContain("apps/web/src/lib/a.ts <-> apps/web/src/lib/b.ts");
  });

  it("scans production subdirectories named like skipped package dirs such as src/reference/", () => {
    const dir = makeFixture({
      "packages/demo/src/reference/a.ts": 'import { b } from "./b.js"; export const a = () => b();',
      "packages/demo/src/reference/b.ts": 'import { a } from "./a.js"; export const b = () => a();',
    });
    const findings = checkCycles(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("circular-import");
    expect(findings[0]?.message).toContain(
      "packages/demo/src/reference/a.ts <-> packages/demo/src/reference/b.ts",
    );
  });

  it("grandfathers baselined cycles and flags stale entries when a cycle is broken", () => {
    const dir = makeFixture({
      "packages/demo/src/a.ts": 'import { b } from "./b.js"; export const a = () => b();',
      "packages/demo/src/b.ts": 'import { a } from "./a.js"; export const b = () => a();',
      [CYCLES_BASELINE]: JSON.stringify({ cycles: [] }),
    });
    expect(writeCyclesBaseline(dir)).toBe(1);
    expect(checkCycles(dir)).toEqual([]);

    // Break the cycle: the baseline entry must now be flagged as stale.
    writeFileSync(join(dir, "packages/demo/src/b.ts"), "export const b = () => 1;\n", "utf8");
    const findings = checkCycles(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("circular-import-baseline-stale");
  });

  it("detects side-effect imports, re-exports, and malformed baseline JSON", () => {
    const dir = makeFixture({
      "packages/demo/src/a.ts": 'import "./b.js"; export const a = 1;',
      "packages/demo/src/b.ts": 'export * from "./a.js";',
    });
    const findings = checkCycles(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("circular-import");

    const badBaseline = makeFixture({
      [CYCLES_BASELINE]: "null",
    });
    const bad = checkCycles(badBaseline);
    expect(bad).toHaveLength(1);
    expect(bad[0]?.rule).toBe("circular-import-baseline");
  });
});
