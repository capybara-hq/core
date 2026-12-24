import { randomUUID } from "node:crypto";
import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AutomationStore } from "../../src/automations/store.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { detachRevokedWork } from "../../src/devices/enrollment-debt.js";
import { bindExec } from "../../src/devices/grant-exec.js";
import { coversExpansion, liveDelegation } from "../../src/devices/live-delegation.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { OperationRulesService } from "../../src/sandbox/operation-rules.js";
import { browserPrivateHosts } from "../../src/sandbox/private-hosts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { ApprovalsService } from "../../src/tools/approvals.service.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { decisionState, seedDormant } from "../helpers/dormant-grants.js";
import { sessionPrincipal } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { drainOutbox } from "../helpers/outbox.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { seedConnector } from "../helpers/tool-fixtures.js";

let pg: TestContainer,
  redis: TestContainer,
  kernel: TestKernel,
  raw: ReturnType<typeof createDb>,
  db: KernelSchemaDb,
  owner: Req,
  admin: Req,
  orgId: string,
  otherOrg: string,
  accountId: string,
  adminId: string;
const deviceId = randomUUID(),
  machineId = randomUUID(),
  epoch = randomUUID(),
  agentId = randomUUID();
const url = (path: string, org = orgId) => `/api/v1/orgs/${org}/devices/${deviceId}/${path}`;
const enrollment = { machineId, epoch, ceilingRevision: 1 };
const consent = { ...enrollment, kind: "outsideSandbox", expectedRevision: 0 };
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 4);
  db = legacyDbFor(raw);
  kernel = await startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }));
  kernel.app.get(DeviceProviders).register({
    plugin: "@owner",
    version: "1",
    impl: {
      list: async () => {
        throw new Error("confirmation reads only the persisted path");
      },
      declarations: {
        owner: true,
        outsideSandbox: true,
        privateHosts: true,
        hostServices: true,
        egressAllowlist: false,
      },
    } as unknown as DeviceProvider,
  });
  for (const login of ["owner", "admin"]) {
    const { id } = await accountsFor(db).createLocal({ login, password: PW, displayName: login });
    if (login === "owner") accountId = id;
    else adminId = id;
  }
  owner = await session(kernel, "owner");
  admin = await session(kernel, "admin");
  orgId = await createOrg(admin);
  otherOrg = await createOrg(owner, "Second");
  await db
    .insertInto("memberships")
    .values({ org_id: orgId, account_id: accountId, role: "member" })
    .execute();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      name: "Test device",
      provider: "@owner",
      report: JSON.stringify({
        revision: "v1",
        description: { en: "Test device" },
        home: "/home/owner",
        limits: [],
        reset: false,
      }),
    })
    .execute();
  await db
    .insertInto("device_machines")
    .values({
      id: machineId,
      org_id: orgId,
      account_id: accountId,
      device_id: deviceId,
      credential_hash: randomUUID(),
      os: "linux",
      arch: "x64",
      name: "Test device",
      consent: JSON.stringify({ epoch, revision: 1, outsideSandbox: true, hostServices: false }),
      consent_revision: 1,
    })
    .execute();
  await db
    .insertInto("agents")
    .values({
      id: agentId,
      org_id: orgId,
      owner_account_id: accountId,
      visibility: "private",
      current_version: 1,
    })
    .execute();
});
afterAll(async () => {
  await kernel?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
async function task(ownerId: string) {
  const row = await db
    .insertInto("automations")
    .values({
      id: randomUUID(),
      org_id: orgId,
      account_id: ownerId,
      agent_id: agentId,
      device_id: deviceId,
      name: "Check",
      prompt: "Check",
      trigger: JSON.stringify({ kind: "cron", cron: "0 3 * * *" }),
      mode: "new",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return {
    ...enrollment,
    taskId: row.id,
    taskUpdatedAt: row.updated_at.toISOString(),
    expectedTaskRevision: row.device_grant_revision,
    expectedRevision: 0,
    kinds: ["private-host"],
    hosts: ["db.test:5432"],
  };
}
it("requires the owner in the current org, including when the caller administers it", async () => {
  const path = "machine-consents";
  expect((await admin({ method: "POST", url: url(path), payload: consent })).statusCode).toBe(404);
  expect(
    (await owner({ method: "POST", url: url(path, otherOrg), payload: consent })).statusCode,
  ).toBe(404);
  const { token } = await apiTokensFor(db).createPersonal(accountId, { name: "cli" });
  const res = await kernel.http.inject({
    method: "POST",
    url: url(path),
    headers: { authorization: `Bearer ${token}` },
    payload: consent,
  });
  expect(res.json().error.code).toBe("auth.session_required");
  const mixed = await owner({
    method: "POST",
    url: url(path),
    headers: { authorization: "Bearer " + token },
    payload: consent,
  });
  expect(mixed.json().error.code).toBe("auth.session_required");
  expect(
    (await owner({ method: "POST", url: url(path), payload: { ...consent, initiator: "person" } }))
      .statusCode,
  ).toBe(400);
});
it.each(["root", "task"] as const)(
  "settings cannot activate a dormant %s grant",
  async (target) => {
    const conversationId = randomUUID();
    await sql`INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id,permission_profile)
 VALUES(${conversationId},${orgId},${accountId},${agentId},${deviceId},'approve-for-me')`.execute(
      raw,
    );
    const id = await seedDormant(
      { db, orgId, accountId, agentId, conversationId, deviceId, enrollment },
      target,
    );
    const enable = () => owner({ method: "POST", url: url("machine-consents"), payload: consent });
    try {
      const before = await decisionState(db, orgId, deviceId);
      const result = await enable();
      expect(result.statusCode, result.body).toBe(409);
      expect(result.json().error.code).toBe("outside_grant_conflict");
      expect(await decisionState(db, orgId, deviceId)).toEqual(before);
      const revoke = await owner({
        method: "DELETE",
        url: url("delegations/" + id),
        payload: { expectedRevision: 1, ...(target === "root" && { expectedProfileRevision: 0 }) },
      });
      expect(revoke.statusCode, revoke.body).toBe(204);
      expect((await enable()).statusCode).toBe(201);
    } finally {
      await db
        .deleteFrom("device_owner_consents")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute();
      await db
        .deleteFrom("device_delegations")
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
      await db
        .deleteFrom("conversations")
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .execute();
    }
  },
);

it.each(["malformed", "other enrollment", "no outside"] as const)(
  "settings check stored scope: %s",
  async (variant) => {
    const { taskId } = await task(accountId);
    const scope =
      variant === "malformed"
        ? {}
        : {
            machineId,
            epoch: variant === "other enrollment" ? randomUUID() : epoch,
            taskRevision: 1,
            kinds: variant === "no outside" ? [] : ["outside-sandbox"],
          };
    const id = randomUUID();
    await sql`INSERT INTO capybara.device_delegations(id,org_id,account_id,device_id,task_id,scope,decision)
    VALUES(${id},${orgId},${accountId},${deviceId},${taskId},${JSON.stringify(scope)}::jsonb,'{}')`.execute(
      raw,
    );
    try {
      const response = await owner({
        method: "POST",
        url: url("machine-consents"),
        payload: consent,
      });
      expect(response.statusCode, response.body).toBe(variant === "malformed" ? 409 : 201);
    } finally {
      await db
        .deleteFrom("device_owner_consents")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute();
      await db
        .deleteFrom("device_delegations")
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
    }
  },
);

it("rejects unbound or contradictory outside consent evidence before writing", async () => {
  const payload = { ...(await task(accountId)), hosts: [], kinds: ["outside-sandbox"] };
  const outsideConsent = { enabled: false, revision: 0, enable: true };
  const before = await decisionState(db, orgId, deviceId);
  for (const body of [
    { ...payload, outsideConsent, kinds: [] },
    { ...payload, outsideConsent: { enabled: false, revision: 0 } },
    { ...payload, outsideConsent: { ...outsideConsent, enabled: true } },
    {
      ...payload,
      outsideConsent: { ...outsideConsent, except: { id: randomUUID(), revision: 1 } },
    },
  ])
    expect(
      (await owner({ method: "POST", url: url("delegations"), payload: body })).statusCode,
    ).toBe(400);
  const valid = { ...payload, outsideConsent };
  expect(
    (await admin({ method: "POST", url: url("delegations"), payload: valid })).statusCode,
  ).toBe(404);
  expect(
    (
      await owner({
        method: "POST",
        url: url("delegations"),
        payload: { ...valid, expectedTaskRevision: 2 },
      })
    ).statusCode,
  ).toBe(409);
  expect(await decisionState(db, orgId, deviceId)).toEqual(before);
});

it("an old grant request cannot add or retain outside access while off", async () => {
  const payload = { ...(await task(accountId)), kinds: ["outside-sandbox"], hosts: [] };
  const post = (body: object) => owner({ method: "POST", url: url("delegations"), payload: body });
  const before = await decisionState(db, orgId, deviceId);
  expect((await post(payload)).statusCode).toBe(409);
  expect(await decisionState(db, orgId, deviceId)).toEqual(before);
  expect(
    (await owner({ method: "POST", url: url("machine-consents"), payload: consent })).statusCode,
  ).toBe(201);
  try {
    const accepted = await post(payload);
    expect(accepted.statusCode, accepted.body).toBe(201);
  } finally {
    await db
      .deleteFrom("device_owner_consents")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .execute();
  }
  const edit = { ...payload, expectedRevision: 1 };
  expect((await post(edit)).statusCode).toBe(409);
  expect((await post({ ...edit, kinds: [] })).statusCode).toBe(201);
});

it("a positive report grants nothing and a false ceiling cannot be raised", async () => {
  const res = await owner({ method: "GET", url: url("machine-consents") });
  expect(res.json()).toMatchObject({ machineId, consents: [], ceiling: { hostServices: false } });
  const post = (payload: object) =>
    owner({ method: "POST", url: url("machine-consents"), payload });
  expect((await post({ ...consent, kind: "hostServices" })).statusCode).toBe(409);
  expect((await post({ ...consent, epoch: randomUUID() })).statusCode).toBe(409);
  const accepted = await post(consent);
  expect(accepted.statusCode, accepted.body).toBe(201);
  expect((await post(consent)).statusCode).toBe(409);
  const withdrawn = await owner({
    method: "DELETE",
    url: url("machine-consents"),
    payload: { ...consent, expectedRevision: 1 },
  });
  expect(withdrawn.statusCode, withdrawn.body).toBe(204);
  expect((await post(consent)).statusCode).toBe(409);
});
it.each(["own", "foreign"])(
  "lists a revoked historical grant with an owner-only title (%s)",
  async (target) => {
    const { taskId } = await task(target === "own" ? accountId : adminId);
    const id = randomUUID();
    await sql`INSERT INTO capybara.device_delegations
    (id,org_id,device_id,account_id,task_id,scope,decision,revoked_at,revoked_reason)
    VALUES (${id},${orgId},${deviceId},${accountId},${taskId},'{}','{}',now(),'owner')`.execute(
      raw,
    );
    const response = await owner({ method: "GET", url: url("delegations") });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().delegations).toContainEqual({
      id,
      taskId,
      targetTitle: target === "own" ? "Check" : null,
      conversationId: null,
      profile: null,
      profileRevision: null,
      stopPending: false,
      scope: {},
      revision: 1,
      revokedAt: expect.any(String),
    });
    expect(await liveDelegation(db, { orgId, deviceId, accountId, taskId })).toBeUndefined();
  },
);

it("checks the task owner and revision and serializes competing scope changes", async () => {
  const post = (payload: object) => owner({ method: "POST", url: url("delegations"), payload });
  expect((await post(await task(adminId))).statusCode).toBe(404);
  const payload = await task(accountId);
  expect((await post({ ...payload, taskUpdatedAt: new Date(0).toISOString() })).statusCode).toBe(
    409,
  );
  const taskView = await owner({
    method: "GET",
    url: `/api/v1/orgs/${orgId}/automations/${payload.taskId}`,
  });
  expect(taskView.json()).toMatchObject({ task: { deviceGrantRevision: 1 } });
  expect((await post({ ...payload, expectedTaskRevision: 2 })).statusCode).toBe(409);
  expect((await post({ ...payload, expiresAt: Date.now() + 600000 })).statusCode).toBe(400);
  const accepted = await post(payload);
  expect(accepted.statusCode, accepted.body).toBe(201);
  const {
    delegation: { id },
  } = accepted.json();
  const other = await post(await task(accountId));
  expect(other.statusCode, other.body).toBe(201);
  expect(accepted.json().delegation).not.toHaveProperty("expiresAt");
  await sql`UPDATE capybara.device_delegations SET starts_at=now()-interval '31 days' WHERE org_id=${orgId} AND id=${id}`.execute(
    raw,
  );
  const target = { orgId, deviceId, accountId, taskId: payload.taskId };
  expect(await liveDelegation(db, target)).toMatchObject({ id, revision: 1 });
  const repeated = await post({ ...payload, expectedRevision: 1 });
  expect(repeated.statusCode, repeated.body).toBe(201);
  expect(repeated.json()).toEqual(accepted.json());
  const edit = { ...payload, expectedRevision: 1, hosts: ["other.test:5432"] };
  const results = await Promise.all([post(edit), post(edit)]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  expect(results.find((r) => r.statusCode === 201)?.json()).toMatchObject({
    delegation: { id, revision: 2, scope: { hosts: edit.hosts } },
  });
  expect(
    (
      await owner({
        method: "DELETE",
        url: url(`delegations/${id}`),
        payload: { expectedRevision: 2 },
      })
    ).statusCode,
  ).toBe(204);
  const events = await db
    .selectFrom("audit_events")
    .select(["action", "detail"])
    .where("org_id", "=", orgId)
    .where("target", "=", id)
    .where("action", "like", "device.delegation_%")
    .orderBy(sql`(detail->>'revision')::int`)
    .execute();
  expect(events.map((e) => e.action)).not.toContain("device.delegation_renewed");
  expect(events.map((e) => e.action)).toEqual([
    "device.delegation_granted",
    "device.delegation_scope_changed",
    "device.delegation_revoked",
  ]);
  expect(events.map((e) => e.detail)).toMatchObject([
    { taskId: payload.taskId, revision: 1, reason: "owner" },
    { taskId: payload.taskId, revision: 2, scope: { hosts: edit.hosts }, reason: "owner" },
    { taskId: payload.taskId, revision: 3, scope: { hosts: edit.hosts }, reason: "owner" },
  ]);
  for (const event of events) expect(event.detail).not.toHaveProperty("expiresAt");
  const after = await owner({ method: "GET", url: url("delegations") });
  expect(after.json().delegations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id, revision: 3, revokedAt: expect.any(String) }),
      expect.objectContaining({ id: other.json().delegation.id, revision: 1, revokedAt: null }),
    ]),
  );
  expect((await post({ ...edit, expectedRevision: 2 })).statusCode).toBe(409);
  const regrant = await post({ ...edit, expectedRevision: 3 });
  expect(regrant.statusCode, regrant.body).toBe(201);
  expect(regrant.json().delegation).toMatchObject({
    revision: 4,
    id: expect.not.stringMatching(id),
  });
});
it("invalidates a stale scope edit when the conversation switches back to asking", async () => {
  const conversationId = randomUUID();
  await sql`INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id,permission_profile)
 VALUES(${conversationId},${orgId},${accountId},${agentId},${deviceId},'approve-for-me')`.execute(
    raw,
  );
  const grant = (expectedRevision: number, expectedProfileRevision = expectedRevision) =>
    owner({
      method: "POST",
      url: url("delegations"),
      payload: {
        ...enrollment,
        conversationId,
        profile: "approve-for-me",
        expectedProfileRevision,
        expectedRevision,
        kinds: [],
      },
    });
  expect((await grant(0, 2)).statusCode).toBe(409);
  const prior = await grant(0);
  expect(prior.statusCode, prior.body).toBe(201);
  const binding = randomUUID();
  await db
    .insertInto("device_work_bindings")
    .values({
      id: binding,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      conversation_id: randomUUID(),
      machine_id: machineId,
      epoch,
      instance_id: "i",
      placement_id: randomUUID(),
      service: "test.worker",
      tree_id: randomUUID(),
      required_scope: "{}",
      status: "running",
    })
    .execute();
  await db
    .insertInto("device_work_dependencies")
    .values({
      org_id: orgId,
      binding_id: binding,
      authority_kind: "delegation",
      authority_id: prior.json().delegation.id,
      revision: 1,
      required_scope: "{}",
    })
    .execute();
  const pending = async () =>
    (await owner({ method: "GET", url: url("delegations") }))
      .json()
      .delegations.find((d: { conversationId: string }) => d.conversationId === conversationId);
  expect(await pending()).toMatchObject({ stopPending: false });
  await db
    .updateTable("device_machines")
    .set({ consent_revision: 2 })
    .where("org_id", "=", orgId)
    .where("id", "=", machineId)
    .execute();
  const patch = await owner({
    method: "PATCH",
    url: "/api/v1/orgs/" + orgId + "/conversations/" + conversationId + "/permissions",
    payload: {
      profile: "request-approval",
      expectedRevision: 1,
      expectedGrantRevision: 1,
    },
  });
  await db
    .updateTable("device_machines")
    .set({ consent_revision: 1 })
    .where("org_id", "=", orgId)
    .where("id", "=", machineId)
    .execute();
  expect(patch.statusCode, patch.body).toBe(200);
  expect(await pending()).toMatchObject({ stopPending: true, revokedAt: expect.any(String) });
  expect((await grant(1)).statusCode).toBe(409);
  const replacement = await grant(2);
  expect(replacement.statusCode, replacement.body).toBe(201);
  expect(replacement.json().delegation.id).not.toBe(prior.json().delegation.id);
  expect(await pending()).toMatchObject({
    stopPending: true,
    revokedAt: null,
    profileRevision: 3,
    profile: expect.any(String),
  });
  await db
    .updateTable("device_work_bindings")
    .set({ status: "stopped", stopped_at: new Date() })
    .where("org_id", "=", orgId)
    .where("id", "=", binding)
    .execute();
  expect(await pending()).toMatchObject({ stopPending: false });
  const revoke = (expectedProfileRevision: number) =>
    owner({
      method: "DELETE",
      url: url(`delegations/${replacement.json().delegation.id}`),
      payload: { expectedRevision: 3, expectedProfileRevision },
    });
  expect((await revoke(2)).statusCode).toBe(409);
  expect((await revoke(3)).statusCode).toBe(204);
  expect(
    await db
      .selectFrom("conversations")
      .select(["permission_profile", "permission_revision"])
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .executeTakeFirst(),
  ).toEqual({ permission_profile: "request-approval", permission_revision: 4 });
});
it("a real trial approval invalidates the device opt-in for the next unattended run", async () => {
  const payload = await task(accountId),
    taskId = payload.taskId;
  const granted = await owner({ method: "POST", url: url("delegations"), payload });
  expect(granted.statusCode, granted.body).toBe(201);
  const start = async (trial: boolean) => {
    const conversationId = randomUUID(),
      runId = randomUUID(),
      taskRunId = randomUUID();
    await sql`INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id)
 VALUES(${conversationId},${orgId},${accountId},${agentId},${deviceId})`.execute(raw);
    await new AutomationStore().insertRun(db, {
      id: taskRunId,
      taskId,
      orgId,
      scheduledFor: new Date(),
      trial,
      status: "running",
    });
    await sql`INSERT INTO capybara.runs(id,conversation_id,status,agent_version,trigger_account_id,trigger_seq,waiting_since,automation_run_id)
 VALUES(${runId},${conversationId},'waiting',1,${accountId},0,now(),${taskRunId})`.execute(raw);
    return {
      conversationId,
      runId,
      taskRunId,
      authority: () =>
        liveDelegation(db, {
          orgId,
          deviceId,
          accountId,
          rootConversationId: conversationId,
          runId,
        }),
    };
  };
  const trial = await start(true);
  expect((await trial.authority())?.id).toBe(granted.json().delegation.id);
  const connectorId = await seedConnector(raw, orgId, accountId, {
    slug: "github",
    auth: { type: "oauth2", ownership: "personal" },
  });
  const req = await withOrgScope(orgId, () =>
    kernel.app.get(ApprovalsService).requestGit({
      orgId,
      conversationId: trial.conversationId,
      runId: trial.runId,
      step: 1,
      callId: randomUUID(),
      connectorId,
      requestedFor: accountId,
      detail: {
        host: "github.com",
        repo: "acme/app",
        refs: ["refs/heads/feature"],
        command: "git push origin feature",
        result: { content: "blocked", isError: true },
      },
    }),
  );
  const accepted = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/approvals/${req.id}/decision`,
    payload: { decision: "approve", scope: "once" },
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(await new AutomationStore().listGrants(db, taskId)).toMatchObject([
    { toolKey: "git:push:acme/app" },
  ]);
  expect(
    await db
      .selectFrom("device_delegations")
      .select(["revoked_reason", "revision"])
      .where("org_id", "=", orgId)
      .where("task_id", "=", taskId)
      .executeTakeFirst(),
  ).toMatchObject({ revoked_reason: "task_changed", revision: 2 });
  await db
    .updateTable("automation_runs")
    .set({ status: "completed" })
    .where("org_id", "=", orgId)
    .where("id", "=", trial.taskRunId)
    .execute();
  expect(await (await start(false)).authority()).toBeUndefined();
});
it("a first-run task grant admits only its exact host and stops authorizing after an edit", async () => {
  const payload = await task(accountId);
  const created = await owner({ method: "POST", url: url("delegations"), payload });
  expect(created.statusCode, created.body).toBe(201);
  const input = { orgId, deviceId, accountId, taskId: payload.taskId };
  const current = await liveDelegation(db, input);
  expect(coversExpansion(current, false, { hosts: ["db.test:5432"], writeDirectories: [] })).toBe(
    true,
  );
  expect(coversExpansion(current, false, { hosts: ["db.test:5433"], writeDirectories: [] })).toBe(
    false,
  );
  expect(coversExpansion(current, true, { hosts: [], writeDirectories: [] })).toBe(false);
  await db
    .updateTable("automations")
    .set({ device_grant_revision: 2 })
    .where("id", "=", payload.taskId)
    .execute();
  expect(await liveDelegation(db, input)).toBeUndefined();
});
it("an owner confirms only the displayed project path, never a replacement or a duplicate", async () => {
  const name = "src";
  const path = "/home/owner/src";
  await db
    .insertInto("device_projects")
    .values({ device_id: deviceId, name, path, created_by: accountId })
    .execute();
  const post = (value: string) =>
    owner({ method: "POST", url: url("projects/confirm"), payload: { name, path: value } });
  expect((await post("/home/owner/other")).statusCode).toBe(409);
  const matches = await post(path);
  expect(matches.statusCode, matches.body).toBe(201);
  expect((await post(path)).statusCode).toBe(409);
});
it("revokes the live remembered host and refuses repeated revocation", async () => {
  const id = randomUUID();
  await db
    .insertInto("device_private_hosts")
    .values({ id, org_id: orgId, device_id: deviceId, host: "db.test:5432", granted_by: accountId })
    .execute();
  const revoke = () => owner({ method: "DELETE", url: url("private-hosts/" + id) });
  const first = await revoke();
  expect(first.statusCode, first.body).toBe(204);
  expect((await revoke()).statusCode).toBe(404);
});
it("only an interactive owner can approve the Browser's private host for this exact conversation", async () => {
  const conversationId = randomUUID(),
    runId = randomUUID(),
    host = "db.test:8443";
  await sql`INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id)
 VALUES(${conversationId},${orgId},${accountId},${agentId},${deviceId})`.execute(raw);
  await sql`INSERT INTO capybara.runs(id,conversation_id,status,agent_version,trigger_account_id,trigger_seq,waiting_since)
 VALUES(${runId},${conversationId},'waiting',1,${accountId},0,now())`.execute(raw);
  const approvals = kernel.app.get(ApprovalsService);
  const req = await withOrgScope(orgId, () =>
    approvals.requestNetwork({
      orgId,
      conversationId,
      runId,
      step: 1,
      callId: randomUUID(),
      requestedFor: accountId,
      toolKey: "browser_navigate",
      scopes: ["once", "always"],
      detail: {
        kind: "service",
        service: "browser",
        class: "private",
        deviceId,
        hosts: [host],
        attempt: 1,
        url: null,
        appliesAt: "next-command",
        result: { content: "blocked", isError: true },
        sessionConfirmed: true,
      },
    }),
  );
  expect(req.detail?.sessionConfirmed).toBeUndefined();
  const payload = { decision: "approve" as const, scope: "once" as const };
  const route = "/api/v1/orgs/" + orgId + "/approvals/" + req.id + "/decision";
  const { token } = await apiTokensFor(db).createPersonal(accountId, { name: "browser-test" });
  const denied = await kernel.http.inject({
    method: "POST",
    url: route,
    headers: { authorization: "Bearer " + token },
    payload,
  });
  expect(denied.json().error.code).toBe("auth.session_required");
  const actorSession = sessionPrincipal(accountId);
  for (const actor of [
    { ...actorSession, sessionId: "" },
    { ...actorSession, via: "pat" as const, tokenId: randomUUID() },
  ]) {
    await expect(
      withOrgScope(orgId, () => approvals.decide(orgId, req.id, actor, payload)),
    ).rejects.toMatchObject({ code: "auth.session_required" });
  }
  const who = { orgId, deviceId, accountId, conversationId };
  expect(await browserPrivateHosts(db, who)).toEqual([]);
  const accepted = await owner({ method: "POST", url: route, payload });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(await browserPrivateHosts(db, who)).toEqual([{ id: req.id, host }]);
  expect(await browserPrivateHosts(db, { ...who, conversationId: randomUUID() })).toEqual([]);
});
it("remembers a Browser destination across owner conversations and never revives a revoked grant", async () => {
  const host = "db.test:8445";
  const ask = async (subject = deviceId) => {
    const conversationId = randomUUID(),
      runId = randomUUID();
    await sql`INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id)
 VALUES(${conversationId},${orgId},${accountId},${agentId},${subject})`.execute(raw);
    await sql`INSERT INTO capybara.runs(id,conversation_id,status,agent_version,trigger_account_id,trigger_seq,waiting_since)
 VALUES(${runId},${conversationId},'waiting',1,${accountId},0,now())`.execute(raw);
    const req = await withOrgScope(orgId, () =>
      kernel.app.get(ApprovalsService).requestNetwork({
        orgId,
        conversationId,
        runId,
        step: 1,
        callId: randomUUID(),
        requestedFor: accountId,
        toolKey: "browser_navigate",
        scopes: ["once", "always"],
        detail: {
          kind: "service",
          service: "browser",
          class: "private",
          deviceId: subject,
          privateAuthorityRevision: -1,
          hosts: [host],
          attempt: 1,
          url: null,
          appliesAt: "next-command",
          result: { content: "blocked", isError: true },
        },
      }),
    );
    expect(req.detail?.privateAuthorityRevision).toBeGreaterThanOrEqual(0);
    return {
      id: req.id,
      decide: (scope: "once" | "always" = "always") =>
        owner({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/approvals/${req.id}/decision`,
          payload: { decision: "approve", scope },
        }),
      hosts: () => browserPrivateHosts(db, { orgId, deviceId: subject, accountId, conversationId }),
    };
  };
  // Both asks existed before the first remembered row. They share a single live grant.
  const first = await ask(),
    second = await ask(),
    staleBefore = await ask();
  for (const result of await Promise.all([first.decide(), second.decide()]))
    expect(result.statusCode, result.body).toBe(200);
  const live = await first.hosts();
  expect(live).toEqual([{ id: expect.any(String), host }]);
  expect(await second.hosts()).toEqual(live);
  const staleDuring = await ask();
  expect(await staleDuring.hosts()).toEqual(live);
  await db.deleteFrom("approvals").where("org_id", "=", orgId).where("id", "=", first.id).execute();
  expect(await second.hosts()).toEqual(live);
  expect(
    (await owner({ method: "DELETE", url: url(`private-hosts/${live[0]?.id}`) })).statusCode,
  ).toBe(204);
  expect(await second.hosts()).toEqual([]);
  expect((await staleBefore.decide()).statusCode).toBe(409);
  expect(await staleBefore.hosts()).toEqual([]);
  const third = await ask();
  const attempts = await Promise.all([third.decide(), third.decide()]);
  expect(attempts.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(await third.hosts()).toHaveLength(1);
  expect(await third.hosts()).not.toEqual(live);
  expect((await staleDuring.decide("once")).statusCode).toBe(409);
  expect((await staleDuring.decide("always")).statusCode).toBe(409);
  // Rejected stale asks cannot revive the old ID. The fresh device grant applies to both.
  expect(await staleDuring.hosts()).toEqual(await third.hosts());
  expect(await second.hosts()).toEqual(await third.hosts());

  const subject = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: subject,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      provider: "@owner",
      name: "Replacement test",
    })
    .execute();
  const enroll = () =>
    db
      .insertInto("device_machines")
      .values({
        id: randomUUID(),
        org_id: orgId,
        account_id: accountId,
        device_id: subject,
        credential_hash: randomUUID(),
        os: "linux",
        arch: "x64",
        name: "Test",
        consent_revision: 1,
        consent: JSON.stringify({ epoch, revision: 1, outsideSandbox: true, hostServices: false }),
      })
      .execute();
  await enroll();
  const original = await ask(subject);
  await db
    .updateTable("device_machines")
    .set({ revoked_at: new Date() })
    .where("org_id", "=", orgId)
    .where("device_id", "=", subject)
    .execute();
  expect((await original.decide()).statusCode).toBe(409);
  await enroll();
  expect((await original.decide()).statusCode).toBe(409);
  expect(await original.hosts()).toEqual([]);
});
it("lowers authority immediately and owes the original machine an exact reduction", async () => {
  const post = (payload: object) => owner({ method: "POST", url: url("lower-ceiling"), payload });
  const payload = { ...enrollment, outsideSandbox: false };
  expect((await post({ ...payload, epoch: randomUUID() })).statusCode).toBe(409);
  const accepted = await post(payload);
  expect(accepted.statusCode, accepted.body).toBe(201);
  const expected = { epoch, revision: 2, hostServices: false, outsideSandbox: false };
  expect(accepted.json()).toMatchObject({ pending: true, ceiling: expected });
  const machine = await db
    .selectFrom("device_machines")
    .selectAll()
    .where("id", "=", machineId)
    .executeTakeFirstOrThrow();
  expect(machine.pending_ceiling_reductions).toEqual([
    { lower: { epoch, revision: 2, outsideSandbox: false }, expected },
  ]);
  expect((await post(payload)).statusCode).toBe(409);
  expect(
    (
      await owner({
        method: "POST",
        url: url("machine-consents"),
        payload: { ...consent, ceilingRevision: 2, expectedRevision: 2 },
      })
    ).statusCode,
  ).toBe(409);
});
it("retires the exact logged-out enrollment without touching replacement authority", async () => {
  const id = randomUUID(),
    old = randomUUID(),
    oldEpoch = randomUUID(),
    fresh = randomUUID(),
    tag = "11111111-1111-7111-8111-111111111112",
    op = randomUUID(),
    placement = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      provider: "@owner",
      name: "Different computer",
      report: JSON.stringify({
        revision: "v1",
        description: { en: "Different computer" },
        home: "/home/me",
        limits: [],
        reset: false,
      }),
    })
    .execute();
  const enroll = (machine: string) =>
    db
      .insertInto("device_machines")
      .values({
        id: machine,
        device_id: id,
        org_id: orgId,
        account_id: accountId,
        name: "Test",
        os: "linux",
        arch: "x64",
        credential_hash: randomUUID(),
        consent_revision: 1,
        consent: JSON.stringify({
          epoch: machine === old ? oldEpoch : randomUUID(),
          revision: 1,
          hostServices: false,
          outsideSandbox: false,
        }),
      })
      .execute();
  await enroll(old);
  const owe = (operationId: string, machine: string, t: string) =>
    sql`INSERT INTO capybara.sandbox_operation_intents
 (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,input,epochs,provider,provider_version,deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at,instance_machine_id)
 VALUES (${operationId},${orgId},${accountId},${id},0,'exec','hash','{}','{}','@owner','1',now(),now(),'revoked','exec',true,${t},'{}','instance',now(),${machine})`.execute(
      raw,
    );
  await owe(op, old, tag);
  const binding = randomUUID();
  await db
    .insertInto("device_work_bindings")
    .values({
      id: binding,
      org_id: orgId,
      device_id: id,
      account_id: accountId,
      machine_id: old,
      epoch: oldEpoch,
      instance_id: "instance",
      tag,
      required_scope: "{}",
      status: "stopping",
    })
    .execute();
  await db
    .insertInto("device_service_placements")
    .values({
      org_id: orgId,
      account_id: accountId,
      device_id: id,
      extension: "test",
      service: "worker",
      machine_id: old,
      epoch: oldEpoch,
      digest: "test",
      placement_id: placement,
      generation: 1,
      status: "ready",
      spec: "{}",
    })
    .execute();
  const treeBinding = randomUUID();
  await db
    .insertInto("device_work_bindings")
    .values({
      id: treeBinding,
      org_id: orgId,
      device_id: id,
      account_id: accountId,
      machine_id: old,
      epoch: oldEpoch,
      instance_id: "instance",
      placement_id: placement,
      tree_id: randomUUID(),
      service: "test.worker",
      required_scope: "{}",
      status: "running",
    })
    .execute();
  await db
    .insertInto("device_host_services")
    .values({
      org_id: orgId,
      device_id: id,
      extension: "test",
      service: "worker",
      digest: "test",
      placement_id: placement,
      stop_owed_at: new Date(),
    })
    .execute();
  await db
    .insertInto("device_private_hosts")
    .values({
      id: randomUUID(),
      org_id: orgId,
      device_id: id,
      host: "db.test:8444",
      granted_by: accountId,
      revoked_at: new Date(),
      kill_tags: [tag],
    })
    .execute();
  await db
    .updateTable("device_machines")
    .set({ revoked_at: new Date() })
    .where("org_id", "=", orgId)
    .where("id", "=", old)
    .execute();
  const path = (part: string) => url(part).replace(deviceId, id);
  const get = async () => {
    const response = await owner({ method: "GET", url: path("machine-consents") });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().retirement;
  };
  const retire = (payload: object) =>
    owner({ method: "POST", url: path("retire-old-work"), payload });
  const before = await get();
  expect(before).toMatchObject({ machineId: old });
  await enroll(fresh);
  await db
    .insertInto("device_private_hosts")
    .values({
      id: randomUUID(),
      org_id: orgId,
      device_id: id,
      host: "db.test:8445",
      granted_by: accountId,
    })
    .execute();
  expect((await retire(before)).statusCode).toBe(409);
  const current = await get();
  expect(current).toMatchObject({ machineId: old });
  expect(current.fence).not.toBe(before.fence);
  // A stop for an earlier placement with identical files cannot retire its successor.
  const setStopPlacement = (placementId: string | null) =>
    db
      .updateTable("device_host_services")
      .set({ placement_id: placementId })
      .where("org_id", "=", orgId)
      .where("device_id", "=", id)
      .where("extension", "=", "test")
      .where("service", "=", "worker")
      .execute();
  for (const missingOrOld of [null, randomUUID()]) {
    await setStopPlacement(missingOrOld);
    expect(await get()).toBeUndefined();
    expect((await retire(current)).statusCode).toBe(409);
    expect(
      await db
        .selectFrom("device_host_services")
        .select(["placement_id", "stop_owed_at"])
        .where("org_id", "=", orgId)
        .where("device_id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ placement_id: missingOrOld, stop_owed_at: expect.any(Date) });
    expect(
      await db
        .selectFrom("device_service_placements")
        .select("status")
        .where("org_id", "=", orgId)
        .where("placement_id", "=", placement)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "ready" });
    expect(
      await db
        .selectFrom("device_work_bindings")
        .select("status")
        .where("org_id", "=", orgId)
        .where("id", "=", treeBinding)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "running" });
    expect(
      await db
        .selectFrom("device_machines")
        .select("revoked_at")
        .where("org_id", "=", orgId)
        .where("id", "=", fresh)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revoked_at: null });
  }
  await setStopPlacement(placement);
  const bindings = db
    .updateTable("device_work_bindings")
    .where("org_id", "=", orgId)
    .where("device_id", "=", id);
  // Even a stopping command needs its original enrollment until delivery is settled.
  for (const [bindingId, missing] of [
    [binding, { machine_id: null }],
    [treeBinding, { epoch: null }],
    [treeBinding, { epoch: "" }],
  ] as const) {
    await expect(bindings.where("id", "=", bindingId).set(missing).execute()).rejects.toMatchObject(
      {
        code: "23514",
        constraint: "device_work_origin",
      },
    );
  }
  // A valid but mismatched identity must leave all reviewed work intact.
  const original = { machine_id: old, epoch: oldEpoch, instance_id: "instance" };
  for (const [bindingId, changed, restore] of [
    [binding, { machine_id: fresh }, original],
    [binding, { instance_id: "replacement" }, original],
    [treeBinding, { machine_id: fresh }, original],
    [treeBinding, { epoch: randomUUID() }, original],
    [treeBinding, { service: "test.other" }, { service: "test.worker" }],
  ] as const) {
    const row = bindings.where("id", "=", bindingId);
    await row.set(changed).execute();
    expect(await get(), JSON.stringify(changed)).toBeUndefined();
    expect((await retire(current)).statusCode).toBe(409);
    await row.set(restore).returning("id").executeTakeFirstOrThrow();
  }
  const slot = db
    .updateTable("device_service_placements")
    .where("org_id", "=", orgId)
    .where("device_id", "=", id)
    .where("placement_id", "=", placement);
  await slot.set({ epoch: randomUUID() }).execute();
  expect(await get()).toBeUndefined();
  expect((await retire(current)).statusCode).toBe(409);
  await slot.set({ epoch: oldEpoch }).returning("placement_id").executeTakeFirstOrThrow();
  const conflicting = randomUUID();
  const freshTag = "11111111-1111-7111-8111-111111111119";
  await owe(conflicting, fresh, freshTag);
  // Another enrollment no longer makes the old group disappear. The old
  // confirmation still cannot acknowledge a changed journal.
  expect(await get()).toMatchObject({
    machineId: old,
    fence: expect.not.stringMatching(current.fence),
  });
  expect((await retire(current)).statusCode).toBe(409);
  const host = db
    .updateTable("device_private_hosts")
    .where("org_id", "=", orgId)
    .where("device_id", "=", id)
    .where("host", "=", "db.test:8444");
  await host.set({ kill_tags: [tag, freshTag] }).execute();
  expect(await get()).toBeUndefined();
  expect((await retire(current)).json().error.code).toBe("device.retirement_unsupported");
  await host.set({ kill_tags: [tag] }).execute();
  await db
    .updateTable("sandbox_operation_intents")
    .set({ revoke_acknowledged: true })
    .where("org_id", "=", orgId)
    .where("operation_id", "=", conflicting)
    .execute();
  const result = await retire(current);
  expect(result.statusCode, result.body).toBe(201);
  const machine = (m: string) =>
    db
      .selectFrom("device_machines")
      .select(["revoked_at", "legacy_retirement"])
      .where("org_id", "=", orgId)
      .where("id", "=", m)
      .executeTakeFirstOrThrow();
  expect((await machine(old)).legacy_retirement).toMatchObject({
    operationIds: [op],
    bindings: expect.arrayContaining([
      expect.objectContaining({
        id: binding,
        machine_id: old,
        epoch: oldEpoch,
        status: "stopping",
        revision: 1,
        tag,
      }),
      expect.objectContaining({
        id: treeBinding,
        machine_id: old,
        epoch: oldEpoch,
        status: "running",
        placement_id: placement,
      }),
    ]),
    services: [{ extension: "test", service: "worker", digest: "test", placement_id: placement }],
    privateHosts: [{ kill_tags: [tag] }],
  });
  expect((await machine(fresh)).revoked_at).toBeNull();
  expect(
    await db
      .selectFrom("device_work_bindings")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "in", [binding, treeBinding])
      .execute(),
  ).toEqual([]);
  expect(
    await db
      .selectFrom("device_service_placements")
      .select(["status", "generation"])
      .where("org_id", "=", orgId)
      .where("placement_id", "=", placement)
      .executeTakeFirst(),
  ).toEqual({ status: "stopped", generation: 1 });
  // A running placement's archived stop is an ordinary stop: no rotation restarts it.
  const jobId = `device-grant-rotate-${placement}`;
  await drainOutbox(kernel.app, { jobId });
  const maintenance = kernel.app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME));
  expect(await maintenance.getJob(jobId)).toBeUndefined();
  expect(
    await db
      .selectFrom("device_private_hosts")
      .select("host")
      .where("org_id", "=", orgId)
      .where("device_id", "=", id)
      .where("revoked_at", "is", null)
      .execute(),
  ).toEqual([{ host: "db.test:8445" }]);
  const rootConversationId = randomUUID(),
    pathAllowed = "/home/me/src",
    workspace = `/home/me/.capybara/workspace/${id}`;
  await sql`INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id) VALUES(${rootConversationId},${orgId},${accountId},${agentId},${id})`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.conversation_events(org_id,conversation_id,seq,type,payload) VALUES(${orgId},${rootConversationId},1,'device_paths',${JSON.stringify({ roots: { workspace } })}::jsonb)`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.conversation_device_directories(id,org_id,root_conversation_id,device_id,path,granted_by)
  VALUES(${randomUUID()},${orgId},${rootConversationId},${id},${pathAllowed},${accountId})`.execute(
    raw,
  );
  const nextCommand = () =>
    withOrgScope(orgId, () =>
      kernel.app
        .get(OperationRulesService)
        .forOperation({ orgId, deviceId: id, rootConversationId }),
    );
  expect(await nextCommand()).toMatchObject({
    writeRoots: expect.arrayContaining([workspace, pathAllowed]),
    privateHosts: ["db.test:8445"],
  });
  await owe(randomUUID(), fresh, "11111111-1111-7111-8111-111111111113");
  const live = await get();
  expect(live.machineId).toBe(fresh);
  // These commands entered after the review. Only the two dependent commands
  // lose authority when the owner withdraws remembered permissions.
  const active = async (tag: string, hosts: string[], roots: string[]) => {
    const operationId = randomUUID();
    const rules = { privateHosts: hosts, writeRoots: roots, publicNetwork: "open" as const };
    await sql`INSERT INTO capybara.sandbox_operation_intents
    (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,input,epochs,provider,provider_version,deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at,instance_machine_id,root_conversation_id,conversation_id)
    VALUES (${operationId},${orgId},${accountId},${id},0,'exec','hash','{}','{}','@owner','1',now()+interval '1 minute',now()+interval '1 hour','started-or-unknown','exec',true,${tag},${JSON.stringify(rules)}::jsonb,'instance',now(),${fresh},${rootConversationId},${rootConversationId})`.execute(
      raw,
    );
    const intent = await db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("operation_id", "=", operationId)
      .executeTakeFirstOrThrow();
    await bindExec(db, intent, rules, {
      authoritySource: "once",
      grant: undefined,
      unattended: false,
      outside: false,
      directories: [],
      hosts: [],
    });
    return async () =>
      db
        .selectFrom("sandbox_operation_intents")
        .select(["state", "owner_acknowledged_uncertain"])
        .where("org_id", "=", orgId)
        .where("operation_id", "=", operationId)
        .executeTakeFirstOrThrow();
  };
  const sibling = await active("11111111-1111-7111-8111-111111111114", [], [workspace]);
  const usesHost = await active(
    "11111111-1111-7111-8111-111111111115",
    ["db.test:8445"],
    [workspace],
  );
  const usesDirectory = await active(
    "11111111-1111-7111-8111-111111111116",
    [],
    [workspace, pathAllowed],
  );
  const sameMachine = await retire(live);
  expect(sameMachine.statusCode, sameMachine.body).toBe(201);
  expect(await sibling()).toEqual({
    state: "started-or-unknown",
    owner_acknowledged_uncertain: false,
  });
  for (const affected of [usesHost, usesDirectory])
    expect(await affected()).toEqual({ state: "revoked", owner_acknowledged_uncertain: false });
  expect(
    await db
      .selectFrom("device_work_bindings")
      .select(["status", "stop_reason", "stopped_at"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", id)
      .where("conversation_id", "=", rootConversationId)
      .execute(),
  ).toEqual(Array(2).fill({ status: "stopping", stop_reason: "retired", stopped_at: null }));
  expect((await machine(fresh)).revoked_at).toBeNull();
  expect(
    await db
      .selectFrom("device_private_hosts")
      .select("host")
      .where("org_id", "=", orgId)
      .where("device_id", "=", id)
      .where("revoked_at", "is", null)
      .execute(),
  ).toEqual([]);
  await db
    .updateTable("device_machines")
    .set({ revoked_at: new Date() })
    .where("org_id", "=", orgId)
    .where("id", "=", fresh)
    .execute();
  await enroll(randomUUID());
  expect(await nextCommand()).toMatchObject({ writeRoots: [workspace], privateHosts: [] });
});
it("keeps a proven original enrollment signed in after retiring v8 work", async () => {
  const fence = randomUUID();
  await db
    .updateTable("device_machines")
    .set({ legacy_settlement_fence: fence, legacy_settlement_boot_id: randomUUID() })
    .where("org_id", "=", orgId)
    .where("id", "=", machineId)
    .execute();
  // The v8 stop predates placement IDs. Do not use the name or digest to
  // associate it with a modern placement even under a real migration fence.
  const successor = randomUUID();
  await db
    .insertInto("device_service_placements")
    .values({
      org_id: orgId,
      account_id: accountId,
      device_id: deviceId,
      extension: "old",
      service: "test",
      machine_id: machineId,
      epoch,
      digest: "same",
      placement_id: successor,
      generation: 2,
      status: "ready",
      spec: "{}",
    })
    .execute();
  await db
    .insertInto("device_host_services")
    .values({
      org_id: orgId,
      device_id: deviceId,
      extension: "old",
      service: "test",
      digest: "same",
      placement_id: null,
      stop_owed_at: new Date(),
    })
    .execute();
  const get = async () => (await owner({ method: "GET", url: url("machine-consents") })).json();
  const state = await get();
  expect(state).toMatchObject({
    retirement: { machineId, fence: expect.stringMatching(/^[a-f0-9]{64}$/) },
    retirementRequiresSignIn: false,
  });
  const retire = (payload: object) =>
    owner({ method: "POST", url: url("retire-old-work"), payload });
  expect((await retire({ machineId, fence })).json().error.code).toBe("conflict");
  await db
    .updateTable("device_host_services")
    .set({ stop_owed_at: sql`stop_owed_at + interval '1 microsecond'` })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("extension", "=", "old")
    .where("service", "=", "test")
    .executeTakeFirstOrThrow();
  expect((await retire(state.retirement)).json().error.code).toBe("conflict");
  expect(
    await db
      .selectFrom("device_machines")
      .select("legacy_settlement_fence")
      .where("org_id", "=", orgId)
      .where("id", "=", machineId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ legacy_settlement_fence: fence });
  const result = await retire((await get()).retirement);
  expect(result.statusCode, result.body).toBe(201);
  expect(
    await db
      .selectFrom("device_service_placements")
      .select("status")
      .where("org_id", "=", orgId)
      .where("placement_id", "=", successor)
      .executeTakeFirstOrThrow(),
  ).toEqual({ status: "ready" });
  expect(
    await db
      .selectFrom("device_host_services")
      .select("service")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", "old")
      .execute(),
  ).toEqual([]);
  const machine = await db
    .selectFrom("device_machines")
    .select(["revoked_at", "legacy_settlement_fence"])
    .where("org_id", "=", orgId)
    .where("id", "=", machineId)
    .executeTakeFirstOrThrow();
  expect(machine).toEqual({ revoked_at: null, legacy_settlement_fence: null });
});
async function seedRetirementTrees() {
  // These live trees are distinct from the old work in the owner's review.
  // Give each one a single dependency so missing a revocation cannot hide behind another.
  const root = randomUUID();
  await sql`INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id)
    VALUES(${root},${orgId},${accountId},${agentId},${deviceId})`.execute(raw);
  const subject = { org_id: orgId, device_id: deviceId, account_id: accountId };
  const delegation = randomUUID(),
    mode = randomUUID(),
    serviceConsent = randomUUID();
  await db
    .insertInto("device_person_modes")
    .values({
      ...subject,
      id: mode,
      decision: "{}",
      conversation_id: root,
      agent: agentId,
      mode: "test",
      root: "/home/me",
    })
    .execute();
  await db
    .insertInto("device_owner_consents")
    .values({
      ...subject,
      id: serviceConsent,
      decision: "{}",
      machine_id: machineId,
      epoch,
      kind: "service",
      service: "test.worker",
      files_digest: "files",
    })
    .execute();
  await db
    .insertInto("device_delegations")
    .values({
      ...subject,
      id: delegation,
      decision: "{}",
      conversation_id: root,
      scope: "{}",
    })
    .execute();
  const trees = [
    { authority_kind: "delegation", authority_id: delegation },
    { authority_kind: "service-consent", authority_id: serviceConsent },
    { authority_kind: "person-mode", authority_id: mode },
  ].map((d) => ({
    ...d,
    binding_id: randomUUID(),
    org_id: orgId,
    revision: 1,
    required_scope: "{}",
  }));
  const placementId = randomUUID();
  await db
    .insertInto("device_work_bindings")
    .values(
      trees.map((d) => ({
        ...subject,
        id: d.binding_id,
        instance_id: "instance",
        machine_id: machineId,
        epoch,
        conversation_id: root,
        placement_id: placementId,
        service: "test.worker",
        tree_id: randomUUID(),
        required_scope: "{}",
        status: "running" as const,
      })),
    )
    .execute();
  await db.insertInto("device_work_dependencies").values(trees).execute();
  return trees;
}
it("retires only the reviewed debt and owes stops for live trees when the credential is invalidated", async () => {
  const trees = await seedRetirementTrees();
  const handshake = randomUUID();
  await db
    .updateTable("device_machines")
    .set({ legacy_settlement_fence: handshake, legacy_settlement_boot_id: null })
    .where("id", "=", machineId)
    .execute();
  const state = (await owner({ method: "GET", url: url("machine-consents") })).json();
  expect(state).toMatchObject({
    retirement: { machineId, fence: expect.stringMatching(/^[a-f0-9]{64}$/) },
    retirementRequiresSignIn: true,
    ceiling: null,
  });
  const fence = state.retirement.fence;
  const req = {
    method: "POST" as const,
    url: url("retire-old-work"),
    payload: { machineId, fence },
  };
  expect((await owner({ ...req, payload: { machineId, fence: handshake } })).statusCode).toBe(409);
  expect((await admin(req)).statusCode).toBe(404);
  expect((await owner({ ...req, payload: { machineId, fence: randomUUID() } })).statusCode).toBe(
    409,
  );
  const retired = await owner(req);
  expect(retired.statusCode, retired.body).toBe(201);
  expect(retired.json()).toEqual({ outcome: "owner_acknowledged_uncertain" });
  expect((await owner(req)).statusCode).toBe(409);
  const maintenance = kernel.app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME));
  for (const { binding_id: id, authority_kind } of trees) {
    expect(
      await db
        .selectFrom("device_work_bindings")
        .select(["status", "stop_reason", "stopped_at"])
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .executeTakeFirst(),
      authority_kind,
    ).toEqual({
      status: "stopping",
      stop_reason: "retired",
      stopped_at: null,
    });
    const jobId = `device-grant-stop-${id}-1`;
    await drainOutbox(kernel.app, { jobId });
    expect((await maintenance.getJob(jobId))?.data).toEqual({
      kind: "stop",
      orgId,
      deviceId,
      id,
      revision: 1,
    });
  }
  const row = await db
    .selectFrom("device_machines")
    .selectAll()
    .where("id", "=", machineId)
    .executeTakeFirstOrThrow();
  expect(row.revoked_at).toBeTruthy();
  const audit = await db
    .selectFrom("audit_events")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("action", "=", "device.old_work_retired")
    .where("target", "=", deviceId)
    .where(sql<boolean>`detail->>'fence'=${fence}`)
    .execute();
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    actor_account_id: accountId,
    detail: { machineId, fence, outcome: "owner_acknowledged_uncertain" },
  });
  const project = await db
    .selectFrom("device_projects")
    .select("confirmed_at")
    .where("device_id", "=", deviceId)
    .where("name", "=", "src")
    .executeTakeFirstOrThrow();
  expect(project.confirmed_at).toBeNull();
  expect(row.legacy_settlement_fence).toBeNull();
  expect(row.legacy_retirement).toMatchObject({
    machineId,
    fence,
    deviceId,
    accountId,
    orgId,
    outcome: "owner_acknowledged_uncertain",
  });
  expect(
    (
      await db
        .selectFrom("devices")
        .select("logged_out_at")
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow()
    ).logged_out_at,
  ).toBeTruthy();

  // Repair detaches the stopping trees after the original archive has been written.
  const owners = kernel.app.get(OwnerLock);
  await withOrgScope(orgId, () =>
    owners.txHost.run(async () => {
      await owners.lock({ orgId, deviceId, accountId }, true);
      expect(await detachRevokedWork(kernel.app.get(KernelDb).db, orgId, deviceId)).toBe(1);
    }),
  );
  const debts = () =>
    db
      .selectFrom("device_enrollment_debts")
      .select(["id", "machine_id", "epoch"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", machineId)
      .orderBy("id")
      .execute();
  const remaining = await debts();
  expect(remaining).toEqual(
    expect.arrayContaining(
      trees.map(({ binding_id: id }) => ({ id, machine_id: machineId, epoch })),
    ),
  );
  const get = async () => (await owner({ method: "GET", url: url("machine-consents") })).json();
  const pending = await get();
  expect(pending).toMatchObject({
    retirement: { machineId },
    retirementGroup: { debts: remaining.length },
    retirementRequiresSignIn: false,
  });
  expect(pending.retirement.fence).not.toBe(fence);

  const replacement = randomUUID();
  await db
    .insertInto("device_machines")
    .values({
      id: replacement,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      name: "Replacement",
      os: "linux",
      arch: "arm64",
      credential_hash: randomUUID(),
      consent_revision: 1,
      consent: JSON.stringify({
        epoch: "next",
        revision: 1,
        hostServices: true,
        outsideSandbox: false,
      }),
    })
    .execute();
  await db
    .updateTable("devices")
    .set({ logged_out_at: null })
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .execute();
  const machines = () =>
    db
      .selectFrom("device_machines")
      .select([
        "id",
        "revoked_at",
        "consent",
        "consent_revision",
        "legacy_retirement",
        "debt_snapshot",
      ])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .orderBy("id")
      .execute();
  const before = await machines();
  const current = await get();
  expect(current).toMatchObject({
    machineId: replacement,
    retirement: { machineId },
    retirementGroup: { debts: remaining.length },
  });
  for (const payload of [req.payload, pending.retirement]) {
    expect((await owner({ ...req, payload })).json().error.code).toBe("conflict");
  }
  expect(await debts()).toEqual(remaining);
  const confirm = () => owner({ ...req, payload: current.retirement });
  const results = await Promise.all([confirm(), confirm()]);
  expect(results.map((r) => r.statusCode).sort((a, b) => a - b)).toEqual([201, 409]);
  expect(results.find((r) => r.statusCode === 409)?.json().error.code).toBe("conflict");
  expect(await debts()).toEqual([]);
  const after = await machines();
  expect(after).toEqual(before);
  expect(after.find((m) => m.id === machineId)?.legacy_retirement).toEqual(row.legacy_retirement);
  expect(after.find((m) => m.id === replacement)).toMatchObject({
    revoked_at: null,
    consent: { epoch: "next" },
  });
  expect(
    await db
      .selectFrom("devices")
      .select("logged_out_at")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ logged_out_at: null });
  expect((await get()).retirement).toBeUndefined();
  const followup = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.old_work_retired")
    .where(sql<boolean>`detail->>'fence'=${current.retirement.fence}`)
    .execute();
  expect(followup).toMatchObject([
    { detail: { machineId, outcome: "owner_acknowledged_uncertain", enrollmentDebts: remaining } },
  ]);
  const evidence = await db
    .selectFrom("device_provider_stop_evidence")
    .select(["source_id", "settled_at"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("source_kind", "=", "binding")
    .where(
      "source_id",
      "in",
      trees.map((t) => t.binding_id),
    )
    .execute();
  expect(evidence).toHaveLength(trees.length);
  expect(evidence.every((e) => e.settled_at === null)).toBe(true);
});
it("fences the exact set of uncertain cloud operations and records no invented stop receipt", async () => {
  const cloud = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: cloud,
      org_id: orgId,
      name: "Cloud",
      owner_kind: "personal",
      owner_account_id: accountId,
      provider: "@cloud",
    })
    .execute();
  const add = (op: string, tag: string, legacy: boolean) =>
    sql`INSERT INTO capybara.sandbox_operation_intents
 (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,input,epochs,provider,provider_version,
 deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at,legacy,legacy_method)
 VALUES (${op},${orgId},${accountId},${cloud},0,'exec','hash','{}','{}','@cloud','1',now(),now(),'revoked','exec',true,
 ${tag},'{}','instance',now(),${legacy},${legacy ? "exec" : null})`.execute(raw);
  await add(randomUUID(), "old", true);
  const route = (endpoint: string) => url(endpoint).replace(deviceId, cloud);
  const get = async () =>
    (await owner({ method: "GET", url: route("machine-consents") })).json().retirement;
  const post = (payload: object) =>
    owner({ method: "POST", url: route("retire-old-work"), payload });
  const stale = await get();
  expect(
    (await owner({ method: "GET", url: route("machine-consents") })).json().retirementGroup,
  ).toMatchObject({ origin: "cloud", operations: 1, hasUnknownEpoch: false });
  expect(stale).toMatchObject({ machineId: null, fence: expect.stringMatching(/^[0-9a-f]{64}$/) });
  await add(randomUUID(), "11111111-1111-7111-8111-111111111111", false);
  expect((await post(stale)).statusCode).toBe(409);
  const current = await get();
  const accepted = await post(current);
  expect(accepted.statusCode, accepted.body).toBe(201);
  expect((await post(current)).statusCode).toBe(409);
  expect(await get()).toBeUndefined();
  const rows = await db
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("device_id", "=", cloud)
    .execute();
  expect(rows).toHaveLength(2);
  for (const row of rows)
    expect(row).toMatchObject({
      state: "revoked",
      revoke_acknowledged: false,
      outcome_unknown: true,
      owner_acknowledged_uncertain: true,
    });
});

