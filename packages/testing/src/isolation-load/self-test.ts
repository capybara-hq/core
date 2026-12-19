/**
 * The harness self-test's scale (#1519): the share of each calibration rule's sample count and of
 * the leak check's wait that a self-test smoke runs at. Only code that imports this module can
 * make one: the value carries a module-private symbol, so no argv, JSON file, controller command
 * or ticket can carry it, and `runIsolationLoad` refuses anything else under `selfTest`. Formal
 * runs never take it: a reference-host run and a scale round refuse it.
 */
const BRAND: unique symbol = Symbol("isolation-load self-test");

export interface SelfTestScale {
  readonly [BRAND]: true;
  readonly scale: number;
}

/** A self-test scale in (0, 1). */
export function selfTestScale(scale: number): SelfTestScale {
  if (!(scale > 0 && scale < 1)) throw new Error("A self-test scale must be in (0, 1)");
  return Object.freeze({ [BRAND]: true as const, scale });
}

/** The scale of a run's `selfTest` option: undefined without one; throws on a forged value. */
export function selfTestScaleOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "object" && value !== null && (value as SelfTestScale)[BRAND] === true)
    return (value as SelfTestScale).scale;
  throw new Error("selfTest takes only a selfTestScale() value from the harness self-tests");
}
