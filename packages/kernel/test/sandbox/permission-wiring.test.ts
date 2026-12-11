import { randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import { MODULE_METADATA } from "@nestjs/common/constants.js";
import { ModulesContainer } from "@nestjs/core";
import type { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { BackgroundTaskStopper } from "../../src/background/stop.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { ConversationsModule } from "../../src/conversations/conversations.module.js";
import { PermissionProfileStore } from "../../src/conversations/permission-profile-store.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DevicesModule } from "../../src/devices/devices.module.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { NetworkGrants } from "../../src/sandbox/network-grants.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { OperationAuthorityModule } from "../../src/sandbox/operation-authority.module.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxModule } from "../../src/sandbox/sandbox.module.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor } from "../helpers/identity.js";
import { seedCloudEvidence, seedInstalledEvidence } from "../helpers/installed-evidence.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import { enableModelProviders, startKernel, type TestKernel } from "../helpers/runs.js";
import { fileScopeOf, networkScopeOf } from "../helpers/scopes.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let redis: Redis;
let accounts: AccountsService;
let members: MembersService;
let owner: Account;

const PW = "correct horse battery";

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      // API-only app: worker execution must not race the HTTP assertions.
      roles: ["api"],
      ...MODEL_PLUGINS_CONFIG,
    }),
    { env: {}, logger: createLogger("error", { write: () => {} }) },
  );
  raw = createDb(pgc.url, 5);
  const db = kernelDb(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
  members = testMembers(db);
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  await redis.flushdb();
  owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
});

type Req = ReturnType<typeof asUser>;

async function session(login: string): Promise<Req> {
  const req = asUser(k.http, cookieJar());
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return req;
}

async function createOrg(req: Req): Promise<string> {
  const res = await req({
    method: "POST",
    url: "/api/v1/orgs",
    payload: { name: `Acme-${randomUUID()}` },
  });
  expect(res.statusCode).toBe(201);
  const orgId = (res.json() as { org: { id: string } }).org.id;
  await enableModelProviders(k, orgId);
  return orgId;
}

async function memberSession(orgId: string, login: string, role: "admin" | "member" | "guest") {
  const a = await accounts.createLocal({ login, password: PW, displayName: login });
  await members.add(orgId, a.id, role, owner.id);
  return { account: a, req: await session(login) };
}

const definition = {
  name: "Helper",
  instructions: "Be helpful.",
  model: { provider: "model-fake", model: "fake-1" },
};

async function createAgent(req: Req, orgId: string, visibility = "org"): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: { definition, visibility },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

type ConvJson = { id: string; agentId: string; accountId: string; lastSeq: number };

