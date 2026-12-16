import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { payload } from "./controls.mjs";
import {
  compare,
  createPhaseClock,
  createRecorder,
  replay,
  schedule,
  validateBlock,
} from "./results.mjs";

const identity = {
  runId: "123",
  attempt: "1",
  revision: "a".repeat(40),
  host: { image: "ubuntu" },
  inputs: { build: "b".repeat(64) },
};

function samples(item, duration = 19000, gap = 0) {
  let time = 0;
  return ["warmup", "measured"].flatMap((phase) => {
    const rows = [];
    const clock = createPhaseClock(
      phase,
      () => {
        const stamp = time;
        time += gap;
        return stamp;
      },
      (stamp) => {
        rows.push({
          ...item,
          ...stamp,
          firstUs: stamp.admitUs + 5,
          deltas: 4,
          payloadHash: payload(item.provider, "one"),
          eventHash:
            item.provider === "bailian"
              ? "8f4bbc363fa4c3d141fb7ecffe9b71de056aac6819cc32183406994aa4f237ea"
              : "44a10402fdead8c08e29d8a22d373ca010989e16957ac014844bb738902f837c",
          usageHash:
            item.provider === "bailian"
              ? "347e85c7311212d397943244de51c5d5d70c73103a3dcab4f38b986b8a005926"
              : "e1cc88a2437e228f0b6d9db4ff21416bed1c5a94c6a99055caff844955b6f166",
          role: "assistant",
          attempts: 1,
          terminal: true,
          closed: true,
          outcome: "ok",
        });
      },
    );
    for (let slot = 0; slot < item.concurrency; slot++) {
      time += slot ? gap : 0;
      clock.begin(slot);
    }
    for (const row of rows) {
      time = row.admitUs + duration;
      clock.finish(row);
    }
    return rows;
  });
}

function close(item) {
  return { ...item, attempted: 256, completed: 256, closed: true, stopReason: null };
}

test("rotate providers and counterbalance all orders", () => {
  assert.equal(schedule.length, 162);
  assert.deepEqual(
    [0, 54, 108].map((i) => schedule[i].provider),
    ["ark", "bailian", "deepseek"],
  );
  assert.equal(
    schedule
      .slice(0, 18)
      .map((x) => x.arm)
      .join(""),
    "ABCBCACABCBABACACB",
  );
});

test("require exact block and phase coverage, proof, overlap and immediate slot replacement", () => {
  const item = schedule[108];
  const rows = samples(item);
  const verify = () => validateBlock(item, rows, close(item));
  verify();
  assert.throws(() => validateBlock(item, rows.slice(1), close(item)));
  assert.throws(() => validateBlock(item, rows, { ...close(item), closed: false }));
  assert.throws(() => validateBlock(item, rows, { ...close(item), attempted: 257 }));
  for (const change of [
    { arm: "C" },
    { request: 1 },
    { unexpected: true },
    { slot: 1 },
    { firstUs: null },
    { firstUs: -1 },
    { endUs: 0 },
    { usageHash: "d".repeat(64) },
    { role: "user" },
    { attempts: 2 },
    { outcome: "failed" },
    { closed: false },
    { terminal: false },
    { model: "other" },
    { deltas: 0 },
    { eventHash: null },
    { payloadHash: "e".repeat(64) },
  ]) {
    const first = rows[0];
    rows[0] = { ...first, ...change };
    assert.throws(verify, JSON.stringify(change));
    rows[0] = first;
  }
  const staggered = samples(item, 19000, 2);
  assert.equal(validateBlock(item, staggered, close(item)).maxGapUs, 2);
  staggered[64].endTurnUs = staggered[64].endUs;
  assert.throws(() => validateBlock(item, staggered, close(item)));
  rows[96].admitUs--;
  assert.throws(verify);
  rows[96].admitUs++;
  rows[96].admitSeq++;
  assert.throws(verify);
  rows[96].admitSeq--;
  rows.at(-1).endSeq--;
  assert.throws(verify);
  rows.at(-1).endSeq++;
  rows[64].endUs = rows[64].firstUs;
  rows[65].admitUs = rows[64].endUs;
  assert.throws(verify);
  rows.pop();
  assert.throws(verify);
});

