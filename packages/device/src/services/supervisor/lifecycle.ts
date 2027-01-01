import { join } from "node:path";
import {
  type DeviceServiceStatus,
  deviceServiceFilesDigest,
  type OperationRules,
  parseServicePlacement,
  type ServicePlacement,
} from "@capybara-hq/plugin-sdk";
import { checkName, checkSpec, checkStoredDigest, checkStoredEntry, isSocket } from "./fs.js";
import { startService } from "./launch.js";
import {
  HOST_SERVICE_START_TIMEOUT_MS,
  type LocalServiceSpec,
  networkKey,
  type Running,
  SERVICE_EXITING_GRACE_MS,
  SERVICE_STOP_GRACE_MS,
  ServiceNotRunningError,
  SOCKET_NAME,
  type SupervisorContext,
  withSignal,
} from "./types.js";

/** Runs a start under an internal signal that a stop or host start timeout aborts. */
export async function controlledStart<T>(
  ctx: SupervisorContext,
  name: string,
  host: boolean,
  fn: (signal: AbortSignal) => Promise<T>,
  startDeadline?: AbortController,
): Promise<T> {
  ctx.assertAdmitting();
  const ctl = new AbortController();
  ctx.startCtl.set(name, { ctl, host });
  const deadline = host ? (startDeadline ?? new AbortController()) : undefined;
  const timer = deadline
    ? setTimeout(() => {
        deadline.abort(
          new Error(
            `The host service ${name} did not start within ${HOST_SERVICE_START_TIMEOUT_MS} ms`,
          ),
        );
      }, HOST_SERVICE_START_TIMEOUT_MS)
    : undefined;
  try {
    return await fn(deadline ? AbortSignal.any([ctl.signal, deadline.signal]) : ctl.signal);
  } finally {
    clearTimeout(timer);
    if (ctx.startCtl.get(name)?.ctl === ctl) ctx.startCtl.delete(name);
  }
}

/**
 * A running service whose socket is gone is stopping on its own (it removes its socket first and
 * exits a moment later): waits up to {@link SERVICE_EXITING_GRACE_MS} for the process to exit,
 * then stops it, so the name is free for a fresh start. Called only under `serialize`.
 */
export async function settleExitingService(ctx: SupervisorContext, name: string): Promise<void> {
  const r = ctx.running.get(name);
  if (r?.retiring) return r.retiring;
  if (!r || (await isSocket(join(r.stateDir, SOCKET_NAME)))) return;
  r.hostLaunch?.retire();
  const graceMs = ctx.o.exitingGraceMs ?? SERVICE_EXITING_GRACE_MS;
  let timer: NodeJS.Timeout | undefined;
  const exited = await Promise.race([
    r.gone.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
    }),
  ]);
  clearTimeout(timer);
  if (exited) return;
  // A lost socket cannot stand in for a queue receipt.
  if (r.spec.host && ctx.placements.read(name)?.pending.length)
    return ctx.withdraw(name, r, AbortSignal.timeout(30000));
  // it was stopping on its own: still not a stop by this program, so a request revives it
  await r.proc.stop(SERVICE_STOP_GRACE_MS);
  await r.gone;
}

/**
 * Starts again a service that a connection found without its socket (`was`, the record it
 * found): once the old process is gone, the spec it was launched with runs on the code already
 * in its code directory, as an `ifRunning` restart does. A service this program stopped stays
 * stopped; one another caller started meanwhile is answered as it is.
 */
export async function reviveService(
  ctx: SupervisorContext,
  name: string,
  was: Running,
  launchSignal: AbortSignal,
): Promise<Running> {
  ctx.assertAdmitting();
  await settleExitingService(ctx, name);
  ctx.assertAdmitting();
  const current = ctx.running.get(name);
  if (current) return current;
  if (was.stopping) throw new ServiceNotRunningError(name);
  const host = was.spec.host === true;
  const key = await ctx.keyOf(host, was.launchNetwork);
  await controlledStart(ctx, name, host, (startSignal) =>
    startService(ctx, { ...was.spec }, was.launchNetwork, key, startSignal, {
      launchSignal,
      hostBinding: was.hostBinding,
      storedCode: was,
    }),
  );
  const started = ctx.running.get(name);
  if (!started) throw new ServiceNotRunningError(name);
  return started;
}

