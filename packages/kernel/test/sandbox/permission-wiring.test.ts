import { randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { MODULE_METADATA } from "@nestjs/common/constants.js";
import { ModulesContainer } from "@nestjs/core";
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
import { KernelConfigSchema } from "../../src/config/schema.js";
import { ConversationsModule } from "../../src/conversations/conversations.module.js";
import { PermissionProfileStore } from "../../src/conversations/permission-profile-store.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DevicesModule } from "../../src/devices/devices.module.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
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
import { seedInstalledEvidence } from "../helpers/installed-evidence.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { enableModelProviders, startKernel, type TestKernel } from "../helpers/runs.js";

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
      // Match the installed open-public generation in operationFixture before observing dispatch.
      devices: { network: { mode: "open" } },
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
      "report",
      "kill",
      "startBackground",
      "backgroundStatus",
      "backgroundTail",
      "exec",
      "readFile",
      "writeFile",
      "stat",
      "list",
      "scan",
    ].map((method) => [method, neverProbe]),
  );
  k.app.get(DeviceProviders).register({
    plugin: "@permission-test",
    version: KERNEL_VERSION,
    impl: {
      ...impl,
      declarations: {
        owner: false,
        privateHosts: false,
        egressAllowlist: true,
        outsideSandbox: false,
        hostServices: false,
      },
    } as unknown as DeviceProvider,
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
      .set({ device_policy: "auto", device_id: deviceId })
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
    for (const name of ["create", "createFileSystem", "resume", "suspend", "destroy"] as const)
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
      declarations: {
        owner: false,
        privateHosts: false,
        egressAllowlist: true,
        outsideSandbox: false,
        hostServices: false,
      },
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
  await db
    .updateTable("conversations")
    .set({ device_policy: "selected", device_id: deviceId })
    .where("id", "=", root.id)
    .execute();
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
  expect(scope.rules.writeRoots).toBe("instance");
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

import { type DeviceProvider, type OperationRules, ToolError } from "@capybara-hq/plugin-sdk";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import {
  runOutsideTransaction,
  TransactionHost,
} from "../../src/infra/database/transaction-host.js";
import { type ExecutionClaim, RunExecution } from "../../src/runtime/run-execution.js";
import { DeviceReports } from "../../src/sandbox/device-reports.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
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
    .set({ device_policy: "auto", device_id: f.deviceId })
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
        networkGeneration: 0,
        mode: "auto",
        network: { kind: "open-public", hosts: [] },
      }),
    })
    .execute();
  const scopes: OperationRules[] = [];
  const provider = {
    declarations: {
      owner: false,
      privateHosts: false,
      egressAllowlist: true,
      outsideSandbox: false,
      hostServices: false,
    },
    async stat(_h: unknown, { rules }: { rules: OperationRules }, signal: AbortSignal) {
      scopes.push(rules);
      signal.throwIfAborted();
      return { size: 1, isDir: false };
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
  expect(f.scopes.map((s) => s.writeRoots)).toEqual(["instance", "instance"]);
  const jobs = await f.db
    .selectFrom("outbox")
    .select("job_name")
    .where("org_id", "=", f.orgId)
    .execute();
  expect(
    jobs.filter((j) => j.job_name.startsWith("sandbox-operation")).map((j) => j.job_name),
  ).toEqual([]);
});
it("rejects a superseded network publication before the next operation", async () => {
  const f = await operationFixture();
  const service = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () =>
    service.withOperations(
      f.ctx,
      f.invocation,
      async (h, p, _info, signal) => {
        await p.stat(h, "/work/file", signal);
        await f.db
          .updateTable("device_instances")
          .set({
            instance_limits: JSON.stringify({
              mode: "auto",
              network: { kind: "open-public", hosts: [] },
              networkGeneration: 99,
            }),
          })
          .where("device_id", "=", f.deviceId)
          .execute();
        await expect(p.stat(h, "/work/other", signal)).rejects.toThrow();
      },
      new AbortController().signal,
    ),
  );
  expect(f.scopes).toHaveLength(1);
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
    expect(f.scopes[0]?.writeRoots).toBe("instance");
  } finally {
    spy.mockRestore();
    admissionAttempt.resolve();
  }
});
it("a stale execution claim cannot dispatch even a native read", async () => {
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
});

