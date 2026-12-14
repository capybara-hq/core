import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_USAGE_TIMINGS, type AdminUsageWeek } from "../../src/admin/usage.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor, orgsFor, settingsFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/**
 * `GET /api/v1/admin/overview/usage?tz=` (admin overview spec §5.2, §5.5, §11) on two replicas
 * sharing PG and Redis: the shape, a bad zone 400, non-super-admins 403, a timeout 503, and the
 * answer one replica computed served from the shared cache by the other.
 *
 * Two `startKernel` processes rather than `createDualReplicaHarness`: the harness builds kernels
 * through `startTestKernel`, which takes no seams, and the 503 case needs the
 * `ADMIN_USAGE_TIMINGS` statement-timeout seam on one replica.
 */

let pgc: TestContainer;
let rdc: TestContainer;
// biome-ignore lint/suspicious/noExplicitAny: test databases have no schema types
let raw: Kysely<any>;
let redis: Redis;
/** Default timings. */
let a: TestKernel;
/** A 300 ms statement timeout. */
let b: TestKernel;
let rootA: Req;
let rootB: Req;
let ownerReq: Req;
let serviceToken: string;
let conv: string;
let account: string;

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error: { code: string } }).error.code;

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const urls = { pg: pgc.url, redis: rdc.url };
  a = await startKernel(runConfig(urls, { roles: ["api"], extensions: [] }));
  b = await startKernel(runConfig(urls, { roles: ["api"], extensions: [] }), {
    overrides: [{ provide: ADMIN_USAGE_TIMINGS, useValue: { statementTimeoutMs: 300 } }],
  });
  raw = createDb(pgc.url, 3);
  redis = new Redis(rdc.url);
  const db = kernelDb(raw);
  const accounts = accountsFor(db);
  await accounts.createLocal({
    login: "root",
    password: PW,
    displayName: "Root",
    superAdmin: true,
  });
  const owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  const tokens = apiTokensFor(db);
  const org = await orgsFor(db, settingsFor(db), tokens).create({ name: "Owned" }, owner);
  serviceToken = (
    await tokens.createService(org.id, { name: "svc", role: "admin", createdBy: owner.id })
  ).token;
  rootA = await session(a, "root");
  // the same session cookie on the other replica (sessions live in PG / Redis)
  const jar = cookieJar();
  await asUser(
    b.http,
    jar,
  )({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login: "root", password: PW },
  });
  rootB = asUser(b.http, jar);
  ownerReq = await session(a, "owner");
  const seeded = await seedConversation(raw);
  conv = seeded.conversationId;
  account = seeded.accountId;
  await seedRun();
  const payload = {
    step: 1,
    provider: "fake",
    model: "m1",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  await sql`INSERT INTO capybara.conversation_events (conversation_id, org_id, seq, type, payload)
    VALUES (${conv}, ${seeded.orgId}, 1, 'usage', ${JSON.stringify(payload)}::jsonb)`.execute(raw);
});

