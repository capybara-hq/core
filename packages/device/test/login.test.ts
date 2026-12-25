import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { restrictedUnavailableLoginLine } from "../src/commands/login.js";
import { logout } from "../src/commands/logout.js";
import { start } from "../src/commands/start.js";
import { connectionDir, listConnections } from "../src/connections.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { CONSENT_TEXT } from "../src/consent/texts.js";
import { type OperationRecord, readOperations, updateOperations } from "../src/operations.js";
import { pidPath, writePid } from "../src/pid.js";
import type { StagedDevice } from "../src/staged-device.js";
import {
  type Credential,
  credentialPath,
  deviceWorkspace,
  OLD_FORMAT_FILES,
  readCredential,
  writeCredential,
} from "../src/state.js";

interface Seen {
  path: string;
  csrf: string | undefined;
  body: unknown;
}

let server: Server;
let base: string;
let seen: Seen[];
let tokenAnswers: Array<{ status: number; body: unknown }>;
let home: string;
let out: string[];
let err: string[];
let sleeps: number[];
let opened: string[];
/** How the fake deployment answers a give-up: 204, a 500, or a dropped connection. */
let logoutAnswer: "ok" | "error" | "drop";

const pending = {
  status: 400,
  body: { error: { code: "device_sign_in.authorization_pending", message: "wait" } },
};

beforeEach(async () => {
  seen = [];
  logoutAnswer = "ok";
  // short: login refuses a machine directory whose socket paths pass 103 bytes, and macOS's
  // temporary directory alone is about 50
  home = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "dl-"));
  out = [];
  err = [];
  sleeps = [];
  opened = [];
  tokenAnswers = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw === "" ? undefined : JSON.parse(raw);
      seen.push({ path: req.url ?? "", csrf: req.headers["x-capybara-csrf"] as string, body });
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.url === "/api/v1/device/authorize-local") {
        send(200, {
          deviceCode: "cap_dvc_x",
          userCode: "BCDF-GHJK",
          verificationUri: `${base}/device`,
          verificationUriComplete: `${base}/devices/link?code=BCDF-GHJK`,
          interval: 5,
          expiresIn: 600,
        });
      } else if (req.url === "/api/v1/device/token") {
        const a = tokenAnswers.shift() ?? pending;
        send(a.status, a.body);
      } else if (req.url === "/api/v1/device/logout") {
        if (logoutAnswer === "drop") req.socket.destroy();
        else if (logoutAnswer === "error") send(500, { error: { code: "internal", message: "x" } });
        else {
          res.writeHead(204);
          res.end();
        }
      } else send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(home, { recursive: true, force: true });
});

/** The lines standard input gives `login --json` (its answer to the question). */
let stdinLines: string[] = [];
beforeEach(() => {
  stdinLines = [];
});

/** What the OS sandbox check answers (login and mode never run the real one in tests). */
let sandbox: { ok: true } | { ok: false; reason: string; broken?: true } = { ok: true };
beforeEach(() => {
  sandbox = { ok: true };
});

/**
 * What `/proc/sys` answers login (Linux): nothing restricted, whatever the machine running the
 * tests says (GitHub's Ubuntu runners set kernel.apparmor_restrict_unprivileged_userns=1, which
 * login refuses on); only the AppArmor test sets it.
 */
const unrestricted = (_path: string): string | undefined => undefined;

/** `ps` for a test: every pid is a capybara-device that started long ago. */
const ourPs = () => ({ command: "node /x/bin/capybara-device.mjs start", started: new Date(0) });

/** The environment the CLI sees (a test sets it and puts it back). */
let runEnv: Record<string, string> = {};
const run = (
  argv: string[],
  platform: NodeJS.Platform = "linux",
  kill: typeof process.kill | undefined = undefined,
) =>
  runCli(argv, {
    ...(kill && { kill }),
    ps: ourPs,
    sandboxAvailable: () => sandbox,
    sysctl: unrestricted,
    env: runEnv,
    home,
    platform,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    openBrowser: (u) => opened.push(u),
    // standard input is no terminal: the login question goes unasked (No) without --json
    stdinIsTTY: false,
    readLine: async () => stdinLines.shift(),
  });

const granted = {
  status: 200,
  body: {
    kind: "issued",
    credential: "cap_dev_secret",
    orgId: "org-1",
    deviceId: "env-1",
    connectUrl: "wss://x.test/device/connect",
    reconnectGraceSeconds: 90,
  },
};
/** The machine directory: one directory per connection under connections/. */
const machineDir = () => join(home, ".capybara", "device");
/** The connection directory of a device (the granted one by default). */
const stateDir = (deviceId = "env-1") => connectionDir(machineDir(), deviceId);
const credFile = () => join(stateDir(), "credential.json");
/** A token answer for another device. */
const grantedAs = (body: Record<string, unknown>) => ({
  status: 200,
  body: { ...granted.body, ...body },
});
/** The old single-connection layout: credential.json directly in the machine directory. */
const flatCredential = (): Credential => ({
  url: base,
  connectUrl: "wss://x.test/device/connect",
  credential: "cap_dev_secret",
  orgId: "org-1",
  deviceId: "env-1",
  dir: join(home, ".capybara", "devices", "env-1"),
  protocol: 10,
  reconnectGraceSeconds: 90,
  maxFrameBytes: 16_777_216,
});

