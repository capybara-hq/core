import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KeyStore } from "../src/keys/key-store.js";
import { skipUnlessRequired } from "./helpers/require-os-sandbox.js";
import {
  createFakePasskey,
  DEVICE,
  ENROLLED_AT,
  EPOCH,
  ORG,
  ORIGIN,
  RP_ID,
  statement,
  T0,
} from "./helpers/signing.js";

// The published tarball must install exactly the bytes its manifest names (B4 fix round 1, I3):
// pack it as the release does (pnpm pack: prepack bundles the runtime closure and writes the
// manifest), install it with npm into a clean prefix with no registry reachable, and verify there.
const run = promisify(execFile);
const deviceRoot = resolve(fileURLToPath(import.meta.url), "../..");
const repoRoot = resolve(deviceRoot, "../..");
let dir: string, installed: string, env: NodeJS.ProcessEnv;

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "cap-device-pack-")));
  // npm sees no user config, an empty cache and an unreachable registry: nothing leaves the box
  await writeFile(join(dir, "npmrc"), "");
  env = {
    ...process.env,
    npm_config_userconfig: join(dir, "npmrc"),
    npm_config_cache: join(dir, "cache"),
    npm_config_registry: "http://127.0.0.1:9/",
    npm_config_update_notifier: "false",
  };
  await run("pnpm", ["exec", "tsc", "-b", "packages/device"], { cwd: repoRoot, env });
  await run("pnpm", ["pack", "--pack-destination", dir], { cwd: deviceRoot, env });
  const tgz = (await readdir(dir)).find((n) => n.endsWith(".tgz"));
  if (!tgz) throw new Error("pnpm pack wrote no tarball");
  await mkdir(join(dir, "install"));
  await run(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefix",
      join(dir, "install"),
      join(dir, tgz),
    ],
    { cwd: dir, env },
  );
  installed = join(dir, "install/node_modules/@capybara-hq/device");
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const verifyInstalled = async () => {
  const script = `
    const m = await import(${JSON.stringify(join(installed, "dist/exec/runtime-manifest.js"))});
    const v = await m.verifyInstalledRuntime({ pythonPath: "/usr/bin/python3",
      roots: { workspace: "/w", skills: "/s", tmp: "/t" } });
    console.log(JSON.stringify(v));`;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], {
    cwd: dir,
    env,
  });
  return JSON.parse(stdout) as { runtimeHash: string; helperHash: string };
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const canonical = (kind: string, entries: unknown[]) => JSON.stringify([1, kind, entries]);

it("installs self-contained: no dependency is resolved from a registry", async () => {
  const pkg = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
  expect(pkg.dependencies ?? {}).toEqual({});
  expect(existsSync(join(installed, "dist/runtime-manifest.json"))).toBe(true);
  // the workspace patch of the sandbox runtime ships with it
  const patched = await readFile(
    join(
      installed,
      "dist/node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js",
    ),
    "utf8",
  );
  expect(patched).toContain('(sysctl-name "kern.hv_vmm_present")');
  // with the Apache-2.0 modification notice and the exact patch
  const vendored = join(installed, "dist/node_modules/@anthropic-ai/sandbox-runtime");
  expect(await readFile(join(vendored, "CAPYBARA-MODIFICATIONS.md"), "utf8")).toContain(
    "@anthropic-ai/sandbox-runtime@0.0.81",
  );
  expect(await readFile(join(vendored, "CAPYBARA-MODIFICATIONS.patch"), "utf8")).toContain(
    "kern.hv_vmm_present",
  );
  // packing never leaves the bundle in the workspace
  expect(existsSync(join(deviceRoot, "dist/node_modules"))).toBe(false);
});

it("the manifest marks the seccomp helper of both architectures executable", async () => {
  const manifest = JSON.parse(
    await readFile(join(installed, "dist/runtime-manifest.json"), "utf8"),
  ) as { runtime: unknown[][] };
  const helpers = manifest.runtime.filter((e) =>
    /\/vendor\/seccomp\/(x64|arm64)\/apply-seccomp$/.test(String(e[0])),
  );
  expect(helpers.map((e) => [String(e[0]).split("/").at(-2), e[3]]).sort()).toEqual([
    ["arm64", 1],
    ["x64", 1],
  ]);
});

