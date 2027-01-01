# isolation-load

The acceptance harness of the [isolation capacity design](../../../../docs/superpowers/specs/2026-12-04-isolation-capacity-design.md)
(§8). It drives real kernel replicas through the real isolated host (supervisor, Engine guard and
today's per-lane PostgreSQL gate) and compares each value with the D3 budgets. Plan task 1.1d
built the `ci` profile. Task 2.7a added the `capacity` ramp and 4.1f added `scale`.

Both arms use the same `extensionHost.capacity` (plan task 1.2c). The harness selects the
`standard` lane class explicitly and leaves the preset unchanged.
`--capacity` passes a preset or explicit fields to compare.

## Running it

```sh
pnpm --filter @capybara-hq/testing isolation-load --profile ci --out /tmp/il
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--profile` | `ci` | `ci`, `smoke` (correctness only), [capacity](#capacity-ramp) or [scale](../../../../docs/deploy/isolation-capacity.md) |
| `--duration` | profile (`ci`: 5m) | Steady window per arm, e.g. `60s` for a control-only smoke run |
| `--warmup` | profile (`ci`: 15s) | Warm-up per arm, supplies the control connector baseline |
| `--cold-bursts` | profile (`ci`: 40) | Cold-grant probe bursts per arm |
| `--out` | a new temp directory | Where `report.json`, `report.md`, `samples-<arm>.jsonl` and `logs/` go |
| `--seed` | 1 | Seed of the schedule and the Zipf draws |
| `--control-only` | off | Run only the in-process arm, for harness work on hosts without the isolation profile |
| `--capacity` | `{"laneClass":"standard"}` | `extensionHost.capacity` of both arms as JSON, e.g. `'{"preset":"large"}'` or `'{"servingLanes":8,"callsPerLane":16}'`; the report names the config and the limits it resolved to |

A run takes about twice the steady duration plus start-up: the in-process control arm runs first,
then the isolated arm runs on fresh replicas with the same schedule.

Exit status: `0` when the run completed (whatever the budgets say) or was skipped, `1` when the
harness failed to produce data (setup failure, crash, an arm with no successful call, missing or failed steady model calls, or insufficient pre-heavy samples), `2` on a
usage error. Budget misses are advisory (ruled 2026-12-04). The self-test is
`packages/testing/test/isolation-load.container.test.ts` (testing-container project); with
`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1` (set in CI) a missing isolation profile fails it with the
probe's reason instead of skipping.

The driver runs in the parent. Every arm starts each kernel replica in its own Node process.
One more Node process serves the fake model, channel and MCP endpoints for both arms. Each process
records phase CPU and event-loop delay in its own clocks. `report.json` and `report.md` include the
driver, upstream and replica PIDs and the warmup, baseline and heavy phase measurements.
Kernel resource totals cover the replicas.

The sample's member latency starts after receipt in the replica and ends when its handler settles,
using the replica's monotonic clock. Dispatch ends at handler entry for the tool and model, and at the replica's inbound callback for channel events.
First delta uses two replica timestamps, acceptance and consumer delivery. The driver records separate send and receive
timestamps and a round trip for traffic classification. The process table reports the p95 of
round trip minus replica latency for successful warm member connector calls, per replica and
phase. The difference includes inbound scheduling and both directions of IPC. The fairness
budgets use replica-local latency.

Rejected IPC requests identify the worker role and pending method from the parent.
If the channel was already closed, the first cause is reported as `connect_rejected`,
`connect_returned` or `shutdown`. These diagnostics omit request arguments.

A child exit, IPC failure or timeout fails the harness. Shutdown operates on owned child handles,
and every child can clean itself up if its IPC parent is gone. The Engine guard also closes the
lane's Docker attach when its replica disappears. The sandbox supervisor terminates its worker
on stdin EOF, and Docker removes the container. Startup, request and shutdown limits are 120 s,
65 s and 15 s respectively. Logs are keyed by process role, arm and replica.

## Upstream comparison

`--split-heavy-upstream` runs heavy connector calls against a separate fake MCP process.
Member and cold-probe traffic keeps using the shared fake MCP process. The two MCP endpoints
use the same fixture behavior. Both modes produce the same offered workload. The report
names the topology and records checkout and main-base SHAs when a Git checkout is available.

To compare the modes on the same runner, dispatch the isolation-load workflow with
`comparison_order` set to `shared-first` or `split-first`. Each dispatch builds the runtime
once and writes both profiles to separate artifact directories. A regular CI run uses the
shared upstream.

`comparison_order: repeat` runs the shared profile twice in one job, writing to `shared` and
`repeat`; `repeat3` adds a third run in `repeat3`. The runs share a runner, so an acceptance over
several runs on one host (plan 2.2i: the median of three) does not mix runner noise between them.

`--diagnostics` adds fixture timing, MCP request observations and sparse service and CPU
probes. Use the workflow's `diagnostics` input for a paired diagnostic comparison. Repeat
the pair in opposite order and make a matched run from the same commit with diagnostics
off to estimate measurement overhead. The Markdown report records the mode and SHAs.
Artifacts include raw member calls, MCP visits and resource observations when available.

With diagnostics on, traced calls also ask their child for its event-loop stall and GC pause
(`kernelTiming.childPause`, #1519). Build the runtime image from the same commit as the kernel:
a child from an older image refuses the invoke frame's `diagnostics` field, so every traced call
fails instead of only losing its pauses.

Traced calls also split the `ctx.net.fetch` path (`kernelTiming.net`, #1519), summed over the
call's fetches:
- `fetchAdmissionMs` is the `net.fetch` frame's wait for callback admission;
- `fetchWaitMs` is the time from admission until the broker handler starts;
- `policyMs` covers the broker's egress policy and the destination authorization in `ctx.net`;
- `lookupMs` is the egress check: URL rules, proxy decision and address resolution, with
  `lookups` real DNS resolutions;
- `dispatchMs` is the client checkout until undici writes the request on a socket;
- `connects` and `reused` count new and reused upstream sockets, and `connectMs` is the TCP and
  TLS time of the new ones, included in `dispatchMs`;
- `headersMs` runs from the request written to the response headers, including the upstream's
  own time;
- `replyMs` runs from the headers to the callback settled;
- `bodyReads`, `bodyReadAdmissionMs` and `bodyReadMs` are the `net.read` callbacks that deliver
  the body to the child, one chunk each.

A socket counts on the fetch in whose async context undici opened it. Proxied connections
are not timed.

The driver stamps send and receive, the replica stamps acceptance and completion, and the
fixture stamps its own operation spans. Fake MCP service time begins at its HTTP callback
and ends when the response finishes. Only the per-call ID and request metadata enter its
artifact. The report uses that ID to count observed HTTP requests. Redis PING and PostgreSQL
SELECT 1 are separate client probes from each replica. Fixture KV and SQL spans include
broker and connection costs on their actual paths. PostgreSQL wait events are sampled
for the whole arm database and include backend counts by harness category, excluding raw logins and SQL text.

On Linux the optional sampler reads host and cgroup CPU pressure and main-thread scheduler
wait. CI enables the kernel's scheduler counters for the diagnostic run. Counters that
are disabled, inaccessible or missing after a process exits are reported as unavailable.
These measures are per-phase observations. Individual stage p95s are marginal percentiles
and cannot be added to reconstruct end-to-end p95. The raw call samples include signed
residuals for handler time outside MCP, external IPC and queueing, and uncovered replica time.
The replica-latency and driver-RTT tails each show the selected count, the complete paired
count and arithmetic means over those same paired calls.

## Stall attribution

Plan task 2.7a-3. `--heavy-rate <n>` replaces the heavy principal's closed loop with an open-loop
stream of `n` connector calls per second, evenly spaced, so two runs with the same rate offer the
same stream. The profile's heavy concurrency becomes the in-flight cap: an offer made while the
cap is full is dropped at the driver and counted. The report lists offered, sent, dropped and
failed calls per arm, which makes "matched load" checkable.

`--stall` records the heavy phase of isolated replica 0 into `<out>/stall`:

- a CPU profile (1 ms sampling) and every GC entry, 10 ms timer gaps of 20 ms or more, and V8
  heap space usage every second and after each major collection, all on the monotonic clock;
- `--trace-gc-nvp` (switched on for the heavy phase only) in the replica's log, which splits
  each major collection into its phases;
- a separate sampler process reading the main thread's `/proc` schedstat, task state, page
  faults and RSS every 10 ms and the host CPU pressure every 100 ms (Linux only; it keeps
  sampling while the replica's event loop is blocked);
- counts of `AbortSignal.any` in the replica, with the stacks of sources that hold at least 256
  live dependants.

After the arm, `stall-report.md` attributes each gap: GC overlap, time after the preceding major
collection, profile functions and scheduler time inside the gap. The recorder adds CPU per call.
Compare against an unprobed run with the same rate, not against a probed run.

## Requirements

Docker for the PostgreSQL, Valkey and HAProxy containers, and for the isolated arm the isolation
profile. Without the profile the harness and the self-test skip and give the reason. That covers
macOS, a missing variable, the wrong Engine or a missing image.

| Variable | Value |
| --- | --- |
| `CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET` | Root-owned (UID 0) Unix socket of a dedicated rootful Docker Engine with user namespace remapping (`userns-remap`), cgroup v2 and the built-in seccomp profile (rootless Engines are unsupported because the guard and peer probe require UID 0). It must not be the daemon testcontainers uses. The user running the harness must be in the socket's non-zero group and must not be root (the guard runs as that user). |
| `CAPYBARA_ISOLATION_LOAD_IMAGE` | Local image ID (`sha256:…`) of the runtime built from this checkout and loaded on that Engine: `docker build --target extension-runtime -f docker/kernel.Dockerfile .` |
| `CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY` | Canonical guard state directory with `stage` and `binds` on one filesystem, prepared as in the deploy guide's "Supervised third-party extensions". The harness user must be able to write `stage`, and the Engine's remapped sandbox user must be able to traverse `binds`. |

Each infrastructure instance creates a short, private state directory inside the configured
`binds` directory. Keep the configured path short enough for Unix sockets. The harness records
the directory identity and removes that tree after shutdown only if the dedicated Engine is
empty. A failed check leaves the tree for inspection and blocks strict reference-host reuse.
The harness never sweeps a prior run's state.

**CPU weights on a reference host.** A formal run (`--reference-host`) runs under the production
slice layout of [docker/isolation-host](../../../../docker/isolation-host/README.md#cpu-weights)
(#1519): the harness, and with it the kernel replicas, the guard and the drivers it starts, runs
below `capybara.slice/capybara-kernel.slice`; the harness Engine's `cgroup-parent` is
`capybara-lanes.slice`; the test dockerd's is `capybara-data.slice` (PostgreSQL, Valkey and HAProxy).
`docker/isolation-host/setup.sh load-engine` installs the slices and sets the harness Engine's and
the test dockerd's parts (step 5 below); a formal run prepares the host with it, not by hand. Start the harness with
`systemd-run --slice=capybara-kernel.slice` (the same as `-p Slice=capybara-kernel.slice`; step 5), or on a self-hosted
runner set `Slice=capybara-kernel.slice` in the runner's service unit
(`systemctl edit actions.runner.<name>.service`, `[Service]` section, then restart it). Before it
starts, the harness reads `/proc/self/cgroup` and each slice's `cpu.weight` and refuses, naming the
fix, when it runs elsewhere or a weight differs (1000, 400, 400, 100). `capacity-report.json`
records the harness's cgroup and the `cpu.weight` of every top-level group (`system.slice`, the
cloud agents' groups such as `aegis`) and of the Capybara slices (`host.cgroup`), and, at the start and the end, the `system.slice`
CPU pressure totals (the host containerd and its shims stay there) and the lanes slice's
`cpu.stat` (`host.cgroupCounters`); the Markdown report prints the weights and the differences.

The harness runs the guard from `packages/kernel/src/extensions/isolated/engine-proxy-main.ts` as its
own process on 127.0.0.1:2376 and puts HAProxy with `docker/extension-engine-proxy/haproxy.cfg` in
front of it, as production does: on the host's network, its one `bind` line changed to a free port
on 127.0.0.1. It runs from a core checkout only.

## What runs

- **Infrastructure:** a PostgreSQL container whose Unix socket is bound to the host (the
  per-lane gates' upstream), Valkey, `startFakeModelServer`, `startFakeChannelServer` and
  `startFakeMcpServer`.
- **Lane class.** Both arms explicitly use `standard` unless overridden. The original sandbox
  entry refused the stream limits selected by `auto` for model providers. After #1969, repeat
  with `--capacity '{"laneClass":"auto"}'` before 4.4a. The standard
  comparison only measures the provider mechanism under the stated limits.
- **Fixtures** (`fixtures/extensions/isolation-load-*`). The model fixture registers a chat-only
  `model-provider@2`. It reads the paced SSE response through `ctx.net` and emits a text delta per
  event. Each replica opens a gateway connection on its first channel event. The driver
  registers the inbound key before the fake platform pushes the event over NDJSON. The
  channel waits for each `onEvent` result before consuming another. The harness correlates
  the accepted message by key and calls `channel@1` send and repeated update with the
  returned message ID. It measures the codec boundary, excluding durable job processing.
  The driver generates phase-relative Poisson offsets, member and chat ranks, replica
  rotation and idempotency keys from a separate seeded stream before driving either workload.
  Each arm replays the offsets against its phase clock. A schedule digest mismatch, missed
  offer or empty measurement window invalidates the run. The fake records each send independently so
  one arm cannot reuse the other arm's message ID.
  Channel latency starts when the replica accepts the key and ends after the last edit.
  Dispatch includes fake injection and transport up to callback entry. The report counts
  only deliveries whose last edit completed inside their own issue window. Each phase
  retains eventual outcomes separately. The outstanding count includes earlier work still
  pending at each boundary. See [Channel validity](#channel-validity) for the persistence
  and driver pacing checks.
  Broker frame counts are counter deltas. Open streams show the peak observed at sample
  times. Missing series are unavailable. Pull-based net
  reads have no separate credit-wait metric. The connector tool exercises `ctx.kv`,
  `ctx.db` and one MCP `tools/call` through `ctx.net`.
- **Arms.** Each arm has `replicas` kernel applications in separate processes and one org with
  fixtures enabled through the org admin route. Both arms use the same model and channel URLs
  and org network allowance when isolation is present. A control-only run uses loopback.
  The control loads fixture sources in process. Isolation uses packed archives, a dedicated
  Engine and the reviewed model archive's name, version and SHA-512.
  The replica checks the actual provider placements before accepting samples.
- **Load** (§1 rules, `load-model.ts`): one closed-loop model stream per steady run (2% of
  members). Comparisons pin at most seven streams per replica to stay below the original
  eight-connection HTTP/1.1 pool. Capacity steps keep their full steady and burst loads.
  Both capacity fairness runs keep the selected mix's full steady demand in both halves.
  For example, the 500-member reference run retains ten streams when the heavy principal starts.
  Discard earlier fairness results if the offered load differs from that steady demand.
  Both use Poisson connector calls at 0.2 per run per second, Poisson inbound channel events at
  0.002 per member per second. Members are drawn from a Zipf distribution (exponent 1.1). The
  second half of the steady window adds the heavy principals: automations making back-to-back
  connector calls at a fixed concurrency. Cold-grant probes are spread over the window. Each fences
  one replica's cached grants for the org (the catalog-hint path) and fires a burst of concurrent
  connector calls.
- **Calls.** Both model arms resolve the provider in the org and use `prepareModelStream`.
  First-delta latency starts at replica acceptance and ends at the first text delta delivered
  to the consumer. Dispatch ends at provider entry, timestamped in the terminal block. Throughput counts logical
  deltas over the entire call, including verified completion and EOF. An incomplete stream,
  unexpected event or wrong count fails the sample. Channel and connector calls keep their
  registered tool handlers and org context.

## The report

`report.json` (machine-readable, `IsolationLoadReport` in `report.ts`) and `report.md` (the
summary). Added overhead is the isolated percentile minus the in-process percentile.

| Field | How it is measured |
| --- | --- |
| Added warm p50/p95/p99 | Successful warm member connector calls, by arm (`overhead.warm`). Model and channel too, under `overhead.byWorkload` |
| Added cold-grant p50/p95/p99 | The cold probe bursts (`overhead.cold`) |
| Dispatch | Replica acceptance to the fixture handler's first line (channel events use callback entry), in both arms. The sandbox shares the host's wall clock, so this covers grant check, admission wait, lane start and transport; the report subtracts the arms |
| Queue time | `capybara.isolation.queue_seconds`: admission wait for a serving lane, plus `call_overhead_seconds` (kernel-side time before the frame reaches the lane, warm and cold) |
| Saturation | `capybara.isolation.lanes` (by state) and `lane_utilization` per plugin, sampled every second |
| Cold-wait ratio | `capybara.isolation.cold_wait` over calls admitted to a serving lane |
| Lane starts | `capybara.isolation.lane_starts` by reason and `lane_start_seconds` (admission to `initialize` returning), with lane exits (`lane_exits`) and failed starts (`lane_start_failures`) by reason, from the arm's start (warm-up included, where lanes start) to the end of the steady window |
| Rejections | `capybara.isolation.rejections` by reason (`queue_full`, `deadline`, `call_limit`, `preflight_limit`, `crash_backoff`; a lane's refused broker callbacks: `callback_budget`, `callback_limit`; grants that could not be confirmed, not revoked: `grant_recheck_failed`, `grant_recheck_deadline`, `grant_epoch_expired`, `grant_epoch_unconfirmed`, and `grant_gateway_closed` when a gateway connection gave up reopening); the failed calls by error code as the harness saw them are listed too |
| Resources | Kernel replica CPU and RSS, per-process CPU and event-loop delay (driver, fake upstream and each replica), PostgreSQL backends of the arm's database by login, and sandbox count, memory and CPU from the Engine |
| Revocation | See below |

For `preflight_limit`, the host report groups window increments by replica, last blocking limit
(`org` or `principal`) and cause (`full` waiter queue or `timeout`, including an expired deadline).
Missing or unrecognized dimensions appear as unknown. A decrease or disappearance in any
observed frame invalidates the breakdown even if the series recovers by the end of the window.
These counts cannot identify a specific failed call. The separate connector trace
table covers traced calls only and includes slot acquisition in total preflight time.

Queue time, saturation, lane starts, cold-wait and rejections come from the isolated host's own §7
metrics. Each replica process installs an in-memory OpenTelemetry reader as its global meter
provider before kernel startup. The driver collects each reader's metrics every second (`host-metrics.ts`): counters and histograms are the difference across the steady window,
gauges the samples inside it, summed over the arm's replicas; histogram percentiles are bucket
upper bounds. Added overhead stays a harness measurement, because it compares the two arms. The
report says so under "How this was measured".

Budgets (D3): the latency rows (warm and cold p95 / p99, model first delta p95, lane start
p95 / p99) are judged against the run host's hardware-derived expectation (below); zero
rejections and revocation on the sibling replica within 5 s. The absolute budget for the isolated arm's
member p95 rise is 20%. It is marked `invalid: host/harness saturated` when control rises by
more than 20%. The same rise flags heavy-phase model diagnostics as saturated.

The ci model budgets use successful warm member streams issued and completed before the heavy
phase. Each arm needs at least 1,000 such streams (50 in the slowest 5%). A shorter two-arm run
fails for insufficient data. Control-only smoke runs skip comparison. The control first-delta p95
must stay within four paced intervals (200 ms at 20/s, zero scripted initial delay). The control
warm member connector p95 in that window must stay within 20% of its warmup p95. A missing or
zero baseline invalidates the comparison. The heavy numbers remain diagnostic only. Streams
crossing the boundary still count toward whole-run integrity checks. The report lists warm
streams issued, completed and crossing, and counts fenced streams separately. It recomputes both
budgets with all successful warm streams issued in steady-a. If either verdict changes, or more
than 5% of either arm's warm streams cross the boundary, both model results are invalid. The
extreme-rank diagnostic assigns every isolated crossing the highest rank and every control
crossing the lowest. It does not decide the budgets. Thresholds use unrounded measurements.
Capacity steps keep their
own steady and burst windows. Each arm needs one first-delta and throughput sample
per successful warm model call whenever streams are offered. Missing or mismatched samples
and control failures end the run. The CI profile requires zero failed steady model calls.
The isolated-minus-control rise check always reports PASS or MISS against
its 20 percentage point limit. Each arm's rise is shown overall and per replica, alongside
the count of heavy calls on each replica.
Also reported are the cold-wait ratio (≤ 0.1%) and the throughput loss (≤ 5%).

### Hardware-derived expectations

Since 2026-12-19 (#1519, capacity design §1 "Hardware-derived expectations") a latency row is
judged against `E_q = Q_q(loaded chain) + Σ m_c · p50_c`, computed on the run host
(`expectation.ts`: the inventory, the pins, the formula and the rules; `calibration.ts` and
`calibration-entry.ts`: the probes; `expectation-run.ts`: the verdict and the report section).
With the isolation profile every run:

- calibrates before its first arm (a capacity run once, before its first step): the idle chain
  probe (2,000 per kind), the lane start probe (100 lane starts through the guard, the kernel's
  own `startExtensionSandbox` with a probe extension, to `initialize` returning), the CPU probe
  and the `path` benchmarks; on a `--reference-host` run the probe processes must be in
  `capybara-kernel.slice` and the chain probe's container in `capybara-lanes.slice`, or the
  calibration refuses (no data);
- runs the loaded chain probe during each window of both arms at the rate that plans 1,100
  samples per kind (at least 5/s); only the control arm's samples enter `E`;
- writes `expectations.json` (E, its inputs and their SHA-256) before the isolated arm starts;
- reads the leak check's resources 30 s after the isolated arm, and recalibrates after it.

The harness self-test's smokes (`isolation-load.container.test.ts`) run at 1% (`selfTest:
selfTestScale(0.01)`, `self-test.ts`; no argv, file, command or ticket can carry it):
each calibration probe's sample count (at least one sample) and the leak check's 30 s wait. They
exercise every probe in seconds; their expectations are no data ("a self-test run"), their latency
rows never judged. A reference-host run and a scale round refuse it; every other run takes the
rules in full.

A window is `invalid: host saturated` when its control member p95 rose more than 20% over the
first step's or its control-arm CPU pressure is above 10%; that ends a capacity ramp (`Ramp
stopped at: saturated`). The 8 / 10 / 40 ms, 10 ms and 1.5 / 3 s figures are listed as the
4 vCPU reference values and decide nothing. Every pin is set from the load2 calibration of
2026-12-19 (measured ratio × 1.2, 2,000 samples, CPU probe p50 37.61 ms), so every run applies the
pin gate; a pin left unset would make a `--reference-host` run no data, and a `ci` or self-test
run would then report the ratios without the gate and say so. The warm inventory and the `frame-coding` benchmark's input frames are those of a real
warm call recorded on load2 (`path-fixtures.ts`, the lease token a placeholder). The `path` benchmarks run each component's real code with
its I/O answered in process (frame coding in the probe, the others through the kernel's
`openPathBenches`: 500 warm-up and 2,000 timed samples each). `T_c` is read from the traced
stages, each without the thread's schedstat run-queue wait (Linux; off Linux nothing is
subtracted) and the external time the chain probe carries; frame coding, the multiplexer borrow
and the supervisor's lane start have no per-call stage, so their path-stage check is no data. The
tail table reads, per traced call, the replica's GC pauses and event-loop stalls (a 10 ms timer's
late ticks, each with its schedstat wait), the child's longest stall and the lane's throttled time
(its cgroup's `throttled_usec` delta, read when the call is sent to its lane and after it ended).
The stall timer runs whenever calls are traced, in every replica of both arms and in formal runs
too, so both arms bear its cost. The leak check reads every replica's heap after a forced full GC
and its open handles (timers excluded); the forced GC runs only before the first window's
measurement starts (a burst window reuses that reading). Kernel lock waits and the lanes' heap
after GC are report-only, not verdict inputs; that does not relax the verdict: a tail whose time
sits in an unmeasured lock wait is not attributed to a known stage, its stage coverage falls below
90% and it still misses. Each connector call resolves the fixture's effective config before it
runs, as the tool pipeline does before every plugin tool call; both arms do, so it is no
inventory component. Only the isolated arm keys the config per call (`config-fingerprint`). PostgreSQL
counts are round trips: the traced-call test counts the kernel's own (attributed to the call when
issued, a traced fence's grant refresh included: the cold call joins its read) plus the
extension's borrow round trips minus the control arm's. Raw samples:
`calibration-before.json`, `calibration-after.json`, `chain-samples.json`.

Report-only records (#2308) explain a cold burst without changing any verdict input:
`kernelQueries` entries with `wait` set are no round trip. `acquire` is a pool checkout up to the
client's hand-over (`newSession` when the pool opened a PostgreSQL session for it), `epoch` an
admission's wait for the grant epoch read. Both are attributed like round trips (the traced
fence's refresh included) and are neither counted nor subtracted. The stages `invoke-scope`,
`invoke-entry` and `lane-bind` (no schedstat) cover the kernel's work from the preflight's end to
the serving `sendingAt`; no component's `T_c` reads them.

### Channel cold start

The two short Linux smokes first await a real inbound event, send and both edits on
each replica of both arms. Their 1.5 s warmup can otherwise carry cold gateway work
into the first measured window. Read the probe timings and windows in the workflow
artifact under `channel-smoke/`. Ordinary CI and capacity profiles keep their original
warmup and use the first issued channel event per replica, including warmup traffic.
The probe is outside their offered schedules.

Per-arm reports and capacity step summaries show first dispatch and time through
the last edit. Dispatch includes gateway connection, injection and callback delivery.
Separately, the first isolated demand start comes from the per-replica channel
`lane_start_seconds` histogram. Report it only when the first nonempty snapshot
identifies one demand start. Exclude registration and pressure starts. Control has
no isolated lane time. For §1 compare admission-to-initialize above a plain container
start on the same Engine to 1.5 s p95 and 3 s p99. First dispatch alone cannot
establish that budget.

### Channel validity

Each measured phase has its own constant arrival rate. The three occupancy snapshots
are diagnostics only. A rate change can increase occupancy with unchanged service time.
For each arm we split each phase into equal intervals, at least ten and at most one
second long. At each interval end the JSON records cumulative arrivals, successful
departures (including carry-in), pending count, oldest pending age and completion
deficit (carry-in + arrivals − successful departures). The deficit uses actual issued
offers because a missed offer independently invalidates the run.

A positive deficit with an oldest pending age over 1 s at two consecutive checks
invalidates the measurement. One second is a generous allowance for a local fake
callback, send and two edits (100 times a 10 ms delivery), yet short compared with
the 60 s burst. Requiring persistence avoids judging unrelated boundary jitter.
To catch buildup after the last interior check, follow the outstanding cohort through
drain. Two or more crossings each taking over 1 s also invalidate the phase. This
allows a single slow crossing. Report the time from phase end to the last outstanding
settlement separately. No late success earns in-window credit.

The driver sends at most one offer per timer turn. At R events/s the p99 issue-lag
limit is a quarter of the mean gap, clamped to 5–50 ms. The single-wake maximum is
twice that limit. The floor allows several 1 ms timer ticks (a local Node 24.15.0
check of 250 consecutive 1 ms timers measured 1.73 ms p99). The ceiling keeps even
sparse schedules within one 50 ms model pacing interval at p99. A wake beyond the
maximum or past the deadline stops that phase's replay without flushing overdue
work. Missing offers, incomplete due-time coverage or either lag limit exceeded mark
the arm and phase `driver-saturated` before capacity overload classification. The
report includes the largest batch due on a wake, fraction of issued offers above
the p99 limit, lag percentiles and maximum including the stopping wake. These limits
judge workload fidelity independently of provider latency and the §1 budgets.

Only a capacity ramp step with complete evidence can treat persistent isolated
channel backlog as overload and bisect. Missing samples, control failures and
driver saturation remain hard failures. CI and fairness runs have no overload path.

### Sibling-replica revocation

After the isolated arm's load, the harness drops the catalog hints and the periodic grant
revalidation on replica 1, warms its grant, switches the connector off in the org on replica 0 and
calls on replica 1 until it is refused (`refused`, the isolated RPC code of a refused grant). Only
the grant epoch (plan task 1.1a, `packages/kernel/src/extensions/grant-epoch.ts`) can act on
replica 1: the switch-off advances `capybara.extension_grant_epoch` in its transaction and the
sibling, polling it every second, stops trusting its cached grant. The harness reads the epoch
before and after the switch-off and reports both. Other errors while polling are not a refusal;
the check waits up to three times the bound and reports the last one if no refusal came. A failed
warm call or an epoch that did not move is a broken harness (exit 1), not a miss.

## Profiles

Profiles are data (`profile.ts` validates them with zod), in `profiles/`:

- **`ci`**: 2 replicas, one 1k-member org plus one heavy principal (concurrency 12 on one replica), 5 minutes
  steady per arm, 40 cold bursts of 8 (today's limit is 8 preflights per org and extension).
  It runs on Linux runners with the isolation profile: the advisory `isolation-load` workflow
  (`.github/workflows/isolation-load.yml`, plan task 1.4g) runs it on ubuntu-24.04 with a dedicated
  user-namespaced Engine, see [tools/ci/README.md](../../../../tools/ci/README.md).
- **`smoke`**: the `ci` topology and load for 1 minute steady per arm (15 s warm-up, 8 cold
  bursts of 8), correctness only. The report says "smoke: correctness only" and records every
  budget as SKIPPED; the run exits 1 when either arm has a failed call (a refusal, an incomplete
  model stream, a lost channel delivery) or the sibling replica never refused the revoked grant,
  on top of the missing-data checks every profile has. Pull requests run it unless they touch a
  performance path or carry the `full-load` label ([tiers](../../../../tools/ci/README.md#tiers-smoke-on-prs-the-full-load-after-merge)).
- **`capacity`**: one replica on one reference-class host, a ramp per workload mix (below). It
  replaces the old declared `full` profile.
- **`scale`** runs synchronized reference steps on two or three hosts. For the disposable
  PostgreSQL and Valkey, SSH agent setup, `--baseline` report and acceptance checks see
  [Sizing isolated extensions](../../../../docs/deploy/isolation-capacity.md). The secondaries
  reach host 1's services directly over the private network (TLS with the run's CA), never
  through a tunnel: an SSH forward held the second segment of a response, such as the borrow
  prelude's, until the peer's delayed ACK, adding about 40 ms per statement on a secondary.

The fairness report includes baseline and loaded member admission and dispatch timings on the
replica carrying the heavy connector calls. The replica timestamps preflight, queue entry,
reservation, sandbox request send and handler completion. The fixture timestamps its own handler
start and finish, using the same host's clock as the replica. The report also records
child-reported PostgreSQL acquisition time by lane as untrusted telemetry and separates the host's direct and queued admission histograms. Linux runners with a readable
cgroup v2 collect each sandbox lane's CPU use, throttled periods and throttled time. These diagnostics leave the
end-to-end member p95 calculation and the offered workload unchanged.

The 2.2a acceptance section checks that the heavy principal reaches its configured in-flight cap
and records connector deferrals. The member p95 increase for each local scheduling stage (fair
queue wait and reservation to send) must stay within 1 ms or 20% of that stage's baseline,
whichever is greater. The isolated end-to-end rise must exceed the in-process rise by at most
20 percentage points on two runs of the same commit. The absolute 20% result is recorded on the
2.7a reference host, with the hard gate at 4.3b.

The 2.2g lane placement section (`placement.ts`) needs diagnostics. On the replica that carries
the heavy principal, it checks the members' time inside their own lane, which is the child
handler minus the brokered `ctx.kv`, `ctx.db` and `ctx.net` spans. The p95 of that time may rise
by at most 20% or 1 ms, whichever is larger. Every lane that serves member calls in the heavy
phase must stay at or below 2.5% of its time throttled and 65% CPU of its quota. The throttle
limit is throttled time per elapsed time, so it means the same at any CFS period. It replaced 5%
of throttled periods, calibrated on 100 ms periods, when sandboxes moved to 10 ms periods (#1519):
on the 4.3 reference host, lane windows with 4 to 10% of periods throttled spent a median 2.3 to
3.2% of their time throttled. The report still lists the throttled periods. A lane is judged from
its first sample after it was ready, which is the first handler start on that lane. A lane that
starts during the phase is therefore not charged for its own start-up burst. The report also
shows the whole-phase values for reference, and the loaded replica's handler p95 rise minus the
unloaded replica's rise. The raw cgroup counters go to `lane-cpu-<arm>.jsonl` beside the samples.

## Fixed 400-member diagnostic

The [approved diagnostic design](../../../../docs/superpowers/specs/2026-12-16-scale400-design.md)
covers one reference pair at 400 members per host. Review the formal two-host result first,
then the corresponding supplement if independently approved. Reconcile and review before
advancing to three hosts. Repeat the formal run and review before a separate three-host
supplement. Keep the formal 500 start, 0.8 ratio, soak and fairness gates unchanged. The
diagnostic awards no scale rating. It is outside scheduled workflows.

Use the local TypeScript entry `measureScale400(argv, reservation)` in `scale400.ts` only
under a separate exclusive reservation. This document grants no run authorization.
Supply exactly `--size 2` or `--size 3`, `--baseline <formal capacity report>`,
`--control <single-host 400 capacity report>` and `--out <fresh directory>`. The output
parent must exist. Keep the control and diagnostic outside formal artifact directories.
The control never supplies the formal denominator. Use the approved ordered
`CAPYBARA_SCALE_AGENTS` inventory with A first and no external service settings.

The reservation supplies the independently pinned `manifestSha256`, clean checkout
`revision` and `clean: true`. Keep the reviewed `scale400-manifest.json` beside the
baseline. The read-only bundle binds A provenance, ordered identities, image, revision,
both report digests and the supporting step and fairness report digests. Admission derives
each step report's expected windows and cold bursts from `stepPlan` in `capacity.ts`, the
plan `runCapacity` runs, so the lengthened windows of the warm-sample floor stay in step.
Both inputs must be formal reference rounds with passed gates (revocation and fairness).
At 400 members the plan lengthens the 300 s steady and 60 s burst windows to 688 s and
459 s. Budget about 85 minutes for the single-host 400 control with both fairness probes
(82 minutes on the 4.3 reference host). Each separately approved size takes about 40
minutes for control then isolated (2 × 1177 s), plus preparation, drain, export and
cleanup. The two sizes offer 16/24 and 24/36 steady/burst streams respectively.

### Confirming a diagnostic observation

`scale400-diagnostic.json` always remains an incomplete checkpoint, even on success.
`scale400-candidate.json` contains only a commitment to its exact bytes. After all rows
and acknowledged releases, the controller syncs each file, renames it and syncs the
directory. The commit point is the successful return of `measureScale400` with a fresh
`confirmation` after the last directory sync. Keep that value independently with the
reservation, outside the output directory. Never log it or serialize the entire return
value. Retain the files byte for byte.

Use `readScale400(out, confirmation)` with the confirmation from that invocation.
It verifies the commitment and collection and cleanup requirements before deriving
the classification. A missing or mismatched confirmation, a lost candidate, or a
controller failure after a visible rename leaves the observation unconfirmed.
If reading fails or the result is incomplete, retain the evidence for reconciliation.
A complete result can still classify the measurements as invalid.

Cancellation and the deadline (`scale400DeadlineMs`: both arms at their planned windows plus
15 minutes, 54 minutes at 400) cover asynchronous admission as well as the
measurement. A directory creation already issued may finish late. Treat an interrupted
reservation as uncertain even if no checkpoint exists. A local transport close or
measured frame cannot confirm remote cleanup. Require a `closed` acknowledgement
from each worker, with A stopped last. After cancellation, timeout, interrupted output,
missing acknowledgement or abrupt loss, independently reconcile the reservation,
workers, tunnels, listeners, services, storage and temporary directories before reuse
or escalation. Never retry automatically.

## Capacity ramp

`--profile capacity` (plan 2.7a, capacity spec §8) finds the sustainable load of one replica on one
host, per workload mix:

```sh
pnpm --filter @capybara-hq/testing isolation-load --profile capacity --mixes reference \
  --postgres-host "same host, container" --redis-host "same host, container" --out /srv/capacity
```

- **Steps.** A step is a member count: the first is `--start-members` (500), each next one
  `--growth` (×1.25) more. A step's load follows §1 for its members under the mix:
  - `reference`: the §1 ratios;
  - `model-heavy`: streams ×3;
  - `channel-heavy`: inbound events and their sends ×3;
  - `connector-heavy`: tool invocations and their callbacks ×3.

  It holds the 2% steady load for `--steady` (5m), then the 3% burst for `--burst` (1m), on both
  arms. Each window is lengthened as needed to plan 1100 isolated warm samples at the step's offered
  connector rate. A window's warm p99 counts only on at least 1000 (`WARM_P99_MIN_SAMPLES`;
  self-tests lower it with `minWarmSamples`), so at 500 members (reference mix) the windows run
  about 9.2 and 6.1 min (capacity design §8, #1519). The in-process control arm runs at the same
  load on every step, because the budgets are added overhead.
- **Pass.** A step passes when every §1 budget holds in the steady window and in the burst window:
  - warm p95/p99;
  - cold p95/p99;
  - time to first delta p95;
  - stream throughput loss;
  - lane start p95/p99;
  - cold-wait ratio;
  - no `overloaded` rejection.

  Each window needs finite results for its offered workloads and host metrics before the ramp
  can bisect. A zero offer exempts that workload from both validation and the step verdict.
  The steady and burst windows share one cumulative snapshot at the transition. Lane start
  counts and latency histogram counts must increase by the same amount in each window.
  The separate whole-arm cold summary includes warm-up starts. With model traffic, both arms must supply warm first-delta and rate measurements
  in that window. Successful fenced calls cannot supply them. A window with zero lane starts
  passes the lane-start budgets. A cold sample count below the p99 floor still counts as a
  cold-p99 miss when the cold p95 is measurable.

  An isolated model failure with complete warm measurements counts as overload at a ramp
  step, so the ramp can bisect. Missing measurements and control failures still end the run.
  Without model traffic, an isolated arm with no successful calls also counts as overload.
- **Stop.** The ramp stops at the first miss, measures once halfway between the last pass and the
  miss (`--no-bisect` turns that off), and never runs more than `--max-steps` (12) steps. The last
  passing step is the sustainable load, rated in members as the sustained runs ÷ 2% and ÷ 3%, the
  smaller.
- **Fairness phase.** At the sustainable load the harness runs twice for `--fairness` (10m, half
  without and half with one heavy principal), with diagnostics:
  - with the adaptive cap;
  - with it off (`adaptiveCapLoopTargetPercent: 100`).

  The heavy principal is a real heavy user at a fixed demand: the profile's
  `load.heavy.fairnessRate`, 50 calls/s, or `--heavy-rate <n>` for a business scenario. Its
  concurrency of 12 is the in-flight cap. Neither fairness run uses the closed loop, which only
  diagnoses host saturation (maintainer ruling 2026-12-18, #1519; capacity design §8). A control
  arm that rises over 20% makes the comparison invalid.

  It records the members' p95 rise and the 2.2g–2.2i observations (record only):
  1. the heavy principal's throughput with and without the cap;
  2. the loop targets and constants, the share of 250 ms windows in which the cap held, the heavy
     principal's in-flight distribution and adaptive deferrals;
  3. the swings per minute between capped and uncapped windows (review L2);
  4. the cold and fenced preflight outcomes and the share of preflight time in the grant check (the
     parked join-pending-grant patch).
- **Output.** `capacity-report.json` and `capacity-report.md`, written after every mix:
  - the host (vCPU, memory, reference class within 10% of 4 vCPU / 16 GiB), PostgreSQL and Redis
    versions and limits, and the checkout and image;
  - per mix, the steps with their misses and run times;
  - the sustainable row: concurrent calls and streams, invocations/s, callbacks/s, lanes, memory
    per lane against §4's 80–300 MiB, node memory, kernel CPU, PostgreSQL backends, and the
    member rating;
  - the fairness phase and the observations.

  Each step keeps its own `report.json` and samples under `<mix>/step-NN-<members>/`.
- **Splitting a long run.** `--mixes` runs a subset. Each mix's run time is in the report, so a full
  run can be split into several maintenance windows.
- **PostgreSQL and Redis.** They run as containers on the same host. The per-lane PostgreSQL gate
  uses a local upstream Unix socket for capacity. Scale uses verified TLS to the shared server, PostgreSQL and Valkey alike, directly. `--postgres-host` and `--redis-host` describe the hosts in the
  report.
- **Cold samples.** A window's cold p99 needs at least 100 cold samples; with fewer it is "no data",
  a miss. The harness sizes each step's cold probes so the 1-minute burst reaches that floor.
- **Ratings.** The rating from the offered runs sits next to one from the measured concurrent runs
  (model streams in flight ÷ the mix's streams per run). A measured rating well below the offered one
  means the step did not actually sustain its load. A ramp that reaches `--max-steps` without a miss
  reports its last step as a lower bound (`≥`).

### On a deployment host (`--reference-host`)

A capacity run on a host that also serves a deployment, such as prod, never touches the deployment's
data, images or isolation Engine. `--reference-host` refuses to start unless:

- `DOCKER_HOST` names a dedicated dockerd for the test containers: not `/var/run/docker.sock`, not
  the isolation Engine of the harness, not the deployment's
  (`/run/capybara-isolation-engine/socket/engine.sock`);
- no `CAPYBARA_TEST_*_URL` is set (the run reaches no shared test service);
- the harness's isolation Engine is not the deployment's, and its state directory is new. `--prod-env
  /opt/capybara/.env` also refuses the deployment's `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR` (or
  legacy `CAPYBARA_EXTENSION_ENGINE_SOCKET`) and `CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY` if they
  live elsewhere;
- the harness's isolation Engine holds no container, and the state directory's `stage` and `binds` are
  empty;
- no test container publishes a port on anything but 127.0.0.1 or ::1;
- both dockerds run on containerd namespaces of their own (not `moby` / `plugins.moby`). Docker 27
  or later reports them in `/info`; before that the harness reads them from the one dockerd process
  serving the socket (its command line and `--config-file`), and refuses when it finds none,
  several, or cannot read the configuration;
- testcontainers talks to the `DOCKER_HOST` dockerd (same daemon ID), not one chosen by
  `~/.testcontainers.properties` or a Docker context.

The guard, the kernel replicas (`http.host` 127.0.0.1 in the test kernel config, #1805),
PostgreSQL and Valkey listen on loopback. HAProxy shares the host's network and listens on
127.0.0.1 only, so no harness traffic crosses a bridge between containers: a Docker host's
FORWARD chain (br_netfilter with a DROP policy, as on prod) would drop it. The fake upstreams listen on exactly two addresses: the
isolation Engine's bridge gateway, which the sandboxes reach without NAT, and loopback for the
in-process control arm.

The harness brings two dockerds of its own. Each has its own data root, exec root, pidfile, socket,
bridge and containerd namespaces, as CI's dedicated dockerd does. Neither touches the firewall or
forwarding: no `iptables`, `ip6tables`, `ip-masq` or `ip-forward`, because several daemons managing
the shared `DOCKER*` chains break each other. Neither uses the containerd image store, so images and
build cache stay in its data root. The Engine remaps to an account of its own, never the deployment's.
The harness runs as a temporary user with its own Node, checkout and package store. So the run leaves
the deployment's daemons, containerd, images, firewall and accounts alone.

The steps below run as root on the host (`sudo -i`), except the harness itself. Paths:

| What | Where |
| --- | --- |
| Harness user, its Node, checkout, package stores | `capybara-load`, home `/opt/capybara-load` |
| Daemon configs | `/etc/capybara-load/` |
| Data roots (images, build cache, containers) | `/mnt/data/capybara-load/{docker,engine}` (a disk with room) |
| Guard state directory, report | `/mnt/data/capybara-load/state`, `/mnt/data/capybara-load/out` |
| Bridges | `capyload0` 10.213.9.1/24 (test containers), `capyload1` 10.213.10.1/24 (sandboxes) |

**1. Check and record.** Stop if a bridge subnet is already routed, or if a name is taken:

```sh
ip route | grep -E '10\.213\.(9|10)\.' && echo 'subnet in use: pick other bridge addresses'
getent passwd capybara-load capybara-load-remap; getent group capybara-load   # must print nothing

mkdir -p /root/capybara-load-snapshots && cd /root/capybara-load-snapshots
snapshot() {   # $1: before or after
  iptables-save | grep -v '^#' | sed 's/ \[[0-9]*:[0-9]*\]$//' >"iptables.$1"
  ip6tables-save | grep -v '^#' | sed 's/ \[[0-9]*:[0-9]*\]$//' >"ip6tables.$1"
  sysctl net.ipv4.ip_forward net.ipv6.conf.all.forwarding >"forwarding.$1"
  cp /etc/subuid "subuid.$1"; cp /etc/subgid "subgid.$1"
  cp /etc/passwd "passwd.$1"; cp /etc/group "group.$1"
  sha256sum /etc/shadow /etc/gshadow >"shadow.$1"
  docker --host unix:///var/run/docker.sock ps -a --format '{{.ID}} {{.Names}}' | sort >"prod.$1"
  docker --host unix:///run/capybara-isolation-engine/socket/engine.sock ps -a --format '{{.ID}}' \
    | sort >"engine.$1"
}
snapshot before
```

(With `-H fd://` the deployment's dockerd still listens on `/var/run/docker.sock`; use the path its
`docker.socket` unit names if it differs.)

**2. Accounts.** The harness user is in its own group only, never the deployment's `docker` group;
both harness sockets belong to that group. The Engine's remap account gets a subordinate range
after every existing one, so it overlaps no other account's (the deployment's
`capybara-isolate-remap` included):

```sh
useradd --system --user-group --create-home --home-dir /opt/capybara-load --shell /bin/bash capybara-load
useradd --system --no-create-home --shell /sbin/nologin capybara-load-remap
next=$(awk -F: '{ end = $2 + $3; if (end > max) max = end } END { print (max > 100000 ? max : 100000) }' \
  /etc/subuid /etc/subgid)
echo "capybara-load-remap:$next:65536" >>/etc/subuid
echo "capybara-load-remap:$next:65536" >>/etc/subgid
```

**3. The two dockerds**, as instances of one service unit: `capybara-load-@docker.service` for the
test containers and `capybara-load-@engine.service` for the sandboxes. Step 5 moves the harness
Engine's unit into `capybara-kernel.slice` and sets both daemons' `cgroup-parent`; it needs units
for that, not background processes.
The test dockerd pulls its images itself, through the same proxy the deployment's dockerd uses
(`systemctl show docker --property=Environment`), if any:

```sh
mkdir -p /etc/capybara-load /mnt/data/capybara-load/docker /mnt/data/capybara-load/engine \
  /run/capybara-load-docker /run/capybara-load-engine
install -d -m 0750 -o 0 -g capybara-load /run/capybara-load-engine/socket
ip link add capyload0 type bridge && ip addr add 10.213.9.1/24 dev capyload0
ip link add capyload1 type bridge && ip addr add 10.213.10.1/24 dev capyload1
ip link set capyload0 up && ip link set capyload1 up

cat >/etc/systemd/system/capybara-load-@.service <<'UNIT'
[Unit]
Description=Capybara load harness dockerd (%i)
After=containerd.service network-online.target
[Service]
EnvironmentFile=-/etc/capybara-load/%i.env
ExecStart=/usr/bin/dockerd --config-file=/etc/capybara-load/%i.json
LimitNOFILE=1048576
TasksMax=infinity
UNIT
printf '%s\n' HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
  NO_PROXY=localhost,127.0.0.1 >/etc/capybara-load/docker.env   # only with a proxy

# Test containers (PostgreSQL, Valkey, the testcontainers reaper; HAProxy on the host's network):
# ports publish on loopback only, through docker-proxy. Step 5 sets its cgroup-parent
# (capybara-data.slice); the unit itself stays in system.slice, as the deployment's dockerd does.
cat >/etc/capybara-load/docker.json <<'JSON'
{
  "hosts": ["unix:///run/capybara-load-docker/docker.sock"],
  "group": "capybara-load",
  "data-root": "/mnt/data/capybara-load/docker",
  "exec-root": "/run/capybara-load-docker/exec",
  "pidfile": "/run/capybara-load-docker/docker.pid",
  "containerd-namespace": "capyload",
  "containerd-plugins-namespace": "capyload-plugins",
  "exec-opts": ["native.cgroupdriver=systemd"],
  "bridge": "capyload0",
  "ip": "127.0.0.1",
  "iptables": false,
  "ip6tables": false,
  "ip-masq": false,
  "ip-forward": false,
  "features": { "containerd-snapshotter": false }
}
JSON
# Isolated sandboxes: user namespace remapping to the account above, cgroup v2, the built-in
# seccomp profile, as the deploy guide's "Supervised third-party extensions" describes. Step 5
# sets its cgroup-parent (capybara-lanes.slice).
cat >/etc/capybara-load/engine.json <<'JSON'
{
  "userns-remap": "capybara-load-remap",
  "hosts": ["unix:///run/capybara-load-engine/socket/engine.sock"],
  "group": "capybara-load",
  "data-root": "/mnt/data/capybara-load/engine",
  "exec-root": "/run/capybara-load-engine/exec",
  "pidfile": "/run/capybara-load-engine/docker.pid",
  "containerd-namespace": "capyengine",
  "containerd-plugins-namespace": "capyengine-plugins",
  "exec-opts": ["native.cgroupdriver=systemd"],
  "bridge": "capyload1",
  "iptables": false,
  "ip6tables": false,
  "ip-masq": false,
  "ip-forward": false,
  "features": { "containerd-snapshotter": false }
}
JSON
# Both files must name both namespaces before either daemon starts: a dockerd on the default
# namespace cleans up the deployment's containers in a shared containerd at start-up.
namespaces_set() {
  for file in /etc/capybara-load/docker.json /etc/capybara-load/engine.json; do
    grep -q '"containerd-namespace": "capy' "$file" &&
      grep -q '"containerd-plugins-namespace": "capy' "$file" ||
      { echo "$file lacks its containerd namespaces: stop"; return 1; }
  done
}
systemctl daemon-reload
namespaces_set && systemctl start capybara-load-@docker.service capybara-load-@engine.service
```

Their logs are in `journalctl -u capybara-load-@docker -u capybara-load-@engine`.

**4. Node, the checkout and the runtime image**, as the harness user. Node and pnpm live in its
home, and so do npm's cache, pnpm's store and Docker's client config (so no builder selected
elsewhere applies):

```sh
sudo -iu capybara-load bash <<'SH'
set -euo pipefail
export DOCKER_HOST=unix:///run/capybara-load-docker/docker.sock
export npm_config_cache=$HOME/npm-cache npm_config_store_dir=$HOME/pnpm-store
curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt -o SHASUMS256.txt
tarball=$(grep -o 'node-v[0-9.]*-linux-x64.tar.xz' SHASUMS256.txt | head -1)
curl -fsSLO "https://nodejs.org/dist/latest-v24.x/$tarball" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c -
mkdir -p node && tar -xJf "$tarball" -C node --strip-components 1 && rm "$tarball"
export PATH=$HOME/node/bin:$PATH
# A failed && list does not stop `set -e`: retry the clone, and stop if it never succeeds.
for attempt in 1 2 3; do
  git clone https://github.com/capybara-hq/core.git core && break
  rm -rf core; sleep 10
done
[ -d core ] || { echo 'git clone failed'; exit 1; }
cd core
npm install -g "$(node -p 'require("./package.json").packageManager')"
pnpm install --frozen-lockfile

# Built on the test dockerd with its default builder, then loaded into the harness Engine.
docker context show                     # must print "default"
docker buildx ls                        # the selected (*) builder must be "default"
# Docker 26's built-in BuildKit resolves images without the daemon's proxy: pull the frontend and
# the base image through the daemon first, so the build finds them locally.
docker pull docker/dockerfile:1
docker pull "$(sed -n 's/^ARG NODE_IMAGE=//p' docker/kernel.Dockerfile)"
# The build's RUN steps fetch packages, and the test dockerd gives containers no NAT: only the build
# shares the host's network; the daemons and the firewall stay as they are.
docker build --builder default --network host --target extension-runtime \
  -f docker/kernel.Dockerfile -t capybara-extension-runtime:load .
docker save capybara-extension-runtime:load \
  | docker --host unix:///run/capybara-load-engine/socket/engine.sock load
SH
```

**5. The slices, then the run.** As root, `docker/isolation-host/setup.sh load-engine` gives the
harness the production [CPU weights](../../../../docker/isolation-host/README.md#cpu-weights): it
installs `capybara.slice` (1000) with `capybara-kernel.slice` (400), `capybara-data.slice` (400) and
`capybara-lanes.slice` (100, capped at `--slice-memory` 4G, `--slice-cpu` 200% and `--slice-tasks`
4096 unless the dedicated Engine's layout on this host says otherwise), sets `"cgroup-parent":
"capybara-lanes.slice"` in the harness Engine's JSON, and adds a `Slice=capybara-kernel.slice`
drop-in to its unit, as `engine` does for the dedicated Engine. With `--data-engine-*` it also sets
`"cgroup-parent": "capybara-data.slice"` in the test dockerd's JSON, so PostgreSQL, Valkey and
HAProxy land in the data slice; that unit stays in `system.slice`. It restarts each dockerd only
when something of it changed, and refuses while it runs containers. It keeps the original JSONs in
`/var/lib/capybara-load-engine/` (root-only, `0700`) for the rollback. It creates no dockerd, account, bridge,
sysctl or mount, and needs neither the RHEL 8 family nor the dedicated Engine. Run it before every
formal run; when the host is ready it prints `Nothing changed`. Root runs its own copy, at the
commit of the harness's checkout, never a file the harness user can change:

```sh
commit=$(git -C /opt/capybara-load/core rev-parse HEAD)
curl -fsSL -o /root/capybara-load-setup.sh \
  "https://raw.githubusercontent.com/capybara-hq/core/$commit/docker/isolation-host/setup.sh"
LOAD_ENGINE=(--engine-unit capybara-load-@engine.service --engine-config /etc/capybara-load/engine.json
  --engine-socket /run/capybara-load-engine/socket/engine.sock
  --data-engine-unit capybara-load-@docker.service --data-engine-config /etc/capybara-load/docker.json
  --data-engine-socket /run/capybara-load-docker/docker.sock)
bash /root/capybara-load-setup.sh load-engine "${LOAD_ENGINE[@]}" --dry-run   # the plan
bash /root/capybara-load-setup.sh load-engine "${LOAD_ENGINE[@]}"
systemctl show -p Id -p CPUWeight capybara.slice capybara-kernel.slice capybara-data.slice \
  capybara-lanes.slice   # 1000, 400, 400, 100
jq -r '."cgroup-parent"' /etc/capybara-load/docker.json /etc/capybara-load/engine.json
# capybara-data.slice, capybara-lanes.slice
```

The harness runs as the harness user in `capybara-kernel.slice`. The guard state directory is new,
owned by that user, and not group or other writable:

```sh
install -d -o capybara-load -g capybara-load -m 755 /mnt/data/capybara-load/state \
  /mnt/data/capybara-load/state/stage /mnt/data/capybara-load/state/binds /mnt/data/capybara-load/out
# A transient unit in the kernel's slice, as the harness user in its home; stdin is the script.
systemd-run --quiet --pipe --wait --collect --slice=capybara-kernel.slice \
  --uid=capybara-load --gid=capybara-load -p WorkingDirectory=/opt/capybara-load bash -l <<'SH'
set -euo pipefail
grep '^0::' /proc/self/cgroup   # 0::/capybara.slice/capybara-kernel.slice/run-….service
export PATH=$HOME/node/bin:$PATH npm_config_store_dir=$HOME/pnpm-store
export DOCKER_HOST=unix:///run/capybara-load-docker/docker.sock
export CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET=/run/capybara-load-engine/socket/engine.sock
export CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY=/mnt/data/capybara-load/state
export CAPYBARA_ISOLATION_LOAD_IMAGE=$(docker --host "unix://$CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET" \
  image inspect --format '{{.Id}}' capybara-extension-runtime:load)
cd core
pnpm --filter @capybara-hq/testing isolation-load --profile capacity --reference-host \
  --prod-env /opt/capybara/.env --mixes reference --out /mnt/data/capybara-load/out
SH
```

`--prod-env` needs the deployment's env file readable by the harness user; otherwise copy only its
two `CAPYBARA_EXTENSION_ENGINE_*` lines into a file that is.

A run leaves empty per-sandbox directories in the state directory's `binds`, and a reference-host
run refuses a non-empty `binds`. Before another run, remove the empty ones only (anything with
content is a leftover to look at):

```sh
find /mnt/data/capybara-load/state/binds -mindepth 1 -maxdepth 1 -type d -empty -delete
```

**6. Clean up**: everything of the run and nothing else. Copy the report out of
`/mnt/data/capybara-load/out` first.

```sh
# Containers of the run, then the two dockerds by their own units. Every docker command names
# its daemon, so nothing here can reach the deployment's.
TEST=unix:///run/capybara-load-docker/docker.sock
ENGINE=unix:///run/capybara-load-engine/socket/engine.sock
LOAD_ENGINE=(--engine-unit capybara-load-@engine.service --engine-config /etc/capybara-load/engine.json
  --engine-socket /run/capybara-load-engine/socket/engine.sock
  --data-engine-unit capybara-load-@docker.service --data-engine-config /etc/capybara-load/docker.json
  --data-engine-socket /run/capybara-load-docker/docker.sock)
docker --host "$TEST" ps -aq | xargs -r docker --host "$TEST" rm -f
docker --host "$ENGINE" ps -aq | xargs -r docker --host "$ENGINE" rm -f
systemctl stop capybara-load-@docker.service capybara-load-@engine.service
# Puts back both daemons' JSON as it was and any slice file that was there before step 5, removes
# the drop-in and the other slices (unless the dedicated Engine uses them); a slice that still
# holds something keeps running until it empties. The live CPU weights are back to their defaults
# at once, with no daemon-reload of yours.
bash /root/capybara-load-setup.sh rollback-load-engine "${LOAD_ENGINE[@]}"
rm -f /etc/systemd/system/capybara-load-@.service /root/capybara-load-setup.sh
systemctl daemon-reload
# With a system containerd, the run's namespaces must hold nothing; ctr refuses to remove a
# namespace that still does. The image build leaves leases (moby-image-*) pinning snapshots and
# content in the test dockerd's namespace: release those first. Anything else is a leftover to
# look at.
for ns in capyload capyload-plugins capyengine capyengine-plugins; do
  ctr namespaces ls -q | grep -qx "$ns" || continue
  ctr -n "$ns" leases ls -q | grep '^moby-image-' | xargs -r -n1 ctr -n "$ns" leases rm
  ctr -n "$ns" content ls -q | xargs -r ctr -n "$ns" content rm
  ctr namespaces remove "$ns"
done
# The test dockerd leaves its network namespace mounted under its exec root.
umount /run/capybara-load-docker/exec/netns/default 2>/dev/null || true
ip link del capyload0; ip link del capyload1
userdel -r capybara-load            # its home: Node, checkout, caches, stores
userdel capybara-load-remap
sed -i '/^capybara-load-remap:/d' /etc/subuid /etc/subgid
getent group capybara-load && groupdel capybara-load
# Data roots hold the images, the build cache and the containers' layers.
rm -rf /etc/capybara-load /mnt/data/capybara-load /run/capybara-load-docker /run/capybara-load-engine

cd /root/capybara-load-snapshots && snapshot after
for item in iptables ip6tables forwarding subuid subgid passwd group shadow prod engine; do
  diff "$item.before" "$item.after" >/dev/null || echo "DIFFERS: $item"
done
```

Nothing may print `DIFFERS`. `shadow` compares checksums only, never the file's content. The
deployment's lane containers may come and go, so take the `engine` snapshots at quiet moments, or
read a difference there against its own logs.

## Comparing child event streams (#1519, 4.1a)

From the repository root, run the synthetic transport comparison with Node 24.

```sh
pnpm exec tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source \
  packages/testing/src/isolation-load/stream-comparison.ts /tmp/streams.json
```

The same generator and verifying sink run directly in one process and across an isolated RPC peer
in a separate Node process over local pipes. This measures transport without Docker or a provider
registration. Each paced shape warms up, then runs four alternating pairs. The paced shapes use the ci
profile's 20 deltas/s and 40 deltas per stream at 20, 30 and 45 concurrent streams. The unpaced
burst uses 20 streams of 4,096 deltas. Every stream must match the ordered sequence and terminal
including usage. Counts exclude requests, replies and the terminal event from verified deltas.

The gate per paced shape uses the median paired loss in verified deltas per wall second
(1 − isolated/direct, at most 5%) and the median paired difference in first-delta p95
(isolated − direct, at most 10 ms). Each sample includes startup of the call and completion
through the final reply. The unpaced run reports the median of four samples per arm.
It measures the ceiling in verified deltas/s, CPU microseconds per delta (user + system in each
process), speedup over one event per frame with the same window, and headroom over the highest
paced offer (45 × 20 deltas/s). Direct generator speed is outside the paced gate. After both revisions run, the
manual workflow fails on a missing or failed paced comparison. The artifact upload runs on
failure too. The unpaced results are informational.

For Linux regressions dispatch the Isolation load workflow with a full ancestor SHA in
`stream_base`. This mode takes precedence over other manual comparisons. It adds the synthetic
report, per-revision images, commit IDs and full ci and shortened model-heavy capacity samples in
AB/BA order on one runner. The provider fixture measures inbound SSE reads and outbound model
events. Compare provider placements within a run, independently of the synthetic transport test. These results
support relative comparisons only. They do not set deployment defaults or certify capacity.

## Policy hook RPC measurement (4.1c)

Run this focused comparison from the repository root. It uses a single no-op
`tool.preExecute` policy from the same fixture in both arms. The control loads the
handler in process. The isolated arm runs the revision adapter, admission, lane,
framed RPC and child session in a separate Node process over pipes. The test
substitutes the sandbox launcher, database gate and grant store. This measures
dispatch overhead without qualifying an OCI deployment or changing defaults.

```sh
CAPYBARA_TEST_POLICY_LATENCY=1 pnpm exec vitest run packages/kernel/test/extensions/isolated-policy.test.ts --reporter=verbose --silent=false
```

On 2026-12-13, Apple M5 Pro, macOS arm64, Node 24.15.0, each arm warmed up for
100 calls and measured 300 successful calls at a scheduled 400 calls/s, one org,
one caller, one API replica. The timer covers the registry call through the final
decision. Any denied call fails the measurement.

| Arm | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: |
| In process | 0.146 | 0.279 | 0.575 |
| Isolated | 1.291 | 4.464 | 7.811 |

Added p95 was **4.185 ms** against the 5 ms target. An unpaced development run
hit the RPC budget. The fixed schedule keeps the offered rate comparable between arms.

## Rolling replicas and install cutover

Run this focused container scenario from the repository root.

```sh
CAPYBARA_TEST_ROLLING_REPORT=/tmp/rolling.json pnpm exec vitest run packages/kernel/test/extensions/isolated-rolling.dual.test.ts
```

The portable driver in `rolling.ts` sends 40 policy calls per second to one org, round robin,
without waiting for replies or retrying. Each arm lasts at least five seconds with a report
path, one second in the normal container suite, and includes half a second after the transition.
If kernel startup blocks the driver's event loop, overdue offers keep their original
timestamps and resume at the configured spacing. The phase can take longer. Its elapsed
time and schedule lag include the stall. No offers are skipped or sent in a catch-up burst.
First measure two serving replicas. Then add a third, observe its first real reply, stop routing to the first, drain its outstanding requests and retire
the first. Finally publish a new install while arrivals continue through the freeze.

The kernels share a Node event loop, PostgreSQL and Valkey. Each policy lane runs a separate
Node child on pipes with a test package. The fixture replaces the sandbox launcher, engine
probe, node capacity check and child database gate. Use this for relative measurements on one
machine. Use the Engine profiles above for containment and capacity measurements.

The JSON includes scheduled and actual send times, child admission notifications over IPC,
reply markers and latency from both send and scheduled arrival. Check the per-second counts,
maximum admission and completion gaps alongside p95 for completed calls. The baseline ratios
include the whole transition in elapsed time. Every offer must complete with exactly one child
admission. After replies settle, each serving child echoes a marker on the admission
IPC channel. Retired senders drain through pipe closure. The driver counts admissions
only after this barrier, including late duplicates, without adding the barrier to
request latency or phase duration. The response must come from a prewarmed child on the sampled revision or, during
publication, its exact successor. Frozen arrivals must all finish on the successor. Any drain
counts as a violation in this workload. Separate reservation tests cover bound calls that
must drain. The short CI scenario waits for at least seven frozen offers on each
replica before publication and logs affected samples for any failing phase.
The measurement run leaves the freeze duration untouched. The ready count samples physical warm lanes per offer,
including lanes temporarily frozen for admission. Frozen offers are reported separately.

## Manual paired diagnostics

Run the isolation-load workflow with `stall_mode=diagnose`, `comparison_order=single`
and no channel or stream comparison. The default `profile=ci` keeps the regular
load. For short attribution choose `reference` or `channel-heavy`. Each uses a
single replica, 500 members, seed 1, the requested lane class, a 30 s warmup,
60 s steady and 60 s burst. Both arms exercise 28 grant fences with eight real
connector calls per fence. These runs have no heavy principal and ignore heavy_rate.
They are diagnostic only. They do not replace a ramp or revocation drill.

Each run archives unprobed and probed comparisons on the same runner. Set
`spans=true` to add connector details to the probed comparison only. Local ci
runs can use `--spans` (implies diagnostics). Inspect samples-isolated.jsonl for
kernel.policyMs (reader invocation to the end of the bounded wait, including a
refusal; a cold call starts the read with its database grant check, so its policyMs
counts from that early start and is recorded only when the grant passed),
kernel.methods, and connectorTiming. The latter separates KV reads and
writes, first connection acquisition, select, upsert and network. The first checkout
includes any socket and lease work. The upsert acquires separately. SQL and MCP
still run on KV hits. Callback intervals overlap the child timings. Keep unprobed
numbers for comparison because probes can move tail ranks.

In isolated host reports, callbackPressure groups per-window counts by fixture,
method and source. net.fetch covers the wait through headers, net.read an individual
body read, and other covers remaining methods. admitted counts serving scheduler
admissions. in_flight and budget refer to RPC ingress, hard_limit to the shared
extension ceiling, principal_queue and total_queue to queue capacity, queue_timeout
to an expired waiter, and control to control-lane admission. other_refusal preserves
unclassified serving refusals. Cancelled waiters do not count. These are callback
counts, so a single model invocation can contribute many reads. They do not change
the rejection budget. The context@1 real-lane test logs admission-to-init milliseconds
by lane kind and start reason separately from the whole Vitest duration.

## T16 device control confirmation

Run on the Linux isolation profile with a build containing the dial-in marking and reserved
control preflight. The harness self-test job runs both commands and uploads the device directory.
Use a fresh directory for each run.

```bash
export CAPYBARA_TEST_WORKERS=2 CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1
export CAPYBARA_TEST_DEVICE_REPORT="$(mktemp -d)"
pnpm exec vitest run --maxWorkers=1 packages/kernel/test/extensions/isolated-device-admission.test.ts packages/kernel/test/extensions/isolated-device-broker.test.ts -t 'T16:'
pnpm exec vitest run --maxWorkers=1 packages/kernel/test/extensions/isolated-device-capacity.container.test.ts
```

The two kernel replicas run in sequence with separate databases. Each installs a synthetic
dial-in provider through the isolated harness. The simulated machine holds exec and stat.
Additional quota holders fill the remaining stream and callback capacity. A stop obligation
counts once even when it escalates to direct delivery. The forced cohort uses a sampled debt age
over five seconds. Baseline and saturation require control delivery. The event order records
receipt at the simulated device before ordinary permits return. A rejected send must release
its slot for the next kill.

Read `device.json` for each replica's peaks, stop fractions and abort-to-release samples, and
`device.md` for the criterion table. Wall-clock latency is advisory. The independent virtual-clock
RPC tests measure grace expiry and exercise the reserved pin. The real device child has no
cancel callback. The kernel aborts the transport and owes a tagged kill.
