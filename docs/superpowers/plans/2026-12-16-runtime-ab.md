# Phase 4.3 Runtime A/B Implementation Plan

> Checkboxes describe future work after implementation approval. This plan authorizes no code changes, execution or reservations.

**Goal** — Build the smallest offline checker for admission (A) and real scheduled interference (B), and submit Tasks 1–5 independently. Tasks 6–7 are a separate proposal on hold.

**Architecture** — A pure trace compiler and ledger validator define a versioned contract for a possible future socket driver. The offline entry point accepts local synthetic records only. No live adapter, provider package or server probe belongs in the offline submission.

**Tech stack** — TypeScript, Node ≥24, pnpm, Vitest tools project. All task inputs are synthetic.

**Spec** — [Phase 4.3 runtime workload design](../specs/2026-12-16-runtime-workload-design.md). Source snapshot `849bc303a864d637f6d828732878d2a4522d6b46`. Issue #1519. All times below use the client monotonic clock unless explicitly stated otherwise.

## Global constraints

- A and B stand alone. Exclude C, noisy-member trials, recurring jitter comparisons, replica changes, component scaling, faults and capacity certification. Preserve all formal scores and gates. Independent hosts each have a single local deployment.
- Review this plan first. Future repository work belongs in a task worktree under the repository’s review rules. Read area skills before changes. No published API, package dependency or runtime setting change is needed for the offline slice.
- **Offline boundary.** Tasks 1–5 use fabricated data, virtual clocks and injected sinks. No listening, network client, kernel bootstrap, Docker, database, queue, real timer workload or credential discovery. Commands below are proposed verification steps only.
- **Separate lab decision.** Real HTTP including loopback, cron, live fixtures, telemetry collection, A probes and B windows require explicit authorization covering host, build, duration, budgets, cutoffs, data disposal and operator. A socket pilot does not authorize a matrix. Do not use production or dev. Stop after the approved stage.

## Review focus

1. A late first success must move the eligible send time without hiding blocking or charging it to the driver (Task 1).
2. A reconnect storm must leave all 64 POST slots usable (Task 2).
3. A pre-ack delta or replayed draft must produce one correctly attributed answer (Task 3).
4. A scanner split or a completed but aborted occurrence must fail the appropriate check (Task 4).
5. A lost observer must be distinguishable from intact evidence of poor delivery (Task 5).

## Verified source map and proposed files

Paths are relative to core. K = `packages/kernel/test`, S = `packages/kernel/src`, D = `tools/dev/src/runtime-ab`, T = `tools/dev/test/runtime-ab`. D and T are proposed directories. Only Tasks 1–5 supply files for this submission. Each task names new files. The existing references below are reading anchors.

- `tools/dev/package.json` is private. `tools/dev/tsconfig.json` includes src. Follow `tools/dev/test/doctor.test.ts` for injected dependencies and relative .ts imports. `vitest.config.ts:66–121` discovers T under project `tools` without global setup. Ordinary `packages/testing/test` cases use the node project with shared setup. Keep the offline suite in T. No kernel test-list edit for tools tests.
- K/helpers/runs.ts:109–141,340–350,537–562 and K/helpers/http.ts:106–130 describe test overrides, login, conversation creation, message acknowledgement and cookie handling. Their injected requests and test config cannot establish socket behavior. K/runtime/stream.http.test.ts:101–269,508–536,714,861–917 supplies parser and reconciliation examples. S/runtime/stream.controller.ts:108–164 flushes headers before replay.
- S/runtime/run-queue.ts:113–124, S/infra/outbox/outbox.relay.ts, S/runtime/run-jobs.ts:20–36,79, run-processors.ts:165–179 and run-worker.ts:92–105,565,620–645,694–701 locate the outbox, pickup, lock, quota and release boundaries. Existing RunHooks cover only some edges. Record missing spans as unavailable until instrumented.
- S/automations/automations.schemas.ts:37,88–104, schedule-math.ts:241–271,307–316, scan.job.ts:75–145, fire.ts:109–135, run-tracker.ts:35–40,194–203,240–248 and S/runtime/maintenance.ts:143,407–412,589 locate the scheduling path. K/automations/e2e.test.ts:164–176 supplies the request shape. Its cron stop and manual scan are excluded.

