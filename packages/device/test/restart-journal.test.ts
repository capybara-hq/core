import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  fsyncSync,
  linkSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { Placements } from "../src/services/placements.js";
import {
  cancelRestartEvidence,
  prepareRestartEvidence,
  recordRestartProbe,
} from "../src/services/restart-journal.js";
import { setFsForTest, writeCredential, writePrivate } from "../src/state.js";
import { fixture, nextBoot, oldBoot, probeFixture } from "./restart-fixture.js";

vi.mock("../src/boot-id.js", () => ({ currentBootId: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  setFsForTest(undefined);
});

it("refuses a changed scope, workload, login, deployment, service or boot", () => {
  const { prep, text } = fixture();
  expect(prepareRestartEvidence(prep)).toBe(true);
  const before = text();
  for (const change of [
    { sequence: 2 },
    { snapshotId: "other" },
    { deviceId: "other" },
    { ownerId: "other" },
    { orgId: "other" },
    { epoch: "other" },
    { scopeDigest: "a".repeat(64) },
    { expiresAt: 2001 },
  ]) {
    const other = { ...prep, scope: { ...prep.scope, ...change } };
    expect(prepareRestartEvidence(other)).toBe(false);
    expect(cancelRestartEvidence(other)).toBe(false);
  }
  expect(
    prepareRestartEvidence({
      ...prep,
      expected: { ...prep.expected, treeIds: ["first", "second", "other"] },
    }),
  ).toBe(false);
  for (const change of [
    { currentBootId: oldBoot.toUpperCase() },
    { currentBootId: undefined },
    { currentBootId: "bad" },
    { now: () => 999 },
    { now: () => 2000 },
    { platform: "linux" as const },
  ]) {
    expect(prepareRestartEvidence({ ...prep, ...change })).toBe(false);
  }
  for (const cred of [
    { ...prep.cred, url: "https://other.invalid" },
    { ...prep.cred, credential: "other" },
  ]) {
    expect(prepareRestartEvidence({ ...prep, cred })).toBe(false);
    writeCredential(prep.stateDir, cred);
    expect(prepareRestartEvidence({ ...prep, cred })).toBe(false);
  }
  writeCredential(prep.stateDir, prep.cred);
  expect(prepareRestartEvidence({ ...prep, nonBlocking: true })).toBe(false);
  expect(text()).toBe(before);
});

it("fences cancelled sequences before and after capture", () => {
  for (const prepared of [false, true]) {
    const { prep } = fixture();
    if (prepared) expect(prepareRestartEvidence(prep)).toBe(true);
    expect(cancelRestartEvidence(prep)).toBe(true);
    expect(prepareRestartEvidence(prep)).toBe(false);
    expect(
      prepareRestartEvidence({
        ...prep,
        scope: { ...prep.scope, snapshotId: "next", sequence: 2 },
      }),
    ).toBe(true);
    expect(cancelRestartEvidence(prep)).toBe(false);
  }
});

it("needs a fresh attempt after expiry and checks time after inspection", () => {
  const { prep, path } = fixture();
  let count = 0;
  expect(prepareRestartEvidence({ ...prep, now: () => (++count === 1 ? 1000 : 2000) })).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(prepareRestartEvidence(prep)).toBe(true);
  expect(prepareRestartEvidence({ ...prep, now: () => 2000 })).toBe(false);
  const next = {
    ...prep,
    now: () => 2000,
    scope: { ...prep.scope, sequence: 2, snapshotId: "second", expiresAt: 3000 },
  };
  expect(prepareRestartEvidence(next)).toBe(true);
  expect(prepareRestartEvidence(prep)).toBe(false);
});

it.each(["link", "symlink", "world", "size", "syntax", "duplicate", "corrupt"])(
  "refuses unsafe or damaged journal (%s)",
  (kind) => {
    const { prep, path, text } = fixture();
    expect(prepareRestartEvidence(prep)).toBe(true);
    if (kind === "link") linkSync(path, `${path}.other`);
    if (kind === "symlink") {
      renameSync(path, `${path}.other`);
      symlinkSync(`${path}.other`, path);
    }
    if (kind === "world") chmodSync(path, 0o644);
    if (kind === "size") writeFileSync(path, " ".repeat(600001));
    if (kind === "syntax") writeFileSync(path, "{");
    if (kind === "duplicate") writeFileSync(path, `{"row":null,${text().slice(1)}`);
    if (kind === "corrupt") writeFileSync(path, text().replace("owner", "another"));
    const saved = text();
    expect(prepareRestartEvidence({ ...prep, nonBlocking: true })).toBe(false);
    expect(prepareRestartEvidence(prep)).toBe(false);
    expect(cancelRestartEvidence(prep)).toBe(false);
    expect(text()).toBe(saved);
  },
);

for (const action of ["prepare", "cancel"]) {
  it.each(["write", "file sync", "rename", "directory sync"])(
    `fails closed and retries ${action} interrupted during %s`,
    (step) => {
      const { prep, path, read } = fixture();
      if (action !== "prepare") expect(prepareRestartEvidence(prep)).toBe(true);
      const apply = () => {
        if (action === "prepare") return prepareRestartEvidence(prep);

        return cancelRestartEvidence(prep);
      };
      let syncs = 0;
      const fail = (): never => {
        throw Error("simulated interruption");
      };
      setFsForTest({
        ...(step === "write" && { writeFileSync: fail }),
        ...(step === "rename" && { renameSync: fail }),
        fsyncSync(fd) {
          syncs++;
          if (action === "prepare" && syncs <= 2) return fsyncSync(fd);
          if (
            (step === "file sync" && syncs === (action === "prepare" ? 3 : 1)) ||
            (step === "directory sync" && syncs === (action === "prepare" ? 4 : 2))
          )
            fail();
          fsyncSync(fd);
        },
      });
      expect(apply()).toBe(false);
      setFsForTest(undefined);
      if (step !== "directory sync") {
        if (action === "prepare") expect(existsSync(path)).toBe(false);
        else expect(read().row.phase).toBe("captured");
      }
      expect(apply()).toBe(true);
      expect(read().row.phase).toBe(action === "prepare" ? "captured" : "cancelled");
    },
  );
}

it("leaves the journal unchanged under state contention and refuses another platform", () => {
  const { prep, text } = fixture();
  expect(prepareRestartEvidence({ ...prep, platform: "linux" })).toBe(false);
  expect(prepareRestartEvidence(prep)).toBe(true);
  const old = text();
  const lock = join(prep.stateDir, "state.lock");
  writeFileSync(lock, String(process.pid), { mode: 0o600 });
  expect(prepareRestartEvidence({ ...prep, nonBlocking: true })).toBe(false);
  expect(text()).toBe(old);
  expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
  rmSync(lock);
  expect(prepareRestartEvidence({ ...prep, nonBlocking: true })).toBe(true);
});

it("requires a current challenge through the durable write and never extends the snapshot", () => {
  const { source, prepare, path, text } = probeFixture();
  expect(recordRestartProbe({ ...source, current: () => false }, prepare)).toBe(false);
  expect(recordRestartProbe({ ...source, idle: () => false }, prepare)).toBe(false);
  expect(recordRestartProbe({ ...source, now: () => prepare.deadline }, prepare)).toBe(false);
  expect(
    recordRestartProbe(source, { ...prepare, scope: { ...prepare.scope, expiresAt: 1000 } }),
  ).toBe(false);
  expect(
    recordRestartProbe(source, { ...prepare, work: { ...prepare.work, treeIds: ["first"] } }),
  ).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(recordRestartProbe({ ...source, current: () => !existsSync(path) }, prepare)).toBe(false);
  expect(existsSync(path)).toBe(true);
  const prior = text();
  expect(
    recordRestartProbe(source, { ...prepare, attempt: prepare.nonce, nonce: prepare.attempt }),
  ).toBe(true);
  expect(text()).toBe(prior);
});

it("samples the deadline after the last occupancy check", () => {
  const { source, prepare, path } = probeFixture();
  let at = 1000;
  const idle = () => {
    if (existsSync(path)) at = prepare.deadline;
    return true;
  };
  expect(recordRestartProbe({ ...source, now: () => at, idle }, prepare)).toBe(false);
  expect(existsSync(path)).toBe(true);
});

it("pins an exited placement directly after a reboot and rechecks identical replacements", () => {
  const { source, prepare, observe, placement, read, text } = probeFixture();
  const live = { ...source, currentBootId: nextBoot };
  expect(recordRestartProbe({ ...live, currentBootId: oldBoot }, prepare)).toBe(false);
  expect(recordRestartProbe(live, prepare)).toBe(true);
  expect(read().row).toMatchObject({ phase: "captured", observedBootId: nextBoot });
  const saved = text();
  expect(recordRestartProbe(live, prepare)).toBe(true);
  expect(recordRestartProbe(live, observe)).toBe(true);
  writePrivate(placement, readFileSync(placement, "utf8"));
  expect(recordRestartProbe(live, prepare)).toBe(false);
  expect(recordRestartProbe(live, observe)).toBe(false);
  expect(text()).toBe(saved);
});

it("yields to a late ordinary receipt and never substitutes a tree with the same count", () => {
  const { source, prepare, observe, placement } = probeFixture();
  const { service, placementId } = prepare.work;
  const store = new Placements(source.cred.dir);
  expect(
    recordRestartProbe(source, {
      ...prepare,
      work: { ...prepare.work, treeIds: ["first", "second", "wrong"] },
    }),
  ).toBe(false);
  expect(recordRestartProbe(source, prepare)).toBe(true);
  const tree = { service, placementId, treeId: "second" };
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  writePrivate(
    join(
      source.cred.dir,
      "svc-host",
      service,
      ".cap-tree-stops",
      hash(placementId),
      hash(tree.treeId),
    ),
    JSON.stringify(tree),
  );
  const before = readFileSync(placement);
  expect(recordRestartProbe(source, observe)).toBe(false);
  expect(readFileSync(placement)).toEqual(before);
  expect(store.recover(tree)).toBe(true);
  expect(store.read(service)?.stopped).toEqual(["second"]);
  expect(recordRestartProbe(source, prepare)).toBe(false);
});
