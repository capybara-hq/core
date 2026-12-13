# Run fence: shared admission by default, one global lock order

**Status.** Proposed for maintainer review. Source: design review 2026-11-30, finding
`run-fence-serializes-org` (medium, recurring); audit
[#1434](https://github.com/capybara-hq/core/issues/1434), Wave A. Follows
[run fence shared admission](2026-11-17-run-fence-shared-admission-design.md), which made the run
loop's own writes shared and left every tool step exclusive. The agreed direction: a per-tree fence
instead of the exclusive org row, with a written lock order. A plan follows approval.

**Amended 2026-12-13** ([#1481](https://github.com/capybara-hq/core/issues/1481)): agent rows get
level 8 of the global lock order (§4); Agent dispatch takes them in a read-only prelude before the
tree root (§3), so it no longer needs `org` admission (§2). Implemented ahead of §1–3: on `main`
the dispatch prelude runs after the tool step's exclusive org row today, and under shared admission
once §1–3 land.

## Starting point

Verified on core `origin/main` at `d5ac3cee5` on December 5.

- The fence admits each fenced transaction of a claimed run in one of two modes
  ([run-execution.ts](../../../packages/kernel/src/runtime/run-execution.ts#L56-L90)):
  **exclusive** locks the org row `FOR NO KEY UPDATE`, then the tree root and the current
  conversation; **shared** takes `pg_advisory_xact_lock_shared(org-admission, org)`
  ([`admitOrgShared`](../../../packages/kernel/src/infra/database/xact-lock.ts#L34-L46)), reads
  the org row unlocked, then the same conversation rows.
- Shared is opt-in (`admission: "shared"`) and used only by event appends, `StepLog`, checkpoints,
  `Waits.suspendIn` and `files/deliveries.ts`. Everything inside the loop's `tools` node and a
  skill fork's dispatch is forced exclusive by `withExclusiveAdmission`
  ([langgraph-loop.ts](../../../packages/kernel/src/runtime/langgraph-loop.ts#L236-L240),
  [langgraph-loop.ts](../../../packages/kernel/src/runtime/langgraph-loop.ts#L277-L297)), and so are
  the claim and the terminal write.
- Effect: every tool call commit of every concurrent run in an org, and every org admin write
  taking `OrgLock` (connectors, catalog, evals, tokens, members: about 60 call sites), queue on one
  row. One slow tool transaction stalls the org.

## Why the org row is taken

Reading the code and the 11-17 spec, the exclusive org row protects exactly these things:

| Invariant | What actually protects it today | After this spec |
|---|---|---|
| **Lock order for org-level locks taken inside a tool step.** Tool code (Platform operations calling `OrgLock.lockAndAuthorize`, `DevicesService.lockMember` / `insertDefault`, `agents FOR SHARE` in dispatch (before #1481, after the root), the super admin lock, `XactLock.lock` keys such as `watched-waits:<org>:<account>`, permission authority writes) locks org-level rows *after* the fence's conversation rows. Only taking the org row first keeps that in the order `OrgLock` documents ([org-lock.ts](../../../packages/kernel/src/orgs/org-lock.ts#L28-L40)). | The org row, first | The org row, first, only for transactions that declare `admission: "org"` |
| **Org deletion and offboarding exclude run writes.** | Exclusive: the org row (deletion and offboarding lock it). Shared: the admission lock, taken exclusively first by `OrgLock.lockForRemoval`. | The admission lock for every fenced transaction (both modes) |
| **Permission ceilings and epochs.** Readers (tool admission, context, review) take shared authority locks; ceiling writers take the changed level exclusively ([permission-authority-lock.ts](../../../packages/kernel/src/sandbox/permission-authority-lock.ts#L46-L120)). The org row is only their position in the order (an ordered prelude runs after it). | Advisory authority locks | Unchanged; the read prelude also runs under shared admission (§Design 3) |
| **Budgets and member run limits (#1256).** | Settled counters (`models/budget-counters.ts`, upserts) checked by `ModelBudgetAdmission`; run slots and member caps are Redis leases taken atomically per org ([quota.ts](../../../packages/kernel/src/runtime/quota.ts#L24-L35)) | Unchanged: never depended on the org row |
| **Sub-agent limits** (children per conversation, dispatches and tokens per tree, [limits.ts](../../../packages/kernel/src/runtime/subagents/limits.ts#L10-L30)) | The tree root row, held by every fenced transaction | Unchanged |
| **"Tool steps serialized per org as the design states"** ([run-execution.ts](../../../packages/kernel/src/runtime/run-execution.ts#L24-L36)) | Nothing depends on it: every org-level invariant has its own lock, because the same services are called unfenced from HTTP | Dropped |

So the org row in a tool step is a lock-order device, not a guard of data. The fix is to take it
only where an org-level lock follows, and to make a missing declaration fail loudly, never
deadlock.

## Design

### 1. Admission modes

- **`shared` becomes the default** for every fenced transaction of a claimed run, tool steps and
  dispatches included. It takes the admission lock shared, reads the org row unlocked, then locks
  the tree root and the current conversation `FOR NO KEY UPDATE` and compares `execution_id`. The
  per-tree fence is the root row: one tree's transactions serialize on it; different trees of one
  org run in parallel. The root stays `FOR NO KEY UPDATE` (a handback appends to its parent under
  `FOR UPDATE`; a shared root would deadlock siblings).
- **`org`** (renamed from exclusive): `@Transactional({ admission: "org" })` on the method that
  *opens* a fenced transaction which takes any org-level lock. It takes the admission lock shared
  (new: one rule for deletion in both modes), then the org row `FOR NO KEY UPDATE`, then the ordered
  prelude if any, then the conversation rows. The claim, the terminal write (`RunFinish.finishIn`:
  scheduled task rows, approvals, queue) and every Platform operation that writes through
  `OrgLock` keep this mode.
- `withExclusiveAdmission` and `inExclusiveAdmission` are removed. There is no ambient override:
  the opener declares.

### 2. Enforcement: a missing declaration throws

A transaction admitted `shared` may lock only rows and advisory keys of **its own claimed tree**
(the root the fence locked). Allowing by table is not enough: two shared transactions of two trees
that each lock a row of the other's tree, after their own roots, deadlock. The
existing `assertNotSharedAdmission` (in `OrgLock`, `lockMember`, `XactLock.lock`,
`PermissionAuthorityLock.acquire`) stays and gains:

- **A statement guard**, a Kysely plugin beside the scoped dialect (`scoped-dialect.ts`, which
  already inspects every statement): inside a shared transaction, a select with a row-lock
  modifier (`FOR UPDATE`, `NO KEY UPDATE`, `SHARE`, `KEY SHARE`) is checked in two parts:
  - **By table:** a locked table outside the tree set throws `SharedAdmissionLockError` before it
    reaches PostgreSQL. The tree set is a hand-kept list beside the guard, each entry naming its
    tree key (`conversations.id`, else the table's `conversation_id`): `conversations`, `runs`,
    `conversation_events`, `approvals`, `questions`, `subagent_dispatches`, `lg_checkpoints`,
    `background_tasks`, `conversation_queue` and the run's machine rows (final list in the plan).
  - **By tree:** every locked row must belong to the claimed root. The guard first runs the same
    predicate unlocked for the tree keys, resolves each key's root (`rootConversationOf`, cached per
    transaction; a row's `conversation_id` and a conversation's ancestry never change) and throws
    before locking when one is outside the claimed tree. After the locked statement it checks the
    returned tree keys again (a row inserted between the two reads) and throws, rolling back, on a
    foreign row; that residual window can only end in PostgreSQL's detected 40P01, never a hang.
  - A path that must lock rows of another tree (a cross-tree stop, a handback across roots) declares
    `admission: "org"`, which serializes it on the org row.

  Raw `sql` row locks are listed by `check:kernel-conventions` and must name their admission.
- **`XactLock.lockInTree(conversationId, purpose)`**: advisory locks keyed by a conversation (today
  `background-launch:<conversation>`) are allowed under shared admission, after the root, only for
  a conversation of the claimed tree (checked the same way). `XactLock.lock` stays org-level.

A forgotten `admission: "org"` therefore fails the first test that reaches the path, with the
opener named in the error, instead of producing a 40P01 under load. The 11-17 review rejected an
opt-in org admission because a missed path deadlocked silently; with the guard it cannot.

Paths known to need `org` now (the plan's audit completes the list by running the kernel suites
with the guard on): the first sandbox tool call creating the
default device (org and membership `FOR SHARE`), every Platform operation reaching `OrgLock`,
`lockMember`, the super admin lock or an authority write, an approved org ask's membership lock in
the tool admission recheck ([pipeline.ts](../../../packages/kernel/src/tools/pipeline.ts#L2800-L2812)),
watched waits (`watched-waits:<org>:<account>`), and any path that locks rows of another tree. A tool whose spec is a Platform operation gets
`org` from the operation's declaration, not from the tool step.

Agent dispatch is not on this list: it takes its agent rows `FOR SHARE` in a read prelude before
the root (§3) and otherwise only rows of its own tree, so it runs `shared`. The guard allows
`agents` only as `FOR SHARE` inside a shared transaction's read prelude.

A Platform operation reached from a tool step that locks an agent row (an agent save through
`AgentsService.lockForWrite`, the agent skill writes, skill change decisions, pending connector
requests, an eval start) still takes it after the fence's conversation rows. Under `org` the org
row keeps it apart from every other agent writer except the agent skill writes reached over HTTP,
which take the org row only `FOR KEY SHARE` (one of those holding an agent row and then locking a
proposal's conversation can meet such an operation in PostgreSQL's detected 40P01, never a hang).
The plan's audit moves these agent locks into the operations' ordered preludes (`withOrderedLocks`),
as level 8 requires.

### 3. The read prelude under shared admission

Every tool call's commit runs the org tool admission prelude: shared authority locks
(`{ kind: "admit" }`). Requiring `org` for it would leave every tool call on the org row.
`withTransactionFencePrelude` gains `{ reads: true }`: a prelude that takes only `admit` intents
and agent rows `FOR SHARE` runs under shared admission, after the admission lock and before the
root. `PermissionAuthorityLock.acquire` allows `admit` inside a shared transaction's prelude and
still throws for `write` intents or outside the prelude. Order-safe: authority writers take their
levels in the same order (platform, org, device, root) and lock a root row only after them.

Preludes nest: a prelude installed inside another (an Agent dispatch's inside the tool admission's)
runs after it in the same transaction, so the outer one takes the earlier levels. Agent dispatch
(`commit` in `dispatch.ts`) installs one when it dispatches an org agent: the parent's and the
dispatched agent's rows `FOR SHARE`, in id order (level 8), after the tool admission's authority
reads (level 7) and before the fence locks the root (level 9). The in-transaction gate re-check
then reads the agents under those locks, so an agent save still serializes with the dispatch.

### 4. Global lock order

This list is the one written lock order for the kernel; other specs reference it (the
[durable stop intent](2026-12-05-stop-intent-durable-design.md) takes levels 9, 10, 11a and 11b).
It is restated verbatim in `OrgLock`'s doc comment, `RunExecution`'s and the writing-kernel-api
skill:

1. `EFFECT_CANDIDATES_LOCK` (when needed)
2. org admission lock (exclusive: org deletion, offboarding; shared: every fenced transaction)
3. org row (`OrgLock`; `org` admission)
4. membership row
5. device row
6. super admin lock
7. permission authority locks (platform → org → device → root; shared readers, exclusive writer
   of the changed level)
8. agent rows (several in id order; `FOR SHARE` readers such as Agent dispatch, `FOR NO KEY
   UPDATE` writers such as an agent save, a skill change decision, offboarding)
9. tree root conversation
10. conversation
11. tree-level rows and keys, in this order:
    1. (11a) decided rows (approvals, questions, the conversation queue)
    2. (11b) runs
    3. (11c) machine rows (device service and run machine rows under the conversation)
    4. (11d) `lockInTree` keys

Rules: a transaction takes locks in increasing position and never upgrades a lock it holds; a
writer locking several rows of one tree locks the root first; a shared transaction skips 3–6 and
may take 7 and 8 only as reads (`admit`, `FOR SHARE`) in its prelude; inside a run's fence the
locks of 4–8 are taken only in the transaction's ordered prelude (the target: Platform operations in
a tool step still break it until the plan's audit, §2); nobody waits on a nested fenced
transaction while its own fenced transaction is open (unchanged).

Why agent rows sit at 8, after the device row and the authority locks: every path that takes them
takes nothing from 4–7 afterwards, and some take 7 first. Agent dispatch reads its authority locks
(the tool admission prelude) before the agents; offboarding takes the org authority lock and the
membership before the member's agents, then their conversations; an agent save and a skill change
decision take the org row, then the agent, then conversations. No path locks a device row, the super
admin lock or an authority lock after an agent row (offboarding's device soft-delete comes after
its conversations, under the exclusive admission lock and the org row, as before). Before the
tree root, because every agent taker that touches a conversation (a dispatch appending to its
parent, an agent deletion appending revert snapshots, a decision appending to the proposing
conversation) does so after the agent.

### 5. Deadlock avoidance, case by case

- **Shared vs deletion / offboarding:** both take the admission lock first; the exclusive waiter
  queues fairly ahead of new shared requests; `lockForRemoval` refuses inside a fenced
  transaction.
- **Shared vs org admin writes (`OrgLock`):** the shared transaction holds nothing at 3–6, so it
  never waits for an admin writer at those levels. An admin writer that then locks tree rows
  waits on the root like any writer. Hazard: today org-row serialization hides an admin writer that
  locks a conversation and then its root (an order violation at 9/10). The plan's lock-order tracer
  (§Tests) checks every transaction in the suites; violations are fixed before the default flips.
- **Shared vs shared:** same tree, the root first; different trees lock no row of each other (the
  guard's tree check), so they share no row.
- **Agent dispatch (shared) vs agent writers:** the dispatch holds the agents `FOR SHARE` from its
  prelude before the root; offboarding, an agent save and a skill change decision take the agent
  rows before any conversation. Both sides reach the agents before the tree, so a writer waits for
  the dispatch (or the dispatch for the writer) without either holding a conversation the other
  needs. Offboarding during a tool step that dispatches waits on the admission lock as before.
- **Authority writer vs shared reader:** both in the level order of 7, then 9.
- **Foreign key checks** (`KEY SHARE` on the org or account row from an insert) never conflict with
  `NO KEY UPDATE`; nothing locks the org row `FOR UPDATE` (unchanged).

## Rollout

Locks are taken per transaction, so mixed releases interoperate: old replicas' exclusive
transactions and new replicas' shared ones follow the same order (old exclusive = new `org`), and
the old exclusive mode does not take the admission lock, which deletion still orders after the org
row. No schema change, no compatibility layer.

## Tests

- **Unit** (kernel-unit list): the statement guard on a shared transaction throws for each lock
  modifier on a non-tree table and passes tree tables; `admit` prelude allowed shared, `write`
  refused; `lockInTree` allowed, `lock` refused.
- **Tree table list, two ways** (integration, against the migrated schema): every listed table has
  its tree key column; every kernel table with a `conversation_id` column is listed or appears in
  the guard's exclusion list with a reason.
- **Guard by tree** (integration): a shared transaction locking a row of another tree of the same
  org throws before the lock; the same path under `org` completes.
- **Lock-order tracer** (test-only seam on the Kysely plugin and `XactLock`): records each
  transaction's lock sequence as positions of §4 and fails the test on a decrease. Run over the
  runtime, tools, subagents, orgs, catalog, platform, devices, sandbox and evals integration
  suites in CI.
- **Integration:** a Platform operation from a tool step without `org` fails with the opener named;
  with it, it completes; the default-device creation runs under `org`; Agent dispatch runs
  `shared` and holds both agent rows before the parent conversation (`dispatch.test.ts` checks the
  second today: the rows are locked while the dispatch waits for the parent conversation).
- **Dual-replica** (extend `run-fence-shared.dual.test.ts`, container list), two replicas, waits on
  `pg_blocking_pids` and statement text, no sleeps:
  - two runs in two trees of one org, each inside a tool call's commit at once (both hold the
    admission lock shared, neither waits on the org row); an `OrgLock` admin write completes
    meanwhile;
  - two runs in one tree serialize on the root;
  - offboarding during a tool step that then dispatches an Agent (`shared`, agents in the
    prelude): no 40P01, the run stops;
  - org deletion waits for in-flight tool commits in both modes, then revokes;
  - a skill-change decision (`OrgLock` → agents → conversation) racing a shared tool commit of
    that conversation, and racing an Agent dispatch of that agent: no 40P01.
  - the CI gate for contention: during the two-tree case, no shared tool commit ever waits on the
    org row (`pg_blocking_pids` of each shared commit never names an org-row holder).
- **Contention benchmark** (a measurement, not a CI gate; numbers in the implementation PR): one
  org, N trees (1, 4, 16), each run making 50 tool calls whose commit holds its transaction ~20 ms.
  Target per pool size: tool-commit throughput at N trees at least 0.6 × min(N, pool − reserve) ×
  the N = 1 throughput (`reserve` = the connections the replica keeps for non-run work; today ≈ 1×
  at any N), and an `OrgLock` admin write's p99 wait under load below 2 tool-commit durations.

## Decisions (maintainer, 2026-12-05)

1. **Mode name:** `org`.
2. **Tree table list:** hand-kept beside the guard, with the two-way test (every listed table has
   its tree key; every table with `conversation_id` is listed or excluded with a reason).
3. **Terminal write:** stays `org`.
4. **Benchmark:** stated per pool size, ≥ 0.6 × min(N, pool − reserve); CI gates only on "shared
   commits never wait on the org row"; the throughput bar is a measurement.

## Follow-ups

- **Agent dispatch under shared admission.** Done ([#1481](https://github.com/capybara-hq/core/issues/1481),
  decided without waiting for the benchmark): agent rows are level 8 (§4), dispatch takes them in a
  read prelude before the root (§3) and needs no `org` (§2). The Platform operations that still
  lock an agent row after the fence's conversation rows are listed in §2 for the plan's audit.

## AGENTS.md rules touched

- **Multi-replica discipline: writes run in `@Transactional()`; distributed locks are
  `LockService`, never inside a transaction.** Unaffected: the admission and tree keys are
  transaction-scoped advisory locks through `XactLock`.
- **Multi-replica discipline (details in writing-kernel-api):** the global lock order and the
  admission modes are restated there; `@Transactional` gains `admission: "org"` and loses the
  tool-step override.
- **Kernel conventions (`check:kernel-conventions`):** a raw `sql` row lock names its admission.
- **Tests:** dual-replica cases extend a test already in `container-tests.json`; new unit cases
  join the kernel-unit list.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
