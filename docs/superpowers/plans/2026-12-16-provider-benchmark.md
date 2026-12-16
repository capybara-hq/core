# Three-provider comparison implementation plan

Follow the [design](../specs/2026-12-16-provider-benchmark-design.md). This is a separate
developer experiment for #1519. It ships no package. The approved scope excludes Anthropic,
OpenAI and OpenAI-compatible trials. Do not edit the isolation load harness, installed
plugins, test allowlist, authentication or grant policy. Leave the separate device line and
other load generators untouched.

## Rulings

- Ruling: measure in one manual benchmark job outside application tests — the experiment
  needs historical external source and actual kernel pooling — adding it to core tests would
  violate the official plugin boundary.
- Ruling: restore public locked inputs with install scripts off and stage in temporary storage
  — the comparison needs one SDK instance and reproducible earlier providers — an extra
  resolution invalidates all samples. Reject unexpected bytes instead of silently rebuilding
  against current main.
- Ruling: require a fresh paired matrix after any correctness failure — independent reruns
  cannot recreate shared runner conditions — a failure can cost a complete measurement.
- The local spike exercised the three native routes, scope propagation, per-org connection
  reuse, bounded admission and cancellation. It exposed a rotating two-connection pattern,
  org-dependent Ark cache keys, a Bailian history marker and a nonzero initial queue count.
  Its synthetic HTTP receipts supply no timing baseline. Apply the stronger checks below.

## Files, sequence and ownership

Paths below are relative to `tools/dev/provider-benchmark/` unless fully qualified. All
programs are private to this experiment. Use Node built-ins for controllers and synthetic
contract checks, with no runtime dependency added to a workspace. Use named, immutable
schemas for results. Each task starts with failing synthetic cases, keeps its own logs and
records the precise tested commit. Assign a fresh independent reviewer for each high-risk
boundary. The coordinator owns integration and the final evidence decision.

### 1. Freeze the result contract and replay it (measurement owner, normal)

Implement `results.mjs` and `results.test.mjs`. Generate and validate the complete design
schedule with a stable tuple (provider, concurrency, block, arm, phase, slot, request).
Record monotonic integer microseconds relative to a block, first visible delta and iterator
end, event count, payload and normalized event digests, model identity, slot and outcome.
Keep failures, coverage, attempted and completed counts, original row identity and stop
reasons. Raw files are append-only during collection. Require per-block close records and
an index binding the exact byte digests, inputs, host and run attempt. Compare in a fresh
process after collection. A summary cannot certify itself.

For each of 27 cells require six disjoint blocks and all 1,152 observations. Assert 31,104
measured chats total and 10,368 warmups. Check order and slot occupancy, 64 separate warmups
per block, prompt and logical parity, positive duration, nonnegative deltas, contiguous
coverage, verified terminal and close, no retry and no lost samples. Confirm actual concurrency
from overlap and that each worker replaces its completed request without deliberate delay.
Keep discovery, KV primes and overload probes outside. Distinguish invalid data from a
threshold flag. Exit 2 on missing proof, 1 for a complete flagged comparison and 0 for
complete evidence within the flags. Retain flags on independently valid cells after failure.

Compare nearest-rank p95s of pooled samples, block means for throughput and paired differences
within each order block. Report p50 too. Use 10,000 paired resamples of the six blocks with
replacement, seed 1519 and a documented integer generator. Recompute the same estimators for
each draw and publish the central 95 percent interval. A bound crossing a flag is uncertain.
Exercise wrong order, wrong count, duplicate slot, backwards times, missing first text,
different usage or role, failed warmups, partial files, mismatched hashes, interrupted close,
a tied rank, planted 10 ms and 5 percent boundaries and a paired bootstrap with known centers.

### 2. Stage and identify one Linux build (build owner, high, review alone)

Implement `stage.sh`, `project.mjs`, `project.test.mjs` and `identity.mjs`. Read only the
five fixed public Git revisions in the design and the three original locks. Preserve the original manifests.
Fetch the #2138 input by exact commit after merge. Read only the designated pool
source blob from it. Check both source digests before writing any replacement and
record both in build evidence. Preserve the original source inventory digest
`f7e84cf9b4e510f8dfa5d97da85406e5ba9c0965c9471b2a6121022c5fc486e8`.
For the 2,049 projected files, hash the compact JSON map from relative paths to
lowercase SHA-256 in core, A, B, C order (Git tree order within each, inserting
each historical helper immediately before its importing file). Require
`a5817fc8b6cd59ac8f3f88ea20e2f6bbb7c42173e4a4ef16029a1b6a1b850986`.
Reject the superseded projection
`e88f5b04e357c96eb3db6deb3b1ed850753455b5ec84265296d620b8b72d75b9`.
Add synthetic rejection tests for base drift, wrong replacement, extra substitution
and stale build evidence. Verify the actual source file in the common build before
running any factory. Keep all three Linux pressure and cancellation controls.

