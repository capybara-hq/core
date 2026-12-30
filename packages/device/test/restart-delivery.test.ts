import { randomUUID } from "node:crypto";
import { fsyncSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Placements } from "../src/services/placements.js";
import {
  cancelRestartEvidence,
  captureRestartEvidence,
  checkpointRestartExit,
  recordRestartProbe,
  stageRestartExit,
} from "../src/services/restart-journal.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";
import { setFsForTest, writePrivate } from "../src/state.js";
import { nextBoot, probeFixture, token } from "./restart-fixture.js";

vi.mock("../src/boot-id.js", () => ({ currentBootId: () => nextBoot }));
afterEach(() => {
  setFsForTest(undefined);
  vi.restoreAllMocks();
});

function delivery(at = 7200100) {
  const f = probeFixture();
  const { source, prepare, capture, host, observe, placement } = f;
  expect(recordRestartProbe(source, prepare)).toBe(true);
  expect(captureRestartEvidence(capture)).toBe(true);
  new Placements(source.cred.dir).confirmExit(capture.service, token, (st) =>
    stageRestartExit(capture, st),
  );
  expect(checkpointRestartExit(capture)).toBe(true);
  rmSync(host);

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

function finishing(at?: number) {
  const f = delivery(at);
  expect(recordRestartProbe(f.input, f.frame)).toBe(true);
  const finish = () => ({
    ...f.frame,
    phase: "finish" as const,
    attempt: randomUUID(),
    nonce: randomUUID(),
    connectionId: randomUUID(),
  });
  const placement = () => JSON.parse(readFileSync(f.placement, "utf8"));
  const before = placement();
  const after = {
    ...before,
    mutation: before.mutation + 1,
    pending: [],
    stopping: [],
    restartDecision: f.frame.decisionId,
  };
  return { ...f, finish, placementState: placement, before, after };
}

it("only releases the exact confirmed set and never writes ordinary stop receipts", () => {
  const f = finishing();
  const { input, frame, finish, placementState, before, after } = f;
  const saved = f.text();
  for (const drift of [
    { decisionId: randomUUID() },
    { work: { ...frame.work, treeIds: ["first", "second"] } },
    { scope: { ...frame.scope, ownerId: "other" } },
    { observedBootId: randomUUID() },
    { machineId: randomUUID() },
  ])
    expect(recordRestartProbe(input, { ...finish(), ...drift })).toBe(false);
  expect(recordRestartProbe({ ...input, current: () => false }, finish())).toBe(false);
  expect(f.text()).toBe(saved);
  expect(placementState()).toEqual(before);
  expect(recordRestartProbe(input, finish())).toBe(true);
  expect(placementState()).toEqual(after);
  expect(f.read().row.finish.identity).toMatch(/^[0-9a-f]{64}$/);
  const terminal = f.text();
  expect(recordRestartProbe(input, finish())).toBe(true);
  expect(f.text()).toBe(terminal);
  expect(recordRestartProbe(input, frame)).toBe(false);
  expect(cancelRestartEvidence({ ...input, scope: frame.scope })).toBe(false);
  expect(placementState()).toEqual(after);
});

for (const stage of [1, 2, 3]) {
  for (const when of ["before", "after"]) {
    it(`recovers ${when} durable finish rename ${stage} without another release`, () => {
      const f = finishing();
      let writes = 0;
      let replies = 0;
      const request = { ...f.input, recorded: () => replies++ };
      setFsForTest({
        renameSync(from, to) {
          if ((to === f.path || to === f.placement) && ++writes === stage && when === "before")
            throw Error("interrupted");
          renameSync(from, to);
        },
        fsyncSync(fd) {
          if (writes === stage && when === "after") throw Error("directory sync lost");
          fsyncSync(fd);
        },
      });
      expect(recordRestartProbe(request, f.finish())).toBe(false);
      expect(replies).toBe(0);
      expect(writes).toBe(stage);
      const replaced = stage > 2 || (stage === 2 && when === "after");
      expect(f.placementState()).toEqual(replaced ? f.after : f.before);
      setFsForTest(undefined);
      expect(recordRestartProbe(request, { ...f.finish(), decisionId: randomUUID() })).toBe(false);
      expect(recordRestartProbe(request, f.finish())).toBe(true);
      expect(replies).toBe(1);
      expect(f.placementState()).toEqual(f.after);
    });
  }
}

it("rejects stale tree requests and requires separate retirement before replacement", () => {
  const f = finishing();
  const store = new Placements(f.input.cred.dir);
  const { service, placementId, generation, digest, entry } = f.frame.work;
  const tree = { service, placementId, treeId: "first" };
  const successor = { placementId: "replacement", generation: generation + 1 };
  expect(recordRestartProbe(f.input, f.finish())).toBe(true);
  expect(() => store.fence(tree)).toThrow();
  expect(() => store.reserve(tree)).toThrow();
  expect(() => store.begin(service, placementId, token)).toThrow();
  expect(() => store.install(service, successor, digest, entry)).toThrow();
  expect(f.placementState()).toEqual(f.after);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  if (!platform) throw Error("Missing platform");
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    store.retire(service, placementId);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
  expect(f.placementState().retiredCurrent).toBe(true);
  expect(recordRestartProbe(f.input, f.finish())).toBe(false);
  expect(store.check(service, successor, digest, entry)).toBeUndefined();
});

it.each([false, true])(
  "guards interrupted publication against retirement and replacement (%s)",
  (replace) => {
    const f = finishing();
    let writes = 0;
    setFsForTest({
      renameSync(from, to) {
        if ((to === f.path || to === f.placement) && ++writes === 3)
          throw Error("before terminal rename");
        renameSync(from, to);
      },
    });
    expect(recordRestartProbe(f.input, f.finish())).toBe(false);
    setFsForTest(undefined);
    expect(f.placementState()).toEqual(f.after);
    const store = new Placements(f.input.cred.dir);
    expect(() => store.retire(f.frame.work.service, f.frame.work.placementId)).toThrow();
    if (replace) writePrivate(f.placement, JSON.stringify(f.after));
    expect(recordRestartProbe(f.input, f.finish())).toBe(!replace);
  },
);

it("refuses a different file even when its terminal bytes match", () => {
  const f = finishing();
  expect(recordRestartProbe(f.input, f.finish())).toBe(true);
  const saved = f.text();
  writePrivate(f.placement, JSON.stringify(f.after));
  expect(recordRestartProbe(f.input, f.finish())).toBe(false);
  expect(f.text()).toBe(saved);
});

it("rechecks the owner before publishing the changed placement", () => {
  const f = finishing();
  let live = true;
  setFsForTest({
    openSync(path, flags, mode) {
      if (String(path).startsWith(`${f.placement}.`)) live = false;
      return openSync(path, flags, mode);
    },
  });
  expect(recordRestartProbe({ ...f.input, current: () => live }, f.finish())).toBe(false);
  expect(live).toBe(false);
  f.unchanged();
});

function originalHost() {
  const f = finishing(1500);
  const deviceDir = f.input.cred.dir;
  const store = new Placements(deviceDir);
  const { service, placementId, generation, digest, entry } = f.frame.work;
  const signal = new AbortController().signal;
  const machineId = f.frame.machineId;
  const supervisor = new ServiceSupervisor({
    deviceDir,
    workspace: join(deviceDir, "workspace"),
    launcher: () => undefined,
    machineId: () => machineId,
    verifyHostExit: async () => true,
  });
  expect(recordRestartProbe(f.input, f.finish())).toBe(true);
  const retire = () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    if (!platform) throw Error("Missing platform");
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      store.retire(service, placementId);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  };
  const successor = { placementId: "replacement", generation: generation + 1 };
  const replace = () => {
    retire();
    store.install(service, successor, digest, entry, machineId);
  };
  return {
    f,
    deviceDir,
    store,
    service,
    placementId,
    machineId,
    supervisor,
    signal,
    retire,
    replace,
    successor,
  };
}

