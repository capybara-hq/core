import type { ExecResult, SandboxRoots } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../../src/config/schema.js";
import type { ExtensionHost } from "../../../src/extensions/host.js";
import type { KernelDb } from "../../../src/infra/database/kernel-db.js";
import type { ExecPresentation } from "../../../src/sandbox/held-operations.js";
import { DELIVER_ONE_SOURCE_TEXT } from "../../../src/tools/builtins/sandbox/deliver.js";
import { parseGrepNull } from "../../../src/tools/builtins/sandbox/grep.js";
import {
  assignAttachmentNames,
  compileGlob,
  formatExec,
  GlobPatternError,
  MAX_GLOB_STARS,
  SANDBOX_SETUP_MARGIN_MS,
  type SandboxToolDeps,
  sandboxBaseTimeoutMs,
  sandboxTools,
  searchTimeoutMs,
  shellQuote,
} from "../../../src/tools/builtins/sandbox/index.js";
import { listFilesCommand } from "../../../src/tools/builtins/sandbox/search-command.js";
import { skillLoadTool } from "../../../src/tools/builtins/skill-load.js";
import { keptExtras, viewForContent, viewOf } from "../../../src/tools/pipeline/presentation.js";
import { recoverBash } from "../../../src/tools/pipeline/recovery.js";
import { BUILTIN_TOOL_NAMES, type BuiltinTool, ToolRegistry } from "../../../src/tools/registry.js";
import { noRowsDb, onlyBuiltins } from "../../helpers/disabled-tools.js";
import { managedCall, managedRoute, managedSandbox } from "../../helpers/managed-tool-stubs.js";

/** M5 T8：沙箱工具的纯函数与「没有沙箱提供方」时的不可用说明。 */

/** Every call's conversation is bound to one device. */
const devices = { forTool: async () => "env-1" };

