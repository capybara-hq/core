import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CLOCK_SKEW_MS, deviceExecTag, outsideSandboxSubject } from "@capybara-hq/plugin-sdk";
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
import { digest } from "../src/exec/operation-types.js";
import { serveOperationV9 } from "../src/server-ops.js";
import { commandTag } from "./helpers/command-tag.js";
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
  tag: commandTag("test"),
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
  const base = [WORKSPACE];
  m = await machine({ base });
  home = realpathSync(m.dir);
  base.push(join(home, "project"));
  mkdirSync(join(home, "project"));
  skills = join(home, ".capybara", "devices", DEVICE, "skills");
  mkdirSync(skills, { recursive: true });
  outsideSandbox.mockClear();
  backend = await createBackend();
});
function createBackend(now = Date.now()) {
  return createMacOperationBackend(
    {
      deviceId: DEVICE,
      stateDir: m.dir,
      roots: { workspace: WORKSPACE, skills, tmp: "/tmp" },
      fixed: () => ({
        home,
        stateDir: m.dir,
        denyRead: [],
        protectedWrite: [join(home, "project", "private")],
      }),
      outsideSandbox,
    },
    {
      now: () => now,
      restrictedSupported: true,
      platform: "darwin",
      startWorker: async (request) => {
        await request.beforeLaunch();
        await request.onLaunch({ pid: 123, token: "test" });
        let resolve!: (v: typeof done) => void;
        const completion = new Promise<typeof done>((r) => {
          resolve = r;
        });
        if (request.tag === commandTag("windows")) {
          await request.onOutput?.(Buffer.from("😀"), "stderr");
          await request.onOutput?.(Buffer.from("12345"), "stdout");
        }
        if (!request.background && request.tag !== commandTag("held")) resolve(done);
        return { ready: Promise.resolve(), completion, cancel: async () => resolve(done) };
      },
    },
  );
}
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
  it("rejects invalid, UUIDv4, and future starts before admission", async () => {
    const now = Date.now();
    backend.lifecycle.dispose();
    backend = await createBackend(now);
    for (const op of ["exec", "backgroundStart"] as const) {
      for (const tag of [
        "malformed",
        randomUUID(),
        deviceExecTag(0xab, randomUUID()).toUpperCase(),
        deviceExecTag(now + CLOCK_SKEW_MS + 1, randomUUID()),
      ]) {
        expect(await serve(op, { ...exec, tag })).toMatchObject({ ok: false });
      }
    }
    expect(
      await serve("exec", { ...exec, tag: deviceExecTag(now + CLOCK_SKEW_MS, randomUUID()) }),
    ).toMatchObject({ ok: true });
  });
  it("reserves the original start time for identical retries only", async () => {
    const started = await serve("backgroundStart", exec);
    try {
      expect(started.ok).toBe(true);
      expect(await serve("backgroundStart", exec)).toEqual(started);
      expect(await serve("backgroundStart", { ...exec, command: "false" })).toMatchObject({
        ok: false,
        error: { kind: "unknown" },
      });
    } finally {
      await serve("kill", { tags: [exec.tag] });
    }
  });
  it("bounds spent history across restart and clock rollback", async () => {
    expect(await serve("exec", exec)).toMatchObject({ ok: true });
    await backend.lifecycle.settle(new AbortController().signal);
    backend.lifecycle.dispose();

    // Checkpoint two batches of settled entries with the original command first.
    // A single admission then performs the real prune, eviction and durable commit.
    const file = join(m.dir, `operation-journal-v9-${digest(DEVICE)}.json`);
    const journal = JSON.parse(readFileSync(file, "utf8"));
    const tags = Array.from({ length: 8192 }, () => deviceExecTag(1, randomUUID()));
    // Issue order can differ from settlement order. Keep the greatest eviction time.
    tags[0] = deviceExecTag(7, randomUUID());
    tags[tags.length - 1] = deviceExecTag(7, randomUUID());
    for (const tag of tags)
      journal.entries.push({
        tag,
        hash: digest(tag),
        admitBeforeMs: 1,
        retainUntilMs: 1,
        state: "completed",
        revoked: false,
      });
    for (const suffix of ["", ".rollback"]) writeFileSync(file + suffix, JSON.stringify(journal));
    backend = await createBackend(Date.now() + 7_200_000);
    expect(await serve("exec", { ...exec, tag: deviceExecTag(8, randomUUID()) })).toMatchObject({
      ok: true,
    });
    await backend.lifecycle.settle(new AbortController().signal);
    backend.lifecycle.dispose();
    const bytes = readFileSync(file);
    expect(bytes.length).toBeLessThan(700000);
    const pruned = JSON.parse(bytes.toString());
    expect(pruned.history).toHaveLength(4096);
    expect(pruned.watermark).toBe(7);

    backend = await createBackend(1);
    for (const tag of [
      exec.tag,
      tags[0],
      deviceExecTag(0, randomUUID()),
      deviceExecTag(7, randomUUID()),
    ]) {
      expect(await serve("backgroundStatus", { tag })).toMatchObject({
        ok: true,
        result: { state: "too_old" },
      });
      for (const op of ["exec", "backgroundStart"] as const)
        expect(await serve(op, { ...exec, tag })).toMatchObject({
          ok: false,
          error: { kind: "unknown" },
        });
    }
    expect(await serve("backgroundStatus", { tag: tags.at(-1) })).toMatchObject({
      ok: true,
      result: { state: "exited" },
    });
    const fresh = deviceExecTag(9, randomUUID());
    expect(await serve("backgroundStatus", { tag: fresh })).toMatchObject({
      ok: true,
      result: { state: "unknown" },
    });
    expect(await serve("exec", { ...exec, tag: fresh })).toMatchObject({ ok: true });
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
    expect(await serve("backgroundStatus", { tag: commandTag("test") })).toMatchObject({
      ok: true,
      result: { state: "running" },
    });
    expect(await serve("kill", { tags: ["tes", commandTag("test")] })).toMatchObject({
      ok: true,
      result: { killed: [commandTag("test")] },
    });
    expect(await serve("backgroundStatus", { tag: commandTag("test") })).toMatchObject({
      ok: true,
      result: { state: "exited" },
    });
  });

  it("kill stops a foreground worker without touching a similar background tag", async () => {
    expect(await serve("backgroundStart", { ...exec, tag: commandTag("held-more") })).toMatchObject(
      {
        ok: true,
      },
    );
    const foreground = serve("exec", { ...exec, tag: commandTag("held") });
    try {
      await expect
        .poll(() => serve("backgroundStatus", { tag: commandTag("held") }))
        .toMatchObject({ ok: true, result: { state: "running" } });
      expect(await serve("kill", { tags: [commandTag("held")] })).toMatchObject({
        ok: true,
        result: { killed: [commandTag("held")] },
      });
      await foreground;
      expect(await serve("backgroundStatus", { tag: commandTag("held-more") })).toMatchObject({
        ok: true,
        result: { state: "running" },
      });
    } finally {
      await serve("kill", { tags: [commandTag("held"), commandTag("held-more")] });
    }
  });

  it("pages a capped background tail by combined UTF-8 bytes, preserving streams", async () => {
    const tag = commandTag("windows");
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
  it("vets all managed artifact components before creating a directory or file", async () => {
    const project = join(home, "project");
    for (const suffix of [
      "sub/.git/config",
      "sub/.GiT/index",
      "sub/.git",
      "sub/HEAD",
      "sub/dir.git/file",
      "private/file",
    ]) {
      const rulesForProject = rules({ writeRoots: [project] });
      const outputPath = join(project, suffix);
      const background = { taskId: "bt_abcdef", outputPath, retainUntilMs: Date.now() + 60000 };
      expect(
        await serve("backgroundStart", { ...exec, rules: rulesForProject, background }),
      ).toMatchObject({
        ok: false,
        error: { kind: "denied", message: expect.stringContaining("protected") },
      });
      expect(existsSync(join(project, suffix.split("/")[0] as string))).toBe(false);
    }
    const outputPath = join(project, "logs", "file");
    const background = { taskId: "bt_abcdef", outputPath, retainUntilMs: Date.now() + 60000 };
    try {
      expect(
        await serve("backgroundStart", {
          ...exec,
          rules: rules({ writeRoots: [project] }),
          background,
        }),
      ).toMatchObject({ ok: true });
      expect(existsSync(outputPath)).toBe(true);
    } finally {
      await serve("kill", { tags: [exec.tag] });
    }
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
    const tags = [commandTag("first"), commandTag("second")];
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
