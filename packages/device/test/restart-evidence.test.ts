import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it } from "vitest";
import { recordHostProcess } from "../src/services/host-launcher/records.js";
import { Placements } from "../src/services/placements.js";
import { inspectRestartEvidence, inspectRestartExit } from "../src/services/restart-evidence.js";
import { writePrivate } from "../src/state.js";

const bootId = "bafbdedc-3743-4eee-8000-4237be6f70ec";
const nextBoot = "d5b25249-4e95-46e9-acb7-857baad5c428";
const service = "local-agents.agents";
const placementId = "a364ac43-8b5b-46e1-8268-ce64f486736a";
const machineId = "e914c006-20eb-4621-aef2-d91b18e24237";
const token = "ab".repeat(16);
const otherToken = "cd".repeat(16);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let root: string;
afterEach(() => rmSync(root, { force: true, recursive: true }));

function fixture(ids = ["tree-b", "tree-a", "tree-c"]) {
  root = realpathSync(mkdtempSync(join(tmpdir(), "restart-evidence-")));
  const deviceDir = join(root, "devices", "device");
  const stateDir = join(root, "device", "connections", "device");
  const placementFile = join(deviceDir, "placements", `${service}.json`);
  const hostDir = join(stateDir, "host-services-run");
  const hostFile = join(hostDir, `${service}.json`);
  const original = {
    machineId,
    placementId,
    generation: 5,
    bootId,
    digest: `sha256:${hash("files")}`,
    entry: "dist/main.cjs",
  };
  const placement = {
    ...original,
    retired: "prior",
    retiredMachineId: machineId,
    retiredBootId: bootId,
    launch: { token },
    pending: [...ids],
    stopping: [...ids].reverse(),
    stopped: ["past"],
    unsent: [],
  };
  const host = {
    containment: "process-group" as const,
    pid: 417,
    pgid: 417,
    startMs: 1767000000000,
    entry: join(deviceDir, "svc-files", service, original.entry),
    token,
    observation: "pending" as const,
    bootId: bootId.toUpperCase(),
  };
  function bucket(changes: Record<string, unknown> = {}) {
    writePrivate(placementFile, JSON.stringify({ ...placement, ...changes }));
  }
  function launcher(changes: Record<string, unknown> = {}) {
    writePrivate(hostFile, JSON.stringify({ ...host, ...changes }));
  }
  bucket();
  chmodSync(deviceDir, 0o755);
  recordHostProcess(hostDir, service, host);
  const expected = { ...original, service, treeIds: [...ids] };
  const request = {
    deviceDir,
    stateDir,
    expected,
    platform: "darwin" as const,
    currentBootId: bootId,
    phase: "prepare" as const,
  };
  const read = () => inspectRestartEvidence(request);
  return { bucket, launcher, hostFile, placementFile, request, read };
}

it("preserves a pending observation, historical stops and immutable exact work without disclosing the launch token", () => {
  const { read, request, placementFile, hostFile } = fixture();
  const snapshot = () => [placementFile, hostFile].map((file) => readFileSync(file, "utf8"));
  const before = snapshot();
  const first = read();
  expect(first).toEqual({
    ...request.expected,
    treeIds: ["tree-a", "tree-b", "tree-c"],
    placementIdentity: expect.any(String),
    launcherIdentity: expect.any(String),
    exitDigest: expect.any(String),
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first?.treeIds)).toBe(true);
  expect(JSON.stringify(first)).not.toContain(token);
  expect(read()).toEqual(first);
  request.expected.treeIds.pop();
  expect(first?.treeIds).toHaveLength(3);
  expect(read()).toBeUndefined();
  expect(snapshot()).toEqual(before);
});

it("accepts the compact sweep rewrite with tracked descendants, and an absent optional unsent array", () => {
  const { bucket, launcher, read } = fixture(["one"]);
  bucket({ unsent: undefined });
  launcher({ tracked: [418], starts: { 418: "1767000001000" }, observation: "session" });
  expect(read()?.treeIds).toEqual(["one"]);
});

