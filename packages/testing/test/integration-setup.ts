import { afterAll } from "vitest";
// Import the scope module directly so each file can install its kernel mocks before loading the app.
import { setUnscopedQueryCheck } from "../../kernel/src/infra/database/org-scope.js";

const FRAME =
  /^\s+at (?:.*? \()?(?:file:\/\/)?[^\r\n]*?[/\\](packages[/\\](?:kernel|testing)[/\\](?:src|test)[/\\][^:]+:\d+):\d+\)?$/;
const ORIGIN_PLUGIN = "packages/kernel/src/infra/database/scoped-dialect.ts";

/** The first kernel or testing source frame of the query, skipping the plugin that captured it. */
function querySite(origin: Error | undefined): string {
  for (const frame of origin?.stack?.split("\n") ?? []) {
    const site = FRAME.exec(frame)?.[1]?.replaceAll("\\", "/");
    if (site && !site.startsWith(`${ORIGIN_PLUGIN}:`)) return site;
  }
  return "unknown origin";
}

// Every query on an org-scoped table runs under an org or platform scope. There is no exception
// list: an unscoped query fails the test file.
const unscoped = new Set<string>();
setUnscopedQueryCheck((table, sql, origin) => {
  unscoped.add(`${querySite(origin)} queried ${table} without an org or platform scope\n${sql}`);
});

// Assert at teardown so a worker or HTTP handler cannot swallow the scope failure and leave the
// test green. The query still runs to identify the other unscoped paths in the same test file.
afterAll(() => {
  setUnscopedQueryCheck(undefined);
  if (unscoped.size > 0) {
    throw new Error(`Unscoped org queries:\n\n${[...unscoped].sort().join("\n\n")}`);
  }
});
