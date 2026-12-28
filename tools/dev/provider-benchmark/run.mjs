import assert from "node:assert/strict";
import { fork } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, cpus, networkInterfaces, release, totalmem } from "node:os";
import { join } from "node:path";
import { validateEvidence, verifyControls } from "./controls.mjs";
import { checkSourceEvidence, expected, hashFile, inputs, sha, verifyBuild } from "./identity.mjs";
import { closeFields, createRecorder, replay, rowFields, schedule } from "./results.mjs";

export function job(values) {
  assert.equal(values.length, 5);
  const [runId, attempt, revision, buildSha256, image] = values;
  for (const x of [runId, attempt]) assert.match(x, /^[1-9]\d{0,19}$/);
  assert.match(revision, /^[0-9a-f]{40}$/);
  assert.match(buildSha256, /^[0-9a-f]{64}$/);
  assert.match(image, /^\d{8}\.\d+\.\d+$/);
  return { runId, attempt, revision, buildSha256, image };
}
export function boundary(h) {
  assert.equal(h.pid, 1);
  assert(h.uid > 0 && h.gid > 0);
  assert.equal(h.platform, "linux");
  assert.equal(h.version, "v24.15.0");
  assert.equal(h.arch, "x64");
  assert.deepEqual(h.interfaces, ["lo"]);
  assert.deepEqual(h.env, []);
  assert.equal(h.socket, false);
  for (const k of ["Inh", "Prm", "Eff", "Bnd", "Amb"])
    assert.match(h.status, new RegExp(`^Cap${k}:\\s+0+$`, "m"));
  assert.match(h.status, /^NoNewPrivs:\s+1$/m);
  assert.match(h.status, /^Seccomp:\s+2$/m);
}
const files = new Set([
  "status.json",
  "modules.json",
  "identity.json",
  "controls.jsonl",
  "raw/index.json",
  ...schedule.map((_, i) => `raw/${i}.jsonl`),
]);
export function manifest(root, id) {
  assert.equal(realpathSync(root), root);
  const artifacts = {};
  let bytes = 0;
  function visit(key) {
    const path = join(root, key);
    const stat = lstatSync(path);
    if (key === "raw") {
      assert(stat.isDirectory());
      for (const name of readdirSync(path).sort()) visit(`raw/${name}`);
      return;
    }
    assert(files.has(key) && stat.isFile() && stat.nlink === 1 && stat.size <= 16 * 1024 ** 2);
    bytes += stat.size;
    assert(bytes <= 96 * 1024 ** 2);
    artifacts[key] = hashFile(path);
  }
  for (const name of readdirSync(root).sort()) visit(name);
  assert(artifacts["status.json"]);
  return { schema: "benchmark-files-v1", id, artifacts };
}
export function checkManifest(root, id, sealed) {
  assert.deepEqual(manifest(root, id), sealed);
}
function timer(callback, ms) {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
}
const limits = {
  preflight: 120,
  ready: 30,
  reset: 30,
  discovery: 30,
  prime: 30,
  routing: 30,
  deny: 30,
  pressure: 30,
  waiter: 30,
  headers: 30,
  partial: 30,
  early: 30,
  warmup: 30,
  measured: 60,
  drain: 30,
  stop: 30,
};
export function supervise(start = fork, arm = timer, observe = () => {}) {
  const active = new Map();
  let closed = false,
    failed = false;
  function cancel() {
    closed = true;
    failed = true;
    for (const child of active.keys()) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* The outer container is the final process boundary. */
      }
    }
  }
  function spawn(role, args = []) {
    assert(!closed && ["preflight", "client", "upstream"].includes(role));
    const script = new URL(role === "preflight" ? "./run.mjs" : `./${role}.mjs`, import.meta.url);
    const child = start(script, args, {
      env: {},
      execArgv: [],
      silent: true,
      serialization: "json",
    });
    const done = new Promise((resolve, reject) => {
      let error = false;
      const fail = () => {
        error = true;
        failed = true;
      };
      child.on("error", fail);
      // Output may contain private details. Drain both pipes without logging either.
      for (const pipe of [child.stdout, child.stderr]) {
        pipe.on("error", fail);
        pipe.on("data", () => {});
      }
      child.once("close", (code, signal) => {
        active.delete(child);
        if (error || code !== 0 || signal !== null) {
          fail();
          reject(new Error("child"));
        } else resolve();
      });
    });
    active.set(child, done);
    done.catch(() => cancel());
    return { child, done };
  }
  async function phase(name, fn) {
    assert(!closed && Object.hasOwn(limits, name));
    let disarm;
    const begin = process.hrtime.bigint();
    let passed = false;
    try {
      const deadline = new Promise((_, reject) => {
        disarm = arm(() => {
          cancel();
          reject(new Error("deadline"));
        }, limits[name] * 1000);
      });
      const result = await Promise.race([deadline, fn()]);
      assert(!failed && process.hrtime.bigint() - begin < BigInt(limits[name]) * 1000000000n);
      passed = true;
      return result;
    } catch (error) {
      cancel();
      throw error;
    } finally {
      disarm();
      observe(name, passed, Number((process.hrtime.bigint() - begin) / 1000n));
    }
  }
  async function stop() {
    closed = true;
    if (active.size) cancel();
    let clear;
    try {
      await Promise.race([
        Promise.allSettled([...active.values()]),
        new Promise((resolve) => {
          clear = timer(resolve, 5000);
        }),
      ]);
      return !failed && !active.size;
    } finally {
      clear();
    }
  }
  return { spawn, phase, stop, cancel };
}

