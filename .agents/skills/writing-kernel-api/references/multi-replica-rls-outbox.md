# writing-kernel-api: Multi-Replica State, Org Scope RLS, and Transactional Outbox

Part of [SKILL.md](../SKILL.md).

## Multiple replicas: where state lives

Production runs multiple replicas, and consecutive requests from the same user land on different processes.

| State | Where |
|---|---|
| Persistent data such as accounts, sessions, member roles, invitations | PG (`KernelDb`), read live on every request, **not cached in process memory** |
| Rate limit counters, short-lived markers | Redis (`REDIS`, throttlers, `LockService.lease` for markers); throttler keys start with `throttler:`, cache keys with `cache:`, `LockService.acquire` / `run` / `@WithLock` locks with `lock:`, cron tick markers with `cron:`; leases and markers taken with `lease` / `hold` keep their own keys (`capk:…`); **must have a TTL**; "check then write" must be atomic (Lua or `SET NX` through `LockService`) |
| Mutual exclusion inside a transaction | PG row locks, or a `*Lock` provider over `XactLock` (e.g. `SetupLock` for the setup wizard) |
| Mutual exclusion across a longer operation | `LockService` / `@WithLock` (Redis, renewed, lost at the deadline of decision R19) |
| Config | `KernelConfigService.get()` on every call, so hot updates take effect |
| Same-process notifications | `KernelEvents` only when the event may be lost and something re-derives it (a sweep, the next append); cross-replica ones go over the kernel bus |

Do not use in-process Maps, timers or local events to hold cross-request state. The dual-replica acceptance test (`packages/testing/test/m1-acceptance.test.ts`) exposes this kind of defect.

**Grant epoch.** Every committed change to a table the isolated grant check reads (extension installs, revision grants and their org scopes, catalog items and their versions, scopes, switches and dependency edges, component switches and scopes, connector templates, org deletion) advances `extension_grant_epoch` through deferred triggers at commit (migration 0234, isolation capacity spec). Writers need no code of their own, and replicas read the epoch every second to bound revocation to 5 s. A writer to those tables in a `REPEATABLE READ` or `SERIALIZABLE` transaction also updates the epoch row at commit, so it can fail with `40001` when another writer bumped the epoch after its snapshot: such a writer must retry on serialization failure. An update that changes only audit columns (`updated_by`, `updated_at`, …) does not bump. A new table read by the grant check needs the trigger (`grant-epoch-writers.test.ts` fails otherwise).

## The org scope (row level security)