## Offline delivery sequence

For each red and green step below use the corresponding command from the repository root after implementation approval. Start with a minimal typed stub so red demonstrates the named failing assertion. A broken import or setup error is insufficient. Retain the counterexample after green. Commit each reviewed slice separately on the task branch.

```sh
pnpm exec vitest run --project tools tools/dev/test/runtime-ab/trace.test.ts
pnpm exec vitest run --project tools tools/dev/test/runtime-ab/budget.test.ts
pnpm exec vitest run --project tools tools/dev/test/runtime-ab/stream.test.ts
pnpm exec vitest run --project tools tools/dev/test/runtime-ab/occurrence.test.ts
pnpm exec vitest run --project tools tools/dev/test/runtime-ab/report.test.ts
```

### Task 1 — Compile offers and determine eligibility

- [ ] **Red 1.** Create T/trace.test.ts. Assert A first-only batches 5, 10, 15, 20 and independent paired replays with identical first timestamps, distinct members and fresh conversations. Match total volume for one org and a balanced split, alternating the odd member. Assert B has 720 or 1,800 offers over [0,360 s) at 2 or 5/s, 64 deterministic rotating accounts, the same foreground across three arms and no dependency on prior replies. Run command 1 and observe count or eligibility failure.
- [ ] **Green 1.** Start D/contract.ts with the Session and RecordV1 variants for session identity, acknowledgement and verified client receipts. Extend the union and Limits in their owning steps before each use. Create D/trace.ts with `compile(manifest: Manifest): Offer[]` and `second(firstPlanMs: number, firstVerifiedMs: number | null): Gate`. Version 1 Manifest fixes candidate and fixture digests, host, role and tenant layout, rates, window, arm, roster, routing, clock basis, budgets and cutoffs. Offer carries window, class, logical ID, account, org, conversation alias, turn, marker and planned milliseconds. Use absolute integer offsets from the window origin. Separate fresh first-wave occupancy from paired sessions. Gate always carries nominal milliseconds. Eligible and final blocked milliseconds are null until unlocked. Define the paired client interval as [firstPlanMs, firstPlanMs + 60000) for the synthetic vectors. Freeze the corresponding explicit session cutoff before use. Schedule the initial open once at firstPlanMs − 1000 and reuse that stream for both turns. Never schedule an open relative to an unknown future receipt.

- [ ] Implement `matchFirst(session: Session, records: RecordV1[]): FirstMatch | null` before calling second(). Bind the acknowledged sequence to the consuming run, conversation and exact marked answer. Match a successful client terminal in that interval, including buffered pre-ack frames once correlated. Define FirstMatch in D/contract.ts with terminalReceiptMs and firstVerifiedMs. Preserve the original matching frame arrival as terminalReceiptMs for latency even if the pair never unlocks. Store the raw receipt in the stream ledger independently of the nullable match. Process records in client observation order and set firstVerifiedMs once, at the earliest instant when all matching evidence is available to the client. A late HTTP 202 can make a buffered terminal verifiable. Never backdate the unlock to that frame or use later server reconciliation to unlock retrospectively. Pass only firstVerifiedMs or null to second(). Ignore other turns, conversations, failed runs and duplicate replays. Durable-only evidence cannot unlock a send. Filter eligibility again against the half-open interval, including when nominal falls outside it.
- [ ] **Pin the reporting rule.** Run command 1 against the following cases before and after implementing the gate. Times are client monotonic milliseconds. Only a verifiable match of the successful first terminal unlocks turn two. Assume the matching 202 is already present unless specified. Keep the nominal time even if no send occurs.

```text
nominal = firstPlanMs + 2000
eligible = max(nominal, firstVerifiedMs)      when the match became verifiable
blocked = eligible - nominal
driver error = actual dispatch - eligible
```

