import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boundary, checkManifest, job, manifest, supervise } from "./run.mjs";

const args = ["123", "1", "a".repeat(40), "b".repeat(64), "20261216.1.0"];
const host = {
  platform: "linux",
  version: "v24.15.0",
  arch: "x64",
  uid: 1000,
  gid: 1000,
  interfaces: ["lo"],
  env: [],
  pid: 1,
  socket: false,
  status:
    ["Inh", "Prm", "Eff", "Bnd", "Amb"].map((k) => "Cap" + k + ":\t0000000000000000").join("\n") +
    "\nNoNewPrivs:\t1\nSeccomp:\t2\n",
};
test("rejects stale or ambiguous job identities and extra arguments", () => {
  assert.equal(job(args).revision, args[2]);
  for (const change of [
    [0, "0"],
    [1, "+2"],
    [2, "HEAD"],
    [3, "../identity"],
    [4, "\n"],
    [5, "extra"],
  ]) {
    const copy = args.slice();
    copy[change[0]] = change[1];
    assert.throws(() => job(copy));
  }
});
test("requires an unprivileged clean PID namespace and loopback only", () => {
  boundary(host);
  for (const patch of [
    { uid: 0 },
    { gid: 0 },
    { interfaces: ["lo", "eth0"] },
    { pid: 2 },
    { env: ["HOME"] },
    { socket: true },
    { status: host.status.replace("0000", "0001") },
    { arch: "arm64" },
    { version: "v24.14.0" },
    { status: "" },
  ])
    assert.throws(() => boundary({ ...host, ...patch }));
});
function directory(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "provider-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "raw"));
  writeFileSync(join(dir, "status.json"), "{}\n");
  return dir;
}
test("binds only regular evidence to its attempt, rejecting unsafe names, paths and mutation", (t) => {
  const dir = directory(t);
  const id = job(args);
  const sealed = manifest(dir, id);
  checkManifest(dir, id, sealed);
  assert.throws(() => checkManifest(dir, { ...id, attempt: "2" }, sealed));
  for (const key of ["hidden.log", "raw/162.jsonl", "raw/-1.jsonl", "raw/01.jsonl", ".git"]) {
    writeFileSync(join(dir, key), "");
    assert.throws(() => manifest(dir, id));
    rmSync(join(dir, key));
  }
  symlinkSync("../status.json", join(dir, "raw/1.jsonl"));
  assert.throws(() => manifest(dir, id));
  rmSync(join(dir, "raw/1.jsonl"));
  writeFileSync(join(dir, "status.json"), "changed");
  assert.throws(() => checkManifest(dir, id, sealed));
});
function fake() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill(signal) {
      this.signal = signal;
      queueMicrotask(() => this.emit("close", null, signal));
      return true;
    },
  });
  return child;
}
test("clean exit alone cannot finish a child before output closes", async () => {
  const child = fake();
  const s = supervise((_file, _argv, opts) => {
    assert.deepEqual(opts.env, {});
    assert.deepEqual(opts.execArgv, []);
    return child;
  });
  assert.throws(() => s.spawn("../elsewhere"));
  const { done } = s.spawn("client");
  let settled = false;
  done.then(() => {
    settled = true;
  });
  child.emit("exit", 0, null);
  await Promise.resolve();
  assert(!settled);
  child.emit("close", 0, null);
  await done;
  assert.equal(await s.stop(), true);
});
test("deadline stops later dispatch, kills all owned children and retains failure", async () => {
  let fire;
  const children = [fake(), fake()];
  let count = 0;
  const s = supervise(
    () => children[count++],
    (fn) => {
      fire = fn;
      return () => {};
    },
  );
  const job = s.phase("ready", async () => {
    const a = s.spawn("upstream");
    s.spawn("client");
    await a.done;
  });
  fire();
  await assert.rejects(job);
  assert.throws(() => s.spawn("client"));
  assert.equal(await s.stop(), false);
  assert(children.every((child) => child.signal === "SIGKILL"));
});
test("nonzero child close remains a failure after the caller catches it", async () => {
  const child = fake(),
    s = supervise(() => child);
  const { done } = s.spawn("upstream");
  child.emit("close", 1, null);
  await assert.rejects(done);
  assert.equal(await s.stop(), false);
});

