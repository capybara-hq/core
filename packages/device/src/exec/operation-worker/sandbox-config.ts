import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { effectiveWriteRoots } from "../../rules/write-roots.js";
import { linuxBinaries } from "../linux-binaries.js";
import { CommandOverlay, OVERLAY_MOUNTER } from "../linux-overlay.js";
import { linuxHostSocketMasks } from "../linux-service-sockets.js";
import { linuxDenyWrite, linuxServiceDenyWrite } from "../linux-write-denies.js";
import { SandboxRuntimeError } from "../operation-types.js";
import {
  privateTempParent,
  runtimeConfig,
  sandboxEnv,
  sandboxShellPrefix,
} from "../runtime-config.js";
import { type SealedRuntime, stagePrivateSource } from "../runtime-source.js";
import {
  ENV_NAME_RE,
  macUserTempDir,
  prepareSandboxHome,
  restrictedToolHomes,
  sandboxHomeEnv,
  shellQuote,
} from "../shared.js";
import { macServiceMachRules } from "./helpers.js";
import type { MacWorkerRequest } from "./types.js";

const isDirectory = (path: string) => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

export interface SandboxPaths {
  toolHomes: ReturnType<typeof restrictedToolHomes> | undefined;
  sandboxHome: string | undefined;
  tmp: string | undefined;
}

export interface BuiltSandboxConfig {
  config: ReturnType<typeof runtimeConfig>;
  writable: readonly string[];
  overlay: CommandOverlay | undefined;
}

/** Prepares restricted tool homes, sandbox home and per-connection temp dir before spawning. */
export async function prepareSandboxPaths(
  request: MacWorkerRequest,
  full: boolean,
): Promise<SandboxPaths> {
  if (full) return { toolHomes: undefined, sandboxHome: undefined, tmp: undefined };
  // Version managers (asdf, nvm, pyenv, ...) keep their data under the real home while HOME is
  // the device's sandbox home: this trusted process has the real home and the device's own
  // environment (the forked worker runs with a reduced one), so it passes their variables on.
  const home = request.toolHome?.home ?? homedir();
  const toolHomes = restrictedToolHomes(
    home,
    request.toolHome?.env ?? process.env,
    request.fixed.denyRead,
  );
  const sandboxHome = request.sandboxHome
    ? prepareSandboxHome(request.sandboxHome, request.fixed.denyRead, {
        home,
        readFiles: toolHomes.readFiles,
      })
    : undefined;
  // The connection's temporary directory (TMPDIR, TMP, TEMP), kept across its commands: the
  // runtime's default (`/tmp/claude`) is shared by every connection, so it is denied.
  const tmp =
    request.service?.tmpDir ??
    request.tempDir ??
    (await privateTempParent(
      macUserTempDir() ?? (await realpath(tmpdir())),
      request.deviceId,
      request.fixed.denyRead,
    ));
  return { toolHomes, sandboxHome, tmp };
}

async function createLinuxOverlay(
  request: MacWorkerRequest,
  roots: readonly string[],
  writable: readonly string[],
  paths: SandboxPaths,
): Promise<CommandOverlay> {
  if (!request.overlayDir)
    throw new SandboxRuntimeError(
      "A sandboxed command on Linux needs the connection's overlay directory",
    );
  return CommandOverlay.create({
    overlayDir: request.overlayDir,
    // run from a private staged file: never an inline argument of the command line
    mounterPath: await stagePrivateSource(request.stateDir, "overlay-mounter.py", OVERLAY_MOUNTER),
    roots,
    fixed: request.fixed,
    writable,
    unvetted: [
      ...(paths.tmp ? [paths.tmp] : []),
      ...(paths.sandboxHome ? [paths.sandboxHome] : []),
    ],
    ...(request.pythonPath ? { pythonPath: request.pythonPath } : {}),
    ...(request.onDiagnostic ? { onDiagnostic: request.onDiagnostic } : {}),
    ...(request.overlaySeams ? { seams: request.overlaySeams } : {}),
    ...(request.caseFolding ? { caseFolding: request.caseFolding } : {}),
  });
}