| First plan | Success received | Second dispatch | Expected classification |
|---:|---:|---:|---|
| 0 | 1500 | 2020 | Eligible 2000, blocked 0, error +20 |
| 0 | 4700 | 4725 | Eligible 4700, blocked 2700, error +25, never +2725 |
| 0 | 4700 | 4699 | Early by 1 ms, reject even inside the tolerance |
| 0 | Terminal 4700, matching 202 at 4900 | 4925 | Receipt 4700, eligible 4900, blocked 2900, error +25 |
| 0 | Terminal 4700, matching 202 at 4900 | 4899 | Reject early dispatch despite receipt |
| 0 | Terminal 4700, matching 202 at 60000 | none | Preserve receipt, locked at cutoff, no omission |
| 0 | 4700 then replay at 4900 | 4725 | One unlock at 4700, one sample, +25 |
| 0 | unrelated success at 1500 only | none | Locked and incomplete, no omission |
| 0 | 60000 exactly | none | Outside the interval, locked and incomplete |
| 0 | 4700 | 4990 | Blocked 2700, error +290, driver bound exceeded |
| 0 | failed, absent or only durable by cutoff | none | Locked, incomplete session, no driver omission or timing sample |
| 0 | 4700 | none despite eligibility within observation | Eligible driver omission, incomplete session |

- [ ] Reject an early send even if the absolute error is small. For locked turns report a censored lower bound max(0, cutoff − nominal) and no punctuality sample. Report planned sessions, eligible turns, blocked turns, locked turns, dispatches and successful pairs separately. Retain nominal-to-terminal and actual-send-to-terminal times. Freeze the paired session observation end before sampling and distinguish a cutoff from an omitted eligible send. Require all command 1 cases green.

### Task 2 — Prove independent resource scheduling

- [ ] **Red 2, forced contention at equal cost.** Create T/budget.test.ts with virtual transport reservations. At t = 0 hold 305 originals and 305 reconnect attempts ahead of 64 simultaneous eligible POSTs. Release the held SSE sockets at t = 300 ms. Keep the admitted POSTs occupied through that instant. Run command 2 against a single 640-slot allocator. Exactly 30 POSTs start on time and 34 miss the 250 ms maximum. Assert that the all-on-time requirement fails even if all 64 were enqueued at zero. A shared 704-slot pool would pass this particular vector with 30 slots left.
- [ ] **Green 2, same total of 640.** Create D/budget.ts with `budget(offers: Offer[], limits: Limits): Peak`, `observedPeak(records: RecordV1[]): Peak` and `dispatchDue(nowMs: number, state: State, sink: Sink): void`. Partition the identical artificial budget into 576 SSE and 64 POST slots. Assert 576 stream reservations, 34 pending SSE attempts reported separately and all 64 POSTs admitted at zero. Keep the overloaded open result visible. This comparison proves scheduling isolation only.
- [ ] **Normal 704 control.** Reserve 640 SSE plus 64 POST. Occupy all 640 SSE slots and queue additional reconnects. Hold 64 POSTs, queue the next eligible POST, then release one POST slot. Require the POST to acquire that slot even if an SSE waiter arrived earlier. Assert no SSE grant until an SSE release. Reverse the release order and check partition ownership again. Record enqueue, usable transport admission and physical close separately. Use transport admission with an actual usable POST socket reservation for dispatch timing. A reservation waiting behind another shared pool is insufficient.
- [ ] **POST boundary vectors.** At 5/s hold sends 1–64 from t = 0 through the arrival of send 65 at 12800 ms. A release at 12800 admits it on time. At 13051 it starts 251 ms late. In a separate no-release vector end observation at 14000 ms, before the earliest cancellation. Count the unsent 65th offer as one eligible omission. Never admit 65 simultaneously or drop a queued intent silently. Account for a late send once. Preserve the original server stalls even when driver matching fails.
- [ ] Freeze separate synthetic POST deadlines in Limits. For these fixtures request cancellation 15000 ms after admission, allow 2000 ms for confirmed release, and keep charging the socket until confirmation even if cancellation was acknowledged. In a separate cancellation vector acknowledge cancellation at 15000 ms and verify the first slot is still occupied until physical close at 17000 ms. At 17001 ms without confirmation mark a release overrun, stop issuing new work and account for remaining planned records explicitly. Unsent eligible offers expire at their observation cutoff. Do not equate POST timeout, release or the 60 s stream horizon. Make these lab values subject to review.
- [ ] Run command 2. Require both discriminating controls, the actual partition, all release cases and the table below. Sweep intervals with confirmed releases before acquisitions at ties. Track global and account/replica peaks. Use independent nonblocking sinks for opens, reconnects and sends. Never await stream readiness in the send scheduler. Open 1 s before each independent offer and close on terminal or planned +60 s. Paired sessions follow Task 1. Allow at most one reconnect inside the original horizon. Never restart the cutoff. Count late opens, starvation, server delays and supersession separately.