function wantedFilesDigest(
  ifRunning: boolean | undefined,
  hostDigest: string | undefined,
  filesDigest: string | undefined,
  files: Record<string, Uint8Array> | undefined,
): string | undefined {
  if (ifRunning) return undefined;
  if (hostDigest !== undefined) return hostDigest;
  if (filesDigest !== undefined) return filesDigest;
  return files ? deviceServiceFilesDigest(files) : undefined;
}

async function validateHostEnsure(
  ctx: SupervisorContext,
  name: string,
  spec: LocalServiceSpec,
  hostDigest: string,
  hostBinding: string | undefined,
  placement: ServicePlacement | undefined,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  // Verify the actual files and entry before switching placements.
  if (spec.files === undefined) {
    await checkStoredDigest(ctx.o.deviceDir, name, hostDigest);
    await checkStoredEntry(ctx.o.deviceDir, name, spec.entry);
  }
  ctx.requireConsent(name, hostDigest);
  if (!hostBinding || hostBinding !== ctx.o.hostConsent?.binding())
    throw Error("Host authority withdrawn");
  if (!placement) throw Error("Missing host placement");
  const installed = ctx.placements.check(name, placement, hostDigest, spec.entry);
  if (installed && installed.machineId !== ctx.o.machineId?.())
    throw Error("Placement belongs to another enrollment");
  signal.throwIfAborted();
}

function runningMatchesEnsure(
  ctx: SupervisorContext,
  name: string,
  current: Running | undefined,
  key: string,
  host: boolean,
  placement: ServicePlacement | undefined,
  wanted: string | undefined,
): boolean {
  if (!current || current.network !== key || host !== (current.spec.host === true)) return false;
  if (placement && ctx.placements.read(name)?.placementId !== placement.placementId) return false;
  return wanted === undefined || wanted === current.filesDigest;
}

async function stopCurrentForRestart(
  ctx: SupervisorContext,
  name: string,
  current: Running,
  isHostRequest: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (isHostRequest) signal.throwIfAborted();
  current.scopes?.reset(true);
  if (current.spec.host) {
    await ctx.withdraw(name, current, signal);
    return;
  }
  current.stopping = true;
  await current.proc.stop(SERVICE_STOP_GRACE_MS);
  await current.gone;
}

function assertSandboxCanEnsure(ctx: SupervisorContext, name: string): void {
  const installed = ctx.placements.read(name);
  if (ctx.running.get(name)?.spec.host || (installed && !installed.retiredCurrent))
    throw Error("Host placement requires qualified retirement");
}

function requireHostPlacement(placement: ServicePlacement | undefined): ServicePlacement {
  if (!placement) throw Error("Missing host placement");
  return placement;
}

function needsHostExitVerification(
  ctx: SupervisorContext,
  name: string,
  placement: ServicePlacement,
): boolean {
  const previous = ctx.placements.read(name);
  return Boolean(
    previous &&
      (previous.placementId !== placement.placementId || typeof previous.launch === "object") &&
      ctx.o.verifyHostExit,
  );
}

function installHostPlacementSync(
  ctx: SupervisorContext,
  name: string,
  placement: ServicePlacement,
  hostDigest: string,
  entry: string,
  signal: AbortSignal,
  launchSignal: AbortSignal | undefined,
): void {
  ctx.assertAdmitting();
  // Commit the launch in the same turn as the deadline check and starting it.
  launchSignal?.throwIfAborted();
  signal.throwIfAborted();
  ctx.placements.install(name, placement, hostDigest, entry, ctx.o.machineId?.());
}

