import type { Socket } from "node:net";
import { join } from "node:path";
import {
  DEVICE_SERVICE_ID_RE,
  type DeviceServiceStatus,
  type HostServiceStop,
  type OperationRules,
  type ServiceAdmission,
  type ServiceControlEnvelope,
  type ServiceNetworkRoute,
  type ServiceNetworkSnapshot,
  type ServicePlacement,
} from "@capybara-hq/plugin-sdk";
import type { ReceiptTiming } from "../deadlines.js";
import {
  HostServiceEvents,
  type ServiceEventRestart,
  type ServiceEventSink,
} from "./host-events.js";
import { HOST_NETWORK_KEY } from "./host-launcher.js";
import { NetworkAccessQueue } from "./network-access.js";
import { Placements } from "./placements.js";
import { DispatchTracker, sweepGenerations } from "./supervisor/dispatch.js";
import {
  buildHostQuestion,
  checkDebtExit,
  hostConsentHolds,
  recoverPlacementStops,
  requireHostConsent,
  stopAllHosts,
  stopAllServices,
  stopRevokedHosts,
  stopSingleHost,
  withdrawHostService,
} from "./supervisor/host.js";
import {
  ensureService,
  reconcileServices,
  reviveService,
  stopRunningService,
  stopSandboxService,
} from "./supervisor/lifecycle.js";
import { syncServiceNetwork } from "./supervisor/network.js";
import {
  type HintIdentity,
  RESTART_SERVICE,
  type RestartInput,
  type RestartOperation,
  RestartRead,
  recordSupervisedRestart,
  supervisedRestartHint,
} from "./supervisor/restart.js";
import {
  connectToService,
  dialSocket,
  exchangeMessage,
  handleServiceControl,
  parseStreamOpenBody,
} from "./supervisor/transport.js";
import {
  type DispatchCut,
  defaultSocketAliasRoot,
  HOST_CONSENT_POLL_MS,
  type LocalServiceSpec,
  networkKey,
  type Running,
  SERVICE_STOP_GRACE_MS,
  type ServiceLauncher,
  ServiceSpecError,
  type ServiceSupervisorOptions,
  type SupervisorContext,
  serviceCodeRoot,
  serviceHostRoot,
  serviceRoot,
} from "./supervisor/types.js";

export { checkRelativePath, realDirectory } from "./supervisor/fs.js";
export {
  defaultSocketAliasRoot,
  FILES_DIGEST_RE,
  HOST_CONSENT_POLL_MS,
  HOST_SERVICE_START_TIMEOUT_MS,
  type LocalServiceSpec,
  MAX_SERVICE_SOCKET_PATH_BYTES,
  networkKey,
  SERVICE_EXITING_GRACE_MS,
  SERVICE_READY_TIMEOUT_MS,
  SERVICE_STOP_GRACE_MS,
  ServiceFilesNeededError,
  type ServiceLaunch,
  type ServiceLauncher,
  ServiceNotRunningError,
  type ServiceProcess,
  ServiceSpecError,
  type ServiceSupervisorOptions,
  serviceCodeRoot,
  serviceHostInstallRoot,
  serviceHostRoot,
  serviceInstallRoot,
  servicePaths,
  serviceRoot,
} from "./supervisor/types.js";

/**
 * The named services of one device (browser use spec §5): each runs under the device's local
 * sandbox through the host's {@link ServiceLauncher}, with `process.execPath` as its Node runtime,
 * writing only in its state directory, `<workspace>/downloads` and its install directory until it
 * seals it (`DEVICE_SERVICE_INSTALL_ENV`). `ensure` starts a service that is not running (its
 * files are written then, and only then) and is a no-op for a running one with the same network (a
 * changed network restarts it, {@link ServiceSupervisor.ensure}); a service that exits stays
 * stopped until the next `ensure` (never restarted automatically). This program is one process per
 * device, so the table lives in its memory: a service is a child of the launcher's worker and ends
 * with this program. The kernel stops services by stopping the instance: a machine that was
 * offline when the device was suspended keeps its services running until a lifecycle call reaches
 * it after it reconnects (the next idle suspension or machine stop, or the next instance create:
 * each stops them all) or this program ends.
 *
 * A host service (`spec.host`) runs outside the sandbox through the host launcher, only while the
 * owner's consent names the digest of the files in its code directory, checked before anything is
 * stopped or written and again on the files read back right before the launch. Its lifetime is not
 * the sandbox's: instance creates, machine stops and suspensions ({@link ServiceSupervisor.stopAll}
 * without `includeHost`) leave it running; an explicit stop, a revoked consent (at once, through
 * the consent watch, connected or not) and this program's end stop it.
 */
