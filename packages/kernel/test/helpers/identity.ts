// biome-ignore-all lint/suspicious/noExplicitAny: test handles over an untyped Kysely
import { EventLog } from "../../src/conversations/event-log.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionInstanceWrites } from "../../src/sandbox/permission-instance-writes.js";
import { PermissionTransitions } from "../../src/sandbox/permission-transitions.js";
/**
 * The identity / orgs / admin providers over a test's own Kysely, for tests without a running
 * kernel (unit tests that need a few providers). Every service built for
 * the same `db` shares one set of database handles, so their transactions see each other.
 */

import { IDENTITY_SOURCE_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { getQueueToken } from "@nestjs/bullmq";
import type { Kysely } from "kysely";
import { SetupService } from "../../src/admin/setup.service.js";
import type { KernelConfig } from "../../src/config/schema.js";
import type { Keyring } from "../../src/ctx/secrets.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { EvalBudget } from "../../src/evals/budget.js";
import { CapabilityAvailability } from "../../src/extensions/capability-availability.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { InflightTracker } from "../../src/extensions/inflight.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { ExternalIdentities } from "../../src/identity/external.js";
import { ExternalIdentityLock } from "../../src/identity/external-identity-lock.js";
import { LoginSourcesService } from "../../src/identity/login-sources.js";
import { SessionService } from "../../src/identity/sessions.js";
import { SettingsService } from "../../src/identity/settings.js";
import type { SuperAdminLock } from "../../src/identity/super-admin.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KernelEvents } from "../../src/infra/events/kernel-events.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_ROOT_LOGGER, REDIS } from "../../src/infra/tokens.js";
import { createLogger, type KernelLogger } from "../../src/log.js";
import { DirectorySync } from "../../src/orgs/directory-sync.js";
import { DirectorySyncStates } from "../../src/orgs/directory-sync-state.js";
import { InvitationsService } from "../../src/orgs/invitations.service.js";
import { MembersService } from "../../src/orgs/members.service.js";
import { Offboarding, type OffboardingRunControl } from "../../src/orgs/offboarding.js";
import { OrgLock } from "../../src/orgs/org-lock.js";
import { OrgsService } from "../../src/orgs/orgs.service.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import type { PushOwed } from "../../src/push/push-owed.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import type { ApprovalsService } from "../../src/tools/approvals.service.js";
import { type Credentials, clearAccountCredentials } from "../../src/tools/credentials.js";
import type { QuestionsService } from "../../src/tools/questions.service.js";

import { type DatabaseHandles, databaseHandles } from "./database.js";

/**
 * The push owed seam of a hand-built {@link EventLog}: owes nothing, as the kernel does while no
 * push provider is loaded.
 */
export const NO_PUSH: Pick<PushOwed, "oweIn"> = { oweIn: async () => {} };

const quiet = createLogger("error", { write: () => {} });
const handles = new WeakMap<object, DatabaseHandles>();

/** The database handles of `db` (one set per Kysely object). */
export function handlesFor(db: Kysely<any>): DatabaseHandles {
  let h = handles.get(db);
  if (!h) {
    h = databaseHandles(db, quiet);
    handles.set(db, h);
  }
  return h;
}

/**
 * The `capybara` view of `db` (the kernel-schema Kysely the tests query with). It maps to `db`'s
 * handles, so the providers built for the view share their `TransactionHost` with those built for
 * `db`. Its `transaction()` is a plain Kysely transaction: code that must join it runs inside
 * `handlesFor(db).txHost.run(...)` instead.
 */
export function legacyDbFor(db: Kysely<any>): KernelSchemaDb {
  const h = handlesFor(db);
  const view = kernelDb(db);
  handles.set(view, h);
  return view;
}

/** A config holder for providers that read a few config values. */
export function configOf(cfg: unknown): Pick<KernelConfigService, "get"> {
  return { get: () => cfg as never };
}

export function accountsFor(db: Kysely<any>): AccountsService {
  const h = handlesFor(db);
  return new AccountsService(
    h.db,
    h.txHost,
    h.adminLock,
    h.setupLock,
    ceilingWritesFor(db),
    { publish: async () => {} },
    new OutboxService(h.txHost, h.db, async () => {}),
  );
}

