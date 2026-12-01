import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import type { OperationContext, PlatformOperation } from "../../src/platform/operation.js";

/** Scope direct calls to operation fixtures that bypass the authenticated tool dispatch. */
export function inTestOperationScope<T>(
  op: Pick<PlatformOperation, "authz">,
  ctx: Pick<OperationContext, "orgId">,
  run: () => T,
): T {
  return "superAdmin" in op.authz
    ? asPlatform("Test a super admin Platform operation", run)
    : withOrgScope(ctx.orgId, run);
}
