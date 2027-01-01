import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { DEVICE_SERVICE_SOCKET_ENV } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { currentBootId } from "../src/boot-id.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { macOrphanProcesses, type ProcessRow } from "../src/exec/mac-orphans.js";
import { HostConsent } from "../src/services/host-consent.js";
import {
  type GroupDriver,
  HostContainment,
  ScopeKeepers,
} from "../src/services/host-containment.js";
import {
  guardFrozenLeader,
  type HostScanOptions,
  hostServiceLauncher,
  hostSessions,
  parseLinuxHostRow,
  readProcessTable,
  readSweepProcesses,
  recordHostProcess,
  sweepHostLeftovers,
} from "../src/services/host-launcher.js";
import { serveServiceOp } from "../src/services/ops.js";
import { Placements } from "../src/services/placements.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";
import { macFixtureProcesses } from "./helpers/mac-fixture-processes.js";
import { scopedSweepHostLeftovers } from "./helpers/scoped-sweep.js";

const freeze = vi.hoisted(() => ({ path: "", fault: "", reads: 0 }));
const lateHelper = vi.hoisted(() => ({ marker: "" }));
const visiblePids = vi.hoisted(() => new Set<string>());
// Simulate procfs denying one file even on runners with permission to read it.
const denied = vi.hoisted(() => ({ path: "", code: "EACCES", vanished: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
      let entries = fs.readdirSync(...args);
      if (args[0] === "/proc" && visiblePids.size) {
        // The shutdown helper reports its PID before the leader exits.
        if (lateHelper.marker && fs.existsSync(lateHelper.marker))
          visiblePids.add(fs.readFileSync(lateHelper.marker, "utf8").trim());
        entries = entries.filter((entry) => visiblePids.has(String(entry)));
      }
      if (args[0] === "/proc" && denied.vanished > 0) {
        denied.vanished--;
        return [...entries, "99999999"];
      }
      return entries;
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === denied.path) throw Object.assign(Error("denied"), { code: denied.code });
      if (args[0] === freeze.path) {
        freeze.reads++;
        const stat = fs.readFileSync(freeze.path, "utf8");
        const end = stat.lastIndexOf(") ") + 2;
        if (freeze.reads === 1 || freeze.fault === "busy")
          return `${stat.slice(0, end)}S${stat.slice(end + 1)}`;
        if (freeze.fault === "drift") {
          const fields = stat.slice(end).split(" ");
          fields[19] = String(Number(fields[19]) + 1);
          return stat.slice(0, end) + fields.join(" ");
        }
        if (freeze.fault === "late" && freeze.reads === 3) throw Error("Lost final stop check");
        if (freeze.fault === "unreadable") throw Object.assign(Error("stat"), { code: "ESRCH" });
      }
      return fs.readFileSync(...args);
    },
  };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  Object.assign(freeze, { path: "", fault: "", reads: 0 });
  lateHelper.marker = "";
  visiblePids.clear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const KEY = "ext.agents";
const signal = () => new AbortController().signal;
const hostStop = {
  service: KEY,
  placementId: "p",
  machineId: "01234567-89ab-4abc-8123-456789abcdef",
};
const stopHost = { op: "service.stopHost", ...hostStop };
function hostEnsure(source: string, placement = { generation: 1, placementId: "p" }) {
  return {
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    host: true,
    placement,
    spec: {
      name: KEY,
      entry: "main.cjs",
      args: [],
      files: { "main.cjs": Buffer.from(source).toString("base64") },
    },
  };
}

// A withdrawn entry never passes the gate and cannot fork. Keep all live rows and
// any exit linked to the child, but don't let unrelated Z/E rows adopted by launchd
// veto this fixture's receipt during either the initial check or the restart sweep.
function withdrawnSessions(pid: number) {
  const visible = (row: Pick<ProcessRow, "pid" | "ppid" | "pgid" | "sid" | "exiting">) =>
    !row.exiting || row.pid === pid || row.ppid === pid || row.pgid === pid || row.sid === pid;
  const list = macOrphanProcesses.list;
  const scoped = vi
    .spyOn(macOrphanProcesses, "list")
    .mockImplementation(async (roots) => (await list(roots)).filter(visible));
  onTestFinished(() => {
    scoped.mockRestore();
  });
  return async (scan?: HostScanOptions) => (await hostSessions(scan)).filter(visible);
}

