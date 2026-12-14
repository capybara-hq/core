import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDialInKernelFrame } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it } from "vitest";
import { settleLegacyOperations } from "../src/legacy-settlement.js";
import { writePrivate } from "../src/state.js";
import { legacyJournal, proof } from "./helpers/legacy-journal.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function journal(identity: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "cap-old-"));
  dirs.push(dir);
  legacyJournal(dir, identity);
  return dir;
}
it("refuses a surviving group without its original leader and checks exit after signaling", async () => {
  const pid = 1000001;
  const dir = journal({ pid, token: "old", launchedAtMs: 10005 });
  const row = { pid: pid + 1, pgid: pid, ppid: 1, startMs: 10000 };
  let rows = [row];
  const killed: number[] = [];
  const verify = () =>
    settleLegacyOperations(dir, "d", "darwin", proof(), "original", {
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
  "requires absence of the legacy Linux PID and group without signaling an ambiguous PID",
  async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exit = once(child, "exit");
    try {
      await once(child, "spawn");
      const pid = child.pid as number;
      const dir = journal({ pid, token: "old", launchedAtMs: Date.now() });
      const verify = () => settleLegacyOperations(dir, "d", "linux", proof(), "original");
      expect(await verify()).toBe(false);
      expect(child.signalCode).toBeNull();
      child.stdin.end();
      await exit;
      expect(await verify()).toBe(true);
    } finally {
      child.stdin.end();
      await exit;
    }
  },
);

it("binds the exact debt and boot to a committed inventory across lost replies", async () => {
  const dir = journal({ pid: 2147483000, token: "old", launchedAtMs: 10005 });
  const file = legacyJournal(dir);
  const claim = proof();
  const verify = () => settleLegacyOperations(dir, "d", process.platform, claim, "credential");
  claim.evidence.operationIds.push("missing");
  expect(await verify()).toBe(false);
  claim.evidence.operationIds.pop();
  const boot = claim.evidence.bootId;
  claim.evidence.bootId = "other";
  expect(await verify()).toBe(false);
  claim.evidence.bootId = boot;
  expect(await verify()).toBe(true);
  expect(JSON.parse(readFileSync(file + ".settled", "utf8"))).toMatchObject({
    fence: claim.fence,
    operationIds: ["original"],
  });
  expect(await verify()).toBe(true);
  writePrivate(file + ".rollback", JSON.stringify({ version: 1, entries: [] }));
  expect(await verify()).toBe(false);
  writePrivate(file, JSON.stringify({ version: 1, entries: [] }));
  expect(await verify()).toBe(false);
});
it.runIf(process.platform === "linux")(
  "withholds settlement for a surviving group after the legacy leader exited",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "cap-group-"));
    dirs.push(dir);
    const done = join(dir, "done");
    const childCode = `
      const fs=require("node:fs");
      const check=()=>{if(fs.existsSync("done"))process.exit(0)};
      fs.watch(".",check);
      check();process.stdout.write("ready");
    `;
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(childCode)}],{stdio:["ignore","inherit","ignore"]}).unref()`,
      ],
      { cwd: dir, detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const ready = once(leader.stdout, "data");
    const ended = once(leader, "exit");
    try {
      await ready;
      legacyJournal(dir, { pid: leader.pid, token: "old", launchedAtMs: Date.now() });
      const verify = () => settleLegacyOperations(dir, "d", "linux", proof(), "original");
      expect((await ended)[0]).toBe(0);
      expect(await verify()).toBe(false);
      writePrivate(done, "done");
      await expect.poll(verify).toBe(true);
    } finally {
      writePrivate(done, "done");
      await ended;
    }
  },
);

it("rejects a challenge with missing or unprovable legacy host coverage", () => {
  const { fence, evidence } = proof();
  const parse = (inventory: unknown) =>
    parseDialInKernelFrame(
      JSON.stringify({ type: "settle", fence, challenge: proof().fence, evidence: inventory }),
      65536,
    );
  expect(() => parse(undefined)).toThrow();
  expect(() => parse({ ...evidence, operationIds: [] })).toThrow();
  expect(() => parse({ ...evidence, serviceIds: ["old.agents"] })).toThrow();
  expect(() => parse({ ...evidence, privateHostTags: ["owed"] })).toThrow();
});
