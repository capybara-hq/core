---
name: writing-kernel-api
description: 'Use when adding or changing kernel NestJS code or HTTP APIs (controllers, guards, DTOs, error codes): domain modules, @Inject constructors, @Transactional, KernelDb, OutboxService, LockService, @LockedCron, @Processor, @Cacheable, createZodDto, role modules, default-deny auth, @OrgAction, RLS org scope, platform ops, and kernel tests.'
---

# Writing kernel code and the kernel HTTP API

The kernel is **one standard NestJS application on Fastify** (spec `docs/superpowers/specs/2026-10-28-nest-kernel-design.md`; the decisions made during its implementation, cited below as "decision R<n>", are the spec's appendix "Decisions made during implementation", R1–R26 and N1–N10; the spec's status is implemented). Only the kernel uses Nest: **extensions never see Nest**; they get the SDK `ctx`, and extension routes are declared in `permissions.http` and bound with `ctx.http.registerRouter({ "METHOD path": (req: Request, caller, input) => Promise<Response> })` (see `.agents/skills/writing-extensions`).

Reference implementation: `packages/kernel/src/orgs/` (`orgs.module.ts`, `orgs.controller.ts`, `members.service.ts`, `org.guard.ts`, `org-lock.ts`).

## Rules from AGENTS.md

AGENTS.md keeps one line per rule below and points here; this is the full text a change in this area must keep and a reviewer applies.

- **Multi-replica discipline (production runs multiple replicas):**
  - `ctx` provides no timers and no in-process shared objects; periodic and delayed work goes through
    queues. Every `ctx.kv` write has a TTL.
  - Every query on a kernel table with `org_id` runs under an org scope, set only at entry points (org
    guard, `runJob`, run claims, gateway events), or inside `asPlatform(reason)` for deployment-wide work
    (a `// org-filter: deployment-wide …` marker sits in one: `check:org-filter`); the kernel pool puts
    the scope on each connection for the RLS policies (`db.rls`), and split extension pools use the
    same scoped dialect.
  - State whose writer and reader may be in different requests or processes never lives in process
    memory (no in-process Maps, timers, local events); use Redis / PG.
  - BullMQ queue names and job ids contain no `:`. One-off and delayed work is a BullMQ job with a
    deterministic id.
  - Periodic kernel jobs are `@LockedCron` / `@LockedInterval` (once per tick across replicas), and
    they and every queue consumer are provided only under `WorkerModule`.
  - A replica-local timer may flush that replica's own in-process counters (metrics, usage) when
    the flush is idempotent, bounded, stops on shutdown, and loses at most a stated window. Shared
    periodic work stays `@LockedCron` / `@LockedInterval` under `WorkerModule`. Example: the
    isolated usage flush (`extensions/isolated/usage.ts`), whose module comment states all four.
  - Writes run in `@Transactional()` methods. Work that must follow the commit is an outbox row
    written in the same transaction (`OutboxService.add`); `afterCommit` is only for hints whose loss
    is harmless (bus publishes for SSE, cache evictions). An external call whose effect must match a
    record writes its intent first. Distributed locks are `LockService` / `@WithLock`, never taken
    inside a transaction.
  - Extension writes owe kernel effects through the extension's own `ctx.db` transaction:
    `ctx.outbox.add`, `ctx.triggers.emit` and `ctx.inbox.post` take an idempotency key and
    accept that transaction. The kernel relay consumes the committed handoff using separate
    kernel transactions.
  - Replica-local caches of authority (the isolated broker's grant cache, lane groups) are never
    the source of truth: each replica reads the grant epoch (`extension_grant_epoch`,
    `extensions/grant-epoch.ts`) from PostgreSQL every second and fails closed when the read is
    stale, so a revocation reaches every replica within five seconds even when its notification is
    missed. A revocation writes its state and audit in one transaction, bumps the epoch, then
    fences locally after the commit and hints the other replicas.
  - A per-replica fact other replicas read (supervisor readiness, shadow placements) is a row keyed
    by the replica id, written after the replica's probe and convergence, refreshed with its
    heartbeat, pruned when stale and removed on a clean stop (`extension_replica_isolation` beside
    `extension_replica_status`). Never answer it from one replica's memory behind the load balancer.
- **Platform tool:** add a route = a Platform operation built from the route's exported schemas, or
  an exclusion with a reason (never `later`); change a route's input = change the shared schema (the
  parity test fails on drift); remove a route = its operation and exclusion go with it. Operations
  call the controllers' services, never new logic (`pnpm check:platform-ops`, `platform-parity.test.ts`).
  A secret an operation needs is a person field entered in a secure input request, never a param
  (`platform-op-secret-param`); "it is an upload" is no reason to exclude a route, a file reaches an
  operation as a file reference (`platform-op-upload`), and an operation that sends the person to
  confirm, review or decide on the web returns a handoff link card or states `noHandoff`
  (`platform-op-handoff`); an operation that changes a person's own consent declares `personOnly`
  (always the person's ask, refused unattended). Approving extension permissions (a revision grant,
  full access included) is a `human security consent` exclusion with no operation, so it is never
  done unattended; the review operation returns a handoff link card to the web confirm page, and
  revocation (it only narrows) is an operation.
  Platform and token writes may only narrow org tool policy, profile availability, project reach,
  a plugin's scope (`plugin.scope_widening_not_allowed`) and where connectors send requests
  (`connector.destination_widening_not_allowed`: creating a custom connector is a `human-only`
  exclusion, and an endpoint change or a template connector's endpoint that moves the destination
  is refused before the card; headers keep it). Widening requires the interactive web route and a
  handoff to its settings page.

