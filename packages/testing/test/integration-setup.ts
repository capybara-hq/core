import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
// Import the scope module directly so each file can install its kernel mocks before loading the app.
import { setUnscopedQueryCheck } from "../../kernel/src/infra/database/org-scope.js";
import { classifyUnscopedQuery } from "./integration-scope.js";
import DEFERRED_UNSCOPED_QUERIES from "./integration-scope-exceptions.json" with { type: "json" };

const kernelTests = fileURLToPath(new URL("../../kernel/test/", import.meta.url));
const hits = new Map<string, string>();
const unexpected = new Set<string>();
setUnscopedQueryCheck((table, sql, origin) => {
  const path = expect.getState().testPath;
  const testFile = path ? relative(kernelTests, path).replaceAll("\\", "/") : "";
  const result = classifyUnscopedQuery(DEFERRED_UNSCOPED_QUERIES, testFile, table, sql, origin);
  if (result.kind === "deferred") hits.set(result.key, result.message);
  else unexpected.add(result.message);
});

// Assert at teardown so a worker or HTTP handler cannot swallow the scope failure and leave the
// test green. The query still runs to identify the other unscoped paths in the same test file.
afterAll(() => {
  setUnscopedQueryCheck(undefined);
  if (hits.size > 0) {
    const output = process.env.CAPYBARA_SCOPE_HITS;
    if (output) appendFileSync(output, `${[...hits.keys()].join("\n")}\n`);
    console.warn(
      `Unscoped queries tracked in #1175:\n${[...new Set(hits.values())].sort().join("\n")}`,
    );
  }
  if (unexpected.size > 0) {
    throw new Error(`Unscoped org queries:\n\n${[...unexpected].sort().join("\n\n")}`);
  }
});
