import { randomUUID } from "node:crypto";
import {
  deviceExecTag,
  type Logger,
  type OperationRules,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { type Kysely, sql } from "kysely";
import type { KernelConfig } from "../../src/config/schema.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { DeviceAccess } from "../../src/devices/access.js";
import type { DeviceProviderSelection } from "../../src/devices/device-provider-selection.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import type { KernelLogger } from "../../src/log.js";
import { DeviceReports } from "../../src/sandbox/device-reports.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import type { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import {
  type OperationIntent,
  operationIdFor,
  type SandboxOperationIntents,
} from "../../src/sandbox/operation-intents.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import type { DeviceProviderEntry, DeviceProviders } from "../../src/sandbox/providers.js";
import {
  type HeldProvider,
  type OperationSessionInvocation,
  SandboxService,
  type SandboxUseInfo,
} from "../../src/sandbox/sandbox.service.js";
import type { SandboxUseContext } from "../../src/sandbox/use-context.js";
import { ceilingWritesOver, handlesFor, instanceWritesFor } from "./identity.js";

/** A kernel logger over a test's partial logger (the missing levels are dropped). */
function kernelLog(log: Partial<Pick<Logger, "info" | "warn" | "error">>): KernelLogger {
  return { debug() {}, info() {}, warn() {}, error() {}, ...log } as unknown as KernelLogger;
}

/**
 * A `KernelDb` over a test's own schema view (`kernelDb(raw)`): the query methods resolve to it
 * (for read-only dependencies).
 */
function kernelDbOver(db: KernelSchemaDb): KernelDb {
  return Object.create(KernelDb.prototype, { db: { value: db } }) as KernelDb;
}

/** What a test builds a {@link SandboxLeases} from (the old constructor's deps). */
export interface SandboxLeasesTestDeps {
  redis: Redis;
  log: Partial<Pick<Logger, "warn">>;
  ttlMs?: number;
  pollMs?: number;
  pathTtlMs?: number;
}

/** {@link SandboxLeases} (or a test subclass) over `d.redis`, with its tunables set. */
export function sandboxLeasesFor(
  d: SandboxLeasesTestDeps,
  Cls: typeof SandboxLeases = SandboxLeases,
): SandboxLeases {
  const log = kernelLog(d.log);
  return new Cls(new LockService(d.redis, log), d.redis, log, {
    ...(d.ttlMs !== undefined && { ttlMs: d.ttlMs }),
    ...(d.pollMs !== undefined && { pollMs: d.pollMs }),
    ...(d.pathTtlMs !== undefined && { pathTtlMs: d.pathTtlMs }),
  });
}

/** What a test builds a {@link SandboxService} from (the old constructor's deps). */
export interface SandboxServiceDeps {
  db: KernelSchemaDb;
  redis: Redis;
  /**
   * The loaded `device-provider@2` extensions, read at every call (a device resolves to the one
   * named like its `devices.provider`; the sweeps go over each); none when omitted.
   */
  providers?: () => readonly DeviceProviderEntry[];
  /** Kernel-internal providers (`@local`), found by name before any extension. */
  internal?: DeviceProviderEntry[];
  /**
   * The plugin names on in an org, read at every use (default: every loaded one, in every org).
   * An internal provider is on wherever it is registered, as in `DeviceProviderSelection`.
   */
  onInOrg?: (orgId: string) => readonly string[];
  config: () => Pick<KernelConfig, "sandbox" | "devices">;
  log: Partial<Pick<Logger, "info" | "warn" | "error">>;
  /** Lease poll interval (ms), default 100. */
  lockPollMs?: number;
  /** Lease TTL (ms), default 60 s. */
  lockTtlMs?: number;
  /** The leases (default: {@link sandboxLeasesFor} over `redis` with the two values above). */
  leases?: SandboxLeases;
  /**
   * The operation intents the takeover and resume cleanup use (B-1; default: no intents, every
   * revocation a no-op, nothing owed).
   */
  operationIntents?: Partial<SandboxOperationIntents>;
  /** The stored device reports (default: {@link deviceReportsFor} over `db` and `redis`). */
  reports?: Pick<DeviceReports, "refresh">;
}

/**
 * {@link DeviceReports} over a test's own database and Redis; `providers` are what `changed` finds
 * a calling provider among (none when omitted).
 */
export function deviceReportsFor(
  db: KernelSchemaDb,
  redis: Redis,
  log: Partial<Pick<Logger, "warn">> = {},
  timeoutMs?: number,
  loaded: () => readonly DeviceProviderEntry[] = () => [],
): DeviceReports {
  const h = handlesFor(db);
  const kl = kernelLog(log);
  const providers = { forDevice: (plugin: string) => loaded().find((p) => p.plugin === plugin) };
  return new DeviceReports(
    h.db,
    h.txHost,
    new LockService(redis, kl),
    kl,
    ceilingWritesOver(h),
    { ...providers, isolatedReport: () => undefined },
    sandboxLeasesFor({ redis, log }),
    {
      get: () => {
        throw new Error("Unexpected isolated report");
      },
    },
    timeoutMs,
  );
}

