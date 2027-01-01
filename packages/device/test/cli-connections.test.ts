import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { type LogoutDeps, logout } from "../src/commands/logout.js";
import { connectionDir, connectionLine, listConnections } from "../src/connections.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { digest } from "../src/exec/operation-types.js";
import {
  acquireMutation,
  ConnectionBusy,
  LockLost,
  lockPath,
  setOwnershipForTest,
} from "../src/logout-ownership.js";
import { type OperationRecord, readOperations, updateOperations } from "../src/operations.js";
import { writePid } from "../src/pid.js";
import { needsUninstall, pendingUninstallPath } from "../src/service/installed.js";
import { plistPath } from "../src/service/launchd.js";
import { unitPath, unitWantsLink } from "../src/service/systemd.js";
import { Placements } from "../src/services/placements.js";
import type { StagedDevice } from "../src/staged-device.js";
import {
  type Credential,
  credentialPath,
  deviceDir,
  readCredential,
  writeCredential,
} from "../src/state.js";

let home: string;
let out: string[];
let err: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "device-cli-conn-"));
  out = [];
  err = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const machine = () => join(home, ".capybara", "device");
const ps = () => ({ command: "node /x/bin/capybara-device.mjs start", started: new Date(0) });
const cred = (deviceId: string, host = "x.test"): Credential => ({
  url: `https://${host}`,
  connectUrl: `wss://${host}/device/connect`,
  credential: `cap_dev_${deviceId}`,
  orgId: "org-1",
  deviceId,
  dir: join(home, "work", deviceId),
  protocol: 10,
  reconnectGraceSeconds: 90,
  maxFrameBytes: 16_777_216,
});
const connect = (deviceId: string, host?: string) => {
  const d = connectionDir(machine(), deviceId);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  writeCredential(d, cred(deviceId, host));
  new ConsentStore(d).initialize(false, false);
  return d;
};
const run = (argv: string[], over: Parameters<typeof runCli>[1] = {}) =>
  runCli(argv, {
    env: {},
    home,
    platform: "linux",
    ps,
    stdinIsTTY: false,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    // a logout gives its credential up at the deployment: answered here, never on the network
    fetch: async () => new Response(null, { status: 204 }),
    ...over,
  });

describe("connection selection", () => {
  it("with one connection the selector is implied", async () => {
    connect("dev-a", "x.test");
    expect(await run(["services", "list"])).toBe(0);
    expect(out.join("\n")).not.toBe("");
  });

  it("with two and none given, a command refuses and lists both", async () => {
    connect("dev-a", "x.test");
    connect("dev-b", "y.test");
    for (const argv of [["services", "list"], ["stop"], ["drain"], ["service", "status"]]) {
      out.length = err.length = 0;
      expect(await run(argv)).toBe(1);
      for (const c of listConnections(machine()))
        expect(err.join("\n")).toContain(connectionLine(c));
    }
  });

  it("a selector by device id or host picks one; an unknown one exits 1", async () => {
    connect("dev-a", "x.test");
    connect("dev-b", "y.test");
    expect(await run(["status", "--json", "-c", "dev-b"])).toBe(0);
    expect(JSON.parse(out[0] ?? "").deviceId).toBe("dev-b");
    out.length = 0;
    expect(await run(["status", "--json", "--connection", "x.test"])).toBe(0);
    expect(JSON.parse(out[0] ?? "").deviceId).toBe("dev-a");
    expect(await run(["services", "list", "-c", "nope"])).toBe(1);
    expect(err.join("\n")).toContain("No connection matches");
  });

  it("on a Mac with a GUI session, outside-sandbox work from a terminal (ssh)", async () => {
    const d = connect("dev-a", "x.test");
    const mac = { platform: "darwin" as const, env: { LANG: "en_US.UTF-8" } };
    // no terminal to confirm on: nothing changes without --yes
    expect(await run(["outside-sandbox", "on"], mac)).toBe(1);
    expect(new ConsentStore(d).readFile().outsideSandbox).toBe(false);
    // a terminal: the person confirms
    expect(
      await run(["outside-sandbox", "on"], { ...mac, stdinIsTTY: true, ask: async () => "yes" }),
    ).toBe(0);
    expect(new ConsentStore(d).readFile().outsideSandbox).toBe(true);
    out.length = 0;
    expect(await run(["outside-sandbox", "status"], mac)).toBe(0);
    expect(out.join("\n")).toMatch(/^Outside the sandbox: on/);
  });

  it("every command without any connection exits 1", async () => {
    for (const argv of [["services", "list"], ["stop"], ["drain"], ["service", "status"]]) {
      expect(await run(argv)).toBe(1);
    }
  });

  it("start without any connection exits 0, and so does start -c of a logged-out connection", async () => {
    expect(await run(["start"])).toBe(0);
    expect(err.join("\n")).toContain("Not logged in");
    err.length = 0;
    const d = connect("dev-a");
    expect(await run(["start", "-c", "dev-zzz"])).toBe(0);
    expect(err.join("\n")).toContain("No connection dev-zzz on this machine; nothing to start.");
    // logged out: the credential is gone, the directory (consent) stays
    err.length = 0;
    rmSync(credentialPath(d));
    expect(await run(["start", "-c", "dev-a"])).toBe(0);
  });

  it("start refuses an ambiguous choice and a connection that cannot be read", async () => {
    connect("dev-a", "x.test");
    connect("dev-b", "y.test");
    expect(await run(["start"])).toBe(1);
    const broken = connectionDir(machine(), "dev-c");
    mkdirSync(broken, { recursive: true });
    writeFileSync(credentialPath(broken), "{not json", { mode: 0o600 });
    expect(await run(["start", "-c", "dev-c"])).toBe(1);
    expect(err.join("\n")).toContain("dev-c");
  });
});

const unit = "capybara-device@dev-a.service";
const stop = `systemctl --user stop ${unit}`;
const show = `systemctl --user show -p ActiveState --value ${unit}`;
const disable = `systemctl --user disable ${unit}`;

function registeredPair(platform: "darwin" | "linux") {
  const a = connect("dev-a");
  const b = connect("dev-b", "y.test");
  const mac = platform === "darwin";
  const register = (id: string) => {
    const file = mac ? plistPath(home, id) : unitWantsLink(home, id);
    mkdirSync(dirname(file), { recursive: true });
    if (mac) writeFileSync(file, id);
    else symlinkSync(unitPath(home), file);
    return file;
  };
  const target = register("dev-a");
  const sibling = register("dev-b");
  if (!mac) writeFileSync(unitPath(home), "unit");
  return {
    a,
    target,
    checkSibling() {
      expect(readFileSync(sibling, "utf8")).toBe(mac ? "dev-b" : "unit");
      expect(readCredential(b)).toEqual(cred("dev-b", "y.test"));
    },
  };
}

