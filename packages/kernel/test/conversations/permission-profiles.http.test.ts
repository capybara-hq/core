import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DEFAULT_SANDBOX_ROOTS, type DeviceProvider } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceAccess } from "../../src/devices/access.js";
import { Delegations } from "../../src/devices/delegations.service.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import type { ApiTokenService } from "../../src/identity/api-tokens.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { RunControl as RunControlService } from "../../src/runtime/run-control.js";
import { ensureRunJobId } from "../../src/runtime/run-jobs.js";
import { RunQueue } from "../../src/runtime/run-queue.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { KERNEL_VERSION } from "../../src/version.js";
import { truncateTables } from "../helpers/db.js";
import { decisionState, seedDormant } from "../helpers/dormant-grants.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { seedInstalledEvidence, seedOutsideConsent } from "../helpers/installed-evidence.js";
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
let tokens: ApiTokenService;
let owner: Account;

const PW = "correct horse battery";

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5, rls: "enforce" },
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
  tokens = apiTokensFor(db);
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
 * A provider every operation of which throws: a read-only permission API that reaches it fails.
 * `contract: false` leaves out the scoped operation factory (an outdated provider plugin).
 */
function neverProbingProvider(): DeviceProvider {
  const neverProbe = async () => {
    throw new Error("Read-only permission API attempted a provider operation");
  };
  const methods = [
    "createFileSystem",
    "destroyFileSystem",
    "destroyFileSystemByName",
    "create",
    "resume",
    "suspend",
    "destroy",
    "destroyByName",
    "kill",
    "exec",
    "readFile",
    "writeFile",
    "stat",
    "list",
    "scan",

    "status",
    "tail",
  ];
  return {
    ...Object.fromEntries(methods.map((m) => [m, neverProbe])),
    declarations: {
      owner: true,
      privateHosts: true,
      outsideSandbox: true,
      egressAllowlist: false,
      hostServices: false,
    },
  } as unknown as DeviceProvider;
}

/**
 * A device of an in-process provider with a signed-in machine: `@permission-test`, or
 * `@permission-dial-in`, which serves dial-in machines (the project reach authority's path).
 */
