import { z } from "zod";
import {
  CAPACITY_FIELDS,
  type IsolatedCapacity,
  STANDARD_CAPACITY,
} from "../../config/capacity-presets.js";
import type { ServingLaneClass } from "./lane-groups.js";
import { createRpcBudget, type RpcBudget } from "./rpc.js";

export const CHILD_INGRESS_UPDATE = "capacity.ingress";

const HEADROOM = 2;
export const laneIngressFactor = (laneClass: ServingLaneClass): number =>
  laneClass === "stream" ? 4 : 1;
const maxFactor = HEADROOM * laneIngressFactor("stream");

export const childIngressSchema = z.strictObject({
  framesPerSecond: z
    .number()
    .int()
    .min(1)
    .max(CAPACITY_FIELDS.ingressFramesPerSecond.max * maxFactor),
  bytesPerSecond: z
    .number()
    .int()
    .min(1)
    .max(CAPACITY_FIELDS.ingressBytesPerSecond.max * maxFactor),
});

export type ChildIngressLimits = z.infer<typeof childIngressSchema>;

/** Kernel traffic has room for broker replies and control frames even with a small configured ledger. */
export function childIngressLimits(
  limits: IsolatedCapacity,
  laneClass: ServingLaneClass,
): ChildIngressLimits {
  const factor = HEADROOM * laneIngressFactor(laneClass);
  return {
    framesPerSecond:
      factor * Math.max(STANDARD_CAPACITY.ingressFramesPerSecond, limits.ingressFramesPerSecond),
    bytesPerSecond:
      factor * Math.max(STANDARD_CAPACITY.ingressBytesPerSecond, limits.ingressBytesPerSecond),
  };
}

export function increasedChildIngress(
  current: ChildIngressLimits,
  requested: ChildIngressLimits,
): ChildIngressLimits | undefined {
  if (
    requested.framesPerSecond <= current.framesPerSecond &&
    requested.bytesPerSecond <= current.bytesPerSecond
  )
    return;
  return {
    framesPerSecond: Math.max(current.framesPerSecond, requested.framesPerSecond),
    bytesPerSecond: Math.max(current.bytesPerSecond, requested.bytesPerSecond),
  };
}

/** One receive-side safeguard for every child, including registration and setup. */
export function createChildIngress() {
  let limits = childIngressLimits(STANDARD_CAPACITY, "standard");
  let budget = createRpcBudget(limits);
  return {
    budget: {
      take: (size) => budget.take(size),
      retryAfter: (size) => budget.retryAfter?.(size) ?? Infinity,
    } satisfies RpcBudget,
    raise(requested: ChildIngressLimits) {
      const next = increasedChildIngress(limits, requested);
      if (next) {
        limits = next;
        budget = createRpcBudget(limits);
      }
    },
  };
}