async function createConv(req: Req, orgId: string, agentId: string): Promise<ConvJson> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations`,
    payload: { agentId },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { conversation: ConvJson }).conversation;
}

/**
 * A device of the in-process `@permission-test` provider with a signed-in machine: every provider
 * operation throws, so a read-only permission API that reaches the provider fails the test.
 */
async function localDevice(orgId: string, name = "Laptop") {
  const neverProbe = async () => {
    throw new Error("Read-only permission API attempted a provider operation");
  };
  const impl = Object.fromEntries(
    [
      "createFileSystem",
      "destroyFileSystem",
      "destroyFileSystemByName",
      "create",
      "resume",
      "suspend",
      "destroy",
      "destroyByName",
      "killAll",
      "killTagged",
      "exec",
      "readFile",
      "writeFile",
      "stat",
      "list",
      "scan",
      "operation",
      "revokeOperation",
      "permissionSupport",
    ].map((method) => [method, neverProbe]),
  );
  k.app.get(DeviceProviders).register({
    plugin: "@permission-test",
    version: KERNEL_VERSION,
    impl: { ...impl, concurrentExec: true, networkAllowlist: true } as unknown as DeviceProvider,
  });
  const db = kernelDb(raw);
  const id = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: owner.id,
      provider: "@permission-test",
      name,
    })
    .execute();
  await db
    .insertInto("device_machines")
    .values({
      org_id: orgId,
      device_id: id,
      account_id: owner.id,
      credential_hash: randomUUID(),
      name: "Laptop",
      os: "darwin",
      arch: "arm64",
    })
    .execute();
  return id;
}

const managedPaths = (deviceId: string, workspace: string) => ({
  permissionContextVersion: 1,
  deviceId,
  roots: { ...DEFAULT_SANDBOX_ROOTS, workspace },
  workingRoot: workspace,
});

describe("permission reader behavior", () => {
  it("resolves one registry, grant store and authority from an acyclic lower module graph", () => {
    const modules = k.app.get(ModulesContainer);
    for (const token of [
      DeviceProviders,
      NetworkGrants,
      SandboxOperationAuthority,
      PermissionFacts,
      PermissionProfileStore,
      PermissionAuthorityLock,
      PermissionAuthorityEpochStore,
    ]) {
      const instances = [...modules.values()].flatMap((m) => {
        const provider = m.providers.get(token);
        return provider ? [provider.instance] : [];
      });
      expect(instances).toHaveLength(1);
      expect(instances[0]).toBe(k.app.get(token));
    }
    const visited = new Set<unknown>();
    const walk = (module: object) => {
      if (visited.has(module)) return;
      visited.add(module);
      expect([SandboxModule, DevicesModule, ConversationsModule]).not.toContain(module);
      for (const child of Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) ?? []) walk(child);
    };
    walk(OperationAuthorityModule);
  });
  it("keeps profile views, authority roots and hashes aligned without lifecycle calls", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const root = await createConv(req, orgId, agentId);
    const child = await createConv(req, orgId, agentId);
    const deviceId = await localDevice(orgId);
    const db = kernelDb(raw);
    await db
      .updateTable("conversations")
      .set({ device_id: deviceId })
      .where("id", "=", root.id)
      .execute();
    await db
      .updateTable("conversations")
      .set({ kind: "subagent", parent_conversation_id: root.id })
      .where("id", "=", child.id)
      .execute();
    await db
      .insertInto("conversation_events")
      .values([
        {
          conversation_id: root.id,
          org_id: orgId,
          seq: 1,
          type: "device_paths",
          payload: JSON.stringify(managedPaths(deviceId, "/root-recorded")),
        },
        {
          conversation_id: child.id,
          org_id: orgId,
          seq: 1,
          type: "device_paths",
          payload: JSON.stringify(managedPaths(deviceId, "/child-recorded")),
        },
      ])
      .execute();
    const sandbox = k.app.get(SandboxService);
    const spies: MockInstance[] = [
      vi.spyOn(sandbox, "withOperations"),
      vi.spyOn(sandbox, "ifRunning"),
    ];
    const impl = k.app.get(DeviceProviders).forDevice("@permission-test")?.impl;
    if (!impl) throw new Error("Missing registered provider");
    if (!impl) throw new Error("Permission fixture provider is not registered");
    for (const name of [
      "create",
      "createFileSystem",
      "resume",
      "suspend",
      "destroy",
      "operation",
      "permissionSupport",
      "revokeOperation",
    ] as const)
      spies.push(vi.spyOn(impl, name));
    try {
      const facts = k.app.get(PermissionFacts);
      const store = k.app.get(PermissionProfileStore);
      const profiles = k.app.get(PermissionProfilesService);
      const authority = k.app.get(SandboxOperationAuthority);
      const ctx = {
        orgId,
        deviceId,
        holderConversationId: child.id,
        actor: { accountId: owner.id, conversationId: child.id },
      };
      const view = await withOrgScope(orgId, () => profiles.get(orgId, child.id, owner.id));
      expect(
        await withOrgScope(orgId, async () =>
          facts.view(orgId, owner.id, await store.readOwnedRoot(orgId, child.id, owner.id)),
        ),
      ).toEqual(view);
      expect((await withOrgScope(orgId, () => store.readRoot(orgId, child.id))).id).toBe(root.id);
      // the holder's recorded workspace is the base working root admission and the context use
      expect(
        await withOrgScope(orgId, () =>
          authority.workingRootFor({ orgId, deviceId, conversationId: child.id }),
        ),
      ).toBe("/child-recorded");
      // B-16: a device without a runtime report or installed binding is never admitted scope (the
      // recorded context says unprobed for the same reason)
      await expect(
        withOrgScope(orgId, () => authority.resolve(ctx, "readFile", new AbortController().signal)),
      ).rejects.toMatchObject({ code: "forbidden" });
      await db.deleteFrom("conversation_events").where("conversation_id", "=", child.id).execute();
      expect(
        await withOrgScope(orgId, () =>
          authority.workingRootFor({ orgId, deviceId, conversationId: child.id }),
        ),
      ).toBe("/root-recorded");
      await expect(
        withOrgScope(orgId, () =>
          authority.resolve(
            { ...ctx, actor: { ...ctx.actor, conversationId: root.id } },
            "readFile",
            new AbortController().signal,
          ),
        ),
      ).rejects.toMatchObject({
        code: "forbidden",
        message: "Operation actor does not match its conversation",
      });
      const other = await memberSession(orgId, "other", "member");
      await expect(
        withOrgScope(orgId, () =>
          authority.resolve(
            { ...ctx, actor: { ...ctx.actor, accountId: other.account.id } },
            "readFile",
            new AbortController().signal,
          ),
        ),
      ).rejects.toMatchObject({ code: "conversation.not_found" });
      await db
        .updateTable("devices")
        .set({ deleted_at: new Date() })
        .where("id", "=", deviceId)
        .execute();
      await expect(
        withOrgScope(orgId, () => authority.resolve(ctx, "readFile", new AbortController().signal)),
      ).rejects.toMatchObject({
        code: "device.not_found",
        message: "This device does not exist or was deleted.",
      });
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
  it("prefers the holder's latest device paths, then the root's, and ignores working directories", async () => {
    const f = await workingFixture();
    await f.event(f.root.id, 2, "device_paths", managedPaths(f.deviceId, "/home/root/work"));
    await f.event(f.root.id, 1, "device_paths", managedPaths(f.deviceId, "/wrong-old-root"));
    expect((await f.read()).workspace).toBe("/home/root/work");
    await f.event(f.child.id, 4, "device_paths", managedPaths(f.deviceId, "/Users/child/work"));
    await f.event(f.child.id, 3, "device_paths", managedPaths(f.deviceId, "/wrong-old-child"));
    await f.event(f.child.id, 5, "working_directory", { path: "/not-a-device-workspace" });
    expect((await f.read()).workspace).toBe("/Users/child/work");
    expect(
      await withOrgScope(f.orgId, () =>
        k.app.get(PermissionFacts).readWorkingFacts({
          orgId: f.orgId,
          rootConversationId: f.root.id,
          holderConversationId: f.child.id,
          deviceId: f.deviceId,
        }),
      ),
    ).toEqual(await f.read());
  });
  it("reads the recorded roots, else the defaults; the home is the provider's reported one", async () => {
    const f = await workingFixture();
    const report = (home: string | null) =>
      f.db
        .updateTable("devices")
        .set({
          report: JSON.stringify({
            revision: "r1",
            description: { en: "A test device." },
            home,
            limits: [],
            reset: false,
          }),
        })
        .where("id", "=", f.deviceId)
        .execute();
    expect(await f.read()).toEqual({
      workspace: DEFAULT_SANDBOX_ROOTS.workspace,
      home: homeOf(DEFAULT_SANDBOX_ROOTS.workspace),
      project: null,
    });
    await report("/home/owner");
    expect((await f.read()).home).toBe("/home/owner");
    await f.event(f.root.id, 1, "device_paths", managedPaths(f.deviceId, "/home/root/work"));
    expect((await f.read()).workspace).toBe("/home/root/work");
    // never the project's: a bound project names no home
    await sql`UPDATE capybara.conversations SET project_name = 'project',
      project_path = ${"/home/project/code"} WHERE id = ${f.root.id}`.execute(raw);
    await f.event(f.root.id, 2, "project_root", { root: "/home/project/code" });
    expect((await f.read()).home).toBe("/home/owner");
    // no reported home: the workspace's home prefix
    await report(null);
    expect((await f.read()).home).toBe("/home/root");
  });
  it("uses only bound root project snapshots and preserves absent, invalid and unavailable states", async () => {
    const f = await workingFixture();
    await f.event(f.root.id, 1, "project_root", { root: "/project" });
    expect((await f.read()).project).toBeNull();
    // Fixture setup intentionally writes the otherwise immutable project binding.
    await sql`UPDATE capybara.conversations SET project_name = 'project',
      project_path = ${"/project"} WHERE id = ${f.root.id}`.execute(raw);
    expect((await f.read()).project).toEqual({ root: "/project", unavailable: false });
    await f.event(f.root.id, 2, "project_root", { root: "/project", unavailable: "missing" });
    expect((await f.read()).project).toEqual({ root: "/project", unavailable: true });
    await f.event(f.root.id, 3, "project_root", { unavailable: "missing" });
    expect((await f.read()).project).toBeNull();
    // no snapshot recorded yet: the binding itself (checked at creation, never changed)
    await f.db.deleteFrom("conversation_events").where("conversation_id", "=", f.root.id).execute();
    expect((await f.read()).project).toEqual({ root: "/project", unavailable: false });
    const otherOrg = randomUUID();
    expect(
      await withOrgScope(otherOrg, () =>
        k.app.get(PermissionFacts).workingProject(otherOrg, f.root.id),
      ),
    ).toBeNull();
  });
});

async function workingFixture() {
  const req = await session("owner");
  const orgId = await createOrg(req);
  const agentId = await createAgent(req, orgId);
  const root = await createConv(req, orgId, agentId);
  const child = await createConv(req, orgId, agentId);
  const deviceId = await localDevice(orgId);
  const db = kernelDb(raw);
  const read = () =>
    withOrgScope(orgId, () =>
      k.app.get(ConversationDevices).workingFacts(orgId, root.id, child.id, deviceId),
    );
  const event = async (id: string, seq: number, type: string, payload: object) => {
    await db
      .insertInto("conversation_events")
      .values({ conversation_id: id, org_id: orgId, seq, type, payload: JSON.stringify(payload) })
      .execute();
  };
  return { orgId, root, child, deviceId, db, read, event };
}

it("owner browsing resolves bounded authority without a conversation and denies another owner or org", async () => {
  const req = await session("owner"),
    orgId = await createOrg(req),
    deviceId = await localDevice(orgId);
  const service = k.app.get(SandboxOperationAuthority);
  const before = await kernelDb(raw).selectFrom("conversations").select("id").execute();
  const browse = (requestOrgId: string, accountId: string) =>
    withOrgScope(requestOrgId, () =>
      service.resolveBrowse(
        { orgId: requestOrgId, deviceId, accountId },
        new AbortController().signal,
      ),
    );
  const scope = await browse(orgId, owner.id);
  expect(scope.accountId).toBe(owner.id);
  expect(scope.readRoots.length).toBeGreaterThan(0);
  const other = await accounts.createLocal({
    login: "other-browse",
    password: PW,
    displayName: "Other",
  });
  await members.add(orgId, other.id, "member", owner.id);
  await expect(browse(orgId, other.id)).rejects.toMatchObject({ code: "device.not_found" });
  const otherOrg = await createOrg(req);
  await expect(browse(otherOrg, owner.id)).rejects.toMatchObject({ code: "device.not_found" });
  expect(await kernelDb(raw).selectFrom("conversations").select("id").execute()).toEqual(before);
});

import {
  type DeviceProvider,
  type SandboxOperationScope,
  SandboxScopeDeniedError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import {
  runOutsideTransaction,
  TransactionHost,
} from "../../src/infra/database/transaction-host.js";
import { type ExecutionClaim, RunExecution } from "../../src/runtime/run-execution.js";
import { DeviceReports } from "../../src/sandbox/device-reports.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import {
  PermissionAdmissionStale,
  SandboxOperationIntents,
} from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import {
  PermissionRuntimeReports,
  readRuntimeReport,
} from "../../src/sandbox/permission-runtime-reports.js";
import { homeOf } from "../../src/sandbox/review/rules.js";
import { KERNEL_VERSION } from "../../src/version.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function operationFixture(
  impl: Partial<DeviceProvider> = {},
  opts: { evidence?: boolean } = {},
) {
  const f = await workingFixture(),
    runId = randomUUID(),
    executionId = randomUUID(),
    callId = randomUUID();
  await f.db
    .updateTable("conversations")
    .set({ device_id: f.deviceId })
    .where("id", "=", f.root.id)
    .execute();
  await f.db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: f.root.id,
      execution_id: executionId,
      trigger_account_id: owner.id,
      status: "running",
      agent_version: 1,
      trigger_seq: 0,
    })
    .execute();
  await f.db
    .insertInto("conversation_events")
    .values({
      conversation_id: f.root.id,
      org_id: f.orgId,
      run_id: runId,
      seq: 1,
      type: "tool_call_started",
      payload: JSON.stringify({ callId, toolKey: "Read" }),
    })
    .execute();
  await f.db
    .updateTable("conversations")
    .set({ last_seq: 1 })
    .where("id", "=", f.root.id)
    .execute();
  const roots = { ...DEFAULT_SANDBOX_ROOTS, workspace: "/work" };
  await f.db
    .insertInto("device_instances")
    .values({
      device_id: f.deviceId,
      org_id: f.orgId,
      provider: "@permission-test",
      status: "running",
      handle: JSON.stringify({ id: f.deviceId, roots }),
      created_at: new Date(1700000000000),
      fs_status: "ready",
      had_instance: true,
      instance_limits: JSON.stringify({
        mode: "auto",
        network: { kind: "open-public", hosts: [] },
      }),
    })
    .execute();
  const scopes: SandboxOperationScope[] = [];
  const provider = {
    async permissionSupport() {
      return {
        version: 2,
        restricted: { filesystem: true, network: true, native: true, concurrentScopes: true },
        boundary: "operation",
        network: { openPublic: false, allowlist: true, perOperationHosts: true },
        outsideSandbox: true,
        background: false,
      };
    },
    async revokeOperation() {},
    async operation(_h: unknown, scope: SandboxOperationScope, signal: AbortSignal) {
      scopes.push(scope);
      return {
        async stat() {
          signal.throwIfAborted();
          return { size: 1, isDir: false };
        },
      };
    },
    ...impl,
  } as unknown as DeviceProvider;
  k.app
    .get(DeviceProviders)
    .register({ plugin: "@permission-test", version: "test-1", impl: provider });
  // the installed environment admission proves (B-16)
  if (opts.evidence !== false)
    await seedInstalledEvidence(k, raw, {
      orgId: f.orgId,
      deviceId: f.deviceId,
      provider: "@permission-test",
      version: "test-1",
    });
  const claim: ExecutionClaim = {
    orgId: f.orgId,
    conversationId: f.root.id,
    rootId: f.root.id,
    runId,
    executionId,
  };
  const ctx = {
    orgId: f.orgId,
    deviceId: f.deviceId,
    holderConversationId: f.root.id,
    actor: { accountId: owner.id, conversationId: f.root.id, runId },
  };
  return {
    ...f,
    roots,
    claim,
    ctx,
    scopes,
    invocation: { claim, callId, deadlineMs: Date.now() + 30000 },
    claimReplacement: () =>
      withOrgScope(f.orgId, () => k.app.get(RunExecution).claim(f.root.id, runId, randomUUID())),
  };
}
it("retains the caller lease and signal, and refreshes scope inside the same held callback", async () => {
  const f = await operationFixture(),
    controller = new AbortController();
  await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      f.claim,
      () => true,
      () =>
        k.app.get(SandboxService).withOperations(
          f.ctx,
          f.invocation,
          async (h, p, _info, signal) => {
            expect(await k.app.get(SandboxLeases).tryExclusive(f.deviceId)).toBeNull();
            await p.stat(h, "/work/a", signal);
            // a profile writer is its own unfenced transaction (an HTTP request), not this run's
            await runOutsideTransaction(() =>
              k.app.get(TransactionHost).run(async () => {
                await k.app
                  .get(PermissionAuthorityLock)
                  .acquire(
                    { orgId: f.orgId, deviceId: f.deviceId, rootConversationId: f.root.id },
                    { kind: "write", level: "root" },
                  );
                await k.app.get(PermissionAuthorityEpochStore).bumpLocked("root", f.root.id, 0);
                await k.app
                  .get(KernelDb)
                  .updateTable("conversations")
                  .set({ permission_profile: "request-approval", permission_revision: 1 })
                  .where("id", "=", f.root.id)
                  .execute();
              }),
            );
            await p.stat(h, "/work/b", signal);
            controller.abort(new Error("caller ended"));
            expect(signal.aborted).toBe(true);
          },
          controller.signal,
        ),
    ),
  );
  expect(f.scopes.map((s) => s.profile)).toEqual(["approve-for-me", "request-approval"]);
  const jobs = await f.db
    .selectFrom("outbox")
    .select("job_name")
    .where("org_id", "=", f.orgId)
    .execute();
  expect(
    jobs.filter((j) => j.job_name.startsWith("sandbox-operation")).map((j) => j.job_name),
  ).toEqual(["sandbox-operation-reconcile", "sandbox-operation-reconcile"]);
});
it("revocation before launch acknowledgement keeps the effect cancelled and the ledger terminal", async () => {
  const entered = barrier(),
    release = barrier();
  let cancelled = false,
    effects = 0;
  const f = await operationFixture({
    async operation() {
      return {
        async stat() {
          entered.resolve();
          await release.promise;
          if (cancelled) throw new SandboxScopeDeniedError("revoked before launch");
          effects++;
          return { size: 1, isDir: false };
        },
      } as never;
    },
    async revokeOperation() {
      cancelled = true;
      release.resolve();
    },
  });
  const work = withOrgScope(f.orgId, () =>
    k.app
      .get(SandboxService)
      .withOperations(
        f.ctx,
        f.invocation,
        (h, p, _i, signal) => p.stat(h, "/work/a", signal),
        new AbortController().signal,
      ),
  );
  const verdict = work.then(
    () => null,
    (error) => error,
  );
  await Promise.race([
    entered.promise,
    verdict.then((error) => {
      throw error ?? new Error("Operation ended before launch readiness");
    }),
  ]);
  await withOrgScope(f.orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      const ceiling = k.app.get(PermissionCeilingWrites);
      await ceiling.lock({ orgId: f.orgId, deviceId: f.deviceId }, "device");
      await ceiling.publishLocked({ orgId: f.orgId, deviceId: f.deviceId }, "device");
    }),
  );
  const row = await f.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("run_id", "=", f.claim.runId)
    .executeTakeFirstOrThrow();
  const job = new SandboxOperationReconcileJob(
    k.app.get(SandboxOperationIntents),
    k.app.get(KernelDb),
    k.app.get(DeviceProviders),
    k.app.get(SandboxService),
    k.app.get(BackgroundTaskStore),
    k.app.get(BackgroundTaskStopper),
    k.app.get(KernelConfigService),
  );
  await withOrgScope(f.orgId, () => job.revoke(row.operation_id));
  expect(await verdict).toBeInstanceOf(SandboxScopeDeniedError);
  expect(effects).toBe(0);
  const updated = await withOrgScope(f.orgId, () =>
    k.app.get(SandboxOperationIntents).read(row.operation_id),
  );
  expect(updated.state).toBe("revoked");
});
it("runtime report reads never probe and invalidate every provenance dimension", async () => {
  const f = await operationFixture({}, { evidence: false });
  const reports = k.app.get(PermissionRuntimeReports),
    tx = k.app.get(TransactionHost),
    ceilings = k.app.get(PermissionCeilingWrites);
  const identity = {
    runtimeHash: "a".repeat(64),
    helperHash: "b".repeat(64),
    imageFingerprint: "c".repeat(64),
    instanceGeneration: "1700000000000",
  };
  const support = {
    version: 2 as const,
    restricted: null,
    boundary: "operation" as const,
    network: { openPublic: false, allowlist: false, perOperationHosts: false },
    outsideSandbox: false,
    background: false,
    unavailableReason: "per-instance proof pending",
  };
  expect((await readRuntimeReport(f.db, f.deviceId, "@permission-test", "test-1")).state).toBe(
    "unprobed",
  );
  await expect(
    withOrgScope(f.orgId, () =>
      tx.run(() => reports.recordSupport(f.deviceId, "@permission-test", "test-1", support)),
    ),
  ).rejects.toThrow("matching authority lock");
  await withOrgScope(f.orgId, () =>
    tx.run(async () => {
      await ceilings.lock({ orgId: f.orgId, deviceId: f.deviceId }, "device");
      await reports.recordSupport(f.deviceId, "@permission-test", "test-1", support);
    }),
  );
  expect((await readRuntimeReport(f.db, f.deviceId, "@permission-test", "test-1")).state).toBe(
    "unsupported",
  );
  expect((await readRuntimeReport(f.db, f.deviceId, "@permission-test", "test-2")).state).toBe(
    "unprobed",
  );
  for (const key of ["runtimeHash", "helperHash", "imageFingerprint"] as const) {
    await f.db
      .updateTable("device_instances")
      .set({ permission_runtime_identity: JSON.stringify({ ...identity, [key]: "d".repeat(64) }) })
      .where("device_id", "=", f.deviceId)
      .execute();
    expect((await readRuntimeReport(f.db, f.deviceId, "@permission-test", "test-1")).state).toBe(
      "unprobed",
    );
  }
  await f.db
    .updateTable("device_instances")
    .set({
      permission_runtime_identity: JSON.stringify(identity),
      created_at: new Date(1700000000001),
    })
    .where("device_id", "=", f.deviceId)
    .execute();
  expect((await readRuntimeReport(f.db, f.deviceId, "@permission-test", "test-1")).state).toBe(
    "unprobed",
  );
});
it("operation admission avoids the inherited conversation-row fence while a profile writer holds authority", async () => {
  const f = await operationFixture(),
    writerReady = barrier(),
    admissionAttempt = barrier();
  const authority = k.app.get(PermissionAuthorityLock),
    acquire = authority.acquire.bind(authority);
  const writer = withOrgScope(f.orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      await acquire(
        { orgId: f.orgId, deviceId: f.deviceId, rootConversationId: f.root.id },
        { kind: "write", level: "root" },
      );
      writerReady.resolve();
      await admissionAttempt.promise;
      await k.app
        .get(KernelDb)
        .updateTable("conversations")
        .set({ permission_profile: "request-approval", permission_revision: 1 })
        .where("id", "=", f.root.id)
        .execute();
      await k.app.get(PermissionAuthorityEpochStore).bumpLocked("root", f.root.id, 0);
    }),
  );
  await writerReady.promise;
  const spy = vi.spyOn(authority, "acquire").mockImplementation(async (subject, intent) => {
    if (intent.kind === "admit") admissionAttempt.resolve();
    return acquire(subject, intent);
  });
  try {
    const work = withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () =>
          k.app
            .get(SandboxService)
            .withOperations(
              f.ctx,
              f.invocation,
              (h, p, _i, signal) => p.stat(h, "/work/file", signal),
              new AbortController().signal,
            ),
      ),
    );
    await Promise.all([writer, work]);
    expect(f.scopes[0]?.profile).toBe("request-approval");
  } finally {
    spy.mockRestore();
    admissionAttempt.resolve();
  }
});
it("a stale execution claim cannot dispatch and disconnected revocation remains durably owed", async () => {
  const f = await operationFixture(),
    service = k.app.get(SandboxService);
  await f.db
    .updateTable("runs")
    .set({ execution_id: randomUUID() })
    .where("id", "=", f.claim.runId)
    .execute();
  await expect(
    withOrgScope(f.orgId, () =>
      service.withOperations(
        f.ctx,
        f.invocation,
        (h, p, _i, signal) => p.stat(h, "/work/file", signal),
        new AbortController().signal,
      ),
    ),
  ).rejects.toThrow("no longer current");
  expect(f.scopes).toHaveLength(0);
  await f.db
    .updateTable("runs")
    .set({ execution_id: f.claim.executionId })
    .where("id", "=", f.claim.runId)
    .execute();
  const intents = k.app.get(SandboxOperationIntents),
    i = { ...f.invocation, ordinal: 0 };
  const row = await withOrgScope(f.orgId, () =>
    intents.pending(
      f.ctx,
      i,
      { provider: "@permission-test", providerVersion: "test-1", generation: "1700000000000" },
      "stat",
      { path: "/work/file" },
      "old-holder",
      new AbortController().signal,
    ),
  );
  await withOrgScope(f.orgId, () => intents.admit(f.ctx, i));
  await withOrgScope(f.orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      const writes = k.app.get(PermissionCeilingWrites);
      await writes.lock({ orgId: f.orgId, deviceId: f.deviceId }, "device");
      await writes.publishLocked({ orgId: f.orgId, deviceId: f.deviceId }, "device");
    }),
  );
  k.app.get(DeviceProviders).register({
    plugin: "@permission-test",
    version: "test-1",
    impl: {
      async revokeOperation() {
        throw new Error("offline");
      },
    } as unknown as DeviceProvider,
  });
  await withOrgScope(f.orgId, () =>
    new SandboxOperationReconcileJob(
      intents,
      k.app.get(KernelDb),
      k.app.get(DeviceProviders),
      k.app.get(SandboxService),
      k.app.get(BackgroundTaskStore),
      k.app.get(BackgroundTaskStopper),
      k.app.get(KernelConfigService),
    ).revoke(row.operation_id),
  );
  const updated = await withOrgScope(f.orgId, () => intents.read(row.operation_id));
  expect(updated.revoke_acknowledged).toBe(false);
  expect(updated.reconcile_attempt).toBe(1);
  const retry = await f.db
    .selectFrom("outbox")
    .select("job_id")
    .where("job_id", "=", `sandbox-operation-revoke-${row.operation_id}-1`)
    .executeTakeFirst();
  expect(retry).toBeDefined();
});
it("an operation pending under one report revision is stale after its provider reports another", async () => {
  let revision = "r1";
  const f = await operationFixture({
    async report() {
      return { revision, description: { en: "Test device" }, home: null, limits: [], reset: false };
    },
  });
  const intents = k.app.get(SandboxOperationIntents),
    reports = k.app.get(DeviceReports);
  const pend = (ordinal: number) =>
    withOrgScope(f.orgId, () =>
      intents.pending(
        f.ctx,
        { ...f.invocation, ordinal },
        { provider: "@permission-test", providerVersion: "test-1", generation: "1700000000000" },
        "stat",
        { path: "/work/file" },
        "holder",
        new AbortController().signal,
      ),
    );
  await expect(reports.changed("@another-provider", f.deviceId)).resolves.toBe("not-served");
  await expect(
    withOrgScope(randomUUID(), () => reports.changed("@permission-test", f.deviceId)),
  ).resolves.toBe("not-served");
  // The initial report leaves the epoch unchanged. The same revision keeps the pending admission.
  expect(await reports.changed("@permission-test", f.deviceId)).toBe("same");
  // the evidence names the report revision: the next use's lifecycle records it again under r1
  await seedInstalledEvidence(k, raw, {
    orgId: f.orgId,
    deviceId: f.deviceId,
    provider: "@permission-test",
    version: "test-1",
  });
  await pend(0);
  expect(await reports.changed("@permission-test", f.deviceId)).toBe("same");
  expect(
    (await withOrgScope(f.orgId, () => intents.admit(f.ctx, { ...f.invocation, ordinal: 0 })))
      .state,
  ).toBe("admitted");
  // asked under r1, the provider reports r2 before it is admitted: stale, never admitted
  await pend(1);
  revision = "r2";
  expect(await reports.changed("@permission-test", f.deviceId)).toBe("bumped");
  await expect(
    withOrgScope(f.orgId, () => intents.admit(f.ctx, { ...f.invocation, ordinal: 1 })),
  ).rejects.toBeInstanceOf(PermissionAdmissionStale);
});
describe("a provider's ToolError answer (#903)", () => {
  /** A writeFile of the fixture's running call; the provider answers each try with `answers`. */
  async function writeAnswered(answers: Error[]) {
    let tries = 0;
    const f = await operationFixture({
      async operation() {
        return {
          async writeFile() {
            throw answers[Math.min(tries++, answers.length - 1)];
          },
        } as never;
      },
    });
    const service = k.app.get(SandboxService),
      call = (inv: typeof f.invocation) =>
        withOrgScope(f.orgId, () =>
          service.withOperations(
            f.ctx,
            inv,
            (h, p, _i, signal) =>
              p.writeFile(h, "/work/out.txt", new TextEncoder().encode("x"), signal),
            new AbortController().signal,
          ),
        );
    const state = () =>
      f.db
        .selectFrom("sandbox_operation_intents")
        .select("state")
        .where("run_id", "=", f.claim.runId)
        .executeTakeFirstOrThrow()
        .then((r) => r.state);
    return { f, call, state, tries: () => tries };
  }

  it("an effectful operation answered with an ordinary ToolError fails definitely, replayed as is", async () => {
    const answer = new ToolError("/work/out.txt: permission denied by the filesystem");
    const w = await writeAnswered([answer]);
    await expect(w.call(w.f.invocation)).rejects.toBe(answer);
    expect(await w.state()).toBe("completed");
    // the same identity replays the recorded answer and dispatches nothing again
    await expect(w.call(w.f.invocation)).rejects.toMatchObject({
      name: "ToolError",
      kind: "error",
      message: answer.message,
    });
    expect(w.tries()).toBe(1);
  });

  it("an effectful operation answered unavailable stays unknown", async () => {
    const w = await writeAnswered([new ToolError("the reply timed out", { kind: "unavailable" })]);
    await expect(w.call(w.f.invocation)).rejects.toMatchObject({
      name: "SandboxOperationOutcomeUnknownError",
    });
    expect(await w.state()).toBe("started-or-unknown");
  });

  it("a reconciled effectful operation answered with a ToolError stays unknown", async () => {
    const w = await writeAnswered([
      new Error("reply lost after effect"),
      new ToolError("/work/out.txt already exists"),
    ]);
    await expect(w.call(w.f.invocation)).rejects.toMatchObject({
      name: "SandboxOperationOutcomeUnknownError",
    });
    const claim = await w.f.claimReplacement();
    if (!claim) throw new Error("The replacement execution claim was not acquired");
    await expect(w.call({ ...w.f.invocation, claim })).rejects.toMatchObject({
      name: "SandboxOperationOutcomeUnknownError",
    });
    expect(w.tries()).toBe(2);
    expect(await w.state()).toBe("started-or-unknown");
  });

  it("a reconciled read answered with a ToolError completes with that answer", async () => {
    let tries = 0;
    const answer = new ToolError("/dev/null is not a regular file");
    const f = await operationFixture({
      async operation() {
        return {
          async stat() {
            if (tries++ === 0) throw new Error("reply lost");
            throw answer;
          },
        } as never;
      },
    });
    const service = k.app.get(SandboxService),
      call = (inv: typeof f.invocation) =>
        withOrgScope(f.orgId, () =>
          service.withOperations(
            f.ctx,
            inv,
            (h, p, _i, signal) => p.stat(h, "/work/file", signal),
            new AbortController().signal,
          ),
        );
    await expect(call(f.invocation)).rejects.toMatchObject({
      name: "SandboxOperationOutcomeUnknownError",
    });
    const claim = await f.claimReplacement();
    if (!claim) throw new Error("The replacement execution claim was not acquired");
    await expect(call({ ...f.invocation, claim })).rejects.toBe(answer);
    const row = await f.db
      .selectFrom("sandbox_operation_intents")
      .select("state")
      .where("run_id", "=", f.claim.runId)
      .executeTakeFirstOrThrow();
    expect(row.state).toBe("completed");
  });
});
it("a newly acquired run claim and lease reconcile the same unknown ID without new effects", async () => {
  let effects = 0;
  const ids: string[] = [];
  const f = await operationFixture({
    async operation(_h, scope) {
      ids.push(scope.operationId);
      return {
        async stat() {
          if (effects === 0) {
            effects++;
            throw new Error("reply lost after effect");
          }
          throw new SandboxScopeDeniedError(
            "current authenticated grant no longer matches recorded hash",
          );
        },
      } as never;
    },
  });
  const service = k.app.get(SandboxService),
    call = (inv: typeof f.invocation) =>
      withOrgScope(f.orgId, () =>
        service.withOperations(
          f.ctx,
          inv,
          (h, p, _i, signal) => p.stat(h, "/work/file", signal),
          new AbortController().signal,
        ),
      );
  await expect(call(f.invocation)).rejects.toMatchObject({
    name: "SandboxOperationOutcomeUnknownError",
  });
  const claim = await f.claimReplacement();
  if (!claim) throw new Error("The replacement execution claim was not acquired");
  await expect(call({ ...f.invocation, claim })).rejects.toMatchObject({
    name: "SandboxOperationOutcomeUnknownError",
  });
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(1);
  expect(effects).toBe(1);
  const row = await f.db
    .selectFrom("sandbox_operation_intents")
    .select("state")
    .where("run_id", "=", f.claim.runId)
    .executeTakeFirstOrThrow();
  expect(row.state).toBe("started-or-unknown");
});
it("trusted marker read, recheck and write use narrow preparation before the first native operation", async () => {
  const sequence: string[] = [],
    preparationIds: string[] = [];
  const f = await operationFixture({
    async prepare(_h, scope) {
      preparationIds.push(scope.operationId);
      expect(scope.purpose).toBe("skills");
      return {
        async readFile() {
          sequence.push("prepare-read");
          return null;
        },
        async writeFile() {
          sequence.push("prepare-write");
        },
        async stat() {
          return null;
        },
      };
    },
    async operation() {
      sequence.push("user");
      return {
        async stat() {
          return null;
        },
      } as never;
    },
  });
  await withOrgScope(f.orgId, async () =>
    k.app.get(SandboxService).withOperations(
      f.ctx,
      {
        ...f.invocation,
        beforeUser: async (staging, info, signal) => {
          await staging.prepare("skills", [info.roots.skills], async (p, sig) => {
            expect(Object.keys(p).sort()).toEqual(["readFile", "stat", "writeFile"]);
            const path = `${info.roots.skills}/marker`;
            await p.readFile(path, { maxBytes: 100, signal: sig });
            const lease = await k.app.get(SandboxService).pathLease(f.deviceId, path, signal);
            try {
              await p.readFile(path, { maxBytes: 100, signal: sig });
              await p.writeFile(path, new Uint8Array([1]), sig);
            } finally {
              await lease.release();
            }
          });
        },
      },
      (h, p, _i, signal) => p.stat(h, "/work/file", signal),
      new AbortController().signal,
    ),
  );
  expect(sequence).toEqual(["prepare-read", "prepare-read", "prepare-write", "user"]);
  expect(new Set(preparationIds).size).toBe(3);
});
it("authority is read after waiting for the shared lease and gone after dispatch never gets a new ID retry", async () => {
  const f = await operationFixture(),
    leases = k.app.get(SandboxLeases),
    blocked = barrier();
  const exclusive = await leases.tryExclusive(f.deviceId);
  expect(exclusive).not.toBeNull();
  const shared = leases.tryShared.bind(leases),
    spy = vi.spyOn(leases, "tryShared").mockImplementation(async (...args) => {
      const r = await shared(...args);
      if (!r) blocked.resolve();
      return r;
    });
  const service = k.app.get(SandboxService),
    work = withOrgScope(f.orgId, () =>
      service.withOperations(
        f.ctx,
        f.invocation,
        (h, p, _i, signal) => p.stat(h, "/work/file", signal),
        new AbortController().signal,
      ),
    );
  try {
    await blocked.promise;
    await withOrgScope(f.orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        const lock = k.app.get(PermissionAuthorityLock);
        await lock.acquire(
          { orgId: f.orgId, deviceId: f.deviceId, rootConversationId: f.root.id },
          { kind: "write", level: "root" },
        );
        await k.app
          .get(KernelDb)
          .updateTable("conversations")
          .set({ permission_profile: "request-approval", permission_revision: 1 })
          .where("id", "=", f.root.id)
          .execute();
        await k.app.get(PermissionAuthorityEpochStore).bumpLocked("root", f.root.id, 0);
      }),
    );
  } finally {
    spy.mockRestore();
    await exclusive?.release();
  }
  await work;
  expect(f.scopes[0]?.profile).toBe("request-approval");
  const sdk = await import("@capybara-hq/plugin-sdk");
  let calls = 0;
  const impl = k.app.get(DeviceProviders).forDevice("@permission-test")?.impl;
  if (!impl) throw new Error("Missing registered provider");
  k.app.get(DeviceProviders).register({
    plugin: "@permission-test",
    version: "test-1",
    impl: {
      ...impl,
      async operation() {
        return {
          async stat() {
            calls++;
            throw new sdk.SandboxGoneError("lost after dispatch");
          },
        } as never;
      },
    },
  });
  const next = { ...f.invocation, callId: randomUUID() };
  await f.db
    .insertInto("conversation_events")
    .values({
      conversation_id: f.root.id,
      org_id: f.orgId,
      run_id: f.claim.runId,
      seq: 2,
      type: "tool_call_started",
      payload: JSON.stringify({ callId: next.callId }),
    })
    .execute();
  await expect(
    withOrgScope(f.orgId, () =>
      service.withOperations(
        f.ctx,
        next,
        (h, p, _i, signal) => p.stat(h, "/work/file", signal),
        new AbortController().signal,
      ),
    ),
  ).rejects.toMatchObject({ name: "SandboxOperationOutcomeUnknownError" });
  expect(calls).toBe(1);
});

it("expired payloads keep their consumed identity and cannot repeat an effect", async () => {
  const f = await operationFixture(),
    service = k.app.get(SandboxService),
    intents = k.app.get(SandboxOperationIntents);
  const read = () =>
    withOrgScope(f.orgId, () =>
      service.withOperations(
        f.ctx,
        f.invocation,
        (h, p, _i, signal) => p.stat(h, "/work/file", signal),
        new AbortController().signal,
      ),
    );
  await read();
  const row = await f.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("run_id", "=", f.claim.runId)
    .executeTakeFirstOrThrow();
  const job = new SandboxOperationReconcileJob(
    intents,
    k.app.get(KernelDb),
    k.app.get(DeviceProviders),
    k.app.get(SandboxService),
    k.app.get(BackgroundTaskStore),
    k.app.get(BackgroundTaskStopper),
    k.app.get(KernelConfigService),
  );
  await withOrgScope(f.orgId, () => job.reconcile(row.operation_id));
  const readIntent = () => withOrgScope(f.orgId, () => intents.read(row.operation_id));
  expect((await readIntent()).result).toEqual(row.result);
  await f.db
    .updateTable("sandbox_operation_intents")
    .set({ retain_until: new Date(0) })
    .where("operation_id", "=", row.operation_id)
    .execute();
  await withOrgScope(f.orgId, () => job.reconcile(row.operation_id));
  const expired = await readIntent();
  expect(expired.input).toBeNull();
  expect(expired.input_hash).toBe(row.input_hash);
  await expect(read()).rejects.toMatchObject({ name: "SandboxOperationOutcomeUnknownError" });
  expect(f.scopes).toHaveLength(1);
});
it("instance recreation preserves consent for the same roots and resets it before changed roots are usable", async () => {
  let workspace = "/work";
  const f = await operationFixture({
    resume: async () => "gone",
    destroy: async () => {},
    createFileSystem: async () => ({ id: "fs" }),
    create: async () => ({ id: "replacement", roots: { ...DEFAULT_SANDBOX_ROOTS, workspace } }),
    killAll: async () => {},
    killTagged: async () => {},
  });
  for (const changed of [false, true]) {
    workspace = changed ? "/changed" : "/work";
    await f.db
      .updateTable("conversations")
      .set({
        permission_profile: "full-access",
        permission_revision: 4,
        permission_consent: JSON.stringify({ deviceId: f.deviceId, scopeRevision: "retained" }),
      })
      .where("id", "=", f.root.id)
      .execute();
    await f.db
      .updateTable("device_instances")
      .set({ status: "suspended" })
      .where("device_id", "=", f.deviceId)
      .execute();
    await withOrgScope(f.orgId, async () =>
      k.app.get(SandboxService).withOperations(
        f.ctx,
        f.invocation,
        async (_h, _p, info) => {
          expect(info.roots.workspace).toBe(workspace);
          const root = await f.db
            .selectFrom("conversations")
            .select(["permission_profile", "permission_revision", "permission_consent"])
            .where("id", "=", f.root.id)
            .executeTakeFirstOrThrow();
          expect(root.permission_profile).toBe(changed ? "approve-for-me" : "full-access");
          expect(root.permission_revision).toBe(changed ? 5 : 4);
          if (changed) expect(root.permission_consent).toBeNull();
        },
        new AbortController().signal,
      ),
    );
  }
});
it("the egress kill switch closes every device's sandbox network and moves Full consent", async () => {
  const local = await operationFixture(),
    cloud = await operationFixture();
  // the cloud instance's kernel-recorded evidence (B-15)
  await seedCloudEvidence(k, {
    orgId: cloud.orgId,
    deviceId: cloud.deviceId,
    provider: "@permission-test",
    version: "test-1",
  });
  const facts = k.app.get(PermissionFacts),
    intents = k.app.get(SandboxOperationIntents);
  const { PermissionConfigPublication } = await import(
    "../../src/sandbox/permission-config-publication.js"
  );
  const config = k.app.get(KernelConfigService),
    publisher = k.app.get(PermissionConfigPublication),
    before = config.get(),
    next = structuredClone(before);
  next.sandbox.limits.egress = "none";
  const initial = new Map<string, string>();
  for (const f of [local, cloud]) {
    const preview = await withOrgScope(f.orgId, () => facts.preview(f.orgId, owner.id, f.deviceId));
    initial.set(f.deviceId, preview.scopeRevision);
    await f.db
      .updateTable("conversations")
      .set({
        permission_profile: "full-access",
        permission_consent: JSON.stringify({
          deviceId: f.deviceId,
          scopeRevision: preview.scopeRevision,
        }),
      })
      .where("id", "=", f.root.id)
      .execute();
    const invocation = { ...f.invocation, ordinal: 0 };
    await withOrgScope(f.orgId, () =>
      intents.pending(
        f.ctx,
        invocation,
        { provider: "@permission-test", providerVersion: "test-1", generation: "1700000000000" },
        "stat",
        { path: "/work/file" },
        "holder",
        new AbortController().signal,
      ),
    );
    await withOrgScope(f.orgId, () => intents.admit(f.ctx, invocation));
  }
  await publisher.publish(before, next);
  const spy = vi.spyOn(config, "get").mockReturnValue(next);
  try {
    // the cloud instance's next use applies the narrowed limits and records its evidence again
    // before anything is admitted (B-15): applied limits wider than desired are never admitted
    const desired = await withOrgScope(cloud.orgId, () =>
      facts.devicePolicy({ orgId: cloud.orgId, deviceId: cloud.deviceId }),
    );
    await cloud.db
      .updateTable("device_instances")
      .set({
        instance_limits: JSON.stringify({ mode: desired.mode, network: desired.network }),
      })
      .where("device_id", "=", cloud.deviceId)
      .execute();
    await seedCloudEvidence(k, {
      orgId: cloud.orgId,
      deviceId: cloud.deviceId,
      provider: "@permission-test",
      version: "test-1",
    });
    for (const f of [local, cloud]) {
      const preview = await withOrgScope(f.orgId, () =>
        facts.preview(f.orgId, owner.id, f.deviceId),
      );
      // the network ceiling is a crossing ceiling of the consent fingerprint (local and cloud)
      expect(preview.scopeRevision).not.toBe(initial.get(f.deviceId));
      expect(preview.sandbox.networkMode).toBe("none");
      // a sandboxed native read reaches no network: nothing to revoke
      const row = await f.db
        .selectFrom("sandbox_operation_intents")
        .select("state")
        .where("run_id", "=", f.claim.runId)
        .executeTakeFirstOrThrow();
      expect(row.state).toBe("admitted");
      const scope = await withOrgScope(f.orgId, () =>
        k.app.get(SandboxOperationAuthority).resolve(f.ctx, "exec", new AbortController().signal),
      );
      expect(scope.profile).toBe("approve-for-me");
      expect(fileScopeOf(scope).kind).toBe("scoped");
      expect(scope.network).toEqual({ kind: "none" });
    }
  } finally {
    await publisher.publish(next, before);
    spy.mockRestore();
  }
});
it("first-use forTool binding orders authority before the real run fence against Profiles.set", async () => {
  const f = await operationFixture();
  await f.db
    .updateTable("conversations")
    .set({ device_id: null })
    .where("id", "=", f.root.id)
    .execute();
  await f.db
    .updateTable("devices")
    .set({ is_default: true })
    .where("id", "=", f.deviceId)
    .execute();
  const ready = barrier(),
    attempt = barrier(),
    locks = k.app.get(PermissionAuthorityLock),
    acquire = locks.acquire.bind(locks);
  let calls = 0;
  const spy = vi.spyOn(locks, "acquire").mockImplementation(async (subject, intent) => {
    if (subject.rootConversationId === f.root.id && intent.kind === "write") {
      if (++calls === 1) {
        await acquire(subject, intent);
        ready.resolve();
        await attempt.promise;
        return;
      }
      attempt.resolve();
    }
    return acquire(subject, intent);
  });
  const profile = withOrgScope(f.orgId, () =>
    k.app
      .get(PermissionProfilesService)
      .set(f.orgId, f.root.id, owner.id, { profile: "request-approval", expectedRevision: 0 }),
  );
  try {
    await ready.promise;
    const binding = withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () => k.app.get(ConversationDevices).forTool(f.orgId, f.root.id),
      ),
    );
    const result = await Promise.all([profile, binding]);
    expect(result[1]).toBe(f.deviceId);
    expect(
      (
        await f.db
          .selectFrom("conversations")
          .select("device_id")
          .where("id", "=", f.root.id)
          .executeTakeFirstOrThrow()
      ).device_id,
    ).toBe(f.deviceId);
  } finally {
    attempt.resolve();
    spy.mockRestore();
  }
});

it.each(["replaced", "cancelled"] as const)(
  "lazy binding still rejects a %s real execution after ordered authority",
  async (kind) => {
    const f = await operationFixture();
    await f.db
      .updateTable("conversations")
      .set({ device_id: null })
      .where("id", "=", f.root.id)
      .execute();
    await f.db
      .updateTable("devices")
      .set({ is_default: true })
      .where("id", "=", f.deviceId)
      .execute();
    const { runOutsideTransaction } = await import("../../src/infra/database/transaction-host.js");
    const ceilings = k.app.get(PermissionCeilingWrites),
      lock = ceilings.lock.bind(ceilings);
    let live = true;
    const spy = vi.spyOn(ceilings, "lock").mockImplementationOnce(async (subject, level) => {
      await lock(subject, level);
      if (kind === "cancelled") live = false;
      // another execution took the run: the prelude now runs after the fence's org row, so a
      // concurrent RunExecution.claim (which locks the org row too) would wait for this
      // transaction; the replaced execution id is what the fence's check then reads
      else
        await runOutsideTransaction(() =>
          kernelDb(raw)
            .updateTable("runs")
            .set({ execution_id: randomUUID() })
            .where("id", "=", f.claim.runId)
            .execute(),
        );
    });
    try {
      await expect(
        withOrgScope(f.orgId, () =>
          k.app.get(RunExecution).withClaim(
            f.claim,
            () => live,
            () => k.app.get(ConversationDevices).forTool(f.orgId, f.root.id),
          ),
        ),
      ).rejects.toMatchObject({ message: "execution revoked" });
      expect(
        (
          await f.db
            .selectFrom("conversations")
            .select("device_id")
            .where("id", "=", f.root.id)
            .executeTakeFirstOrThrow()
        ).device_id,
      ).toBeNull();
    } finally {
      spy.mockRestore();
    }
  },
);
it("native binary write/read above the old inline cap survives duplicate lookup", async () => {
  const bytes = new Uint8Array(2 * 1024 * 1024 + 37).fill(173);
  let writes = 0,
    reads = 0;
  const f = await operationFixture({
    operation: async () =>
      ({
        writeFile: async (_path: string, data: Uint8Array) => {
          writes++;
          expect(data.byteLength).toBe(bytes.byteLength);
          expect(data[bytes.length - 1]).toBe(173);
        },
        readFile: async () => {
          reads++;
          return { data: bytes, truncated: false };
        },
      }) as never,
  });
  const call = () =>
    withOrgScope(f.orgId, async () =>
      k.app.get(SandboxService).withOperations(
        f.ctx,
        f.invocation,
        async (h, p, _info, signal) => {
          await p.writeFile(h, "/work/file", bytes, signal);
          return p.readFile(h, "/work/file", { maxBytes: 10 * 1024 * 1024, signal });
        },
        new AbortController().signal,
      ),
    );
  for (let n = 0; n < 2; n++) {
    const result = await call();
    expect(result?.data.byteLength).toBe(bytes.length);
    expect(result?.data[0]).toBe(173);
  }
  expect({ writes, reads }).toEqual({ writes: 1, reads: 1 });
  bytes[0] = 174;
  await expect(call()).rejects.toThrow("different input");
  bytes[0] = 173;
  const readIntent = await f.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("run_id", "=", f.claim.runId)
    .where("method", "=", "readFile")
    .executeTakeFirstOrThrow();
  const chunk = await f.db
    .selectFrom("sandbox_operation_payload_chunks")
    .selectAll()
    .where("operation_id", "=", readIntent.operation_id)
    .where("slot", "=", "result")
    .orderBy("sequence", "desc")
    .executeTakeFirstOrThrow();
  expect(chunk.data.length).toBeLessThanOrEqual(65536);
  const corrupt = Buffer.from(chunk.data);
  corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1] ?? 0) ^ 1;
  await f.db
    .updateTable("sandbox_operation_payload_chunks")
    .set({ data: corrupt })
    .where("operation_id", "=", chunk.operation_id)
    .where("slot", "=", "result")
    .where("sequence", "=", chunk.sequence)
    .execute();
  await expect(call()).rejects.toMatchObject({ name: "SandboxOperationOutcomeUnknownError" });
  expect({ writes, reads }).toEqual({ writes: 1, reads: 1 });
  await f.db
    .deleteFrom("sandbox_operation_payload_chunks")
    .where("operation_id", "=", readIntent.operation_id)
    .where("slot", "=", "result")
    .where("sequence", "=", chunk.sequence)
    .execute();
  await expect(call()).rejects.toMatchObject({ name: "SandboxOperationOutcomeUnknownError" });
  expect({ writes, reads }).toEqual({ writes: 1, reads: 1 });
  const records = await f.db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("run_id", "=", f.claim.runId)
    .execute();
  await f.db
    .updateTable("sandbox_operation_intents")
    .set({ retain_until: new Date(0) })
    .where("run_id", "=", f.claim.runId)
    .execute();
  const job = new SandboxOperationReconcileJob(
    k.app.get(SandboxOperationIntents),
    k.app.get(KernelDb),
    k.app.get(DeviceProviders),
    k.app.get(SandboxService),
    k.app.get(BackgroundTaskStore),
    k.app.get(BackgroundTaskStopper),
    k.app.get(KernelConfigService),
  );
  for (const record of records) {
    await withOrgScope(f.orgId, () => job.reconcile(record.operation_id));
  }
  expect(
    await f.db
      .selectFrom("sandbox_operation_payload_chunks")
      .select("sequence")
      .where(
        "operation_id",
        "in",
        records.map((r) => r.operation_id),
      )
      .execute(),
  ).toEqual([]);
  await expect(call()).rejects.toMatchObject({ name: "SandboxOperationOutcomeUnknownError" });
  expect({ writes, reads }).toEqual({ writes: 1, reads: 1 });
});
it("Deliver-sized native data is retained without a whole-payload JSON allocation", async () => {
  const bytes = new Uint8Array(100 * 1024 * 1024).fill(39);
  let effects = 0;
  const f = await operationFixture({
    operation: async () =>
      ({
        readFile: async () => {
          effects++;
          return { data: bytes, truncated: false };
        },
      }) as never,
  });
  const call = () =>
    withOrgScope(f.orgId, () =>
      k.app
        .get(SandboxService)
        .withOperations(
          f.ctx,
          f.invocation,
          (h, p, _info, signal) =>
            p.readFile(h, "/work/delivery", { maxBytes: bytes.length, signal }),
          new AbortController().signal,
        ),
    );
  for (let n = 0; n < 2; n++) {
    const result = await call();
    expect(result?.data.byteLength).toBe(bytes.length);
    expect(result?.data[bytes.length - 1]).toBe(39);
  }
  expect(effects).toBe(1);
});
it("post-effect storage denial stays unknown, then reconciles oversized exec output with its stable ID", async () => {
  const result = {
    stdout: "x".repeat(2 * 1024 * 1024),
    stderr: "",
    exitCode: 0,
    truncated: false,
    timedOut: false,
  };
  let effects = 0;
  const recorded = new Map<string, typeof result>();
  const f = await operationFixture({
    operation: async (_h, scope) =>
      ({
        exec: async () => {
          if (!recorded.has(scope.operationId)) {
            effects++;
            recorded.set(scope.operationId, result);
          }
          return recorded.get(scope.operationId);
        },
      }) as never,
  });
  const intents = k.app.get(SandboxOperationIntents),
    fault = vi
      .spyOn(intents, "complete")
      .mockRejectedValueOnce(new SandboxScopeDeniedError("Injected storage serialization failure"));
  const call = (invocation = f.invocation) =>
    withOrgScope(f.orgId, () =>
      k.app.get(SandboxService).withOperations(
        f.ctx,
        invocation,
        (h, p, _i, signal) =>
          p.exec(h, {
            command: "side effect",
            timeoutMs: 1000,
            maxOutputBytes: 3 * 1024 * 1024,
            signal,
          }),
        new AbortController().signal,
      ),
    );
  try {
    await expect(call()).rejects.toMatchObject({ name: "SandboxOperationOutcomeUnknownError" });
  } finally {
    fault.mockRestore();
  }
  const row = await f.db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("run_id", "=", f.claim.runId)
    .executeTakeFirstOrThrow();
  expect(row.state).toBe("started-or-unknown");
  expect(row.result).toBeNull();
  await expect(call()).rejects.toMatchObject({ name: "SandboxOperationOutcomeUnknownError" });
  expect(effects).toBe(1);
  const claim = await f.claimReplacement();
  if (!claim) throw Error("Missing fresh claim");
  const next = { ...f.invocation, claim };
  for (let n = 0; n < 2; n++) {
    const value = await call(next);
    expect(value.stdout.length).toBe(result.stdout.length);
  }
  expect(effects).toBe(1);
  const updated = await withOrgScope(f.orgId, () => intents.read(row.operation_id));
  expect(updated.state).toBe("completed");
});

describe("approval-only profiles: the device sandbox in admission and the recorded context", () => {
  const OPEN_SUPPORT = {
    version: 2 as const,
    restricted: {
      filesystem: true as const,
      network: true as const,
      native: true as const,
      concurrentScopes: true as const,
    },
    boundary: "operation" as const,
    network: { openPublic: true, allowlist: true, perOperationHosts: true },
    outsideSandbox: true,
    background: false,
  };
  /** The org's allowlist names `example.com` (the platform list is empty here). */
  const orgHosts = (orgId: string) =>
    withOrgScope(orgId, () =>
      k.app
        .get(OrgSettingsService)
        .update(orgId, { deviceNetwork: { extraHosts: ["example.com"] } }, owner.id),
    );
  /** A local device whose runtime enforces the open network, its owner's network `network`. */
  async function sandboxFixture(network: "open" | "allowlist") {
    const f = await operationFixture({ permissionSupport: async () => OPEN_SUPPORT } as never, {
      evidence: false,
    });
    await seedInstalledEvidence(k, raw, {
      orgId: f.orgId,
      deviceId: f.deviceId,
      provider: "@permission-test",
      version: "test-1",
      report: OPEN_SUPPORT,
    });
    await orgHosts(f.orgId);
    // the device's own network choice, the same setting for every provider
    await f.db
      .updateTable("devices")
      .set({ network_mode: network, network_hosts: JSON.stringify(["example.com"]) })
      .where("id", "=", f.deviceId)
      .execute();
    return f;
  }
  const select = async (
    f: Awaited<ReturnType<typeof sandboxFixture>>,
    profile: "request-approval" | "approve-for-me" | "full-access",
  ) => {
    const preview = await withOrgScope(f.orgId, () =>
      k.app.get(PermissionFacts).preview(f.orgId, owner.id, f.deviceId),
    );
    await f.db
      .updateTable("conversations")
      .set({
        permission_profile: profile,
        permission_consent:
          profile === "full-access"
            ? JSON.stringify({ deviceId: f.deviceId, scopeRevision: preview.scopeRevision })
            : null,
      })
      .where("id", "=", f.root.id)
      .execute();
  };
  const context = (f: Awaited<ReturnType<typeof sandboxFixture>>) =>
    withOrgScope(f.orgId, async () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app
          .get(PermissionAuthorityLock)
          .acquire(
            { orgId: f.orgId, deviceId: f.deviceId, rootConversationId: f.root.id },
            { kind: "admit" },
          );
        return k.app.get(SandboxOperationAuthority).readContextLocked(
          {
            orgId: f.orgId,
            conversationId: f.root.id,
            accountId: owner.id,
            runId: f.claim.runId,
          },
          new AbortController().signal,
        );
      }),
    );

  it.each([
    ["request-approval", "open"],
    ["approve-for-me", "open"],
    ["full-access", "open"],
    ["request-approval", "allowlist"],
    ["approve-for-me", "allowlist"],
    ["full-access", "allowlist"],
  ] as const)(
    "%s with the owner's %s network: the context and admission agree",
    async (profile, network) => {
      const f = await sandboxFixture(network);
      await select(f, profile);
      const recorded = await context(f);
      const scope = await withOrgScope(f.orgId, () =>
        k.app.get(SandboxOperationAuthority).resolve(f.ctx, "exec", new AbortController().signal),
      );
      expect(recorded.effectiveProfile).toBe(profile);
      expect(scope.profile).toBe(profile);
      // the sandbox is the same under every profile: scoped, with the device's network
      expect(fileScopeOf(scope).kind).toBe("scoped");
      // the scope names the write roots and the project root; the readable directories stay the
      // recorded context's (what the device reads is its own rule)
      const scoped = fileScopeOf(scope);
      const fs = scoped.kind === "scoped" ? scoped : null;
      expect(recorded.scope?.filesystem).toMatchObject({
        kind: "scoped",
        writeDirectories: fs?.writeRoots,
      });
      expect(fs?.writeRoots).toEqual([recorded.scope?.workingRoot]);
      expect(scope.network).toEqual(
        network === "open"
          ? { kind: "open-public" }
          : { kind: "allowlist", hosts: ["example.com"] },
      );
      expect(recorded.scope?.network).toEqual(scope.network);
      expect(recorded.sandbox).toEqual({
        boundary: "operation",
        workingRoot: recorded.scope?.workingRoot,
        network: { kind: networkScopeOf(scope).kind, hostsCount: network === "open" ? 0 : 1 },
        outsideSandbox: true,
        outerNetwork: { kind: "host-environment" },
        perCallHosts: true,
      });
    },
  );

  it("a platform network ceiling narrowed to the allowlist revokes open-network work and keeps allowlist siblings", async () => {
    const f = await sandboxFixture("open");
    const intent = (network: object, method: "exec" | "stat" = "exec") => {
      const operationId = randomUUID();
      return {
        operationId,
        row: {
          operation_id: operationId,
          org_id: f.orgId,
          account_id: owner.id,
          device_id: f.deviceId,
          root_conversation_id: f.root.id,
          ordinal: 0,
          method,
          input_hash: "i",
          admission_hash: "a",
          granted_hosts: "[]",
          input: "{}",
          scope: JSON.stringify({
            operationId,
            admitBeforeMs: Date.now() + 30000,
            deviceId: f.deviceId,
            rootConversationId: f.root.id,
            profileRevision: 0,
            ceilingRevision: "c",
            profile: "full-access",
            actor: { accountId: owner.id, conversationId: f.root.id },
            tag: operationId,
            filesystem: { kind: "scoped", projectRoot: "/work", writeRoots: ["/work"] },
            network,
          }),
          epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
          provider: "@permission-test",
          provider_version: "test-1",
          instance_generation: "1700000000000",
          execution_id: randomUUID(),
          deadline: new Date(Date.now() + 60000),
          retain_until: new Date(Date.now() + 60000),
          state: "admitted" as const,
        },
      };
    };
    const open = intent({ kind: "open-public" });
    const sibling = intent({ kind: "allowlist", hosts: ["example.com"] });
    await f.db.insertInto("sandbox_operation_intents").values([open.row, sibling.row]).execute();
    const { SettingsService } = await import("../../src/identity/settings.js");
    // the platform writer re-checks its actor under the super admin lock
    await f.db
      .updateTable("accounts")
      .set({ is_super_admin: true })
      .where("id", "=", owner.id)
      .execute();
    await asPlatform("platform settings update in test", () =>
      k.app.get(SettingsService).update({ devicesNetwork: { ceiling: "allowlist" } }, owner.id),
    );
    const state = async (id: string) =>
      (
        await f.db
          .selectFrom("sandbox_operation_intents")
          .select("state")
          .where("operation_id", "=", id)
          .executeTakeFirstOrThrow()
      ).state;
    expect(await state(open.operationId)).toBe("revoked");
    expect(await state(sibling.operationId)).toBe("admitted");
    // the owed revoke reaches the queue either by the after-commit fast path (which deletes its
    // row) or by this relay pass: read the queued job, not the outbox row
    await drainOutbox(k.app, { jobName: "sandbox-operation-revoke" });
    const maintenance = k.app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME));
    expect(
      (await maintenance.getJob(`sandbox-operation-revoke-${open.operationId}`))?.data,
    ).toEqual({ operationId: open.operationId });
    expect(
      await maintenance.getJob(`sandbox-operation-revoke-${sibling.operationId}`),
    ).toBeUndefined();
    // widening the ceiling again resets Full consent with a recorded profile change
    await select(f, "full-access");
    await asPlatform("platform settings update in test", () =>
      k.app.get(SettingsService).update({ devicesNetwork: { ceiling: "open" } }, owner.id),
    );
    const root = await f.db
      .selectFrom("conversations")
      .select(["permission_profile", "permission_consent"])
      .where("id", "=", f.root.id)
      .executeTakeFirstOrThrow();
    expect(root).toEqual({ permission_profile: "approve-for-me", permission_consent: null });
    const changed = await f.db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", f.root.id)
      .where("type", "=", "permission_profile_changed")
      .execute();
    expect(changed.at(-1)?.payload).toMatchObject({
      oldProfile: "full-access",
      newProfile: "approve-for-me",
    });
    await f.db.deleteFrom("deployment_settings").where("key", "=", "devicesNetwork").execute();
    await f.db
      .updateTable("accounts")
      .set({ is_super_admin: false })
      .where("id", "=", owner.id)
      .execute();
  });

  it("an instance-boundary provider gives a whole-instance scope with no outside and no per-call hosts", async () => {
    const instance = {
      ...OPEN_SUPPORT,
      restricted: null,
      boundary: "instance" as const,
      network: { openPublic: true, allowlist: true, perOperationHosts: false },
      outsideSandbox: false,
    };
    const f = await operationFixture({ permissionSupport: async () => instance } as never, {
      evidence: false,
    });
    await f.db
      .updateTable("devices")
      .set({ network_mode: "allowlist", network_hosts: "[]" })
      .where("id", "=", f.deviceId)
      .execute();
    await orgHosts(f.orgId);
    await f.db
      .updateTable("device_instances")
      .set({
        instance_limits: JSON.stringify({
          mode: "auto",
          network: { kind: "allowlist", hosts: ["example.com"] },
        }),
      })
      .where("device_id", "=", f.deviceId)
      .execute();
    await seedInstalledEvidence(k, raw, {
      orgId: f.orgId,
      deviceId: f.deviceId,
      provider: "@permission-test",
      version: "test-1",
      report: instance,
    });
    for (const profile of ["request-approval", "approve-for-me", "full-access"] as const) {
      await select(f as never, profile);
      const preview = await withOrgScope(f.orgId, () =>
        k.app.get(PermissionFacts).preview(f.orgId, owner.id, f.deviceId),
      );
      expect(preview.availability.state).toBe("supported");
      expect(preview.outsideSandboxCeiling).toBe(false);
      const scope = await withOrgScope(f.orgId, () =>
        k.app.get(SandboxOperationAuthority).resolve(f.ctx, "exec", new AbortController().signal),
      );
      expect(scope.profile).toBe(profile);
      expect(scope.filesystem).toMatchObject({ kind: "scoped", writeRoots: ["/", "/work"] });
      expect(Object.keys(fileScopeOf(scope))).not.toContain("readRoots");
      const recorded = await context(f as never);
      expect(recorded.sandbox).toMatchObject({ boundary: "instance", outsideSandbox: false });
      expect(recorded.scope?.network).toEqual(scope.network);
    }
  });

  it("an instance report naming why it is unavailable reads as unsupported and refuses a native call", async () => {
    // a stale image or a digest mismatch: every network flag false, no background
    const stale = {
      ...OPEN_SUPPORT,
      restricted: null,
      boundary: "instance" as const,
      network: { openPublic: false, allowlist: false, perOperationHosts: false },
      outsideSandbox: false,
      background: false,
      unavailableReason: "The instance runs a stale image",
    };
    const f = await operationFixture({ permissionSupport: async () => stale } as never, {
      evidence: false,
    });
    await f.db
      .updateTable("devices")
      .set({ network_mode: "allowlist", network_hosts: "[]" })
      .where("id", "=", f.deviceId)
      .execute();
    await orgHosts(f.orgId);
    await f.db
      .updateTable("device_instances")
      .set({
        instance_limits: JSON.stringify({
          mode: "auto",
          network: { kind: "allowlist", hosts: ["example.com"] },
        }),
      })
      .where("device_id", "=", f.deviceId)
      .execute();
    await seedInstalledEvidence(k, raw, {
      orgId: f.orgId,
      deviceId: f.deviceId,
      provider: "@permission-test",
      version: "test-1",
      report: stale,
    });
    await select(f as never, "request-approval");
    const preview = await withOrgScope(f.orgId, () =>
      k.app.get(PermissionFacts).preview(f.orgId, owner.id, f.deviceId),
    );
    expect(preview.availability).toMatchObject({
      state: "unsupported",
      reason: "The instance runs a stale image",
    });
    await expect(
      withOrgScope(f.orgId, () =>
        k.app
          .get(SandboxOperationAuthority)
          .resolve(f.ctx, "readFile", new AbortController().signal),
      ),
    ).rejects.toThrow("The instance runs a stale image");
  });
});