export function isolatedHost() {
  boundary({
    pid: process.pid,
    uid: process.getuid(),
    gid: process.getgid(),
    platform: process.platform,
    version: process.version,
    arch: process.arch,
    interfaces: Object.keys(networkInterfaces()),
    env: Object.keys(process.env),
    socket: ["/var/run/docker.sock", "/run/containerd/containerd.sock"].some((p) => existsSync(p)),
    status: readFileSync("/proc/self/status", "utf8"),
  });
  const cpu = cpus();
  assert(cpu.length > 0);
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    kernel: release(),
    cpuHash: sha(cpu[0].model),
    cores: cpu.length,
    available: availableParallelism(),
    memory: totalmem(),
  };
}

const kinds = {
  provider: ["ark", "deepseek", "bailian"],
  model: [...new Set(schedule.map((x) => x.model))],
  arm: ["A", "B", "C"],
  outcome: ["ok", "failed"],
  role: ["assistant"],
  phase: ["warmup", "measured"],
  stopReason: [null],
  closed: [true, false],
  terminal: [true, false],
};
export function safeRow(value, fields = rowFields) {
  assert(value && Object.getPrototypeOf(value) === Object.prototype);
  for (const [k, v] of Object.entries(value)) {
    assert(fields.includes(k));
    if (Object.hasOwn(kinds, k)) assert(kinds[k].includes(v));
    else if (k.endsWith("Hash")) assert.match(v, /^[a-f0-9]{64}$/);
    else if (k !== "previous" || v !== null) assert(Number.isSafeInteger(v) && v >= 0);
  }
  return value;
}
const build = "/inputs/build";
const metadata = "/inputs/identity.json";
const out = "/out/evidence";
const raw = join(out, "raw");
const text = (x) => `${JSON.stringify(x)}\n`;
const save = (file, data) => writeFileSync(file, text(data), { flag: "wx" });
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
function checkedInput(expected) {
  assert.equal(hashFile(metadata), expected);
  assert(lstatSync(metadata).size < 4 * 1024 ** 2);
  return read(metadata);
}
function solo() {
  assert.deepEqual(
    readdirSync("/proc").filter((x) => /^\d+$/.test(x)),
    ["1"],
  );
}
async function collect(id, host) {
  solo();
  assert.deepEqual(readdirSync("/out"), []);
  mkdirSync(out);
  mkdirSync(raw);
  const identity = {
    runId: id.runId,
    attempt: id.attempt,
    revision: id.revision,
    host,
    inputs: { build: id.buildSha256, image: id.image },
  };
  const log = createRecorder(raw, identity);
  const phases = [];
  let stopped = false;
  const commit = checkpoint("/out", id, identity);
  let count = 0;
  const s = supervise(fork, timer, (name, ok, us) => {
    phases.push({ name, ok, us });
    if (ok && (name === "preflight" || name === "drain")) commit(phases, bytes, count);
  });
  let bytes = 0;
  const cancel = () => {
    stopped = true;
    s.cancel();
  };
  process.once("SIGTERM", cancel);
  const clear = timer(cancel, 3000000);
  let success = false;
  const gate = barrier();
  try {
    const input = checkedInput(id.buildSha256);

    await s.phase("preflight", async () => {
      const { child, done } = s.spawn("preflight", ["preflight", id.buildSha256]);
      let modules;
      child.on("message", (v) => {
        if (modules) cancel();
        else modules = v;
      });
      await done;
      assert(modules?.observed?.length && modules.resolved?.length);
      save(join(out, "identity.json"), buildEvidence(input, id, true));
      save(join(out, "modules.json"), modulesEvidence(modules));
    });
    solo();
    const { runExperiment } = await import("./controls.mjs");
    await runExperiment({
      build,
      spawn: s.spawn,
      phase: s.phase,
      record: gate.wrap((value) => {
        const line = text(validateEvidence(value));
        bytes += Buffer.byteLength(line);
        assert(bytes <= 16 * 1024 ** 2);
        appendFileSync(join(out, "controls.jsonl"), line);
      }),
      recorder: {
        append: gate.wrap((row) => log.append(safeRow(row))),
        close: gate.wrap((close) => {
          log.close(safeRow(close, closeFields));
          count++;
        }),
      },
    });
    success = true;
  } catch {
    cancel();
  } finally {
    gate.seal();
    clear();
    const clean = await s.stop();
    let empty = false;
    try {
      solo();
      empty = true;
    } catch {
      stopped = true;
    }
    success = success && clean && empty && !stopped;
    log.finish(success ? null : "collection-incomplete");
    save(join(out, "status.json"), { id, identity, phases, success, clean, empty, bytes });
    save("/out/seal.json", manifest(out, id));
  }
  return success ? 0 : 2;
}