describe("logout -c", () => {
  it("stops its runner and removes only its credential, keeping dev-b and its own consent", async () => {
    const a = connect("dev-a", "x.test");
    const b = connect("dev-b", "y.test");
    writePid(a, 999_101);
    const alive = new Set([999_101]);
    const sent: Array<[number, string | number | undefined]> = [];
    const kill = ((pid: number, sig?: string | number) => {
      sent.push([pid, sig]);
      if (!alive.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      if (sig === "SIGTERM") alive.delete(pid);
      return true;
    }) as typeof process.kill;
    expect(await run(["logout", "-c", "dev-a"], { kill })).toBe(0);
    expect(sent).toContainEqual([999_101, "SIGTERM"]);
    expect(readCredential(a)).toBeUndefined();
    expect(new ConsentStore(a).exists()).toBe(true);
    expect(readCredential(b)?.deviceId).toBe("dev-b");
  });

  it("removes the connection's login service first", async () => {
    const a = connect("dev-a");
    const unitDir = join(home, ".config", "systemd", "user");
    mkdirSync(join(unitDir, "default.target.wants"), { recursive: true });
    writeFileSync(join(unitDir, "capybara-device@.service"), "unit");
    writeFileSync(join(unitDir, "default.target.wants", "capybara-device@dev-a.service"), "");
    const ran: string[] = [];
    const runSystem = ((cmd: string, args: string[]) => {
      ran.push([cmd, ...args].join(" "));
      return args.includes("ActiveState") ? "inactive\n" : "";
    }) as never;
    expect(await run(["logout"], { runSystem, sleep: async () => {} })).toBe(0);
    expect(ran.some((c) => c.includes("disable") && c.includes("capybara-device@dev-a"))).toBe(
      true,
    );
    expect(readCredential(a)).toBeUndefined();
  });

  it.each([
    ["darwin", "loaded"],
    ["darwin", "bootout failed"],
    ["darwin", "query failed"],
    ["darwin", "wrong label"],
    ["darwin", "removed"],
    ["linux", "active"],
    ["linux", "query failed"],
    ["linux", "deactivating"],
    ["linux", "activating"],
    ["linux", "failed"],
    ["linux", "unknown"],
    ["linux", "removed"],
  ] as const)("%s logout with service state %s", async (platform, scenario) => {
    const { a, target, checkSibling } = registeredPair(platform);
    const mac = platform === "darwin";
    const giveUps: string[] = [];
    const attempt = async (state: string) => {
      const calls: string[] = [];
      const code = await run(["logout", "-c", "dev-a"], {
        platform,
        sleep: async () => {},
        runSystem(cmd, args) {
          calls.push([cmd, ...args].join(" "));
          if (args[0] === "bootout" && state === "bootout failed") throw new Error("denied");
          if (args[0] === "print" || args.includes("ActiveState")) {
            if (state === "query failed") throw new Error("manager unavailable");
            if (!mac) return state === "removed" ? "inactive\n" : state;
            if (state === "removed" || state === "wrong label") {
              const id = state === "removed" ? "dev-a" : "dev-b";
              throw Object.assign(new Error("not found"), {
                status: 113,
                stderr: `Could not find service "top.capybara.device.${id}" in domain`,
              });
            }
            return "state = running";
          }
          return "";
        },
        fetch: async (url) => {
          calls.push("give-up");
          giveUps.push(String(url));
          return new Response(null, { status: 204 });
        },
      });
      const service = `gui/${process.getuid?.() ?? 501}/top.capybara.device.dev-a`;
      const expected = mac
        ? [`launchctl bootout ${service}`, `launchctl print ${service}`]
        : [stop, show];
      expect(calls.slice(0, 2)).toEqual(expected);
      if (!mac) expect(calls.includes(disable)).toBe(state === "removed");
      if (state === "removed") expect(calls.at(-1)).toBe("give-up");
      expect(calls.join("\n")).not.toContain("dev-b");
      checkSibling();
      return code;
    };
    if (scenario !== "removed") {
      expect(await attempt(scenario)).toBe(1);
      expect(existsSync(target)).toBe(true);
      expect(readCredential(a)).toEqual(cred("dev-a"));
      expect(giveUps).toEqual([]);
      expect(out.join("\n")).not.toMatch(/Removed the capybara-device|Logged out/);
    }
    expect(await attempt("removed")).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(readCredential(a)).toBeUndefined();
    expect(giveUps).toEqual(["https://x.test/api/v1/device/logout"]);
  });

  it.each([
    ["logout", "before", "active"],
    ["logout", "after", "unknown"],
    ["service uninstall", "before", "unknown"],
    ["service uninstall", "after", "active"],
  ] as const)(
    "rechecks %s after disable fails %s unlink with %s on retry",
    async (first, when, retry) => {
      const { a, target, checkSibling } = registeredPair("linux");
      const giveUps: string[] = [];
      let discoverableAtFailure = false;
      const attempt = async (argv: string[], state: string) => {
        const calls: string[] = [];
        const code = await run([...argv, "-c", "dev-a"], {
          sleep: async () => {},
          runSystem(cmd, args) {
            const call = [cmd, ...args].join(" ");
            calls.push(call);
            if (call === show) return state === "initial" ? "inactive" : state;
            if (args.includes("disable") && state === "initial") {
              if (when === "after") rmSync(target);
              // Even an interruption before the CLI handles this failure must leave a retry path.
              discoverableAtFailure = needsUninstall(home, "linux", "dev-a");
              throw new Error("disable failed");
            }
            return "";
          },
          fetch: async (url) => {
            giveUps.push(String(url));
            return new Response(null, { status: 204 });
          },
        });
        checkSibling();
        return { code, calls };
      };
      expect(await attempt(first.split(" "), "initial")).toEqual({
        code: 1,
        calls: [stop, show, disable],
      });
      expect(discoverableAtFailure).toBe(true);
      expect(existsSync(target)).toBe(when === "before");
      expect(await attempt(["logout"], retry)).toEqual({ code: 1, calls: [stop, show] });
      expect(existsSync(target)).toBe(when === "before");
      expect(readCredential(a)).toEqual(cred("dev-a"));
      expect(giveUps).toEqual([]);
      expect((await attempt(["logout"], "inactive")).code).toBe(0);
      expect(giveUps).toEqual(["https://x.test/api/v1/device/logout"]);
      expect(existsSync(target)).toBe(false);
      expect(needsUninstall(home, "linux", "dev-a")).toBe(false);
    },
  );

  it("logout keeps an unreadable credential", async () => {
    connect("dev-a", "x.test");
    connect("dev-b", "y.test");
    const broken = connectionDir(machine(), "dev-c");
    mkdirSync(broken, { recursive: true });
    writeFileSync(credentialPath(broken), "{not json", { mode: 0o600 });
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response(null, { status: 204 });
    };
    expect(await run(["logout", "-c", "dev-c"], { fetch })).toBe(1);
    expect(calls).toBe(0);
    expect(readFileSync(credentialPath(broken), "utf8")).toBe("{not json");
    expect(listConnections(machine())).toHaveLength(2);
  });
});