it("requires a changed boot and the complete prepared launch for capture", () => {
  const { request, read, bucket, launcher } = fixture();
  const prepared = read();
  if (!prepared) throw Error("Missing fixture");
  const capture = { ...request, phase: "capture" as const, currentBootId: nextBoot, prepared };
  expect(inspectRestartEvidence(capture)).toEqual(prepared);
  expect(inspectRestartEvidence({ ...request, currentBootId: nextBoot })).toBeUndefined();
  expect(
    inspectRestartEvidence({ ...capture, currentBootId: bootId.toUpperCase() }),
  ).toBeUndefined();
  expect(
    inspectRestartEvidence({ ...capture, prepared: { ...prepared, generation: 9 } }),
  ).toBeUndefined();
  expect(
    inspectRestartEvidence({ ...capture, prepared: { ...prepared, treeIds: ["tree-a"] } }),
  ).toBeUndefined();
  bucket({ stopped: ["different"] });
  expect(read()).toBeDefined();
  expect(inspectRestartEvidence(capture)).toBeUndefined();
  bucket({ launch: { token: otherToken } });
  launcher({ token: otherToken });
  expect(read()).toBeDefined();
  expect(inspectRestartEvidence(capture)).toBeUndefined();
});

it("checks the supplied scope before inspecting the launch", () => {
  const { request } = fixture();
  for (const changes of [
    { platform: "linux" as const },
    { currentBootId: undefined },
    { currentBootId: "bad" },
  ]) {
    expect(inspectRestartEvidence({ ...request, ...changes })).toBeUndefined();
  }
  for (const changes of [
    { service: "other" },
    { generation: 4 },
    { machineId: placementId },
    { placementId: machineId },
    { digest: `sha256:${hash("new")}` },
    { entry: "other.js" },
    { bootId: nextBoot },
    { treeIds: ["tree-a", "tree-b", "other"] },
    { treeIds: ["tree-a", "tree-a", "tree-c"] },
    { treeIds: [] },
  ]) {
    expect(
      inspectRestartEvidence({ ...request, expected: { ...request.expected, ...changes } }),
    ).toBeUndefined();
  }
});

it("rejects matching invalid inputs including paths and malformed enrollment or tree IDs", () => {
  const { bucket, request } = fixture();
  for (const changes of [
    { generation: 0 },
    { digest: "bad" },
    { machineId: "unknown" },
    { placementId: "../id" },
    { entry: "../other.js" },
    { entry: "dist/./main.cjs" },
  ]) {
    bucket(changes);
    expect(
      inspectRestartEvidence({ ...request, expected: { ...request.expected, ...changes } }),
    ).toBeUndefined();
  }
  for (const treeIds of [[], [""], ["a".repeat(129)], ["x/y"], ["x", "x"]]) {
    bucket({ pending: treeIds, stopping: treeIds });
    expect(
      inspectRestartEvidence({ ...request, expected: { ...request.expected, treeIds } }),
    ).toBeUndefined();
  }
});

it("checks exact stopping, pending, unsent and historical stopped identities", () => {
  const { bucket, read } = fixture();
  const substituted = ["tree-a", "tree-b", "new"];
  for (const changes of [
    { pending: substituted },
    { stopping: substituted },
    { pending: substituted, stopping: substituted },
    { stopping: ["tree-c", "tree-b", "tree-c"] },
    { pending: ["tree-a", "tree-b", "tree-c", "extra"] },
    { stopping: ["tree-a"] },
    { stopped: ["tree-a"] },
    { stopped: ["past", "past"] },
    { unsent: ["tree-b"] },
    { unsent: null },
    { stopped: undefined },
    { launch: "never" },
    { launch: "exited" },
    { launch: { token: otherToken } },
    { launch: { token, extra: true } },
    { retiredCurrent: true },
    { retired: placementId },
    { retiredBootId: "bad" },
    { bootId: undefined },
    { machineId: undefined },
    { other: true },
  ]) {
    bucket(changes);
    expect(read()).toBeUndefined();
  }
});

it("enforces the combined tree limit including historical IDs", () => {
  const ids = Array.from({ length: LOCAL_AGENT_PLACEMENT_TREE_LIMIT }, (_, i) =>
    String(i).padStart(128, "0"),
  );
  const { bucket, read } = fixture(ids);
  expect(read()).toBeUndefined();
  bucket({ stopped: [] });
  expect(read()?.treeIds).toEqual(ids);
});

it("rejects incomplete, mixed and non-Darwin launcher records", () => {
  const { launcher, read } = fixture();
  for (const changes of [
    { pid: 1, pgid: 1 },
    { pgid: 999 },
    { startMs: 0 },
    { token: otherToken },
    { token: undefined },
    { entry: "dist/main.cjs" },
    { bootId: undefined },
    { bootId: nextBoot },
    { bootId: bootId.replace("-4eee-", "-1eee-") },
    { containment: "cgroup" },
    { group: {} },
    { observation: "neverReleased" },
    { observation: undefined },
    { tracked: [418] },
    { tracked: [417], starts: { 417: "123" } },
    { tracked: [418, 418], starts: { 418: "123" } },
    { tracked: [418], starts: { 419: "123" } },
    { tracked: [418], starts: { 418: "bad" } },
    { unknown: 0 },
  ]) {
    launcher(changes);
    expect(read()).toBeUndefined();
  }
});