export class ServiceSupervisor {
  private networkGeneration = 0;
  private readonly dispatchTracker: DispatchTracker;
  private readonly running = new Map<string, Running>();
  /** The ensure or restart in flight per name (they run one after another per name). */
  private readonly starting = new Map<string, Promise<unknown>>();
  private readonly placements: Placements;
  /** Aborts the start in flight per name (a stop during a start), and whether it is a host one. */
  private readonly startCtl = new Map<string, { ctl: AbortController; host: boolean }>();
  private readonly sandboxStops = new WeakMap<Running, Map<number, Promise<void>>>();
  /** Failed host launches (by token) whose exit one stop round is recovering now. */
  private readonly recoveringLaunches = new Set<string>();
  private readonly aliasRoot: string;
  private readonly now: () => Date;
  /** The consent watch, while a host service runs ({@link watchHostConsent}). */
  private consentWatch: { close(): void } | undefined;
  /** A consent check is running: a notification meanwhile is covered by the next poll. */
  private consentChecking = false;

  readonly networkAccess: NetworkAccessQueue;
  /** Host service events kept until the provider acknowledges them (`<device dir>/svc-host-events`). */
  private readonly hostEvents: HostServiceEvents;
  private readonly ctx: SupervisorContext;

  constructor(private readonly o: ServiceSupervisorOptions) {
    sweepGenerations(serviceHostRoot(o.deviceDir));
    this.dispatchTracker = new DispatchTracker(o, (cut) =>
      this.stopHosts(AbortSignal.timeout(10000), cut),
    );
    this.networkAccess = new NetworkAccessQueue(
      join(o.deviceDir, "network-access"),
      () => o.networkEpoch?.() ?? "",
      o.warn ?? console.warn,
    );
    this.placements = new Placements(o.deviceDir);
    // Under the runtime lock, before any service can start. The gateway replays
    // owed stop controls on connection. Cache only the original daemon's receipts.
    this.recoverExitReceipts();
    this.aliasRoot = o.socketAliasRoot ?? defaultSocketAliasRoot();
    this.now = o.now ?? (() => new Date());
    this.hostEvents = new HostServiceEvents(join(o.deviceDir, "svc-host-events"), o.warn, {
      ...(o.eventResendMs !== undefined && { resendMs: o.eventResendMs }),
    });
    this.ctx = {
      admissionClosed: this.admission.signal,
      assertAdmitting: () => {
        if (this.exiting) throw new ServiceSpecError("Device services are shutting down");
      },
      o: this.o,
      running: this.running,
      starting: this.starting,
      placements: this.placements,
      startCtl: this.startCtl,
      sandboxStops: this.sandboxStops,
      recoveringLaunches: this.recoveringLaunches,
      aliasRoot: this.aliasRoot,
      now: this.now,
      hostEvents: this.hostEvents,
      networkAccess: this.networkAccess,
      getNetworkGeneration: () => this.networkGeneration,
      serialize: (name, fn) => this.serialize(name, fn),
      status: (name) => this.status(name),
      launcherOf: (host) => this.launcherOf(host),
      keyOf: (host, network) => this.keyOf(host, network),
      dial: (r, signal) => this.dial(r, signal),
      withdraw: (name, r, signal, graceMs) => this.withdraw(name, r, signal, graceMs),
      publishGeneration: (dir, signal) => this.publishGeneration(dir, signal),
      discardDispatchForHostStop: () => this.dispatchTracker.discardDispatchForHostStop(),
      stop: (name, signal, graceMs) => this.stop(name, signal, graceMs),
      revive: (name, was, launchSignal) => reviveService(this.ctx, name, was, launchSignal),
      hostQuestion: (spec, filesDigest) => buildHostQuestion(this.o, spec, filesDigest),
      requireConsent: (name, digest) => requireHostConsent(this.o, name, digest),
      hostHolds: (name, r) => hostConsentHolds(this.o, name, r),
      watchHostConsent: () => this.watchHostConsent(),
      unwatchHostConsent: () => this.unwatchHostConsent(),
      recoverStops: (name) => recoverPlacementStops(this.placements, name),
    };
  }

