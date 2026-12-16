import assert from "node:assert/strict";
import { rowFields, schedule, validateBlock } from "./results.mjs";

export const key = (p) => (p === "deepseek" ? "fixture-only" : `${p}-fixture`);
export function paths(p) {
  const page = (n) => `/api/v1/models?page_no=${n}&page_size=200&supports=inference&language=zh-CN`;
  const one = {
    ark: "/api/v3/chat/completions",
    bailian: "/api/v1/services/aigc/text-generation/generation",
    deepseek: "/chat/completions",
  }[p];
  const list = { ark: "/api/v3/models", bailian: page(1), deepseek: "/models" }[p];
  return {
    one,
    two: one,
    1: list,
    2: page(2),
    lookup: `${page(1)}&model=qwen-flash`,
    helper: p === "bailian" ? "/api/v1/models?page_size=1&page_no=1" : list,
  };
}
export function payload(p, org) {
  if (p === "ark")
    return org === "one"
      ? "df5d66221737c4b2541a98e50a7aced82ca3c98a28b221c14e6dec06a0833809"
      : "8a269c17834678f7c7b5ba33aec1ec4311172d86445d5c7b426aba5d5f9420ad";
  return p === "deepseek"
    ? "08b5e88157cd089b267892d6bb39c0a8518762ce9f506d8b4313724d8506738c"
    : "d2f4928a18bbda0756bfb759d1fdf6500c9b136e492b373bca7fc8c9bd1dec3c";
}

export function checkQueue(before, after, released) {
  assert.equal(after.fast, before.fast);
  assert.equal(after.queued, before.queued + Number(released));
  if (released) assert(after.sum > before.sum);
  else assert.equal(after.sum, before.sum);
}
export function checkDrain(data, received, premature) {
  assert.equal(data.received, received);
  assert.equal(data.premature, premature);
  assert.equal(data.finished, received - premature);
  assert.equal(data.connections, data.closed);
  assert.equal(data.active, 0);
}
export function checkSockets(platform, a, b) {
  assert(a.length === 4 && b.length === 4);
  assert(new Set(a).size < 4 && new Set(b).size < 4);
  assert(platform.every((x) => !a.includes(x) && !b.includes(x)));
  assert(a.every((x) => !b.includes(x)));
}

const phases =
  "discovery prime routing mismatch deny establish pressure waiter headers partial early warmup measured drain".split(
    " ",
  );
const fields =
  "block concurrency checkpointUs checkpoints retained elapsedUs discoveryUs calls attempts sent poolSize explicit policy reads writes hits in out fast queued sum starts peak connected running received finished premature connections closed active consumerUs socketUs p50 p95 repetition".split(
    " ",
  );
