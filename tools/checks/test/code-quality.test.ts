import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODE_QUALITY_BASELINE,
  type CodeQualityBaseline,
  checkCodeQuality,
  LINE_RATCHET_STEP,
  MAX_FILE_LINES,
} from "../src/code-quality.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRepo(files: Record<string, string>, baseline?: CodeQualityBaseline): string {
  const dir = mkdtempSync(join(tmpdir(), "code-quality-"));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const dest = join(dir, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, body);
  }
  if (baseline) {
    const dest = join(dir, CODE_QUALITY_BASELINE);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, JSON.stringify(baseline, null, 2));
  }
  return dir;
}

function complexFunctionSource(): string {
  const branches = Array.from({ length: 28 }, (_, i) => `  if (a === ${i}) { return ${i}; }`).join(
    "\n",
  );
  return `export function dense(a: number): number {\n${branches}\n  return -1;\n}\n`;
}

describe("check:code-quality", () => {
  it("fails a new file over MAX_FILE_LINES", () => {
    const dir = makeRepo({
      "packages/a/src/big.ts": `${"export const x = 1;\n".repeat(MAX_FILE_LINES + 1)}`,
    });
    expect(checkCodeQuality(dir).map((f) => f.rule)).toEqual(["code-quality-file-lines"]);
  });

  it("fails a function whose cognitive complexity exceeds the ceiling", () => {
    const dir = makeRepo({ "packages/a/src/complex.ts": complexFunctionSource() });
    expect(checkCodeQuality(dir).map((f) => f.rule)).toEqual(["code-quality-complexity"]);
  });

  it("fails a direct nested ternary but allows ternaries inside JSX props and arrow callbacks", () => {
    const bad = makeRepo({
      "packages/a/src/ternary.ts":
        "export const f = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\n",
    });
    expect(checkCodeQuality(bad).map((f) => f.rule)).toEqual(["code-quality-nested-ternary"]);

    const ok = makeRepo({
      "packages/a/src/jsx-and-callback.tsx": [
        "export const view = (a: boolean, b: boolean, xs: number[]) =>",
        '  a ? <div data-tone={b ? "on" : "off"} /> : xs.map((x) => (x > 0 ? x : 0));',
      ].join("\n"),
    });
    expect(checkCodeQuality(ok)).toEqual([]);
  });

  it("propagates parse errors instead of failing open", () => {
    const dir = makeRepo({
      "packages/a/src/broken.ts": "export function broken( { return 1;\n",
    });
    expect(checkCodeQuality(dir).map((f) => f.rule)).toEqual(["parse-error"]);
  });

  it("does not double-count curried arrow functions", () => {
    const inner = Array.from({ length: 14 }, (_, i) => `  if (b === ${i}) return ${i};`).join("\n");
    const dir = makeRepo({
      "packages/a/src/curried.ts": `export const f = (a: number) => (b: number) => {\n${inner}\n  return a;\n};\n`,
    });
    expect(checkCodeQuality(dir)).toEqual([]);
  });

  it("allows a baselined file at its ceiling and fails if it grows or shrinks past the ratchet step", () => {
    const baseLines = MAX_FILE_LINES + 120;
    const atCap = makeRepo(
      { "packages/a/src/legacy.ts": "export const x = 1;\n".repeat(baseLines) },
      { "packages/a/src/legacy.ts": { lines: baseLines } },
    );
    expect(checkCodeQuality(atCap)).toEqual([]);

    const grew = makeRepo(
      { "packages/a/src/legacy.ts": "export const x = 1;\n".repeat(baseLines + 1) },
      { "packages/a/src/legacy.ts": { lines: baseLines } },
    );
    expect(checkCodeQuality(grew).map((f) => f.rule)).toEqual(["code-quality-file-lines"]);

    const shrank = makeRepo(
      {
        "packages/a/src/legacy.ts": "export const x = 1;\n".repeat(baseLines - LINE_RATCHET_STEP),
      },
      { "packages/a/src/legacy.ts": { lines: baseLines } },
    );
    expect(checkCodeQuality(shrank).map((f) => f.rule)).toEqual(["code-quality-baseline-stale"]);
  });

  it("fails when a baselined file has been deleted", () => {
    const dir = makeRepo({}, { "packages/a/src/gone.ts": { lines: 900 } });
    expect(checkCodeQuality(dir).map((f) => f.rule)).toEqual(["code-quality-baseline-stale"]);
  });

  it("ignores test files and generated files", () => {
    const dir = makeRepo({
      "packages/a/test/big.test.ts": "export const x = 1;\n".repeat(MAX_FILE_LINES + 100),
      "packages/a/src/foo.generated.ts": "export const x = 1;\n".repeat(MAX_FILE_LINES + 100),
    });
    expect(checkCodeQuality(dir)).toEqual([]);
  });

  it("exempts single-file schema allowlist from line count only, keeping complexity and ternary rules", () => {
    const rel = "packages/kernel/src/config/schema.ts";
    const bigOk = makeRepo({
      [rel]: "export const x = 1;\n".repeat(MAX_FILE_LINES + 100),
    });
    expect(checkCodeQuality(bigOk)).toEqual([]);

    const withNestedTernary = makeRepo({
      [rel]: [
        "export const x = 1;\n".repeat(MAX_FILE_LINES + 10),
        "export const f = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\n",
      ].join(""),
    });
    expect(checkCodeQuality(withNestedTernary).map((f) => f.rule)).toEqual([
      "code-quality-nested-ternary",
    ]);

    const withComplexity = makeRepo({
      [rel]: `${"export const x = 1;\n".repeat(MAX_FILE_LINES + 10)}${complexFunctionSource()}`,
    });
    expect(checkCodeQuality(withComplexity).map((f) => f.rule)).toEqual([
      "code-quality-complexity",
    ]);

    const staleBaseline = makeRepo(
      { [rel]: "export const x = 1;\n".repeat(MAX_FILE_LINES + 100) },
      { [rel]: { lines: MAX_FILE_LINES + 100 } },
    );
    expect(checkCodeQuality(staleBaseline).map((f) => f.rule)).toEqual([
      "code-quality-baseline-stale",
    ]);
  });

  // The full repository scan runs in pnpm check and CI.
  it.each(["apps", "packages", "plugins", "tools"])(
    "checks production sources under %s",
    (root) => {
      const path = `${root}/a/src/example.ts`;
      const dir = makeRepo({ [path]: "export const x = 1;\n" });
      expect(checkCodeQuality(dir)).toEqual([]);

      const file = join(dir, path);
      writeFileSync(file, complexFunctionSource());
      expect(checkCodeQuality(dir)).toMatchObject([{ file, rule: "code-quality-complexity" }]);
    },
  );
});
