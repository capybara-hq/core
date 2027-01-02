import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import type { CodecSinkBudget } from "./codecs/index.js";
import { type Dispatch, refuse } from "./device-access-broker/common.js";
import { personMethods } from "./device-access-broker/person-methods.js";
import { routeMethods } from "./device-access-broker/route-methods.js";
import { toolMethods } from "./device-access-broker/tool-methods.js";
import {
  DEVICE_ACCESS_LANE_BYTES,
  TransferBudget,
  transferMethods,
} from "./device-access-broker/transfers.js";

// The tool-scoped device access methods of an isolated child (5.1e PR 2, wiring design
// docs/superpowers/specs/2026-12-19-isolated-device-access-wiring-design.md). The child sends only
// data and the identity of the call it passed. The host runs the revision's own
// `ctx.deviceAccess` (declarations, the permission lease, owner-only backend checks) with the
// invocation's original tool call, or a scope derived from it, in place of anything the child
// sent. A call the child built itself does not match the invocation's call and is refused.

export { DEVICE_ACCESS_LANE_BYTES, TransferBudget };

/** `deviceAccess.*` broker methods for the revision's kernel ctx (merged into the dispatch table). */
export function deviceAccessDispatch(
  ctx: KernelExtensionContext,
  replica: CodecSinkBudget | undefined,
): Record<string, Dispatch> {
  const budget = new TransferBudget(replica);
  const api = () => {
    const deviceAccess = ctx.deviceAccess;
    if (!deviceAccess) return refuse();
    return deviceAccess;
  };
  return {
    ...transferMethods(budget),
    ...toolMethods(ctx, api, budget),
    ...personMethods(api, budget, ctx.log),
    ...routeMethods(ctx, budget),
  };
}
