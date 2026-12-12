import type { IncomingMessage } from "node:http";
import {
  DEVICE_CLOSE_PROVIDER_OFF,
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceSettings,
} from "@capybara-hq/plugin-sdk/device-protocol";
import WebSocket from "ws";
import { currentBootId } from "./boot-id.js";
import {
  backoffMs,
  type Connection,
  DELETED_MESSAGE,
  DISCONNECTED_MESSAGE,
  outdatedMessage,
  REPLACED_MESSAGE,
} from "./client.js";
import { type ConsentLanguage, consentLanguage } from "./consent/texts.js";
import type { LiveStatus } from "./control/protocol.js";
import { type OwnedStop, type StagedDevice, unconfirmedStops } from "./staged-device.js";
import {
  drainStagedSession,
  type StagedSessionState,
  serveStagedSession,
  stagedSessionIdentity,
} from "./staged-session.js";
import type { Credential } from "./state.js";

/** Printed when the machine credential changed under a running program. */
export const CREDENTIAL_CHANGED_MESSAGE =
  "The machine credential changed (a new login). Restarting with the new one.";

/** Printed when the deployment stopped this program without naming a reason (no close code). */
export const KERNEL_STOPPED_MESSAGE =
  "The deployment stopped this machine's connection. Start capybara-device again to reconnect.";

/**
 * Said when the deployment turned off the provider serving this machine (close code 4004): on
 * stderr, in `commands.log` and as the offline reason `status` shows, in the owner's language.
 */
export const PROVIDER_OFF_MESSAGE: Record<ConsentLanguage, string> = {
  en: "The organization has turned off the plugin that connects this computer (device-local). Host services were stopped. Ask an org admin to turn it back on; this computer reconnects by itself.",
  zh: "组织关闭了连接这台电脑的插件（device-local），主机服务已停止。请联系组织管理员重新打开；这台电脑会自动重连。",
};

/** How long a stop (`capybara-device stop`, a signal) waits for the owned work to be stopped. */
export const STOP_CANCEL_TIMEOUT_MS = 10_000;

export interface StagedConnectOptions {
  err?: (line: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  programVersion?: string;
  home?: string;
  /** The host's OS boot identity in each hello (default: read once from the OS); null leaves it out. */
  bootId?: string | null;
  stableMs?: number;
  livenessMs?: number;
  closeTimeoutMs?: number;
  /** How often the consent file is read besides its change notifications (default 2 s). */
  consentPollMs?: number;
  /** The language of the lines said to the owner (default: the environment's). */
  lang?: ConsentLanguage;
  /** Applies the settings the deployment sends (`settings`: keep awake). */
  onSettings?: (settings: DeviceSettings) => void;
  /**
   * The machine credential now, read only before each reconnect, never while a socket is open
   * (default: the one the program started with). A different credential discards the old one's
   * session state, held answers included, stops the old credential's work and ends the program
   * with exit 1, so the service manager (or the owner) starts it again with the new credential.
   */
  credential?: () => Credential | undefined;
  /**
   * The connection state for the local control socket: online once a socket opened, offline with
   * the reason after it failed or closed, draining (for good) once a drain began.
   */
  onState?: (s: { connection: LiveStatus["connection"]; reason?: string }) => void;
}

type SessionEnd = { exit: number; message?: string } | { reconnect: true };

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * Connects a staged (protocol 7, `capybara-device/7`) program and serves it until told to stop
 * (permission activation W3-M), with protocol 2's lifetime rules (`connect`): backoff, liveness,
 * 401 / 426 / replaced / revoked endings, and the kernel's `stop` frame. Each socket is served by
 * {@link serveStagedSession} with the credential's one session state ({@link StagedDevice.states},
 * grace from the credential), the binder and the owner's records; a machine stop exact-stops the
 * owned work before it is answered; a drain refuses new admissions and ends once the requests and
 * everything the bound backend owns settled.
 */
