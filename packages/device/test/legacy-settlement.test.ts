import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDialInKernelFrame } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it } from "vitest";
import {
  DARWIN_SNAPSHOT,
  parseProcessTable,
  verifyMacCompletion,
} from "../src/exec/mac-orphans.js";
import { reapLegacyHosts, settleLegacyOperations } from "../src/legacy-settlement.js";
import { writePrivate } from "../src/state.js";
import { legacyJournal, proof } from "./helpers/legacy-journal.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function journal(identity: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "cap-old-"));
  dirs.push(dir);
  legacyJournal(dir, identity);
  return dir;
}
it.runIf(process.platform === "darwin")(
  "discards every unstable Darwin pass before proving live or legacy exit",
  async () => {
    const pid = 1000001;
    const identity = { pid, token: "old", launchedAtMs: 10005 };
    const dir = journal(identity);
    const fake = `
import os, subprocess
class Sample:
    pid = 9
    returncode = 0
    def __init__(self,*args,**kwargs): pass
    def communicate(self):
        return ('1 0 1 Ss Sat Nov 21 09:00:00 2026\\n1000002 1 1000002 S Sat Nov 21 09:00:00 2026',None)
def session(pid):
    if pid == 1: return 1
    raise ProcessLookupError()
subprocess.Popen = Sample
os.getsid = session
`;
    const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", fake + DARWIN_SNAPSHOT], {
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unstable Darwin process table");
    expect(result.stdout).toBe("");
    let unstable = true;
    const processes = {
      list: async () => {
        if (unstable) throw Error("Unstable Darwin process table");
        return parseProcessTable("1000001 1000003 1 1000003 S Sat Nov 21 09:00:00 2026", true);
      },
      pause: async () => {},
      signal: () => {},
      killGroup: () => {},
    };
    const legacy = () =>
      settleLegacyOperations(dir, "d", "darwin", proof(), "credential", processes);
    const live = () => verifyMacCompletion(identity, false, processes);
    await expect(legacy()).rejects.toThrow(/Unstable/);
    await expect(live()).rejects.toThrow(/Unstable/);
    unstable = false;
    expect(await legacy()).toBe(false);
    await expect(live()).rejects.toThrow(/pending/);
  },
);
it("withholds only the operation with a reparented survivor in another process group", async () => {
  const pid = 1000001;
  const dir = journal({ pid });
  legacyJournal(
    dir,
    { pid, token: "old", launchedAtMs: 10005 },
    { pid: pid + 3, token: "other", launchedAtMs: 10005 },
  );
  const claim = proof();
  claim.evidence.operationIds.push("second");
  const row = { pid: pid + 1, pgid: pid + 1, ppid: 1, startMs: 11000 };
  const verify = (session: { sid?: number }) =>
    settleLegacyOperations(dir, "d", "darwin", claim, "credential", {
      list: async () => [{ ...row, ...session }],
      signal: () => {
        throw Error("unexpected signal");
      },
      killGroup: () => {
        throw Error("unexpected kill");
      },
      pause: async () => {},
    });
  expect(await verify({ sid: pid })).toEqual({ proof: "sameBoot", operationIds: ["second"] });
  await expect(verify({})).rejects.toThrow(/session evidence/);
});
it("keeps a previously observed escaped child owed after reparenting and a new challenge", async () => {
  const pid = 1000001;
  const dir = journal({ pid, token: "old", launchedAtMs: 10005 });
  const leader = { pid, pgid: pid, sid: pid, ppid: 1, startMs: 10000 };
  const child = { pid: pid + 1, pgid: pid + 1, sid: pid + 1, ppid: pid, startMs: 11000 };
  let rows = [leader, child];
  const verify = () =>
    settleLegacyOperations(dir, "d", "darwin", proof(), "credential", {
      list: async () => rows,
      signal: () => {},
      killGroup: () => {
        rows = [{ ...child, ppid: 1 }];
      },
      pause: async () => {},
    });
  expect(await verify()).toBe(false);
  expect(await verify()).toBe(false);
  rows = [];
  expect(await verify()).toEqual({ proof: "sameBoot", operationIds: ["original"] });
});
it("refuses a surviving group without its original leader and checks exit after signaling", async () => {
  const pid = 1000001;
  const dir = journal({ pid, token: "old", launchedAtMs: 10005 });
  const row = { pid: pid + 1, pgid: pid, sid: pid, ppid: 1, startMs: 10000 };
  let rows = [row];
  const killed: number[] = [];
  const verify = () =>
    settleLegacyOperations(dir, "d", "darwin", proof(), "original", {
      list: async () => rows,
      signal: () => {},
      killGroup: (id) => {
        killed.push(id);
      },
      pause: async () => {},
    });
  expect(await verify()).toBe(false);
  expect(killed).toEqual([]);
  rows.push({ ...row, pid });
  expect(await verify()).toBe(false);
  expect(killed).toEqual([pid]);
  rows = [];
  expect(await verify()).toEqual({ proof: "sameBoot", operationIds: ["original"] });
});
it.runIf(process.platform === "linux")(
  "requires absence of the legacy Linux PID and group without signaling an ambiguous PID",
  async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exit = once(child, "exit");
    try {
      await once(child, "spawn");
      const pid = child.pid as number;
      const dir = journal({ pid, token: "old", launchedAtMs: 1 });
      const verify = () => settleLegacyOperations(dir, "d", "linux", proof(), "original");
      expect(await verify()).toBe(false);
      expect(child.signalCode).toBeNull();
      child.stdin.end();
      await exit;
      expect(await verify()).toEqual({ proof: "sameBoot", operationIds: ["original"] });
    } finally {
      child.stdin.end();
      await exit;
    }
  },
);

