import { existsSync, readFileSync, statSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { inspectRestartOccupancy } from "../src/services/restart-occupancy.js";
import { writePrivate } from "../src/state.js";
import { probeFixture, token } from "./restart-fixture.js";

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
