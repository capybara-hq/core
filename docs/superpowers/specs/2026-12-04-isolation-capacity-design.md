# Isolation capacity

**Status:** Approved. Maintainer decisions of 2026-12-04 recorded under "Maintainer decisions".
The four recommendations were accepted. D4 was amended on 2026-12-05: the step 4 gate is derived
from hardware (single-node capacity, linear scaling, a sizing table), not a literal 100k run (§8).
On 2026-12-08 the `capacity` and `scale` profiles moved from C4 to the end of C2, with an advisory
baseline run (§9). Companion to the
[extension permission model](2026-12-04-extension-permission-model-design.md) (draft PR #1373),
which makes the isolated tier the default execution realm for every plugin with an isolated
contract. The [isolation design](2026-12-03-extension-isolation-design.md) keeps the process,
database, RPC and durable-effect mechanics. This spec sizes that tier for self-hosted enterprise
scale and changes the lane model, admission, transport and database access so it holds up there.

Baseline: core `14ba88b14` (origin/main, 2026-12-04). Line references below are at that commit.

## Problem

The isolated host merged in #1302 (and the Engine guard from #1320 / #1324) was sized for a few
third-party plugins. Once model providers, channels and connectors run isolated by default, every
agent run goes through it. With today's limits a large org's whole load lands in one process per
replica, and a replica can serve at most 32 concurrent isolated calls per extension.

| Current limit | Value | Where |
| --- | --- | --- |
| Serving lanes per extension per replica | 4 | `packages/kernel/src/extensions/isolated/lanes.ts:18`, `:62` |
| Lane key | one lane per `(role, mode, org)` | `lanes.ts:413` |
| Calls per lane / per extension per replica | 8 / 32 | `lanes.ts:69-70` |
| Waiters per extension / per lane key | 32 / 4 | `lanes.ts:67-68`, checked at `:418-423` |
| Admission wait | 15 s | `lanes.ts:20`, `:431` |
| Control (registration and setup check) lanes | 1, with 4 waiters for 2 s | `lanes.ts:21-22`, `:62` |
| Process starts | 4/s serving, 2/s control | `lanes.ts:63` |
| Per-lane ingress budget | 512 frames/s and 4 MiB/s divided by 5 lanes: about 102 frames/s and 838 KB/s per lane | `lanes.ts:64-66` |
| Idle eviction | 60 s | `lanes.ts:19` |
| Fairness | round robin by org group only, one admission per turn | `lanes.ts:96-98`, `:482-492` |
| RPC peer defaults | 256 KiB frame, 32 in flight, 60 s deadline | `rpc.ts:69-74` |
| RPC transport | Docker attach stdio through the Engine proxy | `sandbox.ts:173-181`, `:350`, `:430` |
| PostgreSQL gate (before 3.1a) | 2 sessions per org lane, 15 s idle, 60 s max age | `postgres-gate.ts:8-11` (removed by the multiplexer) |
| Sandbox resources | 192 MiB, 0.5 CPU, 32 PIDs, 128 FDs | `engine-policy.ts:25-28` |
| Engine guard | 2 concurrent launches, 256 vaults | `engine-proxy.ts:29`, `:386-388`; `engine-vaults.ts:12` |
| Grant cache | 128 orgs per instance, 60 s TTL, revalidation batch 8 | `authorization.ts:79-81` |
| Quota scope | one `IsolatedExtensionQuota` per extension per replica, all constants | `packages/kernel/src/extensions/host.ts:2516-2520` |
| Trusted extension pool | 2 connections per extension login | `packages/kernel/src/config/schema.ts:464` |

### Required change: grant epoch

This one is a correctness defect, not a capacity tuning. The isolated grant cache trusts a
successful check for `GRANT_TTL_MS` = 60 s (`authorization.ts:80`, applied at `:218`). Only a
received catalog hint shortens that. A replica that misses the hint keeps admitting calls for
up to 60 s after a revocation, which breaks #1373's bound of 5 seconds after commit with a missed
notification.

Required change to `packages/kernel/src/extensions/isolated/authorization.ts`:

- Add a deployment **grant epoch**: one row in a kernel table (`extension_grant_epoch`, no
  `org_id`). Deferred constraint triggers advance it at commit, once per transaction, on every
  committed change to the authority the grant check reads, so every revocation, partial revocation,
  revision retirement and org disable bumps it in its own transaction without code of its own.
  Updates that change only audit columns do not bump; TRUNCATE bumps through a statement
  trigger. A guard test compiles the check and fails on a read table without the trigger.
- Each replica reads the epoch from PostgreSQL once per second, on a one-connection pool of its
  own with `statement_timeout`, `lock_timeout` and a client timeout equal to the read timeout
  (`grantEpochMaxAgeMs` minus the poll interval). The row has no `org_id`, so the read is
  unscoped. Reading PostgreSQL, not a Redis mirror, means a lost hint or a lost Redis write
  cannot hide a revocation. When the epoch changes, every cached grant is stale for admission;
  grants with calls in flight are rechecked at once, and calls not confirmed at the new epoch are
  aborted 4 s after the start of the last read that saw the old epoch. Idle grants are rechecked
  by their next admission. The kernel acts at 4 s, not at the 5 s bound itself, so timer delay
  and event-loop lag on a loaded replica (1 s of slack) never push a refusal past the bound.
- A cached grant is valid only while the replica's last successful epoch read is younger than
  `grantEpochMaxAgeMs` (default 3 s). If epoch reads fail, the replica refuses admissions (fail
  closed) until it reads the epoch again, and fences in-flight grants 4 s after the last
  successful read started. A failed grant check fences that grant without retiring its lanes;
  only a denying decision retires them.
- `GRANT_TTL_MS` goes away. A periodic full revalidation (default every 5 min) stays as a
  backstop against epoch bookkeeping bugs, not as the revocation path.
- Test: a dual-replica container test drops the hint on the sibling, revokes, and asserts
  refusal and the abort of an in-flight call there within 5 s, while an unaffected org keeps
  serving; an epoch outage refuses and fences within 5 s.

This lands in roadmap step C1, independent of the capacity work, and before #1373's enforcement
cutover relies on the 5 s bound.

#### Replica status as built (#1519)

Org admission considers the set of serving digests on fresh, non-unloaded replicas and whether
any such replica uses the config source. A duplicate report can otherwise invalidate a draft
between authorization and publication. The final synchronous fence still rejects an unconfirmed
lease. The dual conversation-target test records the writer of each epoch increment during startup.
The first replica contributes one status insert. The second equivalent replica contributes none.
It also completes a real poll before the fence with a new serving revision and checks refusal.

Migration 0301 keeps 0244's deferred status trigger and gives it a dedicated function. Under
READ COMMITTED, two uncounted states or an unchanged counted report need no invalidation.
Heartbeat updates participate in this decision. A stale row becoming fresh is an arrival.
A counted row becoming stale is a departure. Time passing alone fires no trigger. Readers still
check heartbeat freshness and the periodic revalidation and stale-row pruning paths remain active.

An arriving loaded copy needs a different live replica with the same plugin, source, serving
SHA-512 (required) and serving SHA-256 (including two nulls). Its heartbeat must predate the
transaction and be younger than two thirds of the stale window. A row written by the transaction
or a savepoint cannot establish prior service, even with a backdated heartbeat. The trigger holds
the sibling with `FOR SHARE SKIP LOCKED` until commit. Without a qualifying unlocked sibling the
arrival advances the epoch. The guard test checks the watched columns and the dual epoch test
holds a concurrent delete open. Every delete, truncate, counted departure and write covered by
the trigger outside READ COMMITTED still advances the epoch once per transaction. Skipping an
arrival leaves the shared marker available for a grant change in that transaction.

Placement is local to the serving instance and its grants and leases. Cutover and retirement
read the live replica reports directly. Preserve individual status writes, membership locks
and incarnation checks. The separate isolation report needs no epoch trigger. Grant, install,
scope and permission changes continue to invalidate through their own triggers.

### Configuration and measured overhead

None of these limits is configurable (`extensionHost.isolation` at `schema.ts:554` carries only
the Engine URL, image, socket directory and PostgreSQL socket).

Measured overhead at 32 concurrent unary calls on four running lanes (isolation design,
"Callback follow-up"): **+7.2 to 8.5 ms added warm p95** for platform-following config, which
misses the ruled ≤5 ms, and **+12.5 to 13.8 ms added cold-grant p95**, within the ruled ≤20 ms.
The transport floor measured on a plain Unix socket is about 0.01 to 0.03 ms. The gap is
therefore not the IPC itself. The likely contributors are the per-lane frame budget (four
frames per callback against 102 frames/s), the attach path through the proxy and `dockerd`, and
queueing on 4 × 8 slots. §6 makes these measurable and removes them.

## Scope

In scope: self-hosted enterprise deployments with one or a few large orgs (3,000 to 100,000
members each) on a multi-replica deployment under high concurrency. That includes fairness and
noisy-neighbour protection inside one org (large departments, heavy users, automations) and
across the few orgs of a deployment.

Out of scope: billing, SaaS sizing and quotas (see "Future SaaS profile"), and policy-hook RPC
qualification, which the isolation design already gates separately.

## 1. Targets

### Load model

The load model is an explicit assumption so the numbers can be challenged. The maintainer
accepted it on 2026-12-04 (D3).

| Quantity | Rule | 1k org | 10k org | 100k org |
| --- | --- | ---: | ---: | ---: |
| Concurrent active members at peak | 10% of members | 100 | 1,000 | 10,000 |
| Concurrent agent runs, steady peak | 2% of members | 20 | 200 | 2,000 |
| Concurrent agent runs, burst (automations at the top of the hour) | 3% of members | 30 | 300 | 3,000 |
| Concurrent model streams | 1 per burst run (upper bound) | 30 | 300 | 3,000 |
| Model delta frames/s after coalescing (§6) | 20 per stream on average, 50 peak | 600 | 6,000 | 60,000 |
| Isolated tool invocations/s (connectors, plugin tools) | 0.2 per run per s | 6 | 60 | 600 |
| Broker callbacks/s (child to kernel: kv, net, db lease, storage) | 3 per invocation | 18 | 180 | 1,800 |
| Open connector sessions | 0.2 per run | 6 | 60 | 600 |
| Channel inbound events/s | 0.002 per member | 2 | 20 | 200 |
| Channel sends and updates/s (streaming cards) | 3 per inbound | 6 | 60 | 600 |

A deployment target is the sum over its orgs. The reference large deployment is **one 100k org
plus four 5k orgs**: 3,600 concurrent streams, 720 tool invocations/s and 240 inbound events/s.

### Budgets

| Target | Value | Note |
| --- | --- | --- |
| Added warm p95 / p99, unary, cached grant | **≤ the host's expectation** (below); 4 vCPU reference values 8 ms / 10 ms, reported only | Since 2026-12-19 (ruling below) the judged value is computed from the run host's own calibration, not a fixed figure. Both are measured at the per-replica target load below, not only at 32 concurrency. |
| Added cold-grant p95 / p99 | **≤ the host's expectation**; reference values 40 ms / 40 ms, reported only | Includes the grant read and config resolution, as ruled. |
| Model stream | Added p95 time to first delta **≤ the host's expectation** (reference value 10 ms, reported only); ≤ 5% throughput loss | The throughput ratio is unchanged. Measured at target stream count. |
| Lane cold start (no warm process) | p95 / p99 from admission to `initialize` returning **≤ the host's expectation**; reference values 1.5 s / 3 s, reported only | Lane starts sit outside the per-call budget, so prewarming (§3) must keep them off the hot path. |
| Calls that wait on a lane cold start | ≤ 0.1% of invocations of a hot extension over 10 min at steady load | New. This is what keeps lane starts out of the p99. |
| Rejections (`overloaded`) at target load | 0 | Backpressure queues within the deadline. Rejection is for overload beyond the configured capacity. |
| Per-replica throughput, planning estimate (4 vCPU / 8 GiB kernel container, sandboxes on the same node) | 500 concurrent isolated streams, 25,000 delta frames/s, 300 unary invocations/s, 900 broker callbacks/s | Kernel-side isolation cost ≤ 1 vCPU at that load. An estimate for §4 only: the measured single-node capacity of §8 replaces it in sizing. |
| Horizontal scale | Sustainable capacity of N replicas on N reference hosts ≥ 0.8 × N × the single-node capacity, for N = 2 and 3 | No cross-replica coordination on the call path (§5). Measured by the §8 `scale` profile. |
| Revocation | ≤ 5 s after commit on every replica | The #1373 bound, unchanged. |

Maintainer ruling 2026-12-15: the warm p95 budget moved from 5 ms to 8 ms and the cold-grant p95 budget from 20 ms to 40 ms, based on reference-host measurements (+5.1–6.1 ms warm, +24–29 ms cold); optimisation of the host callback path continues as headroom. Superseded for the verdict by the 2026-12-19 ruling: these figures are now the 4 vCPU reference values.

Maintainer ruling 2026-12-19 (#1519): performance budgets are no longer fixed milliseconds. A run
computes a reasonable expectation from the measured cost of the run host's own hardware, and a
result that meets it is reasonable ([Hardware-derived expectations](#hardware-derived-expectations)).
Functional and security gates are unchanged hard gates: zero `overloaded` rejections, revocation
≤ 5 s, the grant epoch fence, and fairness including its valid control. The ruling does not relax
any gate: every expectation comes from measurement before the judged arm, never from its results.

### Form of the latency budgets

Ruled 2026-12-12 by the coordinator (plan task 2.7c(c), from the 2.7a baseline on prod and the
2.7c breakdown on #1519). The added-latency budgets above (warm, cold-grant, model stream) and
lane start take this form:

- **An increment over the in-process control, on the same host and in the same run.** The control
  arm removes what isolation does not add: the upstream, the handler's own work and the host's
  general speed. This is how every isolation-load run already judges "added" latency. Not a ratio
  (isolated over control): the control's latency is mostly upstream and handler time, so a ratio
  would judge the extension, not isolation.
- **Split into a fixed part per call and a part per brokered callback.** An extension's isolation
  cost grows with the broker callbacks it makes (§1 load model: 3 per invocation; isolation-load's
  connector fixture makes 5). The fixed part covers preflight, admission, and the request and
  response transport; the per-callback part covers the child-to-kernel round trip and the broker.
  A call's budget is the fixed part plus the per-callback part times its callbacks.
- **Lane start as an increment over the host's own container start:** the time from admission to
  `initialize` returning, minus the time a plain container takes to start on the same Engine.
  Container start depends on the host (user namespaces, kernel, Docker version: 3.1 s on average
  on prod with Docker 26.1.3 and Linux 4.18), and the budget judges what the platform adds.
- **Host classes apply to capacity sizing only** (§8: how many members a host carries), not to
  latency budgets.

The judged values come from the run host's calibration
([Hardware-derived expectations](#hardware-derived-expectations), ruled 2026-12-19); the fixed and
per-callback parts below stay as reference. For reference only, on a single host
(prod: 4 vCPU / 15 GiB, Docker 26.1.3, Linux 4.18; `ci` profile with diagnostics, steady phase,
member warm connector calls), pending 4.3's multi-host data:

| Part | p50 | p95 |
| --- | ---: | ---: |
| Fixed part per call | 2.0 ms | 6–7 ms |
| Per brokered callback | 0.8 ms | 2.3–2.5 ms |
| A §1-model call (3 callbacks), for comparison with the per-call table | ~4.4 ms | ~13–15 ms |

On that host the kernel's CPU is about a quarter of a callback's latency (about 180 µs per
callback); the rest is the child's work and scheduling on both sides, which is why the p95 is
about three times the p50. Per-frame timestamps in the child and the kernel could split that
remainder further; they are diagnostics only and are added in 4.3 if needed.

### Hardware-derived expectations

Maintainer ruling 2026-12-19 (#1519), with the coordinator rulings of the same day on its review.
The latency rows of the budgets table are judged against an **expectation** `E` that the harness
computes for each run on the run host. The formula, the inventory and every pinned constant below
live in `packages/testing/src/isolation-load` (`expectation.ts`); nothing in them can be set by
hand for a run. Any change to the formula or the inventory (a hop, a component or a count) and
any pin value needs a coordinator ruling recorded in the ledger, because each of them can raise
`E`. Changing the principle itself (expectations derived from the hardware, no fixed
milliseconds) needs a maintainer ruling. A test
fails when the inventory or the pins change (a hash of both, updated only with the ruling's
reference), as a reminder to ask for one.

**1. Inventory.** Per judged call kind, the serial crossings the isolated arm makes and the
in-process control does not, and the platform components it runs. All counts are constants; the
harness never reads a count from a judged run's trace. A second test runs one traced call of each
kind on the fixtures and fails if its crossings or components differ from the inventory. For the
`isolation-load` connector fixture after #2234 (pre-issued lease), from the warm-tail trace of
2026-12-19 and the warm frames recorded on load2 that day (coordinator rulings on #2245; config
resolution runs in both arms, so it left the inventory). The PostgreSQL counts and the first
delta's frames are from the container-test-2 diagnostic on load2 the same day (PostgreSQL
statement log with marker statements, 10 samples per variant; 4 model-stream recordings;
coordinator rulings on #2245):

| Kind | `ipc` round trips (host to lane container) | `unix` round trips | `pg` round trips | `path` components `c` × `m_c` |
| --- | --- | --- | --- | --- |
| Warm call | invoke frame and answer 1; callbacks 5 as recorded on load2 2026-12-19 (`kv.get`, `net.fetch`, `net.read` ×2, `kv.set`); lane PG socket: connect 2, one leg per query 2 = **10** | 0 | `SELECT 1` shape, counted in round trips (pipelined statements once): the kernel's capacity policy read 1 (its scope prelude shares the statement's Sync); the extension's borrows 4 (each a pipelined `DISCARD ALL` and scope, then the query) minus the control's statements 2 = **3** (traced on load2 2026-12-19) | preflight ×1, admission ×1, frame coding ×12 (6 each way: invocation, 5 callback requests, 5 callback replies, answer), `kv` handler ×2, `net` handler ×3, multiplexer borrow ×2, config fingerprint ×1 |
| Cold-grant call | warm (its 12 frames are the warm call's types in the same order; only the invoke starts later) | warm | the grant read 1 and the capacity policy read 1, plus the borrows over the control as warm (+2) = **4** (10 traced calls, all equal, load2 2026-12-19); no indexed row reads | warm + grant check ×1 |
| Model stream, first delta | 6 frames to the first delta (invoke, `net.fetch` and `net.read` with their replies, the text delta; no credit frames) = **3** | 0 | 0 | preflight ×1, admission ×1, frame coding ×6, `net` handler ×2 |
| Lane start | the start protocol's frames to `initialize` returning | supervisor and guard round trips | 0 | supervisor lane start ×1 |

**E is a per-call, idle model; the cold row is a burst (coordinator ruling, #2308, 2026-12-19).**
`E` prices one call's crossings and components on an idle stack. The cold rows measure every
call of the burst the driver issues right after a grant fence: `profile.load.cold.burstSize`
calls at once, sharing one grant decision and the group's ready lanes. The rows judge the added
quantile over the control arm, which runs the same burst in process. The contention the burst
creates in the isolated arm alone (the kernel's callback handling, PostgreSQL borrows, the lanes'
CPU quota) is not in `E` and counts against isolation by design. The burst after a fence is a
real business pattern, so neither `E` nor the probe's shape changes to absorb it. On the 4.3a
evidence (ca0cebd5, 500 members), the unprobed cold added p95 was 23.7 ms. The child's callbacks
under the burst account for the largest part (+17 ms over the control at p95), then the
preflight (about 8 ms before #2319). Queueing among the burst's own calls is small (rank 0
already 20.9 ms at p50).

**2. Calibration.** On each kernel host, before the first step of every `ci`, `capacity` and
`scale` run, with the run's stack up:

- **Chain probe** (one per kind). A probe call performs the kind's inventory crossings in series
  with minimal probe code, never the platform's: a Node process in `capybara-kernel.slice` does
  the `ipc` round trips (256-byte length-prefixed frames) with a Node process in a probe container
  on the isolation Engine (`capybara-lanes.slice`, a lane's CPU quota, user namespace and socket
  mount), the `unix` round trips with a second process in the kernel slice, and the `pg` round
  trips on an open connection to the run's PostgreSQL (`SELECT 1`, or a primary-key read of a
  100,000-row calibration table for an indexed row read). Its duration is one sample. The idle
  part takes 2,000 samples per kind. The loaded part runs during the **in-process control arm** of
  every window, at that window's offered load, at a rate that plans 1,100 samples per kind over
  the window (at least 5 probe calls per second; a 1 min burst window needs about 19). A window
  with fewer than 1,000 loaded chain samples of a kind has no data for that kind, judged a miss.
- **Lane start probe.** At least 100 lane-start-shaped samples: a container start on the isolation
  Engine with the runtime image and a probe `node` that then answers the start protocol's crossings.
- **CPU probe.** A fixed, code-independent CPU workload (SHA-256 over a constant 64 KiB buffer,
  1,000 times), 2,000 samples, p50 and p99.
- **`path` microbenchmarks.** Each component alone with its real code, 2,000 samples after 500
  warm-up, p50 and p99. Each component's p50 and p99 are divided by the CPU probe's, and every
  ratio must be at or below its **pin** in `expectation.ts`; a ratio above its pin fails the
  calibration. Each pin is the ratio measured on the reference host × 1.2, set with the code PR's
  coordinator ruling, so a regression in our code fails calibration instead of raising `E`.

The isolated arm's chain probe samples are recorded for symmetry and never used in `E`.

**3. Formula.** For kind `x`, window `W` and quantile `q` (p95 or p99):

```
E_q(x, W) = Q_q(chain_x under W's control load) + Σ_c m_c(x) · p50_c
```

`Q_q` is the empirical quantile of the loaded chain samples of the window (lane start: of the lane
start probe). The lane start rows judge the measured value from the raw start samples of the
window (nearest rank over each recorded start's duration), never from the histogram's bucket
bound; a raw sample count that differs from the histogram's start count is invalid (coordinator
ruling on the 4.3a gate round, 2026-12-19). The chain probe carries the host's crossings and its scheduling under the run's
load with their real correlation, so no distribution is assumed. The `path` term is the platform's
necessary work at its pinned-checked median (coordinator ruling 2026-12-19). No other term, factor
or margin exists. Before the isolated arm of a window starts, the harness writes `E` and its
inputs to the report with their SHA-256.

**4. Validity.** A step or window is **`invalid: host saturated`** instead of judged when its
control arm's member p95 rises more than 20% over the first step's control, or the host's CPU
pressure (`/proc/pressure/cpu` some, averaged over the window's **control arm only**, so our own
CPU in the isolated arm can never turn a miss into invalid) is above its pin (10%). CPU pressure
that cannot be read makes the window no data, judged a miss. An invalid
step ends a `capacity` ramp: the sustainable load is the last valid passing step, and the report
says the host saturated first. In `ci` and `scale` an invalid window is never a pass: the `scale` hard gate needs every
judged window valid. The run is **no data**, judged a miss, when the calibration failed
or has too few samples, or when the calibration repeated after the run (idle chain probe, CPU probe
and `path`) differs from the one before by more than its pin (20% on any p50). Every formal
attempt is recorded in the run log with its outcome; none is dropped.

A pin overshoot and a post-run drift of a `path` p50 void the run only if a verdict could flip
(coordinator ruling on the 4.3a gate round, 2026-12-19). The harness judges every row again
under two variants of the `path` statistics: **pins** (each component above its pin taken at its
pin times the CPU probe, p50 and p99) and **post-run** (each drifted component at its post-run
value). When every row's verdict is the same under the measured values and both variants, the run
is valid and the report lists each variant's `E` and result next to the measured one; any flip
makes the run no data and names the rows. A drift of the chain probe or the CPU probe, a
calibration with too few samples and a failed self-test still make the run no data directly.

**5. Verdict.** A latency row of a valid window passes when all of these hold:
- The measured added p95 and p99 (isolated minus control, as before) are each at most `E_q`.
- The sample floors hold: 1,000 isolated warm samples for warm p99 and 100 cold samples for
  cold p99, in both arms, as already ruled. Too few is no data, judged a miss.
- **No leak in the window:** the kernel's and lanes' heap after GC, open handles, lane count and
  PostgreSQL backends 30 s after the burst ends are at most 10% above the window's start. Above
  that the window misses. One exception, for the lane count only (coordinator ruling on the 4.3a
  gate round, 2026-12-19): a rise is not a leak when every extra lane is a recorded `pressure`
  start of the window, and the count comes back to the window's start within the idle reap
  interval (`idleReapMs`) plus a 10 s grace (the reaper's tick and the container stop) after the
  load stopped. The harness waits for it with a bounded condition wait (a lane count read each
  second until it is back or the bound passes), never a fixed sleep. Heap, handles and
  PostgreSQL backends have no exception. The grace is tied to evidence (coordinator ruling on
  #2287, 2026-12-19): every step records each idle reap the kernel performs, from the reaper's
  tick to the container gone, and the report states the longest. One at or above the grace makes
  the step **invalid** (`invalid: lane stop over grace`), like a saturated host: not no data and
  not a miss, never silently leak-free (coordinator ruling on #2287). The ramp runs that step once
  more at the same members; invalid again, the ramp stops there and the report says so (ramp
  stopped at `lane-stop`), and the sustainable load is the last valid passing step.
- **The path work is not much slower than its microbenchmark.** `T_c` is component `c`'s stage
  time in one isolated call and `L_c = m_c(x) · p99_c`. The row misses when the median of `T_c`
  over the isolated samples of the kind in the step's traced sub-window (below) is above `L_c`.
- **Every tail sample is attributed, and none is ours.** Tail samples are the isolated samples at
  or above the arm's p99 in the step's **traced sub-window** (coordinator ruling on #2287,
  2026-12-19). Each step runs it after the warm-up and before the verdict windows, on the same
  commit at the same steady load, cold bursts at the steady window's period. Both arms trace every
  call in it at the same cost: the kernel's diagnostic channels and the 10 ms pause timer are on
  in every replica of both arms, only while it is open. One exception, accepted (coordinator
  ruling on #2287): the lane throttling reads (item 3 below, two Engine reads per traced call)
  run on the isolated arm only, since the control arm has no lane to read. It runs until every tail row (warm, cold,
  first delta) has at least 50 tail samples, or for at most 300 s (`RULES.tracedWindowMaxMs`);
  past the maximum the report says the attribution is partial. It feeds only `T_c` and the tail
  attribution, never a latency verdict: the verdict windows run untraced, and the traced calls in
  flight settle before tracing stops. The report gives the sub-window's control-arm warm p95
  next to the verdict windows', for information. A diagnostics run traces every isolated call
  and takes both from its windows. A tail's excess is its duration minus the sub-window's
  isolated median for the kind.
  Its own time is the union of these intervals within the call, taken in this order:
  1. GC pauses of the kernel or the child overlapping the call (`perf_hooks` GC entries, the
     #2186 child report);
  2. event-loop stalls overlapping the call, the run part only, split from the wait part by
     schedstat as `stall-analysis.ts` does;
  3. the lane's `cpu.stat` `throttled_usec` delta over the call (isolated arm only: the control
     arm has no lane);
  4. the timed wait stages above their window median: fair queue, lane admission, the
     multiplexer's backend pool and kernel locks;
  5. any path stage with `T_c > L_c`, by its time above `L_c`.

  A tail whose own time is at least 50% of its excess is our own and misses the row. External
  time is the schedstat wait of the call's threads and the upstream and PostgreSQL server time.
  The `net` handler's `T_c` is its own work: the upstream's time it excludes (a model stream's
  wait for the upstream's headers and its body reads, a connector call's fake MCP server time)
  is reported as its own external stage, in the `T_c` table next to the handler and as each tail's
  external time, so the handler's time still sums (coordinator ruling on #2287).
  A tail whose stages account for less than 90% of its duration is unattributed and misses the
  row.

The 8 / 10 / 40 ms, 10 ms and 1.5 / 3 s figures in the budgets table are the 4 vCPU reference
values. The report lists them next to the measured values and the expectation; they decide
nothing. Ratio budgets (throughput loss ≤ 5%, cold wait ≤ 0.1%, the fairness rise) and the
functional and security gates are unchanged. In `scale` (4.3b) every replica host calibrates and
is judged against its own `E`; nothing is pooled across hosts.

A negative added first delta (the isolated arm streams its first delta no later than the
control) is a pass, not a miss and not no data (coordinator ruling on the 4.3a gate round,
2026-12-19); the sample floors and the leak check still apply.

**6. Report.** Every report has a section "Hardware-derived expectations" with: the inventory and
pins hash, the calibration before and after (chain, lane start, CPU probe, each `path` component
with its ratio and pin), per window the loaded chain quantiles, `E_95` and `E_99` with each term,
their SHA-256 and the time written, validity (control rise, CPU pressure), the measured added p95
and p99 next to the 4 vCPU reference values, the leak check, the `T_c` medians against `L_c`, and
the tail table (call, duration, excess, own time by source, external time, verdict). Raw
calibration samples are kept in the artifacts so the computation can be repeated.

**Left to the code PR, noted here.** The `path` benchmark inputs are checked-in recorded fixture
frames, and the child-side components run in the lanes probe container. `T_c` subtracts the
thread's schedstat wait over the stage before it is compared with `L_c`, so preemption from
outside is not counted as our own. Frame coding, the multiplexer borrow (its hand-off to the
prelude's write, the prelude's answer to the prepared backend, and the release; the prelude's
PostgreSQL round trip is external) and the config fingerprint are cheap wall-clock stamps at their
existing boundaries, on the stage channel only for a traced call, with no schedstat read
(coordinator ruling on #2287). Frame coding covers both sides of every frame, with no halving
factor (ruling on #2287): the kernel stamps its own encodes and decodes, and the child's peer
stamps its own and reports them for a traced call on the call's terminal frame (`frameCoding`:
time, frame count and, for a stream, the time to its first record), which the kernel publishes on
its child frame coding channel. This changes the lane image's code. The child stamps only while
the kernel traces (its pause monitor runs: started by the first traced call, or at lane start
when the kernel traces then, and stopped 30 s after the last one); a call without the child's
report has no frame coding time. A lane started before the kernel traced misses its first traced
call's request decode, so that call has no report. The child times its terminal frame's encode
by encoding it once more without the report. A model stream is traced under a diagnostic call id
the harness enters (it has no tool dispatch), and its stages count up to the first delta; its
`net` handler's own work excludes the upstream's headers and body reads (its external stage), a
lower bound, since the read handler's own work is in neither. Every harness diagnostics subscriber catches its own
errors (a subscriber's exception would reach the kernel's process guard as an uncaught
exception, a fatal event) and records them; a run with any makes its calibration unusable, with
the subscriber and its error as the reason, since the traces it fed are incomplete.

By the planning estimate, the reference large deployment needs about 8 worker replicas for
streams (3,600 / 500, with 10% headroom), 3 API replicas and 2 gateway replicas. Actual sizing
comes from the measured table of §8, not from this estimate.

## 2. Lane model (maintainer decision D1)

A **lane** is one sandboxed process (one container) serving one extension revision. A **lane
group** is the set of lanes on one replica that may serve a given invocation. The question is
how lane groups are keyed.

### Options

**(a) Dedicated per-org lane groups that autoscale.** Key `(revision, mode, org)`. The group
grows to many lanes under load and shrinks to zero when idle. A process only ever holds one
org's decrypted config and data, which is today's isolation property. The cost is a warm floor
per org × extension × replica. With one to five orgs per deployment that floor is small, and
total lanes track demand.

**(b) A shared per-extension pool.** Key `(revision, mode)`. Any lane serves any org, and the
kernel binds org, principal, role and effective config per invocation. Data isolation still
comes from the broker, RLS and per-invocation grants. Process memory is shared, so analysis is
needed:

- *What the kernel still guarantees.* Authority comes from the kernel-issued invocation, never
  from the child (`lanes.ts:731-743` refuses frames without a live invocation on that lane). A
  child can only act as an org that currently has a live invocation on its own lane, and only
  until that invocation ends. Broker resources (kv, bus, queue, storage, net, inbox, triggers)
  stay namespaced by the invocation's org. Secret references (#1373) keep vendor credentials
  out of the child, because the broker injects them at egress. Database rows go through the
  multiplexer (§4), which sets the invocation's org scope on each backend transaction.
- *What it cannot guarantee.* The plugin's own memory: module-level caches, globals, or a
  dependency that keys state wrongly can carry one org's prompt, config or result into
  another org's call. A malicious or compromised revision can deliberately correlate
  concurrent invocations. Non-secret effective config of every served org is visible to the
  process.
- *Decision.* Even a reviewed platform plugin can leak data through ordinary bugs in module
  state, setup closures or dependency caches. A shared JavaScript heap is unacceptable.

**(c) Hybrid.** Use dedicated groups for busy orgs and share a process across low-traffic
orgs. The experiment below tested one bounded Worker per org generation in the shared
process. Separate JavaScript heaps address accidental state reuse. Workers cannot defend
against malicious code running in the same process.

### D1 decision (coordinator ruling, 2026-12-13)

Use **(a) dedicated per-org groups** for every revision. Both `auto` and `dedicated` key
serving groups by revision, invocation mode and org. An org lane receives only its own
config. Deployment calls keep their separate mode. Options (b) and (c) are deferred.

| Setting | Values | Default | Scope |
| --- | --- | --- | --- |
| `extensionHost.capacity.lanes.mode` | `dedicated`, `auto` | `auto` | Platform only, with a per-extension override by the super admin |
| Per-org lane override | `dedicated`, `inherit` | `inherit` | Super admin, per org |

The preference controls inheritance. Returning from an explicit dedicated preference to
auto requires recent browser authentication. A `pooled` config value triggers the usual
capacity warning and fallback. The override API rejects it.

[Run 49021467851](https://github.com/capybara-hq/core/actions/runs/49021467851)
([raw samples, summary and Engine events](https://github.com/capybara-hq/core/actions/runs/49021467851/artifacts/16637062166))
compared one child with N Workers against N dedicated lanes on the same GitHub Linux runner.
Each standard sandbox kept its 192 MiB, 32-task and 0.5 CPU limits. Four rounds alternated
arm order with fresh sandboxes at each target. Each org issued 64 warm calls at 20 calls/s,
with one synthetic KV callback per call. Totals are mean post-warm cgroup v2 `memory.current`
summed once per sandbox. Marginal MiB per org divides the change in totals by added orgs.
Cold means include admission through the first result. Warm p95 covers all completed calls.

| Orgs | Placement | Total MiB | Added MiB/org | First cold ms | Later cold ms | Warm p95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | Dedicated | 68.46 | — | 1503 | — | 1.063 |
| 1 | Workers | 101.12 | — | 2013 | — | 1.715 |
| 2 | Dedicated | 139.11 | 70.66 | 1478 | 1460 | 1.146 |
| 2 | Workers | 155.94 | 54.82 | 1983 | 1372 | 2.162 |
| 4 | Dedicated | 278.18 | 69.54 | 1488 | 1481 | 1.519 |
| 4 | Workers | OOM at org 3 | — | — | — | — |
| 8 | Dedicated | 555.73 | 69.39 | 1470 | 1480 | 2.501 |
| 8 | Workers | OOM at org 3 | — | — | — | — |

The only paired increment (1 to 2 orgs) cost **77.6%** of a dedicated lane per Worker
(75.3%–79.4% by round), above the 70% cutoff. At two orgs the shared process still used
12.1% more memory. The second cold start was faster, but the first was slower and warm
p95 rose by about 1 ms. All eight attempts at larger targets hit a Docker OOM event during
the third attach, with 16 tasks at the last successful sample. No larger marginal savings
could be measured.

Treat this as a same-runner relative comparison only. Wave 4.3 can use roughly 70 MiB per
dedicated org lane for preliminary estimates with this fixture. Keep defaults unchanged.
Reopen pooling design when a prototype demonstrates marginal memory below 50% of dedicated
under comparable load, or when lane limits are independently reconsidered. Revalidate
tenant isolation and density under the proposed limits before any rollout.

### Lane key changes common to every option

- **Role moves from the lane key to the invocation.** Today a combined-role replica runs one
  lane per role (`lanes.ts:413`). Authority already comes from the invocation, which carries
  the role, and the code and config are the same across roles, so a per-role process adds
  lanes without adding isolation. Role-specific capability (queue handlers on workers,
  connection leases on gateways) stays a broker check on the invocation's role.
- **`mode` stays in the key.** Deployment-mode lanes receive deployment-only config, which an
  org lane must not see.
- **Control lanes scale too.** Registration stays one process per revision per replica. Setup
  checks get their own small group (default max 2) with a 10 s wait instead of one shared slot
  with a 2 s wait (`lanes.ts:21`). A setup check is a read-only ephemeral process and is never
  reused for serving, as today.

## 3. Autoscaling and admission

### Per-lane concurrency

A lane admits two kinds of work with separate limits, because a Node event loop multiplexes
I/O-bound streams far more cheaply than CPU-bound unary calls.

| Lane class | Unary in flight | Streams | Memory | CPU | Typical extensions |
| --- | ---: | ---: | --- | --- | --- |
| `standard` | 16 | 16 | 256 MiB | 0.5 | Tools, connectors, trigger sources, previews |
| `stream` | 32 | 200 | 512 MiB | 1 | Model providers, channels |

The class is chosen from the provided points (model-provider and channel → `stream`) and can be
overridden per extension by the super admin. Today's 8 calls per lane (`lanes.ts:69`) and
192 MiB / 0.5 CPU (`engine-policy.ts:25-26`) become the `standard` floor, not a ceiling.

### Scaling a lane group

Each replica scales each lane group on its own. There is no cross-replica coordination, so
scaling stays linear in replicas.

- **Scale up** when queued work has waited longer than `scaleUpQueueMs` (default 50 ms), or
  when utilization `in-flight / (lanes × per-lane limit)` exceeds 0.7, provided the group is
  below `maxLanesPerGroup` (default 16) and the node budget (§4) allows it. Starts are limited
  by `startsPerSecond` (default 8, up from 4 at `lanes.ts:63`) and by the guard's launch
  concurrency.
- **Scale down** a lane that has been idle for `idleReapMs` (default 120 s, up from 60 s at
  `lanes.ts:19`), or when utilization stays below 0.3 for 60 s. Draining a lane stops new
  admissions and lets in-flight work finish.
- **Never evict a busy lane to make room.** Today `makeRoomFor` reserves the least recently used
  lane of another org (`lanes.ts:525-536`). With groups and a node budget, starvation is
  handled by fair queuing instead.

### Fair queuing

Admission uses hierarchical deficit round robin per lane group:

1. **Org level.** Weight per org (default 1, settable by the super admin). An org's queue holds
   at most `maxQueuedPerOrg` (default 256) and its share of in-flight slots is capped at
   `maxShare` (default 1.0 with one org; with several orgs, default 0.6, so one org can take
   the spare capacity but never all of it).
2. **Principal level, inside an org.** The fairness key is the acting account, or for
   unattended work the automation or schedule owner, or the channel connection for inbound
   events. Each principal is capped at `maxInFlightPerPrincipal` (default 8 unary, 16 streams)
   and `maxQueuedPerPrincipal` (default 32). One heavy user or one runaway automation queues
   behind its own cap while other members keep flowing.
3. **Conversation level.** Round robin across a principal's conversations, so one
   conversation with parallel sub-agents cannot starve that person's other conversations.

**Revision 2026-12-18 (#1519, 4.3 single-host fairness).** At 500 members under a heavy
principal, ordinary warm p95 rose 62.83% against the +20% gate. The fairness root-cause
report (`1519-43-fairness-rootcause.md`, measured commit 16979473b) found two places where
fairness ended past lane admission: brokered callbacks had a per-extension ceiling (32 per
replica) but no per-principal one, and the dominant principal's unary replenishment arrived in
bursts on the shared loop, PostgreSQL pool and Redis client. A lower trigger or larger pools
would not have addressed either, so three mechanisms are added. All of them stay replica-local,
with no cluster quota, and keep grant freshness, RLS, control reservations, hard ceilings, queue
bounds and deadlines:

- **Callback permits per principal.** Each `(org, principal)` holds `callbacksPerPrincipal`
  permits per extension and replica (hot, default 8, the unary cap), whatever the utilization.
  - A callback within its permits is owed a place. When the extension is full it waits instead
    of being refused, and the next freed callback goes to it.
  - Beyond its permits a principal may borrow as many again, at most half the extension. It may
    borrow only while no other principal waits and that many callbacks stay free, so a lone
    principal is not capped on an idle replica. A waiting principal stops all borrowing, so
    borrowed callbacks return to the others as they end.
  - Otherwise its callbacks wait, and a release hands the callback to the next waiting principal
    in turn.
  - Stream reads (`net.read`, `storage.read`, `models.read`) take no permit, so a principal's
    other callbacks never queue behind its open streams. They count against the same borrow
    bound, and against the extension's hard limit and rate.
  - Stream reads can wait indefinitely, so the reads of all principals together hold at most
    half the extension's callbacks, and one principal at most half of that (#2147). A read over
    either limit waits in a queue separate from its principal's other callbacks, and past its
    wait it is refused as `read_quota`.
  - A wait its own limits time out is refused as `principal_limit`.
- **Dominant unary pacing.** While the adaptive cap marks a principal dominant, its unary starts
  across the extension's lanes are spread over each 250 ms window. They run on virtual time
  (GCRA) at a budget of its previous window's starts plus 12.5%, never under the cap floor.
  - A window in which pacing held it back does not lower the budget, so pacing smooths and does
    not shed.
  - The adaptive in-flight cap is unchanged. Every other principal starts at once.
  - Pacing waits count as `principal_deferrals{cap="paced"}`.
- **PostgreSQL borrow rotation.** See §4 PostgreSQL.

Unit tests prove these invariants only. The 4.3 acceptance is the repeated paired ramp and
fairness protocol on the reference host, with the gate unchanged at +20%. Each change is compared
at matched heavy throughput, so simple load shedding is not counted as fairness. The heavy
principal of that protocol is a fixed-demand real heavy user (ruling 2026-12-18, §8).

Departments have no kernel entity today. The hierarchy admits an extra level between org and
principal, so a department share can be added once a directory group attribute exists. That is
a later feature, not part of capacity.

Deadlines replace fixed waits. An admission waits up to the smaller of the caller's remaining
deadline and `maxQueueWaitMs` (default 10 s; today a fixed 15 s at `lanes.ts:20`). A rejection
returns a typed `overloaded` error with `retryAfterMs`. The overall cap on waiters per extension
per replica, `maxQueued` (default 2,048, up from 32 at `lanes.ts:67`), bounds memory.

### Prewarming

- **Hot extensions** keep `minWarm` lanes per group, computed each minute as
  `ceil(p95 concurrent demand over the last 15 min / (per-lane limit × 0.7))`, floored by the
  configured `minWarmLanes` (default 0, or 1 for stream-class extensions) and capped by
  `maxLanesPerGroup`.
- **Revision cutover:** a new revision's groups prewarm to the old revision's current lane
  count before admissions move. Today the replacement starts cold.
- **Replica start:** prewarm from the deployment-wide demand record (`extension_lane_demand`,
  one row per revision, mode and org, updated each minute by every replica with `GREATEST`).
  A new replica starts with its share of the floor instead of cold-starting under traffic.
  The demand record is advisory; losing a write only means a slower warm-up.

### Configuration

All limits live under a new platform-only `extensionHost.capacity` object in
`KernelConfigSchema`, following [adding-config](../../../.agents/skills/adding-config/SKILL.md)
(env `CAPYBARA_EXTENSION_HOST__CAPACITY__…`, `hot` where the value only affects new
admissions, regenerated `docs/config.md`). Each field has a description and a default taken
from a **preset**:

| Preset | For | Max lanes per group | Node sandbox budget | Queue cap |
| --- | --- | ---: | --- | ---: |
| `dev` | Laptops, CI | 2 | 2 GiB | 64 |
| `standard` (default) | Up to 10k members | 8 | 50% of node memory | 1,024 |
| `large` | 10k to 100k members | 16 | 60% of node memory | 2,048 |

`extensionHost.capacity.preset` selects the defaults, and any field set explicitly wins. Per
extension overrides (lane class, mode, max lanes, min warm) and per org overrides (weight,
dedicated, share, concurrent upgrades) are super-admin settings stored in PostgreSQL. Read
the deployment and org rows together on each lookup. This keeps a lost Redis invalidation
from extending an old upgrade allowance. Existing connections keep their reservations.
`extension_capacity_overrides` carries
`org_id` (nullable for per-extension rows) and ships its `org_scope` RLS policy in the same
migration. Reads run inside `asPlatform("capacity overrides")`. The admin routes get Platform
operations built from their exported schemas.

An isolated call inherits only when the lookup succeeds without an applicable org
override. The scheduler waits at most 200 ms for this read, subject to the caller's
earlier deadline. A live call receives a retryable overload on timeout or storage
failure. Log the plugin and reason and count these refusals in
`capybara_isolation_capacity_override_read_failures_total` with only `plugin` and
`reason` (timeout or error). Caller cancellation and deadline expiry stay distinct.

A stored org row that fails validation refuses admission
for that extension and org, including new upgrades. Log the plugin and org without
the stored data. Count each invalid read, including admin reads, in
`capybara_isolation_invalid_org_overrides_total` by plugin only. The super admin
can replace the invalid row through the existing org capacity PATCH with explicit
weight, maxShare, maxUpgrades and dedicated mode. Record the repair in the audit
trail without copying invalid data. Returning to automatic placement still requires
the existing browser verification.

**C1 note (plan task 1.2c, #1426).** C1 ships `extensionHost.capacity` with the presets below.
By coordinator ruling, `standard` is exactly the isolated host's limits before presets existed,
so a deployment that sets nothing keeps today's behaviour. The lane and queue values of the
preset table above (max lanes per group, node budget, queue cap) arrive with C2's lane groups
and fair queuing, which revise the presets then.

| Field (C1) | `dev` | `standard` (= today) | `large` |
| --- | ---: | ---: | ---: |
| `servingLanes` per extension per replica | 2 | 4 | 8 |
| `callsPerLane` | 8 | 8 | 16 |
| `maxQueued` / `maxQueuedPerLane` | 32 / 4 | 32 / 4 | 128 / 8 |
| `maxQueueWaitMs` | 15,000 | 15,000 | 15,000 |
| `preflightsPerOrg` | 8 | 8 | 16 |
| `controlLanes` / `controlWaiters` / `controlWaitMs` | 1 / 4 / 2,000 | 1 / 4 / 2,000 | 2 / 8 / 2,000 |
| `startsPerSecond` / `controlStartsPerSecond` | 4 / 2 | 4 / 2 | 8 / 4 |
| `ingressFramesPerSecond` / `ingressBytesPerSecond` | 512 / 4 MiB | 512 / 4 MiB | 5,000 / 16 MiB |
| `idleReapMs` | 30,000 | 60,000 | 60,000 |
| `grantEpochMaxAgeMs` / `grantCacheEntries` / `grantFullRevalidationMs` | 3,000 / 1,000 / 300,000 | 3,000 / 10,000 / 300,000 | 3,000 / 50,000 / 300,000 |

`large`'s ingress total is §6.2's abuse bound for the `standard` lane class, and no higher. Until
C2 stops splitting it, that total is still divided across the extension's lanes (10 at `large`:
about 500 frames/s and 1.6 MiB/s each, against about 102 frames/s and 838 KB/s at `standard`).

## 4. Resource math

### Lanes and memory

Per-lane resident memory is 80 MiB for `standard` lanes (Node runtime plus a typical connector
SDK) and planned at 300 MiB for `stream` lanes at 200 streams. The `standard` figure is the 2.7a
measurement (2026-12-11): 73–80 MiB per sandbox, peak sandbox memory over peak sandbox count, on a
4 vCPU / 15 GiB host with Docker 26.1.3 and Linux 4.18 (userns, cgroup v2); the plan of 120 MiB
was replaced by it. `stream` lanes were not measured: the model and channel fixtures are
tool-shaped until 4.2a. A `stream` lane serves 200
concurrent model streams at about 0.5 CPU (about 4,000 coalesced frames/s, vendor SSE parsing
included). A `standard` lane serves about 40 unary invocations/s at about 0.4 CPU.

| Org size | Model lanes (`stream`) | Channel lanes (`stream`) | Connector and tool lanes (`standard`) | Other plugins (`standard`, warm floor) | Total lanes | Sandbox memory | Sandbox CPU at peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1k (2 replicas) | 2 | 2 | 2 | 6 | 12 | 1.8 GiB | 0.5 |
| 10k (4 replicas) | 4 | 2 | 4 | 12 | 22 | 3.0 GiB | 2 |
| 100k (8 workers, 3 API, 2 gateway) | 16 | 2 | 15 | 26 | 59 | 8.5 GiB | 15 |

Assumptions: model lanes = `ceil(3,000 streams / 200)`, spread as whole lanes per worker
replica (2 each on 8 workers). CPU is demand at peak (0.5 per full `stream` lane, 0.4 per full
`standard` lane, 0.05 per idle warm lane), not the sum of limits. Connector lanes = `ceil(600 invocations/s / 40)`. The warm floor is one lane per
replica for each of the about five other active plugins on the replicas that serve them, and
zero otherwise. For the reference large deployment (100k plus four 5k orgs) under `auto`, the
small orgs add about 12 dedicated lanes. A pure pool would need about 10 fewer lanes: about 0.8 GiB,
roughly 10% of the sandbox total. That saving does not justify sharing process memory by
default.

For a 40-org deployment, budget the dedicated warm floor as `orgs × hot extensions ×
replicas × minWarm` even under `auto`.

### PostgreSQL

Lanes must not hold PostgreSQL sessions each. Today every org lane starts its own gate with up
to 2 sessions (`postgres-gate.ts:8`), so 59 lanes would hold up to 118 extension sessions.

**Per-replica multiplexer** (shipped by plan task 3.1a). The per-lane gate is replaced by one
kernel-side multiplexer per replica and extension login (in the kernel process, started with the
revision's first org lane), a transaction-mode pool in the style of PgBouncer:

- Each lane gets its own Unix socket from the multiplexer in the stage directory, with the gate
  socket's name and binding. The guard binds it into the container, and the multiplexer knows which
  lane a client connection comes from.
- A client connection authenticates with a single-use lease token issued for one invocation, bound
  to its lane, org and signal. There is no lane-lifetime lease, dedicated lanes included: the
  connection serves that invocation only and closes when it ends; a token from another lane, a spent
  or expired one, or one whose invocation ended is refused.
  For a revision whose kernel-derived permission set has tables (from its migration SQL), the
  kernel issues the invocation's first token with its request frame, after admission and the grant
  (#1519): the same token, binding and lifetime. A lane holds at most 16 unused pre-issued tokens,
  counted apart from the 32 asked for; further connections ask with `db.lease`, and the child asks
  instead only when the lane refused the pre-issued token (`28000`).
- Each client transaction borrows a backend from the login's pool. Before the client's first
  message is forwarded, the multiplexer runs `DISCARD ALL` and sets the org scope
  (`capybara.org_id`, `capybara.scope`, `capybara.rls`) and the plugin's search path at session
  level, from the lease, in one pipelined round trip; a backend whose preparation fails is destroyed,
  never returned. The backend goes back to the pool when it is idle (`ReadyForQuery` `I`, no Sync
  outstanding). Setting the scope per borrow, reset by the next borrow's `DISCARD ALL`, is equivalent
  to a transaction-local `set_config(..., true)` and also covers extended-protocol implicit
  transactions, whose boundary a proxy cannot open.
- The child's driver (`isolated/child-db.ts`, kernel code; no SDK change) uses unnamed statements
  and per-invocation connections, and sets no session state. The multiplexer refuses, with an
  SQLSTATE and an actionable message, named `Parse` and portals, the function call protocol,
  `COPY`, `LISTEN`, session-level `SET` / `RESET` / `DISCARD` / SQL `PREPARE`, cursors `WITH HOLD`
  and advisory session locks (locks go through `ctx.lock`); it also refuses writes to `capybara.*`,
  a guard against mistakes and not a boundary (see the caveat below). That keeps transaction pooling
  sound.
- The pool size per login per replica is `backendsPerLogin` (presets dev 2, standard 4, large 8),
  with idle close after `backendIdleMs` (10 s). The multiplexers of one login on a replica (a
  draining revision's and its successor's) share that one budget, the successor first: a borrow it
  cannot place closes an old idle backend, and an old backend returning while the successor waits
  is closed, not pooled. A slot counts as free once its session ended. A transaction held beyond
  the login's statement timeout or idle in transaction beyond its idle timeout is cancelled by the
  multiplexer, which keeps the watchdog outside the child as the isolation design requires.
- Client input held in the kernel is also bounded per lane (64 MiB) and per multiplexer
  (256 MiB): past either, every connection of the lane (or the multiplexer) but the one with the
  most input it can complete (its partial message and open batch) stops reading until the total
  drains, so some message or batch always completes. A message must arrive whole within 30 s (or
  the idle-in-transaction timeout, if shorter) of its first byte, so a slow leader holds the
  others at most that long. That limit and the batch limit count only while the kernel reads the
  connection: a connection the kernel pauses (budget or backpressure) cannot finish its message,
  so its timers (message, batch and idle in transaction) freeze; its bytes stay within the budget,
  the backend it holds stays bounded by the unfrozen statement timer, and its invocation's lease
  still ends it. A later refinement may age the leader choice (a connection paused longer goes
  first); the largest-first rule is kept for now because it guarantees progress.
- What one child connection holds in the kernel is bounded: past 1 MiB or 256 unhandled messages
  its socket pauses (backpressure) until half is handled; an extended-protocol batch past 1024
  messages or 16 MiB before its Sync, a batch not completed by Sync or Flush within the
  idle-in-transaction timeout, or a message over 32 MiB closes the connection with a FATAL error.
  Borrows waiting for a backend are served one org at a time in turn, at most 128 per pool and 32
  per org; past that a borrow is refused (`53300`) with an actionable message.
  - Within an org, waiting borrows are also served one principal at a time in turn (revision
    2026-12-18, #1519). The principal comes from the lease, which the kernel derives from the
    invocation's admission identity and never from the child.
  - A borrow is one transaction, so the rotation happens at transaction boundaries and never
    interrupts a held transaction.
  - No broker permit is held while a borrow waits: the lease is answered before callback
    admission, and the child's transactions wait on the multiplexer socket.
- A cancelled backend goes to no other borrower until PostgreSQL closed the cancel connection
  (the cancel landed); one whose cancel is not confirmed within a second is destroyed. A backend
  left with extended-protocol messages after its last Sync (a Flush pipeline) is destroyed, never
  rolled back and pooled.
- **Upstream: a Unix socket or TCP with TLS** (plan task 3.1d). With
  `extensionHost.isolation.postgresSocket` set, the multiplexer logs in through that socket.
  Without it (managed PostgreSQL such as RDS or Cloud SQL, Kubernetes without a node socket
  forwarder), it connects over TCP to the host and port of the dedicated login's URL, which is
  built from `db.url` and keeps its query string: one configuration source for the kernel's pools
  and the multiplexer. TCP always sends the SSLRequest first and continues only on `S`, then runs
  TLS with full verification: `sslmode=verify-full` on the URL, `sslrootcert` as the CA bundle
  (Node's default bundle without it) and the host name checked (SNI and the certificate's names,
  or its IP names for an address). Any other `sslmode`, an unreadable `sslrootcert`, an `N`
  answer, bytes after the `S`, or a certificate that does not verify refuses: the configuration
  ones refuse the isolated start (and fail the readiness check `postgres_socket`, its stored name
  kept), the server ones refuse the login (`upstream_tls_refused`, a network failure stays
  `upstream_failed`). Plain TCP is only for a loopback host under `net.allowInsecureLoopback`,
  which production configurations refuse. Logins, cancel requests (a new connection, the
  SSLRequest and the TLS handshake, then the CancelRequest: the backend key never crosses in
  clear), the credential's recovery probes and the start's database verification all share one
  transport. The login budget key is the target's identity (`socket:<path>` or
  `tcp:<host>:<port>`) with the database and login; lane sockets keep `.pg-<sandbox>.<port>` with
  the target's port, and children always reach the multiplexer through them. TLS adds no session:
  the connection budget below is unchanged.
- **Non-goal: SCRAM channel binding.** Over TLS, `SCRAM-SHA-256-PLUS` with `tls-server-end-point`
  would become possible, but the multiplexer keeps SCRAM without channel binding and refuses a
  server that offers only the `-PLUS` mechanism. Full certificate verification already binds the
  session to the server; evaluate channel binding if a need appears.

Connection budget for the reference large deployment, assuming 8 plugins with database access:
13 replicas × 8 logins × 8 = 832 backends at the ceiling. Most logins idle to 0 to 2 backends,
so the steady state is about 150. Set each login's `CONNECTION LIMIT` to
`replicas × backendsPerLogin + 3` (migration, relay and a credential rotation's recovery probe,
which ends before the new login but may still be counted while its backend exits). The deployment's `max_connections` is
then sized as the kernel pools (`db.poolMax` 10 per replica at `schema.ts:475`, plus role pools)
plus that sum. A PgBouncer in front of PostgreSQL stays optional and transparent. Model
providers and channels usually declare no database access and consume no backends.

The isolation design's caveat holds in both modes: an extension login owns its schema and can
change its own policies, so same-extension tenant rows get a backstop against mistakes, not
against a malicious schema owner.

### Redis

Isolation adds very little per call: lane demand records (in PostgreSQL, not Redis), a pub/sub channel for capacity and grant hints,
and per-replica metering flushes (§7). Broker `kv`, `bus`, `queue` and `lock` calls make the
same Redis calls as in process. At the reference load that is roughly 1,800 broker callbacks/s,
of which about half touch Redis, well within one Valkey primary.

### Engine and nodes

**One dedicated Engine and one guard per node**, shared by the kernel pods on that node. In
Kubernetes that is a DaemonSet (rootless Docker or user-namespace-remapped Docker with cgroup v2)
on nodes labelled for kernel workloads, and the kernel pods mount only the guard's socket and
their own stage directory. In Compose it is today's `extension-engine-proxy` profile.

Guard changes:

| Limit | Today | Change |
| --- | --- | --- |
| Concurrent launches | 2 (`engine-proxy.ts:29`) | `maxConcurrentLaunches`, default 8, plus a fair share per owner (supervisor incarnation) so one pod's prewarm cannot block another pod's cold start |
| Vaults (live sandboxes) | 256 (`engine-vaults.ts:12`) | `maxSandboxes`, default `floor(node sandbox budget / 192 MiB)`, enforced per node. Each owner has a guaranteed floor of `maxSandboxes / owners`, and the rest is first come |
| Resources per sandbox | Fixed 192 MiB / 0.5 CPU (`engine-policy.ts:25-26`) | From the lane class within a guard-configured ceiling. The guard still builds the create request itself; the kernel only names the class |
| Node budget | None | The guard reports used and free sandbox memory. The kernel's scale-up checks it and refuses to start beyond it |

Sharding is by node: a pod only talks to its node's guard, so there is no cross-node Engine
state. A node failure loses its pods' lanes together with the pods, and the remaining replicas
take the traffic through ordinary load balancing.

## 5. Multi-replica behaviour

- **Load spreading.** Load balancing stays as it is: requests reach API replicas through the
  ingress, runs reach workers through BullMQ, and inbound events reach gateways through their
  leases. Lane groups are replica-local and scale with what each replica receives. No
  invocation is forwarded between replicas.
- **Stickiness.** Unary calls are not sticky. A stream (model delta stream, channel connection,
  credit-framed body) is pinned to its lane for its lifetime. A connector session handle
  (`open` → `callTool` → `close`) encodes its lane and is pinned to it. A channel connection
  stays with the gateway replica holding its lease, and its lane runs on that replica. Losing
  a lane ends its pinned work with a typed error. Connectors then reopen under the existing
  single `onUnauthorized`-style retry rules, channels reconnect under the lease, and a model
  stream is a provider failure with no RPC-level replay.
- **Grant cache: required change to `authorization.ts`.** See "Required change: grant epoch"
  above. In addition, the cache becomes a per-replica LRU keyed by extension instance and org with
  capacity `grantCacheEntries` (default 10,000, about 2 MiB), replacing the 128-org cap per
  instance. Cold reads stay coalesced per key, as today.
- **Revocation fan-out.** One hint per revocation. Each replica scans only its own lane groups
  (tens of lanes) and fences the affected invocations and multiplexer leases. Revoking an org stops its own
  lanes. Revoking or replacing a revision retires all its groups.
  The cost is O(replicas) messages and O(local lanes) work, independent of member count.
- **Rolling upgrades.** A draining replica stops admissions, lets unary calls and streams finish
  within `extensionHost.drainSeconds` (default 30, `schema.ts:597`), then cancels the rest with a
  typed `draining` error. Upgrades add a replica before removing one, and the new replica
  prewarms from the demand record before it reports ready, so capacity never dips.
  Kernel-to-child protocol versions are pinned per image, so no version mix exists inside a
  replica.
- **Revision drains.** Covered in §3: the new revision prewarms to the old revision's lane count,
  admissions switch on the generation fence, and old lanes drain with the same budget.

## 6. Hot paths

Today's measured warm overhead (+7 to 8.5 ms) is roughly 300 times the transport floor, so the
fixes target what surrounds the IPC:

1. **A private Unix socket per lane instead of Docker attach.** RPC frames currently travel
   kernel → HAProxy → guard → `dockerd` → container stdio (`sandbox.ts:173-181`, `:430`). Bind a
   per-lane socket from the stage directory, as the PostgreSQL gate socket already is, and keep
   attach only for start, stderr and exit. The guard's bind rules do not change.
2. **Remove the per-lane frame budget as a throttle.** The 102 frames/s per lane
   (`lanes.ts:65-66`) caps a lane at about 25 unary calls/s, and at about 5 model streams. Keep
   the abuse bound, but size it by lane class (`standard`: 5,000 frames/s and 16 MiB/s;
   `stream`: 20,000 frames/s and 64 MiB/s) and charge it per extension per replica, not as a
   split of a fixed total.
3. **Config by version.** The caller already resolves effective config once. Send it to a lane
   once per `(org, configVersion)`, then pass only the version in each invocation. The child
   keeps a bounded map, and a dedicated lane holds one org's entries. Callbacks reuse the
   invocation's resolved config; nothing re-resolves on the callback path (today the adapter
   still does when a callback arrives without config). Each new resolution checks the org copy revision in
   PostgreSQL. A changed effective config gets a different lane fingerprint.
4. **Grant check stays cached** (§5). A warm grant hit requires no per-call PostgreSQL read.
   Capacity and org copy lookups have separate indexed reads. Include them in load tests.
5. **Model streaming.** Coalesce deltas in the child into one frame per 16 ms or 8 KiB,
   flushing early at tool-call boundaries and on the terminal frame. Grant credit in batches
   (64 KiB and 64 events, renewed at half use) rather than per frame. Keep ordering, usage and
   the terminal status lossless, as the isolation design requires.
6. **High-QPS tools.** Pipeline up to the per-lane unary limit. Parse each frame once on the
   kernel side (header plus body, no second canonicalization on the hot path). Send bytes in
   binary frames.
7. **Payload limits** stay as #1373 states: Control frames up to 256 KiB (`rpc.ts:70`), larger
   payloads as credit streams or kernel handles. The RPC in-flight limit (`rpc.ts:71`, 32)
   becomes the lane class's unary plus stream limits.

If after these changes the platform-following warm path misses its hardware-derived expectation
(§1, ruled 2026-12-19; 8 ms is the 4 vCPU reference value) below the §1 planning load on the
reference hardware (the §8 `capacity` run's sustainable load falls short of it), the profile from
that run decides the next step. Any change to the formula, the inventory or a pin needs a
coordinator ruling recorded in the ledger; changing the principle (expectations derived from the
hardware, no fixed milliseconds) needs a maintainer ruling.

## 7. Observability

Metrics are labelled by `plugin`, `revision`, `lane_class`, `mode` and `role`. Per-org labels are
emitted only for orgs above `metrics.orgLabelMinMembers` (default 1,000), which bounds
cardinality to the few large orgs, and the rest roll up into `org="other"`.

| Metric | Type |
| --- | --- |
| `capybara_isolation_queue_seconds` | Histogram, per fairness level |
| `capybara_isolation_call_overhead_seconds` | Histogram: isolated minus handler time, warm or cold |
| `capybara_isolation_lanes` | Gauge: starting, warm, busy, draining |
| `capybara_isolation_lane_utilization` | Gauge per group |
| `capybara_isolation_lane_starts_total`, `_start_seconds` | Counter and histogram, by reason (demand, prewarm, cutover, crash) |
| `capybara_isolation_cold_wait_total` | Counter: calls that waited on a lane start |
| `capybara_isolation_rejections_total` | Counter by reason (overloaded, principal cap, org share, node budget, deadline) |
| `capybara_isolation_streams`, `_stream_frames_total`, `_credit_wait_seconds` | Gauges and counters |
| `capybara_isolation_pg_backends`, `_pg_wait_seconds`, `_pg_cancelled_total` | Multiplexer |
| `capybara_isolation_node_sandbox_bytes` | Gauge: used and budget, from the guard |
| `capybara_isolation_grant_epoch_lag_seconds` | Gauge |

C1 note: until C2's child protocol change lets the child report its handler time,
`capybara_isolation_call_overhead_seconds` measures the kernel-side time of a call before its
frame reaches the lane (config, grant check, admission and lane start), not the full isolated
minus handler time. The load harness keeps measuring the full added overhead across its arms. C1
also counts lane exits by reason (`capybara_isolation_lane_exits_total`: normal, idle reap,
crash, killed) and failed lane starts (`capybara_isolation_lane_start_failures_total`, with a
guard capacity refusal as its own reason that is not a crash).

Alerts, shipped as examples in `docs/deploy`: added warm p95 above 8 ms (the 4 vCPU reference
value; set it from the host's calibration) for 10 min; cold-wait
ratio above 0.1% for 10 min; any rejection with reason `overloaded` or `node budget` sustained
for 5 min; a group at `maxLanesPerGroup` with queue time above 1 s; a node above 90% of its
sandbox budget; grant epoch lag above 3 s.

**Usage counters.** The scheduler already measures invocations, busy lane-seconds, stream
frames, broker callbacks by family and egress bytes per `(org, plugin)`. Each replica flushes
these counts every 10 s into `extension_usage` (hourly buckets, upserted with increments). They
feed per-org saturation views in the admin console, and they are the hook a later chargeback or
billing feature consumes. Model and storage usage already have their own records
(`model_usage`, storage accounting) and are not duplicated. A crash loses at most one replica's
unflushed 10 s, which is acceptable because these are capacity and usage-trend counters, not a
ledger. Anything that needs exactness reads the per-call records.

## 8. Acceptance: load harness

A harness in `packages/testing` (`isolation-load`) drives real kernel replicas with the real
supervisor, guard and multiplexer and three fixture plugins:

- a **model provider**: `model-fake` against `startFakeModelServer`, with configurable token
  rate and stream length;
- a **channel**: a fixture channel against `startFakeChannelServer`, inbound events at the
  model rate plus streaming card updates;
- a **connector**: a fixture connector against `startFakeMcpServer`, with database use through
  the multiplexer and broker kv and net callbacks.

Synthetic orgs follow the §1 load model, with a Zipf distribution of activity over members (a
few heavy users and automations). Every run reports p50, p95 and p99 added overhead against an
in-process control arm with identical config work, cold-wait ratio, rejections, lane counts,
memory, CPU and PostgreSQL backends.

Capacity is derived from hardware, not asserted on one box. A run states its reference hardware:
the kernel and sandbox node class (**reference class: 4 vCPU / 16 GiB**, the class of a typical
production host; a host within 10% of either figure counts), the PostgreSQL and Redis hosts and
their sizes, the kernel, image and supervisor versions, and the host's CPU weight layout. A
smaller host (for example 4 vCPU /
7 GiB) serves the `ci` profile and self-tests only; a larger one records its own row in the
sizing table and never replaces the reference row.

The host description also names the resident host agents that share the node's CPUs. The 4.3
reference hosts run the cloud provider's security and monitoring agents (Alibaba Cloud
`AliYunDun` / `AliYunDunMonito` and `argusagent`), as the production hosts do. In the #1519
scheduler trace (2026-12-18) they preempted kernel threads for about 0.9 s over a 31-minute run.
They are part of the real environment: a formal run keeps them running and records them, and
never stops them to improve a result (coordinator ruling 2026-12-18, #1519).

The agents' cgroups (`aegis`, `aegisMonitor`, `aegisRtap0`, `aegisRtap1`) sit at the cgroup root
with `cpu.weight` 100 each, beside `system.slice` (100), which held all of Capybara: kernel, both
Docker Engines, PostgreSQL, Redis and every lane at 100 each. So each agent competed as an equal of
the whole stack, and dozens of lanes outweighed the kernel. Formal runs and production therefore
use one CPU weight layout, set up by `docker/isolation-host/setup.sh engine` (its README, "CPU
weights"; coordinator-approved, #1519): `capybara.slice` at the root with `CPUWeight=1000`, and
inside it `capybara-kernel.slice` (400; the kernel, the dedicated Engine's dockerd, the guard and HAProxy, and the harness with its
replicas in a formal run), `capybara-data.slice` (400; PostgreSQL and Redis on the host) and
`capybara-lanes.slice` (100; every lane, the dedicated Engine's `cgroup-parent`). The agents'
groups, `docker.service` and `containerd.service` keep their weights and caps, and per-lane
`cpu.max` quotas are unchanged. A `--reference-host` run refuses to start outside
`capybara-kernel.slice` or with other weights, and the formal run records the weights it ran
under: the harness's cgroup and the `cpu.weight` of every top-level group (the agents' included)
and of the Capybara slices, in the capacity report's host description. The report also records,
over the run, `system.slice`'s CPU pressure (the host containerd and the container shims stay
there; the dedicated Engine's dockerd runs in `capybara-kernel.slice`) and the lanes slice's
`cpu.stat` (usage and throttling), so the lanes' floor of 1/9 of Capybara's share when the kernel
and data slices both saturate is measured before these weights become shipped defaults.

| Profile | Where | Scale | Pass |
| --- | --- | --- | --- |
| `ci` | Linux runners with the isolation profile, on PRs touching `extensions/isolated` and nightly on `main` | 2 replicas, 1k-member org plus one heavy principal, 5 min | Warm and cold p95 within the runner's calibrated expectation (§1), zero rejections, the heavy principal's queue time does not raise other members' p95 by more than 20%, revocation within 5 s on the sibling replica. Misses are advisory benchmark alerts, as ruled 2026-12-04 |
| `capacity` | Manual workflow, one replica on one reference-class host | Ramp mode: load rises in steps (each held 5 min at steady state, then a 3% burst step) per workload mix until a §1 budget (a latency expectation or a hard gate) is missed or a step is `invalid: host saturated` (§1); the last step that meets every budget is the sustainable load | Records, per mix: sustainable concurrent isolated calls and streams, invocations/s and callbacks/s, lane count, memory per lane and per node, kernel CPU, PostgreSQL backends, and the members that load maps to under the §1 model (sustainable concurrent runs ÷ 2% steady, ÷ 3% burst; the smaller is the rating). Lanes and memory per lane within 20% of §4, or §4 is updated with the measured figures in the same PR. Zero `overloaded` rejections at the sustainable load |
| `scale` | Manual workflow, N replicas on N reference-class hosts, N = 2 and 3 | The same ramp for the reference mix, across the replicas; 30 min steady at the sustainable load plus a burst; a rolling upgrade and a revision cutover during the run | Sustainable load ≥ 0.8 × N × the `capacity` result for that mix. At that load: revocation ≤ 5 s after commit on every replica, the grant epoch fence holds through an epoch outage (refusals and fences within 5 s, recovery after), fair queuing holds (a heavy principal or org raises others' p95 by at most 20%), every §1 latency budget holds, zero `overloaded` rejections |


**4.3b as a reference round (maintainer ruling 2026-12-19).** "不需要这么严谨，大概有个参考值，
不报错，能基本流畅，就可以了": 4.3b is no longer the `scale` row's ramp and gate. It is one round
on two reference-class hosts, one replica each, at N = 500 members per replica (the level 4.3a
measured smooth at 87d334e26, S = 563). The round runs N for 10 min, then 2N for 10 min and back
to N for 10 min on the same stack (`packages/testing/src/isolation-load/scale-reference.ts`).
Fairness is not part of it (coordinator ruling; the org slug collision that failed the first
attempt's fairness step is fixed in the harness). It reports errors and rejections,
`overloaded` refusals, hung calls (deadlines, or aborts outside a fence), latency p50 / p95 / p99
per phase, the recovery after 2N minute by minute, and CPU and memory. The coordinator reads it as
"no errors, basically smooth, does not collapse at 2×". There are no seals, manifest or admission
replay, and no rolling upgrade or cutover. Revocation is not drilled in this round. Under load it
is bounded by the 5 s fail-closed grant epoch whatever the load
(`packages/testing/test/isolation-revocation-step.container.test.ts`, "refuses the sibling
replica's next call within the epoch after a revocation").

**Fairness on shared runners (maintainer decision 2026-12-08).** The `ci` profile's 20% member
rise assumes the host is within capacity. #1689 showed that on a CI runner the in-process control
arm itself can rise by more than 100%, because both replicas, the driver and the fake upstreams
shared one Node event loop. Two rules follow:
- **Topology.** Every profile runs each kernel replica in its own process and the fake upstreams in
  a separate process. Each process reports its event-loop delay (`monitorEventLoopDelay`) and CPU.
- **Reading the fairness budget on `ci`.**
  - A run whose control arm rises by more than 20% marks the absolute fairness budget line
    "invalid: host/harness saturated" instead of a miss.
  - The gate is the isolated rise minus the control rise, at most 20 percentage points on two
    consecutive runs. It is reported as PASS or MISS in every run, including a run whose control
    rise exceeds 20% (coordinator decision 2026-12-08).
  - The fair-queue wait and the reservation-to-send time each add at most 1 ms (or 20% of the
    baseline, whichever is larger) to the members' p95.
  - The absolute 20% rise is measured on reference-class hardware at sustainable load: recorded by
    the step 2 baseline, and a hard gate in the `scale` run (4.3b).

**Fairness heavy principal: a fixed-demand real heavy user (maintainer ruling 2026-12-18,
#1519).** In the 4.3 fairness phase (`capacity` and `scale`), the heavy principal is a real heavy
user. It sends connector calls at a fixed demand: 50 calls/s by default, set per business scenario
with `--heavy-rate`. It is no longer a closed loop of 12 concurrent back-to-back calls.
- **Unchanged.** The +20% member rise gate, and its precondition that the in-process control arm
  rises by at most 20% (otherwise the run is invalid, never a pass).
- **Configuration.** The `capacity` profile carries the demand as `load.heavy.fairnessRate` (50).
  The concurrency of 12 stays the heavy principal's in-flight cap. Both fairness runs (adaptive cap
  on and off) use the demand, never a ramp step. The report states the demand, and flags a
  comparison whose control rose over 20% as invalid. Fairness runs at its fixed demand whether
  or not a step is sustainable (coordinator ruling on the 4.3a gate round, 2026-12-19): at the
  sustainable step's member count, or at the ramp's start step when no step is sustainable (the
  smallest org the mix was driven at), and the report says which.
- **Functional gates in `capacity`** (coordinator ruling on the 4.3a gate round, 2026-12-19). The
  profile adds a short two-replica revocation step on the same host after the ramp (the §8 `ci`
  check: a revocation committed on one replica refuses the next isolated call on the other within
  5 s). A formal round never skips it: a skipped, failed or late revocation step and a fairness
  phase that did not run or went over its budget fail the formal round, and the report's
  "Functional gates" section says so.
- **Why.** The closed loop measures host saturation, not fairness.
  - On the reference host (load2, frozen at db1ac64cb, defaults), the closed loop raised the
    in-process control by 39.33%, so that run was invalid. The isolated rise was 54.56%.
  - Every isolated stage grew together, PostgreSQL prelude and execution and Redis about ×2,
    while backend wait and callback admission did not grow.
  - The same commit at a fixed 50/s gave a valid control (−24.89%) and an isolated rise of −5.28%.
    Every isolated stage stayed flat: backend wait 0.012→0.006 ms, prelude 0.48→0.55 ms,
    execution 0.43→0.57 ms, Redis 0.48→0.58 ms.
  - Evidence: `capybara-ops/plans/4.3-post2114/retest-20261218` (closed loop) and its `fixed/`
    (50/s).
- **What it does not cover.** The closed loop remains available only as a host-saturation
  diagnostic, never a fairness verdict. The warm p99 budget is unaffected by this ruling, and the
  formal 4.3a run waits until warm p99 is resolved.

**Warm p99 needs 1000 samples per budget window (maintainer ruling 2026-12-18, #1519).** A budget window judges its warm p99 only on at least 1000 isolated warm
member samples. Below that the budget is no data, judged a miss, as the cold p99 already is below
100 cold samples. The judged limit is the window's expectation (§1, since 2026-12-19); 10 ms is the
reference value.
- **Why.** The formal 4.3a run on load2 (frozen at 2c4773d23) missed only the burst window's warm
  p99, at 10.59 ms. That window lasts 1 min, so it held 170 isolated warm samples, and its p99 was
  in effect its second largest sample. The steady window's 5 min held 639. Four runs at the same
  load gave warm p99 between 9.08 and 13.97 ms.
- **How a step reaches it.** A `capacity` step lengthens each window to plan 1100 warm samples at
  its offered connector rate, a 10% margin over the floor. It never shortens a window below the
  ramp's. Longer windows were chosen over several merged bursts: samples arrive at the offered rate
  either way, and one window needs no extra ramp-up or transitions.
- **Cost.** At 500 members (reference mix) the steady window grows from 5 to about 9.2 min and the
  burst window from 1 to about 6.1 min. A step then takes about 35 min instead of 13 for both arms.
  Larger steps offer more calls and need less. A ramp starting far below 500 members pays more:
  about 46 min steady at 100 members. Fairness phases judge p95 and are unchanged.
- **Same load, more samples.** A lengthened step keeps the ramp windows' cold probe rate: its cold
  bursts grow with its length, and never fall below what its shorter window needs for 100 cold
  samples. The floor holds in both arms, since the budget is an added p99, and every warm p99 row
  states both arms' sample counts.

The workload mixes are the §1 ratios (the reference mix) plus three skewed mixes: model-stream
heavy (×3 streams), channel heavy (×3 inbound and sends) and connector heavy (×3 tool invocations
and callbacks). Every run reports p50, p95 and p99 added overhead against the in-process control
arm, as above.

**Sizing table.** The deliverable of `capacity` and `scale` is a table in
`docs/deploy/isolation-capacity.md`: per workload mix on the reference class, members per vCPU and
per GiB of the kernel and sandbox node, the sustainable concurrent calls and lanes behind them,
the measured scaling ratio for N = 2 and 3, and the PostgreSQL and Redis sizes the run used. A
deployment is sized from it: the members of each org under its expected mix, summed, divided by
the members per reference host (taking the tighter of CPU and memory), rounded up, plus one host
of headroom; the scaling ratio is applied for more than one host. The reference large deployment
(one 100k org plus four 5k orgs) and a 4 × 5k deployment are worked examples in that document
("N hosts of class X"). A literal run at 100k members is optional: it is done only when a customer
needs that size and provides the environment, and its result is added to the table as a
validation row.

**Gate (D4, amended 2026-12-05):** #1373 step 4 (moving model and channel providers to isolation)
requires passing `capacity` and `scale` runs on the release candidate on reference-class hardware,
with the sizing table published, attached to the release PR. The `ci` profile protects against
regressions afterwards.

## 9. Roadmap

This slots into #1373's roadmap. Capacity work lands before or with step 4.

**Ramp profiles moved to step 2 (2026-12-08).** The maintainer confirmed on 2026-12-08 that the
architecture must serve high concurrency on multiple replicas. The ramp is the measurement that
shows whether it does, so it runs as soon as C2 lands rather than after step 3: the `capacity` and
`scale` profiles are built at the end of step 2 and run once on reference-class hardware against
`main`. That baseline is advisory, not the D4 gate. A budget miss or a scaling ratio below 0.8 is
fixed (or scheduled with an owner) before step 3 starts. Until the model and channel codecs land
in step 4, the model- and channel-heavy mixes drive the harness's tool-shaped fixtures; the D4
gate reruns every mix on the release candidate with the codecs, C3 and C4 in place.

| Order | Capacity deliverable | #1373 step |
| --- | --- | --- |
| C1 | **Required:** the grant epoch in `authorization.ts`, replacing the 60 s TTL so revocation meets #1373's 5 s bound, with its dual-replica test. Also `extensionHost.capacity` config and presets, metrics, usage counters, and the `ci` harness profile with today's limits as its baseline | With step 1 |
| C2 | Lane groups with role per invocation, lane classes, hierarchical fair queuing, scale up and down, prewarm and demand record, per-lane Unix socket transport, class-sized frame budgets, config by version. At the end of step 2: the `capacity` and `scale` harness profiles (ramp mode) and a first, advisory baseline run of both (moved from C4 on 2026-12-08) | Before step 2 (codecs make more traffic isolated); profiles and baseline at its end |
| C3 | PostgreSQL multiplexer replacing per-lane gates, guard per node with configurable launches, sandboxes and node budget, Kubernetes DaemonSet and Compose docs | Before step 3 (connectors and HTTP surfaces) |
| C4 | Stream coalescing and batched credit, dedicated per-org groups under `auto`, the passing `capacity` and `scale` runs on the release candidate and the sizing table | Gate for step 4 |

## Future SaaS profile

Capybara targets self-hosted enterprise deployments, and #1373 has no deployment profile setting.
A multi-tenant SaaS offering is a future possibility only. This spec does no SaaS sizing and
schedules no SaaS work, but it must not preclude:

- dedicated per-org processes for org-provided or org-owned code, with no shared
  deployment or registration lane across tenants (§2 already never pools org-owned revisions
  and keys groups by org);
- per-org quotas on call rate, concurrency, lanes, memory and CPU share and queue share (the
  §3 fair-queue weights, caps and super-admin per-org overrides are the extension points);
- metering hooks (the §7 usage counters).

A SaaS deployment also needs separate storage principals for tenant data written by shared
org-owned code. The isolation design leaves that out of scope, and it remains a prerequisite
for any SaaS work.

## Maintainer decisions, 2026-12-04

All four open questions were resolved by accepting the recommendations.

1. **D1 lane model:** `auto` always uses dedicated per-org groups. Pooling is deferred
   pending redesign (§2, amended 2026-12-13).
2. **D2 placement:** replica-local lane groups with one dedicated Engine and guard per node,
   shared by the kernel pods on that node (a DaemonSet in Kubernetes). No separate lane-hosting
   kernel role (§4, §5).
3. **D3 targets:** the §1 load model (2% steady and 3% burst concurrent runs of members, 0.2
   isolated tool calls per run per second) and the budgets: added warm p95 ≤ 8 ms and cold-grant
   p95 ≤ 40 ms (amended 2026-12-15 from 5 ms and 20 ms), p99 ≤ 10 ms warm and ≤ 40 ms cold, lane
   cold start p95 ≤ 1.5 s (p99 ≤ 3 s), and at most 0.1% of a hot extension's invocations waiting on
   a lane cold start (§1). Since 2026-12-19 the millisecond figures are 4 vCPU reference values and
   the latency verdict is the hardware-derived expectation (§1).
4. **D4 gate:** derived from hardware (amended 2026-12-05; the original gate was a literal
   `full` run of one 100k org plus four 5k orgs on one deployment). The hard gate for #1373 step 4
   is (1) a `capacity` run on reference-class hardware (4 vCPU / 16 GiB) that ramps each workload
   mix until a §1 budget is missed and records the sustainable load, lanes, memory per lane and
   the members it maps to, published as a sizing table; and (2) a `scale` run on 2 and 3 such hosts
   showing sustainable load ≥ 0.8 × N of the single-node result, with revocation ≤ 5 s, the epoch
   fence and fair queuing holding at that load. Large deployments (100k, 4 × 5k) are then sized
   from the table; a literal 100k run is optional, only when a customer needs it and provides the
   environment. Misses in the `ci` profile stay advisory benchmark alerts, as ruled earlier on
   2026-12-04 (§8).

## AGENTS.md rules touched

- **Multi-replica discipline:** lane groups, fair-queue state and the grant cache are
  replica-local caches of authority and capacity, never the source of truth. The grant epoch,
  read from PostgreSQL every second and failing closed when stale, replaces the 60 s grant TTL
  in `authorization.ts`, so the five-second revocation bound holds with a missed notification. The lane demand record
  and capacity overrides live in PostgreSQL. The demand record is written with `GREATEST`
  upserts and is advisory.
- **Config:** a new platform-only `extensionHost.capacity` object with presets, plus super-admin
  per-extension and per-org overrides in PostgreSQL. Invalid deployment settings retain
  their existing fallback. Malformed org rows refuse the affected admission as described
  in §3. They do not prevent startup.
- **Migrations:** `extension_grant_epoch` (deployment-wide, no `org_id`), `extension_capacity_overrides`,
  `extension_lane_demand` and `extension_usage`.
  The tables with `org_id` ship their `org_scope` RLS policy in the same migration.
- **Extensions:** isolated revisions run in lane groups keyed by revision, mode and org.
  Extension database access goes through the
  kernel multiplexer with unnamed statements and no session state.
- **Platform tool:** the capacity override routes get Platform operations built from their
  shared schemas.
- **Tests:** the `isolation-load` harness joins the container portfolio list in the same change
  (`ci` profile); the `capacity` and `scale` profiles are manual workflows.
- **Before 0.1.0:** the per-lane gate, the fixed constants and the attach transport are replaced
  directly, with no compatibility path.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