export async function ensureService(
  ctx: SupervisorContext,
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
  signal.throwIfAborted();
  ctx.assertAdmitting();
  // an ifRunning ensure reads only the name (the kernel sends `{ name, entry: "", args: [],
  // files: {} }`): it never starts a service from the request's spec
  if (opts.ifRunning) checkName(spec.name);
  else checkSpec(spec);
  const name = spec.name;
  const hostRequest =
    spec.host === true && !opts.ifRunning ? ctx.hostQuestion(spec, opts.filesDigest) : undefined;
  const placement = parseServicePlacement(opts.placement, {
    host: spec.host,
    ifRunning: opts.ifRunning,
  });
  const hostBinding = hostRequest ? ctx.o.hostConsent?.binding() : undefined;
  let launchCommitted = false;
  const startDeadline = hostRequest && new AbortController();
  const run = ctx.serialize(name, async () => {
    ctx.assertAdmitting();
    opts.launchSignal?.throwIfAborted();
    // Both kinds share the code directory. A sandbox ensure has no authority
    // to reap an exiting host, replace its files or choose a host placement.
    if (opts.ifRunning && ctx.running.get(name)?.spec.host) return ctx.status(name);
    if (!hostRequest && !opts.ifRunning) assertSandboxCanEnsure(ctx, name);
    // a host start runs only files the owner allowed: refused before anything is stopped or
    // written, and checked again on the files themselves right before the launch
    const hostDigest = hostRequest?.service.digest;
    if (hostDigest !== undefined) {
      await validateHostEnsure(ctx, name, spec, hostDigest, hostBinding, placement, signal);
    }
    ctx.assertAdmitting();
    // a process that removed its socket is on its way out: it is not running for this ensure
    await settleExitingService(ctx, name);
    const current = ctx.running.get(name);
    // an ifRunning ensure reads only the name: a running host service stays one
    const host = opts.ifRunning ? current?.spec.host === true : spec.host === true;
    // the effective network now (the device's network may have changed since the start)
    const key = await ctx.keyOf(host, network);
    ctx.assertAdmitting();
    // the code the ensure names (an ifRunning ensure names none: it keeps the launched code)
    const wanted = wantedFilesDigest(opts.ifRunning, hostDigest, opts.filesDigest, spec.files);
    if (current?.spec.host && !ctx.hostHolds(name, current)) {
      await ctx.withdraw(name, current, signal);
      throw new ServiceNotRunningError(name);
    }
    if (runningMatchesEnsure(ctx, name, current, key, host, placement, wanted))
      return ctx.status(name);
    if (!current && opts.ifRunning) return ctx.status(name);
    // under ifRunning a running service is restarted with the new network from the spec it was
    // launched with (the one the kernel reviewed) and the code already in its code directory,
    // which this restart never touches; otherwise a start follows the request's spec, refused
    // before a running service is stopped when its files are missing
    const launch: LocalServiceSpec | undefined = opts.ifRunning ? current?.spec : spec;
    if (launch === undefined) return ctx.status(name);
    if (!opts.ifRunning && spec.files === undefined)
      await checkStoredDigest(ctx.o.deviceDir, name, hostDigest ?? opts.filesDigest);
    opts.launchSignal?.throwIfAborted();
    ctx.assertAdmitting();
    if (current) await stopCurrentForRestart(ctx, name, current, Boolean(hostRequest), signal);
    opts.launchSignal?.throwIfAborted();
    const filesDigest = hostDigest ?? opts.filesDigest;
    if (hostDigest !== undefined) {
      signal.throwIfAborted();
      const target = requireHostPlacement(placement);
      if (needsHostExitVerification(ctx, name, target) && !(await ctx.o.verifyHostExit?.(name)))
        throw Error("Host placement exit pending");
      installHostPlacementSync(
        ctx,
        name,
        target,
        hostDigest,
        spec.entry,
        signal,
        opts.launchSignal,
      );
      launchCommitted = true;
    }
    return controlledStart(
      ctx,
      name,
      host,
      (startSignal) =>
        startService(ctx, launch, network, key, startSignal, {
          launchSignal: opts.launchSignal,
          hostBinding: hostRequest ? hostBinding : current?.hostBinding,
          ...(opts.ifRunning && current && { storedCode: current }),
          ...(filesDigest !== undefined && { filesDigest }),
        }),
      startDeadline,
    );
  });
  if (!startDeadline) return withSignal(run, signal);
  return withSignal(withSignal(run, startDeadline.signal), signal, {
    committed: () => launchCommitted,
    reason: () => signal.reason,
  });
}

