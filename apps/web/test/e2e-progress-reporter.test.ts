import type { TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ProgressReporter from "../e2e/progress-reporter.js";

const startTime = new Date("2026-12-08T02:33:29Z");
const test = {
  titlePath: () => ["", "chromium", "approvals.spec.ts", "waits for approval"],
} as TestCase;
const result = { startTime, duration: 15_000, status: "passed" } as TestResult;
const approval = {
  titlePath: () => ["Expect toBeVisible"],
  duration: 12_000,
} as TestStep;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(startTime);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("identifies the running test and names a slow step before it finishes", () => {
  const reporter = new ProgressReporter();
  reporter.onTestBegin(test, result);
  reporter.onStepBegin(test, result, approval);
  expect(console.log).toHaveBeenCalledWith(
    "[e2e] 2026-12-08T02:33:29.000Z START chromium › approvals.spec.ts › waits for approval",
  );
  vi.advanceTimersByTime(10_000);
  expect(console.log).toHaveBeenLastCalledWith(
    '[e2e] 2026-12-08T02:33:39.000Z WAIT ≥10s chromium › approvals.spec.ts › waits for approval › "Expect toBeVisible"',
  );
  reporter.onStepEnd(test, result, approval);
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining("STEP 12.0s"));
  reporter.onTestEnd(test, result);
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining("END passed 15.0s"));
});

it("keeps short steps quiet and clears timers for steps interrupted at test end", () => {
  const reporter = new ProgressReporter();
  reporter.onTestBegin(test, result);
  const short = { ...approval, duration: 1_000 };
  reporter.onStepBegin(test, result, short);
  reporter.onStepEnd(test, result, short);
  reporter.onStepBegin(test, result, approval);
  reporter.onTestEnd(test, result);
  vi.advanceTimersByTime(10_000);
  expect(console.log).toHaveBeenCalledTimes(2);
});