  private recoverExitReceipts() {
    let names: string[];
    try {
      names = this.placements.names(true);
    } catch {
      // A broken directory must not prevent the authenticated cleanup connection.
      return;
    }
    for (const name of names) {
      try {
        const b = this.placements.read(name);
        if (b?.launch === "exited" && b.stopping.length) this.placements.drain(name, "receipts");
      } catch {
        // Never acknowledge a failed write. A replay rechecks the placement and durability.
        this.o.warn?.("Host tree cleanup pending: could not recover exit receipts");
      }
    }
  }

  private publishGeneration(dir: string, signal: AbortSignal): string {
    return this.dispatchTracker.publishGeneration(dir, signal);
  }

  /**
   * The current connection's sender of host service events (`{ op: "service.event", name, seq,
   * body }`), or undefined while disconnected: a new sender is first given every event the
   * provider has not acknowledged yet, in seq order per service. `restart` closes that
   * connection so the program reconnects (used when the provider stops acknowledging).
   */
  setEventSink(sink: ServiceEventSink | undefined, restart?: ServiceEventRestart): void {
    this.hostEvents.setSink(sink, restart);
  }

  /** Drops `sink` if it is still the current sender (its connection closed). */
  clearEventSink(sink: ServiceEventSink): void {
    this.hostEvents.clearSink(sink);
  }

  /** The provider acknowledged a host service's event (`service.event.ack`): no longer kept. */
  ackEvent(name: string, seq: number): Promise<void> {
    return this.hostEvents.ack(name, seq);
  }

  /**
   * The service's status with its state directory (`<device dir>/svc/<name>`) and code directory
   * (`<device dir>/svc-files/<name>`), known before its first start and the same for every start
   * of the name on this device. A running host service reports its own state directory
   * (`<device dir>/svc-host/<name>`).
   */
  status(name: string): DeviceServiceStatus {
    if (!DEVICE_SERVICE_ID_RE.test(name))
      throw new ServiceSpecError(`Invalid device service id: ${name}`);
    const r = this.running.get(name);
    const stateDir = r?.stateDir ?? join(serviceRoot(this.o.deviceDir), name);
    // the entry runs from the read-only code directory (R30), which the kernel reviews (R31)
    const codeDir = join(serviceCodeRoot(this.o.deviceDir), name);
    // a running one names the files it runs, so the kernel can review a start on new ones
    return r
      ? {
          name,
          state: "running",
          startedAt: r.startedAt,
          stateDir,
          codeDir,
          ...(r.filesDigest !== undefined && { filesDigest: r.filesDigest }),
        }
      : { name, state: "stopped", startedAt: null, stateDir, codeDir };
  }

  /** Resolves once the service's current process is gone (now, when none runs). */
  async exited(name: string): Promise<void> {
    await this.running.get(name)?.gone;
  }

  /**
   * Starts the service, or finds it running. A running service started with another network is
   * restarted with the requested one (controller ruling R14): the sandbox's network grant is fixed
   * when the worker starts and cannot be changed in place, so hosts approved later reach the
   * service only through a restart (its state directory, a browser profile included, persists).
   * So is one running other code than the ensure names (its `filesDigest`, else the digest of its
   * files): an upgraded extension's service runs its new files from the next ensure on, decided
   * here on the machine that runs it, whichever replica asks. Without the files, a differing
   * digest answers `files_needed` before the running service is stopped.
   * With `ifRunning` a stopped service stays stopped and its stopped status is answered (R15).
   * Ensures of one name run serially, including replacement and digest checks.
   */
  ensure(
    spec: LocalServiceSpec,
    network: OperationRules["publicNetwork"] | undefined,
    signal: AbortSignal,
    opts: {
      ifRunning?: boolean;
      filesDigest?: string;
      placement?: ServicePlacement;
      launchSignal?: AbortSignal;
    } = {},
  ): Promise<DeviceServiceStatus> {
    return ensureService(this.ctx, spec, network, signal, opts);
  }

