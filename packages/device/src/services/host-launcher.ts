import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Writable } from "node:stream";
import { currentBootId } from "../boot-id.js";
import { HostContainment } from "./host-containment.js";
import { guardFrozenLeader, lifelineImport, REAPER_SOURCE } from "./host-launcher/guards.js";
import { LOGIN_ENV_TIMEOUT_MS, loginEnvironment, parseEnvZero } from "./host-launcher/login-env.js";
import {
  hostSessions,
  parseLinuxHostRow,
  processRow,
  readProcessTable,
  readSweepProcesses,
} from "./host-launcher/process-scan.js";
import {
  type HostLaunchState,
  reapHostGroup,
  signalProcessGroup,
  verifyAndConfirmHostExit,
} from "./host-launcher/reap.js";
import {
  HOST_GROUP_GRACE_MS,
  HOST_NETWORK_KEY,
  HOST_SCAN_TIMEOUT_MS,
  HOST_SERVICE_TOKEN_ENV,
  type HostProcessRecord,
  type HostScanOptions,
  type HostServiceLauncherOptions,
  OUTPUT_TAIL,
  recordHostProcess,
  type SweepOptions,
  type SweepProcess,
} from "./host-launcher/records.js";
import {
  HOST_SWEEP_PENDING_MESSAGE,
  sweepHostLeftovers,
  sweptHostLauncher,
} from "./host-launcher/sweep.js";
import * as observation from "./host-observation.js";
import type { ServiceLaunch, ServiceLauncher, ServiceProcess } from "./supervisor.js";

export {
  guardFrozenLeader,
  HOST_GROUP_GRACE_MS,
  HOST_NETWORK_KEY,
  HOST_SCAN_TIMEOUT_MS,
  HOST_SERVICE_TOKEN_ENV,
  HOST_SWEEP_PENDING_MESSAGE,
  type HostProcessRecord,
  type HostScanOptions,
  type HostServiceLauncherOptions,
  hostSessions,
  LOGIN_ENV_TIMEOUT_MS,
  lifelineImport,
  loginEnvironment,
  parseEnvZero,
  parseLinuxHostRow,
  REAPER_SOURCE,
  readProcessTable,
  readSweepProcesses,
  recordHostProcess,
  type SweepOptions,
  type SweepProcess,
  sweepHostLeftovers,
  sweptHostLauncher,
};

/**
 * Only the supervisor launches owner-approved code ({@link HostConsent}). The service runs
 * outside the sandbox with the owner's login PATH, HOME and network, in its state directory.
 * The supervisor supplies its socket and directories. Requests cannot supply environment.
 *
 * Stop a proven sole leader while frozen to prevent forks. Otherwise terminate the whole
 * group with SIGTERM and then SIGKILL after grace, even if its leader already exited.
 * The placement remains owed through verified exit. On parent death the fd 3 lifeline
 * guard ends the group. Persist pid, group, start time, entry and token before release
 * so {@link sweepHostLeftovers} can find survivors on the next program start.
 */
