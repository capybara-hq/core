import assert from "node:assert/strict";
import { test } from "node:test";
import { pairBlock, quantile, summarize } from "./stats.mjs";

test("quantile takes the nearest rank", () => {
  assert.equal(quantile([5, 1, 3, 2, 4], 0.5), 3);
  assert.equal(quantile([1, 2, 3, 4], 0.95), 4);
  assert.equal(quantile([7], 0.01), 7);
  assert(Number.isNaN(quantile([], 0.5)));
});

test("a paired block reports loss, CPU and the added stream share", () => {
  const block = pairBlock(
    { rps: 100, cpuUs: 50, latenciesUs: [1000, 1000, 1000] },
    { rps: 95, cpuUs: 60, latenciesUs: [1010, 1010, 1020] },
  );
  assert.ok(Math.abs(block.loss - 0.05) < 1e-12);
  assert.equal(block.cpuAddedUs, 10);
  assert.equal(block.p50AddedUs, 10);
  assert.equal(block.p95AddedUs, 20);
  assert.equal(block.streamShare, 0.01);
});

test("summaries keep the median and the range of each field", () => {
  const summary = summarize([{ loss: 0.1 }, { loss: 0.3 }, { loss: 0.2 }]);
  assert.deepEqual(summary.loss, { median: 0.2, min: 0.1, max: 0.3 });
});
