import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { arch, platform, release, version } from "node:os";
import { relative } from "node:path";
import { promisify } from "node:util";
import type { HelperLauncher } from "../helper-launcher.js";
import {
  checkEntries,
  type EnvironmentFacts,
  hashRegularFile,
  type ManifestEntry,
  RuntimeManifestError,
  sha256,
} from "./format.js";
import { pythonImports } from "./imports.js";

const run = promisify(execFile);

/** Isolated interpreter probe: imports the helpers' modules (argv[1]), reports what loaded. */
const PYTHON_PROBE = [
  "import os,sys,json,sysconfig,importlib",
  "[importlib.import_module(m) for m in json.loads(sys.argv[1])]",
  "files=sorted({os.path.realpath(m.__file__) for m in list(sys.modules.values()) if getattr(m,'__file__',None)})",
  "lib=os.path.join(sysconfig.get_config_var('LIBDIR') or '',sysconfig.get_config_var('LDLIBRARY') or '')",
  "files+=[os.path.realpath(lib)] if os.path.isfile(lib) else []",
  "print(json.dumps({'executable':os.path.realpath(sys.executable),'version':sys.version,'base':os.path.realpath(sys.base_prefix),'files':files}))",
].join("\n");

/**
 * The image probe: the same imports as {@link PYTHON_PROBE}, run with the image's interpreter in a
 * helper container, and the sha256 of every file it reports (the host cannot read the image's
 * files) plus the image's shell.
 */
const IMAGE_PYTHON_PROBE = [
  PYTHON_PROBE.split("\n").slice(0, -1).join("\n"),
  "import hashlib",
  "def h(p):",
  "    d=hashlib.sha256()",
  "    with open(p,'rb') as f:",
  "        for b in iter(lambda:f.read(1<<20),b''): d.update(b)",
  "    return [os.path.getsize(p),d.hexdigest()]",
  "exe=os.path.realpath(sys.executable)",
  "shell=os.path.realpath('/bin/bash')",
  "print(json.dumps({'executable':exe,'version':sys.version,'base':os.path.realpath(sys.base_prefix),'files':files,'hashes':{p:h(p) for p in set(files+[exe,shell])},'shell':shell}))",
].join("\n");

/** Trusted inputs of the environment fingerprint; never decoded from a request. */
export interface EnvironmentInputs {
  /**
   * `host` (default): the host interpreter at `pythonPath` and the host shell. `image` (docker
   * mode): the pinned image's interpreter and shell, probed in a helper container (`helpers`);
   * the host's are never touched.
   */
  place?: "host" | "image";
  /** The helper containers an `image` probe runs in. */
  helpers?: HelperLauncher;
  pythonPath: string;
  shellPath?: string;
  roots: { workspace: string; skills: string; tmp: string };
  /** A provider's verified immutable image digest; null for host execution. */
  providerImageDigest?: string | null;
  /** The Python helper sources whose imports are fingerprinted (default: the shipped helpers). */
  pythonSources?: readonly string[];
}

/** The interpreter and shell facts of the pinned image, from a helper container. */
async function imageFacts(input: EnvironmentInputs, imports: string[]) {
  if (!input.helpers)
    throw new RuntimeManifestError("An image environment needs helper containers");
  const r = input.helpers.run(
    IMAGE_PYTHON_PROBE,
    [JSON.stringify(imports)],
    [],
    "",
    4 * 1024 * 1024,
  );
  if (r.error || r.status !== 0)
    throw new RuntimeManifestError(
      `Cannot probe the sandbox image's interpreter: ${r.error?.message ?? `exit ${r.status}`}`,
    );
  const probe = JSON.parse(r.stdout) as {
    executable: string;
    version: string;
    base: string;
    files: string[];
    hashes: Record<string, [number, string]>;
    shell: string;
  };
  const hashes = new Map(Object.entries(probe.hashes));
  const hashOf = (path: string) => {
    const h = hashes.get(path);
    if (!h || !Number.isSafeInteger(h[0]) || !/^[a-f0-9]{64}$/.test(h[1]))
      throw new RuntimeManifestError(`The image probe did not hash ${path}`);
    return { size: h[0], sha256: h[1] };
  };
  return {
    probe,
    python: { realPath: probe.executable, ...hashOf(probe.executable) },
    shell: { realPath: probe.shell, ...hashOf(probe.shell) },
    hashOf,
  };
}

