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

1. Install the same clean checkout, dependencies, Node 24, OpenSSL and pnpm on each host.
   In the load account create an executable `$HOME/capybara-scale-agent` outside the repository.
   Set the dedicated engine variables there, change to the checkout root and end with
   the command below. Keep stdout clear for the handshake and disable shell tracing.

   ```sh
   exec node_modules/.bin/tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source \
     packages/testing/src/isolation-load/scale-entry.ts
   ```

2. Configure SSH aliases in the operator's existing configuration. The controller needs
   batch access to each load account, including TCP forwarding. On each secondary set
   `CAPYBARA_SCALE_SERVICE_ALIAS` in its wrapper to a local SSH alias for the first load account.
   The agent listens only on 127.0.0.1. The controller delivers a fresh secret over SSH stdin
   for a single authenticated session through an SSH tunnel. No token appears in arguments,
   logs or reports. Store neither hostnames nor private keys in this repository.
3. Set the protected environment secrets `SCALE_TWO` and `SCALE_THREE` to ordered comma-separated
   SSH aliases, first host first. For a local controller set `CAPYBARA_SCALE_AGENTS` instead.

   ```sh
   pnpm --filter @capybara-hq/testing isolation-load --profile scale \
     --baseline "$CAPACITY_REPORT" --out "$OUT"
   ```

The harness creates a private network and fresh PostgreSQL and Valkey containers with unique
names, dynamically assigned loopback ports and disposable storage on host 1. The secondary
agents forward both services over SSH. The kernel leaves `extensionHost.isolation.postgresSocket`
unset. Its multiplexer uses `sslmode=verify-full` and a local `sslrootcert` for a CA created
for this run. Children keep their per-lane Unix sockets. The CA signing key is discarded
after signing. The server key stays on the service host. Teardown stops the tunnels, removes
containers and their anonymous volumes, removes the network and removes certificate directories.
Only the aggregate reports are uploaded. After an interrupted run confirm cleanup on the
dedicated test daemon before reusing it. Never prune a deployment daemon.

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
