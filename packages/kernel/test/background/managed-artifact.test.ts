import { isSandboxScopeDeniedError, ToolError } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  assertManagedArtifactAdmitted,
  managedTaskArtifactPath,
  newTaskId,
} from "../../src/background/launch.js";
import { launchRefusedText } from "../../src/sandbox/operation-intents.js";
import { sandboxBashTool } from "../../src/tools/builtins/sandbox/bash.js";

/** The managed task artifact placement and its pre-effect admission (cutover phase 8.2). */

const scoped = (...writeRoots: string[]) => ({
  filesystem: { kind: "scoped" as const, projectRoot: writeRoots[0] ?? null, writeRoots },
});
const args = (cwd: string, taskId = "bt_abcdef") => ({
  cwd,
  taskId,
  outputPath: managedTaskArtifactPath(cwd, taskId),
  retainUntilMs: Date.now() + 60_000,
});
const denied = (fn: () => void): string => {
  try {
    fn();
  } catch (e) {
    if (isSandboxScopeDeniedError(e)) return e.message;
    throw e;
  }
  throw new Error("expected a scope denial");
};

describe("managedTaskArtifactPath", () => {
  it("places the artifact under the working root's .capybara/tasks", () => {
    expect(managedTaskArtifactPath("/home/owner/app", "bt_abcdef")).toBe(
      "/home/owner/app/.capybara/tasks/bt_abcdef.out",
    );
    expect(managedTaskArtifactPath("/", "bt_abcdef")).toBe("/.capybara/tasks/bt_abcdef.out");
    expect(() => managedTaskArtifactPath("/w", "../x")).toThrow(/invalid background task id/);
  });
});

describe("assertManagedArtifactAdmitted", () => {
  it("accepts the placement inside an admitted write root, and Full access's device scope", () => {
    expect(() =>
      assertManagedArtifactAdmitted(scoped("/home/owner/app"), args("/home/owner/app")),
    ).not.toThrow();
    expect(() =>
      assertManagedArtifactAdmitted(scoped("/home/owner"), args("/home/owner/app")),
    ).not.toThrow();
    expect(() =>
      assertManagedArtifactAdmitted({ filesystem: { kind: "device" } }, args("/srv/app")),
    ).not.toThrow();
  });

  it("refuses a working root outside every write root: no workspace or tmp fallback", () => {
    expect(
      denied(() => assertManagedArtifactAdmitted(scoped("/work", "/tmp"), args("/home/owner/app"))),
    ).toMatch(/outside the admitted write roots/);
    // a sibling with a shared prefix is not inside
    expect(
      denied(() =>
        assertManagedArtifactAdmitted(scoped("/home/owner/ap"), args("/home/owner/app")),
      ),
    ).toMatch(/outside/);
  });

  it("refuses a caller-chosen path, a non-normalized root, protected Git metadata and bad retention", () => {
    const a = args("/work");
    expect(
      denied(() =>
        assertManagedArtifactAdmitted(scoped("/work"), { ...a, outputPath: "/tmp/x.out" }),
      ),
    ).toMatch(/placement/);
    expect(
      denied(() => assertManagedArtifactAdmitted(scoped("/work"), args("/work/../etc"))),
    ).toMatch(/normalized/);
    expect(denied(() => assertManagedArtifactAdmitted(scoped("/work"), args("/work/")))).toMatch(
      /normalized/,
    );
    expect(
      denied(() => assertManagedArtifactAdmitted(scoped("/work"), args("/work/.git/hooks"))),
    ).toMatch(/Git/);
    // case-insensitive file systems treat .GIT as .git
    expect(
      denied(() => assertManagedArtifactAdmitted(scoped("/work"), args("/work/.GIT/hooks"))),
    ).toMatch(/Git/);
    expect(
      denied(() => assertManagedArtifactAdmitted(scoped("/work"), { ...a, retainUntilMs: 0 })),
    ).toMatch(/retention/);
    expect(
      denied(() => assertManagedArtifactAdmitted(scoped("/work"), { ...a, taskId: "bt_x" })),
    ).toMatch(/task id/);
  });
});