test("use paired pooled nearest ranks and strict boundaries", () => {
  const ref = Array.from({ length: 6 }, (_, i) => ({
    first: Array(192).fill(i * 10),
    eof: Array(192).fill(i * 10 + 10),
    rate: 100 + i * 20,
  }));
  const candidate = ref.map(({ first, eof, rate }) => ({
    first: first.map((x) => x + 10000),
    eof: eof.map((x) => x + 10000),
    rate: rate * 0.95,
  }));
  const result = compare(ref, candidate);
  assert.equal(result.flagged, false);
  assert.deepEqual(result.firstUs.interval, [10000, 10000]);
  assert.equal(result.loss.value, 0.05);
  assert.equal(result.pairs.length, 6);
  candidate[5].first.fill(10001 + 50);
  candidate[5].rate--;
  const changed = compare(ref, candidate);
  assert.ok(changed.flagged && changed.firstUs.uncertain && changed.loss.uncertain);
  assert.equal(changed.firstUs.value, 10001);
  assert.deepEqual(changed.firstUs.interval, [10000, 10001]);
});

test("replay exact indexed bytes, preserve independent flags and reject incomplete evidence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "results-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recorder = createRecorder(dir, identity);
  assert.throws(() => createRecorder(dir, identity));
  for (const item of schedule) {
    for (const row of samples(item, item.arm === "B" ? 21000 : 19000)) recorder.append(row);
    recorder.close(close(item));
  }
  recorder.finish();
  const result = replay(dir, identity);
  assert.equal(result.exitCode, 1);
  assert.equal(result.cells.length, 27);
  assert.equal(result.comparisons.length, 18);
  assert.equal(result.measured, 31104);
  assert.equal(result.warmups, 10368);
  assert.equal(result.cells[0].firstUs.p50, 5);
  assert.equal(replay(dir, { ...identity, attempt: "2" }).exitCode, 2);
  const file = join(dir, "0.jsonl");
  const original = readFileSync(file);
  appendFileSync(file, " ");
  const bad = replay(dir, identity);
  assert.equal(bad.exitCode, 2);
  assert.ok(bad.comparisons.some((x) => x.flagged));
  writeFileSync(file, original.subarray(0, -100));
  assert.equal(replay(dir, identity).exitCode, 2);
});

test("an interrupted block retains failed attempts without certifying a comparison", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "results-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recorder = createRecorder(dir, identity);
  recorder.append({ ...samples(schedule[0])[0], outcome: "failed" });
  recorder.finish("interrupted");
  assert.match(readFileSync(join(dir, "0.jsonl"), "utf8"), /failed/);
  const result = replay(dir, identity);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stopReason, "interrupted");
});

test("fresh process accepts a complete matrix exactly at five percent loss", (t) => {
  const root = mkdtempSync(join(tmpdir(), "results-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = mkdtempSync(join(root, "raw-"));
  const expected = join(root, "identity.json");
  writeFileSync(expected, JSON.stringify(identity));
  const recorder = createRecorder(dir, identity);
  for (const item of schedule) {
    for (const row of samples(item, item.arm === "B" ? 20000 : 19000)) recorder.append(row);
    recorder.close(close(item));
  }
  recorder.finish();
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./results.mjs", import.meta.url)), dir, expected],
    { encoding: "utf8", env: {} },
  );
  assert.equal(child.status, 0);
  assert.equal(JSON.parse(child.stdout).comparisons[0].loss.value, 0.05);
});

test("drained batches cannot be certified as immediate replenishment", () => {
  const item = schedule[108];
  const rows = samples(item);
  for (const row of rows.slice(64)) {
    const gap = Math.floor(row.request / 32) * 1000000;
    for (const key of ["admitUs", "firstUs", "endUs"]) row[key] += gap;
  }
  assert.throws(() => validateBlock(item, rows, close(item)));
});

test("one contradictory block cannot erase unrelated flags from the same provider", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "results-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recorder = createRecorder(dir, identity);
  for (const item of schedule) {
    for (const row of samples(item, item.arm === "B" ? 21000 : 19000)) {
      if (item === schedule[2]) row.usageHash = "d".repeat(64);
      recorder.append(row);
    }
    recorder.close(close(item));
  }
  recorder.finish();
  const result = replay(dir, identity);
  assert.equal(result.exitCode, 2);
  assert.deepEqual(
    result.comparisons
      .filter((x) => x.provider === "ark" && x.reference === "A" && x.flagged)
      .map((x) => x.concurrency),
    [1, 8, 32],
  );
  assert.deepEqual(result.parityFailures, ["ark"]);
  assert.equal(result.comparisons[1].valid, false);
});