| Exact rate | Logical SSE at 61 s | Peak per account | Original plus one overlapping reconnect |
|---|---:|---:|---:|
| 2/s | 122 | 2 | 244 |
| 5/s | 305 | 5 | 610 |

At 5/s, 305 = 5 × (1 + 60). The 610 figure excludes jitter, close lag and other clients. As a **proposed lab reservation**, allow 250 ms on each boundary and at most 2 s of lingering transport per attempt. Two attempts × ceil(5 × 63.5) = 636 sockets, or at most 2 × ceil(318 / 64) = 10 per evenly rotated account. Reserve 640 SSE sockets **plus 64 dedicated POST sockets** per driver under these assumptions. A reconnect replaces a logical subscription. Continue counting its old socket until confirmed closed. Recompute for actual rates, burst timestamps, other clients and measured close tails. Both attempts must end inside the same expanded interval. A longer linger invalidates this bound. The planned envelope comes from the frozen roster and cadence. Derive observed peaks only from lifecycle events, including unresolved attempts, idle retained sockets and delayed closes until actual release. Never assume a planned close happened. Do not suppress sends to fit it.

S/runtime/stream.ts:292–319, stream-limit.ts:1–26 and S/config/schema.ts:1915 give a default 16 streams per account per replica. Verify effective caps and account routing. Budget both ends of each connection on a colocated host, at least 704 driver connection descriptors plus separate setup, logs, observer and OS headroom, and matching accepted server endpoints (up to 1,408 combined before other descriptors). Check process and host descriptor limits, ephemeral ports, connection churn, memory, CPU and event-loop delay. Keep setup traffic outside timing. Verify no hidden shared agent, proxy queue, synchronous logging or pool limit delays dispatch. Physical headroom and actual absence of starvation require lab evidence.

### Task 3 — Reconcile the wire offline

- [ ] **Red 3.** Create T/stream.test.ts. Split UTF-8 and SSE frames across buffers, deliver text and a successful terminal before 202, replay a durable ID, overlap a draft and text by offset, inject a gap, heartbeat and `closed/superseded`. A naive concatenation must fail command 3.
- [ ] **Green 3.** Create D/stream.ts with `reduceFrame(state: StreamState, bytes: Uint8Array, receivedMs: number): StreamState`. Track durable cursor per conversation, text offsets per run and step, first live text, terminal and gaps. Correlate buffered events with the acknowledged user sequence. RecordV1 uses ordered connection-open, raw synthetic byte fragments encoded as base64, and connection-end records with connection ID, attempt, monotonic receive time and stream identity. Decode into Uint8Array before reduction. Reset the decoder, incomplete UTF-8 bytes and unfinished frame buffer at every connection boundary while preserving the durable cursor and applied answer state. A transport close never advances the cursor. Prefer Last-Event-ID on reconnect. Tag first text from replay, draft or final fallback separately. Withhold live latency for late opens while retaining end-to-end outcomes.
- [ ] Run command 3. Require one exact marked answer and one applied terminal after replay, and unresolved evidence for unrepaired gaps. Truncate a multibyte character inside an unfinished old frame, reconnect and feed a complete valid frame. Assert no concatenation or replacement text leaks across responses and the previous cursor survives. Reject cross-conversation attribution and distinguish durable-only success.

### Task 4 — Check B exposure and useful work

