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

1. **Blocked until the 4.3b agent unit ships (#1519).** A `--reference-host` scale run started
   through the sshd wrapper described here refuses to start; do not run scale until the systemd
   unit below replaces it.
   Install the same clean checkout, dependencies, Node 24, OpenSSL and pnpm on each host.
   In the load account create an executable `$HOME/capybara-scale-agent` outside the repository.
   Set the dedicated engine variables there, change to the checkout root and end with
   the command below. Keep stdout clear for the handshake and disable shell tracing.
   sshd starts the wrapper in the load account's session, outside `capybara-kernel.slice`, and the
   load account cannot move itself there, so a `--reference-host` scale run refuses to start that
   way. The agent instead runs as a systemd service with `Slice=capybara-kernel.slice`, installed by
   root (`setup.sh` or the scale preparation script); the load account may only start and stop
   that one unit (a polkit rule or the unit's own settings), never general sudo. That service is
   delivered with the 4.3b preparation (coordinator ruling 2026-12-19, #1519).

   ```sh
   exec node_modules/.bin/tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source \
     packages/testing/src/isolation-load/scale-entry.ts
   ```

2. Reserve IPv4 loopback ports 29451 (PostgreSQL) and 29452 (Valkey) exclusively on host 1
   and 29453 (agent) on each host for the run. Abort on any conflict. Do not reuse listeners
   or substitute ports. The harness checks the exact destination for each forward. Only
   the secondary's local tunnel endpoints use dynamically allocated ports. All agents
   check their reserved listeners before host 1 starts the containers. The service host
   creates a fresh Valkey run nonce with SET NX. On every attachment the first command
   must be an unauthenticated PING returning NOAUTH. The same connection then authenticates
   and reads back the expected nonce. A missing or different nonce aborts the run.
3. Use dedicated load accounts **outside the docker group**, with access only to the
   dedicated test Engines. Deny access to deployment sockets, data and credentials.
   Use a separate forwarding-only account on host 1 with no Engine access. Restrict both
   accounts in sshd to public key authentication, local TCP forwarding only
   (`AllowTcpForwarding local`), `AllowStreamLocalForwarding no`, `PermitTunnel no`,
   `PermitTTY no`, `AllowAgentForwarding no` and `X11Forwarding no`. Disable user rc
   files and user environment overrides. Do not grant interactive sessions.
4. Create distinct run-only SSH keys. Install these mandatory authorized_keys entries
   with the actual public keys and the absolute path of the administrator-controlled
   wrapper. The first entry goes on host 1 for each secondary's forwarding key. The second
   goes on each replica for its controller key. Protect the wrapper, checkout and key
   restrictions from modification by the load accounts.

   ```text
   restrict,port-forwarding,permitopen="127.0.0.1:29451",permitopen="127.0.0.1:29452",command="/bin/false" <secondary-public-key>
   restrict,port-forwarding,permitopen="127.0.0.1:29453",command="/absolute/path/to/capybara-scale-agent" <controller-public-key>
   ```

   The secondary uses `ssh -N` with a local readiness signal. The controller can start
   only the forced wrapper and forward only to the agent. Neither key grants a shell.
   Configure dedicated aliases in the operator's existing SSH configuration with the
   matching IdentityFile, verified host keys and no additional forwards. On each secondary
   set `CAPYBARA_SCALE_SERVICE_ALIAS` in its wrapper to the forwarding account alias.
   The controller delivers a fresh secret over SSH stdin for a single authenticated
   session through the tunnel. Keep all private keys and hostnames outside the repository
   and artifacts. Place private keys on secondaries and the controller only for the run.
   On every exit, including interruption, terminate open tunnels, revoke all these keys
   by removing their authorized_keys entries and delete all temporary private keys.
5. Set the protected environment secrets `SCALE_TWO` and `SCALE_THREE` to ordered comma-separated
   SSH aliases, first host first. For a local controller set `CAPYBARA_SCALE_AGENTS` instead.

   ```sh
   pnpm --filter @capybara-hq/testing isolation-load --profile scale \
     --baseline "$CAPACITY_REPORT" --out "$OUT"
   ```

The harness creates a private network and fresh PostgreSQL and Valkey containers with unique
names, reserved loopback ports and disposable storage on host 1. The secondary
agents forward both services over SSH. The kernel leaves `extensionHost.isolation.postgresSocket`
unset. Its multiplexer uses `sslmode=verify-full` and a local `sslrootcert` for a CA created
for this run. Children keep their per-lane Unix sockets. The CA signing key is discarded
after signing. The server key stays on the service host. Teardown stops the tunnels, removes
containers and their anonymous volumes, removes the network and removes certificate directories.
Only the aggregate reports are uploaded. After an interrupted run confirm cleanup on the
dedicated test daemon before reusing it. Never prune a deployment daemon.

After a forced kill, inspect the affected account's private `$TMPDIR/isolation-scale-*`
directories (normally under `/tmp`). Each step records its own worker group leaders in
`logs/*.pgid` below the step directory. For each recorded PGID inspect
`ps -eo user,pid,ppid,pgid,lstart,args` locally and select rows by exact PGID. Verify the
account, launch time, checkout and run before signalling any surviving group. IDs can be
reused. Never match by process name or signal an unverified group. Normal cleanup requests
worker shutdown over IPC and escalates only for a live group leader the agent started.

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
