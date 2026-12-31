import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkSuppressions } from "../src/suppressions.js";

const tempDirs: string[] = [];

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "capybara-suppressions-"));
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

describe("checkSuppressions", () => {
  it("reports @ts-ignore and @ts-nocheck in comments including triple-slash and template expressions", () => {
    const dir = makeFixture({
      "packages/demo/src/bad.ts": [
        "// @ts-nocheck",
        "/// @ts-ignore: triple-slash directive",
        "/* @ts-ignore */",
        "const r = /'/; // @ts-ignore after regex with quote",
        "export const tpl = `${/* @ts-ignore */ 1}`;",
        "export const ok = '// @ts-ignore inside string literal';",
      ].join("\n"),
    });
    const findings = checkSuppressions(dir);
    expect(findings.map((f) => [f.line, f.rule])).toEqual([
      [1, "suppression-ts-ignore"],
      [2, "suppression-ts-ignore"],
      [3, "suppression-ts-ignore"],
      [4, "suppression-ts-ignore"],
      [5, "suppression-ts-ignore"],
    ]);
  });

  it("requires explanations on @ts-expect-error and biome-ignore (including start and rule options)", () => {
    const dir = makeFixture({
      "packages/demo/src/reasons.ts": [
        "// @ts-expect-error",
        "// @ts-expect-error: ok",
        "// @ts-expect-error: intentional bad arg for overload test",
        "// biome-ignore lint/suspicious/noExplicitAny",
        "// biome-ignore-all lint/suspicious/noExplicitAny:",
        "// biome-ignore-start lint/suspicious/noExplicitAny",
        "// biome-ignore lint/correctness/useExhaustiveDependencies(foo): intentional mount effect",
        "// biome-ignore lint/suspicious/noExplicitAny: untyped third-party payload",
        "export const x = 1;",
      ].join("\n"),
    });
    const findings = checkSuppressions(dir);
    expect(findings.map((f) => [f.line, f.rule])).toEqual([
      [1, "suppression-ts-expect-error-reason"],
      [2, "suppression-ts-expect-error-reason"],
      [4, "suppression-biome-reason"],
      [5, "suppression-biome-reason"],
      [6, "suppression-biome-reason"],
    ]);
  });

  it("forbids focused test calls including chained modifiers while allowing unrelated helpers", () => {
    const dir = makeFixture({
      "packages/demo/test/focus.test.ts": [
        "describe.only('suite', () => {",
        "  it.only('case', () => {});",
        "  test['only']('computed', () => {});",
        "  it.concurrent.only('concurrent', () => {});",
        "  it.each([1]).only('each then only', () => {});",
        "  it.only.each([1])('only then each', () => {});",
        "  fit('focused', () => {});",
        "  fdescribe('focused suite', () => {});",
        "  it('normal', () => {",
        "    provider.only().run();",
        "    obj.fit();",
        "  });",
        "});",
      ].join("\n"),
    });
    const findings = checkSuppressions(dir);
    expect(findings.map((f) => [f.line, f.rule])).toEqual([
      [1, "test-only-forbidden"],
      [2, "test-only-forbidden"],
      [3, "test-only-forbidden"],
      [4, "test-only-forbidden"],
      [5, "test-only-forbidden"],
      [6, "test-only-forbidden"],
      [7, "test-only-forbidden"],
      [8, "test-only-forbidden"],
    ]);
  });

  it("forbids { only: true } options, test.extend().only, tagged-template it.only.each, and support files", () => {
    const dir = makeFixture({
      "packages/demo/test/gaps.test.ts": [
        "const myTest = test.extend({ x: 1 });",
        "const subTest = myTest.extend({ y: 2 });",
        "it('option focus', { only: true }, () => {});",
        "describe('suite option', { only: true }, () => {});",
        "myTest.only('extended focus', () => {});",
        "subTest.concurrent.only('chained extended', () => {});",
        "myTest('extended option', { only: true }, () => {});",
        "it.only.each`a\n1`('tagged template', () => {});",
        "it('option false is fine', { only: false }, () => {});",
      ].join("\n"),
      "packages/demo/test/helpers/shared-cases.ts": [
        "export function registerCases() {",
        "  it.only('focused in helper', () => {});",
        "}",
      ].join("\n"),
    });
    const findings = checkSuppressions(dir);
    expect(findings.map((f) => [f.file, f.line, f.rule])).toEqual([
      ["packages/demo/test/gaps.test.ts", 3, "test-only-forbidden"],
      ["packages/demo/test/gaps.test.ts", 4, "test-only-forbidden"],
      ["packages/demo/test/gaps.test.ts", 5, "test-only-forbidden"],
      ["packages/demo/test/gaps.test.ts", 6, "test-only-forbidden"],
      ["packages/demo/test/gaps.test.ts", 7, "test-only-forbidden"],
      ["packages/demo/test/gaps.test.ts", 8, "test-only-forbidden"],
      ["packages/demo/test/helpers/shared-cases.ts", 2, "test-only-forbidden"],
    ]);
  });
});