it("refuses ordinary stop acknowledgment for the restart predecessor after installation", async () => {
  const { supervisor, signal, replace, service, placementId } = originalHost();
  replace();
  await expect(
    supervisor.control({ kind: "stopTree", service, placementId, treeId: "first" }, signal),
  ).rejects.toThrow();
});

it("requires a durable retirement before acknowledging a retry", async () => {
  const { supervisor, signal, retire, service, placementId, machineId, f } = originalHost();
  let renamed = false;
  setFsForTest({
    renameSync(from, to) {
      renameSync(from, to);
      if (to === f.placement) renamed = true;
    },
    fsyncSync(fd) {
      if (renamed) throw Error("retry sync");
      fsyncSync(fd);
    },
  });
  expect(retire).toThrow("retry sync");
  const stop = { service, placementId, machineId };
  await expect(supervisor.stopHost(stop, signal)).rejects.toThrow("retry sync");
  setFsForTest(undefined);
  await expect(supervisor.stopHost(stop, signal)).resolves.toEqual(stop);
});

it("permits a fresh preparation for an installed successor before the old preflight expires", () => {
  const { store, service, deviceDir, replace, f, successor } = originalHost();
  replace();
  store.begin(service, successor.placementId, token);
  store.reserve({ service, placementId: successor.placementId, treeId: "new" });
  store.fence({ service, placementId: successor.placementId, treeId: "new" });
  writePrivate(
    f.host,
    JSON.stringify({
      containment: "process-group",
      pid: 402,
      pgid: 402,
      startMs: 100,
      entry: join(deviceDir, "svc-files", service, f.frame.work.entry),
      token,
      observation: "pending",
      bootId: nextBoot,
    }),
  );
  const next = {
    ...f.prepare,
    bootId: nextBoot,
    issuedAt: 1400,
    deadline: 1600,
    work: { ...f.prepare.work, ...successor, treeIds: ["new"] },
    scope: { ...f.frame.scope, sequence: 2, snapshotId: randomUUID() },
  };
  expect(recordRestartProbe(f.input, next)).toBe(true);
  expect(recordRestartProbe(f.input, f.finish())).toBe(false);
});
