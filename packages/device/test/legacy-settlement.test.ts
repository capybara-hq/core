import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { digest } from "../src/exec/operation-types.js";
import { settleLegacyOperations } from "../src/legacy-settlement.js";
import { writePrivate } from "../src/state.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function journal(identity: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "cap-old-"));
  dirs.push(dir);
  const file = join(dir, "operation-journal-" + digest("d") + ".json");
  const common = {
    ref: { instanceId: "d", operationId: "original" },
    hash: "one",
    admitBeforeMs: 11000,
  };
  writePrivate(
    file + ".rollback",
    JSON.stringify({ version: 1, entries: [{ ...common, state: "consumed" }] }),
  );
  writePrivate(
    file,
    JSON.stringify({ version: 1, entries: [{ ...common, state: "unknown", identity }] }),
  );
  return dir;
}
it("refuses a surviving group without its original leader and checks exit after signaling", async () => {
  const pid = 1000001;
  const dir = journal({ pid, launchedAtMs: 10005 });
  const row = { pid: pid + 1, pgid: pid, ppid: 1, startMs: 10000 };
  let rows = [row];
  const killed: number[] = [];
  const verify = () =>
    settleLegacyOperations(dir, "d", "darwin", {
      list: async () => rows,
      signal: () => {},
      killGroup: (id) => {
        killed.push(id);
      },
      pause: async () => {},
    });
  expect(await verify()).toBe(false);
  expect(killed).toEqual([]);
  rows.push({ ...row, pid });
  expect(await verify()).toBe(false);
  expect(killed).toEqual([pid]);
  rows = [];
  expect(await verify()).toBe(true);
});
it.runIf(process.platform === "linux")(
  "checks a legacy Linux session start before signaling and verifies exit",
  async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exit = once(child, "exit");
    try {
      await once(child, "spawn");
      const pid = child.pid as number;
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      const start = Number(stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19]);
      const verify = (dir: string) => settleLegacyOperations(dir, "d", "linux");
      expect(await verify(journal({ pid, session: { sid: pid, start: start + 1 } }))).toBe(false);
      expect(child.signalCode).toBeNull();
      const dir = journal({ pid, session: { sid: pid, start } });
      await verify(dir);
      await exit;
      expect(child.signalCode).toBe("SIGKILL");
      expect(await verify(dir)).toBe(true);
    } finally {
      child.stdin.end();
      await exit;
    }
  },
);