/**
 * The trusted instance roots, the execution uid, where the helpers run and the absolute host
 * boundary; never the restricted-profile domains or projects, so restricted-only edits are not a
 * changed runtime.
 */
function boundaryDigest(input: EnvironmentInputs, uid: number, place: "host" | "image"): string {
  return sha256(
    JSON.stringify([
      2,
      "boundary",
      [input.roots.workspace, input.roots.skills, input.roots.tmp],
      uid,
      place,
      input.providerImageDigest ? "provider" : "host-same-user",
    ]),
  );
}

async function resolveOsBuild(): Promise<string> {
  if (platform() === "darwin") {
    return (await run("/usr/bin/sw_vers", ["-buildVersion"])).stdout.trim();
  }
  return `${release()} ${version()}`;
}

export async function collectEnvironmentWithSources(
  input: EnvironmentInputs,
  defaultPythonSources: () => string[],
): Promise<EnvironmentFacts> {
  const place = input.place ?? "host";
  const imports = [
    ...new Set((input.pythonSources ?? defaultPythonSources()).flatMap(pythonImports)),
  ];
  if (place === "image") {
    const nodeRealPath = await realpath(process.execPath);
    const { probe, python, shell, hashOf } = await imageFacts(input, imports);
    const libraries: ManifestEntry[] = [];
    for (const file of [probe.executable, ...probe.files]) {
      const name = file.startsWith(`${probe.base}/`)
        ? `python/${relative(probe.base, file)}`
        : `python-abs${file}`;
      if (libraries.some((e) => e[0] === name)) continue;
      const { size, sha256: hash } = hashOf(file);
      libraries.push([name, size, hash]);
    }
    const uid = process.geteuid?.() ?? -1;
    const node = await hashRegularFile(nodeRealPath);
    return {
      place,
      platform: platform(),
      arch: arch(),
      osBuild: await resolveOsBuild(),
      effectiveUid: uid,
      nodeRealPath,
      nodeSha256: node.sha256,
      nodeVersion: process.version,
      pythonRealPath: python.realPath,
      pythonSha256: python.sha256,
      pythonVersion: probe.version,
      shellRealPath: shell.realPath,
      shellSha256: shell.sha256,
      providerImageDigest: input.providerImageDigest ?? null,
      interpreterLibraryEntries: checkEntries(libraries),
      environmentBoundaryDigest: boundaryDigest(input, uid, place),
    };
  }
  const nodeRealPath = await realpath(process.execPath);
  const pythonRealPath = await realpath(input.pythonPath);
  const shellRealPath = await realpath(input.shellPath ?? "/bin/bash");
  const osBuild = await resolveOsBuild();
  const probe = JSON.parse(
    (await run(pythonRealPath, ["-I", "-c", PYTHON_PROBE, JSON.stringify(imports)], { env: {} }))
      .stdout,
  ) as { executable: string; version: string; base: string; files: string[] };
  const libraries: ManifestEntry[] = [];
  const add = async (file: string) => {
    const name = file.startsWith(`${probe.base}/`)
      ? `python/${relative(probe.base, file)}`
      : `python-abs${file}`;
    if (libraries.some((e) => e[0] === name)) return;
    const { size, sha256: hash } = await hashRegularFile(file);
    libraries.push([name, size, hash]);
  };
  await add(probe.executable);
  for (const file of probe.files) await add(file);
  const uid = process.geteuid?.() ?? -1;
  const [node, python, shell] = await Promise.all([
    hashRegularFile(nodeRealPath),
    hashRegularFile(pythonRealPath),
    hashRegularFile(shellRealPath),
  ]);
  return {
    place,
    platform: platform(),
    arch: arch(),
    osBuild,
    effectiveUid: uid,
    nodeRealPath,
    nodeSha256: node.sha256,
    nodeVersion: process.version,
    pythonRealPath,
    pythonSha256: python.sha256,
    pythonVersion: probe.version,
    shellRealPath,
    shellSha256: shell.sha256,
    providerImageDigest: input.providerImageDigest ?? null,
    interpreterLibraryEntries: checkEntries(libraries),
    environmentBoundaryDigest: boundaryDigest(input, uid, place),
  };
}
