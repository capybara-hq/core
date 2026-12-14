import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { init, parse } from "es-module-lexer";
import { transform } from "esbuild";
import { expect, it } from "vitest";

// This checks the worker's static footprint. The plugin loader enforces its own policy.
const entry = "extensions/isolated/child.js";
const hostOnly = new Set([
  "db/extension-db.js",
  "extensions/isolation-test-seam.js",
  "extensions/isolated/codecs/identity-source.js",
]);
const workerPackages = new Set(["@capybara-hq/plugin-sdk", "kysely", "pg", "zod"]);

async function hostEdges(source: (file: string) => string) {
  await init;
  const violations: string[] = [];
  const paths = new Map([[entry, entry]]);
  for (const [file, path] of paths) {
    // Match verbatimModuleSyntax, including side effects of imports with inline type specifiers.
    const { code } = await transform(source(file), {
      loader: "ts",
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    });
    for (const { n: name, d } of parse(code)[0]) {
      if (d !== -1 || !name || name.startsWith("node:") || workerPackages.has(name)) continue;
      const target = name.startsWith(".") ? posix.join(posix.dirname(file), name) : name;
      const route = `${path} -> ${target}`;
      if (!name.startsWith(".") || hostOnly.has(target) || target.endsWith(".service.js")) {
        violations.push(route);
      } else if (!paths.has(target)) paths.set(target, route);
    }
  }
  return violations;
}

it("keeps host services out of the isolated worker's eager imports", async () => {
  const src = new URL("../../src/", import.meta.url);
  expect(
    await hostEdges((file) => readFileSync(new URL(file.replace(/\.js$/, ".ts"), src), "utf8")),
  ).toEqual([]);
});

it("detects a service reintroduced through a shared re-export but ignores type-only imports", async () => {
  expect(
    await hostEdges((file) =>
      file === entry
        ? 'import type { Host } from "./host.service.js"; import "./shared.js";'
        : 'export { Host } from "./host.service.js";',
    ),
  ).toEqual([`${entry} -> extensions/isolated/shared.js -> extensions/isolated/host.service.js`]);
});
