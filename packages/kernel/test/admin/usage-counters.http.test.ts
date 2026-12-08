import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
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
let pool: ReturnType<typeof createDb>;
let k: TestKernel;
let admin: Req;
let owner: Req;
let a: string;
let b: string;
let missing: string;
const provider = "isolation-load-counter";

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  pool = createDb(pg.url, 2);
  k = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        roles: ["api"],
        extensionConfig: { [provider]: { count: 1, mode: "ok" } },
        extensions: [fakeExtensionEntry(provider), fakeExtensionEntry("fake-dep-provider")],
      },
    ),
  );
  expect(
    k.app
      .get(ExtensionRegistry)
      .list("counter")
      .map((entry) => entry.plugin),
  ).toContain(provider);
  const accounts = accountsFor(kernelDb(pool));
  await accounts.createLocal({
    login: "root",
    password: PW,
    displayName: "Root",
    superAdmin: true,
  });
  await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  admin = await session(k, "root");
  owner = await session(k, "owner");
  a = await createOrg(owner, "Counter A");
  b = await createOrg(owner, "Counter B");
  missing = await createOrg(owner, "No counter");
  for (const org of [a, b]) {
    const res = await owner({
      method: "PUT",
      url: `/api/v1/orgs/${org}/extensions/${provider}`,
      payload: { enabled: true },
    });
    expect(res.statusCode, res.body).toBe(200);
  }
});

afterAll(async () => {
  await k?.close();
  await pool?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function config(org: string, values: Record<string, unknown>) {
  const res = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${org}/extensions/${provider}/overrides`,
    payload: { values },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function read(orgId: string, req = admin, tz = "UTC") {
  return req({
    method: "GET",
    url: `/api/v1/admin/overview/usage-counters?organizationId=${orgId}&tz=${encodeURIComponent(tz)}`,
  });
}

it("uses only the selected org's config and deduplicates observations without inferring zeros", async () => {
  await config(a, { count: 8 });
  await config(b, { count: 54 });
  for (const [org, count] of [
    [a, 9],
    [b, 55],
  ] as const) {
    const res = await read(org);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      orgId: org,
      days: expect.any(Array),
      sources: [
        {
          extension: provider,
          status: "ready",
          observations: [{ metric: "messages", unit: "count", count }],
        },
      ],
    });
    expect(res.json()).not.toHaveProperty("cost");
  }
  expect((await read(missing)).json()).toMatchObject({ sources: [], truncated: false });
  expect((await read(a, owner)).statusCode).toBe(403);
  expect((await read("unknown-org")).statusCode).toBe(404);
});

it("diagnoses unconfigured, empty, malformed and slow sources", async () => {
  for (const [mode, status] of [
    ["empty", "empty"],
    ["unconfigured", "unavailable"],
    ["wrong-day", "invalid"],
    ["wrong-unit", "invalid"],
    ["conflict", "invalid"],
    ["oversized", "invalid"],
    ["timeout", "timed_out"],
  ]) {
    await config(a, { mode });
    const res = await read(a);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      sources: [{ extension: provider, status, observations: [] }],
    });
  }
});

it("leaves an existing trusted counter without reporting as an unsupported source", async () => {
  const legacy = "fake-dep-provider";
  const enabled = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${missing}/extensions/${legacy}`,
    payload: { enabled: true },
  });
  expect(enabled.statusCode, enabled.body).toBe(200);

  const result = await read(missing);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toMatchObject({
    sources: [{ extension: legacy, status: "unsupported", observations: [] }],
  });
});

it("passes seven contiguous days in the requested reporting zone", async () => {
  const zone = "America/New_York";
  const response = await read(b, admin, zone);
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json<{
    tz: string;
    days: { day: string; from: string; to: string }[];
  }>();
  const localDay = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  expect(body.tz).toBe(zone);
  expect(body.days).toHaveLength(7);
  for (const [index, day] of body.days.entries()) {
    expect(day.day).toBe(localDay.format(new Date(day.from)));
    expect(Date.parse(day.to)).toBeGreaterThan(Date.parse(day.from));
    if (index > 0) expect(day.from).toBe(body.days[index - 1]?.to);
  }
});

it("rejects unrecognized zones and offsets before calling any source", async () => {
  for (const zone of ["Mars/Olympus", "+01:00"]) {
    const response = await read(b, admin, zone);
    expect(response.statusCode, zone).toBe(400);
  }
});

it("omits a source when the selected org switches the extension off", async () => {
  const response = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${b}/extensions/${provider}`,
    payload: { enabled: false },
  });
  expect(response.statusCode, response.body).toBe(200);

  const result = await read(b);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toMatchObject({ orgId: b, sources: [], truncated: false });
});
