import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DARWIN_SNAPSHOT,
  macOrphanProcesses,
  orphanVerdict,
  parseProcessTable,
  verifyMacCompletion,
} from "../src/exec/mac-orphans.js";
import {
  type HostProcessRecord,
  hostSessions,
  recordHostProcess,
  sweepHostLeftovers,
} from "../src/services/host-launcher.js";

// #2078: a Darwin listing spans several instants, and a Darwin session scan must not block the
// device's event loop. The listings below are deterministic fixtures of both races.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "cap-exit-"));
  dirs.push(dir);
  return dir;
};

const LAUNCH = Date.UTC(2026, 10, 21, 9, 0, 0);
const at = (ms: number) =>
  new Date(ms).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, "$1 $3 $2 $5 $4");
// The leader 500 (its own session and group, launched at LAUNCH) is gone in every listing.
const BASE = [`1 1 0 1 Ss ${at(LAUNCH - 86_400_000)}`, `900 900 1 900 Ss ${at(LAUNCH)}`];
const identity = { pid: 500, token: "t", launchedAtMs: LAUNCH + 500 };
const processes = (lines: string[]) => ({
  ...macOrphanProcesses,
  list: async () => parseProcessTable([...BASE, ...lines].join("\n"), true),
});

// A member forked a child after the child's slot was read, then exited before its own row was:
// the child is unlisted, and only the member's Z/E row shows that one may run.
const races: [string, string][] = [
  ["a member of the root's group", `- 501 500 500 Z ${at(LAUNCH + 1000)}`],
  // 501 was observed earlier (tracked) and has exited since.
  ["a child of a tracked member", `- 502 501 502 Z ${at(LAUNCH + 1000)}`],
  ["a member whose parent vanished from the listing", `- 503 777 503 E ${at(LAUNCH + 1000)}`],
  ["a member launchd adopted after its parent exited", `- 504 1 504 Z ${at(LAUNCH + 1000)}`],
];
const tracking = (what: string) => (what.includes("tracked") ? [501] : undefined);
// Unrelated exits: launchd's own job started before the launch, another tree's child.
const churn = [`- 600 1 600 Z ${at(LAUNCH - 120_000)}`, `- 901 900 900 Z ${at(LAUNCH + 1000)}`];

describe("Z/E rows of a Darwin listing", () => {
  for (const [what, line] of races) {
    it(`withhold command completion and recovery for ${what}`, async () => {
      const tracked = tracking(what);
      const launch = { ...identity, ...(tracked && { tracked }) };
      await expect(verifyMacCompletion(launch, false, processes([line]))).rejects.toThrow(
        /pending/,
      );
      // The leader is gone: without the Z/E row its identity would be settled as gone.
      expect(orphanVerdict(launch, 0, await processes([line]).list())).toBe("unprovable");
    });
  }

  it("never let unrelated churn block completion or recovery", async () => {
    await expect(verifyMacCompletion(identity, false, processes(churn))).resolves.toBeUndefined();
    expect(orphanVerdict(identity, 0, await processes(churn).list())).toBe("gone");
  });

  for (const [what, line] of [...races, ["unrelated churn", churn.join("\n")] as const]) {
    it(`${what === "unrelated churn" ? "confirm" : "keep owed"} a host stop for ${what}`, async () => {
      const dir = scratch();
      const rec: HostProcessRecord = {
        pid: 500,
        pgid: 500,
        startMs: LAUNCH,
        entry: "main.cjs",
        token: "c".repeat(32),
        containment: "process-group",
        observation: "quiesced",
        ...(tracking(what) && { tracked: [501], starts: { 501: String(LAUNCH) } }),
      };
      recordHostProcess(dir, "ext.agents", rec);
      const confirmExit = vi.fn();
      const swept = await sweepHostLeftovers(dir, {
        processes: () => [],
        sessions: () => parseProcessTable([...BASE, line].join("\n"), true),
        confirmExit,
        kill: () => true,
      });
      if (what === "unrelated churn") {
        expect(swept).toEqual([]);
        expect(confirmExit).toHaveBeenCalledWith("ext.agents", rec.token);
      } else {
        expect(swept).toBeNull();
        expect(confirmExit).not.toHaveBeenCalled();
        expect(readdirSync(dir)).toEqual(["ext.agents.json"]);
      }
    });
  }

  // A descendant that left the session with setsid keeps its parent link while the parent
  // lives; once observed it is tracked by pid, and stays a veto after launchd adopts it.
  it("keep an observed setsid escapee pending after it loses its parent", async () => {
    const escaped = { ...identity, tracked: [505] };
    const adopted = [`505 505 1 505 Ss ${at(LAUNCH + 1000)}`];
    await expect(verifyMacCompletion(escaped, false, processes(adopted))).rejects.toThrow(
      /pending/,
    );
    const exiting = [`- 505 1 505 Z ${at(LAUNCH + 1000)}`];
    await expect(verifyMacCompletion(escaped, false, processes(exiting))).rejects.toThrow(
      /pending/,
    );
    expect(orphanVerdict(escaped, 0, await processes(adopted).list())).toBe("unprovable");
  });
});

