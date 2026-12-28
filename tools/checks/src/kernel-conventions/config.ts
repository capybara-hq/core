import type { KcException, KcFactoryAllowance, KcRule } from "./types.js";

export const KERNEL_SRC = "packages/kernel/src";

/** Outside the kernel source, where hand wiring (`new <provider>(`) must disappear too. */
export const WIRING_ROOTS: readonly string[] = ["apps/capybara/src", "packages/testing/src"];

/** Where the facade and the legacy names must disappear from: the kernel, its callers and their tests. */
export const FACADE_ROOTS = [
  "packages/kernel/src",
  "packages/kernel/test",
  "packages/testing/src",
  "packages/testing/test",
  "apps/capybara/src",
  "apps/capybara/test",
] as const;

/** Names of the temporary legacy graph (removed with the legacy graph and the old test hooks). */
export const LEGACY_NAMES: ReadonlySet<string> = new Set([
  "legacyKernelView",
  "KERNEL_DB",
  "KERNEL_CONFIG",
  "API_DEPS",
  "ApiDeps",
  "registerFrom",
  "LEGACY_GRAPH",
  "LegacyGraph",
  "LegacyGraphModule",
  "createLegacyGraph",
  "KERNEL_TEST_HOOKS",
  "KernelTestHooks",
  // the bridges to the legacy graph, deleted with it
  "ConvertedProviders",
  "LegacyPorts",
  "LegacyPortsModule",
  "LegacyPortValues",
  "legacyCurrentTrx",
]);

/**
 * Provider tokens a module may build with `useFactory` / `useValue` (not a domain class), each in
 * its one module. An allowance that matches no provider fails (`kc-stale-exception`): the list
 * only shrinks.
 */
export const KC_ALLOWED_FACTORY_TOKENS: readonly KcFactoryAllowance[] = [
  {
    token: "HEALTH_CHECKS",
    path: "packages/kernel/src/kernel.module.ts",
    reason: "the readiness checks are terminus indicators over the pool and Redis, not a class",
  },
  {
    token: "KERNEL_APP_OPTIONS",
    path: "packages/kernel/src/kernel.module.ts",
    reason:
      "the options the application was created with (logger, env, the named test seams): a value " +
      "from the caller, not a domain class",
  },
  {
    token: "RUN_QUOTA",
    path: "packages/kernel/src/runtime/runtime.module.ts",
    reason:
      "OrgQuota is one instance per key prefix (the org run quota; plan 3.6): the only domain " +
      "factory, one token per prefix",
  },
  {
    token: "EVAL_QUOTA",
    path: "packages/kernel/src/runtime/runtime.module.ts",
    reason:
      "OrgQuota is one instance per key prefix (the org eval quota; plan 3.6): the only domain " +
      "factory, one token per prefix",
  },
];

/** Files allowed to call `forwardRef(` (a module or provider cycle), each with its reason. Empty. */
export const KC_FORWARD_REF_ALLOWLIST: readonly { path: string; reason: string }[] = [];

