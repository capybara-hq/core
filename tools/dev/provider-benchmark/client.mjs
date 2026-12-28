import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import { setImmediate as tick } from "node:timers/promises";
import { key, paths, payload, serve } from "./controls.mjs";
import { loadClient, sha } from "./identity.mjs";
import { createPhaseClock } from "./results.mjs";

const digest = (x) => sha(JSON.stringify(x));
export function checkEvents(provider, events) {
  const bailian = provider === "bailian";
  const last = events.at(-1);
  assert.equal(events.length, 5);
  assert(events.slice(0, -1).every((e) => e.type === "text_delta" && e.text.length));
  assert.equal(last.type, "message_complete");
  assert.equal(last.stopReason, "end_turn");
  assert.equal(last.usage.inputTokens, bailian ? 30 : 25);
  assert.equal(last.usage.outputTokens, bailian ? 9 : 8);
  const eventHash = digest(events);
  assert.equal(
    eventHash,
    bailian
      ? "8f4bbc363fa4c3d141fb7ecffe9b71de056aac6819cc32183406994aa4f237ea"
      : "44a10402fdead8c08e29d8a22d373ca010989e16957ac014844bb738902f837c",
  );
  return {
    eventHash,
    usageHash: digest(last.usage),
    deltas: events.length - 1,
    terminal: true,
    role: "assistant",
  };
}

export function checkTrace(t, arm, provider, mode) {
  const matched = arm !== "A";
  const mismatch = mode === "mismatch";
  const discovery = mode === "discovery";
  const deny = mode === "deny";
  const chat = !discovery && !deny && (!mismatch || provider === "deepseek");
  const kv = provider === "bailian" && chat;
  const cold = kv && mode === "cold";
  const n = (discovery && provider === "bailian") || cold ? 2 : 1;
  assert.equal(t.calls, mismatch || matched ? n : 0);
  assert.equal(t.explicit, Number(mismatch));
  assert.equal(t.policy, Number(mismatch));
  assert.equal(t.reads, Number(kv));
  assert.equal(t.hits, Number(kv && !cold));
  assert.equal(t.writes, Number(cold));
  assert(t.owners.every((id) => id === t.org));
  const billed = t.calls > 0 && !!t.org && mode !== "waiter";
  assert.equal(t.in > 0, billed && mode !== "headers");
  assert.equal(t.out > 0, billed && chat);
  return deny ? 0 : n;
}

export function sealTrace(t, arm, provider) {
  t.sealed = true;
  const expected = checkTrace(t, arm, provider, t.mode);
  const { mode, calls, explicit, policy, attempts, reads, writes, hits } = t;
  const sent = mode === "deny" || mode === "waiter" ? 0 : calls;
  if (mode === "waiter") assert(attempts <= 1);
  else {
    assert.equal(attempts, expected);
    assert.equal(t.sent, attempts);
  }
  return {
    starts: sent,
    trace: {
      calls,
      sent: t.sent,
      explicit,
      policy,
      attempts,
      reads,
      writes,
      hits,
      in: t.in,
      out: t.out,
      org: t.org ?? "platform",
    },
  };
}

// Undici 8.12.3 emits bodyChunkReceived synchronously immediately before
// safe-fetch's onResponseData. Associate that one callback with its Request.
// Socket async context alone can still belong to an earlier request.
function accounting(context, provider, origin, scope) {
  const requests = new WeakMap();
  let chunk;
  subscribe("undici:request:create", ({ request }) => {
    const t = context.getStore();
    assert(t && !t.sealed);
    assert.equal(String(request.origin), origin);
    assert(Object.values(paths(provider)).includes(request.path));
    t.attempts++;
    requests.set(request, t);
  });
  subscribe("undici:client:sendHeaders", ({ request }) => {
    const t = requests.get(request);
    assert(!t.sealed);
    t.sent++;
  });
  subscribe("undici:request:bodyChunkReceived", ({ request, chunk: data }) => {
    const t = requests.get(request);
    if (t?.calls && t.org) {
      assert(!chunk);
      chunk = { t, size: data.byteLength };
    }
  });
  return {
    usage(id, plugin, direction, bytes) {
      assert.equal(plugin, provider);
      assert(bytes > 0);
      const t = direction === "in" ? chunk.t : context.getStore();
      if (direction === "in") {
        assert.equal(bytes, chunk.size);
        chunk = undefined;
      }
      assert(!t.sealed);
      assert.equal(t.org, id);
      t.owners.push(id);
      t[direction] += bytes;
    },
    async policyFor(id) {
      const t = context.getStore();
      assert.equal(id, t.org);
      assert.equal(scope.currentScope()?.orgId, id);
      t.policy++;
      return { allowPrivateHosts: [], trustedOrigins: [] };
    },
    complete() {
      assert(!chunk);
    },
  };
}