- [ ] **Red 4.** Create T/occurrence.test.ts. Use correct totals but 4/8 or 11/1 cohorts, a swapped ID, an early or +1001 ms cutoff, a missing invocation, and a completed task with an aborted consuming run. Add a cutoff 1 ms before due followed by acquisition 5 ms after due, phase error 950 ms with 100 ms uncertainty, duplicate marked effects, empty control without invocation records and missing adjacent empty scans. Command 4 must reject each false success.
- [ ] **Green 4.** Create D/occurrence.ts with `assessOccurrence(plan: Occurrence[], scans: Scan[], effects: Effect[]): Assessment`. Join immutable IDs to task and nominal scheduledFor, effective due, invocation ID and cutoff, acquisition, commit, task run, conversation, message sequence, consuming execution and exact durable answer. Require empty control, IDs 01–04, 05–08, 09–12 at consecutive +120/+180/+240 s scans for spread, or all twelve only at +180 s for concentrated. Require positive evidence of all three invocations in every arm, including empty adjacent and control scans. Verify each invocation’s identity, completed coverage, phase and exact acquired set. Require abs(cutoff − planned tick) + uncertainty ≤ 1000 ms and cutoff ≥ effective due for each intended occurrence. Later acquisition cannot repair an early cutoff (S/automations/store.ts:351–366). Reject premature acquisition. Complete observation of an absent invocation is a measured scheduler miss. An observation gap leaves exposure unknown. Preserve shifted groups and downstream fire/admission dispersion.
- [ ] Run command 4. Require explicit completed settlement, successful actual consumption and one intended effect. Prove absorbed input from sequence and actual model input even if the owning run ID is null. A marker alone or task status alone fails. Separate invalid exposure from scheduler loss observed with complete instrumentation.

### Task 5 — Produce the minimum offline deliverable

- [ ] **Red 5.** Create T/report.test.ts. Drive `main` through in-memory LocalIO. Feed one fabricated full vector with a versioned manifest, planned offers, initial open, transport admissions, split byte frames, reconnect after a truncated frame, successful marked turn, scanner invocation sets, settlements and observer footers. Assert plan output matches the IDs consumed by check, a pre-202 terminal retains its original receipt and unlocks only on the later verified match, the parser applies the answer once and the clean report exits 0. Mutate one dimension at a time as below. Run command 5 and require the stub to fail.
- [ ] **Green 5.** Create D/report.ts with `evaluate(manifest: Manifest, records: Iterable<RecordV1>): Report` and D/cli.ts with `main(args: string[], io: LocalIO): number`. Reuse Manifest and Offer from D/trace.ts and finalize RecordV1, Limits and Report in D/contract.ts. Use a discriminated union with version, producer, window, monotonic time, sequence and synthetic correlation keys. Include transport lifecycle and Task 3 byte records, observation coverage and drops, invocation and effect records, server spans and per-producer end footers. Call compile and budget in both modes. In check route connection bytes through Task 3, then apply Task 1 eligibility, Task 2 observed admissions, Task 4 assessment and report aggregation.
- [ ] Bind the direct entry only when the resolved argv[1] file matches fileURLToPath(import.meta.url). Pass process.argv.slice(2) and local file/stdout adapters to main and assign its return to process.exitCode. Keep imports inert and use Node-compatible erasable TypeScript with relative .ts imports. Follow only the shell-entry pattern of tools/dev/src/doctor-cli.ts. Never import its probing code. Require exactly the following positional forms from the repository root, with no flags or implicit defaults.

```sh
node tools/dev/src/runtime-ab/cli.ts plan manifest.json
node tools/dev/src/runtime-ab/cli.ts check manifest.json ledger.jsonl
```

