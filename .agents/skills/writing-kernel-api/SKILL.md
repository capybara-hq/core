---
name: writing-kernel-api
description: 'Use when adding or changing kernel code wired into its Nest application, above all an HTTP API (controller, guard, DTO, error code): domain modules and @Injectable providers (one instance each), explicit @Inject on every constructor parameter, the one-convention-per-concern table (KernelConfigService, @Transactional + KernelDb + afterCommit, owed work through the transactional outbox (OutboxService.add, the registry, intent-first external calls), LockService / @WithLock, lock providers for pg_advisory_xact_lock, @LockedCron / @LockedInterval, @Processor + runJob, @Cacheable, throttlers, createZodDto with @ZBody / @ZQuery / @ZParam), the role modules (ApiModule / WorkerModule / GatewayModule), the start gate and the shutdown, default deny and the @Public list, @OrgAction and HUMAN_ONLY, registering error codes, where state lives under multiple replicas, and tests with app.get and the named test seams.'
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

## Modules and providers

```
createKernelApp(config, options) / startKernelApp(...)      (src/app.ts)
└─ KernelModule.forRoot(config, options)                    (src/kernel.module.ts)
   ├─ global infra (src/infra/*): ConfigModule (KernelConfigService), LoggingModule (KERNEL_LOGGER),
   │  GracefulShutdownModule, DatabaseModule (KernelDb, TransactionHost, XactLock), RedisModule
   │  (REDIS, KERNEL_BUS), LockModule (LockService), CacheModule, KernelEventsModule, QueueModule,
   │  KernelThrottlerModule, HealthModule, ValidationModule, ErrorFilterModule
   ├─ domain modules, one per directory (IdentityModule, OrgsModule, ToolsModule, …)
   ├─ role modules by `roles`: ApiModule (api), WorkerModule.forRoot (worker), GatewayModule (gateway)
   └─ KernelLifecycle: the start order and the stop phases (src/lifecycle/kernel-lifecycle.ts)
```

