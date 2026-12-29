import { realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LINUX_GUARDIAN } from "./linux-orphans.js";
import { OVERLAY_LISTER, OVERLAY_MOUNTER, OVERLAY_REMOVER } from "./linux-overlay.js";
import { WORKER } from "./operation-worker.js";
import { OUTPUT_SPOOL_HELPER } from "./output-spool-helper.js";
import { enumerate, type Observed } from "./runtime-manifest/enumerate.js";
import {
  collectEnvironmentWithSources,
  type EnvironmentInputs,
} from "./runtime-manifest/environment.js";
import {
  canonicalManifest,
  type EnvironmentFacts,
  environmentHash,
  firstDifference,
  type ManifestLayout,
  manifestHash,
  RuntimeManifestError,
  readShippedManifest,
  unmarked,
} from "./runtime-manifest/format.js";
import { ClosureStager } from "./runtime-source.js";

export { enumerateInstalled } from "./runtime-manifest/enumerate.js";
export type { EnvironmentInputs } from "./runtime-manifest/environment.js";
export {
  canonicalEnvironment,
  canonicalManifest,
  type EnvironmentFacts,
  environmentHash,
  hashRegularFile,
  MANIFEST_FILE,
  type ManifestEntry,
  type ManifestLayout,
  manifestHash,
  RuntimeManifestError,
  readShippedManifest,
  type ShippedManifest,
} from "./runtime-manifest/format.js";
export { moduleImports, pythonImports } from "./runtime-manifest/imports.js";

const HELPER_MODULES = [
  "mac-operation-backend",
  "linux-netns",
  "linux-overlay",
  "linux-write-denies",
  "helper-launcher",
  "operation-supervisor",
  "operation-worker",
  "output-spool",
  "output-spool-helper",
  "runtime-source",
  "operation-types",
  "shared",
  "runtime-manifest",
].map((m) => `dist/exec/${m}.js`);

/** The shipped program's layout, resolved from this module's own installed location. */
export function installedLayout(): ManifestLayout {
  const here = fileURLToPath(import.meta.url);
  return {
    packageRoot: resolve(dirname(here), "..", ".."),
    helperModules: HELPER_MODULES,
    runtimePackages: ["@anthropic-ai/sandbox-runtime"],
    inline: {
      "inline/linux-guardian.py": LINUX_GUARDIAN,
      "inline/output-spool-helper.py": OUTPUT_SPOOL_HELPER,
      "inline/overlay-lister.py": OVERLAY_LISTER,
      "inline/overlay-mounter.py": OVERLAY_MOUNTER,
      "inline/overlay-remover.py": OVERLAY_REMOVER,
      "inline/mac-worker.mjs": WORKER,
    },
    // the worker bootstrap loads the resolved @anthropic-ai/sandbox-runtime entry
    dynamicImports: {
      // spelled in two parts so this module's own source holds no dynamic import expression
      "package/dist/exec/operation-worker.js": [`${"import"}(pathToFileURL(message.runtime))`],
    },
  };
}

/** The Python sources the fixed helpers run (their imports join the environment fingerprint). */
export function helperPythonSources(): string[] {
  const inline = installedLayout().inline;
  return Object.entries(inline)
    .filter(([name]) => name.endsWith(".py"))
    .map(([, source]) => source);
}

export async function collectEnvironment(input: EnvironmentInputs): Promise<EnvironmentFacts> {
  return collectEnvironmentWithSources(input, helperPythonSources);
}

export interface VerifiedRuntime {
  runtimeHash: string;
  helperHash: string;
  imageFingerprint: string;
}

/**
 * Verifies the installed program against its shipped manifest and fingerprints the environment.
 * Throws {@link RuntimeManifestError} on a missing, changed, extra or unverifiable file: no
 * identity, so nothing is attested and nothing is admitted.
 */
export async function verifyInstalledRuntime(
  environment: EnvironmentInputs,
  layout: ManifestLayout = installedLayout(),
  options: {
    /**
     * The private state directory to stage the verified runtime closure in. Restricted workers
     * launch only from a staged, sealed copy (`sealedRuntimeEntry`), so the verifier a binding
     * relies on passes it; a verification without it seals nothing.
     */
    stageIn?: string;
  } = {},
): Promise<VerifiedRuntime> {
  const seen: Observed = { files: [], dirs: [] };
  if (options.stageIn) seen.stager = await ClosureStager.begin(options.stageIn);
  try {
    const shipped = await readShippedManifest(await realpath(layout.packageRoot));
    seen.executables = new Set(shipped.runtime.filter((e) => e[3] === 1).map((e) => e[0]));
    const installed = await enumerate(layout, seen);
    // the bytes decide; the installed modes are the packer's (the manifest names the modes)
    for (const kind of ["runtime", "helpers"] as const) {
      const want = unmarked(shipped[kind]);
      const got = unmarked(installed[kind]);
      if (canonicalManifest(kind, want) !== canonicalManifest(kind, got))
        throw new RuntimeManifestError(
          `Installed ${kind} differ from the shipped manifest (${firstDifference(want, got)}); reinstall capybara-device`,
        );
    }
    const verified = {
      runtimeHash: manifestHash("runtime", shipped.runtime),
      helperHash: manifestHash("helpers", shipped.helpers),
      imageFingerprint: environmentHash(await collectEnvironment(environment)),
    };
    if (seen.stager) {
      if (!seen.entry?.id) throw new RuntimeManifestError("The layout names no runtime package");
      await seen.stager.commit({
        runtimeHash: verified.runtimeHash,
        entry: seen.entry,
        files: seen.files,
        dirs: seen.dirs,
      });
    }
    return verified;
  } catch (e) {
    await seen.stager?.abort();
    throw e;
  }
}
