# 3.1b Guard per node (C3): implementation note

Approved 2026-12-11 with four additions (marked "Addition" below), implemented in the same PR.
Originally the approval draft for task 3.1b of [Wave 3.1](2026-12-04-extension-permission-model.md). Implementation
starts after maintainer approval. Basis: the [isolation capacity spec](../specs/2026-12-04-isolation-capacity-design.md)
§3 (scaling, prewarming), §4 "Engine and nodes" and §7, and the 2.7a prod baseline
(`capybara-ops/reports/2.7a/prod-baseline-2026-12-11/REPORT.md`). Refs #1519.

## Inputs

- **Measured (2.7a, prod, 4 vCPU / 15.1 GiB):** 73–80 MiB resident per `standard` sandbox,
  kernel RSS peak 527–563 MiB, lane start mean 3.1–3.2 s (userns start on Docker 26, kernel 4.18).
- **Still seen:** warm-up `ExtensionSandboxCapacityError`, mostly with 2 replicas. Today the guard
  admits 2 concurrent launches for all owners together (`engine-proxy.ts:30`), so a second
  replica's warm-up collides with the first one's.
- **Today's fixed limits:** 256 live sandboxes (`engine-vaults.ts:13`) at 192 MiB / 0.5 CPU each
  (`engine-policy.ts:34-35`). On the 15.1 GiB host that admits 48 GiB of memory limits.

Every default below is computed from the node the guard runs on. Nothing is tuned to the prod host;
it only serves as the worked example.

## 1. Node resources and the sandbox budget (guard)

- At startup the guard reads `MemTotal` and `NCPU` from its Engine's `/info`. That is the node, or
  the Engine's own limit when it runs constrained.
- `EXTENSION_ENGINE_SANDBOX_BUDGET`: memory for sandboxes, as a percentage of `MemTotal` (10–90 %)
  or an absolute size (`8GiB`, `6144MiB`). The default is **50 %**, the spec's `standard` preset.
  The other half covers the kernel pods (about 550 MiB each, measured), the Engine and the OS.
  An invalid value fails guard startup with the variable named: the guard is a security boundary
  and does not guess.
