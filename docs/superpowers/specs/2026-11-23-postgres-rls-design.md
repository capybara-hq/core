# Postgres row level security as the tenant backstop

Issue: #115 (part 2). Status: phases 2–3 approved and being built (decisions in §10, 2026-11-24);
phases 4–5 wait for the numbers of §8. Written against core `main` at `d0860858c`. Part 1 of the issue, the static
check `check:org-filter`, is its own PR (see §2).

The [database roles and tenant isolation follow-up](2026-12-01-db-roles-tenancy-design.md)
proposes the current sequence for phases 4–6 and reopens the decisions on conversation event
ownership, runtime login roles and extension schemas. It is pending maintainer approval.

Related: the Nest kernel spec (`2026-10-28-nest-kernel-design.md`: `KernelDb`, `@Transactional`,
the role modules), the transactional outbox spec (`2026-11-12-transactional-outbox-design.md`),
the writing-kernel-api and writing-migrations skills.

## 1. Problem

Tenant isolation lives only in application code. 59 of the kernel's tables have an `org_id`
column (52 `NOT NULL`, 7 nullable for platform or account-wide rows: `api_tokens` (personal
tokens), `audit_events`, `model_purpose_mappings`, `model_disabled`, `outbox`,
`extension_client_reports`, `plugin_import_staging`); there is no row level
security policy anywhere. Every query on those tables must add its own `org_id` filter or reach the
row through one that does. A single missing filter is a cross-org read or write, and the
cross-org tests are samples.

## 2. What part 1 already gives, and what it cannot

