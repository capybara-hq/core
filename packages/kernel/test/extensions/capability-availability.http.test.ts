import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { CapabilityAvailability } from "../../src/extensions/capability-availability.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

const platform = "/api/v1/admin/capability-availability";
const orgPolicy = (org: string) => `/api/v1/orgs/${org}/capability-availability`;
const contextRow = (enabled: boolean, effective = enabled) => ({
  providers: [{ point: "context", extension: "fake-context", enabled, effective }],
});

let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let kernel: TestKernel;
let superAdmin: Req;
let owner: Req;
let other: Req;
let member: Req;
let org: string;
let otherOrg: string;

async function ok(req: Req, method: "GET" | "PUT", url: string, payload?: Record<string, unknown>) {
  const res = await req({ method, url, ...(payload === undefined ? {} : { payload }) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

const set = (req: Req, base: string, point: string, extension: string, enabled: boolean) =>
  ok(req, "PUT", `${base}/${point}/${extension}`, { enabled });

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 3);
  const db = kernelDb(raw);
  kernel = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        roles: ["api"],
        extensions: [fakeExtensionEntry("fake-context"), fakeExtensionEntry("fake-web")],
        extensionConfig: { "fake-web": { token: "test-config" } },
      },
    ),
  );
  const accounts = accountsFor(db);
  await accounts.createLocal({
    login: "policy-admin",
    password: PW,
    displayName: "Platform",
    superAdmin: true,
  });
  const account = await accounts.createLocal({
    login: "policy-owner",
    password: PW,
    displayName: "Owner",
  });
  await accounts.createLocal({ login: "policy-other", password: PW, displayName: "Other" });
  const reader = await accounts.createLocal({
    login: "policy-member",
    password: PW,
    displayName: "Member",
  });
  [superAdmin, owner, other] = (await Promise.all(
    ["policy-admin", "policy-owner", "policy-other"].map((login) => session(kernel, login)),
  )) as [Req, Req, Req];
  org = await createOrg(owner, "Policy One");
  otherOrg = await createOrg(other, "Policy Two");
  await testMembers(db).add(org, reader.id, "member", account.id);
  member = await session(kernel, "policy-member");
  for (const [req, id] of [
    [owner, org],
    [other, otherOrg],
  ] as const) {
    await ok(req, "PUT", `/api/v1/orgs/${id}/extensions/fake-context`, { enabled: true });
  }
});

