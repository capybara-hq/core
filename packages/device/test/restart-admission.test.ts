import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { currentBootId } from "../src/boot-id.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { HostConsent } from "../src/services/host-consent.js";
import { hostSessions, readProcesses } from "../src/services/host-launcher/process-scan.js";
import { sweepHostLeftovers } from "../src/services/host-launcher/sweep.js";
import { Placements } from "../src/services/placements.js";
import {
  captureRestartEvidence,
  checkpointRestartExit,
  stageRestartExit,
} from "../src/services/restart-journal.js";
import { inspectRestartOccupancy } from "../src/services/restart-occupancy.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";
import { writePrivate } from "../src/state.js";
import { nextBoot, oldBoot, probeFixture, token } from "./restart-fixture.js";

vi.mock("../src/boot-id.js", () => ({ currentBootId: vi.fn() }));
vi.mock("../src/services/host-launcher/process-scan.js", async (original) => ({
  ...(await original<typeof import("../src/services/host-launcher/process-scan.js")>()),
  readProcesses: vi.fn(),
  hostSessions: vi.fn(),
}));

function occupancyFixture() {
  const f = probeFixture();
  const input = { ...f.prep, deviceDir: f.prep.cred.dir, phase: "prepare" as const };
  const signal = new AbortController();
  const rows = [{ pid: 42, ppid: 1, pgid: 42, sid: 42 }];
  const processes = [{ pid: 42, text: "fixture" }];
  const scan = {
    processes: vi.fn(async () => processes),
    sessions: vi.fn(async () => rows),
  };
  const check = () => inspectRestartOccupancy(input, signal.signal, scan);
  return { ...f, signal, rows, processes, scan, check };
}

it("pins the exact placement and launcher over read-only occupancy checks", async () => {
  const { check, host, placement, path, launch } = occupancyFixture();
  const original = [host, placement].map((file) => statSync(file).ino);
  const current = await check();
  expect(current?.()).toBe(true);
  expect([host, placement].map((file) => statSync(file).ino)).toEqual(original);
  expect(existsSync(path)).toBe(false);
  launch(token);
  expect(current?.()).toBe(false);
});

it.each(["pid", "ppid", "pgid", "sid"] as const)("rejects an occupied %s", async (key) => {
  const { check, rows } = occupancyFixture();
  rows.push({ pid: 501, ppid: 1, pgid: 501, sid: 501, [key]: 402 });
  expect(await check()).toBeUndefined();
});

it("rejects launch tokens, tracked occupants and incomplete or failed scans", async () => {
  const { check, processes, host, scan } = occupancyFixture();
  processes.push({ pid: 90, text: token });
  expect(await check()).toBeUndefined();
  processes.pop();
  processes[0] = { pid: 501, text: "unrelated" };
  writePrivate(
    host,
    JSON.stringify({
      ...JSON.parse(readFileSync(host, "utf8")),
      tracked: [42],
      starts: { 42: "500" },
    }),
  );
  expect(await check()).toBeUndefined();
  const other = occupancyFixture();
  other.scan.sessions.mockRejectedValueOnce(Error("unavailable"));
  expect(await other.check()).toBeUndefined();
  other.scan.sessions.mockResolvedValueOnce([]);
  expect(await other.check()).toBeUndefined();
  other.scan.processes.mockResolvedValueOnce([]);
  expect(await other.check()).toBeUndefined();
  expect(scan.sessions).toHaveBeenCalled();
});

it("refuses a same-content replacement or cancellation during the scan", async () => {
  const { check, scan, launch, rows, signal } = occupancyFixture();
  scan.sessions.mockImplementationOnce(async () => {
    launch(token);
    return rows;
  });
  expect(await check()).toBeUndefined();
  scan.sessions.mockImplementationOnce(async () => {
    signal.abort();
    return rows;
  });
  expect(await check()).toBeUndefined();
});

it("requires a coherent launch before scanning and rechecks it after the scan", async () => {
  const { check, scan, host, placement } = occupancyFixture();
  const launch = readFileSync(host, "utf8");
  writePrivate(host, launch.replace(token, "cd".repeat(16)));
  expect(await check()).toBeUndefined();
  expect(scan.processes).not.toHaveBeenCalled();
  writePrivate(host, launch);
  const pin = await check();
  expect(pin?.()).toBe(true);
  writePrivate(placement, readFileSync(placement, "utf8"));
  expect(pin?.()).toBe(false);
});

it("refuses incomplete process identities, including a launch leader lost between scans", async () => {
  const { check, scan } = occupancyFixture();
  scan.processes.mockResolvedValueOnce([{ pid: 402, text: "ambiguous" }]);
  expect(await check()).toBeUndefined();
  scan.sessions.mockResolvedValueOnce([{ pid: 60, ppid: 1, pgid: 60, sid: 0 }]);
  expect(await check()).toBeUndefined();
  scan.processes.mockRejectedValueOnce(Error("failed"));
  expect(await check()).toBeUndefined();
});

it.each(["pgid", "sid"] as const)(
  "refuses a surviving %s of a departed tracked leader",
  async (key) => {
    const { host, check, rows } = occupancyFixture();
    writePrivate(
      host,
      JSON.stringify({
        ...JSON.parse(readFileSync(host, "utf8")),
        tracked: [450],
        starts: { 450: "500" },
      }),
    );
    rows.push({ pid: 501, ppid: 1, pgid: 501, sid: 501, [key]: 450 });
    expect(await check()).toBeUndefined();
  },
);