it("binds the exact debt and boot to a committed inventory across lost replies", async () => {
  const dir = journal({ pid: 2147483000, token: "old", launchedAtMs: 10005 });
  const file = legacyJournal(dir);
  const claim = proof();
  const verify = () =>
    settleLegacyOperations(dir, "d", process.platform, claim, "credential", {
      list: async () => [],
      signal: () => {},
      killGroup: () => {},
      pause: async () => {},
    });
  claim.evidence.operationIds.push("missing");
  expect(await verify()).toEqual({ proof: "sameBoot", operationIds: ["original"] });
  claim.evidence.operationIds = ["missing"];
  expect(await verify()).toBe(false);
  claim.evidence.operationIds = ["original", "missing"];
  claim.evidence.operationIds.pop();
  const boot = claim.evidence.bootId;
  claim.evidence.bootId = "other";
  expect(await verify()).toBe(false);
  claim.evidence.bootId = boot;
  expect(await verify()).toEqual({ proof: "sameBoot", operationIds: ["original"] });
  expect(JSON.parse(readFileSync(file + ".settled", "utf8"))).toMatchObject({
    fence: claim.fence,
    operationIds: ["original"],
  });
  expect(await verify()).toEqual({ proof: "sameBoot", operationIds: ["original"] });
  writePrivate(file + ".rollback", JSON.stringify({ version: 1, entries: [] }));
  expect(await verify()).toBe(false);
  writePrivate(file, JSON.stringify({ version: 1, entries: [] }));
  expect(await verify()).toBe(false);
});
it.runIf(process.platform === "linux")(
  "withholds settlement for a surviving group after the legacy leader exited",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "cap-group-"));
    dirs.push(dir);
    const done = join(dir, "done");
    const childCode = `
      const fs=require("node:fs");
      const check=()=>{if(fs.existsSync("done"))process.exit(0)};
      fs.watch(".",check);
      check();process.stdout.write("ready");
    `;
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(childCode)}],{stdio:["ignore","inherit","ignore"]}).unref()`,
      ],
      { cwd: dir, detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const ready = once(leader.stdout, "data");
    const ended = once(leader, "exit");
    try {
      await ready;
      legacyJournal(dir, { pid: leader.pid, token: "old", launchedAtMs: Date.now() });
      const verify = () => settleLegacyOperations(dir, "d", "linux", proof(), "original");
      expect((await ended)[0]).toBe(0);
      expect(await verify()).toBe(false);
      writePrivate(done, "done");
      await expect.poll(verify).toEqual({ proof: "sameBoot", operationIds: ["original"] });
    } finally {
      writePrivate(done, "done");
      await ended;
    }
  },
);

it("rejects a challenge with missing or unprovable legacy host coverage", () => {
  const { fence, evidence } = proof();
  const parse = (inventory: unknown) =>
    parseDialInKernelFrame(
      JSON.stringify({ type: "settle", fence, challenge: proof().fence, evidence: inventory }),
      65536,
    );
  expect(() => parse(undefined)).toThrow();
  expect(() => parse({ ...evidence, operationIds: [] })).not.toThrow();
  expect(() => parse({ ...evidence, serviceIds: ["old.agents"] })).toThrow();
  expect(() => parse({ ...evidence, privateHostTags: ["owed"] })).toThrow();
});

it.runIf(process.platform === "linux")(
  "reaps an exact Linux leader recorded at spawn and checks its actual exit",
  async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const launchedAtMs = Date.now();
    const exit = once(child, "exit");
    try {
      await once(child, "spawn");
      const dir = journal({ pid: child.pid, token: "legacy", launchedAtMs });
      const claim = proof();
      claim.evidence.operationIds.push("unmatched");
      expect(await settleLegacyOperations(dir, "d", "linux", claim, "credential")).toEqual({
        proof: "sameBoot",
        operationIds: ["original"],
      });
      expect((await exit)[1]).toBe("SIGKILL");
    } finally {
      child.stdin.end();
      await exit;
    }
  },
);
it("does not mistake UUID casing for a reboot or accept an empty same-boot set", async () => {
  const dir = journal({ pid: 2147483000, token: "old", launchedAtMs: 10005 });
  const claim = proof();
  claim.evidence.bootId = claim.evidence.bootId.toUpperCase();
  const verify = () => settleLegacyOperations(dir, "d", process.platform, claim, "original");
  expect(await verify()).toEqual({ proof: "sameBoot", operationIds: ["original"] });
  claim.evidence.operationIds = [];
  expect(await verify()).toBe(false);
  claim.evidence.bootId = "";
  expect(await verify()).toBe(false);
});

it("uses exact launch evidence to clean a host without erasing its outstanding queue record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cap-host-debt-"));
  dirs.push(dir);
  const file = join(dir, "old.agents.json");
  const token = "c".repeat(32),
    pid = 1000001;
  const row = { pid, pgid: pid, sid: pid, ppid: 1, startMs: 10000 };
  let rows = [row],
    signals = 0;
  const verify = () =>
    reapLegacyHosts(
      dir,
      {
        list: async () => rows,
        signal: () => {
          signals++;
        },
        killGroup: () => {
          rows = [];
        },
        pause: async () => {},
      },
      () => [{ pid, text: token }],
    );
  writePrivate(file, JSON.stringify({ ...row, token, startMs: 9000 }));
  expect(await verify()).toBe(false);
  expect(signals).toBe(0);
  writePrivate(file, JSON.stringify({ ...row, token }));
  expect(await verify()).toBe(true);
  expect(signals).toBeGreaterThan(0);
  expect(JSON.parse(readFileSync(file, "utf8")).token).toBe(token);
});