export const KC_EXCEPTIONS: readonly KcException[] = [
  {
    rule: "kc-cache",
    path: "packages/kernel/src/runtime/providers.ts",
    within: "statuses",
    reason:
      "the model list's failure marker is a short negative marker (LIST_FAILURE_TTL_SECONDS), not " +
      "a read-through cache: it holds the failed list's error kind so the views report why while " +
      "they skip the vendor call; the lists themselves are @Cacheable",
  },
  {
    rule: "kc-global-fetch",
    path: "packages/kernel/src/log-loki.ts",
    reason:
      "the Loki log push goes to the operator's own log endpoint (`log.loki.url`, env or file " +
      "config, usually an internal http host), set up with the logger before any kernel service; " +
      "no admin or remote party supplies it, so the public-address rules do not apply",
  },
  {
    rule: "kc-global-fetch",
    path: "packages/kernel/src/kubernetes/client.ts",
    reason:
      "the in-cluster Kubernetes API client reaches only the API server the kubelet names " +
      "(`KUBERNETES_SERVICE_HOST`, a private cluster address) through its own undici Agent with " +
      "the pinned cluster CA and no proxy; no admin or remote party supplies the address, and " +
      "safeFetch's public-address rule and `net.httpsProxy` would refuse or reroute it",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/extensions/isolated/pg-sql-guard.ts",
    reason:
      "the isolated PostgreSQL multiplexer's SQL guard names the session advisory lock " +
      "functions to refuse them in an extension's SQL; it takes no lock",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/db/migrator.ts",
    reason:
      "the migration runner's session advisory lock serialises migrations on the database " +
      "itself, before Redis is part of the start sequence",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/infra/cache/cache.service.ts",
    within: "getOrInitGeneration",
    reason:
      "initializes a missing cache generation with an expiring value without replacing a " +
      "concurrent writer's generation; no critical section is acquired",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/infra/database/extension-effect-key-lock.ts",
    within: "pinSigningKey",
    reason:
      "the pin lives in the extension's local transaction, outside the kernel transaction host",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/infra/database/extension-effect-key-lock.ts",
    within: "tryLockRetiredKey",
    reason:
      "key retirement must skip an active pin without waiting for a separate extension transaction",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/db/extension-login-provisioner.ts",
    within: "lockDatabaseAcl",
    reason:
      "the provisioner's own session (a plain pg client outside the kernel transaction host) " +
      "serialises its GRANT / REVOKE CONNECT on the database's single pg_database row for the " +
      "rest of its transaction; concurrent reconciles fail with tuple concurrently updated otherwise",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/extensions/migrate-lock.ts",
    reason:
      "the extension migration runner's advisory lock serialises an extension's migrations " +
      "on the database itself, like the kernel migration runner's",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/runtime/abort.ts",
    within: "requestIfAbsent",
    reason:
      "a stop marker written only when none is stored (SET NX), not a lock: the kernel's " +
      "superseded stop of an idle compact run never relabels a person's stop racing it",
  },
  {
    rule: "kc-lock",
    path: "packages/kernel/src/dial-in/once-approval.ts",
    within: "consumeOnceApproval",
    reason:
      "a single-use marker written only when none is stored (SET NX) and never released, not a " +
      "lock: it consumes an isolated one-time approval for exactly one request (5.3a G2a b)",
  },
  {
    rule: "kc-queue",
    path: "packages/kernel/src/ctx/queue.ts",
    reason:
      "ctx.queue is the extension contract: each extension's own BullMQ queues and workers, " +
      "created and closed with the extension's lifecycle (spec §2.4)",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/infra/outbox/",
    reason:
      "the outbox dispatcher is the one place that adds BullMQ jobs: it delivers the rows " +
      "OutboxService.add wrote (spec 2026-11-12-transactional-outbox §3.3)",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/ctx/queue.ts",
    reason:
      "ctx.queue is the extension contract: an extension's own queues, outside the kernel's " +
      "transactions, so there is no kernel row for the job to be owed by",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/channels/actions.ts",
    within: "handle",
    reason:
      "a hint: the delivery of a card's thread after a click, inside the inbound job; the " +
      "decision's own appends owe their conversation's delivery, and a sub-agent card's thread " +
      "is redrawn by the next delivery the child's report to its parent owes",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/channels/inbound.ts",
    within: "handleInOrg",
    reason:
      "a job's own follow-up: the directory sync of a `directory_changed` event, added inside " +
      "the inbound job, which fails and is retried by BullMQ when the add fails; no write owes it",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/channels/jobs.ts",
    within: "enqueue",
    reason:
      "the delivery hint (run.started) and the adds of a job: a delivery's re-checks and the " +
      "owed channel-resume job's catch-up, where a failed add fails the job and BullMQ retries " +
      "it; every append to a conversation with a target owes its delivery (oweDelivery)",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/channels/jobs.ts",
    within: "enqueueInbound",
    reason:
      "the inbound add of a platform event: no kernel write owes it, and the plugin acks the " +
      "event only after the add, so a failed add makes the platform redeliver it",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/channels/outbound.ts",
    within: "deliver",
    reason:
      "a delivery job's own follow-up (a changed connection resumes in a new job): a failed add " +
      "fails the job, which BullMQ retries; no write owes it",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/channels/outbound.ts",
    within: "followUp",
    reason:
      "a delivery job's own re-check of events that arrived while it held the lock (their own " +
      "jobs ended at the lock): a failed add fails this job, and BullMQ re-runs a failed or " +
      "stalled delivery job, which delivers them",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/conversations/titles.ts",
    within: "maybeEnqueue",
    reason:
      "a hint: a title is cosmetic, and a lost title job is re-derived from the conversation's " +
      "state (titleAttemptDue) after its next completed run; nothing is wrong meanwhile",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/conversations/prompt-suggestions.ts",
    within: "maybeEnqueue",
    reason:
      "a hint after the run's commit: a lost suggestion job costs one composer suggestion, " +
      "nothing is wrong meanwhile (prompt suggestions spec §3)",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/orgs/directory-sync.ts",
    within: "addJob",
    reason:
      "no write owes a directory sync: an inbound event's add fails its job (BullMQ retries), a " +
      "person's request fails when the add fails, and the hourly scan re-derives a lost scan " +
      "add or a sync's follow-up rerun",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/automations/fire.ts",
    within: "start",
    reason:
      "not a BullMQ job: ConversationQueue.add writes a queued message to PG, and that write " +
      "owes its own ensure-run through the outbox",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/tools/drift.ts",
    within: "onToolsChanged",
    reason:
      "a hint: a connector's tools-changed notice during a call writes nothing, and the " +
      "periodic drift scan re-derives a lost check",
  },
  {
    rule: "kc-enqueue-via-outbox",
    path: "packages/kernel/src/tools/drift.ts",
    within: "scan",
    reason:
      "the periodic drift scan's own adds: no write owes them, and the next scan period " +
      "re-derives every connector not checked",
  },
  {
    rule: "kc-cache",
    path: "packages/kernel/src/extensions/isolated/network-policy-cache.ts",
    reason:
      "a per-replica map of org network policies bound to that replica's grant epoch, like the " +
      "isolated grant cache: an entry is used only at the fresh epoch it was read at and fails " +
      "closed past grantEpochMaxAgeMs. CacheService is shared and TTL-based, so it cannot follow " +
      "one replica's epoch or keep the 5 s revocation bound",
  },
  {
    rule: "kc-cache",
    path: "packages/kernel/src/runtime/media-cache.ts",
    reason:
      "a per-run in-process LRU of immutable attachment bytes (keyed by etag), dropped with the " +
      "run; not shared state and not a Redis cache",
  },
  {
    rule: "kc-rate-limit",
    path: "packages/kernel/src/extensions/isolated/broker.ts",
    within: "incrementIsolatedKv",
    reason: "the broker delegates the SDK's org-scoped KV counter with a required TTL",
  },
  {
    rule: "kc-rate-limit",
    path: "packages/kernel/src/git/gateway.ts",
    within: "acquireOrgSlot",
    reason:
      "the git gateway's per-org count of open transfers (a concurrency cap released when each " +
      "transfer ends, sandbox git credentials spec §10), not a request rate",
  },
  {
    rule: "kc-rate-limit",
    path: "packages/kernel/src/git/gateway.ts",
    within: "ByteMeter",
    reason:
      "the git gateway's per-run byte total (tools.git.maxBytesPerRun, sandbox git credentials " +
      "spec §5.3), a volume cap, not a request rate",
  },
  {
    rule: "kc-rate-limit",
    path: "packages/kernel/src/channels/supervisor.ts",
    within: "failed",
    reason:
      "the consecutive-failure counter that drives a channel connection's exponential backoff, " +
      "not a rate limit",
  },
  {
    rule: "kc-process",
    path: "packages/kernel/src/app.ts",
    within: "startBuiltKernelApp",
    reason:
      "startBuiltKernelApp is the start half of startKernelApp, the process entry `capybara " +
      "start` runs; it owns the signal handlers, createKernelApp installs none",
  },
  {
    rule: "kc-wiring",
    path: "packages/kernel/src/kernel.module.ts",
    within: "KernelAppOptionsModule",
    what: "the provider `options.overrides`",
    reason:
      "the application's `overrides` are KernelOverride values, `{ provide: <seam token>, " +
      "useValue }`, each checked against KERNEL_OVERRIDE_TOKENS before they are listed: a value, " +
      "never a class, so no second instance of one",
  },
  {
    rule: "kc-worker-only",
    path: "packages/kernel/src/kernel.module.ts",
    within: "KernelAppOptionsModule",
    what: "the provider `options.overrides`",
    reason:
      "the application's `overrides` are KernelOverride values, `{ provide: <seam token>, " +
      "useValue }`, each checked against KERNEL_OVERRIDE_TOKENS before they are listed: a value, " +
      "never a cron or a queue consumer",
  },
  {
    rule: "kc-side-effect-in-tx",
    path: "packages/kernel/src/infra/outbox/outbox.dispatcher.ts",
    within: "claimAndSend",
    reason:
      "Only infra/outbox/outbox.dispatcher.ts calls Redis while holding a PG transaction, and " +
      "only with outbox rows locked (spec §3.3)",
  },
  {
    rule: "kc-ported-header",
    path: "packages/kernel/src/infra/schedule/locked-cron.decorator.ts",
    reason:
      "packages octok's two-layer cron pattern rather than porting one file, so its header names " +
      "the pattern (owner-approved)",
  },
];

