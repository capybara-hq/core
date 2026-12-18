# Browser device listing component plan

Follow the [listing design](../specs/2026-12-18-isolated-browser-device-listing-design.md)
for [phase 5.1e](2026-12-04-extension-permission-model.md#phase-5-device-streams-storage-conversation-targets).
Stop at a private host component exercised by synthetic calls. Keep #2136's three loopback
methods and #2137's inventory and parsers intact.

Work in order. Write each failing control first and verify that the intended assertion fails.
Per `AGENTS.md`, have each trust-boundary task (tasks 2, 3 and 4) reviewed alone on the most
capable model before building on it; write the review findings (naming the commit covered) to
`~/capybara-ops/reviews/`, and do not start the next task until every finding is fixed (none
accepted as risk). Review the refusal counts alongside the successful controls. No task
connects a production caller, resolver, broker or child.

## 1. Establish the test harness

**Test infrastructure only.** Create
`packages/kernel/test/extensions/isolated-loopback-listing.test.ts` and add the entry
`extensions/isolated-loopback-listing.test.ts` (relative to `packages/kernel/test`) to
`packages/kernel/test/unit-tests.json`. Build synthetic tool and unary conversation org
embed fixtures without a `CodecInvocation`. Use one injected manual wall clock (epoch ms,
never mixed with `performance.now()`) for deadlines and all expiry checks, an abort signal,
controllable promises and an independent store of scoped devices, permissions and port rows.
Keep fakes in tests. Record the counters in the design separately for each invocation.

- [x] Test the existing private parser with a well-shaped but unbound reference and an
  expired, well-formed view. Test malformed references, extra identity fields and invalid
  results. Run the existing matched admission control in `isolated-device-access.test.ts`.
- [x] Accept when parsing alone creates no binding, lookup or delivery, the supported
  manifest control passes and the device-access declaration is still refused.

## 2. Bind a verified source

**Trust boundary, independent review of caller provenance.** Add a private module at
`packages/kernel/src/extensions/isolated/loopback-listing.ts`. Model only the two
host inputs identified in `revision.ts`. Snapshot before public serialization. Keep real
entry points unchanged. Allocate after all source, deadline, declaration, owner, scope
and live permission checks. Use #2137's closed request shape.

- [x] Exercise both valid sources. Mutate the public copy and verify that the original
  binding stays fixed. Reject scheduling-only identity, synthetic panel calls, child fields,
  watched waits with only `dispatchCall`, missing conversation, wrong surface, another
  exchange, copied caller, platform or org-only access, socket, stream, UI action or query,
  generic person, target and mirror.
- [x] Vary each binding field in the design separately, including lane, mode, role, exact
  conversation within a root, qualified service and action. Try an undeclared service,
  missing loopback declaration, withdrawn `deviceAccess.loopbackPorts` permission
  (`DEVICE_LOOPBACK_PORTS_KEY`, `create-ctx.ts` 1522/1528), forged reference and reuse in
  another invocation with identical public fields.
- [x] Accept when each valid source allocates once, invalid sources allocate nothing,
  a second binding cannot replace the first and known refusals make zero resolver calls.
  Check request, result and error canaries for credentials, device ID and private facts.

## 3. Bound reads and retire the invocation

**Trust boundary, independent review of lifetime and resource accounting.** Give each
synthetic parent its own state and fixed absolute deadline. Reserve the read slot before
the first await. Seal before disposal and retain pending work until settlement.

- [x] Reject absent, non-finite, past and exactly reached deadlines. Hold the first read
  during preflight and again during lookup. A concurrent attempt must fail immediately.
  Release the first and run a fresh sequential read under the original deadline.
- [x] End the parent by success, error, abort and expiry while blocked. Pause disposal,
  replay the reference, repeat teardown and resolve or reject the old work. Simulate
  the post-`streamTicket` refresh starting on either side of retirement without issuing
  a ticket. Hold one read unresolved through all checks, then release it for cleanup.
- [x] Accept when overlap leaves the first read intact, outstanding work stays at one
  until it settles and returns to zero exactly once. Late results and errors never reach
  the caller. A sealed reference cannot reopen, transfer capacity or start a lookup.

## 4. Compare the actual lookup and guard delivery

**Trust boundary, independent review of backend consistency and disclosure.** Pass the
immutable expectation privately to the fake resolver. Resolve the actual `LoopbackGrantKey`
(`device-access.service.ts` 910–938) independently and compare before reading rows or
returning unattended success. Implement the design's change counters and final delivery
checks. Leave `device-access.service.ts` unchanged.

- [x] Run the following matrix for both sources. Change the device before read one,
  between reads, during lookup and away then back while pending. Repeat with narrowing
  of the loopback permission within one live generation, keeping an unrelated permission.
  Include restoration before delivery. Inject a wrong actual owner, org, conversation,
  root, device and qualified service behind an unchanged host snapshot.
- [x] Pause after lookup and before publication. Revoke permission, withdraw a port,
  expire one of two ports, expire the parent or invalidate the viewer where applicable.
  For each case run an unchanged control at the same pause. Confirm that removing the
  history check makes the restoration test fail.
- [x] Change list data between valid reads, including a simulated panel follow-up.
  Run an authorized unattended fixture whose acting account equals the conversation and root
  owner with the tree marked unattended (expecting `[]`), plus a negative control where only
  `ownerAccountId` matches (`revision.ts` 1442) while the acting account does not own the
  conversation and root (`device-access.service.ts` 1311, 1325), which must be refused.
  Compare authorized unattended empty success with refusal and valid wrapper and backend
  errors. Reject malformed views and unsafe diagnostics. Seed one shared set for siblings and
  a distinct set for another root on the same device and service. Swap sibling references.
- [x] Accept when known entry refusals have zero lookups, hidden mismatches fail inside
  lookup and invalidated pending results increment discards with zero deliveries. Fresh
  reads return current ordered views, authorized errors preserve their semantics and only
  independent valid siblings share root data. Cross-root rows never appear.
  An authorized failure published to the caller counts as `failures`, apart from `deliveries`;
  a malformed view list is refused and publishes nothing.

## 5. Verify scope and record remaining gates

**Regression and review evidence only.** Inspect imports and the final diff. Include a
kernel patch changeset with the future kernel change describing it as test-only with no
runtime behavior change (internal host component). Run the focused tests and local
verification gate from the root.

```sh
pnpm exec vitest run packages/kernel/test/extensions/isolated-loopback-listing.test.ts packages/kernel/test/extensions/isolated-device-access.test.ts --maxWorkers=1
pnpm exec biome check packages/kernel/src/extensions/isolated/loopback-listing.ts packages/kernel/test/extensions/isolated-loopback-listing.test.ts packages/kernel/test/unit-tests.json
pnpm check:agent-docs
pnpm verify --fast
git diff --check
```

- [x] Accept when the component has only test consumers, admission remains closed and
  every scenario has zero real dispatches, grant writes, service effects, viewer tickets
  and network openings. Attach results and independent review findings by task.
- [ ] Leave T13 placement, completion and lease questions open. Require a separate proposal
  for real sources and deadlines (a real source must prove its origin object is created once
  per invocation and never reaches a watcher, retry or panel call; the host calls `seal()` at
  the parent's deadline and on every parent ending, including success, since a listing never
  sealed keeps its listener on the parent signal; a stuck read holds its caller until the
  resolver settles; it decides whether backend access error messages reach an isolated child
  as written or as fixed text, as the device broker encoder does; and the gap between the key
  comparison and the row read relies on the authoritative history or exclusion below),
  watcher authority, bounded refresh, stuck work and broker concurrency, backend comparison
  at lines 892–938 and cross-replica history or exclusion through delivery. Keep Linux,
  Browser per-tab behavior, mutation and revocation evidence, P5.1 and 5.3a outside this
  component.

## Results

Done on 2026-12-18. Each trust-boundary task was reviewed alone on the most capable model.
Every finding was fixed before the next task started, and none was accepted as risk. The
reviews are in `~/capybara-ops/reviews/`, one file per task, each naming the commit it covers.

| Task | PR | Review |
| --- | --- | --- |
| 1. Harness | #2169 | Not a trust boundary |
| 2. Source | #2172 | `1519-51e-task2-2172.md`: changes needed at `dd59e0c92`, ready at `ee59a1c7c` |
| 3. Lifetime | #2184 | `1519-51e-task3-2184.md`: changes needed at `6dc65a890`, ready at `6fed29f6d` |
| 4. Backend | #2188 | `1519-51e-task4-2188.md`: changes needed at `d0e0d99d2`, ready at `9f9f252e1` |

Scope evidence at `41ad4015e`:

- `packages/kernel/src/extensions/isolated/loopback-listing.ts` is the only source file the
  four PRs touched. It is imported only by
  `packages/kernel/test/extensions/isolated-loopback-listing.test.ts`. Its imports are
  `node:crypto`, SDK constants and types, `linked-signal.ts`, the `device-access` codecs and
  `rpc-frame.ts`.
- The component receives every host effect through its `ListingHost` argument and has no other
  path to one. Only the test's fake implements that interface, so every scenario makes zero
  real dispatches, grant writes, service effects, viewer tickets and network openings.
- `device-access.service.ts`, admission, entry points, the public API and the three loopback
  methods are unchanged. A `deviceAccess` declaration is still refused in isolation, as the
  harness's admission control shows.
- Mutation passes removed each check in turn: task 2 conditions 75 of 75 turned tests red, task
  3 lifetime 22 of 23, task 4 lookup and delivery 20 of 20. The survivor is the binding clear
  in `seal()`. The review confirmed it redundant behind the synchronous sealed check in
  `read()`, and it is kept as defense in depth.
- Verification: the task's focused tests (98 tests), biome on the three files,
  `pnpm check:agent-docs` and `pnpm verify --fast` all pass.

The gates in the last item of task 5 stay open, and no real source may connect until a separate
proposal covers them. T13 placement, completion and leases are still undecided.
