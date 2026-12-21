import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [isolatedRuntime, engineUrl, image, sharedDirectory, profile] = process.argv.slice(2);
assert(profile === undefined || profile === "engine-runsc", "Unknown resource smoke profile");
assert(
  isolatedRuntime && engineUrl && image && sharedDirectory && process.platform === "linux",
  "Run with the compiled isolated-runtime directory, private Engine proxy URL, image ID and guard staging directory on Linux",
);
const { startExtensionSandbox } = await import(
  pathToFileURL(resolve(isolatedRuntime, "sandbox.js")).href
);
const { createRpcBudget, IsolatedRpcPeer } = await import(
  pathToFileURL(resolve(isolatedRuntime, "rpc.js")).href
);
const packageRoot = await mkdtemp(join(sharedDirectory, "resource-probe-"));
const packageFiles = new Map();
const sandboxes = [];
let sequence = 0;

async function launch(handle, entry = "index.mjs") {
  const sandbox = await startExtensionSandbox({
    engineUrl,
    image,
    packageRoot,
    packageFiles,
    laneClass: "standard",
    priority: "demand",
    ...(profile === "engine-runsc" ? { runtime: "runsc" } : {}),
    stagingDir: sharedDirectory,
    sandboxId: randomUUID(),
  });
  sandboxes.push(sandbox);
  sandbox.stderr.on("data", (chunk) => process.stderr.write(chunk));
  const peer = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
    handle,
    budget: createRpcBudget({ framesPerSecond: 102, bytesPerSecond: 838_860 }),
    requestBudget: createRpcBudget({ framesPerSecond: 51, bytesPerSecond: 419_430 }),
  });
  const nonce = randomUUID();
  const ready = await peer.call(
    "initialize",
    { entry, mode: "deployment", nonce },
    { timeoutMs: 8_000 },
  );
  assert.equal(ready.nonce, nonce);
  assert.equal(ready.callbacks.length, 6);
  const configVersion = randomUUID();
  await peer.call(
    "config.prepare",
    { version: configVersion, config: {}, retire: [] },
    { timeoutMs: 8_000 },
  );
  return (tool, input) =>
    peer.call(
      "invoke",
      {
        callback: `tool:${tool}`,
        invocation: `probe-${++sequence}`,
        args: [input, {}],
        configVersion,
      },
      { timeoutMs: 8_000 },
    );
}

try {
  await chmod(packageRoot, 0o755);
  const files = {
    "index.mjs": await readFile(new URL("./extension-resource-fixture.mjs", import.meta.url)),
    "sibling.mjs":
      'import fixture from "./index.mjs"; export default { ...fixture, name: "extension-resource-sibling" };',
  };
  for (const [name, content] of Object.entries(files)) {
    const path = join(packageRoot, name);
    await writeFile(path, content);
    await chmod(path, 0o644);
    packageFiles.set(name, createHash("sha256").update(content).digest("hex"));
  }
  const healthy = await launch(() => assert.fail("Unexpected sibling broker call"), "sibling.mjs");
  if (profile === "engine-runsc") {
    // Check the actual worker after PID 1 has verified /proc/version and the synthetic
    // "Starting gVisor..." message. Sentry changed its release at ee08a593ac.
    const { release, limits, pids, cpu } = await healthy("limits", null);
    assert.ok(["4.4.0", "4.19.0-gvisor"].includes(release));
    assert.match(limits, /^Max open files\s+128\s+128\s+files\s*$/m);
    assert.match(limits, /^Max core file size\s+0\s+0\s+bytes\s*$/m);
    assert.match(limits, /^Max processes\s+32\s+32\s+processes\s*$/m);
    assert.equal(pids, "32");
    assert.equal(cpu, "5000 10000");
  }
  let phase;
  let duringPressure = 0;
  const probe = async () => {
    assert.equal(await healthy("echo", "sibling-alive"), "sibling-alive");
    duringPressure++;
  };
  const stress = await launch(async (method, body) => {
    assert.equal(method, "broker.kv.get");
    assert.deepEqual(body.args, [phase.name]);
    if (phase.name === "fds" || (phase.name === "rpc" && duringPressure === 0 && !phase.probing)) {
      phase.probing = true;
      await probe();
    } else phase.begin();
    return null;
  });

  const results = {};
  for (const name of ["cpu", "memory", "fds", "rpc"]) {
    duringPressure = 0;
    const { promise: started, resolve: begin } = Promise.withResolvers();
    phase = { name, begin };
    let finished = false;
    const workload = stress(name, null).finally(() => {
      finished = true;
    });
    if (name === "cpu" || name === "memory") {
      await Promise.race([started, workload]);
      while (!finished) {
        await wait(50);
        if (!finished) await probe();
      }
      assert.ok(duringPressure >= 2, `The sibling must serve while ${name} pressure is active`);
    }
    results[name] = { ...(await workload), siblingCalls: duringPressure };
    assert.ok(duringPressure > 0, "The sibling must serve during each pressure test");
    assert.equal(await healthy("echo", "after-pressure"), "after-pressure");
  }
  assert.ok(results.cpu.throttledPeriods > 0, "The CPU controller must throttle the workload");
  assert.ok(results.cpu.usedMs <= 0.65 * results.cpu.elapsedMs, "The CPU quota must bound usage");
  assert.equal(results.memory.limit, 192 * 1024 * 1024);
  assert.equal(results.memory.swap, 0);
  assert.equal(results.memory.signal, "SIGKILL");
  assert.ok(results.memory.oomKills > 0, "The memory controller must kill the excess allocation");
  assert.equal(results.fds.refusal, "EMFILE");
  assert.ok(results.fds.opened > 0 && results.fds.opened < 128);
  assert.ok(results.rpc.overloaded > 0, "The broker must refuse an excess request");
  assert.equal(results.rpc.accepted + results.rpc.overloaded, 72);
  console.log(JSON.stringify({ node: process.version, architecture: process.arch, ...results }));
} finally {
  try {
    await Promise.all(sandboxes.map((sandbox) => sandbox.close()));
  } finally {
    await rm(packageRoot, { recursive: true, force: true });
  }
}
