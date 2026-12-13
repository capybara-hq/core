import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { outsideSandboxSubject } from "@capybara-hq/plugin-sdk";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  type KernelRequest,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deploymentOutdatedMessage, outdatedMessage } from "../src/client.js";
import {
  createMacOperationBackend,
  type MacOperationBackend,
} from "../src/exec/mac-operation-backend.js";
import { serveOperationV9 } from "../src/server-ops.js";
import {
  DEVICE,
  type Machine,
  machine,
  rules,
  statement,
  T0,
  WORKSPACE,
} from "./helpers/signing.js";

const exec = {
  command: "true",
  tag: "test",
  actor: { accountId: "a", conversationId: "c" },
  timeoutMs: 1000,
  maxOutputBytes: 4096,
  rules: rules({}),
};
const network = { asks: ["db.lan:443"], privateAccess: [] };
const merge = {
  dropped: ["/work/.git"],
  droppedCount: 2,
  conflicts: ["/work/conflict"],
  conflictCount: 1,
  mergeError: "cannot merge",
};
const done = {
  ...merge,
  stdout: "",
  stderr: "",
  exitCode: 0,
  timedOut: false,
  truncated: false,
  network,
};
const outsideSandbox = vi.fn(async () => {});
let home: string, skills: string;
let m: Machine;
let backend: MacOperationBackend;
beforeEach(async () => {
  m = await machine();
  home = realpathSync(m.dir);
  skills = join(home, ".capybara", "devices", DEVICE, "skills");
  mkdirSync(skills, { recursive: true });
  outsideSandbox.mockClear();
  backend = await createMacOperationBackend(
    {
      deviceId: DEVICE,
      stateDir: m.dir,
      roots: { workspace: WORKSPACE, skills, tmp: "/tmp" },
      fixed: () => ({ home, stateDir: m.dir, denyRead: [], protectedWrite: [] }),
      outsideSandbox,
    },
    {
      restrictedSupported: true,
      platform: "darwin",
      startWorker: async (request) => {
        await request.beforeLaunch();
        await request.onLaunch({ pid: 123, token: "test" });
        let resolve!: (v: typeof done) => void;
        const completion = new Promise<typeof done>((r) => {
          resolve = r;
        });
        if (request.tag === "windows") {
          await request.onOutput?.(Buffer.from("😀"), "stderr");
          await request.onOutput?.(Buffer.from("12345"), "stdout");
        }
        if (!request.background && request.tag !== "held") resolve(done);
        return { ready: Promise.resolve(), completion, cancel: async () => resolve(done) };
      },
    },
  );
});
afterEach(() => {
  backend?.lifecycle.dispose();
  m?.cleanup();
});
function serve(op: KernelRequest["op"], args: Record<string, unknown>) {
  return serveOperationV9(
    backend,
    { type: "req", id: "req", op, args, deadlineMs: 30000 },
    new AbortController().signal,
    m,
  );
}
describe("protocol 9", () => {
  it("refuses a protocol 8 or older hello with an update hint", () => {
    expect(DEVICE_DIAL_IN_PROTOCOL).toBe("capybara-device/9");
    for (const v of [7, 8]) {
      const protocol = `capybara-device/${v}`;
      expect(
        outdatedMessage(
          JSON.stringify({ error: { message: `This device is served with ${protocol}.` } }),
        ),
      ).toBe(deploymentOutdatedMessage(protocol));
    }
  });
  it("exec carries rules and returns a network report", async () => {
    expect(await serve("exec", exec)).toMatchObject({ ok: true, result: { network, ...merge } });
    expect(m.logged()).toContainEqual(
      expect.objectContaining({
        op: "exec",
        dropped: merge.dropped,
        conflicts: merge.conflicts,
        detail: expect.stringContaining("nothing merged: cannot merge"),
      }),
    );
  });
  it("an exec with outsideSandbox and no valid approval is refused approval_signature_invalid and logged in commands.log", async () => {
    expect(await serve("exec", { ...exec, rules: rules({ outsideSandbox: true }) })).toMatchObject({
      ok: false,
      error: { kind: "denied", message: expect.stringContaining("approval_signature_invalid") },
    });
    expect(m.logged()).toContainEqual(expect.objectContaining({ op: "signature.refused" }));
    expect(outsideSandbox).not.toHaveBeenCalled();
  });
  it("kill by tag stops a background start", async () => {
    const started = await serve("backgroundStart", exec);
    expect(started).toMatchObject({ ok: true, result: { startedAt: expect.any(String) } });
    expect(await serve("backgroundStart", exec)).toEqual(started);
    expect(await serve("backgroundStatus", { tag: "test" })).toMatchObject({
      ok: true,
      result: { state: "running" },
    });
    expect(await serve("kill", { tags: ["tes", "test"] })).toMatchObject({
      ok: true,
      result: { killed: ["test"] },
    });
    expect(await serve("backgroundStatus", { tag: "test" })).toMatchObject({
      ok: true,
      result: { state: "exited" },
    });
  });

  it("kill stops a foreground worker without touching a similar background tag", async () => {
    expect(await serve("backgroundStart", { ...exec, tag: "held-more" })).toMatchObject({
      ok: true,
    });
    const foreground = serve("exec", { ...exec, tag: "held" });
    try {
      await expect
        .poll(() => serve("backgroundStatus", { tag: "held" }))
        .toMatchObject({ ok: true, result: { state: "running" } });
      expect(await serve("kill", { tags: ["held"] })).toMatchObject({
        ok: true,
        result: { killed: ["held"] },
      });
      await foreground;
      expect(await serve("backgroundStatus", { tag: "held-more" })).toMatchObject({
        ok: true,
        result: { state: "running" },
      });
    } finally {
      await serve("kill", { tags: ["held", "held-more"] });
    }
  });

  it("pages a capped background tail by combined UTF-8 bytes, preserving streams", async () => {
    const tag = "windows";
    try {
      expect(await serve("backgroundStart", { ...exec, tag, maxOutputBytes: 8 })).toMatchObject({
        ok: true,
      });
      const read = (fromByte: number) => serve("backgroundTail", { tag, fromByte, maxBytes: 4 });
      expect(await read(0)).toMatchObject({
        ok: true,
        result: { stdout: "", stderr: "😀", nextByte: 4, truncated: true },
      });
      expect(await read(4)).toMatchObject({
        ok: true,
        result: { stdout: "1234", stderr: "", nextByte: 8, truncated: true },
      });
      expect(await read(8)).toMatchObject({
        ok: true,
        result: { stdout: "", stderr: "", nextByte: 8, truncated: false },
      });
    } finally {
      await serve("kill", { tags: [tag] });
    }
  });

  it("rejects legacy scopes and missing rules before admission", async () => {
    const { rules: ignored, ...without } = exec;
    expect(await serve("exec", without)).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(await serve("exec", { ...exec, scope: {} })).toMatchObject({
      ok: false,
      error: { kind: "invalid" },
    });
    expect(m.logged()).toEqual([]);
  });
  it("allows file staging only at the explicit machine skills root and refuses links and sibling roots", async () => {
    const path = join(skills, "hello", "SKILL.md");
    const dataB64 = Buffer.from([1, 2, 3, 255]).toString("base64");
    const options = { path, rules: rules({ writeRoots: [skills] }) };
    expect(await serve("writeFile", { path, dataB64, rules: rules({}) })).toMatchObject({
      ok: false,
      error: { kind: "denied" },
    });
    expect(await serve("writeFile", { ...options, dataB64 })).toMatchObject({ ok: true });
    expect(await serve("readFile", { ...options, maxBytes: 4 })).toMatchObject({
      ok: true,
      result: { dataB64, truncated: false },
    });
    expect(await serve("exec", { ...exec, rules: options.rules })).toMatchObject({
      ok: false,
      error: { kind: "denied" },
    });
    const sibling = `${skills}-other`;
    mkdirSync(sibling);
    const link = join(skills, "link");
    symlinkSync(sibling, link);
    for (const root of [sibling, link]) {
      const write = { path: join(root, "file"), rules: rules({ writeRoots: [root] }), dataB64 };
      expect(await serve("writeFile", write)).toMatchObject({
        ok: false,
        error: { kind: "denied" },
      });
    }
    expect(
      await serve("writeFile", { ...options, path: join(link, "file"), dataB64 }),
    ).toMatchObject({ ok: false, error: { kind: "denied" } });
    expect(existsSync(join(sibling, "file"))).toBe(false);
  });
  it("requires future retention without deriving a path from the task id", async () => {
    const background = {
      taskId: "bt_abcdef",
      outputPath: join(home, "own-output"),
      retainUntilMs: Date.now() - 1,
    };
    expect(await serve("backgroundStart", { ...exec, background })).toMatchObject({
      ok: false,
      error: { kind: "denied", message: expect.stringContaining("future") },
    });
    expect(existsSync(background.outputPath)).toBe(false);
  });
  it("binds the exact command and managed output, spending one nonce across concurrent starts", async () => {
    const command = "printf 'exact  command'";
    const outputPath = join(home, "signed-output");
    const background = { taskId: "bt_abc234", outputPath, retainUntilMs: Date.now() + 60000 };
    const subject = await outsideSandboxSubject({
      command,
      timeoutMs: exec.timeoutMs,
      background: { outputPath, retainUntilMs: background.retainUntilMs },
    });
    const signed = await m.passkey.sign(statement("outside-sandbox", subject, "call", T0));
    const input = {
      ...exec,
      command,
      background,
      rules: rules({ outsideSandbox: true, approvals: [signed] }),
    };
    for (const change of [
      { command: "printf 'exact command'" },
      { background: { ...background, outputPath: `${outputPath}.other` } },
      { background: { ...background, retainUntilMs: background.retainUntilMs + 1 } },
    ]) {
      expect(await serve("backgroundStart", { ...input, ...change })).toMatchObject({
        ok: false,
        error: { kind: "denied", message: expect.stringContaining("approval_signature_invalid") },
      });
    }
    expect(outsideSandbox).not.toHaveBeenCalled();
    expect(existsSync(outputPath)).toBe(false);
    const tags = ["first", "second"];
    try {
      const results = await Promise.all(
        tags.map((tag) => serve("backgroundStart", { ...input, tag })),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toMatchObject({
        error: { kind: "denied", message: expect.stringContaining("approval_signature_invalid") },
      });
      expect(outsideSandbox).toHaveBeenCalledOnce();
      expect(existsSync(outputPath)).toBe(true);
      expect(existsSync(join(home, background.taskId))).toBe(false);
    } finally {
      await serve("kill", { tags });
    }
  });
});