function admissionFixture() {
  const f = occupancyFixture();
  const { source, prepare, observe, scan, signal } = f;
  const { stateDir, cred } = source;
  const consent = new ConsentStore(stateDir, cred.credential);
  consent.initialize(false, true, cred.credential);
  const { epoch, revision } = consent.readFile();
  const scope = { ...prepare.scope, epoch };
  const state = { initialized: true, machineId: prepare.machineId, boot: oldBoot };
  vi.mocked(readProcesses).mockImplementation(scan.processes);
  vi.mocked(hostSessions).mockImplementation(scan.sessions);
  vi.mocked(currentBootId).mockImplementation(() => state.boot);
  const supervisor = new ServiceSupervisor({
    deviceDir: cred.dir,
    workspace: join(cred.dir, "workspace"),
    launcher: () => undefined,
    machineId: () => state.machineId,
    enrollment: { orgId: cred.orgId, deviceId: cred.deviceId },
    hostConsent: new HostConsent(consent),
    restartInitialized: () => state.initialized,
  });
  const input = {
    stateDir,
    cred,
    platform: source.platform,
    current: () => true,
    revision,
    now: source.now,
    signal: signal.signal,
  };
  const probe = (phase: "prepare" | "observe" = "prepare") =>
    supervisor.recordRestart(
      { ...input, currentBootId: state.boot },
      phase === "prepare" ? { ...prepare, scope } : { ...observe, scope },
    );
  return { ...f, consent, state, supervisor, probe };
}

it("prepares and observes across a simulated boot only after ordinary exit capture", async () => {
  const { probe, host, capture, state, scan } = admissionFixture();
  expect(await probe()).toBe(true);
  state.boot = nextBoot;
  expect(await probe("observe")).toBe(false);
  expect(captureRestartEvidence(capture)).toBe(true);
  new Placements(capture.cred.dir).confirmExit(capture.service, token, (st) =>
    stageRestartExit(capture, st),
  );
  expect(checkpointRestartExit(capture)).toBe(true);
  rmSync(host);
  expect(await probe("observe")).toBe(true);
  expect(scan.sessions).toHaveBeenCalledOnce();
});

it("checks initialization, enrollment and service activity before inspecting a launch", async () => {
  const { probe, supervisor, state, prepare, scan, path } = admissionFixture();
  const service = prepare.work.service;
  state.initialized = false;
  expect(await probe()).toBe(false);
  state.initialized = true;
  state.machineId = prepare.attempt;
  expect(await probe()).toBe(false);
  state.machineId = prepare.machineId;
  supervisor["starting"].set(service, Promise.resolve());
  expect(await probe()).toBe(false);
  supervisor["starting"].clear();
  supervisor["startCtl"].set(service, { ctl: new AbortController(), host: true });
  expect(await probe()).toBe(false);
  supervisor["startCtl"].clear();
  supervisor["recoveringLaunches"].add(token);
  expect(await probe()).toBe(false);
  supervisor["recoveringLaunches"].clear();
  supervisor["running"].set(service, {} as never);
  expect(await probe()).toBe(false);
  expect(scan.sessions).not.toHaveBeenCalled();
  expect(existsSync(path)).toBe(false);
});

it.each(["consent", "serialized", "sweep", "parallel"] as const)(
  "refuses overlapping %s changes even after they finish",
  async (change) => {
    const { probe, supervisor, prepare, scan, path, consent, rows, host } = admissionFixture();
    const name = prepare.work.service;
    scan.sessions.mockImplementationOnce(async () => {
      if (change === "consent") {
        consent.set("hostServices", false);
        consent.set("hostServices", true);
      }
      if (change === "serialized") await supervisor["serialize"](name, async () => {});
      if (change === "sweep") await sweepHostLeftovers(dirname(host), { service: "other" });
      if (change === "parallel") expect(await probe()).toBe(false);
      return rows;
    });
    expect(await probe()).toBe(change === "parallel");
    expect(existsSync(path)).toBe(change === "parallel");
  },
);

it("rejects a changed boot observation while checking occupancy", async () => {
  const { probe, state, scan, rows, path } = admissionFixture();
  scan.sessions.mockImplementationOnce(async () => {
    state.boot = nextBoot;
    return rows;
  });
  expect(await probe()).toBe(false);
  expect(existsSync(path)).toBe(false);
});

it("leaves an in-flight host sweep alone and never starts a scan beside it", async () => {
  const { probe, host, scan } = admissionFixture();
  const sweep = sweepHostLeftovers(dirname(host), { service: "other" });
  expect(await probe()).toBe(false);
  expect(await sweep).toEqual([]);
  expect(scan.sessions).not.toHaveBeenCalled();
});

it("does not block cleanup if the state lock is acquired during the scan", async () => {
  const { probe, source, scan, rows, path } = admissionFixture();
  const lock = join(source.stateDir, "state.lock");
  scan.sessions.mockImplementationOnce(async () => {
    writePrivate(lock, String(process.pid));
    return rows;
  });
  const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
    throw Error("blocked");
  });
  try {
    expect(await probe()).toBe(false);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(existsSync(path)).toBe(false);
    expect(wait).not.toHaveBeenCalled();
  } finally {
    wait.mockRestore();
  }
});