export function checkRaw(data, index) {
  const lines = data.split("\n");
  assert.equal(lines.pop(), "");
  const first = lines.shift();
  const header = JSON.parse(first);
  assert.equal(JSON.stringify(header), first);
  assert.deepEqual(header, { header: header.header, index });
  assert.match(header.header, /^[a-f0-9]{64}$/);
  assert(lines.length <= 257);
  for (const line of lines) {
    const item = JSON.parse(line);
    assert.equal(line, JSON.stringify(item));
    if (Object.hasOwn(item, "row")) assert.deepEqual(item, { row: safeRow(item.row) });
    else assert.deepEqual(item, { close: safeRow(item.close, closeFields) });
  }
}
export function checkPhases(records) {
  const names = ["preflight", "ready", "ready", "ready"];
  function repeat(count, ...phases) {
    for (let i = 0; i < count; i++) names.push("reset", ...phases, "drain");
  }
  repeat(9, "discovery", "routing", "routing", "routing");
  repeat(6, "deny");
  repeat(6, "prime", "pressure", "pressure");
  for (const operation of ["headers", "partial", "early"])
    repeat(9, "prime", ...Array(30).fill(operation));
  repeat(6, "prime", "waiter", "waiter");
  repeat(schedule.length, "discovery", "prime", "warmup", "measured");
  names.push("stop", "stop", "stop");
  assert.deepEqual(
    records.map((x) => x.name),
    names,
  );
  for (const p of records) assert(p.ok && p.us < limits[p.name] * 1e6);
}