`check:org-filter` (tools/checks/src/org-filter.ts) requires every kernel `selectFrom` /
`updateTable` / `deleteFrom` / `mergeInto` / `sql` read on an org-scoped table to filter by
`org_id`, or to carry `// org-filter: <reason>`. Its first run found 633 sites: about 270 now filter
by `org_id` (most were by-primary-key reads and writes of a row the same method had already loaded
under an org filter), the rest are covered by 238 reasoned markers (deployment-wide sweeps and
relays, super-admin services, job payloads the kernel wrote, ids checked under the org earlier in
the request). One real, low-impact cross-org read was fixed (a schedule approval card could show
the name of another org's channel connection, given its UUID).

What a static check cannot do, and RLS would:

- see the value: `where("org_id", "=", wrongOrg)` passes;
- see helpers, dynamic table names, joins onto an org-scoped table from a table without `org_id`;
- judge a marker's reason: an exempted query is trusted forever;
- cover code outside `packages/kernel/src` that reaches the same pool (the CLI, tests, extension
  `ctx.db` if it ever touches the `capybara` schema).

## 3. Decision in one paragraph

Enable and **force** row level security on every kernel table with an `org_id` column, with one
policy per table keyed on `current_setting('capybara.org_id', true)`. The kernel carries an **org
scope** in AsyncLocalStorage (set once at each entry point: the org guard of an HTTP request, the
job runner from the job's org, a run's claim, the gateway's connection), and `KernelDb` applies it
to the connection every query runs on: `set_config(..., true)` as the first statement of each
transaction, and `set_config(..., false)` on every checkout of a pool connection for a read outside
one (§5.2). Deployment-wide work runs in an explicit **platform scope** (`asPlatform(reason, fn)`),
which the policies admit through a second setting; the `// org-filter:` markers of part 1 are the
inventory of where it is needed. A third setting, `capybara.rls`, switches a connection between
`enforce` and `off`, so the policies ship dark and are turned on by config per deployment without
DDL (§7).

## 4. Policies

For a `NOT NULL` `org_id` table `t`:

```sql
ALTER TABLE capybara.t ENABLE ROW LEVEL SECURITY;
ALTER TABLE capybara.t FORCE ROW LEVEL SECURITY;  -- the kernel connects as the table owner
CREATE POLICY org_scope ON capybara.t
  USING (capybara.rls_admits(org_id))
  WITH CHECK (capybara.rls_admits(org_id));
```

with one helper, so the rule lives in one place:

```sql
CREATE OR REPLACE FUNCTION capybara.rls_admits(row_org text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce(current_setting('capybara.rls', true), '') <> 'enforce'
      OR current_setting('capybara.scope', true) = 'platform'
      OR row_org = current_setting('capybara.org_id', true)
$$;
```

- **Fail closed when enforcing**: no org scope set means `current_setting(..., true)` is null and
  no row matches; an unscoped path breaks loudly in tests instead of leaking.
- **Nullable `org_id`** (platform rows): reads admit `org_id IS NULL` too for the tables where the
  platform row is meant to be visible to orgs (decided per table in the plan; `outbox` and
  `plugin_import_staging` are not), writes of a null row need the platform scope.
- `org_id` is `text` everywhere (69 migrations), so no cast; the helper is `STABLE`, so the planner
  evaluates the settings once per statement. `FORCE` is needed because the kernel connects as the
  owner of the `capybara` schema, which RLS otherwise exempts.
- Inserts are covered by `WITH CHECK`: a row written for another org fails.
- Child tables without `org_id` (`conversation_events`, `runs`, `conversation_queue`,
  `lg_checkpoints`, `agent_versions`, `agent_members`, `connector_tools`, `channel_threads`, ...)
  get no policy in this design; they are reached through a parent the policy covers in almost
  every query. Open question 6.

## 5. Prerequisites in the kernel

### 5.1 The org scope

A new `infra/database/org-scope.ts`: an AsyncLocalStorage holding `{ kind: "org", orgId }` or
`{ kind: "platform", reason }`, with `withOrgScope(orgId, fn)`, `asPlatform(reason, fn)` and
`currentScope()`. Where it is set (each once, at the boundary, never inside domain services):

| Entry | Scope |
|---|---|
| HTTP routes behind the org guard (`@OrgAction`, the workspace routes) | the guarded org |
| Super-admin routes (platform guard) | platform |
| `@Public` routes (login, webhooks, embeds) | none until they resolve an org; then `withOrgScope` |
| Queue consumers (`runJob`) | each org job enters its org scope. Run, title and suggestion jobs resolve it by conversation id, and channel delivery and resume jobs by connection id. Outbox rows keep their owner in `outbox.org_id`. |
| `@LockedCron` / `@LockedInterval` sweeps | platform; a sweep that handles each org's rows in turn enters `withOrgScope` per org |
| Run execution (`RunExecution.withClaim`) | the run's org |
| BullMQ run completion and failure events | look up the job's conversation's org and enter it in each callback |
| Background task finish and sub-agent delivery events | the event's org, carried from the committed row |
| Gateway long connections (channels, dial-in) | platform for connection management; each inbound event enters its org once resolved |
| Extension calls made for an org (`ctx` of an org-bound call) | that org |
| Migrator, CLI admin commands, bootstrap | platform |

The `// org-filter:` markers become reviewable: a marker that says "deployment-wide" should sit
inside an `asPlatform`, and one that says "checked earlier" inside an org scope. A follow-up rule
of `check:org-filter` can ask for that (open question 7).

### 5.2 Getting the setting onto the connection

`SET LOCAL` (or `set_config(name, value, true)`) applies for the current transaction. The
enforcing pool initializes each physical session with `capybara.rls = enforce` and empty
org and platform settings. Each transaction supplies all three values again so session-level
changes such as `RESET ALL` cannot affect the next transaction.

- An explicit transaction gets the current scope with its `BEGIN`. `requires_new` starts another
  transaction with the same rule. If work inside a transaction enters a different scope, statements
  on that connection run in order with the scope change. After a savepoint rollback, the next
  statement reapplies its scope because PostgreSQL can roll back a setting with the savepoint.
- A standalone statement shares one extended-protocol transaction and one network round trip
  with its scope prelude. Unscoped statements supply empty org and platform values with the
  configured mode. PostgreSQL discards the transaction-local settings at `Sync` and skips the
  application statement if the prelude fails. A missing prepared statement (SQLSTATE `26000`)
  discards the connection when the checkout ends. SQL batches and cursors use explicit transactions.
- Kernel pool connections (every `db.rls` mode, since #2316; `off` sends no session setup for
  it) can reuse prepared plans for recurring, parameterized reads with explicit
  projections (`count(*)` expands nothing and is allowed). Each connection caps the number of
  prepared queries at 64. At most 4 of them may be longer than 4,096 characters, and nothing
  longer than 32,768 characters is prepared. A long read's cached plan can hold about 1 MiB of
  backend memory (the isolated grant read, #2308), so long reads cost at most about 4 MiB per
  connection. PostgreSQL chooses a custom or generic plan and reads the scope for the current
  execution in either case.
- The workspace agent list and conversation detail and events group their database reads in
  read-only transactions. The transactions cover only those reads.

The session defaults, the named scope prelude and the prepared reads (in every mode, `off`
included, #2316) require a session-capable PostgreSQL connection. A transaction-mode pooler
(PgBouncer `pool_mode = transaction`) is unsupported in every `db.rls` mode. [PostgreSQL extended-query protocol](https://www.postgresql.org/docs/17/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY)

### 5.3 Roles

- **API**: org guard sets the scope; super-admin controllers run under `asPlatform`.
- **Worker**: every processor goes through `runJob`, which sets the scope from the job. Jobs whose
  data lacks an org today are listed by the plan and either gain `orgId` (expand-only, the outbox
  already stores it) or run under platform with a reason.
- **Gateway**: long connections are platform-scoped; per-event work enters the org scope once the
  connection or device has resolved it (the same place it already checks the org).

### 5.4 Locks, outbox, listeners

Advisory locks, `FOR UPDATE` and the outbox are unaffected (RLS filters rows, not locks). The outbox
relay reads every org's rows and runs under platform. `afterCommit` hooks run after the transaction
and inherit the AsyncLocalStorage scope of their caller.

## 6. What changes for code and tests

- Services do not change; `withOrgScope` / `asPlatform` are called only at entry points and in the
  sweeps that iterate orgs.
- Tests that seed rows through `app.get(KernelDb)` outside a request run under a test helper
  `asPlatform("test seed", ...)`, or the test app starts with `rls: off` except in a dedicated RLS
  suite (§7, phase 2).
- A new error code is not needed: a policy violation on write is a Postgres error
  (`new row violates row-level security policy`), which is a kernel bug and stays a 500 with the
  log line.

## 7. Migration path

1. **Done (part 1)**: `check:org-filter` and the missing filters.
2. **Scope plumbing, RLS absent**: the org scope, the entry points, `TransactionHost` and the pool
   wrapper setting the values (with `capybara.rls = off`). Measures the round-trip cost alone.
   A debug assertion in tests: a query on an org-scoped table with no scope fails the test.
3. **Policies, dark**: one migration (`NNNN_rls_policies.sql`, `IF NOT EXISTS` style, the helper
   function and one policy per table; a later table with `org_id` adds its policy in its own
   migration, and `check:org-filter` gains a rule that every org-scoped table has a policy).
   `capybara.rls` stays `off`: no behaviour change.
4. **Enforce in CI** ([#1175](https://github.com/capybara-hq/core/issues/1175)): start by installing
   the unscoped-query assertion across the integration project in `scoped` mode. Scope the queries
   it finds and track larger repairs by call site until those paths are fixed. Then run the
   integration and container projects with `db.rls: enforce`. Add `org_id` and its RLS policy to
   `conversation_events` with an expand-and-backfill migration.
5. **Activate in production**: switch serving replicas to a non-owner runtime login, apply the
   owner migration to enable and force the kernel policies, and set `db.rls=enforce` explicitly.
   Remove the switch once a release has run enforced in production without incidents (question 8).

Rollback after activation: set `db.rls` to `scoped` or `off` and restart serving replicas (see §10).

## 8. Cost, and how to measure it

Setting scope takes a statement at the start of each scoped transaction, or after a nested scope
change. The kernel sends it with `BEGIN` or with the standalone query (§5.2). A policy still
filters each scanned row. `rls_admits` is `STABLE` and its SQL body is eligible for inlining.
For the conversation and event policies, uncorrelated subqueries pass the settings into
`rls_admits`. PostgreSQL evaluates the lookups through InitPlans and inlines the shared row
predicate. Caller predicates let PostgreSQL use the existing
indexes. Forced generic plans for a page of events used `conversation_events_pkey` with
`(conversation_id, seq)` and both policy InitPlans. The conversation list keeps its fixed
`kind = 'chat'` predicate literal so generic plans can use the partial
`conversations_account_agent_idx`, which starts with `(org_id, account_id)`. In a scaled
probe that restored the custom plan's buffer counts for both fixture orgs. In a warm
PostgreSQL 17.12 probe, moving the event policy's setting reads to InitPlans reduced backend CPU
from 73.3 to 53.3 µs per 200-event page using the same index and returning the same rows.
The existing helper retains `STABLE PARALLEL SAFE`. Policy barriers can still block pushdown
for some function predicates.

Measurement plan, run after phase 2 and again after phase 4, against the same commit with the
switch `off` and `enforce`:

- **Round trips**: count statements per request with `pg_stat_statements` for four flows: open
  the workspace home, open a conversation with 200 events, one agent turn with three tool calls, a
  sweep (`run-orphan-check`). Count scope statements and identify which ones share a round trip.
- **Latency**: a k6 (or autocannon) script over those flows, 50 virtual users, 5 minutes, on the
  dev stack with the database one network hop away (the prod layout); compare p50 / p95 / p99 of
  the HTTP flows and of a run turn's wall time.
- **Database CPU**: `pg_stat_statements.total_exec_time` per query id, before / after; `EXPLAIN
  (ANALYZE, BUFFERS)` of the 20 most frequent queries with RLS enforcing.
- **Suite time**: `kernel-integration` wall time with `off` and `enforce`.

The original targets were +5% HTTP p95, +3% turn p95 and +10% database CPU. The
transaction-local fallback was implemented in [#1279](https://github.com/capybara-hq/core/pull/1279).

**Maintainer decision, 2026-12-03.** Phase 5 accepts the measured cost in #1279's equal-cache
comparison. The accepted baseline is +6.3% workspace home p95, +7.3% conversation open p95,
+7.5% agent turn p95, +21.1% database CPU per HTTP flow, and +19.1% database CPU per turn.
Proceed with the production cutover in §10 using those measurements.

The weekly [CI regression benchmark](../../../.github/workflows/phase5-rls-benchmark.yml)
runs three balanced groups. Each group pairs the dark off control from #1279 with
enforce and adds a third measurement with policies forced and `db.rls=off`. The same
prepared-read cache is used in all three modes. Changes to the benchmark, readiness,
the scope driver or a kernel migration run three shorter groups on pull requests.
The full job emits a warning when median enforce overhead versus the dark control
exceeds **+12.5% p95** in either HTTP flow or the turn, or **+30% database CPU** per HTTP
flow or turn. Threshold warnings leave the job green. The Actions summary and
artifacts include the forced-off measurements and per-run data.

### Phase 5 migration locks

Migration 0226 was measured on a disposable PostgreSQL 17.12 ARM64 container with the
schema migrated through 0225. The synthetic copy held 20 orgs, 10,000 conversations, and
1 million events (355 MB including indexes). The same kernel schema owner applied 0226
in a transaction and reset the policy flags with the workload stopped between samples.
A catalog query immediately before commit counted **82 granted AccessExclusiveLock table
locks** in `capybara`.

| Workload at migration start | Runs | Median start to commit | Observed range |
| --- | ---: | ---: | ---: |
| Quiesced | 7 | 4.7 ms | 4.3–17.6 ms |
| Four active read/write transactions | 7 | 39.8 ms | 39.3–198.0 ms |

Each active transaction read a 100-event page and updated its conversation, then held
those locks for 20–35 ms before committing. The duration includes lock acquisition, the
catalog probe, and commit, so it is an upper bound on how long any one exclusive lock
was held. The slowest loaded sample overlapped longer client scheduling delays on the
shared host. A separate transaction left open after reading an event caused SQLSTATE
`55P03` at 2.00 seconds. Apply the upgrade with serving replicas stopped.

### Phase 5 production gate

The CI enforcement rehearsal compared `off` and `enforce` at `645dbb517` on
PostgreSQL 17.12 with the restricted runtime login. The synthetic HTTP workload used 50 virtual
users for five minutes per mode. Each mode also ran 20 serial agent turns with three tool calls.
[PR #1275](https://github.com/capybara-hq/core/pull/1275)

| Measurement | Off | Enforce | Change |
| --- | ---: | ---: | ---: |
| Workspace home p95 | 2,064 ms | 2,809 ms | +36.1% |
| Conversation open p95 | 1,906 ms | 2,615 ms | +37.2% |
| Agent turn p95 | 2,580 ms | 1,694 ms | −34.4% |
| Database execution time per completed HTTP flow | 0.211 ms | 0.317 ms | +50.6% |
| Database execution time per completed turn | 44.99 ms | 52.12 ms | +15.8% |

Database execution time is the `pg_stat_statements.total_exec_time` CPU proxy. The HTTP and
database measurements exceeded the original performance targets. Concurrent work on the shared benchmark host
and the 20-turn sample make the observed turn improvement unreliable.

The first transaction-local candidate (`81644ba9a`) used the same scale on PostgreSQL 17.12
with the restricted login. Two pairs ran in `off, enforce, enforce, off` order. The table reports
the median of each mode's two runs. Another checkout's typecheck and integration jobs
overlapped the first enforced run. These results describe a shared-host diagnostic.

| Transaction-local diagnostic | Off | Enforce | Change |
| --- | ---: | ---: | ---: |
| Workspace home p95 | 156.06 ms | 188.90 ms | +21.0% |
| Conversation open p95 | 110.26 ms | 131.00 ms | +18.8% |
| Agent turn p95 | 232.68 ms | 246.51 ms | +5.9% |
| PostgreSQL execution time per completed HTTP flow | 0.152 ms | 0.173 ms | +13.6% |
| PostgreSQL planning and execution time per completed HTTP flow | 0.916 ms | 1.203 ms | +31.4% |
| Database container CPU per completed HTTP flow | 1.823 ms | 2.216 ms | +21.6% |
| Database container CPU per completed turn | 32.093 ms | 37.209 ms | +15.9% |

The first prepared-read comparison (`08ecaa693`) used the shared policy helper, bounded prepared reads,
and the partial conversation index under generic plans. A dedicated four-vCPU Linux runner
replayed the same workloads with PostgreSQL 17.12, the restricted runtime login, 50 HTTP users
for five minutes per mode, 200 fixture events per conversation page, and 20 turns with three tool
calls each. Application-to-PostgreSQL p95 RTT over the Docker network was 0.198 ms off and
0.167 ms enforced. [Prepared-read benchmark and raw results](https://github.com/capybara-hq/core/actions/runs/47083890577)

| Prepared reads in enforce only | Off | Enforce | Change |
| --- | ---: | ---: | ---: |
| Workspace home p95 | 261.74 ms | 244.90 ms | −6.4% |
| Conversation open p95 | 183.71 ms | 163.07 ms | −11.2% |
| Agent turn p95 | 347.20 ms | 368.46 ms | +6.1% |
| PostgreSQL execution time per completed HTTP flow | 0.536 ms | 0.426 ms | −20.4% |
| PostgreSQL planning and execution time per completed HTTP flow | 2.994 ms | 0.744 ms | −75.1% |
| Database container CPU per completed HTTP flow | 4.675 ms | 1.958 ms | −58.1% |
| Database container CPU per completed turn | 81.297 ms | 72.647 ms | −10.6% |

Database CPU uses the PostgreSQL container's cgroup CPU counter, which includes planning and
background activity. An earlier pair with prepared reads and the partial-index fix cleared each
bar. Workspace p95 fell 6.9%, conversation p95 fell 9.3%, turn p95 fell 0.7%, and database CPU per
HTTP flow fell 58.8%. [Earlier hosted pair](https://github.com/capybara-hq/core/actions/runs/47079356797)

These mode comparisons include the effect of enabling prepared reads only in the enforcing
pool. Their deltas measure the combined effect of plan reuse and RLS. The five-minute run's
20-turn sample exceeded the separate +3% turn p95 bar. A follow-up on the same revision ran two reversed-order pairs with
80 turns per mode per pair, following a 30-second HTTP run. Turn p95 was 245.35 ms off and
224.78 ms enforced in the first pair (−8.4%), and 199.91 ms off and 203.06 ms enforced in the
second (+1.6%). Both pairs met the turn bar. [Larger turn sample and raw results](https://github.com/capybara-hq/core/actions/runs/47085996786)

#### RLS overhead with equal prepared-read caching

A dedicated four-vCPU Linux runner compared `off` and `enforce` on the hardened revision
(`a6946bfb2`) with the same bounded `ReadPlans` cache in both pools. A benchmark-only pool
wrapper enabled the cache in `off` without sending scope settings. The PostgreSQL 17.12
runtime login, 50 HTTP users, five-minute window, 200-event page and 20 turns per mode matched
the five-minute run above. PostgreSQL recorded 67 plans for the event page in each mode,
across 33,912 off executions and 31,812 enforced executions. Application-to-PostgreSQL p95
RTT was 0.190 ms off and 0.181 ms enforced. [Equal-cache benchmark and raw results](https://github.com/capybara-hq/core/actions/runs/47093910497)

| Equal-cache measurement | Off | Enforce | Accepted overhead | CI alert threshold |
| --- | ---: | ---: | ---: | ---: |
| Workspace home p95 | 288.04 ms | 306.24 ms | +6.3% | +12.5% |
| Conversation open p95 | 193.73 ms | 207.82 ms | +7.3% | +12.5% |
| Agent turn p95 | 398.84 ms | 428.87 ms | +7.5% | +12.5% |
| Database container CPU per completed HTTP flow | 2.233 ms | 2.705 ms | +21.1% | +30% |
| Database container CPU per completed turn | 82.212 ms | 97.925 ms | +19.1% | +30% |

The equal-cache comparison measures the added cost of scope setup and policy enforcement.
The turn comparison has 20 observations per mode, as in the preceding five-minute run
where turn p95 rose 6.1%. The maintainer accepted the equal-cache results for the rollout in §10.
Since #2316 `off` pools prepare recurring reads with the same ReadPlans, so the benchmark
(`tools/dev/phase5-benchmark`) compares equal caches without its former patch.

## 9. Open questions for the maintainer

1. **Build RLS at all, or stop at the check?** Recommendation: build phases 2–3 (cheap, no
   behaviour change) and decide on 4–5 with the numbers from §8. The check alone leaves the value
   and the markers unverified.
2. **Transaction-mode poolers**: RLS on means no PgBouncer `pool_mode = transaction` in front of the
   kernel. Recommendation: accept and document it (the kernel's session-sized pools assume direct
   connections). Since #2316 the prepared reads extend this to `off`: no transaction-mode pooler in
   any mode.
3. **Bypass by setting or by role**: a `BYPASSRLS` role needs a second pool and URL per deployment.
   Recommendation: the setting (`capybara.scope = platform`) on one role now, the non-owner runtime
   role later (phase 6).
4. **Nullable `org_id`**: which platform rows are readable by orgs through the policy.
   Recommendation: decide per table in the plan; default not readable (platform scope only).
   `model_purpose_mappings` and `model_disabled` (platform defaults every org reads) admit
   `org_id IS NULL` on read; `outbox`, `plugin_import_staging`, `extension_client_reports` and
   platform `audit_events` stay platform-only; personal `api_tokens` are looked up by token hash
   before any org is known, so that lookup runs under `asPlatform`.
5. **Share-gated tables** (`owner_org_id` on `platform_skills`, `platform_themes`, connector and
   agent templates): out of scope here; the share gate `owner_org_id IS NULL OR shareable` stays in
   code. Recommendation: revisit once RLS runs, as a second policy family.
6. **Child tables without `org_id`** (`conversation_events`, `runs`, `conversation_queue`, ...):
   Recommendation: no policy now; denormalize `org_id` (expand-only) onto `conversation_events` and
   `runs` later if review shows queries that reach them by id alone, since they hold the content.
7. **Keep `check:org-filter` after RLS?** Recommendation: yes (it is cheap and catches the bug
   before a test does); add a rule that a marker saying "deployment-wide" sits in `asPlatform`.
8. **Keep the `database.rls` switch forever?** Recommendation: remove it one release after prod ran
   enforced without incidents; before 0.1.0 no compatibility layer is owed.
9. **Extension schemas** (`plugin_<name>` tables with an org column, through `ctx.db`):
   Recommendation: out of scope; extensions are full trust (AGENTS.md), and the kernel cannot know
   their columns. A later SDK helper could add the same policy to a table an extension declares.

## 10. Decisions (maintainer, 2026-11-24)

The maintainer approved the nine recommendations of §9:

1. **Build phases 2–3 now**, with no behaviour change: the scope plumbing and the policies ship
   dark (the `capybara.rls` setting off, the kernel config default off). Phases 4–5 are decided
   later from the numbers of §8. The 2026-12-03 decision there records the accepted overhead.
2. **No PgBouncer transaction mode**: accepted and documented (the config field's description and
   `docs/config.md`). The 2026-12-19 ruling on #2316 extends it from RLS on to every mode, because
   `off` pools now prepare recurring reads too.
3. **Platform scope** uses `capybara.scope = platform`. The later database roles plan brings
   the split runtime login forward as a prerequisite for production enforcement.
4. **Nullable `org_id` per table** as listed in §9.4: `model_purpose_mappings` and `model_disabled`
   admit `org_id IS NULL` on read; `outbox`, `plugin_import_staging`, `extension_client_reports`,
   platform `audit_events` and personal `api_tokens` are platform-only (the token lookup by hash
   runs under `asPlatform`).
5. **Share-gated `owner_org_id` tables**: out of scope.
6. **Child tables without `org_id`**: no policy for now.
7. **Keep `check:org-filter`**, with a new rule: a marker whose reason says "deployment-wide" sits
   inside an `asPlatform` call (rule `org-filter-platform`), and a second one: every org-scoped table
   has its policy in a migration (rule `org-filter-policy`).
8. **Remove the switch** one release after prod has run enforced cleanly.
9. **Extension schemas**: out of scope.

Made while building phases 2–3 (within the decisions above):

- **The switch is `db.rls`** (`CAPYBARA_DB__RLS`), in the existing `db` section of the kernel
  config rather than a new `database` section, with three values: `off` (default: the pool sends
  nothing, so phase 2 costs nothing until a deployment opts in), `scoped` (every connection carries
  the scope with `capybara.rls = off`: the policies admit every row; this is the mode that measures
  the round-trip cost of §8 and runs the unscoped-query check) and `enforce` (`capybara.rls =
  enforce`), which requires eligible serving credentials and the activated kernel policies. The
  mode applies per transaction. It is not hot. The phase 5 rollout sets `enforce` explicitly after
  the split roles and owner migration are in place. The default remains `off`.
- **The driver carries the scope** for both explicit and standalone transactions (§5.2).
  TransactionHost keeps the same interface.
- **A scope entered inside a transaction applies to the queries run in it** instead of being refused
  (§5.2 said "refused"): the connection is re-scoped (`set_config(…, true)`) before the first query
  in the new scope and again when the old one resumes. The deployment-wide markers inside org
  transactions (an existence check across orgs during an org's write, the platform publication)
  need `asPlatform` there, and the refusal would have forced them out of their transactions. Queries
  on one connection run one after another, so a re-scope and its query are never split.
- **The test assertion of phase 2** (an unscoped query on an org-scoped table fails the test) is a
  seam, `setUnscopedQueryCheck`, called by the scoped pool. The integration project installs it
  with the policies dark. Its temporary list tracks the specific query sites that still need
  larger repairs in [#1175](https://github.com/capybara-hq/core/issues/1175). Raw fixture pools keep
  their configured mode. Each deferred entry names the observing test file. PRs can only remove
  entries, and full runs on `main` combine shard matches to report unused entries. A deployment-wide marker can annotate the statement that calls
  `asPlatform`, including when its query has an explicit filter or writes an account-owned row.
- **HTTP requests** get an empty scope slot in the Fastify `onRequest` hook (where the log context
  starts); `OrgGuard` binds the guarded org, `AuthGuard` binds platform on a `@SuperAdmin` route
  without `@OrgAction`, and an extension route binds its caller's org (or platform for a super
  admin's embed). A Nest guard cannot wrap the handler in an ALS run, hence the slot.
- **Platform is never a silent fallback**: `runJob` can derive scope from a kernel-owned
  payload's `orgId`. A deployment-wide kernel queue declares its reason through
  `runJob(…, { platform: reason })`. Extension queues instead restore the enqueue scope from
  kernel-owned options. They ignore scope claims in job data, and legacy jobs without a recorded
  scope run unscoped. Run, title, suggestion, and channel deliver/resume payloads use stable identifiers.
  Their consumers begin with a platform lookup that returns only the org of the conversation or
  connection, then enter that org scope for the work. A missing row leaves the job with no work.
  Other jobs and callbacks that outlive their registrant start with no inherited scope; this
  fails closed and phase 4's unscoped-query check reports attempts to use org tables.
- **Left for phase 4** (found by the review, all fail closed or stay as they are while `db.rls` is
  not `enforce`): the kernel services behind org-bound extension calls (`ctx.models.embed({ orgId
  })` and the like) enter that org; what the start sequence starts keeps the platform scope
  (extension timers, the gateway's channel sockets, whose events only enqueue); the run worker's
  claim reads, the route-access check of extension routes and the session lookup run unscoped;
  `@Cacheable` keys of org data must carry the org before `enforce`, or one org's filtered view is
  cached for another.
- **Enforce startup** checks the actual serving session. A superuser, BYPASSRLS login, or
  owner login cannot start in enforce mode. The kernel also checks for ownership by
  the configured `db.rlsOwnerRole` (default `capybara_owner`), active and forced RLS flags,
  every org table's `org_scope` command and predicates, and
  the non-null conversation event ownership contract.
- **Phase 5 migration** enables and forces the policies previously shipped dark by migration
  0182 and its successors. It verifies policy presence before taking the table locks. Test
  databases apply the same migration as production. Follow the
  [rollout order in the deployment guide](../../deploy/README.md#row-level-security-dbrls).
  The collab, memory, todo and device-local policies stay dark until plugin enforce tests
  exist. Device-local also needs the first-hello organization binding fix.
- **Platform defaults are read-only to orgs** (security review of phase 3): on
  `model_purpose_mappings` and `model_disabled` the `org_scope` policy is the plain one, and a second,
  `FOR SELECT` policy admits `org_id IS NULL`, so an org scope reads the defaults but cannot delete
  one or update it into its own org (one combined `USING` would have admitted both).
- **What phase 5's `ENABLE` / `FORCE` brings** (security review of phase 3), on a role subject to
  RLS, even while the policies admit everything: `pg_dump` needs `--enable-row-security`, `COPY
  FROM` into these tables is refused (data-only restores, bulk loads, logical replication), and a
  predicate on a non-leakproof function (`lower(name)` of `devices_name_uq`, the `->>` expression
  index of `skill_change_requests`) no longer serves as an index condition. This is why phase 3
  ships without them; the measurement of §8 for phase 5 must run on such a role with RLS enabled,
  since a superuser shows no cost at all.
- **Known limits once enforced**: a unique or `ON CONFLICT` collision still reveals that another
  org's row exists; foreign key checks and cascades bypass RLS (cascades stay within the parent's
  org).
- **Not on the scoped pool**, and so admitted whatever `db.rls` says: the migrator's own client, the
  owned startup activation session (platform work at start, before the gate opens) and extension
  pools (`ctx.db`, out of scope by decision 9).

## AGENTS.md rules touched

None changed by this spec. If phases 2–5 are built, the plan changes:

- **Multi-replica discipline**: adds "every query on an org-scoped table runs under an org scope or
  `asPlatform(reason)`; scopes are set at entry points only".
- **Migrations**: a new table with `org_id` ships its RLS policy in the same migration.
- **Kernel**: `KernelDb` and `TransactionHost` set the scope on the connection; the role modules set
  it at their entry points.

Rules this design relies on: **Multi-replica discipline** (writes in `@Transactional`, state in PG,
`LockService` outside transactions), **Migrations** (plain SQL, `IF NOT EXISTS`, applied files
immutable), **Config** (a new kernel option `database.rls`, `CAPYBARA_DATABASE__RLS`), **Before
0.1.0** (no compatibility layer for the switch).
