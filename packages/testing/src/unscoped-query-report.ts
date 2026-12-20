import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The kernel's `UnscopedQueryCheck`, restated: the test setup loads this before the kernel. */
type UnscopedQueryCheck = (table: string, sql: string, origin?: Error) => void;

/**
 * The directory where kernels in child processes (the dual-replica runner) report their unscoped
 * org queries. The test setup sets it for each test file; the children inherit it.
 */
export const UNSCOPED_REPORT_DIR_ENV = "CAPYBARA_TEST_UNSCOPED_REPORT_DIR";

/** Carry only the test guard across the CLI helpers' clean environment boundary. */
export function cliGuardEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = env[UNSCOPED_REPORT_DIR_ENV];
  return {
    CAPYBARA_DB__RLS: "enforce",
    ...(dir && { [UNSCOPED_REPORT_DIR_ENV]: dir }),
  };
}

interface ReportLine {
  table: string;
  sql: string;
  stack?: string;
}

/**
 * In a child process: when the test setup asked for it, a check that records each unscoped org
 * query as one line of `<dir>/<pid>.jsonl`, else undefined. Each line is written synchronously, so
 * a replica the test kills still leaves what it saw.
 */
export function unscopedQueryReporter(
  env: NodeJS.ProcessEnv = process.env,
): UnscopedQueryCheck | undefined {
  const dir = env[UNSCOPED_REPORT_DIR_ENV];
  if (!dir) return undefined;
  const file = join(dir, `${process.pid}.jsonl`);
  return (table, sql, origin) => {
    const line: ReportLine = { table, sql, ...(origin?.stack && { stack: origin.stack }) };
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  };
}

/** In the test process: hands every query the children reported in `dir` to `check`. */
export function readUnscopedReports(dir: string, check: UnscopedQueryCheck): void {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    for (const raw of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (raw === "") continue;
      const line = JSON.parse(raw) as ReportLine;
      let origin: Error | undefined;
      if (line.stack !== undefined) {
        origin = new Error("unscoped query in a replica");
        origin.stack = line.stack;
      }
      check(line.table, line.sql, origin);
    }
  }
}
