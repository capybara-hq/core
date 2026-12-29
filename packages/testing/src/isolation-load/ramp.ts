/**
 * The capacity ramp (capacity spec §8, plan 2.7a): load rises in steps of a member count until a
 * §1 budget is missed; the last step that met every budget is the sustainable load. This module
 * is the ladder only: measuring a step is injected, so the decisions can be tested without a run.
 */

export interface RampConfig {
  /** Members of the first step. */
  startMembers: number;
  /** Each step's members are the previous step's times this factor (rounded). */
  growth: number;
  /** Steps measured at most, bisection included: the ramp ends there even without a miss. */
  maxSteps: number;
  /** After the first miss, measure once between the last pass and the miss. */
  bisect: boolean;
}

export const DEFAULT_RAMP: RampConfig = {
  startMembers: 500,
  growth: 1.25,
  maxSteps: 12,
  bisect: true,
};

/** One measured step: whether every budget held, and the misses that failed it. */
export interface StepVerdict<T> {
  members: number;
  pass: boolean;
  /** Budget ids that missed, e.g. `warm-p95 (burst)`. */
  misses: string[];
  /**
   * The step was `invalid: host saturated` (capacity spec §1, #1519): it ends the ramp without a
   * bisection, and the sustainable load is the last valid passing step.
   */
  saturated?: boolean;
  /**
   * The step was invalid by a lane stop at or over the grace (ruling on #2287): it is measured
   * once more at the same members, and ends the ramp when that is invalid again.
   */
  laneStop?: boolean;
  /** The step's measurements (report, durations), carried through to the result. */
  detail: T;
}

export interface RampResult<T> {
  steps: StepVerdict<T>[];
  /** The last passing step, or undefined when the first step already missed. */
  sustainable: StepVerdict<T> | undefined;
  /** `lane-stop`: a step was invalid by a lane stop twice in a row (ruling on #2287). */
  stop: "miss" | "max-steps" | "saturated" | "lane-stop";
}

/** The members of step `index` (0-based) of the geometric ladder. */
export function stepMembers(config: RampConfig, index: number): number {
  return Math.max(1, Math.round(config.startMembers * config.growth ** index));
}

async function measureStepWithRetry<T>(
  members: number,
  maxSteps: number,
  steps: StepVerdict<T>[],
  measure: (members: number, index: number) => Promise<StepVerdict<T>>,
): Promise<{ verdict: StepVerdict<T>; outcome: "continue" | "max-steps" | "lane-stop" }> {
  let verdict = await measure(members, steps.length);
  steps.push(verdict);
  if (!verdict.laneStop || verdict.saturated) {
    return { verdict, outcome: "continue" };
  }
  if (steps.length >= maxSteps) {
    return { verdict, outcome: "max-steps" };
  }
  verdict = await measure(members, steps.length);
  steps.push(verdict);
  return {
    verdict,
    outcome: verdict.laneStop && !verdict.saturated ? "lane-stop" : "continue",
  };
}

/**
 * Runs the ladder: measures steps of growing members until one misses or `maxSteps` is reached,
 * then (with `bisect`) measures once halfway between the last pass and the miss. A step invalid by
 * a lane stop is measured once more at the same members; invalid again, the ramp stops there.
 */
export async function runRamp<T>(
  config: RampConfig,
  measure: (members: number, index: number) => Promise<StepVerdict<T>>,
): Promise<RampResult<T>> {
  if (!(config.growth > 1)) throw new Error("The ramp growth must be greater than 1");
  if (!(config.startMembers >= 1) || !(config.maxSteps >= 1)) {
    throw new Error("The ramp needs at least one member and one step");
  }
  const steps: StepVerdict<T>[] = [];
  let lastPass: StepVerdict<T> | undefined;
  let miss: StepVerdict<T> | undefined;
  for (let index = 0; steps.length < config.maxSteps; index++) {
    const members = stepMembers(config, index);
    if (lastPass && members <= lastPass.members) continue;
    const { verdict, outcome } = await measureStepWithRetry(
      members,
      config.maxSteps,
      steps,
      measure,
    );
    if (outcome === "lane-stop") return { steps, sustainable: lastPass, stop: "lane-stop" };
    if (outcome === "max-steps") break;
    if (!verdict.pass) {
      miss = verdict;
      break;
    }
    lastPass = verdict;
  }
  if (miss?.saturated) return { steps, sustainable: lastPass, stop: "saturated" };
  if (miss && lastPass && config.bisect && steps.length < config.maxSteps) {
    const members = Math.round((lastPass.members + miss.members) / 2);
    if (members > lastPass.members && members < miss.members) {
      const verdict = await measure(members, steps.length);
      steps.push(verdict);
      if (verdict.pass) lastPass = verdict;
    }
  }
  return { steps, sustainable: lastPass, stop: miss ? "miss" : "max-steps" };
}
