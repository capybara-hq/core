/** Manual same-runner comparison of two resident orgs, through the real guard and runtime. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pace } from "node:timers/promises";
import { IsolatedRpcPeer } from "../../../kernel/src/extensions/isolated/rpc.js";
import {
  type ExtensionSandbox,
  startExtensionSandbox,
} from "../../../kernel/src/extensions/isolated/sandbox.js";
import { readSandboxCheck } from "../../../kernel/src/extensions/isolated/sandbox-diagnostic.js";
import { probeIsolationProfile } from "./environment.js";
import { type IsolationStack, startInfra } from "./infra.js";
import { summarize } from "./stats.js";

// The only data is synthetic. Check module, setup closure and dependency isolation on every call.
const fixture = String.raw`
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
    rss:process.memoryUsage.rss(),
    supervisor:Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync("/proc/1/status","utf8"))[1])*1024,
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
  rss: number;
  supervisor: number;
  current: number;
}
type Arm = "pooled" | "dedicated";
const rounds = 4;
const pairs = 64;
const periodMs = 50;
const raw: {
  arm: Arm;
  round: number;
  org: string;
  phase: string;
  ms: number;
  rss?: number;
  supervisor?: number;
  current?: number;
  threadId?: number;
  pid?: number;
}[] = [];
const measured: {
  arm: Arm;
  round: number;
  workers: number;
  lanes: number;
  perOrgRss: number;
  warmRss: number;
  warmP95: number;
  coldMs: number[];
  incrementBytes: number[];
}[] = [];
async function sample(isolation: IsolationStack, root: string, arm: Arm, round: number) {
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
    const sandbox = await startExtensionSandbox({
      engineUrl: isolation.engineUrl,
      image: isolation.image,
      packageRoot: root,
      stagingDir: isolation.socketDir,
      sandboxId: randomUUID(),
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
        const { pid, threadId, rss, supervisor, current } = reply;
        if (phase !== "warm") assert.ok(rss > 0 && supervisor > 0 && current > 0);
        raw.push({ arm, round, org, phase, ms, pid, threadId, rss, supervisor, current });
        return reply;
      } finally {
        invocations.delete(invocation);
      }
    }
    return { peer, member, attach, probe };
  }
  try {
    const start = performance.now();
    const one = await launch();
    const baseline = pooled
      ? ((await one.call("pool.initialize", init)) as { rss: number }).rss
      : 0;
    const a = bind(one, "A");
    await a.attach();
    const first = await a.probe("first");
    const coldA = performance.now() - start;
    raw.push({ arm, round, org: "A", phase: "cold", ms: coldA, rss: baseline });
    const next = performance.now();
    const b = bind(pooled ? one : await launch(), "B");
    await b.attach();
    const second = await b.probe("second");
    const coldB = performance.now() - next;
    raw.push({ arm, round, org: "B", phase: "cold", ms: coldB });
    if (pooled) {
      assert.equal(first.pid, second.pid);
      assert.ok(first.threadId > 0 && second.threadId > 0 && first.threadId !== second.threadId);
    } else assert.equal(first.threadId + second.threadId, 0);
    const before = raw.length;
    const startWarm = performance.now();
    for (let index = 0; index < pairs; index++) {
      const wait = startWarm + index * periodMs - performance.now();
      if (wait > 0) await pace(wait);
      await Promise.all([a.probe("warm"), b.probe("warm")]);
    }
    const warm = raw.slice(before).map((row) => row.ms);
    assert.equal(warm.length, pairs * 2);
    const left = await a.probe("resident");
    const right = await b.probe("resident");
    const resident = (x: Reply) => x.rss + x.supervisor;
    const warmRss = pooled
      ? Math.max(resident(left), resident(right))
      : resident(left) + resident(right);
    if (pooled) {
      await assert.rejects(one.call("pool.attach", { orgId: "C", generation: randomUUID() }), {
        code: "overloaded",
      });
      await one.call("pool.detach", a.member);
      await assert.rejects(a.probe("retired"), { code: "refused" });
      const fresh = bind(one, "A");
      await fresh.attach();
      const renewed = await fresh.probe("reattached");
      assert.notEqual(renewed.threadId, first.threadId);
      assert.equal((await b.probe("survivor")).threadId, second.threadId);
      await assert.rejects(one.call("pool.detach", a.member), { code: "refused" });
    }
    measured.push({
      arm,
      round,
      workers: pooled ? 2 : 0,
      lanes: sandboxes.length,
      perOrgRss: warmRss / 2,
      warmRss,
      warmP95: summarize(warm).p95 ?? 0,
      coldMs: [coldA, coldB],
      incrementBytes: pooled
        ? [first.rss - baseline, second.rss - first.rss]
        : [resident(first), resident(second)],
    });
  } finally {
    await Promise.all(sandboxes.map((s) => s.close()));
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
  pairs,
  periodMs,
};
const infra = await startInfra({ workDir, isolation: probe.profile });
try {
  assert.ok(infra.isolation);
  for (let r = 0; r < rounds; r++) {
    for (const arm of (r % 2 === 0 ? ["dedicated", "pooled"] : ["pooled", "dedicated"]) as Arm[]) {
      console.log("Starting", arm, r);
      await sample(infra.isolation, root, arm, r);
      console.log(measured.at(-1));
    }
  }
  function summary(arm: Arm) {
    const rows = measured.filter((x) => x.arm === arm);
    assert.equal(rows.length, rounds);
    return {
      rss: summarize(rows.map((x) => x.perOrgRss)),
      increment: summarize(rows.flatMap((x) => x.incrementBytes)),
      cold: summarize(rows.flatMap((x) => x.coldMs)),
      secondCold: summarize(rows.map((x) => x.coldMs[1] as number)),
      warm: summarize(raw.filter((x) => x.arm === arm && x.phase === "warm").map((x) => x.ms)),
    };
  }
  const pooled = summary("pooled"),
    dedicated = summary("dedicated");
  const relative = {
    residentRss: Number(pooled.rss.mean) / Number(dedicated.rss.mean),
    cold: Number(pooled.cold.mean) / Number(dedicated.cold.mean),
    warmP95: Number(pooled.warm.p95) / Number(dedicated.warm.p95),
  };
  await writeFile(
    join(out, "summary.json"),
    JSON.stringify({ meta, pooled, dedicated, relative, measured }, null, 2),
  );
  console.log({ pooled, dedicated, relative });
} finally {
  await writeFile(join(out, "samples.json"), JSON.stringify({ meta, measured, raw }, null, 2));
  await infra.stop();
  await rm(workDir, { recursive: true, force: true });
}