export function orgLockFor(db: Kysely<any>): OrgLock {
  const h = handlesFor(db);
  return new OrgLock(h.db, h.xactLock, h.txHost);
}

export function adminLockFor(db: Kysely<any>): SuperAdminLock {
  return handlesFor(db).adminLock;
}

export function apiTokensFor(db: Kysely<any>): ApiTokenService {
  const h = handlesFor(db);
  return new ApiTokenService(h.db, h.txHost, orgLockFor(db));
}

export function settingsFor(
  db: Kysely<any>,
  log: Pick<KernelLogger, "warn"> = quiet,
  sandboxMaxima: { maxCpu: number; maxMemoryMb: number } = { maxCpu: 64, maxMemoryMb: 262_144 },
): SettingsService {
  const h = handlesFor(db);
  // no startup config sets the auto-mode switch, the attribution or the sharing switches: the
  // stored choice decides
  const config = {
    get: () =>
      ({
        devices: {},
        attribution: {},
        platform: {},
        sharing: {},
        sandbox: { limits: sandboxMaxima },
      }) as unknown as KernelConfig,
    fieldSource: () => undefined,
  };
  return new SettingsService(h.db, h.txHost, adminLockFor(db), log, config, ceilingWritesFor(db), {
    assertCurrent: async () => {},
  });
}

export function orgsFor(
  db: Kysely<any>,
  settings: SettingsService = settingsFor(db),
  tokens: ApiTokenService = apiTokensFor(db),
  events: KernelEvents = new KernelEvents(quiet),
): OrgsService {
  const h = handlesFor(db);
  return new OrgsService(
    h.db,
    new OutboxService(h.txHost, h.db, async () => {}),
    h.txHost,
    settings,
    tokens,
    orgLockFor(db),
    events,
    new EvalBudget(h.db, h.txHost),
    new XactLock(h.db, h.txHost),
    // no worker in these tests: the new org's plugin scope sync is not enqueued
    { enqueueOrg: async () => {} },
    // no catalog here: what a deleted org owns is covered by test/orgs/org-delete-owned.test.ts
    { onOrgDeleted: async () => ({ transferred: 0, removed: 0 }) },
    // no worker here: lifecycle hook deliveries are covered by test/extensions/lifecycle-hooks*
    { recordIn: async () => [] },
    ceilingWritesFor(db),
    {
      enqueue: async (kind) => ({
        id: "fixture-erasure",
        kind,
        stage: "pending",
        blockedReason: null,
        scopeBoundaries: [],
        dueAt: new Date(),
        completedAt: null,
      }),
    },
    { erasureIdentity: () => null },
    // no invalidation hints from a hand-built service
    { publishAfterCommit: () => undefined },
  );
}

export function setupFor(
  db: Kysely<any>,
  accounts: AccountsService = accountsFor(db),
  orgs: OrgsService = orgsFor(db),
): SetupService {
  const h = handlesFor(db);
  return new SetupService(h.db, h.txHost, h.setupLock, accounts, orgs);
}

export function sessionsFor(
  db: Kysely<any>,
  redis: ConstructorParameters<typeof SessionService>[3],
  keyring: Keyring,
  opts: { accessTtlSeconds: number; refreshTtlDays: number },
): SessionService {
  const h = handlesFor(db);
  return new SessionService(
    h.db,
    h.txHost,
    accountsFor(db),
    redis,
    keyring,
    configOf({
      auth: {
        accessTokenTtlSeconds: opts.accessTtlSeconds,
        refreshTokenTtlDays: opts.refreshTtlDays,
      },
    }),
  );
}

/**
 * The external identities over `db`, trust read from the stored login sources (seed them with
 * `seedLoginSources`); `lark` and `slack` count as loaded identity sources ({@link loginSourcesFor}).
 */
export function externalFor(db: Kysely<any>): ExternalIdentities {
  const h = handlesFor(db);
  return new ExternalIdentities(
    h.db,
    h.txHost,
    new ExternalIdentityLock(h.xactLock, h.txHost),
    loginSourcesFor(db),
  );
}

/**
 * The login sources service over `db`. The extensions named in `loaded` count as loaded
 * identity sources declaring no tenant (trust needs a loaded source); nothing else is loaded.
 */