test("rejects foreign fields and preserves partial measurements without diagnostic contents", async () => {
  const { safeRow } = await import("./run.mjs");
  const row = {
    provider: "ark",
    arm: "B",
    model: "doubao-seed-2-0-lite-260428",
    slot: 0,
    request: 0,
    phase: "warmup",
    previous: null,
    outcome: "failed",
    closed: false,
  };
  assert.deepEqual(safeRow(row), row);
  for (const patch of [
    { debug: "unexpected" },
    { role: "user" },
    { attempts: "123" },
    { provider: "other" },
    { model: "other" },
    { eventHash: "raw" },
    { outcome: "error text" },
    { previous: -1 },
  ]) {
    assert.throws(() => safeRow({ ...row, ...patch }));
  }
});
test("a fresh supervisor rejects contaminated environment, incomplete cleanup and unexpected phases", async () => {
  const { isolatedHost } = await import("./run.mjs");
  assert.throws(() => isolatedHost());
  const s = supervise(() => fake());
  await assert.rejects(s.phase("unknown", async () => true));
  s.spawn("client");
  assert.equal(await s.stop(), false);
});

test("artifact recheck validates every row even for incomplete runs", async () => {
  const { checkRaw } = await import("./run.mjs");
  const header = { header: "0".repeat(64), index: 0 };
  const block = JSON.stringify(header) + "\n";
  const row = { row: { provider: "bailian", outcome: "failed" } };
  assert.doesNotThrow(() => checkRaw(block + JSON.stringify(row) + "\n", 0));
  for (const data of [
    block + "{}\n",
    block + JSON.stringify({ row: { message: "private" } }) + "\n",
    block + "{",
    block + JSON.stringify({ close: { stopReason: "private" } }) + "\n",
  ]) {
    assert.throws(() => checkRaw(data, 0));
  }
  assert.throws(() => checkRaw(block, 1));
});
test("requires a real preflight, every control block and clean phase coverage", async () => {
  const { checkPhases } = await import("./run.mjs");
  assert.throws(() => checkPhases([]));
  const { schedule } = await import("./results.mjs");
  const phases = ["preflight", "ready", "ready", "ready"];
  for (const k of ["routing", "deny", "pressure", "headers", "partial", "early", "waiter"]) {
    for (let i = 0; i < (["deny", "pressure", "waiter"].includes(k) ? 6 : 9); i++) {
      phases.push("reset");
      if (k === "routing") phases.push("discovery", "routing", "routing", "routing");
      else if (k === "deny") phases.push("deny");
      else phases.push("prime", ...Array(k === "pressure" || k === "waiter" ? 2 : 30).fill(k));
      phases.push("drain");
    }
  }
  for (const _ of schedule)
    phases.push("reset", "discovery", "prime", "warmup", "measured", "drain");
  phases.push("stop", "stop", "stop");
  const records = phases.map((name) => ({ name, ok: true, us: 100 }));
  checkPhases(records);
  for (const mode of ["preflight", "waiter", "partial", "measured", "stop"]) {
    const i = phases.indexOf(mode);
    assert.throws(() => checkPhases(records.toSpliced(i, 1)));
    assert.throws(() => checkPhases(records.with(i, { name: mode, ok: false, us: 100 })));
  }
});

test("only bounded relative module observations may leave preflight", async () => {
  const { modulesEvidence } = await import("./run.mjs");
  const edge = {
    parent: "packages/kernel/dist/net/proxy.js",
    specifier: "undici",
    file: "vendor/7/node_modules/undici/index.js",
    sha256: "a".repeat(64),
  };
  const entry = { ...edge, version: "undici@8.12.3" };
  modulesEvidence({ resolved: [entry], observed: [edge] });
  for (const change of [
    { parent: "/tmp/path" },
    { file: "../private" },
    { specifier: "bad value" },
    { cause: "extra" },
  ]) {
    assert.throws(() => modulesEvidence({ resolved: [entry], observed: [{ ...edge, ...change }] }));
  }
});

