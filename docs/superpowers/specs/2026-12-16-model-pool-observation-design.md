# Model-heavy pool observation design

**Draft for maintainer review · 4.3 H2 · 500 members**

## Decision and evidence boundary

Add a testing-only comparison of cumulative model fetch pool waits and existing isolated callback counters at the same three phase transitions. The decision this supports is whether control's burst delay warrants investigating pool contention and whether isolated admission pressure coexists with waiting. No historical result changes. H2 step 01 remains incomplete. The recorded isolated hard refusals witness saturation of the shared serving callback limit. Control contention remains a hypothesis. A completed harness run, a valid observation and a passing capacity step are three independent outcomes.

## Evidence and interpretation

The relevant source paths match at `37587924a` (rc.220) and `e643a2503` (the design baseline). The historical H2 model-heavy step did not capture effective pool settings or per-request waits. The two limits can interact when an admitted fetch waits for a connection.

- Under `packages/kernel/src`, `config/schema.ts:1150–1162` defaults the restart-only connection setting to 32. `ctx/net.ts:551–557` supplies the configured value and observer to the serving pool. `net/pinned-client-pool.ts:208–210,266–278` scopes reuse by tenant, partition and origin within an instance on a replica. Only pooled dispatchers are measured. A single HTTP/1.1 pool can constrain long bodies. HTTP/2 multiplexing or multiple partitions break a simple connection-to-stream equivalence.
- `net/pinned-client-pool.ts:22–48` checks queue state after dispatch and records once on request start. Immediate starts record zero. Queued time may include connection setup and excludes response and body time. Work cancelled before start can be absent. `infra/metrics/kernel-metrics.ts:39–45,178–179` records seconds in `capybara.extension.net.pool_wait_seconds` with only plugin and queued labels. There is no request or origin join.
- `extensions/isolated/lanes.ts:454,643–645,3205–3245` shares a serving callback scheduler across lanes of the extension. `extensions/isolated/callback-scheduler.ts:116–131,161–181` refuses at 32 in flight before principal queueing. The dispatch and release paths bound occupancy. A hard_limit event therefore witnesses occupancy of 32 at that instant on these revisions. Pending net.read calls can hold slots between deltas. Admissions count operations, with many reads per stream. No release count is present in the pressure series. Without a hard refusal the peak is unknown.

The existing [harness reader](../../../packages/testing/src/isolation-load/host-metrics.ts) filters to `capybara.isolation.*`. The [runner](../../../packages/testing/src/isolation-load/run.ts) currently collects explicit burst cuts only for isolated. Its periodic summary can miss the tail.

Only on a separately authorized repeat, preserve one replica, standard lanes, no extra heavy principals, 30 streams for 300 s then 45 for 60 s, 40 deltas at 20/s and the same origin. Compare both signals in both phases wherever applicable.

| Hypothesis | Expected evidence | Counterexample or limitation |
| --- | --- | --- |
| Control waits for pooled connections | Startup cap 32, little steady waiting, large burst queued share and overall wait on the scale of the reported 879 ms median first delta. Receiving concurrency near 32 and about 16 starts/s corroborate it. | Adequate start coverage with negligible waits despite 1195 ms burst first-delta p95 weakens this explanation. Check upstream receipt and first write against entry and delivery. Missing coverage is inconclusive. |
| Isolated loses work at callback admission | Burst hard_limit events on fetch or read witness the shared ceiling even with low lane utilization. Historical totals match 432 overloads. | Overloads with only ingress or principal queue refusals point elsewhere. Large isolated pool waits alongside hard refusals indicate coupled pressure. Fast surviving streams cannot clear the arm. |

Compare event windows with issue windows cautiously. Never subtract independent percentiles or treat queued-only p95 as the delay of all calls. The original 200 ms first-delta gate, zero-refusal requirement, comparable control and remaining warm and cold p99 checks still apply.

## Ownership and data flow

Paths in the table are relative to `packages/testing/src/isolation-load/`. The only test file is the existing `packages/testing/test/isolation-load.test.ts`.

| File | Responsibility |
| --- | --- |
| capacity.ts | Set the optional step flag observeModelPool only for the model-heavy mix at 500 members in the burst ramp. |
| run.ts | Default off. Require the flag, 500 members and a burst. Time selected cuts, preserve isolated collection, reduce per executed arm and attach results independently of scoring. |
| host-metrics.ts | Decode the exact pool instrument before normalization, preserve reader validity, validate the three snapshots and calculate per-window estimates. |
| replica-worker.ts | Supply WORKLOADS.model.plugin to the reader and the resolved startup connection cap as a numeric harness point. Keep callback subscription and lifetimes intact. |
| report.ts | Type the optional report.json field on IsolationLoadReport. Preserve the isolated-only host branch and existing Markdown. |