it("the npm-installed bytes verify against the shipped manifest", async () => {
  const manifest = JSON.parse(
    await readFile(join(installed, "dist/runtime-manifest.json"), "utf8"),
  );
  const verified = await verifyInstalled();
  expect(verified.runtimeHash).toBe(sha(canonical("runtime", manifest.runtime)));
  expect(verified.helperHash).toBe(sha(canonical("helpers", manifest.helpers)));
});

it("a restricted launch imports the staged copy of the npm-installed closure (B-7)", async () => {
  const state = join(dir, "state");
  await mkdir(state, { mode: 0o700 });
  const script = `
    import { pathToFileURL } from "node:url";
    import { readFile, writeFile } from "node:fs/promises";
    const m = await import(${JSON.stringify(join(installed, "dist/exec/runtime-manifest.js"))});
    const s = await import(${JSON.stringify(join(installed, "dist/exec/runtime-source.js"))});
    const { runtimeHash } = await m.verifyInstalledRuntime({ pythonPath: "/usr/bin/python3",
      roots: { workspace: "/w", skills: "/s", tmp: "/t" } }, undefined, { stageIn: ${JSON.stringify(state)} });
    const held = await s.acquireSealedRuntime(runtimeHash);
    held.release();
    const entry = held.entry;
    const jar = held.stagedFile("vendor/java-proxy-agent/srt-proxy-agent.jar");
    const { stat } = await import("node:fs/promises");
    const seccomp = {};
    for (const arch of ["x64", "arm64"]) {
      const at = held.stagedFile("vendor/seccomp/" + arch + "/apply-seccomp");
      seccomp[arch] = at && (await stat(at)).mode & 0o777;
    }
    const { SandboxManager } = await import(pathToFileURL(entry).href);
    const zod = ${JSON.stringify(join(installed, "dist/node_modules/zod/package.json"))};
    const original = await readFile(zod);
    await writeFile(zod, original + " ");
    const refused = await s.acquireSealedRuntime(runtimeHash).then(() => "launched", (e) => e.name + ": " + e.message);
    await writeFile(zod, original);
    console.log(JSON.stringify({ entry, jar, seccomp, initialize: typeof SandboxManager.initialize, refused }));`;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], {
    cwd: dir,
    env,
  });
  const out = JSON.parse(stdout) as {
    entry: string;
    jar?: string;
    seccomp: Record<string, number | undefined>;
    initialize: string;
    refused: string;
  };
  // the vendored runtime and its dependencies resolve from inside the private staged copy
  expect(out.entry.startsWith(join(await realpath(state), "operation-runtime/"))).toBe(true);
  expect(out.initialize).toBe("function");
  // the vendored JVM proxy agent is staged with it (workers name it for sandboxed JVMs)
  expect(out.jar?.startsWith(join(await realpath(state), "operation-runtime/"))).toBe(true);
  // the seccomp helper runs as a program: staged executable for both architectures, though the
  // tarball keeps no execute bit (0.1.0-rc.60 staged it 0400: every Linux command exited 127)
  expect(out.seccomp).toEqual({ x64: 0o500, arm64: 0o500 });
  expect(out.refused).toMatch(
    /^SandboxPermissionUnsupportedError: The sandbox runtime changed after it was verified \(changed .*zod\/package\.json\)/,
  );
});

