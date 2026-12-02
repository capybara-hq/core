import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { classifyUnscopedQuery } from "../../../packages/testing/test/integration-scope.js";

import { addedScopeExceptions, unusedScopeExceptions } from "../src/integration-scope.js";

const file = "infra/scoped-entry-points.test.ts";
const sql = 'select "id" from "capybara"."agents" where "id" in ($1) and "org_id" = $2';
const shape = 'select "id" from "capybara"."agents" where "id" in ($list) and "org_id" = $binding';
const site = "packages/kernel/src/agents/agents.service.ts|AgentsService.list|agents";
const signature = `${site}|${createHash("sha256").update(shape).digest("hex").slice(0, 16)}`;
const exceptions = { [signature]: [file] };
const origin = {
  stack:
    "Error:\n    at AgentsService.list (/workspace/packages/kernel/src/agents/agents.service.ts:75:16)",
} as Error;

it("rejects an observation from a test file without the exact exception", () => {
  expect(classifyUnscopedQuery(exceptions, "agents/list.test.ts", "agents", sql, origin).kind).toBe(
    "unexpected",
  );
});

it("reports the exact matching exception", () => {
  expect(classifyUnscopedQuery(exceptions, file, "agents", sql, origin)).toMatchObject({
    kind: "deferred",
    key: `${file}|${signature}`,
  });
});

it("rejects a query without an identifiable source", () => {
  expect(classifyUnscopedQuery(exceptions, file, "agents", sql)).toMatchObject({
    kind: "unexpected",
    message: expect.stringContaining("unknown origin"),
  });
});

it("normalizes IN cardinality and preserves meaningful SQL differences", () => {
  const more = sql.replace('in ($1) and "org_id" = $2', 'in ($1, $2) and "org_id" = $3');
  expect(classifyUnscopedQuery(exceptions, file, "agents", more, origin).kind).toBe("deferred");
  expect(
    classifyUnscopedQuery(
      exceptions,
      file,
      "agents",
      sql.replace('"org_id" = $2', '"org_id" != $2'),
      origin,
    ).kind,
  ).toBe("unexpected");
  expect(
    classifyUnscopedQuery(
      exceptions,
      file,
      "agents",
      sql.replace('"org_id" = $2', '"org_id" = $1'),
      origin,
    ).kind,
  ).toBe("unexpected");
});

it("rejects added test-file entries while allowing removals", () => {
  expect(addedScopeExceptions(exceptions, {})).toEqual([]);
  expect(addedScopeExceptions(exceptions, { [signature]: [file, "agents/list.test.ts"] })).toEqual([
    `agents/list.test.ts|${signature}`,
  ]);
});

it("reports only the unused exceptions when combining hits", () => {
  const other = "agents/list.test.ts";
  expect(
    unusedScopeExceptions({ [signature]: [file, other] }, new Set([`${file}|${signature}`])),
  ).toEqual([`${other}|${signature}`]);
});