Every query on a table with an `org_id` column runs under an **org scope** (RLS spec
`docs/superpowers/specs/2026-11-23-postgres-rls-design.md`, issue #115): `infra/database/org-scope.ts`
keeps it in AsyncLocalStorage, and the kernel pool (`infra/database/scoped-dialect.ts`) copies it onto
each connection (`capybara.org_id`, `capybara.scope`, `capybara.rls`) when `db.rls` is `scoped` or
`enforce`: transaction-local right after `BEGIN`, session-level on the first query of a pool checkout.
Services never set it. It is set once, at entry points:

| Entry point | Scope |
|---|---|
| An `@OrgAction` route (`OrgGuard`) | the guarded org (`bindRequestScope`) |
| A `@SuperAdmin` route without `@OrgAction` (`AuthGuard`) | platform |
| An extension route (`plugin-dispatch.ts`) | its caller's org; platform for a super admin's embed |
| `runJob` (every queue processor, extension `ctx.queue` jobs too) | the job data's `orgId` when present, explicit platform scope for a deployment-wide queue, otherwise no initial scope |
| Run, title, suggestion, channel deliver/resume workers | resolve the org from the conversation or connection with a narrow `asPlatform` lookup, then enter `withOrgScope` |
| `@LockedCron` / `@LockedInterval` and `ScheduledRuns.runNow` | platform |
| A claimed run (`RunExecution.withClaim`) | the run's org |
| A channel inbound event, a dial-in connection's frames | the connection's or device's org once resolved |
| The start sequence, CLI admin commands | platform |

Deployment-wide work inside one of them wraps exactly the deployment-wide part in
`asPlatform(reason, fn)` (a sweep over every org, a lookup made before any org is known, a query marked
`// org-filter: deployment-wide …`); a sweep that handles each org in turn enters `withOrgScope(orgId,
fn)` per org. A scope entered inside a transaction applies to the queries made in it. A callback that
outlives its registrant (a shared connection's listener) starts with `withoutOrgScope`. Tests that seed
through a raw pool are unaffected (`db.rls` is `enforce` by default); `setUnscopedQueryCheck` reports
unscoped queries on org-scoped tables under the scoped pool, and the kernel integration project fails
a test file on any of them (no exception list). No PgBouncer transaction pooling unless
`db.rls` is `off` (the session-level setting needs a session).

## Owed work: the transactional outbox

Spec `docs/superpowers/specs/2026-11-12-transactional-outbox-design.md`. Post-commit work is one of two kinds; the test is: *if the process dies right after the commit, is anything wrong until someone notices?*

- **Yes: owed work** (a run job, a resume, a wait timeout, a delivery, a wake, a usage report, a scope sync, a cleanup, a scheduled fire, an eval case). It is an outbox row written in the transaction that owes it.
- **No: a hint** (a bus publish for SSE, `publishChanged`, a cache eviction, an in-process nudge, a delivery re-check something else re-derives). It stays in `afterCommit`. A write that changes what someone's inbox, requests or capabilities show publishes a kind-only account invalidation hint the same way, through `InvalidationHints.publishAfterCommit(topics, hint)` (`invalidation/`, topics built from the row the writer holds; account invalidation stream spec 2026-12-04 §4): the web refetches on its stream's (re)connect, so a lost hint costs nothing.

Some direct adds are neither and keep a permanent `KC_EXCEPTIONS` entry with its reason: a job's own follow-up (a failed add fails the job, BullMQ retries it), a request-time add no write owes (a failed add fails the request), an inbound add of a platform event that is acked only after the add, a periodic scan's adds (the next tick re-derives them).

**`OutboxService.add({ queue, name, jobId, data, runAt?, orgId? })`** is `@Transactional({ propagation: "mandatory" })`: it throws outside a transaction, and the row commits or rolls back with the business write. The job id is deterministic and has no `:` (join parts with `-`); the insert is `ON CONFLICT (queue, job_id) WHERE dead_at IS NULL DO NOTHING`, so owing the same job twice is a no-op (`add` returns false), and the same id with different data is a bug (it throws in tests, logs in production). `orgId` ties the row to the org (an org's deletion removes its pending rows); platform work leaves it out. `data` is stored as jsonb. `addMany(jobs)` owes many jobs in one multi-row insert (an eval run's cases), skipping owed ids without comparing data.

**The registry** (`OUTBOX_JOBS` in `infra/outbox/registry.ts`): every job name added through the outbox has an entry with its `queue`, `processedIn` (the file whose `@Processor` handles it), an `idempotent` sentence saying why a duplicate delivery is harmless (a state check, an idempotency key, a deterministic id: the dispatcher may add a job twice after a crash), and `opts` (the BullMQ options over the queue defaults: attempts, backoff, priority, removal; the job id and delay always come from the row). Use `removeOnComplete: true` when a later write may owe the same id again.

**Delivery.** A row due now is delivered right after the commit by the fast path (an `afterCommit` hint that never waits on Redis); a row with a future `runAt` skips it, and the relay (`@LockedInterval` `outbox-relay`, every 2 s, under `WorkerModule`) adds it with the remaining delay, so BullMQ stays the timer. The relay is the backstop for everything the fast path did not deliver. A failed add backs off (1 s doubling, 5 min cap); after 20 attempts the row is dead: the super admin's overview shows it as `outbox_dead`, and `GET /api/v1/admin/outbox/dead`, retry and discard (Platform operations `admin.outbox-list-dead`, `admin.outbox-retry`, `admin.outbox-discard`) handle it. Nothing is dropped silently.

**External calls: intent first.** A call whose effect must match a record writes its intent before calling. Example: a managed device operation (`sandbox/operation-intents.ts`). The intent transaction writes the `sandbox_operation_intents` row (`pending`, then `admitted`) and an outbox job `sandbox-operation-reconcile` with `runAt` = the operation's deadline. `claimDispatch` marks it `dispatching` before the provider call, which runs with no transaction open. `complete` / `unknown` then records the outcome. The reconcile job finalizes an intent the outcome transaction never recorded (a crash) by asking the provider about that exact operation, never by dispatching it again.

**Checks.** `kc-enqueue-via-outbox` (a BullMQ `add` / `addBulk` / `.enqueue(` outside `infra/outbox/` and `KC_EXCEPTIONS`), `kc-after-commit-hint` (an enqueue inside an `afterCommit` callback) and `check:outbox-registry` (every `OUTBOX_JOBS` entry has an idempotency sentence and a `processedIn` with a `@Processor` that names the job); all in `pnpm check`. There is no pending list: a new direct enqueue is moved or excepted with its reason.

**Testing.** Prove a site owes its job with the fast path off: provide the `OUTBOX_DISPATCH_FAILS` seam (`(queue) => boolean`, a flag the test flips) to `startKernel`, do the write, assert the `outbox` row (queue, job name, job id, data, `org_id`, `run_at`) and that the queue has no job; then clear the flag, reset `next_attempt_at` (to ``sql`now()` ``, never the JS clock), call `drainOutbox(app, { queue | jobName | jobId })` (`packages/kernel/test/helpers/outbox.ts`) and assert the job's effect. Never call `OutboxDispatcher.dispatchDue` and then assert the row is gone: a concurrent relay pass (the fast path, the worker's `outbox-relay` tick) holds the rows it claimed (`FOR UPDATE SKIP LOCKED`, so your pass skips them) and deletes them only when its claim transaction commits, after the job was added and maybe already ran; `drainOutbox` runs a pass and then waits until no matching owed row is left. No sleeps: assert on effects (`waitFor`) or drain. Examples: `test/runtime/usage-report-outbox.test.ts`, `test/channels/outbox-delivery.test.ts`, `test/evals/runs.test.ts`, `test/background/wake.test.ts`.