Use separate dependency restores for the core and plugin locks with lifecycle scripts off.
Verify selected dependency, peer and Linux optional edges from A/B and C before reusing C
vendor modules. Resolve only the named internal substitutions in the temporary build.
Build core first, compile all nine factory directories, then compile the C fixtures separately.
Resolve the testing media helpers to the exact built re-export if the barrel has unrelated
runtime imports. Verify emitted helper binding, factory exports, canonical SDK namespace,
org scope module identity and actual dependency versions before measuring. Capture SHA-256
of sources, outputs, fixture rebinding, executable, lock data and resolved runtime graph.
Reject a different helper, extra patch, moved link, second SDK, wrong version, missing required
binary or duplicate output. Keep dependency and source material out of result artifacts.

### 3. Validate the transport (runtime owner, high, review alone)

Implement `upstream.mjs`, `client.mjs`, `controls.mjs` and `controls.test.mjs`. Use a
loopback-only synthetic HTTP server in a separate process with an explicit ready and drain
protocol. Assert exact method, path, query, synthetic auth shape, stream flags, model and
ordered body hashes. Verify native SSE framing, catalog identity and listing payloads,
including both Bailian pages and cold/warm KV behavior. Reject redirects and extra receipts.
Isolate cache state per block. Record per-request differences in policy calls, usage, scope
and forwarding, including the separate mismatch and denial controls. Never infer ownership
from the last callback. Assert org-separated socket sets and platform discovery disjoint from
both. A mismatch control for Ark or Bailian proves helper routing only.

Warm and count established sockets before saturation using a response barrier. During the
next hold require all 32 active responses and the same socket population. Compare counts
and summed wait *deltas* before and after start 33. Require an increase of exactly one queued
start, positive incremental queued wait, unchanged immediate counts and no other starts.
For cancellation while waiting, distinguish forwarding from actual queue entry using a
request-specific transport observation before abort. An unwitnessed queue is inconclusive.
Release all peers and observe through full pool drain. Check outgoing headers independently. A cancelled waiter must never reach upstream,
start or succeed. For started calls require explicit barriers, cancellation kind, no second
attempt and both consumer settlement and socket close before net teardown. Include cases
with a positive baseline wait but zero incremental wait, confused org attribution,
late receipts, a duplicate terminal, missing cleanup and a blocked client. No fixed sleeps.

### 4. Collect, verify and retain (coordinator, high, review alone)

Implement `run.mjs`, `run.test.mjs`, `README.md` and
`.github/workflows/provider-benchmark.yml`. Register the manual job in
`tools/ci/README.md`. Allow only a reviewed main dispatch on GitHub-hosted Linux, no external
inputs, checkout credentials or secrets. Pin the runner tools, separate acquisition and
measurement, run the latter in isolated loopback-only networking with no extra capabilities,
and check the boundary before starting clients. Never expose a host socket. Preserve evidence
even on deadline or early exit. Validate argument, path, namespace, artifact allowlist,
credential-free process environment, forced cleanup, no escaped children, stale receipt and
failure propagation in focused tests. Limit job duration and capture tool, CPU, memory and
runner image information. Stop the measurement if a prerequisite fails. Keep an independent
control process, explicit phases, strict schedule and phase deadlines. Recheck artifacts after
download against the exact job, revision and run attempt.

## Integration and handoff

Use the pinned Node for focused `node --test` checks of synthetic cases, syntax-check all
scripts, run repository checks and `pnpm verify --fast` with two workers and shared services
disabled. Validate the Linux launch boundary locally in an isolated environment before
dispatch. The docs and implementation PRs each require issue-linked and ci-ok. Use a fresh
review of the frozen implementation and published workflow, then a single authorized manual
run. Report per-provider flags, invalid cells, raw evidence identities and cancellation results.
Preserve outstanding coverage of regional routes, auxiliary endpoints, configured deadlines,
isolated execution and capacity separately. No automatic reruns, rollout or activation.