// Control only. Observe the existing synchronous post-dispatch stats read.
// No replacement of fetch, dispatcher, agent or returned stats.
export function witness(Agent, context, origin, extra) {
  const proto = Agent.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "stats");
  const seen = Promise.withResolvers();
  Object.defineProperty(proto, "stats", {
    ...descriptor,
    get() {
      const stats = descriptor.get.call(this);
      if (context.getStore() === extra) {
        Object.defineProperty(proto, "stats", descriptor);
        const { connected, running, queued } = stats[origin];
        seen.resolve({
          queue: { connected, running, queued },
          sample: () => descriptor.get.call(this)[origin],
        });
      }
      return stats;
    },
  });
  return seen.promise;
}

export async function measure(action, item, now, trace, chat, progress) {
  const { provider } = item;
  const rows = [],
    traces = [];
  function summarize(row, i) {
    if (row.outcome === "ok") return;
    row.attempts = traces[i].attempts;
    if (row.endUs === undefined) return;
    try {
      const evidence = checkEvents(provider, traces[i].events);
      Object.assign(row, evidence, {
        payloadHash: payload(provider, "one"),
        outcome: "ok",
      });
    } catch {
      row.outcome = "failed";
    }
  }

  // Mark completed records once and resend only pending slots. The callback
  // runs after synchronous replenishment. Include both the first admissions
  // and the penultimate EOF even when the last request never settles.
  let completed = 0,
    scheduled,
    checkpointUs = 0;
  const sent = new Set();
  const count = action === "warmup" ? 64 : 192;
  function scheduleCheckpoint() {
    if (!progress || scheduled) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      const start = now();
      const updates = [];
      for (const [i, row] of rows.entries()) {
        if (sent.has(i)) continue;
        summarize(row, i);
        if (row.endUs !== undefined) sent.add(i);
        updates.push(row);
      }
      progress({ updates, checkpointUs: checkpointUs + now() - start });
      checkpointUs += now() - start;
    });
  }
  const clock = createPhaseClock(action, now, (stamp) => {
    const row = { ...item, ...stamp, outcome: "failed" };
    rows.push(row);
    const t = trace("chat", "one");
    traces.push(t);
    return chat(
      t,
      (event) => {
        if (event.type === "text_delta" && event.text) row.firstUs = now();
      },
      () => {
        const replacement = clock.finish(row);
        completed++;
        if (completed % 16 === 0 || completed === count - 1) scheduleCheckpoint();
        return replacement;
      },
    );
  });
  scheduleCheckpoint();
  const results = await Promise.allSettled(
    Array.from({ length: item.concurrency }, (_, i) => clock.begin(i)),
  );
  clearImmediate(scheduled);
  rows.forEach(summarize);
  return {
    rows,
    checkpointUs,
    ok: results.every((r) => r.status === "fulfilled") && rows.every((row) => row.outcome === "ok"),
  };
}

function createMetricsCollector(require, provider) {
  const { metrics } = require("@opentelemetry/api");
  const { MeterProvider, MetricReader } = require("@opentelemetry/sdk-metrics");
  class Local extends MetricReader {
    async onShutdown() {}
    async onForceFlush() {}
  }
  const reader = new Local();
  const meters = new MeterProvider({ readers: [reader] });
  assert(metrics.setGlobalMeterProvider(meters));
  async function stats() {
    const { resourceMetrics, errors } = await reader.collect();
    assert.equal(errors.length, 0);
    const result = { fast: 0, queued: 0, sum: 0 };
    for (const m of resourceMetrics.scopeMetrics.flatMap((x) => x.metrics)) {
      if (m.descriptor.name !== "capybara.extension.net.pool_wait_seconds") continue;
      for (const p of m.dataPoints) {
        const { queued } = p.attributes;
        assert.deepEqual(p.attributes, { plugin: provider, queued });
        assert(queued === true ? p.value.sum > 0 : queued === false && p.value.sum === 0);
        result[queued ? "queued" : "fast"] += p.value.count;
        result.sum += p.value.sum;
      }
    }
    return result;
  }
  return { meters, stats };
}