it("leaves a matching ordinary receipt in place and ignores unrelated historical receipts", () => {
  const { request, read } = fixture();
  const dir = join(request.deviceDir, "svc-host", service, ".cap-tree-stops", hash(placementId));
  writePrivate(join(dir, hash("past")), "historical");
  expect(read()).toBeDefined();
  const file = join(dir, hash("tree-b"));
  const receipt = JSON.stringify({ service, placementId, treeId: "tree-b" });
  writePrivate(file, receipt);
  expect(read()).toBeUndefined();
  expect(readFileSync(file, "utf8")).toBe(receipt);
  writePrivate(file, "malformed");
  expect(read()).toBeUndefined();
  rmSync(dir, { recursive: true });
  symlinkSync(root, dir);
  expect(read()).toBeUndefined();
});

for (const key of ["hostFile", "placementFile"] as const) {
  it(`refuses duplicate, malformed and oversized JSON in ${key}`, () => {
    const f = fixture();
    const file = f[key];
    const text = readFileSync(file, "utf8");
    for (const malformed of [
      "",
      "null",
      "[]",
      "{",
      text.replace("{", '{"bootId":"bad",'),
      text.replace('"token":', '"token":"bad","token":'),
      " ".repeat(1_300_000),
    ]) {
      writeFileSync(file, malformed);
      expect(f.read()).toBeUndefined();
    }
  });

  it(`rejects unsafe files and redirected directories for ${key}`, () => {
    const f = fixture();
    const file = f[key];
    const dir = dirname(file);
    const moved = join(root, "moved");
    chmodSync(file, 0o644);
    expect(f.read()).toBeUndefined();
    chmodSync(file, 0o600);
    linkSync(file, moved);
    expect(f.read()).toBeUndefined();
    rmSync(moved);
    chmodSync(dir, 0o755);
    expect(f.read()).toBeUndefined();
    chmodSync(dir, 0o700);
    expect(f.read()).toBeDefined();
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    expect(f.read()).toBeUndefined();
    rmSync(dir);
    renameSync(moved, dir);
    renameSync(file, moved);
    expect(f.read()).toBeUndefined();
    symlinkSync(moved, file);
    expect(f.read()).toBeUndefined();
    rmSync(file);
    mkdirSync(file);
    expect(f.read()).toBeUndefined();
  });
}

it("rejects an identical rewrite of either prepared record and a changed connection", () => {
  const { request, read, hostFile, bucket } = fixture();
  const first = read();
  if (!first) throw Error("Missing fixture");
  bucket();
  const second = read();
  if (!second) throw Error("Missing fixture");
  expect(second.fingerprint).not.toEqual(first.fingerprint);
  expect(
    inspectRestartEvidence({
      ...request,
      phase: "capture",
      currentBootId: nextBoot,
      prepared: first,
    }),
  ).toBeUndefined();
  writePrivate(hostFile, readFileSync(hostFile, "utf8"));
  expect(read()?.fingerprint).not.toEqual(second.fingerprint);
  expect(
    inspectRestartEvidence({
      ...request,
      phase: "capture",
      currentBootId: nextBoot,
      prepared: second,
    }),
  ).toBeUndefined();
  const other = join(dirname(request.stateDir), "another");
  renameSync(request.stateDir, other);
  expect(inspectRestartEvidence({ ...request, stateDir: other })).toBeUndefined();
});

it("refuses a symlinked ancestor and writable roots, including in a normal device layout", () => {
  const { request, read } = fixture();
  for (const dir of [
    request.deviceDir,
    request.stateDir,
    dirname(request.deviceDir),
    dirname(request.stateDir),
  ]) {
    const moved = join(root, "redirected");
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    expect(read()).toBeUndefined();
    rmSync(dir);
    renameSync(moved, dir);
    chmodSync(dir, 0o770);
    expect(read()).toBeUndefined();
    chmodSync(dir, 0o700);
    expect(read()).toBeDefined();
  }
});