describe("compileGlob", () => {
  it("** crosses directories, * does not", () => {
    const m = compileGlob("**/*.txt");
    expect(m("a.txt")).toBe(true);
    expect(m("src/deep/a.txt")).toBe(true);
    expect(m("a.md")).toBe(false);
    const flat = compileGlob("*.txt");
    expect(flat("a.txt")).toBe(true);
    expect(flat("src/a.txt")).toBe(false);
  });

  it("supports ?, braces and character classes; other characters are literal", () => {
    expect(compileGlob("?.{md,txt}")("a.md")).toBe(true);
    expect(compileGlob("?.{md,txt}")("ab.md")).toBe(false);
    expect(compileGlob("[ab].js")("b.js")).toBe(true);
    expect(compileGlob("[!ab].js")("b.js")).toBe(false);
    expect(compileGlob("[a-c]x")("bx")).toBe(true);
    expect(compileGlob("a+b(1).js")("a+b(1).js")).toBe(true);
    expect(compileGlob("src/**")("src/x/y")).toBe(true);
    expect(compileGlob("src/**/test/*.ts")("src/a/b/test/x.ts")).toBe(true);
    expect(compileGlob("src/**/test/*.ts")("src/test/x.ts")).toBe(true);
    expect(compileGlob("src/**/test/*.ts")("src/a/test/b/x.ts")).toBe(false);
    expect(compileGlob("{src,lib}/{a,b}/*.{js,ts}")("lib/b/x.ts")).toBe(true);
  });

  it("pathological patterns finish quickly (no exponential backtracking)", () => {
    const pattern = `${"*a".repeat(12)}b`;
    const m = compileGlob(pattern);
    const name = "a".repeat(40);
    const paths = Array.from({ length: 2000 }, (_, i) => `dir${i}/${name}`);
    const deep = `${"**/".repeat(10)}*${"*a".repeat(10)}b`;
    const md = compileGlob(deep);
    const t0 = performance.now();
    expect(m(name)).toBe(false);
    for (const p of paths) m(p);
    expect(md(`${"x/".repeat(30)}${name}`)).toBe(false);
    // 指数回溯时要几十秒；放宽到 CI 也稳的上限
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("rejects patterns with too many wildcards or alternatives", () => {
    expect(() => compileGlob("*a".repeat(MAX_GLOB_STARS + 1))).toThrow(GlobPatternError);
    expect(() => compileGlob("{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}")).toThrow(GlobPatternError);
    // 连续的 * 合并为一个，不算超限
    expect(compileGlob("*".repeat(200))("anything")).toBe(true);
  });
});

describe("formatExec", () => {
  it("explains a command stopped without a timeout (exitCode null)", () => {
    const text = formatExec(
      { exitCode: null, stdout: "partial", stderr: "", truncated: false, timedOut: false },
      120,
    );
    expect(text).toContain("partial");
    expect(text).toContain("stopped before it finished");
    expect(text).not.toContain("exit code");
  });

  it("a timed-out command is not told to rely on background work surviving", () => {
    const text = formatExec(
      { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: true },
      120,
    );
    expect(text).toContain("did not finish within 120s");
    expect(text).not.toMatch(/background/i);
    expect(text).toContain("/workspace");
  });

  // #1556 e1: what the inside of the sandbox showed is not the computer's state
  it("tells the model which writes the computer did not keep or merge", () => {
    const text = formatExec(
      {
        exitCode: 0,
        stdout: "Initialized empty Git repository in /home/me/x/.git/\n.git",
        stderr: "",
        truncated: false,
        timedOut: false,
        dropped: ["/home/me/x/.git"],
        droppedCount: 1,
        conflicts: ["/home/me/a.txt", "/home/me/b.txt"],
        conflictCount: 2,
      },
      120,
    );
    const lines = text.split("\n");
    expect(lines.indexOf("[exit code: 0]")).toBeLessThan(
      lines.findIndex((l) => l.startsWith("[Not kept")),
    );
    expect(text).toContain('[Not kept on the computer (protected paths): "/home/me/x/.git".');
    expect(text).toContain(
      '[Not merged, changed on the computer meanwhile: "/home/me/a.txt", "/home/me/b.txt".',
    );
    expect(text).not.toContain("None of this command's file changes");
  });

  it("keeps the counts of clipped lists and clips long lists", () => {
    const dropped = Array.from({ length: 20 }, (_, i) => `/w/p${i}/.git`);
    const text = formatExec(
      {
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        timedOut: false,
        dropped,
        droppedCount: 57,
        conflicts: ["/w/c\nforged line"],
      },
      120,
    );
    expect(text).toContain('"/w/p9/.git" … and 47 more.');
    expect(text).not.toContain("/w/p10/.git");
    // a device's path never forges a line of its own
    expect(text).toContain('"/w/c?forged line"');
  });

  it("quotes a device's paths and text, so a bracket in one cannot fake another note", () => {
    const text = formatExec(
      {
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        timedOut: false,
        dropped: ['/w/a]. [Everything was merged "fine"'],
        mergeError: "failed] [All file changes were kept",
      },
      120,
    );
    expect(text).toContain(
      '[Not kept on the computer (protected paths): "/w/a]. [Everything was merged \\"fine\\"". They',
    );
    expect(text).toContain(
      '[None of this command\'s file changes were kept on the computer: "failed] [All file changes were kept". What',
    );
  });

  it("names a count beyond the cap without its number", () => {
    const text = formatExec(
      {
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        timedOut: false,
        dropped: ["/w/.git"],
        droppedCount: 2 ** 53 - 1,
        conflicts: ["/w/a"],
        conflictCount: 100_001,
      },
      120,
    );
    expect(text).toContain('"/w/.git" … and more than 100000 more.');
    // exactly the cap is still counted
    expect(text).toContain('"/w/a" … and 100000 more.');
  });

  it("says when the merge failed closed and nothing was kept", () => {
    const text = formatExec(
      {
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        truncated: false,
        timedOut: false,
        mergeError: "the overlay is over the merge limit; kept in ~/.capybara/overlay/abc",
      },
      120,
    );
    expect(text).toContain(
      '[None of this command\'s file changes were kept on the computer: "the overlay is over the merge limit; kept in ~/.capybara/overlay/abc".',
    );
  });

  it("adds nothing for a command without a merge report", () => {
    const text = formatExec(
      { exitCode: 0, stdout: "ok", stderr: "", truncated: false, timedOut: false },
      120,
    );
    expect(text).toBe("ok\n[exit code: 0]");
  });
});

describe("parseGrepNull", () => {
  it("parses NUL-separated file names, including names with newlines and colons", () => {
    const out = parseGrepNull(
      "./a.txt\u00002:hello\n./we:ird\nname\u00001:x:y\n./cut\u00003:no-newline",
      "/workspace",
    );
    expect(out).toEqual(["/workspace/a.txt:2:hello", "/workspace/we:ird\\nname:1:x:y"]);
  });
});

describe("assignAttachmentNames", () => {
  it("sanitizes names into single safe path segments and de-duplicates", () => {
    const names = assignAttachmentNames(
      [
        { id: "1", name: "report.csv" },
        { id: "2", name: "report.csv" },
        { id: "3", name: "a/b\\c.txt" },
        { id: "4", name: ".." },
        { id: "5", name: "bad\u0001name.txt" },
      ],
      new Set(["report-2.csv"]),
    );
    expect(names.get("1")).toBe("report.csv");
    expect(names.get("2")).toBe("report-3.csv");
    expect(names.get("3")).toBe("a_b_c.txt");
    expect(names.get("4")).toBe("attachment");
    expect(names.get("5")).toBe("bad_name.txt");
  });

  it("caps names at 200 UTF-8 bytes, keeping the extension (also with a de-dup suffix)", () => {
    const long = `${"报告".repeat(100)}.xlsx`;
    const names = assignAttachmentNames(
      [
        { id: "1", name: long },
        { id: "2", name: long },
      ],
      new Set(),
    );
    const a = names.get("1") as string;
    const b = names.get("2") as string;
    expect(Buffer.byteLength(a)).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(b)).toBeLessThanOrEqual(200);
    expect(a.endsWith(".xlsx")).toBe(true);
    expect(b.endsWith("-2.xlsx")).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain("\uFFFD");
  });
});

describe("command preview at the event boundary", () => {
  const base = { kind: "command" as const, timedOut: false, exitCode: 0 };
  const view = { ...base, preview: { start: 0, end: 2 } };
  const text = "ok\n[exit code: 0]";

  it("drops offsets even for an equal-length replacement and for held results", () => {
    expect(viewForContent(view, text, "no\n[exit code: 0]", undefined)).toStrictEqual(base);
    expect(viewForContent(view, text, text, "archive")).toStrictEqual(base);
    expect(keptExtras({ content: text, isError: false, view })).toStrictEqual({ view: base });
  });

  it("rejects offsets on other builtins or after rendering changed the result", () => {
    const deps = { log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } };
    const raw = { view, content: [{ type: "text", text }] };
    expect(viewOf(deps, raw, "Read", text)).toStrictEqual(base);
    expect(viewOf(deps, raw, "Bash", `${text}\nextra`)).toStrictEqual(base);
    expect(viewOf(deps, raw, "Bash", text)).toStrictEqual(view);
  });
});