export function modulesEvidence(data) {
  assert.deepEqual(Object.keys(data).sort(), ["observed", "resolved"]);
  for (const kind of ["observed", "resolved"]) {
    const entries = data[kind];
    assert(Array.isArray(entries) && entries.length && entries.length <= 20000);
    for (const item of entries) {
      const { parent, file, specifier, sha256, version } = item;
      const clean = { parent, file, specifier, sha256 };
      if (kind === "resolved") {
        assert.match(version, /^[a-z0-9-]+@\d+\.\d+\.\d+$/);
        clean.version = version;
      }
      assert.deepEqual(item, clean);
      assert.match(sha256, /^[0-9a-f]{64}$/);
      for (const part of [parent, file, specifier]) {
        assert.match(part, /^[A-Za-z0-9_@-][A-Za-z0-9_@.+/-]{0,511}$/);
        assert(!part.split("/").includes(".."));
      }
    }
  }
  return data;
}

function appendControlKind(ordered, kind, provider, arm) {
  const push = (phase, extra) => ordered.push({ provider, arm, phase, ...extra });
  if (kind === "routing") {
    for (const phase of ["discovery", "routing", "routing", "mismatch"]) push(phase);
  } else if (kind === "deny") {
    push("deny");
  } else {
    push("prime");
    if (["pressure", "waiter"].includes(kind)) push("establish");
    else for (let repetition = 0; repetition < 30; repetition++) push(kind, { repetition });
    push(kind);
  }
  push("drain");
}

export function controlOrder() {
  const ordered = [];
  for (const kind of ["routing", "deny", "pressure", "headers", "partial", "early", "waiter"]) {
    for (const provider of ["ark", "bailian", "deepseek"]) {
      for (const arm of "ABC") {
        if (arm === "A" && ["deny", "pressure", "waiter"].includes(kind)) continue;
        appendControlKind(ordered, kind, provider, arm);
      }
    }
  }
  for (const { arm, provider, block, concurrency } of schedule) {
    for (const phase of ["discovery", "prime", "warmup", "measured", "drain"]) {
      ordered.push({ arm, provider, block, concurrency, phase });
    }
  }
  return ordered;
}
export function checkControls(rows, complete) {
  const expected = controlOrder();
  if (complete) assert.equal(rows.length, expected.length);
  for (const [i, row] of rows.entries()) {
    const { phase, provider, arm, concurrency, block, repetition } = row;
    const label = JSON.parse(
      JSON.stringify({ phase, provider, arm, concurrency, block, repetition }),
    );
    assert.deepEqual(label, expected[i]);
    if (complete) assert(!Object.hasOwn(row, "interruption"));
  }
}
function canonical(path) {
  const data = read(path);
  assert.equal(readFileSync(path, "utf8"), text(data));
  return data;
}
function validateHost(h) {
  const { node, platform, arch, kernel, cpuHash, cores, available, memory } = h;
  assert.deepEqual(h, {
    node: "v24.15.0",
    platform: "linux",
    arch: "x64",
    kernel,
    cpuHash,
    cores,
    available,
    memory,
  });
  assert.equal(node, "v24.15.0");
  assert.equal(platform, "linux");
  assert.equal(arch, "x64");
  assert.match(kernel, /^[a-zA-Z0-9_.+-]{1,96}$/);
  assert.match(cpuHash, /^[a-f0-9]{64}$/);
  for (const n of [cores, available, memory]) assert(Number.isSafeInteger(n) && n > 0);
}
function inspectRawDirectory(root, identity, success, artifacts) {
  const dir = join(root, "raw");
  const index = canonical(join(dir, "index.json"));
  const { hashes } = index;
  assert.deepEqual(index, {
    schema: "provider-results-v1",
    identity,
    hashes,
    stopReason: success ? null : "collection-incomplete",
  });
  assert(Array.isArray(hashes) && hashes.length <= schedule.length);
  assert.equal(readdirSync(dir).length, hashes.length + 1);
  for (const [i, hash] of hashes.entries()) {
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(hash, artifacts[`raw/${i}.jsonl`]);
    checkRaw(readFileSync(join(dir, `${i}.jsonl`), "utf8"), i);
  }
  return dir;
}

