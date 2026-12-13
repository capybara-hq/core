import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ADMIN_USAGE_TIMINGS } from "../../src/admin/usage.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let k: TestKernel;
let root: Req;
let owner: Req;
let admin: Req;
let member: Req;
let a: string;
let b: string;
let empty: string;
let deleted: string;
const path = "/api/v1/admin/overview/extension-usage";
const to = "2025-12-13T16:00:00.000Z";
const from = "2025-12-12T16:00:00.000Z";
const query = `to=${to}&page=1&size=20`;
const read = (orgId: string, req = root, fields = query) =>
  req({ method: "GET", url: `${path}?orgId=${orgId}&${fields}` });

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        roles: ["api"],
        extensions: [],
      },
    ),
    { overrides: [{ provide: ADMIN_USAGE_TIMINGS, useValue: { statementTimeoutMs: 500 } }] },
  );
  raw = createDb(pg.url, 3);
  const accounts = accountsFor(kernelDb(raw));
  const account = (login: string) =>
    accounts.createLocal({ login, displayName: login, password: PW, superAdmin: login === "root" });
  await account("root");
  await account("owner");
  const administrator = await account("administrator");
  const user = await account("member");
  root = await session(k, "root");
  owner = await session(k, "owner");
  admin = await session(k, "administrator");
  member = await session(k, "member");
  a = await createOrg(root, "Usage A");
  b = await createOrg(owner, "Usage B");
  empty = await createOrg(owner, "Empty");
  deleted = await createOrg(owner, "Deleted");
  await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id=${deleted}`.execute(raw);
  await sql`INSERT INTO capybara.memberships (org_id,account_id,role)
    VALUES (${b},${administrator.id},'admin'),(${b},${user.id},'member')`.execute(raw);
  await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
    VALUES (${a},'alpha',${from},'invocations',11),(${b},'alpha',${from},'invocations',22),
    (${b},'alpha',${from},'broker.net',4),(${b},'alpha',${to},'invocations',99),
    (${deleted},'alpha',${from},'invocations',55)`.execute(raw);
  await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
    SELECT ${b},'fixture-'||i,'2025-12-13T15:00:00Z','stream_frames',i
    FROM generate_series(1,20) i`.execute(raw);
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

it("reads one explicit org, including a non-member org, without mixing pages", async () => {
  const [first, second, own] = await Promise.all([
    read(b),
    read(b, root, `to=${to}&page=2&size=20`),
    read(a),
  ]);
  for (const res of [first, second, own]) expect(res.statusCode, res.body).toBe(200);
  expect(first.json()).toMatchObject({ orgId: b, from, to, page: 1, size: 20, total: 21 });
  expect(first.json().items).toHaveLength(20);
  for (const row of first.json().items)
    expect(row).toMatchObject({ orgId: b, hour: "2025-12-13T15:00:00.000Z" });
  expect(second.json()).toEqual({
    orgId: b,
    from,
    to,
    page: 2,
    size: 20,
    total: 21,
    items: [
      {
        orgId: b,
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
    orgId: a,
    total: 1,
    items: [{ orgId: a, invocations: 11, brokerCallbacks: {} }],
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
  expect((await k.http.inject({ method: "GET", url: path })).statusCode).toBe(401);
  for (const actor of [owner, admin, member]) expect((await read(b, actor)).statusCode).toBe(403);
});

it("rejects ambiguous orgs, invalid UTC hours and unsafe or missing page fields", async () => {
  for (const fields of [
    query,
    `orgId=&${query}`,
    `orgId=${a}&orgId=${b}&${query}`,
    `orgId=${a}&${query}&page=2`,
    `orgId=${a}&${query}&plugin=x`,
    `orgId=${a}&to=${to}&size=20`,
    `orgId=${a}&to=${to}&page=1`,
    `orgId=${a}&page=1&size=20`,
    ...[
      "invalid",
      "2025-02-30T00:00:00Z",
      "2025-12-13T16:01:00Z",
      "2025-12-13T16:00:00.0001Z",
      "2025-12-13T16:00:00-01:00",
      "2999-01-01T00:00:00Z",
    ].map((end) => `orgId=${a}&to=${end}&page=1&size=20`),
    ...[
      "page=0x1&size=20",
      "page=1&size=2e1",
      "page=0&size=20",
      "page=1&size=21",
      "page=9007199254740991&size=100",
    ].map((p) => `orgId=${a}&to=${to}&${p}`),
  ])
    expect((await root({ method: "GET", url: `${path}?${fields}` })).statusCode, fields).toBe(400);
});

it("returns a controlled timeout and reads fresh data once the lock clears", async () => {
  await raw.transaction().execute(async (tx) => {
    await sql`LOCK TABLE capybara.extension_usage IN ACCESS EXCLUSIVE MODE`.execute(tx);
    const res = await read(a);
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json().error.code).toBe("admin.usage_unavailable");
  });
  expect((await read(a)).statusCode).toBe(200);
});
