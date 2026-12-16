import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { checkEvents, checkTrace, measure, witness } from "./client.mjs";
import {
  checkDrain,
  checkQueue,
  checkSockets,
  runExperiment,
  validateEvidence,
} from "./controls.mjs";
import { schedule, validateBlock } from "./results.mjs";
import { checkListing } from "./upstream.mjs";

test("queued start needs its own count and positive incremental wait", () => {
  const before = { fast: 30, queued: 2, sum: 0.4 };
  checkQueue(before, { fast: 30, queued: 3, sum: 0.5 }, true);
  checkQueue(before, before, false);
  for (const changed of [{ fast: 31 }, { sum: 0.4 }, { queued: 4 }])
    assert.throws(() => checkQueue(before, { fast: 30, queued: 3, sum: 0.5, ...changed }, true));
  assert.throws(() => checkQueue(before, { fast: 30, queued: 3, sum: 0.5 }, false));
});
test("late receipt and missing close invalidate drain", () => {
  const valid = {
    received: 33,
    finished: 32,
    premature: 1,
    connections: 32,
    closed: 32,
    active: 0,
  };
  checkDrain(valid, 33, 1);
  for (const changed of [
    { received: 34, finished: 33 },
    { active: 1 },
    { closed: 31 },
    { premature: 0 },
  ])
    assert.throws(() => checkDrain({ ...valid, ...changed }, 33, 1));
});
test("platform and both orgs are disjoint and reuse within each org", () => {
  const a = [1, 2, 1, 2],
    b = [3, 4, 3, 4];
  checkSockets([5, 6], a, b);
  assert.throws(() => checkSockets([5, 4], a, b));
  assert.throws(() => checkSockets([5], a, [3, 4, 3, 1]));
  assert.throws(() => checkSockets([5], a, [3, 4, 6, 7]));
});
test("reject a wrong owner even if the last callback is correct", () => {
  const trace = {
    org: "one",
    calls: 1,
    explicit: 0,
    policy: 0,
    in: 12,
    out: 12,
    owners: ["two", "one"],
    reads: 0,
    writes: 0,
    hits: 0,
  };
  assert.throws(() => checkTrace(trace, "B", "ark", "chat"));
  checkTrace({ ...trace, owners: ["one", "one"] }, "B", "ark", "chat");
});
test("reject duplicate terminal and incomplete page", () => {
  const end = {
    type: "message_complete",
    stopReason: "end_turn",
    content: [{ type: "text", text: "Hello there, friend!" }],
    usage: { inputTokens: 25, outputTokens: 8 },
  };
  assert.throws(() =>
    checkEvents("ark", [{ type: "text_delta", text: "Hello there, friend!" }, end, end]),
  );
  assert.throws(() =>
    checkListing("bailian", 1, { output: { models: [] } }, Array(201).fill({ model: "example" })),
  );
});
test("deadline wraps a blocked startup", async () => {
  let called = false;
  await assert.rejects(
    runExperiment({
      build: "/inputs/build",
      spawn: () => ({
        child: {
          send() {
            called = true;
          },
          on() {},
        },
        done: new Promise(() => {}),
      }),
      phase: async (name, fn) => {
        assert.equal(name, "ready");
        void fn();
        throw Error("deadline");
      },
    }),
    /deadline/,
  );
  assert(called);
});
test("evidence disallows arbitrary strings and keys", () => {
  const valid = {
    provider: "ark",
    arm: "B",
    phase: "waiter",
    queue: { queued: 1, running: 32, connected: 32 },
    stats: { fast: 32, queued: 1, sum: 0.1 },
    terminal: "aborted",
    ids: [1, 2],
    hashes: [],
    traces: [{ org: "one", calls: 1, sent: 0 }],
  };
  validateEvidence(valid);
  assert.throws(() => validateEvidence({ ...valid, raw: "secret" }));
  assert.throws(() => validateEvidence({ ...valid, traces: [{ org: "secret" }] }));
  assert.throws(() => validateEvidence({ provider: "secret" }));
});

test("only the specifically tagged request witnesses the queue and samples through drain", async () => {
  const tag = new AsyncLocalStorage();
  const extra = {};
  const pool = { queued: 1, running: 32, connected: 32, size: 33 };
  class Agent {
    get stats() {
      return { loopback: pool };
    }
  }
  const getter = Object.getOwnPropertyDescriptor(Agent.prototype, "stats").get;
  const agent = new Agent();
  const seen = witness(Agent, tag, "loopback", extra);
  assert.equal(agent.stats.loopback, pool);
  assert.notEqual(Object.getOwnPropertyDescriptor(Agent.prototype, "stats").get, getter);
  tag.run(extra, () => agent.stats);
  const { queue, sample } = await seen;
  assert.deepEqual(queue, { queued: 1, running: 32, connected: 32 });
  assert.equal(Object.getOwnPropertyDescriptor(Agent.prototype, "stats").get, getter);
  pool.queued = 0;
  assert.equal(sample().size, 33);
  pool.size = 0;
  assert.equal(sample().size, 0);
});