export function loginSourcesFor(
  db: Kysely<any>,
  loaded: readonly string[] = ["lark", "slack"],
): LoginSourcesService {
  const h = handlesFor(db);
  const impl = { label: { zh: "测试", en: "Test" } };
  return new LoginSourcesService(
    h.db,
    h.txHost,
    {
      list: (point) =>
        point === "identity-source"
          ? loaded.map((plugin) => ({
              plugin,
              capability: IDENTITY_SOURCE_EXTENSION_POINT,
              impl,
              version: "0.1.0",
              configHash: "",
              inflight: new InflightTracker(plugin),
            }))
          : [],
      current: () => undefined,
      declared: () => new Map(),
    },
    {
      get: () => {
        throw new Error("no kernel config in this test");
      },
    },
    quiet,
  );
}

const noWaits = {
  pendingConversationsFor: async () => [],
  cancelPendingFor: async () => ({ records: [], seqs: new Map() }),
};
const noRuns: OffboardingRunControl = {
  abortWaiting: async () => false,
  abortIfOrphaned: async () => false,
  abortQueued: async () => false,
  requestAbort: async () => {},
};

/** What offboarding reads besides the database: the outbox, run control and the tools services. */
export type OffboardingTestDeps = {
  /** Receives the owed run stops and device destroys (dropped by default). */
  outbox?: Pick<OutboxService, "add">;
  eventLog?: ConstructorParameters<typeof Offboarding>[4];
  /** Stops a run in the `run-stop` job (none by default). */
  offboardRuns?: OffboardingRunControl;
  credentials?: Pick<Credentials, "clearAccount">;
  approvals?: Pick<ApprovalsService, "pendingConversationsFor" | "cancelPendingFor">;
  questions?: Pick<QuestionsService, "pendingConversationsFor" | "cancelPendingFor">;
};

/**
 * Offboarding over `db`. Without `deps` it only touches the database (deletes credentials, revokes
 * sessions and tokens, reassigns agents); it cancels no approval or question and stops no run.
 */
export function testOffboarding(
  db: Kysely<any>,
  deps: OffboardingTestDeps = {},
  opts: {
    sessions?: ConstructorParameters<typeof Offboarding>[2];
    registry?: ExtensionRegistry;
    log?: Pick<KernelLogger, "warn">;
  } = {},
): Offboarding {
  const h = handlesFor(db);
  const { credentials, approvals, questions, eventLog, offboardRuns, outbox } = deps;
  return new Offboarding(
    h.db,
    h.txHost,
    opts.sessions ?? { markRevoked: async () => {} },
    opts.registry ?? new ExtensionRegistry(),
    eventLog ?? { notify: async () => {}, publishChanged: async () => {} },
    outbox ?? { add: async () => true },
    offboardRuns ?? noRuns,
    credentials ?? {
      clearAccount: (orgId, accountId) => clearAccountCredentials(h.db.db, orgId, accountId),
    },
    approvals ?? noWaits,
    questions ?? noWaits,
    // no worker here: lifecycle hook deliveries are covered by test/extensions/lifecycle-hooks*
    { recordIn: async () => [] },
    (opts.log ?? quiet) as KernelLogger,
    ceilingWritesFor(db),
    orgLockFor(db),
    // no invalidation hints from a hand-built service
    { publishAfterCommit: () => undefined },
  );
}

export function membersFor(
  db: Kysely<any>,
  offboarding: Offboarding = testOffboarding(db),
): MembersService {
  const h = handlesFor(db);
  return new MembersService(h.db, h.txHost, orgLockFor(db), offboarding);
}

export function invitationsFor(
  db: Kysely<any>,
  accounts: AccountsService = accountsFor(db),
  members: MembersService = membersFor(db),
): InvitationsService {
  const h = handlesFor(db);
  return new InvitationsService(h.db, h.txHost, accounts, members, orgLockFor(db));
}

/** Runs `fn` in a transaction of `db`'s handles (for `mandatory` methods). */
export function inTransaction<T>(db: Kysely<any>, fn: () => Promise<T>): Promise<T> {
  return handlesFor(db).txHost.run(fn);
}

