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

/**
 * Collects the queries on org-scoped tables made outside an org or platform scope
 * (`setUnscopedQueryCheck`) and fails at {@link assertNone}. There is no exception list.
 */
export function createUnscopedQueryGuard() {
  const unscoped = new Set<string>();
  return {
    check(table: string, sql: string, origin?: Error): void {
      unscoped.add(
        `${querySite(origin)} queried ${table} without an org or platform scope\n${sql}`,
      );
    },
    assertNone(): void {
      if (unscoped.size > 0)
        throw new Error(`Unscoped org queries:\n\n${[...unscoped].sort().join("\n\n")}`);
    },
  };
}