export function inspect(root, id, sealed) {
  checkManifest(root, id, sealed);
  const artifacts = sealed.artifacts;
  const status = canonical(join(root, "status.json"));
  const { identity, phases, success, clean, empty, bytes } = status;
  assert.deepEqual(status, { id, identity, phases, success, clean, empty, bytes });
  const host = identity.host;
  validateHost(host);
  assert.deepEqual(identity, {
    runId: id.runId,
    attempt: id.attempt,
    revision: id.revision,
    host,
    inputs: { build: id.buildSha256, image: id.image },
  });
  for (const b of [success, clean, empty]) assert.equal(typeof b, "boolean");
  for (const p of phases) {
    const { name, ok, us } = p;
    assert.deepEqual(p, { name, ok, us });
    assert(
      Object.hasOwn(limits, name) && typeof ok === "boolean" && Number.isSafeInteger(us) && us >= 0,
    );
  }
  if (artifacts["identity.json"]) buildEvidence(canonical(join(root, "identity.json")), id, false);
  if (artifacts["modules.json"]) modulesEvidence(canonical(join(root, "modules.json")));
  if (success) {
    assert(clean && empty && artifacts["identity.json"] && artifacts["modules.json"]);
    checkPhases(phases);
  }
  const data = artifacts["controls.jsonl"]
    ? readFileSync(join(root, "controls.jsonl"), "utf8")
    : "";
  assert.equal(Buffer.byteLength(data), bytes);
  const lines = data.split("\n");
  assert.equal(lines.pop(), "");
  const controls = lines.map((line) => {
    const value = validateEvidence(JSON.parse(line));
    assert.equal(JSON.stringify(value), line);
    return value;
  });
  if (success) {
    checkControls(controls, true);
    verifyControls(controls);
  }
  const dir = inspectRawDirectory(root, identity, success, artifacts);
  const result = replay(dir, identity);
  assert(success || result.exitCode === 2);
  return result;
}

export function barrier() {
  let sealed = false;
  return {
    wrap: (fn) => (x) => {
      if (!sealed) fn(x);
    },
    seal() {
      sealed = true;
    },
  };
}

export function checkedSeal(path, expected) {
  assert.match(expected, /^[a-f0-9]{64}$/);
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.nlink === 1 && stat.size <= 65536);
  assert.equal(hashFile(path), expected);
  return canonical(path);
}
function publish(id, digest, mode) {
  const seal = checkedSeal("/out/seal.json", digest);
  const result = inspect(out, id, seal);
  if (mode === "inspect") {
    assert.deepEqual(readdirSync("/export"), []);
    const target = "/export/evidence";
    mkdirSync(target);
    mkdirSync(join(target, "raw"));
    for (const key of Object.keys(seal.artifacts)) {
      writeFileSync(join(target, key), readFileSync(join(out, key)), { flag: "wx" });
    }
    checkManifest(target, id, seal);
    save("/export/seal.json", seal);
    assert.equal(hashFile("/export/seal.json"), digest);
    save("/export/summary.json", result);
  } else {
    assert.deepEqual(canonical("/out/summary.json"), result);
  }
  return result.exitCode;
}

async function main([mode, ...values]) {
  if (mode === "preflight") {
    assert.equal(values.length, 1);
    assert(process.send && process.connected);
    const [digest] = values;
    const evidence = await verifyBuild(build, checkedInput(digest), digest);
    await new Promise((resolve, reject) =>
      process.send(evidence, (e) => (e ? reject(e) : resolve())),
    );
    process.disconnect();
    return 0;
  }
  const host = isolatedHost();
  solo();
  if (mode === "collect") return collect(job(values), host);
  if (mode === "recover") return recover("/out", "/export", job(values)).exitCode;
  assert(mode === "inspect" || mode === "recheck" || mode === "download");
  const digest = values.pop();
  const id = job(values);
  const result = publish(id, digest, mode);
  if (mode === "download")
    return outerVerdict(
      id,
      bounded("/receipt/outcome.txt", 256).toString(),
      bounded("/receipt/collector-exit.txt", 8).toString(),
      result,
    );
  return result;
}
if (import.meta.main) {
  process.exitCode = 3;
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch {
    if (process.connected) process.disconnect();
    process.stderr.write("Benchmark prerequisites or evidence invalid.\n");
  }
}

