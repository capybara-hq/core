# Egress latency comparison

A local diagnostic for #1519. It compares two ways a model provider plugin streams one reply from a
synthetic upstream on loopback:

- **A**: global `fetch`, the historical path.
- **B**: `ctx.net.fetch` through the kernel connection pool (`createExtensionNet` with
  `reuseConnections`, an org scope, and a registered OpenTelemetry meter provider, as in the hosted
  client).

It runs two profiles side by side:

- **`zero`**: the P4.1 transport comparison. Every frame is written at once and there is no
  network latency, so the per-request CPU of the egress path dominates.
- **`realistic`**: each upstream waits a time to first token before its first frame, then a fixed
  gap between frames (`profiles.json`).

This tool reports. It decides nothing: it neither replaces nor changes the provider-benchmark
workflow (`tools/dev/provider-benchmark`), its 5% limit, its verdict or the P4.1 record. It makes
no claim about provider service, capacity or release readiness.

## Run

From the repository root, after `pnpm --filter @capybara-hq/kernel build`:

```bash
node tools/dev/egress-latency-bench/run.mjs \
  [--kernel packages/kernel/dist] [--providers ark,bailian,deepseek] \
  [--profiles zero,realistic] [--concurrency 8,32] [--blocks 4] [--connections 32] \
  [--out results.json]
```

`--kernel` points at any built kernel `dist`, so two builds can be compared one after the other.
`--connections` sets B's `net.maxConnectionsPerOrigin` (32, as in the hosted comparison; A's global
agent has no cap).
Each client first warms the JIT with 2000 streams from a zero-latency upstream, then the measured
origin's connections, so its CPU per request is the steady state.
Each block runs A and B back to back in fresh client processes, in ABBA order. Per provider,
profile and concurrency it reports the median and range over blocks of:

- the throughput loss of B against A
- the end-to-end time B adds to a stream at p50 and p95, and the p50 share of the stream
- the client CPU per request for each arm

By default `zero` runs at concurrency 1, 8 and 32, and `realistic` at 8 and 32. A realistic run
takes a few minutes per provider, mostly waiting on the simulated upstream.

## Profiles

The frames have the shapes the P4.1 fixtures send: 5 Bailian `result` events, and 8 OpenAI-style
chunks including `[DONE]` for Ark and DeepSeek.

`realistic` takes the fastest public median found for each provider's model family. A faster
upstream makes the fixed egress cost a larger share of the stream, so the reported share is an
upper bound for that provider. Values were read on 2026-12-18 from Artificial Analysis provider
pages. Those pages report medians over the previous 72 hours. They define the time to first token
as the wait after the request is sent, and output speed as tokens per second after the first chunk.

| Provider | Time to first token | Frame gap | Source and reasoning |
|---|---|---|---|
| Bailian | 1860 ms | 4 ms | [Qwen3.5 Omni Flash on Alibaba Cloud](https://artificialanalysis.ai/models/qwen3-5-omni-flash/providers): 1.86 s TTFT, 248.7 tokens/s, so 1000 / 248.7 ≈ 4 ms per one-token frame. |
| DeepSeek | 860 ms | 7 ms | [DeepSeek V3.2 providers](https://artificialanalysis.ai/es/models/deepseek-v3-2/providers): the lowest listed TTFT is 0.86 s and the highest output speed 144.9 tokens/s, so ≈ 7 ms per frame. No first-party DeepSeek figure was found, so the fastest third-party host is the bound. |
| Ark | 860 ms | 7 ms | No Artificial Analysis figure exists for a Doubao model served by Ark ([Doubao Seed Code](https://artificialanalysis.ai/models/doubao-seed-code/providers) is not benchmarked through an API provider). This is an assumption: the DeepSeek bound, the faster of the two measured families. Replace it when a measured Ark figure exists. |

Real replies stream more than 4 content frames, which makes a stream longer and the egress share
smaller still. To try other values, edit `profiles.json`.

## Results for #1519 (2026-12-18)

A local Mac shared with other work, 4 ABBA blocks per cell, medians. The maintainer ruled P4.1 a pass
on the realistic scenario. The zero-latency comparison stays recorded as unmet; nothing here turns
it into a pass.

**Zero latency, main kernel** (B's throughput loss against A, c1 / c8 / c32):

| provider | c1 | c8 | c32 |
|---|---|---|---|
| Ark | 27.7% | 33.8% | 33.3% |
| Bailian | 28.1% | 31.5% | 32.3% |
| DeepSeek | 27.2% | 33.5% | 34.9% |

With the pooled-egress optimizations of #2157, a clean rotated run of the Bailian shape gave
17% / 19% / 21%, still above the P4.1 limit of 5%. B costs about 40 µs more client CPU per request
than A on main.

**Realistic timing** (throughput loss; time B adds to a stream at p50, as a share of the stream):

- With the #2157 kernel and 32 connections per origin, the throughput loss stays ≤ 0.23% and B adds
  ≤ 0.28% of a stream (at most +2.6 ms at c32).
- At c32 most of that time is spent waiting for a pooled connection. With 64 connections per origin
  the added p50 falls to +0.3–0.9 ms (≤ 0.10% of a stream). #2178 raises the kernel default to 64.
- B's client CPU per stream is about 1.2–2x A's, since every frame is its own chunk. This is a
  per-replica capacity cost, not stream latency.

## Limits

- It uses loopback HTTP/1.1 with no TLS and no DNS: a real deployment also resolves and checks the
  upstream host on every request.
- In `realistic`, every frame arrives as its own chunk, so the per-chunk costs repeat: the CPU per
  request is higher than in `zero`, for both arms.
- At a concurrency equal to the per-origin connection cap, a B request can wait a moment for a
  connection that A's uncapped agent would open; compare with `--connections 64`.
- It runs on one machine shared with other work. Compare medians across several blocks, not single
  runs.
- The `zero` profile here is a local approximation of the P4.1 comparison, not its replay. The
  official result comes only from the provider-benchmark workflow.