async function fixture(
  onSpawn?: (c: ChildProcess) => void,
  failure?: string,
  containment = new HostContainment(),
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cap-exit-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const records = join(root, "records"),
    deviceDir = join(root, "d"),
    workspace = join(deviceDir, "workspace");
  await mkdir(workspace, { recursive: true });
  const consent = new ConsentStore(root);
  consent.set("hostServices", true);
  const ledger = new Placements(deviceDir);
  const lostObservation = vi.fn();
  const leaders = new Set<number>();
  let sessions: ReturnType<typeof withdrawnSessions> | undefined;
  const open = () => {
    const supervisor = new ServiceSupervisor({
      deviceDir,
      workspace,
      launcher: () => undefined,
      hostConsent: new HostConsent(consent),
      hostConsentWatch: false,
      socketAliasRoot: join(root, "a"),
      hostLauncher: () =>
        hostServiceLauncher({
          recordDir: records,
          ...(failure === "reparent" && {
            observeSessions: () => {
              const [parent, helper] = JSON.parse(readFileSync(join(root, "family"), "utf8")) as [
                number,
                number,
              ];
              process.kill(parent, "SIGKILL");
              for (let i = 0; i < 32; i++) {
                const row = readProcessTable(helper)[0];
                if (row && row.ppid !== parent) {
                  lostObservation(row.pid);
                  // Another process can exit after /proc is listed, before its stat is read.
                  if (process.platform === "linux") denied.vanished = 1;
                  return hostSessions();
                }
              }
              throw Error("Intermediate did not exit");
            },
          }),
          containment,
          ...(failure === "churn" && {
            // Every snapshot holds a fresh, unrelated Z row that launchd adopted after the launch.
            observeSessions: async (scan?: HostScanOptions) => {
              lostObservation();
              const startMs = Math.floor(Date.now() / 1000) * 1000;
              const pid = 4_000_000 + lostObservation.mock.calls.length;
              return [
                ...(await hostSessions(scan)),
                { pid, ppid: 1, pgid: pid, startMs, exiting: true as const },
              ];
            },
          }),
          ...(failure === "scan" && {
            observeSessions: () => {
              lostObservation();
              throw Error("lost process table");
            },
          }),
          ...(failure === "write" && {
            // Exercise the write failure after a real observation of the detached helper.
            ...(process.platform === "darwin" && {
              observeSessions: () =>
                macFixtureProcesses(
                  JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8")).pid,
                  Number(readFileSync(join(root, "helper"), "utf8")),
                ),
            }),
            saveObservation: (_dir, _name, rec) => {
              lostObservation(rec.tracked);
              throw Error("disk full");
            },
          }),
          loginEnv: async () => ({}),
          onSpawn: (child) => {
            if (child.pid) leaders.add(child.pid);
            onSpawn?.(child);
          },
          ...(failure === "withdraw" && {
            onSpawn: (child: ChildProcess) => {
              if (child.pid) leaders.add(child.pid);
              // The gate never releases this entry, so it cannot spawn descendants.
              // Keep both real PIDs visible through restart without unrelated /proc churn.
              if (process.platform === "linux") {
                visiblePids.add(String(process.pid));
                visiblePids.add(String(child.pid));
              }
              if (process.platform === "darwin" && child.pid)
                sessions = withdrawnSessions(child.pid);
              consent.set("hostServices", false);
            },
          }),
          ...(failure === "ambiguous" && {
            onSpawn: (c: ChildProcess) => {
              if (c.pid) leaders.add(c.pid);
              onSpawn?.(c);
              const pipe = c.stdio[3] as Writable;
              const write = pipe.write.bind(pipe);
              pipe.write = () => {
                write("G");
                throw Error("release uncertain");
              };
            },
          }),
        }),
      verifyHostExit: async (service) =>
        (
          await sweepHostLeftovers(records, {
            containment,
            kill(pid, signal) {
              if (!leaders.has(pid)) throw Error("Unexpected pid outside the fixture");
              return process.kill(pid, signal);
            },
            ...(service && { service }),
            ...(sessions && { sessions }),
            confirmExit: (name, token) => ledger.confirmExit(name, token),
          })
        )?.length === 0,
    });
    cleanups.push(async () => {
      const stop = supervisor.stopAll({ includeHost: true, signal: signal() });
      if (typeof ledger.read(KEY)?.launch === "object")
        await expect(stop).rejects.toThrow(/unverified/);
      else await stop;
    });
    return supervisor;
  };
  return { root, ledger, records, open, supervisor: open(), lostObservation };
}