describe("logout -c of every unreadable shape", () => {
  it("logout keeps a dangling symlink", async () => {
    connect("dev-b", "y.test");
    const broken = connectionDir(machine(), "dev-c");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "commands.log"), "");
    symlinkSync(join(home, "nowhere.json"), credentialPath(broken));
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response(null, { status: 204 });
    };
    expect(await run(["logout", "-c", "dev-c"], { fetch })).toBe(1);
    expect(calls).toBe(0);
    expect(lstatSync(credentialPath(broken)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(broken, "commands.log"))).toBe(true);
  });

  it("a directory at credential.json is reported with exit 1, never a crash", async () => {
    const broken = connectionDir(machine(), "dev-c");
    mkdirSync(credentialPath(broken), { recursive: true });
    expect(await run(["logout", "-c", "dev-c"])).toBe(1);
    expect(err.join("\n")).toContain("dev-c");
    expect(lstatSync(credentialPath(broken)).isDirectory()).toBe(true);
  });
});

describe("the old login service's plain start", () => {
  const started: string[] = [];
  const createStaged = (() => {
    started.push("staged");
    throw new Error("must not start");
  }) as never;

  it("launchd top.capybara.device: exits 0, names the upgrade step, starts nothing", async () => {
    started.length = 0;
    connect("dev-a");
    const env = { XPC_SERVICE_NAME: "top.capybara.device" };
    expect(await run(["start"], { env, platform: "darwin", createStaged })).toBe(0);
    const text = err.join("\n");
    expect(text).toContain("service uninstall");
    expect(text).toContain("service install -c <deviceId>");
    expect(started).toEqual([]);
  });

  it("systemd capybara-device.service (INVOCATION_ID, no -c): exits 0 and starts nothing", async () => {
    started.length = 0;
    connect("dev-a");
    const env = { INVOCATION_ID: "abc" };
    expect(await run(["start"], { env, createStaged })).toBe(0);
    expect(err.join("\n")).toContain("capybara-device.service");
    expect(started).toEqual([]);
  });

  it("a per-connection service (-c) and a person's plain start are not affected", async () => {
    connect("dev-a", "x.test");
    connect("dev-b", "y.test");
    const env = { INVOCATION_ID: "abc" };
    expect(await run(["start", "-c", "dev-zzz"], { env })).toBe(0);
    expect(err.join("\n")).toContain("No connection dev-zzz on this machine");
    expect(err.join("\n")).not.toContain("old layout");
    err.length = 0;
    // a person, two connections: still the ambiguous choice, exit 1
    expect(await run(["start"])).toBe(1);
    expect(err.join("\n")).not.toContain("old layout");
  });
});

it("keeps an orphan plist when launchd becomes unreachable after reporting the job loaded", async () => {
  const { a, target, checkSibling } = registeredPair("darwin");
  rmSync(credentialPath(a));
  const service = `gui/${process.getuid?.() ?? 501}/top.capybara.device.dev-a`;
  const calls: string[] = [];
  let prints = 0;
  const uninstall = () =>
    run(["service", "uninstall", "-c", "dev-a"], {
      platform: "darwin",
      sleep: async () => {},
      runSystem(cmd, args) {
        calls.push([cmd, ...args].join(" "));
        if (args[0] === "bootout") throw new Error("bootout failed");
        if (++prints === 1) return "state = running";
        if (prints === 2) throw new Error("manager unavailable");
        throw Object.assign(new Error("missing"), {
          status: 113,
          stderr: 'Could not find service "top.capybara.device.dev-a" in domain',
        });
      },
    });
  expect(await uninstall()).toBe(1);
  expect(calls).toEqual([
    `launchctl bootout ${service}`,
    `launchctl print ${service}`,
    `launchctl print ${service}`,
  ]);
  expect(readFileSync(target, "utf8")).toBe("dev-a");
  expect(out.join("\n")).not.toMatch(/Removed|Stopped/);
  expect(await uninstall()).toBe(0);
  expect(calls.slice(3)).toEqual([`launchctl bootout ${service}`, `launchctl print ${service}`]);
  expect(existsSync(target)).toBe(false);
  checkSibling();
});

describe("systemd uninstall retries without a template", () => {
  const uninstall = (id: string) => ["service", "uninstall", "-c", id];
  const inactive = (_cmd: string, args: string[]) =>
    args.includes("ActiveState") ? "inactive" : "";
  async function leavePending() {
    const { a, target, checkSibling } = registeredPair("linux");
    const marker = pendingUninstallPath(home, "dev-a");
    expect(
      await run(uninstall("dev-a"), {
        runSystem(cmd, args) {
          if (args.includes("disable")) {
            rmSync(target);
            throw new Error("disable interrupted");
          }
          return inactive(cmd, args);
        },
      }),
    ).toBe(1);
    expect(existsSync(target)).toBe(false);
    checkSibling();
    expect(await run(uninstall("dev-b"), { runSystem: inactive })).toBe(0);
    expect(existsSync(unitPath(home))).toBe(false);
    expect(existsSync(marker)).toBe(true);
    return { a, marker };
  }

  it("keeps the first connection pending across a failed query after the last sibling uninstalls", async () => {
    const { a, marker } = await leavePending();
    const giveUps: string[] = [];
    const attempt = (available: boolean) =>
      run(["logout", "-c", "dev-a"], {
        runSystem(cmd, args) {
          if (args.includes("stop")) throw new Error("unit not loaded");
          if (args.includes("ActiveState") && !available) throw new Error("manager unavailable");
          return inactive(cmd, args);
        },
        fetch: async (url) => {
          giveUps.push(String(url));
          return new Response(null, { status: 204 });
        },
      });
    expect(await attempt(false)).toBe(1);
    expect(existsSync(marker)).toBe(true);
    expect(readCredential(a)).toEqual(cred("dev-a"));
    expect(giveUps).toEqual([]);
    expect(await attempt(true)).toBe(0);
    expect(giveUps).toEqual(["https://x.test/api/v1/device/logout"]);
    expect(existsSync(marker)).toBe(false);
    expect(readCredential(a)).toBeUndefined();
  });

  it("accepts the exact ID of a credentialless connection with only a pending marker", async () => {
    const { a, marker } = await leavePending();
    rmSync(credentialPath(a));
    const calls: string[] = [];
    const retry = (id: string) =>
      run(uninstall(id), {
        runSystem(cmd, args) {
          calls.push([cmd, ...args].join(" "));
          return inactive(cmd, args);
        },
      });
    expect(await retry("dev-c")).toBe(1);
    expect(calls).toEqual([]);
    expect(existsSync(marker)).toBe(true);
    expect(await retry("dev-a")).toBe(0);
    expect(calls).toEqual([stop, show, "systemctl --user daemon-reload"]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(unitPath(home))).toBe(false);
  });

  it.each(["failure", "success", "overlap"])(
    "preserves retry evidence through reinstall (%s)",
    async (mode) => {
      const { marker } = await leavePending();
      const other = pendingUninstallPath(home, "dev-b");
      writeFileSync(other, "sibling");
      const code = await run(["service", "install", "-c", "dev-a"], {
        runSystem(_cmd, args) {
          if (args.includes("restart")) {
            if (mode === "failure") throw new Error("restart failed");
            if (mode === "overlap") {
              // A second uninstall replaces the marker and unlinks before restart returns.
              rmSync(marker);
              writeFileSync(marker, "newer");
              rmSync(unitWantsLink(home, "dev-a"));
            }
          }
          return "";
        },
      });
      expect(code).toBe(mode === "failure" ? 1 : 0);
      expect(readFileSync(marker, "utf8")).toBe(mode === "overlap" ? "newer" : "");
      expect(needsUninstall(home, "linux", "dev-a")).toBe(true);
      expect(await run(uninstall("dev-a"), { runSystem: inactive })).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(other, "utf8")).toBe("sibling");
    },
  );
});

