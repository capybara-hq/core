import {
  chmodSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { currentBootId } from "../src/boot-id.js";
import { sweepHostLeftovers } from "../src/services/host-launcher.js";
import { Placements } from "../src/services/placements.js";
import {
  cancelRestartEvidence,
  captureRestartEvidence,
  checkpointRestartExit,
  prepareRestartEvidence,
  recordRestartProbe,
  stageRestartExit,
  verifyRestartExit,
} from "../src/services/restart-journal.js";
import { createStagedDevice } from "../src/staged-device.js";
import { setFsForTest, writeCredential, writePrivate } from "../src/state.js";

vi.mock("../src/boot-id.js", () => ({ currentBootId: vi.fn() }));

const oldBoot = "bafbdedc-3743-4eee-8000-4237be6f70ec";
const nextBoot = "d5b25249-4e95-46e9-acb7-857baad5c428";
const token = "ab".repeat(16);
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setFsForTest(undefined);
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "restart-journal-")));
  roots.push(root);
  const stateDir = join(root, "device", "connections", "device");
  const dir = join(root, "devices", "device");
  const cred = {
    url: "https://test.invalid",
    connectUrl: "wss://test.invalid",
    credential: "private-test-login",
    deviceId: "device",
    orgId: "org",
    dir,
    protocol: DEVICE_PROTOCOL_VERSION,
    reconnectGraceSeconds: 120,
    maxFrameBytes: 8192,
  };
  writeCredential(stateDir, cred);
  const service = "local-agents.agents";
  const fields = {
    machineId: "e914c006-20eb-4621-aef2-d91b18e24237",
    placementId: "placement",
    generation: 4,
    bootId: oldBoot,
    digest: `sha256:${"f".repeat(64)}`,
    entry: "main.js",
  };
  const treeIds = ["first", "second", "third"];
  const expected = { ...fields, service, treeIds };
  const host = join(stateDir, "host-services-run", `${service}.json`);
  const placement = join(dir, "placements", `${service}.json`);
  function launch(value: string) {
    writePrivate(
      host,
      JSON.stringify({
        containment: "process-group",
        pid: 402,
        pgid: 402,
        startMs: 100,
        entry: join(dir, "svc-files", service, fields.entry),
        token: value,
        observation: "pending",
        bootId: oldBoot,
      }),
    );
    writePrivate(
      placement,
      JSON.stringify({
        ...fields,
        launch: { token: value },
        pending: treeIds,
        stopping: treeIds,
        stopped: [],
        unsent: [],
      }),
    );
  }
  launch(token);
  const scope = {
    sequence: 1,
    snapshotId: "first",
    orgId: "org",
    deviceId: "device",
    ownerId: "owner",
    epoch: "epoch",
    scopeDigest: "e".repeat(64),
    expiresAt: 2000,
  };
  const common = { stateDir, cred, platform: "darwin" as const, now: () => 1000 };
  const prep = { ...common, scope, expected, currentBootId: oldBoot };
  const capture = { ...common, currentBootId: nextBoot, originalBootId: oldBoot, service };
  const path = join(stateDir, "restart-journal.json");
  const text = () => readFileSync(path, "utf8");
  const read = () => JSON.parse(text());
  return { root, prep, capture, path, text, read, host, placement, launch };
}

it("only observes a pre-existing attempt and keeps both boots without writing the source files", () => {
  const { prep, capture, path, text, read, host, placement } = fixture();
  const before = [host, placement].map((file) => readFileSync(file));
  expect(captureRestartEvidence(capture)).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(prepareRestartEvidence({ ...prep, currentBootId: nextBoot })).toBe(false);
  expect(prepareRestartEvidence(prep)).toBe(true);
  const saved = text();
  expect(saved).not.toContain(token);
  expect(saved).not.toContain(prep.cred.credential);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(prepareRestartEvidence({ ...prep, now: () => 1001 })).toBe(true);
  expect(text()).toBe(saved);
  expect(captureRestartEvidence(capture)).toBe(true);
  const captured = text();
  expect(read().row).toMatchObject({
    phase: "captured",
    scope: prep.scope,
    candidate: { ...prep.expected, fingerprint: expect.any(String) },
    observedBootId: nextBoot,
  });
  expect(captureRestartEvidence({ ...capture, now: () => 1002 })).toBe(true);
  expect(prepareRestartEvidence(prep)).toBe(false);
  expect(
    captureRestartEvidence({ ...capture, currentBootId: "28540ab2-3a16-436a-9d81-9d948df91748" }),
  ).toBe(false);
  expect(text()).toBe(captured);
  expect([host, placement].map((file) => readFileSync(file))).toEqual(before);
});