it("gates entry across a crash before registration and keeps missing evidence owed", async () => {
  let child: ChildProcess | undefined;
  const { root, ledger, open, supervisor } = await fixture((c) => {
    child = c;
    throw Error("crash before registration");
  });
  const marker = join(root, "released");
  try {
    const response = await serveServiceOp(
      supervisor,
      hostEnsure(`require("node:fs").writeFileSync(${JSON.stringify(marker)},"ran")`),
      signal(),
    );
    expect(response).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("crash before registration") },
    });
    expect(child?.pid).toBeDefined();
    expect(ledger.read(KEY)?.launch).toMatchObject({
      token: expect.any(String),
    });
    const restart = open();
    for (const body of [
      stopHost,
      hostEnsure("// replacement", { generation: 2, placementId: "next" }),
    ])
      expect(await serveServiceOp(restart, body, signal())).toMatchObject({ ok: false });
    expect(ledger.read(KEY)?.placementId).toBe("p");
    await expect(restart.stopHosts(signal())).rejects.toThrow(/unverified/);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const ended = new Promise((resolve) => child?.once("exit", resolve));
      (child.stdio[3] as Writable).destroy();
      await ended;
    }
  }
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});
it.each(["group", "session", "scan", "write", "shutdown"])(
  "keeps a tokenless helper owed across leader exit, restart and retry (%s)",
  async (mode) => {
    const failed = mode === "scan" || mode === "write" || mode === "shutdown";
    const { root, records, ledger, open, supervisor, lostObservation } = await fixture(
      undefined,
      failed ? mode : undefined,
      // This test needs a helper outside the leader's group to survive group cleanup.
      // A real cgroup would also stop that helper. Exercise that mode separately.
      new HostContainment("darwin"),
    );
    const marker = join(root, "helper");
    const sleeper = join(root, "sleeper");
    const shutdown = `const sleeper = require("node:child_process").spawn("/bin/sleep",["120"]);
require("node:fs").writeFileSync(${JSON.stringify(sleeper)}, String(sleeper.pid));
process.on("SIGTERM",()=>{`;
    const helper = `import os,signal; os.${mode === "group" || mode === "shutdown" ? "setpgrp" : "setsid"}(); signal.alarm(120); print(os.getpid(),flush=True); signal.pause()`;
    // The supervisor observes socket readiness. Publish it after the helper
    // has its own group, except when SIGTERM itself must create the helper.
    const listen = `require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});`;
    const source = `
${mode === "shutdown" ? shutdown : ""}
const child = require("node:child_process").spawn("/usr/bin/python3",["-I","-S","-c",${JSON.stringify(helper)}],{env:{},stdio:["ignore","pipe","ignore"]});
child.stdout.once("data",pid=>{
  require("node:fs").writeFileSync(${JSON.stringify(marker)},pid);
  ${mode === "shutdown" ? "process.exit(0)" : listen}
});
${mode === "shutdown" ? "});" : ""}
${mode === "shutdown" ? listen : ""}`;
    let pid: number | undefined;
    try {
      const launched = await serveServiceOp(supervisor, hostEnsure(source), signal());
      if (!launched.ok) throw Error(launched.error.message);
      const file = join(records, `${KEY}.json`);
      const leader = JSON.parse(readFileSync(file, "utf8"));
      expect(leader.containment).toBe("process-group");
      if (mode !== "shutdown") expect(Number(readFileSync(marker, "utf8"))).toBeGreaterThan(1);
      if (process.platform === "linux") {
        // Only enumerate this fixture's real processes through restart and retry.
        // An unrelated exit can invalidate the sole pre-stop observation permanently.
        visiblePids.add(String(process.pid));
        visiblePids.add(String(leader.pid));
        if (mode === "shutdown") {
          visiblePids.add(readFileSync(sleeper, "utf8").trim());
          lateHelper.marker = marker;
        } else visiblePids.add(readFileSync(marker, "utf8").trim());
      }
      expect(await serveServiceOp(supervisor, stopHost, signal())).toMatchObject({ ok: false });
      pid = Number(readFileSync(marker, "utf8"));
      expect(readProcessTable(pid)[0]?.pgid).toBe(pid);
      expect(ledger.read(KEY)?.launch).toMatchObject({ token: expect.any(String) });
      const record = JSON.parse(readFileSync(file, "utf8"));
      if (failed) {
        if (mode === "shutdown") {
          expect(lostObservation).not.toHaveBeenCalled();
          expect(record.tracked.length).toBeGreaterThan(0);
          if (process.platform === "linux") {
            expect(record.tracked).toContain(Number(readFileSync(sleeper, "utf8")));
            expect(record.tracked).toContain(pid);
            expect(record.starts[pid]).toBeTruthy();
          }
        } else expect(lostObservation).toHaveBeenCalledOnce();
        if (mode === "write")
          expect(lostObservation).toHaveBeenCalledWith(expect.arrayContaining([pid]));
        expect(record.observation).toBe(mode === "shutdown" ? "session" : "pending");
        if (mode === "scan") expect(record.tracked ?? []).not.toContain(pid);
        expect(readProcessTable(pid)[0]?.ppid).not.toBe(record.pid);
        await expect(supervisor.stopAll({ includeHost: true })).rejects.toThrow(/unverified/);
      } else expect(record.tracked).toContain(pid);
      const restart = open();
      expect(await serveServiceOp(restart, stopHost, signal())).toMatchObject({
        ok: false,
      });
      expect(readProcessTable(pid)[0]?.pgid).toBe(pid);
      if (failed) {
        expect(
          await serveServiceOp(
            restart,
            hostEnsure("// replacement", { generation: 2, placementId: "next" }),
            signal(),
          ),
        ).toMatchObject({ ok: false });
        await expect(restart.stopAll({ includeHost: true })).rejects.toThrow(/unverified/);
      }
      process.kill(pid, "SIGKILL");
      await vi.waitFor(() => expect(() => process.kill(pid as number, 0)).toThrow());
      pid = undefined;
      if (mode === "group" || mode === "shutdown") {
        expect(record.observation).toBe("session");
        expect(record.starts[record.tracked[0]]).toBeTruthy();
        // Each attempt runs a real sweep (two process scans), which can take seconds under load.
        await vi.waitFor(
          async () => {
            expect(await serveServiceOp(restart, stopHost, signal())).toMatchObject({
              ok: true,
              result: hostStop,
            });
          },
          { timeout: 20_000, interval: 100 },
        );
        return;
      }
      expect(await serveServiceOp(restart, stopHost, signal())).toMatchObject({ ok: false });
      expect(JSON.parse(readFileSync(file, "utf8")).observation).toBe("pending");
      expect(ledger.read(KEY)).toMatchObject({ placementId: "p", launch: { token: record.token } });
    } finally {
      if (pid && pid > 1)
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
    }
  },
);

