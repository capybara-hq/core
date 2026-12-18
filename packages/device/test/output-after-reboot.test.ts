import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const boot = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock("../src/boot-id.js", () => ({ currentBootId: () => boot.current }));

import { MacOperationSupervisor } from "../src/exec/operation-supervisor.js";
import { digest } from "../src/exec/operation-types.js";
import type { MacWorkerRequest } from "../src/exec/operation-worker.js";
import { testDeviceId } from "./mac-temp-parent.js";

const DEVICE_ID = testDeviceId("output-after-reboot");
const BEFORE = "742221CD-F359-41DC-9D47-2DB14F74B87D";
const NOW = "6DC0F520-CBDE-4661-878C-DFFA191C06A2";
const signal = new AbortController().signal;
const result = { stdout: "", stderr: "", exitCode: 0, timedOut: false, truncated: false };
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A background command that wrote `prefix` to its managed output and exited, in boot BEFORE. */
async function finishedBeforeReboot() {
  boot.current = BEFORE;
  const root = await realpath(await mkdtemp(join(tmpdir(), "cap-output-reboot-")));
  dirs.push(root);
  let emit: NonNullable<MacWorkerRequest["onOutput"]> = async () => {};
  let finish!: (value: typeof result) => void;
  const supervisor = new MacOperationSupervisor({
    stateDir: root,
    deviceId: DEVICE_ID,
    now: () => 1,
    start: async (request) => {
      emit = request.onOutput ?? (async () => {});
      await request.beforeLaunch();
      await request.onLaunch({ pid: 123, token: "owned-test-worker" });
      return {
        ready: Promise.resolve(),
        completion: new Promise<typeof result>((r) => {
          finish = r;
        }),
        cancel: async () => finish(result),
      };
    },
  });
  const request: MacWorkerRequest = {
    kind: "exec",
    tag: "op",
    deviceId: DEVICE_ID,
    admitBeforeMs: 1000,
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open", outsideSandbox: true },
    fixed: { denyRead: [], protectedWrite: [], home: root, stateDir: root },
    stateDir: root,
    managedOutput: { artifactRoot: root, outputPath: join(root, "task.out") },
    args: { command: "unused", cwd: root, timeoutMs: 10000, maxOutputBytes: 4 },
    beforeLaunch: async () => {},
    onLaunch: async () => {},
  };
  const ref = await supervisor.start(request, "stable", 2000, signal);
  await emit(Buffer.from("prefix"), "stdout");
  finish(result);
  await supervisor.settled("op");
  supervisor.close();
  return { root, ref };
}

type Locator = { identity: { dev: number }; directory: { dev: number }; bootId?: string };
type Journal = {
  transaction?: { predecessor: string };
  entries: { output?: { locator: Locator } }[];
};
/**
 * What a reboot does to the recorded evidence: the volume gets another `st_dev`. The journal's
 * last commit (with its predecessor and decision) is rewritten as if every locator had been
 * recorded with the old number, the digests linking them recomputed.
 */
function renumberVolume(root: string) {
  const name = readdirSync(root).find(
    (n) => n.startsWith("operation-journal-v9-") && n.endsWith(".json"),
  ) as string;
  const file = join(root, name);
  const shift = (l: Locator) => {
    l.identity.dev += 1;
    l.directory.dev += 1;
  };
  const prior = JSON.parse(readFileSync(`${file}.rollback`, "utf8")) as Journal;
  const next = JSON.parse(readFileSync(file, "utf8")) as Journal;
  const decision = JSON.parse(readFileSync(`${file}.decision`, "utf8")) as {
    transaction: unknown;
    candidate: string;
    predecessor: string;
    outputs: { locator: Locator }[];
  };
  for (const j of [prior, next]) for (const e of j.entries) if (e.output) shift(e.output.locator);
  for (const o of decision.outputs) shift(o.locator);
  const priorText = JSON.stringify(prior);
  // the last commit changed the output: recovery verifies it through its decision
  expect(priorText).not.toBe(JSON.stringify(next));
  (next.transaction as { predecessor: string }).predecessor = digest(priorText);
  const nextText = JSON.stringify(next);
  decision.transaction = next.transaction;
  decision.predecessor = digest(priorText);
  decision.candidate = digest(nextText);
  writeFileSync(`${file}.rollback`, priorText);
  writeFileSync(file, nextText);
  writeFileSync(`${file}.decision`, JSON.stringify(decision));
  return { file, locator: next.entries.find((e) => e.output)?.output?.locator as Locator };
}

async function readAll(supervisor: MacOperationSupervisor, ref: string) {
  const r = await supervisor.readOutput(ref, { offset: 0, maxBytes: 65536, signal });
  if ("unavailable" in r) throw Error(r.unavailable);
  return Buffer.from(r.data).toString();
}

it("output written before a reboot is recovered, read back and expired", async () => {
  const { root, ref } = await finishedBeforeReboot();
  const { file, locator } = renumberVolume(root);
  expect(locator.bootId).toBe(BEFORE.toLowerCase());
  boot.current = NOW;
  let now = 1;
  const recovered = new MacOperationSupervisor({
    stateDir: root,
    deviceId: DEVICE_ID,
    now: () => now,
  });
  // no journal lock-up: the successor committed before the reboot is verified and taken, and
  // the expiry below commits again
  expect(await readAll(recovered, ref)).toBe("prefix");
  now = 10_000_000;
  await recovered.expireOutput(ref);
  const after = JSON.parse(readFileSync(file, "utf8")) as {
    entries: { output?: { cleaned?: boolean } }[];
  };
  expect(after.entries.find((e) => e.output)?.output?.cleaned).toBe(true);
  expect(readdirSync(root).some((n) => n.endsWith(".spool"))).toBe(false);
  expect(existsSync(join(root, "task.out"))).toBe(true);
});

it("a locator of the current boot still requires the same volume number", async () => {
  const { root, ref } = await finishedBeforeReboot();
  renumberVolume(root);
  // same boot: a different st_dev is a different volume, not a renumbered one
  const recovered = new MacOperationSupervisor({
    stateDir: root,
    deviceId: DEVICE_ID,
    now: () => 1,
  });
  await expect(readAll(recovered, ref)).rejects.toThrow();
});
