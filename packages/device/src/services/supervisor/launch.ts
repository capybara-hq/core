import { readdir, realpath, rm } from "node:fs/promises";
import type { Server } from "node:net";
import { dirname, join } from "node:path";
import {
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  DEVICE_SERVICE_INSTALL_ENV,
  DEVICE_SERVICE_INSTALL_KEY_FILE,
  DEVICE_SERVICE_PLACEMENT_ENV,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  DEVICE_SERVICE_WORKSPACE_ENV,
  type DeviceServiceStatus,
  deviceServiceFilesDigest,
  type OperationRules,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { SandboxRuntimeError } from "../../exec/operation-types.js";
import { SERVICE_EVENT_SOCKET_NAME } from "../host-events.js";
import { type InstallCache, type InstallLease, validInstallKey } from "../install-cache.js";
import { SupervisedHost } from "../supervised-observation.js";
import {
  checkStoredDigest,
  checkStoredEntry,
  codeDirectoryDigest,
  dropDeviceInstall,
  installDir,
  makeAlias,
  nodeDirectory,
  pruneLegacy,
  readSmallFile,
  readStoredDigest,
  realDirectory,
  removeAlias,
  removeEntry,
  resolvedInside,
  waitForSocket,
  writeNewFile,
} from "./fs.js";
import {
  DIGEST_NAME,
  hostUnsupported,
  type LocalServiceSpec,
  type Running,
  SERVICE_READY_TIMEOUT_MS,
  ServiceFilesNeededError,
  type ServiceLaunch,
  type ServiceLauncher,
  type ServiceProcess,
  SOCKET_NAME,
  type SupervisorContext,
  serviceCodeRoot,
  serviceHostInstallRoot,
  serviceHostRoot,
  serviceInstallRoot,
  servicePaths,
  serviceRoot,
  TMP_NAME,
} from "./types.js";

export interface StartOptions {
  launchSignal?: AbortSignal | undefined;
  hostBinding?: string | undefined;
  filesDigest?: string;
  storedCode?: Pick<Running, "filesDigest" | "marked">;
}

interface LaunchResolvedOptions extends StartOptions {
  paths: ReturnType<typeof servicePaths>;
  stateDir: string;
  downloads: string;
  tmpDir: string;
  codeDir: string;
  install: { dir: string; sealed: boolean };
  installRoot: string;
  lease: InstallLease | undefined;
  /** A host service's digest of the files read back from its code directory. */
  hostDigest: string | undefined;
}

function resolveInstallDigest(
  spec: LocalServiceSpec,
  filesDigest: string | undefined,
): string | null {
  if (filesDigest !== undefined) return filesDigest;
  return spec.files ? deviceServiceFilesDigest(spec.files) : null;
}

function resolveRecordFilesDigest(
  spec: LocalServiceSpec,
  o: Pick<LaunchResolvedOptions, "hostDigest" | "storedCode" | "filesDigest">,
): string | undefined {
  if (o.hostDigest !== undefined) return o.hostDigest;
  if (o.storedCode) return o.storedCode.filesDigest;
  if (o.filesDigest !== undefined) return o.filesDigest;
  return spec.files ? deviceServiceFilesDigest(spec.files) : undefined;
}

async function prepareCodeDirectory(
  codeDir: string,
  spec: LocalServiceSpec,
  filesDigest: string | undefined,
  storedCode: Pick<Running, "filesDigest" | "marked"> | undefined,
): Promise<void> {
  // files are (re)written on start only; the state directory is the service's own and kept (a
  // browser profile)
  if (storedCode) {
    // launchService verifies the running generation after the install lease wait.
    return;
  }
  if (spec.files === undefined) {
    // checked again at the start itself (after a stop, or a concurrent writer)
    const stored = await readStoredDigest(codeDir);
    if (stored === undefined || stored !== filesDigest)
      throw new ServiceFilesNeededError(spec.name, "the stored files changed");
    return;
  }
  // the code directory holds exactly the spec's files and the digest they were sent under:
  // everything else goes first (never through a link: rm removes a link itself)
  for (const entry of await readdir(codeDir))
    await rm(join(codeDir, entry), { recursive: true, force: true });
  for (const [rel, content] of Object.entries(spec.files)) {
    const parts = rel.split("/");
    const dir = await realDirectory(codeDir, parts.slice(0, -1));
    await writeNewFile(join(dir, parts[parts.length - 1] as string), content);
  }
  if (filesDigest !== undefined)
    await writeNewFile(join(codeDir, DIGEST_NAME), Buffer.from(filesDigest));
}

async function acquireServiceInstall(
  ctx: SupervisorContext,
  spec: LocalServiceSpec,
  launcher: ServiceLauncher,
  codeDir: string,
  filesDigest: string | undefined,
  storedCode: Pick<Running, "filesDigest" | "marked"> | undefined,
  signal: AbortSignal,
): Promise<{
  install: { dir: string; sealed: boolean };
  installRoot: string;
  lease: InstallLease | undefined;
}> {
  const host = spec.host === true;
  // what the service installed once (a browser): read only once it sealed it, emptied when
  // its files change; a restart on stored code keeps it as it is. A service that names its
  // install key gets it from the machine-wide cache instead, keyed by that
  // a host service never uses the machine-wide cache: sandboxed services of every connection of
  // the deployment fill and seal it
  const installKey =
    ctx.o.installCache && !host
      ? await readSmallFile(join(codeDir, DEVICE_SERVICE_INSTALL_KEY_FILE))
      : undefined;
  let lease: InstallLease | undefined;
  if (ctx.o.installCache && !host && validInstallKey(installKey)) {
    try {
      lease = await ctx.o.installCache.acquire(
        spec.name,
        installKey,
        signal,
        launcher.installVariant?.() ?? "",
      );
    } catch (error) {
      // a cache this start cannot use (its lock held too long, this process's start time
      // unreadable, the root not private, a file system without hard links) falls back to the
      // device's own install directory, and says why
      signal.throwIfAborted();
      lease = undefined;
      ctx.o.warn?.(
        `The install cache is not used for device service ${spec.name}: ${(error as Error).message}; it installs into the device's own install directory instead`,
      );
    }
  }
  if (lease) {
    const dropDigest = storedCode
      ? (storedCode.filesDigest ?? null)
      : resolveInstallDigest(spec, filesDigest);
    // the device's own copy is kept while it was made for these files (a later fallback reuses
    // it sealed); one made for other files would be emptied by a fallback anyway
    await dropDeviceInstall(ctx.o.deviceDir, spec.name, dropDigest);
    return {
      install: { dir: lease.dir, sealed: lease.sealed },
      installRoot: (ctx.o.installCache as InstallCache).root,
      lease,
    };
  }
  // a host service's own install root, which no sandboxed launch is ever given
  const install = await installDir(
    ctx.o.deviceDir,
    spec.name,
    storedCode ? null : resolveInstallDigest(spec, filesDigest),
    host ? "svc-host-install" : "svc-install",
  );
  const installRoot = host
    ? serviceHostInstallRoot(ctx.o.deviceDir)
    : serviceInstallRoot(ctx.o.deviceDir);
  return { install, installRoot, lease: undefined };
}

async function buildServiceEnv(
  workspace: string,
  spec: LocalServiceSpec,
  paths: ReturnType<typeof servicePaths>,
  stateDir: string,
  installDirPath: string,
  eventSocket: string | undefined,
): Promise<Record<string, string>> {
  return {
    // a host service takes no env from the request (refused at the ensure): only the files are
    // consented, and env could make them load other code
    ...(spec.host === true ? {} : spec.env),
    // The worker exports these after its canonical sandbox temp directory.
    ...(paths.tmpAlias && { TMPDIR: paths.tmpAlias, TMP: paths.tmpAlias, TEMP: paths.tmpAlias }),
    [DEVICE_SERVICE_SOCKET_ENV]: paths.socket,
    [DEVICE_SERVICE_STATE_ENV]: stateDir,
    [DEVICE_SERVICE_INSTALL_ENV]: installDirPath,
    // resolved, as the service's grant names it
    [DEVICE_SERVICE_WORKSPACE_ENV]: await realpath(workspace),
    ...(eventSocket !== undefined && { [DEVICE_SERVICE_EVENT_SOCKET_ENV]: eventSocket }),
  };
}

async function verifySandboxLaunchCode(
  ctx: SupervisorContext,
  spec: LocalServiceSpec,
  codeDir: string,
  filesDigest: string | undefined,
  storedCode: Pick<Running, "filesDigest" | "marked"> | undefined,
  signal: AbortSignal,
): Promise<void> {
  // Even a fresh transfer can wait for an install lease. Check from the
  // device directory again under the service lock before using the tree.
  await checkStoredEntry(ctx.o.deviceDir, spec.name, spec.entry);
  if (storedCode) {
    const { filesDigest: runningDigest, marked } = storedCode;
    // Without a transfer marker we computed the digest from the original
    // files. An unknown digest cannot establish the generation to restart.
    if (marked) await checkStoredDigest(ctx.o.deviceDir, spec.name, runningDigest);
    else if (!runningDigest || (await codeDirectoryDigest(codeDir, "unmarked")) !== runningDigest)
      throw new ServiceFilesNeededError(spec.name, "the running files changed");
  } else if (spec.files === undefined) {
    await checkStoredDigest(ctx.o.deviceDir, spec.name, filesDigest);
  }
  signal.throwIfAborted();
}

function buildLaunchRequest(
  workspace: string,
  spec: LocalServiceSpec,
  network: OperationRules["publicNetwork"] | undefined,
  env: Record<string, string>,
  o: LaunchResolvedOptions,
  real: { state: string; downloads: string; code: string; install: string },
  hostLaunch: SupervisedHost | undefined,
): ServiceLaunch {
  const { paths, stateDir, tmpDir, codeDir, install } = o;
  return {
    name: spec.name,
    ...(o.launchSignal && { launchSignal: o.launchSignal }),
    ...hostLaunch?.launch(),
    // the code directory exactly as the status reports it (the kernel reviews that path); it
    // was checked link-free above and resolves inside the code root
    argv: [process.execPath, join(codeDir, spec.entry), ...spec.args],
    cwd: stateDir,
    env,
    stateDir,
    writeRoots: [real.state, real.downloads, ...(install.sealed ? [] : [real.install])],
    // the code directory is read only: it is never a write root; so is a sealed install
    readRoots: [
      nodeDirectory(),
      real.code,
      ...(install.sealed ? [real.install] : []),
      workspace,
      ...(paths.alias ? [paths.alias] : []),
    ],
    unixSockets: [
      real.state,
      ...(paths.alias && dirname(paths.socket) === paths.alias ? [paths.alias] : []),
    ],
    tmpDir,
    ...(network && { network }),
  };
}

function registerRunningRecord(
  ctx: SupervisorContext,
  spec: LocalServiceSpec,
  proc: ServiceProcess,
  network: OperationRules["publicNetwork"] | undefined,
  key: string,
  o: LaunchResolvedOptions,
  hostLaunch: SupervisedHost | undefined,
  events: Server | undefined,
): { record: Running; isExited: () => boolean } {
  const { files: _files, ...launched } = spec;
  const record: Running = {
    proc,
    ...(hostLaunch && { hostLaunch }),
    network: key,
    launchNetwork: network,
    hostBinding: o.hostBinding,
    spec: launched,
    marked: o.storedCode?.marked ?? o.filesDigest !== undefined,
    filesDigest: resolveRecordFilesDigest(spec, o),
    startedAt: ctx.now().toISOString(),
    socket: o.paths.socket,
    stateDir: o.stateDir,
    conns: new Set(),
    ...(events && { events }),
    gone: proc.exited.then(
      () => {},
      () => {},
    ),
    stopping: false,
  };
  let exited = false;
  record.gone = record.gone.then(async () => {
    exited = true;
    hostLaunch?.retire();
    record.scopes?.reset(true);
    for (const c of record.conns) c.destroy();
    record.events?.close();
    // published (or let go) before the name is free: the next start finds the sealed install
    await o.lease?.release();
    if (o.paths.alias) await removeAlias(o.paths.alias, o.stateDir).catch(() => {});
    if (ctx.running.get(spec.name) === record) ctx.running.delete(spec.name);
  });
  ctx.running.set(spec.name, record);
  return { record, isExited: () => exited };
}

/** The launch of {@link startService}, once every directory was made and the install resolved. */
async function launchService(
  ctx: SupervisorContext,
  spec: LocalServiceSpec,
  network: OperationRules["publicNetwork"] | undefined,
  key: string,
  signal: AbortSignal,
  o: LaunchResolvedOptions,
): Promise<DeviceServiceStatus> {
  const { filesDigest, paths, stateDir, downloads, codeDir, install } = o;
  const launcher = ctx.launcherOf(spec.host === true);
  if (!launcher)
    throw new SandboxRuntimeError(
      "Device services need a macOS host device in this version of capybara-device",
    );
  // a socket left by an earlier run would make the bind fail
  await removeEntry(join(stateDir, SOCKET_NAME));
  if (spec.host && paths.alias) await makeAlias(ctx.aliasRoot, paths.alias, stateDir);
  // a host service writes its events to a socket of this program's, beside its own socket (the
  // same short name through the alias); a sandboxed service gets none
  const eventSocket =
    spec.host === true ? join(dirname(paths.socket), SERVICE_EVENT_SOCKET_NAME) : undefined;
  const env = await buildServiceEnv(
    ctx.o.workspace,
    spec,
    paths,
    stateDir,
    install.dir,
    eventSocket,
  );
  await ctx.o.beforeLaunch?.();
  // the workspace is writable by concurrent sandboxed operations: downloads may have been
  // swapped for a link since it was checked, so the grant takes the resolved paths, each still
  // strictly inside its parent (the workspace, the device's service root)
  const real = {
    state: await resolvedInside(
      stateDir,
      spec.host === true ? serviceHostRoot(ctx.o.deviceDir) : serviceRoot(ctx.o.deviceDir),
    ),
    downloads: await resolvedInside(downloads, ctx.o.workspace),
    code: await resolvedInside(codeDir, serviceCodeRoot(ctx.o.deviceDir)),
    install: await resolvedInside(install.dir, o.installRoot),
  };
  const events =
    eventSocket !== undefined ? await ctx.hostEvents.listen(spec.name, eventSocket) : undefined;
  let hostLaunch: SupervisedHost | undefined;
  let proc: ServiceProcess;
  let sandboxAlias: string | undefined;
  try {
    signal.throwIfAborted();
    if (spec.host) {
      ctx.requireConsent(spec.name, filesDigest ?? ctx.placements.read(spec.name)?.digest);
      hostLaunch = new SupervisedHost(spec.name, ctx.placements, ctx.o, o.hostBinding);
      env[DEVICE_SERVICE_PLACEMENT_ENV] = hostLaunch.placementId;
    } else {
      await verifySandboxLaunchCode(ctx, spec, codeDir, filesDigest, o.storedCode, signal);
    }
    o.launchSignal?.throwIfAborted();
    if (!spec.host && paths.alias) {
      await makeAlias(ctx.aliasRoot, paths.alias, stateDir);
      sandboxAlias = paths.alias;
    }
    const req = buildLaunchRequest(ctx.o.workspace, spec, network, env, o, real, hostLaunch);
    const launchAbort =
      spec.host && o.launchSignal ? AbortSignal.any([signal, o.launchSignal]) : signal;
    ctx.assertAdmitting();
    proc = await launcher.launch(req, launchAbort);
  } catch (error) {
    events?.close();
    if (sandboxAlias) await removeAlias(sandboxAlias, stateDir).catch(() => {});
    throw error;
  }
  const { record, isExited } = registerRunningRecord(
    ctx,
    spec,
    proc,
    network,
    key,
    o,
    hostLaunch,
    events,
  );
  try {
    await waitForSocket(join(stateDir, SOCKET_NAME), {
      timeoutMs: ctx.o.readyTimeoutMs ?? SERVICE_READY_TIMEOUT_MS,
      signal,
      exited: isExited,
    });
    signal.throwIfAborted();
    if (spec.host && !ctx.hostHolds(spec.name, record)) throw Error("Host authority withdrawn");
  } catch (error) {
    await proc.stop(0).catch(() => {});
    await record.gone;
    if (error instanceof SandboxScopeDeniedError) throw error;
    const tail = proc.output().trim().slice(-1000);
    throw new Error(
      `The device service ${spec.name} did not start: ${(error as Error).message}${tail ? `; its output ends: ${tail}` : ""}`,
    );
  }
  if (spec.host === true) ctx.watchHostConsent();
  const current = () => !isExited() && !record.stopping && ctx.running.get(spec.name) === record;
  hostLaunch?.ready(proc.localObservation, o.hostDigest, current);
  hostLaunch?.readyRead(proc.localSessionRead, o.hostDigest, current);
  return ctx.status(spec.name);
}

export async function startService(
  ctx: SupervisorContext,
  spec: LocalServiceSpec,
  network: OperationRules["publicNetwork"] | undefined,
  key: string,
  signal: AbortSignal,
  /**
   * `storedCode`: a restart of a running service (a network change under `ifRunning`) on the
   * code it was launched from. Verify against the same digest source without rewriting it.
   */
  o: StartOptions,
): Promise<DeviceServiceStatus> {
  const filesDigest = o.filesDigest;
  const host = spec.host === true;
  if (host && ctx.placements.requireExit(spec.name).retiredCurrent)
    throw Error("Host placement retired");
  const launcher = ctx.launcherOf(host);
  if (!launcher)
    throw new SandboxRuntimeError(
      host
        ? hostUnsupported().message
        : "Device services need a macOS host device in this version of capybara-device",
    );
  await pruneLegacy(ctx.o.deviceDir);
  const paths = servicePaths(ctx.o.deviceDir, spec.name, ctx.aliasRoot, host);
  // every directory and file written here is checked component by component and never through
  // a link: the state directory is the service's own write root, the workspace the agent's
  const stateDir = await realDirectory(ctx.o.deviceDir, [host ? "svc-host" : "svc", spec.name]);
  const downloads = await realDirectory(ctx.o.workspace, ["downloads"]);
  const tmpDir = await realDirectory(stateDir, [TMP_NAME]);
  // the code lives apart from the state: `<device dir>/svc-files/<name>`, written only here
  const codeDir = await realDirectory(ctx.o.deviceDir, ["svc-files", spec.name]);
  await prepareCodeDirectory(codeDir, spec, filesDigest, o.storedCode);
  // a host service runs as the machine's user: only the files now in its code directory, read
  // back, decide, whichever path led here (an ensure, a restart on stored code, a revival)
  const hostDigest = host ? await codeDirectoryDigest(codeDir, "host") : undefined;
  if (host) {
    ctx.requireConsent(spec.name, hostDigest);
    if (hostDigest !== ctx.placements.read(spec.name)?.digest)
      throw new SandboxScopeDeniedError("Installed host service digest mismatch");
  }
  const { install, installRoot, lease } = await acquireServiceInstall(
    ctx,
    spec,
    launcher,
    codeDir,
    filesDigest,
    o.storedCode,
    signal,
  );
  try {
    return await launchService(ctx, spec, network, key, signal, {
      ...o,
      paths,
      stateDir,
      downloads,
      tmpDir,
      codeDir,
      install,
      installRoot,
      lease,
      hostDigest,
    });
  } catch (error) {
    // a launch that never ran (or whose process is gone already) gives its install back
    if (lease && !ctx.running.has(spec.name)) await lease.release();
    throw error;
  }
}