test("pooled rank 1095 switches at 58 high samples, not 57", () => {
  const reference = Array.from({ length: 6 }, () => ({
    first: Array(192).fill(1),
    eof: Array(192).fill(100),
    rate: 100,
  }));
  const candidate = structuredClone(reference);
  for (let i = 0; i < 57; i++) candidate[i % 6].first[Math.floor(i / 6)] = 60;
  assert.equal(compare(reference, candidate).firstUs.value, 0);
  candidate[3].first[9] = 60;
  assert.equal(compare(reference, candidate).firstUs.value, 59);
});

test("seeded interval agrees with expanded paired draws", () => {
  const reference = Array.from({ length: 6 }, (_, i) => ({
    first: Array(192).fill(i * 3),
    eof: Array(192).fill(100),
    rate: 100 + i * 13,
  }));
  const candidate = reference.map((block, i) => ({
    ...block,
    first: Array(192).fill(20 - i),
    rate: 150 - i * i,
  }));
  let state = 1519;
  const latency = [];
  const loss = [];
  for (let i = 0; i < 10000; i++) {
    const indices = [];
    while (indices.length < 6) {
      state = (1664525 * state + 1013904223) % 2 ** 32;
      if (state < 4294967292) indices.push(Math.floor(state / 715827882));
    }
    // Each block contributes 192 identical latencies, so p95 must be in the largest block.
    const rank = (blocks) => Math.max(...indices.map((j) => blocks[j].first[0]));
    const sum = (blocks) => indices.reduce((n, j) => n + blocks[j].rate, 0);
    latency.push(rank(candidate) - rank(reference));
    loss.push(1 - sum(candidate) / sum(reference));
  }
  const result = compare(reference, candidate);
  for (const [values, metric] of [
    [latency, result.firstUs],
    [loss, result.loss],
  ]) {
    values.sort((a, b) => a - b);
    assert.ok(Math.abs(metric.interval[0] - values[249]) < 1e-12);
    assert.ok(Math.abs(metric.interval[1] - values[9749]) < 1e-12);
  }
});

test("uniformly incorrect Ark streams cannot pass replay with regenerated seals", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = createRecorder(dir, identity);
  for (const item of schedule) {
    for (const row of samples(item)) {
      if (item.provider === "ark") row.deltas = 2;
      log.append(row);
    }
    log.close(close(item));
  }
  log.finish();
  const result = replay(dir, identity);
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.parityFailures, ["ark"]);
  assert.equal(result.measured, 108 * 192);
  assert.equal(result.comparisons.filter((x) => x.valid).length, 12);
});
test("consistent wrong digests are rejected even within one otherwise valid block", () => {
  for (const item of [schedule[0], schedule[18], schedule[36]])
    for (const field of ["payloadHash", "eventHash", "usageHash"]) {
      const rows = samples(item);
      for (const row of rows) row[field] = "0".repeat(64);
      assert.throws(() => validateBlock(item, rows, close(item)), /native stream/);
    }
});
