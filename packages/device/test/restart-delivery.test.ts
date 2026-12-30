import { randomUUID } from "node:crypto";
import { fsyncSync, readFileSync, renameSync, rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { Placements } from "../src/services/placements.js";
import {
  cancelRestartEvidence,
  captureRestartEvidence,
  checkpointRestartExit,
  recordRestartProbe,
  stageRestartExit,
} from "../src/services/restart-journal.js";
import { setFsForTest } from "../src/state.js";
import { nextBoot, probeFixture, token } from "./restart-fixture.js";

afterEach(() => setFsForTest(undefined));

function delivery() {
  const f = probeFixture();
  const { source, prepare, capture, host, observe, placement } = f;
  expect(recordRestartProbe(source, prepare)).toBe(true);
  expect(captureRestartEvidence(capture)).toBe(true);
  new Placements(source.cred.dir).confirmExit(capture.service, token, (st) =>
    stageRestartExit(capture, st),
  );
  expect(checkpointRestartExit(capture)).toBe(true);
  rmSync(host);
  const at = prepare.scope.expiresAt + 100;
  const input = { ...source, currentBootId: nextBoot, now: () => at };
  const frame = {
    ...observe,
    phase: "deliver",
    decisionId: randomUUID(),
    work: prepare.work,
    issuedAt: at - 10,
    deadline: at + 100,
  } as const;
  const original = readFileSync(placement);
  const unchanged = () => expect(readFileSync(placement)).toEqual(original);
  return { ...f, frame, input, unchanged };
}

it("binds durable progress to the ordered captured rows without releasing any tree", () => {
  const { input, frame, read, text, unchanged } = delivery();
  const saved = text();
  for (const change of [
    { work: { ...frame.work, treeIds: ["first", "second"] } },
    { work: { ...frame.work, generation: 5 } },
    { scope: { ...frame.scope, epoch: "other" } },
    { machineId: randomUUID() },
    { observedBootId: randomUUID() },
  ])
    expect(recordRestartProbe(input, { ...frame, ...change })).toBe(false);
  expect(recordRestartProbe({ ...input, now: () => frame.deadline }, frame)).toBe(false);
  expect(recordRestartProbe({ ...input, idle: () => false }, frame)).toBe(false);
  expect(text()).toBe(saved);
  expect(recordRestartProbe(input, frame)).toBe(true);
  const committed = text();
  expect(read().row.delivery).toMatchObject({
    decisionId: frame.decisionId,
    rows: [true, true, true],
  });
  expect(recordRestartProbe(input, { ...frame, decisionId: randomUUID() })).toBe(false);
  expect(recordRestartProbe(input, { ...frame, attempt: randomUUID(), nonce: randomUUID() })).toBe(
    true,
  );
  expect(text()).toBe(committed);
  unchanged();
});

for (const step of ["mapping", "before rows", "after rows"] as const) {
  it(`recovers after a lost ${step} sync only for the original decision`, () => {
    const { input, frame, read, path, unchanged } = delivery();
    let renames = 0;
    let sent = 0;
    setFsForTest({
      renameSync(from, to) {
        if (to === path && ++renames === 2 && step === "before rows") throw Error("stopped");
        renameSync(from, to);
      },
      fsyncSync(fd) {
        if (renames === (step === "mapping" ? 1 : 2)) throw Error("lost sync");
        fsyncSync(fd);
      },
    });
    const request = { ...input, recorded: () => sent++ };
    expect(recordRestartProbe(request, frame)).toBe(false);
    expect(sent).toBe(0);
    expect(read().row.delivery.rows).toEqual(Array(3).fill(step === "after rows"));
    setFsForTest(undefined);
    expect(cancelRestartEvidence({ ...input, scope: frame.scope })).toBe(false);
    const later = { ...frame.scope, sequence: 2, snapshotId: randomUUID() };
    expect(cancelRestartEvidence({ ...input, scope: later })).toBe(false);
    expect(recordRestartProbe(request, { ...frame, decisionId: randomUUID() })).toBe(false);
    expect(
      recordRestartProbe(request, {
        ...frame,
        connectionId: randomUUID(),
        attempt: randomUUID(),
        nonce: randomUUID(),
      }),
    ).toBe(true);
    expect(sent).toBe(1);
    expect(read().row.delivery.rows).toEqual([true, true, true]);
    unchanged();
  });
}

for (const stop of [1, 2]) {
  it(`withholds the receipt when the link expires at write ${stop}`, () => {
    const { input, frame, path, unchanged, read } = delivery();
    let writes = 0;
    let sent = 0;
    setFsForTest({
      renameSync(from, to) {
        renameSync(from, to);
        if (to === path) writes++;
      },
    });
    const now = () => (writes >= stop ? frame.deadline : input.now());
    expect(recordRestartProbe({ ...input, now, recorded: () => sent++ }, frame)).toBe(false);
    expect(writes).toBe(stop);
    expect(sent).toBe(0);
    expect(read().row.delivery.rows).toEqual(Array(3).fill(stop === 2));
    unchanged();
  });
}

it("rechecks the placement even after all rows are durable", () => {
  const { frame, input, placement, text } = delivery();
  expect(recordRestartProbe(input, frame)).toBe(true);
  const saved = text();
  rmSync(placement);
  expect(recordRestartProbe(input, { ...frame, attempt: randomUUID(), nonce: randomUUID() })).toBe(
    false,
  );
  expect(text()).toBe(saved);
});