## References

| Reference | Read when working on |
|---|---|
| [references/nest-modules-and-roles.md](references/nest-modules-and-roles.md) | Domain modules, `@Injectable` providers, cycle-breaking, mandatory explicit `@Inject`, `openKernelCli`, role modules (`ApiModule` / `WorkerModule` / `GatewayModule`), start gate, and shutdown |
| [references/auth-and-permissions.md](references/auth-and-permissions.md) | Default-deny auth, `@Public` routes, `CredentialThrottler`, `@OrgAction` and `HUMAN_ONLY`, org actions table, org settings, `/api/v1/admin/*` super admin routes, audit/personal tokens, and credentials |
| [references/http-conventions.md](references/http-conventions.md) | `createZodDto` with `@ZBody` / `@ZQuery` / `@ZParam`, people objects in responses, and registering error codes in `errors.ts` |
| [references/multi-replica-rls-outbox.md](references/multi-replica-rls-outbox.md) | Where state lives under multiple replicas, org scope and PostgreSQL RLS (`asPlatform`, `check:org-filter`), and owed work through the transactional outbox (`OutboxService.add`, registry, intent-first calls) |
| [references/platform-operations.md](references/platform-operations.md) | Platform tool operations (a route's twin for agents), shared schemas, exclusions, handoff cards, narrowing-only rules, setup guides, and `packages/plugin-sdk/agent-docs/` |
| [references/testing.md](references/testing.md) | Kernel unit/HTTP/integration tests with `app.get`, named test seams, and verification commands |

## One convention per concern

Each concern is done one way; `pnpm check:kernel-conventions` (rules `kc-*`, listed in [tools/checks/README.md](../../../tools/checks/README.md)) rejects the removed patterns.

| Concern | Do | Never (rule) |
|---|---|---|
| Config | Inject `KernelConfigService`; call `get()` on every use (hot updates), `onChange` for appliers | pass `() => KernelConfig` closures (`kc-config`) |
| Transactions | `@Transactional()` on a provider method (it needs `txHost: TransactionHost`) and inject `KernelDb`, which resolves to the context's transaction or the pool; `propagation: "requires_new"` for an own transaction whose commit the caller relies on before notifying, `"mandatory"` for methods that rely on the caller's transaction or lock (throws outside one); hints after the root commit with `afterCommit(fn)` (owed work is an outbox row instead, below): hooks run outside any transaction (also those of a `requires_new` nested in an outer one), a failing hook is logged and never fails the committed call, and outside a transaction the hook runs at once. Bus message handlers, jobs and timers start with no transaction and no inherited log context | `db.transaction()`, `trx` / `tx` parameters, `isTransaction` branches, a lock or an enqueue / bus publish / Redis call inside a `@Transactional` method (`kc-transaction`, `kc-lock-in-tx`, `kc-side-effect-in-tx`) |
| Row locking | `FOR UPDATE` / `FOR NO KEY UPDATE` / `FOR SHARE` inside the transaction | |
| Transaction-scoped advisory locks (decision R9) | `pg_advisory_xact_lock` is transaction semantics, like `FOR UPDATE`: only through `XactLock.lock(key)` inside a `@Transactional({ propagation: "mandatory" })` method of one small `*Lock` provider per lock (`OrgLock`, `SuperAdminLock`, `SetupLock`, `CatalogItemLock`, …) | session-level `pg_advisory_lock` / `pg_try_advisory_lock` outside the migration runners (`kc-lock`) |
| Distributed mutual exclusion | `LockService` (`acquire` / `run` / `lease` / `hold` / shared leases, Redis, renewed every TTL/3) or `@WithLock`; `acquire`, `run`, `hold`, `lease`, `tryShared` and `tryExclusive` throw inside a transaction; `lock.acquire_failed` (409, key in `details[0].lockKey`) when the wait runs out | hand-written `SET NX`, renewal timers (`kc-lock`) |
| Fixed-period jobs | `@LockedCron(expression, { name })`, or `@LockedInterval(name, (config) => ms, { runOnStart? })` for a config-driven period; the class has `lockService` and `log` (and `config` for intervals) and is provided only under `WorkerModule` | bare `@Cron` / `@Interval` (`kc-cron`), BullMQ repeatable schedulers, a job provider outside `WorkerModule` (`kc-worker-only`) |
| One-off and delayed jobs | `QueueModule.registerQueue(name)` for the queue; a job is added with `OutboxService.add` in the transaction that owes it (below), deterministic job ids without `:`; `cap-kernel-maintenance` has one consumer, `MaintenanceProcessor`, which dispatches by name and also runs a periodic job's name once (`ScheduledRuns.runNow`, decision R23: no tick marker, no run lock); `cap-push-deliver` (jobs `push-fanout-<eventId>` and `push-<eventId>-<registrationId>`, `PushProcessor`, the only place a push send is retried) | `new Queue` / `new Worker` (`kc-queue`; extension queues behind `ctx.queue` are the exception); a direct `queue.add` (`kc-enqueue-via-outbox`) |
| Queue consumers | a `WorkerHost` with `@Processor(queue)` (or `configuredProcessor(Base, …)` when its options come from the config), provided only under `WorkerModule`; every job runs inside `runJob(queue, job, fn)` (fresh async context, log context) | `kc-queue`, `kc-worker-only` |
| Cache | `@Cacheable` / `@CacheEvict` (Redis, fail-open, keys prefixed `cache:`); inside a transaction `@CacheEvict` evicts after the COMMIT (nothing on rollback) and `@Cacheable` is bypassed (no read, no write: a cached value may be older than the transaction's own writes) | ad-hoc read-through Redis caches (`kc-cache`) |
| Rate limits | `@Throttled(...)` per route; credential routes `CredentialThrottler` (below) | hand-written counters (`kc-rate-limit`) |
| Validation | `createZodDto(schema, name)` with `@ZBody` / `@ZQuery` / `@ZParam` (below) | `new ZodPipe(`, `@Body()` / `@Query()` / `@Param()` typed with a DTO (`kc-zod-pipe`) |
| Logging | inject `KERNEL_LOGGER` (transient: each class gets a child with `context` = its class name) | module-level loggers (`kc-logger`) |
| Process handlers | only in `src/infra/lifecycle` | `process.on` anywhere else (`kc-process`) |
| Health | `HealthModule` (`/healthz`, `/readyz`, terminus) | other health routes (`kc-health`) |
| Entry point | `createKernelApp` / `startKernelApp`, services via `app.get(Class)` | a facade: `createKernel`, the `Kernel` type (`kc-facade`) |

Code ported from octok-platform starts with `// Ported from octok-platform <path> (owner-approved, 2026-10-28).` (`kc-ported-header`).

## Checklist

1. Service: an `@Injectable` provider with `@Inject` on every constructor parameter, in its domain module's `providers` (and `exports` when another module or a controller uses it); `@Transactional` methods for writes; owed jobs through `OutboxService.add` with a registry entry; unit tests.
2. Controller: listed in `CONTROLLERS` of `src/http/api.module.ts` (`ApiModule` imports the domain module), auth decorators, DTOs with `@ZBody` / `@ZQuery` / `@ZParam`; register new error codes in `errors.ts`.
3. A periodic job: `@LockedCron` / `@LockedInterval` in a job provider listed in `WorkerModule`; a queue consumer: a `@Processor` under `WorkerModule` running each job in `runJob`.
4. A new `@Public()` route -> update `public-routes.test.ts`.
5. New config items follow `.agents/skills/adding-config`; new tables follow `.agents/skills/writing-migrations`.
6. `pnpm lint && pnpm typecheck && pnpm check && pnpm test` (`check:kernel-conventions` is part of `pnpm check`); changes that affect publishing add a changeset.

- **App sign-in** (native apps such as the desktop client, `identity/app-auth.ts`): the code exchange issues an ordinary session through the same session service as password sign-in, so revocation, CSRF and account-status checks need no special case; it needs `http.publicUrl` (`app_auth.unavailable` otherwise).