/** A {@link SandboxService} over a test's own database, Redis and provider. */
export function sandboxServiceFor(d: SandboxServiceDeps): SandboxService {
  const leases =
    d.leases ??
    sandboxLeasesFor({
      redis: d.redis,
      log: d.log,
      ...(d.lockTtlMs !== undefined && { ttlMs: d.lockTtlMs }),
      ...(d.lockPollMs !== undefined && { pollMs: d.lockPollMs }),
    });
  const db = kernelDbOver(d.db);
  const loaded = () => [...(d.providers?.() ?? [])];
  const providers: Pick<DeviceProviders, "forDevice" | "loaded" | "all"> = {
    forDevice: (plugin) =>
      plugin === null
        ? undefined
        : (d.internal?.find((e) => e.plugin === plugin) ??
          loaded().find((e) => e.plugin === plugin)),
    loaded,
    all: () => [...loaded(), ...(d.internal ?? [])],
  };
  const selection: Pick<DeviceProviderSelection, "isOnInOrg"> = {
    isOnInOrg: async (orgId, plugin) =>
      d.internal?.some((e) => e.plugin === plugin)
        ? true
        : loaded().some((e) => e.plugin === plugin) &&
          (d.onInOrg === undefined || d.onInOrg(orgId).includes(plugin)),
  };
  const config: Pick<KernelConfigService, "get" | "fieldSource"> = {
    get: () => d.config() as KernelConfig,
    fieldSource: (path: string) =>
      (path === "devices.network.mode" && d.config().devices?.network?.mode !== undefined) ||
      (path === "devices.network.hosts" && d.config().devices?.network?.hosts !== undefined)
        ? ("file" as const)
        : undefined,
  };
  return new SandboxService(
    handlesFor(d.db).db,
    handlesFor(d.db).txHost,
    d.redis,
    leases,
    providers,
    selection,
    config,
    kernelLog(d.log),
    new PermissionFacts(db, config, providers, new DeviceAccess(db, selection)),
    {
      oweHolderRevocations: async () => {},
      revokeHolders: async () => {},
      revokeIncarnation: async () => {},
      owedRevocations: async () => [],
      recordDestruction: async () => {},
      acknowledgeRevocation: async () => {},
      ...admittingIntents(),
      ...d.operationIntents,
    } as unknown as SandboxOperationIntents,
    {} as SandboxOperationAuthority,
    instanceWritesFor(d.db),
    d.reports ?? deviceReportsFor(d.db, d.redis, d.log, undefined, d.providers),
  );
}

/**
 * Inserts a personal device of `provider` (default `device-fake`) in `orgId`, owned by
 * `accountId` (default: the org's creator); returns its id. An extension provider is switched on
 * in the org; an in-process one (an `@…` name) needs no switch.
 */
export async function seedDevice(
  // biome-ignore lint/suspicious/noExplicitAny: test databases have no schema types
  raw: Kysely<any>,
  orgId: string,
  accountId?: string,
  provider = "device-fake",
): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, provider)
    SELECT ${id}, o.id, 'personal', COALESCE(${accountId ?? null}::text, o.created_by), ${provider}
    FROM capybara.orgs o WHERE o.id = ${orgId}`.execute(raw);
  // a device is used only while its provider is on in its org: switch it on there
  if (!provider.startsWith("@")) await enableFakeProvider(raw, orgId, provider);
  return id;
}

/**
 * Switches the fake device provider (`device-fake`, or `plugin`) on in `orgId`: a device can be
 * used only while its provider is on in its org. Harmless for a kernel that did not load it.
 */
export async function enableFakeProvider(
  // biome-ignore lint/suspicious/noExplicitAny: test databases have no schema types
  raw: Kysely<any>,
  orgId: string,
  plugin = "device-fake",
): Promise<void> {
  await sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
    VALUES ('extension', ${plugin}, ${orgId}, true)
    ON CONFLICT (kind, component_id, org_id) DO UPDATE SET enabled = true`.execute(raw);
}

/**
 * The write roots of a {@link testOperationInvocation}'s admitted scope (default: the instance's
 * workspace and temporary directory, free mode).
 */
export const TEST_OPERATION_WRITE_ROOTS: readonly string[] = ["/workspace", "/tmp"];

/** Lifecycle tests exercise real publication checks without a run or intent journal. */
export function admittingIntents(): Partial<SandboxOperationIntents> {
  const rules: OperationRules = { writeRoots: "instance", publicNetwork: "open", privateHosts: [] };
  return {
    needsReplacement: async () => false,
    readRules: async (_ctx, _i, _method, _signal, verify) => verify(rules),
    begin: async (_ctx, i, instance) => ({
      fresh: true,
      row: {
        operation_id: operationIdFor(i),
        execution_id: i.claim.executionId,
        state: "dispatching",
        deadline: new Date(i.deadlineMs),
        tag: deviceExecTag(Date.now(), randomUUID()),
        rules: await instance.verifyPublication(rules),
      } as OperationIntent,
    }),
    settle: async () => {},
    unknown: async () => {},
    abandon: async () => {},
    acknowledgeBackground: async () => {},
  };
}

/**
 * A managed invocation for a use of `ctx` outside any run loop (a service-level test): a fresh
 * claim of a made-up run of the holder conversation (its own root), a fresh call id and a
 * deadline one minute out. Only {@link admittingIntents} accepts it; on a real kernel use
 * `startClaimedRun` and `recordCallStarted` (`managed-calls.ts`).
 */
export function testOperationInvocation(ctx: SandboxUseContext): OperationSessionInvocation {
  return {
    claim: {
      runId: randomUUID(),
      conversationId: ctx.holderConversationId,
      orgId: ctx.orgId,
      rootId: ctx.holderConversationId,
      executionId: randomUUID(),
    },
    callId: randomUUID(),
    deadlineMs: Date.now() + 60_000,
  };
}

/**
 * Uses the device of `ctx` once on the managed route (`SandboxService.withOperations` with a
 * {@link testOperationInvocation}): what a tool call does, minus the device context record. The
 * service must admit the invocation ({@link sandboxServiceFor}'s default intents do).
 */
export function managedUse<T>(
  s: SandboxService,
  ctx: SandboxUseContext,
  fn: (h: SandboxHandle, p: HeldProvider, info: SandboxUseInfo, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return s.withOperations(ctx, testOperationInvocation(ctx), fn, signal);
}
