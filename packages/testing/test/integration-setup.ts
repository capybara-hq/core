import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
// Import the scope module directly so each file can install its kernel mocks before loading the app.
import { setUnscopedQueryCheck } from "../../kernel/src/infra/database/org-scope.js";
import { readUnscopedReports, UNSCOPED_REPORT_DIR_ENV } from "../src/unscoped-query-report.js";
import { createUnscopedQueryGuard } from "./unscoped-query-guard.js";

// Every query on an org-scoped table runs under an org or platform scope: an unscoped query fails
// the test file.
const guard = createUnscopedQueryGuard();
setUnscopedQueryCheck((table, sql, origin) => guard.check(table, sql, origin));

// Kernels this file starts in child processes (dual-replica) inherit the directory and report
// their unscoped queries there.
const reportDir = mkdtempSync(join(tmpdir(), "capybara-unscoped-"));
process.env[UNSCOPED_REPORT_DIR_ENV] = reportDir;

// Assert at teardown so a worker or HTTP handler cannot swallow the scope failure and leave the
// test green. The query still runs to identify the other unscoped paths in the same test file.
// This hook was registered first, so it runs after the file's own afterAll stops its replicas.
afterAll(() => {
  setUnscopedQueryCheck(undefined);
  delete process.env[UNSCOPED_REPORT_DIR_ENV];
  try {
    readUnscopedReports(reportDir, (table, sql, origin) => guard.check(table, sql, origin));
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
  guard.assertNone();
});
