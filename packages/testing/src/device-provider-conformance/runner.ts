import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  assertDeviceProviderDeclarations,
  type OperationRules,
  parseExecResult,
  rootsOf,
} from "@capybara-hq/plugin-sdk";
import { afterAll, describe, it } from "vitest";
import { allowlistCases } from "./allowlist-cases.js";
import { commandLifecycleCases } from "./command-lifecycle-cases.js";
import { execCases } from "./exec-cases.js";
import { checkedProvider, newTag, signal } from "./helpers.js";
import { e2bMetadata, isolationCases } from "./isolation-cases.js";
import {
  type Case,
  type CaseEnv,
  CONVERSATION_ID,
  type ConformanceOutcome,
  type DeviceProviderConformanceOptions,
  E2B_RESIDUAL,
  POLICY_FIXTURE_SKIP,
  SkipCase,
  WAIT_MS,
} from "./types.js";

const cases: Case[] = [
  ...isolationCases,
  ...execCases,
  ...commandLifecycleCases,
  ...allowlistCases,
];

/** The names of the bypass probes (the cases flagged `bypass`), in suite order. */
export const DEVICE_PROVIDER_BYPASS_PROBES: readonly string[] = Object.freeze(
  cases.filter((c) => c.bypass).map((c) => c.name),
);

/** Snapshot the harness profile before any provider is constructed. */
function runEnv(opts: DeviceProviderConformanceOptions): CaseEnv {
  assert(opts.declarations, "harness error: expected declarations are required");
  const declarations = assertDeviceProviderDeclarations(opts.declarations);
  assert(
    !(declarations.owner && opts.writeRoots === "instance"),
    'an owner provider only gets scoped write roots, never "instance"',
  );
  if (opts.e2b !== undefined) {
    assert(
      !declarations.owner &&
        !declarations.privateHosts &&
        declarations.egressAllowlist &&
        !declarations.outsideSandbox &&
        !declarations.hostServices &&
        !opts.policyFixture &&
        !opts.metadataTarget &&
        opts.writeRoots !== "scoped" &&
        typeof opts.makeGone === "function" &&
        typeof opts.e2b.assertPaused === "function" &&
        typeof opts.e2b.reportResidual === "function",
      "harness error: E2B requires its strict instance profile, makeGone and independent pause and residual controls",
    );
  }
  const allowance = opts.cutAllowanceMs;
  assert(
    allowance === undefined ||
      (Number.isFinite(allowance) && allowance >= 0 && allowance <= WAIT_MS),
    `harness error: cutAllowanceMs must be from 0 to ${WAIT_MS} ms, got ${allowance}`,
  );
  const mode = declarations.owner ? "scoped" : (opts.writeRoots ?? "instance");
  return { declarations, opts: { ...opts }, mode };
}

/** Why `c` does not run, or null. */
function skipReason(c: Case, env: CaseEnv): string | null {
  const own = c.skip?.(env) ?? null;
  if (own !== null) return own;
  return c.bypass && env.opts.policyFixture ? POLICY_FIXTURE_SKIP : null;
}

async function runCase(c: Case, env: CaseEnv): Promise<void> {
  const provider = checkedProvider(env);
  if ("runLifecycle" in c) return c.runLifecycle(env, provider);
  const { h: returned, dispose } = await env.opts.handle(provider, {
    rules: {
      // the roots are known only once the instance exists; the cases send their own write roots
      writeRoots: env.mode === "instance" ? "instance" : [],
      privateHosts: [],
      publicNetwork: "open",
    },
  });
  try {
    const h = { ...returned, networkFence: { token: 1 } };
    const roots = rootsOf(h);
    const writeRoot = posix.join(roots.workspace, "conformance-root");
    const scratch =
      env.mode === "instance"
        ? posix.join(roots.tmp, `conformance-${randomUUID().slice(0, 8)}`)
        : posix.join(writeRoot, `scratch-${randomUUID().slice(0, 8)}`);
    const rules = (extra: Partial<OperationRules> = {}): OperationRules => ({
      writeRoots: env.mode === "instance" ? "instance" : [writeRoot],
      privateHosts: [],
      publicNetwork: "open",
      ...extra,
    });
    const request = (command: string, extra?: Partial<OperationRules>, tag = newTag()) => ({
      command,
      timeoutMs: WAIT_MS,
      maxOutputBytes: 65_536,
      tag,
      actor: { accountId: "conformance", conversationId: CONVERSATION_ID },
      rules: rules(extra),
    });
    await c.run({
      ...env,
      provider,
      h,
      writeRoot,
      scratch,
      rules,
      request,
      exec: async (command, extra) =>
        parseExecResult(await provider.exec(h, request(command, extra), signal())),
    });
  } finally {
    await dispose();
  }
}