describe.each(["darwin", "linux"] as const)("%s standalone service uninstall", (platform) => {
  it.each(["missing", "present", "corrupt", "directory", "symlink"])(
    "manager unavailable with %s credential",
    async (shape) => {
      const { a, target, checkSibling } = registeredPair(platform);
      const file = credentialPath(a);
      if (shape !== "present") rmSync(file);
      if (shape === "corrupt") writeFileSync(file, "{");
      if (shape === "directory") mkdirSync(file);
      if (shape === "symlink") symlinkSync(join(home, "missing"), file);
      writePid(a, 999101);
      const effects: string[] = [];
      const code = await run(["service", "uninstall", "-c", "dev-a"], {
        platform,
        sleep: async () => {},
        runSystem() {
          throw new Error("manager unavailable");
        },
        kill: (() => {
          effects.push("signal");
          return true;
        }) as typeof process.kill,
        fetch: async () => {
          effects.push("fetch");
          return new Response(null, { status: 204 });
        },
      });
      expect(effects).toEqual([]);
      checkSibling();
      expect(code).toBe(shape === "missing" ? 0 : 1);
      expect(existsSync(target)).toBe(shape !== "missing");
      if (shape === "missing") {
        expect(err.join("\n")).toMatch(/could not confirm|unconfirmed/i);
        expect(out.join("\n")).not.toMatch(/stopped/i);
      } else expect(lstatSync(file)).toBeDefined();
    },
  );

  it.each(["logout", "service uninstall"])(
    "does not downgrade %s when the credential disappears during stop",
    async (command) => {
      const { a, target, checkSibling } = registeredPair(platform);
      const code = await run([...command.split(" "), "-c", "dev-a"], {
        platform,
        sleep: async () => {},
        runSystem() {
          rmSync(credentialPath(a), { force: true });
          throw new Error("manager unavailable");
        },
      });
      expect(code).toBe(1);
      expect(existsSync(target)).toBe(true);
      checkSibling();
    },
  );

  it("rechecks an absent credential before removing an orphan", async () => {
    const { a, target, checkSibling } = registeredPair(platform);
    rmSync(credentialPath(a));
    const code = await run(["service", "uninstall", "-c", "dev-a"], {
      platform,
      sleep: async () => {},
      runSystem() {
        writeCredential(a, cred("dev-a"));
        throw new Error("manager unavailable");
      },
    });
    expect(code).toBe(1);
    expect(existsSync(target)).toBe(true);
    expect(readCredential(a)).toEqual(cred("dev-a"));
    checkSibling();
  });

  it("can repeat uninstall when the manager confirms the service is already gone", async () => {
    const { a, target, checkSibling } = registeredPair(platform);
    const calls: string[] = [];
    const uninstall = () =>
      run(["service", "uninstall", "-c", "dev-a"], {
        platform,
        sleep: async () => {},
        runSystem(cmd, args) {
          calls.push([cmd, ...args].join(" "));
          if (args.includes("stop") || args.includes("bootout")) throw new Error("already gone");
          if (args.includes("ActiveState")) return "inactive";
          if (args[0] === "print")
            throw Object.assign(new Error("missing"), {
              status: 113,
              stderr: 'Could not find service "top.capybara.device.dev-a" in domain',
            });
          return "";
        },
      });
    expect(await uninstall()).toBe(0);
    expect(await uninstall()).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(readCredential(a)).toEqual(cred("dev-a"));
    if (platform === "linux") expect(calls.filter((call) => call === disable)).toHaveLength(1);
    checkSibling();
  });

  it("keeps an orphan registration while the manager still reports it running", async () => {
    const { a, target, checkSibling } = registeredPair(platform);
    rmSync(credentialPath(a));
    expect(
      await run(["service", "uninstall", "-c", "dev-a"], {
        platform,
        sleep: async () => {},
        runSystem: () => "active",
      }),
    ).toBe(1);
    expect(existsSync(target)).toBe(true);
    checkSibling();
  });
});

describe("service uninstall|status of a connection whose credential is gone", () => {
  const installUnit = (deviceId: string) => {
    const unitDir = join(home, ".config", "systemd", "user");
    mkdirSync(join(unitDir, "default.target.wants"), { recursive: true });
    writeFileSync(join(unitDir, "capybara-device@.service"), "unit");
    writeFileSync(join(unitDir, "default.target.wants", `capybara-device@${deviceId}.service`), "");
  };
  const ran: string[] = [];
  const runSystem = ((cmd: string, args: string[]) => {
    ran.push([cmd, ...args].join(" "));
    if (args.includes("is-active")) throw new Error("inactive");
    if (args.includes("ActiveState")) return "inactive\n";
    return "";
  }) as never;

  it("accepts the exact id of an installed service and removes it", async () => {
    ran.length = 0;
    connect("dev-b", "y.test");
    const gone = connect("dev-c", "z.test");
    rmSync(credentialPath(gone));
    installUnit("dev-c");
    // installed, not loaded: status reports it (exit 1 only because it is not running)
    await run(["service", "status", "-c", "dev-c"], { runSystem });
    expect(out.join("\n")).toContain("installed but not loaded");
    expect(err.join("\n")).not.toContain("No connection matches");
    expect(
      await run(["service", "uninstall", "-c", "dev-c"], { runSystem, sleep: async () => {} }),
    ).toBe(0);
    expect(ran.some((c) => c.includes("disable") && c.includes("capybara-device@dev-c"))).toBe(
      true,
    );
  });

  it("still refuses install, and an id without an installed service", async () => {
    connect("dev-b", "y.test");
    installUnit("dev-c");
    expect(await run(["service", "install", "-c", "dev-c"], { runSystem })).toBe(1);
    expect(await run(["service", "uninstall", "-c", "dev-d"], { runSystem })).toBe(1);
    expect(err.join("\n")).toContain("No connection matches");
  });
});

