# Sizing isolated extensions

Use the [capacity specification](../superpowers/specs/2026-12-04-isolation-capacity-design.md)
and the measurements from the release candidate. A reference node has **4 vCPU and 16 GiB**.
Each figure must be within 10% of its target. A 4 vCPU, 15 GiB node qualifies. Keep results
for other sizes in separate rows. Run only in an approved, exclusive maintenance window.

## Run the profiles

Both workflows are manual only. Restrict the `isolation-reference` environment and the two
self-hosted runner groups to approved refs and operators. Before a run follow the
[reference host setup](../../packages/testing/src/isolation-load/README.md) on every replica.
Use a dedicated non-root load account, a separate test dockerd publishing only on loopback,
a separate user-namespaced isolation Engine with an empty state directory, a matching runtime
image, and the guard. Never point the harness at deployment databases, Redis, networks, sockets,
data directories or volumes. Do not source a deployment environment file. Leave external service
variables unset. Keep normal SSH host key verification enabled.

Every kernel host runs the harness in the production CPU weight layout
([CPU weights](../../docker/isolation-host/README.md#cpu-weights), #1519): the slices with weights
1000 / 400 / 400 / 100, the harness below `capybara-kernel.slice`, the harness Engine's lanes in
`capybara-lanes.slice`. The harness refuses a `--reference-host` run started anywhere else and
records the weights in the report. On a self-hosted runner, add `Slice=capybara-kernel.slice` to
the runner service's `[Service]` section (`systemctl edit actions.runner.<name>.service`) and
restart it.

### Single node (4.3a)

Use **Isolation load capacity** on the `isolation-capacity` runner group. Select one mix per
maintenance window or all four. The runner needs the test engine settings in its environment.
The equivalent command, with an absolute output directory, is

```sh
pnpm --filter @capybara-hq/testing isolation-load --profile capacity --reference-host \
  --mixes reference --out "$OUT"
```

A step holds the steady peak for five minutes and bursts for one minute on each arm.
The harness increases members from 500 by a factor of 1.25, bisects once after a miss and
reports the last pass. A run reaching the step limit gives a lower bound. Do not substitute
a skipped profile or a failed first step for a capacity measurement. Retain the
`capacity-report.json` and Markdown artifacts with the exact commit and image.

### Two and three nodes (4.3b)

Use **Isolation load scale** on an independent controller in the `isolation-scale` runner
group. Supply the capacity workflow run ID for the reference mix at the same commit. Run
once with two replicas, then with three. The first host carries the data services and one
kernel replica. Each other host carries one replica. Each uses its own isolation Engine.
The report records host descriptions and mean PostgreSQL round-trip time. Local drivers
and fake upstreams on every host and the first host's data services consume measured CPU
and memory. Keep that placement fixed when comparing results.

1. Install the same clean checkout, dependencies, Node 24, OpenSSL and pnpm on each host. As
   root, from a root-owned copy of `docker/isolation-host/setup.sh` at the checkout's commit, run
   `load-engine` and then `scale-agent` ([the scale agent unit](../../docker/isolation-host/README.md#the-scale-agent-unit)).
   The agent runs as a socket-activated systemd unit in `capybara-kernel.slice`, as the load
   account, with a read-only file system except the guard's state directory and a private `/tmp`.
   The load account can only start it, by connecting to its socket, and stop it, by closing the
   connection. It gets no sudo or polkit grant. Put the dedicated engine variables in the
   `--agent-env` file, plus `CAPYBARA_SCALE_SERVICE_ADDRESS` (host 1's private IPv4 address) on
   host 1. The file may not set `NODE_EXTRA_CA_CERTS`: only a run's replica processes trust the
   run's CA, through their own environment. Rerun `scale-agent`
   with the new checkout before every run. A `--reference-host` run refuses an agent started
   anywhere else, such as a wrapper in the load account's SSH session.
2. Reserve ports 29451 (PostgreSQL) and 29452 (Valkey) exclusively on host 1, on loopback and
   on its private address, for the run. Abort on any conflict. Do not reuse listeners or
   substitute ports. Host 1's agent checks the reserved ports on both addresses before it starts
   the containers, and refuses any other published binding beyond loopback. Allow only the
   secondaries' addresses to reach the two ports in host 1's firewall and drop everything else.
   The agents have no port: each speaks over its controller's SSH session.

   The secondaries reach both services **directly** over the private network, never through a
   tunnel. On the reference hosts an SSH forward held the second segment of a response until the
   peer's delayed ACK: about 40 ms per statement on the secondary's isolated arm (firstSql p50
   42 ms against 0.7 ms on host 1). The two-message borrow prelude showed it as well. With a
   tunnel, a secondary measures the tunnel instead of the product.
   The service host creates a fresh Valkey run nonce with SET NX. On every attachment the
   first command must be an unauthenticated PING returning NOAUTH. The same connection then
   authenticates and reads back the expected nonce. A missing or different nonce aborts the run.
3. Use dedicated load accounts **outside the docker group**, with access only to the
   dedicated test Engines. Deny access to deployment sockets, data and credentials.
   Restrict them in sshd (`Match User` blocks) to public key authentication, keys in root-owned
   files (`AuthorizedKeysFile`), `AllowTcpForwarding no`, `AllowStreamLocalForwarding no`,
   `PermitTunnel no`, `PermitTTY no`, `AllowAgentForwarding no`, `X11Forwarding no` and
   `PermitUserRC no`; `scale-agent` refuses to install without these settings. Leave
   `PermitUserEnvironment` off. Do not grant interactive sessions.
   The load account is effectively root on its host through the rootful test dockerd. Use these
   steps on lab load hosts only, never on a production host.
4. Create a distinct run-only SSH key for the controller. Install this mandatory authorized_keys
   entry on each replica with the actual public key and the controller's source address.
   `/usr/local/libexec/capybara-scale-agent` is the root-owned wrapper that `scale-agent`
   installs. Protect the checkout, the wrapper and the key files from modification by the load
   accounts.

   ```text
   restrict,command="/usr/local/libexec/capybara-scale-agent",from="<controller-address>" <controller-public-key>
   ```

   The controller key can only start the agent: its one session carries the bootstrap and the
   whole run over stdin and stdout, with no forwarding, TTY or shell. Configure dedicated aliases
   in the operator's existing SSH configuration with the matching IdentityFile, verified host keys
   and no additional forwards (the controller also passes `ClearAllForwardings=yes`). The SSH
   session is the agent's only entry, so no bootstrap secret is needed. Keep all private keys and
   hostnames outside the repository and artifacts. Place the private key on the controller only
   for the run. On every exit, including interruption, revoke the key by removing its
   authorized_keys entries and delete it.
5. Set the protected environment secrets `SCALE_TWO` and `SCALE_THREE` to ordered comma-separated
   SSH aliases, first host first. For a local controller set `CAPYBARA_SCALE_AGENTS` instead.

   ```sh
   pnpm --filter @capybara-hq/testing isolation-load --profile scale \
     --baseline "$CAPACITY_REPORT" --out "$OUT"
   ```

   Before the formal run, prove the wiring with the same agents, keys and aliases. The smoke
   runs one synchronized 100-member step on every host and writes `scale-smoke.json`, marked
   `evidence: false`. It needs no baseline. It is not part of 4.3b, supplies no sizing data and
   awards no rating. Its step is a `smoke` task, which the agents measure at a warm-sample floor
   of 100 instead of 1000, so it takes minutes, not hours. The floor is fixed in the agent: no
   controller command can lower it, and ramp, soak and fairness steps always keep 1000.

   ```sh
   node_modules/.bin/tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source \
     packages/testing/src/isolation-load/scale-smoke-entry.ts --out "$OUT"
   ```

The harness creates a private network and fresh PostgreSQL and Valkey containers with unique
names, the reserved ports on loopback and host 1's private address, and disposable storage on
host 1. The secondary agents connect to both services directly at that address. One CA created
for this run signs a server certificate naming `127.0.0.1` and the private address. PostgreSQL
and Valkey (TLS only, no plain port) both use it. The kernel leaves
`extensionHost.isolation.postgresSocket` unset. Its multiplexer uses `sslmode=verify-full` and a
local `sslrootcert` for the run's CA. The replicas reach Valkey over `rediss://` and trust the CA
through their own `NODE_EXTRA_CA_CERTS`, which no other process gets. Children keep their
per-lane Unix sockets. The CA signing key is discarded after signing. The server key stays on the
service host. Teardown removes containers and their anonymous volumes, removes the network and
removes certificate directories.
Only the aggregate reports are uploaded. After an interrupted run confirm cleanup on the
dedicated test daemon before reusing it. Never prune a deployment daemon.

After a forced kill or an interrupted run, check `systemctl list-units 'capybara-scale-agent@*'`
on every host. An instance ends when its session closes. systemd then stops every process left in
its cgroup and removes its private `/tmp` and its `TMPDIR` (`/run/capybara-scale-agent/INSTANCE`)
with the step directories. Never match processes by name.
Normal cleanup requests worker shutdown over IPC and escalates only for a live group leader the
agent started. Containers on host 1's test daemon outlive the agent: confirm their removal as above.

A step that fails, or that reports failed calls, is kept before its directory goes: its logs,
samples and reports (`.log`, `.jsonl`, `.json`, at most the last 32 MiB of each file and 256 MiB
per step) go to `failed-steps/TIMESTAMP-host-N-step-M` in the guard state directory
(`CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY`), mode 0700, with a `kept.json` listing what was
copied. Each keep prunes the directory to the newest three steps and nothing older than seven
days. Kernel logs can hold the run's disposable service credentials: treat these as run data, and
remove `failed-steps` on every host after the run. The agent's journal names the kept path, and
reports a failing arm's own error before any error from closing it. Each replica's row also lists
its failed calls by class (`failures`: error code, workload, phase, sample kind, count, first and
last issue time in the window), and a barrier mismatch names the stage each host reached.

For each replica in ramp step details, soak and fairness, inspect `hostResources.samples`
at the step boundaries and every ten seconds. Host busy percent covers the preceding
interval. Non-free bytes include filesystem cache. Host 1 also records PostgreSQL and
Valkey memory usage and cumulative CPU nanoseconds. Divide the change in CPU nanoseconds
by elapsed nanoseconds to get cores. Check `unavailable` for missed intermediate samples.
Compare these with `usage` for each arm's kernel and per-phase driver and upstream CPU
cores and peak RSS. Host totals include all these processes and unrelated system activity.

Each synchronized reference step needs complete results from every replica. At the last pass
the harness runs a 30-minute steady window and a burst, rotates the worker processes one at
a time and installs a new connector revision. It measures revocation and epoch-outage
refusal, cancellation and recovery per replica. The fairness run adds a heavy principal
and a competing org at the same member rate. Check the window budgets, failures, transitions
and per-replica timings in `scale-report.json`. Require a ratio of at least 0.8 at both sizes,
zero overloads, no capacity dip (failed or empty transition windows, too few overlapping streams or more than 5% throughput loss fail), the five-second authority bounds and at most 20% p95 rise.
Two loopback agents test orchestration only and never supply sizing data.

## First-release reference (4.3b, 2026-12-19)

The 4.3b round (maintainer ruling 2026-12-19) ran once at commit 73c511276. It used two
reference-class hosts with one kernel replica each and the reference mix at N = 500 members per
replica. Each host ran N for 10 min, then 2N = 1000 for 10 min and back to N for 10 min on the
same stack (`packages/testing/src/isolation-load/scale-reference.ts`). This is a rough reference
for the first release. It is not a capacity guarantee, and the sizing table below stays pending.

| Phase (per replica) | Calls per host | Failed / `overloaded` / hung | Isolated warm p50 / p95 / p99 | End-to-end p99 | Model first delta p95 |
| --- | ---: | --- | --- | --- | --- |
| N = 500 | 5,910–5,977 | 0 / 0 / 0 | 5.6–5.8 / 7.9–8.6 / 13.4–13.7 ms | ≤ 14.1 ms | 52–54 ms |
| 2N = 1000 | 9,698–9,762 | 0 / 0 / 0 | 6.6–6.7 / 10.8–11.9 / 17.2–21.3 ms | ≤ 23.5 ms | 55 ms |
| Back to N | 4,967–4,979 | 0 / 0 / 0 | 6.5–6.6 / 9.0–9.7 / 14.5 ms | ≤ 15.2 ms | 52–54 ms |

Latency is a warm member connector call, measured from replica acceptance to the handler's
reply. End-to-end is the same call measured by the caller, from issue to answer. Back at N, every
minute's warm p95 and p99 were at N levels from the first minute on. The in-process control arm
measured p99 of about 5 ms at N and 6 ms at 2N.

Resources per host: CPU peaked at 29–48%, and non-free memory peaked at 4.9–5.4 GiB. The isolated
kernel used 0.10–0.15 cores, with an RSS peak of 0.56–0.71 GiB. The control kernel used
0.04–0.06 cores, with an RSS peak of 0.53–0.54 GiB. The first host also ran PostgreSQL and
Valkey, and every host ran its own load drivers and fake upstreams.

## Sizing table

Every measurement cell is **pending 4.3**. Record PostgreSQL and Valkey versions, vCPU,
memory and placement, kernel and supervisor revision, runtime image, actual lanes and
backend peaks next to each row.

| Mix | Members/vCPU | Members/GiB | Concurrent calls / streams | Lanes / MiB per lane | Ratio 2 / 3 | PostgreSQL / Valkey sizes |
| --- | --- | --- | --- | --- | --- | --- |
| Reference | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 |
| Model ×3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 |
| Channel ×3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 |
| Connector ×3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 | pending 4.3 |

For mix m let H(m) be the smaller of 4 times members/vCPU and 16 times members/GiB.
Divide each org's members by its H(m) and sum the host fractions. For multiple hosts divide
by the measured scaling ratio R for that topology, round up, then add one spare node.
R is sustainable members on N hosts divided by N times the single-host result. Only the
reference mix has a scheduled scaling measurement. Measure other topologies or mixes before
treating an extrapolation as a guarantee. The acceptance floor is not a measured ratio.

| Reference workload | Members | Steady runs (2%) | Burst streams (3%) | Burst tools/s | Inbound/s | Reference hosts including spare |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 100k + 4 × 5k | 120,000 | 2,400 | 3,600 | 720 | 240 | ceil(120000 / (H × R)) + 1 |
| 4 × 5k | 20,000 | 400 | 600 | 120 | 40 | ceil(20000 / (H × R)) + 1 |

These are workload inputs. Host counts remain pending 4.3. Each burst run offers 0.2 tool
calls/s and each member offers 0.002 inbound events/s.

## Alerts

Load [the Prometheus examples](alerts/isolation-capacity.yaml) after confirming exporter
naming. Set the group threshold to the deployed maxLanesPerGroup (8 in the standard preset).
Small orgs share the other bucket, so a full group alert is an investigation signal.
The rejection counter records all overload causes, including node_budget. The warm histogram is host telemetry. Measure the added overhead against the control arm
in the harness. The outbound pool alert uses only queued requests by plugin. Its 50 ms
threshold is an example for tuning, independent of the latency budgets.
