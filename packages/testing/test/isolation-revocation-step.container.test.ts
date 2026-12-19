import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { RULES } from "../src/isolation-load/expectation.js";
import { capacityProfile } from "../src/isolation-load/profiles/index.js";
import type { RevocationResult } from "../src/isolation-load/revocation.js";
import { runRevocationStep } from "../src/isolation-load/run.js";

// The `capacity` profile's functional revocation step (coordinator rulings on the 4.3a gate round
// and on #2287): the step starts its own isolated arm with two replicas on this host, revokes the
// connector on replica 0 and expects the next isolated call on replica 1, whose catalog hints and
// periodic revalidation are dropped, to be refused within the grant epoch's bound (the profile's
// revocation budget). It needs the isolation profile (Linux, the dedicated Engine, the runtime
// image) and skips with the probe's reason without it; CI evidence mode fails instead.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";

describe.runIf(required && skip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    expect(skip).toBeNull();
  });
});

describe.skipIf(skip !== null)("the capacity round's revocation step", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it("refuses the sibling replica's next call within the epoch after a revocation", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "cap-revocation-step-"));
    dirs.push(outDir);
    const result = await runRevocationStep({ profile: capacityProfile, outDir });
    expect(RULES.revocationReplicas).toBe(2);
    expect(result.status).toBe("measured");
    if (result.status !== "measured") return;
    // the switch-off on replica 0 moved the epoch the sibling polls
    expect(result.epoch.after).not.toBe(result.epoch.before);
    // replica 1 refused, not merely failed, and within the bound
    expect(result.reason).toBe("refused");
    expect(result.latencyMs).not.toBeNull();
    expect(result.latencyMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      capacityProfile.budgets.revocationMs,
    );
    const written = JSON.parse(
      await readFile(join(outDir, "revocation.json"), "utf8"),
    ) as RevocationResult;
    expect(written).toEqual(result);
  });
});