describe("logout ownership", () => {
  afterEach(() => setOwnershipForTest(undefined));
  const target = () => ({ machineDir: machine(), deviceId: "dev-a" });
  const holder = (h: { pid: number; bootId: string | null; startedAt: string | null }) => {
    const lock = lockPath(target(), "mutation");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify(h));
    return lock;
  };

  it("a held mutation lock refuses logout, service restart and start; a sibling proceeds", async () => {
    const a = connect("dev-a");
    connect("dev-b", "y.test");
    const owner = await acquireMutation(target());
    try {
      const effects: string[] = [];
      const over = {
        fetch: async () => {
          effects.push("fetch");
          return new Response(null, { status: 204 });
        },
        runSystem: ((cmd: string, args: string[]) => {
          effects.push([cmd, ...args].join(" "));
          return "";
        }) as never,
        kill: ((pid: number) => {
          effects.push(`kill ${pid}`);
          return true;
        }) as typeof process.kill,
        createStaged: () => {
          effects.push("staged");
          throw new Error("no");
        },
      };
      for (const argv of [["logout"], ["service", "restart"], ["start"]]) {
        err.length = 0;
        expect(await run([...argv, "-c", "dev-a"], over)).toBe(1);
        expect(err.join("\n")).toMatch(/Retry when it has finished/);
      }
      expect(effects).toEqual([]);
      expect(readCredential(a)).toEqual(cred("dev-a"));
      expect(existsSync(join(a, "pid"))).toBe(false);
      expect(await run(["logout", "-c", "dev-b"])).toBe(0);
    } finally {
      owner.release();
    }
  });

  it("a dead holder's lock is taken over", async () => {
    holder({ pid: 2 ** 22 + 17, bootId: null, startedAt: null });
    setOwnershipForTest({
      kill: (() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      }) as typeof process.kill,
    });
    (await acquireMutation(target())).release();
  });

  it("a previous boot's lock is taken over", async () => {
    setOwnershipForTest({ bootId: () => "boot-now" });
    holder({ pid: process.pid, bootId: "boot-before", startedAt: new Date().toISOString() });
    (await acquireMutation(target())).release();
  });

  it("a live holder is never taken over by age", async () => {
    const started = new Date();
    setOwnershipForTest({
      bootId: () => "boot-now",
      ps: () => ({ command: "capybara-device", started }),
      bootTime: () => started.getTime() - 3_600_000,
    });
    const lock = holder({ pid: process.pid, bootId: "boot-now", startedAt: started.toISOString() });
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(lock, hourAgo, hourAgo);
    await expect(acquireMutation(target())).rejects.toBeInstanceOf(ConnectionBusy);
  });

  it("a reused pid does not hold the lock", async () => {
    const recorded = new Date(Date.now() - 600_000);
    setOwnershipForTest({
      bootId: () => "boot-now",
      bootTime: () => recorded.getTime() - 3_600_000,
      // the pid now names a process that started later than the holder did
      ps: () => ({ command: "other", started: new Date() }),
    });
    holder({ pid: process.pid, bootId: "boot-now", startedAt: recorded.toISOString() });
    (await acquireMutation(target())).release();
  });

  it("a holder that lost its lock stops before writing", async () => {
    const owner = await acquireMutation(target());
    const lock = lockPath(target(), "mutation");
    renameSync(lock, `${lock}.aside`);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, bootId: null, startedAt: null }));
    expect(() => owner.update((r) => ({ ...(r ?? { revision: 0 }) }))).toThrow(LockLost);
    expect(readOperations(machine(), "dev-a")).toBe("absent");
  });

  it("acquireRuntime waits for the previous run's release, else throws ConnectionBusy", async () => {
    const first = await acquireMutation(target());
    const running = await first.acquireRuntime();
    first.release();
    const second = await acquireMutation(target());
    try {
      await expect(second.acquireRuntime(0)).rejects.toBeInstanceOf(ConnectionBusy);
      setOwnershipForTest({
        sleep: async () => {
          running.release();
        },
      });
      const next = await second.acquireRuntime(60_000);
      next.release();
    } finally {
      second.release();
    }
  });
});