async function localDevice(orgId: string, name = "Laptop", provider = "@permission-test") {
  const impl = neverProbingProvider();
  k.app.get(DeviceProviders).register({
    plugin: provider,
    version: KERNEL_VERSION,
    impl:
      provider === "@permission-dial-in"
        ? ({ ...impl, dialIn: { onHello: async () => ({ ok: true }) } } as DeviceProvider)
        : impl,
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
      provider,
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

async function deviceGrant(orgId: string, deviceId: string) {
  const db = kernelDb(raw);
  const { id: machineId } = await db
    .selectFrom("device_machines")
    .select("id")
    .where("device_id", "=", deviceId)
    .executeTakeFirstOrThrow();
  const { epoch } = await seedOutsideConsent(
    db,
    { orgId, deviceId, accountId: owner.id },
    machineId,
  );
  return { machineId, epoch, ceilingRevision: 1, expectedRevision: 0, scope: { kinds: [] } };
}
async function confirmFull(req: Req, orgId: string, deviceId: string, id: string) {
  const grant = await deviceGrant(orgId, deviceId);
  const url = `/api/v1/orgs/${orgId}/conversations/${id}/permissions`;
  const current = (await req({ method: "GET", url })).json();
  const patch = await req({
    method: "PATCH",
    url,
    payload: {
      profile: "full-access",
      deviceGrant: grant,
      expectedRevision: current.revision,
      consentScopeRevision: current.scopeRevision,
    },
  });
  expect(patch.statusCode, patch.body).toBe(200);
  return grant;
}

async function providerAllowsNoOutside(deviceId: string): Promise<void> {
  const row = await kernelDb(raw)
    .selectFrom("devices")
    .select("provider")
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  const providers = k.app.get(DeviceProviders);
  const entry = providers.forDevice(row.provider);
  if (!entry) throw new Error("Missing provider");
  providers.register({
    ...entry,
    impl: { ...entry.impl, declarations: { ...entry.impl.declarations, outsideSandbox: false } },
  });
}

async function outsideFixture() {
  const req = await session("owner");
  const orgId = await createOrg(req);
  const agentId = await createAgent(req, orgId);
  const deviceId = await localDevice(orgId);
  const db = kernelDb(raw);
  const accountId = owner.id;
  const { scope: _, expectedRevision, ...enrollment } = await deviceGrant(orgId, deviceId);
  await db
    .deleteFrom("device_owner_consents")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();
  const base = `/api/v1/orgs/${orgId}`;
  const device = `${base}/devices/${deviceId}`;
  const grant = {
    ...enrollment,
    expectedRevision,
    scope: { kinds: ["outside-sandbox"] },
    outsideConsent: { enabled: false, revision: 0, enable: true },
  };
  const first = (deviceGrant = grant, clientMessageId = randomUUID()) =>
    req({
      method: "POST",
      url: `${base}/conversations/first-message`,
      payload: {
        agentId,
        deviceId,
        permission: { profile: "approve-for-me", deviceGrant },
        message: { text: "Hi", clientMessageId },
      },
    });
  const conversationId = randomUUID();
  await db
    .insertInto("conversations")
    .values({
      id: conversationId,
      org_id: orgId,
      agent_id: agentId,
      account_id: accountId,
      device_id: deviceId,
      kind: "chat",
      source: "web",
    })
    .execute();
  const url = `${base}/conversations/${conversationId}/permissions`;
  const patch = (body: object = grant) =>
    req({
      method: "PATCH",
      url,
      payload: { profile: "approve-for-me", expectedRevision: 0, deviceGrant: body },
    });
  const post = (body: object) =>
    req({ method: "POST", url: `${device}/delegations`, payload: body });
  const newTask = async () => {
    const { scope, ...flat } = grant;
    const taskId = randomUUID();
    const task = await db
      .insertInto("automations")
      .values({
        id: taskId,
        org_id: orgId,
        agent_id: agentId,
        account_id: accountId,
        device_id: deviceId,
        name: "Task",
        prompt: "Check",
        trigger: JSON.stringify({ kind: "event" }),
        mode: "new",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return {
      ...flat,
      kinds: scope.kinds,
      taskId,
      taskUpdatedAt: task.updated_at.toISOString(),
      expectedTaskRevision: task.device_grant_revision,
    };
  };
  const state = () => decisionState(db, orgId, deviceId);
  return {
    db,
    req,
    orgId,
    agentId,
    accountId,
    deviceId,
    conversationId,
    enrollment,
    grant,
    device,
    url,
    first,
    patch,
    post,
    state,
    newTask,
  };
}

describe("outside consent with auto mode", () => {
  it.each(["first", "patch", "device", "task"])(
    "commits one switch and the reviewed grant via %s",
    async (route) => {
      const f = await outsideFixture();
      const { scope, ...flat } = f.grant;
      const taskGrant = await f.newTask();
      const before = await f.state();
      const response =
        route === "first"
          ? await f.first()
          : route === "patch"
            ? await f.patch()
            : route === "task"
              ? await f.post(taskGrant)
              : await f.post({
                  ...flat,
                  kinds: scope.kinds,
                  conversationId: f.conversationId,
                  profile: "full-access",
                  expectedProfileRevision: 0,
                  consentScopeRevision: (await f.req({ method: "GET", url: f.url })).json()
                    .scopeRevision,
                });
      expect(response.statusCode, response.body).toBe(route === "patch" ? 200 : 201);
      const after = await f.state();
      const actual = after.grants[0];
      const target =
        route === "task"
          ? { taskId: taskGrant.taskId }
          : {
              conversationId:
                route === "first" ? response.json().conversation.id : f.conversationId,
            };
      expect(after.grants).toHaveLength(1);
      expect(actual?.scope).not.toHaveProperty("outsideConsent");
      expect(after.consents).toMatchObject([
        { kind: "outsideSandbox", revision: 1, revoked_at: null },
      ]);
      expect(after.epochs[0]?.revision).toBe((before.epochs[0]?.revision ?? 0) + 1);
      const audits = () =>
        f.db
          .selectFrom("audit_events")
          .select(["actor_account_id", "target", "detail"])
          .where("org_id", "=", f.orgId)
          .where("action", "=", "device.owner_consent_changed")
          .execute();
      expect(await audits()).toMatchObject([
        {
          actor_account_id: f.accountId,
          target: after.consents[0]?.id,
          detail: {
            ...target,
            grantId: actual?.id,
            grantRevision: 1,
            revision: 1,
            machineId: f.enrollment.machineId,
            epoch: f.enrollment.epoch,
          },
        },
      ]);
      if (route === "task") {
        const edit = await f.post({
          ...taskGrant,
          expectedRevision: 1,
          outsideConsent: { enabled: true, revision: 1 },
          kinds: [...scope.kinds, "directory"],
          directories: ["/extra"],
        });
        expect(edit.statusCode, edit.body).toBe(201);
        expect(edit.json().delegation.revision).toBe(2);
        expect(await audits()).toHaveLength(1);
        const root = await f.patch({ ...f.grant, outsideConsent: { enabled: true, revision: 1 } });
        expect(root.statusCode, root.body).toBe(200);
        const revoked = await f.req({
          method: "DELETE",
          url: `${f.device}/machine-consents`,
          payload: { ...f.enrollment, kind: "outsideSandbox", expectedRevision: 1 },
        });
        expect(revoked.statusCode, revoked.body).toBe(204);
        expect((await f.state()).grants.filter((g) => !g.revoked_at)).toHaveLength(0);
      }
    },
  );
  it.each(["root", "task"] as const)(
    "blocks first send and another target for a dormant %s",
    async (target) => {
      const f = await outsideFixture();
      await seedDormant(f, target);
      const before = await f.state();
      const events = () =>
        f.db.selectFrom("conversation_events").select(["conversation_id", "seq"]).execute();
      const previous = await events();
      const dispatch = vi.spyOn(k.app.get(RunControlService), "ensureRunAfterCommit");
      try {
        const first = await f.first();
        expect(first.statusCode, first.body).toBe(409);
        expect(first.json().error.code).toBe("outside_grant_conflict");
        expect(await events()).toEqual(previous);
        expect(dispatch).not.toHaveBeenCalled();
        expect(await f.state()).toEqual(before);
      } finally {
        dispatch.mockRestore();
      }
      if (target === "task") {
        expect((await f.patch()).json().error.code).toBe("outside_grant_conflict");
      } else {
        const blocked = await f.post(await f.newTask());
        expect(blocked.json().error.code).toBe("outside_grant_conflict");
      }
      expect(await f.state()).toEqual(before);
    },
  );
  it("rejects a nonzero grant revision on first send as stale", async () => {
    const f = await outsideFixture();
    const before = await f.state();
    const result = await f.first({ ...f.grant, expectedRevision: 1 });
    expect(result.statusCode, result.body).toBe(409);
    expect(await f.state()).toEqual(before);
  });
  it("refuses a token, a stale full preview and mismatched consent without side effects", async () => {
    const f = await outsideFixture();
    const { token } = await tokens.createPersonal(owner.id, { name: "test" });
    const before = await f.state();
    const patch = { expectedRevision: 0, profile: "approve-for-me", deviceGrant: f.grant };
    expect(
      (
        await k.http.inject({
          method: "PATCH",
          url: f.url,
          headers: { authorization: `Bearer ${token}` },
          payload: patch,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await f.req({
          method: "PATCH",
          url: f.url,
          payload: { ...patch, profile: "full-access", consentScopeRevision: "stale" },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await f.patch({ ...f.grant, outsideConsent: { enabled: true, revision: 0 } })).statusCode,
    ).toBe(409);
    expect((await f.patch({ ...f.grant, scope: { kinds: [] } })).statusCode).toBe(400);
    expect((await f.patch({ ...f.grant, epoch: "stale" })).statusCode).toBe(409);
    expect(await f.state()).toEqual(before);
  });
  it.each(["lowered", "pending"])(
    "does not widen access when the ceiling is %s",
    async (status) => {
      const f = await outsideFixture();
      const { epoch, machineId } = f.enrollment;
      const expected = {
        epoch,
        revision: 1,
        outsideSandbox: status === "pending",
        hostServices: false,
      };
      await f.db
        .updateTable("device_machines")
        .set({
          consent: JSON.stringify(expected),
          pending_ceiling_reductions: JSON.stringify(
            status === "pending"
              ? [{ lower: { epoch, revision: 1, hostServices: false }, expected }]
              : [],
          ),
        })
        .where("org_id", "=", f.orgId)
        .where("id", "=", machineId)
        .execute();
      const before = await f.state();
      expect((await f.patch()).statusCode).toBe(409);
      expect(await f.state()).toEqual(before);
    },
  );
  it("cannot exempt another dormant grant while confirming the exact current root", async () => {
    const f = await outsideFixture();
    await seedDormant(f, "root");
    await seedDormant(f, "task");
    const before = await f.state();
    expect((await f.patch({ ...f.grant, expectedRevision: 1 })).json().error.code).toBe(
      "outside_grant_conflict",
    );
    expect(await f.state()).toEqual(before);
  });
  it("enables an unchanged reviewed grant without increasing its revision", async () => {
    const f = await outsideFixture();
    const id = await seedDormant(f, "root");
    await f.db
      .updateTable("conversations")
      .set({ permission_profile: "approve-for-me" })
      .where("org_id", "=", f.orgId)
      .where("id", "=", f.conversationId)
      .execute();
    const before = await f.state();
    const result = await f.patch({ ...f.grant, expectedRevision: 1 });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().delegation).toMatchObject({ id, revision: 1 });
    const after = await f.state();
    expect(after.consents).toHaveLength(1);
    expect(after.epochs[0]?.revision).toBe(1);
    expect(after.grants).toEqual(before.grants);
    expect(after.modes).toEqual(before.modes);
    expect(after.audits).toHaveLength(before.audits.length + 1);
    expect(await grantAudits(f)).toEqual([
      {
        action: "device.owner_consent_changed",
        target: after.consents[0]?.id,
        detail: expect.objectContaining({
          conversationId: f.conversationId,
          grantId: id,
          grantRevision: 1,
        }),
      },
    ]);
  });

  async function grantAudits(f: Awaited<ReturnType<typeof outsideFixture>>) {
    return f.db
      .selectFrom("audit_events")
      .select(["action", "target", "detail"])
      .where("org_id", "=", f.orgId)
      .where("action", "in", [
        "device.owner_consent_changed",
        "device.delegation_scope_changed",
        "device.delegation_granted",
      ])
      .orderBy("action")
      .execute();
  }

  it("enables a dormant task through a reviewed edit of that same task revision", async () => {
    const f = await outsideFixture();
    const id = await seedDormant(f, "task");
    const task = await f.db
      .selectFrom("automations")
      .select(["id", "updated_at", "device_grant_revision"])
      .where("org_id", "=", f.orgId)
      .executeTakeFirstOrThrow();
    const edited = await f.post({
      ...f.enrollment,
      taskId: task.id,
      taskUpdatedAt: task.updated_at.toISOString(),
      expectedTaskRevision: task.device_grant_revision,
      expectedRevision: 1,
      outsideConsent: f.grant.outsideConsent,
      kinds: ["outside-sandbox", "directory"],
      directories: ["/extra"],
    });
    expect(edited.statusCode, edited.body).toBe(201);
    const after = await f.state();
    expect(after.grants).toMatchObject([
      {
        id,
        task_id: task.id,
        revision: 2,
        revoked_at: null,
        scope: {
          kinds: ["directory", "outside-sandbox"],
          directories: ["/extra"],
          taskRevision: task.device_grant_revision,
        },
      },
    ]);
    expect(after.consents).toMatchObject([{ revision: 1, revoked_at: null }]);
    expect(after.epochs).toMatchObject([{ revision: 1 }]);
    expect(await grantAudits(f)).toMatchObject([
      { action: "device.delegation_scope_changed", target: id, detail: { revision: 2 } },
      {
        action: "device.owner_consent_changed",
        target: after.consents[0]?.id,
        detail: { taskId: task.id, grantId: id, grantRevision: 2 },
      },
    ]);
  });

  it("recovers a missed first start on replay after withdrawal with the ensure-run outbox still pending", async () => {
    const f = await outsideFixture();
    const key = randomUUID();
    const send = () => f.first(f.grant, key);
    const start = vi
      .spyOn(k.app.get(RunQueue), "ensureRun")
      .mockRejectedValueOnce(new Error("Missed direct start"));
    try {
      const first = await send();
      expect(first.statusCode, first.body).toBe(201);
      const { conversation, event } = first.json();
      const runs = () =>
        f.db
          .selectFrom("runs")
          .select(["id", "trigger_seq"])
          .where("conversation_id", "=", conversation.id)
          .execute();
      const pending = () =>
        f.db
          .selectFrom("outbox")
          .select(["id", "job_id"])
          .where("org_id", "=", f.orgId)
          .where("job_name", "=", "ensure-run")
          .execute();
      expect(start).toHaveBeenCalledWith(conversation.id);
      expect(await runs()).toEqual([]);
      const owed = await pending();
      expect(owed).toMatchObject([{ job_id: ensureRunJobId(conversation.id, event.seq) }]);
      const off = await f.req({
        method: "DELETE",
        url: `${f.device}/machine-consents`,
        payload: { ...f.enrollment, kind: "outsideSandbox", expectedRevision: 1 },
      });
      expect(off.statusCode, off.body).toBe(204);
      // Recovery may owe new run work. Only the original backstop must stay untouched.
      const decisions = async () => {
        const { consents, grants, modes, epochs, audits } = await f.state();
        return { consents, grants, modes, epochs, audits };
      };
      const withdrawn = await decisions();
      expect(withdrawn.consents).toMatchObject([{ revision: 2, revoked_at: expect.any(Date) }]);
      expect(withdrawn.grants).toMatchObject([{ revision: 2, revoked_at: expect.any(Date) }]);
      start.mockClear();
      const replay = await send();
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toMatchObject({ conversation: { id: conversation.id }, event });
      expect(start).toHaveBeenCalledWith(conversation.id);
      const recovered = await runs();
      expect(recovered.map((r) => Number(r.trigger_seq))).toEqual([event.seq]);
      expect((await send()).statusCode).toBe(200);
      const changed = await f.first(
        { ...f.grant, outsideConsent: { ...f.grant.outsideConsent, revision: 2 } },
        key,
      );
      expect(changed.statusCode, changed.body).toBe(409);
      expect(await decisions()).toEqual(withdrawn);
      expect(await runs()).toEqual(recovered);
      expect(await pending()).toEqual(owed);
    } finally {
      start.mockRestore();
    }
  });

  it("rejects stale off evidence after an enable and withdrawal", async () => {
    const f = await outsideFixture();
    for (const [expectedRevision, method] of [
      [0, "POST"],
      [1, "DELETE"],
    ] as const) {
      const res = await f.req({
        method,
        url: `${f.device}/machine-consents`,
        payload: { ...f.enrollment, kind: "outsideSandbox", expectedRevision },
      });
      expect(res.statusCode, res.body).toBe(method === "POST" ? 201 : 204);
    }
    const before = await f.state();
    expect((await f.patch()).statusCode).toBe(409);
    expect(await f.state()).toEqual(before);
    expect(
      (await f.patch({ ...f.grant, outsideConsent: { ...f.grant.outsideConsent, revision: 2 } }))
        .statusCode,
    ).toBe(200);
  });
  it("does not reserve an invisible or absent existing root under enforced org scope", async () => {
    const f = await outsideFixture();
    const other = await createOrg(f.req);
    const foreign = await createConv(f.req, other, await createAgent(f.req, other));
    const db = k.app.get(KernelDb);
    const locks = k.app.get(PermissionAuthorityLock);
    const before = await f.state();
    await withOrgScope(f.orgId, async () => {
      const rows = await db
        .selectFrom("conversations")
        .select("id")
        .where("id", "in", [foreign.id, f.conversationId])
        .execute();
      expect(rows).toEqual([{ id: f.conversationId }]);
      for (const id of [foreign.id, randomUUID()]) {
        await expect(
          k.app
            .get(TransactionHost)
            .run(() =>
              locks.acquire(
                { orgId: f.orgId, deviceId: f.deviceId, rootConversationId: id },
                { kind: "write", level: "root", deviceWrite: true },
              ),
            ),
        ).rejects.toMatchObject({ code: "conversation.not_found" });
        const response = await f.req({
          method: "PATCH",
          url: f.url.replace(f.conversationId, id),
          payload: { profile: "approve-for-me", expectedRevision: 0, deviceGrant: f.grant },
        });
        expect(response.statusCode, response.body).toBe(404);
      }
    });
    expect(await f.state()).toEqual(before);
  });
  it.each(["deletion", "owner", "device"])(
    "rejects a root after a concurrent change to its %s",
    async (change) => {
      const f = await outsideFixture();
      const other = await memberSession(f.orgId, "member", "member");
      const before = await f.state();
      const locks = k.app.get(PermissionAuthorityLock);
      const acquire = locks.acquire.bind(locks);
      const spy = vi.spyOn(locks, "acquire").mockImplementationOnce(async (subject, intent) => {
        await acquire(subject, intent);
        await k.app
          .get(KernelDb)
          .updateTable("conversations")
          .set(
            change === "deletion"
              ? { deleted_at: new Date() }
              : change === "owner"
                ? { account_id: other.account.id }
                : { device_id: null },
          )
          .where("org_id", "=", f.orgId)
          .where("id", "=", f.conversationId)
          .execute();
      });
      try {
        const res = await f.patch();
        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({ rootConversationId: f.conversationId }),
          { kind: "write", level: "root", deviceWrite: true },
        );
        expect([404, 409]).toContain(res.statusCode);
        expect(
          await f.db
            .selectFrom("conversations")
            .select(["account_id", "device_id", "deleted_at"])
            .where("org_id", "=", f.orgId)
            .where("id", "=", f.conversationId)
            .executeTakeFirst(),
        ).toEqual({ account_id: f.accountId, device_id: f.deviceId, deleted_at: null });
        expect(await f.state()).toEqual(before);
      } finally {
        spy.mockRestore();
      }
    },
  );
});

describe("Conversation permission profiles", () => {
  it("an org project reach and outside-sandbox setting leave a device with an owner as it is", async () => {
    // device model simplification design, §5.2 (core#1543): no platform or org setting reaches a
    // device with an owner (a dial-in provider's), and its consent binds to the device alone
    const req = await session("owner");
    const orgId = await createOrg(req);
    const provider = "@permission-dial-in";
    const deviceId = await localDevice(orgId, "Laptop", provider);
    const db = kernelDb(raw);
    await db
      .insertInto("device_instances")
      .values({
        device_id: deviceId,
        org_id: orgId,
        provider,
        status: "running",
        handle: JSON.stringify({ id: deviceId, roots: DEFAULT_SANDBOX_ROOTS, generation: "1" }),
      })
      .execute();
    await seedInstalledEvidence(k, raw, {
      orgId,
      deviceId,
      provider,
      version: KERNEL_VERSION,
    });
    const preview = async () => {
      const view = await req({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversation-permission-preview?deviceId=${deviceId}`,
      });
      expect(view.statusCode).toBe(200);
      return view.json() as {
        availability: { state: string };
        outsideSandboxCeiling: boolean;
        scopeRevision: string;
      };
    };
    const before = await preview();
    expect(before).toMatchObject({
      availability: { state: "supported" },
      outsideSandboxCeiling: true,
    });
    await db
      .updateTable("orgs")
      .set({ settings: JSON.stringify({ projectReach: "workspace", outsideSandbox: "off" }) })
      .where("id", "=", orgId)
      .execute();
    const after = await preview();
    expect(after).toMatchObject({
      availability: { state: "supported" },
      outsideSandboxCeiling: true,
    });
    expect(after.scopeRevision).toBe(before.scopeRevision);
  });

  it("resets a selected profile and consent in the organization settings transaction", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const conv = await createConv(req, orgId, agentId);
    const permissions = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
    const selected = await req({
      method: "PATCH",
      url: permissions,
      payload: { profile: "full-access", expectedRevision: 0 },
    });
    expect(selected.statusCode).toBe(200);

    const security = `/api/v1/orgs/${orgId}/settings/security`;
    const current = await req({ method: "GET", url: security });
    expect(current.statusCode).toBe(200);
    expect(current.json()).not.toHaveProperty("projectReach");
    const orgSettings = async () =>
      (
        await kernelDb(raw)
          .selectFrom("orgs")
          .select("settings")
          .where("id", "=", orgId)
          .executeTakeFirstOrThrow()
      ).settings;
    const before = await orgSettings();
    for (const old of [
      { projectReach: "workspace" },
      { projectReach: null },
      { outsideSandbox: "off" },
    ]) {
      const denied = await req({
        method: "PATCH",
        url: security,
        payload: {
          expectedRevision: current.json().revision,
          allowedProfiles: ["request-approval"],
          ...old,
        },
      });
      expect(denied.statusCode, denied.body).toBe(400);
      expect(denied.json().error.code).toBe("validation_failed");
      expect(await orgSettings()).toEqual(before);
    }
    const saved = await req({
      method: "PATCH",
      url: security,
      payload: {
        expectedRevision: current.json().revision,
        allowedProfiles: ["request-approval"],
        gitPush: [{ target: "owner/repo", denied: true }],
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const stored = await orgSettings();
    expect(stored).toMatchObject({ allowedProfiles: ["request-approval"] });
    for (const key of [
      "projectReach",
      "outsideSandbox",
      "expectedRevision",
      "confirmation",
      "tools",
      "gitPush",
    ])
      expect(stored).not.toHaveProperty(key);
    const currentSecurity = (await req({ method: "GET", url: security })).json();
    expect(currentSecurity).toMatchObject({
      allowedProfiles: { effective: ["request-approval"] },
      revision: saved.json().revision,
    });
    expect(currentSecurity.gitPushDenials).toContain("owner/repo");
    const permission = await req({ method: "GET", url: permissions });
    expect(permission.json()).toMatchObject({
      profile: "request-approval",
      revision: 2,
      consentScope: null,
    });
    const event = await kernelDb(raw)
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conv.id)
      .where("type", "=", "permission_profile_changed")
      .orderBy("seq", "desc")
      .executeTakeFirstOrThrow();
    expect(event.payload).toMatchObject({
      oldProfile: "full-access",
      newProfile: "request-approval",
      reason: "org-profile-ceiling",
    });
  });

  it("resets only the profile removed by the platform and rejects retired reach edits without changing other profiles", async () => {
    await accounts.createLocal({
      login: "platform-admin",
      password: PW,
      displayName: "Platform admin",
      superAdmin: true,
    });
    const admin = await session("platform-admin");
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const profiles = ["full-access", "approve-for-me"] as const;
    const urls: string[] = [];
    for (const profile of profiles) {
      const conv = await createConv(req, orgId, agentId);
      const url = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
      urls.push(url);
      const chosen = await req({ method: "PATCH", url, payload: { profile, expectedRevision: 0 } });
      expect(chosen.statusCode, chosen.body).toBe(200);
    }

    const putPlatform = async (payload: object) => {
      const result = await admin({ method: "PUT", url: "/api/v1/admin/settings", payload });
      expect(result.statusCode, result.body).toBe(200);
    };
    const permissions = async () =>
      Promise.all(urls.map(async (url) => (await req({ method: "GET", url })).json()));

    try {
      const before = await permissions();
      await putPlatform({
        devicesAllowedProfiles: { value: ["request-approval", "approve-for-me"] },
      });
      const narrowed = await permissions();
      expect(narrowed).toMatchObject([
        { profile: "request-approval", revision: before[0].revision + 1, consentScope: null },
        { profile: "approve-for-me", revision: before[1].revision },
      ]);
      for (const ceiling of ["paths", "machine", null]) {
        const denied = await admin({
          method: "PUT",
          url: "/api/v1/admin/settings",
          payload: {
            devicesProjectReach: { ceiling },
            devicesAllowedProfiles: { value: ["request-approval"] },
          },
        });
        expect(denied.statusCode, denied.body).toBe(400);
        expect(denied.json().error.code).toBe("validation_failed");
      }
      expect(await permissions()).toMatchObject([
        { profile: "request-approval", revision: narrowed[0].revision },
        { profile: "approve-for-me", revision: narrowed[1].revision },
      ]);
    } finally {
      await putPlatform({
        devicesAllowedProfiles: { value: null },
      });
    }
  });

  it("a Full-consent reset chooses Request approval when Approve for me is outside the ceiling", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const db = kernelDb(raw);
    await db
      .updateTable("orgs")
      .set({ settings: JSON.stringify({ allowedProfiles: ["request-approval", "full-access"] }) })
      .where("id", "=", orgId)
      .execute();
    const conv = await createConv(req, orgId, agentId);
    const permissions = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
    expect(
      (
        await req({
          method: "PATCH",
          url: permissions,
          payload: { profile: "full-access", expectedRevision: 0 },
        })
      ).statusCode,
    ).toBe(200);
    const ceilings = k.app.get(PermissionCeilingWrites);
    await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await ceilings.lock({ orgId }, "org");
        await ceilings.publishLocked({ orgId }, "org", false, true);
      }),
    );
    const row = await db
      .selectFrom("conversations")
      .select(["permission_profile", "permission_revision"])
      .where("org_id", "=", orgId)
      .where("id", "=", conv.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ permission_profile: "request-approval", permission_revision: 2 });
    const event = await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conv.id)
      .where("type", "=", "permission_profile_changed")
      .orderBy("seq", "desc")
      .executeTakeFirstOrThrow();
    expect(event.payload).toMatchObject({
      reason: "authority-changed",
      newProfile: "request-approval",
    });
  });

  it("uses the live profile ceiling for a new conversation with no device", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const db = kernelDb(raw);
    await db
      .updateTable("orgs")
      .set({ settings: JSON.stringify({ allowedProfiles: ["request-approval"] }) })
      .where("id", "=", orgId)
      .execute();
    const conv = await createConv(req, orgId, agentId);
    const url = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
    const view = await req({ method: "GET", url });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({
      profile: "request-approval",
      allowedProfiles: ["request-approval"],
    });
    const denied = await req({
      method: "PATCH",
      url,
      payload: { profile: "full-access", expectedRevision: 0 },
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json()).toMatchObject({ error: { code: "org.permission_profile_not_allowed" } });
  });

  it.each(["null-to-device", "device-switch", "project-switch"] as const)(
    "rejects a %s committed after the initial read without changing permission state",
    async (change) => {
      const req = await session("owner");
      const orgId = await createOrg(req);
      const agentId = await createAgent(req, orgId);
      const conv = await createConv(req, orgId, agentId);
      const db = kernelDb(raw);
      const firstDevice = change === "null-to-device" ? null : await localDevice(orgId);
      const nextDevice =
        change === "project-switch" ? firstDevice : await localDevice(orgId, "Next laptop");
      // Fixture setup intentionally writes the otherwise immutable project binding.
      await sql`UPDATE capybara.conversations SET device_policy='auto', device_id = ${firstDevice},
        project_name = ${change === "project-switch" ? "before" : null},
        project_path = ${change === "project-switch" ? "/work/before" : null}
        WHERE id = ${conv.id}`.execute(raw);
      const permissionState = () =>
        Promise.all([
          db
            .selectFrom("conversations")
            .select(["permission_profile", "permission_revision", "permission_consent"])
            .where("id", "=", conv.id)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom("permission_authority_epochs")
            .selectAll()
            .orderBy("kind")
            .orderBy("id")
            .execute(),
          db
            .selectFrom("audit_events")
            .selectAll()
            .where("target", "=", conv.id)
            .orderBy("id")
            .execute(),
          db
            .selectFrom("conversation_events")
            .selectAll()
            .where("conversation_id", "=", conv.id)
            .orderBy("seq")
            .execute(),
        ]);
      const before = await permissionState();
      const locks = k.app.get(PermissionAuthorityLock);
      const acquire = locks.acquire.bind(locks);
      const reached = deferred<Parameters<PermissionAuthorityLock["acquire"]>[0]>();
      const resume = deferred<void>();
      const gate = vi.spyOn(locks, "acquire").mockImplementationOnce(async (subject, intent) => {
        // The service has read the binding, but has not acquired any authority lock yet.
        reached.resolve(subject);
        await resume.promise;
        return acquire(subject, intent);
      });
      const pending = req({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`,
        payload: { profile: "request-approval", expectedRevision: 0 },
      });
      const selected = await reached.promise;
      try {
        // A separate connection commits the binding writer before the PATCH takes root-write.
        await sql`UPDATE capybara.conversations SET device_policy='auto', device_id = ${nextDevice},
          project_name = CASE WHEN ${change === "project-switch"} THEN 'after' ELSE project_name END,
          project_path = CASE WHEN ${change === "project-switch"} THEN '/work/after' ELSE project_path END
          WHERE id = ${conv.id}`.execute(raw);
      } finally {
        resume.resolve();
      }
      const response = await pending;
      const calls = gate.mock.calls.length;
      gate.mockRestore();
      expect(selected.deviceId ?? null).toBe(firstDevice);
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.code).toBe("conflict");
      expect(calls).toBe(1);
      expect(await permissionState()).toEqual(before);
    },
  );
  it("a device whose provider is unavailable keeps every profile and names the cause", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    await kernelDb(raw)
      .updateTable("devices")
      .set({ provider: "@no-factory-test" })
      .where("id", "=", deviceId)
      .execute();
    const preview = await req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversation-permission-preview?deviceId=${deviceId}`,
    });
    expect(preview.statusCode, preview.body).toBe(503);
    expect(preview.json().error.code).toBe("device.unavailable");
    const conv = await createConv(req, orgId, agentId);
    await kernelDb(raw)
      .updateTable("conversations")
      .set({ device_policy: "selected", device_id: deviceId })
      .where("id", "=", conv.id)
      .execute();
    const url = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
    const view = await req({ method: "GET", url });
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json()).toMatchObject({
      availability: { state: "unsupported", reason: expect.stringContaining("@no-factory-test") },
      allowedProfiles: expect.arrayContaining([
        "request-approval",
        "approve-for-me",
        "full-access",
      ]),
    });
  });
  it("a conversation without a device keeps Auto without a scope consent", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId);
    const first = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        agentId,
        message: { text: "hello", clientMessageId: "auto-no-device" },
        permission: { profile: "full-access" },
      },
    });
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().conversation.id;
    const url = `/api/v1/orgs/${orgId}/conversations/${id}/permissions`;
    expect((await req({ method: "GET", url })).json()).toMatchObject({
      profile: "full-access",
      deviceId: null,
      consentScope: null,
    });
    const row = await kernelDb(raw)
      .selectFrom("conversations")
      .select(["permission_profile", "permission_consent"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ permission_profile: "full-access", permission_consent: null });
    // a device bound later (ConversationDevices.bind only writes device_id; written directly
    // here): Auto has no consent for that device, so it reads Approve for me until confirmed
    const deviceId = await localDevice(orgId);
    await sql`UPDATE capybara.conversations SET device_policy='auto', device_id = ${deviceId} WHERE id = ${id}`.execute(
      raw,
    );
    const bound = (await req({ method: "GET", url })).json();
    expect(bound).toMatchObject({
      profile: "approve-for-me",
      deviceId,
      consentScope: null,
    });
    const denied = await req({
      method: "PATCH",
      url,
      payload: {
        profile: "full-access",
        expectedRevision: bound.revision,
        consentScopeRevision: bound.scopeRevision,
      },
    });
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error.code).toBe("delegation_required");
    await confirmFull(req, orgId, deviceId, id);
    const confirmed = (await req({ method: "GET", url })).json();
    expect(confirmed).toMatchObject({
      profile: "full-access",
      consentScope: { deviceId, scopeRevision: confirmed.scopeRevision },
    });
    const conv = await createConv(req, orgId, agentId);
    const convUrl = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
    const patch = await req({
      method: "PATCH",
      url: convUrl,
      payload: { profile: "full-access", expectedRevision: 0 },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect((await req({ method: "GET", url: convUrl })).json()).toMatchObject({
      profile: "full-access",
      revision: 1,
    });
  });
  it("a semantic Full ceiling change invalidates displayed Full consent even when policy values return to their old values", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    const preview = (
      await req({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversation-permission-preview?deviceId=${deviceId}`,
      })
    ).json();
    await withOrgScope(orgId, () =>
      k.app.get(TransactionHost).run(async () => {
        await k.app
          .get(PermissionAuthorityLock)
          .acquire({ orgId, deviceId }, { kind: "write", level: "device" });
        await k.app
          .get(PermissionCeilingWrites)
          .publishLocked({ orgId, deviceId }, "device", false, true);
      }),
    );
    const first = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        agentId,
        deviceId,
        message: { text: "hello", clientMessageId: "epoch" },
        permission: { profile: "full-access", consentScopeRevision: preview.scopeRevision },
      },
    });
    expect(first.statusCode, first.body).toBe(409);
  });
  it("device removal invalidates the effective Full view and fresh authority", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    const first = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        agentId,
        deviceId,
        message: { text: "hello", clientMessageId: "remove" },
        permission: { profile: "request-approval" },
      },
    });
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().conversation.id;
    await confirmFull(req, orgId, deviceId, id);
    await kernelDb(raw)
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", deviceId)
      .execute();
    const view = await req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations/${id}/permissions`,
    });
    expect(view.json()).toMatchObject({
      profile: "approve-for-me",
      outsideSandboxCeiling: false,
      availability: { state: "unsupported" },
    });
    await expect(
      withOrgScope(orgId, () =>
        k.app.get(SandboxOperationAuthority).resolve(
          {
            orgId,
            deviceId,
            holderConversationId: id,
            actor: { accountId: owner.id, conversationId: id },
          },
          "readFile",
          new AbortController().signal,
        ),
      ),
    ).rejects.toMatchObject({ code: "device.not_found" });
  });
  it("profile migrations are idempotent and never widen existing device ceilings", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      conv = await createConv(req, orgId, agentId),
      deviceId = await localDevice(orgId);
    await providerAllowsNoOutside(deviceId);
    for (const migration of [
      "0146_permission_authority_epochs.sql",
      "0147_conversation_permission_profiles.sql",
      "0148_first_message_request_hash.sql",
    ]) {
      const source = await readFile(
        new URL(`../../src/migrations/${migration}`, import.meta.url),
        "utf8",
      );
      for (let n = 0; n < 2; n++)
        await raw.transaction().execute(async (tx) => {
          await sql`set local search_path to capybara,public`.execute(tx);
          await sql.raw(source).execute(tx);
        });
    }
    expect(
      await kernelDb(raw)
        .selectFrom("conversations")
        .select(["permission_profile", "permission_revision", "permission_consent"])
        .where("id", "=", conv.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      permission_profile: "approve-for-me",
      permission_revision: 0,
      permission_consent: null,
    });
    expect(
      (
        await req({
          method: "GET",
          url: `/api/v1/orgs/${orgId}/conversation-permission-preview?deviceId=${deviceId}`,
        })
      ).json().outsideSandboxCeiling,
    ).toBe(false);
  });
  it("changes shared-device profiles without taking the owner decision lock", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const conv = await createConv(req, orgId, await createAgent(req, orgId));
    const deviceId = await localDevice(orgId, "Shared", "@shared-profile-test");
    const impl = neverProbingProvider();
    k.app.get(DeviceProviders).register({
      plugin: "@shared-profile-test",
      version: KERNEL_VERSION,
      impl: {
        ...impl,
        declarations: {
          ...impl.declarations,
          owner: false,
          outsideSandbox: false,
          privateHosts: false,
        },
      },
    });
    await sql`UPDATE capybara.conversations SET device_policy='auto', device_id = ${deviceId} WHERE id = ${conv.id}`.execute(
      raw,
    );
    const lock = vi.spyOn(k.app.get(Delegations), "lockProfileDevice");
    try {
      const patch = await req({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`,
        payload: { profile: "request-approval", expectedRevision: 0 },
      });
      expect(patch.statusCode, patch.body).toBe(200);
      expect(lock).not.toHaveBeenCalled();
    } finally {
      lock.mockRestore();
    }
  });
  it("racing profile changes use revision CAS and one atomic audit/event", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      conv = await createConv(req, orgId, agentId);
    const url = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
    const replies = await Promise.all(
      ["request-approval", "approve-for-me"].map((profile) =>
        req({ method: "PATCH", url, payload: { profile, expectedRevision: 0 } }),
      ),
    );
    expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(
      await kernelDb(raw)
        .selectFrom("audit_events")
        .select("id")
        .where("target", "=", conv.id)
        .where("action", "=", "conversation.permission_profile_changed")
        .execute(),
    ).toHaveLength(1);
    expect(
      await kernelDb(raw)
        .selectFrom("conversation_events")
        .select("seq")
        .where("conversation_id", "=", conv.id)
        .where("type", "=", "permission_profile_changed")
        .execute(),
    ).toHaveLength(1);
  });
  it("preview and permission reads never provision empty or suspended devices; rename and restart preserve consent", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    const sandbox = k.app.get(SandboxService);
    const provision = vi.spyOn(sandbox, "withOperations");
    await providerAllowsNoOutside(deviceId);
    const previewUrl = `/api/v1/orgs/${orgId}/conversation-permission-preview?deviceId=${deviceId}`;
    const preview = await req({ method: "GET", url: previewUrl });
    expect(preview.statusCode, preview.body).toBe(200);
    // Declarations are available before the first instance starts.
    expect(preview.json()).toMatchObject({
      outsideSandboxCeiling: false,
      availability: { state: "supported", declarations: { owner: true, outsideSandbox: false } },
    });
    expect(
      await kernelDb(raw).selectFrom("device_instances").select("device_id").execute(),
    ).toEqual([]);
    const payload = {
      agentId,
      deviceId,
      message: { text: "hello", clientMessageId: "full-device" },
      permission: { profile: "request-approval" },
    };
    const created = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload,
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().conversation.id,
      url = `/api/v1/orgs/${orgId}/conversations/${id}/permissions`;
    const grant = await confirmFull(req, orgId, deviceId, id);
    expect((await req({ method: "GET", url })).json().profile).toBe("full-access");
    await kernelDb(raw)
      .updateTable("devices")
      .set({ name: "Renamed" })
      .where("id", "=", deviceId)
      .execute();
    await kernelDb(raw)
      .insertInto("device_instances")
      .values({
        device_id: deviceId,
        org_id: orgId,
        provider: "@permission-test",
        status: "suspended",
        generation: 42,
        handle: JSON.stringify({
          id: "restarted",
          roots: {
            ...DEFAULT_SANDBOX_ROOTS,
            workspace: `/home/test/.capybara/workspace/${deviceId}`,
          },
        }),
      })
      .execute();
    // the restarted instance's installed evidence, which admission proves (B-16): a report needs
    // a provider version to bind to
    const providers = k.app.get(DeviceProviders);
    const entry = providers.forDevice("@permission-test");
    if (!entry) throw new Error("Permission test provider was not registered");
    providers.register({ ...entry, version: "test-1", impl: neverProbingProvider() });
    await seedInstalledEvidence(k, raw, {
      orgId,
      deviceId,
      provider: "@permission-test",
      version: "test-1",
    });
    // the support now known runs outside the sandbox, which the consent given before it did not
    // cover: Full access asks again, and the person confirms it with that crossing shown
    expect((await req({ method: "GET", url })).json().profile).toBe("approve-for-me");
    const shown = await req({ method: "GET", url: previewUrl });
    expect(shown.json()).toMatchObject({ outsideSandboxCeiling: true });
    const current = (await req({ method: "GET", url })).json() as { revision: number };
    const again = await req({
      method: "PATCH",
      url,
      payload: {
        profile: "full-access",
        expectedRevision: current.revision,
        consentScopeRevision: shown.json().scopeRevision,
        deviceGrant: { ...grant, expectedRevision: 1 },
      },
    });
    expect(again.statusCode, again.body).toBe(200);
    expect((await req({ method: "GET", url })).json().profile).toBe("full-access");
    expect(provision).not.toHaveBeenCalled();
    provision.mockRestore();
    const authority = k.app.get(SandboxOperationAuthority);
    const scope = await withOrgScope(orgId, () =>
      authority.resolve(
        {
          orgId,
          deviceId,
          holderConversationId: id,
          actor: { accountId: owner.id, conversationId: id },
        },
        "readFile",
        new AbortController().signal,
      ),
    );
    // Full access keeps the sandbox: a scoped filesystem, never the device pair
    expect(scope).toMatchObject({
      profile: "full-access",
      rules: { writeRoots: expect.any(Array) },
    });
    await providerAllowsNoOutside(deviceId);
    // running outside removed is a narrowing: the consent still covers the device
    expect((await req({ method: "GET", url })).json()).toMatchObject({
      profile: "full-access",
      outsideSandboxCeiling: false,
    });
    expect(
      (
        await withOrgScope(orgId, () =>
          authority.resolve(
            {
              orgId,
              deviceId,
              holderConversationId: id,
              actor: { accountId: owner.id, conversationId: id },
            },
            "stat",
            new AbortController().signal,
          ),
        )
      ).rules.writeRoots,
    ).toEqual(scope.rules.writeRoots);
  });
  it("rejects a stale grant revision on mode off even with the current profile revision", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const deviceId = await localDevice(orgId);
    const first = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        agentId,
        deviceId,
        permission: { profile: "approve-for-me", deviceGrant: await deviceGrant(orgId, deviceId) },
        message: { text: "hello", clientMessageId: "stale-off" },
      },
    });
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().conversation.id;
    const url = `/api/v1/orgs/${orgId}/conversations/${id}/permissions`;
    const before = (await req({ method: "GET", url })).json();
    expect(before).toMatchObject({ profile: "approve-for-me", revision: 0 });
    const off = await req({
      method: "PATCH",
      url,
      payload: {
        profile: "request-approval",
        expectedRevision: before.revision,
        expectedGrantRevision: 2,
      },
    });
    expect(off.statusCode, off.body).toBe(409);
    expect((await req({ method: "GET", url })).json()).toMatchObject({
      profile: before.profile,
      revision: before.revision,
    });
    expect(
      await kernelDb(raw)
        .selectFrom("device_delegations")
        .select(["revision", "revoked_at"])
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", id)
        .execute(),
    ).toEqual([{ revision: 1, revoked_at: null }]);
  });
  it("commits first-send auto once, then fences both stale revisions on withdrawal", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    const grant = await deviceGrant(orgId, deviceId);
    const permission = { profile: "approve-for-me", deviceGrant: grant };
    const send = () =>
      req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/first-message`,
        payload: {
          agentId,
          deviceId,
          permission,
          message: { text: "hello", clientMessageId: "auto-first" },
        },
      });
    const first = await send();
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().conversation.id;
    expect((await send()).statusCode).toBe(200);
    const db = kernelDb(raw);
    const live = () =>
      db
        .selectFrom("device_delegations")
        .select(["id", "revision"])
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", id)
        .where("revoked_at", "is", null)
        .execute();
    const rows = await live();
    expect(rows).toEqual([{ id: expect.any(String), revision: 1 }]);
    const directory = randomUUID();
    await db
      .insertInto("conversation_device_directories")
      .values({
        id: directory,
        org_id: orgId,
        device_id: deviceId,
        root_conversation_id: id,
        path: "/extra",
        granted_by: owner.id,
        approval_id: null,
      })
      .execute();
    const patch = (payload: object) =>
      req({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/conversations/${id}/permissions`,
        payload,
      });
    const duplicate = await patch({
      ...permission,
      expectedRevision: 0,
      deviceGrant: { ...grant, expectedRevision: 1 },
    });
    expect(duplicate.json()).toMatchObject({ revision: 0, delegation: { revision: 1 } });
    const generation = randomUUID();
    await sql`INSERT INTO capybara.device_service_networks
      (org_id,device_id,account_id,machine_id,epoch,service,revision,generation,pending,expires_at,provenance,scopes)
      VALUES (${orgId},${deviceId},${owner.id},${grant.machineId},${grant.epoch},'browser.browser',
      1,${generation},false,now()+interval '60 seconds','test','[{}]')`.execute(raw);
    const snapshot = async () => {
      const root = await db
        .selectFrom("permission_authority_epochs")
        .select("revision")
        .where("kind", "=", "root")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const network = await db
        .selectFrom("device_service_networks")
        .select(["generation", "pending"])
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .executeTakeFirstOrThrow();
      return { ...root, ...network };
    };
    const before = await snapshot();
    const staleOff = await patch({
      profile: "request-approval",
      expectedRevision: 0,
      expectedGrantRevision: 0,
    });
    expect(staleOff.statusCode, staleOff.body).toBe(409);
    expect(await snapshot()).toEqual(before);
    const off = await patch({
      profile: "request-approval",
      expectedRevision: 0,
    });
    expect(off.statusCode, off.body).toBe(200);
    const withdrawn = await snapshot();
    expect(withdrawn).toEqual({
      revision: before.revision + 1,
      pending: true,
      generation: expect.not.stringMatching(generation),
    });
    expect(
      (
        await db
          .selectFrom("conversation_device_directories")
          .select("revoked_at")
          .where("org_id", "=", orgId)
          .where("id", "=", directory)
          .executeTakeFirstOrThrow()
      ).revoked_at,
    ).not.toBeNull();
    for (const [profile, revision] of [
      [0, 2],
      [1, 1],
    ]) {
      const stale = await patch({
        ...permission,
        expectedRevision: profile,
        deviceGrant: { ...grant, expectedRevision: revision },
      });
      expect(stale.statusCode, stale.body).toBe(409);
    }
    expect(await live()).toHaveLength(0);
    const reenter = await patch({
      ...permission,
      expectedRevision: 1,
      deviceGrant: { ...grant, expectedRevision: 2 },
    });
    expect(reenter.statusCode, reenter.body).toBe(200);
    expect((await live())[0]?.id).not.toEqual(rows[0]?.id);
    expect(await snapshot()).toEqual({
      revision: withdrawn.revision + 1,
      pending: true,
      generation: expect.not.stringMatching(withdrawn.generation),
    });
    await db
      .updateTable("devices")
      .set({ provider: "@missing-after-confirmation" })
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .execute();
    const unavailable = await patch({ profile: "request-approval", expectedRevision: 2 });
    expect(unavailable.statusCode, unavailable.body).toBe(200);
    expect(await live()).toHaveLength(0);
  });
  it("withdraws auto before the soft-deleted device becomes unavailable to profile writes", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    const first = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        agentId,
        deviceId,
        permission: { profile: "approve-for-me", deviceGrant: await deviceGrant(orgId, deviceId) },
        message: { text: "hello", clientMessageId: "remove-auto" },
      },
    });
    expect(first.statusCode, first.body).toBe(201);
    const id = first.json().conversation.id;
    const removed = await req({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${deviceId}`,
    });
    expect(removed.statusCode, removed.body).toBe(202);
    const db = kernelDb(raw);
    expect(
      await db
        .selectFrom("device_delegations")
        .select(["revoked_at", "revoked_reason"])
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", id)
        .execute(),
    ).toEqual([{ revoked_at: expect.any(Date), revoked_reason: "deleted" }]);
    expect(
      await db
        .selectFrom("conversations")
        .select(["permission_profile", "permission_consent"])
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ permission_profile: "request-approval", permission_consent: null });
  });
  it("rolls a first-send delegation and its obligations back on profile write failure", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    const grant = {
      ...(await deviceGrant(orgId, deviceId)),
      scope: { kinds: ["outside-sandbox"] },
      outsideConsent: { enabled: false, revision: 0, enable: true },
    };
    const db = kernelDb(raw);
    await db.deleteFrom("device_owner_consents").where("org_id", "=", orgId).execute();
    const snapshot = await decisionState(db, orgId, deviceId);
    const owed = () => db.selectFrom("outbox").select("id").orderBy("id").execute();
    const before = await owed();
    await sql`ALTER TABLE capybara.conversations ADD CONSTRAINT reject_auto_test CHECK(permission_profile <> 'approve-for-me')`.execute(
      raw,
    );
    try {
      const first = await req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/first-message`,
        payload: {
          agentId,
          deviceId,
          permission: { profile: "approve-for-me", deviceGrant: grant },
          message: { text: "hello", clientMessageId: "auto-fail" },
        },
      });
      expect(first.statusCode, first.body).toBe(500);
      expect(
        await db
          .selectFrom("device_delegations")
          .select("id")
          .where("org_id", "=", orgId)
          .execute(),
      ).toEqual([]);
      expect(await owed()).toEqual(before);
      expect(await decisionState(db, orgId, deviceId)).toEqual(snapshot);
    } finally {
      await sql`ALTER TABLE capybara.conversations DROP CONSTRAINT reject_auto_test`.execute(raw);
    }
  });
  it("stale displayed Full consent rolls back creation and its run obligation", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      deviceId = await localDevice(orgId);
    const preview = await req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversation-permission-preview?deviceId=${deviceId}`,
    });
    await providerAllowsNoOutside(deviceId);
    const first = await req({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/first-message`,
      payload: {
        agentId,
        deviceId,
        message: { text: "hello", clientMessageId: "stale" },
        permission: { profile: "full-access", consentScopeRevision: preview.json().scopeRevision },
      },
    });
    expect(first.statusCode, first.body).toBe(409);
    expect(
      await kernelDb(raw)
        .selectFrom("conversations")
        .select("id")
        .where("create_request_id", "=", "stale")
        .execute(),
    ).toEqual([]);
    expect(
      await kernelDb(raw)
        .selectFrom("outbox")
        .select("id")
        .where("job_name", "=", "ensure-run")
        .where("org_id", "=", orgId)
        .execute(),
    ).toEqual([]);
  });
  it("rejects PAT permissions, PAT first-message and permission fields on legacy create", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      conv = await createConv(req, orgId, agentId);
    const { token } = await tokens.createPersonal(owner.id, { name: "test" });
    const headers = { authorization: `Bearer ${token}` };
    const url = `/api/v1/orgs/${orgId}/conversations`;
    for (const method of ["GET", "PATCH"] as const)
      expect(
        (
          await k.http.inject({
            method,
            url: `${url}/${conv.id}/permissions`,
            headers,
            ...(method === "PATCH"
              ? { payload: { profile: "full-access", expectedRevision: 0 } }
              : {}),
          })
        ).statusCode,
      ).toBe(403);
    expect(
      (
        await k.http.inject({
          method: "POST",
          url: `${url}/first-message`,
          headers,
          payload: {
            agentId,
            message: { text: "hello", clientMessageId: "pat" },
            permission: { profile: "approve-for-me" },
          },
        })
      ).statusCode,
    ).toBe(403);
    for (const extra of [
      { permission: { profile: "full-access" } },
      { profile: "full-access" },
      { consentScopeRevision: "forged" },
    ]) {
      expect(
        (await k.http.inject({ method: "POST", url, headers, payload: { agentId, ...extra } }))
          .statusCode,
      ).toBe(400);
    }
    const ops = k.app.get(PlatformOperations);
    expect(ops.get("conversations.create")).toBeNull();
    expect(ops.get("conversations.first-message")).toBeNull();
    expect(ops.get("conversations.permissions.set")).toBeNull();
    const rename = ops.get("conversations.rename");
    expect(rename).not.toBeNull();
    expect(
      rename?.input.safeParse({
        conversationId: conv.id,
        title: "Name",
        profile: "full-access",
        consentScopeRevision: "forged",
      }).success,
    ).toBe(false);
    const otherOrg = await createOrg(req);
    expect(
      (
        await req({
          method: "GET",
          url: `/api/v1/orgs/${otherOrg}/conversations/${conv.id}/permissions`,
        })
      ).statusCode,
    ).toBe(404);
  });
  it("children read root changes live but cannot set them; scheduled roots cannot select chat profiles", async () => {
    const req = await session("owner"),
      orgId = await createOrg(req),
      agentId = await createAgent(req, orgId),
      conv = await createConv(req, orgId, agentId);
    const db = kernelDb(raw),
      child = randomUUID();
    await db
      .insertInto("conversations")
      .values({
        id: child,
        org_id: orgId,
        agent_id: agentId,
        account_id: owner.id,
        kind: "subagent",
        parent_conversation_id: conv.id,
        source: "web",
      })
      .execute();
    const rootUrl = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`,
      childUrl = `/api/v1/orgs/${orgId}/conversations/${child}/permissions`;
    expect(
      (
        await req({
          method: "PATCH",
          url: childUrl,
          payload: { profile: "request-approval", expectedRevision: 0 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await req({
          method: "PATCH",
          url: rootUrl,
          payload: { profile: "request-approval", expectedRevision: 0 },
        })
      ).statusCode,
    ).toBe(200);
    expect((await req({ method: "GET", url: childUrl })).json()).toMatchObject({
      profile: "request-approval",
      revision: 1,
      rootConversationId: conv.id,
    });
    const taskId = randomUUID();
    await db
      .insertInto("automations")
      .values({
        id: taskId,
        org_id: orgId,
        account_id: owner.id,
        agent_id: agentId,
        name: "Scheduled",
        prompt: "hello",
        trigger: JSON.stringify({ kind: "once", at: "2030-01-01T00:00:00Z" }),
        mode: "new",
      })
      .execute();
    await db
      .updateTable("conversations")
      .set({ automation_id: taskId })
      .where("id", "=", conv.id)
      .execute();
    expect(
      (
        await req({
          method: "PATCH",
          url: rootUrl,
          payload: { profile: "full-access", expectedRevision: 1 },
        })
      ).statusCode,
    ).toBe(403);
  });
  it("initializes only the winning root epoch on concurrent first-send and rolls back failed creation", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const profiles = k.app.get(PermissionProfilesService);
    const lock = profiles.lockInitial.bind(profiles);
    const candidates: string[] = [];
    const both = deferred<void>();
    const spy = vi.spyOn(profiles, "lockInitial").mockImplementation(async (...args) => {
      candidates.push(args[1]);
      if (candidates.length === 2) both.resolve();
      await both.promise;
      await lock(...args);
    });
    const url = `/api/v1/orgs/${orgId}/conversations/first-message`;
    const payload = {
      agentId,
      message: { text: "hello", clientMessageId: "concurrent" },
      permission: { profile: "approve-for-me" },
    };
    let answers: Awaited<ReturnType<Req>>[];
    try {
      answers = await Promise.all([
        req({ method: "POST", url, payload }),
        req({ method: "POST", url, payload }),
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 201]);
    const winner = answers[0]?.json().conversation.id;
    expect(answers[1]?.json().conversation.id).toBe(winner);
    expect(candidates).toHaveLength(2);
    const db = kernelDb(raw);
    expect(
      await db
        .selectFrom("permission_authority_epochs")
        .select("id")
        .where("kind", "=", "root")
        .where("id", "in", candidates)
        .execute(),
    ).toEqual([{ id: winner }]);
    const rollbackIds: string[] = [];
    const init = profiles.initialize.bind(profiles);
    const fail = vi.spyOn(profiles, "initialize").mockImplementation(async (...args) => {
      rollbackIds.push(args[1]);
      await init(...args);
      throw new Error("Injected failure after epoch initialization");
    });
    try {
      const failed = await req({
        method: "POST",
        url,
        payload: { ...payload, message: { ...payload.message, clientMessageId: "rollback" } },
      });
      expect(failed.statusCode).toBe(500);
    } finally {
      fail.mockRestore();
    }
    expect(rollbackIds).toHaveLength(1);
    expect(
      await db
        .selectFrom("permission_authority_epochs")
        .select("id")
        .where("kind", "=", "root")
        .where("id", "in", rollbackIds)
        .execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom("conversations").select("id").where("id", "in", rollbackIds).execute(),
    ).toEqual([]);
  });
  it("persists both restricted initial selections without a device and rejects changed-body retries", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    for (const profile of ["request-approval", "approve-for-me"]) {
      const url = `/api/v1/orgs/${orgId}/conversations/first-message`;
      const payload = {
        agentId,
        message: { text: "hello", clientMessageId: profile },
        permission: { profile },
      };
      const runs = k.app.get(RunControlService),
        owe = runs.oweEnsureRun.bind(runs);
      const beforeEnqueue = vi.spyOn(runs, "oweEnsureRun").mockImplementation(async (...args) => {
        const row = await k.app
          .get(KernelDb)
          .selectFrom("conversations")
          .select(["permission_profile", "device_id"])
          .where("id", "=", args[0])
          .executeTakeFirstOrThrow();
        expect(row).toEqual({ permission_profile: profile, device_id: null });
        return owe(...args);
      });
      const first = await req({ method: "POST", url, payload });
      expect(first.statusCode, first.body).toBe(201);
      expect(beforeEnqueue).toHaveBeenCalledOnce();
      beforeEnqueue.mockRestore();
      expect(first.json().events[0]).toMatchObject({
        type: "permission_profile_changed",
        payload: { newProfile: profile, revision: 0 },
      });
      const id = first.json().conversation.id;
      const view = await req({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations/${id}/permissions`,
      });
      expect(view.statusCode, view.body).toBe(200);
      expect(view.json()).toMatchObject({ profile, revision: 0, deviceId: null });
      const again = await req({ method: "POST", url, payload });
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json().conversation.id).toBe(id);
      const changed = await req({
        method: "POST",
        url,
        payload: { ...payload, message: { ...payload.message, text: "different" } },
      });
      expect(changed.statusCode, changed.body).toBe(409);
    }
  });
  it("defaults existing create to approve-for-me; owner session PATCH is versioned", async () => {
    const req = await session("owner");
    const orgId = await createOrg(req);
    const agentId = await createAgent(req, orgId);
    const conv = await createConv(req, orgId, agentId);
    const url = `/api/v1/orgs/${orgId}/conversations/${conv.id}/permissions`;
    const view = await req({ method: "GET", url });
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json()).toMatchObject({ profile: "approve-for-me", revision: 0 });
    const patch = await req({
      method: "PATCH",
      url,
      payload: { profile: "request-approval", expectedRevision: 0 },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json().revision).toBe(1);
    expect(
      (
        await req({
          method: "PATCH",
          url,
          payload: { profile: "approve-for-me", expectedRevision: 0 },
        })
      ).statusCode,
    ).toBe(409);
    const other = await memberSession(orgId, "other", "admin");
    expect((await other.req({ method: "GET", url })).statusCode).toBe(404);
    expect(
      (
        await other.req({
          method: "PATCH",
          url,
          payload: { profile: "full-access", expectedRevision: 1 },
        })
      ).statusCode,
    ).toBe(404);
  });
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it("previews only org profiles and rejects forged placement before any device lookup", async () => {
  const req = await session("owner");
  const orgId = await createOrg(req);
  const agentId = await createAgent(req, orgId);
  const base = `/api/v1/orgs/${orgId}`;
  const defaults = vi.spyOn(k.app.get(DevicesService), "ensureDefault");
  const lookup = vi.spyOn(k.app.get(DeviceAccess), "usable");
  try {
    const preview = await req({
      method: "GET",
      url: `${base}/conversation-permission-preview?devicePolicy=none`,
    });
    expect(preview.json()).toEqual({
      devicePolicy: "none",
      allowedProfiles: expect.arrayContaining(["request-approval"]),
    });
    const payload = {
      agentId,
      devicePolicy: "none",
      permission: { profile: "request-approval" },
      message: { text: "hello", clientMessageId: randomUUID() },
    };
    for (const pick of [
      { devicePolicy: "none", deviceId: "forged" },
      { devicePolicy: "none", project: "p" },
      {
        devicePolicy: "none",
        locationRef: { locationKey: "f".repeat(64), conversationId: "forged" },
      },
      {
        devicePolicy: "none",
        permission: { profile: "request-approval", consentScopeRevision: "stale" },
      },
      { devicePolicy: "selected" },
    ]) {
      const bad = await req({
        method: "POST",
        url: `${base}/conversations/first-message`,
        payload: { ...payload, ...pick },
      });
      expect(bad.statusCode).toBe(400);
    }
    const first = await req({
      method: "POST",
      url: `${base}/conversations/first-message`,
      payload,
    });
    expect(first.json()).toMatchObject({ conversation: { devicePolicy: "none", deviceId: null } });
    const id = first.json().conversation.id;
    expect(
      (await req({ method: "GET", url: `${base}/conversations/${id}/permissions` })).json(),
    ).toMatchObject({ devicePolicy: "none" });
    const stale = await req({
      method: "PATCH",
      url: `${base}/conversations/${id}/permissions`,
      payload: { profile: "request-approval", expectedRevision: 0, consentScopeRevision: "stale" },
    });
    expect(stale.statusCode).toBe(400);
    expect(stale.body).toContain("device_policy_none");
    expect(defaults).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    defaults.mockRestore();
    lookup.mockRestore();
  }
});
