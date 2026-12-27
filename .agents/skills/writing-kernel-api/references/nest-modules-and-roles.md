# writing-kernel-api: Nest Modules, Providers, @Inject, and Roles

Part of [SKILL.md](../SKILL.md).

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

## Roles, start and stop

- `roles` selects the role modules: `ApiModule` (controllers, `AuthGuard`), `WorkerModule` (the schedulers, every `@LockedCron` / `@LockedInterval` job, every `@Processor`, `WorkerRole`), `GatewayModule` (channel supervisor, webhook inbound, `GatewayRole`). An `api`-only or `gateway`-only process builds no BullMQ worker and no scheduler; queue producers exist on every role. Health and the error filter are on every role.
- **Start** (`KernelLifecycle.onApplicationBootstrap`, spec §4): Redis, kernel migrations, the official marketplace, the bootstrap step (`LockService` lock `lock:bootstrap`, also taken by `capybara bootstrap`), the extension load, the worker parts (queue consumers, then the schedule gate opens), the gateway parts, extension routes, the lifecycle reconcile, the config watch. `listen()` runs only after `app.init()` resolved.
- **Start gate (decision R21)**: no scheduled tick (cron, interval, `runOnStart`) runs before `WorkerRole.start` opened the gate after the extension load; a tick that fires earlier logs INFO `cron skipped: the scheduler is not started` and claims nothing; `runOnStart` jobs run when the gate opens; the stop closes it again. Each tick runs once across replicas (a per-tick Redis marker plus the renewed run lock; another replica's tick logs INFO, not ERROR) in a fresh async context. A job body gets a `signal` that aborts at the stop or when its run lock is lost; only bodies that read it stop (the others are idempotent sweeps).
- **Stop**: `startKernelApp` installs its own `handleShutdownSignals` (`src/infra/lifecycle/shutdown-signals.ts`) instead of Nest's `enableShutdownHooks()`: the first SIGTERM / SIGINT starts the stop at once (readiness 503, a start in progress aborts at its next checkpoint), runs the stop phases (schedules, webhooks, runs, evals, channels, scheduled jobs, maintenance, titles, usage, channel outbound, extensions), closes the queues and workers (`QueueShutdown`: within what is left of the 30 s budget, `STOP_TIMEOUT_MS`, minus a 2 s reserve; one that cannot close, e.g. Redis down, is abandoned) and finally Redis and the pool, then exits 0 (1 on failure); a second signal exits 1 at once. `createKernelApp` installs no process-wide handler; stop it with `closeKernelApp(app)`.
- **Lost locks and leases (decisions R17 / R19)**: a `LockService` holder gives up at a deadline, the send time of its last successful renewal (or acquire) + TTL − TTL/3, even with a renewal in flight; `handle.lost` aborts and `LockService` logs one `lock lost: <key>` WARN. A lost conversation run lease immediately cancels its in-flight model/tool signal (re-queued); a lost channel lease drops the connection. A run acquisition has its own token and persisted PG claim: `RunExecution` fences writable worker transactions and tool dispatch, so a replaced execution cannot append, change checkpoints or finish its successor. Read-only snapshot transactions remain read-only and do not take the fence row locks. Fenced writes are admitted exclusively by default (the org authorization lock, then the root and current conversation), and so is every write inside a tool step (`withExclusiveAdmission`); only the run loop's own hot-path writes (`admission: "shared"`: event appends, `StepLog`, checkpoints, the suspend) take the org admission advisory lock shared instead of the org row, so runs of one org append in parallel. Org deletion and offboarding take that lock exclusively first (`OrgLock.lockForRemoval`), then the org row; global order (`OrgLock`): admission lock → org row → membership → device row → super admin lock → permission authority locks (platform, org, device, root) → agent rows (several in id order) → root conversation → conversation. Inside a run's fence the permission locks and agent rows (with the locks before them) are taken only in the transaction's ordered prelude (`withOrderedLocks` / `withTransactionFencePrelude`; preludes nest, the inner one after the outer: an Agent dispatch's agent rows `FOR SHARE` after the tool admission's authority locks), after the fence's org row and before its conversation rows; a new permission lock after them throws `PermissionLockOrderError`. Full order and levels: `docs/superpowers/specs/2026-12-05-run-fence-lock-order-design.md` §4. A claim never awaits a nested fenced `requires_new` transaction while its outer fenced one is open (an undetectable cross-connection deadlock). A shared transaction takes no org-level lock (`assertNotSharedAdmission` in `OrgLock`, the membership locks and `XactLock.lock`) and runs READ COMMITTED; see `docs/superpowers/specs/2026-11-17-run-fence-shared-admission-design.md`. Network calls stay outside. See `docs/superpowers/specs/2026-11-15-conversation-reliability-design.md`. A failed release is logged at WARN (`lock release failed`; the key expires within its TTL).
