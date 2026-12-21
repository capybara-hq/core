import type { KubernetesImages } from "./device-kubernetes-host.js";
import { IsolatedRpcError } from "./rpc-frame.js";

const images = new WeakMap<object, KubernetesImages>();
export function kubernetesImagesOf(point: object) {
  return images.get(point);
}

/**
 * How long an isolated call may take to reach a ready lane before it fails with
 * {@link IsolatedLaneColdStart}: the kernel's work ahead of the lane (preflight slot, grant check,
 * admission queue) and the lane's start after a deploy or an idle reap. None of it counts against
 * the method's own budget (`maxTimeoutMs`), which starts at the ready lane (codecs/index.ts
 * `laneStartBudgetMs`, lanes.ts). Lane starts reach the 5 s bucket at p95 on a CI runner
 * (isolation-load's `lane_start_seconds`).
 */
export const LANE_COLD_START_BUDGET_MS = 10_000;

/**
 * The extension point implementations the kernel built for isolated extensions
 * (isolated/revision.ts): their calls may first wait for a lane to start. Module-private and keyed
 * by identity, so neither an in-process extension nor a Proxy can claim a membership.
 */
const isolatedPoints = new WeakSet<object>();
/** The reviewed revision an isolated point serves, when the host recorded it (device providers). */
const isolatedRevisions = new WeakMap<object, string>();

/** Records `impl` as an isolated extension point implementation (isolated/revision.ts only). */
export function markIsolatedPoint<T extends object>(
  impl: T,
  revision?: string,
  pins?: KubernetesImages,
): T {
  isolatedPoints.add(impl);
  if (pins) images.set(impl, pins);
  if (revision) isolatedRevisions.set(impl, revision);
  return impl;
}

/** The revision recorded for an isolated point or a kernel wrapper of one. Never from the child. */
export function isolatedRevisionOf(impl: unknown): string | undefined {
  return typeof impl === "object" && impl !== null ? isolatedRevisions.get(impl) : undefined;
}

/** Whether `impl` is an isolated extension point implementation (or a kernel wrapper of one). */
export function isIsolatedPoint(impl: unknown): boolean {
  return typeof impl === "object" && impl !== null && isolatedPoints.has(impl);
}

/**
 * Records `wrapper` as isolated when `impl` is: the kernel hands callers wrappers of point
 * implementations (the in-flight tracker's Proxy), which are other objects than the one marked.
 */
export function inheritIsolatedPoint(impl: object, wrapper: object): void {
  if (isolatedPoints.has(impl)) isolatedPoints.add(wrapper);
  const pins = images.get(impl);
  if (pins) images.set(wrapper, pins);
  const revision = isolatedRevisions.get(impl);
  if (revision) isolatedRevisions.set(wrapper, revision);
}

/**
 * A caller's time limit for one call to `impl`: `timeoutMs` (the SDK contract) for an in-process
 * implementation; for an isolated one, `timeoutMs` plus {@link LANE_COLD_START_BUDGET_MS}, the
 * room its lane may need to start. The isolated call itself still limits the extension's work to
 * the method's `maxTimeoutMs` once its lane is ready.
 */
export function isolatedCallBudget(impl: unknown, timeoutMs: number): number {
  return isIsolatedPoint(impl) ? timeoutMs + LANE_COLD_START_BUDGET_MS : timeoutMs;
}

/**
 * An isolated call did not reach a ready lane within {@link LANE_COLD_START_BUDGET_MS}. Host-only:
 * thrown by kernel code, never decoded from a child's frame (its code is a plain `deadline`, so
 * callers that only read `code` see a deadline). Callers that log it tell it from the extension's
 * own timeout by `instanceof` or {@link IsolatedLaneColdStart.reason}.
 */
export class IsolatedLaneColdStart extends IsolatedRpcError {
  declare readonly reason: "lane_cold_start";

  constructor() {
    super("deadline");
    this.name = "IsolatedLaneColdStart";
    // Not enumerable, as IsolatedRejection: the error still compares equal to a plain `deadline`.
    Object.defineProperty(this, "reason", { value: "lane_cold_start" });
  }
}