// The build-mode regression class (0.1.0-rc.60: every Linux command exited 127 because the packed
// tarball lost the seccomp helper's execute bit): one real sandboxed command, launched by the
// npm-installed modules from the runtime they staged in the device's state directory, as the
// program does. CI's device-linux and device-macos jobs require it.
it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "the npm-installed package runs a real sandboxed command",
  async (context) => {
    if (process.platform === "linux") {
      const { sandboxAvailability } = await import("../src/exec/sandbox-check.js");
      const available = sandboxAvailability();
      if (!available.ok) skipUnlessRequired(context, `no Linux sandbox: ${available.reason}`);
    }
    const base = join(dir, "smoke");
    const [home, state, project] = ["home", "state", "project"].map((d) => join(base, d)) as [
      string,
      string,
      string,
    ];
    for (const d of [home, state, project]) await mkdir(d, { recursive: true, mode: 0o700 });
    const module = (path: string) => JSON.stringify(join(installed, "dist", path));
    const script = `
      import { rm } from "node:fs/promises";
      import { realpathSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      const manifest = await import(${module("exec/runtime-manifest.js")});
      const worker = await import(${module("exec/operation-worker.js")});
      const config = await import(${module("exec/runtime-config.js")});
      const shared = await import(${module("exec/shared.js")});
      const { fixedRules } = await import(${module("rules/fixed.js")});
      const [home, state, project] = ${JSON.stringify([home, state, project])};
      const deviceId = "pack-smoke-" + process.pid;
      const connectionDir = join(state, "connections", deviceId);
      const { runtimeHash } = await manifest.verifyInstalledRuntime({ pythonPath: "/usr/bin/python3",
        roots: { workspace: "/w", skills: "/s", tmp: "/t" } }, undefined, { stageIn: state });
      let netns;
      if (process.platform === "linux") {
        const { ConnectionNetns } = await import(${module("exec/linux-netns.js")});
        netns = new ConnectionNetns({ runDir: join(connectionDir, "netns") });
        await netns.start();
      }
      const rules = { writeRoots: [project], privateHosts: [], publicNetwork: "open" };
      let result;
      try {
        const handle = await worker.startMacOperationWorker({
          kind: "exec",
          scope: { operationId: "op-smoke", tag: "smoke", deviceId },
          rules,
          fixed: fixedRules({ home, stateDir: state, connectionDir, otherConnectionDirs: [] }),
          args: { command: "printf sandboxed > out.txt && cat out.txt", cwd: project,
            timeoutMs: 40000, maxOutputBytes: 65536 },
          stateDir: state,
          runtimeHash,
          ...(netns ? { linuxNetnsPid: netns.pid, overlayDir: join(connectionDir, "overlay") } : {}),
          beforeLaunch: async () => {},
          onLaunch: async () => {},
        }, AbortSignal.timeout(50000));
        result = await handle.completion;
      } finally {
        await worker.discardSpareWorker();
        await netns?.stop();
        for (const b of new Set([shared.macUserTempDir(), realpathSync(tmpdir())]))
          if (b) await rm(join(b, config.privateTempParentName(deviceId)), { recursive: true, force: true });
      }
      console.log(JSON.stringify(result));
      process.exit(0);`;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], {
      cwd: base,
      env: { ...env, HOME: home },
    });
    const result = JSON.parse(stdout.trim().split("\n").at(-1) as string) as {
      exitCode: number;
      stdout: string;
      stderr: string;
    };
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("sandboxed");
    // the write reached the machine (on Linux through the vetted overlay merge)
    expect(await readFile(join(project, "out.txt"), "utf8")).toBe("sandboxed");
  },
);

it("a changed installed byte fails verification", async () => {
  await appendFile(
    join(installed, "dist/node_modules/@anthropic-ai/sandbox-runtime/dist/index.js"),
    "\n// changed\n",
  );
  await expect(verifyInstalled()).rejects.toThrow(
    /changed node_modules\/@anthropic-ai\/sandbox-runtime/,
  );
});

it("a signed approval verifies with the installed package's own code", async () => {
  // the keys pinned as login pins them, and one approval signed by the pinned passkey
  const state = join(dir, "signed-state");
  await mkdir(state, { mode: 0o700 });
  const passkey = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
  new KeyStore(state).enroll([passkey.key], ENROLLED_AT, EPOCH);
  const signed = await passkey.sign(statement("directory", "/srv/data", "conversation", T0));
  const stranger = await createFakePasskey({ rpId: RP_ID, origin: ORIGIN });
  const forged = await stranger.sign(statement("directory", "/srv/data", "conversation", T0));
  const script = `
    const { MachineSignatures } = await import(${JSON.stringify(join(installed, "dist/keys/admit.js"))});
    const s = new MachineSignatures({
      dir: ${JSON.stringify(state)},
      context: () => (${JSON.stringify({ origin: ORIGIN, rpId: RP_ID, orgId: ORG, deviceId: DEVICE })}),
      baseRoots: () => [],
      now: () => ${T0},
    });
    const rules = (a) => ({ writeRoots: ["/srv/data"], privateHosts: [], publicNetwork: "open", approvals: [a] });
    const out = [];
    for (const a of ${JSON.stringify([signed, forged])}) {
      const r = await s.admitWidening({}, rules(a));
      out.push(r.ok ? "ok" : r.reason);
    }
    console.log(JSON.stringify(out));`;
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], {
    cwd: dir,
    env,
  });
  expect(JSON.parse(stdout)).toEqual(["ok", "unknown_key"]);
});