// Only export bounded digests from a preflighted build. The complete graph stays private.
export function buildEvidence(input, id, rawInput) {
  const {
    originalSha256,
    projectedSha256,
    compilerSha256,
    nodeSha256,
    graphSha256,
    inventory,
    fixtures,
  } = input;
  const digest = (x) => assert.match(x, /^[0-9a-f]{64}$/);
  checkSourceEvidence(input);
  for (const h of [
    compilerSha256,
    nodeSha256,
    graphSha256,
    inventory.filesSha256,
    inventory.linksSha256,
  ])
    digest(h);
  const { files, links, filesSha256, linksSha256 } = inventory;
  assert.deepEqual(inventory, { files, links, filesSha256, linksSha256 });
  for (const n of [files, links]) assert(Number.isSafeInteger(n) && n > 0);
  assert.deepEqual(Object.keys(fixtures).sort(), ["ark", "bailian", "deepseek"]);
  for (const item of Object.values(fixtures)) {
    const { before, after } = item;
    digest(before);
    digest(after);
    assert.deepEqual(item, { before, after });
  }
  const common = {
    schema: "provider-build-v1",
    node: "v24.15.0",
    pnpm: "10.34.3",
    inputs,
    projections: expected,
    originalSha256,
    projectedSha256,
    compilerSha256,
    nodeSha256,
    graphSha256,
    inventory,
    fixtures,
  };
  const proof = { ...common, buildSha256: id.buildSha256 };
  assert.deepEqual(input, rawInput ? { ...common, graph: input.graph } : proof);
  return proof;
}
export function outerVerdict(id, status, code, verdict) {
  return code === "0\n" &&
    status === `${[id.runId, id.attempt, id.revision, "complete", "clean", verdict].join(" ")}\n`
    ? verdict
    : 2;
}

// Commit receipts between blocks only. Neither a torn temp file nor a later
// partial window can invalidate the preceding committed prefix.
export function checkpoint(parent, id, identity) {
  const hashes = [];
  return (phases, bytes, count) => {
    while (hashes.length < count)
      hashes.push(hashFile(join(parent, "evidence/raw", `${hashes.length}.jsonl`)));
    const draft = join(parent, "pending.json");
    save(draft, { id, identity, phases, bytes, hashes });
    renameSync(draft, join(parent, "checkpoint.json"));
  };
}
function bounded(file, limit = 16 * 1024 ** 2) {
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.nlink === 1 && stat.size <= limit && realpathSync(file) === file);
  return readFileSync(file);
}
export function recover(parent, dest, id) {
  const source = join(parent, "evidence");
  const receipt = JSON.parse(bounded(join(parent, "checkpoint.json"), 1024 ** 2));
  assert.deepEqual(receipt.id, id);
  const { identity, phases, bytes, hashes } = receipt;
  assert(Array.isArray(hashes) && hashes.length <= schedule.length);
  assert(Number.isSafeInteger(bytes) && bytes >= 0);
  const root = join(dest, "evidence"),
    dir = join(root, "raw");
  mkdirSync(root);
  mkdirSync(dir);
  const write = (key, data) => writeFileSync(join(root, key), data, { flag: "wx" });
  for (const key of ["identity.json", "modules.json"]) {
    if (existsSync(join(source, key))) write(key, bounded(join(source, key)));
  }
  if (bytes) {
    const data = bounded(join(source, "controls.jsonl"));
    assert(data.length >= bytes);
    write("controls.jsonl", data.subarray(0, bytes));
  }
  for (const [i, hash] of hashes.entries()) {
    const key = `raw/${i}.jsonl`;
    const block = bounded(join(source, key), 512 * 1024);
    assert.equal(sha(block), hash);
    write(key, block);
  }
  save(join(dir, "index.json"), {
    schema: "provider-results-v1",
    identity,
    hashes,
    stopReason: "collection-incomplete",
  });
  save(join(root, "status.json"), {
    id,
    identity,
    phases,
    success: false,
    clean: false,
    empty: false,
    bytes,
  });
  const seal = manifest(root, id);
  const result = inspect(root, id, seal);
  assert.equal(result.exitCode, 2);
  save(join(dest, "seal.json"), seal);
  save(join(dest, "summary.json"), result);
  return result;
}