afterAll(async () => {
  await kernel?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

it("scopes reads and writes to the acting org and rejects member or platform scope escape", async () => {
  await set(owner, orgPolicy(org), "context", "fake-context", false);
  expect(await ok(owner, "GET", `${orgPolicy(org)}/context`)).toEqual(contextRow(false));
  expect(await ok(other, "GET", `${orgPolicy(otherOrg)}/context`)).toEqual(contextRow(true));
  const availability = kernel.app.get(CapabilityAvailability);
  expect(
    await withOrgScope(otherOrg, () => availability.orgAllows(org, "context", "fake-context")),
  ).toBe(false);
  expect(
    await withOrgScope(otherOrg, () => availability.orgAllows(otherOrg, "context", "fake-context")),
  ).toBe(true);

  for (const method of ["GET", "PUT"] as const) {
    const write = method === "PUT";
    const res = await owner({
      method,
      url: `${orgPolicy(otherOrg)}/context${write ? "/fake-context" : ""}`,
      ...(write ? { payload: { enabled: false } } : {}),
    });
    expect(res.statusCode).toBe(404);
  }
  const denied = await member({
    method: "PUT",
    url: `${orgPolicy(org)}/context/fake-context`,
    payload: { enabled: true },
  });
  expect(denied.statusCode).toBe(403);
  const elevate = await owner({
    method: "PUT",
    url: `${platform}/context/fake-context`,
    payload: { enabled: false },
  });
  expect(elevate.statusCode).toBe(403);
  expect(await ok(superAdmin, "GET", `${platform}/context`)).toEqual(contextRow(true));
  await set(owner, orgPolicy(org), "context", "fake-context", true);
});

it("retains both writes when disabling different points on the same extension concurrently", async () => {
  const points = ["web-search", "web-fetch"] as const;
  await Promise.all(points.map((point) => set(superAdmin, platform, point, "fake-web", false)));
  for (const point of points) {
    expect(await ok(superAdmin, "GET", `${platform}/${point}`)).toEqual({
      providers: [{ point, extension: "fake-web", enabled: false, effective: false }],
    });
  }
});

it("rejects a point without an independent control, a missing registration and a forged body", async () => {
  for (const [base, point, extension, payload] of [
    [platform, "connector", "fake-context", { enabled: false }],
    [platform, "web-search", "fake-context", { enabled: false }],
    [orgPolicy(org), "context", "fake-context", { enabled: false, orgId: otherOrg }],
    [orgPolicy(org), "web-search", "fake-web", { enabled: false }],
  ] as const) {
    const res = await (base === platform ? superAdmin : owner)({
      method: "PUT",
      url: `${base}/${point}/${extension}`,
      payload,
    });
    expect(res.statusCode, res.body).toBe(400);
  }
});

it("hides a stopped parent and restores its saved provider preference", async () => {
  const extensions = `/api/v1/orgs/${org}/extensions/fake-context`;
  await set(owner, orgPolicy(org), "context", "fake-context", false);
  await ok(owner, "PUT", extensions, { enabled: false });
  expect(await ok(owner, "GET", `${orgPolicy(org)}/context`)).toEqual({ providers: [] });
  await ok(owner, "PUT", extensions, { enabled: true });
  expect(await ok(owner, "GET", `${orgPolicy(org)}/context`)).toEqual(contextRow(false));
  await set(owner, orgPolicy(org), "context", "fake-context", true);

  await set(superAdmin, platform, "context", "fake-context", false);
  expect(await ok(owner, "GET", `${orgPolicy(org)}/context`)).toEqual(contextRow(true, false));
  await set(superAdmin, platform, "context", "fake-context", true);
  expect(await ok(owner, "GET", `${orgPolicy(org)}/context`)).toEqual(contextRow(true));
});

it("preserves the existing child default when a platform provider preference changes", async () => {
  const prefix = `/api/v1/orgs/${org}`;
  await ok(owner, "PUT", `${prefix}/extensions/fake-web`, { enabled: true });
  const write = await owner({
    method: "PUT",
    url: `${prefix}/extension-points/web-search/default`,
    payload: { extension: "fake-web" },
  });
  expect(write.statusCode, write.body).toBe(204);
  await set(superAdmin, platform, "web-search", "fake-web", false);
  await set(superAdmin, platform, "web-search", "fake-web", true);
  const view = await ok(owner, "GET", `${prefix}/extension-points`);
  expect(view).toMatchObject({
    points: expect.arrayContaining([
      expect.objectContaining({ point: "web-search", default: "fake-web" }),
    ]),
  });
});

it("rolls back the stored preference and audit when recording owed work fails", async () => {
  expect(await ok(owner, "GET", `${orgPolicy(org)}/context`)).toEqual(contextRow(true));
  const db = kernelDb(raw);
  const auditRows = () =>
    db.selectFrom("audit_events").select("id").where("org_id", "=", org).execute();
  const before = await auditRows();
  const outbox = kernel.app.get(OutboxService);
  const writeOutbox = outbox.add.bind(outbox);
  let jobId: string | undefined;
  const add = vi.spyOn(outbox, "add").mockImplementationOnce(async (job) => {
    jobId = job.jobId;
    await writeOutbox(job);
    throw new Error("Fail after recording work");
  });
  try {
    const res = await owner({
      method: "PUT",
      url: `${orgPolicy(org)}/context/fake-context`,
      payload: { enabled: false },
    });
    expect(res.statusCode, res.body).toBe(500);
    expect(add).toHaveBeenCalledOnce();
  } finally {
    add.mockRestore();
  }
  expect(await ok(owner, "GET", `${orgPolicy(org)}/context`)).toEqual(contextRow(true));
  expect(await auditRows()).toEqual(before);
  expect(jobId).toBeDefined();
  expect(
    await db
      .selectFrom("outbox")
      .select("id")
      .where("org_id", "=", org)
      .where("job_id", "=", jobId ?? "")
      .execute(),
  ).toEqual([]);
});
