import { randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS, type DeviceProvider } from "@capybara-hq/plugin-sdk";
import type { Kysely } from "kysely";
import type { PermissionContextV2 } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { PermissionContextRecorder } from "../../src/runtime/permission-context.service.js";
import { type ExecutionClaim, RunExecution } from "../../src/runtime/run-execution.js";
import type { AppliedLimits } from "../../src/sandbox/modes.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { KERNEL_VERSION } from "../../src/version.js";
import { startClaimedRun } from "../helpers/managed-calls.js";
import type { TestKernel } from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

export const ROOTS = { ...DEFAULT_SANDBOX_ROOTS, workspace: "/work" };
export const workspaceFor = (deviceId: string) => `/home/test/.capybara/workspace/${deviceId}`;
/** Every provider method a context read must never reach: each call is recorded and throws. */
const PROVIDER_METHODS = [
  "create",
  "resume",
  "suspend",
  "destroy",
  "exec",
  "readFile",
  "writeFile",
  "stat",
  "list",
  "scan",
  "kill",
  "status",
  "tail",
  "createFileSystem",
  "destroyFileSystem",
];
/** The in-process provider of the fixture's device (an operation-boundary machine runtime). */
export const CONTEXT_PROVIDER = "@context-test";

/**
 * Registers a recording, throwing provider as {@link CONTEXT_PROVIDER} (or `opts.plugin`),
 * replacing the one registered before (restore after).
 */
export function spyProvider(
  k: TestKernel,
  opts: { outsideSandbox?: boolean; plugin?: string; version?: string } = {},
) {
  const plugin = opts.plugin ?? CONTEXT_PROVIDER;
  const providers = k.app.get(DeviceProviders);
  const previous = providers.forDevice(plugin);
  const calls: string[] = [];
  const impl: Record<string, unknown> = {
    declarations: {
      owner: plugin === CONTEXT_PROVIDER,
      privateHosts: plugin === CONTEXT_PROVIDER,
      outsideSandbox: plugin === CONTEXT_PROVIDER && (opts.outsideSandbox ?? true),
      egressAllowlist: plugin !== CONTEXT_PROVIDER,
      hostServices: false,
    },
  };
  for (const name of PROVIDER_METHODS) {
    impl[name] = async () => {
      calls.push(name);
      throw new Error(`a permission context read called provider ${name}`);
    };
  }
  providers.register({
    plugin,
    version: opts.version ?? KERNEL_VERSION,
    impl: impl as unknown as DeviceProvider,
  });
  return {
    calls,
    restore: () => {
      if (previous) providers.register(previous);
    },
  };
}

/** The cloud provider of {@link toCloudDevice}: a recording, throwing spy (readers never probe). */
export const CLOUD_PROVIDER = "@cloud-context-test";
export const CLOUD_VERSION = "cloud-1";

/**
 * Turns the fixture's device into a cloud device of {@link CLOUD_PROVIDER} whose instance runs
 * the limits its effective policy wants (`limits` overrides them). `evidence`: records the
 * kernel-built cloud evidence under the device writer lock, as the lifecycle does after create or
 * resume (B-15). Returns the provider spy (its calls must stay empty: readers never probe).
 */