it.runIf(process.platform === "linux")(
  "filters only flagged kernel threads and retains live user helpers",
  () => {
    expect(parseLinuxHostRow(2, "2 (kthreadd) S 0 0 0 0 -1 2129920 0")).toBeUndefined();
    expect(parseLinuxHostRow(9, "9 (a ) name) S 1 9 9 0 -1 4194304 0")).toEqual({
      pid: 9,
      ppid: 1,
      pgid: 9,
      sid: 9,
    });
    const pid = process.pid;
    expect(parseLinuxHostRow(pid, readFileSync("/proc/self/stat", "utf8"))).toMatchObject({
      pid,
      ppid: process.ppid,
    });
    for (const stat of [
      "3 (user) S 1 0 0 0 -1 0",
      "3 (user) S 1 0 9 0 -1 0",
      "3 (user) S 1 9 9 0 -1",
      "3 (user) S 1 9 9 0 -1 -1",
    ])
      expect(() => parseLinuxHostRow(3, stat)).toThrow();
    // An entry the kernel is taking away counts as already gone, so a scan starts over.
    expect(() => parseLinuxHostRow(3, "3 (user) X 0 -1 -1 0 -1 4194304 0")).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    );
  },
);

it.runIf(process.platform === "linux")(
  "uses independent session evidence for a protected unrelated environment only",
  async () => {
    const { records } = await fixture();
    const rec = {
      pid: 9999999,
      pgid: 9999999,
      startMs: 1,
      entry: "main.cjs",
      token: "ab".repeat(16),
      observation: "quiesced" as const,
    };
    const confirmExit = vi.fn();
    const kill = vi.fn(() => true as const);
    const sweep = () => sweepHostLeftovers(records, { confirmExit, kill });
    try {
      // Unrelated processes that exit under the scan only make it start over.
      denied.vanished = 8;
      expect((await hostSessions()).some((row) => row.pid === process.pid)).toBe(true);
      expect(denied.vanished).toBe(0);
      // Without one complete pass there is no snapshot.
      denied.vanished = Number.POSITIVE_INFINITY;
      await expect(hostSessions()).rejects.toThrow("ENOENT");
      denied.vanished = 0;
      for (const code of ["EACCES", "EPERM"]) {
        denied.code = code;
        denied.path = `/proc/${process.pid}/environ`;
        recordHostProcess(records, KEY, rec);
        expect(() => readSweepProcesses()).toThrow();
        // An unrelated process may vanish during the session scan. Only a
        // complete scan can confirm that the protected process is unrelated.
        await vi.waitFor(async () => expect(await sweep()).toEqual([]), {
          timeout: 20_000,
          interval: 100,
        });
        expect(confirmExit).toHaveBeenCalledWith(KEY, rec.token);
        confirmExit.mockClear();

        recordHostProcess(records, KEY, { ...rec, tracked: [process.pid] });
        expect(await sweep()).toBeNull();
        recordHostProcess(records, KEY, rec);
        denied.path = `/proc/${process.pid}/cmdline`;
        expect(await sweep()).toBeNull();
        expect(confirmExit).not.toHaveBeenCalled();
        expect(kill).not.toHaveBeenCalled();
      }
    } finally {
      denied.path = "";
      denied.code = "EACCES";
    }
  },
);

it("keeps an inaccessible environment pending for every related identity", async () => {
  const { records } = await fixture();
  const rec = {
    pid: 500,
    pgid: 500,
    startMs: 1,
    entry: "main.cjs",
    token: "ab".repeat(16),
    observation: "quiesced" as const,
    tracked: [501],
  };
  recordHostProcess(records, KEY, rec);
  const row = { pid: 502, ppid: 1, pgid: 502, sid: 502, ticks: "100" };
  const deniedRow = { pid: 502, text: "other", environmentDenied: true as const };
  const kill = vi.fn(() => true as const);
  const confirmExit = vi.fn();
  const check = (rows: Awaited<ReturnType<typeof hostSessions>>, proc = deniedRow) =>
    sweepHostLeftovers(records, {
      sessions: () => rows,
      processes: () => [proc],
      kill,
      confirmExit,
    });
  expect(await check([])).toBeNull();
  for (const pid of [500, 501])
    expect(await check([{ ...row, pid }], { ...deniedRow, pid })).toBeNull();
  for (const identity of [{ pgid: 500 }, { sid: 500 }, { ppid: 500 }, { ppid: 501 }])
    expect(await check([{ ...row, ...identity }])).toBeNull();
  expect(await check([row], { ...deniedRow, text: rec.token })).toBeNull();
  expect(kill).not.toHaveBeenCalled();
  expect(confirmExit).not.toHaveBeenCalled();
  expect(await check([row])).toEqual([]);
  expect(confirmExit).toHaveBeenCalledWith(KEY, rec.token);
});

