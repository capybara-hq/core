import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Production stays closed for E2B (spec §8 rule 1, #2343 review item 5). The inventory sweep and
// the retire probe are not fixture-gated: they act on every device-e2b route. They act on nothing
// in production only while no production path writes a route. This pins the writers of
// device_cleanup_routes. Each new writer joins this list in the change that adds it, and must be
// reachable only through the fixture-gated device-e2b row (revision.ts `deviceEngines`).

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
// sandbox/e2b-create.ts: the create intent (PR 4), reached only from revision.ts's fixture-gated
// device-e2b row (`e2bCreateEngine`).
const ALLOWED_ROUTE_WRITERS: string[] = ["sandbox/e2b-create.ts"];
const WRITE =
  /insertInto\(\s*["']device_cleanup_routes["']\s*\)|INSERT\s+INTO\s+(?:capybara\.)?device_cleanup_routes\b/i;

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "migrations") out.push(...(await files(path)));
    } else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

it("writes device_cleanup_routes only from the listed, fixture-gated paths", async () => {
  const writers: string[] = [];
  // Bound open files and avoid one serial filesystem round trip per source file.
  const paths = await files(SRC);
  const batchSize = 8;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const batch = paths.slice(offset, offset + batchSize);
    await Promise.all(
      batch.map(async (file) => {
        if (WRITE.test(await readFile(file, "utf8"))) writers.push(relative(SRC, file));
      }),
    );
  }
  expect(writers.sort()).toEqual(ALLOWED_ROUTE_WRITERS);
});

it("recognises both query-builder and SQL route writes", () => {
  expect(WRITE.test(`db.insertInto("device_cleanup_routes")`)).toBe(true);
  expect(WRITE.test("INSERT INTO capybara.device_cleanup_routes (route_version)")).toBe(true);
  expect(WRITE.test(`selectFrom("device_cleanup_routes")`)).toBe(false);
});