describe("login --json", () => {
  const events = () => out.map((l) => JSON.parse(l) as Record<string, unknown>);

  it("emits verification then done, opens no browser, human lines go to stderr", async () => {
    tokenAnswers = [pending, granted];
    expect(await run(["login", "--url", base, "--json"])).toBe(0);
    expect(events()).toEqual([
      {
        event: "verification",
        url: `${base}/devices/link?code=BCDF-GHJK`,
        userCode: "BCDF-GHJK",
        expiresIn: 600,
      },
      { event: "question", id: "host-services", text: expect.any(Object) },
      { event: "question", id: "outside-sandbox", text: expect.any(Object) },
      {
        event: "done",
        deviceId: "env-1",
        orgId: "org-1",
        dir: join(home, ".capybara", "devices", "env-1"),
        workspace: join(home, ".capybara", "workspace", "env-1"),
        replaced: false,
      },
    ]);
    expect(opened).toEqual([]);
    expect(err.join("\n")).toContain("Logged in. Device env-1");
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    "persists independent local limits host=%s outside=%s",
    async (hostServices, outsideSandbox) => {
      tokenAnswers = [granted];
      stdinLines = [hostServices, outsideSandbox].map((value) =>
        JSON.stringify({ answer: value ? "yes" : "no" }),
      );
      expect(await run(["login", "--url", base, "--json"])).toBe(0);
      expect(new ConsentStore(stateDir()).read()).toMatchObject({ hostServices, outsideSandbox });
    },
  );
  it("--json emits the question event and stores the answer", async () => {
    tokenAnswers = [granted];
    stdinLines = [JSON.stringify({ answer: "yes" })];
    expect(await run(["login", "--url", base, "--json"])).toBe(0);
    const question = events().find((e) => e.event === "question");
    expect(question).toEqual({
      event: "question",
      id: "host-services",
      text: {
        zh: "允许平台信任的插件以你的身份在这台电脑上运行程序？",
        en: "Allow trusted platform plugins to run programs on this computer as you?",
      },
    });
    // the question comes before done, which ends the login
    expect(events().map((e) => e.event)).toEqual(["verification", "question", "question", "done"]);
    const consent = new ConsentStore(stateDir()).readFile();
    expect(consent).toMatchObject({
      hostServices: true,
      outsideSandbox: false,
    });
    expect(statSync(join(stateDir(), "ceiling.json")).mode & 0o777).toBe(0o600);
    // the consent text says what the web can approve and the macOS listener residual
    expect(err.join("\n")).toContain(CONSENT_TEXT.en);
    out.length = 0;
    tokenAnswers = [grantedAs({ deviceId: "env-2" })];
    expect(await run(["login", "--url", base, "--json"])).toBe(0);
    expect(events().map((e) => e.event)).toEqual(["verification", "question", "question", "done"]);
    expect(new ConsentStore(stateDir("env-2")).read().hostServices).toBe(false);
  });

  it("--json without a yes answer stores off (ask on the first request)", async () => {
    for (const line of [JSON.stringify({ answer: "no" }), "garbage", undefined]) {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { recursive: true });
      tokenAnswers = [granted];
      stdinLines = line === undefined ? [] : [line];
      expect(await run(["login", "--url", base, "--json"])).toBe(0);
      expect(new ConsentStore(stateDir()).readFile()).toMatchObject({
        hostServices: false,
        revision: 1,
      });
    }
  });

  it("prints no credential", async () => {
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base, "--json"])).toBe(0);
    expect(out.join("\n")).not.toContain("cap_dev_secret");
    expect(out.join("\n")).not.toContain("cap_dvc_x");
    expect(err.join("\n")).not.toContain("cap_dev_secret");
  });

  it("an invalid URL ends with an invalid_url error event", async () => {
    expect(await run(["login", "--url", "not a url", "--json"])).toBe(2);
    expect(events()).toEqual([
      { event: "error", code: "invalid_url", message: expect.any(String) },
    ]);
  });

  it.each([
    ["another deployment", { url: "localhost" }],
    ["another organization", { orgId: "org-2" }],
  ])(
    "a new device with the id of a connection from %s is refused and nothing is written",
    async (_, change) => {
      tokenAnswers = [grantedAs({ deviceId: "dev-a" })];
      expect(await run(["login", "--url", base])).toBe(0);
      const conn = stateDir("dev-a");
      new ConsentStore(conn).set("hostServices", true);
      const consentFile = join(conn, "ceiling.json");
      const before = [credentialPath(conn), consentFile].map((f) => readFileSync(f, "utf8"));
      out.length = 0;
      const url = "url" in change ? base.replace("127.0.0.1", "localhost") : base;
      tokenAnswers = [
        grantedAs({
          deviceId: "dev-a",
          credential: "cap_dev_other",
          ...("orgId" in change && change),
        }),
      ];
      expect(await run(["login", "--url", url, "--json"])).toBe(1);
      const last = events().at(-1);
      expect(last).toMatchObject({ event: "error", code: "device_id_in_use" });
      expect(String(last?.message)).toContain("nothing was stored");
      // the credential never stored is given up at once: no unusable sign-in stays behind
      expect(String(last?.message)).toContain("The new sign-in was given up");
      expect(seen.filter((s) => s.path === "/api/v1/device/logout").map((s) => s.body)).toEqual([
        { credential: "cap_dev_other" },
      ]);
      expect([credentialPath(conn), consentFile].map((f) => readFileSync(f, "utf8"))).toEqual(
        before,
      );
    },
  );

  it("an empty device or org name is not stored", async () => {
    tokenAnswers = [grantedAs({ deviceName: "", orgName: "" })];
    expect(await run(["login", "--url", base])).toBe(0);
    const cred = readCredential(stateDir());
    expect(cred).toBeDefined();
    expect(cred).not.toHaveProperty("deviceName");
    expect(cred).not.toHaveProperty("orgName");
  });

  it.each(["../evil", "a/b", "x".repeat(129)])(
    "the device id %j is not a safe path segment: refused and nothing is written",
    async (deviceId) => {
      tokenAnswers = [grantedAs({ deviceId })];
      expect(await run(["login", "--url", base, "--json"])).toBe(1);
      expect(events().at(-1)).toMatchObject({ event: "error", code: "invalid_device_id" });
      expect(existsSync(join(machineDir(), "evil"))).toBe(false);
      expect(existsSync(join(home, "cfg", "evil"))).toBe(false);
      expect(existsSync(join(machineDir(), "connections"))).toBe(false);
      expect(existsSync(join(home, ".capybara", "devices"))).toBe(false);
      expect(out.join("\n")).not.toContain("cap_dev_secret");
    },
  );

  it("a symlinked connections/ is refused before anything is created at its target", async () => {
    const target = join(home, "elsewhere");
    mkdirSync(target, { recursive: true });
    mkdirSync(machineDir(), { recursive: true, mode: 0o700 });
    symlinkSync(target, join(machineDir(), "connections"));
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    expect(events().at(-1)).toMatchObject({ event: "error", code: "machine_dir_unusable" });
    expect(readdirSync(target)).toEqual([]);
  });

  it("a symlinked credential.json is neither followed nor replaced", async () => {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const real = join(home, "real-credential.json");
    writeCredential(home, { ...flatCredential(), credential: "cap_dev_old", dir: join(home, "w") });
    renameSync(join(home, "credential.json"), real);
    const before = readFileSync(real, "utf8");
    symlinkSync(real, credFile());
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(1);
    expect(err.join("\n")).toContain("nothing was stored");
    expect(readFileSync(real, "utf8")).toBe(before);
    expect(lstatSync(credFile()).isSymbolicLink()).toBe(true);
  });

  it("an expired code ends with an error event", async () => {
    tokenAnswers = [
      { status: 400, body: { error: { code: "device_sign_in.expired", message: "gone" } } },
    ];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    const last = events().at(-1);
    expect(last).toMatchObject({ event: "error", code: "device_sign_in.expired" });
    expect(existsSync(credFile())).toBe(false);
  });

  it("a denied login ends with an error event", async () => {
    tokenAnswers = [
      { status: 400, body: { error: { code: "device_sign_in.denied", message: "no" } } },
    ];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    expect(events().at(-1)).toMatchObject({ event: "error", code: "device_sign_in.denied" });
  });
});