  /** The launcher a start of this kind uses (the host launcher for a host service). */
  private launcherOf(host: boolean): ServiceLauncher | undefined {
    return host ? this.o.hostLauncher?.() : this.o.launcher();
  }

  /** The comparable network a launch would get now ({@link ServiceLauncher.networkKey}). */
  private async keyOf(
    host: boolean,
    network: OperationRules["publicNetwork"] | undefined,
  ): Promise<string> {
    if (host) return HOST_NETWORK_KEY;
    const launcher = this.o.launcher();
    return launcher?.networkKey ? await launcher.networkKey(network) : networkKey(network);
  }

  private restartRead?: RestartRead;

  async restartHint(input: RestartInput, identity: HintIdentity) {
    await this.o.restartReady;
    if (!this.restartRead) return supervisedRestartHint(this.ctx, input, identity);
  }

  async recordRestart(input: RestartInput, probe: RestartOperation): Promise<boolean> {
    if (this.restartRead) return this.restartRead.queue(input, probe);
    const read = new RestartRead(input, probe);
    this.restartRead = read;
    try {
      let recorded = await recordSupervisedRestart(this.ctx, input, probe, read.ctl.signal);
      // Do not yield between observing an empty queue and releasing this slot.
      while (read.hasPending) {
        if (await read.drainOne(this.ctx)) recorded = false;
      }
      return recorded;
    } finally {
      read.close();
      delete this.restartRead;
    }
  }

  private serialize<T>(name: string, fn: () => Promise<T>): Promise<T> {
    if (name === RESTART_SERVICE) this.restartRead?.ctl.abort();
    const previous = this.starting.get(name);
    const run = (async () => {
      await previous?.catch(() => {});
      return fn();
    })();
    this.starting.set(name, run);
    void run
      .finally(() => {
        if (this.starting.get(name) === run) this.starting.delete(name);
      })
      .catch(() => {});
    return run;
  }

  stopSandbox(name: string, signal: AbortSignal): Promise<void> {
    return stopSandboxService(this.ctx, name, signal);
  }

  stopHost(stop: HostServiceStop, signal: AbortSignal): Promise<HostServiceStop> {
    return stopSingleHost(this.ctx, stop, signal);
  }

  stop(name: string, signal: AbortSignal, graceMs = SERVICE_STOP_GRACE_MS): Promise<void> {
    return stopRunningService(this.ctx, name, signal, graceMs);
  }

  reconcile(signal: AbortSignal): Promise<void> {
    return reconcileServices(this.ctx, signal);
  }

  private withdraw(
    name: string,
    r: Running,
    signal: AbortSignal,
    graceMs = SERVICE_STOP_GRACE_MS,
  ): Promise<void> {
    return withdrawHostService(this.ctx, name, r, signal, graceMs);
  }

  stopHosts(signal: AbortSignal, cut?: DispatchCut): Promise<void> {
    return stopAllHosts(this.ctx, signal, cut);
  }

  debtExit(
    machineId: string,
    work: { service: string; placementId: string; treeId?: string },
  ): boolean {
    return checkDebtExit(this.ctx, machineId, work);
  }

  stopRevokedHostServices(): Promise<void> {
    return stopRevokedHosts(this.ctx);
  }

  /**
   * Watches the consent while a host service runs, on this program's own clock: every change
   * notification of the consent file and every poll ({@link HOST_CONSENT_POLL_MS}) run
   * {@link stopRevokedHostServices}, so a revoke stops the service at once whether or not the
   * device is connected (the owner reconcile runs only while it is).
   */
  private watchHostConsent(): void {
    const consent = this.o.hostConsent;
    if (this.consentWatch || !consent || this.o.hostConsentWatch === false) return;
    this.consentWatch = consent.store.watch(
      () => {
        if (this.consentChecking) return;
        this.consentChecking = true;
        void this.stopRevokedHostServices()
          .catch((error: unknown) =>
            this.o.warn?.(`Cannot check the host service consent: ${(error as Error).message}`),
          )
          .finally(() => {
            this.consentChecking = false;
          });
      },
      { pollMs: this.o.hostConsentPollMs ?? HOST_CONSENT_POLL_MS },
    );
  }

