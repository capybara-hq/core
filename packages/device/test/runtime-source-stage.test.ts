import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { STAGED_RUNTIME_DIR, stagePrivateSource } from "../src/exec/runtime-source.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function stateDir(): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), "cap-stage-")));
  dirs.push(d);
  return d;
}

it("commands staging the same source at once never read a half-written copy", async () => {
  const dir = await stateDir();
  // large enough that a write is not one syscall
  const source = "x".repeat(4 * 1024 * 1024);
  const paths = await Promise.all(
    Array.from({ length: 16 }, () => stagePrivateSource(dir, "big.py", source)),
  );
  expect(new Set(paths).size).toBe(1);
  expect(await readFile(paths[0] as string, "utf8")).toBe(source);
  // no temporary copies are left behind
  expect(await readdir(join(dir, STAGED_RUNTIME_DIR))).toHaveLength(1);
});

it("a damaged copy left by an earlier crash is replaced", async () => {
  const dir = await stateDir();
  const first = await stagePrivateSource(dir, "a.py", "print(1)\n");
  await writeFile(first, "print(1"); // truncated, as a crash mid-write would leave it
  expect(await stagePrivateSource(dir, "a.py", "print(1)\n")).toBe(first);
  expect(await readFile(first, "utf8")).toBe("print(1)\n");
});