describe("recovered foreground Bash output", () => {
  const cfg = KernelConfigSchema.parse({
    db: { url: "postgres://x/y" },
    redis: { url: "redis://x" },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  const ctx = { orgId: "o", accountId: "a", conversationId: "c", runId: "r" };
  const call = { id: "b", input: { command: "check", description: "Check output" } };

  async function recover(
    changes: Partial<ExecResult>,
    saved: Partial<ExecPresentation> = {},
    archived = false,
  ) {
    const archive = { id: "archive", content: "prior", lineCount: 1, sizeChars: 5 };
    const runtime = {
      config: { get: () => cfg },
      deps: { outputs: { save: async () => archive } },
      sandboxes: {
        recoverCommand: async () => ({
          kind: "completed",
          workspace: "/workspace",
          timeoutMs: 120000,
          archive: archived ? archive : undefined,
          result: {
            stdout: "ok",
            stderr: "",
            exitCode: 0,
            truncated: false,
            timedOut: false,
            ...changes,
          },
          presentation: {
            notices: [],
            lowered: "",
            clamped: false,
            hint: "",
            deferHint: false,
            ...saved,
          },
        }),
      },
    } as unknown as Parameters<typeof recoverBash>[0];
    const result = await recoverBash(runtime, ctx, call);
    if (!result || !("view" in result)) throw new Error("Missing recovered command");
    return result;
  }

  it.each([
    { notices: [], stdout: "ok\n", stderr: "", exitCode: 0, body: "ok" },
    {
      notices: ["Device started"],
      stdout: "",
      stderr: "error\n",
      exitCode: 2,
      body: "[stderr]\nerror",
    },
    {
      notices: ["Device started 🐾", "Files reset"],
      stdout: "Device started 🐾\n\n[exit code: 3]\r\n",
      stderr: "💥\r\n",
      exitCode: 3,
      body: "Device started 🐾\n\n[exit code: 3]\r\n[stderr]\n💥\r",
    },
  ])(
    "keeps the exact body for exit $exitCode",
    async ({ notices, stdout, stderr, exitCode, body }) => {
      const result = await recover({ stdout, stderr, exitCode }, { notices });
      const prefix = notices.map((notice) => `${notice}\n\n`).join("");
      expect(result.content).toBe(`${prefix}${body}\n[exit code: ${exitCode}]`);
      const preview = { start: prefix.length, end: prefix.length + body.length };
      expect(result.view).toMatchObject({ kind: "command", exitCode, preview });
      expect(result.content.slice(preview.start, preview.end)).toBe(body);
    },
  );

  it.each([
    { stdout: "", expected: "[exit code: 0]" },
    { stdout: "\n", expected: "\n[exit code: 0]" },
  ])("preserves blank stdout exactly %j", async ({ stdout, expected }) => {
    const result = await recover({ stdout });
    expect(result.content).toBe(expected);
    expect(result.view).not.toHaveProperty("preview");
  });

  it.each([
    { stdout: " \r\n" },
    { stdout: "a\0b" },
    { stdout: "", stderr: "\n" },
    { writeRefused: { path: "/blocked" } },
    { timedOut: true },
    { exitCode: null },
    { truncated: true },
    { mergeError: "failed" },
    { conflicts: ["/changed"] },
    { dropped: ["/protected"] },
  ])("omits offsets for blank, partial or annotated output %j", async (changes) => {
    expect((await recover(changes)).view).not.toHaveProperty("preview");
  });

  it.each([
    { clamped: true },
    { lowered: "\n[lowered]" },
    { hint: "\n[denied]" },
    { deferHint: true },
    { projectRefusal: "blocked" },
  ])("omits offsets for a recorded restriction %j", async (saved) => {
    expect((await recover({}, saved)).view).not.toHaveProperty("preview");
  });

  it("keeps a deferred denial after the result and drops the offsets", async () => {
    const result = await recover({}, { deferHint: true, hint: "\n[denied]" });
    expect(result.content).toBe("ok\n[exit code: 0]\n[denied]");
    expect(result.view).not.toHaveProperty("preview");
  });

  it("drops offsets for both a prior archive and a new spill", async () => {
    for (const result of [
      await recover({}, {}, true),
      await recover({ stdout: "a".repeat(30001) }),
    ]) {
      expect(result).toMatchObject({ outputId: "archive" });
      expect(result.view).not.toHaveProperty("preview");
    }
  });
});

describe("Bash time limit", () => {
  it("covers the command timeout plus the lock / create margin, capped by maxCommandSeconds", () => {
    const cfg = KernelConfigSchema.parse({
      db: { url: "postgres://x/y" },
      redis: { url: "redis://x" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
    });
    const bash = sandboxTools({
      devices,
      // biome-ignore lint/suspicious/noExplicitAny: 只用到配置
      sandbox: {} as any,
      ...managedRoute(),
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      attachments: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      storage: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      eventLog: {} as any,
      config: { get: () => cfg },
    }).find((t) => t.spec.name === "Bash");
    // 等锁 + 创建 / 恢复 + 停命令的兜底（E2B 重启沙箱约 160 秒）
    const margin =
      cfg.tools.timeoutMs + cfg.sandbox.lockWaitSeconds * 1000 + SANDBOX_SETUP_MARGIN_MS;
    expect(SANDBOX_SETUP_MARGIN_MS).toBeGreaterThanOrEqual(160_000);
    expect(sandboxBaseTimeoutMs(cfg)).toBe(margin);
    expect(bash?.spillChars).toBe(30_000);
    expect(bash?.timeoutMs?.({ command: "x", timeout: 600_000 })).toBe(600_000 + margin);
    expect(bash?.timeoutMs?.({ command: "x" })).toBe(120_000 + margin);
    expect(bash?.timeoutMs?.({ command: "x", timeout: 99_999_000 })).toBe(7_200_000 + margin);
  });
});

describe("glob / grep command timeout (fix wave S2 minor 2)", () => {
  const cfg = KernelConfigSchema.parse({
    db: { url: "postgres://x/y" },
    redis: { url: "redis://x" },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });

  it("searchTimeoutMs: tools.timeoutMs while the call is young, shrinking after a long lock wait", () => {
    const t0 = 1_000_000;
    const wait = cfg.sandbox.lockWaitSeconds * 1000;
    expect(searchTimeoutMs(cfg, t0, t0)).toBe(cfg.tools.timeoutMs);
    expect(searchTimeoutMs(cfg, t0, t0 + wait)).toBe(cfg.tools.timeoutMs);
    expect(searchTimeoutMs(cfg, t0, t0 + wait + 20_000)).toBe(cfg.tools.timeoutMs - 20_000);
    expect(searchTimeoutMs(cfg, t0, t0 + 10 * wait)).toBe(1000);
    // 命令超时之后还留着停命令兜底的余量
    expect(
      t0 + wait + 20_000 + searchTimeoutMs(cfg, t0, t0 + wait + 20_000) + SANDBOX_SETUP_MARGIN_MS,
    ).toBe(t0 + sandboxBaseTimeoutMs(cfg));
  });

  it.each([
    ["Glob", { pattern: "*.txt" }],
    ["Grep", { pattern: "x" }],
  ])("%s passes the time left in the call to exec", async (name, input) => {
    let now = 5_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const timeouts: number[] = [];
      const p = {
        stat: async () => ({ size: 0, isDir: true }),
        exec: async (_h: unknown, a: { timeoutMs: number }) => {
          timeouts.push(a.timeoutMs);
          return {
            exitCode: name === "Grep" ? 1 : 0,
            stdout: "",
            stderr: "",
            truncated: false,
            timedOut: false,
          };
        },
      };
      const tool = sandboxTools({
        devices,
        sandbox: managedSandbox(p, {
          // waiting for the lease took lockWaitSeconds + 25 seconds
          onEnter: () => {
            now += cfg.sandbox.lockWaitSeconds * 1000 + 25_000;
          },
        }).sandbox,
        ...managedRoute(),
        // biome-ignore lint/suspicious/noExplicitAny: 只列附件
        attachments: { listForConversation: async () => [] } as any,
        // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
        storage: {} as any,
        // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
        eventLog: {} as any,
        config: { get: () => cfg },
      }).find((t) => t.spec.name === name) as BuiltinTool;
      await tool.run(
        input,
        // only the fields above are read
        managedCall({
          orgId: "o",
          conversationId: "c",
          signal: AbortSignal.timeout(10_000),
        }) as never,
      );
      expect(timeouts).toEqual([cfg.tools.timeoutMs - 25_000]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("shellQuote", () => {
  it("single-quotes and escapes embedded quotes", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe("registry without a sandbox provider", () => {
  it("sandbox tools are built-in names and resolve as unavailable with an actionable reason", async () => {
    const names = [
      "Bash",
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "Deliver",
      "FetchAttachment",
      "TaskOutput",
      "TaskStop",
      "TaskList",
    ];
    for (const t of names) {
      expect(BUILTIN_TOOL_NAMES as readonly string[]).toContain(t);
    }
    const tools = sandboxTools({
      devices: { ...devices, usableNow: async () => false },
      // biome-ignore lint/suspicious/noExplicitAny: never called
      sandbox: {} as any,
      ...managedRoute(),
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      attachments: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      storage: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      eventLog: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      config: { get: () => ({}) as any },
    });
    expect(tools.map((t) => t.spec.name)).toEqual(names);
    const host = { tools: () => [], list: () => [] } as unknown as ExtensionHost;
    const registry = new ToolRegistry(
      noRowsDb() as KernelDb,
      host,
      host,
      { list: () => tools },
      {
        get: async () => ({ ok: true, config: {}, source: "platform" }),
      },
      { offKeys: async () => new Set() },
      { orgInputs: async () => new Map() },
    );
    const got = await registry.forAgent("org", {
      source: "web",
      disabledTools: onlyBuiltins([{ kind: "builtin", name: "Bash" }]),
    });
    expect(got.tools).toEqual([]);
    // never reported as unavailable (the agent did not ask for it): explained when named
    expect(got.unavailable).toEqual([]);
    expect(got.hidden).toHaveLength(1);
    expect(got.hidden?.[0]?.ref).toBe("Bash");
    expect(got.hidden?.[0]?.reason).toMatch(/sandbox/i);
    expect(got.hidden?.[0]?.reason).toMatch(/org admin/);
  });
});

describe("no automatic attachment copy", () => {
  /** 内存里的沙箱：只实现 read 用到的原语。 */
  function memSandbox() {
    const files = new Map<string, Uint8Array>();
    const writes: string[] = [];
    const p = {
      readFile: async (_h: unknown, path: string) => {
        const d = files.get(path);
        return d === undefined ? null : { data: d, truncated: false };
      },
      writeFile: async (_h: unknown, path: string, data: Uint8Array) => {
        files.set(path, data);
        writes.push(path);
      },
      stat: async (_h: unknown, path: string) => {
        const d = files.get(path);
        return d === undefined ? null : { size: d.byteLength, isDir: false };
      },
    };
    const { sandbox } = managedSandbox(p);
    return { files, writes, sandbox };
  }

  it("a sandbox call copies nothing and mentions no attachment", async () => {
    const mem = memSandbox();
    let opened = 0;
    const attachments = {
      listForConversation: async () => [{ id: "a1", name: "data.csv" }],
      openForConversation: async () => {
        opened++;
        throw new Error("an attachment must not be opened by a sandbox call");
      },
    };
    const read = sandboxTools({
      devices,
      sandbox: mem.sandbox,
      ...managedRoute(),
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身
      attachments: attachments as any,
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      storage: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: 不会被调用
      eventLog: {} as any,
      config: {
        get: () =>
          KernelConfigSchema.parse({
            db: { url: "postgres://x/y" },
            redis: { url: "redis://x" },
            masterKey: Buffer.alloc(32, 7).toString("base64"),
          }),
      },
    }).find((t) => t.spec.name === "Read");
    mem.files.set("/workspace/f.txt", new TextEncoder().encode("hello\n"));
    const r = (await read?.run(
      { file_path: "/workspace/f.txt" },
      managedCall({
        orgId: "o",
        accountId: "a",
        agentId: "g",
        conversationId: "c",
        rootConversationId: "c",
        callId: "call",
        signal: new AbortController().signal,
      }),
    )) as { content: { text: string }[] };
    expect(r.content[0]?.text).toBe("     1\thello");
    // nothing lands under attachments/, and no notice speaks of an attachment
    expect(mem.writes).toEqual([]);
    expect(mem.files.has("/workspace/attachments/c/data.csv")).toBe(false);
    expect(opened).toBe(0);
  });
});

describe("fix round 2: deliver failures, grep exit 2", () => {
  const cfg = KernelConfigSchema.parse({
    db: { url: "postgres://x/y" },
    redis: { url: "redis://x" },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  const callCtx = () =>
    managedCall({
      orgId: "00000000-0000-4000-8000-000000000001",
      accountId: "a",
      agentId: "g",
      conversationId: "c",
      rootConversationId: "c",
      callId: "call",
      signal: new AbortController().signal,
    });

  /** 可定制的内存沙箱：`exec` 返回固定结果。 */
  function rig(
    opts: {
      exec?: { exitCode: number; stdout: string; stderr: string };
      append?: () => Promise<unknown>;
      /** 有没有对象存储（默认有）。 */
      storage?: boolean;
      /** Files of the conversation by id (Deliver's `file_id`); absent: no `read` deps. */
      byId?: Map<string, { name: string; contentType: string; data: Uint8Array }>;
    } = {},
  ) {
    let reads = 0;
    const files = new Map<string, Uint8Array>();
    const puts: string[] = [];
    const deletes: string[] = [];
    const events: { type: string; payload: Record<string, unknown> }[] = [];
    const appended = async (
      _conv: string,
      evs: { type: string; payload: Record<string, unknown> }[],
    ) => {
      events.push(...evs);
      return [];
    };
    const p = {
      readFile: async (_h: unknown, path: string) => {
        reads++;
        const d = files.get(path);
        return d === undefined ? null : { data: d, truncated: false };
      },
      writeFile: async (_h: unknown, path: string, data: Uint8Array) => {
        files.set(path, data);
      },
      stat: async (_h: unknown, path: string) => {
        reads++;
        if (path === "/workspace") return { size: 0, isDir: true };
        const d = files.get(path);
        return d === undefined ? null : { size: d.byteLength, isDir: false };
      },
      exec: async () => ({ ...opts.exec, truncated: false, timedOut: false }),
    };
    const tools = sandboxTools({
      devices,
      sandbox: managedSandbox(p).sandbox,
      ...managedRoute(),
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身
      attachments: { listForConversation: async () => [] } as any,
      storage: {
        available: opts.storage ?? true,
        kernel: () => ({
          put: async (key: string) => {
            puts.push(key);
            return { key, size: 0 };
          },
          delete: async (key: string) => {
            deletes.push(key);
          },
        }),
      } as unknown as SandboxToolDeps["storage"],
      eventLog: {
        readDeliveryScope: async () => ({ boundary: 0, artifacts: [] }),
      } as unknown as SandboxToolDeps["eventLog"],
      // every delivered file is a new blob here (`puts`); its events go to `append`
      deliveries: {
        ensureBlob: async (orgId: string, sha256: string, bytes: Uint8Array) => {
          const id = `blob-${puts.length}`;
          puts.push(`blobs/${id}`);
          return {
            id,
            orgId,
            sha256,
            size: bytes.byteLength,
            etag: null,
            objectKey: `blobs/${id}`,
            status: "ready" as const,
          };
        },
        appendDelivered: async (_org: string, conv: string, evs: unknown[]) =>
          (await (opts.append ?? appended)(conv, evs as never)) as never,
      },
      config: { get: () => cfg },
      ...(opts.byId !== undefined && {
        read: {
          files: {
            db: noRowsDb(),
            // the files by id are library files the conversation refers to
            files: {
              referencedBelow: async () => [],
              referenced: async (_org: string, _convs: string[], ids: string[]) =>
                ids.flatMap((id) => {
                  const f = opts.byId?.get(id);
                  if (f === undefined) return [];
                  return [
                    {
                      id,
                      name: f.name,
                      contentType: f.contentType,
                      origin: "delivered",
                      role: "delivered",
                      sourcePath: `out/${f.name}`,
                      blob: { size: f.data.byteLength },
                      data: f.data,
                    },
                  ];
                }),
              head: async (_org: string, file: { data: Uint8Array }) => ({
                size: file.data.byteLength,
              }),
              open: async (_org: string, file: { data: Uint8Array }) => ({
                body: new Blob([new Uint8Array(file.data)]).stream(),
              }),
            },
            attachments: { openForConversation: async () => null },
          },
        } as unknown as NonNullable<SandboxToolDeps["read"]>,
      }),
    });
    const tool = (name: string) => tools.find((t) => t.spec.name === name) as BuiltinTool;
    const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";
    return { files, puts, deletes, events, tool, text, reads: () => reads };
  }

  it("deliver rejects a bad name before reading or uploading anything", async () => {
    const r = rig();
    r.files.set("/workspace/out.txt", new TextEncoder().encode("x"));
    await expect(
      r.tool("Deliver").run({ file_path: "/workspace/out.txt", name: "bad\u0001name" }, callCtx()),
    ).rejects.toThrow(/control characters/);
    await expect(
      r.tool("Deliver").run({ file_path: "/workspace/out.txt", name: "x".repeat(300) }, callCtx()),
    ).rejects.toThrow(/plain file name/);
    expect(r.puts).toEqual([]);
  });

  it("deliver: the description states the one-file contract without prescribing a command", () => {
    const d = rig().tool("Deliver").spec.description;
    expect(d).toContain("a directory must first be packed into one archive");
    expect(d).not.toMatch(/\b(tar|zip) -/);
  });

  it("deliver without an object store: unavailable with an English reason, fails before stat / read", async () => {
    const r = rig({ storage: false });
    r.files.set("/workspace/out.txt", new TextEncoder().encode("x"));
    const deliver = r.tool("Deliver");
    expect(await deliver.unavailable?.({ orgId: "o" })).toMatch(
      /^File storage is not configured in this deployment/,
    );
    // 其他沙箱工具不受影响
    expect(await r.tool("Read").unavailable?.({ orgId: "o" })).toBeNull();
    await expect(deliver.run({ file_path: "/workspace/out.txt" }, callCtx())).rejects.toThrow(
      /File storage is not configured/,
    );
    expect(r.reads()).toBe(0);
    expect(r.puts).toEqual([]);
    expect(await rig().tool("Deliver").unavailable?.({ orgId: "o" })).toBeNull();
  });

  it("deliver file_id: a file of the conversation (an image a tool returned), no device read", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const r = rig({
      byId: new Map([
        [id, { name: "browser_screenshot.png", contentType: "image/png", data: png }],
      ]),
    });
    const deliver = r.tool("Deliver");
    expect(deliver.spec.keyArgs).toEqual(["file_path", "file_id"]);
    const out = await deliver.run({ file_id: id }, callCtx());
    expect(r.text(out)).toMatch(
      /^Delivered browser_screenshot\.png \(7 bytes, image\/png\) to the user as artifact /,
    );
    expect(r.reads()).toBe(0);
    expect(r.puts).toHaveLength(1);
    expect(r.events.map((e) => [e.type, e.payload.name, e.payload.sourcePath])).toEqual([
      ["artifact_created", "browser_screenshot.png", `file_id/${id}`],
    ]);
  });

  it("deliver: exactly one of file_path and file_id; an unknown file_id is named", async () => {
    const r = rig({ byId: new Map() });
    const deliver = r.tool("Deliver");
    await expect(deliver.run({}, callCtx())).rejects.toThrow(DELIVER_ONE_SOURCE_TEXT);
    await expect(
      deliver.run({ file_path: "/workspace/a", file_id: "x" }, callCtx()),
    ).rejects.toThrow(DELIVER_ONE_SOURCE_TEXT);
    const id = "00000000-0000-4000-8000-0000000000bb";
    await expect(deliver.run({ file_id: id }, callCtx())).rejects.toThrow(
      `file_id ${id} is not an attachment or artifact of this conversation; pass the id of one.`,
    );
    expect(r.puts).toEqual([]);
  });

  it("deliver leaves the blob for the sweep when writing artifact_created fails", async () => {
    const r = rig({
      append: async () => {
        throw new Error("db down");
      },
    });
    r.files.set("/workspace/out.txt", new TextEncoder().encode("x"));
    await expect(
      r.tool("Deliver").run({ file_path: "/workspace/out.txt" }, callCtx()),
    ).rejects.toThrow("db down");
    expect(r.puts).toHaveLength(1);
    // a blob may serve other files: an unreferenced one is the blob sweep's
    expect(r.deletes).toEqual([]);
  });

  it("grep exit 2 with partial matches returns them with the error note", async () => {
    const r = rig({
      exec: {
        exitCode: 2,
        stdout: "./a.txt\u00001:hit\n",
        stderr: "grep: ./secret: Permission denied",
      },
    });
    const out = r.text(
      await r.tool("Grep").run({ pattern: "hit", output_mode: "content" }, callCtx()),
    );
    expect(out).toContain("/workspace/a.txt:1:hit");
    expect(out).toContain("[the search also reported errors: grep: ./secret: Permission denied]");
  });

  it("glob shows newlines in file names as \\n", async () => {
    const r = rig({
      exec: { exitCode: 0, stdout: "./we\nird.txt\u0000./b.txt\u0000", stderr: "" },
    });
    const out = r.text(await r.tool("Glob").run({ pattern: "*.txt" }, callCtx()));
    expect(out.split("\n")).toEqual(["/workspace/b.txt", "/workspace/we\\nird.txt"]);
  });
});

describe("read before write over Read's byte limit", () => {
  it("overwriting a file over 10 MB that the conversation itself just wrote succeeds", async () => {
    const files = new Map<string, Uint8Array>();
    const p = {
      readFile: async (_h: unknown, path: string, o: { maxBytes: number }) => {
        const d = files.get(path);
        if (d === undefined) return null;
        return { data: d.subarray(0, o.maxBytes), truncated: d.byteLength > o.maxBytes };
      },
      writeFile: async (_h: unknown, path: string, data: Uint8Array) => {
        files.set(path, data);
      },
      stat: async (_h: unknown, path: string) => {
        const d = files.get(path);
        return d === undefined ? null : { size: d.byteLength, isDir: false };
      },
    };
    // the log: the latest view.file of each path, as the conversation's tool_results record it
    const recorded = new Map<string, { size: number; sha256: string }>();
    const tools = sandboxTools({
      devices,
      sandbox: managedSandbox(p).sandbox,
      ...managedRoute(),
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      attachments: { listForConversation: async () => [] } as any,
      // biome-ignore lint/suspicious/noExplicitAny: never called
      storage: {} as any,
      eventLog: {
        append: async () => [],
        readDeliveryScope: async () => ({ boundary: 0, artifacts: [] }),
        latestFileState: async (_c: string, path: string) => recorded.get(path) ?? null,
      },
      config: {
        get: () =>
          KernelConfigSchema.parse({
            db: { url: "postgres://x/y" },
            redis: { url: "redis://x" },
            masterKey: Buffer.alloc(32, 7).toString("base64"),
          }),
      },
    });
    const write = tools.find((t) => t.spec.name === "Write") as BuiltinTool;
    const ctx = managedCall({
      orgId: "o",
      accountId: "a",
      agentId: "g",
      conversationId: "c",
      rootConversationId: "c",
      callId: "call",
      signal: new AbortController().signal,
    });
    const run = async (content: string) => {
      const r = (await write.run({ file_path: "/workspace/big.txt", content }, ctx)) as {
        view: { file: { path: string; size: number; sha256: string } };
      };
      const { path, ...state } = r.view.file;
      recorded.set(path, state);
      return r;
    };
    const first = await run("a".repeat(11_000_000));
    expect(first.view.file.size).toBe(11_000_000);
    const second = await run("small\n");
    expect(second.view.file.size).toBe(6);
  });
});

describe("custom roots (environments phase 2, spec §13.1)", () => {
  const ROOTS: SandboxRoots = {
    workspace: "/Users/u/capybara-device/e1/workspace",
    skills: "/Users/u/capybara-device/e1/skills",
    tmp: "/Users/u/capybara-device/e1/tmp",
  };
  const cfg = KernelConfigSchema.parse({
    db: { url: "postgres://x/y" },
    redis: { url: "redis://x" },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  const ctx = managedCall({
    orgId: "o",
    accountId: "a",
    agentId: "g",
    conversationId: "0123abcd-4567-4890-8bcd-ef0123456789",
    rootConversationId: "0123abcd-4567-4890-8bcd-ef0123456789",
    callId: "call",
    signal: new AbortController().signal,
  });

  /** An instance whose handle carries `ROOTS`, entered on the managed route production takes. */
  function device() {
    const files = new Map<string, Uint8Array>();
    const writes: string[] = [];
    const execs: { command: string; cwd: string }[] = [];
    const p = {
      readFile: async (_h: unknown, path: string) => {
        const d = files.get(path);
        return d === undefined ? null : { data: d, truncated: false };
      },
      writeFile: async (_h: unknown, path: string, data: Uint8Array) => {
        files.set(path, data);
        writes.push(path);
      },
      stat: async (_h: unknown, path: string) => {
        if (path === ROOTS.workspace) return { size: 0, isDir: true };
        const d = files.get(path);
        return d === undefined ? null : { size: d.byteLength, isDir: false };
      },
      exec: async (_h: unknown, a: { command: string; cwd: string }) => {
        execs.push({ command: a.command, cwd: a.cwd });
        // the file listing (Glob), the search (Grep: no match)
        const stdout = a.command === listFilesCommand() ? "./a.txt\0" : "";
        const exitCode = a.command.includes("grep -r") ? 1 : 0;
        return { exitCode, stdout, stderr: "", truncated: false, timedOut: false };
      },
    };
    const managed = managedSandbox(p, { roots: ROOTS, handle: { id: "env-1", roots: ROOTS } });
    const tools = sandboxTools({
      devices,
      background: {
        get: async () => undefined,
        advanceOffset: async () => {},
        // biome-ignore lint/suspicious/noExplicitAny: test stub
      } as any,
      sandbox: {
        currentInstance: async () => ({ createdAt: new Date(0), provider: "device-fake" }),
        ...managed.sandbox,
      },
      ...managedRoute(),
      // biome-ignore lint/suspicious/noExplicitAny: test stub
      attachments: { listForConversation: async () => [] } as any,
      // biome-ignore lint/suspicious/noExplicitAny: never called
      storage: {} as any,
      eventLog: {
        append: async () => [],
        readDeliveryScope: async () => ({ boundary: 0, artifacts: [] }),
        latestFileState: async () => null,
      },
      config: { get: () => cfg },
    });
    const tool = (name: string) => tools.find((t) => t.spec.name === name) as BuiltinTool;
    return { files, writes, execs, tool, entered: () => managed.entries.length };
  }

  const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]?.text ?? "";

  it("Write under custom roots lands in the device workspace", async () => {
    const d = device();
    const r = await d
      .tool("Write")
      .run({ file_path: `${ROOTS.workspace}/a.txt`, content: "hi" }, ctx);
    expect(d.writes).toEqual([`${ROOTS.workspace}/a.txt`]);
    expect(text(r)).toBe(`Created ${ROOTS.workspace}/a.txt (2 bytes).`);
    await expect(
      d.tool("Write").run({ file_path: `${ROOTS.skills}/x/run.sh`, content: "x" }, ctx),
    ).rejects.toThrow(
      // the managed route bounds paths by the admitted scope, so the text names no roots
      // (checkToolWritable in src/tools/builtins/sandbox/common.ts)
      `Path ${ROOTS.skills}/x/run.sh is read-only (${ROOTS.skills} holds skill files); pass another path instead.`,
    );
  });

  it("Glob and Grep default to the instance's workspace", async () => {
    const d = device();
    const g = await d.tool("Glob").run({ pattern: "*.txt" }, ctx);
    expect(text(g)).toBe(`${ROOTS.workspace}/a.txt`);
    const r = await d.tool("Grep").run({ pattern: "x" }, ctx);
    expect(text(r)).toBe(`No matches for x in ${ROOTS.workspace}.`);
    expect(d.execs.map((e) => e.cwd)).toEqual([ROOTS.workspace, ROOTS.workspace]);
  });

  it("a malformed path is refused before the call enters its device", async () => {
    const d = device();
    for (const [name, input] of [
      ["Read", { file_path: "/a/b/../c" }],
      ["Write", { file_path: "/a/../b", content: "x" }],
      ["Edit", { file_path: "/a//b", old_string: "a", new_string: "b" }],
      ["Glob", { pattern: "*", path: "rel" }],
      ["Grep", { pattern: "x", path: "/a/\u0001" }],
    ] as const) {
      await expect(d.tool(name).run(input, ctx), name).rejects.toThrow(
        /Pass an absolute path under the workspace, skills or temporary files directory\.$/,
      );
    }
    expect(d.entered()).toBe(0);
  });

  it("descriptions name no root path and no operating system (the agreed wording)", () => {
    const d = device();
    const specs = [
      ...[
        "Bash",
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "Deliver",
        "TaskOutput",
        "TaskStop",
        "TaskList",
      ].map((n) => d.tool(n).spec),
      skillLoadTool({} as never).spec,
    ];
    for (const spec of specs) {
      const json = JSON.stringify(spec);
      for (const banned of ["/workspace", "/skills", "/tmp", "Linux"]) {
        expect(json, `${spec.name}: ${banned}`).not.toContain(banned);
      }
    }
    const bash = d.tool("Bash").spec.description;
    expect(bash).not.toMatch(/HTTP_PROXY|SOCKS|keeps private, LAN/);
    expect(bash).toContain("current permission context");
    expect(bash).toContain(
      "Run a shell command (bash) in this conversation's sandbox, an isolated machine.",
    );
    expect(bash).toContain("The working directory is the workspace directory; files persist");
    expect(d.tool("Read").spec.description).toContain(
      "file_path is an absolute path on the device (under the workspace, skills or temporary directory; anywhere in auto mode)",
    );
    expect(d.tool("Write").spec.description).toContain(
      "The path is absolute, under the workspace directory or the temporary files directory (the skills directory is read-only).",
    );
  });
});

describe("sandbox tools listed by the conversation's device (ruling R8)", () => {
  const cfg = KernelConfigSchema.parse({
    db: { url: "postgres://x/y" },
    redis: { url: "redis://x" },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  const bash = (usable: (orgId: string, conversationId?: string) => Promise<boolean>) =>
    sandboxTools({
      devices: { forTool: async () => "env-1", usableNow: usable },
      sandbox: {
        withOperations: async () => {
          throw new Error("not used");
        },
      },
      ...managedRoute(),
      // biome-ignore lint/suspicious/noExplicitAny: never called
      attachments: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: never called
      storage: {} as any,
      // biome-ignore lint/suspicious/noExplicitAny: never called
      eventLog: {} as any,
      config: { get: () => cfg },
    }).find((t) => t.spec.name === "Bash") as BuiltinTool;

  it("a conversation gets the tools while its device's provider is on in the org", async () => {
    const seen: (string | undefined)[] = [];
    const tool = bash(async (_o, c) => {
      seen.push(c);
      return c === "device-conv";
    });
    expect(await tool.unavailable?.({ orgId: "o", conversationId: "device-conv" })).toBeNull();
    expect(await tool.unavailable?.({ orgId: "o", conversationId: "other" })).toMatch(
      /^No device provider is on in this organization/,
    );
    // a listing without a conversation (the Platform tool's view) asks whether any provider is on
    expect(await tool.unavailable?.({ orgId: "o" })).toMatch(/^No device provider is on/);
    expect(seen).toEqual(["device-conv", "other", undefined]);
  });
});