it("refuses a changed scope, workload, login, deployment, service or boot", () => {
  const { prep, capture, text } = fixture();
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
    { originalBootId: nextBoot },
    { service: "other" },
    { currentBootId: oldBoot.toUpperCase() },
    { currentBootId: undefined },
    { currentBootId: "bad" },
    { now: () => 999 },
    { now: () => 2000 },
    { platform: "linux" as const },
  ]) {
    expect(captureRestartEvidence({ ...capture, ...change })).toBe(false);
  }
  for (const cred of [
    { ...prep.cred, url: "https://other.invalid" },
    { ...prep.cred, credential: "other" },
  ]) {
    expect(captureRestartEvidence({ ...capture, cred })).toBe(false);
    writeCredential(prep.stateDir, cred);
    expect(captureRestartEvidence({ ...capture, cred })).toBe(false);
  }
  writeCredential(prep.stateDir, prep.cred);
  expect(captureRestartEvidence(capture)).toBe(false);
  expect(text()).toBe(before);
});

it.each(["launcher", "placement", "token", "same bytes"])(
  "refuses absent or replaced launch evidence (%s)",
  (reason) => {
    const { prep, capture, host, placement, text, launch } = fixture();
    expect(prepareRestartEvidence(prep)).toBe(true);
    const before = text();
    if (reason === "launcher") rmSync(host);
    else if (reason === "placement") rmSync(placement);
    else launch(reason === "token" ? "de".repeat(16) : token);
    expect(prepareRestartEvidence(prep)).toBe(false);
    expect(captureRestartEvidence(capture)).toBe(false);
    expect(text()).toBe(before);
  },
);

it.each(["before", "prepared", "captured"])(
  "preserves cancellation and refuses stale delivery (%s)",
  (when) => {
    const { prep, capture, text, read } = fixture();
    if (when !== "before") expect(prepareRestartEvidence(prep)).toBe(true);
    if (when === "captured") expect(captureRestartEvidence(capture)).toBe(true);
    expect(cancelRestartEvidence(prep)).toBe(true);
    expect(cancelRestartEvidence(prep)).toBe(true);
    expect(read().row.phase).toBe("cancelled");
    expect(prepareRestartEvidence(prep)).toBe(false);
    expect(captureRestartEvidence(capture)).toBe(false);
    const later = { ...prep, scope: { ...prep.scope, sequence: 2, snapshotId: "second" } };
    expect(prepareRestartEvidence(later)).toBe(true);
    const saved = text();
    expect(cancelRestartEvidence(prep)).toBe(false);
    expect(prepareRestartEvidence(prep)).toBe(false);
    expect(text()).toBe(saved);
  },
);

it("needs a fresh attempt after expiry and checks time after inspection", () => {
  const { prep, capture, path } = fixture();
  let count = 0;
  expect(prepareRestartEvidence({ ...prep, now: () => (++count === 1 ? 1000 : 2000) })).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(prepareRestartEvidence(prep)).toBe(true);
  expect(captureRestartEvidence({ ...capture, now: () => 2000 })).toBe(false);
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
    const { prep, capture, path, text } = fixture();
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
    expect(captureRestartEvidence(capture)).toBe(false);
    expect(prepareRestartEvidence(prep)).toBe(false);
    expect(cancelRestartEvidence(prep)).toBe(false);
    expect(text()).toBe(saved);
  },
);