Use the existing metrics RPC and harness.replica tags. No new production instrument, public API, configuration, CLI option or request label. The cap is a per-worker startup input. It does not measure open sockets. The histogram counts pooled request starts, may include setup during a wait and excludes pre-start losses. The callback ceiling governs operations across lanes. A pending read can hold a slot. Neither signal joins to a specific call. Compare event windows with issue windows allowing for boundary spill, including drain.

## Observation contract

Selection covers any model-heavy 500-member capacity burst, including shorter schedules. Reference, channel-heavy, connector-heavy, fairness, other sizes and lookalikes without the flag gain no reads. The selected capacity path has no scale roll. Exclude replacement experiments from the fixtures. Reusing an index cannot prove worker continuity without a generation signal.

For an eligible arm capture A before steady-a, B before steady-b and C at null after recorded end and before drain. Reuse one B object. Take expected worker indices from the arm before the first cut. Use the existing isolated snapshots and keep their assertion for every burst. No additional control collection in warmup, periodic sampling or any other schedule.

Add optional `modelPoolWindows`, keyed only by executed eligible arms. Each arm contains expected replica indices, three ordered cut records with elapsed monotonic milliseconds, per-replica cap and collection validity, plus steady and burst results. Preserve missing or ambiguous cap values as null. Each window has status complete or incomplete, bounded reasons with affected cut and replica where known, and six estimates. Use named fields starts, queuedStarts, queuedSeconds, queuedShare, queuedMeanMs and overallMeanMs. Set all six estimates to null on incomplete windows. Persist nulls explicitly. Omit percentiles and raw snapshots.

### Validation before aggregation

Keep the isolation prefix and its current output. Separately decode only `capybara.extension.net.pool_wait_seconds` as a histogram for `WORKLOADS.model.plugin` (`isolation-load-model`). Ignore other named plugins. Validate the original boolean queued label before converting to "true" or "false". Before the existing missing-sum fallback, emit one numeric harness pool status per worker per collection with a bounded reason for any reader-reported collection error, wrong instrument type, missing plugin or malformed model point. An error-free empty collection still needs a status. Preserve valid isolation points even on a partial read. Let thrown worker, transport and collection failures follow the existing failure path. Never turn a rejected RPC into empty data.

Validate A, B and C as one ordered sequence before computing either comparison.

- At every cut require exactly the expected workers, one successful status and one positive integer startup cap per worker. Require stable caps within each worker across the run. Reject unexpected or duplicate identities and duplicate series for the same worker and queued label. Never sum caps. Treat a cap change or known worker replacement as broken continuity for the arm.
- Require present, finite, nonnegative sums, zero immediate wait, nonnegative safe integer counts, strictly increasing finite edges and one more bucket than edges. Bucket counts must be nonnegative safe integers totaling count. Require zero sum for zero count. Require matching edges across cuts and all series to be combined. Check nondecreasing counts, sums and every bucket per series before merging. A reset can be hidden by another worker's growth.
- A detected reset into B, invalid B or disappearance followed by return invalidates both comparisons. Damage confined to C preserves valid steady evidence. Never merge a subset as a complete fleet.
- Before merging, require a zero sum delta whenever the count delta is zero for each worker and queued label. The instrument records one count with each wait. Growth without starts invalidates the later cut with a bounded reason such as wait_without_start. At B suppress both windows, at C only burst. Immediate starts or growth on another worker cannot rescue the invalid series. Require some observed pool coverage per expected worker per window even when status and cap are valid. A worker lacking both series throughout makes both fleet windows incomplete.
- Zero-fill a first appearance only after a trustworthy baseline in a continuous worker. No series means unknown. Unchanged observed counters mean zero starts. Null ratios have zero denominators. Silent omissions or resets that catch up are inherently undetectable.
- Inspect raw isolated callback points before aggregation for continuity and corresponding admissions by method. Preserve existing callbackWindows. Record any inconclusive method coverage as a separate per-window diagnostic on the isolated observation, independent of pool status. A positive-only aggregate alone cannot prove zero refusals. The callback copy follows OTel collection, so boundaries are close but not atomic.

Compute B minus A and C minus B for counts, sums and each bucket before combining workers. For N starts, Q queued starts and S queued seconds, report Q/N, 1000 S/Q and 1000 S/N for share and the two means. With eight queued starts totaling six seconds and two immediate starts, these are 0.8, 750 ms and 600 ms. Immediate-only starts give zero share and overall mean with null queued mean. Queued-only starts give share one and equal means. Do not average worker means or infer a phase maximum from a lifetime histogram.

