import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunningOperations } from "../src/activity.js";
import type { Connection } from "../src/client.js";
import { CommandLog } from "../src/command-log.js";
import { drain, drainAndWait } from "../src/commands/drain.js";
import { start } from "../src/commands/start.js";
import { stop } from "../src/commands/stop.js";
import { connectionDir } from "../src/connections.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { queryControl } from "../src/control/client.js";
import { controlSocketPath } from "../src/control/protocol.js";
import { readConfirmation } from "../src/logout-confirmation.js";
import { inspectLogout } from "../src/logout-evidence.js";
import { acquireMutation } from "../src/logout-ownership.js";
import {
  type OperationRecord,
  operationsPath,
  type ReloginRecord,
  type RunRecord,
  readOperations,
  updateOperations,
} from "../src/operations.js";
import { type ProcessLookup, pidPath, readRunning, removePid, writePid } from "../src/pid.js";
import { Placements } from "../src/services/placements.js";
import type { StagedDevice } from "../src/staged-device.js";
import {
  type CredentialPin,
  deviceDir,
  LOG_IN_AGAIN_MESSAGE,
  pinCredential,
  setFsForTest,
  writeCredential,
} from "../src/state.js";
import { WakeDetector } from "../src/wake.js";

/** An open re-login of e1, as login records it before staging. */
const reloginRecord = (attempt: string, pin: CredentialPin): ReloginRecord => ({
  attempt,
  phase: "preparing",
  deployment: pin.deployment,
  orgId: pin.orgId,
  deviceId: "e1",
  predecessorId: "m-A",
  original: { generation: null, pin },
  candidate: { generation: attempt },
});

/** `ps` for a test: every pid is a capybara-device that started long ago. */
const ps: ProcessLookup = () => ({
  command: "node /x/bin/capybara-device.mjs start",
  started: new Date(0),
});