it("replacing a device report invalidates authority without a runtime probe", async () => {
  let revision = "r1";
  const f = await operationFixture({
    async report() {
      return { revision, description: { en: "Test device" }, home: null, limits: [], reset: false };
    },
  });
  const reports = k.app.get(DeviceReports);
  const resolve = () =>
    withOrgScope(f.orgId, () =>
      k.app.get(SandboxOperationAuthority).resolve(f.ctx, "stat", new AbortController().signal),
    );
  await expect(reports.changed("@another-provider", f.deviceId)).resolves.toBe("not-served");
  await expect(
    withOrgScope(randomUUID(), () => reports.changed("@permission-test", f.deviceId)),
  ).resolves.toBe("not-served");
  // The initial report leaves the epoch unchanged. The same revision keeps the pending admission.
  expect(await reports.changed("@permission-test", f.deviceId)).toBe("same");
  const first = await resolve();
  expect(await reports.changed("@permission-test", f.deviceId)).toBe("same");
  expect((await resolve()).ceilingRevision).toBe(first.ceilingRevision);
  revision = "r2";
  expect(await reports.changed("@permission-test", f.deviceId)).toBe("bumped");
  expect((await resolve()).ceilingRevision).not.toBe(first.ceilingRevision);
  const stored = await withOrgScope(f.orgId, () => reports.read(f.orgId, f.deviceId));
  expect(stored?.revision).toBe(revision);
  expect(stored).not.toHaveProperty("support");
});

it.each(["error", "unavailable"] as const)("a write answered %s cannot run twice", async (kind) => {
  let calls = 0;
  const f = await operationFixture({
    async writeFile() {
      calls++;
      throw new ToolError("storage refused", { kind });
    },
  });
  const invoke = () =>
    withOrgScope(f.orgId, () =>
      k.app
        .get(SandboxService)
        .withOperations(
          f.ctx,
          f.invocation,
          (h, p, _info, signal) => p.writeFile(h, "/work/file", new Uint8Array([1]), signal),
          new AbortController().signal,
        ),
    );
  await expect(invoke()).rejects.toThrow();
  await expect(invoke()).rejects.toThrow();
  expect(calls).toBe(1);
});

