import { afterAll } from "vitest";
// Import the scope module directly so each file can install its kernel mocks before loading the app.
import { setUnscopedQueryCheck } from "../../kernel/src/infra/database/org-scope.js";
import { createUnscopedQueryGuard } from "./unscoped-query-guard.js";

// Every query on an org-scoped table runs under an org or platform scope: an unscoped query fails
// the test file.
const guard = createUnscopedQueryGuard();
setUnscopedQueryCheck((table, sql, origin) => guard.check(table, sql, origin));

// Assert at teardown so a worker or HTTP handler cannot swallow the scope failure and leave the
// test green. The query still runs to identify the other unscoped paths in the same test file.
afterAll(() => {
  setUnscopedQueryCheck(undefined);
  guard.assertNone();
});