export async function toCloudDevice(
  k: TestKernel,
  f: { orgId: string; deviceId: string; db: KernelSchemaDb },
  opts: {
    evidence?: boolean;
    limits?: (desired: AppliedLimits) => unknown;
    /** The device's narrowing switch: its desired mode is then `sandbox`. */
    sandboxMode?: boolean;
  } = {},
) {
  const spy = spyProvider(k, { plugin: CLOUD_PROVIDER, version: CLOUD_VERSION });
  // a network-off cloud device: its own allowlist over an org whose allowlist is empty
  await f.db
    .updateTable("orgs")
    .set({ settings: JSON.stringify({ deviceNetwork: { base: "none" } }) })
    .where("id", "=", f.orgId)
    .execute();
  await f.db
    .updateTable("devices")
    .set({
      provider: CLOUD_PROVIDER,
      network_mode: "allowlist",
      network_hosts: "[]",
      ...(opts.sandboxMode && { mode: "sandbox" as const }),
    })
    .where("id", "=", f.deviceId)
    .execute();
  const policy = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionFacts).devicePolicy({ orgId: f.orgId, deviceId: f.deviceId }),
  );
  const desired: AppliedLimits = {
    mode: policy.mode,
    network: { kind: policy.network.kind, hosts: [...policy.network.hosts] },
  };
  await f.db
    .updateTable("device_instances")
    .set({
      provider: CLOUD_PROVIDER,
      handle: JSON.stringify({ id: f.deviceId, roots: ROOTS }),
      permission_roots: opts.evidence ? JSON.stringify(ROOTS) : null,
      instance_limits: JSON.stringify({
        networkGeneration: 0,
        ...(opts.limits ? (opts.limits(desired) as object) : desired),
      }),
    })
    .where("device_id", "=", f.deviceId)
    .execute();
  return { spy, desired };
}

export interface ContextSeed {
  /** Null: no device selected. */
  device?: boolean | undefined;
  missingRoots?: boolean;
  status?: "running" | "suspended" | undefined;
  profile?: "request-approval" | "approve-for-me" | "full-access" | undefined;
  /** Full consent for the current scope (true), for a stale one (false); default true for Full. */
  consent?: boolean | undefined;
  /** The device belongs to another account (the run's actor is not its owner). */
  foreignDevice?: boolean | undefined;
  scheduledRoot?: boolean | undefined;
}

export type ContextFixture = Awaited<ReturnType<typeof seedContext>>;

/**
 * One org, its owner, a root conversation bound to a device of {@link CONTEXT_PROVIDER} (with its
 * committed roots unless `missingRoots` is set) and a claimed run.
 */
export async function seedContext(k: TestKernel, raw: Kysely<unknown>, seed: ContextSeed = {}) {
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const s = await seedConversation(raw as Kysely<any>);
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const db = kernelDb(raw as Kysely<any>);
  await db
    .insertInto("memberships")
    .values({ org_id: s.orgId, account_id: s.accountId, role: "owner" })
    .execute();
  // the org's allowlist is empty: the base authority names no hosts until a grant adds one (the
  // device's runtime cannot enforce the open network, so the sandbox network is the allowlist)
  await db
    .updateTable("orgs")
    .set({ settings: JSON.stringify({ deviceNetwork: { base: "none" } }) })
    .where("id", "=", s.orgId)
    .execute();
  let deviceOwner = s.accountId;
  if (seed.foreignDevice) {
    deviceOwner = randomUUID();
    await db.insertInto("accounts").values({ id: deviceOwner, display_name: "Owner" }).execute();
    await db
      .insertInto("memberships")
      .values({ org_id: s.orgId, account_id: deviceOwner, role: "member" })
      .execute();
  }
  const deviceId = randomUUID();
  const generation = String(1_700_000_000_000 + Math.floor(Math.random() * 1_000_000_000));
  if (seed.device !== false) {
    // readers never call the provider: a throwing one serves the device unless a test spies
    if (!k.app.get(DeviceProviders).forDevice(CONTEXT_PROVIDER)) spyProvider(k);
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: s.orgId,
        owner_kind: "personal",
        owner_account_id: deviceOwner,
        provider: CONTEXT_PROVIDER,
        name: "Laptop",
      })
      .execute();
    const roots = { ...ROOTS, workspace: workspaceFor(deviceId) };
    await db
      .insertInto("device_instances")
      .values({
        device_id: deviceId,
        org_id: s.orgId,
        provider: CONTEXT_PROVIDER,
        status: seed.status ?? "running",
        handle: JSON.stringify({ id: deviceId, roots }),
        permission_roots: seed.missingRoots ? null : JSON.stringify(roots),
        created_at: new Date(Number(generation)),
        fs_status: "ready",
        had_instance: true,
        instance_limits: JSON.stringify({
          networkGeneration: 0,
          mode: "auto",
          network: { kind: "open-public", hosts: [] },
        }),
      })
      .execute();
  }
  let taskId: string | null = null;
  if (seed.scheduledRoot) taskId = await seedTask(db, s);
  await db
    .updateTable("conversations")
    .set({
      device_id: seed.device === false ? null : deviceId,
      permission_profile: seed.profile ?? "request-approval",
      automation_id: taskId,
    })
    .where("id", "=", s.conversationId)
    .execute();
  if (seed.profile === "full-access" && seed.device !== false) {
    const preview = await withOrgScope(s.orgId, () =>
      k.app.get(PermissionFacts).scope(s.orgId, deviceId, null, null),
    );
    await db
      .updateTable("conversations")
      .set({
        permission_consent: JSON.stringify({
          deviceId,
          scopeRevision: seed.consent === false ? "stale-consent" : preview.scopeRevision,
        }),
      })
      .where("id", "=", s.conversationId)
      .execute();
  }
  const run = await startClaimedRun(k, raw, s.conversationId, s.accountId);
  return {
    ...s,
    rootId: s.conversationId,
    deviceId,
    generation,
    taskId,
    db,
    ...run,
  };
}