  private unwatchHostConsent(): void {
    this.consentWatch?.close();
    this.consentWatch = undefined;
  }

  private readonly admission = new AbortController();
  private exiting = false;
  private terminalStop?: Promise<void>;

  /** Close admission synchronously, before any cancellation callbacks can enqueue work. */
  beginExit(): void {
    if (this.exiting) return;
    this.exiting = true;
    const exit = {
      started: performance.now(),
      failed: new Set<string>(),
      share: 12,
    };
    this.ctx.exit = exit;
    this.restartRead?.ctl.abort();
    this.ctx.discardDispatchForHostStop();
    this.admission.abort();
    for (const { ctl } of this.startCtl.values()) ctl.abort();
    // No await between closing admission and publishing the complete fence.
    let pendingHosts = 0;
    for (const [name, r] of this.running) {
      if (!r.spec.host || r.stopping) continue;
      try {
        const b = this.placements.drain(name, "fence");
        if (b.pending.length) pendingHosts++;
      } catch {
        exit.failed.add(name);
      }
    }
    // Fixed shares bound each daemon and machine load. With many hosts we deliberately
    // exceed 12 so even a host with one interrupted stop has a second slot for progress.
    if (pendingHosts) exit.share = Math.max(2, Math.floor(12 / pendingHosts));
  }

  assertStopped(): void {
    if (this.running.size || this.startCtl.size || this.starting.size)
      throw Error("Device services still running or starting");
  }

  /** Only for program exit. Disposal must observe the same result, including any failure. */
  stopForExit(signal: AbortSignal): Promise<void> {
    this.beginExit();
    this.terminalStop ??= this.stopAll({ includeHost: true, signal }).then(() => {
      if (this.ctx.exit?.failed.size)
        throw Error("Host tree cleanup pending: placement write failed");
    });
    return this.terminalStop;
  }

  flushHostEvents(signal: AbortSignal): Promise<boolean> {
    return this.hostEvents.flush(signal);
  }

  stopAll(opts: { includeHost: boolean; signal?: AbortSignal }): Promise<void> {
    return stopAllServices(this.ctx, opts);
  }

  /** Called only for the connection losing authority. Queued calls carry the old generation. */
  resetNetworks(): void {
    this.networkGeneration++;
    for (const r of this.running.values()) {
      r.scopes?.reset();
      delete r.scopes;
    }
  }

  syncNetwork(snapshot: ServiceNetworkSnapshot, timing: ReceiptTiming, signal: AbortSignal) {
    return syncServiceNetwork(this.ctx, snapshot, timing, signal);
  }

  /**
   * One `request` connection: sends `body`, resolves the service's one answer. Throws when the
   * service is not running, on timeout and on abort.
   */
  async request(
    name: string,
    body: Uint8Array,
    opts: {
      timeoutMs: number;
      signal: AbortSignal;
      route?: ServiceNetworkRoute;
      admission?: ServiceAdmission;
      launchSignal?: AbortSignal;
    },
  ): Promise<Uint8Array> {
    const admissionSignal = opts.launchSignal
      ? AbortSignal.any([opts.signal, opts.launchSignal])
      : opts.signal;
    const conn = await connectToService(
      this.ctx,
      name,
      "request",
      admissionSignal,
      opts.admission,
      opts.route,
      opts.launchSignal,
    );
    return exchangeMessage(name, conn, body, opts);
  }

  control(control: ServiceControlEnvelope, signal: AbortSignal) {
    return handleServiceControl(this.ctx, control, signal);
  }

  /**
   * Opens a `stream` connection for a dial-in stream whose open body is `{ service }`; the target
   * is always a running service of this device, never another socket.
   */
  async openStream(body: unknown, signal: AbortSignal): Promise<Socket> {
    const name = parseStreamOpenBody(body);
    return connectToService(this.ctx, name, "stream", signal);
  }

  /** Opens a connection to the socket of `r`, tracked until it closes. */
  private dial(r: Running, signal: AbortSignal): Promise<Socket> {
    return dialSocket(r, signal);
  }
}