| Piece | Where | Rule |
|---|---|---|
| Domain service | `src/<domain>/*.ts` | `@Injectable()` class, provided by exactly **one** module (`kc-wiring` reports a class in two modules' `providers`); one instance per application. Pure functions stay plain functions |
| Domain module | `src/<domain>/<domain>.module.ts` | `@Module({ imports, providers, exports })`; imports the modules whose providers it injects, exports what other modules use. No `useFactory` / `useValue` for domain classes (`kc-wiring`; the few allowed tokens are listed in `KC_ALLOWED_FACTORY_TOKENS` of `tools/checks/src/kernel-conventions.ts`) |
| Controller | `src/<domain>/*.controller.ts`, listed in `CONTROLLERS` of `src/http/api.module.ts` | Parses parameters (DTOs), declares auth, calls services, sets cookies; business rules live in the service. `ApiModule` imports the controller's domain module |
| Infra token | `src/infra/tokens.ts` | Only for non-class values (`KERNEL_LOGGER`, `REDIS`, `KERNEL_BUS`, `KEYRING`, …); services are injected by class |

Cycles are cut by design, in this order (spec §3): move the shared part into its own provider both sides inject (e.g. `RunJobs`, the run queues' producer; `ChannelJobs`); else an in-process domain event on `KernelEvents` (`src/infra/events/kernel-events.ts`) for notifications that may be lost and are re-derived by a sweep (e.g. `run.orphaned`, `approval.decided`); `forwardRef` only from an allowlist with its reason (`kc-late-binding`), `ModuleRef.get` / `resolve` never outside `infra/`. No late-bound setters or closures filled in after construction.

The CLI uses the same providers through a Nest application context: `openKernelCli(config, { logger, modules: [AccountsModule], redis: false })` (`src/infra/cli/kernel-cli.module.ts`; `redis: false` leaves Redis and `LockService` out for PostgreSQL-only commands), so domain classes must not depend on request context.

## Constructor parameters must use an explicit `@Inject`

```ts
@Controller("api/v1/widgets")
export class WidgetsController {
  constructor(
    @Inject(WidgetsService) private readonly widgets: WidgetsService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}
}
```

Reason: the repo enables `experimentalDecorators` but **not `emitDecoratorMetadata`**; tsx / esbuild and Vitest emit no design-time type metadata, so Nest cannot see parameter types and a missing `@Inject` fails with "Nest can't resolve dependencies" at init. This holds for every `@Injectable`, `@Controller`, `@Processor`, `@Catch`, `@Module` class and guard (`kc-inject`); optional dependencies are `@Optional() @Inject(X)`. An entry point that runs the kernel with tsx must load the repo's `tsconfig.base.json` (root scripts use `--tsconfig tsconfig.base.json`), otherwise the decorators cannot compile.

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

## Roles, start and stop

- `roles` selects the role modules: `ApiModule` (controllers, `AuthGuard`), `WorkerModule` (the schedulers, every `@LockedCron` / `@LockedInterval` job, every `@Processor`, `WorkerRole`), `GatewayModule` (channel supervisor, webhook inbound, `GatewayRole`). An `api`-only or `gateway`-only process builds no BullMQ worker and no scheduler; queue producers exist on every role. Health and the error filter are on every role.
- **Start** (`KernelLifecycle.onApplicationBootstrap`, spec §4): Redis, kernel migrations, the official marketplace, the bootstrap step (`LockService` lock `lock:bootstrap`, also taken by `capybara bootstrap`), the extension load, the worker parts (queue consumers, then the schedule gate opens), the gateway parts, extension routes, the lifecycle reconcile, the config watch. `listen()` runs only after `app.init()` resolved.
- **Start gate (decision R21)**: no scheduled tick (cron, interval, `runOnStart`) runs before `WorkerRole.start` opened the gate after the extension load; a tick that fires earlier logs INFO `cron skipped: the scheduler is not started` and claims nothing; `runOnStart` jobs run when the gate opens; the stop closes it again. Each tick runs once across replicas (a per-tick Redis marker plus the renewed run lock; another replica's tick logs INFO, not ERROR) in a fresh async context. A job body gets a `signal` that aborts at the stop or when its run lock is lost; only bodies that read it stop (the others are idempotent sweeps).
- **Stop**: `startKernelApp` installs its own `handleShutdownSignals` (`src/infra/lifecycle/shutdown-signals.ts`) instead of Nest's `enableShutdownHooks()`: the first SIGTERM / SIGINT starts the stop at once (readiness 503, a start in progress aborts at its next checkpoint), runs the stop phases (schedules, webhooks, runs, evals, channels, scheduled jobs, maintenance, titles, usage, channel outbound, extensions), closes the queues and workers (`QueueShutdown`: within what is left of the 30 s budget, `STOP_TIMEOUT_MS`, minus a 2 s reserve; one that cannot close, e.g. Redis down, is abandoned) and finally Redis and the pool, then exits 0 (1 on failure); a second signal exits 1 at once. `createKernelApp` installs no process-wide handler; stop it with `closeKernelApp(app)`.
- **Lost locks and leases (decisions R17 / R19)**: a `LockService` holder gives up at a deadline, the send time of its last successful renewal (or acquire) + TTL − TTL/3, even with a renewal in flight; `handle.lost` aborts and `LockService` logs one `lock lost: <key>` WARN. A lost conversation run lease immediately cancels its in-flight model/tool signal (re-queued); a lost channel lease drops the connection. A run acquisition has its own token and persisted PG claim: `RunExecution` fences writable worker transactions and tool dispatch, so a replaced execution cannot append, change checkpoints or finish its successor. Read-only snapshot transactions remain read-only and do not take the fence row locks. Fenced writes are admitted exclusively by default (the org authorization lock, then the root and current conversation), and so is every write inside a tool step (`withExclusiveAdmission`); only the run loop's own hot-path writes (`admission: "shared"`: event appends, `StepLog`, checkpoints, the suspend) take the org admission advisory lock shared instead of the org row, so runs of one org append in parallel. Org deletion and offboarding take that lock exclusively first (`OrgLock.lockForRemoval`), then the org row; global order (`OrgLock`): admission lock → org row → membership → device row → super admin lock → permission authority locks (platform, org, device, root) → agent rows (several in id order) → root conversation → conversation. Inside a run's fence the permission locks and agent rows (with the locks before them) are taken only in the transaction's ordered prelude (`withOrderedLocks` / `withTransactionFencePrelude`; preludes nest, the inner one after the outer: an Agent dispatch's agent rows `FOR SHARE` after the tool admission's authority locks), after the fence's org row and before its conversation rows; a new permission lock after them throws `PermissionLockOrderError`. Full order and levels: `docs/superpowers/specs/2026-12-05-run-fence-lock-order-design.md` §4. A claim never awaits a nested fenced `requires_new` transaction while its outer fenced one is open (an undetectable cross-connection deadlock). A shared transaction takes no org-level lock (`assertNotSharedAdmission` in `OrgLock`, the membership locks and `XactLock.lock`) and runs READ COMMITTED; see `docs/superpowers/specs/2026-11-17-run-fence-shared-admission-design.md`. Network calls stay outside. See `docs/superpowers/specs/2026-11-15-conversation-reliability-design.md`. A failed release is logged at WARN (`lock release failed`; the key expires within its TTL).

## Auth: default deny

The global `AuthGuard` (`APP_GUARD`) requires credentials by default on **every** route (a Bearer API token, or the session cookie `cap_at`; whether a session is revoked is checked first by the Redis marker and then settled by PG `sessions.revoked_at`, so Redis data loss does not resurrect a revoked session); non-safe methods (POST / PUT / PATCH / DELETE) authenticated by cookie require the CSRF header `X-Capybara-Csrf: 1`, and Bearer is not checked. Account status is read live on every request, and a disabled account gets 403 `auth.account_disabled`. Stack decorators as needed:

| Decorator | Meaning |
|---|---|
| `@Public()` | Credentials not required (credentials, if present, are still parsed into a principal; when credentials are invalid, i.e. an `ApiError`, they are treated as absent, while other exceptions such as PG / Redis failures are still 500). Non-safe methods on public routes require `X-Capybara-Csrf: 1` whether or not a cookie is present |
| `@SessionOnly()` | Accepts only web sessions, such as token management and password change: a personal token -> 403 `auth.session_required`, a service token -> 403 `forbidden` |
| `@SuperAdmin()` | Allows only super admins; service tokens are always 403 |
| `@AllowService()` | Allows service tokens (a service principal is rejected by default) |
| `@OrgAction(action)` | Org-level route, see below |
| `@CurrentPrincipal()` | Parameter decorator, gets the principal; call `requireUser(p)` when a human user is needed |

**Adding a `@Public()` route must also update the `PUBLIC_ROUTES` list in `packages/kernel/test/identity/public-routes.test.ts`**, otherwise the meta test fails. This test enumerates all routes and requests each without credentials, ensuring no route is accidentally public; it also mounts a probe `APP_INTERCEPTOR`, and any route outside the list fails as soon as its handler is executed (the guard did not reject), so throwing `auth.required` yourself inside the handler cannot hide a mistaken `@Public()`. A public route must be a genuinely no-login entry point (login, refresh, invitation, setup), and rate limiting and enumeration attacks must be considered.

### Credential attempt rate limiting (`CredentialThrottler`)

Routes that check credentials inject `CredentialThrottler` (`src/infra/throttler/credential-throttler.ts`) and call it inside the handler, after pipes and preconditions: `reserve(names, req, reply)` atomically reserves one attempt on every named throttler **before** the credentials are checked (one Redis EVAL, all or nothing: a rejected attempt **increments no counter**), and `succeeded(names, req)` clears the `clear` counters and gives one attempt back on the `refund` ones. Over a limit → 429 `auth.rate_limited` with `Retry-After`. Fail-closed: a Redis error is a 500. The limits are the named throttlers in `src/infra/throttler/named-throttlers.ts` (900 s window, keys `throttler:{cred:<group>}:…`):

- Login `login`, `login-ip`, `login-account`: (login, IP) 10 attempts, IP 50, a single login across IPs 100. An attacker exhausting a login name from their own IP does not affect the real user logging in from another IP.
- Change password `change-password` (10 per account), `change-password-ip` (50, apart from the login IP quota); setup token `setup-token` (100 for the whole deployment), `setup-ip` (10); accept invitation `invitation` (10 per token), `invitation-ip` (20).
- Share links `share-open` (file sharing spec §3; its own 600 s window): 30 per client IP, reserved before the lookup on every `/api/v1/s/:code` route (metadata, `content`, `text`, `inline`, `html`, `embed-token`, `previews`); a live share refunds the attempt, so only unknown, revoked, expired or refused codes count and codes cannot be enumerated. Over the limit → 429 `rate_limited` with `Retry-After` (the code `NAMED_THROTTLERS` gives it; not `auth.rate_limited`). The key is the client IP the kernel derives through `http.trustProxy`: behind an untrusted proxy every visitor shares one counter (deploy guide, File sharing).

The global principal guard applies the deployment-wide default throttle after authentication on Nest
`/api` routes. Keep credentials and explicit route quotas separate. A public entry point that checks credentials / tokens adds named throttlers (one group, one window) and calls `CredentialThrottler` the same way; plain per-route limits use `@Throttled(...)`.

### `@OrgAction` and `HUMAN_ONLY`

An org-level route must have `:orgId` in its path; declare the action and do not look up membership in the controller yourself:

```ts
@Patch(":orgId/members/:accountId")
@OrgAction("org.members.manage")
async changeRole(@CurrentPrincipal() p: Principal, @CurrentOrg() org: OrgContext, ...) {}
```

- Actions and their minimum roles are in `ACTION_MIN_ROLE` in `src/orgs/roles.ts` (guest < member < admin < owner); register new actions there.
- `OrgGuard` reads the org and role live from PG on every request: org nonexistent / deleted / caller not a member -> always 404 `org.not_found` (not revealing whether the org exists); insufficient role -> 403 `forbidden`.
- `@OrgAction` implies `@AllowService()`; actions in `HUMAN_ONLY` (all except `org.read`, `org.members.read` and `agents.use`) return 403 for a service token.
- **A role-dependent write must re-read the role inside the transaction**: the role may change between the guard's decision and the write. In the service's `@Transactional` method call `orgLock.lockAndAuthorize(orgId, actorAccountId, action)` (the `OrgLock` provider, `src/orgs/org-lock.ts`; `propagation: "mandatory"`, so it joins the caller's transaction and throws outside one): `SELECT … FROM capybara.orgs WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE` locks the org row, then reads the initiator's current role; org nonexistent / deleted -> 404 `org.not_found`, non-member or insufficient role -> 403 `forbidden`, and it returns `{ org, role }` for further checks (such as a token / invitation role not exceeding the initiator's). When you only need serialization and not the role, use `orgLock.lock` / `orgLock.tryLock`. Services accept only the initiator's account id, never a role passed in by the caller.
- **Super admin writes are the same** (`@SuperAdmin` is only a check at the start of the request): revoking / disabling an account, creating an account (including a super admin) and changing deployment settings all first call `adminLock.lockAndAuthorize(actorAccountId)` (the `SuperAdminLock` provider, `src/identity/super-admin.ts`; `mandatory`) inside the transaction: it takes the transaction-scoped lock `capybara.super_admins` (`XactLock`, `pg_advisory_xact_lock`, released at COMMIT; decision R9) to serialize and, inside the lock, confirms the initiator is still an active super admin, otherwise 403 `forbidden`. A new super admin write must do the same.
- **An admin demoting themselves is allowed**: `PATCH /orgs/:orgId/members/:self` (admin -> member / guest) succeeds as usual and writes an `org.member.role_changed` audit entry; only granting / revoking / changing an owner requires the initiator to be an owner, and no operation may leave an org without an owner (`org.last_owner`). After the demotion the account immediately loses `org.members.manage`, and later requests are decided live by OrgGuard.
- **A write that depends on "the membership still exists" locks the membership row first**: for example `PUT /me/current-org` in one transaction first takes `FOR SHARE` on the org row, then `SELECT … FROM memberships WHERE org_id = $1 AND account_id = $2 FOR SHARE` (querying only that one row), then writes the session; the lock order must match "remove member" (org row -> membership row), otherwise it deadlocks.
- **Catalog writes lock in one global order** (ruling P3-50): org rows (sorted by id) -> the catalog item (`CatalogItemLock`, its row) -> its component rows. An org deletion locks its org row, then the items it owns; `PlatformPluginUpdater.commit` locks every org it may write in (connector orgs, the owner org) before the item. A new path touching several of them follows this order, otherwise it deadlocks against an org deletion or a platform update.
- **Token expiry** uses the shared schema `FutureIsoDate` exported from `identity/api-tokens.ts` (a full ISO 8601 datetime string later than now; a number, `"2099-01-01"` and the like -> 400).
- **Org extension config** (`OrgExtensionConfigs`): `get` joins the caller's transaction when there is one (its connection and isolation; the config row and its secrets are consistent there when the caller holds the org row, as every writer of org configs and their secrets locks it first) and on its own reads them in a `REPEATABLE READ` read-only snapshot; `list` stays `requires_new` (its own `REPEATABLE READ` read-only snapshot on a second connection), so never call it inside a transaction that holds a pool connection; for an extension with `enabled=false`, `get` does not validate and returns `{ enabled: false, config: null }`; `put` clears, in the same transaction, the `capybara.secrets` rows for secret paths that no longer exist in the current schema; when never configured the `config` column stores NULL.

### Existing org actions (since M6)

`connectors.manage` (admin) / `connectors.use` (guest) are the connector actions after the D17 rename (formerly `apps.*`; HTTP `/api/v1/orgs/:orgId/connectors*`, error codes `connector.*`; no `/apps` alias and no compatibility layer, C28). M6 added:

| Action | Minimum role | Used for |
|---|---|---|
| `trajectories.read` | member | trajectory viewer; the service then decides "org admin or the agent's owner", eval conversations go only to org admins, and everything else is 404 |
| `evals.manage` | admin | eval sets, cases, runs, annotations |
| `org.models.manage` | admin | this org's model purpose mapping (`/model-purposes` in the API, `/capabilities/models` on the web) |
| `catalog.read` | member | the org's view of the catalog; the `POST catalog/:itemId/install` route and the upgrade routes (`POST plugin-installs/:installId/upgrade/preview`, `POST plugin-installs/:installId/upgrade`) need only this one, and the service re-checks inside the org row lock the actions of every plugin the install or upgrade touches (extension -> `org.extensions.manage`, connector templates -> `connectors.manage`, skills -> `skills.manage`, dependencies included) |
| `org.extensions.read` | member | the member projection of the org's extensions (the extensions the org's plugins offer, without config, secrets or permissions); the web exposes the scoped inventory at `/plugins/extensions` and manages configuration on each extension's detail page |
| `catalog.request` | member | a member requests a catalog item |
| `catalog.decide` | admin | an org admin decides a member's request |

Agent templates and pending connectors (phase 4, spec §15; all human-only, no new action: the routes reuse these):

| Route | Action (minimum role) | Notes |
|---|---|---|
| `GET /agent-templates`, `GET /agent-templates/:id` | `agents.create` (member) | the templates usable in the org; one not usable -> 404 `component.not_found` |
| `POST /agents/from-template/preview`, `POST /agents/from-template` | `agents.create` (member) | a visibility other than `private` needs `agents.manage` (403 `agent.visibility_forbidden`); the create takes the `previewHash` (409 `agent.template_preview_stale`) |
| `POST /agents/:agentId/save-as-template`, `PUT` / `DELETE /agent-templates/:id`, `GET …/:id/delete-preview`, `PUT …/:id/shareable` | `agents.manage` (admin) | org templates only; owner-org admins; 409 `agent_template.name_taken` |
| `POST /agents/:agentId/pending-connectors/:key/bind`, `POST …/request` | `agents.create` (member) | the service then allows only the agent's owner or an org admin+ (re-read in the transaction) |
| `GET /agents/:agentId/pending-connectors/request` | `agents.use` (guest) | the service then allows only the agent's owner or an org admin+ (another member who sees the agent: 403 `forbidden`; anyone else: 404 `agent.not_found`) |
| `POST /connector-templates/:templateId/connectors` | `connectors.manage` (admin) | one more connector from a platform connector template |
| `POST /catalog-requests/:id/decide` on a `connector_setup` request | `catalog.decide` (admin) | rejecting only; configuring is a bind, and the request closes with the last one |

All of the above are in `HUMAN_ONLY` (403 for service tokens). Register new actions in `roles.ts` the same way and add a one-line comment stating the purpose.

Connector audit records written as `app.*` before D17 were renamed by migration 0139; audit queries match actions by their stored name only (no aliases). The 2026-10-24 terminology rename (`plugin.*` -> `extension.*`, `directory.*` -> `catalog.*`, `catalog.*` -> `marketplace.*`, bundle `app.*` -> `plugin.*`) has no aliases: rows written before it keep their old names.

### Org settings

`PATCH /api/v1/orgs/:orgId/settings` (`org.update`, admin: `ACTION_MIN_ROLE` in `src/orgs/roles.ts`) goes through `OrgSettingsService` (`src/orgs/settings.service.ts`): `OrgSettingsSchema` parses the stored jsonb leniently (an invalid stored value narrows, never widens), `update` runs in a `@Transactional` method under the org row lock and writes the `org.settings_updated` audit entry. The fields include `toolSearch`, `locale`, `timeZone`, and the device sandbox two (approval-only profiles design, "Settings model"): `outsideSandbox` (`allowed` / `off`, whether a call may be granted running outside the sandbox; absent follows the platform's `devices.outsideSandbox`, an invalid stored value reads as `off`; `allowed` while the platform is `off` is 400 `org.outside_sandbox_not_allowed`) and `deviceNetwork` (`{ default?, ceiling?, base?, extraHosts?, excludedHosts? }`, for local and cloud devices: `default` / `ceiling` are `open` / `allowlist`, a value above the platform's `devices.network.ceiling` is 400 `org.network_not_allowed`; the hosts are a delta over the platform's allowlist; an invalid stored value reads as the empty allowlist; the responses carry the computed `effectiveNetwork`). Organization tool rules, unattended Git push denials, permission profiles and project reach are managed through `GET` and `PATCH /api/v1/orgs/:orgId/settings/security` and the corresponding Platform operations. A patch carries the expected security revision and uses the same organization authorization and authority locks. Stored old keys (`fullAccess`, `autoMode`, `cloudNetwork`) are converted by the permission configuration publication (an old `off` also becomes `deviceNetwork.ceiling: allowlist`), never read as input. `outsideSandbox: null` / `deviceNetwork: null` clear the org's copy so it follows the platform again. **Only a person widens**: a personal access token or the Platform tool goes through `assertOnlyNarrows`, comparing stored deltas (`org.outside_sandbox_not_allowed`, `org.network_not_allowed`, `org.sandbox_egress_not_allowed` for wider hosts). These ceiling writes go through `PermissionCeilingWrites`: a narrowing bumps the epoch and revokes affected work in the same transaction (`network-allowlist` open-network work, `outside-sandbox-off` escalated work, through the outbox); a widening resets Full consent with a `permission_profile_changed` event; a profile change alone never revokes started work. The device side reads the effective sandbox per use (`sandbox/device-sandbox.ts` `effectiveDeviceSandbox`, via `PermissionFacts`): platform, org, device (a local owner's report, a cloud device's `network_mode` / `network_hosts`) and provider layers.

### Super admin endpoints (`/api/v1/admin/*`)

Deployment-level endpoints always go under `/api/v1/admin/*`, with `@SuperAdmin()` on the controller (service tokens always 403), and are always called "super admin" (the path `/admin` is not renamed, C1; before migration 0080 the role was "enterprise admin"). A write first calls `adminLock.lockAndAuthorize` in its transaction (see above). Existing ones:

| Path | Controller | Content |
|---|---|---|
| `overview`, `accounts*`, `orgs`, `settings`, `models`, `model-prices`, `model-purposes*` | `admin/admin.controller.ts` | overview, accounts, orgs, deployment settings (`deployment_settings`: `orgCreation`, `runConcurrencyOverrides`, `sandboxLimitOverrides`, `devicesOutsideSandbox`, `devicesNetwork`, `priceCurrency`, `customConnectors`, `customSkills`), models, prices, the deployment default purpose mapping |
| `extensions*` | `admin/extensions.controller.ts` | extension list and details, deployment-level config (`:name/config`), approval, install / enable / disable / uninstall, package upload (`packages/file`) and npm import (`packages/npm`) |
| `catalog*` | `catalog/admin-catalog.controller.ts` | plugin import: prepare (`import/file`, `import/npm`, `import/git { url, ref?, path? }` -> `{ stagingId, review }`), reopen (`imports/:stagingId`), confirm (`imports/:stagingId/confirm`, always installs the extension); item list (`?pending=true` for 待确认) / details / icon / delete, scope (`items/:id/scope/preview`, `PUT items/:id/scope`), `PUT items/:id/disabled`, `PUT items/:id/shown`, `POST items/:id/confirm`. The web pages are `/admin/plugins/**` (an extension's run state and config on its extension page `/admin/plugins/extensions/<name>`; the plugin page holds the package) |
| `catalog/requests*` | `catalog/org-catalog.controller.ts` | requests (kinds `access` / `import` / `enable`: `POST orgs/:orgId/catalog/:itemId/requests`, `POST …/marketplace-requests`, `catalog-requests/:id/decide` / `dismiss`, the super admin's list and decide); the org plugin switch (`PUT orgs/:orgId/catalog/:itemId/switch`); the org's read-only marketplace entries (`marketplaces.controller.ts`, behind `orgMarketplaceBrowse`). The web pages are `/plugins/**` (the org admin's one Plugins surface, read-only for members; `/extensions` redirects there) |
| `marketplaces*` | `catalog/marketplaces.controller.ts` | create / update / delete official / custom marketplaces (http or git: `form`, `ref`; `PATCH` takes `ref: null`), refresh, browse entries (`entries`, one row per entry version), prepare an import from a marketplace (`:id/entries/:name/import { version? }`, confirmed through the catalog route) |

- Super admins **cannot read conversations** by default: trajectories and evals go only to org admins and agent owners (C1); do not add endpoints under `/admin` that read conversation content.
- The package upload route takes raw bytes (`application/octet-stream`, limit `packages.maxBytes`, with the bodyLimit raised separately in Fastify); the web layer proxy has its own limit `CAPYBARA_WEB_MAX_PACKAGE_BYTES`, see `docs/config.md`.
- Every download from a URL a marketplace or an admin supplied (marketplace manifests, mirrors, archive and git sources, git marketplaces, direct git import) goes through `packages/kernel/src/net` (`safeFetch`: https, no redirects, public addresses only unless `net.allowPrivateHosts`, connection pinned to the checked address); never call `fetch` on such a URL directly. Refusals map to `marketplace.private_address` / `marketplace.redirect` (422), with the refused host in `details` when known.
- The CLI reuses the same providers (`capybara admin grant|revoke <login>`, `capybara extensions …`) through `openKernelCli`, so domain classes must not depend on request context.

### Audit and personal tokens

A write calls `audit(this.db.db, { actorAccountId, actorTokenId?, orgId?, action, target?, detail? })` inside its `@Transactional` method (`KernelDb.db` is the context's transaction). When the request comes from a personal token, record the token id in `actor_token_id`: the controller takes the value with `patTokenId(requireUser(p))` (returns undefined for a web session) and passes it down as the optional trailing argument `actorTokenId` of the service method. `detail` must not contain secrets such as tokens or passwords.

### Current credential behavior

- Change password (`PUT /me/password`, `@SessionOnly`): reserves rate limit quota before checking the old password (scope `acct`: 10 per account id, 50 per client IP, separate from the login quota; over the limit 429 `auth.rate_limited`); on success it revokes **all web sessions of that account except the current one** and **revokes all of its personal access tokens** (R24); the new password, the session `revoked_at` and the token revocation are in the same PG transaction (`AccountsService.changePassword`), and the Redis revocation markers are then written on a best-effort basis.
- Disabling an account (`PATCH /admin/accounts/:id`) and revoking all its sessions and personal tokens are done in the same PG transaction (`AccountsService.updateAccount`), and the Redis revocation markers are written best-effort after commit (auth is settled by PG `revoked_at`).
- In the setup wizard and invitation sign-up, the session row is written in the same transaction as the account / org / membership (`SessionService.create(accountId, meta)` joins the context's transaction), and the cookie is set only after commit; a new "create an account and log in" flow should do the same.
- List endpoints always return an envelope object (such as `{ tokens: [...] }`, `{ members: [...] }`), never a bare array; paginated lists add `next` (the next-page cursor, passed back as `after`, null when there is no more), such as `GET /admin/accounts`.

## Parameter validation: zod DTOs

```ts
const CreateSchema = z.object({ name: z.string().min(1).max(100) });
class WidgetCreateBody extends createZodDto(CreateSchema, "WidgetCreateBody") {}

@Post()
async create(@ZBody(WidgetCreateBody) body: z.infer<typeof CreateSchema>) {}
```

`createZodDto` (`src/infra/validation/create-zod-dto.ts`) turns a zod schema into a named DTO class; `@ZBody(Dto)` / `@ZQuery(Dto)` / `@ZParam(Dto)` pass the DTO to the global validation pipe (no decorator metadata, so a bare `@Body()` typed with a DTO is never validated and `kc-zod-pipe` rejects it) and feed the OpenAPI document (`http.swagger`, served at `/docs`). A failure returns 400 `validation_failed` with `details` as the list of field problems. Route parameters that need validation go through a `@ZParam` DTO too (decision R20), so `details[].path` names the parameter. Give every string an upper bound (`max`) to prevent oversized input.

Declare every controller method's return type (`Promise<{ items: ItemView[] }>`, a union for
answers that differ): `pnpm check:web-api-parity` compares it, and the `z.input` of the
`@ZBody` schema, with the web's hand-written types, so a renamed, dropped or narrowed field fails
there naming the route; fix the web type it names in the same change. A view field read from a
column typed `string` that only holds an enum is typed as that enum (`kind: ReportBodyInput["kind"]`),
or the web cannot switch on it safely.

## People in responses

A response that shows a person carries their avatar through `identity/account-avatar.ts`: join
`accounts` and select `avatarColumns(eb, alias, prefix)` (one prefix per person in the row), read it
with `personAvatarUrl`, or turn ids into `PersonRef { id, name, avatarUrl }` with one `loadPeople`
call; responses returning log events add a `people` map, never a change to logged payloads. A gone
account is `null` (or absent from `people`), never an empty name. Avatars are display data: Platform
operation outputs never carry `avatarUrl` (the model never sees a face).

## Error codes

- Business errors throw `new ApiError(code, message)` (`src/errors.ts`); register a new code in `ERROR_CODES` first (code -> HTTP status), named `<domain>.<snake>`.
- `message` is **always English**; the UI uses `code` as the i18n key. Do not put secrets, password hashes or internal exception text into `message` / `details`.
- The response envelope is uniformly `{ error: { code, message, details? } }`, produced by `http/error.filter.ts`; framework errors (Nest `HttpException`, Fastify's body too large / unsupported media type and so on) are mapped to generic codes by the status table in that file: 400 `validation_failed`, 401 `auth.required`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 413 `payload_too_large`, 415 `unsupported_media_type`, 429 `rate_limited`, anything outside the table `internal`; unknown exceptions are always 500 `internal`, not echoed.
- 5xx is logged, with the path redacted by `redactPath` (an invitation token segment becomes `:token`, any segment starting with `cap_` becomes `:redacted`); do not put the raw URL or a token into log fields separately.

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

## Tests

Kernel tests start the real application with the helpers in `packages/kernel/test/helpers/runs.ts`: `startKernel(config, opts)` returns a `TestKernel` `{ app, http, port, close() }` (`port` is undefined after `close()`), `buildKernel` one that is built but not started (`start()` runs the production start). Reach a service with `k.app.get(Class)` (tokens: `k.app.get(REDIS)`; the logger is `k.app.get<KernelLogger>(KERNEL_ROOT_LOGGER)`, since the transient `KERNEL_LOGGER` cannot be resolved with `get`); `k.http.inject()` is Fastify light-my-request (no port), with the cookie jar from `packages/kernel/test/helpers/http.ts`:

```ts
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
    }),
  );
}, 120_000);
afterAll(async () => {
  await k?.close();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

it("is rejected when not logged in and allowed after login", async () => {
  expect((await k.http.inject({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(401);
  await k.app.get(AccountsService).createLocal({ login: "u", displayName: "U", password: "pw-long-enough" });
  const req = asUser(k.http, cookieJar()); // sends the cookie and X-Capybara-Csrf: 1, collects set-cookie
  const login = await req({ method: "POST", url: "/api/v1/auth/login", payload: { login: "u", password: "pw-long-enough" } });
  expect(login.statusCode).toBe(200);
  expect((await req({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
});
```

Key points:

- **Test seams (decision R22)**: `KernelAppOptions.overrides` is for the kernel's own tests only. It takes values for the named seam tokens of `KernelOverride` (`src/overrides.ts`: `AGENT_LOOP_FACTORY`, `RUN_HOOKS`, `EVAL_REPLAY_HOOKS`, `TOOL_PIPELINE_HOOKS`, shorter timings such as `BOOTSTRAP_LOCK_TTL`, `EMBED_TOKEN_CLOCK`, `APP_INTERCEPTOR`) and refuses any other token when the application is built, so no domain class can be replaced. A new seam is an optional provider (`@Optional() @Inject(TOKEN)`, production default when absent) added to `KernelSeams` and its token tuple (a compile-time check ties the two); never a mutable public field. The tokens are not exported from the package, and `@capybara-hq/testing`'s `startTestKernel` takes no overrides: extension and plugin tests drive a real kernel through `startTestKernel` / `createDualReplicaHarness`.
- Unit tests that need a few providers without an application build them by hand through the test helpers (`test/helpers/database.ts` `databaseHandles(pool, log)`, `accountsFor`, …); tests are outside the `kc-wiring` scan, production code is not.
- When asserting errors, assert both the status code and `error.code`.
- Every new endpoint covers at least: not logged in, insufficient role / non-member (404), service token (if it has `@OrgAction`), validation failure, success path.
- For concurrency and cross-replica behavior (races, immediate invalidation on another replica after logout and so on) use `createDualReplicaHarness` from `@capybara-hq/testing` (the `config` option deep-merges kernel config, e.g. `{ auth: { cookieSecure: false } }`); see `packages/testing/test/m1-acceptance.test.ts`.
- A cron or processor test asserts on the worker role's application (`roles: ["worker"]`); `test/lifecycle/roles.test.ts` pins which providers each role builds.

## Platform operations: a route's twin for agents

The `Platform` builtin (spec `docs/superpowers/specs/2026-11-07-platform-tool-design.md`, §14 for
phase 2) lets an agent call the platform as the person who started the run. Every kernel HTTP route
is either mirrored by an operation or listed in `packages/kernel/src/platform/exclusions.ts` with a
reason; `pnpm check:platform-ops` fails otherwise (full run, part of `pnpm check`). So a new route in
a PR needs one of the two.

**Add, change, remove.**

- *Add a route:* export its zod schemas from `<domain>.schemas.ts` next to the controller (the
  controller uses them too), list the route in that file's `*_ROUTES` (registered in `ROUTE_SCHEMAS`
  of `platform/route-schemas.ts`), and add an operation whose input is built from those schemas
  (`pick` / `omit` / `extend`), or an exclusion with a reason.
- *Change a route's input:* change the shared schema; the operation follows. The parity test
  (`tools/checks/test/platform-parity.test.ts`, `inputParity` in `platform/parity.ts`) goes red when
  the operation's input and the route drift: a type differs, a bound is looser, a pattern / format is
  lost, a route-required field is optional, or a top-level route field is neither in the input nor in
  `omits`.
- *Remove a route:* its operation (or the `mirrors` entry) and its exclusion go in the same change;
  a mirror or exclusion naming no route is `platform-op-orphan`, a route both mirrored and excluded
  `platform-op-double`.

**Defining an operation.** Operations live in `platform/ops/<domain>.ops.ts`, in a provider that calls
`PlatformOperations.register(...)` from `onModuleInit` (listed in `PlatformOpsModule`; `PlatformModule`
imports no domain module). `defineOperation({...})` fields:

- `id`: `<domain>.<verb>`, kebab-case parts, the domain one of `PLATFORM_DOMAINS`; the policy key is
  `Platform:<id>`. `description`: English, the first sentence is what `browse` / `search` show.
- `input`: a strict zod schema from the route's shared schemas, every string bounded; `example`: a
  valid input (`describe` shows both). The parity bookkeeping, each entry checked for staleness:
  `omits` (top-level route fields the input leaves out, e.g. `uploadId`), `extras` (input fields
  the route lacks, e.g. `cursor`), `renames` (`{ skillId: "id" }`, a flattened
  `{ name: "definition.name" }`) and `loosens` (a field allowed to accept more than the route, with
  the reason; never the type).
- `authz`: `{ orgAction }` equal to the mirrored route's `@OrgAction`, or `{ superAdmin: true }`. When the
  service enforces a higher role than the decorator, name the stricter action and add
  `authzNote: "service-enforced"` (the check then requires a role at least the route's).
- `mirrors`: the routes it corresponds to (`"POST /api/v1/orgs/:orgId/skills"`), `[]` for a synthetic read.
- `confirm`: `read` runs without asking; `personal` asks and may be remembered; `org` and `platform`
  ask every time and are never remembered. `rememberable: false` makes a `personal` write asked every
  time too (destructive personal writes: `conversations.delete` / `abort` /
  `stop-background-task`, `agents.delete`, `agents.delete-skill`, `devices.delete` /
  `reset-files`). `confirmFor(input, ctx)` picks the class per call when it depends on the target
  (`agents.update`: `personal` only on the actor's own private agent; a throw counts as not
  remembered). A route marked `HUMAN_ONLY` is not an operation (exclusion `human-only`).
- `personOnly: true`: an operation that changes the person's own consent (`automations.acceptance-set`).
  The ask is always the person's: no review model and no full-access profile decides it
  (`CallPolicy.personDecides`), and an unattended run is refused. Use it only for the person's own
  ask about their own consent, never for org or platform writes.
- `summary(input, ctx)`: for every write, the bilingual card line rendered from the validated input and
  kernel reads (target names, preview counts), never from model text (zh says 平台 / 超级管理员 / 智能体).
- `precheck(input, ctx)`: for a write, the read-only preconditions known to fail (a taken name, a stale
  preview hash, a missing deployment config, an invalid URL), returning `{ ok: true }` or
  `{ ok: false, code, message, next? }`; the tool runs it after availability and denies a failure with
  the message and the role's next step, so no card appears. Prefer a read-only `check…` method of the
  service that throws the write's own `ApiError`, wrapped in `precheckBy`. It runs again when an approved
  call resumes (a failure then returns the error and nothing runs); after 2 s or on a throw it is skipped
  and the write's own errors speak.
- `errors`: `{ code, next }[]` for the notable failures; `describe` shows them, and the tool appends an
  `ApiError`'s entry to its message. `next` says what to do next; where the step differs by role it is
  `{ superAdmin?, orgAdmin?, member? }` with an `orgAdmin` or `member` step (only the super admin gets
  the `superAdmin` text: the admin console path; an org admin falls back to `member`, a member to
  `orgAdmin`). A member's step never names the admin console or a config field. `platform-op-errors`
  requires `next` on every entry. Let a service `ApiError` propagate: the tool turns it into an
  actionable `ToolError` (`toToolError`), never a 500.
- `run(input, ctx)`: call the controller's service, never new logic, as `ctx.actorAccountId`; writes stay
  in the service's `@Transactional()` methods and pass `auditDetail: viaAgent("<id>", ctx)` so the audit
  event carries `{ via: "agent", operation, agentConversationId, agentRunId }` (distinct keys, so a
  write's own `conversationId` / `runId` survive the merge). Results hold no secrets, tokens,
  credential fields or secret config.

**Person fields** (platform web parity spec §4, `platform/person-fields.ts`). A write whose target
holds secrets never takes them as params: the person types them in a **secure input request** (approval kind `secure_input`, asked after the call's own consent under every profile).

- The input adds `personFieldParams` (`askPerson`, `clearSecrets`: dot paths, as the config routes'
  `values`), the route's secret fields go into `omits`, and `personFields(input, ctx)` returns the
  target (`{ zh, en }` card name) and `secretFieldsOf(jsonSchema, storedPaths)` of its form schema
  (`x-secret` nodes; a secret it cannot address, such as a record or one with no form schema, goes to
  `recordOnly`: web only, `platform.secret_record_web_only`).
- The tool plans the call before the card (`planPersonFields`): a secret in `values` is refused as
  leaked without echoing it, a path that is no secret field is refused, a required secret without a
  stored value is asked anyway. A call with person fields always raises one secure input request, and only its
  `requested_for` person submits it in a web session with the values (decision `approve` with
  `inputs`; Cancel is `deny`; never from IM, never unattended, never remembered). The call's own
  consent is separate and follows the profile.
- The decision seals the values (`SealedInputs`, AES-GCM, 15 minutes, read once). `run` gets them
  only through `ctx.personInputs.apply(fn)`: the whole service write happens inside `fn`, in the
  transaction that consumes the row (`withPersonInputs` in `platform/ops/person-inputs.ts`; without
  `personInputs` it calls the service directly). A write made of several transactions of its own
  (`requires_new` steps under the org row lock: the catalog install, missing template connectors)
  would wait inside `fn` on a lock the consuming transaction holds: it takes the values first with
  `takePersonInputs` and runs outside. A connector's person fields come from its auth method
  (`connectorPersonFields`, `platform/connector-person-fields.ts`), not from a schema. A service whose post-write side effects must see the
  commit puts them in `afterCommit` when it runs inside a caller's transaction
  (`ExtensionDeploymentConfigService.put`). The audit detail adds `inputsProvided` (paths); results and
  events carry paths, never values.
- A route schema field carrying a secret is marked with the SDK's `secret()` (`SecretEntry.value`);
  the parity rule `platform-op-secret-param` then requires it in `omits` and the operation to define
  `personFields`, or to say in `withoutSecrets` why it takes none (a preview without the credential). Dynamic records (`values`, `config`) cannot carry the marker; the runtime plan
  covers them.

**Results shown once** (initial password, invitation link; operations flagged `revealsOnce`). The
result is sealed, never in the tool result. The Platform tool result carries a tool view
`{ kind: "reveal", reveal: "initial_password" | "invitation_link" }`; the web reads it by call with
`POST /api/v1/orgs/:orgId/conversations/:conversationId/runs/:runId/calls/:callId/initial-password`
or `.../invitation-link` (no approval is involved: the conversation must be the account's and the
sealed row's `recipient_account_id` the account; read once).

**Results.** A list returns compact rows: `id`, `name`, `state`, `reason?`, `next?` and at most 3
domain fields; details come from the domain's `get`. Lists page by 50 with `pageOf(rows,
startOf(cursor), 50)` (`params.cursor`, result `{ items, total, next }`). A route that pages by
keyset (the service takes `after`, so no total is known) keeps that: input `after` from the route's
schema, result `{ <items>, next }` where `next` is the last row's id (or the service's own `next`)
and the description says "pass the returned next as params.after" (`accounts.list`,
`conversations.list` / `subagents` / `files`, `evals.list-results`); never an offset over a keyset
route. Super admin operations run only through the super admin's own private agent and return the
admin console's data in full: platform items and the conversation org's own items are named (orgs
included: previews, scope lists, the orgs a component is on in). An item another org owns is only
counted (`otherOrg…` fields) and get / update on it is refused (`assertNotOtherOrgs` /
`assertExtensionNotOtherOrgs` in `platform/ops/other-orgs.ts`), also on a race past the precheck (a
service error naming that org's items is rethrown without them).

**Exclusions.** `PLATFORM_EXCLUSIONS` entries have a category and a reason: `human-only` (deciding
approvals and requests, confirming extension permissions, roles, the super-admin flag, sign-in and
setup), `secret` (a route that delivers a secret to a browser: SSO / OAuth callbacks, the
initial-password reveal, other orgs' config copies; "it carries a secret" is no reason: that is a
person field), `transport`
(downloads, streams, embeds, health, public share pages; never an upload: a file reaches an operation
as a file reference `{ fileId }`, and `platform-op-upload` fails an exclusion whose reason or category
says upload, multipart or raw bytes, except the three attachment routes, which are `internal` and name
"a person's file into a conversation"), `internal` (a helper of a web screen; its reason names the
operation that gives the same facts, or says no agent use). An operation whose description sends the
person to confirm, review, approve or decide on the web defines `handoff` (the link card, display
only), or `noHandoff: "<reason>"` when no web page shows it (`platform-op-handoff`). A `@SessionOnly()`
route is `human-only` or `secret`, never mirrored (`platform-op-session-only`). A controller that
switches a mirrored route to a schema not in its `ROUTE_SCHEMAS` entry is caught only by review: the
parity test compares the registered schemas, and tying a `@ZBody` / `@ZQuery` DTO back to that entry
would need cross-file resolution the source scan does not do. There is no `later`:
`platform-op-later` fails any such exclusion. An operation that writes a secret takes it as a
person field (above); one whose secret the card cannot ask for (a secret record) refuses with a
pointer to the web page.

**Adding a domain.** Add the id and its one-line description to `PLATFORM_DOMAINS`
(`platform/operation.ts`), the provider to `PlatformOpsModule`, its routes to `ROUTE_SCHEMAS`, and the
id to the domain list asserted in `test/tools/platform-tool.test.ts`; tests go in
`test/platform/ops-<domain>.test.ts` against PG with the real services.

**The `setup` domain** (setup guides v2 spec §12, `platform/ops/setup.ops.ts`): `setup.guides`
(mirrors `GET /api/v1/orgs/:orgId/setup-guides`, `SetupGuidesService.list`), `setup.read` (the org
guide route, rendered as one Markdown document with `- [check <id>] <label>` lines, the `webPath`
and the handover), `setup.status` and `setup.check` (the check routes). All four are `read` class,
`setup.check` included (a check never writes; cache, cooldown, throttle and the org cap bound it),
and none takes a value. Which guides and targets a role sees is the guide route's (place and
audience actions; members get only member sections of connector template guides, without drift,
pointed at `/account/connections`). What stays with the person is excluded: both guide-ack routes
are `human-only`, secrets and OAuth consent stay `secret` / `human-only`, and the super admin's
template guide preview is `internal`. The agent reads the `setup` docs topic first.

**Docs topics.** What the agent reads with `Platform` `read` is `packages/plugin-sdk/agent-docs/` (served by
`AgentDocs`); a new extension point needs its topic there and `pnpm gen:agent-docs` renders the field tables
(`check:agent-docs`; hand-written tables are checked for orphans only).

**The fence.** Tests prove the actor is the run's trigger account, re-read on every call, and that params
cannot change between an approval and the run: `test/platform/*.test.ts`, and the end-to-end runs
`test/platform/platform-e2e.test.ts` and `platform-e2e-phase2.test.ts` (model-fake scripts the calls through
the real pipeline; the log replays with zero drift).

## Checklist

1. Service: an `@Injectable` provider with `@Inject` on every constructor parameter, in its domain module's `providers` (and `exports` when another module or a controller uses it); `@Transactional` methods for writes; owed jobs through `OutboxService.add` with a registry entry; unit tests.
2. Controller: listed in `CONTROLLERS` of `src/http/api.module.ts` (`ApiModule` imports the domain module), auth decorators, DTOs with `@ZBody` / `@ZQuery` / `@ZParam`; register new error codes in `errors.ts`.
3. A periodic job: `@LockedCron` / `@LockedInterval` in a job provider listed in `WorkerModule`; a queue consumer: a `@Processor` under `WorkerModule` running each job in `runJob`.
4. A new `@Public()` route -> update `public-routes.test.ts`.
5. New config items follow `.agents/skills/adding-config`; new tables follow `.agents/skills/writing-migrations`.
6. `pnpm lint && pnpm typecheck && pnpm check && pnpm test` (`check:kernel-conventions` is part of `pnpm check`); changes that affect publishing add a changeset.

- **App sign-in** (native apps such as the desktop client, `identity/app-auth.ts`): the code exchange issues an ordinary session through the same session service as password sign-in, so revocation, CSRF and account-status checks need no special case; it needs `http.publicUrl` (`app_auth.unavailable` otherwise).