export const MESSAGES: Record<KcRule, string> = {
  "kc-transaction":
    "explicit transaction outside infra/database: use @Transactional() with KernelDb (and afterCommit)",
  "kc-lock":
    "hand-rolled lock (pg advisory lock, SET NX or a renewal timer): use LockService / @WithLock",
  "kc-queue":
    "BullMQ queue, worker or scheduler built by hand: use @Processor, BullModule.registerQueue or @LockedCron",
  "kc-wiring":
    "hand wiring: domain classes are @Injectable providers listed in their module, injected with @Inject(Class)",
  "kc-inject":
    "constructor parameter without @Inject(...): esbuild / tsx emit no decorator metadata",
  "kc-decorator-host": "",
  "kc-zod-pipe":
    "per-parameter validation: use a createZodDto class with @ZBody / @ZQuery / @ZParam",
  "kc-facade":
    "the createKernel facade and its Kernel type are gone: build the application with createKernelApp / startKernelApp",
  "kc-late-binding":
    "late binding: inject the provider with @Inject(Class) (forwardRef / ModuleRef only for a listed cycle)",
  "kc-cron":
    "bare scheduler decorator: fixed-period jobs use @LockedCron (try once across replicas)",
  "kc-legacy": "legacy graph name: inject the domain provider instead",
  "kc-config": "config getter closure: inject KernelConfigService and call get()",
  "kc-cache": "ad-hoc cache: use @Cacheable / @CacheEvict (CacheService)",
  "kc-rate-limit":
    "hand-written rate limiter or counter: use @nestjs/throttler (@Throttled) or CredentialThrottler",
  "kc-health":
    "health route outside infra/health: the terminus HealthController owns /healthz and /readyz",
  "kc-logger": "module-level logger: inject KERNEL_LOGGER (KernelLogger)",
  "kc-process":
    "process-wide handler outside infra/lifecycle: only the process entry installs signal handlers and guards",
  "kc-ported-header":
    "a file ported from octok-platform starts with `// Ported from octok-platform <path> (owner-approved, 2026-10-28).`",
  "kc-lock-in-tx": "",
  "kc-side-effect-in-tx": "",
  "kc-enqueue-via-outbox":
    "an owed job is added through OutboxService.add in the transaction that owes it (spec 2026-11-12-transactional-outbox §3)",
  "kc-after-commit-hint": "afterCommit is for hints; owed work goes to the outbox",
  "kc-worker-only":
    "a cron, interval or queue-consumer provider must be provided only by modules that only WorkerModule imports (transitively)",
  "kc-global-fetch":
    "outbound HTTP outside net/: use safeFetch from net/safe-fetch.ts (public addresses, pinned DNS, net.httpsProxy, no redirects)",
};

