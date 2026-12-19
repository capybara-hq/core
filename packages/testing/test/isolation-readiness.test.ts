import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  demuxDockerLogs,
  lastLines,
  logText,
  waitUntilReady,
  writeReadableFile,
} from "../src/isolation/readiness.js";
import { ListeningOrExited } from "../src/isolation/stack.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const frame = (stream: number, text: string) => {
  const body = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
};

describe("files handed to a container user", () => {
  it("are 0644 under a restrictive umask", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capybara-readable-"));
    dirs.push(dir);
    const previous = process.umask(0o077);
    try {
      const path = join(dir, "haproxy.cfg");
      await writeReadableFile(path, "global\n");
      expect((await stat(path)).mode & 0o777).toBe(0o644);
    } finally {
      process.umask(previous);
    }
  });
});

describe("container readiness", () => {
  it("fails at once when the container exited, with its exit code and last log lines", async () => {
    const started = performance.now();
    const logs = Array.from({ length: 30 }, (_, i) => `line ${i}`).concat(
      "[ALERT] Could not open configuration file /usr/local/etc/haproxy/haproxy.cfg : Permission denied",
    );
    const error = await waitUntilReady({
      what: "HAProxy",
      ready: async () => false,
      state: async () => ({ running: false, exitCode: 1, status: "exited" }),
      logs: async () => logs.join("\n"),
      timeoutMs: 30_000,
    }).catch((e: unknown) => e as Error);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("exit code 1");
    expect((error as Error).message).toContain("Permission denied");
    // only the last 20 lines
    expect((error as Error).message).not.toContain("line 9\n");
    expect((error as Error).message).toContain("line 29");
  });

  it("fails fast through the wait strategy on a stubbed container that exits", async () => {
    const started = performance.now();
    const container = {
      inspect: async () => ({ State: { Running: false, ExitCode: 2, Status: "exited" } }),
      logs: async () => frame(2, "haproxy: Permission denied\n"),
    };
    // a port nothing listens on
    const wait = new ListeningOrExited(1, false).withStartupTimeout(30_000);
    const error = await wait
      .waitUntilReady(container, { getBinding: () => 1 })
      .catch((e: unknown) => e as Error);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect((error as Error).message).toMatch(/exit code 2.*\n.*haproxy: Permission denied/s);
  });

  it("returns once ready and decodes framed and plain logs", async () => {
    await waitUntilReady({
      what: "x",
      ready: async () => true,
      state: async () => ({ running: true, exitCode: null, status: "running" }),
      logs: async () => "",
    });
    expect(demuxDockerLogs(Buffer.concat([frame(1, "a\n"), frame(2, "b\n")]))).toBe("a\nb\n");
    expect(demuxDockerLogs(Buffer.from("plain text\n"))).toBe("plain text\n");
    expect(lastLines("1\n2\n3\n", 2)).toBe("2\n3");
    expect(logText("\u0001\u0000\u0000\u0000\u0000\u0000\u0000\u0005hello\n")).toBe("hello\n");
  });
});