describe("newTaskId", () => {
  it("is bt_ plus 6 lowercase base32 characters, different each time", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newTaskId()));
    for (const id of ids) expect(id).toMatch(/^bt_[a-z2-7]{6}$/);
    expect(ids.size).toBeGreaterThan(45);
  });
});

describe("Bash run_in_background without the managed route", () => {
  it("requires a managed execution claim before reservation or dispatch", async () => {
    const reserveManaged = vi.fn();
    const withOperations = vi.fn();
    const tool = sandboxBashTool({
      sandbox: {
        availableFor: async () => true,
        withOperations,
        currentInstance: async () => ({ provider: "p", createdAt: new Date(1) }),
      },
      devices: { forTool: async () => "00000000-0000-4000-8000-000000000003" },
      background: { reserveManaged, get: async () => undefined } as never,
      attachments: {} as never,
      storage: {} as never,
      eventLog: {} as never,
      config: {
        get: () =>
          ({
            sandbox: {
              background: { maxSeconds: 60, maxTasks: 4 },
              limits: { maxCommandSeconds: 60 },
              lockWaitSeconds: 1,
            },
            tools: { outputRetentionDays: 1 },
          }) as never,
      },
    } as never);
    const ctx = {
      orgId: "00000000-0000-4000-8000-000000000001",
      conversationId: "00000000-0000-4000-8000-000000000004",
      accountId: "00000000-0000-4000-8000-000000000002",
      runId: "00000000-0000-4000-8000-000000000005",
      callId: "c1",
      signal: new AbortController().signal,
    } as never;
    // the managed launch's own precondition (no execution claim)
    await expect(tool.run({ command: "sleep 1", run_in_background: true }, ctx)).rejects.toThrow(
      new ToolError(
        "Background tasks are not available here; call Bash without run_in_background.",
      ),
    );
    expect(reserveManaged).not.toHaveBeenCalled();
    expect(withOperations).not.toHaveBeenCalled();
  });
});

describe("launch failures are actionable kernel text", () => {
  it("an unclassified refusal says what to do next", () => {
    const text = launchRefusedText(undefined);
    expect(text).toMatch(/retry/i);
    expect(text).toMatch(/device/);
  });
});

describe("signed foreground dispatch", () => {
  function fixture(acquisitionMs: number) {
    const exec = vi.fn(async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      truncated: false,
      timedOut: false,
    }));
    const signal = new AbortController().signal;
    const start = Date.now();
    const tool = sandboxBashTool({
      devices: { forTool: async () => "device" },
      config: { get: () => ({ sandbox: { limits: { maxCommandSeconds: 60 } } }) },
      sandbox: {
        withOperations: async (
          _use: unknown,
          _options: unknown,
          invoke: (...args: unknown[]) => Promise<unknown>,
        ) => {
          const clock = vi.spyOn(Date, "now").mockReturnValue(start + acquisitionMs);
          try {
            return await invoke(
              {},
              { exec },
              { roots: { workspace: "/workspace" }, contextEvidence: { workingRoot: "/other" } },
              signal,
            );
          } finally {
            clock.mockRestore();
          }
        },
      },
    } as never);
    const run = () =>
      tool.run({ command: "pwd" }, {
        signal,
        runId: "run",
        executionClaim: { runId: "run" },
        runDeadline: start + 42_000,
        outsideExec: { command: "pwd", cwd: "/approved", timeoutMs: 10_000 },
      } as never);
    return { exec, run };
  }

  it("dispatches the signed cwd even when the provider reports a different working root", async () => {
    const { exec, run } = fixture(500);
    await run();
    expect(exec).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ cwd: "/approved", timeoutMs: 10_000 }),
    );
  });

  it("refuses dispatch when acquisition consumed the remaining signed budget", async () => {
    const { exec, run } = fixture(4000);
    await expect(run()).rejects.toThrow(/shorter timeout/);
    expect(exec).not.toHaveBeenCalled();
  });
});