/** The machine directory, and `dir` the connection directory in it. */
let m: string;
let dir: string;
let root: string;
beforeEach(() => {
  // the machine directory's parent holds the devices' own directories: private to each test
  root = mkdtempSync(join(tmpdir(), "device-start-"));
  m = join(root, "device");
  dir = connectionDir(m, "e1");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cred = {
  url: "http://x.test",
  connectUrl: "ws://x.test/device/connect",
  credential: "cap_dev_a",
  orgId: "o",
  deviceId: "e1",
  dir: "/w",
  protocol: 10,
  reconnectGraceSeconds: 120,
  maxFrameBytes: 16 * 1024 * 1024,
};

/** A staged program's parts as start sees them: the journal recovery and the disposal. */
const stagedParts = (calls: string[] = []) =>
  ({
    initialize: async () => {
      calls.push("recover");
    },
    dispose: async () => {
      calls.push("dispose");
    },
  }) as unknown as StagedDevice;

describe("start: the credential", () => {
  it("a credential of protocol 9, 7 or older is refused, reading nothing of the old format", async () => {
    const { protocol: _p, ...old } = cred;
    for (const credential of [old, { ...cred, protocol: 7 }, { ...cred, protocol: 9 }]) {
      writeCredential(dir, credential as typeof cred);
      // an old-format policy file is never read
      writeFileSync(join(dir, "policy.json"), "{broken");
      const err: string[] = [];
      const code = await start({
        stateDir: dir,
        out: () => {},
        err: (l) => err.push(l),
        proc: Object.assign(new EventEmitter(), { pid: 4260 }) as never,
        createStaged: () => {
          throw new Error("must not build");
        },
        connectStaged: () => {
          throw new Error("must not connect");
        },
      });
      expect(code).toBe(1);
      expect(err).toEqual([LOG_IN_AGAIN_MESSAGE]);
      expect(LOG_IN_AGAIN_MESSAGE).toBe("Log in again: capybara-device login");
      expect(existsSync(pidPath(dir))).toBe(false);
    }
  });
});

describe("start: the OS sandbox check", () => {
  it("says what to install when the sandbox cannot run here, and serves on", async () => {
    writeCredential(dir, cred);
    const err: string[] = [];
    const code = await start({
      stateDir: dir,
      out: () => {},
      err: (l) => err.push(l),
      proc: Object.assign(new EventEmitter(), { pid: 4262 }) as never,
      sandboxAvailable: () => ({ ok: false, reason: "bubblewrap is missing" }),
      createStaged: () => stagedParts(),
      connectStaged: () => ({ done: Promise.resolve(0), drain: () => {}, stop: () => {} }),
    });
    expect(code).toBe(0);
    expect(err.join("\n")).toMatch(
      /Sandboxed commands cannot run here yet \(bubblewrap is missing\)/,
    );
  });
});

describe("start, stop, drain", () => {
  it("start writes the pid file, maps signals, and removes the pid file at the end", async () => {
    writeCredential(dir, cred);
    const proc = Object.assign(new EventEmitter(), { pid: 4242 });
    const calls: string[] = [];
    let finish!: (code: number) => void;
    const conn: Connection = {
      done: new Promise<number>((r) => {
        finish = r;
      }),
      drain: () => calls.push("drain"),
      stop: () => {
        calls.push("stop");
        finish(0);
      },
    };
    const out: string[] = [];
    const p = start({
      stateDir: dir,
      out: (l) => out.push(l),
      err: () => {},
      proc: proc as never,
      createStaged: () => stagedParts(),
      connectStaged: () => conn,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(pidPath(dir))).toBe(true);
    proc.emit("SIGUSR2");
    proc.emit("SIGTERM");
    expect(await p).toBe(0);
    expect(calls).toEqual(["drain", "stop"]);
    expect(existsSync(pidPath(dir))).toBe(false);
    expect(proc.listenerCount("SIGTERM")).toBe(0);
  });

  it("a SIGTERM while the program is built stops without connecting", async () => {
    writeCredential(dir, cred);
    const proc = Object.assign(new EventEmitter(), { pid: 4243 });
    let connected = false;
    const code = await start({
      stateDir: dir,
      out: () => {},
      err: () => {},
      proc: proc as never,
      createStaged: async () => {
        proc.emit("SIGTERM");
        return stagedParts();
      },
      connectStaged: () => {
        connected = true;
        throw new Error("must not connect");
      },
    });
    expect(code).toBe(0);
    expect(connected).toBe(false);
    expect(existsSync(pidPath(dir))).toBe(false);
  });

  it("start without a credential exits 0 (terminal: a service does not restart it)", async () => {
    const err: string[] = [];
    const code = await start({ stateDir: dir, out: () => {}, err: (l) => err.push(l) });
    expect(code).toBe(0);
    expect(err[0]).toContain("Not logged in");
  });

  it("start passes the connection's exit code through: 0 terminal, 1 transient", async () => {
    writeCredential(dir, cred);
    for (const exit of [0, 1]) {
      const code = await start({
        stateDir: dir,
        out: () => {},
        err: () => {},
        proc: Object.assign(new EventEmitter(), { pid: 4300 + exit }) as never,
        createStaged: () => stagedParts(),
        connectStaged: () => ({ done: Promise.resolve(exit), drain: () => {}, stop: () => {} }),
      });
      expect(code).toBe(exit);
    }
  });

  it("stop and drain signal the running pid, and fail when none runs", () => {
    const sent: Array<[number, string | number | undefined]> = [];
    const kill = ((pid: number, sig?: string | number) => {
      sent.push([pid, sig]);
      return true;
    }) as typeof process.kill;
    const err: string[] = [];
    const noService = { home: dir, platform: "darwin" as const };
    expect(
      stop(
        dir,
        () => {},
        (l) => err.push(l),
        { kill, ps, service: noService },
      ),
    ).toBe(1);
    writePid(dir, 777);
    expect(
      stop(
        dir,
        () => {},
        () => {},
        { kill, ps, service: noService },
      ),
    ).toBe(0);
    expect(
      drain(
        dir,
        () => {},
        () => {},
        { kill, ps },
      ),
    ).toBe(0);
    expect(sent.filter(([, s]) => s !== 0)).toEqual([
      [777, "SIGTERM"],
      [777, "SIGUSR2"],
    ]);
  });

  it("drain --wait waits until the program has exited, within the time limit", async () => {
    writePid(dir, 778);
    let checks = 0;
    // the program answers signal 0 three times, then is gone
    const kill = ((_pid: number, sig?: string | number) => {
      if (sig === 0 && ++checks > 3) {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      }
      return true;
    }) as typeof process.kill;
    const out: string[] = [];
    const slept: number[] = [];
    const sleep = async (ms: number) => void slept.push(ms);
    expect(
      await drainAndWait(
        dir,
        (l) => out.push(l),
        () => {},
        { kill, ps, sleep, timeoutMs: 60_000 },
      ),
    ).toBe(0);
    expect(out).toEqual(["Draining capybara-device.", "capybara-device has stopped."]);
    expect(slept.length).toBeGreaterThan(0);

    // still running at the time limit: exit 1 with a reason
    const forever = (() => true) as typeof process.kill;
    const err: string[] = [];
    slept.length = 0;
    expect(
      await drainAndWait(
        dir,
        () => {},
        (l) => err.push(l),
        {
          kill: forever,
          ps,
          sleep,
          timeoutMs: 2000,
        },
      ),
    ).toBe(1);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(2000);
    expect(err.join("\n")).toContain("still draining after 2 s");
  });
});

describe("a login service", () => {
  it("stop refuses while the service runs the program, and never signals it", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "device-service-stop-")));
    const sent: Array<[number, string | number | undefined]> = [];
    const kill = ((pid: number, sig?: string | number) => {
      sent.push([pid, sig]);
      return true;
    }) as typeof process.kill;
    // the service file launchd would have written
    mkdirSync(join(dir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(dir, "Library", "LaunchAgents", "top.capybara.device.e1.plist"), "plist");
    writeCredential(dir, cred);
    writePid(dir, 4242);
    const err: string[] = [];
    // launchd has the agent loaded and runs the pid file's program
    const run = (_cmd: string, args: string[]): string =>
      args[0] === "print" ? "\tstate = running\n\tpid = 4242\n" : "";
    expect(
      stop(
        dir,
        () => {},
        (l) => err.push(l),
        {
          kill,
          ps,
          run,
          service: { home: dir, platform: "darwin" },
        },
      ),
    ).toBe(1);
    expect(err.join("\n")).toMatch(/capybara-device service stop -c \S+/);
    expect(sent.filter(([, s]) => s !== 0)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("the pid file carries the running version, and a bare pid reads as unknown", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "device-pid-")));
    writePid(dir, 1234, "0.1.0-rc.9");
    const checks = { kill: (() => true) as typeof process.kill, ps };
    expect(readRunning(dir, checks)).toMatchObject({ pid: 1234, version: "0.1.0-rc.9" });
    // a program older than the version field
    writeFileSync(pidPath(dir), "1234\n");
    const old = readRunning(dir, checks);
    expect(old?.pid).toBe(1234);
    expect(old?.version).toBeUndefined();
    // removePid still matches the JSON form
    removePid(dir, 1234);
    expect(existsSync(pidPath(dir))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("start: the staged protocol (W3-M)", () => {
  /** A staged program's parts as start sees them: the journal recovery and the program's end. */
  const fakeStaged = (calls: string[]) =>
    ({
      initialize: async () => {
        calls.push("recover");
      },
      dispose: async () => {
        calls.push("dispose");
      },
    }) as unknown as StagedDevice;

  it("start always serves the protocol 10 program", async () => {
    writeCredential(dir, cred);
    const calls: string[] = [];
    const conn: Connection = { done: Promise.resolve(0), drain: () => {}, stop: () => {} };
    const code = await start({
      stateDir: dir,
      out: () => {},
      err: () => {},
      proc: Object.assign(new EventEmitter(), { pid: 4260 }) as never,
      createStaged: () => {
        calls.push("staged");
        return fakeStaged(calls);
      },
      connectStaged: () => {
        calls.push("connectStaged");
        return conn;
      },
    });
    expect(code).toBe(0);
    // the connection ended for good: the program's end stops every service, host ones included
    expect(calls).toEqual(["staged", "recover", "connectStaged", "dispose"]);
  });

  it("without the program's parts in the build, start refuses (no other path)", async () => {
    writeCredential(dir, cred);
    const err: string[] = [];
    const code = await start({
      stateDir: dir,
      out: () => {},
      err: (l) => err.push(l),
    });
    expect(code).toBe(1);
    expect(err[0]).toContain("no execution backend");
  });

  it("builds the program's parts, recovers the journal and maps signals", async () => {
    writeCredential(dir, cred);
    const proc = Object.assign(new EventEmitter(), { pid: 4261 });
    const calls: string[] = [];
    let finish!: (code: number) => void;
    const conn: Connection = {
      done: new Promise<number>((r) => {
        finish = r;
      }),
      drain: () => calls.push("drain"),
      stop: () => {
        calls.push("stop");
        finish(0);
      },
    };
    const p = start({
      stateDir: dir,
      out: () => {},
      err: () => {},
      proc: proc as never,
      createStaged: (c) => {
        expect(c.deviceId).toBe("e1");
        calls.push("staged");
        return fakeStaged(calls);
      },
      connectStaged: (_device, opts) => {
        calls.push("connectStaged");
        // the credential is read again at each reconnect (a new login discards the old state)
        expect(opts?.credential?.()?.credential).toBe("cap_dev_a");
        return conn;
      },
    });
    await vi.waitFor(() => expect(calls).toContain("connectStaged"));
    proc.emit("SIGUSR2");
    proc.emit("SIGTERM");
    expect(await p).toBe(0);
    expect(calls).toEqual(["staged", "recover", "connectStaged", "drain", "stop", "dispose"]);
    expect(existsSync(pidPath(dir))).toBe(false);
  });

  it("a stop before the staged program connected disposes what it built (M-5)", async () => {
    writeCredential(dir, cred);
    const proc = Object.assign(new EventEmitter(), { pid: 4262 });
    const calls: string[] = [];
    const code = await start({
      stateDir: dir,
      out: () => {},
      err: () => {},
      proc: proc as never,
      createStaged: () => {
        proc.emit("SIGTERM");
        return {
          ...fakeStaged(calls),
          dispose: async () => {
            calls.push("dispose");
          },
        } as unknown as StagedDevice;
      },
      connectStaged: () => {
        throw new Error("must not connect");
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["recover", "dispose"]);
  });
});

describe("start: the control socket", () => {
  it("the socket exists while serving, answers live status, and is removed after stop", async () => {
    writeCredential(dir, cred);
    const proc = Object.assign(new EventEmitter(), { pid: 4270 });
    const calls: string[] = [];
    let finish!: (code: number) => void;
    let onState: ((s: { connection: "online" | "offline"; reason?: string }) => void) | undefined;
    const conn: Connection = {
      done: new Promise<number>((r) => {
        finish = r;
      }),
      drain: () => calls.push("drain"),
      stop: () => {
        calls.push("stop");
        finish(0);
      },
    };
    const errs: string[] = [];
    const p = start({
      stateDir: dir,
      out: () => {},
      err: (l) => errs.push(l),
      proc: proc as never,
      // stderr must stay empty: the host's own OS sandbox (absent on CI's Linux runner) is no input
      sandboxAvailable: () => ({ ok: true }),
      createStaged: () => stagedParts(),
      connectStaged: (_device, opts) => {
        onState = opts?.onState;
        calls.push("connectStaged");
        return conn;
      },
    });
    await vi.waitFor(() => expect(calls).toContain("connectStaged"));
    expect(existsSync(controlSocketPath(dir))).toBe(true);
    expect(await queryControl(dir, "status")).toMatchObject({
      pid: 4270,
      deviceId: "e1",
      orgId: "o",
      url: "http://x.test",
      connection: "starting",
    });
    onState?.({ connection: "offline", reason: "Cannot reach x.test." });
    expect(await queryControl(dir, "status")).toMatchObject({
      connection: "offline",
      offlineReason: "Cannot reach x.test.",
    });
    onState?.({ connection: "online" });
    const live = (await queryControl(dir, "status")) as Record<string, unknown>;
    expect(live.connection).toBe("online");
    expect(live).not.toHaveProperty("offlineReason");
    expect(JSON.stringify(live)).not.toContain("cap_dev_a");
    expect(await queryControl(dir, "running")).toEqual([]);
    expect(await queryControl(dir, "drain")).toBeNull();
    expect(await queryControl(dir, "status")).toMatchObject({ connection: "draining" });
    expect(await queryControl(dir, "stop")).toBeNull();
    expect(await p).toBe(0);
    expect(calls).toEqual(["connectStaged", "drain", "stop"]);
    expect(existsSync(controlSocketPath(dir))).toBe(false);
    expect(errs).toEqual([]);
  });

  it("a control socket that cannot be made leaves the program serving", async () => {
    writeCredential(dir, cred);
    chmodSync(m, 0o755);
    const errs: string[] = [];
    const code = await start({
      stateDir: dir,
      out: () => {},
      err: (l) => errs.push(l),
      proc: Object.assign(new EventEmitter(), { pid: 4271 }) as never,
      createStaged: () => stagedParts(),
      connectStaged: () => ({ done: Promise.resolve(0), drain: () => {}, stop: () => {} }),
    });
    expect(code).toBe(0);
    expect(errs.join("\n")).toContain("control socket unavailable");
    expect(existsSync(controlSocketPath(dir))).toBe(false);
  });
});

describe("start: keep-awake in the live status", () => {
  it("status shows keepAwake and lastWakeAt", async () => {
    writeCredential(dir, cred);
    const proc = Object.assign(new EventEmitter(), { pid: 4280 });
    const running = new RunningOperations();
    const spawned: { args: string[]; killed: boolean }[] = [];
    const spawn = ((_command: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        killed: false,
        kill() {
          this.killed = true;
          entry.killed = true;
        },
      });
      const entry = { args, killed: false };
      spawned.push(entry);
      return child;
    }) as never;
    let wall = Date.UTC(2026, 10, 19);
    const mono = 0;
    const wake = new WakeDetector({ now: () => wall, monotonic: () => mono });
    const calls: string[] = [];
    let finish!: (code: number) => void;
    const conn: Connection = {
      done: new Promise<number>((r) => {
        finish = r;
      }),
      drain: () => {},
      stop: () => finish(0),
    };
    let applySettings: ((s: { keepAwake: "off" | "while-busy" | "connected" }) => void) | undefined;
    const staged = {
      ...stagedParts(calls),
      owner: { running, log: new CommandLog(dir) },
    } as unknown as StagedDevice;
    const p = start({
      stateDir: dir,
      out: () => {},
      err: () => {},
      proc: proc as never,
      service: { home: dir, platform: "darwin" },
      createStaged: () => staged,
      connectStaged: (_device, opts) => {
        calls.push("connectStaged");
        applySettings = opts?.onSettings;
        return conn;
      },
      keepAwakeSpawn: spawn,
      wake,
      tickMs: 5,
    });
    await vi.waitFor(() => expect(calls).toContain("connectStaged"));
    expect(await queryControl(dir, "status")).toMatchObject({
      keepAwake: { mode: "while-busy", held: false },
    });
    running.begin(
      { tag: "t", conversationId: "c", accountId: "a", isolation: "full", startedAt: "x" },
      "op1",
    );
    expect(await queryControl(dir, "status")).toMatchObject({
      keepAwake: { mode: "while-busy", held: true },
    });
    expect(spawned.map((s) => s.args)).toEqual([["-i", "-w", "4280"]]);
    running.endOperation("op1");
    expect(spawned[0]?.killed).toBe(true);
    wall += 60_000; // the computer slept for a minute: the monotonic clock did not move
    await vi.waitFor(async () =>
      expect(await queryControl(dir, "status")).toHaveProperty("lastWakeAt"),
    );
    const live = (await queryControl(dir, "status")) as { lastWakeAt: string };
    expect(live.lastWakeAt).toBe(new Date(wall).toISOString());
    expect(readFileSync(join(dir, "commands.log"), "utf8")).toContain('"op":"wake"');
    // the deployment's settings frame: keep awake while connected applies at once
    applySettings?.({ keepAwake: "off" });
    expect(await queryControl(dir, "status")).toMatchObject({ keepAwake: { mode: "off" } });
    expect(await queryControl(dir, "stop")).toBeNull();
    expect(await p).toBe(0);
  });
});

describe("start: two connections on one machine", () => {
  it("two runners each hold their own keep-awake assertion, pid file and control socket", async () => {
    const dirs = { a: connectionDir(m, "dev-a"), b: connectionDir(m, "dev-b") };
    const runners = Object.entries(dirs).map(([key, d], i) => {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      writeCredential(d, { ...cred, deviceId: `dev-${key}` });
      const running = new RunningOperations();
      const spawned: string[][] = [];
      const spawn = ((_c: string, args: string[]) => {
        spawned.push(args);
        return Object.assign(new EventEmitter(), { kill() {} });
      }) as never;
      const calls: string[] = [];
      let finish!: (code: number) => void;
      const conn: Connection = {
        done: new Promise<number>((r) => {
          finish = r;
        }),
        drain: () => {},
        stop: () => finish(0),
      };
      const pid = 4300 + i;
      const p = start({
        stateDir: d,
        out: () => {},
        err: () => {},
        proc: Object.assign(new EventEmitter(), { pid }) as never,
        service: { home: m, platform: "darwin" },
        createStaged: () =>
          ({
            ...stagedParts(calls),
            owner: { running, log: new CommandLog(d) },
          }) as unknown as StagedDevice,
        connectStaged: () => {
          calls.push("connectStaged");
          return conn;
        },
        keepAwakeSpawn: spawn,
        tickMs: 5,
      });
      return { d, running, spawned, calls, p, pid };
    });
    for (const r of runners) await vi.waitFor(() => expect(r.calls).toContain("connectStaged"));
    for (const r of runners) {
      expect(existsSync(pidPath(r.d))).toBe(true);
      expect(await queryControl(r.d, "status")).toMatchObject({ pid: r.pid });
    }
    expect(controlSocketPath(dirs.a)).not.toBe(controlSocketPath(dirs.b));
    // only the busy runner holds an assertion
    runners[0]?.running.begin(
      { tag: "t", conversationId: "c", accountId: "a", isolation: "full", startedAt: "x" },
      "op1",
    );
    expect(await queryControl(dirs.a, "status")).toMatchObject({ keepAwake: { held: true } });
    expect(await queryControl(dirs.b, "status")).toMatchObject({ keepAwake: { held: false } });
    expect(runners[0]?.spawned).toEqual([["-i", "-w", "4300"]]);
    expect(runners[1]?.spawned).toEqual([]);
    for (const r of runners) {
      expect(await queryControl(r.d, "stop")).toBeNull();
      expect(await r.p).toBe(0);
    }
  });
});

describe("runs: reconciliation before dispatch", () => {
  const opsTarget = () => ({ machineDir: m, deviceId: "e1" });
  const record = () => readOperations(m, "e1") as OperationRecord;
  const crashedRun = { id: "old", pid: 2 ** 22 + 9, bootId: "b", startedAt: "t", state: "running" };
  const seed = (r: Omit<OperationRecord, "revision">) =>
    updateOperations(m, "e1", () => ({ revision: 0, ...r }) as OperationRecord);
  const serve = (over: Partial<Parameters<typeof start>[0]> = {}) => {
    const seen: { phase: string; record: OperationRecord | string }[] = [];
    let launched = 0;
    const err: string[] = [];
    const p = start({
      stateDir: dir,
      out: () => {},
      err: (l) => err.push(l),
      env: {},
      proc: Object.assign(new EventEmitter(), { pid: 4700 }) as never,
      createStaged: () =>
        ({
          initialize: async () => {
            seen.push({ phase: "recover", record: readOperations(m, "e1") });
          },
          dispose: async () => {},
          launch: () => launched++,
        }) as unknown as StagedDevice,
      connectStaged: (_d, opts) => {
        seen.push({
          phase: opts?.settleOnly ? "settle" : "ready",
          record: readOperations(m, "e1"),
        });
        return { done: Promise.resolve(0), drain: () => {}, stop: () => {} };
      },
      ...over,
    });
    return { p, seen, err, launched: () => launched };
  };

  it.each([
    { platform: "darwin", managed: true, ms: 18000 },
    { platform: "linux", managed: true, ms: 85000 },
    { platform: "darwin", managed: false, ms: 90000 },
    { platform: "linux", managed: false, ms: 90000 },
  ] as const)(
    "leaves an unfinished run unconfirmed at SIGTERM ($platform, managed=$managed)",
    async ({ platform, managed, ms }) => {
      writeCredential(dir, cred);
      const exit = vi.fn();
      const proc = Object.assign(new EventEmitter(), { pid: 4700, exit });
      let release!: (value: number) => void;
      const done = new Promise<number>((resolve) => {
        release = resolve;
      });
      const stop = vi.fn();
      const env =
        platform === "darwin"
          ? { XPC_SERVICE_NAME: "top.capybara.device.e1" }
          : { INVOCATION_ID: "unit", SYSTEMD_EXEC_PID: "4700" };
      const s = serve({
        env: managed ? env : {},
        service: { home: root, platform },
        proc: proc as never,
        connectStaged: () => ({ done, stop, drain: () => {} }),
      });
      await vi.waitFor(() => expect(record().run?.state).toBe("running"));
      vi.useFakeTimers();
      try {
        proc.emit("SIGTERM");
        vi.advanceTimersByTime(ms - 1);
        expect(exit).not.toHaveBeenCalled();
        proc.emit("SIGTERM");
        vi.advanceTimersByTime(1);
        if (managed) expect(exit).toHaveBeenCalledExactlyOnceWith(1);
        else expect(exit).not.toHaveBeenCalled();
        expect(record().run?.state).toBe("running");
      } finally {
        vi.useRealTimers();
        release(0);
        await s.p;
      }
    },
  );

  it("recovers a failed managed run once without restarting into a pending logout loop", async () => {
    writeCredential(dir, cred);
    const pin = pinCredential(dir) as CredentialPin;
    seed({ run: crashedRun as RunRecord, logout: { id: "l", pin, phase: "pending" } });
    const store = new Placements(deviceDir(m, "e1"));
    const service = "test.echo";
    store.install(service, { placementId: "p", generation: 1 }, "digest", "entry");
    store.reserve({ service, placementId: "p", treeId: "missing" });
    const s = serve({
      env: { INVOCATION_ID: "unit", SYSTEMD_EXEC_PID: "4700" },
      service: { home: root, platform: "linux" },
    });
    expect(await s.p).toBe(0);
    expect(s.seen.map((x) => x.phase)).toEqual(["recover"]);
    expect(record().run?.state).toBe("reconciled");
    expect(record().logout?.phase).toBe("pending");
    expect(s.err.join(" ")).toContain("missing local stop receipt");
  });

  it("start reconciles a crashed run before ready", async () => {
    writeCredential(dir, cred);
    seed({ run: crashedRun as RunRecord });
    const s = serve();
    expect(await s.p).toBe(0);
    expect(s.seen.map((x) => x.phase)).toEqual(["recover", "ready"]);
    // marked crashed before recovery; reconciled, then a new run, before the session is ready
    const recovering = s.seen[0]?.record as OperationRecord;
    expect(recovering.run?.state).toBe("crashed");
    const ready = s.seen[1]?.record as OperationRecord;
    expect(ready.run?.state).toBe("running");
    expect(ready.run?.id).not.toBe("old");
    expect(ready.revision).toBe(4);
    expect(s.launched()).toBe(0);
    expect(record().run?.state).toBe("stopped");
  });

  it("start settles only while logout or re-login is open", async () => {
    writeCredential(dir, cred);
    const pin = { deviceId: "e1", deployment: cred.url, orgId: "o", ino: 1, sha256: "x" };
    for (const open of [
      { logout: { id: "l", pin, phase: "pending" as const } },
      { relogin: reloginRecord("r", pin) },
    ]) {
      rmSync(operationsPath(m, "e1"), { force: true });
      seed(open);
      const direct = serve();
      expect(await direct.p).toBe(1);
      expect(direct.seen.map((x) => x.phase)).toEqual(["recover", "settle"]);
      expect(direct.err.join("\n")).toContain("capybara-device logout");
      expect(record().run?.state).not.toBe("running");
      // under its service manager the refusal is a deliberate exit: no restart loop
      const managed = serve({ env: { XPC_SERVICE_NAME: "top.capybara.device.e1" } });
      expect(await managed.p).toBe(0);
      expect(managed.seen.at(-1)?.phase).toBe("settle");
    }
  });

  it.each(["plain", "revoked", "aaa.broken", "zzz.broken"])(
    "does not start a settlement session for an exited host with missing proof (%s)",
    async (mode) => {
      writeCredential(dir, cred);
      const pin = pinCredential(dir) as CredentialPin;
      seed({
        logout: {
          id: "l",
          pin,
          phase: "pending",
          ...(mode === "revoked" && { forget: "revoked" as const }),
        },
      });
      const service = "ext.agents";
      const store = new Placements(deviceDir(m, "e1"));
      store.install(service, { placementId: "p", generation: 1 }, "digest", "entry");
      store.reserve({ service, placementId: "p", treeId: "owed" });
      if (mode.endsWith(".broken"))
        writeFileSync(join(deviceDir(m, "e1"), "placements", `${mode}.json`), "{");
      const s = serve();
      expect(await s.p).toBe(1);
      expect(s.seen.map((x) => x.phase)).toEqual(["recover"]);
      expect(s.err.join("\n")).toContain("missing local stop receipt");
      expect(s.err.join(" ").includes("logout --cancel -c e1")).toBe(mode !== "revoked");
      expect(s.launched()).toBe(0);
    },
  );

  it("a record-less connection is reconciled", async () => {
    writeCredential(dir, cred);
    writeFileSync(join(dir, "operation-journal-v9-x.json"), "{}");
    const s = serve();
    expect(await s.p).toBe(0);
    expect(s.seen[0]).toEqual({ phase: "recover", record: "absent" });
    const ready = s.seen[1]?.record as OperationRecord;
    // a reconciled run, then a new one
    expect(ready.revision).toBe(2);
    expect(ready.run?.state).toBe("running");
  });

  it("recovery failure dispatches nothing", async () => {
    writeCredential(dir, cred);
    seed({ run: crashedRun as RunRecord });
    const s = serve({
      createStaged: () =>
        ({
          initialize: async () => {
            throw new Error("journal unreadable");
          },
          dispose: async () => {},
        }) as unknown as StagedDevice,
    });
    expect(await s.p).toBe(1);
    expect(s.err.join("\n")).toContain("Cannot verify this device or recover its command journal");
    expect(s.seen).toEqual([]);
    expect(record().run?.state).toBe("crashed");
  });

  it("finishRun keeps running on a cleanup failure", async () => {
    writeCredential(dir, cred);
    const s = serve({
      createStaged: () =>
        ({
          initialize: async () => {},
          dispose: async () => {
            throw new Error("sandbox disposal failed");
          },
        }) as unknown as StagedDevice,
    });
    await s.p;
    expect(record().run?.state).toBe("running");
    const owner = await acquireMutation(opsTarget());
    try {
      expect(readConfirmation(owner)).toBeUndefined();
    } finally {
      owner.release();
    }
  });

  it("confirmation needs settled stores", async () => {
    writeCredential(dir, cred);
    seed({ run: { ...crashedRun, state: "stopped" } as RunRecord });
    const store = new Placements(deviceDir(m, "e1"));
    store.install("svc", { placementId: "p", generation: 1 }, "digest", "entry");
    store.reserve({ service: "svc", placementId: "p", treeId: "t1" });
    const pin = pinCredential(dir) as CredentialPin;
    const inspected = inspectLogout(m, pin, readOperations(m, "e1"));
    expect(inspected.outstanding.length).toBeGreaterThan(0);
    const owner = await acquireMutation(opsTarget());
    try {
      expect(readConfirmation(owner)).toBeUndefined();
    } finally {
      owner.release();
    }
  });

  it("no record and no stores is first use", async () => {
    writeCredential(dir, cred);
    const owner = await acquireMutation(opsTarget());
    try {
      expect(readConfirmation(owner)).toEqual({ unused: true });
    } finally {
      owner.release();
    }
  });

  it("owed items survive a crash at each write", () => {
    const store = () => new Placements(deviceDir(m, "e1"));
    store().install("svc", { placementId: "p", generation: 1 }, "digest", "entry");
    const owed: Array<[string, () => void, () => boolean]> = [
      [
        "pending stop",
        () => store().fence({ service: "svc", placementId: "p", treeId: "t1" }),
        () => store().read("svc")?.stopping.includes("t1") === true,
      ],
      [
        "receipt",
        () => new ConsentStore(dir).initialize(true, false),
        () => new ConsentStore(dir).exists(),
      ],
      [
        "operation record",
        () =>
          updateOperations(m, "e1", (r) => ({
            ...(r ?? { revision: 0 }),
            relogin: reloginRecord("x", {
              deviceId: "e1",
              deployment: cred.url,
              orgId: "o",
              ino: 1,
              sha256: "x",
            }),
          })),
        () => (readOperations(m, "e1") as OperationRecord).relogin !== undefined,
      ],
    ];
    for (const [name, write, present] of owed) {
      for (const at of ["before rename", "after rename", "none"] as const) {
        setFsForTest({
          renameSync: (from, to) => {
            if (at === "before rename") throw new Error(`crash ${name}`);
            renameSync(from, to);
            if (at === "after rename") throw new Error(`crash ${name}`);
          },
        });
        let acknowledged = false;
        try {
          write();
          acknowledged = true;
        } catch {
          // crashed: not acknowledged
        } finally {
          setFsForTest(undefined);
        }
        expect(acknowledged).toBe(at === "none");
        if (acknowledged) expect(present()).toBe(true);
      }
    }
  });
});
