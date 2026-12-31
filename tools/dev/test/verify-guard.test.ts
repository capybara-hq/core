import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireVerifyLock,
  isTruthyEnv,
  resolveVerifyEnv,
  resolveVerifyLockPath,
} from "../src/verify-guard.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "capybara-verify-guard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("isTruthyEnv", () => {
  it("recognizes 1, true, and yes case-insensitively", () => {
    expect(isTruthyEnv("1")).toBe(true);
    expect(isTruthyEnv("TRUE")).toBe(true);
    expect(isTruthyEnv(" yes ")).toBe(true);
    expect(isTruthyEnv("0")).toBe(false);
    expect(isTruthyEnv("false")).toBe(false);
    expect(isTruthyEnv(undefined)).toBe(false);
  });
});

describe("resolveVerifyEnv", () => {
  it("applies load-aware defaults on local machines when unset", () => {
    const idle = resolveVerifyEnv({}, { cpuCount: 16, load1m: 2 });
    expect(idle.env.CAPYBARA_TEST_WORKERS).toBe("6");
    expect(idle.env.GOMAXPROCS).toBe("4");
    expect(idle.applied).toEqual(["CAPYBARA_TEST_WORKERS=6", "GOMAXPROCS=4"]);

    const moderate = resolveVerifyEnv({}, { cpuCount: 16, load1m: 8 });
    expect(moderate.env.CAPYBARA_TEST_WORKERS).toBe("4");
    expect(moderate.env.GOMAXPROCS).toBe("4");

    const busy = resolveVerifyEnv({}, { cpuCount: 16, load1m: 14 });
    expect(busy.env.CAPYBARA_TEST_WORKERS).toBe("2");
    expect(busy.env.GOMAXPROCS).toBe("2");
  });

  it("keeps worker defaults monotonic across load tiers on small CPU counts", () => {
    for (const cpuCount of [1, 2, 4, 6, 8, 16]) {
      const idle = Number(resolveVerifyEnv({}, { cpuCount, load1m: 0 }).env.CAPYBARA_TEST_WORKERS);
      const mod = Number(
        resolveVerifyEnv({}, { cpuCount, load1m: cpuCount * 0.5 }).env.CAPYBARA_TEST_WORKERS,
      );
      const busy = Number(
        resolveVerifyEnv({}, { cpuCount, load1m: cpuCount * 0.9 }).env.CAPYBARA_TEST_WORKERS,
      );
      expect(busy).toBeGreaterThanOrEqual(1);
      expect(busy).toBeLessThanOrEqual(mod);
      expect(mod).toBeLessThanOrEqual(idle);
    }
  });

  it("preserves explicit caller overrides", () => {
    const res = resolveVerifyEnv(
      { CAPYBARA_TEST_WORKERS: "8", GOMAXPROCS: "3" },
      { cpuCount: 16, load1m: 20 },
    );
    expect(res.env.CAPYBARA_TEST_WORKERS).toBe("8");
    expect(res.env.GOMAXPROCS).toBe("3");
    expect(res.applied).toEqual([]);
  });

  it("only fills missing variable when one of the two is already set", () => {
    const res = resolveVerifyEnv({ CAPYBARA_TEST_WORKERS: "1" }, { cpuCount: 16, load1m: 2 });
    expect(res.env.CAPYBARA_TEST_WORKERS).toBe("1");
    expect(res.env.GOMAXPROCS).toBe("4");
    expect(res.applied).toEqual(["GOMAXPROCS=4"]);
  });

  it("skips throttling in CI", () => {
    const env = { CI: "true" };
    const res = resolveVerifyEnv(env, { cpuCount: 16, load1m: 30 });
    expect(res.env).toBe(env);
    expect(res.applied).toEqual([]);
  });
});

describe("resolveVerifyLockPath", () => {
  it("resolves to the shared git common dir across worktrees", () => {
    const dir = makeTempDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const lockPath = resolveVerifyLockPath(dir);
    expect(lockPath.endsWith("/.git/capybara-verify.lock")).toBe(true);
  });

  it("falls back to root when directory is not a git repo", () => {
    const dir = makeTempDir();
    expect(resolveVerifyLockPath(dir)).toBe(join(dir, ".capybara-verify.lock"));
  });
});

