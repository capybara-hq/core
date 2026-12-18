import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const boot = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock("../src/boot-id.js", () => ({ currentBootId: () => boot.current }));

import {
  MacOperationSupervisor,
  type SupervisorOptions,
} from "../src/exec/operation-supervisor.js";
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

/** A worker that runs nothing: the test emits its output and finishes it. */
function fakeWorker() {
  let emit: NonNullable<MacWorkerRequest["onOutput"]> = async () => {};
  let finish: (value: typeof result) => void = () => {};
  const start: NonNullable<SupervisorOptions["start"]> = async (request) => {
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
  };
  return {
    start,
    emit: (bytes: Buffer) => emit(bytes, "stdout"),
    finish: () => finish(result),
  };
}
function requestFor(root: string, tag: string, managed: boolean): MacWorkerRequest {
  return {
    kind: "exec",
    tag,
    deviceId: DEVICE_ID,
    admitBeforeMs: 1000,
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open", outsideSandbox: true },
    fixed: { denyRead: [], protectedWrite: [], home: root, stateDir: root },
    stateDir: root,
    ...(managed && {
      managedOutput: { artifactRoot: root, outputPath: join(root, `${tag}.out`) },
    }),
    args: { command: "unused", cwd: root, timeoutMs: 10000, maxOutputBytes: 4 },
    beforeLaunch: async () => {},
    onLaunch: async () => {},
  };
}

/** A background command that wrote `prefix` to its managed output and exited, in boot BEFORE. */
async function finishedBeforeReboot() {
  boot.current = BEFORE;
  const root = await realpath(await mkdtemp(join(tmpdir(), "cap-output-reboot-")));
  dirs.push(root);
  const worker = fakeWorker();
  const supervisor = new MacOperationSupervisor({
    stateDir: root,
    deviceId: DEVICE_ID,
    now: () => 1,
    start: worker.start,
  });
  const request = requestFor(root, "op", true);
  const ref = await supervisor.start(request, "stable", 2000, signal);
  await worker.emit(Buffer.from("prefix"));
  worker.finish();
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
function renumberVolume(root: string, opts: { dropBoot?: boolean } = {}) {
  const name = readdirSync(root).find(
    (n) => n.startsWith("operation-journal-v9-") && n.endsWith(".json"),
  ) as string;
  const file = join(root, name);
  const shift = (l: Locator) => {
    l.identity.dev += 1;
    l.directory.dev += 1;
    // a locator recorded without a boot id
    if (opts.dropBoot) delete l.bootId;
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

/** The spool files left in `root`. */
const spools = (root: string) => readdirSync(root).filter((n) => n.endsWith(".spool"));

it.each([
  ["recorded in an earlier boot", { dropBoot: false }, NOW],
  ["recorded without a boot id", { dropBoot: true }, NOW],
  ["read while the current boot id is unreadable", { dropBoot: false }, undefined],
] as const)(
  "output %s is recovered, read back and expired after a reboot",
  async (_, opts, after) => {
    const { root, ref } = await finishedBeforeReboot();
    const { file, locator } = renumberVolume(root, opts);
    expect(locator.bootId).toBe(opts.dropBoot ? undefined : BEFORE.toLowerCase());
    boot.current = after;
    let now = 1;
    const worker = fakeWorker();
    const recovered = new MacOperationSupervisor({
      stateDir: root,
      deviceId: DEVICE_ID,
      now: () => now,
      start: worker.start,
    });
    // no journal lock-up: a new command is admitted and its completion committed
    const next = await recovered.start(requestFor(root, "op2", false), "stable", 2000, signal);
    worker.finish();
    await recovered.settled(next);
    expect(await recovered.status(next, signal)).toMatchObject({ state: "exited", exitCode: 0 });
    expect(await readAll(recovered, ref)).toBe("prefix");
    now = 10_000_000;
    await recovered.expireOutput(ref);
    const journal = JSON.parse(readFileSync(file, "utf8")) as {
      entries: { tag: string; output?: { cleaned?: boolean } }[];
    };
    expect(journal.entries.find((e) => e.tag === ref)?.output?.cleaned).toBe(true);
    expect(spools(root)).toEqual([]);
    expect(existsSync(join(root, "op.out"))).toBe(true);
  },
);

it("a locator of the current boot still requires the same volume number", async () => {
  const { root, ref } = await finishedBeforeReboot();
  renumberVolume(root);
  // same boot: a different st_dev is a different volume, not a renumbered one
  let now = 1;
  const recovered = new MacOperationSupervisor({
    stateDir: root,
    deviceId: DEVICE_ID,
    now: () => now,
    start: fakeWorker().start,
  });
  await expect(readAll(recovered, ref)).rejects.toThrow("lost");
  await expect(
    recovered.start(requestFor(root, "op2", false), "stable", 2000, signal),
  ).rejects.toThrow("Operation journal requires recovery after uncertain commit");
  now = 10_000_000;
  await recovered.expireOutput(ref).catch(() => {});
  expect(spools(root)).toHaveLength(1);
});