for (const action of ["prepare", "capture", "cancel"]) {
  it.each(["write", "file sync", "rename", "directory sync"])(
    `fails closed and retries ${action} interrupted during %s`,
    (step) => {
      const { prep, capture, path, read } = fixture();
      if (action !== "prepare") expect(prepareRestartEvidence(prep)).toBe(true);
      const apply = () => {
        if (action === "prepare") return prepareRestartEvidence(prep);
        if (action === "capture") return captureRestartEvidence(capture);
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
          if ((step === "file sync" && syncs === 1) || (step === "directory sync" && syncs === 2))
            fail();
          fsyncSync(fd);
        },
      });
      expect(apply()).toBe(false);
      setFsForTest(undefined);
      if (step !== "directory sync") {
        if (action === "prepare") expect(existsSync(path)).toBe(false);
        else expect(read().row.phase).toBe("prepared");
      }
      expect(apply()).toBe(true);
      expect(read().row.phase).toBe(
        (
          { prepare: "prepared", capture: "captured", cancel: "cancelled" } as Record<
            string,
            string
          >
        )[action],
      );
    },
  );
}

it("leaves the journal unchanged under state contention and refuses another platform", () => {
  const { prep, capture, text } = fixture();
  expect(prepareRestartEvidence({ ...prep, platform: "linux" })).toBe(false);
  expect(prepareRestartEvidence(prep)).toBe(true);
  const old = text();
  const lock = join(prep.stateDir, "state.lock");
  writeFileSync(lock, String(process.pid), { mode: 0o600 });
  expect(captureRestartEvidence(capture)).toBe(false);
  expect(text()).toBe(old);
  expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
  rmSync(lock);
  expect(captureRestartEvidence(capture)).toBe(true);
});

/** Exercise the staged startup sweep with only the synthetic connection and process table. */
async function startup(
  f: ReturnType<typeof fixture>,
  boot: string | undefined,
  fault?: "interrupt" | "occupant" | "observer",
) {
  vi.mocked(currentBootId).mockReturnValue(boot);
  vi.spyOn(Date, "now").mockReturnValue(1100);
  const kill = vi.fn<typeof process.kill>(() => true);
  let run: Promise<number[] | null> | undefined;
  const device = createStagedDevice({
    stateDir: f.prep.stateDir,
    cred: f.prep.cred,
    platform: "darwin",
    home: f.root,
    tempBase: f.root,
    hostLoginEnv: async () => ({}),
    log: () => {},
    sweepHostLeftovers: (dir, options) => {
      run = sweepHostLeftovers(dir, {
        ...options,
        processes: () => (fault === "occupant" ? [{ pid: 402, text: token }] : []),
        sessions: () => [],
        kill,
        ...(fault === "observer" && {
          observeRestart: () => {
            throw Error("observation failed");
          },
        }),
        ...(fault === "interrupt" && {
          confirmExit: () => {
            throw Error("interrupted before placement update");
          },
        }),
      });
      return run;
    },
  });
  try {
    expect(run).toBeDefined();
    const result = await run;
    expect(kill).not.toHaveBeenCalled();
    return result;
  } finally {
    if (existsSync(f.placement)) {
      await expect(device.dispose()).rejects.toThrow(/Host (exit unverified|tree cleanup pending)/);
    } else await device.dispose();
    expect(kill).not.toHaveBeenCalled();
  }
}

function expectFenced(f: ReturnType<typeof fixture>) {
  const placements = new Placements(f.prep.cred.dir);
  const { service, treeIds, digest, entry, placementId } = f.prep.expected;
  expect(placements.read(service)).toMatchObject({
    launch: "exited",
    pending: treeIds,
    stopping: treeIds,
    stopped: [],
  });
  expect(() => placements.retire(service, placementId)).toThrow(/pending/);
  expect(() =>
    placements.install(service, { placementId: "next", generation: 5 }, digest, entry),
  ).toThrow(/unsettled/);
  expect(existsSync(f.host)).toBe(false);
}

it.each([false, true])(
  "captures before exit without settling trees (interrupted %s)",
  async (interrupt) => {
    const f = fixture();
    expect(prepareRestartEvidence(f.prep)).toBe(true);
    if (interrupt) {
      expect(await startup(f, nextBoot, "interrupt")).toBeNull();
      expect(existsSync(f.host)).toBe(true);
      expect(f.read().row.phase).toBe("captured");
    }
    expect(await startup(f, nextBoot)).toEqual([]);
    expect(f.read().row).toMatchObject({
      phase: "captured",
      observedBootId: nextBoot,
      candidate: f.prep.expected,
    });
    expectFenced(f);
    const saved = f.text();
    expect(await startup(f, nextBoot)).toEqual([]);
    expect(f.text()).toBe(saved);
    expectFenced(f);
  },
);