function createRpcHandlers(ctx) {
  let held, extra, cancel, settled, sample;
  return {
    async discovery(action) {
      const t = ctx.trace(action);
      const begin = ctx.now();
      const list = ctx.scoped(t, () =>
        ctx.native.listModels({ signal: new AbortController().signal }),
      );
      if (ctx.deny) {
        await assert.rejects(list, (e) =>
          [e, e.cause, e.cause?.cause].some((x) => x?.code === "net.insecure_url"),
        );
        assert.equal(ctx.getWarnings(), 1);
        return {};
      }
      const catalog = await list;
      const discoveryUs = ctx.now() - begin;
      assert.equal(catalog.length, { ark: 12, bailian: 224, deepseek: 3 }[ctx.provider]);
      assert(catalog.some((x) => x.id === ctx.model));
      return { discoveryUs, catalog: digest(catalog) };
    },
    async routing(action, args) {
      ctx.cache.clear();
      const org = args.org;
      const begin = ctx.now();
      for (let i = 0; i < (action === "prime" ? 1 : 4); i++) {
        const t = ctx.trace(i ? "chat" : "cold", org);
        await ctx.chat(t);
        checkEvents(ctx.provider, t.events);
      }
      return { elapsedUs: ctx.now() - begin };
    },
    async mismatch(action) {
      const t = ctx.trace(action, "one");
      if (ctx.provider === "deepseek") {
        await ctx.chat(t);
        checkEvents(ctx.provider, t.events);
      } else {
        await ctx.scoped(t, async () => {
          const fetch = ctx.helper(
            { fetch: ctx.send },
            { url: ctx.baseUrl, platform: `${ctx.origin}/other`, orgId: "one" },
          );
          const response = await fetch(ctx.origin + paths(ctx.provider).helper, {
            headers: { authorization: `Bearer ${ctx.apiKey}` },
            signal: new AbortController().signal,
          });
          assert.equal(response.status, 200);
          await response.json();
        });
      }
      return {};
    },
    async hold() {
      const barrier = Promise.withResolvers();
      let count = 0;
      held = Promise.all(
        Array.from({ length: 32 }, () =>
          ctx.chat(ctx.trace("chat", "one"), (e) => {
            assert.equal(e.type, "text_delta");
            if (++count === 32) barrier.resolve();
          }),
        ),
      );
      await barrier.promise;
      return ctx.stats();
    },
    async offer(args) {
      const t = ctx.trace(args.mode === "waiter" ? "waiter" : "chat", "one");
      const seen = witness(ctx.require("undici").Agent, ctx.context, ctx.origin, t);
      cancel = new AbortController();
      extra =
        args.mode === "waiter"
          ? ctx.scoped(t, async () => {
              const iterator = ctx.native.stream(ctx.req, { orgId: "one", signal: cancel.signal });
              await assert.rejects(iterator.next(), (e) => e.kind === "aborted");
              assert((await iterator.next()).done);
              assert.equal(ctx.scope.currentScope()?.orgId, "one");
              return "aborted";
            })
          : ctx.chat(t);
      const observed = await seen;
      sample = observed.sample;
      const queue = observed.queue;
      assert.deepEqual(queue, { connected: 32, running: 32, queued: 1 });
      return { queue, stats: await ctx.stats() };
    },
    async abort() {
      cancel.abort();
      return { terminal: await extra, atAbort: await ctx.stats() };
    },
    async finish() {
      await held;
      await extra;
      if (sample) {
        while (sample().size !== 0) await tick();
        assert.equal(sample().queued, 0);
      }
      for (const t of ctx.getTraces()) {
        if (t.mode !== "waiter") checkEvents(ctx.provider, t.events);
      }
      return { after: await ctx.stats(), ...(sample ? { poolSize: sample().size } : {}) };
    },
    async begin(args) {
      const { mode } = args;
      const t = ctx.trace(mode, "one");
      const ready = Promise.withResolvers();
      const go = Promise.withResolvers();
      cancel = go;
      settled = ctx.scoped(t, async () => {
        const ctrl = new AbortController();
        const it = ctx.native.stream(ctx.req, { orgId: "one", signal: ctrl.signal });
        let pending = it.next();
        if (mode !== "headers") {
          assert.equal((await pending).value.type, "text_delta");
          if (mode === "partial") pending = it.next();
        }
        ready.resolve();
        await go.promise;
        if (mode === "early") assert((await it.return()).done);
        else {
          ctrl.abort();
          await assert.rejects(pending, (e) => e.kind === "aborted");
        }
        assert((await it.next()).done);
        assert.equal(ctx.scope.currentScope()?.orgId, "one");
        return mode === "early" ? "returned" : "aborted";
      });
      await ready.promise;
      return true;
    },
    trigger() {
      cancel.resolve();
      return settled;
    },
  };
}