it("requires independent boot evidence for an unobserved exit", async () => {
  const { records } = await fixture();
  const boot = currentBootId();
  if (!boot) throw Error("Missing OS boot ID");
  const confirmExit = vi.fn();
  const sweep = () =>
    sweepHostLeftovers(records, { sessions: () => [], processes: () => [], confirmExit });
  const rec = { pid: 500, pgid: 500, entry: "main.cjs", startMs: 1, token: "a".repeat(32) };
  recordHostProcess(records, KEY, rec);
  expect(await sweep()).toEqual([]);
  for (const bootId of ["", "not-a-boot", boot.toUpperCase()]) {
    recordHostProcess(records, KEY, { ...rec, observation: "pending", bootId });
    expect(await sweep()).toBeNull();
  }
  expect(confirmExit).not.toHaveBeenCalled();
  recordHostProcess(records, KEY, {
    ...rec,
    observation: "pending",
    bootId: "01234567-89ab-4abc-8123-456789abcdef",
  });
  expect(await sweep()).toEqual([]);
  expect(confirmExit).toHaveBeenCalledWith(KEY, rec.token);
});

it("persists a never-released exit when consent changes at the final gate", async () => {
  // This receipt needs the process-group path. A cgroup can still be busy
  // after child exit and supply independent empty-tree evidence on restart.
  const { root, records, supervisor, ledger, open } = await fixture(
    undefined,
    "withdraw",
    new HostContainment("darwin"),
  );
  const marker = join(root, "executed");
  const confirm = vi.spyOn(Placements.prototype, "confirmExit").mockImplementationOnce(() => {
    throw Error("restart before confirmation");
  });
  try {
    const result = await serveServiceOp(
      supervisor,
      hostEnsure(`require("node:fs").writeFileSync(${JSON.stringify(marker)},"ran")`),
      signal(),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Host authority withdrawn") },
    });
    expect(confirm).toHaveBeenCalledOnce();
  } finally {
    confirm.mockRestore();
  }
  const rec = JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
  expect(rec.containment).toBe("process-group");
  expect(rec.observation).toBe("neverReleased");
  expect(ledger.read(KEY)?.launch).toEqual({ token: rec.token });
  expect(() => process.kill(rec.pid, 0)).toThrow();
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  const restart = open();
  await restart.stopAll({ includeHost: true });
  expect(await serveServiceOp(restart, stopHost, signal())).toEqual({ ok: true, result: hostStop });
});
it("confirms a withdrawn launch once when its initially busy cgroup empties on restart", async () => {
  const driver: GroupDriver = {
    attach: (kind, _pid, token) => ({
      kind,
      path: `/sys/fs/cgroup/capybara-${token}`,
      inode: "42",
      device: "1",
    }),
    empty: vi.fn(() => true).mockReturnValueOnce(false),
    release: vi.fn(),
  };
  const { root, records, supervisor, ledger, open } = await fixture(
    undefined,
    "withdraw",
    new HostContainment("linux", driver),
  );
  const marker = join(root, "executed");
  const file = join(records, `${KEY}.json`);
  const confirm = vi.spyOn(Placements.prototype, "confirmExit");
  try {
    const result = await serveServiceOp(
      supervisor,
      hostEnsure(`require("node:fs").writeFileSync(${JSON.stringify(marker)},"ran")`),
      signal(),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Host authority withdrawn") },
    });
    const rec = JSON.parse(readFileSync(file, "utf8"));
    expect(rec).toMatchObject({ containment: "cgroup", observation: "pending" });
    expect(driver.empty).toHaveBeenCalledExactlyOnceWith(rec.group, rec.token, true);
    expect(driver.release).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(ledger.read(KEY)?.launch).toEqual({ token: rec.token });
    expect(() => process.kill(rec.pid, 0)).toThrow();
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });

    const restart = open();
    await restart.stopAll({ includeHost: true });
    expect(driver.empty).toHaveBeenCalledTimes(2);
    expect(driver.empty).toHaveBeenLastCalledWith(rec.group, rec.token, true);
    expect(ledger.read(KEY)?.launch).toBe("exited");
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await serveServiceOp(restart, stopHost, signal())).toEqual({
      ok: true,
      result: hostStop,
    });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(KEY, rec.token);
    expect(driver.release).toHaveBeenCalledExactlyOnceWith(rec.group, rec.token);
  } finally {
    confirm.mockRestore();
  }
});
it("keeps an ambiguous release byte pending even after group exit", async () => {
  // Only process-group containment lacks an independent empty-tree proof after an ambiguous release.
  const { records, supervisor, open } = await fixture(
    undefined,
    "ambiguous",
    new HostContainment("darwin"),
  );
  expect(await serveServiceOp(supervisor, hostEnsure("// entry"), signal())).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("release uncertain") },
  });
  expect(JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"))).toMatchObject({
    containment: "process-group",
    observation: "pending",
  });
  await expect(open().stopAll({ includeHost: true })).rejects.toThrow(/unverified/);
});
it("settles an ambiguous cgroup release only once the cgroup is recursively empty", async () => {
  let isEmpty = false;
  const driver: GroupDriver = {
    attach: (kind, _pid, token) => ({
      kind,
      path: `/sys/fs/cgroup/capybara-${token}`,
      inode: "42",
      device: "1",
    }),
    empty: vi.fn(() => isEmpty),
    release: vi.fn(),
  };
  const { records, supervisor, open } = await fixture(
    visibleLeader,
    "ambiguous",
    new HostContainment("linux", driver),
  );
  expect(await serveServiceOp(supervisor, hostEnsure("// entry"), signal())).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("release uncertain") },
  });
  expect(JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"))).toMatchObject({
    containment: "cgroup",
    observation: "pending",
  });
  await expect(open().stopAll({ includeHost: true })).rejects.toThrow(/unverified/);
  expect(driver.release).not.toHaveBeenCalled();
  isEmpty = true;
  await open().stopAll({ includeHost: true });
  expect(driver.release).toHaveBeenCalledOnce();
  await expect(stat(join(records, `${KEY}.json`))).rejects.toMatchObject({ code: "ENOENT" });
});
it
  .runIf(process.platform === "linux")
  .each(["converges", "drift", "unreadable", "busy", "late", "expired"])(
  "requires a complete stopped Linux thread group before recording a host observation (%s)",
  async (fault) => {
    const { records, ledger, supervisor } = await fixture(
      (child) => {
        visiblePids.add(String(process.pid));
        visiblePids.add(String(child.pid));
        freeze.path = `/proc/${child.pid}/task/${child.pid}/stat`;
        freeze.fault = fault;
      },
      undefined,
      new HostContainment("darwin"),
    );
    const source = `require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});`;
    expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
      ok: true,
    });
    if (fault === "expired") {
      await expect(supervisor.stop(KEY, signal(), 0)).rejects.toThrow();
      expect(freeze.reads).toBe(0);
    } else {
      const stop = await serveServiceOp(supervisor, stopHost, signal());
      if (fault === "converges") {
        expect(stop).toEqual({ ok: true, result: hostStop });
        expect(freeze.reads).toBeGreaterThanOrEqual(3);
        return;
      }
      expect(stop.ok).toBe(false);
      expect(freeze.reads).toBe(fault === "busy" ? 4 : fault === "late" ? 3 : 2);
    }
    const record = JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
    expect(record.observation).toBe("pending");
    expect(ledger.read(KEY)).toMatchObject({ placementId: "p", launch: { token: record.token } });
  },
);