it.each([oldBoot, undefined, "invalid"])("refuses to infer restart from boot %s", async (boot) => {
  const f = fixture();
  expect(prepareRestartEvidence(f.prep)).toBe(true);
  expect(await startup(f, boot)).toBeNull();
  expect(existsSync(f.host)).toBe(true);
  expect(f.read().row.phase).toBe("prepared");
});

it.each(["token", "journal", "credential", "cancelled", "absent", "launcher", "placement"])(
  "preserves ordinary sweep after loss of %s evidence",
  async (loss) => {
    const f = fixture();
    if (loss !== "absent") expect(prepareRestartEvidence(f.prep)).toBe(true);
    if (loss === "token") f.launch("de".repeat(16));
    if (loss === "journal") rmSync(f.path);
    if (loss === "credential")
      writeCredential(f.prep.stateDir, { ...f.prep.cred, credential: "different" });
    if (loss === "cancelled") expect(cancelRestartEvidence(f.prep)).toBe(true);
    if (loss === "launcher") rmSync(f.host);
    if (loss === "placement") rmSync(f.placement);
    const before = existsSync(f.path) ? f.text() : undefined;
    expect(await startup(f, nextBoot)).toEqual([]);
    expect(existsSync(f.path) ? f.text() : undefined).toBe(before);
    if (loss === "launcher") {
      expect(() => new Placements(f.prep.cred.dir).requireExit(f.prep.expected.service)).toThrow(
        /unverified/,
      );
    } else if (loss === "placement") {
      expect(existsSync(f.host)).toBe(false);
      expect(existsSync(f.placement)).toBe(false);
    } else expectFenced(f);
  },
);

it.each(["occupant", "observer"] as const)("keeps trees fenced on %s conflict", async (fault) => {
  const f = fixture();
  expect(prepareRestartEvidence(f.prep)).toBe(true);
  expect(await startup(f, nextBoot, fault)).toEqual([]);
  expect(f.read().row.phase).toBe("prepared");
  expectFenced(f);
});

function exitedFixture() {
  const f = fixture();
  const { prep, capture } = f;
  expect(prepareRestartEvidence(prep)).toBe(true);
  expect(captureRestartEvidence(capture)).toBe(true);
  new Placements(prep.cred.dir).confirmExit(capture.service, token, (st) =>
    stageRestartExit(capture, st),
  );
  const verify = { ...capture, scope: prep.scope, expected: prep.expected, unoccupied: true };
  return { ...f, verify };
}

it("requires the checkpoint while the original launcher still exists and pins the exited inode", () => {
  const { capture, verify, host, placement, text, read, prep } = exitedFixture();
  expect(verifyRestartExit(verify)).toBe(false);
  expect(checkpointRestartExit(capture)).toBe(true);
  const saved = text();
  expect(saved).not.toContain(token);
  expect(read().row.exitIdentity).toMatch(/^[a-f0-9]{64}$/);
  expect(checkpointRestartExit(capture)).toBe(true);
  expect(text()).toBe(saved);
  expect(verifyRestartExit(verify)).toBe(false);
  rmSync(host);
  expect(verifyRestartExit(verify)).toBe(true);
  for (const change of [
    { unoccupied: false },
    { currentBootId: oldBoot },
    { currentBootId: "28540ab2-3a16-436a-9d81-9d948df91748" },
    { now: () => 2000 },
    { now: () => 999 },
    { scope: { ...prep.scope, ownerId: "other" } },
    { expected: { ...prep.expected, treeIds: ["first"] } },
    { cred: { ...prep.cred, credential: "changed" } },
  ]) {
    expect(verifyRestartExit({ ...verify, ...change })).toBe(false);
  }
  expect(text()).toBe(saved);
  writePrivate(placement, readFileSync(placement, "utf8"));
  expect(verifyRestartExit(verify)).toBe(false);
  expect(text()).toBe(saved);
});

