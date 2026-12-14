import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { DEVICE_SERVICE_SOCKET_ENV } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { currentBootId } from "../src/boot-id.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { HostConsent } from "../src/services/host-consent.js";
import {
  hostServiceLauncher,
  parseLinuxHostRow,
  readProcessTable,
  recordHostProcess,
  sweepHostLeftovers,
} from "../src/services/host-launcher.js";
import { serveServiceOp } from "../src/services/ops.js";
import { Placements } from "../src/services/placements.js";
import { ServiceSupervisor } from "../src/services/supervisor.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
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

async function fixture(onSpawn?: (c: ChildProcess) => void, failure?: string) {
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
          ...(failure === "scan" && {
            observeSessions: () => {
              lostObservation();
              throw Error("lost process table");
            },
          }),
          ...(failure === "write" && {
            saveObservation: (_dir, _name, rec) => {
              lostObservation(rec.tracked);
              throw Error("disk full");
            },
          }),
          loginEnv: async () => ({}),
          ...(onSpawn && { onSpawn }),
        }),
      verifyHostExit: (service) =>
        sweepHostLeftovers(records, {
          ...(service && { service }),
          confirmExit: (name, token) => ledger.confirmExit(name, token),
        })?.length === 0,
    });
    cleanups.push(async () => {
      const stop = supervisor.stopAll({ includeHost: true, signal: signal() });
      if (typeof ledger.read(KEY)?.launch === "object" && (failure || onSpawn))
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
it.each(["group", "session", "scan", "write"])(
  "keeps a tokenless helper owed across leader exit, restart and retry (%s)",
  async (mode) => {
    const failed = mode === "scan" || mode === "write";
    const { root, records, ledger, open, supervisor, lostObservation } = await fixture(
      undefined,
      failed ? mode : undefined,
    );
    const marker = join(root, "helper");
    const helper = `import os,signal; os.${mode === "group" ? "setpgrp" : "setsid"}(); signal.alarm(120); print(os.getpid(),flush=True); signal.pause()`;
    const source = `
const child = require("node:child_process").spawn("/usr/bin/python3",["-I","-S","-c",${JSON.stringify(helper)}],{env:{},stdio:["ignore","pipe","ignore"]});
child.stdout.once("data",pid=>{
  require("node:fs").writeFileSync(${JSON.stringify(marker)},pid);
  require("node:net").createServer().listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});
});`;
    let pid: number | undefined;
    try {
      const launched = await serveServiceOp(supervisor, hostEnsure(source), signal());
      if (!launched.ok) throw Error(launched.error.message);
      pid = Number(readFileSync(marker, "utf8"));
      expect(readProcessTable(pid)[0]?.pgid).toBe(pid);
      expect(await serveServiceOp(supervisor, stopHost, signal())).toMatchObject({ ok: false });
      expect(ledger.read(KEY)?.launch).toMatchObject({ token: expect.any(String) });
      const file = join(records, KEY + ".json");
      const record = JSON.parse(readFileSync(file, "utf8"));
      if (failed) {
        expect(lostObservation).toHaveBeenCalledOnce();
        if (mode === "write")
          expect(lostObservation).toHaveBeenCalledWith(expect.arrayContaining([pid]));
        expect(record.observation).toBe("pending");
        expect(record.tracked ?? []).not.toContain(pid);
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
      if (failed) {
        expect(await serveServiceOp(restart, stopHost, signal())).toMatchObject({ ok: false });
        expect(JSON.parse(readFileSync(file, "utf8")).observation).toBe("pending");
        expect(ledger.read(KEY)).toMatchObject({
          placementId: "p",
          launch: { token: record.token },
        });
        return;
      }
      expect(await serveServiceOp(restart, stopHost, signal())).toEqual({
        ok: true,
        result: hostStop,
      });
      expect(ledger.read(KEY)).toMatchObject({ launch: "exited", retiredCurrent: true });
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
  },
);

it("requires independent boot evidence for an unobserved exit", async () => {
  const { records } = await fixture();
  const boot = currentBootId();
  if (!boot) throw Error("Missing OS boot ID");
  const confirmExit = vi.fn();
  const sweep = () =>
    sweepHostLeftovers(records, { sessions: () => [], processes: () => [], confirmExit });
  const rec = { pid: 500, pgid: 500, entry: "main.cjs", startMs: 1, token: "a".repeat(32) };
  recordHostProcess(records, KEY, rec);
  expect(sweep()).toEqual([]);
  for (const bootId of ["", "not-a-boot", boot.toUpperCase()]) {
    recordHostProcess(records, KEY, { ...rec, observation: "pending", bootId });
    expect(sweep()).toBeNull();
  }
  expect(confirmExit).not.toHaveBeenCalled();
  recordHostProcess(records, KEY, {
    ...rec,
    observation: "pending",
    bootId: "01234567-89ab-4abc-8123-456789abcdef",
  });
  expect(sweep()).toEqual([]);
  expect(confirmExit).toHaveBeenCalledWith(KEY, rec.token);
});