/** One execution path for both registration and collection, including runtime-only skips. */
async function runApplicableCase(c: Case, env: CaseEnv): Promise<string | null> {
  const reason = skipReason(c, env);
  if (reason !== null) return reason;
  try {
    await runCase(c, env);
    return null;
  } catch (e) {
    if (e instanceof SkipCase) return e.message;
    throw e;
  }
}

/** @internal Build the per-case skip assertion before registering any tests. */
export function checkExpectedSkips(
  names: readonly string[],
  expected: readonly { name: string; reason: string }[],
) {
  const reasons = new Map<string, string>();
  for (const { name, reason } of expected) {
    assert(names.includes(name), `unknown or inapplicable expected skip: ${name}`);
    assert(!reasons.has(name), `duplicate expected skip: ${name}`);
    assert(reason.trim(), `missing expected skip reason: ${name}`);
    reasons.set(name, reason);
  }
  return (name: string, actual: string | null) => {
    const wanted = reasons.get(name) ?? null;
    assert.equal(
      actual,
      wanted,
      `${name}: expected ${wanted ?? "to run"}, got ${actual ?? "a passing run"}`,
    );
  };
}

/**
 * Registers applicable cases only. An environment skip fails unless its exact name and reason
 * appear in `expectedSkips`. Every expected skip must occur. Derive this list from independent
 * job gates, never from the provider or an earlier run. Default: no skips.
 * The E2B harness checks its metadata residual in a separate hook, calls `reportResidual`
 * on the expected response and fails the suite on any deviation.
 */
export function runDeviceProviderConformance(
  opts: DeviceProviderConformanceOptions,
  expectedSkips: readonly { name: string; reason: string }[] = [],
): void {
  const env = runEnv(opts);
  const applicable = cases.filter((c) => c !== e2bMetadata && c.applies?.(env) !== false);
  const check = checkExpectedSkips(
    applicable.map((c) => c.name),
    expectedSkips,
  );
  describe(opts.name ?? "device-provider@2 conformance", () => {
    // A failing hook fails the suite. An expected residual adds no pass or skip to the total.
    if (env.opts.e2b) {
      const e2b = env.opts.e2b;
      afterAll(async () => {
        await runCase(e2bMetadata, env);
        await e2b.reportResidual(E2B_RESIDUAL);
      });
    }
    for (const c of applicable) {
      it(c.name, async (ctx) => {
        const reason = await runApplicableCase(c, env);
        check(c.name, reason);
        if (reason !== null) ctx.skip(reason);
      });
    }
  });
}

/**
 * Runs every case outside the test runner, one after another, and reports the results in suite
 * order. The E2B exception appears only in `residuals` on the expected response and in `failed`
 * otherwise. A collector reads that list directly instead of receiving the registration callback.
 */
export async function collectFailures(
  opts: DeviceProviderConformanceOptions,
): Promise<ConformanceOutcome> {
  const outcome: ConformanceOutcome = {
    residuals: [],
    passed: [],
    failed: [],
    skipped: [],
    inapplicable: [],
  };
  const env = runEnv(opts);
  for (const c of cases) {
    if (c.applies?.(env) === false) {
      outcome.inapplicable.push(c.name);
      continue;
    }
    try {
      if (c === e2bMetadata) {
        await runCase(c, env);
        outcome.residuals.push(c.name);
        continue;
      }
      const reason = await runApplicableCase(c, env);
      if (reason === null) outcome.passed.push(c.name);
      else outcome.skipped.push({ name: c.name, reason });
    } catch (error) {
      outcome.failed.push({ name: c.name, error });
    }
  }
  return outcome;
}
