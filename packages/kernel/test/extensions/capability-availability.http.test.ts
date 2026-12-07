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
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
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
const webRow = (enabled: boolean) => ({
  providers: [{ point: "web-search", extension: "fake-web", enabled, effective: enabled }],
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
let adminId: string;
let ownerId: string;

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
  const admin = await accounts.createLocal({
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
  adminId = admin.id;
  ownerId = account.id;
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
});

afterAll(async () => {
  await kernel?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

it("scopes reads and writes to the acting org and rejects member or platform scope escape", async () => {
  for (const [req, orgId] of [
    [owner, org],
    [other, otherOrg],
  ] as const) {
    await ok(req, "PUT", `/api/v1/orgs/${orgId}/extensions/fake-context`, { enabled: true });
  }
  await set(owner, orgPolicy(org), "context", "fake-context", false);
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
  expect(
    await withOrgScope(otherOrg, () => availability.orgAllows(otherOrg, "context", "fake-context")),
  ).toBe(true);
  const denied = await member({
    method: "PUT",
    url: `${orgPolicy(org)}/context/fake-context`,
    payload: { enabled: true },
  });
  expect(denied.statusCode).toBe(403);
  expect(
    await withOrgScope(org, () => availability.orgAllows(org, "context", "fake-context")),
  ).toBe(false);
  const elevate = await owner({
    method: "PUT",
    url: `${platform}/web-search/fake-web`,
    payload: { enabled: false },
  });
  expect(elevate.statusCode).toBe(403);
  expect(await ok(superAdmin, "GET", `${platform}/web-search`)).toEqual(webRow(true));
});

it("retains both writes when disabling different points on the same extension concurrently", async () => {
  const points = ["web-search", "web-fetch"] as const;
  await Promise.all(points.map((point) => set(superAdmin, platform, point, "fake-web", false)));
  for (const point of points) {
    expect(await ok(superAdmin, "GET", `${platform}/${point}`)).toEqual({
      providers: [{ point, extension: "fake-web", enabled: false, effective: false }],
    });
    await set(superAdmin, platform, point, "fake-web", true);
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

it("rejects personal access tokens on both availability writes", async () => {
  const tokens = kernel.app.get(ApiTokenService);
  for (const [id, url] of [
    [adminId, `${platform}/web-search/fake-web`],
    [ownerId, `${orgPolicy(org)}/context/fake-context`],
  ] as const) {
    const { token } = await tokens.createPersonal(id, { name: "policy-cli" });
    const res = await kernel.http.inject({
      method: "PUT",
      url,
      headers: { authorization: `Bearer ${token}` },
      payload: { enabled: false },
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: "auth.session_required" } });
  }
});

it("hides a stopped platform parent and restores its saved preference", async () => {
  await set(superAdmin, platform, "web-search", "fake-web", false);
  const registry = kernel.app.get(ExtensionRegistry);
  const instance = registry.deactivate("fake-web");
  if (instance === undefined) throw new Error("fake-web must be active");
  try {
    expect(await ok(superAdmin, "GET", `${platform}/web-search`)).toEqual({ providers: [] });
    const stopped = await superAdmin({
      method: "PUT",
      url: `${platform}/web-search/fake-web`,
      payload: { enabled: true },
    });
    expect(stopped.statusCode, stopped.body).toBe(400);
    expect(stopped.json().error.message).toMatch(/not registered on this deployment/);
  } finally {
    registry.activate(instance);
  }
  expect(await ok(superAdmin, "GET", `${platform}/web-search`)).toEqual(webRow(false));
  await set(superAdmin, platform, "web-search", "fake-web", true);
});

it("distinguishes an unknown extension from a provider of a different point", async () => {
  const change = (ext: string) =>
    superAdmin({
      method: "PUT",
      url: `${platform}/web-search/${ext}`,
      payload: { enabled: false },
    });
  const unknown = await change("unknown-extension");
  expect(unknown.statusCode, unknown.body).toBe(404);
  expect(unknown.json()).toMatchObject({ error: { code: "extension.not_found" } });
  const wrongPoint = await change("fake-context");
  expect(wrongPoint.statusCode, wrongPoint.body).toBe(400);
  expect(wrongPoint.json().error.message).toMatch(/does not provide web-search/);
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

it("rolls back the stored preference and audit when queuing the after-commit hint fails", async () => {
  expect(await ok(superAdmin, "GET", `${platform}/web-search`)).toEqual(webRow(true));
  const db = kernelDb(raw);
  const auditRows = () =>
    db.selectFrom("audit_events").select("id").where("org_id", "is", null).execute();
  const before = await auditRows();
  const hints = kernel.app.get(InvalidationHints);
  const enqueue = hints.publishAfterCommit.bind(hints);
  const publish = vi.spyOn(hints, "publish");
  const add = vi.spyOn(hints, "publishAfterCommit").mockImplementationOnce((topics, hint) => {
    enqueue(topics, hint);
    throw new Error("Fail after queuing the hint");
  });
  try {
    const res = await superAdmin({
      method: "PUT",
      url: `${platform}/web-search/fake-web`,
      payload: { enabled: false },
    });
    expect(res.statusCode, res.body).toBe(500);
    expect(add).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    add.mockRestore();
    publish.mockRestore();
  }
  expect(await ok(superAdmin, "GET", `${platform}/web-search`)).toEqual(webRow(true));
  expect(await auditRows()).toEqual(before);
});

it("requires a browser session to save a platform default", async () => {
  const { token } = await kernel.app.get(ApiTokenService).createPersonal(adminId, {
    name: "web-default-cli",
  });
  const res = await kernel.http.inject({
    method: "PUT",
    url: "/api/v1/admin/extension-points/web-search/default",
    headers: { authorization: `Bearer ${token}` },
    payload: { extension: "fake-web" },
  });
  expect(res.statusCode, res.body).toBe(403);
  expect(res.json()).toMatchObject({ error: { code: "auth.session_required" } });
});

it("keeps paused platform defaults diagnostic only and restores them on re-enable", async () => {
  const path = "/api/v1/admin/extension-points";
  const save = (extension: string | null) =>
    superAdmin({ method: "PUT", url: `${path}/web-search/default`, payload: { extension } });
  expect((await save("fake-web")).statusCode).toBe(204);
  try {
    await set(superAdmin, platform, "web-search", "fake-web", false);
    expect((await ok(superAdmin, "GET", path)).points).toContainEqual({
      point: "web-search",
      candidates: [],
      default: "fake-web",
      effective: null,
    });
    await set(superAdmin, platform, "web-search", "fake-web", true);
    expect((await ok(superAdmin, "GET", path)).points).toContainEqual({
      point: "web-search",
      candidates: ["fake-web"],
      default: "fake-web",
      effective: "fake-web",
    });
    expect((await owner({ method: "GET", url: path })).statusCode).toBe(403);
  } finally {
    await set(superAdmin, platform, "web-search", "fake-web", true);
    expect((await save(null)).statusCode).toBe(204);
  }
});