function visibleLeader(child: ChildProcess) {
  // These services have no descendants. Keep both real PIDs visible without letting
  // unrelated exits invalidate the Linux session scan during shutdown.
  if (process.platform === "linux") {
    visiblePids.add(String(process.pid));
    visiblePids.add(String(child.pid));
  }
}

it("terminates the sole stopped leader without a shutdown fork window", async () => {
  // Only process-group containment freezes the leader. A cgroup gets SIGTERM by design.
  const { root, records, supervisor, open } = await fixture(
    visibleLeader,
    undefined,
    new HostContainment("darwin"),
  );
  const marker = join(root, "shutdown");
  const source = `process.on("SIGTERM",()=>{require("node:fs").writeFileSync(${JSON.stringify(marker)},"ran");process.exit(0)});
require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});`;
  expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
    ok: true,
  });
  const record = JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
  expect(record.containment).toBe("process-group");
  expect(await serveServiceOp(supervisor, stopHost, signal())).toEqual({
    ok: true,
    result: hostStop,
  });
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await open().stopAll({ includeHost: true });
});

it.runIf(process.platform === "linux")(
  "lets a cgroup leader clean up on SIGTERM before confirming exit",
  async (context) => {
    let leader: ChildProcess | undefined;
    const { root, records, supervisor } = await fixture((child) => {
      leader = child;
      visibleLeader(child);
    });
    const marker = join(root, "running");
    const source = `const fs = require("node:fs"), marker = ${JSON.stringify(marker)};
fs.writeFileSync(marker, "running");
process.on("SIGTERM", () => { fs.unlinkSync(marker); process.exit(0); });
require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});`;
    expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
      ok: true,
    });
    const record = JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
    expect(readFileSync(marker, "utf8")).toBe("running");
    expect(await serveServiceOp(supervisor, stopHost, signal())).toEqual({
      ok: true,
      result: hostStop,
    });
    // The JSON reporter omits the skip message. Preserve the launch mode for the CI check.
    Object.assign(context.task.meta, { containment: record.containment });
    if (record.containment === "process-group") context.skip("Cgroup attachment unavailable");
    expect(record.containment).toBe("cgroup");
    expect(leader?.exitCode).toBe(0);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(process.platform === "darwin")(
  "unrelated Z/E churn in every snapshot never leaves the frozen-leader observation owed",
  async () => {
    const { supervisor, open, lostObservation } = await fixture(undefined, "churn");
    const source = `require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});`;
    expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
      ok: true,
    });
    expect(await serveServiceOp(supervisor, stopHost, signal())).toEqual({
      ok: true,
      result: hostStop,
    });
    expect(lostObservation.mock.calls.length).toBeGreaterThan(0);
    expect(lostObservation.mock.calls.length).toBeLessThanOrEqual(3);
    await open().stopAll({ includeHost: true });
  },
);

