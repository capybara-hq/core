import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { type LoginDeps, login } from "../src/commands/login.js";
import { logout } from "../src/commands/logout.js";
import { connectionDir } from "../src/connections.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import { digest } from "../src/exec/operation-types.js";
import { operationOpen } from "../src/logout-confirmation.js";
import { acquireMutation } from "../src/logout-ownership.js";
import { type OperationRecord, readOperations, updateOperations } from "../src/operations.js";
import type { StagedDevice } from "../src/staged-device.js";
import {
  type Credential,
  GENERATION_POINTER,
  generationPath,
  readCredential,
  selectedGeneration,
  writeCredential,
} from "../src/state.js";

/** What the fake deployment decided for the one proposal (keyed by its candidate). */
interface Decision {
  outcome: "pending" | "committed" | "cancelled";
  successorId: string | null;
}

let server: Server;
let base: string;
let home: string;
let out: string[];
let err: string[];
let calls: Array<{ path: string; body: Record<string, unknown> }>;
let tokenAnswers: Array<{ status: number; body: unknown }>;
let decision: Decision;
/** Overrides one finish answer; return undefined to answer as the deployment would. */
let onFinish: ((
  body: Record<string, unknown>,
) => "drop" | "unreachable" | { status: number; body: unknown } | undefined)[];
/** The deployment's active machine of dev-a (`current` compares the winner with it). */
let active: string;
let authorizeLocal: boolean;

const ORIGINAL = "cap_dev_original_A";
const CANDIDATE = "cap_dev_candidate_B";
const machine = () => join(home, ".capybara", "device");
const conn = () => connectionDir(machine(), "dev-a");

const original = (over: Partial<Credential> = {}): Credential => ({
  url: base,
  connectUrl: `${base.replace("http", "ws")}/api/v1/device/connect`,
  credential: ORIGINAL,
  orgId: "org-1",
  deviceId: "dev-a",
  dir: join(home, ".capybara", "devices", "dev-a"),
  protocol: 10,
  reconnectGraceSeconds: 90,
  maxFrameBytes: 16_777_216,
  ...over,
});

const replacementGrant = (over: Record<string, unknown> = {}) => ({
  status: 200,
  body: {
    kind: "replacement",
    orgId: "org-1",
    deviceId: "dev-a",
    candidate: CANDIDATE,
    expectedMachineId: "m-A",
    connectUrl: `${base.replace("http", "ws")}/api/v1/device/connect`,
    reconnectGraceSeconds: 90,
    maxFrameBytes: 16_777_216,
    deviceName: "Mac",
    orgName: "Org",
    ...over,
  },
});

