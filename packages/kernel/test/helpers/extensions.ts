// biome-ignore-all lint/suspicious/noExplicitAny: test handles over an untyped Kysely

import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
/**
 * The extensions providers over a test's own pool and Redis, for tests that host extensions
 * without a running kernel (unit tests that need a few providers). The host takes the same
 * options the hand-wired host took; they become the config values it reads.
 */

import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  TEST_MASTER_KEY,
} from "@capybara-hq/testing";
import type { Kysely } from "kysely";
import type { core } from "zod";
import { ClientBuilds } from "../../src/client/client-builds.service.js";
import { PACKAGES_MAX_BYTES_DEFAULT } from "../../src/config/schema.js";
import type { KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import {
  type ExtensionDbIdentity,
  extensionDbIdentity,
  extensionDbLoginReader,
} from "../../src/db/extension-db.js";
import { ExtensionBlobs } from "../../src/extensions/blobs.js";
import type { EffectiveConfig, EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import type { ExtensionInstalls } from "../../src/extensions/installs.js";
import { PluginInstallLock } from "../../src/extensions/locks.js";
import { OrgExtensionConfigs } from "../../src/extensions/org-config.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ExtensionRevisionApprovals } from "../../src/extensions/revision-approvals.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { RevisionReviews } from "../../src/extensions/revision-review.js";
import { ReplicaStatusStore } from "../../src/extensions/sources.js";
import type { ExtensionAvailability } from "../../src/extensions/unavailable.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import { KernelEvents } from "../../src/infra/events/kernel-events.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import type { KernelLogger } from "../../src/log.js";
import { OrgNetworkAllowances } from "../../src/orgs/network-allowances.service.js";
import type { StorageService } from "../../src/storage/storage.service.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import { NO_OUTBOX } from "./database.js";
import { handlesFor, orgLockFor } from "./identity.js";

/** `extensionHost.routes` as the schema fills it (a parsed config always has it). */
const ROUTE_DEFAULTS = KernelConfigSchema.parse({
  db: { url: "postgres://u:p@127.0.0.1:1/db" },
  redis: { url: "redis://127.0.0.1:1" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
}).extensionHost.routes;

/** The hand-wired host's options, mapped onto the config the provider reads. */
export interface TestHostOptions {
  registry?: ExtensionRegistry;
  resolveFrom?: string;
  onSecrets?: (values: string[]) => void;
  autoApprove?: boolean;
  status?: ReplicaStatusStore;
  drainMs?: () => number;
  disposeTimeoutMs?: () => number;
  reloadSetupTimeoutMs?: () => number;
  hookTimeoutMs?: () => number;
  installedNames?: () => Promise<string[]>;
  deploymentConfig?: (
    plugin: string,
    fileValue: unknown,
    schema: core.$ZodType | undefined,
  ) => Promise<unknown>;
  /**
   * The effective configs the host's hook dispatcher reads (default: every org follows the
   * platform, so a running instance's config, else not running).
   */
  effectiveConfig?: (orgId: string, plugin: string) => Promise<EffectiveConfig>;
}

/**
 * Prepares a disposable database for hand-built hosts ({@link testHost}): the split database
 * roles, the kernel schema and a ready login for each extension in `names`. An extension without
 * a ready login stays off (the start gate); register a later one with `registerTestExtensionNames`.
 */
export async function prepareHostTestDb(url: string, names: Iterable<string>): Promise<void> {
  await registerTestExtensionNames(names);
  await prepareRlsTestDb(KernelConfigSchema.shape.db.parse({ url, rls: "enforce" }));
}

/** Each extension's dedicated login on a database {@link prepareHostTestDb} prepared. */
export function testExtensionIdentity(db: Kysely<any>, url: string): ExtensionDbIdentity {
  const keyring = createKeyring(Buffer.from(TEST_MASTER_KEY, "base64"), []);
  return extensionDbIdentity({ url }, { rows: extensionDbLoginReader(db), keyring });
}

/** `deps.log` as the kernel logger the host injects (`addSecrets` from `onSecrets`, else a no-op). */
function loggerOf(log: KernelDeps["log"], onSecrets?: (values: string[]) => void): KernelLogger {
  return new Proxy(log as object, {
    get(target, key) {
      if (key === "addSecrets") {
        return (
          onSecrets ??
          ((target as { addSecrets?: unknown }).addSecrets as any)?.bind(target) ??
          (() => {})
        );
      }
      if (key === "redact") {
        return ((target as { redact?: unknown }).redact as any)?.bind(target) ?? ((t: string) => t);
      }
      const v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as KernelLogger;
}

/** An extension host over `deps` (what the hand-wired `testHost(deps, config, opts)` took). */
export function testHost(
  deps: KernelDeps,
  extensionConfig: Record<string, unknown> = {},
  opts: TestHostOptions = {},
): ExtensionHost {
  const h = handlesFor(deps.db);
  const config = {
    extensionFiles: [],
    get: () => ({
      db: { url: deps.dbUrl, connectTimeoutMs: deps.connectTimeoutMs },
      redis: { url: deps.redisUrl },
      roles: deps.runWorkers ? ["api", "worker"] : ["api"],
      http: {},
      extensionConfig,
      extensionPermissions: { autoApprove: opts.autoApprove === true },
      packages: { maxBytes: PACKAGES_MAX_BYTES_DEFAULT },
      extensionHost: {
        dir: "extensions",
        drainSeconds: (opts.drainMs?.() ?? 30_000) / 1000,
        disposeTimeoutSeconds: (opts.disposeTimeoutMs?.() ?? 10_000) / 1000,
        reloadSetupTimeoutSeconds: (opts.reloadSetupTimeoutMs?.() ?? 60_000) / 1000,
        // the schema's own defaults, as a parsed config always has them
        routes: ROUTE_DEFAULTS,
      },
      hooks: { timeoutMs: opts.hookTimeoutMs?.() ?? 5_000 },
      net: { allowInsecureLoopback: false, noProxy: [] },
    }),
  } as unknown as KernelConfigService;
  const installs = {
    installedNames: async () => (opts.installedNames ? opts.installedNames() : []),
    effectiveDeploymentConfig: async (
      plugin: string,
      fileValue: unknown,
      schema: core.$ZodType | undefined,
    ) =>
      opts.deploymentConfig ? opts.deploymentConfig(plugin, fileValue, schema) : (fileValue ?? {}),
  } as unknown as ExtensionInstalls;
  const status =
    opts.status ??
    ({
      write: async () => {},
      note: async () => {},
      heartbeat: async () => {},
      removeAll: async () => {},
    } as unknown as ReplicaStatusStore);
  const registry = opts.registry ?? new ExtensionRegistry();
  const following = async (_orgId: string, plugin: string): Promise<EffectiveConfig> => {
    const inst = registry.current(plugin);
    return inst
      ? { ok: true, config: inst.config, source: "platform" }
      : {
          ok: false,
          issues: [{ path: "", segments: [], message: "the extension is not running" }],
        };
  };
  const effectiveConfig = opts.effectiveConfig ?? following;
  const grants = new ExtensionRevisionGrants(h.db, h.txHost, NO_OUTBOX);
  return new ExtensionHost(
    registry,
    installs,
    status,
    config,
    h.db,
    deps.redis,
    deps.busSubscriber,
    deps.keyring,
    new EmbedTickets(deps.keyring),
    // no share liveness in a hand-built host: share embed tokens never verify
    undefined as never,
    deps.locks as never,
    loggerOf(deps.log, opts.onSecrets),
    {
      ...(opts.resolveFrom !== undefined && { resolveFrom: opts.resolveFrom }),
      [KERNEL_FIXTURE_TRUST]: true,
    },
    { get: effectiveConfig },
    // no ctx.models brokers in a hand-built host: ctx.models calls fail
    undefined as never,
    undefined as never,
    new OrgNetworkAllowances(h.db, h.txHost, orgLockFor(deps.db)),
    // no dial-in relay in a hand-built host: ctx.dialIn calls fail
    undefined as never,
    // no device reports in a hand-built host: ctx.devices calls fail
    undefined as never,
    undefined,
    undefined,
    testExtensionIdentity(deps.db, deps.dbUrl),
    // admission by revision grants, as in the kernel (fixtures are keyed by `declaredRevisionFacts`)
    new ExtensionRevisionApprovals(
      h.db,
      h.txHost,
      grants,
      blobsFor(deps.db, { maxBytes: PACKAGES_MAX_BYTES_DEFAULT }),
      config,
    ),
    undefined,
    new RevisionReviews(
      h.db,
      h.txHost,
      grants,
      { reviewProfile: async () => "not_configured" },
      config,
    ),
  );
}

/** The package store over `db` (object storage only when `storage` is given). */
export function blobsFor(
  db: Kysely<any>,
  o: { maxBytes: number; storage?: StorageService },
): ExtensionBlobs {
  const h = handlesFor(db);
  const storage = o.storage ?? ({ available: false } as unknown as StorageService);
  return new ExtensionBlobs(
    h.db,
    h.txHost,
    storage,
    { get: () => ({ packages: { maxBytes: o.maxBytes } }) } as unknown as KernelConfigService,
    new ClientBuilds(h.db, h.txHost, storage, {
      run: (_key: string, _opts: unknown, fn: () => Promise<unknown>) => fn(),
    } as unknown as LockService),
  );
}

/** This replica's status rows over `db`, with a fixed replica id. */
export function replicaStatusFor(
  db: Kysely<any>,
  replicaId: string,
  redact: (text: string) => string = (t) => t,
): ReplicaStatusStore {
  const s = new ReplicaStatusStore(
    handlesFor(db).db,
    { get: () => ({ http: {} }) } as unknown as KernelConfigService,
    { redact },
  );
  (s as { replicaId: string }).replicaId = replicaId;
  return s;
}

/** Org extension enablement over `db` (its own pool) and `host`. */
export function orgConfigsFor(
  db: Kysely<any>,
  host: ExtensionHost,
  o: { installed?: { name: string; version: string }[] } = {},
): OrgExtensionConfigs {
  const h = handlesFor(db);
  const quiet = { warn() {}, addOrgSecrets() {} } as unknown as KernelLogger;
  return new OrgExtensionConfigs(
    new PluginInstallLock(new XactLock(h.db, h.txHost), h.txHost),
    h.db,
    h.txHost,
    host,
    orgLockFor(db),
    { list: async () => o.installed ?? [] } as unknown as ExtensionInstalls,
    new KernelEvents(quiet),
    // no org copies here: every org runs with the platform's (loaded) config
    {
      get: async (_orgId: string, plugin: string) => ({
        ok: true,
        config: host.current(plugin)?.config,
        source: "platform",
      }),
    } as unknown as EffectiveConfigs,
    // the `installed` extensions are not loaded: disabled on the deployment
    {
      unavailable: async (names: readonly string[]) =>
        new Map(names.map((n) => [n, { status: "disabled", reason: "deployment_disabled" }])),
    } as unknown as ExtensionAvailability,
    // no queue here: the template connector ensure an enable owes is dropped
    { add: async () => true },
    // no invalidation hints from a hand-built service
    { publishAfterCommit: () => undefined },
  );
}