test("partial collection is replayable but never eligible, even with a clean shutdown", async (t) => {
  const { inspect } = await import("./run.mjs");
  const { createRecorder } = await import("./results.mjs");
  const root = directory(t);
  const id = job(args);
  const facts = {
    node: "v24.15.0",
    platform: "linux",
    arch: "x64",
    cpuHash: "a".repeat(64),
    memory: 2048,
    cores: 4,
    available: 4,
    kernel: "6.8.0-azure",
  };
  const identity = {
    runId: id.runId,
    attempt: id.attempt,
    revision: id.revision,
    host: facts,
    inputs: { build: id.buildSha256, image: id.image },
  };
  createRecorder(join(root, "raw"), identity).finish("collection-incomplete");
  const status = { id, identity, success: false, clean: true, empty: true, phases: [], bytes: 0 };
  const set = (x) => writeFileSync(join(root, "status.json"), JSON.stringify(x) + "\n");
  set(status);
  assert.equal(inspect(root, id, manifest(root, id)).exitCode, 2);
  for (const patch of [
    { success: true },
    { bytes: 1 },
    { url: "private" },
    { phases: [{ name: "bogus", ok: false, us: 1 }] },
  ]) {
    set({ ...status, ...patch });
    assert.throws(() => inspect(root, id, manifest(root, id)));
  }
  set(status);
  writeFileSync(join(root, "raw/index.json"), '{"stopReason":"private"}\n');
  assert.throws(() => inspect(root, id, manifest(root, id)));
});

test("control evidence binds each measured arm and every abort repetition", async () => {
  const { controlOrder, checkControls } = await import("./run.mjs");
  const list = controlOrder();
  assert.equal(list.filter((x) => x.phase === "measured").length, 162);
  assert.equal(list.filter((x) => x.phase === "waiter").length, 6);
  assert.equal(list.filter((x) => x.phase === "partial" && x.repetition !== undefined).length, 270);
  checkControls(list, true);
  const { verifyControls } = await import("./controls.mjs");
  assert.throws(() => verifyControls(list));
  for (const i of [0, 32, list.length - 1]) {
    assert.throws(() => checkControls(list.toSpliced(i, 1), true));
    assert.throws(() => checkControls(list.with(i, { ...list[i], arm: "other" }), true));
  }
});

test("requires an independent receipt before export and rejects replacement seals", async (t) => {
  const { checkedSeal } = await import("./run.mjs");
  const { hashFile } = await import("./identity.mjs");
  const root = directory(t);
  const path = join(root, "seal.json");
  writeFileSync(path, "{}\n");
  const receipt = hashFile(path);
  assert.deepEqual(checkedSeal(path, receipt), {});
  assert.throws(() => checkedSeal(path, "no digest"));
  writeFileSync(path, "[]\n");
  assert.throws(() => checkedSeal(path, receipt));
});

test("sealing cuts off late observations even from a failed phase", async () => {
  const { barrier } = await import("./run.mjs");
  const events = [];
  const sink = barrier();
  const publish = sink.wrap((x) => events.push(x));
  publish("retained");
  sink.seal();
  publish("late");
  assert.deepEqual(events, ["retained"]);
});

test("untrusted build metadata cannot escape on either path", async () => {
  const { buildEvidence } = await import("./run.mjs");
  const { inputs, expected } = await import("./identity.mjs");
  const digest = "a".repeat(64);
  const pair = { before: digest, after: digest };
  const source = {
    schema: "provider-build-v1",
    node: "v24.15.0",
    pnpm: "10.34.3",
    inputs,
    projections: expected,
    originalSha256: "f7e84cf9b4e510f8dfa5d97da85406e5ba9c0965c9471b2a6121022c5fc486e8",
    projectedSha256: "a5817fc8b6cd59ac8f3f88ea20e2f6bbb7c42173e4a4ef16029a1b6a1b850986",
    compilerSha256: digest,
    nodeSha256: digest,
    graphSha256: digest,
    fixtures: { ark: pair, bailian: pair, deepseek: pair },
    inventory: { files: 1, links: 1, filesSha256: digest, linksSha256: digest },
  };
  const id = job(args);
  const proof = buildEvidence({ ...source, graph: { unverified: "never publish" } }, id, true);
  assert(!JSON.stringify(proof).includes("unverified"));
  buildEvidence(proof, id, false);
  for (const patch of [
    { note: "/tmp/path" },
    { projectedSha256: digest },
    { inputs: {} },
    { fixtures: { ...source.fixtures, ark: { ...pair, path: "private" } } },
  ]) {
    assert.throws(() => buildEvidence({ ...source, graph: {}, ...patch }, id, true));
    assert.throws(() => buildEvidence({ ...proof, ...patch }, id, false));
  }
});