it("retires cutover debt and each old journal separately without borrowing the replacement epoch", async () => {
  const id = randomUUID();
  const route = (part: string) => url(part).replace(deviceId, id);
  const get = async () => {
    const response = await owner({ method: "GET", url: route("machine-consents") });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const post = (payload: object) =>
    owner({ method: "POST", url: route("retire-old-work"), payload });
  await db
    .insertInto("devices")
    .values({
      id,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      provider: "@owner",
      name: "Recovery",
    })
    .execute();
  const old = "10000000-0000-4000-8000-000000000001";
  const journalOnly = "20000000-0000-4000-8000-000000000002";
  const active = randomUUID();
  const subject = { org_id: orgId, device_id: id, account_id: accountId };
  for (const machine of [old, journalOnly, active]) {
    await db
      .insertInto("device_machines")
      .values({
        ...subject,
        id: machine,
        credential_hash: randomUUID(),
        os: "linux",
        arch: "x64",
        name: "Recovery",
        ...(machine === active
          ? {
              consent_revision: 1,
              consent: JSON.stringify({
                epoch: "replacement",
                revision: 1,
                hostServices: false,
                outsideSandbox: false,
              }),
            }
          : { revoked_at: new Date() }),
      })
      .execute();
  }
  const owe = (machine: string | null, tag: string) =>
    sql`INSERT INTO capybara.sandbox_operation_intents
      (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,input,epochs,provider,provider_version,
       deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at,instance_machine_id)
      VALUES (${randomUUID()},${orgId},${accountId},${id},0,'exec','hash','{}','{}','@owner','1',
       now(),now(),'revoked','exec',true,${tag},'{}','instance',now(),${machine})`.execute(raw);
  const tag = "11111111-1111-7111-8111-111111111110";
  await owe(old, tag);
  await owe(journalOnly, "11111111-1111-7111-8111-111111111111");
  const debt = { ...subject, tag, instance_id: "instance" };
  await db
    .insertInto("device_enrollment_debts")
    .values([
      {
        ...debt,
        id: "unattributed",
        machine_id: "00000000-0000-0000-0000-000000000000",
        epoch: "unattributed-at-cutover",
      },
      { ...debt, id: "detached", machine_id: old, epoch: "recorded" },
    ])
    .execute();
  const outstanding = async () =>
    (
      await db
        .selectFrom("sandbox_operation_intents")
        .select("instance_machine_id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", id)
        .where("owner_acknowledged_uncertain", "=", false)
        .orderBy("instance_machine_id")
        .execute()
    ).map((r) => r.instance_machine_id);
  const unknown = await get();
  expect(unknown).toMatchObject({
    retirement: { machineId: null },
    retirementGroup: {
      origin: "unknown-at-cutover",
      operations: 0,
      debts: 1,
      hasUnknownEpoch: true,
    },
  });
  expect((await post(unknown.retirement)).statusCode).toBe(201);
  expect(await outstanding()).toEqual([old, journalOnly]);
  expect((await post(unknown.retirement)).json().error.code).toBe("conflict");
  const stale = await get();
  expect(stale).toMatchObject({
    machineId: active,
    retirement: { machineId: old },
    retirementRequiresSignIn: false,
    retirementGroup: { origin: "enrollment", operations: 1, debts: 1, hasUnknownEpoch: false },
  });
  const extraTag = "11111111-1111-7111-8111-111111111112";
  await owe(old, extraTag);
  await db
    .insertInto("device_work_bindings")
    .values({
      ...subject,
      id: randomUUID(),
      machine_id: old,
      epoch: "unknown-at-cutover",
      tag: extraTag,
      instance_id: "instance",
      required_scope: "{}",
      status: "stopping",
    })
    .execute();
  expect((await post(stale.retirement)).json().error.code).toBe("conflict");
  expect(await outstanding()).toEqual([old, old, journalOnly]);
  const current = await get();
  expect(current.retirementGroup).toMatchObject({
    origin: "enrollment",
    operations: 2,
    hasUnknownEpoch: true,
  });
  const { token } = await apiTokensFor(db).createPersonal(accountId, { name: "retirement" });
  const request = {
    method: "POST" as const,
    url: route("retire-old-work"),
    payload: current.retirement,
  };
  expect((await admin(request)).statusCode).toBe(404);
  const denied = await kernel.http.inject({
    ...request,
    headers: { authorization: `Bearer ${token}` },
  });
  expect(denied.json().error.code).toBe("auth.session_required");
  expect((await post(current.retirement)).statusCode).toBe(201);
  expect(await outstanding()).toEqual([journalOnly]);
  expect((await post(current.retirement)).json().error.code).toBe("conflict");
  const next = await get();
  expect(next).toMatchObject({
    retirement: { machineId: journalOnly },
    retirementGroup: { origin: "enrollment", operations: 1, debts: 0, hasUnknownEpoch: true },
  });
  // A broken service on the replacement must not strand the independent journal.
  // A missing target, however, cannot be attributed by the service name alone.
  const placement = randomUUID();
  const service = { org_id: orgId, device_id: id, extension: "test", service: "worker" };
  await db
    .insertInto("device_service_placements")
    .values({
      ...service,
      account_id: accountId,
      machine_id: active,
      epoch: "replacement",
      digest: "current",
      placement_id: placement,
      generation: 1,
      status: "ready",
      spec: "{}",
    })
    .execute();
  await db
    .insertInto("device_host_services")
    .values({
      ...service,
      placement_id: null,
      digest: "wrong",
      stop_owed_at: new Date(),
    })
    .execute();
  const target = db
    .updateTable("device_host_services")
    .where("org_id", "=", orgId)
    .where("device_id", "=", id);
  for (const missing of [null, randomUUID()]) {
    await target.set({ placement_id: missing }).execute();
    expect((await get()).retirementUnsupported).toBe(true);
    expect((await post(next.retirement)).json().error.code).toBe("device.retirement_unsupported");
    expect(await outstanding()).toEqual([journalOnly]);
  }
  await target.set({ placement_id: placement }).execute();
  const independent = await get();
  expect(independent.retirement).toEqual(next.retirement);
  expect(independent.retirementGroup.services).toBe(0);
  expect((await post(independent.retirement)).statusCode).toBe(201);
  expect(await outstanding()).toEqual([]);
  const blocked = await get();
  expect(blocked.retirementUnsupported).toBe(true);
  expect(blocked.retirement).toBeUndefined();
  expect((await post(independent.retirement)).json().error.code).toBe("conflict");
  expect((await post({ machineId: active, fence: randomUUID() })).json().error.code).toBe(
    "device.retirement_unsupported",
  );
  expect(
    await db
      .selectFrom("device_service_placements")
      .select(["machine_id", "status"])
      .where("org_id", "=", orgId)
      .where("placement_id", "=", placement)
      .executeTakeFirstOrThrow(),
  ).toEqual({ machine_id: active, status: "ready" });
  expect(
    await db
      .deleteFrom("device_host_services")
      .where("org_id", "=", orgId)
      .where("device_id", "=", id)
      .returning(["placement_id", "digest", "stop_owed_at"])
      .execute(),
  ).toEqual([{ placement_id: placement, digest: "wrong", stop_owed_at: expect.any(Date) }]);
  const recovered = await get();
  expect(recovered).toMatchObject({ machineId: active, ceiling: { epoch: "replacement" } });
  expect(recovered.retirement).toBeUndefined();
  expect(recovered.retirementUnsupported).toBeUndefined();
  const audits = await db
    .selectFrom("audit_events")
    .select(["actor_account_id", "detail"])
    .where("org_id", "=", orgId)
    .where("target", "=", id)
    .where("action", "=", "device.old_work_retired")
    .execute();
  expect(audits).toHaveLength(3);
  expect(audits).toContainEqual(
    expect.objectContaining({
      actor_account_id: accountId,
      detail: expect.objectContaining({
        machineId: old,
        outcome: "owner_acknowledged_uncertain",
        enrollmentDebts: [expect.objectContaining({ id: "detached", epoch: "recorded" })],
        bindings: [expect.objectContaining({ tag: extraTag, epoch: "unknown-at-cutover" })],
      }),
    }),
  );
  const rows = await db
    .selectFrom("sandbox_operation_intents")
    .select(["state", "outcome_unknown", "revoke_acknowledged", "owner_acknowledged_uncertain"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", id)
    .execute();
  expect(rows).toEqual(
    Array(3).fill({
      state: "revoked",
      outcome_unknown: true,
      revoke_acknowledged: false,
      owner_acknowledged_uncertain: true,
    }),
  );
  // No cutover evidence: a null target cannot be assigned to the active machine.
  await owe(null, "11111111-1111-7111-8111-111111111113");
  const unsupported = await get();
  expect(unsupported.retirementUnsupported).toBe(true);
  expect(unsupported.retirement).toBeUndefined();
  const refused = await post({ machineId: active, fence: randomUUID() });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error.code).toBe("device.retirement_unsupported");
  expect(await outstanding()).toEqual([null]);
});