async function applyLinuxSandboxConfig(
  config: ReturnType<typeof runtimeConfig>,
  request: MacWorkerRequest,
  sealed: SealedRuntime | undefined,
  javaAgent: string | undefined,
  writable: readonly string[],
  paths: SandboxPaths,
): Promise<CommandOverlay | undefined> {
  // The runtime runs its staged helpers inside the sandbox by their path in the staged
  // copy, which lies in the connection directory every command is denied: the seccomp
  // helper (every command starts through it; hidden, each one exited 127) and the JVM
  // proxy agent. Exactly those files are readable again; they are read only, owned by
  // this program and public code.
  const seccomp = sealed?.stagedFile(`vendor/seccomp/${process.arch}/apply-seccomp`);
  const helpers = [seccomp, javaAgent].filter((p): p is string => p !== undefined);
  if (helpers.length > 0)
    Object.assign(config.filesystem, {
      allowRead: [...((config.filesystem as { allowRead?: string[] }).allowRead ?? []), ...helpers],
    });
  // join the connection's namespace instead of one per command (shared loopback), through
  // the nsenter and bubblewrap this process resolved once
  const bins = linuxBinaries();
  Object.assign(config.network, {
    linuxNetworkNamespacePid: request.linuxNetnsPid,
    ...(bins.nsenter ? { linuxNsenterPath: bins.nsenter } : {}),
  });
  if (bins.bwrap) Object.assign(config, { bwrapPath: bins.bwrap });
  if (bins.socat) Object.assign(config, { socatPath: bins.socat });
  // a command's write roots are overlays the device vets before merging (a service writes
  // only its own directories, directly)
  // (a root that does not exist is not writable at all: the runtime leaves it out)
  const roots = request.service
    ? []
    : effectiveWriteRoots(request.rules, request.fixed).roots.filter(isDirectory);
  let overlay: CommandOverlay | undefined;
  if (roots.length > 0) {
    overlay = await createLinuxOverlay(request, roots, writable, paths);
    // the device mounts the overlays (bwrap only binds them), so bwrap 0.9 works
    Object.assign(config.filesystem, {
      linuxOverlays: overlay.mounts,
      linuxOverlayLauncher: overlay.launcher,
    });
  }
  // a mount before any beneath it (an overlay root may hold the temporary directory)
  config.filesystem.allowWrite.sort(
    (a, b) =>
      (typeof a === "string" ? a : a.path).length - (typeof b === "string" ? b : b.path).length,
  );
  // no placeholder: only what exists is denied, nothing inside an overlay root
  config.filesystem.denyWrite = linuxDenyWrite(config.filesystem.denyWrite, roots);
  if (request.service) {
    // a service listens on its own unix socket (seccomp off for it), with the host's
    // sockets masked; an agent command keeps unix sockets closed
    config.network.allowAllUnixSockets = true;
    config.filesystem.denyRead.push(
      ...linuxHostSocketMasks({
        env: process.env,
        home: request.fixed.home,
        own: [request.service.tmpDir, ...request.service.writeRoots],
      }),
    );
    config.filesystem.denyWrite = linuxServiceDenyWrite(
      config.filesystem.denyWrite,
      [request.service.tmpDir, ...request.service.writeRoots],
      config.filesystem.allowWrite.map((p) => (typeof p === "string" ? p : p.path)),
    );
  }
  return overlay;
}

/** Builds the runtime config (macOS and Linux) and creates Linux overlays when needed. */
export async function buildSandboxConfig(
  request: MacWorkerRequest,
  sealed: SealedRuntime | undefined,
  paths: SandboxPaths,
  javaAgent: string | undefined,
): Promise<BuiltSandboxConfig> {
  const config = runtimeConfig(request.rules, request.fixed, {
    tempDir: paths.tmp as string,
    ...(paths.sandboxHome ? { sandboxHome: paths.sandboxHome } : {}),
    ...(request.service ? { serviceWrite: request.service.writeRoots } : {}),
  });
  if (request.service) {
    // a service listens on its own socket, inside its state directory, and may register
    // and look up Chromium's own Mach services, which the full browser needs to start
    config.network.allowUnixSockets = [...request.service.unixSockets];
    Object.assign(config.network, macServiceMachRules(config.network));
  }
  if (javaAgent) Object.assign(config, { javaAgentJarPath: javaAgent });
  const writable = [...(config.filesystem.allowWrite ?? [])].filter(
    (p): p is string => typeof p === "string",
  );
  const overlay =
    process.platform === "linux"
      ? await applyLinuxSandboxConfig(config, request, sealed, javaAgent, writable, paths)
      : undefined;
  return { config, writable, overlay };
}

/** Validates the request's environment and builds the outer env and inner shell script. */
export function buildCommandScript(
  request: MacWorkerRequest,
  full: boolean,
  paths: SandboxPaths,
): { outerEnv: NodeJS.ProcessEnv; inner: string } {
  const args = request.args;
  for (const [key, value] of Object.entries(args.env ?? {})) {
    if (!ENV_NAME_RE.test(key)) throw new Error("Invalid environment variable name");
    if (value.includes("\0")) throw new Error("Invalid environment variable value");
  }
  const outerEnv = sandboxEnv({
    ...paths.toolHomes?.env,
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    ...(paths.sandboxHome ? sandboxHomeEnv(paths.sandboxHome) : { HOME: args.cwd ?? "/" }),
    ...(paths.tmp ? { TMPDIR: paths.tmp } : {}),
  });
  const exports = Object.entries(args.env ?? {})
    .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
    .join("; ");
  // inside the sandbox: loopback-only NO_PROXY, HOST and TMPDIR after the runtime's own, then
  // the call's environment (a NO_PROXY or HOST it sets still applies)
  const inner = `${full ? "" : sandboxShellPrefix(paths.tmp)}${!full && exports ? `${exports}; ` : ""}exec /bin/bash -c ${shellQuote(args.command)}${request.managedOutput ? " 2>&1" : ""}`;
  return { outerEnv, inner };
}