type Db = KernelSchemaDb;
export async function seedTask(
  db: Db,
  s: { orgId: string; accountId: string; agentId: string },
  grants: string[] = [],
): Promise<string> {
  const taskId = randomUUID();
  await db
    .insertInto("automations")
    .values({
      id: taskId,
      org_id: s.orgId,
      account_id: s.accountId,
      agent_id: s.agentId,
      name: "Nightly",
      prompt: "Check",
      trigger: JSON.stringify({ kind: "cron", cron: "0 3 * * *" }),
      mode: "new",
    })
    .execute();
  for (const host of grants)
    await db
      .insertInto("automation_grants")
      .values({ automation_id: taskId, tool_key: `network:${host}`, spec_hash: "h" })
      .execute();
  return taskId;
}

/** An automation run of `taskId` (not a trial): its id goes on the run it serves. */
export async function seedTaskRun(db: Db, orgId: string, taskId: string): Promise<string> {
  const id = randomUUID();
  const tick = new Date();
  await db
    .insertInto("automation_runs")
    .values({
      id,
      automation_id: taskId,
      org_id: orgId,
      scheduled_for: tick,
      trigger_key: tick.toISOString(),
    })
    .execute();
  return id;
}

export { startClaimedRun as startRun };

export const inputOf = (f: {
  orgId: string;
  accountId: string;
  claim: ExecutionClaim;
}): { orgId: string; conversationId: string; runId: string; accountId: string } => ({
  orgId: f.orgId,
  conversationId: f.claim.conversationId,
  runId: f.claim.runId,
  accountId: f.accountId,
});

/** `record` under the real inherited run fence of `claim`. */
export function recordUnder(
  k: TestKernel,
  claim: ExecutionClaim,
  input: { orgId: string; conversationId: string; runId: string; accountId: string },
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  return k.app.get(RunExecution).withClaim(
    claim,
    () => true,
    () => k.app.get(PermissionContextRecorder).record(input, signal),
  );
}

export async function contexts(
  raw: Kysely<unknown>,
  conversationId: string,
): Promise<{ seq: number; runId: string | null; payload: PermissionContextV2; idemKey: string }[]> {
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const rows = await kernelDb(raw as Kysely<any>)
    .selectFrom("conversation_events")
    .select(["seq", "run_id", "payload", "idem_key"])
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "permission_context")
    .orderBy("seq")
    .execute();
  return rows.map((r) => ({
    seq: Number(r.seq),
    runId: r.run_id,
    payload: r.payload as PermissionContextV2,
    idemKey: r.idem_key ?? "",
  }));
}