describe("logout phases", () => {
  const secret = "cap_dev_dev-a";
  /** A fetch that records each give-up's credential; `answer` decides what it does. */
  const giveUps = (
    answer: () => Promise<Response> = async () => new Response(null, { status: 204 }),
  ) => {
    const sent: string[] = [];
    const fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)).credential);
      return answer();
    }) as typeof globalThis.fetch;
    return { sent, fetch };
  };
  const deps = (over: Partial<LogoutDeps> = {}): LogoutDeps => ({
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    home,
    platform: "linux",
    ps,
    sleep: async () => {},
    tickMs: 1,
    createStaged: () =>
      ({ initialize: async () => {}, dispose: async () => {} }) as unknown as StagedDevice,
    ...over,
  });
  const conn = () => ({ stateDir: connectionDir(machine(), "dev-a"), deviceId: "dev-a" });
  const phase = () => (readOperations(machine(), "dev-a") as OperationRecord).logout;
  const crashAt = (at: string) => (label: string) => {
    if (label === at) throw new Error(`crash ${label}`);
  };

  it.each([
    ["after pending", 1],
    ["after stop", 1],
    ["after stopped", 1],
    ["after giveUpSent", 1],
    ["after fetch", 2],
    ["after unlinking", 1],
    ["after unlink", 1],
  ])("logout phases: a crash %s resumes to done", async (at, fetches) => {
    const a = connect("dev-a");
    const g = giveUps();
    await expect(logout(conn(), deps({ fetch: g.fetch, crashAt: crashAt(at) }))).rejects.toThrow(
      `crash ${at}`,
    );
    const before = phase()?.phase;
    if (before === "pending" || before === "stopped" || before === "giveUpSent")
      expect(readCredential(a)).toEqual(cred("dev-a"));
    expect(await logout(conn(), deps({ fetch: g.fetch }))).toBe(0);
    expect(phase()?.phase).toBe("done");
    expect(readCredential(a)).toBeUndefined();
    expect(g.sent).toEqual(Array(fetches).fill(secret));
    // a finished attempt sends nothing more
    expect(await logout(conn(), deps({ fetch: g.fetch }))).toBe(0);
    expect(g.sent).toHaveLength(fetches);
  });

  it.each([true, false])(
    "reconnects only to report kept events before give-up (reachable %s)",
    async (online) => {
      const a = connect("dev-a");
      const dir = join(cred("dev-a").dir, "svc-host-events", "ext.agent");
      mkdirSync(dir, { recursive: true });
      const frame = join(dir, "0000000000000001");
      writeFileSync(frame, "turn ended");
      const order: string[] = [];
      const g = giveUps(async () => {
        order.push("give up");
        if (!online)
          throw new TypeError("offline", {
            cause: Object.assign(Error("connect"), { code: "ECONNREFUSED" }),
          });
        return new Response(null, { status: 204 });
      });
      const connectStaged: LogoutDeps["connectStaged"] = (_, opts) => {
        expect(opts?.settleOnly).toBe(true);
        order.push("connect");
        if (online) {
          opts?.onState?.({ connection: "online" });
          rmSync(frame);
          order.push("ack");
        }
        let finish!: (value: number) => void;
        const done = new Promise<number>((r) => {
          finish = r;
        });
        return {
          done,
          drain: () => finish(0),
          stop: () => {
            order.push("deadline");
            finish(0);
          },
        };
      };
      expect(
        await logout(conn(), deps({ fetch: g.fetch, connectStaged, settleMs: online ? 3000 : 1 })),
      ).toBe(0);
      expect(order).toEqual(
        online ? ["connect", "ack", "give up"] : ["connect", "deadline", "give up"],
      );
      expect(existsSync(frame)).toBe(!online);
      expect(err.join(" ")).not.toContain("unacknowledged");
      expect(readCredential(a)).toBeUndefined();
      expect(phase()?.outcome).toBe(online ? "acknowledged" : "offline");
    },
  );

  it.each(["ack", "offline", "revoked", "debt"])(
    "reports alongside missing proof within three seconds (%s)",
    async (mode) => {
      const a = connect("dev-a");
      const service = "ext.agents";
      const store = new Placements(deviceDir(machine(), "dev-a"));
      store.install(service, { placementId: "p", generation: 1 }, "digest", "entry");
      store.reserve({ service, placementId: "p", treeId: "missing" });
      const debt = mode === "debt";
      const path = debt
        ? join(a, `debt-${"a".repeat(64)}`, `${"b".repeat(64)}.json`)
        : join(cred("dev-a").dir, "svc-host-events", "other.agent", "0000000000000001");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ pending: true }));
      const g = giveUps();
      const stop = vi.fn();
      let sessions = 0;
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const pending = logout(
        conn(),
        deps({
          fetch: g.fetch,
          tickMs: 100,
          connectStaged: (_, opts) => {
            sessions++;
            expect(opts?.settleOnly).toBe(true);
            vi.useFakeTimers();
            started();
            if (mode === "revoked") {
              opts?.onRevoked?.("revoked");
              return { done: Promise.resolve(1), stop, drain: () => {} };
            }
            if (mode === "ack") {
              opts?.onState?.({ connection: "online" });
              rmSync(path);
            }
            let finish!: () => void;
            const done = new Promise<number>((r) => {
              finish = () => r(0);
            });
            stop.mockImplementation(finish);
            return { done, drain: finish, stop };
          },
        }),
      );
      try {
        await Promise.race([ready, pending]);
        expect(sessions).toBe(1);
        await vi.advanceTimersByTimeAsync(2999);
        expect(stop).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(stop).toHaveBeenCalledTimes(mode === "offline" || debt ? 1 : 0);
      } finally {
        vi.useRealTimers();
      }
      expect(await pending).toBe(1);
      expect(phase()?.forget).toBe(mode === "revoked" ? "revoked" : undefined);
      expect(err.join(" ")).toContain("missing local stop receipt");
      expect(err.join(" ")).not.toContain("unacknowledged");
      expect(g.sent).toEqual([]);
      expect(readCredential(a)).toBeDefined();
    },
  );

  it("names missing local proof immediately and accepts only a late exact receipt on retry", async () => {
    const a = connect("dev-a");
    const root = deviceDir(machine(), "dev-a");
    const service = "local-agents.agents";
    const tree = { service, placementId: "p", treeId: "missing-23" };
    const store = new Placements(root);
    store.install(service, { placementId: "p", generation: 1 }, "digest", "entry");
    const token = "c".repeat(32);
    store.begin(service, "p", token);
    store.reserve(tree);
    store.fence(tree);
    store.confirmExit(service, token);
    const hash = (id: string) => createHash("sha256").update(id).digest("hex");
    const path = join(root, "svc-host", service, ".cap-tree-stops", hash("p"), hash(tree.treeId));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ ...tree, placementId: "q" }), { mode: 0o600 });
    const g = giveUps();
    let sessions = 0;
    const retry = () =>
      logout(
        conn(),
        deps({
          fetch: g.fetch,
          connectStaged: () => {
            sessions++;
            return { done: Promise.resolve(1), drain: () => {}, stop: () => {} };
          },
        }),
      );
    expect(await retry()).toBe(1);
    expect(sessions).toBe(0);
    const detail = err.join("\n");
    expect(detail).toContain("missing local stop receipt");
    expect(detail).toContain(service);
    expect(detail).toContain(tree.treeId);
    expect(detail).toContain("was kept");
    expect(detail).toContain("logout --cancel -c dev-a");
    expect(detail).toContain("does not clear");
    expect(detail).not.toContain("still to report");
    expect(store.read(service)?.pending).toEqual([tree.treeId]);
    expect(phase()?.phase).toBe("pending");
    expect(g.sent).toHaveLength(0);
    expect(readCredential(a)).toEqual(cred("dev-a"));
    writeFileSync(path, JSON.stringify(tree));
    expect(await retry()).toBe(0);
    expect(sessions).toBe(0);
    expect(store.read(service)?.pending).toEqual([]);
    expect(g.sent).toHaveLength(1);
    expect(readCredential(a)).toBeUndefined();
  });

  it("recovers an unsent reservation without dialing a new session", async () => {
    connect("dev-a");
    const service = "ext.agents";
    const store = new Placements(deviceDir(machine(), "dev-a"));
    store.install(service, { placementId: "p", generation: 1 }, "digest", "entry");
    store.reserve({ service, placementId: "p", treeId: "unsent" }, true);
    const g = giveUps();
    const connectStaged = () => {
      throw Error("nothing to report");
    };
    expect(await logout(conn(), deps({ fetch: g.fetch, connectStaged }))).toBe(0);
    expect(store.read(service)?.stopped).toEqual(["unsent"]);
    expect(g.sent).toHaveLength(1);
  });

  it("distinguishes an outstanding report from missing stop proof", async () => {
    const a = connect("dev-a");
    const debt = join(a, `debt-${"a".repeat(64)}`);
    mkdirSync(debt);
    writeFileSync(join(debt, `${"b".repeat(64)}.json`), JSON.stringify({ pending: true }));
    const g = giveUps();
    expect(
      await logout(
        conn(),
        deps({
          fetch: g.fetch,
          connectStaged: () => ({
            done: Promise.resolve(1),
            drain: () => {},
            stop: () => {},
          }),
        }),
      ),
    ).toBe(1);
    expect(err.join("\n")).toContain("still to report");
    expect(err.join("\n")).not.toContain("unconfirmed here");
    expect(g.sent).toEqual([]);
  });

  it("logout phases: known or possible /8 dependency keeps the credential", async () => {
    const a = connect("dev-a");
    const legacy = join(a, `operation-journal-${digest("dev-a")}.json`);
    writeFileSync(legacy, "{}", { mode: 0o600 });
    const bytes = readFileSync(credentialPath(a));
    const g = giveUps();
    const unreachable: LogoutDeps["connectStaged"] = () => ({
      done: Promise.resolve(1),
      drain: () => {},
      stop: () => {},
    });
    for (let i = 0; i < 2; i++) {
      err.length = 0;
      expect(await logout(conn(), deps({ fetch: g.fetch, connectStaged: unreachable }))).toBe(1);
      expect(err.join("\n")).toContain("Retry logout after the original work has stopped");
      expect(err.join("\n")).toContain("/8");
    }
    expect(g.sent).toEqual([]);
    expect(readFileSync(credentialPath(a))).toEqual(bytes);
    // reachable: the settle-only session answers the settlement challenge
    const settles: LogoutDeps["connectStaged"] = (_device, opts) => {
      expect(opts?.settleOnly).toBe(true);
      let finish!: (code: number) => void;
      const done = new Promise<number>((r) => {
        finish = r;
      });
      writeFileSync(`${legacy}.settled`, "{}", { mode: 0o600 });
      opts?.onState?.({ connection: "online" });
      return { done, drain: () => finish(0), stop: () => finish(0) };
    };
    expect(await logout(conn(), deps({ fetch: g.fetch, connectStaged: settles }))).toBe(0);
    expect(g.sent).toEqual([secret]);
    expect(readCredential(a)).toBeUndefined();
  });

  describe("forget a credential the deployment revoked", () => {
    /** A legacy /8 journal with one launched operation, its settlement still owed. */
    const legacyJournal = (dir: string, pid = 4242) => {
      const file = join(dir, `operation-journal-${digest("dev-a")}.json`);
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          entries: [
            {
              ref: { instanceId: "dev-a", operationId: "op-1", instanceGeneration: "g1" },
              hash: "h",
              state: "running",
              admitBeforeMs: 1_000,
              identity: { pid, token: "t", launchedAtMs: 1_000 },
            },
          ],
        }),
        { mode: 0o600 },
      );
      return file;
    };
    /** A process table: empty unless rows are given. */
    const table = (
      rows: { pid: number; ppid?: number; pgid?: number; startMs: number }[] = [],
    ) => ({
      list: async () => rows.map((r) => ({ ppid: 1, pgid: r.pid, ...r })),
      signal: () => {},
      killGroup: () => {},
      pause: async () => {},
    });
    /** A settle-only session refused by the deployment with `why`. */
    const refusedWith =
      (
        why: "credential_invalid" | "revoked" | "deleted" | undefined,
      ): LogoutDeps["connectStaged"] =>
      (_device, opts) => {
        expect(opts?.settleOnly).toBe(true);
        if (why !== undefined) opts?.onRevoked?.(why);
        return {
          done: Promise.resolve(why === undefined ? 1 : 0),
          drain: () => {},
          stop: () => {},
        };
      };

    it.each(["credential_invalid", "revoked", "deleted"] as const)(
      "logout forgets a revoked credential that owes a /8 settlement (%s)",
      async (why) => {
        const a = connect("dev-a");
        legacyJournal(a);
        const g = giveUps();
        const code = await logout(
          conn(),
          deps({ fetch: g.fetch, connectStaged: refusedWith(why), legacyProcesses: table() }),
        );
        expect(err.join("\n")).toBe("");
        expect(code).toBe(0);
        expect(readCredential(a)).toBeUndefined();
        expect(phase()).toMatchObject({ phase: "done", forget: why });
        expect(out.join("\n")).toContain("revoked");
        // no longer listed
        expect(listConnections(machine())).toEqual([]);
      },
    );

    it("a network error never forgets: M7 keeps the credential byte for byte", async () => {
      const a = connect("dev-a");
      legacyJournal(a);
      const bytes = readFileSync(credentialPath(a));
      const g = giveUps();
      for (let i = 0; i < 2; i++)
        expect(
          await logout(
            conn(),
            deps({
              fetch: g.fetch,
              connectStaged: refusedWith(undefined),
              legacyProcesses: table(),
            }),
          ),
        ).toBe(1);
      expect(g.sent).toEqual([]);
      expect(readFileSync(credentialPath(a))).toEqual(bytes);
      expect(phase()?.forget).toBeUndefined();
    });

    it("a revoked credential is kept while its /8 work may still run", async () => {
      const a = connect("dev-a");
      legacyJournal(a, 4242);
      const bytes = readFileSync(credentialPath(a));
      const g = giveUps();
      const code = await logout(
        conn(),
        deps({
          fetch: g.fetch,
          connectStaged: refusedWith("credential_invalid"),
          // the launched leader still runs, started right at its launch
          legacyProcesses: table([{ pid: 4242, startMs: 1_000 }]),
        }),
      );
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("may still run");
      expect(g.sent).toEqual([]);
      expect(readFileSync(credentialPath(a))).toEqual(bytes);
    });

    it("a revoked credential is kept while a stop is unconfirmed here", async () => {
      const a = connect("dev-a");
      legacyJournal(a);
      writeFileSync(
        join(a, `operation-control-${digest("x")}.json`),
        JSON.stringify({ tag: "cmd-1", stop: "cancel-pending" }),
        { mode: 0o600 },
      );
      const g = giveUps();
      const code = await logout(
        conn(),
        deps({
          fetch: g.fetch,
          connectStaged: refusedWith("credential_invalid"),
          legacyProcesses: table(),
        }),
      );
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("the stop of command cmd-1 is unconfirmed");
      expect(g.sent).toEqual([]);
      expect(readCredential(a)).toEqual(cred("dev-a"));
    });

    it("a logout opened before a reboot forgets a credential deleted at the deployment", async () => {
      // seen live on macOS: the attempt pinned the file before the reboot, and the volume's
      // st_dev was numbered anew after it (same inode, same bytes)
      const a = connect("dev-a");
      legacyJournal(a);
      await expect(logout(conn(), deps({ crashAt: crashAt("after pending") }))).rejects.toThrow(
        "crash after pending",
      );
      updateOperations(machine(), "dev-a", (r) => {
        const base = r as OperationRecord;
        const logoutRecord = base.logout as NonNullable<OperationRecord["logout"]>;
        const before = { ...logoutRecord.pin, dev: lstatSync(credentialPath(a)).dev + 1 };
        return { ...base, logout: { ...logoutRecord, pin: before } };
      });
      const g = giveUps();
      const code = await logout(
        conn(),
        deps({
          fetch: g.fetch,
          connectStaged: refusedWith("credential_invalid"),
          legacyProcesses: table(),
        }),
      );
      expect(err.join("\n")).toBe("");
      expect(code).toBe(0);
      expect(g.sent).toEqual([]);
      expect(readCredential(a)).toBeUndefined();
      expect(phase()).toMatchObject({ phase: "done", forget: "credential_invalid" });
    });

    it("an unreadable /8 journal is not verified: the credential is kept", async () => {
      const a = connect("dev-a");
      writeFileSync(join(a, `operation-journal-${digest("dev-a")}.json`), "{}", { mode: 0o600 });
      const code = await logout(
        conn(),
        deps({
          fetch: giveUps().fetch,
          connectStaged: refusedWith("credential_invalid"),
          legacyProcesses: table(),
        }),
      );
      expect(code).toBe(1);
      expect(readCredential(a)).toEqual(cred("dev-a"));
    });

    it("a forget interrupted after the gate resumes without another session", async () => {
      const a = connect("dev-a");
      legacyJournal(a);
      const g = giveUps();
      await expect(
        logout(
          conn(),
          deps({
            fetch: g.fetch,
            connectStaged: refusedWith("revoked"),
            legacyProcesses: table(),
            crashAt: crashAt("after stopped"),
          }),
        ),
      ).rejects.toThrow("crash after stopped");
      expect(phase()).toMatchObject({ phase: "stopped", forget: "revoked" });
      // resumed: the recorded evidence carries it, even when the deployment is unreachable now
      expect(
        await logout(
          conn(),
          deps({ fetch: g.fetch, connectStaged: refusedWith(undefined), legacyProcesses: table() }),
        ),
      ).toBe(0);
      expect(readCredential(a)).toBeUndefined();
    });
  });

  it("logout phases: logout --cancel before giveUpSent reopens start; after it, refused", async () => {
    connect("dev-a");
    const g = giveUps();
    await expect(
      logout(conn(), deps({ fetch: g.fetch, crashAt: crashAt("after stopped") })),
    ).rejects.toThrow();
    expect(await logout(conn(), deps({ cancel: true }))).toBe(0);
    expect(phase()).toBeUndefined();
    let settleOnly: boolean | undefined;
    expect(
      await run(["start", "-c", "dev-a"], {
        createStaged: () =>
          ({ initialize: async () => {}, dispose: async () => {} }) as unknown as StagedDevice,
        connectStaged: (_d, opts) => {
          settleOnly = opts?.settleOnly === true;
          return { done: Promise.resolve(0), drain: () => {}, stop: () => {} };
        },
      }),
    ).toBe(0);
    expect(settleOnly).toBe(false);
    await expect(
      logout(conn(), deps({ fetch: g.fetch, crashAt: crashAt("after giveUpSent") })),
    ).rejects.toThrow();
    err.length = 0;
    expect(await logout(conn(), deps({ cancel: true }))).toBe(1);
    expect(phase()?.phase).toBe("giveUpSent");
    expect(g.sent).toEqual([]);
  });

  it("logout phases: a dependency between the gates blocks the unlink", async () => {
    const a = connect("dev-a");
    const g = giveUps();
    const code = await logout(
      conn(),
      deps({
        fetch: g.fetch,
        crashAt: (label) => {
          if (label !== "after givenUp") return;
          writeFileSync(join(a, `operation-journal-${digest("dev-a")}.json`), "{}", {
            mode: 0o600,
          });
        },
      }),
    );
    expect(code).toBe(1);
    expect(readCredential(a)).toEqual(cred("dev-a"));
    expect(g.sent).toEqual([secret]);
    expect(phase()?.phase).toBe("givenUp");
  });

  it("logout phases: a replaced credential is not removed", async () => {
    const a = connect("dev-a");
    const g = giveUps();
    const file = credentialPath(a);
    const code = await logout(
      conn(),
      deps({
        fetch: g.fetch,
        crashAt: (label) => {
          if (label !== "after unlinking") return;
          // the same bytes in a new file: not the pinned one
          copyFileSync(file, `${file}.copy`);
          renameSync(`${file}.copy`, file);
        },
      }),
    );
    expect(code).toBe(1);
    expect(readCredential(a)).toEqual(cred("dev-a"));
    expect(err.join("\n")).toContain("was replaced");
  });

  it("logout phases: an unreachable deployment logs out with the Devices warning; a reset after send keeps the credential", async () => {
    const a = connect("dev-a");
    const refused = giveUps(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
      });
    });
    expect(await logout(conn(), deps({ fetch: refused.fetch }))).toBe(0);
    expect(out.join("\n")).toContain("open Devices on https://x.test");
    expect(readCredential(a)).toBeUndefined();
    expect(phase()?.outcome).toBe("offline");
    const b = connect("dev-b", "y.test");
    const reset = giveUps(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket"), { code: "ECONNRESET" }),
      });
    });
    expect(await logout({ stateDir: b, deviceId: "dev-b" }, deps({ fetch: reset.fetch }))).toBe(1);
    expect(readCredential(b)).toEqual(cred("dev-b", "y.test"));
  });

  it("logout phases: a stale-token 2xx is recorded as acknowledged", async () => {
    connect("dev-a");
    const g = giveUps(async () => new Response(null, { status: 204 }));
    expect(await logout(conn(), deps({ fetch: g.fetch }))).toBe(0);
    expect(phase()).toMatchObject({ phase: "done", outcome: "acknowledged" });
  });
});