afterAll(async () => {
  await a?.close();
  await b?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

let runSeq = 0;
async function seedRun(): Promise<void> {
  await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version, trigger_account_id)
    VALUES (${`run-${++runSeq}`}, ${conv}, 'completed', 1, ${account})`.execute(raw);
}

const usage = (req: Req, tz: string) =>
  req({ method: "GET", url: `/api/v1/admin/overview/usage?tz=${encodeURIComponent(tz)}` });

describe("GET /admin/overview/usage", () => {
  it("answers seven days, totals per org, served from the shared cache by the other replica", async () => {
    const res = await usage(rootA, "UTC");
    expect(res.statusCode, res.body).toBe(200);
    const week = res.json() as AdminUsageWeek;
    expect(Object.keys(week).sort()).toEqual(
      [
        "computedAt",
        "cost",
        "days",
        "from",
        "orgs",
        "otherOrgs",
        "retentionCoverage",
        "to",
        "tz",
      ].sort(),
    );
    expect(week.tz).toBe("UTC");
    expect(week.retentionCoverage).toEqual({
      usageIncompleteSince: null,
      runsIncompleteSince: null,
    });
    expect(week.days).toHaveLength(7);
    const today = week.days[6];
    expect(today).toMatchObject({ runs: 1, tokens: { input: 100, output: 20, embedding: 0 } });
    // no price for fake/m1: tokens without cost
    expect(today?.cost).toEqual({ amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 120 });
    expect(week.cost.historicalUnknownTokens).toBe(120);
    expect(week.orgs).toEqual([
      {
        orgId: expect.any(String),
        name: "O",
        runs: 1,
        tokens: 120,
        images: 0,
        cost: { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 120 },
      },
    ]);
    expect(week.otherOrgs).toEqual({
      count: 0,
      runs: 0,
      tokens: 0,
      images: 0,
      cost: { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 0 },
    });

    // a new run after the first read: the other replica answers from the cache, without it
    await seedRun();
    const other = await usage(rootB, "UTC");
    expect(other.statusCode, other.body).toBe(200);
    expect(other.json()).toEqual(week);
    const keys = await redis.keys("cache:admin-usage-snapshot:UTC:*");
    expect(keys).toHaveLength(1);
  });

  it("refuses missing, unknown and offset zones with validation_failed", async () => {
    for (const url of [
      "/api/v1/admin/overview/usage",
      "/api/v1/admin/overview/usage?tz=Mars%2FOlympus",
      "/api/v1/admin/overview/usage?tz=%2B01%3A00",
      "/api/v1/admin/overview/usage?tz=-05",
      "/api/v1/admin/overview/usage?tz=%E2%88%9205%3A00",
      "/api/v1/admin/overview/usage?tz=",
    ]) {
      const res = await rootA({ method: "GET", url });
      expect(res.statusCode, url).toBe(400);
      expect(errCode(res)).toBe("validation_failed");
    }
  });

  it("is for super admins only: an org owner and a service token get 403", async () => {
    const res = await usage(ownerReq, "UTC");
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("forbidden");
    const svc = await a.http.inject({
      method: "GET",
      url: "/api/v1/admin/overview/usage?tz=UTC",
      headers: { authorization: `Bearer ${serviceToken}` },
    });
    expect(svc.statusCode).toBe(403);
  });

  it("answers 503 admin.usage_unavailable when the aggregate runs past its timeout", async () => {
    // another session holds runs exclusively: replica b's runs query waits past its 300 ms
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const holder = raw.transaction().execute(async (trx) => {
      await sql`LOCK TABLE capybara.runs IN ACCESS EXCLUSIVE MODE`.execute(trx);
      locked();
      await held;
    });
    await isLocked;
    try {
      const res = await usage(rootB, "Europe/Paris");
      expect(res.statusCode, res.body).toBe(503);
      expect(errCode(res)).toBe("admin.usage_unavailable");
    } finally {
      release();
      await holder;
    }
    expect(await redis.keys("cache:admin-usage-snapshot:Europe/Paris:*")).toEqual([]);
    expect((await usage(rootA, "Europe/Paris")).statusCode).toBe(200);
  });
});

describe("GET /admin/overview/extension-usage", () => {
  let admin: Req;
  let member: Req;
  let ownOrg: string;
  let otherOrg: string;
  let empty: string;
  let deleted: string;
  const path = "/api/v1/admin/overview/extension-usage";
  const to = "2025-12-13T16:00:00.000Z";
  const from = "2025-12-12T16:00:00.000Z";
  const query = `to=${to}&page=1&size=20`;
  const read = (orgId: string, req = rootA, fields = query) =>
    req({ method: "GET", url: `${path}?orgId=${orgId}&${fields}` });

  beforeAll(async () => {
    const accounts = accountsFor(kernelDb(raw));
    const administrator = await accounts.createLocal({
      login: "usage-admin",
      displayName: "Usage Admin",
      password: PW,
    });
    const user = await accounts.createLocal({
      login: "usage-member",
      displayName: "Usage Member",
      password: PW,
    });
    admin = await session(a, "usage-admin");
    member = await session(a, "usage-member");
    ownOrg = await createOrg(rootA, "Usage A");
    otherOrg = await createOrg(ownerReq, "Usage B");
    empty = await createOrg(ownerReq, "Empty");
    deleted = await createOrg(ownerReq, "Deleted");
    await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id=${deleted}`.execute(raw);
    await sql`INSERT INTO capybara.memberships (org_id,account_id,role)
    VALUES (${otherOrg},${administrator.id},'admin'),(${otherOrg},${user.id},'member')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
    VALUES (${ownOrg},'alpha',${from},'invocations',11),(${otherOrg},'alpha',${from},'invocations',22),
    (${otherOrg},'alpha',${from},'broker.net',4),(${otherOrg},'alpha',${to},'invocations',99),
    (${deleted},'alpha',${from},'invocations',55)`.execute(raw);
    await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
    SELECT ${otherOrg},'fixture-'||i,'2025-12-13T15:00:00Z','stream_frames',i
    FROM generate_series(1,20) i`.execute(raw);
  });

  it("reads one explicit org, including a non-member org, without mixing pages", async () => {
    const [first, second, own] = await Promise.all([
      read(otherOrg),
      read(otherOrg, rootA, `to=${to}&page=2&size=20`),
      read(ownOrg),
    ]);
    for (const res of [first, second, own]) expect(res.statusCode, res.body).toBe(200);
    expect(first.json()).toMatchObject({ orgId: otherOrg, from, to, page: 1, size: 20, total: 21 });
    expect(first.json().items).toHaveLength(20);
    for (const row of first.json().items)
      expect(row).toMatchObject({ orgId: otherOrg, hour: "2025-12-13T15:00:00.000Z" });
    expect(second.json()).toEqual({
      orgId: otherOrg,
      from,
      to,
      page: 2,
      size: 20,
      total: 21,
      items: [
        {
          orgId: otherOrg,
          hour: from,
          plugin: "alpha",
          invocations: 22,
          brokerCallbacks: { net: 4 },
          busyLaneSeconds: 0,
          streamFrames: 0,
          netBytesOut: 0,
          netBytesIn: 0,
        },
      ],
    });
    expect(own.json()).toMatchObject({
      orgId: ownOrg,
      total: 1,
      items: [{ orgId: ownOrg, invocations: 11, brokerCallbacks: {} }],
    });
  });

  it("distinguishes missing records from a deleted or unknown organization", async () => {
    expect((await read(empty)).json()).toEqual({
      orgId: empty,
      from,
      to,
      page: 1,
      size: 20,
      total: 0,
      items: [],
    });
    for (const id of [deleted, "unknown"]) {
      const res = await read(id);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("org.not_found");
    }
  });

  it("requires a super admin even in the selected org", async () => {
    expect((await a.http.inject({ method: "GET", url: path })).statusCode).toBe(401);
    for (const actor of [ownerReq, admin, member])
      expect((await read(otherOrg, actor)).statusCode).toBe(403);
  });

  it("rejects ambiguous orgs, invalid UTC hours and unsafe or missing page fields", async () => {
    for (const fields of [
      query,
      `orgId=&${query}`,
      `orgId=${ownOrg}&orgId=${otherOrg}&${query}`,
      `orgId=${ownOrg}&${query}&page=2`,
      `orgId=${ownOrg}&${query}&plugin=x`,
      `orgId=${ownOrg}&to=${to}&size=20`,
      `orgId=${ownOrg}&to=${to}&page=1`,
      `orgId=${ownOrg}&page=1&size=20`,
      ...[
        "invalid",
        "2025-02-30T00:00:00Z",
        "2025-12-13T16:01:00Z",
        "2025-12-13T16:00:00.0001Z",
        "2025-12-13T16:00:00-01:00",
        "2999-01-01T00:00:00Z",
      ].map((end) => `orgId=${ownOrg}&to=${end}&page=1&size=20`),
      ...[
        "page=0x1&size=20",
        "page=1&size=2e1",
        "page=0&size=20",
        "page=1&size=21",
        "page=9007199254740991&size=100",
      ].map((p) => `orgId=${ownOrg}&to=${to}&${p}`),
    ])
      expect((await rootA({ method: "GET", url: `${path}?${fields}` })).statusCode, fields).toBe(
        400,
      );
  });

  it("returns a controlled timeout and reads fresh data once the lock clears", async () => {
    await raw.transaction().execute(async (tx) => {
      await sql`LOCK TABLE capybara.extension_usage IN ACCESS EXCLUSIVE MODE`.execute(tx);
      const res = await read(ownOrg, rootB);
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json().error.code).toBe("admin.usage_unavailable");
    });
    expect((await read(ownOrg, rootB)).statusCode).toBe(200);
  });

  it("keeps the exact total beyond the last page and reflects late groups on reread", async () => {
    const orgId = await createOrg(ownerReq, "Late usage");
    const pageTwo = () => read(orgId, rootA, `to=${to}&page=2&size=20`);
    await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
    SELECT ${orgId},'fixture-'||i,${from}::timestamptz,'invocations',i
    FROM generate_series(1,20) i`.execute(raw);
    const before = await pageTwo();
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json()).toEqual({ orgId, from, to, page: 2, size: 20, total: 20, items: [] });
    const hour = "2025-12-13T15:00:00.000Z";
    await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
    VALUES (${orgId},'late',${hour},'invocations',7),(${orgId},'late',${hour},'broker.net',3)`.execute(
      raw,
    );
    const after = await pageTwo();
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json()).toMatchObject({
      orgId,
      from,
      to,
      page: 2,
      size: 20,
      total: 21,
      items: [{ orgId, hour: from }],
    });
    const first = await read(orgId);
    expect(first.json()).toMatchObject({ orgId, from, to, page: 1, size: 20, total: 21 });
    expect(first.json().items[0]).toMatchObject({
      orgId,
      hour,
      plugin: "late",
      invocations: 7,
      brokerCallbacks: { net: 3 },
    });
  });
});
