import { expect, it } from "vitest";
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