export function connectStaged(device: StagedDevice, opts: StagedConnectOptions = {}): Connection {
  const err = opts.err ?? ((l: string) => console.error(l));
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const stableMs = opts.stableMs ?? 10_000;
  const livenessMs = opts.livenessMs ?? 60_000;
  const closeTimeoutMs = opts.closeTimeoutMs ?? 2000;
  const consentPollMs = opts.consentPollMs ?? 2000;
  const lang = opts.lang ?? consentLanguage();
  const bootId = opts.bootId === undefined ? currentBootId() : (opts.bootId ?? undefined);
  const started = device.cred;
  const identity = stagedSessionIdentity(started);

  const lifetime = new AbortController();
  let ws: WebSocket | undefined;
  let stopping = false;
  let draining = false;
  let exitAfterStop: { exit: number; message?: string } | undefined;
  /** The kernel sent `stop` (reason `stop`): the program ends at the next close. */
  let kernelStopped = false;
  let kernelStopTimer: ReturnType<typeof setTimeout> | undefined;
  /** The provider-off line was said since the last connection that got ready. */
  let providerOffSaid = false;
  let session: ((end: SessionEnd) => void) | undefined;
  let state: StagedSessionState = device.states.for(started);

  /** Reports the connection state; a drain is final, so later socket changes are not reported. */
  const setState = (connection: LiveStatus["connection"], reason?: string): void => {
    if (draining && connection !== "draining") return;
    try {
      opts.onState?.({ connection, ...(reason !== undefined && { reason }) });
    } catch {
      // an observer never affects the connection
    }
  };

  const endSession = (end: SessionEnd): void => {
    const s = session;
    session = undefined;
    s?.(end);
  };
  /** Writes the provider-off line to the command log (best effort). */
  const logProviderOff = (message: string): void => {
    try {
      device.owner.log?.append({
        time: new Date().toISOString(),
        op: "provider-off",
        tag: null,
        actor: null,
        exitCode: null,
        detail: message,
      });
    } catch {
      // the local log never affects the connection
    }
  };
  const halt = (): void => {
    stopping = true;
    lifetime.abort();
  };
  const closeSocket = (sock: WebSocket | undefined): void => {
    if (!sock) return;
    sock.close(1000);
    setTimeout(() => sock.terminate(), closeTimeoutMs).unref();
  };
  const finish = (end: { exit: number; message?: string }): void => {
    exitAfterStop = end;
    halt();
    const sock = ws;
    if (sock && sock.readyState === WebSocket.OPEN) closeSocket(sock);
    else endSession(end);
  };

  /**
   * Exact-stops everything the program owns, bounded: what has not settled by then is logged by
   * operation id (it stays owned, `cancel-pending`). Every end of the program goes through it once.
   */
  let cancelling: Promise<OwnedStop[]> | undefined;
  const stopOwned = (signal?: AbortSignal): Promise<OwnedStop[]> => {
    state.draining = true;
    cancelling ??= device
      .cancelOwners(
        signal
          ? AbortSignal.any([signal, AbortSignal.timeout(STOP_CANCEL_TIMEOUT_MS)])
          : AbortSignal.timeout(STOP_CANCEL_TIMEOUT_MS),
      )
      .catch((): OwnedStop[] => [])
      .then((stops) => {
        const pending = unconfirmedStops(stops);
        if (pending.length > 0)
          err(
            `${pending.length} operation(s) still stopping after the stop request: ` +
              `${pending.map((p) => p.operationId).join(", ")}. They may keep running; check them on this machine.`,
          );
        return pending;
      });
    return cancelling;
  };

  /**
   * A drained program still holding answers for a socket waits until a ready socket took them,
   * at most the credential's grace (protocol 2's drain does the same).
   */
  const heldAnswersDelivered = async (): Promise<void> => {
    const deadline = Date.now() + state.graceMs;
    for (;;) {
      const now = Date.now();
      for (const [id, p] of state.pending) if (p.expires <= now) state.pending.delete(id);
      if (state.pending.size === 0 || now >= deadline || lifetime.signal.aborted) return;
      await defaultSleep(Math.min(100, deadline - now), lifetime.signal);
    }
  };

  const machine = {
    create: (signal: AbortSignal) => device.create(signal),
    stop: async (_reason: "revoked" | "deleted", signal: AbortSignal) => {
      // the machine is going away: nothing new is admitted, the owned work is stopped exactly
      const pending = await stopOwned(signal);
      if (pending.length > 0)
        throw new Error(
          `The machine stopped admitting work, but ${pending.length} operation(s) are still ` +
            `stopping: ${pending.map((p) => p.operationId).join(", ")}`,
        );
    },
    stopped: (reason: "revoked" | "deleted") =>
      finish({
        exit: 0,
        message: reason === "revoked" ? DISCONNECTED_MESSAGE : DELETED_MESSAGE,
      }),
    // the envelope's `stop`: the kernel asks for a drain (then exit 0) or an immediate stop
    kernelStop: (reason: "drain" | "stop") => (reason === "drain" ? drain() : kernelStop()),
    settings: (settings: DeviceSettings) => {
      try {
        opts.onSettings?.(settings);
      } catch {
        // a setting never affects the connection
      }
    },
  };

  let attempt = 0;
  let lastReport: string | undefined;
  let lastReportAt: number | undefined;
  const reportFailure = (why: string): void => {
    const t = Date.now();
    if (why === lastReport && lastReportAt !== undefined && t - lastReportAt < 60_000) return;
    lastReport = why;
    lastReportAt = t;
    err(`${why} Retrying.`);
  };

  const runSession = (cred: Credential): Promise<SessionEnd> =>
    new Promise<SessionEnd>((resolveSession) => {
      session = resolveSession;
      const sock = new WebSocket(cred.connectUrl, {
        headers: {
          Authorization: `Bearer ${cred.credential}`,
          "X-Capybara-Device-Protocol": DEVICE_DIAL_IN_PROTOCOL,
        },
      });
      ws = sock;
      let liveness: ReturnType<typeof setTimeout> | undefined;
      let stable: ReturnType<typeof setTimeout> | undefined;
      let consentWatch: { close(): void } | undefined;
      let keysWatch: { close(): void } | undefined;
      // signatures refused outside an operation (a host start, a service's verify) are reported
      // on this connection for the kernel's audit
      let refusals: (() => void) | undefined;
      let served: ReturnType<typeof serveStagedSession> | undefined;
      let opened = false;
      let answered = false;
      // why this socket failed, for the offline state its close reports
      let failure: string | undefined;
      const heard = (): void => {
        clearTimeout(liveness);
        liveness = setTimeout(() => sock.terminate(), livenessMs);
      };
      sock.on("ping", heard);
      sock.on("message", heard);
      sock.on("open", () => {
        opened = true;
        setState("online");
        heard();
        stable = setTimeout(() => {
          attempt = 0;
          lastReport = undefined;
          lastReportAt = undefined;
        }, stableMs);
        void (async () => {
          // what the hello carried: a consent event is sent only for another epoch or revision
          let sent = "";
          // the keys revision the hello carried: a keys event goes only for another one
          let sentKeys = "";
          try {
            const report = await device.report({
              ...(opts.programVersion !== undefined && { programVersion: opts.programVersion }),
              ...(opts.home !== undefined && { home: opts.home }),
              ...(bootId !== undefined && { bootId }),
            });
            if (sock.readyState !== WebSocket.OPEN) return;
            sent = consentKey(report.body.consent);
            sentKeys = consentKey(report.body.keysRevision);
            served = serveStagedSession(
              sock,
              report,
              cred,
              device.backend(),
              device.handle,
              state,
              device.binder,
              device.owner,
              machine,
              device.services,
            );
          } catch (error) {
            err(`Cannot report this device: ${(error as Error).message}`);
            sock.close(4400, "Device report unavailable; reconnect");
            return;
          }
          // the owner changed the consent on the machine (the CLI, a dialog's answer, a removed
          // file): the new consent goes to the deployment as an event, compared against what was
          // sent last, so a change made while the hello was built is still announced
          consentWatch = device.consent.watch(
            () => {
              if (!served?.ready() || sock.readyState !== WebSocket.OPEN) return;
              const consent = device.consentReport();
              const key = consentKey(consent);
              if (key === sent) return;
              if (served?.event({ type: "consent", consent })) sent = key;
              else
                err(
                  "The consent does not fit the connection's frame capacity; the deployment " +
                    "learns the change at the next connection.",
                );
            },
            { pollMs: consentPollMs },
          );
          refusals = device.signatures.onRefusal((e) => {
            if (served?.ready()) served.event(e);
          });
          // the pinned keys changed (a signed key added or removed, `keys remove` on the machine):
          // the deployment hears the new set and revision, as for the consent
          let reading = false;
          keysWatch = device.signatures.keys.watch(
            () => {
              if (reading || !served?.ready() || sock.readyState !== WebSocket.OPEN) return;
              const keysRevision = device.signatures.keys.revision();
              const key = consentKey(keysRevision);
              if (key === sentKeys) return;
              reading = true;
              void device.signatures.keys
                .report()
                .then((keys) => {
                  if (served?.event({ type: "keys", keys, keysRevision })) sentKeys = key;
                })
                .catch(() => {})
                .finally(() => {
                  reading = false;
                });
            },
            { pollMs: consentPollMs },
          );
        })();
      });
      sock.on("unexpected-response", (_req, res) => {
        answered = true;
        const status = res.statusCode ?? 0;
        if (status === 426) {
          // the refusal's body names the kernel's protocol: which side is outdated
          void refusalBody(res).then((body) => {
            sock.terminate();
            endSession({ exit: 1, message: outdatedMessage(body) });
          });
          return;
        }
        res.resume();
        sock.terminate();
        failure = `Connecting to ${cred.connectUrl} failed: HTTP ${status}.`;
        if (status === 401) return endSession({ exit: 0, message: DISCONNECTED_MESSAGE });
        reportFailure(`Connecting to ${cred.connectUrl} failed: HTTP ${status}.`);
        endSession({ reconnect: true });
      });
      sock.on("error", (e) => {
        if (!opened && !answered && !stopping) {
          failure = `Cannot reach ${cred.connectUrl}: ${e.message}.`;
          reportFailure(failure);
        }
      });
      sock.on("close", (code, reason) => {
        clearTimeout(liveness);
        clearTimeout(stable);
        consentWatch?.close();
        keysWatch?.close();
        refusals?.();
        if (ws === sock) ws = undefined;
        if (!stopping && !exitAfterStop) {
          const why = reason.toString("utf8");
          setState(
            "offline",
            failure ?? `The connection closed (${code}${why === "" ? "" : ` ${why}`}).`,
          );
        }
        if (exitAfterStop) return endSession(exitAfterStop);
        if (code === 4002) return endSession({ exit: 0, message: REPLACED_MESSAGE });
        // the provider was turned off: every host service stops now (a terminal end for them,
        // never a network loss); the program then reconnects with backoff, and the kernel sends
        // the stops it owes once the provider is on again (answered ok: they already stopped)
        if (served?.ready()) providerOffSaid = false;
        if (code === DEVICE_CLOSE_PROVIDER_OFF) {
          const message = PROVIDER_OFF_MESSAGE[lang];
          let resumed: Promise<void> = Promise.resolve();
          // a kernel `stop` right before this close does not end the program: it reconnects and
          // admits work again once the provider is on (a drain the owner asked for stays)
          if (kernelStopped) {
            kernelStopped = false;
            clearTimeout(kernelStopTimer);
            if (!draining) {
              cancelling = undefined;
              state.draining = false;
              resumed = device.resumeAdmission();
            }
          }
          setState("offline", message);
          // said once per provider-off spell, not at every refused reconnect
          if (!providerOffSaid) {
            providerOffSaid = true;
            err(message);
            logProviderOff(message);
          }
          void Promise.all([
            device.services
              .stopAll({ includeHost: true, signal: AbortSignal.timeout(STOP_CANCEL_TIMEOUT_MS) })
              .catch((error: unknown) => err(`Stopping host services failed: ${String(error)}`)),
            resumed,
          ]).finally(() => endSession({ reconnect: true }));
          return;
        }
        if (code === 4003) {
          // the kernel closes a deleted device's machine with the same code as a revoked one
          const deleted = /\bdeleted\b/i.test(reason.toString("utf8"));
          return endSession({ exit: 0, message: deleted ? DELETED_MESSAGE : DISCONNECTED_MESSAGE });
        }
        // the kernel stopped this program: whatever closes the socket now, it does not reconnect
        if (kernelStopped) return endSession({ exit: 0, message: KERNEL_STOPPED_MESSAGE });
        if (code === 4400) {
          const why = reason.toString("utf8");
          reportFailure(`The deployment closed the connection: 4400${why ? ` ${why}` : ""}.`);
        }
        endSession({ reconnect: true });
      });
    });

  const loop = async (): Promise<number> => {
    while (!stopping) {
      const cred = opts.credential?.() ?? started;
      if (stagedSessionIdentity(cred) !== identity) {
        // another credential: its state replaces (discards) ours; our work does not outlive it
        // (stopped as the program ends, below)
        state = device.states.for(cred);
        err(CREDENTIAL_CHANGED_MESSAGE);
        return 1;
      }
      const end = await runSession(cred);
      if ("exit" in end) {
        if (end.message) err(end.message);
        return end.exit;
      }
      if (stopping) break;
      await sleep(backoffMs(attempt++, random), lifetime.signal);
    }
    if (exitAfterStop?.message) err(exitAfterStop.message);
    return exitAfterStop?.exit ?? 0;
  };

  // every end (stop, drain, machine stop, 401 / 426, replaced, revoked, a new credential) leaves
  // no owned work running: v2 aborted every running request as its connection ended
  const done = loop()
    .then(async (code) => {
      await stopOwned();
      return code;
    })
    .finally(() => {
      lifetime.abort();
    });

  function drain(): void {
    if (draining) return;
    setState("draining");
    draining = true;
    // no new admission at once; ends when the requests and the owned work settled
    void drainStagedSession(state, device.drainTarget(), new AbortController().signal)
      .then(() => heldAnswersDelivered())
      .then(() => finish({ exit: 0 }))
      .catch((error: unknown) => {
        err(`Drain failed: ${String(error)}`);
        finish({ exit: 1 });
      });
  }
  /**
   * The kernel's `stop` with reason `stop`: the owned work is stopped now, but the exit waits for
   * the kernel's close (its code names why: revoked, deleted, replaced), at most the close
   * timeout after the work stopped; without a close it ends with {@link KERNEL_STOPPED_MESSAGE}.
   */
  function kernelStop(): void {
    if (kernelStopped || stopping || exitAfterStop) return;
    kernelStopped = true;
    void stopOwned().then(() => {
      if (!kernelStopped) return;
      kernelStopTimer = setTimeout(() => {
        if (kernelStopped && !exitAfterStop && !stopping)
          finish({ exit: 0, message: KERNEL_STOPPED_MESSAGE });
      }, closeTimeoutMs);
      kernelStopTimer.unref();
    });
  }
  function stop(): void {
    if (stopping || exitAfterStop) return;
    exitAfterStop = { exit: 0 };
    // a stopped program leaves no work running: the owned operations are stopped exactly
    void stopOwned().then(() => finish({ exit: 0 }));
  }

  return { done, drain, stop };
}

/** What identifies one consent state: its file's epoch and its revision. */
const consentKey = (c: { epoch: string; revision: number }) => `${c.epoch}:${c.revision}`;

/**
 * `task` as a timer callback that never overlaps itself: a call while the previous run is still
 * pending is skipped, not queued. `task` reports its own failures; a rejection only ends the run.
 */
export function oneAtATime(task: () => Promise<void>): () => void {
  let running = false;
  return () => {
    if (running) return;
    running = true;
    void task()
      .catch(() => {})
      .finally(() => {
        running = false;
      });
  };
}

/** A refusal's body, bounded (4 KiB, 5 s): whatever arrived by then, never an error. */
function refusalBody(res: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      clearTimeout(timer);
      res.removeAllListeners("data");
      res.resume();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(done, 5000);
    res.on("data", (chunk: Buffer) => {
      if (size < 4096) chunks.push(chunk.subarray(0, 4096 - size));
      size += chunk.length;
      if (size >= 4096) done();
    });
    res.once("end", done);
    res.once("error", done);
    res.once("close", done);
  });
}
