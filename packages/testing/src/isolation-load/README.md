# isolation-load

The acceptance harness of the [isolation capacity design](../../../../docs/superpowers/specs/2026-12-04-isolation-capacity-design.md)
(§8). It drives real kernel replicas through the real isolated host (supervisor, Engine guard and
today's per-lane PostgreSQL gate) and compares each value with the D3 budgets. Plan task 1.1d
built the `ci` profile; plan task 2.7a adds the `capacity` ramp (the `scale` profile follows).

The isolated arm runs with `extensionHost.capacity` (plan task 1.2c): by default nothing is set,
which selects the `standard` preset for replica-local lane groups and scaling.
`--capacity` passes a preset or explicit fields to compare.

## Running it

```sh
pnpm --filter @capybara-hq/testing isolation-load --profile ci --duration 60s --out /tmp/il
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--profile` | `ci` | `ci`, or `capacity` (a ramp: see [Capacity ramp](#capacity-ramp)) |
| `--duration` | profile (`ci`: 5m) | Steady window per arm, e.g. `60s` for a local smoke run |
| `--warmup` | profile (`ci`: 15s) | Warm-up per arm, not measured |
| `--cold-bursts` | profile (`ci`: 40) | Cold-grant probe bursts per arm |
| `--out` | a new temp directory | Where `report.json`, `report.md`, `samples-<arm>.jsonl` and `logs/` go |
| `--seed` | 1 | Seed of the schedule and the Zipf draws |
| `--control-only` | off | Run only the in-process arm, for harness work on hosts without the isolation profile |
| `--capacity` | none (`standard`) | `extensionHost.capacity` of the isolated arm as JSON, e.g. `'{"preset":"large"}'` or `'{"servingLanes":8,"callsPerLane":16}'`; the report names the config and the limits it resolved to |

A run takes about twice the steady duration plus start-up: the in-process control arm runs first,
then the isolated arm runs on fresh replicas with the same schedule.

Exit status: `0` when the run completed (whatever the budgets say) or was skipped, `1` when the
harness failed to produce data (setup failure, crash, or an arm with no successful call), `2` on a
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
using the replica's monotonic clock. Dispatch and first delta use the same-host wall-clock stamp
at replica acceptance and the fixture's own stamps. The driver records separate send and receive
timestamps and a round trip for traffic classification. The process table reports the p95 of
round trip minus replica latency for successful warm member connector calls, per replica and
phase. The difference includes inbound scheduling and both directions of IPC. The fairness
budgets use replica-local latency.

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
| `CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET` | Unix socket of a dedicated Docker Engine with user namespace remapping (or rootless with the systemd cgroup driver), cgroup v2 and the built-in seccomp profile. It must not be the daemon testcontainers uses. The user running the harness must be in the socket's non-zero group and must not be root (the guard runs as that user). |
| `CAPYBARA_ISOLATION_LOAD_IMAGE` | Local image ID (`sha256:…`) of the runtime built from this checkout and loaded on that Engine: `docker build --target extension-runtime -f docker/kernel.Dockerfile .` |
| `CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY` | Canonical guard state directory with `stage` and `binds` on one filesystem, prepared as in the deploy guide's "Supervised third-party extensions". The harness user must be able to write `stage`, and the Engine's remapped sandbox user must be able to traverse `binds`. |

The harness runs the guard from `packages/kernel/src/extensions/isolated/engine-proxy-main.ts` as its
own process on port 2376 and puts HAProxy with `docker/extension-engine-proxy/haproxy.cfg` in front
of it, as production does. It runs from a core checkout only.

## What runs

- **Infrastructure:** a PostgreSQL container whose Unix socket is bound to the host (the
  per-lane gates' upstream), Valkey, `startFakeModelServer`, `startFakeChannelServer` and
  `startFakeMcpServer`.
- **Fixtures** (`fixtures/extensions/isolation-load-*`): one tool each, with the I/O shape of a
  model provider (`stream`: paced server-sent deltas through `ctx.net`), a channel (`relay`: a card
  and its updates through `ctx.net`) and a connector (`lookup`: `ctx.kv`, a counter table through
  `ctx.db` and one MCP `tools/call` through `ctx.net`). Model providers and channels cannot run
  isolated on this base, because their contracts have no codec yet. The tools carry their traffic
  until the codec tasks land.
- **Arms:** `replicas` kernel applications in separate processes per arm, one org with the
  fixtures switched on through the org admin route, and the fake servers' loopback origins seeded
  as org network allowances. The control arm loads the fixture sources in process. The isolated
  arm declares the packed archives in `extensions`, without fixture trust and with
  `extensionHost.isolation`. **Isolation is forced through test config only:** the capability
  catalog is untouched.
- **Load** (§1 rules, `load-model.ts`): one closed-loop model stream per steady run (2% of
  members), Poisson connector calls at 0.2 per run per second, Poisson inbound channel events at
  0.002 per member per second. Members are drawn from a Zipf distribution (exponent 1.1). The
  second half of the steady window adds the heavy principals: automations making back-to-back
  connector calls at a fixed concurrency. Cold-grant probes are spread over the window. Each fences
  one replica's cached grants for the org (the catalog-hint path) and fires a burst of concurrent
  connector calls.
- **Calls** go to the registered tool handler on a replica, under the org scope, with the call
  context and effective config the tool pipeline passes. Both arms run the same code with the
  same config work.

## The report

`report.json` (machine-readable, `IsolationLoadReport` in `report.ts`) and `report.md` (the
summary). Added overhead is the isolated percentile minus the in-process percentile.

| Field | How it is measured |
| --- | --- |
| Added warm p50/p95/p99 | Successful warm member connector calls, by arm (`overhead.warm`). Model and channel too, under `overhead.byWorkload` |
| Added cold-grant p50/p95/p99 | The cold probe bursts (`overhead.cold`) |
| Dispatch | Replica acceptance to the fixture handler's first line, in both arms. The sandbox shares the host's wall clock, so this covers grant check, admission wait, lane start and transport; the report subtracts the arms |
| Queue time | `capybara.isolation.queue_seconds`: admission wait for a serving lane, plus `call_overhead_seconds` (kernel-side time before the frame reaches the lane, warm and cold) |
| Saturation | `capybara.isolation.lanes` (by state) and `lane_utilization` per plugin, sampled every second |
| Cold-wait ratio | `capybara.isolation.cold_wait` over calls admitted to a serving lane |
| Lane starts | `capybara.isolation.lane_starts` by reason and `lane_start_seconds` (admission to `initialize` returning), with lane exits (`lane_exits`) and failed starts (`lane_start_failures`) by reason, from the arm's start (warm-up included, where lanes start) to the end of the steady window |
| Rejections | `capybara.isolation.rejections` by reason (`queue_full`, `deadline`, `call_limit`, `preflight_limit`, `crash_backoff`; a lane's refused broker callbacks: `callback_budget`, `callback_limit`); the failed calls by error code as the harness saw them are listed too |
| Resources | Kernel replica CPU and RSS, per-process CPU and event-loop delay (driver, fake upstream and each replica), PostgreSQL backends of the arm's database by login, and sandbox count, memory and CPU from the Engine |
| Revocation | See below |

Queue time, saturation, lane starts, cold-wait and rejections come from the isolated host's own §7
metrics. Each replica process installs an in-memory OpenTelemetry reader as its global meter
provider before kernel startup. The driver collects each reader's metrics every second (`host-metrics.ts`): counters and histograms are the difference across the steady window,
gauges the samples inside it, summed over the arm's replicas; histogram percentiles are bucket
upper bounds. Added overhead stays a harness measurement, because it compares the two arms. The
report says so under "How this was measured".

Budgets (D3): warm p95 ≤ 5 ms and p99 ≤ 10 ms, cold p95 ≤ 20 ms and p99 ≤ 40 ms, zero rejections,
and revocation on the sibling replica within 5 s. The absolute budget for the isolated arm's
member p95 rise is 20%. It is marked `invalid: host/harness saturated` when control rises by
more than 20%. The isolated-minus-control rise check always reports PASS or MISS against
its 20 percentage point limit. Each arm's rise is shown overall and per replica, alongside
the count of heavy calls on each replica.
Also reported are the cold-wait ratio (≤ 0.1%), lane start p95 (≤ 1.5 s) and p99 (≤ 3 s),
added model time to first delta (≤ 10 ms) and throughput loss (≤ 5%).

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
- **`capacity`**: one replica on one reference-class host, a ramp per workload mix (below). It
  replaces the old declared `full` profile.

The fairness report includes baseline and loaded member admission and dispatch timings on the
replica carrying the heavy connector calls. The replica timestamps preflight, queue entry,
reservation, sandbox request send and handler completion. The fixture timestamps its own handler
start and finish, using the same host's clock as the replica. The report also records
child-reported PostgreSQL acquisition time by lane as untrusted telemetry and separates the host's direct and queued admission histograms. Linux runners with a readable
cgroup v2 collect each sandbox lane's CPU use and throttled periods. These diagnostics leave the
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
phase must stay at or below 5% throttled periods and 65% CPU of its quota. A lane is judged from
its first sample after it was ready, which is the first handler start on that lane. A lane that
starts during the phase is therefore not charged for its own start-up burst. The report also
shows the whole-phase values for reference, and the loaded replica's handler p95 rise minus the
unloaded replica's rise. The raw cgroup counters go to `lane-cpu-<arm>.jsonl` beside the samples.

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
  arms. The in-process control arm runs at the same load on every step, because the budgets are
  added overhead.
- **Pass.** A step passes when every §1 budget holds in the steady window and in the burst window:
  - warm p95/p99;
  - cold p95/p99;
  - time to first delta p95;
  - stream throughput loss;
  - lane start p95/p99;
  - cold-wait ratio;
  - no `overloaded` rejection.

  Each window is judged on its own samples and host metrics. Lanes mostly start before the
  window, so a window in which no lane started passes the lane-start budgets.

  An isolated arm without a single successful call counts as a miss (overload). A broken control
  arm ends the run.
- **Stop.** The ramp stops at the first miss, measures once halfway between the last pass and the
  miss (`--no-bisect` turns that off), and never runs more than `--max-steps` (12) steps. The last
  passing step is the sustainable load, rated in members as the sustained runs ÷ 2% and ÷ 3%, the
  smaller.
- **Fairness phase.** At the sustainable load the harness runs twice for `--fairness` (10m, half
  without and half with one heavy principal), with diagnostics:
  - with the adaptive cap;
  - with it off (`adaptiveCapLoopTargetPercent: 100`).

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
    per lane against §4's 120–300 MiB, node memory, kernel CPU, PostgreSQL backends, and the
    member rating;
  - the fairness phase and the observations.

  Each step keeps its own `report.json` and samples under `<mix>/step-NN-<members>/`.
- **Splitting a long run.** `--mixes` runs a subset. Each mix's run time is in the report, so a full
  run can be split into several maintenance windows.
- **PostgreSQL and Redis.** They run as containers on the same host. The per-lane PostgreSQL gate
  connects through a local Unix socket, so an external PostgreSQL needs a local socket proxy; that
  comes with the `scale` profile. `--postgres-host` and `--redis-host` describe the hosts in the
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
  (`/run/capybara-isolation-engine/engine.sock`);
- no `CAPYBARA_TEST_*_URL` is set (the run reaches no shared test service);
- the harness's isolation Engine is not the deployment's, and its state directory is new. `--prod-env
  /opt/capybara/.env` also refuses the deployment's `CAPYBARA_EXTENSION_ENGINE_SOCKET` and
  `CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY` if they live elsewhere;
- the harness's isolation Engine holds no container, and the state directory's `stage` and `binds` are
  empty;
- no test container publishes a port on anything but 127.0.0.1 or ::1;
- both dockerds report containerd namespaces of their own (not `moby` / `plugins.moby`; Docker 27
  or later reports them);
- testcontainers talks to the `DOCKER_HOST` dockerd (same daemon ID), not one chosen by
  `~/.testcontainers.properties` or a Docker context.

The guard, the kernel replicas (`http.host` 127.0.0.1 in the test kernel config, #1805),
PostgreSQL and Valkey listen on loopback. The fake upstreams listen on exactly two addresses: the
isolation Engine's bridge gateway, which the sandboxes reach without NAT, and loopback for the
in-process control arm.

The harness brings two dockerds of its own. Each has its own data root, exec root, pidfile, socket,
bridge and containerd namespaces, as CI's dedicated dockerd does. Neither touches iptables (no
`iptables`, `ip6tables` or `ip-masq`: several daemons managing the shared `DOCKER*` chains break each
other). Neither uses the containerd image store, so images and build cache stay in its data root. So
they leave the deployment's daemons, containerd and firewall alone. Run every step from a core
checkout:

```sh
# Record the firewall (rules only: comments and chain counters dropped) and the deployment's
# containers before the run.
rules() { sudo "$1" | grep -v '^#' | sed 's/ \[[0-9]*:[0-9]*\]$//'; }
rules iptables-save >/tmp/capybara-load-iptables.before
rules ip6tables-save >/tmp/capybara-load-ip6tables.before
docker --host unix:///var/run/docker.sock ps -a --format '{{.ID}}' | sort >/tmp/capybara-load-prod.before
sudo docker --host unix:///run/capybara-isolation-engine/engine.sock ps -a --format '{{.ID}}' \
  | sort >/tmp/capybara-load-engine.before

sudo mkdir -p /etc/capybara-load /var/lib/capybara-load/docker /var/lib/capybara-load/engine \
  /run/capybara-load-docker /run/capybara-load-engine
# The harness user joins the Engine socket's group and is not root (the guard runs as that user).
sudo groupadd -f capybara-load && sudo usermod -aG capybara-load "$USER"   # then log in again
sudo ip link add capyload0 type bridge && sudo ip addr add 10.213.9.1/24 dev capyload0
sudo ip link add capyload1 type bridge && sudo ip addr add 10.213.10.1/24 dev capyload1
sudo ip link set capyload0 up && sudo ip link set capyload1 up

# 1. Test containers (PostgreSQL, Valkey, HAProxy, the testcontainers reaper and port forwarder):
#    a plain dockerd whose ports publish on loopback only (through docker-proxy, no iptables).
sudo tee /etc/capybara-load/docker.json >/dev/null <<JSON
{
  "hosts": ["unix:///run/capybara-load-docker/docker.sock"],
  "group": "$(id -gn)",
  "data-root": "/var/lib/capybara-load/docker",
  "exec-root": "/run/capybara-load-docker/exec",
  "pidfile": "/run/capybara-load-docker/docker.pid",
  "containerd-namespace": "capyload",
  "containerd-plugins-namespace": "capyload-plugins",
  "bridge": "capyload0",
  "ip": "127.0.0.1",
  "iptables": false,
  "ip6tables": false,
  "ip-masq": false,
  "features": { "containerd-snapshotter": false }
}
JSON
# 2. Isolated sandboxes: user namespace remapping on cgroup v2 with the built-in seccomp profile,
#    as the deploy guide's "Supervised third-party extensions" describes.
sudo tee /etc/capybara-load/engine.json >/dev/null <<'JSON'
{
  "userns-remap": "default",
  "hosts": ["unix:///run/capybara-load-engine/engine.sock"],
  "group": "capybara-load",
  "data-root": "/var/lib/capybara-load/engine",
  "exec-root": "/run/capybara-load-engine/exec",
  "pidfile": "/run/capybara-load-engine/docker.pid",
  "containerd-namespace": "capyengine",
  "containerd-plugins-namespace": "capyengine-plugins",
  "exec-opts": ["native.cgroupdriver=systemd"],
  "bridge": "capyload1",
  "iptables": false,
  "ip6tables": false,
  "ip-masq": false,
  "features": { "containerd-snapshotter": false }
}
JSON
sudo sh -c 'dockerd --config-file /etc/capybara-load/docker.json >/run/capybara-load-docker/log 2>&1 &'
sudo sh -c 'dockerd --config-file /etc/capybara-load/engine.json >/run/capybara-load-engine/log 2>&1 &'

# From here on every docker command goes to the test dockerd unless it names another --host.
TEST=unix:///run/capybara-load-docker/docker.sock
ENGINE=unix:///run/capybara-load-engine/engine.sock
export DOCKER_HOST=$TEST
docker context show   # must print "default": no context overrides DOCKER_HOST

# The runtime image, built on the test dockerd and loaded into the harness Engine.
docker build --target extension-runtime -f docker/kernel.Dockerfile -t capybara-extension-runtime:load .
docker save capybara-extension-runtime:load | docker --host "$ENGINE" load
# A new guard state directory: stage and binds on one filesystem, owners as in the deploy guide.
sudo mkdir -p /srv/capybara-load/state/stage /srv/capybara-load/state/binds

CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET=/run/capybara-load-engine/engine.sock \
CAPYBARA_ISOLATION_LOAD_IMAGE="$(docker --host "$ENGINE" image inspect --format '{{.Id}}' \
  capybara-extension-runtime:load)" \
CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY=/srv/capybara-load/state \
  pnpm --filter @capybara-hq/testing isolation-load --profile capacity --reference-host \
  --prod-env /opt/capybara/.env --mixes reference --out /srv/capybara-load/out
```

Afterwards, remove everything of the run and nothing else:

```sh
# Containers of the run, then the two dockerds (by their own pidfiles). Every command names its
# daemon, so a lost DOCKER_HOST can never reach the deployment's.
TEST=unix:///run/capybara-load-docker/docker.sock
ENGINE=unix:///run/capybara-load-engine/engine.sock
docker --host "$TEST" ps -aq | xargs -r docker --host "$TEST" rm -f
docker --host "$ENGINE" ps -aq | xargs -r docker --host "$ENGINE" rm -f
sudo kill "$(cat /run/capybara-load-docker/docker.pid)" "$(cat /run/capybara-load-engine/docker.pid)"
unset DOCKER_HOST
# With a system containerd (/run/containerd/containerd.sock), the run's namespaces must hold
# nothing; ctr refuses to remove a namespace that still does, and that is a leftover to look at.
for ns in capyload capyload-plugins capyengine capyengine-plugins; do
  if sudo ctr namespaces ls -q | grep -qx "$ns"; then sudo ctr namespaces remove "$ns"; fi
done
sudo ip link del capyload0; sudo ip link del capyload1
sudo gpasswd -d "$USER" capybara-load && sudo groupdel capybara-load
# Data roots hold the images, the build cache and the containers' layers.
sudo rm -rf /etc/capybara-load /var/lib/capybara-load /run/capybara-load-docker \
  /run/capybara-load-engine /srv/capybara-load/state

# The firewall and the deployment's containers are as before.
rules iptables-save | diff /tmp/capybara-load-iptables.before -
rules ip6tables-save | diff /tmp/capybara-load-ip6tables.before -
docker --host unix:///var/run/docker.sock ps -a --format '{{.ID}}' | sort \
  | diff /tmp/capybara-load-prod.before -
sudo docker --host unix:///run/capybara-isolation-engine/engine.sock ps -a --format '{{.ID}}' \
  | sort | diff /tmp/capybara-load-engine.before -
```

All four `diff`s print nothing (run them in the shell that defined `rules`). The deployment's lane
containers may come and go, so compare its isolation Engine at a quiet moment. Keep `/srv/capybara-load/out` (the report) until it is archived.
