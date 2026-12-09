import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkAbortSignalAny } from "../src/abort-signal-any.js";

const fixtures = fileURLToPath(new URL("../fixtures/abort-signal-any", import.meta.url));

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

/** `// expect: <rule>` marks its own line, `// expect-above: <rule>` the line before. */
function expected(root: string): string[] {
  const out: string[] = [];
  for (const file of filesUnder(root)) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((text, i) => {
        const m = /\/\/ expect(-above)?: (abort-any[a-z-]*)/.exec(text);
        if (m) out.push(`${m[2]} ${relative(root, file)}:${m[1] ? i : i + 1}`);
      });
  }
  return out;
}

const run = (root: string) =>
  checkAbortSignalAny(root).map((f) => `${f.rule} ${relative(root, f.file)}:${f.line}`);

describe("checkAbortSignalAny", () => {
  it("passes marked references and references within a file's baseline", () => {
    expect(run(join(fixtures, "clean"))).toEqual([]);
  });

  it("reports unmarked references, including every form and a new file outside the baseline", () => {
    const root = join(fixtures, "bad");
    const want = [
      ...expected(root),
      // the baseline names a file that no longer exists
      "abort-any-baseline tools/checks/abort-signal-any-baseline.json:1",
      // markers.ts: an empty reason, an unknown class, a marker with no reference under it
      "abort-any-reason packages/kernel/src/markers.ts:2",
      "abort-any-reason packages/kernel/src/markers.ts:7",
      "abort-any-stale packages/kernel/src/markers.ts:11",
    ].sort();
    expect(want.length).toBeGreaterThan(8);
    expect(run(root).sort()).toEqual(want);
  });

  it("requires the baseline to go down with the references it allows", () => {
    expect(run(join(fixtures, "baseline-above"))).toEqual([
      "abort-any-baseline tools/checks/abort-signal-any-baseline.json:1",
    ]);
  });

  it("reports a baseline it cannot read instead of passing", () => {
    const root = mkdtempSync(join(tmpdir(), "abort-signal-any-"));
    try {
      mkdirSync(join(root, "tools/checks"), { recursive: true });
      mkdirSync(join(root, "packages/kernel/src"), { recursive: true });
      writeFileSync(
        join(root, "tools/checks/abort-signal-any-baseline.json"),
        '["not", "a", "map"]',
      );
      expect(run(root)).toEqual([
        "abort-any-baseline tools/checks/abort-signal-any-baseline.json:1",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