it("cleans up a frozen leader when the supervisor pipe closes without disarming", async () => {
  const token = "34".repeat(16);
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", token], {
    detached: true,
    stdio: "ignore",
  });
  const exit = new Promise((resolve) => child.once("exit", resolve));
  try {
    const row = child.pid && readProcessTable(child.pid)[0];
    if (!row) throw Error("Missing test leader");
    const guard = guardFrozenLeader({ ...row, entry: "test", token });
    const finished = new Promise((resolve) => guard.once("exit", resolve));
    child.kill("SIGSTOP");
    guard.stdin.destroy();
    await finished;
    await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"));
  } finally {
    if (!child.signalCode) child.kill("SIGKILL");
    await exit;
  }
});

it.runIf(process.platform === "linux").each(["scope", "subtree"] as const)(
  "requires the selected %s to be readable and recursively empty on restart",
  async (kind) => {
    let state = "busy";
    const attempts: string[] = [];
    const driver: GroupDriver = {
      attach(which, _pid, token) {
        attempts.push(which);
        if (which !== kind) throw Error("scope unavailable");
        return { kind, path: `/sys/fs/cgroup/capybara-${token}`, inode: "42", device: "1" };
      },
      empty: vi.fn(() => {
        if (state === "lost") throw Error("unreadable cgroup");
        return state === "empty";
      }),
      release: vi.fn(),
    };
    const containment = new HostContainment("linux", driver);
    const { records, supervisor, open } = await fixture(undefined, undefined, containment);
    const source = `require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV})`;
    expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
      ok: true,
    });
    expect(attempts).toEqual(kind === "scope" ? ["scope"] : ["scope", "subtree"]);
    const record = JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
    expect(record).toMatchObject({
      containment: "cgroup",
      group: { kind },
    });
    // This service spawns no descendants. Keep both real PIDs in the scan so unrelated
    // processes exiting during /proc enumeration cannot mask the group driver's verdict.
    visiblePids.add(String(process.pid));
    visiblePids.add(String(record.pid));
    expect(await serveServiceOp(supervisor, stopHost, signal())).toMatchObject({ ok: false });
    state = "lost";
    const restart = open();
    await expect(restart.stopAll({ includeHost: true })).rejects.toThrow(/unverified/);
    expect(driver.release).not.toHaveBeenCalled();
    state = "empty";
    expect(await serveServiceOp(restart, stopHost, signal())).toEqual({
      ok: true,
      result: hostStop,
    });
    expect(driver.release).toHaveBeenCalledOnce();
  },
);
it.runIf(process.platform === "linux")(
  "reports the process fallback on a read-only Docker cgroup mount",
  async () => {
    const mount = readFileSync("/proc/mounts", "utf8");
    const containment = new HostContainment("linux");
    const mode = await containment.mode();
    if (mount.includes("/sys/fs/cgroup cgroup2 ro,")) expect(mode).toBe("process-group");
    const { records, supervisor } = await fixture(undefined, undefined, containment);
    const source = `require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV})`;
    expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
      ok: true,
    });
    const record = JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
    expect(record.containment).toBe(await containment.mode());
    // This server has no descendants. Keep unrelated processes appearing between
    // the session and environment scans out of the fallback shutdown check.
    visiblePids.add(String(process.pid));
    visiblePids.add(String(record.pid));
    await supervisor.stopAll({ includeHost: true });
  },
);