For each model method (`net.fetch`, `net.read`), separate admitted and hard_limit from RPC ingress, principal queue and other refusal sources. Check raw per-worker keys before the existing positive-only aggregation. A missing refusal key with no corresponding admissions cannot establish zero pressure.

## Entry points and offline acceptance

The CLI rejects control-only ramps before runCapacity (cli.ts 266–270). Keep exit code 2. Capacity does not forward controlOnly and the non-ramp CLI supplies no selected step. Test the selector via the injected capacity runner. Capture its runnable step profile with ramp removed, then call runIsolationLoad directly for programmatic control-only cases. The original ramp must still fail assertRunnable. No new CLI route.

For explicit controlOnly with Docker stubbed available, bypass the isolation probe and preserve top-level completed with isolation unavailable and reason `control arm only (--control-only)`. Retain control evidence even when incomplete. A failed isolation probe yields skipped before either arm runs, with no pool field. Docker unavailability can also skip an explicit control-only run before infrastructure starts. Keep paired windows, callbackWindows, budgets and verdicts under their existing conditions. Read the written report.json and independently compare the returned broken reason against matched disabled inputs. A completed report may still be broken.

### Offline runner boundary

Set `CAPYBARA_TEST_NO_SHARED=1` before every offline Vitest process, including handoff. Node global setup precedes mocks. Limit selection to audited offline cases. Keep real phase handling, budgets, report assembly and disposable local files. The implementation plan inventories the runner imports and cleanup paths. A setup error cannot establish an expected assertion failure.

Even a ramp invokes the runner's imported `checkSiblingRevocation` after isolated measurement (run.ts 38, 585–605). With two replicas the real check can create a separate PG client through readGrantEpoch (revocation.ts 29–34, 67–78). Stub that import before loading the runner. Preserve the runner's URL construction with synthetic `infra.pgAdminUrl` set to `postgresql://fixture.invalid:5432/postgres` and isolated database `fixture_isolated`. Never call the supplied probe. Use the same deterministic revocation result with observation enabled and disabled.

Keep the normal one-replica capacity fixture and a separate synthetic two-replica fixture. In each, match the runnable profile, both arms, phase responses, metric identities and reported replica count. Require exactly one revocation invocation per paired run reaching this branch, on the isolated arm only, including the one-replica skipped result. Expect none for control-only or early skips. Block and count unexpected live connection or process attempts before dispatch, including during cleanup. Require zero through teardown even if errors were caught. These are acceptance criteria pending implementation.

## Cost and reference boundary

Three extra control fan-outs cost three requests per replica in parallel batches across replicas. Each traverses all metrics. Time the complete await at each selected cut. B can delay activation while steady producers issue work. C precedes drain. Elapsed times cannot bound observer effects.

Non-target runs add zero reads. Existing isolated reads still pay decoding, status and cap conversion, IPC and retained point costs. The monitor samples immediately and on available interval ticks. Stop clears the timer and awaits pending work without starting a sample. C occurs before monitor stop and is separate. Strict boundary-only transport would expand the edit surface to arm, protocol and process entry and is deferred.

Before the first shared test edit, serialize edits with the H1 reference diagnostics work at replica-worker.ts and any shared test or orchestration hunks. Independent pure fixture work can proceed separately. Whichever change lands second must reconcile the first on its actual base and rerun both affected offline checks. Keep H1 control free of H2 reads. Preserve reference clocks and observer switches. Use matched builds for future comparisons because periodic overhead remains. No additional occupancy collector, reference timeline, scheduler change, read batching or cap experiment belongs here.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Follow design review then plan review before implementation. Implementation uses a task worktree, English documentation, comments and test titles, Conventional Commits and a maintainer-merged PR.
- Stay within testing and existing dependency directions. Keep per-worker diagnostics local to the harness. Add no production state, timers, secrets, customer identifiers or kernel changes.
- Extend the existing test file with deterministic offline fixtures and stubs. No new test-list entry, fixed sleeps, per-test timeouts, services or workloads. Preserve scheduling, budgets, capacity gates and existing failure behavior.
- The five source files compile into the published testing package. Include a patch changeset for `@capybara-hq/testing` as release metadata at implementation time. No SDK or client report changes.

## Acceptance and withdrawal

Require the offline oracle, unchanged paired scoring on identical inputs and the read-count matrix in the implementation plan. Approval permits review of the next stage only. Any load run requires separate authorization. If the observer must be withdrawn, revert the testing change and its release metadata together. Omitting the flag alone leaves periodic conversion costs.
