import type { KernelConfig } from "../../config/schema.js";
import type { KernelLogger } from "../../log.js";
import {
  type AttestAnswer,
  deviceEngineEnrollmentRefusal,
} from "../../sandbox/device-engine-pairing/attest-answer.js";
import { DeviceEnginePairingModule } from "../../sandbox/device-engine-pairing/device-engine-pairing.module.js";
import { DeviceEnginePairings } from "../../sandbox/device-engine-pairing/pairings.js";
import { DeviceEngineRoutes } from "../../sandbox/device-engine-pairing/routes.js";
import { asPlatform } from "../database/org-scope.js";
import { openKernelCli } from "./kernel-cli.module.js";

/** What `capybara device-engine enroll` and `capybara doctor isolation` show: never a tag or ID. */
export interface DeviceEnginePairingState {
  enrolled: boolean;
  mode?: "paired" | "device-only";
  generation?: number;
  enrolledBy?: "system" | "operator";
  enrolledAt?: string;
  /** Whether the record's deployment equals this kernel's `deployment.id`. */
  deploymentMatches?: boolean;
  /** The Docker devices (deleted ones included) and the orgs they are in. */
  devices: number;
  orgs: number;
}

/** The measured facts of one attest, for the operator; the tag is reduced to a comparison. */
export interface DeviceEngineMeasurement {
  mode: "paired" | "device-only";
  deploymentMatches: boolean;
  /** Whether the measured Engine is the enrolled one (unknown with no record). */
  sameEngine: boolean | undefined;
  seccomp: boolean;
  apparmor: boolean;
  cgroupV2: boolean;
  runsc: boolean;
  peerDistinct: boolean;
  peerSharedRunsc?: true;
  images: { sandbox: boolean; egress: boolean };
  /** The guard runs with the test-only source opt-out: every kernel route refuses it. */
  allowMissingSourceForTests: boolean;
}

export interface DeviceEngineCli {
  state(): Promise<DeviceEnginePairingState>;
  /** Attests once through sandbox-proxy and the guard (from inside a kernel container). */
  measure(signal: AbortSignal): Promise<DeviceEngineMeasurement>;
  /** Consumes the candidate and rechecks it under the enrollment lock before writing. */
  enroll(): Promise<DeviceEnginePairingState>;
  close(): Promise<void>;
}

/**
 * The PostgreSQL and Redis context of `capybara device-engine enroll` (the deployment lock needs
 * Redis) over `config`. No HTTP route enrolls: this CLI, run inside a kernel container, is the only
 * human path.
 */
export async function openDeviceEngineCli(
  config: KernelConfig,
  opts: { logger: KernelLogger },
): Promise<DeviceEngineCli> {
  const app = await openKernelCli(config, {
    logger: opts.logger,
    modules: [DeviceEnginePairingModule],
  });
  const pairings = app.get(DeviceEnginePairings);
  const routes = app.get(DeviceEngineRoutes);
  let measured: AttestAnswer | undefined;
  let attempt = 0;
  const deploymentId = config.deployment.id;
  const state = () =>
    asPlatform("device engine pairing state for the CLI", async () => {
      const row = await pairings.read();
      const count = await pairings.dockerDeviceCount();
      return {
        enrolled: row !== undefined,
        ...(row && {
          mode: row.mode,
          generation: row.generation,
          enrolledBy: row.enrolled_by,
          enrolledAt: new Date(row.enrolled_at).toISOString(),
          deploymentMatches: row.deployment_id === deploymentId,
        }),
        ...count,
      } satisfies DeviceEnginePairingState;
    });
  return {
    state,
    async measure(signal) {
      measured = undefined;
      const current = ++attempt;
      const answer = await routes.measure(signal);
      const row = await asPlatform("device engine pairing for the CLI", () => pairings.read());
      signal.throwIfAborted();
      if (current !== attempt) throw new Error("Another measurement superseded this one");
      measured = answer;
      return {
        mode: answer.mode,
        deploymentMatches: answer.deploymentId === deploymentId,
        sameEngine: row ? row.engine_tag === answer.engineTag : undefined,
        seccomp: answer.seccomp,
        apparmor: answer.apparmor,
        cgroupV2: answer.cgroupV2,
        runsc: answer.runsc,
        peerDistinct: answer.peerDistinct,
        ...(answer.peerSharedRunsc && { peerSharedRunsc: true as const }),
        images: answer.images,
        allowMissingSourceForTests: answer.allowMissingSourceForTests,
      };
    },
    async enroll() {
      if (!measured) throw new Error("Measure the Engine before enrolling it");
      if (!deploymentId) throw new Error("deployment.id (CAPYBARA_DEPLOYMENT_ID) is not set");
      const answer = measured;
      measured = undefined;
      // The CLI's own check, not only the command's: production wiring has no test-source seam,
      // so no path enrolls a guard that accepts requests without HAProxy's source header.
      if (answer.allowMissingSourceForTests)
        throw new Error(
          "The guard runs with DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS (tests only); remove it and restart the guard before enrolling",
        );
      if (answer.deploymentId !== deploymentId || deviceEngineEnrollmentRefusal(answer))
        throw new Error("The measured Engine does not meet the enrollment requirements");
      await asPlatform("device engine re-enrollment by the operator", () =>
        pairings.reenroll(answer, deploymentId),
      );
      return state();
    },
    close: () => app.close().catch(() => {}),
  };
}
