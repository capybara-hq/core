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
import { DeliveryProofs } from "./deadlines.js";
import { type StagedDevice, unconfirmedStops } from "./staged-device.js";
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
  /**
   * Settle only (an open logout or re-login): the session reports what it owes and answers
   * settlement, but admits no new work for its whole life.
   */
  settleOnly?: boolean;
  /**
   * The deployment itself refused this credential for good: a 401 naming
   * `device.credential_invalid` at the upgrade, or a 4003 close (revoked or deleted) after it
   * admitted the credential. Reported only from an https or loopback deployment
   * ({@link refusalTrusted}); a network error, another status or code never reports it.
   */
  onRevoked?: (why: Revocation) => void;
}

/** How the deployment refused a credential for good ({@link StagedConnectOptions.onRevoked}). */
export type Revocation = "credential_invalid" | "revoked" | "deleted";

/**
 * Whether a refusal from `connectUrl` can count as the deployment's own: TLS authenticates an
 * https deployment, and a loopback one is this computer's. A refusal over plain http from
 * anywhere else could come from whatever sits on the path.
 */
export function refusalTrusted(connectUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(connectUrl);
  } catch {
    return false;
  }
  if (u.protocol === "wss:" || u.protocol === "https:") return true;
  if (u.protocol !== "ws:" && u.protocol !== "http:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Whether a refusal body names the kernel's invalid machine credential. */
function namesInvalidCredential(body: string): boolean {
  try {
    return (
      (JSON.parse(body) as { error?: { code?: unknown } }).error?.code ===
      "device.credential_invalid"
    );
  } catch {
    return false;
  }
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
 * Connects a staged (protocol 10, `capybara-device/10`) program and serves it until told to stop
 * (permission activation W3-M), with protocol 2's lifetime rules (`connect`): backoff, liveness,
 * 401 / 426 / replaced / revoked endings, and the kernel's `stop` frame. Each socket is served by
 * {@link serveStagedSession} with the credential's one session state ({@link StagedDevice.states},
 * grace from the credential), the owner's records; a machine stop exact-stops the
 * owned work before it is answered; a drain refuses new admissions and ends once the requests and
 * everything the backend owns settled.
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
  const settleOnly = opts.settleOnly === true;
  let state: StagedSessionState = device.states.for(started);
  if (settleOnly) state.draining = true;

  /** Reports the connection state; a drain is final, so later socket changes are not reported. */
  const setState = (connection: LiveStatus["connection"], reason?: string): void => {
    if (draining && connection !== "draining") return;
    try {
      opts.onState?.({ connection, ...(reason !== undefined && { reason }) });
    } catch {
      // an observer never affects the connection
    }
  };

  /** Reports the deployment's own refusal of `cred` for good (never from an untrusted origin). */
  const revoked = (why: Revocation, cred: Credential): void => {
    if (!refusalTrusted(cred.connectUrl)) return;
    try {
      opts.onRevoked?.(why);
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
    else {
      if (sock?.readyState === WebSocket.CONNECTING) sock.terminate();
      endSession(end);
    }
  };

  /**
   * Report incomplete cleanup and pending tags without changing the program's exit policy.
   * Wait for both attempts even if the service stop outlives its cancellation signal.
   */
  let cancelling: Promise<void> | undefined;
  const stopOwned = (exitSignal?: AbortSignal): Promise<void> => {
    state.draining = true;
    if (exitSignal) {
      state.exiting = true;
      device.services.beginExit();
    }
    state.launches?.abort();
    // A preceding machine stop covered sandboxes only. Never replace its signal.
    if (exitSignal && cancelling) {
      return Promise.allSettled([cancelling, device.services.stopForExit(exitSignal)]).then(
        () => {},
      );
    }
    cancelling ??= (async () => {
      try {
        const stops = await device.cancelOwners(
          exitSignal ?? AbortSignal.timeout(STOP_CANCEL_TIMEOUT_MS),
          !!exitSignal,
        );
        const pending = unconfirmedStops(stops);
        if (pending.length > 0)
          err(
            `${pending.length} operation(s) still stopping after the stop request: ` +
              `${pending.map((p) => p.tag).join(", ")}. They may keep running; check them on this machine.`,
          );
      } catch (error) {
        // A deliberate stop must not trigger a service restart.
        err(`Cleanup incomplete: ${String(error)}. Check for work still running on this machine.`);
      }
    })();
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
    resume: device.resume,
    suspend: device.suspend,
    destroy: device.destroy,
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

  const reportCloseOffline = (code: number, why: string, failure: string | undefined): void => {
    if (stopping || exitAfterStop) return;
    // the kernel closes 1011 while the /8 settlement is unconfirmed: say what settles it
    const legacy =
      code === 1011 && /legacy settlement/i.test(why) ? device.owner.legacyPending?.() : undefined;
    setState(
      "offline",
      failure ?? legacy ?? `The connection closed (${code}${why === "" ? "" : ` ${why}`}).`,
    );
  };

  const handleProviderOffClose = (): void => {
    const message = PROVIDER_OFF_MESSAGE[lang];
    let resumed: Promise<void> = Promise.resolve();
    // a kernel `stop` right before this close does not end the program: it reconnects and
    // admits work again once the provider is on (a drain the owner asked for stays)
    if (kernelStopped) {
      kernelStopped = false;
      clearTimeout(kernelStopTimer);
      if (!draining && !settleOnly) {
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
  };

  const runSession = (cred: Credential): Promise<SessionEnd> =>
    new Promise<SessionEnd>((resolveSession) => {
      session = resolveSession;
      const proofs = new DeliveryProofs();
      const sock = new WebSocket(cred.connectUrl, {
        autoPong: false,
        headers: {
          Authorization: `Bearer ${cred.credential}`,
          "X-Capybara-Device-Protocol": DEVICE_DIAL_IN_PROTOCOL,
        },
      });
      ws = sock;
      let liveness: ReturnType<typeof setTimeout> | undefined;
      let stable: ReturnType<typeof setTimeout> | undefined;
      let unwatchContainment: (() => void) | undefined;
      let consentWatch: { close(): void } | undefined;
      let served: ReturnType<typeof serveStagedSession> | undefined;
      let opened = false;
      let answered = false;
      // why this socket failed, for the offline state its close reports
      let failure: string | undefined;
      const heard = (): void => {
        clearTimeout(liveness);
        liveness = setTimeout(() => sock.terminate(), livenessMs);
      };
      sock.on("ping", (data) => {
        heard();
        if (sock.readyState === WebSocket.OPEN) {
          proofs.ping(data);
          sock.pong(data);
        }
      });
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
          try {
            const report = await device.report({
              ...(opts.programVersion !== undefined && { programVersion: opts.programVersion }),
              ...(opts.home !== undefined && { home: opts.home }),
              ...(bootId !== undefined && { bootId }),
            });
            if (sock.readyState !== WebSocket.OPEN) return;
            sent = consentKey(report.body.consent);
            const sameEndpoint =
              cred.connectUrl === started.connectUrl && cred.protocol === started.protocol;
            served = serveStagedSession(
              sock,
              report,
              cred,
              device.backend(),
              state,
              device.owner,
              machine,
              device.services,
              proofs,
              device.debtKeys,
              sameEndpoint ? device.localObservation : undefined,
              sameEndpoint ? process.platform : undefined,
              sameEndpoint ? device.sessionReads : undefined,
            );
          } catch (error) {
            err(`Cannot report this device: ${(error as Error).message}`);
            sock.close(4400, "Device report unavailable; reconnect");
            return;
          }
          unwatchContainment = device.containment?.watch(() => {
            if (!served?.event({ type: "containment", containment: "process-group" }))
              sock.close(1011, "Refresh containment report");
          });
          // the owner changed the consent on the machine (the CLI, a removed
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
        failure = `Connecting to ${cred.connectUrl} failed: HTTP ${status}.`;
        if (status === 401) {
          // the body says whether the deployment refused this credential for good
          void refusalBody(res).then((body) => {
            sock.terminate();
            if (namesInvalidCredential(body)) revoked("credential_invalid", cred);
            endSession({ exit: 0, message: DISCONNECTED_MESSAGE });
          });
          return;
        }
        res.resume();
        sock.terminate();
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
        unwatchContainment?.();
        consentWatch?.close();
        if (ws === sock) ws = undefined;
        const why = reason.toString("utf8");
        reportCloseOffline(code, why, failure);
        if (exitAfterStop) return endSession(exitAfterStop);
        if (code === 4002) return endSession({ exit: 0, message: REPLACED_MESSAGE });
        // the provider was turned off: every host service stops now (a terminal end for them,
        // never a network loss); the program then reconnects with backoff, and the kernel sends
        // the stops it owes once the provider is on again (answered ok: they already stopped)
        if (served?.ready()) providerOffSaid = false;
        if (code === DEVICE_CLOSE_PROVIDER_OFF) {
          handleProviderOffClose();
          return;
        }
        if (code === 4003) {
          // the kernel closes a deleted device's machine with the same code as a revoked one
          const deleted = /\bdeleted\b/i.test(why);
          // only after the upgrade: the deployment admitted this credential, then ended it
          if (opened) revoked(deleted ? "deleted" : "revoked", cred);
          return endSession({ exit: 0, message: deleted ? DELETED_MESSAGE : DISCONNECTED_MESSAGE });
        }
        // the kernel stopped this program: whatever closes the socket now, it does not reconnect
        if (kernelStopped) return endSession({ exit: 0, message: KERNEL_STOPPED_MESSAGE });
        if (code === 4400) {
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
        if (settleOnly) state.draining = true;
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
    if (draining || exitAfterStop) return;
    setState("draining");
    draining = true;
    // no new admission at once; ends when the requests and the owned work settled
    void drainStagedSession(state, device.drainTarget(), new AbortController().signal)
      .then(() => heldAnswersDelivered())
      .then(() => {
        if (!exitAfterStop) finish({ exit: 0 });
      })
      .catch((error: unknown) => {
        err(`Drain failed: ${String(error)}`);
        if (!exitAfterStop) finish({ exit: 1 });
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
    if (settleOnly) {
      // Nothing was launched here. End reporting at its deadline and let disposal
      // recheck local evidence under the runtime lock.
      state.exiting = true;
      device.services.beginExit();
      finish({ exit: 0 });
      return;
    }
    exitAfterStop = { exit: 0 };
    // Share the ten seconds from the local signal across commands and services. Allow
    // host process grace, then up to two seconds for final ACKs before socket close.
    const deadline = AbortSignal.timeout(14_000);
    void stopOwned(AbortSignal.timeout(STOP_CANCEL_TIMEOUT_MS)).then(async () => {
      if (ws?.readyState === WebSocket.OPEN) {
        const signal = AbortSignal.any([deadline, AbortSignal.timeout(2_000)]);
        if (!(await device.services.flushHostEvents(signal)))
          err(
            "Host service events may still need acknowledgement. Kept events will retry on reconnect.",
          );
      }
      finish({ exit: 0 });
    });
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