it.each(["removed launcher", "replaced launcher", "replaced exit", "expired", "cancelled"])(
  "rejects incomplete exit capture with %s",
  (fault) => {
    const { capture, verify, host, placement, prep } = exitedFixture();
    if (fault === "removed launcher") rmSync(host);
    if (fault === "replaced launcher") writePrivate(host, readFileSync(host, "utf8"));
    if (fault === "replaced exit") {
      expect(checkpointRestartExit(capture)).toBe(true);
      writePrivate(placement, readFileSync(placement, "utf8"));
    }
    if (fault === "cancelled") expect(cancelRestartEvidence(prep)).toBe(true);
    expect(
      checkpointRestartExit(fault === "expired" ? { ...capture, now: () => 2000 } : capture),
    ).toBe(false);
    rmSync(host, { force: true });
    expect(verifyRestartExit(verify)).toBe(false);
  },
);

it("rechecks an uncertain checkpoint without reconstructing an absent capture", () => {
  const { capture, verify, host, read } = exitedFixture();
  setFsForTest({
    fsyncSync(fd) {
      if (read().row.exitIdentity) throw Error("interrupted after rename");
      fsyncSync(fd);
    },
  });
  expect(checkpointRestartExit(capture)).toBe(false);
  setFsForTest(undefined);
  expect(read().row.exitIdentity).toBeDefined();
  expect(checkpointRestartExit(capture)).toBe(true);
  rmSync(host);
  expect(verifyRestartExit(verify)).toBe(true);
});

it("rejects an identical replacement before the first exit checkpoint", () => {
  const { capture, placement } = exitedFixture();
  writePrivate(placement, readFileSync(placement, "utf8"));
  expect(checkpointRestartExit(capture)).toBe(false);
});

it.each(["before exit", "after exit", "after checkpoint", "after removal"])(
  "rechecks the ordinary cleanup cut %s without settling any tree",
  async (cut) => {
    const f = fixture();
    const { prep, capture } = f;
    const verify = {
      ...capture,
      scope: prep.scope,
      expected: prep.expected,
      unoccupied: true,
      now: () => 1200,
    };
    expect(prepareRestartEvidence(prep)).toBe(true);
    if (cut === "before exit") expect(await startup(f, nextBoot, "interrupt")).toBeNull();
    if (cut === "after exit" || cut === "after checkpoint") {
      expect(captureRestartEvidence(capture)).toBe(true);
      new Placements(prep.cred.dir).confirmExit(capture.service, token, (st) =>
        stageRestartExit(capture, st),
      );
      if (cut === "after checkpoint") expect(checkpointRestartExit(capture)).toBe(true);
    }
    if (cut === "after removal") expect(await startup(f, nextBoot)).toEqual([]);
    else expect(verifyRestartExit(verify)).toBe(false);
    expect(await startup(f, nextBoot)).toEqual([]);
    expectFenced(f);
    expect(verifyRestartExit(verify)).toBe(true);
    expectFenced(f);
  },
);

it.each(["occupant", "launcher", "observer"] as const)(
  "cannot reuse an exit checkpoint after retry with conflicting %s",
  async (fault) => {
    const f = exitedFixture();
    expect(checkpointRestartExit(f.capture)).toBe(true);
    if (fault === "launcher") writePrivate(f.host, readFileSync(f.host, "utf8"));
    expect(await startup(f, nextBoot, fault === "launcher" ? undefined : fault)).toEqual([]);
    expectFenced(f);
    expect(verifyRestartExit({ ...f.verify, now: () => 1200 })).toBe(false);
  },
);

it("retains the replaced launcher until invalidation is durable", async () => {
  const f = exitedFixture();
  expect(checkpointRestartExit(f.capture)).toBe(true);
  writePrivate(f.host, readFileSync(f.host, "utf8"));
  setFsForTest({
    renameSync(from, to) {
      if (to === f.placement) throw Error("interrupted invalidation");
      renameSync(from, to);
    },
  });
  expect(await startup(f, nextBoot)).toBeNull();
  expect(existsSync(f.host)).toBe(true);
  setFsForTest(undefined);
  expect(await startup(f, nextBoot)).toEqual([]);
  expectFenced(f);
  expect(verifyRestartExit({ ...f.verify, now: () => 1200 })).toBe(false);
});