it("retains a tokenless grandchild reparented between suspension and family discovery", async () => {
  const { root, supervisor, open, lostObservation, records } = await fixture(
    undefined,
    "reparent",
    new HostContainment("darwin"),
  );
  const file = join(root, "family");
  const helper = `import os,signal
if os.fork()==0:
 os.setpgrp()
 signal.alarm(120)
 print(os.getpid(),flush=True)
signal.pause()`;
  const source = `const parent=require("node:child_process").spawn("/usr/bin/python3",["-I","-S","-c",${JSON.stringify(helper)}],{env:{},stdio:["ignore","pipe","ignore"]});
parent.stdout.once("data",pid=>{
require("node:fs").writeFileSync(${JSON.stringify(file)},JSON.stringify([parent.pid,Number(pid)]));
require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});
});`;
  expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
    ok: true,
  });
  const [parent, pid] = JSON.parse(readFileSync(file, "utf8")) as [number, number];
  const record = () => JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
  if (process.platform === "linux") {
    // Keep the entire family visible. Unrelated exits must not exhaust the session
    // scans after the one disappearance deliberately injected during reparenting.
    const leader = record().pid;
    for (const id of [process.pid, leader, parent, pid]) visiblePids.add(String(id));
  }
  const restart = open();
  try {
    expect(await serveServiceOp(supervisor, stopHost, signal())).toMatchObject({ ok: false });
    expect(lostObservation).toHaveBeenCalledWith(pid);
    if (process.platform === "linux") {
      expect(denied.vanished).toBe(0);
      expect(record()).toMatchObject({
        observation: "session",
        tracked: expect.arrayContaining([pid]),
        starts: { [pid]: expect.any(String) },
      });
    }
    await expect(supervisor.stopAll({ includeHost: true })).rejects.toThrow(/unverified/);
    expect(await serveServiceOp(restart, stopHost, signal())).toMatchObject({ ok: false });
    expect(readProcessTable(pid)[0]?.pgid).toBe(pid);
  } finally {
    process.kill(pid, "SIGKILL");
  }
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  // PID disappearance precedes the complete session snapshot needed for a receipt.
  // The same qualified stop remains owed until that snapshot is available.
  await vi.waitFor(
    async () => {
      expect(await serveServiceOp(restart, stopHost, signal())).toMatchObject({ ok: true });
    },
    { timeout: 20_000, interval: 100 },
  );
});

it("keeps complete identity pairs when a token disappears and recovers after reboot", async () => {
  const { records } = await fixture();
  const boot = currentBootId();
  if (!boot) throw Error("No boot ID");
  const token = "ac".repeat(16);
  const base = {
    pid: 500,
    pgid: 500,
    entry: "x",
    startMs: 1,
    token,
    observation: "session" as const,
    containment: "process-group" as const,
    tracked: [501],
    starts: { 501: "222" },
  };
  recordHostProcess(records, KEY, { ...base, bootId: boot });
  const confirmExit = vi.fn();
  const sweep = (visible: boolean) =>
    sweepHostLeftovers(records, {
      confirmExit,
      sessions: () => [],
      processes: () => (visible ? [{ pid: 502, text: token }] : []),
      kill: () => true,
    });
  expect(await sweep(true)).toBeNull();
  const pending = JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"));
  expect(pending).toMatchObject({ ...base, observation: "pending" });
  expect(await sweep(false)).toBeNull();
  expect(confirmExit).not.toHaveBeenCalled();
  recordHostProcess(records, KEY, { ...pending, bootId: "01234567-89ab-4abc-8123-456789abcdef" });
  expect(await sweep(false)).toEqual([]);
  expect(confirmExit).toHaveBeenCalledWith(KEY, token);
});
it.runIf(process.platform === "linux")(
  "awaits the real scope keeper on failed disposal without clearing debt",
  async () => {
    const keepers = new ScopeKeepers();
    let pid = 0;
    const containment = new HostContainment("linux", {
      attach(kind, _pid, token) {
        pid = keepers.open(token).pid;
        return { kind, path: "scope", device: "1", inode: "1" };
      },
      empty() {
        throw Error("unreadable group");
      },
      release() {
        throw Error("no receipt");
      },
      dispose: () => keepers.dispose(),
    });
    const { supervisor, ledger, records } = await fixture(undefined, undefined, containment);
    const source = `require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV})`;
    expect(await serveServiceOp(supervisor, hostEnsure(source), signal())).toMatchObject({
      ok: true,
    });
    expect(pid).toBeGreaterThan(1);
    try {
      await expect(supervisor.stopAll({ includeHost: true })).rejects.toThrow();
    } finally {
      await containment.dispose();
    }
    expect(() => process.kill(pid, 0)).toThrow();
    expect(ledger.read(KEY)?.launch).toMatchObject({ token: expect.any(String) });
    expect(JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8")).containment).toBe(
      "cgroup",
    );
  },
);

it("never signals an unrelated pid matching a fixture token", async () => {
  const { records } = await fixture();
  const token = "ab".repeat(16);
  recordHostProcess(records, KEY, { pid: 500, pgid: 500, startMs: 1, entry: "fixture", token });
  const kill = vi.fn(() => true as const);
  await scopedSweepHostLeftovers(records, {
    sessions: () => [],
    processes: () => [
      { pid: 500, text: token },
      { pid: 501, text: token },
    ],
    kill,
  });
  expect(kill.mock.calls).toEqual([[500, "SIGKILL"]]);
});