- [ ] **Guard the input boundary.** Accept only explicit regular local files under the selected working directory. Reject symlinks, traversal, non-files, URLs and unexpected arguments before reading data. Use bounded reads with a 1 MiB manifest limit, 256 MiB ledger limit, 256 KiB line limit and a maximum 100000 planned offers per invocation. Reject over-limit declared counts before expansion. Validate finite bounded times, positive rates, monotonic per-producer sequences, unique identities and referential consistency. Allow only versioned fields and synthetic markers. Reject cookie, credential, authorization and session material. Never echo raw invalid input, paths or byte payloads. No network, subprocess, environment discovery, live command, package export or real adapter dependency.
- [ ] Emit exactly one deterministic JSON object plus newline to stdout. Return 2 for invalid input, invalid matching or exposure, or required evidence loss, 1 for diagnostic stop, 0 otherwise. Apply 2 over 1 over 0, retaining all independently known stop and invalidity reasons. Only missing optional spans suppress their own splits. A missing required footer, producer gap or unaccounted drop makes coverage incomplete. Never fabricate an end marker.
- [ ] **Counterexamples.** Verify bad version, malformed JSONL, unexpected field, over-limit input, forbidden path, too many arguments and missing footer each yield sanitized exit 2. With valid exposure and complete joins, check one witnessed consuming-run failure among 12 scheduled occurrences gives exit 1 and 8.33% in that window even if overall only 1/144 failed. Remove the required footer as well and require exit 2 with that stop reason preserved. An absent terminal with intact observers remains a measured failure. Distinguish locked turns from eligible omissions and slow actual yields from changed script timing. Assert inert import and direct binding through an injected argv/output/exit adapter.
- [ ] Join by window, offer, org, member, conversation, sequence, run, job and attempt. Include observer coverage intervals and dropped-record counts. Output exact counts by class, org and window, scheduled cohorts, planned and sent latency, nearest-rank tails with sample counts and ranks, throughput during offers, late outcomes, drains and invalidation reasons. Preserve individual bursts. Lost spans affect dependent claims only. Include provider waits, processor occupancy, locks, lease intervals and maintenance delays when available. Label a one-worker result shared contention only.
- [ ] Run command 5 and then `pnpm exec vitest run --project tools tools/dev/test/runtime-ab`. Follow with `pnpm exec tsc --project tools/dev/tsconfig.json --noEmit --tsBuildInfoFile "$BUILD_INFO"` in a future isolated worktree, setting BUILD_INFO to a unique owned temporary file path before invocation and removing that file afterward. This scoped check covers tools/dev sources only. Require zero diagnostics and all filtered tests green including malformed input, redaction, deterministic replay and the following boundary tests. The offline handoff consists of compiler, budget check, parser, validator and synthetic test vectors. It establishes no achieved rate.

Score initial opens against planned open time and eligible sends against eligible time separately per window. Record reconnect attempts and their delays separately from initial opens, with no additional planned opens or offers invented. Report counts and null percentage for zero eligible events. Use absolute error for the bounds and reject premature dependent sends separately. For each primary type test 99/100 at ≤50 ms with one at 51 ms (pass) and 98/100 (fail). With the other 99 inside 50 ms, test 250 ms (pass) and 251 ms (fail). A missing eligible dispatch fails independently. Count failures by class within each window before any aggregate.

Apply the frozen diagnostic bounds by offer type with zero eligible driver omissions, ≥99% within 50 ms and none beyond 250 ms. Keep clock uncertainty ≤100 ms for dependent spans. Stop escalation for growth of at least five outstanding items in each of three consecutive 30 s intervals, effective backlog at +120 s after final offer, or over 1% unsuccessful items in any class at reconciliation. Deduplicate failed, timed-out and unfinished items by ID. Preserve 60 s client censoring separately. Halt immediately on integrity failures. Report missing joins, changed controls and invalid exposure separately from real adverse outcomes.

## Synthetic volume checks

The synthetic control uses 160 ASCII characters, 40 four-character chunks and 39 requested gaps of 50 ms (1.95 s), with no initial delay. Use the stock reference limits of 10 root slots per worker, 10 shared org slots, member cap off and 5 maintenance slots per worker as manifest examples. Record effective limits independently.

One A traversal across both layouts has 100 first-only sends and 100 paired sessions, at most 300 sends. Account for A separately. For B, freeze 12 distinct scheduled owners in the first org, separate from the 64 foreground accounts. Preserve the second org’s offered trace. Use 30 s before and after each intended tick plus full-window totals. The 18-minute instrumentation example covers B alone (one rate × three arms × six minutes). Exclude pilot windows from the 108-minute matrix (two rates × three arms × three repetitions × six minutes per layout). Both tenant layouts total 216 minutes. Nine windows per rate yield 6,480 and 16,200 offers at 2 and 5/s, or 22,680 chat offers and 144 scheduled occurrences per layout. Exclude setup, alignment, warm-up, reconciliation, drains and cleanup. These are arithmetic checks only.

## Pending decisions outside this plan

- Task 6 remains pending separate review of the lab adapter, provider permissions, evidence coverage and socket pilot.
- Task 7 remains pending separate approvals for A probes, B instrumentation and the B matrix. The design records lab prerequisites and cleanup obligations.

## C remains unimplemented

Tool and delegation work requires its own decision. Tasks 1–5 can proceed independently of C.
