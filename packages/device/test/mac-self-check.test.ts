import { existsSync } from "node:fs";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createRestrictedProof, macRestrictedSelfCheck } from "../src/exec/mac-self-check.js";
import {
  discardSpareWorker,
  type MacWorkerRequest,
  spareWorkerLoaded,
  startMacOperationWorker,
} from "../src/exec/operation-worker.js";
import { privateTempParentName } from "../src/exec/runtime-config.js";
import { macUserTempDir } from "../src/exec/shared.js";
import { scopeMacFixtureProcesses } from "./helpers/mac-fixture-processes.js";
import { sealWorkspaceRuntime } from "./runtime-seal.js";

if (process.platform === "darwin") beforeEach(scopeMacFixtureProcesses);

// restricted workers launch only from a verified, sealed runtime closure (B-7)
const workspace = { runtimeHash: "", cleanup: async () => {} };
beforeAll(async () => {
  Object.assign(workspace, await sealWorkspaceRuntime());
});
afterAll(async () => {
  // a command's end may be staging a spare in the state directory: wait for it
  await discardSpareWorker();
  await workspace.cleanup();
});
const dirs: string[] = [];
afterEach(async () => {
  // a sandboxed command's end may still be staging a spare in a state directory: wait for it
  await discardSpareWorker();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function stateDir() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-self-check-")));
  dirs.push(dir);
  return dir;
}
const signal = () => AbortSignal.timeout(60_000);
const result = (exitCode: number) => ({
  stdout: "",
  stderr: "",
  exitCode,
  timedOut: false,
  truncated: false,
});

const darwin = process.platform === "darwin";

it.runIf(darwin)(
  "a real sandboxed worker on the sealed runtime passes, and leaves nothing behind",
  async () => {
    const dir = await stateDir();
    const deviceIds: string[] = [];
    const recording = async (request: MacWorkerRequest, s: AbortSignal) => {
      deviceIds.push(request.deviceId);
      return startMacOperationWorker(request, s);
    };
    expect(
      await macRestrictedSelfCheck(
        { stateDir: dir, runtimeHash: workspace.runtimeHash, startWorker: recording },
        signal(),
      ),
    ).toBeNull();
    // the temporary directory of the check's own device id is gone too
    expect(deviceIds).toHaveLength(1);
    const userTemp = macUserTempDir() ?? (await realpath(tmpdir()));
    expect(existsSync(join(userTemp, privateTempParentName(deviceIds[0] as string)))).toBe(false);
    // only the staged worker runtime stays; the scratch directories are gone
    expect((await readdir(dir)).filter((n) => n.startsWith("restricted-check-"))).toEqual([]);
    // and nothing of the check still writes there once it answered: it starts no spare worker
    let idle = false;
    void spareWorkerLoaded().then(() => {
      idle = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(idle).toBe(true);
    expect(await spareWorkerLoaded()).toBeUndefined();
    const staged = await readdir(join(dir, "operation-runtime"));
    expect(staged.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  },
);

it.runIf(darwin)(
  "a runtime hash that was never verified fails the check with the reason",
  async () => {
    const dir = await stateDir();
    const reason = await macRestrictedSelfCheck(
      { stateDir: dir, runtimeHash: "0".repeat(64) },
      signal(),
    );
    expect(reason).toMatch(/self-check failed: .*attested/);
    expect((await readdir(dir)).filter((n) => n.startsWith("restricted-check-"))).toEqual([]);
  },
);

/** The real worker with `change` applied to its request. */
const changed =
  (change: (r: MacWorkerRequest) => MacWorkerRequest) =>
  (request: MacWorkerRequest, s: AbortSignal) =>
    startMacOperationWorker(change(request), s);

it.runIf(darwin)("a real worker without the deny list fails the check", async () => {
  const dir = await stateDir();
  const startWorker = changed((r) => ({ ...r, fixed: { ...r.fixed, denyRead: [] } }));
  expect(
    await macRestrictedSelfCheck(
      { stateDir: dir, runtimeHash: workspace.runtimeHash, startWorker },
      signal(),
    ),
  ).toMatch(/read of a denied path went through/);
});

it.runIf(darwin)("a real worker writing beyond its root fails the check", async () => {
  const dir = await stateDir();
  const startWorker = changed((r) => ({
    ...r,
    rules: { ...r.rules, writeRoots: [join(r.rules.writeRoots[0] as string, "..")] },
  }));
  expect(
    await macRestrictedSelfCheck(
      { stateDir: dir, runtimeHash: workspace.runtimeHash, startWorker },
      signal(),
    ),
  ).toMatch(/write outside the write root went through/);
});

// A read probe passes only when its `cat` is refused: a `cat` that fails for every file (here a
// shell function shadowing it) would pass every probe, so a file in the root must read first.
it.runIf(darwin)(
  "a worker whose reads fail for every file fails the check (positive control)",
  async () => {
    const dir = await stateDir();
    const startWorker = changed((r) => ({
      ...r,
      args: { ...r.args, command: `cat() { return 1; }; ${r.args.command}` },
    }));
    expect(
      await macRestrictedSelfCheck(
        { stateDir: dir, runtimeHash: workspace.runtimeHash, startWorker },
        signal(),
      ),
    ).toMatch(/read of a file in the write root failed/);
  },
);

it("needs an attested runtime, and fails off macOS", async () => {
  const dir = await stateDir();
  expect(await macRestrictedSelfCheck({ stateDir: dir, platform: "darwin" }, signal())).toMatch(
    /attested runtime/,
  );
  expect(
    await macRestrictedSelfCheck(
      { stateDir: dir, runtimeHash: "a".repeat(64), platform: "linux" },
      signal(),
    ),
  ).toMatch(/macOS/);
});

it("asks one sandboxed worker for every probe and names the one that failed", async () => {
  const dir = await stateDir();
  const seen: MacWorkerRequest[] = [];
  const startWorker = (exitCode: number) => async (request: MacWorkerRequest) => {
    seen.push(request);
    await request.beforeLaunch();
    return {
      ready: Promise.resolve(),
      completion: Promise.resolve(result(exitCode)),
      cancel: async () => {},
    };
  };
  const input = { stateDir: dir, runtimeHash: "a".repeat(64), platform: "darwin" as const };
  expect(
    await macRestrictedSelfCheck({ ...input, startWorker: startWorker(0) }, signal()),
  ).toBeNull();
  const [request] = seen;
  if (!request) throw new Error("expected a request");
  expect(request.rules).toEqual({
    writeRoots: [expect.any(String)],
    privateHosts: [],
    publicNetwork: "open",
  });
  expect(request.rules.outsideSandbox).toBeUndefined();
  expect(request.runtimeHash).toBe("a".repeat(64));
  expect(request.fixed.denyRead).toHaveLength(1);
  expect(request.args.command).toContain(`${request.fixed.denyRead[0]}/secret`);
  expect(request.args.command).toContain(request.rules.writeRoots[0] as string);
  expect(request.args.command).toContain("/dev/tcp/192.0.2.1/");
  expect(request.args.command).toContain("http://10.255.255.1/");
  for (const [code, message] of [
    [3, /write outside the write root went through/],
    [4, /read of a denied path went through/],
    [5, /direct connection to a non-loopback address/],
    [6, /proxy did not refuse a private address/],
    [7, /read of a file in the write root failed/],
    [8, /read of an unrelated file failed/],
    [1, /the allowed write failed \(exit 1\)/],
  ] as const)
    expect(
      await macRestrictedSelfCheck({ ...input, startWorker: startWorker(code) }, signal()),
    ).toMatch(message);
  // a worker that never ends is bounded by the signal
  const stuck = async () => ({
    ready: Promise.resolve(),
    completion: new Promise<never>(() => {}),
    cancel: async () => {},
  });
  expect(
    await macRestrictedSelfCheck({ ...input, startWorker: stuck }, AbortSignal.timeout(50)),
  ).toMatch(/ran out of time/);
  const throwing = async () => {
    throw new Error("no sealed runtime");
  };
  expect(await macRestrictedSelfCheck({ ...input, startWorker: throwing }, signal())).toMatch(
    /self-check failed: no sealed runtime/,
  );
  expect(await readdir(dir)).toEqual([]);
});

it("a failed proof is retried on the next report after its interval, not disabled for good", async () => {
  let clock = 0;
  const outcomes: (string | null)[] = ["busy machine", null];
  const proof = createRestrictedProof(async () => outcomes.shift() ?? null, {
    timeoutMs: 1000,
    retryMs: 100,
    now: () => clock,
  });
  expect(proof.failure()).toMatch(/not been checked/);
  await proof.attempt();
  expect(proof.failure()).toBe("busy machine");
  // within the interval a report does not run it again
  await proof.refresh();
  expect(proof.failure()).toBe("busy machine");
  clock = 150;
  await proof.refresh();
  expect(proof.failure()).toBeNull();
  // a held proof is never checked again
  await proof.refresh();
  expect(outcomes).toEqual([]);
});