it("trusted marker read, recheck and write use native operations before the user call", async () => {
  const sequence: string[] = [];
  const f = await operationFixture({
    async readFile(_h, { rules }) {
      expect(rules.privateHosts).toEqual([]);
      sequence.push("prepare-read");
      return null;
    },
    async writeFile(_h, { rules }) {
      expect(rules.outsideSandbox).toBeUndefined();
      sequence.push("prepare-write");
    },
    async stat() {
      sequence.push("user");
      return null;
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
});
it("authority is read after waiting for the shared lease", async () => {
  const f = await operationFixture(),
    leases = k.app.get(SandboxLeases),
    blocked = barrier();
  const exclusive = await leases.tryExclusive(f.deviceId);
  expect(exclusive).not.toBeNull();
  const unexpected = barrier();
  const takeExclusive = leases.tryExclusive.bind(leases);
  const writer = vi.spyOn(leases, "tryExclusive").mockImplementation((...args) => {
    if (args[0] === f.deviceId) unexpected.resolve();
    return takeExclusive(...args);
  });
  const shared = leases.tryShared.bind(leases),
    spy = vi.spyOn(leases, "tryShared").mockImplementation(async (...args) => {
      const r = await shared(...args);
      if (!r && args[0] === f.deviceId) blocked.resolve();
      return r;
    });
  const authority = k.app.get(SandboxOperationAuthority);
  const resolve = authority.resolveInvocation.bind(authority);
  const results: Awaited<ReturnType<typeof resolve>>[] = [];
  const reads = vi.spyOn(authority, "resolveInvocation").mockImplementation(async (...args) => {
    const resolved = await resolve(...args);
    results.push(resolved);
    return resolved;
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
    expect(
      await Promise.race([
        blocked.promise.then(() => "waiting for shared"),
        unexpected.promise.then(() => "requested exclusive"),
        work.then(() => "finished early"),
      ]),
    ).toBe("waiting for shared");
    expect(reads).not.toHaveBeenCalled();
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
    writer.mockRestore();
    try {
      await exclusive?.release();
      await work;
    } finally {
      reads.mockRestore();
    }
  }
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    rootConversationId: f.root.id,
    profileRevision: 1,
    profile: "request-approval",
  });
  expect(f.scopes[0]?.writeRoots).toBe("instance");
});

it("instance recreation preserves consent for the same roots and resets it before changed roots are usable", async () => {
  let workspace = "/work";
  const f = await operationFixture({
    resume: async () => "gone",
    destroy: async () => {},
    createFileSystem: async () => ({ id: "fs" }),
    create: async () => ({ id: "replacement", roots: { ...DEFAULT_SANDBOX_ROOTS, workspace } }),
    kill: async (_h, { tags }) => ({ killed: [], stopped: tags }),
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
it("preserves a write's replay slot when its preflight reads change", async () => {
  const writeFile = vi.fn(async () => {});
  const f = await operationFixture({ writeFile });
  const write = (preflight: boolean) =>
    withOrgScope(f.orgId, () =>
      k.app.get(SandboxService).withOperations(
        f.ctx,
        f.invocation,
        async (h, provider, _info, signal) => {
          if (preflight) await provider.stat(h, "/work/file", signal);
          await provider.writeFile(h, "/work/file", Uint8Array.of(42), signal);
        },
        new AbortController().signal,
      ),
    );
  await write(true);
  await write(false);
  expect(writeFile).toHaveBeenCalledOnce();
});

it("native binary write/read above the old inline cap survives duplicate lookup", async () => {
  const bytes = new Uint8Array(2 * 1024 * 1024 + 37).fill(173);
  let writes = 0,
    reads = 0;
  const f = await operationFixture({
    writeFile: async (_h, { bytes: data }) => {
      writes++;
      // Deep equality walks millions of indices and can starve the profile heartbeat.
      expect(Buffer.compare(data, bytes)).toBe(0);
    },
    readFile: async () => {
      reads++;
      return { data: bytes, truncated: false };
    },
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
  expect({ writes, reads }).toEqual({ writes: 1, reads: 2 });
  bytes[0] = 174;
  await expect(call()).rejects.toThrow("different input");
  bytes[0] = 173;
  const rows = await f.db
    .selectFrom("sandbox_operation_intents")
    .select("method")
    .where("device_id", "=", f.deviceId)
    .execute();
  expect(rows).toEqual([{ method: "writeFile" }]);
});

it("Deliver-sized native data is retained without a whole-payload JSON allocation", async () => {
  const bytes = new Uint8Array(100 * 1024 * 1024).fill(39);
  let effects = 0;
  const f = await operationFixture({
    async readFile() {
      effects++;
      return { data: bytes, truncated: false };
    },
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
  expect(effects).toBe(2);
});

it.each(["request-approval", "approve-for-me", "full-access"] as const)(
  "keeps instance rules under %s",
  async (profile) => {
    const f = await operationFixture();
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: profile })
      .where("id", "=", f.root.id)
      .execute();
    const authority = k.app.get(SandboxOperationAuthority);
    const scope = await withOrgScope(f.orgId, () =>
      authority.resolve(f.ctx, "exec", new AbortController().signal),
    );
    expect(scope.rules).toEqual({
      writeRoots: "instance",
      privateHosts: [],
      publicNetwork: "open",
    });
    expect(scope).not.toHaveProperty("filesystem");
  },
);
