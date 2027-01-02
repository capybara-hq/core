import { join } from "node:path";
import {
  isLocalRestartChallengeCurrent,
  type LocalRestartKernelFrame,
} from "@capybara-hq/plugin-sdk";
import { currentBootId, readBootId } from "../../boot-id.js";
import { consentFilePath } from "../../consent/consent-store.js";
import { HOST_RECORD_DIR_NAME } from "../../logout-evidence.js";
import { withStateLock } from "../../state.js";
import { withoutHostSweep } from "../host-launcher/sweep.js";
import { inspectRestartEvidence, type RestartCandidate } from "../restart-evidence.js";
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
  hintedIdentity?: string;
};

function idle(ctx: SupervisorContext, input: RestartInput, probe: HintIdentity) {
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
    !ctx.running.size &&
    !ctx.starting.size &&
    !ctx.startCtl.size &&
    !ctx.recoveringLaunches.size
  );
}

export type HintIdentity = {
  machineId: string;
  scope: { epoch: string; orgId: string; deviceId: string };
};
export async function supervisedRestartHint(
  ctx: SupervisorContext,
  input: RestartInput,
  identity: HintIdentity,
) {
  let candidate: RestartCandidate | undefined;
  await withoutHostSweep(join(input.stateDir, HOST_RECORD_DIR_NAME), async (signal) => {
    return withStateLock(
      input.stateDir,
      () => {
        if (
          signal.aborted ||
          !input.current() ||
          !idle(ctx, input, identity) ||
          readBootId() !== input.currentBootId
        )
          return false;
        candidate = inspectRestartEvidence({ ...input, deviceDir: ctx.o.deviceDir });
        return true;
      },
      { waitMs: 0 },
    );
  });
  if (candidate?.machineId === identity.machineId) return candidate;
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
      if (readBootId() !== input.currentBootId) return false;
      const unchanged =
        probe.phase === "finish"
          ? () => true
          : await inspectRestartOccupancy(
              {
                ...input,
                deviceDir: ctx.o.deviceDir,
                ...(probe.phase === "prepare" && {
                  expected: { ...probe.work, machineId: probe.machineId, bootId: probe.bootId },
                }),
              },
              signal,
            );
      if (!unchanged || !current() || readBootId() !== input.currentBootId) return false;
      return recordRestartProbe({ ...input, current, idle: unchanged }, probe);
    });
  } catch {
    return false;
  }
}

type Cancellation = {
  probe: Extract<RestartOperation, { type: "restart.cancel" }>;
  input: RestartInput;
  resolve: (ok: boolean) => void;
};

function connected(input: RestartInput) {
  try {
    return !input.signal.aborted && input.current() === true;
  } catch {
    return false;
  }
}

/** A one-way cancellation has no retry acknowledgment. Keep at most one
 * matching successor while the current probe holds the host sweep. */
export class RestartRead {
  readonly ctl = new AbortController();
  private pending?: Cancellation;

  constructor(
    private input: RestartInput,
    private probe: RestartOperation,
  ) {}

  queue(input: RestartInput, probe: RestartOperation) {
    if (
      probe.type !== "restart.cancel" ||
      this.ctl.signal.aborted ||
      this.probe.machineId !== probe.machineId ||
      JSON.stringify(this.probe.scope) !== JSON.stringify(probe.scope) ||
      !connected(input) ||
      (this.probe.type === "restart.cancel" && connected(this.input)) ||
      (this.pending && connected(this.pending.input))
    )
      return false;
    this.pending?.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.pending = { input, probe, resolve };
    });
  }

  get hasPending() {
    return this.pending !== undefined;
  }

  async drainOne(ctx: SupervisorContext) {
    if (!this.pending) return false;
    const { input, probe, resolve } = this.pending;
    delete this.pending;
    if (!connected(input)) {
      resolve(false);
      return false;
    }
    // A failed sync may have published the cancellation. Suppress the
    // earlier proof unless we know the request was dropped before entry.
    this.input = input;
    this.probe = probe;
    resolve(await recordSupervisedRestart(ctx, input, probe, this.ctl.signal));
    return true;
  }

  close() {
    this.pending?.resolve(false);
    delete this.pending;
  }
}