async function client({ build, item, origin, deny }) {
  const { arm, provider, model } = item;
  const { factory, scope, net, helper } = await loadClient(build, arm, provider);
  const require = createRequire(`${build}/packages/kernel/package.json`);
  const { meters, stats } = createMetricsCollector(require, provider);
  const { KernelConfigSchema } = await import(`${build}/packages/kernel/dist/config/schema.js`);
  const context = new AsyncLocalStorage();
  const account = accounting(context, provider, origin, scope);
  const lifetime = new AbortController();
  let warnings = 0;
  const config = {
    net: KernelConfigSchema.shape.net.parse({
      allowInsecureLoopback: !deny,
      maxConnectionsPerOrigin: 32,
      privateEndpoints: {},
    }),
  };
  const transport = net.createExtensionNet({
    plugin: provider,
    signal: lifetime.signal,
    isolated: false,
    reuseConnections: true,
    config: { get: () => config },
    log: {
      warn(message) {
        assert.equal(message, "ctx.net.fetch refused a request");
        warnings++;
      },
    },
    privateEndpointDeclared: () => false,
    privateEndpointGranted: () => ({ granted: false, reason: "missing" }),
    allowances: account,
    usage: account.usage,
  });
  const send = (input, init, opts) => {
    const t = context.getStore();
    assert.equal(new URL(input).origin, origin);
    assert.equal(scope.currentScope()?.orgId, t.org);
    t.calls++;
    if (opts?.orgId !== undefined) {
      assert.equal(opts.orgId, t.org);
      t.explicit++;
    }
    return transport.fetch(input, init, opts);
  };
  const cache = new Map();
  const kv = {
    async get(k) {
      const t = context.getStore();
      t.reads++;
      if (cache.has(k)) t.hits++;
      return cache.get(k) ?? null;
    },
    async set(k, v, opts) {
      if (opts.ttlSeconds > 0 && v === "text") context.getStore().writes++;
      cache.set(k, v);
    },
  };
  const baseUrl = origin + (provider === "ark" ? "/api/v3" : "");
  const apiKey = key(provider);
  const make = (changed) =>
    provider === "deepseek"
      ? factory({
          apiKey,
          baseUrl,
          platformBaseUrl: () => (changed ? `${origin}/other` : origin),
          netFetch: send,
        })
      : factory({ apiKey, baseUrl, net: { fetch: send } }, { kv });
  const native = make(false);
  const req = {
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    tools: [],
    model,
    params: { thinking: "off" },
    maxOutputTokens: 80,
  };
  const start = process.hrtime.bigint();
  const now = () => Number((process.hrtime.bigint() - start) / 1000n);
  let traces = [];
  let starts = 0;
  function trace(mode, org) {
    const t = {
      mode,
      org,
      calls: 0,
      attempts: 0,
      sent: 0,
      explicit: 0,
      policy: 0,
      owners: [],
      in: 0,
      out: 0,
      reads: 0,
      writes: 0,
      hits: 0,
      events: [],
    };
    traces.push(t);
    return t;
  }
  function scoped(t, fn) {
    return context.run(t, () => (t.org ? scope.withOrgScope(t.org, fn) : fn()));
  }
  function chat(t, first, finish) {
    return scoped(t, async () => {
      const m = t.mode === "mismatch" ? make(true) : native;
      for await (const event of m.stream(req, {
        orgId: t.org,
        signal: new AbortController().signal,
      })) {
        if (!t.events.length) first?.(event);
        assert.equal(scope.currentScope()?.orgId, t.org);
        t.events.push(event);
      }
      assert.equal(scope.currentScope()?.orgId, t.org);
      return finish?.();
    });
  }
  function check() {
    account.complete();
    const data = traces.map((t) => {
      const sealed = sealTrace(t, arm, provider);
      starts += sealed.starts;
      return sealed.trace;
    });
    traces = [];
    return data;
  }
  const handlers = createRpcHandlers({
    provider,
    model,
    origin,
    deny,
    baseUrl,
    apiKey,
    req,
    native,
    helper,
    send,
    cache,
    context,
    scope,
    require,
    now,
    trace,
    scoped,
    chat,
    stats,
    getWarnings: () => warnings,
    getTraces: () => traces,
  });
  return {
    async rpc(action, args, progress) {
      assert.equal(scope.currentScope(), undefined);
      switch (action) {
        case "discovery":
        case "deny":
          return handlers.discovery(action);
        case "routing":
        case "prime":
          return handlers.routing(action, args);
        case "mismatch":
          return handlers.mismatch(action);
        case "warmup":
        case "measured":
          return measure(action, item, now, trace, chat, progress);
        case "hold":
          return handlers.hold();
        case "offer":
          return handlers.offer(args);
        case "abort":
          return handlers.abort();
        case "finish":
          return handlers.finish();
        case "begin":
          return handlers.begin(args);
        case "trigger":
          return handlers.trigger();
        case "check":
          return { traces: check(), stats: await stats(), starts };
        case "stop": {
          assert.equal(warnings, Number(deny));
          assert.equal(traces.length, 0);
          account.complete();
          const final = await stats();
          lifetime.abort();
          await meters.shutdown();
          return final;
        }
        default:
          assert.fail();
      }
    },
  };
}
if (import.meta.main) serve(client);