export const DECORATOR_HOSTS: Record<string, readonly string[]> = {
  Transactional: ["txHost"],
  WithLock: ["lockService"],
  Cacheable: ["cacheService"],
  CacheEvict: ["cacheService"],
  LockedCron: ["lockService", "log"],
  LockedInterval: ["lockService", "log", "config"],
};

export const INJECTED_CLASS_DECORATORS = new Set([
  "Injectable",
  "Controller",
  "Processor",
  "Catch",
  "Module",
]);
export const SCHEDULE_DECORATORS = new Set(["Cron", "Interval", "Timeout"]);
export const TX_PARAM_NAMES = new Set(["trx", "tx"]);
export const LOCK_DECORATORS = new Set(["WithLock", "LockedCron", "LockedInterval"]);
export const BULLMQ_CLASSES = new Set(["Worker", "Queue", "QueueEvents"]);
export const PROCESS_LISTENERS = new Set([
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
]);
export const PROCESS_INSTALLERS = new Set(["installProcessGuards", "handleShutdownSignals"]);
/** Decorators whose first argument is a route path (or prefix). */
export const ROUTE_DECORATORS = new Set(["Get", "Head", "All", "Controller"]);
/** Fastify-style registrations: `app.get(path, handler)`, `app.route({ url })`. */
export const ROUTE_METHODS = new Set(["get", "head", "all", "route"]);
export const PROCESS_SOURCES: ReadonlySet<string> = new Set(["process", "node:process"]);
export const HEALTH_PATH = /^\/?(?:healthz|readyz)$/;
export const SET_NX = /\bset\b[^\n]*\bNX\b/i;
export const PG_ADVISORY = /pg_(?:try_)?advisory/;
/** A transaction-scoped advisory lock and nothing session-level in the same text. */
export const PG_XACT = /pg_advisory_xact_lock/;
/** A name that ends in "queue" (`queue`, `runQueue`, `getQueue`); `queuedIds` is not one. */
export const QUEUE_NAME = /(^|[a-z0-9_])queue$/i;
/** A holder of queues a queue is picked from: `queues.get(name)`, `queues[name]`. */
export const QUEUES_HOLDER = /(^|[a-z0-9_])queues$/i;
/**
 * The kernel's enqueuing facades by the end of their field name: `RunJobs` / `ChannelJobs`
 * (`jobs`), a queue facade, the channel `outbound`, `directorySync`. Any other `.enqueue(` receiver
 * (a stream controller, a mailer) is not a BullMQ add.
 */
export const ENQUEUE_FACADE = /(jobs|queue|outbound|sync)$/i;
export const CANONICAL_HEADER = /^Ported from octok-platform \S.*\(owner-approved, 2026-10-28\)\./;
export const MODULE_LOGGER_FACTORIES = new Set(["createLogger", "createConfiguredLogger", "pino"]);
/** The worker role's module: the root of the modules a cron or a queue consumer may live in. */
export const WORKER_MODULE = "WorkerModule";
export const SCHEDULED_DECORATORS = new Set(["LockedCron", "LockedInterval"]);
export const JOB_DECORATORS = new Set([...SCHEDULED_DECORATORS, "Processor"]);