test("download verdict requires the collector and external cleanup", async () => {
  const { outerVerdict } = await import("./run.mjs");
  const id = job(args);
  const normal = "123 1 " + args[2] + " complete clean 0\n";
  assert.equal(outerVerdict(id, normal, "0\n", 0), 0);
  for (const failure of ["forced", "unknown"])
    assert.equal(outerVerdict(id, normal.replace("clean", failure), "0\n", 0), 2);
  assert.equal(outerVerdict(id, normal, "137\n", 0), 2);
  assert.equal(outerVerdict(id, normal, "0\n", 1), 2);
  assert.equal(outerVerdict(id, normal.replace("clean 0", "clean 1"), "0\n", 1), 1);
  assert.equal(outerVerdict(id, normal.replace("123 ", "124 "), "0\n", 0), 2);
});

test("recover only closed blocks when the collector exits before its final seal", async (t) => {
  const { checkpoint, recover } = await import("./run.mjs");
  const { createRecorder, schedule, createPhaseClock } = await import("./results.mjs");
  const parent = directory(t),
    root = join(parent, "evidence"),
    raw = join(root, "raw");
  mkdirSync(root);
  mkdirSync(raw);
  const id = job(args);
  const identity = {
    runId: id.runId,
    attempt: id.attempt,
    revision: id.revision,
    inputs: { build: id.buildSha256, image: id.image },
    host: {
      node: "v24.15.0",
      platform: "linux",
      arch: "x64",
      kernel: "6.8.0",
      cpuHash: "a".repeat(64),
      cores: 4,
      available: 4,
      memory: 2000,
    },
  };
  const log = createRecorder(raw, identity);
  const item = schedule[0];
  let now = 0;
  for (const phase of ["warmup", "measured"]) {
    const rows = [];
    const clock = createPhaseClock(
      phase,
      () => now,
      (stamp) =>
        rows.push({
          ...item,
          ...stamp,
          firstUs: stamp.admitUs + 5,
          deltas: 4,
          payloadHash: "df5d66221737c4b2541a98e50a7aced82ca3c98a28b221c14e6dec06a0833809",
          eventHash: "44a10402fdead8c08e29d8a22d373ca010989e16957ac014844bb738902f837c",
          usageHash: "e1cc88a2437e228f0b6d9db4ff21416bed1c5a94c6a99055caff844955b6f166",
          role: "assistant",
          attempts: 1,
          terminal: true,
          closed: true,
          outcome: "ok",
        }),
    );
    clock.begin(0);
    for (const row of rows) {
      now = row.admitUs + 1000;
      clock.finish(row);
    }
    for (const row of rows) log.append(row);
  }
  log.close({ ...item, attempted: 256, completed: 256, closed: true, stopReason: null });
  const commit = checkpoint(parent, id, identity);
  commit([{ name: "drain", ok: true, us: 100 }], 0, 1);
  writeFileSync(join(raw, "1.jsonl"), "partial");
  const dest = join(parent, "safe");
  mkdirSync(dest);
  const result = recover(parent, dest, id);
  assert.equal(result.exitCode, 2);
  assert.equal(result.measured, 192, result.invalid[0]?.reason);
  assert.equal(result.stopReason, "collection-incomplete");
  assert.throws(() => recover(parent, dest, { ...id, attempt: "2" }));
});
