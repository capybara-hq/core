import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  cliGuardEnv,
  readUnscopedReports,
  UNSCOPED_REPORT_DIR_ENV,
  unscopedQueryReporter,
} from "../src/unscoped-query-report.js";
import { createUnscopedQueryGuard } from "./unscoped-query-guard.js";

const origin = {
  stack: [
    "Error:",
    "    at capture (/repo/packages/kernel/src/infra/database/scoped-dialect.ts:230:11)",
    "    at AgentsService.list (/repo/packages/kernel/src/agents/agents.service.ts:75:16)",
  ].join("\n"),
} as Error;

it("an unscoped query fails the file at teardown, naming its source line and SQL", () => {
  const guard = createUnscopedQueryGuard();
  guard.check("agents", 'select * from "capybara"."agents"', origin);
  expect(() => guard.assertNone()).toThrow(
    /packages\/kernel\/src\/agents\/agents\.service\.ts:75 queried agents without an org or platform scope\nselect \* from "capybara"\."agents"/,
  );
});

it("no unscoped query passes, and an origin without a source frame is still reported", () => {
  const clean = createUnscopedQueryGuard();
  expect(() => clean.assertNone()).not.toThrow();
  const unknown = createUnscopedQueryGuard();
  unknown.check("agents", "select 1", undefined);
  expect(() => unknown.assertNone()).toThrow(/unknown origin queried agents/);
});

it("a replica's report reaches the test file's guard with its source line", () => {
  const dir = mkdtempSync(join(tmpdir(), "capybara-unscoped-test-"));
  try {
    const report = unscopedQueryReporter({ [UNSCOPED_REPORT_DIR_ENV]: dir });
    report?.("agents", 'select * from "capybara"."agents"', origin);
    report?.("runs", "select 2", undefined);
    const guard = createUnscopedQueryGuard();
    readUnscopedReports(dir, (table, sql, at) => guard.check(table, sql, at));
    expect(() => guard.assertNone()).toThrow(
      /agents\.service\.ts:75 queried agents without an org or platform scope\nselect \* from "capybara"\."agents"[\s\S]*unknown origin queried runs/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("without the report directory a replica installs no check", () => {
  expect(unscopedQueryReporter({})).toBeUndefined();
});

it("restores only enforcement and the parent report directory after cleaning the CLI environment", () => {
  expect(
    cliGuardEnv({
      CAPYBARA_DB__RLS: "off",
      CAPYBARA_LOG__LEVEL: "info",
      [UNSCOPED_REPORT_DIR_ENV]: "/reports",
    }),
  ).toEqual({
    CAPYBARA_DB__RLS: "enforce",
    [UNSCOPED_REPORT_DIR_ENV]: "/reports",
  });
});
