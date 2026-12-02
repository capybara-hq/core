import { createHash } from "node:crypto";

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

export type ScopeExceptions = Readonly<Record<string, readonly string[]>>;

export function classifyUnscopedQuery(
  exceptions: ScopeExceptions,
  testFile: string,
  table: string,
  sql: string,
  origin?: Error,
) {
  const site = querySite(origin);
  const shape = createHash("sha256").update(sqlShape(sql)).digest("hex").slice(0, 16);
  const signature = site ? `${site.source}|${site.method}|${table}|${shape}` : undefined;
  const location = site ? `${site.source}:${site.line}` : "unknown origin";
  if (signature && exceptions[signature]?.includes(testFile)) {
    return {
      kind: "deferred" as const,
      key: `${testFile}|${signature}`,
      message: `${location} (${table})`,
    };
  }
  return {
    kind: "unexpected" as const,
    message: `${location} queried ${table} without an org or platform scope\n${sql}`,
  };
}
