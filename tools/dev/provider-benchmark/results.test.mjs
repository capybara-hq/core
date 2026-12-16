import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compare, createRecorder, replay, schedule, validateBlock } from "./results.mjs";

const identity = {
  runId: "123",
  attempt: "1",
  revision: "a".repeat(40),
  host: { image: "ubuntu" },
  inputs: { build: "b".repeat(64) },
};

function samples(item, duration = 19000) {
  return ["warmup", "measured"].flatMap((phase, i) =>
    Array.from({ length: i ? 192 : 64 }, (_, request) => {
      const admitUs =
        ((64 * i + request - (request % item.concurrency)) / item.concurrency) * duration;
      return {
        ...item,
        phase,
        request,
        slot: request % item.concurrency,
        previous: request < item.concurrency ? null : request - item.concurrency,
        immediate: true,
        admitUs,
        firstUs: admitUs + 5,
        endUs: admitUs + duration,
        deltas: 2,
        payloadHash: "a".repeat(64),
        eventHash: "b".repeat(64),
        usageHash: "c".repeat(64),
        role: "assistant",
        attempts: 1,
        terminal: true,
        closed: true,
        outcome: "ok",
      };
    }),
  );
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
  rows[127].admitUs++;
  assert.equal(verify().maxGapUs, 1);
  rows[127].admitUs--;
  rows[96].admitUs--;
  assert.throws(verify);
  rows[96].admitUs++;
  rows[96].immediate = false;
  assert.throws(verify);
  rows[96].immediate = true;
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