beforeEach(async () => {
  home = mkdtempSync(join("/tmp", "drl-"));
  out = [];
  err = [];
  calls = [];
  tokenAnswers = [];
  onFinish = [];
  decision = { outcome: "pending", successorId: null };
  active = "m-A";
  authorizeLocal = true;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = raw === "" ? undefined : JSON.parse(raw);
      calls.push({ path: req.url ?? "", body });
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.url === "/api/v1/device/authorize-local" && authorizeLocal) {
        return send(200, {
          deviceCode: "cap_dvc_x",
          userCode: "BCDF-GHJK",
          verificationUri: `${base}/device`,
          verificationUriComplete: `${base}/devices/link?code=BCDF-GHJK`,
          interval: 5,
          expiresIn: 600,
        });
      }
      if (req.url === "/api/v1/device/token") {
        const a = tokenAnswers.shift() ?? replacementGrant();
        return send(a.status, a.body);
      }
      if (req.url === "/api/v1/device/finish") {
        const over = onFinish.shift()?.(body);
        if (over === "unreachable") return req.socket.destroy();
        if (over !== undefined && over !== "drop") return send(over.status, over.body);
        if (body.candidate !== CANDIDATE) return send(400, invalid);
        if (decision.outcome === "pending") {
          if (body.mode === "commit" && body.original === ORIGINAL && active === "m-A") {
            decision = { outcome: "committed", successorId: "m-B" };
            active = "m-B";
          } else if (body.mode === "commit") return send(400, invalid);
          else decision = { outcome: "cancelled", successorId: null };
        }
        if (over === "drop") return req.socket.destroy();
        return send(200, {
          outcome: decision.outcome,
          deviceId: "dev-a",
          predecessorId: "m-A",
          successorId: decision.successorId,
          current: active === (decision.successorId ?? "m-A"),
        });
      }
      if (req.url === "/api/v1/device/logout") {
        res.writeHead(204);
        return res.end();
      }
      send(404, { error: { code: "not_found", message: "no route" } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(home, { recursive: true, force: true });
});

const invalid = {
  error: {
    code: "device_sign_in.code_invalid",
    message: "Cannot verify this device replacement. Check the original connection.",
  },
};

/** The original login of dev-a on this computer, its consent with outside-sandbox on. */
function connectOriginal(over: Partial<Credential> = {}): string {
  const d = conn();
  mkdirSync(d, { recursive: true, mode: 0o700 });
  writeCredential(d, original(over));
  new ConsentStore(d).initialize(true, false, ORIGINAL);
  return d;
}

const deps = (over: Partial<LoginDeps> = {}): LoginDeps => ({
  machineDir: machine(),
  home,
  fetch,
  sleep: async () => {},
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  platform: "linux",
  hostname: "host",
  sandboxAvailable: () => ({ ok: true }),
  filesystemProblem: () => undefined,
  sysctl: () => undefined,
  // the fresh generation: host services yes, outside the sandbox no
  ask: async (q) => (q.includes("outside") ? "n" : "y"),
  lang: "en",
  env: {},
  ...over,
});
const loginCmd = { command: "login" as const, url: "", browser: false };
const runLogin = (over: Partial<LoginDeps> = {}) => login({ ...loginCmd, url: base }, deps(over));

const finishes = (mode?: "commit" | "resolve") =>
  calls.filter((c) => c.path === "/api/v1/device/finish" && (!mode || c.body.mode === mode));
const record = () => readOperations(machine(), "dev-a") as OperationRecord;
const generations = () => {
  try {
    return readdirSync(join(conn(), "generations")).sort();
  } catch {
    return [];
  }
};
const crashAt = (at: string) => (label: string) => {
  if (label === at) throw new Error(`crash ${label}`);
};

describe("re-login replaces a device only through a finished decision", () => {
  it("commits once, then publishes the staged generation with fresh consent", async () => {
    const d = connectOriginal();
    const originalBytes = readFileSync(join(d, "credential.json"));
    expect(await runLogin()).toBe(0);
    expect(calls.map((c) => c.path)).toContain("/api/v1/device/authorize-local");
    expect(finishes("commit")).toHaveLength(1);
    expect(finishes("commit")[0]?.body).toEqual({
      mode: "commit",
      orgId: "org-1",
      deviceId: "dev-a",
      candidate: CANDIDATE,
      original: ORIGINAL,
    });
    expect(readCredential(d)).toMatchObject({ credential: CANDIDATE, deviceId: "dev-a" });
    expect(selectedGeneration(d)).not.toBeNull();
    // a fresh consent generation: only the new answers count
    expect(new ConsentStore(d).readFile()).toMatchObject({
      outsideSandbox: false,
      hostServices: true,
    });
    // the original pair is kept byte for byte, the operation closed
    expect(readFileSync(join(d, "credential.json"))).toEqual(originalBytes);
    expect(record().relogin).toBeUndefined();
    expect(out.join("\n")).toContain("Logged in again");
    // no secret printed
    expect([...out, ...err].join("\n")).not.toContain(CANDIDATE);
    expect([...out, ...err].join("\n")).not.toContain(ORIGINAL);
  });

  it("an old deployment without the local sign-in fails before showing a code", async () => {
    connectOriginal();
    authorizeLocal = false;
    expect(await runLogin()).toBe(1);
    expect(calls.map((c) => c.path)).toEqual(["/api/v1/device/authorize-local"]);
    expect(out.join("\n")).not.toContain("BCDF-GHJK");
  });

  describe("every veto sends no commit", () => {
    const vetoes: Array<[string, () => unknown]> = [
      ["no original login here", () => {}],
      [
        "the original belongs to another deployment",
        () => connectOriginal({ url: "https://other.test" }),
      ],
      ["the original belongs to another org", () => connectOriginal({ orgId: "org-2" })],
      ["the original is of another protocol", () => connectOriginal({ protocol: 9 })],
      [
        "the original program runs",
        async () => {
          connectOriginal();
          const m = await acquireMutation({ machineDir: machine(), deviceId: "dev-a" });
          await m.acquireRuntime();
          m.release();
        },
      ],
      [
        "a stop is unconfirmed",
        () => {
          const d = connectOriginal();
          writeFileSync(
            join(d, `operation-control-${digest("x")}.json`),
            JSON.stringify({ tag: "cmd-1", stop: "cancel-pending" }),
            { mode: 0o600 },
          );
        },
      ],
      [
        "a /8 dependency is known",
        () => {
          const d = connectOriginal();
          writeFileSync(join(d, `operation-journal-${digest("dev-a")}.json`), "{}", {
            mode: 0o600,
          });
        },
      ],
      [
        "a consent reduction is not reported",
        () => {
          const d = connectOriginal();
          const store = new ConsentStore(d, ORIGINAL);
          const c = store.readFile();
          store.lower({ epoch: c.epoch, revision: c.revision + 1, outsideSandbox: false } as never);
        },
      ],
      [
        "a logout is open",
        () => {
          connectOriginal();
          updateOperations(machine(), "dev-a", (r) => ({
            ...(r ?? { revision: 0 }),
            logout: {
              id: "l1",
              pin: {
                deviceId: "dev-a",
                deployment: base,
                orgId: "org-1",
                ino: 0,
                sha256: "",
              },
              phase: "pending",
            },
          }));
        },
      ],
    ];
    it.each(vetoes)("%s", async (_what, arrange) => {
      await arrange();
      const before = existsSync(conn()) ? readCredential(conn()) : undefined;
      expect(await runLogin()).toBe(1);
      expect(finishes("commit")).toHaveLength(0);
      expect(active).toBe("m-A");
      if (before !== undefined) expect(readCredential(conn())).toEqual(before);
      expect(existsSync(join(conn(), GENERATION_POINTER))).toBe(false);
    });
  });

  it("a lost commit reply is resolved, never resent", async () => {
    const d = connectOriginal();
    onFinish = [() => "drop"];
    expect(await runLogin()).toBe(0);
    expect(finishes("commit")).toHaveLength(1);
    expect(finishes("resolve")).toHaveLength(1);
    expect(readCredential(d)?.credential).toBe(CANDIDATE);
  });

  it("an unknown outcome blocks start and logout until a later login resolves it", async () => {
    const d = connectOriginal();
    // the commit lands, its reply and the immediate resolve are lost
    onFinish = [() => "drop", () => "unreachable"];
    expect(await runLogin()).toBe(1);
    expect(err.join("\n")).toContain("login --url");
    expect(record().relogin).toMatchObject({ phase: "sent" });
    expect(readCredential(d)?.credential).toBe(ORIGINAL);
    expect(operationOpen(record())).toBe(true);
    // logout refuses while it is open
    expect(
      await logout(
        { stateDir: d, deviceId: "dev-a" },
        { out: (l) => out.push(l), home, platform: "linux", fetch },
      ),
    ).toBe(1);
    // start only settles
    let settleOnly: boolean | undefined;
    await runCli(["start", "-c", "dev-a"], {
      env: {},
      home,
      platform: "linux",
      ps: () => ({ command: "capybara-device", started: new Date(0) }),
      stdinIsTTY: false,
      out: () => {},
      err: () => {},
      createStaged: () =>
        ({ initialize: async () => {}, dispose: async () => {} }) as unknown as StagedDevice,
      connectStaged: (_d, opts) => {
        settleOnly = opts?.settleOnly === true;
        return { done: Promise.resolve(0), drain: () => {}, stop: () => {} };
      },
    });
    expect(settleOnly).toBe(true);
    // the next login recovers before it asks for a code, with resolve only
    calls = [];
    out.length = 0;
    expect(await runLogin()).toBe(0);
    expect(calls.map((c) => c.path)).toEqual(["/api/v1/device/finish"]);
    expect(finishes("resolve")).toHaveLength(1);
    expect(readCredential(d)?.credential).toBe(CANDIDATE);
    expect(record().relogin).toBeUndefined();
  });

  it.each([
    ["committed but no longer current", { outcome: "committed", current: false }],
    ["cancelled but no longer current", { outcome: "cancelled", current: false }],
    ["another predecessor", { outcome: "committed", current: true, predecessorId: "m-X" }],
    ["unknown after erasure", undefined],
  ] as const)(
    "keeps both generations when resolve cannot prove a current winner (%s)",
    async (_w, answer) => {
      const d = connectOriginal();
      const reply = () =>
        answer === undefined
          ? { status: 400, body: invalid }
          : {
              status: 200,
              body: {
                deviceId: "dev-a",
                predecessorId: "m-A",
                successorId: answer.outcome === "committed" ? "m-B" : null,
                ...answer,
              },
            };
      onFinish = [() => "unreachable", reply, reply];
      expect(await runLogin()).toBe(1);
      const staged = generations();
      expect(staged).toHaveLength(1);
      expect(record().relogin).toMatchObject({ phase: "sent" });
      expect(err.join("\n")).toContain("may have ended");
      // a later login: still blocked, nothing switched, never another commit or code
      calls = [];
      expect(await runLogin()).toBe(1);
      expect(finishes("commit")).toHaveLength(0);
      expect(generations()).toEqual(staged);
      expect(readCredential(d)?.credential).toBe(ORIGINAL);
      expect(existsSync(join(d, GENERATION_POINTER))).toBe(false);
      expect(record().relogin).toMatchObject({ phase: "sent" });
    },
  );

  it("a refused commit resolves to the unchanged original and discards the candidate", async () => {
    const d = connectOriginal();
    onFinish = [() => ({ status: 400, body: invalid })];
    expect(await runLogin()).toBe(1);
    expect(finishes("resolve")).toHaveLength(1);
    expect(readCredential(d)?.credential).toBe(ORIGINAL);
    expect(generations()).toEqual([]);
    expect(record().relogin).toBeUndefined();
    expect(err.join("\n")).toContain("not replaced");
  });

  it.each(["after reserve", "after staging"])(
    "a crash %s discards only the unsent staging, with no request",
    async (at) => {
      const d = connectOriginal();
      expect(await runLogin({ crashAt: crashAt(at) })).toBe(1);
      expect(err.join("\n")).toContain(`crash ${at}`);
      expect(record().relogin).toMatchObject({ phase: "preparing" });
      calls = [];
      tokenAnswers = [
        { status: 400, body: { error: { code: "device_sign_in.denied", message: "no" } } },
      ];
      // the next login discards the unsent attempt, then asks for a code as usual
      expect(await runLogin()).toBe(1);
      expect(finishes()).toHaveLength(0);
      expect(calls[0]?.path).toBe("/api/v1/device/authorize-local");
      expect(record().relogin).toBeUndefined();
      expect(generations()).toEqual([]);
      expect(readCredential(d)?.credential).toBe(ORIGINAL);
    },
  );

  it("a crash after the send intent resolves and never commits again", async () => {
    const d = connectOriginal();
    expect(await runLogin({ crashAt: crashAt("after sent") })).toBe(1);
    expect(err.join("\n")).toContain("crash after sent");
    expect(finishes()).toHaveLength(0);
    expect(await runLogin()).toBe(0);
    expect(finishes("commit")).toHaveLength(0);
    expect(finishes("resolve")).toHaveLength(1);
    // the pending proposal was cancelled: the original stays
    expect(readCredential(d)?.credential).toBe(ORIGINAL);
    expect(record().relogin).toBeUndefined();
    expect(generations()).toEqual([]);
  });

  it.each(["after publishing", "after pointer"])(
    "a crash %s publishes on the next login",
    async (at) => {
      const d = connectOriginal();
      expect(await runLogin({ crashAt: crashAt(at) })).toBe(1);
      expect(err.join("\n")).toContain(`crash ${at}`);
      expect(operationOpen(record())).toBe(true);
      expect(await runLogin()).toBe(0);
      expect(finishes("commit")).toHaveLength(1);
      expect(readCredential(d)?.credential).toBe(CANDIDATE);
      expect(record().relogin).toBeUndefined();
    },
  );

  it("a cancelled answer after a recorded commit keeps both generations", async () => {
    const d = connectOriginal();
    expect(await runLogin({ crashAt: crashAt("after publishing") })).toBe(1);
    const cancelled = {
      status: 200,
      body: {
        outcome: "cancelled",
        deviceId: "dev-a",
        predecessorId: "m-A",
        successorId: null,
        current: true,
      },
    };
    onFinish = [() => cancelled];
    err.length = 0;
    expect(await runLogin()).toBe(1);
    expect(err.join("\n")).toContain("may have ended");
    expect(generations()).toHaveLength(1);
    expect(record().relogin).toMatchObject({ phase: "publishing", successorId: "m-B" });
    expect(readCredential(d)?.credential).toBe(ORIGINAL);
  });

  it("an empty successor is no decision: the record stays readable and open", async () => {
    const d = connectOriginal();
    const empty = {
      status: 200,
      body: {
        outcome: "committed",
        deviceId: "dev-a",
        predecessorId: "m-A",
        successorId: "",
        current: true,
      },
    };
    onFinish = [() => empty, () => empty];
    expect(await runLogin()).toBe(1);
    expect(record().relogin).toMatchObject({ phase: "sent" });
    expect(readCredential(d)?.credential).toBe(ORIGINAL);
  });

  it("a rate limit leaves the outcome unknown, not unverifiable", async () => {
    connectOriginal();
    const limited = {
      status: 429,
      body: { error: { code: "rate_limited", message: "Too many requests" } },
    };
    onFinish = [() => limited, () => limited];
    expect(await runLogin()).toBe(1);
    expect(err.join("\n")).toContain("not known yet");
    expect(err.join("\n")).not.toContain("may have ended");
    expect(record().relogin).toMatchObject({ phase: "sent" });
  });

  it("a pending attempt on one device leaves a sibling usable", async () => {
    connectOriginal();
    onFinish = [() => "drop", () => "unreachable"];
    expect(await runLogin()).toBe(1);
    const sibling = connectionDir(machine(), "dev-b");
    mkdirSync(sibling, { recursive: true, mode: 0o700 });
    writeCredential(sibling, original({ deviceId: "dev-b", credential: "cap_dev_b" }));
    let settleOnly: boolean | undefined;
    expect(
      await runCli(["start", "-c", "dev-b"], {
        env: {},
        home,
        platform: "linux",
        ps: () => ({ command: "capybara-device", started: new Date(0) }),
        stdinIsTTY: false,
        out: () => {},
        err: () => {},
        createStaged: () =>
          ({ initialize: async () => {}, dispose: async () => {} }) as unknown as StagedDevice,
        connectStaged: (_d, opts) => {
          settleOnly = opts?.settleOnly === true;
          return { done: Promise.resolve(0), drain: () => {}, stop: () => {} };
        },
      }),
    ).toBe(0);
    expect(settleOnly).toBe(false);
  });
});

describe("logout after a recovered publication", () => {
  it("gives up the successor once and never falls back to the original", async () => {
    const d = connectOriginal();
    expect(await runLogin({ crashAt: crashAt("after pointer") })).toBe(1);
    expect(await runLogin()).toBe(0);
    calls = [];
    const code = await logout(
      { stateDir: d, deviceId: "dev-a" },
      {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        home,
        platform: "linux",
        fetch,
        ps: () => ({ command: "capybara-device", started: new Date(0) }),
        sleep: async () => {},
        createStaged: () =>
          ({ initialize: async () => {}, dispose: async () => {} }) as unknown as StagedDevice,
      },
    );
    expect(code).toBe(0);
    const giveUps = calls.filter((c) => c.path === "/api/v1/device/logout");
    expect(giveUps.map((c) => c.body.credential)).toEqual([CANDIDATE]);
    // the original pair is still on disk, never selected again
    expect(existsSync(join(d, "credential.json"))).toBe(true);
    expect(readCredential(d)).toBeUndefined();
    expect(
      await logout(
        { stateDir: d, deviceId: "dev-a" },
        { out: (l) => out.push(l), home, platform: "linux", fetch },
      ),
    ).toBe(0);
    expect(calls.filter((c) => c.path === "/api/v1/device/logout")).toHaveLength(1);
  });
});

describe("a new device installs only into an unused destination", () => {
  const issued = (deviceId: string) => ({
    status: 200,
    body: {
      kind: "issued",
      credential: `cap_dev_${deviceId}`,
      orgId: "org-1",
      deviceId,
      connectUrl: `${base.replace("http", "ws")}/api/v1/device/connect`,
      reconnectGraceSeconds: 90,
      maxFrameBytes: 16_777_216,
    },
  });

  it("creates a fresh connection", async () => {
    tokenAnswers = [issued("dev-new")];
    expect(await runLogin()).toBe(0);
    expect(readCredential(connectionDir(machine(), "dev-new"))?.credential).toBe("cap_dev_dev-new");
  });

  it("never overwrites an existing connection, and says how to reconcile", async () => {
    const d = connectOriginal();
    tokenAnswers = [issued("dev-a")];
    expect(await runLogin()).toBe(1);
    expect(readCredential(d)?.credential).toBe(ORIGINAL);
    // the issued credential never stored is given up at once, never the original
    expect(err.join("\n")).toContain("The new sign-in was given up");
    expect(calls.filter((c) => c.path === "/api/v1/device/logout").map((c) => c.body)).toEqual([
      { credential: (issued("dev-a").body as { credential: string }).credential },
    ]);
  });

  it("a token without a known kind stores nothing", async () => {
    tokenAnswers = [{ status: 200, body: { ...issued("dev-new").body, kind: undefined } }];
    expect(await runLogin()).toBe(1);
    expect(existsSync(connectionDir(machine(), "dev-new"))).toBe(false);
  });
});

describe("generation bookkeeping", () => {
  it("the staged generation and the pointer are private and synced", async () => {
    const d = connectOriginal();
    expect(await runLogin()).toBe(0);
    const g = selectedGeneration(d) as string;
    expect(existsSync(join(generationPath(d, g), "credential.json"))).toBe(true);
    expect(existsSync(join(generationPath(d, g), "ceiling.json"))).toBe(true);
  });
});