const nativeEvents = (inputTokens = 25, outputTokens = 8) => [
  ...["Hello ", "there,", " frien", "d!"].map((text) => ({ type: "text_delta", text })),
  {
    type: "message_complete",
    content: [{ type: "text", text: "Hello there, friend!" }],
    stopReason: "end_turn",
    usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
  },
];
test("native event identity and token accounting are frozen", () => {
  checkEvents("ark", nativeEvents());
  checkEvents("deepseek", nativeEvents());
  checkEvents("bailian", nativeEvents(30, 9));
  assert.throws(() => checkEvents("bailian", nativeEvents()));
});

test("the timed client feeds replay and preserves failed admissions", async () => {
  const item = schedule.find((x) => x.provider === "ark" && x.concurrency === 32);
  let time = 0;
  const rows = [];
  async function chat(t, first, finish) {
    await Promise.resolve();
    first(t.events[0]);
    await Promise.resolve();
    return finish();
  }
  for (const phase of ["warmup", "measured"]) {
    const result = await measure(
      phase,
      item,
      () => ++time,
      () => ({ events: nativeEvents(), attempts: 1 }),
      chat,
    );
    assert(result.ok);
    for (const row of result.rows) rows.push({ ...row, closed: true });
  }
  validateBlock(item, rows, {
    ...item,
    closed: true,
    attempted: 256,
    completed: 256,
    stopReason: null,
  });
  const failed = await measure(
    "warmup",
    item,
    () => ++time,
    () => ({ events: [], attempts: 1 }),
    async () => {
      throw Error("synthetic");
    },
  );
  assert(!failed.ok);
  assert.equal(failed.rows.length, 32);
  assert(failed.rows.every((row) => row.outcome === "failed"));
});

// Synthetic IPC only. Reproduce the pinned transport's late metric without
// network traffic. Successful cancellation must still fail the gate.
test("a late start survives collection through drain and prevents measurement", async () => {
  let batch,
    starts,
    totals,
    late = 0;
  const evidence = [];
  const metric = () => ({ fast: starts, queued: late, sum: late / 100 });
  function reply(action, args) {
    switch (action) {
      case "reset":
        starts = 0;
        late = 0;
        totals = { received: 0, finished: 0, premature: 0, active: 0, connections: 32, closed: 32 };
        return true;
      case "plan": {
        const { mode, order } = args;
        const ids = order.map((_target, i) => {
          if (["establish", "pressure", "waiter"].includes(mode)) return (i % 32) + 1;
          if (mode === "discovery") return 99;
          return order.at(-1) === "two" ? 2 : 1;
        });
        batch = { ids, hashes: [], peak: Math.min(ids.length, 32) };
        totals.received += ids.length;
        if (["headers", "partial", "early"].includes(mode)) totals.premature++;
        else totals.finished += ids.length;
        if (mode === "measured" || mode === "warmup") throw Error("unexpected measurement");
        return true;
      }
      case "discovery":
        return { catalog: "a".repeat(64) };
      case "drain":
        return totals;
      case "take":
        return batch;
      case "trigger":
        return "aborted";
      case "ready":
        return batch.ids.slice(0, 32);
      case "hold":
        starts += 32;
        return metric();
      case "offer":
        return { queue: { queued: 1, connected: 32, running: 32 }, stats: metric() };
      case "abort":
        return { terminal: "aborted", atAbort: metric() };
      case "finish":
        if (starts === 64) late++;
        return { after: metric(), poolSize: 0 };
      case "check":
        return {
          stats: metric(),
          starts: starts + Number(batch.ids.length === 33),
          traces: [{ sent: batch.ids.length }, { sent: 0 }],
        };
      case "stop":
        return metric();
      default:
        return {};
    }
  }
  function spawn(role) {
    let receive;
    const done = Promise.withResolvers();
    return {
      done: done.promise,
      child: {
        on(_, fn) {
          receive = fn;
        },
        send({ action, id, args }) {
          const result =
            action === "init"
              ? role === "upstream"
                ? "http://127.0.0.1:1"
                : true
              : reply(action, args);
          receive({ id, result });
          if (action === "stop") done.resolve();
        },
      },
    };
  }
  await assert.rejects(
    runExperiment({ spawn, phase: (_, fn) => fn(), record: (x) => evidence.push(x) }),
    { code: "ERR_ASSERTION" },
  );
  assert.equal(evidence.at(-2).phase, "waiter");
  assert.equal(evidence.at(-2).terminal, "aborted");
  assert.equal(evidence.at(-2).atAbort.queued, 0);
  assert.equal(evidence.at(-2).after.queued, 1);
  assert.equal(evidence.at(-1).drain.received, 65);
});
