import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CapacityConfig } from "@capybara-hq/kernel";
import { startArm } from "../arm.js";
import {
  dockerUnavailable,
  probeIsolationProfile,
  productionProblem,
  publishedBeyondLoopback,
} from "../environment.js";
import { RULES } from "../expectation.js";
import { closeAfter, type Failure, noteFailure } from "../failed-steps.js";
import { startInfra } from "../infra.js";
import type { IsolationLoadProfile } from "../profile.js";
import type { RevocationResult } from "../revocation.js";
import { assertReferenceHost, probeRevocation } from "./probes.js";

export interface RevocationStepOptions {
  profile: IsolationLoadProfile;
  outDir: string;
  capacity?: CapacityConfig;
  referenceHost?: boolean;
  prodEnv?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}

/**
 * A `capacity` round's revocation step (coordinator ruling on the 4.3a gate round, 2026-12-19):
 * the capacity profile runs one replica, and the sibling-replica revocation gate needs two. This
 * starts the stack and an isolated arm with {@link RULES.revocationReplicas} replicas on the same
 * host, without load, and runs the same check as a two-replica run (revoke on one, the refusal on
 * the other within the epoch). Skipped only where the isolated arm cannot run at all, which a
 * formal round judges as a failed gate.
 */
export async function runRevocationStep(options: RevocationStepOptions): Promise<RevocationResult> {
  const log = options.log ?? (() => {});
  const probe = await probeIsolationProfile(options.env, options.platform);
  if (!probe.ok) return { status: "skipped", reason: probe.reason };
  const problem = await productionProblem(probe.profile, {
    ...(options.env && { env: options.env }),
    ...(options.prodEnv && { prodEnv: options.prodEnv }),
    strict: false,
  });
  if (problem) throw new Error(`Refusing to run: ${problem}`);
  if (options.referenceHost)
    await assertReferenceHost(options.env ?? process.env, probe.profile.engineSocket);
  const docker = dockerUnavailable();
  if (docker) return { status: "skipped", reason: docker };
  await mkdir(options.outDir, { recursive: true });
  log("Revocation step: the stack and an isolated arm with two replicas");
  const infra = await startInfra({ workDir: options.outDir, isolation: probe.profile });
  const failure: Failure = { failed: false };
  try {
    if (options.referenceHost) {
      const exposed = publishedBeyondLoopback([]);
      if (exposed.length > 0)
        throw new Error(`Refusing to run on a reference host: ${exposed.join("; ")}`);
    }
    const arm = await startArm({
      kind: "isolated",
      replicas: RULES.revocationReplicas,
      infra,
      workDir: options.outDir,
      capacity: { laneClass: "standard", ...options.capacity },
    });
    const armFailure: Failure = { failed: false };
    try {
      log("Checking revocation on the sibling replica");
      const result = await probeRevocation(arm, infra, 3 * options.profile.budgets.revocationMs);
      await writeFile(
        join(options.outDir, "revocation.json"),
        `${JSON.stringify(result, null, 2)}\n`,
      );
      return result;
    } catch (error) {
      noteFailure(armFailure, "The revocation arm", error);
      throw error;
    } finally {
      await closeAfter(armFailure, "The revocation arm", () => arm.close());
    }
  } catch (error) {
    noteFailure(failure, "The revocation step", error);
    throw error;
  } finally {
    await closeAfter(failure, "The revocation step", () => infra.stop());
  }
}