describe("login", () => {
  it("polls until approved and writes a 0600 credential", async () => {
    tokenAnswers = [pending, pending, granted];
    expect(await run(["login", "--url", `${base}/`])).toBe(0);
    expect(sleeps).toEqual([5000, 5000, 5000]);
    expect(out[0]).toContain("BCDF-GHJK");
    expect(out[0]).toContain(`${base}/devices/link?code=BCDF-GHJK`);
    expect(opened).toEqual([`${base}/devices/link?code=BCDF-GHJK`]);
    expect(seen.every((s) => s.csrf === "1")).toBe(true);
    // the sign-in names the protocol: the confirm page offers the providers that serve it
    expect(seen[0]?.body).toMatchObject({
      os: "linux",
      name: expect.any(String),
      protocol: "capybara-device/10",
    });
    expect(seen[1]?.body).toEqual({ deviceCode: "cap_dvc_x" });
    expect(statSync(credFile()).mode & 0o777).toBe(0o600);
    const cred = JSON.parse(readFileSync(credFile(), "utf8"));
    expect(cred).toMatchObject({
      url: base,
      credential: "cap_dev_secret",
      deviceId: "env-1",
      orgId: "org-1",
      protocol: 10,
      reconnectGraceSeconds: 90,
      maxFrameBytes: 16_777_216,
      dir: join(home, ".capybara", "devices", "env-1"),
    });
    for (const sub of ["skills", "tmp", ".capybara-device"]) {
      expect(existsSync(join(cred.dir, sub))).toBe(true);
    }
    expect(existsSync(join(home, ".capybara", "workspace", "env-1"))).toBe(true);
  });

  it("stores the deployment's maxFrameBytes", async () => {
    tokenAnswers = [{ status: 200, body: { ...granted.body, maxFrameBytes: 4_194_304 } }];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(JSON.parse(readFileSync(credFile(), "utf8")).maxFrameBytes).toBe(4_194_304);
  });

  it("logging in again after the files were lost recreates the directory and marker", async () => {
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    const dir = join(home, ".capybara", "devices", "env-1");
    const workspace = join(home, ".capybara", "workspace", "env-1");
    writeFileSync(join(workspace, "kept"), "x");
    rmSync(dir, { recursive: true });
    rmSync(workspace, { recursive: true });
    // the deployment issues a new device only for an unused id: a fresh connection dir
    rmSync(stateDir(), { recursive: true });
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    for (const sub of ["skills", "tmp", ".capybara-device"]) {
      expect(existsSync(join(dir, sub))).toBe(true);
    }
    expect(existsSync(workspace)).toBe(true);
    expect(existsSync(join(workspace, "kept"))).toBe(false);
    // A lost root under a kept directory is recreated as well.
    rmSync(join(dir, "skills"), { recursive: true });
    rmSync(stateDir(), { recursive: true });
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(existsSync(join(dir, "skills"))).toBe(true);
  });

  it("refuses a machine directory whose socket paths would pass the limit, naming the fix", async () => {
    // a home this long leaves no room for `run/<16 hex>.sock` within 103 bytes
    const longHome = join(home, "h".repeat(Math.max(1, 80 - home.length)));
    tokenAnswers = [granted];
    const code = await runCli(["login", "--url", base, "--json"], {
      ps: ourPs,
      sandboxAvailable: () => sandbox,
      sysctl: unrestricted,
      env: runEnv,
      home: longHome,
      platform: "linux",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      openBrowser: (u) => opened.push(u),
      stdinIsTTY: false,
    });
    expect(code).toBe(1);
    const last = out.map((l) => JSON.parse(l) as Record<string, unknown>).at(-1);
    expect(last).toMatchObject({ event: "error", code: "machine_dir_unusable" });
    expect(String(last?.message)).toMatch(
      /longer than the 103 bytes a unix socket path may have .* bytes too long for it: run capybara-device as a user whose home directory has a shorter path/,
    );
    expect(String(last?.message)).not.toMatch(/XDG/);
    // before the person was asked anything
    expect(opened).toEqual([]);
    expect(tokenAnswers).toHaveLength(1);
  });

  it("refuses a machine directory on overlayfs before asking anything", async () => {
    tokenAnswers = [granted];
    const code = await runCli(["login", "--url", base, "--json"], {
      ps: ourPs,
      sandboxAvailable: () => sandbox,
      sysctl: unrestricted,
      filesystemProblem: (dir) => `${dir} is on overlayfs; mount a volume at ~/.capybara`,
      env: runEnv,
      home,
      platform: "linux",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      openBrowser: (u) => opened.push(u),
      stdinIsTTY: false,
    });
    expect(code).toBe(1);
    expect(out.map((l) => JSON.parse(l) as Record<string, unknown>).at(-1)).toMatchObject({
      event: "error",
      code: "machine_dir_unusable",
      message: expect.stringContaining("is on overlayfs; mount a volume at ~/.capybara"),
    });
    expect(opened).toEqual([]);
    expect(existsSync(join(machineDir(), "connections"))).toBe(false);
  });

  it("refuses with the fix when AppArmor restricts unprivileged user namespaces (Linux)", async () => {
    tokenAnswers = [granted];
    const code = await runCli(["login", "--url", base, "--json"], {
      ps: ourPs,
      sandboxAvailable: () => sandbox,
      sysctl: (p) =>
        p === "/proc/sys/kernel/apparmor_restrict_unprivileged_userns" ? "1" : undefined,
      env: runEnv,
      home,
      platform: "linux",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      openBrowser: (u) => opened.push(u),
      stdinIsTTY: false,
    });
    expect(code).toBe(1);
    const last = out.map((l) => JSON.parse(l) as Record<string, unknown>).at(-1);
    expect(last).toMatchObject({ event: "error", code: "sandbox_broken" });
    expect(String(last?.message)).toMatch(
      /AppArmor restricts .*sudo sysctl kernel\.apparmor_restrict_unprivileged_userns=0.*\/etc\/sysctl\.d\/60-capybara-device\.conf/,
    );
    expect(opened).toEqual([]);
    expect(tokenAnswers).toHaveLength(1);
  });

  it("refuses before asking anything when a real sandboxed command fails here", async () => {
    sandbox = {
      ok: false,
      reason: "a program every sandboxed command starts through could not run",
      broken: true,
    };
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    expect(out.map((l) => JSON.parse(l) as Record<string, unknown>).at(-1)).toMatchObject({
      event: "error",
      code: "sandbox_broken",
      message: expect.stringContaining("Sandboxed commands fail on this machine: a program every"),
    });
    expect(opened).toEqual([]);
    expect(tokenAnswers).toHaveLength(1);
  });

  it("says sandboxed work cannot run when the OS sandbox is unavailable, and what to do", async () => {
    sandbox = { ok: false, reason: "bubblewrap is missing" };
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(out).toContain(restrictedUnavailableLoginLine("bubblewrap is missing"));
    expect(JSON.parse(readFileSync(credFile(), "utf8")).deviceId).toBe("env-1");
  });

  it("points at the installed login service instead of start", async () => {
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    const unitDir = join(home, ".config", "systemd", "user");
    writeFileSync(join(unitDir, "capybara-device@.service"), "unit");
    mkdirSync(join(unitDir, "default.target.wants"), { recursive: true });
    writeFileSync(join(unitDir, "default.target.wants", "capybara-device@env-1.service"), "");
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(out.at(-1)).toContain("capybara-device service restart -c env-1");
  });

  it("without a login service it says how to start this connection", async () => {
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(out.at(-1)).toContain("capybara-device start -c env-1");
    expect(out.at(-1)).toContain("capybara-device service install -c env-1");
  });

  it("slows down on device_sign_in.slow_down", async () => {
    const slow = {
      status: 400,
      body: { error: { code: "device_sign_in.slow_down", message: "slow" } },
    };
    tokenAnswers = [slow, slow, granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(sleeps).toEqual([5000, 10000, 15000]);
  });

  it("stops on device_sign_in.denied with exit 1", async () => {
    tokenAnswers = [
      { status: 400, body: { error: { code: "device_sign_in.denied", message: "no" } } },
    ];
    expect(await run(["login", "--url", base])).toBe(1);
    expect(err.join("\n")).toContain("denied");
    expect(existsSync(credFile())).toBe(false);
  });

  it("stops on device_sign_in.expired with exit 1", async () => {
    tokenAnswers = [
      { status: 400, body: { error: { code: "device_sign_in.expired", message: "old" } } },
    ];
    expect(await run(["login", "--url", base])).toBe(1);
    expect(err.join("\n")).toContain("expired");
  });

  it("never overwrites an unusable credential file", async () => {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(credFile(), "{not json", { mode: 0o600 });
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(1);
    expect(err.join("\n")).toContain("nothing was stored");
    expect(readFileSync(credFile(), "utf8")).toBe("{not json");
  });

  it("retries network and 5xx errors at the normal interval", async () => {
    tokenAnswers = [{ status: 503, body: {} }, pending, granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(sleeps).toEqual([5000, 5000, 5000]);
  });

  it("gives up once expiresIn has passed, even on slow_down", async () => {
    const slow = {
      status: 400,
      body: { error: { code: "device_sign_in.slow_down", message: "slow" } },
    };
    tokenAnswers = Array.from({ length: 100 }, () => slow);
    expect(await run(["login", "--url", base])).toBe(1);
    expect(err.join("\n")).toContain("expired");
    expect(sleeps.length).toBeLessThan(100);
  });

  it("a second login adds a second connection", async () => {
    const other = base.replace("127.0.0.1", "localhost");
    tokenAnswers = [grantedAs({ deviceId: "dev-a" })];
    expect(await run(["login", "--url", base])).toBe(0);
    tokenAnswers = [grantedAs({ deviceId: "dev-b", credential: "cap_dev_b" })];
    expect(await run(["login", "--url", other])).toBe(0);
    expect(listConnections(machineDir()).map((c) => [c.deviceId, c.host])).toEqual([
      ["dev-a", new URL(base).host],
      ["dev-b", new URL(other).host],
    ]);
    expect(readCredential(stateDir("dev-a"))?.credential).toBe("cap_dev_secret");
    for (const id of ["dev-a", "dev-b"]) {
      expect(statSync(stateDir(id)).mode & 0o777).toBe(0o700);
      expect(statSync(join(stateDir(id), "credential.json")).mode & 0o777).toBe(0o600);
    }
    expect(statSync(join(machineDir(), "connections")).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(machineDir(), "machine.json"), "utf8"))).toEqual({
      version: 1,
    });
  });

  it("stores the device and organization names from the token", async () => {
    tokenAnswers = [grantedAs({ deviceName: "Laptop", orgName: "Acme" })];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(readCredential(stateDir())).toMatchObject({ deviceName: "Laptop", orgName: "Acme" });
    // a device without a name (null) stores none
    tokenAnswers = [grantedAs({ deviceId: "env-2", deviceName: null, orgName: "Acme" })];
    expect(await run(["login", "--url", base])).toBe(0);
    const cred = readCredential(stateDir("env-2"));
    expect(cred?.orgName).toBe("Acme");
    expect(cred && "deviceName" in cred).toBe(false);
  });

  it("the old flat credential.json does not stop a login and is left untouched", async () => {
    writeCredential(machineDir(), flatCredential());
    const before = readFileSync(join(machineDir(), "credential.json"), "utf8");
    tokenAnswers = [grantedAs({ credential: "new" })];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(readFileSync(join(machineDir(), "credential.json"), "utf8")).toBe(before);
    expect(readCredential(stateDir())?.credential).toBe("new");
  });

  it("uses the consent language for login and preserves a runtime with a PID file", async () => {
    const other = stateDir("dev-active");
    const runtime = join(other, "operation-runtime", "copy");
    mkdirSync(runtime, { recursive: true });
    writePid(other, process.pid);
    runEnv = { LANG: "zh_CN.UTF-8" };
    try {
      tokenAnswers = [granted];
      expect(await run(["login", "--url", base])).toBe(0);
      expect(existsSync(runtime)).toBe(true);
      expect(out.join("\n")).toContain("已登录。设备");
      expect(out.join("\n")).toContain("连接设备");
    } finally {
      runEnv = {};
    }
  });
  it("login removes old-format files", async () => {
    const conn = stateDir();
    mkdirSync(conn, { recursive: true, mode: 0o700 });
    for (const name of OLD_FORMAT_FILES) {
      writeFileSync(join(conn, name), "{}", { mode: 0o600 });
      writeFileSync(join(machineDir(), name), "{}", { mode: 0o600 });
    }
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    for (const name of OLD_FORMAT_FILES) {
      expect(existsSync(join(conn, name)), name).toBe(false);
      expect(existsSync(join(machineDir(), name)), name).toBe(false);
    }
    expect(existsSync(credFile())).toBe(true);
  });

  it("puts the device in ~/.capybara/devices and its workspace in ~/.capybara/workspace", async () => {
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    const workspace = join(home, ".capybara", "workspace", "env-1");
    expect(readCredential(stateDir())).toMatchObject({
      dir: join(home, ".capybara", "devices", "env-1"),
      protocol: 10,
    });
    expect(statSync(workspace).mode & 0o777).toBe(0o700);
    expect(out.join("\n")).toContain(`workspace ${workspace}`);
  });

  it("prints the consent text with what the sandbox leaves open", async () => {
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    const text = out.join("\n");
    expect(text).toContain(CONSENT_TEXT.en);
    for (const residual of [
      "reached from your local network",
      "share its loopback",
      "Directories on your PATH",
      "separate git dir",
      "hard link",
      "`git init`, `git clone`",
      "~/.capybara/workspace",
    ])
      expect(CONSENT_TEXT.en).toContain(residual);
    for (const residual of [
      "局域网",
      "回环",
      "PATH",
      "git 目录",
      "硬链接",
      "git init",
      "~/.capybara/workspace",
    ])
      expect(CONSENT_TEXT.zh).toContain(residual);
    for (const gone of ["ceiling", "project reach", "allowlist"]) expect(text).not.toContain(gone);
  });

  it("a new login removes an earlier release's state directory and never sweeps another connection", async () => {
    // an earlier release's state, with a credential of a device it served
    const old = join(home, ".config", "capybara-device");
    mkdirSync(join(old, "connections", "dev-old"), { recursive: true });
    writeFileSync(join(old, "connections", "dev-old", "credential.json"), "{}", { mode: 0o600 });
    // another connection of this machine with old-format files and a staged runtime copy
    const other = stateDir("dev-other");
    mkdirSync(join(other, "operation-runtime", "x"), { recursive: true });
    writeFileSync(join(other, "policy.json"), "{}", { mode: 0o600 });
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(out).toContain(`Removed the state directory of an earlier release: ${old}`);
    expect(existsSync(join(other, "policy.json"))).toBe(true);
    expect(existsSync(join(other, "operation-runtime"))).toBe(true);
    expect(existsSync(credFile())).toBe(true);
  });

  it("with XDG_CONFIG_HOME=$HOME, a ~/capybara-device holding work is left in place", async () => {
    // old releases kept people's working directories in ~/capybara-device
    const work = join(home, "capybara-device");
    mkdirSync(join(work, "project", "src"), { recursive: true });
    writeFileSync(join(work, "project", "src", "main.ts"), "work");
    runEnv = { XDG_CONFIG_HOME: home };
    try {
      tokenAnswers = [granted];
      expect(await run(["login", "--url", base])).toBe(0);
    } finally {
      runEnv = {};
    }
    expect(existsSync(join(work, "project", "src", "main.ts"))).toBe(true);
    expect(out.join("\n")).toContain(`Left ${work} in place`);
    expect(out.join("\n")).not.toContain(
      `Removed the state directory of an earlier release: ${work}`,
    );
  });

  it("with XDG_CONFIG_HOME=$HOME, removes the old state and keeps the working directories beside it", async () => {
    // the merge-base layout: state and working directories both in ~/capybara-device
    const old = join(home, "capybara-device");
    const conn = join(old, "connections", "dev");
    mkdirSync(conn, { recursive: true });
    writeFileSync(join(old, "machine.json"), "{}");
    writeFileSync(join(conn, "credential.json"), JSON.stringify({ dir: join(old, "dev") }));
    writeFileSync(join(conn, "policy.json"), "{}");
    writeFileSync(join(conn, "service.log"), "log");
    writeFileSync(join(conn, "credential.json.123.tmp"), "{}");
    mkdirSync(join(old, "run"), { recursive: true });
    writeFileSync(join(old, "run", "x.sock"), "");
    mkdirSync(join(old, ".install-cache", "pkg"), { recursive: true });
    mkdirSync(join(old, "dev", "workspace"), { recursive: true });
    writeFileSync(join(old, "dev", "workspace", "f"), "work");
    // a file in a connection directory that is not the program's stays too
    writeFileSync(join(conn, "notes.txt"), "mine");
    runEnv = { XDG_CONFIG_HOME: home };
    try {
      tokenAnswers = [granted];
      expect(await run(["login", "--url", base])).toBe(0);
    } finally {
      runEnv = {};
    }
    expect(readFileSync(join(old, "dev", "workspace", "f"), "utf8")).toBe("work");
    expect(readFileSync(join(conn, "notes.txt"), "utf8")).toBe("mine");
    for (const gone of [
      "machine.json",
      "run",
      ".install-cache",
      "connections/dev/credential.json",
      "connections/dev/policy.json",
      "connections/dev/service.log",
      "connections/dev/credential.json.123.tmp",
    ]) {
      expect(existsSync(join(old, gone)), gone).toBe(false);
    }
    expect(out.join("\n")).toContain(
      `Left ${old} (holds files that are not state: connections, dev)`,
    );
    expect(out.join("\n")).not.toContain(
      `Removed the state directory of an earlier release: ${old}`,
    );
  });

  it("never removes a program directory that holds a stored working directory", async () => {
    const old = join(home, ".config", "capybara-device");
    const conn = join(old, "connections", "dev");
    mkdirSync(conn, { recursive: true });
    // a credential naming a working directory inside the old program's `run` tree
    writeFileSync(join(conn, "credential.json"), JSON.stringify({ dir: join(old, "run", "w") }));
    mkdirSync(join(old, "run", "w"), { recursive: true });
    writeFileSync(join(old, "run", "w", "f"), "work");
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(readFileSync(join(old, "run", "w", "f"), "utf8")).toBe("work");
    expect(existsSync(join(conn, "credential.json"))).toBe(false);
    expect(out.join("\n")).toContain(`Left ${old} (holds files that are not state: run)`);
  });

  it("leaves a capybara-device directory without old-state markers, or a symlinked one", async () => {
    // a directory without markers, and a connections entry that is a symlink to a credential
    const old = join(home, ".config", "capybara-device");
    const elsewhere = join(home, "elsewhere");
    mkdirSync(join(elsewhere, "dev-x"), { recursive: true });
    writeFileSync(join(elsewhere, "dev-x", "credential.json"), "{}");
    mkdirSync(join(old, "connections"), { recursive: true });
    symlinkSync(join(elsewhere, "dev-x"), join(old, "connections", "dev-x"));
    writeFileSync(join(old, "notes.txt"), "mine");
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(existsSync(join(old, "notes.txt"))).toBe(true);
    expect(existsSync(join(elsewhere, "dev-x", "credential.json"))).toBe(true);
    expect(out.join("\n")).toContain(`Left ${old} in place`);
    // a symlinked old state directory is not followed either
    rmSync(old, { recursive: true });
    mkdirSync(join(elsewhere, "state"), { recursive: true });
    writeFileSync(join(elsewhere, "state", "machine.json"), "{}");
    symlinkSync(join(elsewhere, "state"), old);
    out.length = 0;
    tokenAnswers = [grantedAs({ deviceId: "env-2" })];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(existsSync(join(elsewhere, "state", "machine.json"))).toBe(true);
    expect(out.join("\n")).toContain(`Left ${old} in place`);
  });

  it("tightens a machine directory other users can read to 0700", async () => {
    mkdirSync(machineDir(), { recursive: true, mode: 0o755 });
    chmodSync(machineDir(), 0o755);
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    expect(statSync(machineDir()).mode & 0o777).toBe(0o700);
  });

  it("a machine.json of another format version stops the login before the browser opens", async () => {
    mkdirSync(machineDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(machineDir(), "machine.json"), `${JSON.stringify({ version: 2 })}\n`, {
      mode: 0o600,
    });
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(1);
    expect(err.join("\n")).toContain("format version 2");
    expect(opened).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe("status and logout", () => {
  it("status reports not logged in", async () => {
    expect(await run(["status"])).toBe(1);
    expect(out).toEqual(["No connection. Run capybara-device login --url <url>."]);
    out.length = 0;
    expect(await run(["status", "--json"])).toBe(1);
    expect(JSON.parse(out[0] ?? "")).toEqual({ connections: [], unreadable: [] });
  });

  const loggedIn = (deviceId = "env-1") => {
    const connDir = connectionDir(machineDir(), deviceId);
    mkdirSync(connDir, { recursive: true, mode: 0o700 });
    writeCredential(connDir, { ...flatCredential(), deviceId });
    return connDir;
  };

  it("status shows the login without the credential; logout removes it", async () => {
    const connDir = loggedIn();
    expect(await run(["status", "--json"])).toBe(0);
    const shown = JSON.parse(out[0] ?? "");
    expect(shown.connections[0]).toMatchObject({ deviceId: "env-1" });
    expect(JSON.stringify(shown)).not.toContain("cap_dev_secret");
    expect(await run(["logout"])).toBe(0);
    expect(existsSync(join(connDir, "credential.json"))).toBe(false);
    // the credential was given up at the deployment (#1556 e4)
    expect(seen).toContainEqual({
      path: "/api/v1/device/logout",
      csrf: "1",
      body: { credential: "cap_dev_secret" },
    });
  });

  it("logout still forgets the credential when the deployment cannot be reached", async () => {
    const connDir = loggedIn();
    await new Promise((r) => server.close(r));
    // the server is restarted by beforeEach for the next test; this one finds nothing listening
    server = createServer();
    out.length = 0;
    expect(await run(["logout"])).toBe(0);
    expect(existsSync(join(connDir, "credential.json"))).toBe(false);
    const said = out.join("\n");
    expect(said).toContain("The deployment could not be reached");
    expect(said).toContain(`it stays valid at ${base} until the device is removed there`);
    expect(said).toContain("choose this device and delete it");
  });

  it("logout stops the running program before forgetting the credential", async () => {
    const state = loggedIn();
    const credFile = () => join(state, "credential.json");
    writePid(state, 999_001);
    const alive = new Set([999_001]);
    const sent: Array<[number, string | number | undefined]> = [];
    let credAtSigterm: boolean | undefined;
    const kill = ((pid: number, sig?: string | number) => {
      sent.push([pid, sig]);
      if (!alive.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      if (sig === "SIGTERM") {
        alive.delete(pid);
        credAtSigterm = existsSync(credFile());
      }
      return true;
    }) as typeof process.kill;
    out.length = 0;
    expect(await run(["logout"], "linux", kill)).toBe(0);
    expect(sent).toContainEqual([999_001, "SIGTERM"]);
    expect(credAtSigterm).toBe(true);
    expect(out[0]).toContain("Stopping the running capybara-device (pid 999001)");
    expect(existsSync(credFile())).toBe(false);
    expect(existsSync(pidPath(state))).toBe(true); // the program removes its own pid file
  });

  it("logout retains the credential when the program does not exit in time", async () => {
    const state = loggedIn();
    const credFile = () => join(state, "credential.json");
    writePid(state, 999_002);
    const kill = (() => true) as unknown as typeof process.kill;
    const lines: string[] = [];
    const errs: string[] = [];
    const code = await logout(
      { stateDir: state, deviceId: "env-1" },
      {
        out: (l) => lines.push(l),
        err: (l) => errs.push(l),
        home,
        platform: "linux",
        kill,
        ps: ourPs,
        sleep: async () => {},
        waitMs: 300,
      },
    );
    expect(code).toBe(1);
    expect(errs[0]).toContain("still running");
    expect(existsSync(credFile())).toBe(true);
  });
});

describe("logout and re-login refuse each other", () => {
  const pin = { deviceId: "env-1", deployment: base, orgId: "o", ino: 1, sha256: "x" };
  it("login refuses while logout is open", async () => {
    updateOperations(machineDir(), "env-1", () => ({
      revision: 0,
      logout: { id: "l", pin, phase: "pending" },
    }));
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(1);
    expect(err.join("\n")).toContain("nothing was stored");
    expect(existsSync(join(connectionDir(machineDir(), "env-1"), "credential.json"))).toBe(false);
  });

  it("logout refuses while a re-login operation is open", async () => {
    const connDir = connectionDir(machineDir(), "env-1");
    mkdirSync(connDir, { recursive: true, mode: 0o700 });
    writeCredential(connDir, { ...flatCredential(), deviceId: "env-1" });
    updateOperations(machineDir(), "env-1", () => ({
      revision: 0,
      relogin: {
        attempt: "r",
        phase: "preparing",
        deployment: base,
        orgId: "org-1",
        deviceId: "env-1",
        predecessorId: "m-A",
        original: { generation: null, pin },
        candidate: { generation: "r" },
      },
    }));
    expect(await run(["logout"])).toBe(1);
    expect(err.join("\n")).toContain("re-login");
    expect(existsSync(join(connDir, "credential.json"))).toBe(true);
    expect(seen.filter((s) => s.path === "/api/v1/device/logout")).toEqual([]);
  });
});

/**
 * A login into the connection directory of a device this computer logged out of: the device keeps
 * its id, workspace and connection directory, and the new credential goes in once nothing is owed.
 * Anything owed, another deployment or organization, or an unknown state refuses, and the issued
 * credential that was never stored is given up at once.
 */
describe("login attaches to a logged-out connection of the same device", () => {
  const events = () =>
    out.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
  const fresh = grantedAs({ credential: "cap_dev_fresh" });
  const givenUp = () => seen.filter((s) => s.path === "/api/v1/device/logout").map((s) => s.body);

  /** Logs in to env-1, leaves a file in its workspace, then logs out completely. */
  async function loggedOut(): Promise<string> {
    tokenAnswers = [granted];
    expect(await run(["login", "--url", base])).toBe(0);
    writeFileSync(join(deviceWorkspace(machineDir(), "env-1"), "notes.txt"), "kept");
    expect(await run(["logout"])).toBe(0);
    const conn = stateDir();
    expect(existsSync(credFile())).toBe(false);
    expect((readOperations(machineDir(), "env-1") as OperationRecord).logout?.phase).toBe("done");
    seen.length = 0;
    out.length = 0;
    err.length = 0;
    return conn;
  }

  it("logs in again into the same directory, keeps the workspace, and the device starts", async () => {
    const conn = await loggedOut();
    tokenAnswers = [fresh];
    expect(await run(["login", "--url", base, "--json"])).toBe(0);
    expect(events().at(-1)).toMatchObject({ event: "done", deviceId: "env-1" });
    expect(readCredential(conn)).toMatchObject({
      credential: "cap_dev_fresh",
      deviceId: "env-1",
      orgId: "org-1",
      url: base,
    });
    expect(readFileSync(join(deviceWorkspace(machineDir(), "env-1"), "notes.txt"), "utf8")).toBe(
      "kept",
    );
    expect(givenUp()).toEqual([]);

    const phases: string[] = [];
    const startErr: string[] = [];
    const code = await start({
      stateDir: conn,
      out: () => {},
      err: (l) => startErr.push(l),
      env: {},
      // without it, start checks this machine's real sandbox and may warn into startErr
      sandboxAvailable: () => ({ ok: true }),
      proc: Object.assign(new EventEmitter(), { pid: 4800 }) as never,
      createStaged: () =>
        ({
          initialize: async () => {
            phases.push("recover");
          },
          dispose: async () => {},
        }) as unknown as StagedDevice,
      connectStaged: (_d, opts) => {
        phases.push(opts?.settleOnly ? "settle" : "ready");
        expect(opts?.credential?.()?.credential).toBe("cap_dev_fresh");
        return { done: Promise.resolve(0), drain: () => {}, stop: () => {} };
      },
    });
    expect(startErr).toEqual([]);
    expect(code).toBe(0);
    expect(phases).toEqual(["recover", "ready"]);
  });

  it("an owed journal entry refuses the login, and the issued credential is given up", async () => {
    const conn = await loggedOut();
    writeFileSync(
      join(conn, "operation-journal-v9-0a.json"),
      JSON.stringify({ entries: [{ tag: "t-owed", state: "running" }] }),
    );
    tokenAnswers = [fresh];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    const last = events().at(-1);
    expect(last).toMatchObject({ event: "error", code: "device_id_in_use" });
    expect(String(last?.message)).toContain("command t-owed may still run");
    expect(String(last?.message)).toContain("nothing was stored");
    expect(existsSync(credFile())).toBe(false);
    expect(givenUp()).toEqual([{ credential: "cap_dev_fresh" }]);
  });

  it.each([
    ["another deployment", { url: "localhost" }],
    ["another organization", { orgId: "org-2" }],
  ])("a directory logged out of %s refuses the login", async (_, change) => {
    await loggedOut();
    const url = "url" in change ? base.replace("127.0.0.1", "localhost") : base;
    tokenAnswers = [
      grantedAs({ credential: "cap_dev_fresh", ...("orgId" in change && { orgId: "org-2" }) }),
    ];
    expect(await run(["login", "--url", url, "--json"])).toBe(1);
    const last = events().at(-1);
    expect(last).toMatchObject({ event: "error", code: "device_id_in_use" });
    expect(String(last?.message)).toContain(
      "url" in change ? "another deployment" : "another organization",
    );
    expect(existsSync(credFile())).toBe(false);
    expect(givenUp()).toEqual([{ credential: "cap_dev_fresh" }]);
  });

  it.each([
    ["answers with an error", "error"],
    ["drops the connection", "drop"],
  ] as const)(
    "when the give-up %s, the refusal says to sign the machine out in Devices and attach again",
    async (_, answer) => {
      const conn = await loggedOut();
      writeFileSync(
        join(conn, "operation-journal-v9-0a.json"),
        JSON.stringify({ entries: [{ tag: "t-owed", state: "running" }] }),
      );
      logoutAnswer = answer;
      tokenAnswers = [fresh];
      expect(await run(["login", "--url", base, "--json"])).toBe(1);
      const message = String(events().at(-1)?.message);
      expect(message).not.toContain("was given up");
      expect(message).toContain(`Open Devices on ${base}`);
      expect(message).toContain("attach to the same device");
      expect(existsSync(credFile())).toBe(false);
    },
  );

  it("a running program in the directory refuses the login", async () => {
    const conn = await loggedOut();
    writePid(conn, process.pid);
    tokenAnswers = [fresh];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    const last = events().at(-1);
    expect(last).toMatchObject({ event: "error", code: "device_id_in_use" });
    expect(String(last?.message)).toContain(`its program may run (pid ${process.pid})`);
    expect(existsSync(credFile())).toBe(false);
    expect(givenUp()).toEqual([{ credential: "cap_dev_fresh" }]);
  });

  it("an unacknowledged consent reduction refuses the login", async () => {
    const conn = await loggedOut();
    // the old login's consent, read with its (now removed) credential
    const store = new ConsentStore(conn, "cap_dev_secret");
    const consent = store.read();
    expect(
      store.lower({ epoch: consent.epoch, revision: consent.revision + 1, outsideSandbox: false })
        .complete,
    ).toBe(false);
    tokenAnswers = [fresh];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    expect(String(events().at(-1)?.message)).toContain("a consent reduction is not acknowledged");
    expect(existsSync(credFile())).toBe(false);
  });

  it("a deployment URL differing only in case or a trailing slash still attaches", async () => {
    await loggedOut();
    // a record written with another spelling of the same deployment
    updateOperations(machineDir(), "env-1", (r) => {
      const record = r as OperationRecord;
      const logout = record.logout as NonNullable<OperationRecord["logout"]>;
      const deployment = `${base.replace("http://", "HTTP://")}/`;
      return { ...record, logout: { ...logout, pin: { ...logout.pin, deployment } } };
    });
    tokenAnswers = [fresh];
    expect(await run(["login", "--url", base, "--json"])).toBe(0);
    expect(readCredential(stateDir())?.credential).toBe("cap_dev_fresh");
  });

  it("a directory without a finished logout of this program refuses the login", async () => {
    const conn = await loggedOut();
    // the record is gone: whose directory this was can no longer be told
    rmSync(join(machineDir(), "operations", "env-1.json"));
    expect(existsSync(conn)).toBe(true);
    tokenAnswers = [fresh];
    expect(await run(["login", "--url", base, "--json"])).toBe(1);
    expect(events().at(-1)).toMatchObject({ event: "error", code: "device_id_in_use" });
    expect(existsSync(credFile())).toBe(false);
  });
});

describe("platform", () => {
  it("every command exits 1 on native Windows", async () => {
    for (const argv of [["login", "--url", base], ["status"], ["logout"], ["start"]]) {
      err.length = 0;
      expect(await run(argv, "win32")).toBe(1);
      expect(err[0]).toBe(
        "capybara-device runs on macOS and Linux. On Windows run it inside WSL2.",
      );
    }
  });
});