for (const observation of ["pending", "session", "quiesced"]) {
  it(`checks the descendant snapshot for a ${observation} launcher`, () => {
    const { launcher, read } = fixture();
    launcher({ observation, tracked: [], starts: {} });
    expect(read()).toBeDefined();
    launcher({ observation, tracked: [] });
    expect(read()).toBeUndefined();
    launcher({ observation, starts: {} });
    expect(read()).toBeUndefined();
    launcher({ observation });
    if (observation === "pending") expect(read()).toBeDefined();
    else expect(read()).toBeUndefined();
  });
}

it("accepts legacy and sequenced records only when exit can advance the sequence", () => {
  const { bucket, read } = fixture();
  expect(read()).toBeDefined();
  bucket({ mutation: 1 });
  expect(read()).toBeDefined();
  for (const mutation of [
    null,
    0,
    -1,
    1.5,
    "1",
    Number.MAX_SAFE_INTEGER - 3,
    Number.MAX_SAFE_INTEGER - 2,
    Number.MAX_SAFE_INTEGER - 1,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    bucket({ mutation });
    expect(read()).toBeUndefined();
  }
});

it.each([undefined, 21, Number.MAX_SAFE_INTEGER - 4])(
  "binds the exact exit bytes for sequence %s",
  (mutation) => {
    const { request, read, bucket, placementFile, hostFile } = fixture();
    bucket({ mutation });
    const candidate = read();
    if (!candidate) throw Error("Missing candidate");
    expect(candidate.placementIdentity).toMatch(/^[a-f0-9]{64}$/);
    expect(candidate.launcherIdentity).toMatch(/^[a-f0-9]{64}$/);
    const store = new Placements(request.deviceDir);
    store.confirmExit(service, token);
    expect(candidate.exitDigest).toBe(hash(readFileSync(placementFile, "utf8")));
    const input = { ...request, candidate, currentBootId: nextBoot, observedBootId: nextBoot };
    expect(inspectRestartExit(input)).toBeUndefined();
    expect(inspectRestartExit({ ...input, launcher: "original" })).toBeDefined();
    rmSync(hostFile);
    const identity = inspectRestartExit(input);
    expect(identity).toMatch(/^[a-f0-9]{64}$/);
    expect(inspectRestartExit({ ...input, launcher: "original" })).toBeUndefined();
    expect(inspectRestartExit({ ...input, currentBootId: bootId })).toBeUndefined();
    expect(inspectRestartExit({ ...input, observedBootId: bootId })).toBeUndefined();
    if (mutation === 21) {
      store.begin(service, placementId, token);
      store.confirmExit(service, token);
      expect(inspectRestartExit(input)).toBeUndefined();
    }
  },
);

it("rejects a substituted launcher and altered projections after exit", () => {
  const { request, read, hostFile } = fixture();
  const candidate = read();
  if (!candidate) throw Error("Missing candidate");
  const input = { ...request, candidate, currentBootId: nextBoot, observedBootId: nextBoot };
  new Placements(request.deviceDir).confirmExit(service, token);
  writePrivate(hostFile, readFileSync(hostFile, "utf8"));
  expect(inspectRestartExit({ ...input, launcher: "original" })).toBeUndefined();
  expect(inspectRestartExit(input)).toBeUndefined();
  rmSync(hostFile);
  for (const changes of [
    { treeIds: ["tree-a"] },
    { generation: 7 },
    { launcherIdentity: hash("new") },
    { placementIdentity: hash("new") },
    { exitDigest: hash("invalid") },
    { extra: 1 },
  ]) {
    expect(
      inspectRestartExit({ ...input, candidate: { ...candidate, ...changes } }),
    ).toBeUndefined();
  }
});

it("checks work independently of the private checksum and refuses a late receipt", () => {
  const { request, read, hostFile } = fixture();
  const candidate = read();
  if (!candidate) throw Error("Missing candidate");
  const input = { ...request, candidate, currentBootId: nextBoot, observedBootId: nextBoot };
  new Placements(request.deviceDir).confirmExit(service, token);
  rmSync(hostFile);
  const { fingerprint: _, ...fields } = candidate;
  const altered = { ...fields, generation: 6 };
  const fingerprint = hash(JSON.stringify(["local-restart-v2", altered]));
  expect(inspectRestartExit({ ...input, candidate: { ...altered, fingerprint } })).toBeUndefined();
  const dir = join(request.deviceDir, "svc-host", service, ".cap-tree-stops", hash(placementId));
  writePrivate(join(dir, hash("tree-b")), "malformed");
  expect(inspectRestartExit(input)).toBeUndefined();
});
