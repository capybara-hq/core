/** Checkout-only transport comparison. The provider codec is a later milestone. */

import { fork } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { cpus, platform } from "node:os";
import { PassThrough } from "node:stream";
import { setTimeout as pace } from "node:timers/promises";
import {
  createRpcBudget,
  IsolatedRpcPeer,
  recordEncoder,
  resolveCapacity,
  type StreamConsumer,
  type StreamHandler,
  writeModelStream,
} from "@capybara-hq/kernel";
import type { ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { mixLoad } from "./load-model.js";
import { D3_BUDGETS } from "./profile.js";
import { ciProfile } from "./profiles/ci.js";
import { summarize } from "./stats.js";

type Shape = { name: string; streams: number; deltas: number; interval: number };
type Source = Shape & { index: number };
type Arm = "direct" | "isolated" | "unbatched";
const limits = { maxRecordBytes: 16384, maxEvents: 100_001, maxBytes: 16 * 1024 * 1024 };
const STANDARD_CAPACITY = resolveCapacity(undefined);
function budget() {
  return createRpcBudget({
    framesPerSecond: 4 * STANDARD_CAPACITY.ingressFramesPerSecond,
    bytesPerSecond: 4 * STANDARD_CAPACITY.ingressBytesPerSecond,
  });
}
function complete(n: number, index: number): ModelStreamEvent {
  return {
    type: "message_complete",
    content: [],
    stopReason: "end_turn",
    usage: { inputTokens: index + 1, outputTokens: n, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}
async function* produce({ deltas, interval, index }: Source): AsyncGenerator<ModelStreamEvent> {
  const began = performance.now();
  for (let i = 0; i < deltas; i++) {
    if (interval && i) await pace(Math.max(0, began + i * interval - performance.now()));
    yield { type: "text_delta", text: `${index}/${i}` };
  }
  yield complete(deltas, index);
}
const stream: StreamHandler = (shape, signal, writer) =>
  writeModelStream(produce(shape as Source), writer, signal, limits);
const unbatched: StreamHandler = async (shape, signal, writer) => {
  const encode = recordEncoder(limits);
  for await (const event of produce(shape as Source)) {
    signal.throwIfAborted();
    await writer.append(encode(event));
    writer.flush();
  }
};
function child() {
  const peer = new IsolatedRpcPeer(process.stdin, process.stdout, {
    budget: budget(),
    limits: { inFlight: 64 },
    streams: new Map([
      ["isolated", stream],
      ["unbatched", unbatched],
    ]),
    handle: (method) => {
      if (method !== "cpu") throw Error("Unexpected probe");
      return process.cpuUsage();
    },
  });
  process.on("disconnect", () => peer.close());
  process.send?.("ready");
}

async function sample(
  shape: Shape,
  arm: Arm,
  peer: IsolatedRpcPeer,
  counts: { data: number; credit: number },
) {
  const childCpu = async () => (await peer.call("cpu", null)) as NodeJS.CpuUsage;
  const childBefore = arm === "direct" ? undefined : await childCpu();
  const before = { ...counts };
  const kernelBefore = process.cpuUsage();
  const start = performance.now();
  const first = await Promise.all(
    Array.from({ length: shape.streams }, async (_, index) => {
      const source = { ...shape, index };
      let seen = 0;
      let firstMs = -1;
      const began = performance.now();
      const sink: StreamConsumer = {
        ...limits,
        decode(raw) {
          const event = raw as ModelStreamEvent;
          if (event.type !== "text_delta" && event.type !== "message_complete")
            throw Error("Unexpected event");
          return { terminal: event.type === "message_complete", value: event };
        },
        consume(raw) {
          const event = raw as ModelStreamEvent;
          if (event.type !== "text_delta" || event.text !== `${index}/${seen}`)
            throw Error("Out of order");
          if (!seen) firstMs = performance.now() - began;
          seen++;
        },
      };
      let terminal: unknown;
      if (arm === "direct") {
        for await (const event of produce(source)) {
          if (terminal) throw Error("Event after terminal");
          const decoded = sink.decode(event);
          if (decoded.terminal) terminal = decoded.value;
          else sink.consume(decoded.value);
        }
      } else terminal = await peer.call(arm, source, { stream: sink });
      if (
        seen !== shape.deltas ||
        JSON.stringify(terminal) !== JSON.stringify(complete(seen, index))
      )
        throw Error("Incomplete stream or incorrect usage");
      return firstMs;
    }),
  );
  const ms = performance.now() - start;
  const kernel = process.cpuUsage(kernelBefore);
  const after = { ...counts };
  const verified = shape.streams * shape.deltas;
  const childAfter = childBefore ? await childCpu() : undefined;
  const childUs =
    childAfter && childBefore
      ? childAfter.user - childBefore.user + (childAfter.system - childBefore.system)
      : 0;
  return {
    arm,
    ms,
    first,
    verified,
    rate: (1000 * verified) / ms,
    firstP95: summarize(first).p95 ?? 0,
    kernelUsPerDelta: (kernel.user + kernel.system) / verified,
    childUsPerDelta: childUs / verified,
    frames: after.data - before.data - (arm === "direct" ? 0 : shape.streams),
    credits: after.credit - before.credit - (arm === "direct" ? 0 : shape.streams),
  };
}
function median(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  const m = Math.floor(sorted.length / 2);
  return ((sorted[m - 1] ?? 0) + (sorted[m] ?? 0)) / 2;
}
async function measureCeilingShape(
  shape: Shape,
  peakOffered: number,
  peer: IsolatedRpcPeer,
  counts: { data: number; credit: number },
) {
  const isolated = [];
  const unbatched = [];
  // Measure the ceiling first. The per-event control saturates the frame budget.
  for (let i = 0; i < 4; i++) isolated.push(await sample(shape, "isolated", peer, counts));
  for (let i = 0; i < 4; i++) unbatched.push(await sample(shape, "unbatched", peer, counts));
  const rate = median(isolated.map((row) => row.rate));
  const single = median(unbatched.map((row) => row.rate));
  const ceiling = {
    rate,
    single,
    speedup: rate / single,
    peakOffered,
    headroom: rate / peakOffered,
    kernelUsPerDelta: median(isolated.map((row) => row.kernelUsPerDelta)),
    childUsPerDelta: median(isolated.map((row) => row.childUsPerDelta)),
  };
  console.log(shape.name, JSON.stringify(ceiling));
  return { shape, ceiling, isolated, unbatched };
}

async function measurePairedShape(
  shape: Shape,
  peer: IsolatedRpcPeer,
  counts: { data: number; credit: number },
) {
  const pairs = [];
  for (let i = 0; i < 4; i++) {
    const measure = (arm: Arm) => sample(shape, arm, peer, counts);
    const first = await measure(i % 2 ? "isolated" : "direct");
    const second = await measure(i % 2 ? "direct" : "isolated");
    const [direct, isolated] = i % 2 ? [second, first] : [first, second];
    pairs.push({
      order: i % 2 ? "BA" : "AB",
      direct,
      isolated,
      loss: 1 - isolated.rate / direct.rate,
      added: isolated.firstP95 - direct.firstP95,
    });
  }
  const loss = median(pairs.map((p) => p.loss));
  const added = median(pairs.map((p) => p.added));
  const pass = loss <= D3_BUDGETS.modelThroughputLoss && added <= D3_BUDGETS.modelFirstDeltaP95Ms;
  console.log(shape.name, JSON.stringify({ loss, added, pass }));
  return { shape, pairs, loss, added, pass };
}

async function run(output: string) {
  const proc = fork(new URL(import.meta.url), ["child"], { silent: true });
  proc.stderr?.pipe(process.stderr);
  const exit = once(proc, "exit");
  try {
    await Promise.race([
      once(proc, "message"),
      exit.then(() => {
        throw Error("Child exited before startup");
      }),
    ]);
    if (!proc.stdout || !proc.stdin) throw Error("Missing child pipes");
    const counts = { data: 0, credit: 0 };
    const ingress = budget();
    const outgoing = new PassThrough();
    outgoing.on("data", () => counts.credit++);
    outgoing.pipe(proc.stdin);
    proc.stdin.on("error", () => outgoing.destroy());
    const peer = new IsolatedRpcPeer(proc.stdout, outgoing, {
      limits: { inFlight: 64 },
      budget: {
        take(size) {
          const ok = ingress.take(size);
          if (ok) counts.data++;
          return ok;
        },
        retryAfter: (size) => ingress.retryAfter?.(size) ?? Infinity,
      },
    });
    const heavy = mixLoad(500, "model-heavy");
    const model = ciProfile.load.model;
    const shapes: Shape[] = [
      ...[20, heavy.steady.modelStreams, heavy.burst.modelStreams].map((streams) => ({
        name: `paced-${streams}`,
        streams,
        deltas: model.streamLength,
        interval: 1000 / model.tokensPerSecond,
      })),
      { name: "unpaced", streams: 20, deltas: 4096, interval: 0 },
    ];
    const reports = [];
    const peakOffered = heavy.burst.modelStreams * model.tokensPerSecond;
    for (const shape of shapes) {
      for (const arm of ["direct", "isolated", "unbatched"] as const)
        await sample({ ...shape, deltas: 32, interval: 0 }, arm, peer, counts);
      reports.push(
        !shape.interval
          ? await measureCeilingShape(shape, peakOffered, peer, counts)
          : await measurePairedShape(shape, peer, counts),
      );
    }
    await writeFile(
      output,
      JSON.stringify(
        {
          host: {
            platform: platform(),
            cpus: cpus().length,
            node: process.version,
            label: process.env.RUNNER_NAME ?? "local",
          },
          reports,
        },
        null,
        2,
      ),
    );
    peer.close();
  } finally {
    proc.kill();
    await exit;
  }
}
if (process.argv[2] === "child") child();
else await run(process.argv[2] ?? "streams.json");