export function orgSettingsFor(
  db: Kysely<any>,
  config: () => unknown,
  /** The `device-provider@2` extensions on in every org (what `deviceDefaultProvider` accepts). */
  deviceProviders: string[] = [],
): OrgSettingsService {
  const h = handlesFor(db);
  return new OrgSettingsService(
    h.db,
    h.txHost,
    orgLockFor(db),
    {
      // no test config sets the sharing switches unless it says so
      get: () =>
        ({ sharing: {}, runtime: { memberRunConcurrency: 0 }, ...(config() as object) }) as never,
      // a field the test's config sets reads as set in the config file (it wins over PG)
      fieldSource: (path: string) =>
        path
          .split(".")
          .reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], config()) ===
        undefined
          ? undefined
          : "file",
    },
    ceilingWritesFor(db),
    new PermissionAuthorityLock(h.db, h.txHost, new XactLock(h.db, h.txHost)),
    // Standalone service fixtures do not start a kernel or publish a config.
    { assertCurrent: async () => {} },
    undefined,
    {
      get: () => ({
        provisioningFor: async () =>
          deviceProviders.map((plugin) => ({ entry: { plugin } as never, paused: false })),
      }),
    },
  );
}

/** Runs `fn` in a transaction of a running kernel (for its `mandatory` providers). */
export function kernelTransaction<T>(
  k: { app: { get(c: unknown): unknown } },
  fn: () => Promise<T>,
): Promise<T> {
  return (k.app.get(TransactionHost) as TransactionHost).run(fn);
}

/** Enter the fixture org before opening a transaction for direct service calls. */
export function orgKernelTransaction<T>(
  k: Parameters<typeof kernelTransaction>[0],
  orgId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withOrgScope(orgId, () => kernelTransaction(k, fn));
}

/**
 * A `DirectorySync` over a running kernel's providers, with test overrides (its own Redis client,
 * org extension configs, offboarding, queue, lock service or sync state writer).
 */
export function directorySyncFor(
  k: { app: { get(c: unknown): unknown } },
  o: {
    redis?: ConstructorParameters<typeof DirectorySync>[2];
    orgExtensionConfigs?: ConstructorParameters<typeof DirectorySync>[4];
    offboarding?: ConstructorParameters<typeof DirectorySync>[7];
    queue?: ConstructorParameters<typeof DirectorySync>[9];
    lockService?: ConstructorParameters<typeof DirectorySync>[10];
    states?: ConstructorParameters<typeof DirectorySync>[12];
  } = {},
): DirectorySync {
  const get = <T>(c: unknown) => k.app.get(c) as T;
  return new DirectorySync(
    get(KernelDb),
    get(TransactionHost),
    o.redis ?? get(REDIS),
    get(ExtensionRegistry),
    o.orgExtensionConfigs ?? get(OrgExtensionConfigs),
    get(EffectiveConfigs),
    get(ExternalIdentities),
    o.offboarding ?? get(Offboarding),
    get(OrgLock),
    o.queue ?? get(getQueueToken(MAINTENANCE_QUEUE_NAME)),
    o.lockService ?? get(LockService),
    get(KERNEL_ROOT_LOGGER),
    o.states ?? get(DirectorySyncStates),
    get(CapabilityAvailability),
  );
}

export function ceilingWritesFor(db: Kysely<any>): PermissionCeilingWrites {
  return ceilingWritesOver(handlesFor(db));
}
export function ceilingWritesOver(
  h: Pick<DatabaseHandles, "db" | "txHost">,
): PermissionCeilingWrites {
  const lock = new PermissionAuthorityLock(h.db, h.txHost, new XactLock(h.db, h.txHost));
  const outbox = new OutboxService(h.txHost, h.db, async () => {});
  const events = new EventLog(h.db, { publish: async () => {} }, quiet, outbox, h.txHost, NO_PUSH);
  return new PermissionCeilingWrites(
    new PermissionTransitions(h.db, h.txHost, lock, events, outbox, {
      publishAfterCommit: () => undefined,
    }),
    h.db,
    h.txHost,
    lock,
    new PermissionAuthorityEpochStore(h.db, h.txHost, lock),
    new OutboxService(h.txHost, h.db, async () => {}),
    { get: () => ({}) as never, fieldSource: () => undefined },
  );
}

export function instanceWritesFor(db: Kysely<any>): PermissionInstanceWrites {
  const h = handlesFor(db);
  return new PermissionInstanceWrites(h.db, h.txHost, ceilingWritesOver(h));
}
