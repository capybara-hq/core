// Egress latency comparison (#1519): global fetch (A) against ctx.net through the kernel pool (B)
// on a local synthetic upstream, with no latency (the P4.1 shape) and with provider timing
// (profiles.json). Reports both side by side; it decides nothing. Usage: README.md.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pairBlock, summarize } from "./stats.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const self = fileURLToPath(import.meta.url);
const PROVIDERS = ["ark", "bailian", "deepseek"];

/** The streamed frames of one reply, in the shapes the P4.1 fixtures send. */
function frames(provider) {
  if (provider === "bailian") {
    return Array.from({ length: 5 }, (_, i) => {
      const data = {
        output: {
          choices: [
            {
              message: { role: "assistant", content: `part ${i} ` },
              finish_reason: i === 4 ? "stop" : "null",
            },
          ],
        },
        usage: { input_tokens: 30, output_tokens: 9, total_tokens: 39 },
        request_id: "00000000-0000-0000-0000-000000000000",
      };
      return `event: result\ndata: ${JSON.stringify(data)}\n\n`;
    });
  }
  const chunk = (delta, finish = null, usage) => ({
    id: "chatcmpl-local",
    object: "chat.completion.chunk",
    created: 0,
    model: "local",
    choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }],
    ...(usage && { usage }),
  });
  const items = [
    chunk({ role: "assistant", content: "" }),
    ...Array.from({ length: 4 }, (_, i) => chunk({ content: `part ${i} ` })),
    chunk({}, "stop"),
    chunk(undefined, null, { prompt_tokens: 25, completion_tokens: 8, total_tokens: 33 }),
  ];
  return [...items.map((item) => `data: ${JSON.stringify(item)}\n\n`), "data: [DONE]\n\n"];
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function upstream(provider, ttftMs, intervalMs) {
  const reply = frames(provider);
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (ttftMs === 0 && intervalMs === 0) {
      for (const frame of reply) res.write(frame);
      res.end();
      return;
    }
    await sleep(ttftMs);
    for (const [i, frame] of reply.entries()) {
      if (i > 0) await sleep(intervalMs);
      res.write(frame);
    }
    res.end();
  });
  server.keepAliveTimeout = 120_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.stdout.write(`${server.address().port}\n`);
}

async function client(arm, kernelDist, port, warmPort, provider, concurrency, total, connections) {
  const require = createRequire(join(kernelDist, "..", "package.json"));
  // the hosted client registers a meter provider: the kernel's metric records cost what they cost
  const { metrics } = require("@opentelemetry/api");
  const { MeterProvider, MetricReader } = require("@opentelemetry/sdk-metrics");
  class Local extends MetricReader {
    async onShutdown() {}
    async onForceFlush() {}
  }
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [new Local()] }));
  const scope = await import(join(kernelDist, "infra/database/org-scope.js"));
  let send = (url, init) => fetch(url, init);
  if (arm === "B") {
    const net = await import(join(kernelDist, "ctx/net.js"));
    const { KernelConfigSchema } = await import(join(kernelDist, "config/schema.js"));
    const config = {
      net: KernelConfigSchema.shape.net.parse({
        allowInsecureLoopback: true,
        maxConnectionsPerOrigin: connections,
        privateEndpoints: {},
      }),
    };
    const transport = net.createExtensionNet({
      plugin: provider,
      signal: new AbortController().signal,
      isolated: false,
      reuseConnections: true,
      config: { get: () => config },
      log: { warn() {} },
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      usage() {},
    });
    send = (url, init) => transport.fetch(url, init);
  }
  const bailian = provider === "bailian";
  const path = bailian ? "/api/v1/services/aigc/text-generation/generation" : "/chat/completions";
  let url = `http://127.0.0.1:${warmPort}${path}`;
  const body = JSON.stringify(
    bailian
      ? {
          model: "qwen-flash",
          input: { messages: [{ role: "user", content: "Hello" }] },
          parameters: { max_tokens: 80, enable_thinking: false, incremental_output: true },
        }
      : {
          model: "local",
          messages: [{ role: "user", content: "Hello" }],
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: 80,
        },
  );
  const headers = {
    authorization: "Bearer sk-local",
    "content-type": "application/json",
    ...(bailian && { "x-dashscope-sse": "enable" }),
  };
  const expected = frames(provider).length;
  async function stream() {
    const start = process.hrtime.bigint();
    await scope.withOrgScope("org-local", async () => {
      const res = await send(url, {
        method: "POST",
        headers,
        body,
        signal: new AbortController().signal,
      });
      if (res.status !== 200) throw new Error(`status ${res.status}`);
      const decoder = new TextDecoder();
      let text = "";
      let events = 0;
      for await (const chunk of res.body) {
        text += decoder.decode(chunk, { stream: true });
        for (let i = text.indexOf("\n\n"); i >= 0; i = text.indexOf("\n\n")) {
          const data = text
            .slice(0, i)
            .split("\n")
            .find((line) => line.startsWith("data:"));
          text = text.slice(i + 2);
          if (data === undefined) continue;
          const payload = data.slice(5).trim();
          if (payload !== "[DONE]") JSON.parse(payload);
          events++;
        }
      }
      if (events !== expected) throw new Error(`${events} of ${expected} frames`);
    });
    return Number(process.hrtime.bigint() - start) / 1000;
  }
  async function run(n, latencies) {
    let next = 0;
    const start = process.hrtime.bigint();
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next++ < n) latencies.push(await stream());
      }),
    );
    return n / (Number(process.hrtime.bigint() - start) / 1e9);
  }
  // Warm the JIT on a zero-latency upstream, then the measured origin's connections: the CPU per
  // request is then the steady state, not compilation spread over a few slow streams.
  await run(2000, []);
  url = `http://127.0.0.1:${port}${path}`;
  await run(concurrency * 2, []);
  const latenciesUs = [];
  const cpu = process.cpuUsage();
  const rps = await run(total, latenciesUs);
  const used = process.cpuUsage(cpu);
  process.stdout.write(
    `${JSON.stringify({ rps, cpuUs: (used.user + used.system) / total, latenciesUs })}\n`,
  );
  process.exit(0);
}