export function hostServiceLauncher(o: HostServiceLauncherOptions): ServiceLauncher {
  const groupGraceMs = o.groupGraceMs ?? HOST_GROUP_GRACE_MS;
  const containment = o.containment ?? new HostContainment();
  return {
    async networkKey() {
      return HOST_NETWORK_KEY;
    },
    async launch(req: ServiceLaunch, signal: AbortSignal): Promise<ServiceProcess> {
      signal.throwIfAborted();
      const login = await o.loginEnv();
      signal.throwIfAborted();
      const [command, ...args] = req.argv;
      if (command === undefined) throw new Error(`The host service ${req.name} has no command`);
      const entry = args[0];
      // proves at the next start that a process left running belongs to this launch
      const token = randomBytes(16).toString("hex");
      // the guard runs first: a node option, set here, never from the request
      const observe = observation.enabled(req, req.localObservationPlacementId);
      const read = observation.enabled(req, req.localReadPlacementId);
      const guard = lifelineImport(o.lifelineGraceMs ?? groupGraceMs, token, observe, read);
      req.verifyBeforeSpawn?.();
      if (req.hostLifecycle && !o.recordDir)
        throw Error("Missing durable host registration directory");
      req.hostLifecycle?.begin(token);
      const child = (() => {
        try {
          signal.throwIfAborted();
          req.verifyBeforeSpawn?.();
          return spawn(command, [guard, ...args], {
            cwd: req.cwd,
            // A login preload must never run before the registration gate.
            env: {
              ...observation.nodeEnv(login, req, observe || read),
              [HOST_SERVICE_TOKEN_ENV]: token,
            },
            stdio: observation.stdio(observe, read),
            detached: true,
          });
        } catch (error) {
          req.hostLifecycle?.confirmExit(req.name, token);
          throw error;
        }
      })();
      const lifeline = child.stdio[3] as Writable | undefined;
      lifeline?.on("error", () => {});
      const localObservation = observation.pipe(child, 4);
      const localSessionRead = read ? observation.pipe(child, 5) : undefined;
      const state: HostLaunchState = {
        registered: undefined,
        releaseAttempted: false,
        released: false,
        quiesced: false,
      };
      let tail = "";
      const keep = (chunk: Buffer) => {
        tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      const exited = new Promise<{ code: number | null }>((resolve) => {
        child.once("exit", (code) => resolve({ code }));
        // a spawn that failed (a missing runtime) emits error and no exit
        child.once("error", (error) => {
          keep(Buffer.from(String(error.message)));
          if (child.pid === undefined) resolve({ code: null });
        });
      });
      o.onSpawn?.(child);
      const pgid = child.pid;
      const signalGroup = (sig: NodeJS.Signals | 0): boolean => signalProcessGroup(pgid, sig);
      let reaping: Promise<void> | undefined;
      const reapGroup = (graceMs: number): Promise<void> => {
        reaping ??= reapHostGroup({
          child,
          state,
          req,
          o,
          containment,
          token,
          graceMs,
          signalGroup,
          exited,
        });
        return reaping;
      };
      const ended = exited.then(async (result) => {
        await reapGroup(groupGraceMs);
        await verifyAndConfirmHostExit({ child, state, req, o, containment, token });
        return result;
      });
      void ended.catch(() => {});
      try {
        const row = child.pid && processRow(child.pid);
        if (!lifeline || !row || row.pgid !== child.pid || entry === undefined)
          throw Error("Missing host launch identity");
        // Persist uncertainty before release, so even a failed observation write or
        // a crash during stop leaves an explicit veto on same-boot recovery.
        const bootId = currentBootId();
        const group = o.recordDir ? containment.select(row.pid, token) : undefined;
        const rec: HostProcessRecord = {
          ...(group ? { group, containment: "cgroup" } : { containment: "process-group" }),
          pid: row.pid,
          pgid: row.pgid,
          startMs: row.startMs,
          entry,
          token,
          observation: "pending",
          ...(bootId && { bootId }),
        };
        try {
          if (o.recordDir) recordHostProcess(o.recordDir, req.name, rec);
        } catch (error) {
          if (group) containment.groups.release(group, token);
          throw error;
        }
        state.registered = rec;
        signal.throwIfAborted();
        req.verifyBeforeSpawn?.();
        state.releaseAttempted = true;
        lifeline.write("G");
        state.released = true;
      } catch (error) {
        // Once a write was attempted its delivery may be uncertain.
        signalGroup("SIGKILL");
        await ended.catch(() => {});
        if (!state.registered) req.hostLifecycle?.confirmExit(req.name, token);
        throw Error(
          `Cannot record the host service ${req.name}'s process: ${(error as Error).message}`,
        );
      }
      return {
        ...(localObservation && { localObservation }),
        ...(localSessionRead && { localSessionRead }),
        exited: ended,
        async stop(graceMs) {
          await reapGroup(graceMs);
          await ended;
        },
        output: () => tail,
      };
    },
  };
}
