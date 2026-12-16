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
  const s = supervise((file, argv, opts) => {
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