function option(args, name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}

function requestsFor(name, c) {
  if (name !== "zero") return Math.max(48, c * 10);
  return c === 1 ? 2000 : 6000;
}

function runClientBlock(arm, kernelDist, port, warmPort, provider, c, total, connections) {
  return JSON.parse(
    String(
      execFileSync(process.execPath, [
        self,
        "client",
        arm,
        kernelDist,
        port,
        warmPort,
        provider,
        String(c),
        String(total),
        connections,
      ]),
    ),
  );
}

async function runProviderProfile({
  name,
  provider,
  ttftMs,
  intervalMs,
  concurrency,
  blocks,
  kernelDist,
  connections,
  rows,
}) {
  const up = spawn(
    process.execPath,
    [self, "upstream", provider, String(ttftMs), String(intervalMs)],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const port = String((await once(up.stdout, "data"))[0]).trim();
  const warm = spawn(process.execPath, [self, "upstream", provider, "0", "0"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const warmPort = String((await once(warm.stdout, "data"))[0]).trim();
  try {
    for (const c of concurrency) {
      const total = requestsFor(name, c);
      const block = (arm) =>
        runClientBlock(arm, kernelDist, port, warmPort, provider, c, total, connections);
      const pairs = [];
      for (let b = 0; b < blocks; b++) {
        // ABBA: alternate which arm runs first
        const first = block(b % 2 ? "B" : "A");
        const second = block(b % 2 ? "A" : "B");
        pairs.push(b % 2 ? pairBlock(second, first) : pairBlock(first, second));
      }
      const s = summarize(pairs);
      rows.push({ profile: name, provider, concurrency: c, ttftMs, intervalMs, ...s });
      const pct = (x) => `${(x * 100).toFixed(2)}%`;
      console.log(
        `${name.padEnd(9)} ${provider.padEnd(8)} c${String(c).padEnd(3)} ` +
          `throughput loss ${pct(s.loss.median)} [${pct(s.loss.min)}, ${pct(s.loss.max)}]  ` +
          `stream p50 +${s.p50AddedUs.median.toFixed(0)}µs (${pct(s.streamShare.median)} of the stream)  ` +
          `p95 +${s.p95AddedUs.median.toFixed(0)}µs  ` +
          `CPU/request A ${s.cpuA.median.toFixed(1)}µs B ${s.cpuB.median.toFixed(1)}µs`,
      );
    }
  } finally {
    up.kill();
    warm.kill();
  }
}

async function coordinate(args) {
  const profiles = JSON.parse(
    (await import("node:fs")).readFileSync(join(here, "profiles.json"), "utf8"),
  );
  const kernelDist = resolve(option(args, "kernel", "packages/kernel/dist"));
  const providers = option(args, "providers", PROVIDERS.join(",")).split(",");
  const names = option(args, "profiles", "zero,realistic").split(",");
  const blocks = Number(option(args, "blocks", "4"));
  // the hosted comparison configures 32 connections per origin
  const connections = option(args, "connections", "32");
  const rows = [];
  for (const name of names) {
    const profile = profiles[name];
    if (!profile) throw new Error(`Unknown profile ${name}`);
    const concurrency = option(args, "concurrency", name === "zero" ? "1,8,32" : "8,32")
      .split(",")
      .map(Number);
    for (const provider of providers) {
      const { ttftMs, intervalMs } = profile[provider];
      await runProviderProfile({
        name,
        provider,
        ttftMs,
        intervalMs,
        concurrency,
        blocks,
        kernelDist,
        connections,
        rows,
      });
    }
  }
  const out = option(args, "out");
  if (out) (await import("node:fs")).writeFileSync(out, `${JSON.stringify(rows, null, 2)}\n`);
}

const [role, ...rest] = process.argv.slice(2);
if (role === "upstream") await upstream(rest[0], Number(rest[1]), Number(rest[2]));
else if (role === "client")
  await client(
    rest[0],
    rest[1],
    rest[2],
    rest[3],
    rest[4],
    Number(rest[5]),
    Number(rest[6]),
    Number(rest[7]),
  );
else await coordinate(process.argv.slice(2));