function probeFixture() {
  const f = fixture();
  const { machineId, bootId, ...work } = f.prep.expected;
  const scope = {
    ...f.prep.scope,
    snapshotId: "11111111-1111-4444-8888-111111111111",
    expiresAt: 7200000,
  };
  const base = {
    type: "restart.challenge",
    machineId,
    bootId,
    scope,
    connectionId: "22222222-2222-4444-8888-222222222222",
    attempt: "33333333-3333-4444-8888-333333333333",
    nonce: "44444444-4444-4444-8888-444444444444",
    issuedAt: 900,
    deadline: 1500,
  } as const;
  const prepare = {
    ...base,
    phase: "prepare",
    work: { ...work, service: "local-agents.agents" },
  } as const;
  const observe = { ...base, phase: "observe", observedBootId: nextBoot } as const;
  const source = {
    stateDir: f.prep.stateDir,
    cred: f.prep.cred,
    platform: f.prep.platform,
    currentBootId: oldBoot,
    now: () => 1000,
    current: () => true,
    idle: () => true,
  };
  return { ...f, source, prepare, observe };
}

it("checks a durable probe against the private captured work without accepting caller-supplied replacements", () => {
  const { source, prepare, observe, capture, host, path, text } = probeFixture();
  const next = { ...source, currentBootId: nextBoot };
  expect(recordRestartProbe(next, observe)).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(recordRestartProbe(source, prepare)).toBe(true);
  expect(captureRestartEvidence(capture)).toBe(true);
  expect(recordRestartProbe(next, observe)).toBe(false);
  new Placements(source.cred.dir).confirmExit(capture.service, token, (st) =>
    stageRestartExit(capture, st),
  );
  expect(checkpointRestartExit(capture)).toBe(true);
  expect(recordRestartProbe(next, observe)).toBe(false);
  rmSync(host);
  const prior = text();
  expect(recordRestartProbe(next, observe)).toBe(true);
  expect(recordRestartProbe({ ...next, currentBootId: nextBoot.toUpperCase() }, observe)).toBe(
    true,
  );
  expect(recordRestartProbe({ ...next, current: () => false }, observe)).toBe(false);
  expect(recordRestartProbe({ ...next, idle: () => false }, observe)).toBe(false);
  expect(recordRestartProbe(source, observe)).toBe(false);
  expect(
    recordRestartProbe(next, { ...observe, scope: { ...observe.scope, ownerId: "another" } }),
  ).toBe(false);
  expect(recordRestartProbe(next, { ...observe, machineId: prepare.attempt })).toBe(false);
  expect(recordRestartProbe(next, { ...observe, bootId: prepare.attempt })).toBe(false);
  expect(recordRestartProbe(next, { ...observe, observedBootId: prepare.attempt })).toBe(false);
  expect(text()).toBe(prior);
});

it("requires a current challenge through the durable write and never extends the snapshot", () => {
  const { source, prepare, path, text } = probeFixture();
  expect(recordRestartProbe({ ...source, current: () => false }, prepare)).toBe(false);
  expect(recordRestartProbe({ ...source, idle: () => false }, prepare)).toBe(false);
  expect(recordRestartProbe({ ...source, now: () => prepare.deadline }, prepare)).toBe(false);
  expect(
    recordRestartProbe(source, { ...prepare, scope: { ...prepare.scope, expiresAt: 3600999 } }),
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

it.each(["deadline", "minimum lifetime"])(
  "samples the %s after the last occupancy check",
  (boundary) => {
    const { source, prepare, path } = probeFixture();
    let at = 1000;
    const probe =
      boundary === "deadline"
        ? prepare
        : {
            ...prepare,
            scope: { ...prepare.scope, expiresAt: at + 3600000 },
          };
    const idle = () => {
      if (existsSync(path)) at = boundary === "deadline" ? prepare.deadline : at + 1;
      return true;
    };
    expect(recordRestartProbe({ ...source, now: () => at, idle }, probe)).toBe(false);
    expect(existsSync(path)).toBe(true);
  },
);