it.runIf(process.platform === "darwin")(
  "the Darwin snapshot reports fresh Z/E rows and drops rows already exiting before",
  () => {
    const fixture = `
import os, subprocess, time
time.time = lambda: 1704067200
class Sample:
    pid = 9
    returncode = 0
    calls = 0
    def __init__(self, *args, **kwargs):
        Sample.calls += 1
        assert Sample.calls <= 2
    def communicate(self, timeout):
        rows = ['1 0 1 Ss Sat Nov 21 09:00:00 2020',
                '500 1 500 Ss Sat Nov 21 09:00:00 2020',
                # The frozen leader's unreaped child: already a zombie in the first listing.
                '501 500 500 Z Sat Nov 21 09:00:00 2020']
        if Sample.calls == 1:
            rows.append('502 500 500 S Sat Nov 21 09:00:00 2020')
        else:
            # 502 exited between the listings, 503 during the second one.
            rows += ['502 500 500 Z Sat Nov 21 09:00:00 2020',
                     '503 1 503 E Sat Nov 21 09:00:00 2020']
        return ('\\n'.join(rows), None)
def session(pid):
    return {1: 1, 500: 500, 502: 500}[pid]
subprocess.Popen = Sample
os.getsid = session
`;
    const result = spawnSync(
      "/usr/bin/python3",
      ["-I", "-S", "-c", `${fixture}${DARWIN_SNAPSHOT}\nassert Sample.calls == 2`],
      { encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const rows = parseProcessTable(result.stdout, true);
    expect(rows.filter((r) => !r.exiting).map((r) => [r.pid, r.sid])).toEqual([
      [1, 1],
      [500, 500],
    ]);
    expect(rows.filter((r) => r.exiting).map((r) => [r.pid, r.sid, r.ppid])).toEqual([
      [502, undefined, 500],
      [503, undefined, 1],
    ]);
  },
);

// With the caller's roots, only rows that may belong to the tree cost a second listing.
it.runIf(process.platform === "darwin")(
  "the Darwin snapshot takes a second listing only for rows related to the roots",
  () => {
    const run = (rows2: string, calls: number) => {
      const fixture = `
import os, subprocess, time
time.time = lambda: 1704067200
class Sample:
    pid = 9
    returncode = 0
    calls = 0
    def __init__(self, *args, **kwargs):
        Sample.calls += 1
    def communicate(self, timeout):
        rows = ['1 0 1 Ss Sat Nov 21 09:00:00 2020',
                '500 1 500 Ss Sat Nov 21 09:00:00 2020',
                '800 1 800 Ss Sat Nov 21 09:00:00 2020',
                # Unrelated: 801 vanishes before getsid, 802 exits under 800.
                '801 800 800 S Sat Nov 21 09:00:00 2020',
                '802 800 800 Z Sat Nov 21 09:00:00 2020'] + ${JSON.stringify(rows2.split("|").filter(Boolean))}
        return ('\\n'.join(rows), None)
def session(pid):
    if pid == 801: raise ProcessLookupError()
    return {1: 1, 500: 500, 800: 800, 501: 500}[pid]
subprocess.Popen = Sample
os.getsid = session
`;
      const result = spawnSync(
        "/usr/bin/python3",
        [
          "-I",
          "-S",
          "-c",
          `${fixture}${DARWIN_SNAPSHOT}\nassert Sample.calls == ${calls}, Sample.calls`,
          "500",
        ],
        { encoding: "utf8" },
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      return parseProcessTable(result.stdout, true);
    };
    // Unrelated churn alone: one listing, the vanished row dropped, the zombie reported.
    const rows = run("", 1);
    expect(rows.filter((r) => !r.exiting).map((r) => r.pid)).toEqual([1, 500, 800]);
    expect(rows.filter((r) => r.exiting).map((r) => r.pid)).toEqual([802]);
    // A member of the root's group exiting during the listing takes a second one.
    expect(run("501 500 500 Z Sat Nov 21 09:00:00 2020", 2).some((r) => r.pid === 501)).toBe(false);
  },
);

describe.runIf(process.platform === "darwin")("an asynchronous Darwin session scan", () => {
  // Hands its pid to the test through one FIFO, then holds the scan until the test writes to the
  // other. Nothing is timed: each side blocks on the other.
  const held = (dir: string) => {
    for (const fifo of ["ready", "release"]) spawnSync("/usr/bin/mkfifo", [join(dir, fifo)]);
    return `
import os
with open(${JSON.stringify(join(dir, "ready"))}, 'w') as ready:
    ready.write(str(os.getpid()))
with open(${JSON.stringify(join(dir, "release"))}) as release:
    release.read()
print('1 1 0 1 Ss Sat Nov 21 09:00:00 2020')
`;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("keeps concurrent device work running while the scan is held", async () => {
    const dir = scratch();
    let settled = false;
    const scan = Promise.resolve(hostSessions({ snapshot: held(dir) })).then((rows) => {
      settled = true;
      return rows;
    });
    // Concurrent work keeps running while the scan is held: I/O, timers and another scan.
    expect(await readFile(join(dir, "ready"), "utf8")).toMatch(/^\d+$/);
    await new Promise((resolve) => setImmediate(resolve));
    const other = scratch();
    const second = hostSessions({ snapshot: held(other) });
    expect(await readFile(join(other, "ready"), "utf8")).toMatch(/^\d+$/);
    writeFileSync(join(other, "release"), "go");
    expect(await second).toHaveLength(1);
    expect(settled).toBe(false);
    writeFileSync(join(dir, "release"), "go");
    expect(await scan).toEqual([expect.objectContaining({ pid: 1, sid: 1 })]);
  });

  it("kills the scan on abort and on timeout", async () => {
    for (const bound of ["abort", "timeout"] as const) {
      const dir = scratch();
      const controller = new AbortController();
      const scan = hostSessions({
        snapshot: held(dir),
        ...(bound === "abort" ? { signal: controller.signal } : { timeoutMs: 200 }),
      });
      void scan.catch(() => {});
      if (bound === "timeout") {
        // Never released: the scan blocks on its first FIFO until it is killed.
        await expect(scan).rejects.toThrow(/Incomplete host process snapshot/);
        continue;
      }
      const pid = Number(await readFile(join(dir, "ready"), "utf8"));
      controller.abort(Error("Device stopping"));
      await expect(scan).rejects.toThrow(/Device stopping/);
      await vi.waitFor(() => expect(alive(pid)).toBe(false));
    }
  });
});

describe("a failed or overtaken host sweep", () => {
  const record = (dir: string, token: string) =>
    recordHostProcess(dir, "ext.agents", {
      pid: 500,
      pgid: 500,
      startMs: LAUNCH,
      entry: "main.cjs",
      token,
      containment: "process-group",
      observation: "quiesced",
    });

  it("leaves the stop owed when its scan fails or is cancelled", async () => {
    const dir = scratch();
    record(dir, "c".repeat(32));
    const confirmExit = vi.fn();
    for (const failure of ["rejected", "aborted"] as const) {
      const controller = new AbortController();
      if (failure === "aborted") controller.abort(Error("Device stopping"));
      expect(
        await sweepHostLeftovers(dir, {
          processes: () => [],
          ...(failure === "rejected"
            ? { sessions: async () => Promise.reject(Error("Incomplete host process snapshot")) }
            : { signal: controller.signal }),
          confirmExit,
        }),
      ).toBeNull();
    }
    expect(confirmExit).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual(["ext.agents.json"]);
  });

  it("decides nothing about a record replaced while its scan ran", async () => {
    const dir = scratch();
    record(dir, "c".repeat(32));
    const confirmExit = vi.fn();
    const swept = await sweepHostLeftovers(dir, {
      processes: () => [],
      sessions: () => {
        // A new launch recorded itself after the sweep read the old record.
        record(dir, "d".repeat(32));
        return [];
      },
      confirmExit,
    });
    expect(swept).toBeNull();
    expect(confirmExit).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(join(dir, "ext.agents.json"), "utf8")).token).toBe(
      "d".repeat(32),
    );
  });
});
