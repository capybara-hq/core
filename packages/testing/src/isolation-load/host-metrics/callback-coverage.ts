import type { CutName, PoolCut } from "./model-pool.js";

type CallbackMethod = "net.fetch" | "net.read";
type CallbackIssue = {
  replica: number | null;
  cut: CutName;
  reason:
    | "invalid_worker"
    | "missing_worker"
    | "missing_key"
    | "invalid_counter"
    | "disappeared"
    | "reset"
    | "no_admissions";
};
type MethodCoverage = { status: "covered" | "inconclusive"; reasons: CallbackIssue[] };
type CallbackWindow = Record<CallbackMethod, MethodCoverage>;
export interface CallbackCoverage {
  steady: CallbackWindow;
  burst: CallbackWindow;
}

interface CallbackSnapshot {
  counters: Map<string, Map<string, number>>;
  issues: CallbackIssue[];
}

function snapshotCallbackCut(
  input: PoolCut,
  cut: CutName,
  expected: readonly number[],
  workers: ReadonlySet<string>,
): CallbackSnapshot {
  const issues: CallbackIssue[] = [];
  const counters = new Map<string, Map<string, number>>();
  if (!workers.size || workers.size !== expected.length)
    issues.push({ replica: null, cut, reason: "invalid_worker" });
  for (const point of input.points) {
    const tag = point.attributes["harness.replica"];
    if (!tag || !workers.has(tag)) {
      issues.push({ replica: null, cut, reason: "invalid_worker" });
      continue;
    }
    const values = counters.get(tag) ?? new Map<string, number>();
    counters.set(tag, values);
    if (point.name !== "harness.callback_pressure") continue;
    const key = point.attributes.key;
    if (!key) {
      issues.push({ replica: Number(tag), cut, reason: "missing_key" });
      continue;
    }
    const value = point.value;
    values.set(
      key,
      !values.has(key) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0
        ? value
        : NaN,
    );
  }
  for (const replica of expected)
    if (!counters.has(String(replica))) issues.push({ replica, cut, reason: "missing_worker" });
  return { counters, issues };
}

function checkCounterTransition(
  replica: number,
  source: string,
  before: number | undefined,
  after: number | undefined,
  cut: "B" | "C",
): CallbackIssue | undefined {
  if (Number.isNaN(before))
    return { replica, cut: cut === "B" ? "A" : "B", reason: "invalid_counter" };
  if (Number.isNaN(after)) return { replica, cut, reason: "invalid_counter" };
  if (before !== undefined && after === undefined) return { replica, cut, reason: "disappeared" };
  const delta = (after ?? 0) - (before ?? 0);
  if (delta < 0) return { replica, cut, reason: "reset" };
  if (source === "admitted" && delta === 0) return { replica, cut, reason: "no_admissions" };
  return undefined;
}

function evaluateMethodCoverage(
  method: CallbackMethod,
  expected: readonly number[],
  plugin: string,
  a: CallbackSnapshot,
  b: CallbackSnapshot,
  c: CallbackSnapshot,
): { steady: MethodCoverage; burst: MethodCoverage } {
  const steady = [...a.issues, ...b.issues];
  const burst = [...b.issues, ...c.issues];
  for (const replica of expected) {
    for (const source of ["admitted", "hard_limit"]) {
      const key = [plugin, method, source].join("/");
      const first = a.counters.get(String(replica))?.get(key);
      const middle = b.counters.get(String(replica))?.get(key);
      const last = c.counters.get(String(replica))?.get(key);
      const intoB = checkCounterTransition(replica, source, first, middle, "B");
      if (intoB) {
        steady.push(intoB);
        // A reset or disappearance at the shared baseline also compromises C minus B.
        if (intoB.reason === "reset" || intoB.reason === "disappeared") burst.push(intoB);
      }
      const intoC = checkCounterTransition(replica, source, middle, last, "C");
      if (intoC) burst.push(intoC);
    }
  }
  const result = (reasons: CallbackIssue[]): MethodCoverage => ({
    status: reasons.length ? "inconclusive" : "covered",
    reasons,
  });
  return { steady: result(steady), burst: result(burst) };
}

/** Check cumulative pressure keys before the positive-only report combines replicas. */
export function callbackCoverage(
  expected: readonly number[],
  cuts: readonly [PoolCut, PoolCut, PoolCut],
  plugin: string,
): CallbackCoverage {
  const workers = new Set(expected.map(String));
  const a = snapshotCallbackCut(cuts[0], "A", expected, workers);
  const b = snapshotCallbackCut(cuts[1], "B", expected, workers);
  const c = snapshotCallbackCut(cuts[2], "C", expected, workers);
  const fetch = evaluateMethodCoverage("net.fetch", expected, plugin, a, b, c);
  const read = evaluateMethodCoverage("net.read", expected, plugin, a, b, c);
  return {
    steady: { "net.fetch": fetch.steady, "net.read": read.steady },
    burst: { "net.fetch": fetch.burst, "net.read": read.burst },
  };
}
