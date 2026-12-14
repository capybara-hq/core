import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { init, parse } from "es-module-lexer";
import { transform } from "esbuild";
import { expect, it } from "vitest";

// This checks the worker's import graph. The plugin loader enforces its own policy.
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
    for (const { n: name, d, ss, se } of parse(code)[0]) {
      if (d === -2) continue; // import.meta has no dependency edge.
      if (name === undefined) {
        violations.push(`${path} -> ${code.slice(ss, se)}`);
        continue;
      }
      if (name.startsWith("node:") || workerPackages.has(name)) continue;
      const target = name.startsWith(".") ? posix.join(posix.dirname(file), name) : name;
      const route = `${path} -> ${target}`;
      if (!name.startsWith(".") || hostOnly.has(target) || target.endsWith(".service.js")) {
        violations.push(route);
      } else if (!paths.has(target)) paths.set(target, route);
    }
  }
  return violations;
}

// The runtime loader loads the reviewed plugin entry and enforces its existing import allowlist.
// Pin its one computed import by path and expression. A second occurrence must fail too.
const pluginEntry = `${entry} -> extensions/isolated/child-session.js -> import(entry.href)`;

it("keeps host services out of the isolated worker's import graph", async () => {
  const src = new URL("../../src/", import.meta.url);
  expect(
    await hostEdges((file) => readFileSync(new URL(file.replace(/\.js$/, ".ts"), src), "utf8")),
  ).toEqual([pluginEntry]);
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

it("checks literal dynamic imports through local modules against the worker boundary", async () => {
  expect(
    await hostEdges((file) =>
      file === entry
        ? 'await import("undici"); await import("./shared.js");'
        : 'await import("../../db/extension-db.js"); await import("./host.service.js");',
    ),
  ).toEqual([
    `${entry} -> undici`,
    `${entry} -> extensions/isolated/shared.js -> db/extension-db.js`,
    `${entry} -> extensions/isolated/shared.js -> extensions/isolated/host.service.js`,
  ]);
});

it("rejects a dynamic import whose target cannot be checked", async () => {
  expect(await hostEdges(() => "await import(target);")).toEqual([`${entry} -> import(target)`]);
});

it("permits known worker dependencies and import.meta", async () => {
  expect(
    await hostEdges(() => 'await import("node:fs"); await import("pg"); use(import.meta.url);'),
  ).toEqual([]);
});

it("reports a second plugin entry import even when the expression is identical", async () => {
  expect(
    await hostEdges((file) =>
      file === entry
        ? 'import "./child-session.js";'
        : "await import(entry.href); await import(entry.href);",
    ),
  ).toEqual([pluginEntry, pluginEntry]);
});