describe("acquireVerifyLock", () => {
  it("acquires and releases the lock cleanly", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");

    const handle = acquireVerifyLock({
      lockPath,
      cwd: dir,
      pid: 4242,
    });
    expect(handle.acquired).toBe(true);
    expect(handle.waited).toBe(false);
    expect(existsSync(lockPath)).toBe(true);

    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; cwd: string };
    expect(parsed.pid).toBe(4242);
    expect(parsed.cwd).toBe(dir);

    handle.release();
    expect(existsSync(lockPath)).toBe(false);
    // Calling release twice is a safe no-op.
    handle.release();
  });

  it("reclaims a stale lock whose owning pid is dead", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, cwd: "/old/wt", startedAt: "2026-01-01T00:00:00.000Z" }),
    );

    const handle = acquireVerifyLock({
      lockPath,
      cwd: dir,
      pid: 1234,
      isPidAlive: () => false,
    });
    expect(handle.acquired).toBe(true);
    expect(handle.waited).toBe(false);

    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
    expect(parsed.pid).toBe(1234);
    handle.release();
  });

  it("waits until an active holder releases the lock and logs once", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 5555, cwd: "/other/wt", startedAt: "2026-01-01T00:00:00.000Z" }),
    );

    let ticks = 0;
    let clock = 1000;
    const logs: string[] = [];

    const handle = acquireVerifyLock({
      lockPath,
      cwd: dir,
      pid: 6666,
      pollMs: 10,
      waitTimeoutMs: 5000,
      isPidAlive: (pid) => pid === 5555,
      now: () => clock,
      say: (line) => logs.push(line),
      sleep: (ms) => {
        clock += ms;
        ticks += 1;
        if (ticks === 2) rmSync(lockPath);
      },
    });

    expect(handle.acquired).toBe(true);
    expect(handle.waited).toBe(true);
    expect(ticks).toBe(2);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("pid 5555");
    expect(logs[0]).toContain("--no-lock");
    handle.release();
  });

  it("degrades gracefully without deadlocking when waitTimeoutMs is exceeded", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 7777, cwd: "/busy/wt", startedAt: "2026-01-01T00:00:00.000Z" }),
    );

    let clock = 0;
    const logs: string[] = [];
    const handle = acquireVerifyLock({
      lockPath,
      cwd: dir,
      pid: 8888,
      pollMs: 100,
      waitTimeoutMs: 250,
      isPidAlive: () => true,
      now: () => clock,
      say: (line) => logs.push(line),
      sleep: (ms) => {
        clock += ms;
      },
    });

    expect(handle.acquired).toBe(false);
    expect(handle.waited).toBe(true);
    expect(logs.some((line) => line.includes("timed out"))).toBe(true);
    // Original holder's lock file must remain untouched.
    expect(existsSync(lockPath)).toBe(true);
    handle.release();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("reclaims a corrupted lock file only after staleGraceMs", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    writeFileSync(lockPath, "");

    const fileMtime = Date.now();
    let clock = fileMtime;
    const handle = acquireVerifyLock({
      lockPath,
      cwd: dir,
      pid: 3333,
      pollMs: 1000,
      staleGraceMs: 2000,
      waitTimeoutMs: 10000,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
      },
    });
    expect(handle.acquired).toBe(true);
    expect(handle.waited).toBe(true);
    handle.release();
  });

  it("does not unlink a lock file replaced by another process or mid-write", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    const handle = acquireVerifyLock({
      lockPath,
      cwd: dir,
      pid: 4444,
    });

    // Simulate another process replacing the lock file before release.
    writeFileSync(lockPath, "");
    handle.release();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("lets only one of two processes reclaim the same stale lock", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    writeFileSync(lockPath, JSON.stringify({ pid: 999, cwd: "/dead", startedAt: "" }));

    // The second process judges, reclaims and acquires while the first is still judging.
    let second: ReturnType<typeof acquireVerifyLock> | undefined;
    const first = acquireVerifyLock({
      lockPath,
      cwd: "/first",
      pid: 1,
      pollMs: 0,
      waitTimeoutMs: 0,
      isPidAlive: (pid) => {
        if (pid === 999 && second === undefined) {
          second = acquireVerifyLock({
            lockPath,
            cwd: "/second",
            pid: 2,
            isPidAlive: (p) => p !== 999,
          });
        }
        return pid !== 999;
      },
    });

    expect(second?.acquired).toBe(true);
    expect(first.acquired).toBe(false);
    expect((JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number }).pid).toBe(2);
  });

  it("recovers when a process died while reclaiming", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    writeFileSync(lockPath, JSON.stringify({ pid: 999, cwd: "/dead", startedAt: "" }));
    writeFileSync(`${lockPath}.reclaim`, "");

    let clock = Date.now();
    const handle = acquireVerifyLock({
      lockPath,
      cwd: dir,
      pid: 1,
      isPidAlive: () => false,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
      },
    });
    expect(handle.acquired).toBe(true);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it("stops at once on a signal instead of running the next step", async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "verify.lock");
    const script = join(dir, "holder.mjs");
    const guard = fileURLToPath(new URL("../src/verify-guard.ts", import.meta.url));
    writeFileSync(
      script,
      [
        'import { spawnSync } from "node:child_process";',
        `const { acquireVerifyLock } = await import(${JSON.stringify(guard)});`,
        `acquireVerifyLock({ lockPath: ${JSON.stringify(lockPath)}, cwd: "/holder" });`,
        'spawnSync("sh", ["-c", "echo ready; exec sleep 30"], { stdio: "inherit" });',
        'console.log("next step");',
      ].join("\n"),
    );

    // Its own process group, signalled as a whole: what Ctrl-C does in a terminal.
    const child = spawn(process.execPath, [script], {
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (!out.includes("ready") && chunk.includes("ready")) {
        process.kill(-(child.pid as number), "SIGINT");
      }
      out += chunk;
    });
    const signal = await new Promise((done) => child.on("close", (_code, sig) => done(sig)));
    expect(signal).toBe("SIGINT");
    expect(out).not.toContain("next step");

    // The lock it left behind belongs to a dead process, so the next run takes it at once.
    const next = acquireVerifyLock({ lockPath, cwd: dir });
    expect(next).toMatchObject({ acquired: true, waited: false });
    next.release();
  });
});
