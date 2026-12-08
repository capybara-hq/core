import { relative } from "node:path";
import type { Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter";

const SLOW_STEP_MS = 10_000;

function testName(test: TestCase): string {
  return test.titlePath().slice(1).join(" › ");
}

function stepName(test: TestCase, step: TestStep): string {
  const title = JSON.stringify(step.titlePath().join(" › "));
  const location = step.location;
  return location
    ? `${testName(test)} › ${title} (${relative(process.cwd(), location.file)}:${location.line})`
    : `${testName(test)} › ${title}`;
}

function log(message: string, at = new Date()): void {
  console.log(`[e2e] ${at.toISOString()} ${message}`);
}

/** Keep progress in the job log even if CI cancels before Playwright writes its reports. */
export default class ProgressReporter implements Reporter {
  private readonly pending = new Map<TestResult, Map<TestStep, ReturnType<typeof setTimeout>>>();

  onTestBegin(test: TestCase, result: TestResult): void {
    this.pending.set(result, new Map());
    log(`START ${testName(test)}`, result.startTime);
  }

  onStepBegin(test: TestCase, result: TestResult, step: TestStep): void {
    const steps = this.pending.get(result);
    if (!steps) return;
    const timer = setTimeout(() => {
      log(`WAIT ≥${SLOW_STEP_MS / 1000}s ${stepName(test, step)}`);
    }, SLOW_STEP_MS);
    timer.unref();
    steps.set(step, timer);
  }

  onStepEnd(test: TestCase, result: TestResult, step: TestStep): void {
    const steps = this.pending.get(result);
    clearTimeout(steps?.get(step));
    steps?.delete(step);
    if (step.duration >= SLOW_STEP_MS) {
      log(`STEP ${(step.duration / 1000).toFixed(1)}s ${stepName(test, step)}`);
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    for (const timer of this.pending.get(result)?.values() ?? []) clearTimeout(timer);
    this.pending.delete(result);
    log(`END ${result.status} ${(result.duration / 1000).toFixed(1)}s ${testName(test)}`);
  }
}
