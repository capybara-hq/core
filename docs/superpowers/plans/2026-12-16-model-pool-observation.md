# Model-heavy pool observation implementation plan

> Draft for maintainer review. Execute the tasks in order only after the design and plan are approved.

**Goal** — Produce independently verifiable model pool windows for the selected H2 step while preserving the existing capacity decision.

**Architecture** — Decode the existing worker metrics and validate three cumulative cuts in a pure reducer. Use the existing arm RPC and write an optional per-arm JSON projection in the harness.

**Tech stack** — TypeScript, existing OpenTelemetry reader, pnpm and Vitest.

**Spec** — [Model-heavy pool observation design](../specs/2026-12-16-model-pool-observation-design.md), SHA-256 `8522a025b2a858085e4cdd61916e57ebd87f11b17a6bea18c9d0486d71cd1b8d`. All measurements in the fixtures are synthetic.

## Global constraints

- Obtain maintainer review of the design, then the plan. Use the repository spec and plan workflow before implementation. Work in a task worktree.
- Use the [offline fixture matrix](#offline-fixture-matrix) below for inputs and expected results. Keep H2 incomplete and leave production, limits, schedules and gates unchanged.
- Source paths below are relative to `packages/testing/src/isolation-load/`. Use only host-metrics.ts, replica-worker.ts, capacity.ts, run.ts and report.ts. All test steps extend `packages/testing/test/isolation-load.test.ts`. The patch changeset is release metadata.
- Run the commands below only during authorized implementation from the worktree root. Use no real workers, services, benchmark or fixed waits in the new tests. Use a common test title prefix `model pool`.

## Offline execution boundary

The only model test command for every red, green and handoff step is `CAPYBARA_TEST_NO_SHARED=1 pnpm exec vitest run packages/testing/test/isolation-load.test.ts -t 'model pool'`. Set the variable before process startup. The title filter alone cannot protect against node global setup (packages/testing/src/global-setup.ts 26–47). Exclude the full file from offline verification because existing child-process tests launch an upstream worker even with shared setup disabled (isolation-load.test.ts 238–264). Require the intended assertions to run. Setup errors, an empty selection or a failed stub are never a valid red result.

- [ ] Before Task 1 coordinate all shared test hunks with reference using the serial handoff below. Keep the offline stubs scoped to this suite and restore them after each case.
- [ ] Recheck the title selection on the combined base before execution. Install suite-scoped import stubs before evaluating run.ts, including its existing static import in the test file. Use isolated module loading or hoisted mocks with per-case restoration. Never let an earlier cached runner retain live bindings.
- [ ] Install connection and process guards that increment independent counters before throwing and before any real I/O. In a separate self-check, invoke a fake blocked operation inside a catching wrapper and require one recorded attempt without opening a socket. Use fresh counters per runner case. In finally, after monitor, arm and infrastructure cleanup but before restoring guards, require zero attempted live connections and zero unexpected process launches, even on skips or exceptions. Caught errors in host.ts and monitor.ts cannot hide attempts.

### Runner dependency inventory

For the selected non-scale path, exercise the actual runIsolationLoad orchestration with these replacements. No new source files are needed.

| Runner path | Offline behavior |
| --- | --- |
| run.ts 42–55, 253–256 | Before even invalid-profile and skipped cases, stub node:child_process execFileSync for Git rev-parse HEAD and merge-base HEAD refs/remotes/origin/main. Return fixed synthetic revision strings. Block every other launch. |
| 285–344 | Stub probeIsolationProfile, productionProblem, referenceHostProblem, referenceDaemonsProblem, dockerUnavailable, publishedBeyondLoopback, startInfra and describeServices. Supply synthetic URLs, a local non-aborted signal and inert cancel and stop methods. Read no external configuration. |
| 354–465 | Stub startArm, startMonitor, processMeter and drive. Invoke the real onPhase in order with virtual time. Supply synthetic upstream pid and phase replies, arm.phase, arm.metrics, arm.pgAcquires returning an empty list, monitor.stop and meter.close. In the separate real monitor case stub the PG client, engine and resource sampling. |
| 466–587 | Leave scale, soak, stall, beforeDrive, diagnostics, spans and split upstream off. No authority, synchronization, roll, auxiliary service probes, upstream observations or heavy worker. Fail on unexpected use. |
| 588–613 | Stub the named checkSiblingRevocation import from ./revocation.js as specified below. Stub arm.close. Reject unexpected arm.call, dropHints, disable or epoch reads. |
| 614–715 | Stub withRedis to invoke its callback with a fake flushall for the paired reset. Use a synthetic redis://fixture.invalid:6379/0 URL. Keep real classification, report assembly, budget evaluation, brokenReason and local writes. Await fake infra.stop. |

Allow local OS metadata reads. Confine all sample, report and capacity fixture files to a disposable directory and clean it up. Use identical inputs for observation-disabled comparisons, including damaged callback points.

## Review focus

| Failure to catch | Owning task |
| --- | --- |
| Missing sum converted to a genuine zero or partial collection accepted | 1 |
| A reset, wait without starts or absent series hidden by another replica | 1 |
| A reference or non-burst run paying for extra control reads | 3 |
| Completed control-only evidence lost under the paired guard | 3 |
| An artificial final monitor tick masking the gap to C | 2 |
| A paired fixture opening a separate PG connection after measurement | 3 |

## Task 1 — Pure decoder and three-cut reduction

**Files** — host-metrics.ts and the existing test. This task has no live reader side effects.

**Interfaces** — Define `decodeModelPool(input: PoolReaderInput, plugin: string): MetricPoint[]`, where PoolReaderInput carries the reader's scope metrics and errors. Return the selected points and one numeric harness.model_pool_status with a bounded reason attribute. Define `reduceModelPool(expected: readonly number[], cuts: readonly [PoolCut, PoolCut, PoolCut]): ModelPoolArm`. PoolCut contains points and elapsedMs. ModelPoolArm implements the design's JSON contract. Use internal testing types only.

- [ ] Add `model pool validates raw points before conversion`. Exercise every decoder mutation in the cases. Check that missing sum, raw string queued and a successful-looking partial read produce invalid status. Verify unrelated named plugins contribute no pool observations.
- [ ] Add `model pool reduces continuous series` with the six base vectors, bucket differences and all absence rows. Use an independent fixture oracle for C minus A and bucket differences. Expose only steady and burst. Assert ratios before rounding and explicit nulls after serialization.
- [ ] Add `model pool rejects corrupted cuts` for R1–R8. Require two incomplete windows for R1 and R3, steady intact for R2 and R6, and no partial fleet for R4. Pin the undetectable reset limitation separately.
- [ ] Add `model pool rejects waits without starts`. Starting from worker 0 in the offline cases, change only B.Q to [2,1.6,[0,0,2,0]]. Expect wait_without_start at B and six null estimates in each window. Two immediate starts cannot turn 0.1 queued seconds with no queued starts into a valid 50 ms overall mean.
- [ ] Reset the fixture and change only C.Q to [10,7.6,[0,0,10,0]]. Expect the original steady vector [10,8,6,0.8,750,600] and incomplete burst with six nulls at C. Repeat both mutations independently with growing worker 1 unchanged. B still invalidates both windows. C preserves fleet steady [40,10,6.5,0.25,650,162.5] only.
- [ ] Add `model pool requires coverage from every worker`. Keep worker 0 healthy and worker 1 present with valid status and cap 32 throughout. Delete both I and Q for worker 1 at A, B and C. Require missing coverage for worker 1 and six nulls per fleet window. Distinguish this from R4's missing worker.
- [ ] Run the protected focused command above. Confirm failures identify missing decoding or reduction behavior.
- [ ] Implement the pure interfaces. Build worker and label histories before validating adjacent cuts. Carry any detected discontinuity at B into burst validation. Check zero count delta implies zero sum delta per worker and label. Check per-worker coverage before merging only valid deltas. Keep the existing isolation histogram helpers unchanged.
- [ ] Repeat the focused command. Require all decoder and reduction cases green. Commit as `test(testing): validate model pool observation windows`.

## Task 2 — Worker evidence and callback coverage

**Files** — replica-worker.ts, host-metrics.ts and the existing test. Before editing the worker, complete the serial handoff below.

**Interfaces** — Use `installHostMetrics(modelPlugin?: string)`. Pass WORKLOADS.model.plugin from startReplica. Keep zero-argument callers in isolation-load.container.test.ts on the existing isolation-only output and preserve the collect result type. Append harness.model_pool_cap from config.config.net.maxConnectionsPerOrigin in the metrics response. Define `callbackCoverage(expected: readonly number[], cuts: readonly [PoolCut, PoolCut, PoolCut], plugin: string): CallbackCoverage` in host-metrics.ts. Return steady and burst entries for net.fetch and net.read with covered or inconclusive status and bounded reasons. Evaluate independently from histogram validity.

- [ ] Add `model pool preserves existing worker metrics` using a stub reader and worker response. Check the zero-argument reader adds no pool points. With the model plugin supplied, check one cap and status per worker, string labels after decoding, unchanged isolation points and propagation of a rejected explicit read.
- [ ] Add `model pool checks callback continuity before aggregation` from the callback cross-check. Require 425 at T and 432 at C after baseline subtraction. Remove B's read refusal point and verify inconclusive coverage without changing the positive-only report. Include absent corresponding admissions.
- [ ] Add `model pool separates monitor stop from the final cut`. Use a controlled pending promise and fake ticks as in the shutdown case. Assert three periodic reads, zero on stop and a separate explicit C before stop. Use a stubbed monitor environment without database or engine access.
- [ ] Run the focused command. Require failures on the missing worker and coverage outputs. The existing monitor behavior should already pass.
- [ ] Connect the decoder before normalization, keep the isolation prefix and pressure subscription unchanged, and compute coverage from raw per-worker keys before discarding cuts. Preserve cancellations and error propagation. Leave monitor.ts untouched.
- [ ] Repeat the focused command. Require green results and review the worker diff against reference. Commit as `test(testing): retain model pool and callback evidence`.

## Task 3 — Select the step and serialize each arm

**Files** — capacity.ts, run.ts, report.ts and the existing test.

**Interfaces** — Extend RunOptions.step with optional `observeModelPool?: boolean`. Add `modelPoolWindows?: Partial<Record<ArmKind, ModelPoolArm>>` to IsolationLoadReport. Include optional callbackCoverage on ModelPoolArm for isolated only. Reuse existing runCapacity runner injection. Stub infrastructure, clock, monitor and arms at their module boundaries to exercise the actual runIsolationLoad transitions and final report assembly.

- [ ] Add `model pool selects only the intended capacity burst`. Capture RunOptions at the runCapacity runner seam. Check model-heavy 500 including a shortened burst, then reference, channel-heavy, connector-heavy, fairness and other sizes. Verify the target flag originates in the mix loop. Keep scale replacement out of these fixtures.
- [ ] Exercise runIsolationLoad directly with captured runnable options (profile.ramp absent). Cover the unflagged lookalike and no-burst negatives. Assert shared B identity, phase order and [2,5,3] ms durations. Verify no control periodic collection or extra isolated fan-out.
- [ ] Add `model pool keeps paired revocation offline`. First retain the normal capacity profile shape with replicas [1], one worker at index 0 in each arm and three selected control requests. Separately clone the runnable profile with replicas [2], a single replica count. Require both startArm calls to receive 2, both arms to list indices 0 and 1 with distinct synthetic pids, two phase replies per arm, matching metric tags "0" and "1" per complete cut and report.load.replicas equal to 2. Count six simulated control requests below the fan-out across three batches, zero with observation disabled. Both paired variants keep three isolated boundary batches.
- [ ] Set infra.pgAdminUrl to `postgresql://fixture.invalid:5432/postgres` and arm.database to fixture_control or fixture_isolated by kind. For each completed paired invocation assert one stub call after isolated drive and before isolated close, with the exact isolated arm object, databaseUrl `postgresql://fixture.invalid:5432/fixture_isolated` and deadlineMs equal to three times profile.budgets.revocationMs. Assert no control calls and zero invocations on control-only, failed probe or Docker skip. Do not execute the probe closure or the real revocation module.
- [ ] Return `{"status":"skipped","reason":"needs two replicas"}` for one replica and `{"status":"measured","latencyMs":1,"reason":"refused","waitedMs":1,"epoch":{"before":"7","after":"8"}}` for two. Assert the same synthetic report.revocation per shape in enabled and disabled runs, including incomplete pool evidence. Require paired JSON to be written and zero live attempts through teardown. These values exercise serialization only.
- [ ] Keep CLI rejection of a control-only ramp at exit 2 before runCapacity. Confirm the original ramp profile fails assertRunnable. Capacity does not forward controlOnly. A normal non-ramp CLI invocation has no selected step.
- [ ] Add `model pool retains programmatic control-only evidence`. Call runIsolationLoad with captured step options plus controlOnly true and available stub Docker. Assert zero probe calls, completed, isolation.available false, reason exactly `control arm only (--control-only)`, only control evidence and no paired windows or callbackWindows. Repeat with Q missing at B and retain two incomplete control results. Run the reference control-only row through this same direct entry with zero cuts.
- [ ] With controlOnly false and a failed probe, require skipped, skipReason and isolation.reason both `fixture unavailable`, isolation.available false, empty arms and no pool field, infrastructure or cuts. Separately return an unavailable Docker reason with controlOnly true. Assert skipped with that reason, zero probes and no infrastructure or reads.
- [ ] Add `model pool preserves independent arm evidence`. Read report.json from disk for each successful return, including skips. Check paired and damaged paired projections alongside the direct cases. Compare status, budgets, gates, absent control host, callbackWindows and the separately returned broken value to matched disabled inputs. Include completed with a nonempty broken reason. Keep explicit RPC rejection distinct from returned partial telemetry.
- [ ] Run the focused command. Confirm the missing flag, control cuts and per-arm output cause the expected failures.
- [ ] Set the flag in the mix loop. Require it with 500 members and a burst in run.ts. Time only selected explicit awaits with performance.now(). Retain the isolated assertion for all bursts. Reduce each selected arm before its arrays leave scope and attach the optional field outside the paired guard. Keep report rendering and scoring unchanged.
- [ ] Repeat the focused command. Require all cases green. Verify zero additional reads for reference even when the offered rates match. Document residual processing on existing reads in the review description.
- [ ] Add the testing patch changeset and commit as `test(testing): report pool waits for the model-heavy 500-member burst`.

## Serial handoff and final verification

- [ ] Before Task 1, compare the actual base with the H1 reference diagnostics work on replica-worker.ts and any overlapping test or run.ts edits. Finish one shared-file change before starting the other. If reference lands first, reconcile its worker clocks and switches before wiring this reader. If H2 lands first, hand off the fixture command and new point names for reference to preserve. Neither change requires the other's instrumentation.
- [ ] On the combined base rerun `CAPYBARA_TEST_NO_SHARED=1 pnpm exec vitest run packages/testing/test/isolation-load.test.ts -t 'model pool'`. Apply the same startup prefix and stub requirements to every affected reference offline case. Exclude any reference case that needs live infrastructure from this offline handoff. Confirm no second occupancy collector or H2 control read enters H1. The periodic conversion cost remains even with the H2 flag absent.
- [ ] Run `pnpm typecheck` and `git diff --check origin/main...HEAD`. Require passing tests, no type errors and no whitespace errors. Inspect the changed paths against the five sources, existing test and release metadata, accounting separately for reviewed repository documents.
- [ ] Record the base revision, checks, residual cost and unchanged capacity conclusion for review. Keep workload execution, performance claims and production actions outside this plan.

## AGENTS.md rules touched

Follow the design's rules section for review sequence, worktrees, English text, test placement, dependency direction, release metadata and PR delivery. All steps are serial within this plan. No new unit or container test file, kernel change, SDK report or budget exception is required.

## Offline fixture matrix

Use these inputs only in the guarded tests above. Tasks 1–3 add negative cases and paired runner assertions to these expected values.

### Reading the fixtures

Use one continuous worker with expected index 0 unless specified. Every cut normally includes one successful collection status and one startup cap of 32 per expected worker, including when the histogram is absent. Use the same B object for both windows. A follows warmup at steady-a entry, B precedes steady-b activation, C is the explicit null-phase cut after the recorded end and before drain. Stub elapsed fan-out times of 2, 5 and 3 ms respectively. Retain them separately even when a returned cut contains invalid data.

The input below is compact JSON. Expand each I or Q array as [count, sum in seconds, bucket counts]. Use the exact instrument name `capybara.extension.net.pool_wait_seconds`, histogram type, plugin `isolation-load-model` and raw boolean queued false for I or true for Q. After decoding, expect strings "false" and "true" and the string worker index in harness.replica. The synthetic buckets end at 0, 0.5, 1 and positive infinity. They make arithmetic checkable without assuming actual exported edges.

```json
{
  "edges": [0, 0.5, 1],
  "0": {
    "A": {"I":[5,0,[5,0,0,0]], "Q":[2,1.5,[0,0,2,0]]},
    "B": {"I":[7,0,[7,0,0,0]], "Q":[10,7.5,[0,0,10,0]]},
    "C": {"I":[13,0,[13,0,0,0]], "Q":[14,8.5,[0,4,10,0]]}
  },
  "1": {
    "A": {"I":[2,0,[2,0,0,0]], "Q":[1,0.25,[0,1,0,0]]},
    "B": {"I":[30,0,[30,0,0,0]], "Q":[3,0.75,[0,3,0,0]]},
    "C": {"I":[39,0,[39,0,0,0]], "Q":[4,1.5,[0,3,1,0]]}
  }
}
```

Use worker 1 only for the two-worker cases. Subtract per series before merging. In all tables a result vector is [starts, queued starts, queued seconds, queued share as a fraction, queued mean ms, overall mean ms]. For starts N, queued starts Q and seconds S, the last three entries are Q/N, 1000 S/Q and 1000 S/N. Divide only with a positive denominator. Compare unrounded quantities.

| Workers | Steady B minus A | Burst C minus B | Independent check C minus A |
| --- | --- | --- | --- |
| 0 | [10,8,6,0.8,750,600] | [10,4,1,0.4,250,100] | [20,12,7,0.6,583⅓,350] |
| 0 and 1 | [40,10,6.5,0.25,650,162.5] | [20,5,1.75,0.25,350,87.5] | [60,15,8.25,0.25,550,137.5] |

Worker 0 queued bucket deltas are [0,0,8,0] and [0,4,0,0]. Across both workers these become [0,2,8,0] and [0,4,1,0]. Add counts and sums across windows, then recalculate ratios. Preserve caps [32,32] for two workers.

### Missing series and zero denominators

Each row starts afresh from worker 0. Delete only the stated series, keeping status and cap. “Base” means the corresponding worker 0 result above. “Invalid” means incomplete with an explicit cause, worker and affected cut or window, and all six estimates null after JSON serialization. Reason names here express semantics without prescribing a new schema.

| Input change | Steady | Burst | Check |
| --- | --- | --- | --- |
| Remove Q at A only | [12,10,7.5,5/6,750,625] | Base | Trustworthy baseline before first Q |
| Remove Q at A and B | [2,0,0,0,null,0] | [20,14,8.5,0.7,8500/14,425] | First Q at C |
| Remove Q everywhere | [2,0,0,0,null,0] | [6,0,0,0,null,0] | Positive immediate coverage |
| Remove I everywhere | [8,8,6,1,750,750] | [4,4,1,1,250,250] | Queued-only coverage |
| Remove I and Q everywhere | Invalid | Invalid | Unknown coverage despite successful reads |
| Replace B with A, retain C | [0,0,0,null,null,null] | [20,12,7,0.6,583⅓,350] | Observed but unchanged |
| Remove Q at B only | Invalid | Invalid | Disappearance then return. Never count C as a new series |
| Remove I at C only | Base | Invalid | Disappearance at C despite valid Q growth |
| Remove Q at A and flag A as a partial collection | Invalid | Base | A cannot supply a zero baseline. B and C both contain Q |

A silent omission at first observation cannot be distinguished from a genuine first appearance. The zero baseline assumes complete successful collections and a continuous worker. A missing status does not meet this condition.

### Shared cut and reset counterexamples

Apply each mutation independently. Validate all three cuts before publishing either result. For the two-worker cases require both workers even if the remaining one is valid.

| Case | Mutation | Steady | Burst | Required evidence |
| --- | --- | --- | --- | --- |
| R1 | Replace worker 0 B.Q with [1,0.75,[0,0,1,0]], retain original C | Invalid | Invalid | Reset into B breaks the shared baseline. Suppress the apparent recovery of 13 queued starts and 7.75 s |
| R2 | Replace worker 0 C.Q with [5,1.25,[0,5,0,0]] | Base | Invalid | Reset after B. A to C count growth alone misses the drop from 10 to 5 |
| R3 | Use both workers. Replace worker 0 B.Q with [10,3,[0,9,1,0]] and C.Q with [14,4,[0,13,1,0]]. Replace worker 1 B.Q with [3,1.75,[0,1,2,0]] and C.Q with [4,2.5,[0,1,3,0]] | Invalid | Invalid | Worker 0 third bucket falls 2 to 1 at B while fleet total grows 2 to 3. Counts and sums grow. Reject before merging |
| R4 | Use both workers. Remove every worker 1 point at B | Invalid | Invalid | Missing expected replica 1. No worker 0 fallback |
| R5 | Keep all B points but return a reader error alongside them | Invalid | Invalid | B status records collection error even if numbers look plausible |
| R6 | Remove Q at A and B, omit the sum property of C.Q | [2,0,0,0,null,0] | Invalid | Missing sum on first appearance must survive decoding |
| R7 | Change only B cap to 48 | Invalid | Invalid | Inconsistent startup caps across the arm |
| R8 | Replace B.Q with [10,1,[0,10,0,0]] | Invalid | Invalid | Sum and bucket regression despite increasing count |

For an undetectable reset, replay the unchanged base arrays with a hypothetical unreported restart between A and B whose counters already caught up. Expect the base arithmetic and no claim that continuity was proven. A known replacement invalidates continuity, but the tuple contains no generation signal. Keep scale rolls out of this fixture.

Run each additional decoder mutation separately at B in the offline fixture design. A duplicate Q, duplicate status, missing cap, queued string instead of raw boolean, wrong pool instrument type, missing plugin, nonfinite sum, fractional count, negative bucket, bucket total unequal to count, wrong bucket length, unordered edges or changed edges must invalidate both windows. Preserve unrelated isolation points. A named different plugin or unrelated extension metric contributes nothing. A thrown explicit RPC error must propagate through the run failure path. It cannot yield a successful empty snapshot.

### Selection, reads and report assembly

Use a stub collector and a phase log. All controlOnly rows are direct runner fixtures with available stub Docker unless specified. The ramp CLI rejects control-only. Count explicit arm.metrics fan-outs separately from periodic host sampling. For a selected arm the ordered log is warmup with zero reads, steady-a with A, steady-b with B, null with C. Check B by identity and by exactly one call. With two replicas, three fan-outs mean six worker requests per selected arm. Never add a second isolated series of reads.

| Input | Control cuts | Isolated cuts | Extra fan-outs versus existing behavior | Expected modelPoolWindows keys |
| --- | ---: | ---: | ---: | --- |
| Model-heavy, 500, burst, paired | 3 | 3 | 3 | control, isolated |
| Model-heavy, 500, burst, explicit controlOnly | 3 | 0 | 3 | control |
| Model-heavy, 500, burst, controlOnly false, failed isolation probe | 0 | 0 | 0 | Field absent |
| Model-heavy, 500, burst, controlOnly, Docker unavailable | 0 | 0 | 0 | Field absent |
| Model-heavy, 500, shorter burst, paired | 3 | 3 | 3 | control, isolated |
| Channel-heavy or connector-heavy, 500, burst, paired | 0 | 3 | 0 | Field absent |
| Reference, 500, burst, paired | 0 | 3 | 0 | Field absent |
| Model-heavy, 1000, burst, paired | 0 | 3 | 0 | Field absent |
| Direct burst, 500, same offered rates and path, flag absent | 0 | 3 | 0 | Field absent |
| Model-heavy, 500, no burst even with flag | 0 | 0 | 0 | Field absent |
| Reference, 500, burst, controlOnly | 0 | 0 | 0 | Field absent |

Verify the capacity caller supplies the flag only for the selected mix and size. Check these report projections after a JSON round trip against the same stubbed inputs with observation disabled. Keep existing budgets, gates and callback output identical.

- **Paired.** Expect top-level completed, isolation.available true, both arms, paired windows and callbackWindows. Control has no host report. Its pool entry still contains both vectors. If only control B is partial, retain both arm entries, null the two affected control estimates and preserve the isolated vectors.
- **Explicit control-only.** Bypass the probe. Expect top-level completed, isolation.available false and isolation.reason exactly `control arm only (--control-only)`. Only arms.control runs. Keep modelPoolWindows.control with [2,5,3] ms durations, cap 32 and both base vectors. Omit isolated, paired windows and callbackWindows. Repeat with Q missing at B and retain both incomplete control results. Observation validity never changes run status.
- **Failed probe.** With controlOnly false and stub probe reason `fixture unavailable`, expect top-level skipped, skipReason and isolation.reason both equal to that string, isolation.available false and arms equal to {}. No arm starts, cuts or modelPoolWindows. See run.ts 225–244, 285–294 and 655–665.

### Monitor shutdown

For an isolated stub, let initial sampling finish, let tick 1 finish, start tick 2 and hold it pending through tick 3. Collect explicit C before calling stop, then release tick 2. Expect three periodic host reads in total, including the immediate sample. Tick 3 coalesces with tick 2. Stop clears the interval and awaits pending work, adding zero reads. With three explicit burst cuts the isolated total is six, including the separate null-phase C. Control has zero periodic host reads. Its selected total is three and its non-target total is zero. A failed periodic sample may leave a gap. Never substitute the last tick for C. Unchanged read counts still allow extra conversion, transport and storage costs on existing isolated reads (monitor.ts 154–190).

### Callback boundary cross-check

Use worker 0 and the model plugin. Each table cell is a cumulative counter. T is the last periodic sample inside burst. The method and source form the last two segments of the harness.callback_pressure key.

| Method and source | A | B | T | C | Steady delta | Burst delta |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| net.fetch/admitted | 10 | 110 | 1100 | 1110 | 100 | 1000 |
| net.read/admitted | 40 | 4040 | 43640 | 44040 | 4000 | 40000 |
| net.fetch/hard_limit | 5 | 5 | 350 | 356 | 0 | 351 |
| net.read/hard_limit | 2 | 2 | 82 | 83 | 0 | 81 |

T minus B gives 345 + 80 = 425 refusals. C minus B gives 351 + 81 = 432. The seven-event difference comes from the supplied endpoints. No stop-time read is needed. The positive-only callback report omits steady zero keys. Inspect the raw series for continuity and corresponding admissions before interpreting silence. As a negative case remove B's net.read/hard_limit point while keeping A and C. Reject the apparent 83-event burst inference even if the existing aggregate emits it. Keep callback reporting unchanged. Refusal events witness saturation under the reviewed scheduler. They do not establish one failure per event, per-call wait, occupancy history or a capacity verdict.
