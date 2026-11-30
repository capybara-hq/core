import { createHash } from "node:crypto";
import { afterAll } from "vitest";
// Import the scope module directly so each file can install its kernel mocks before loading the app.
import { setUnscopedQueryCheck } from "../../kernel/src/infra/database/org-scope.js";
import { DEFERRED_UNSCOPED_QUERIES } from "./integration-scope-exceptions.js";

const FRAME =
  /^\s+at (?:(.*?) \()?(?:file:\/\/)?[^\r\n]*?[/\\](packages[/\\](?:kernel|testing)[/\\](?:src|test)[/\\][^:]+):(\d+):\d+\)?$/;
const ORIGIN_PLUGIN = "packages/kernel/src/infra/database/scoped-dialect.ts";

function querySite(
  origin: Error | undefined,
): { source: string; method: string; line: string } | undefined {
  for (const frame of origin?.stack?.split("\n") ?? []) {
    const match = FRAME.exec(frame);
    if (!match?.[2] || !match[3]) continue;
    const source = match[2].replaceAll("\\", "/");
    if (source === ORIGIN_PLUGIN) continue;
    return { source, method: match[1]?.replace(/^async /, "") ?? "", line: match[3] };
  }
}

// Kysely expands IN lists to one placeholder per value. Collapse that cardinality only
// when each placeholder appears once in sequence and the SQL has no literals or comments.
function sqlShape(sql: string): string {
  const collapsed = sql.replace(/\bin \(\$\d+(?:, \$\d+)*\)/g, "in ($list)");
  if (collapsed === sql || /'|--|\/\*|\$(?:\w+)?\$/.test(sql)) return sql;
  if (sql.match(/"(?:[^"]|"")*"/g)?.some((identifier) => identifier.includes("$"))) return sql;
  const parameters = sql.match(/\$\d+\b/g);
  if (!parameters?.every((parameter, index) => parameter === `$${index + 1}`)) return sql;
  return collapsed.replace(/\$\d+\b/g, "$binding");
}

const unexpected = new Set<string>();
const deferred = new Set<string>();
setUnscopedQueryCheck((table, sql, origin) => {
  const site = querySite(origin);
  const shape = createHash("sha256").update(sqlShape(sql)).digest("hex").slice(0, 16);
  const signature = site ? `${site.source}|${site.method}|${table}|${shape}` : undefined;
  const location = site ? `${site.source}:${site.line}` : "unknown origin";
  if (signature && DEFERRED_UNSCOPED_QUERIES.has(signature)) {
    deferred.add(`${location} (${table})`);
  } else {
    unexpected.add(`${location} queried ${table} without an org or platform scope\n${sql}`);
  }
});

// Assert at teardown so a worker or HTTP handler cannot swallow the scope failure and leave the
// test green. The query still runs to identify the other unscoped paths in the same test file.
afterAll(() => {
  setUnscopedQueryCheck(undefined);
  if (deferred.size > 0) {
    console.warn(`Unscoped queries tracked in #1175:\n${[...deferred].sort().join("\n")}`);
  }
  if (unexpected.size > 0) {
    throw new Error(`Unscoped org queries:\n\n${[...unexpected].sort().join("\n\n")}`);
  }
});