const nested = "ids hashes traces stats before atAbort after queue drain consumer socket".split(
  " ",
);
export function validateEvidence(obj) {
  assert(["ark", "bailian", "deepseek"].includes(obj.provider));
  assert(["A", "B", "C"].includes(obj.arm));
  assert(phases.includes(obj.phase));
  assert(JSON.stringify(obj).length < 100000);
  function visit(value, key) {
    if (key === "catalog" || (key === "hashes" && !Array.isArray(value))) {
      assert(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
    } else if (key === "org") assert(["one", "two", "platform"].includes(value));
    else if (key === "interruption")
      assert(["no-checkpoint", "checkpoint", "result"].includes(value));
    else if (key === "terminal") assert(["returned", "aborted"].includes(value));
    else if ((key === "ids" && !Array.isArray(value)) || fields.includes(key))
      assert(Number.isFinite(value) && value >= 0);
    else {
      assert(nested.includes(key));
      assert(value && typeof value === "object");
      if (Array.isArray(value)) for (const v of value) visit(v, key);
      else for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  }
  for (const [k, v] of Object.entries(obj))
    if (!["provider", "arm", "phase"].includes(k)) visit(v, k);
  return obj;
}

// One outstanding command per worker. A failure terminates that worker and the
// coordinator's phase deadline bounds both sides of a stalled barrier.
export function serve(start) {
  let worker,
    busy = false,
    expected = 0;
  process.on("message", async ({ id, action, args }) => {
    try {
      assert(!busy && id === expected++);
      busy = true;
      let result;
      if (action === "init") {
        assert(!worker);
        worker = await start(args);
        result = worker.origin ?? true;
      } else
        result = await worker.rpc(action, args, (progress) => {
          assert(action === "warmup" || action === "measured");
          process.send({ id, progress }, (error) => {
            if (error) process.exit(2);
          });
        });
      busy = false;
      process.send({ id, result }, (error) => {
        if (error) process.exit(2);
        if (action === "stop") process.disconnect();
      });
    } catch {
      process.exit(2);
    }
  });
}

export function endpoint({ child, done }) {
  let pending,
    next = 0;
  let invalid = false;
  child.on("message", (message) => {
    const { id, result } = message ?? {};
    const p = pending;
    if (p && p.id === id && p.progress && message.progress && result === undefined) {
      try {
        p.progress(message.progress);
        return;
      } catch {
        invalid = true;
      }
    }
    pending = undefined;
    if (!p || p.id !== id || result === undefined) {
      ended = true;
      invalid = true;
      p?.reject(Error("transport"));
      return;
    }
    p.resolve(result);
  });
  let ended = false;
  function finish() {
    ended = true;
    pending?.reject(Error("transport"));
  }
  done.then(finish, finish);
  function rpc(action, args, progress) {
    assert(!pending && !ended);
    pending = { ...Promise.withResolvers(), id: next++, progress };
    const p = pending;
    child.send({ id: p.id, action, args }, (error) => {
      if (error) p.reject(Error("transport"));
    });
    return p.promise;
  }
  return Object.assign(rpc, {
    async stop() {
      const result = await rpc("stop");
      await done;
      assert(!invalid);
      return result;
    },
  });
}

const now = () => Number(process.hrtime.bigint() / 1000n);
function percentiles(values) {
  values.sort((x, y) => x - y);
  assert.equal(values.length, 30);
  return { p50: values[14], p95: values[28] };
}

// Even if a phase deadline wins before worker exit, persist the received
// prefix synchronously before the caller can seal the recorder. The outstanding
// RPC may still settle during cleanup, so it must never append on its own.
export async function collectWindow({ item, mode, phase, plan, client, take, recorder, emit }) {
  const count = mode === "warmup" ? 64 : 192;
  let retained = [];
  let checkpointUs = 0,
    checkpoints = 0,
    delivered = false,
    closed = false,
    ended = false;
  function receive(updates, cost) {
    if (ended) return;
    assert(Number.isSafeInteger(cost) && cost >= checkpointUs);
    assert(Array.isArray(updates) && updates.length <= count);
    const next = retained.slice();
    for (const row of updates) {
      assert(
        Number.isInteger(row.request) &&
          row.request >= 0 &&
          row.request < count &&
          row.request <= next.length,
      );
      assert(row.phase === mode);
      for (const key of Object.keys(item)) assert.equal(row[key], item[key]);
      for (const [key, value] of Object.entries(row)) {
        assert(rowFields.includes(key));
        if (Object.hasOwn(item, key)) assert.equal(value, item[key]);
        else if (key === "phase") continue;
        else if (key === "role") assert.equal(value, "assistant");
        else if (key === "outcome") assert(["ok", "failed"].includes(value));
        else if (key.endsWith("Hash"))
          assert(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
        else if (key === "terminal") assert.equal(value, true);
        else if (key === "previous" && value === null) continue;
        else assert(Number.isSafeInteger(value) && value >= 0);
      }
      next[row.request] = row;
    }
    retained = next;
    checkpointUs = cost;
  }
  try {
    await phase(mode, async () => {
      await plan(mode, Array(count).fill("one"));
      if (ended) return;
      const result = await client(mode, undefined, ({ updates, checkpointUs }) => {
        if (ended) return;
        assert(checkpoints < 2 + count / 16);
        receive(updates, checkpointUs);
        checkpoints++;
      });
      if (ended) return;
      assert(result.rows.every((row, i) => row.request === i));
      receive(result.rows, result.checkpointUs);
      delivered = true;
      assert(result.ok);
      assert.equal(result.rows.length, count);
      await take(mode, { checkpoints, checkpointUs });
    });
    closed = true;
  } finally {
    ended = true;
    for (const row of retained) {
      row.closed = closed;
      recorder.append(row);
    }
    if (!closed)
      emit(mode, {
        checkpoints,
        checkpointUs,
        retained: retained.length,
        interruption: delivered ? "result" : checkpoints ? "checkpoint" : "no-checkpoint",
      });
  }
  return retained;
}

export async function runExperiment({ build, spawn, phase, record, recorder }) {
  const servers = new Map(),
    catalogs = new Map();
  const providers = [...new Set(schedule.map((x) => x.provider))];
  for (const provider of providers)
    await phase("ready", async () => {
      const item = schedule.find((x) => x.provider === provider);
      const server = endpoint(spawn("upstream"));
      const origin = await server("init", { build, provider, model: item.model });
      assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
      servers.set(provider, { server, origin });
    });

  async function block(item, kind) {
    const { provider, arm } = item;
    const { server, origin } = servers.get(provider);
    const measured = kind === "measure";
    const label = measured
      ? { provider, arm, block: item.block, concurrency: item.concurrency }
      : { provider, arm };
    const emit = (name, data) => record(validateEvidence({ ...label, phase: name, ...data }));
    const lookup = provider === "bailian" ? ["lookup"] : [];
    const rows = [];
    let client,
      received = 0,
      premature = 0,
      starts = 0,
      baseline,
      last;
    await phase("reset", async () => {
      assert(await server("reset"));
      client = endpoint(spawn("client"));
      assert(await client("init", { build, item, origin, deny: kind === "deny" }));
    });
    async function plan(mode, order) {
      received += order.length;
      assert(await server("plan", { mode, order }));
    }
    async function take(mode, extra = {}) {
      const wire = await server("take");
      const checked = await client("check");
      starts = checked.starts;
      last = checked.stats;
      emit(mode, { ...wire, ...checked, ...extra });
      assert.equal(
        checked.traces.reduce((n, t) => n + t.sent, 0),
        wire.ids.length,
      );
      if (mode !== "waiter") assert.equal(last.fast + last.queued, starts);
      else assert.equal(checked.traces.at(-1).sent, 0);
      return wire;
    }
    function simple(mode, order, org) {
      return phase(mode === "mismatch" ? "routing" : mode, async () => {
        await plan(mode, order);
        const result = await client(mode, { org });
        const wire = await take(mode, result);
        if (mode === "discovery") {
          const identity = [result.catalog, ...wire.hashes];
          if (catalogs.has(provider)) assert.deepEqual(identity, catalogs.get(provider));
          else catalogs.set(provider, identity);
        }
        return wire.ids;
      });
    }

    if (kind === "deny") await simple("deny", []);
    else if (kind === "routing" || measured) {
      const platform = await simple("discovery", provider === "bailian" ? [1, 2] : [1]);
      if (!measured) {
        const groups = [];
        for (const org of ["one", "two"]) {
          groups.push(await simple("routing", [...lookup, ...Array(4).fill(org)], org));
        }
        if (arm !== "A") {
          checkSockets(platform, ...groups.map((g) => g.slice(-4)));
          assert(groups[0].every((id) => !groups[1].includes(id)));
          assert(platform.every((id) => !groups.flat().includes(id)));
        }
        await simple("mismatch", [provider === "deepseek" ? "one" : "helper"]);
      }
    }
    if (kind !== "deny" && kind !== "routing") await simple("prime", [...lookup, "one"], "one");
    if (measured) {
      for (const mode of ["warmup", "measured"]) {
        rows.push(
          ...(await collectWindow({ item, mode, phase, plan, client, take, recorder, emit })),
        );
      }
    } else if (kind === "pressure" || kind === "waiter") {
      let population;
      for (const mode of ["establish", kind])
        await phase(kind, async () => {
          await plan(mode, Array(mode === "pressure" ? 33 : 32).fill("one"));
          const [before, ids] = await Promise.all([client("hold"), server("ready")]);
          assert.equal(before.fast + before.queued, starts + 32);
          if (mode === "establish") population = new Set(ids);
          else assert.deepEqual(new Set(ids), population);
          const evidence = { before };
          if (mode !== "establish") {
            baseline = before;
            const offered = await client("offer", { mode });
            assert.deepEqual(offered.stats, before);
            evidence.queue = offered.queue;
            if (mode === "waiter") {
              Object.assign(evidence, await client("abort"));
              assert.deepEqual(evidence.atAbort, before);
            }
          }
          await server("release");
          Object.assign(evidence, await client("finish"));
          const wire = await take(mode, evidence);
          assert.equal(wire.peak, 32);
          assert.deepEqual(new Set(wire.ids), population);
          if (mode === "pressure") checkQueue(before, last, true);
        });
    } else if (["headers", "partial", "early"].includes(kind)) {
      const consumers = [],
        sockets = [];
      for (let i = 0; i < 30; i++)
        await phase(kind, async () => {
          await plan(kind, ["one"]);
          await Promise.all([client("begin", { mode: kind }), server("ready")]);
          const start = now();
          const [[terminal, consumerUs], socketUs] = await Promise.all([
            client("trigger").then((result) => [result, now() - start]),
            server("closed").then(() => now() - start),
          ]);
          consumers.push(consumerUs);
          sockets.push(socketUs);
          premature++;
          await take(kind, { terminal, consumerUs, socketUs, repetition: i });
        });
      emit(kind, { consumer: percentiles(consumers), socket: percentiles(sockets) });
    }
    await phase("drain", async () => {
      const stats = await client.stop();
      const drain = await server("drain");
      emit("drain", { stats, drain, starts });
      checkDrain(drain, received, premature);
      assert.deepEqual(stats, last);
      if (kind === "waiter") checkQueue(baseline, stats, false);
      assert.equal(stats.fast + stats.queued, starts);
      if (measured) {
        const close = {
          ...item,
          attempted: rows.length,
          completed: rows.length,
          closed: true,
          stopReason: null,
        };
        validateBlock(item, rows, close);
        recorder.close(close);
      }
    });
  }
  for (const kind of ["routing", "deny", "pressure", "headers", "partial", "early", "waiter"]) {
    for (const provider of providers)
      for (const arm of "ABC") {
        if (arm === "A" && ["deny", "pressure", "waiter"].includes(kind)) continue;
        await block(
          schedule.find((x) => x.provider === provider && x.arm === arm),
          kind,
        );
      }
  }
  for (const item of schedule) await block(item, "measure");
  for (const { server } of servers.values()) await phase("stop", () => server.stop());
}
