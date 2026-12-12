/** Manual same-runner comparison of 1/2/4/8 resident orgs, through the real guard and runtime. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pace } from "node:timers/promises";
import { IsolatedRpcError, IsolatedRpcPeer } from "../../../kernel/src/extensions/isolated/rpc.js";
import {
  type ExtensionSandbox,
  ExtensionSandboxError,
  startExtensionSandbox,
} from "../../../kernel/src/extensions/isolated/sandbox.js";
import { readSandboxCheck } from "../../../kernel/src/extensions/isolated/sandbox-diagnostic.js";
import { probeIsolationProfile } from "./environment.js";
import { type IsolationStack, startInfra } from "./infra.js";
import { summarize } from "./stats.js";

// The only data is synthetic. Check module, setup closure and dependency isolation on every call.
const fixture = `
import {threadId} from "node:worker_threads";
import {readFileSync} from "node:fs";
import {remember} from "./dependency.mjs";
let moduleOrg;
export default {name:"pool-density",version:"1.0.0",sdk:"*",provides:[],
 permissions:{kv:true,tools:["probe"]},
 setup(ctx){
  let setupOrg;
  ctx.tools.register({name:"probe",description:"Probe",inputSchema:{type:"object"}},async (input,call)=>{
   const org=call.config.org;
   moduleOrg??=org;
   setupOrg??=org;
   const broker=await ctx.kv.get("same-key");
   const sample=input.sample?{
    tasks:Number(readFileSync("/sys/fs/cgroup/pids.current","utf8")),
    current:Number(readFileSync("/sys/fs/cgroup/memory.current","utf8"))
   }:{};
   return {moduleOrg,setupOrg,dependency:remember(org),broker,pid:process.pid,threadId,...sample};
  });
 }};
`;
interface Reply {
  moduleOrg: string;
  setupOrg: string;
  dependency: string;
  broker: string;
  pid: number;
  threadId: number;
  tasks: number;
  current: number;
}
type Arm = "pooled" | "dedicated";
const rounds = 4;
const batches = 64;
const targets = [1, 2, 4, 8];
const periodMs = 50;
const raw: {
  arm: Arm;
  round: number;
  org: string;
  phase: string;
  ms: number;
  target: number;
  tasks?: number;
  current?: number;
  threadId?: number;
  pid?: number;
}[] = [];
const measured: {
  arm: Arm;
  round: number;
  target: number;
  ids: string[];
  coldMs: number[];
  attachedBytes: number[];
  failure?: { phase: string; attempt: number; code: string };
  residentBytes?: number;
  warmP95?: number | null;
}[] = [];
// Disconnect can start Docker AutoRemove before the guard's DELETE. As in lane teardown,
// keep the same identity until the guard confirms removal. Never replay a measured call.
async function confirmRemoval(sandbox: ExtensionSandbox, id: string | undefined) {
  const deadline = performance.now() + 5000;
  let delay = 25;
  for (;;) {
    try {
      await sandbox.close();
      return;
    } catch (error) {
      if (!(error instanceof ExtensionSandboxError) || performance.now() >= deadline) throw error;
      console.warn("Awaiting sandbox removal confirmation", id, delay);
      await pace(delay);
      delay = Math.min(500, delay * 2);
    }
  }
}
async function sample(
  isolation: IsolationStack,
  root: string,
  arm: Arm,
  round: number,
  target: number,
) {
  const ids: string[] = [];
  const coldMs: number[] = [];
  const attachedBytes: number[] = [];
  const trial = { arm, round, target, ids, coldMs, attachedBytes };
  const pooled = arm === "pooled";
  const sandboxes: ExtensionSandbox[] = [];
  const invocations = new Map<string, string>();
  const init = {
    entry: "index.mjs",
    nonce: randomUUID(),
    db: {
      login: "fixture",
      url: "postgresql://fixture@localhost/db?host=%2Frun%2Fextension-postgres",
    },
  };
  async function launch() {
    const sandboxId = randomUUID();
    ids.push(sandboxId);
    const sandbox = await startExtensionSandbox({
      engineUrl: isolation.engineUrl,
      image: isolation.image,
      packageRoot: root,
      stagingDir: isolation.socketDir,
      sandboxId,
      laneClass: "standard",
      priority: "demand",
    });
    sandboxes.push(sandbox);
    readSandboxCheck(sandbox.stderr);
    return new IsolatedRpcPeer(sandbox.output, sandbox.input, {
      handle(method, payload) {
        assert.equal(method, "broker.kv.get");
        const { invocation, args } = payload as { invocation: string; args: unknown[] };
        assert.deepEqual(args, ["same-key"]);
        const org = invocations.get(invocation);
        assert.ok(org);
        return org;
      },
    });
  }
  function bind(peer: IsolatedRpcPeer, org: string) {
    const member = { orgId: org, generation: randomUUID() };
    const call = (method: string, payload: unknown) =>
      pooled ? peer.call("pool.call", { ...member, method, payload }) : peer.call(method, payload);
    async function attach() {
      const registration = await (pooled
        ? peer.call("pool.attach", member)
        : peer.call("initialize", { ...init, mode: "org", orgId: org }));
      assert.equal((registration as { nonce: string }).nonce, init.nonce);
      await call("config.prepare", { orgId: org, version: "same", config: { org }, retire: [] });
    }
    async function probe(phase: string) {
      const invocation = randomUUID();
      invocations.set(invocation, org);
      const started = performance.now();
      try {
        const reply = (await call("invoke", {
          callback: "tool:probe",
          invocation,
          configVersion: "same",
          args: [{ sample: phase !== "warm" }, {}],
        })) as Reply;
        const ms = performance.now() - started;
        for (const value of [reply.moduleOrg, reply.setupOrg, reply.dependency, reply.broker])
          assert.equal(value, org);
        const { pid, threadId, tasks, current } = reply;
        if (phase !== "warm") assert.ok(tasks > 0 && current > 0);
        raw.push({ arm, round, target, org, phase, ms, pid, threadId, tasks, current });
        return reply;
      } finally {
        invocations.delete(invocation);
      }
    }
    return { peer, member, attach, probe };
  }
  const bindings: ReturnType<typeof bind>[] = [];
  const threads = new Set<number>();
  let phase = "attach";
  try {
    const start = performance.now();
    const one = await launch();
    if (pooled) await one.call("pool.initialize", { ...init, memberLimit: target });
    for (let n = 1; n <= target; n++) {
      const since = n === 1 ? start : performance.now();
      const org = String(n);
      const binding = bind(pooled || n === 1 ? one : await launch(), org);
      await binding.attach();
      const result = await binding.probe("attached");
      const ms = performance.now() - since;
      coldMs.push(ms);
      raw.push({ arm, round, target, org, phase: "cold", ms });
      bindings.push(binding);
      const previous = attachedBytes.at(-1) ?? 0;
      attachedBytes.push(pooled ? result.current : previous + result.current);
      if (pooled) {
        assert.ok(result.threadId > 0);
        threads.add(result.threadId);
        assert.equal(threads.size, n);
      } else assert.equal(result.threadId, 0);
    }
    phase = "warm";
    const before = raw.length;
    const startWarm = performance.now();
    for (let index = 0; index < batches; index++) {
      const wait = startWarm + index * periodMs - performance.now();
      if (wait > 0) await pace(wait);
      await Promise.all(bindings.map((b) => b.probe("warm")));
    }
    const warm = raw.slice(before).map((row) => row.ms);
    assert.equal(warm.length, batches * target);
    phase = "resident";
    const readings: Reply[] = [];
    for (const b of bindings) readings.push(await b.probe("resident"));
    if (pooled) {
      assert.equal(new Set(readings.map((r) => r.pid)).size, 1);
      assert.deepEqual(new Set(readings.map((r) => r.threadId)), threads);
    }
    const residentBytes = pooled
      ? readings.at(-1)?.current
      : readings.reduce((sum, r) => sum + r.current, 0);
    assert.ok(residentBytes);
    phase = "lifecycle";
    const [a, b] = bindings;
    if (pooled && target === 2 && a && b) {
      await assert.rejects(one.call("pool.attach", { orgId: "3", generation: randomUUID() }), {
        code: "overloaded",
      });
      await one.call("pool.detach", a.member);
      await assert.rejects(a.probe("retired"), { code: "refused" });
      const fresh = bind(one, "1");
      await fresh.attach();
      assert.ok(!threads.has((await fresh.probe("reattached")).threadId));
      assert.equal((await b.probe("survivor")).threadId, readings[1]?.threadId);
      await assert.rejects(one.call("pool.detach", a.member), { code: "refused" });
    }
    measured.push({ ...trial, residentBytes, warmP95: summarize(warm).p95 });
  } catch (error) {
    // A disconnect alone does not establish an OOM. Correlate the ID with the Engine events.
    if (
      !pooled ||
      phase === "lifecycle" ||
      !(error instanceof IsolatedRpcError) ||
      error.code !== "closed"
    )
      throw error;
    measured.push({
      ...trial,
      failure: { phase, attempt: Math.min(target, bindings.length + 1), code: error.code },
    });
  } finally {
    await Promise.all(sandboxes.map((sandbox, index) => confirmRemoval(sandbox, ids[index])));
  }
}
const out = process.argv[2];
assert.ok(out);
await mkdir(out, { recursive: true });
const probe = await probeIsolationProfile();
if (!probe.ok) throw new Error(probe.reason);
const workDir = await mkdtemp(join(tmpdir(), "density-"));
const root = await mkdtemp(join(workDir, "package-"));
await chmod(root, 0o755);
await writeFile(join(root, "index.mjs"), fixture, { mode: 0o644 });
await writeFile(
  join(root, "dependency.mjs"),
  "let first; export const remember=org=>first??=org;",
  { mode: 0o644 },
);
const meta = {
  sha: process.env.GITHUB_SHA,
  image: probe.profile.image,
  cpu: cpus()[0]?.model,
  arch: process.arch,
  node: process.version,
  rounds,
  targets,
  batches,
  periodMs,
};
const infra = await startInfra({ workDir, isolation: probe.profile });
try {
  assert.ok(infra.isolation);
  for (let r = 0; r < rounds; r++) {
    for (const target of targets) {
      for (const arm of (r % 2 === 0
        ? ["dedicated", "pooled"]
        : ["pooled", "dedicated"]) as Arm[]) {
        console.log("Starting", arm, r, target);
        await sample(infra.isolation, root, arm, r, target);
        console.log(measured.at(-1));
      }
    }
  }
  function summary(arm: Arm) {
    let previous = 0;
    let count = 0;
    return targets.map((target) => {
      const rows = measured.filter(
        (x) => x.arm === arm && x.target === target && x.residentBytes !== undefined,
      );
      const resident = summarize(rows.flatMap((x) => x.residentBytes ?? []));
      const marginal =
        resident.mean !== null && rows.length === rounds
          ? (resident.mean - previous) / (target - count)
          : null;
      if (marginal !== null) {
        previous = Number(resident.mean);
        count = target;
      }
      const completed = new Set(rows.map((x) => x.round));
      return {
        target,
        resident,
        marginal,
        first: summarize(rows.flatMap((x) => x.coldMs.slice(0, 1))),
        later: summarize(rows.flatMap((x) => x.coldMs.slice(1))),
        warm: summarize(
          raw
            .filter(
              (x) =>
                x.target === target &&
                x.arm === arm &&
                x.phase === "warm" &&
                completed.has(x.round),
            )
            .map((x) => x.ms),
        ),
      };
    });
  }
  const pooled = summary("pooled"),
    dedicated = summary("dedicated");
  await writeFile(
    join(out, "summary.json"),
    JSON.stringify({ meta, pooled, dedicated, measured }, null, 2),
  );
  console.log({ pooled, dedicated });
} finally {
  await writeFile(join(out, "samples.json"), JSON.stringify({ meta, measured, raw }, null, 2));
  await infra.stop();
  await rm(workDir, { recursive: true, force: true });
}
