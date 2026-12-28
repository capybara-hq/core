import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const providers = ["ark", "bailian", "deepseek"];
const models = {
  ark: "doubao-seed-2-0-lite-260428",
  bailian: "qwen-flash",
  deepseek: "deepseek-flash",
};
const orders = ["ABC", "BCA", "CAB", "CBA", "BAC", "ACB"];
export const schedule = Object.freeze(
  [1, 8, 32].flatMap((concurrency, rotation) =>
    providers.flatMap((_, i) => {
      const provider = providers[(rotation + i) % providers.length];
      return orders.flatMap((order, block) =>
        Array.from(order, (arm) =>
          Object.freeze({ provider, model: models[provider], concurrency, block, arm }),
        ),
      );
    }),
  ),
);

class ProofError extends Error {}

function requireProof(condition, reason) {
  if (!condition) throw new ProofError(reason);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const schema = "provider-results-v1";
const line = (value) => `${JSON.stringify(value)}\n`;
const file = (i) => `${i}.jsonl`;
const blockFields = Object.keys(schedule[0]);
export const rowFields = Object.freeze([
  ...blockFields,
  "phase",
  "request",
  "slot",
  "previous",
  "admitSeq",
  "endSeq",
  "endTurnUs",
  "admitUs",
  "firstUs",
  "endUs",
  "deltas",
  "payloadHash",
  "eventHash",
  "usageHash",
  "role",
  "attempts",
  "terminal",
  "closed",
  "outcome",
]);
export const closeFields = Object.freeze([
  ...blockFields,
  "attempted",
  "completed",
  "closed",
  "stopReason",
]);

function exactFields(record, fields) {
  return (
    Object.keys(record).length === fields.length &&
    fields.every((key) => Object.hasOwn(record, key))
  );
}

function checkIdentity(identity) {
  const { runId, attempt, revision, host, inputs } = identity;
  requireProof(
    [runId, attempt].every((x) => typeof x === "string" && /^[1-9]\d*$/.test(x)) &&
      typeof revision === "string" &&
      /^[a-f0-9]{40}$/.test(revision) &&
      [host, inputs].every(
        (x) => x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length,
      ),
    "invalid run identity",
  );
}

// Append in admission order after a block. Keep interrupted windows even without a close.
export function createRecorder(dir, identity) {
  checkIdentity(identity);
  const header = line({ schema, identity });
  const index = join(dir, "index.json");
  writeFileSync(index, "", { flag: "wx" });
  const hashes = [];
  let open = false;
  let finished = false;
  function seal() {
    hashes.push(sha256(readFileSync(join(dir, file(hashes.length)))));
    open = false;
  }
  function append(value) {
    requireProof(!finished && hashes.length < schedule.length, "collection ended");
    const path = join(dir, file(hashes.length));
    if (!open) {
      writeFileSync(path, line({ header: sha256(header), index: hashes.length }), { flag: "wx" });
      open = true;
    }
    appendFileSync(path, line(value));
  }
  return Object.freeze({
    append(row) {
      append({ row });
    },
    close(close) {
      append({ close });
      seal();
    },
    finish(stopReason = null) {
      requireProof(!finished, "collection ended");
      if (open) seal();
      appendFileSync(index, line({ ...JSON.parse(header), hashes, stopReason }));
      finished = true;
    },
  });
}

function sameBlock(item, row) {
  return Object.keys(item).every((k) => item[k] === row[k]);
}

// The measured worker must call finish at iterator EOF. start must initiate its request
// synchronously. No callback or await intervenes between observing EOF and stamping admission.
// The replay checks ordering and the clock bracket, not OS preemption or dishonest producers.
export function createPhaseClock(phase, nowUs, start) {
  requireProof(phase === "warmup" || phase === "measured", "unknown phase");
  const count = phase === "warmup" ? 64 : 192;
  let request = 0;
  let sequence = 0;
  function admit(slot, previous) {
    return start({
      phase,
      request: request++,
      slot,
      previous,
      admitSeq: sequence++,
      admitUs: nowUs(),
    });
  }
  return Object.freeze({
    begin(slot) {
      return admit(slot, null);
    },
    finish(row) {
      row.endUs = nowUs();
      row.endSeq = sequence++;
      try {
        if (request < count) return admit(row.slot, row.request);
      } finally {
        row.endTurnUs = nowUs();
      }
    },
  });
}

// A phase has a full initial fan-out, alternating EOF/admission pairs, and a final drain.
// Sequence numbers break ties on a microsecond clock.
function verifyTurns(window, concurrency, lowerBound) {
  const events = new Array(2 * window.length);
  const drain = 2 * window.length - concurrency;
  for (const row of window) {
    const { request, admitSeq, endSeq, endTurnUs, endUs } = row;
    const expected = request < concurrency ? request : 2 * request - concurrency + 1;
    requireProof(
      admitSeq === expected &&
        Number.isInteger(endSeq) &&
        endSeq > admitSeq &&
        endSeq < 2 * window.length &&
        Number.isSafeInteger(endTurnUs) &&
        endTurnUs >= endUs,
      "invalid event stamp",
    );
    if (endSeq < drain) {
      const next = window[(endSeq + concurrency) / 2];
      requireProof(
        next?.previous === request && next.slot === row.slot && next.admitUs <= endTurnUs,
        "missing synchronous replacement",
      );
    }
    events[admitSeq] = row.admitUs;
    events[endSeq] = endUs;
  }
  for (const time of events) {
    requireProof(time >= lowerBound, "noncontiguous or backwards events");
    lowerBound = time;
  }
  for (const row of window) {
    const next = row.endSeq + (row.endSeq < drain ? 2 : 1);
    requireProof(
      next === events.length || row.endTurnUs <= events[next],
      "overlapping completion turns",
    );
  }
  return Math.max(...window.map((row) => row.endTurnUs));
}

// Independent ground truth for the org-one native fixtures. Uniform recording
// errors still preserve within-provider parity, including an incorrect delta count.
const nativePayloads = {
  ark: "df5d66221737c4b2541a98e50a7aced82ca3c98a28b221c14e6dec06a0833809",
  deepseek: "08b5e88157cd089b267892d6bb39c0a8518762ce9f506d8b4313724d8506738c",
  bailian: "d2f4928a18bbda0756bfb759d1fdf6500c9b136e492b373bca7fc8c9bd1dec3c",
};
function nativeStream(inputTokens, outputTokens) {
  const usage = { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const deltas = ["Hello ", "there,", " frien", "d!"].map((text) => ({ type: "text_delta", text }));
  const terminal = {
    type: "message_complete",
    content: [{ type: "text", text: "Hello there, friend!" }],
    stopReason: "end_turn",
    usage,
  };
  return {
    deltas: deltas.length,
    usageHash: sha256(JSON.stringify(usage)),
    eventHash: sha256(JSON.stringify([...deltas, terminal])),
  };
}
const commonStream = nativeStream(25, 8);
const bailianStream = nativeStream(30, 9);
const wrongStream = "unexpected native stream";

export function validateBlock(item, rows, close) {
  requireProof(
    rows.length === 256 &&
      exactFields(close, closeFields) &&
      sameBlock(item, close) &&
      close.attempted === 256 &&
      close.completed === 256 &&
      close.closed === true &&
      close.stopReason === null,
    "incomplete close",
  );
  const { payloadHash, eventHash, usageHash, deltas } = rows[0];
  requireProof(
    [payloadHash, eventHash, usageHash].every(digest) && Number.isSafeInteger(deltas) && deltas > 0,
    "invalid stream identity",
  );
  const parity = { payloadHash, eventHash, usageHash, deltas };
  const native = item.provider === "bailian" ? bailianStream : commonStream;
  requireProof(
    nativePayloads[item.provider] === payloadHash && sameBlock(native, parity),
    wrongStream,
  );
  const first = [];
  const eof = [];
  const gapsUs = [];
  let lowerBound = 0;
  let rate;
  for (const [phase, window] of [
    ["warmup", rows.slice(0, 64)],
    ["measured", rows.slice(64)],
  ]) {
    const slots = new Map();
    let phaseEnd = 0;
    let firstEnd = Infinity;

    for (const [request, row] of window.entries()) {
      const { slot, admitUs, firstUs, endUs } = row;
      requireProof(
        exactFields(row, rowFields) &&
          sameBlock(item, row) &&
          row.phase === phase &&
          row.request === request &&
          Number.isInteger(slot) &&
          slot >= 0 &&
          slot < item.concurrency,
        "wrong schedule",
      );
      requireProof(
        sameBlock(parity, row) &&
          row.role === "assistant" &&
          row.outcome === "ok" &&
          row.attempts === 1 &&
          row.terminal === true &&
          row.closed === true,
        "stream mismatch",
      );
      requireProof(
        [admitUs, firstUs, endUs].every(Number.isSafeInteger) &&
          admitUs <= firstUs &&
          firstUs <= endUs &&
          admitUs < endUs,
        "invalid timing",
      );
      const previous = slots.get(slot);
      requireProof(row.previous === (previous?.request ?? null), "missing replacement proof");
      if (!previous) {
        requireProof(request < item.concurrency && admitUs < firstEnd, "missing overlap");
      } else {
        requireProof(
          request >= item.concurrency && previous.endUs <= admitUs,
          "wrong replacement order",
        );

        gapsUs.push(admitUs - previous.endUs);
      }
      slots.set(slot, row);

      firstEnd = Math.min(firstEnd, endUs);
      phaseEnd = Math.max(phaseEnd, endUs);
      if (phase === "measured") {
        first.push(firstUs - admitUs);
        eof.push(endUs - admitUs);
      }
    }
    lowerBound = verifyTurns(window, item.concurrency, lowerBound);
    if (phase === "measured")
      rate = (deltas * window.length * 1e6) / (phaseEnd - window[0].admitUs);
  }
  return { first, eof, rate, parity, gapsUs, maxGapUs: Math.max(...gapsUs) };
}

// Numerical Recipes LCG modulo 2^32. Reject the last four integers to divide evenly by six.
// Order within each draw is immaterial. Preserve the frequency of every multiplicity vector.
function resamples() {
  let seed = 1519;
  const draws = new Map();
  for (let i = 0; i < 10000; i++) {
    const weights = Array(6).fill(0);
    for (let j = 0; j < 6; j++) {
      do {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      } while (seed >= 4294967292);
      weights[Math.floor(seed / 715827882)]++;
    }
    const key = weights.join("");
    if (!draws.has(key)) draws.set(key, { weights, count: 0 });
    draws.get(key).count++;
  }
  return [...draws.values()];
}
const draws = resamples();
const once = [1, 1, 1, 1, 1, 1];
const numeric = (a, b) => a - b;
const dot = (values, weights) => values.reduce((sum, x, i) => sum + x * weights[i], 0);

function distribution(blocks, key) {
  const sorted = blocks
    .flatMap((block, i) => block[key].map((value) => ({ value, i })))
    .sort((a, b) => a.value - b.value);
  // Cumulative per-block counts make a weighted nearest-rank lookup logarithmic.
  const counts = Array(6).fill(0);
  const prefix = sorted.map(({ i }) => {
    counts[i]++;
    return counts.slice();
  });
  return (weights, p = 0.95) => {
    const rank = Math.ceil(sorted.length * p);
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (dot(prefix[mid], weights) >= rank) hi = mid;
      else lo = mid + 1;
    }
    return sorted[lo].value;
  };
}

function estimator(blocks) {
  const first = distribution(blocks, "first");
  const eof = distribution(blocks, "eof");
  const rates = blocks.map((x) => x.rate);
  return (weights) => ({
    firstUs: first(weights),
    eofUs: eof(weights),
    rate: dot(rates, weights) / 6,
  });
}

function contrast(a, b) {
  // Six rounded rates and their sums can straddle the exact five percent boundary.
  const loss = (a.rate - b.rate) / a.rate;
  return {
    firstUs: b.firstUs - a.firstUs,
    eofUs: b.eofUs - a.eofUs,
    loss: Math.abs(loss - 0.05) <= 8 * Number.EPSILON ? 0.05 : loss,
  };
}

export function compare(reference, candidate) {
  const a = estimator(reference);
  const b = estimator(candidate);
  const diff = (weights) => contrast(a(weights), b(weights));
  const center = diff(once);
  const pairs = once.map((_, i) => diff(once.map((_, j) => (i === j ? 6 : 0))));
  const bootstrap = draws.map(({ weights, count }) => ({ values: diff(weights), count }));
  const result = { pairs, flagged: false, uncertain: false };
  for (const [key, limit] of Object.entries({ firstUs: 10000, eofUs: 10000, loss: 0.05 })) {
    bootstrap.sort((a, b) => numeric(a.values[key], b.values[key]));
    function bound(rank) {
      let cumulative = 0;
      for (const { values, count } of bootstrap) {
        cumulative += count;
        if (cumulative >= rank) return values[key];
      }
    }
    const interval = [bound(250), bound(9750)];
    const values = pairs.map((x) => x[key]);
    const range = [Math.min(...values), Math.max(...values)];
    const flagged = center[key] > limit;
    const uncertain = interval[0] <= limit && interval[1] > limit;
    result[key] = { value: center[key], range, interval, flagged, uncertain };
    result.flagged ||= flagged;
    result.uncertain ||= uncertain;
  }
  return result;
}

function summarize(blocks) {
  function latency(key) {
    const rank = distribution(blocks, key);
    return { p50: rank(once, 0.5), p95: rank(once) };
  }
  const rates = blocks.map((block) => block.rate);
  return {
    firstUs: latency("first"),
    eofUs: latency("eof"),
    rates,
    meanRate: dot(rates, once) / 6,
    maxGapUs: Math.max(...blocks.map((block) => block.maxGapUs)),
  };
}

function readBlock(dir, index, i, item) {
  const bytes = readFileSync(join(dir, file(i)));
  requireProof(sha256(bytes) === index.hashes[i], "digest mismatch");
  const lines = bytes.toString("utf8").split("\n");
  requireProof(lines.pop() === "", "partial line");
  const records = lines.map((s) => {
    const value = JSON.parse(s);
    requireProof(JSON.stringify(value) === s, "noncanonical record");
    return value;
  });
  const header = sha256(line({ schema, identity: index.identity }));
  requireProof(isDeepStrictEqual(records.shift(), { header, index: i }), "wrong block binding");
  const last = records.pop();
  requireProof(
    exactFields(last, ["close"]) && records.every((record) => exactFields(record, ["row"])),
    "wrong record kind",
  );
  const close = last.close;
  const rows = records.map((record) => record.row);
  return validateBlock(item, rows, close);
}

function exitCodeFor(complete, flagged) {
  if (!complete) return 2;
  return flagged ? 1 : 0;
}

function analyzeProvider(provider, blocks, invalid, cells, comparisons) {
  let complete = true;
  const parity = new Set(
    blocks.flatMap((block, i) =>
      block && schedule[i].provider === provider ? [JSON.stringify(block.parity)] : [],
    ),
  );
  const parityFailed =
    parity.size > 1 ||
    invalid.some((x) => x.reason === wrongStream && schedule[x.index].provider === provider);
  if (parityFailed) complete = false;
  for (const concurrency of [1, 8, 32]) {
    const arms = {};
    for (const arm of "ABC") {
      const key = { provider, concurrency, arm };
      const group = blocks.filter((block, i) => block && sameBlock(key, schedule[i]));
      const parityMismatch = group.some((block) => !sameBlock(group[0].parity, block.parity));
      const valid = group.length === 6 && !parityMismatch;
      cells.push({
        ...key,
        valid,
        covered: group.length,
        parityMismatch,
        ...(valid ? summarize(group) : {}),
      });
      if (valid) arms[arm] = group;
      else complete = false;
    }
    for (const [reference, candidate] of ["AB", "BC"]) {
      const valid = Boolean(
        arms[reference] &&
          arms[candidate] &&
          sameBlock(arms[reference][0].parity, arms[candidate][0].parity),
      );
      comparisons.push({
        provider,
        concurrency,
        reference,
        candidate,
        valid,
        ...(valid ? compare(arms[reference], arms[candidate]) : {}),
      });
    }
  }
  return { complete, parityFailed };
}

function analyze(dir, expected) {
  checkIdentity(expected);
  const raw = readFileSync(join(dir, "index.json"), "utf8");
  const index = JSON.parse(raw);
  requireProof(
    exactFields(index, ["schema", "identity", "hashes", "stopReason"]) &&
      raw === line(index) &&
      index.schema === schema &&
      isDeepStrictEqual(index.identity, expected) &&
      Array.isArray(index.hashes) &&
      index.hashes.length <= schedule.length,
    "invalid index",
  );
  const cells = [];
  const comparisons = [];
  const invalid = [];
  const files = readdirSync(dir);
  let complete = index.stopReason === null && files.length === schedule.length + 1;
  const blocks = schedule.map((item, i) => {
    try {
      requireProof(digest(index.hashes[i]), "missing proof");
      return readBlock(dir, index, i, item);
    } catch (error) {
      invalid.push({
        index: i,
        reason: error instanceof ProofError ? error.message : "unreadable block",
      });
      return null;
    }
  });
  const valid = blocks.filter(Boolean).length;
  complete &&= valid === 162;
  const parityFailures = [];
  for (const provider of providers) {
    const outcome = analyzeProvider(provider, blocks, invalid, cells, comparisons);
    if (!outcome.complete) complete = false;
    if (outcome.parityFailed) parityFailures.push(provider);
  }
  const flagged = comparisons.some((x) => x.flagged);
  return {
    exitCode: exitCodeFor(complete, flagged),
    identity: expected,
    indexHash: sha256(raw),
    stopReason: index.stopReason,
    invalid,
    parityFailures,
    measured: valid * 192,
    warmups: valid * 64,
    cells,
    comparisons,
    note: "Central 95% bootstrap intervals use only six paired blocks.",
  };
}

export function replay(dir, expected) {
  try {
    return analyze(dir, expected);
  } catch {
    return { exitCode: 2, stopReason: "invalid index or identity" };
  }
}

if (import.meta.main) {
  let result;
  try {
    result = replay(process.argv[2], JSON.parse(readFileSync(process.argv[3], "utf8")));
  } catch {
    result = { exitCode: 2, stopReason: "missing identity" };
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.exitCode;
}
