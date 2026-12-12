import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import type { KernelRequest } from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLog } from "../src/command-log.js";
import { attachExecTimings } from "../src/exec/exec-timing.js";
import type { MacOperationBackend } from "../src/exec/mac-operation-backend.js";
import { type StagedOwner, serveOperationV3 } from "../src/server-ops.js";
import { testOwner } from "./helpers/no-widening.js";

/** The widening parts these tests treat as signed (the signatures have their own tests). */
const SIGNED = { roots: ["/work"], outside: true };

// The local command log: one line per executed operation (its isolation, actor and the source of
// its rules). Best effort; never a secret.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "device-command-log-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const never = new AbortController().signal;
const scope = (profile: "approve-for-me" | "full-access", tag = "t1") => ({
  operationId: `op-${tag}`,
  admitBeforeMs: 1000,
  deviceId: "d",
  rootConversationId: "conv_1",
  profileRevision: 0,
  ceilingRevision: "c",
  profile,
  actor: { accountId: "acc_1", conversationId: "conv_1" },
  tag,
  rules: {
    writeRoots: ["/work"],
    privateHosts: [],
    publicNetwork: "open",
    ...(profile === "full-access" && { outsideSandbox: true }),
  },
});
const request = (op: string, args: unknown, id = "q") =>
  ({ type: "req", id, op, args, deadlineMs: 1000 }) as KernelRequest;
const lines = (): Record<string, unknown>[] => {
  const file = join(dir, "commands.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
};

function owner(log: CommandLog = new CommandLog(dir)): StagedOwner {
  return testOwner(SIGNED, { log });
}

/** A backend whose exec answers `result` (or throws it) and whose background start answers a ref. */
function backend(result: unknown) {
  const run = async () => {
    if (result instanceof Error) throw result;
    return result;
  };
  return {
    operation: async () => ({ exec: run }),
    background: {
      start: async () => ({ id: "bg_1", operationId: "op-bg", deviceId: "d" }),
      status: async () => ({ state: "running" }),
    },
  } as unknown as MacOperationBackend;
}
const OK = { stdout: "", stderr: "", exitCode: 3, truncated: false, timedOut: false };
const execArgs = (profile: "approve-for-me" | "full-access", extra: object = {}) => ({
  scope: scope(profile),
  command: "echo $TOKEN",
  timeoutMs: 100,
  maxOutputBytes: 100,
  env: { TOKEN: "s3cr3t-value" },
  ...extra,
});

describe("protocol 3 operations in the command log", () => {
  it("logs a restricted exec with its actor, tag and exit code; never the command or env", async () => {
    const res = await serveOperationV3(
      backend(OK),
      { id: "d" },
      request("exec", execArgs("approve-for-me")),
      never,
      undefined,
      owner(),
    );
    expect(res).toMatchObject({ ok: true });
    expect(lines()).toEqual([
      {
        time: expect.any(String),
        op: "exec",
        tag: "t1",
        actor: { accountId: "acc_1", conversationId: "conv_1" },
        exitCode: 3,
        isolation: "restricted",
        detail: "rules: write /work; private none",
        timings: { receive: expect.any(Number) },
      },
    ]);
    const raw = readFileSync(join(dir, "commands.log"), "utf8");
    expect(raw).not.toContain("s3cr3t-value");
    expect(raw).not.toContain("echo");
  });

  it("logs an outside-sandbox exec as full with its call approval, and the next exec restricted again", async () => {
    // a call approved to run outside the sandbox under the conversation's restricted profile
    const escalated = {
      ...scope("approve-for-me", "t2"),
      rules: { ...scope("approve-for-me").rules, outsideSandbox: true },
    };
    const o = owner();
    await serveOperationV3(
      backend(OK),
      { id: "d" },
      request("exec", execArgs("approve-for-me", { scope: escalated })),
      never,
      undefined,
      o,
    );
    await serveOperationV3(
      backend(OK),
      { id: "d" },
      request("exec", execArgs("approve-for-me")),
      never,
      undefined,
      o,
    );
    const [first, second] = lines();
    expect(first).toMatchObject({
      op: "exec",
      tag: "t2",
      isolation: "full",
      grantSource: "call approval",
    });
    expect(second).toMatchObject({ op: "exec", tag: "t1", isolation: "restricted" });
    expect(second).not.toHaveProperty("grantSource");
    expect(readFileSync(join(dir, "commands.log"), "utf8")).not.toContain("echo");
  });

  it("logs a background start and a failed exec (the error kind only)", async () => {
    const o = owner();
    await serveOperationV3(
      backend(OK),
      { id: "d" },
      request("backgroundStart", {
        ...execArgs("approve-for-me"),
        taskId: "task_1",
        outputPath: "/work/out",
        retainUntilMs: 2000,
      }),
      never,
      undefined,
      o,
    );
    await serveOperationV3(
      backend(new SandboxScopeDeniedError("/secret/path is outside")),
      { id: "d" },
      request("exec", execArgs("approve-for-me")),
      never,
      undefined,
      o,
    );
    expect(lines()).toEqual([
      expect.objectContaining({ op: "backgroundStart", exitCode: null, isolation: "restricted" }),
      expect.objectContaining({
        op: "exec",
        exitCode: null,
        detail: "failed (denied); rules: write /work; private none",
      }),
    ]);
    expect(readFileSync(join(dir, "commands.log"), "utf8")).not.toContain("/secret/path");
  });

  it("logs where an exec's time went, and never sends it to the deployment", async () => {
    const result = { ...OK };
    attachExecTimings(result, { worker: 4, wrap: 2, run: 1, teardown: 1, total: 9, reused: true });
    const res = await serveOperationV3(
      backend(result),
      { id: "d" },
      request("exec", execArgs("approve-for-me")),
      never,
      undefined,
      owner(),
    );
    expect(res).toMatchObject({ ok: true });
    expect(JSON.stringify(res)).not.toContain("timings");
    expect(JSON.stringify(res)).not.toContain("reused");
    expect(lines()[0]?.timings).toEqual({
      worker: 4,
      wrap: 2,
      run: 1,
      teardown: 1,
      total: 9,
      reused: true,
      receive: expect.any(Number),
    });
  });

  it("a log that cannot be written never fails or blocks the operation", async () => {
    const broken = new CommandLog(dir);
    vi.spyOn(broken, "append").mockImplementation(() => {
      throw new Error("disk full");
    });
    const res = await serveOperationV3(
      backend(OK),
      { id: "d" },
      request("exec", execArgs("approve-for-me")),
      never,
      undefined,
      owner(broken),
    );
    expect(res).toMatchObject({ ok: true, result: { exitCode: 3 } });
    // a log path that is a directory: the real log swallows the failure too
    mkdirSync(join(dir, "commands.log"));
    const real = await serveOperationV3(
      backend(OK),
      { id: "d" },
      request("exec", execArgs("approve-for-me")),
      never,
      undefined,
      owner(),
    );
    expect(real).toMatchObject({ ok: true });
  });
});

describe("the log files", () => {
  it("tightens an existing commands.log and commands.log.1 to 0600 when the log is opened", () => {
    for (const name of ["commands.log", "commands.log.1"]) {
      writeFileSync(join(dir, name), "{}\n");
      chmodSync(join(dir, name), 0o644);
    }
    new CommandLog(dir);
    for (const name of ["commands.log", "commands.log.1"])
      expect((statSync(join(dir, name)).mode & 0o777).toString(8), name).toBe("600");
  });
});
