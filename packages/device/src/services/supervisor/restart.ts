import { join } from "node:path";
import {
  isLocalRestartChallengeCurrent,
  type LocalRestartKernelFrame,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../../boot-id.js";
import { consentFilePath } from "../../consent/consent-store.js";
import { HOST_RECORD_DIR_NAME } from "../../logout-evidence.js";
import { withoutHostSweep } from "../host-launcher/sweep.js";
import { cancelRestartEvidence, recordRestartProbe } from "../restart-journal.js";
import { inspectRestartOccupancy } from "../restart-occupancy.js";
import type { SupervisorContext } from "./types.js";

export const RESTART_SERVICE = "local-agents.agents";
export type RestartProbe = Parameters<typeof recordRestartProbe>[1];
export type RestartOperation =
  | RestartProbe
  | Extract<LocalRestartKernelFrame, { type: "restart.cancel" }>;
export type RestartInput = Omit<Parameters<typeof recordRestartProbe>[0], "idle"> & {
  signal: AbortSignal;
  revision: number;
};

function idle(ctx: SupervisorContext, input: RestartInput, probe: RestartOperation) {
  const { o } = ctx;
  const { scope } = probe;
  const store = o.hostConsent?.store;
  if (!store || store.file !== consentFilePath(input.stateDir)) return false;
  const consent = store.readFile();
  return (
    o.restartInitialized?.() === true &&
    input.platform === "darwin" &&
    o.deviceDir === input.cred.dir &&
    o.machineId?.() === probe.machineId &&
    o.enrollment?.orgId === scope.orgId &&
    o.enrollment?.deviceId === scope.deviceId &&
    input.cred.orgId === scope.orgId &&
    input.cred.deviceId === scope.deviceId &&
    input.currentBootId !== undefined &&
    currentBootId() === input.currentBootId &&
    consent.hostServices &&
    consent.epoch === scope.epoch &&
    consent.revision === input.revision &&
    !ctx.running.has(RESTART_SERVICE) &&
    !ctx.starting.has(RESTART_SERVICE) &&
    !ctx.startCtl.has(RESTART_SERVICE) &&
    !ctx.recoveringLaunches.size
  );
}

/** A competing service operation or host sweep always wins. The final check
 * and journal write are synchronous, with no queued work admitted between them. */
export async function recordSupervisedRestart(
  ctx: SupervisorContext,
  input: RestartInput,
  probe: RestartOperation,
  service: AbortSignal,
) {
  try {
    const dir = join(input.stateDir, HOST_RECORD_DIR_NAME);
    return await withoutHostSweep(dir, async (sweep) => {
      const signal = AbortSignal.any([input.signal, service, sweep]);
      const current = () => !signal.aborted && input.current() === true && idle(ctx, input, probe);
      if (!current()) return false;
      if (probe.type === "restart.cancel") {
        return cancelRestartEvidence({
          stateDir: input.stateDir,
          cred: input.cred,
          platform: input.platform,
          scope: probe.scope,
          nonBlocking: true,
          now: input.now ?? Date.now,
          current,
        });
      }
      if (!isLocalRestartChallengeCurrent(probe, (input.now ?? Date.now)())) return false;
      const unchanged =
        probe.phase === "prepare"
          ? await inspectRestartOccupancy(
              {
                platform: input.platform,
                phase: "prepare",
                stateDir: input.stateDir,
                deviceDir: ctx.o.deviceDir,
                currentBootId: input.currentBootId,
                expected: { ...probe.work, machineId: probe.machineId, bootId: probe.bootId },
              },
              signal,
            )
          : () => true;
      if (!unchanged || !current()) return false;
      return recordRestartProbe({ ...input, current, idle: unchanged }, probe);
    });
  } catch {
    return false;
  }
}