describe("review fixes", () => {
  afterEach(() => setOwnershipForTest(undefined));

  it("logout -c resumes an attempt interrupted after the credential was removed", async () => {
    connect("dev-a");
    await expect(
      logout(
        { stateDir: connectionDir(machine(), "dev-a"), deviceId: "dev-a" },
        {
          out: () => {},
          home,
          platform: "linux",
          ps,
          crashAt: (label) => {
            if (label === "after unlink") throw new Error("crash");
          },
        },
      ),
    ).rejects.toThrow("crash");
    expect(await run(["logout", "-c", "dev-a"])).toBe(0);
    expect((readOperations(machine(), "dev-a") as OperationRecord).logout?.phase).toBe("done");
  });

  it("a live holder in the same boot is not freed by a stepped clock", async () => {
    const started = new Date();
    setOwnershipForTest({
      bootId: () => "boot-now",
      // the clock was stepped: the boot seems to have happened after the holder started
      bootTime: () => started.getTime() + 3_600_000,
      ps: () => ({ command: "capybara-device", started }),
    });
    const lock = lockPath({ machineDir: machine(), deviceId: "dev-a" }, "mutation");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, bootId: "boot-now", startedAt: started.toISOString() }),
    );
    await expect(
      acquireMutation({ machineDir: machine(), deviceId: "dev-a" }),
    ).rejects.toBeInstanceOf(ConnectionBusy);
  });
});