// Remote stops share the ensure queue. A name-only abort could otherwise
// reach a new host launch while waiting for an earlier start to finish.
export async function stopSandboxService(
  ctx: SupervisorContext,
  name: string,
  signal: AbortSignal,
): Promise<void> {
  checkName(name);
  return ctx.serialize(name, async () => {
    signal.throwIfAborted();
    const r = ctx.running.get(name);
    if (r?.spec.host || (!r && ctx.placements.read(name)))
      throw Error("Host stop requires a placement");
    if (!r) return;
    r.stopping = true;
    await r.proc.stop(SERVICE_STOP_GRACE_MS);
    await r.gone;
  });
}

export async function stopRunningService(
  ctx: SupervisorContext,
  name: string,
  signal: AbortSignal,
  graceMs = SERVICE_STOP_GRACE_MS,
): Promise<void> {
  ctx.startCtl.get(name)?.ctl.abort(new Error(`The device service ${name} was stopped`));
  await ctx.starting.get(name)?.catch(() => {});
  const r = ctx.running.get(name);
  if (!r) return;
  signal.throwIfAborted();
  if (r.spec.host)
    return ctx.serialize(name, async () => {
      if (ctx.running.get(name) === r) await ctx.withdraw(name, r, signal, graceMs);
    });
  r.stopping = true;
  r.scopes?.reset(true);

  // A shorter grace must not queue behind a pending graceful stop.
  let stops = ctx.sandboxStops.get(r);
  if (!stops) {
    stops = new Map();
    ctx.sandboxStops.set(r, stops);
  }
  const pending = stops.get(graceMs);
  if (pending) return pending;
  const stop = r.proc.stop(graceMs).then(() => r.gone);
  stops.set(graceMs, stop);
  try {
    await stop;
  } finally {
    if (stops.get(graceMs) === stop) stops.delete(graceMs);
  }
}

async function reconcileSingleService(
  ctx: SupervisorContext,
  name: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const r = ctx.running.get(name);
  if (!r) return;
  if (r.spec.host === true) {
    // the owner's consent: host services on and these files approved
    if (ctx.hostHolds(name, r)) return;
    await ctx.withdraw(name, r, signal);
    return;
  }
  const launcher = ctx.o.launcher();
  let holds = false;
  try {
    const key = launcher?.networkKey
      ? await launcher.networkKey(r.launchNetwork)
      : networkKey(r.launchNetwork);
    holds = key === r.network;
  } catch {
    holds = false;
  }
  if (holds) return;
  r.scopes?.reset(true);
  r.stopping = true;
  await r.proc.stop(SERVICE_STOP_GRACE_MS);
  await r.gone;
}

/**
 * Stops (never restarts) every running service whose grant no longer holds: its effective
 * network ({@link ServiceLauncher.networkKey} of the network it was launched with) changed since
 * its launch, or cannot be read now (fail closed); the next `ensure` starts it again. A host
 * service has no grant: it is stopped once the owner's consent no longer holds for the files it
 * runs. Wait for in-flight launches and socket revivals before checking each name so an
 * acknowledged reconcile accounts for their grants too.
 */
export async function reconcileServices(
  ctx: SupervisorContext,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const names = new Set([...ctx.running.keys(), ...ctx.starting.keys()]);
  await Promise.all(
    [...names].map((name) => {
      const queued = ctx.serialize(name, () => reconcileSingleService(ctx, name, signal));
      return withSignal(queued, signal);
    }),
  );
}