- Worked examples: 15.1 GiB → 7.55 GiB; 8 GiB laptop → 4 GiB; 64 GiB node → 32 GiB.
- **Addition (cgroups and Kubernetes):** Docker reads `MemTotal` from `/proc/meminfo`, which no
  cgroup limits. Checked: inside a container limited to 256 MiB on an 8 GiB Engine,
  `/proc/meminfo` and the Engine's `MemTotal` both show 8 GiB. An Engine in a limited container or
  pod therefore reports the whole host. On Kubernetes, set `EXTENSION_ENGINE_SANDBOX_BUDGET` to
  allocatable memory minus the other workloads; `docs/deploy/README.md` ("Engine guard
  capacity") and the Compose guard service say so.

## 2. Class resources

- The launch body gains `class: "standard" | "stream" | "control"`, validated as strictly as
  today's fields: an exact key set and a known value, otherwise 403. The kernel only names the class
  (it already has `LaneClass` per lane). The guard still builds the whole create request.
- Default class table, each value capped by a guard ceiling:

  | Class | Memory | CPU | Note |
  | --- | --- | --- | --- |
  | `standard` | 192 MiB | 0.5 | Unchanged. Measured RSS is 73–80 MiB, so headroom is 2.4×. Lowering it waits for measurements at sustainable load. |
  | `control` | 192 MiB | 0.5 | Setup checks and registration run the same plugin code. |
  | `stream` | 384 MiB | 1.0 | §4 plans 300 MiB resident at 200 streams. Not yet measured: model-heavy found no sustainable step. |

- Overrides per node: `EXTENSION_ENGINE_<CLASS>_MEMORY` and `EXTENSION_ENGINE_<CLASS>_CPUS`.
  Memory must lie between 64 MiB and budget / 4; CPUs between 0.1 and `NCPU`. Out of range fails
  startup.
- Each sandbox gets a label `com.capybara.extension-sandbox.class`, and its vault a `class` file
  (review L1), so admission state can be rebuilt after a restart, even for a vault whose container
  was not created yet (§6).

## 3. Live sandboxes: `maxSandboxes` and owner floors

- `EXTENSION_ENGINE_MAX_SANDBOXES` defaults to `floor(budget / standard memory)`, with a hard maximum
  of 4,096. Worked examples: 40 at 15.1 GiB, 21 at 8 GiB, 170 at 64 GiB.
- Admission checks both the **count** and the **reserved memory**, where reserved memory is the sum
  of class memory limits. A `stream` sandbox therefore uses two `standard` slots of memory.
  Reservations, not live RSS, decide admission: limits are what the cgroups enforce, and measured
  RSS sits well below them.
- **Owner floors (spec §4).** Owners are the kernel incarnations, the hash of the per-process
  owner secret. **Addition (liveness), revised by review M2:** an owner is live while it
  holds a sandbox or started a launch in the last 30 s; budget reads and attaches do not count. An
  idle replica therefore keeps no floor and a busy one can use the whole node, which a unit test
  covers. An incarnation from before a kernel restart stops counting once it holds nothing and 30 s
  have passed; its sandboxes still count against the node until they end. At most 64 live owners
  get a floor (the earliest); later ones share what is left. Owners are self-declared, so the guard
  trusts every caller on its internal network, which only kernels reach (the deploy docs say so). With `n` owners, each is
  guaranteed `floor(maxSandboxes / n)` sandboxes and `floor(budget / n)` memory. Owner `o` is
  admitted when:

  `used + new ≤ limit − Σ over other owners p of max(0, floor − used_p)`

  This is checked separately for count and for memory. The rest is first come, first served. A
  pod that holds many idle lanes cannot fill the node past the other pods' floors.
- A refusal returns the existing 503 `extension_sandbox_capacity`, with `kind: "vaults"` for
  count or a new `kind: "budget"` for memory. The kernel already classifies both as
  `engine_capacity`: no crash, no backoff.

## 4. Launch fair share

- `EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES` defaults to `clamp(2 × NCPU, 2, 8)`: 8 at 4 vCPU,
  4 at 2 vCPU. Launches are CPU and Engine bound, so the default follows the node's CPUs.
- The launch body gains `priority: "demand" | "prewarm"`.
  - The kernel maps the start reasons `demand`, `pressure`, `crash`, `registration` and
    `setup_check` to `demand`.
  - It maps `prewarm` and `cutover` to `prewarm`.
- Admission becomes a short queue in the guard instead of an immediate refusal:
  - When a slot frees, waiting `demand` launches go first; among them the owner holding the
    fewest slots goes first, then arrival order, so the owners take turns. `prewarm` launches
    follow.
  - `prewarm` may hold at most `max − ceil(max / 4)` slots (6 of 8, 1 of 2). A cold start always
    finds a slot within one launch duration.
  - While another owner waits, an owner holds at most `ceil(max / waiting owners)` slots.
  - A waiter gives up after 5 s with today's 503 `kind: "launches"`. That is half the guard's
    10 s request timeout, with a launch taking about 3.1 s on prod. At most `4 × max` waiters are
    held; beyond that the refusal is immediate.
- **Review M1:** the wait queue holds at most `4 × max`, and each owner at most
  `max(2, ceil(4 × max ÷ live owners))`. A `demand` launch that finds either full takes the place of
  a waiting `prewarm` launch, which is refused with `launches` (transient: the kernel queues it
  again). A queued launch's reservation is released at once when it is evicted, cancelled or times
  out.
- **Review M3:** a launch whose caller closed its request is dropped. Its waiter leaves the queue;
  a launch not yet created is skipped; a container created after the caller left is removed at
  once and its reservation released.
- Together these give the plan's test, "prewarm doesn't block a cold start". They also remove the
  2-replica warm-up refusals seen in 2.7a.
- **Addition (2.7c(b)):** a test of two owners cold-starting at once beyond the slots. Their
  launches wait and alternate, and none is refused, at both the scheduler and the guard level.
  The #1833 reproduction (`sharedGuard` in `isolated-lanes.test.ts`) switches to the queueing
  rules, and its `it.fails` becomes `it`, once #1833 is on main.
- The kernel's create request deadline becomes the guard's 10 s request timeout, up from the
  5 s Engine call deadline, so a launch queued at the guard is not cut off by the kernel.

## Interface: refusal kinds (agreed with 2.7c(b), e428ff0f)

A capacity refusal is a 503 `{ code: "extension_sandbox_capacity", kind, limit, message }`. The
kernel raises `ExtensionSandboxCapacityError` with a required `readonly kind:
ExtensionEngineCapacityKind`, validated against `EXTENSION_ENGINE_CAPACITY_KINDS`.

| `kind` | Meaning | `limit` | Kernel |
| --- | --- | --- | --- |
| `launches` | No launch slot within the guard's 5 s wait, or the wait queue is full | Slots | Transient. The follow-up PR (e428ff0f, after 3.1b) queues the call again within its deadline and cold start budget |
| `sandboxes` | Live sandbox count reached, keeping other live owners' floors (was `vaults`) | Sandboxes | Fails at once |
| `budget` | No sandbox memory for this class, keeping other live owners' floors | Bytes | Fails at once |

## 5. Node budget reporting

- New guard route `GET /v1.44/capybara/budget`, with the same owner header check as every guard
  route. It returns:
  - `memoryBytes` (node) and `budgetBytes`;
  - `reservedBytes` and `sandboxes` / `maxSandboxes`;
  - the caller's `owner: { sandboxes, reservedBytes, floorSandboxes, floorBytes }`;
  - `launches: { max, active, waiting }`;
  - the class table.

  "Used" means reserved, as in §3.
- **Kernel.** One reader per replica polls the guard every 5 s through the existing Engine
  client. The reading is a replica-local hint; the guard stays authoritative. It feeds:
  - the gauge `capybara_isolation_node_sandbox_bytes{kind="used"|"budget"}` (§7);
  - the scale-up check. Before a start for `pressure`, `prewarm` or `cutover`, the lane group
    requires free memory ≥ the class memory, in both the node total and its owner share.
    Otherwise it does not start: `capybara_isolation_rejections_total{reason="node_budget"}`
    counts it, and work keeps queueing on the existing lanes, which are never evicted (§3).
    After a refusal, scale-up starts wait 1 s before the reading is checked again; the scheduler
    wakes then instead of retrying on every pass.
  - **Review M4:** a guard refusal of kind `sandboxes` or `budget` does the same for **every**
    start, including a group's first lane and crash replacements: no start for 1 s, and the
    reading is refreshed. A `launches` refusal is transient and changes nothing here.
  - The first lane of a group for `demand`, and `crash` replacements, always go to the guard,
    which decides. A reading older than 15 s never blocks a start.

## 6. Restart and recovery

- At startup the guard rebuilds count, memory and owner tables from the inventory it already
  verifies (`vaults.recover`), using the class label.
- A sandbox without the label was created by today's guard with today's resources, so it counts
  as `standard`. That is its actual reservation, not a compatibility path.
- The guard's in-memory state (reservations, launch queue) is per node by design: one guard per
  node, decision D2. It is not kernel replica state. It holds no timers beyond the waiters'
  deadlines, which are cleared on admission or refusal.

## 7. Config and docs

- Node-level settings live in the guard's environment, not in `KernelConfigSchema`: kernel
  replicas on one node share one guard. The kernel needs no new config.
- `docs/deploy/README.md` gets the guard environment table and the sizing examples above. The
  Compose guard service gets the variables as comments. The full Compose and Kubernetes docs stay
  in 3.2f.
- Changesets: `@capybara-hq/kernel` and `@capybara-hq/capybara` (images).

## 8. Tests

- **Unit** (new files, added to the unit list):
  - admission math: floors, the count and memory checks, unlabeled sandboxes;
  - the launch scheduler: priority, round robin, the prewarm reserve, waiting-owner shares, the
    wait bound. Driven by deferred promises and an injected clock, with no sleeps.
- **Guard container test** (`extension-engine-proxy.container.test.ts`):
  - class resources applied (`HostConfig.Memory`, `NanoCpus`);
  - count and budget refusals;
  - owner floors with two owners;
  - prewarm doesn't block a cold start: owner A floods prewarm launches, and owner B's demand
    launch is admitted while they run;
  - the budget route values;
  - rebuild after a guard restart.
- **Kernel:** a scale-up refused on budget (a fake guard reading) with the rejection metric,
  first-lane demand and crash starts not blocked, and a stale reading not blocking.
- **Evidence in the PR:** the isolation-load `ci` profile with 2 replicas, before and after, for
  the warm-up `engine_capacity` count.

## 9. Files

- `isolated/engine-proxy.ts`, `engine-proxy-main.ts`, `engine-vaults.ts`, `engine-policy.ts`
- new `isolated/engine-admission.ts`: the pure admission math and launch scheduler
- `isolated/sandbox.ts`: class and priority in the launch body, the budget read
- `isolated/lanes.ts`: the scale-up check
- `isolated/metrics.ts`: the gauge and the rejection reason
- `docs/deploy/README.md`, `docker/compose*.yaml` (comments)
- tests as in §8

Risk: high. The guard is the trust boundary in front of the Engine, so the PR is reviewed alone,
on the most capable model.

## Defaults to approve

1. Budget 50 % of the Engine's `MemTotal`.
2. `maxSandboxes = floor(budget / 192 MiB)`, hard maximum 4,096.
3. Classes: `standard` and `control` 192 MiB / 0.5 CPU (unchanged), `stream` 384 MiB / 1.0 CPU.
4. Launches `clamp(2 × NCPU, 2, 8)`, a quarter of the slots reserved for demand, a 5 s guard
   wait.
5. Owner floors on both count and memory; first come, first served above the floors.
