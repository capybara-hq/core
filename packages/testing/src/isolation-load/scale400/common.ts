import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { stepPlan } from "../capacity.js";
import { mixLoad } from "../load-model.js";
import { D3_BUDGETS as limits } from "../profile.js";
import { capacityProfile as profile } from "../profiles/capacity.js";
import type { BudgetResult } from "../report.js";
import type { Measurement } from "../scale-worker.js";

// Supplied by the independent reservation, never derived from the evidence files.
export interface Scale400Reservation {
  manifestSha256: string;
  revision: string;
  clean: boolean;
}

export interface Binding {
  sha256: string;
  reports: Record<string, string>;
}

export interface Approval {
  revision: string;
  clean: boolean;
  image: string;
  a: string;
  hosts: { alias: string; identity: string }[];
  baseline: Binding;
  control: Binding;
}

export type Read = (path: string) => Promise<Buffer>;

export function requireEvidence(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`Invalid scale400 evidence (${field})`);
}

export function same(actual: unknown, expected: unknown, field: string) {
  requireEvidence(isDeepStrictEqual(actual, expected), field);
}

export const digest = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

export async function verified<T>(read: Read, path: string, sha256: string): Promise<T> {
  requireEvidence(digest(sha256), "missing digest");
  const bytes = await read(path);
  same(createHash("sha256").update(bytes).digest("hex"), sha256, "digest");
  return JSON.parse(bytes.toString("utf8"));
}

export const standard = { laneClass: "standard" } as const;

const stock = profile.ramp;
if (!stock) throw new Error("Missing capacity ramp");
const { steadyMs, burstMs, startMembers, growth, bisect, maxSteps } = stock;
export const formal = { steadyMs, burstMs, startMembers, growth, bisect, maxSteps };
export const controlRamp = { ...formal, startMembers: 400, maxSteps: 1 };

/** Setup, drain, export and cleanup around the two measured arms. */
export const SCALE400_MARGIN_MS = 15 * 60_000;

/**
 * The diagnostic's deadline: control then isolated at the 400 step's planned windows, which the
 * capacity plan lengthens to the warm-sample floor (#2217), plus the margin. Derived from the same
 * plan the worker runs, so a change to the windows moves the deadline with it.
 */
export function scale400DeadlineMs() {
  const plan = stepPlan(profile, controlRamp, mixLoad(400, "reference"));
  return 2 * (profile.warmupMs + plan.steadyMs + plan.burstMs) + SCALE400_MARGIN_MS;
}

export const thresholds: Record<string, [number, BudgetResult["unit"]]> = {
  "warm-p95": [limits.warmP95Ms, "ms"],
  "warm-p99": [limits.warmP99Ms, "ms"],
  "cold-p95": [limits.coldP95Ms, "ms"],
  "cold-p99": [limits.coldP99Ms, "ms"],
  rejections: [limits.rejections, "count"],
  "cold-wait": [limits.coldWaitRatio, "ratio"],
  "lane-start-p95": [limits.laneStartP95Ms, "ms"],
  "lane-start-p99": [limits.laneStartP99Ms, "ms"],
  "model-first-delta": [limits.modelFirstDeltaP95Ms, "ms"],
  "model-throughput": [limits.modelThroughputLoss, "ratio"],
};

function formatBudgetTarget(limit: number, unit: BudgetResult["unit"]) {
  if (unit === "ratio") return `<= ${limit * 100}%`;
  return unit === "ms" ? `<= ${limit} ms` : `<= ${limit}`;
}

// brokenReason checks coverage, status and the two allowed null policies first.
export function compareWindow(rows: BudgetResult[]) {
  for (const row of rows) {
    const threshold = thresholds[row.id];
    if (!threshold || !Object.hasOwn(thresholds, row.id)) continue;
    const [limit, unit] = threshold;
    const target = formatBudgetTarget(limit, unit);
    same(row.unit, unit, "unit");
    same(row.target, target, "target");
    if (row.value === null) continue;
    requireEvidence(row.nullPolicy === undefined && Number.isFinite(row.value), "value");
    if (row.id === "cold-wait")
      requireEvidence(row.value >= 0 && row.value <= 1, "cold wait fraction");
    if (row.id.startsWith("lane-start-")) requireEvidence(row.value >= 0, "lane latency");
    if (unit === "count")
      requireEvidence(Number.isSafeInteger(row.value) && row.value >= 0, "count");
    same(row.status, row.value <= limit ? "PASS" : "MISS", "comparison");
  }
  same(
    rows.find((r) => r.id === "lane-start-p95")?.value === null,
    rows.find((r) => r.id === "lane-start-p99")?.value === null,
    "lane starts",
  );
}

export const phases = ["steady", "burst"] as const;
export const kinds = ["control", "isolated"] as const;
export const offers = mixLoad(400, "reference");
export type Window = NonNullable<Measurement["evidence"]>["control"]["steady"];
export type Phase = (typeof phases)[number];
export type ArmKind = (typeof kinds)[number];

export function count(n: number) {
  requireEvidence(Number.isSafeInteger(n) && n >= 0, "count");
  return n;
}

export function metric(n: number) {
  requireEvidence(Number.isFinite(n) && n >= 0, "metric");
  return n;
}

export function bounded<T>(operation: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Scale400 timeout")), ms);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
