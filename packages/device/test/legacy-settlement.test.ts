import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDialInKernelFrame } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  DARWIN_SNAPSHOT,
  macOrphanProcesses,
  type ProcessRow,
  parseProcessTable,
  verifyMacCompletion,
} from "../src/exec/mac-orphans.js";
import {
  LEGACY_RESTART_PENDING,
  legacyProcessTable,
  reapLegacyHosts,
  settleLegacyOperations,
} from "../src/legacy-settlement.js";
import { writePrivate } from "../src/state.js";
import { legacyJournal, proof } from "./helpers/legacy-journal.js";

// Fail one stat after reading the test process. A retry must enumerate /proc again.
const scan = vi.hoisted(() => ({ code: "", failures: 0, passes: 0, reads: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] !== "/proc" || !scan.code) return fs.readdirSync(...args);
      scan.passes++;
      return scan.passes <= scan.failures
        ? [String(process.pid), "2147483000"]
        : [String(process.pid)];
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (scan.code && args[0] === "/proc/2147483000/stat")
        throw Object.assign(Error("stat failed"), { code: scan.code });
      if (scan.code && args[0] === `/proc/${process.pid}/stat`) scan.reads++;
      return fs.readFileSync(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  Object.assign(scan, { code: "", failures: 0, passes: 0, reads: 0 });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function journal(identity: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "cap-old-"));
  dirs.push(dir);
  legacyJournal(dir, identity);
  return dir;
}
it.runIf(process.platform === "darwin")(
  "reconciles vanished processes without losing a newly reparented session member",
  async () => {
    const fixture = `
import os, subprocess, time
time.time = lambda: 1704067200
real = subprocess.Popen
children = []
recent_calls = []
def child():
    p = real(['/bin/cat'], stdin=subprocess.PIPE)
    children.append(p)
    return p.pid
leader = child()
other = child()
class Sample:
    pid = 9
    returncode = 0
    calls = 0
    def __init__(self,*args,**kwargs):
        Sample.calls += 1
        assert Sample.calls <= 2
    def communicate(self, timeout):
        def row(pid):
            return f'{pid} 1 {pid} S Sat Nov 21 09:00:00 2020'
        # Identical ps text can hide reuse within the scan's first second.
        rows = [row(1), '1000003 1 1000003 S Mon Jan  1 00:00:00 2024']
        if Sample.calls == 1:
            rows.extend([row(leader), row(other)])
        elif survivor:
            rows.append(row(1000002))
        return ('\\n'.join(rows),None)
lookup = os.getsid
def session(pid):
    if pid == 1:
        assert Sample.calls == 1
        return 1
    if pid == 1000003:
        recent_calls.append(Sample.calls)
        return 1
    for p in children:
        if p.pid == pid: p.communicate()
    if pid == 1000002: return leader
    return lookup(pid)
subprocess.Popen = Sample
os.getsid = session
print(leader)
`;
    for (const survivor of [true, false]) {
      const result = spawnSync(
        "/usr/bin/python3",
        [
          "-I",
          "-S",
          "-c",
          `survivor = ${survivor ? "True" : "False"}\n${fixture}${DARWIN_SNAPSHOT}\nassert recent_calls == [1, 2]`,
        ],
        { encoding: "utf8" },
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const [leader, ...lines] = result.stdout.split("\n");
      const rows = parseProcessTable(lines.join("\n"), true);
      const identity = { pid: Number(leader), token: "old" };
      const check = verifyMacCompletion(identity, false, {
        ...macOrphanProcesses,
        list: async () => rows,
      });
      if (survivor) await expect(check).rejects.toThrow(/pending/);
      else await expect(check).resolves.toBeUndefined();
    }
  },
);
for (const fault of ["conflicting SID", "fresh ESRCH", "zombie", "ps failure", "ps timeout"]) {
  it.runIf(process.platform === "darwin")(
    `withholds Darwin exit evidence on second listing — ${fault}`,
    () => {
      const fixture = `
import os, subprocess, sys, time
fault = ${JSON.stringify(fault)}
time.time = lambda: 1704067200
time.sleep = lambda delay: None
class Sample:
    pid = 9
    returncode = 0
    calls = 0
    def __init__(self, *args, **kwargs):
        Sample.calls += 1
    def communicate(self, timeout):
        # Both edges of the clock-skew window must get fresh SID lookups.
        rows = ['1 0 1 S Sat Nov 21 09:00:00 2020',
                '2 1 2 S Sun Dec 31 23:59:58 2023',
                '3 1 3 S Mon Jan  1 00:00:01 2024']
        if Sample.calls % 2:
            rows.append('4 1 4 S Sat Nov 21 09:00:00 2020')
        elif fault == 'zombie':
            rows.append('4 1 4 Z Sat Nov 21 09:00:00 2020')
        elif fault == 'ps failure':
            self.returncode = 1
        elif fault == 'ps timeout':
            raise subprocess.TimeoutExpired('ps', timeout)
        return ('\\n'.join(rows), None)
    def kill(self):
        self.killed = True
    def wait(self):
        assert self.killed
        print('reaped', file=sys.stderr)
def session(pid):
    if pid == 4:
        raise ProcessLookupError()
    if Sample.calls % 2 == 0:
        if fault == 'conflicting SID' and pid == 2: return 2
        if fault == 'fresh ESRCH' and pid == 3: raise ProcessLookupError()
    return 1
subprocess.Popen = Sample
os.getsid = session
`;
      const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", fixture + DARWIN_SNAPSHOT], {
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        fault === "ps failure" ? "Process table unavailable" : "Unstable Darwin process table",
      );
      if (fault === "ps timeout") expect(result.stderr).toContain("reaped");
    },
  );
}
it.runIf(process.platform === "darwin")(
  "discards every unstable Darwin pass before proving live or legacy exit",
  async () => {
    const pid = 1000001;
    const identity = { pid, token: "old", launchedAtMs: 10005 };
    const dir = journal(identity);
    const fake = `
import os, subprocess, time
def jitter(delay):
    assert 0 < delay <= 0.008
time.sleep = jitter
class Sample:
    pid = 9
    returncode = 0
    def __init__(self,*args,**kwargs): pass
    def communicate(self, timeout):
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
    const late = spawnSync(
      "/usr/bin/python3",
      [
        "-I",
        "-S",
        "-c",
        fake +
          `
clock = [0]
time.monotonic = lambda: clock[0]
def late(pid):
    clock[0] = 4
    return 1
os.getsid = late
` +
          DARWIN_SNAPSHOT,
      ],
      { encoding: "utf8" },
    );
    expect(late.status).not.toBe(0);
    expect(late.stderr).toContain("Unstable Darwin process table");
    expect(late.stdout).toBe("");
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
// The /8 worker spawned `bash -c` detached and recorded only pid, token and launch time: no
// cgroup, no recorded pid namespace, no guardian receipt, no descendant record from while the
// leader lived. Nothing on the same boot proves that a descendant which left the session (setsid,
// daemonizing) has exited, on Linux or macOS, so only a later boot does.
type Calls = { lists: number; kills: number[]; signals: number[] };
const calls = (): Calls => ({ lists: 0, kills: [], signals: [] });
const table = (rows: () => ProcessRow[], calls: Calls) => ({
  list: async () => {
    calls.lists++;
    return rows();
  },
  signal: (pid: number) => {
    calls.signals.push(pid);
  },
  killGroup: (pgid: number) => {
    calls.kills.push(pgid);
  },
  pause: async () => {},
});
it.each(["linux", "darwin"] as const)(
  "never proves a same-boot exit of /8 work on %s, even with a clean process table",
  async (platform) => {
    const pid = 1000001;
    const dir = journal({ pid, token: "old", launchedAtMs: 10005 });
    const file = legacyJournal(dir, { pid, token: "old", launchedAtMs: 10005 });
    // a descendant that left the session with setsid and was reparented: no link to the leader
    const escaped = { pid: pid + 1, ppid: 1, pgid: pid + 1, sid: pid + 1, startMs: 11000 };
    let rows: ProcessRow[] = [escaped];
    const seenCalls = calls();
    const lines: string[] = [];
    const verify = (claim = proof()) =>
      settleLegacyOperations(
        dir,
        "d",
        platform,
        claim,
        "credential",
        table(() => rows, seenCalls),
        (line) => lines.push(line),
      );
    expect(await verify()).toBe(false);
    rows = [];
    expect(await verify()).toBe(false);
    // the full path ran: the table was read, the absent leader judged, and nothing signalled
    expect(seenCalls.lists).toBeGreaterThanOrEqual(4);
    expect(seenCalls.kills).toEqual([]);
    // the escaped descendant is never a signal target, nor is anything else
    expect(seenCalls.signals).not.toContain(escaped.pid);
    expect(seenCalls.signals).toEqual([]);
    expect(lines).toEqual([LEGACY_RESTART_PENDING, LEGACY_RESTART_PENDING]);
    expect(LEGACY_RESTART_PENDING).toMatch(/restart this computer/i);
    expect(existsSync(`${file}.settled`)).toBe(false);
    // a later boot still settles everything, without reading the process table
    const claim = proof();
    claim.evidence.bootId = "00000000-0000-4000-8000-000000000000";
    rows = [escaped];
    const lists = seenCalls.lists;
    expect(await verify(claim)).toEqual({ proof: "reboot", bootId: expect.any(String) });
    expect(seenCalls.lists).toBe(lists);
    expect(existsSync(`${file}.settled`)).toBe(true);
  },
);
it("still requires Darwin session evidence before it stops anything", async () => {
  const pid = 1000001;
  const dir = journal({ pid, token: "old", launchedAtMs: 10005 });
  const seenCalls = calls();
  const row = { pid: pid + 1, pgid: pid + 1, ppid: 1, startMs: 11000 };
  await expect(
    settleLegacyOperations(
      dir,
      "d",
      "darwin",
      proof(),
      "credential",
      table(() => [row], seenCalls),
    ),
  ).rejects.toThrow(/session evidence/);
  expect(seenCalls.lists).toBe(1);
});
it("stops a live Darwin leader and its child but leaves the work owed until a reboot", async () => {
  const pid = 1000001;
  const dir = journal({ pid, token: "old", launchedAtMs: 10005 });
  const leader = { pid, pgid: pid, sid: pid, ppid: 1, startMs: 10000 };
  const child = { pid: pid + 1, pgid: pid + 1, sid: pid + 1, ppid: pid, startMs: 11000 };
  let rows: ProcessRow[] = [leader, child];
  const signals: [number, string][] = [];
  const seenCalls = calls();
  const verify = () =>
    settleLegacyOperations(dir, "d", "darwin", proof(), "credential", {
      ...table(() => rows, seenCalls),
      signal: (target, signal) => {
        signals.push([target, signal]);
      },
      killGroup: (pgid) => {
        seenCalls.kills.push(pgid);
        rows = [];
      },
    });
  expect(await verify()).toBe(false);
  // the leader was proven ours and its whole tree, the child in its own session too, stopped
  expect(signals).toContainEqual([pid, "SIGKILL"]);
  expect(signals).toContainEqual([pid + 1, "SIGKILL"]);
  expect(seenCalls.kills).toEqual([pid]);
  expect(await verify()).toBe(false);
});
it("never signals a surviving group without its original leader", async () => {
  const pid = 1000001;
  const dir = journal({ pid, token: "old", launchedAtMs: 10005 });
  const row = { pid: pid + 1, pgid: pid, sid: pid, ppid: 1, startMs: 10000 };
  const seenCalls = calls();
  expect(
    await settleLegacyOperations(
      dir,
      "d",
      "darwin",
      proof(),
      "original",
      table(() => [row], seenCalls),
    ),
  ).toBe(false);
  expect(seenCalls.lists).toBeGreaterThanOrEqual(2);
  expect(seenCalls.kills).toEqual([]);
});

it.runIf(process.platform === "linux").each(["ESRCH", "ENOENT"])(
  "restarts the entire legacy Linux snapshot after %s",
  async (code) => {
    const dir = journal(undefined);
    Object.assign(scan, { code, failures: 3 });
    // a complete snapshot is read, and still proves nothing on the same boot
    expect(await settleLegacyOperations(dir, "d", "linux", proof(), "original")).toBe(false);
    expect(scan.passes).toBeGreaterThan(3);
    expect(scan.reads).toBe(scan.passes);
  },
);

it.runIf(process.platform === "linux").each([
  ["ESRCH", 4],
  ["ENOENT", 4],
  ["EACCES", 1],
] as const)(
  "withholds settlement on persistent %s after %i Linux scans",
  async (code, attempts) => {
    const dir = journal(undefined);
    const file = legacyJournal(dir);
    Object.assign(scan, { code, failures: 5 });
    await expect(
      settleLegacyOperations(dir, "d", "linux", proof(), "original"),
    ).rejects.toMatchObject({ code });
    expect(scan.passes).toBe(attempts);
    expect(scan.reads).toBe(attempts);
    expect(existsSync(`${file}.settled`)).toBe(false);
  },
);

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
      const real = legacyProcessTable("linux");
      const seen: boolean[] = [];
      const lines: string[] = [];
      const verify = () =>
        settleLegacyOperations(
          dir,
          "d",
          "linux",
          proof(),
          "original",
          {
            ...real,
            list: async () => {
              const rows = await real.list();
              seen.push(rows.some((row) => row.pid === pid));
              return rows;
            },
          },
          (line) => lines.push(line),
        );
      expect(await verify()).toBe(false);
      // the live process at the pid was read and judged not to be the launched leader
      expect(seen).toEqual([true]);
      expect(child.signalCode).toBeNull();
      child.stdin.end();
      await exit;
      expect(await verify()).toBe(false);
      // the absent leader became a candidate: judged on fresh tables, then left owed
      expect(seen.length).toBeGreaterThanOrEqual(3);
      expect(seen.slice(1).every((present) => !present)).toBe(true);
      expect(lines).toEqual([LEGACY_RESTART_PENDING, LEGACY_RESTART_PENDING]);
    } finally {
      child.stdin.end();
      await exit;
    }
  },
);

it("reports pending only for the exact committed inventory on the original boot", async () => {
  const dir = journal({ pid: 2147483000, token: "old", launchedAtMs: 10005 });
  const file = legacyJournal(dir);
  const claim = proof();
  const seenCalls = calls();
  let pending = 0;
  const verify = () =>
    settleLegacyOperations(
      dir,
      "d",
      "darwin",
      claim,
      "credential",
      table(() => [], seenCalls),
      () => pending++,
    );
  // validated: owed until a reboot, the table read for the stop
  claim.evidence.operationIds.push("missing");
  expect(await verify()).toBe(false);
  expect([pending, seenCalls.lists > 0]).toEqual([1, true]);
  // only host debt owed: no journal to read, the restart advice still
  claim.evidence.operationIds = [];
  const lists = seenCalls.lists;
  expect(await verify()).toBe(false);
  expect([pending, seenCalls.lists]).toEqual([2, lists]);
  claim.evidence.operationIds = ["original"];
  claim.evidence.bootId = "other";
  expect(await verify()).toBe(false);
  expect(pending).toBe(2);
  claim.evidence = proof().evidence;
  writePrivate(file + ".rollback", JSON.stringify({ version: 1, entries: [] }));
  expect(await verify()).toBe(false);
  writePrivate(file, JSON.stringify({ version: 1, entries: [] }));
  expect(await verify()).toBe(false);
  // an inventory that does not validate reports nothing
  expect(pending).toBe(2);
  expect(existsSync(`${file}.settled`)).toBe(false);
});
it.runIf(process.platform === "linux").each([false, true])(
  "withholds same-boot settlement for a descendant that outlived the legacy leader (setsid %s)",
  async (detached) => {
    const dir = mkdtempSync(join(tmpdir(), "cap-group-"));
    dirs.push(dir);
    const done = join(dir, "done");
    // the descendant prints its pid once it runs (in its own session when detached) and exits
    // only when the test writes "done"
    const childCode = `
      const fs=require("node:fs");
      const check=()=>{if(fs.existsSync("done"))process.exit(0)};
      fs.watch(".",check);
      check();process.stdout.write(String(process.pid)+"\\n");
    `;
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(childCode)}],{detached:${detached},stdio:["ignore","inherit","ignore"]}).unref()`,
      ],
      { cwd: dir, detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const ready = once(leader.stdout, "data");
    const ended = once(leader, "exit");
    const lines: string[] = [];
    try {
      const descendant = Number(String((await ready)[0]).trim());
      expect(Number.isSafeInteger(descendant) && descendant > 1).toBe(true);
      const file = legacyJournal(dir, { pid: leader.pid, token: "old", launchedAtMs: Date.now() });
      const real = legacyProcessTable("linux");
      const seen: boolean[] = [];
      const verify = () =>
        settleLegacyOperations(
          dir,
          "d",
          "linux",
          proof(),
          "original",
          {
            ...real,
            list: async () => {
              const rows = await real.list();
              seen.push(rows.some((row) => row.pid === descendant));
              return rows;
            },
          },
          (line) => lines.push(line),
        );
      expect((await ended)[0]).toBe(0);
      const sid = Number(
        readFileSync(`/proc/${descendant}/stat`, "utf8").split(") ")[1]?.split(" ")[3],
      );
      expect(sid === leader.pid).toBe(!detached);
      // the leader is gone and, when detached, nothing left carries its group or session
      expect(await verify()).toBe(false);
      // the full path ran: the tables read held the live descendant
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen.every(Boolean)).toBe(true);
      writePrivate(done, "done");
      // explicit condition: the descendant no longer runs (absent, or a zombie of its adopter)
      await expect
        .poll(
          () => {
            try {
              return readFileSync(`/proc/${descendant}/stat`, "utf8").split(") ")[1]?.[0] === "Z";
            } catch {
              return true;
            }
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      // its absence on the same boot still proves nothing about what may have left unobserved
      const before = seen.length;
      expect(await verify()).toBe(false);
      expect(seen.length).toBeGreaterThan(before);
      expect(seen.slice(before).some(Boolean)).toBe(false);
      expect(existsSync(`${file}.settled`)).toBe(false);
      expect(lines).toEqual([LEGACY_RESTART_PENDING, LEGACY_RESTART_PENDING]);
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
  "reaps an exact Linux leader recorded at spawn but proves nothing on the same boot",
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
      expect(await settleLegacyOperations(dir, "d", "linux", claim, "credential")).toBe(false);
      expect((await exit)[1]).toBe("SIGKILL");
    } finally {
      child.stdin.end();
      await exit;
    }
  },
);
it("does not mistake UUID casing for a reboot or accept an empty same-boot set", async () => {
  const dir = journal({ pid: 2147483000, token: "old", launchedAtMs: 10005 });
  const file = legacyJournal(dir);
  const claim = proof();
  claim.evidence.bootId = claim.evidence.bootId.toUpperCase();
  const seenCalls = calls();
  let pending = 0;
  const verify = () =>
    settleLegacyOperations(
      dir,
      "d",
      "darwin",
      claim,
      "original",
      table(() => [], seenCalls),
      () => pending++,
    );
  // the same boot in other casing: owed, never a reboot receipt
  expect(await verify()).toBe(false);
  expect([pending, seenCalls.lists > 0]).toEqual([1, true]);
  expect(existsSync(`${file}.settled`)).toBe(false);
  claim.evidence.operationIds = [];
  expect(await verify()).toBe(false);
  expect(pending).toBe(2);
  claim.evidence.bootId = "";
  expect(await verify()).toBe(false);
  expect(pending).toBe(2);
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
