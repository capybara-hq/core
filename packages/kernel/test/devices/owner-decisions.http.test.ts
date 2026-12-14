import { randomUUID } from "node:crypto";
import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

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
      declarations: {
        owner: true,
        outsideSandbox: true,
        privateHosts: true,
        hostServices: true,
        egressAllowlist: false,
      },
    } as DeviceProvider,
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
    expectedRevision: 0,
    kinds: ["private-host"],
    hosts: ["db.test:5432"],
    expiresAt: Date.now() + 600000,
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
  expect(
    (await owner({ method: "POST", url: url(path), payload: { ...consent, initiator: "person" } }))
      .statusCode,
  ).toBe(400);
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
it("checks the task owner and revision and serializes competing renewals", async () => {
  const post = (payload: object) => owner({ method: "POST", url: url("delegations"), payload });
  expect((await post(await task(adminId))).statusCode).toBe(404);
  const payload = await task(accountId);
  expect((await post({ ...payload, taskUpdatedAt: new Date(0).toISOString() })).statusCode).toBe(
    409,
  );
  const accepted = await post(payload);
  expect(accepted.statusCode, accepted.body).toBe(201);
  const {
    delegation: { id },
  } = accepted.json();
  const renew = { ...payload, expectedRevision: 1, expiresAt: payload.expiresAt + 1000 };
  const results = await Promise.all([post(renew), post(renew)]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  expect(results.find((r) => r.statusCode === 201)?.json()).toMatchObject({
    delegation: { id, revision: 2 },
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
  expect((await post(payload)).statusCode).toBe(409);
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
it("retirement requires a matching owner and outstanding fence, makes no claim of delivery and invalidates the credential", async () => {
  const fence = randomUUID();
  await db
    .updateTable("device_machines")
    .set({ legacy_settlement_fence: fence, legacy_settlement_boot_id: randomUUID() })
    .where("id", "=", machineId)
    .execute();
  const req = {
    method: "POST" as const,
    url: url("retire-old-work"),
    payload: { machineId, fence },
  };
  expect((await owner({ method: "GET", url: url("machine-consents") })).json()).toMatchObject({
    retirement: { machineId, fence },
    ceiling: null,
  });
  expect((await admin(req)).statusCode).toBe(404);
  expect((await owner({ ...req, payload: { machineId, fence: randomUUID() } })).statusCode).toBe(
    409,
  );
  const retired = await owner(req);
  expect(retired.statusCode, retired.body).toBe(201);
  expect(retired.json()).toEqual({ outcome: "owner_acknowledged_uncertain" });
  expect((await owner(req)).statusCode).toBe(409);
  const row = await db
    .selectFrom("device_machines")
    .selectAll()
    .where("id", "=", machineId)
    .executeTakeFirstOrThrow();
  expect(row.revoked_at).toBeTruthy();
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
});
