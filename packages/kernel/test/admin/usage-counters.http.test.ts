import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { UsageCountersService } from "../../src/admin/usage-counters.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { COUNTER_READ_TIMEOUT_MS } from "../../src/extensions/isolated/codecs/counter.js";
import {
  IsolatedLaneColdStart,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  enableExtensions,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { inTestOperationScope } from "../platform/operation-scope.js";

let pg: TestContainer;
let redis: TestContainer;
let pool: ReturnType<typeof createDb>;
let k: TestKernel;
let admin: Req;
let owner: Req;
let rootId: string;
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
  rootId = (
    await accounts.createLocal({
      login: "root",
      password: PW,
      displayName: "Root",
      superAdmin: true,
    })
  ).id;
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
    url: `/api/v1/admin/overview/usage-counters?orgId=${orgId}&tz=${encodeURIComponent(tz)}`,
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
  expect((await read(missing)).json()).toMatchObject({ sources: [], omittedSources: [] });
  expect((await read(a, owner)).statusCode).toBe(403);
  expect((await read("unknown-org")).statusCode).toBe(404);
});

it("limits the Platform operation to the conversation's organization", async () => {
  const op = k.app.get(PlatformOperations).get("admin.usage-counters");
  if (!op) throw new Error("The counter reporting operation is missing");
  expect(op.input.safeParse({ orgId: b, tz: "UTC" }).success).toBe(false);
  expect(op.input.safeParse({ organizationId: b, tz: "UTC" }).success).toBe(false);
  const ctx = {
    orgId: a,
    actorAccountId: rootId,
    agentId: randomUUID(),
    conversationId: randomUUID(),
    runId: randomUUID(),
    signal: new AbortController().signal,
  };
  await config(a, { count: 8, mode: "ok" });
  await config(b, { count: 54, mode: "ok" });
  const result = await inTestOperationScope(op, ctx, () =>
    op.run(op.input.parse({ tz: "UTC" }), ctx),
  );
  expect(result).toMatchObject({
    orgId: a,
    sources: [{ extension: provider, observations: [{ count: 9 }] }],
  });
});

it("names every source omitted by the provider limit", async () => {
  const orgId = await createOrg(owner, "Many counters");
  const names = Array.from({ length: 18 }, (_, i) => `counter-${String(i + 1).padStart(2, "0")}`);
  await enableExtensions(pool, orgId, ...names);
  const registry = k.app.get(ExtensionRegistry);
  const template = registry.list("counter").find((entry) => entry.plugin === provider);
  if (!template) throw new Error("The counter fixture is missing");
  const list = vi
    .spyOn(registry, "list")
    .mockReturnValue(names.toReversed().map((plugin) => ({ ...template, plugin, impl: {} })));
  try {
    const result = await read(orgId);
    expect(result.statusCode, result.body).toBe(200);
    const report = result.json<{ sources: { extension: string }[]; omittedSources: string[] }>();
    expect(report.sources.map(({ extension }) => extension)).toEqual(names.slice(0, 16));
    expect(report.omittedSources).toEqual(names.slice(16));
  } finally {
    list.mockRestore();
  }
});

it("diagnoses unconfigured, empty, malformed and slow sources", async () => {
  for (const [mode, status] of [
    ["empty", "empty"],
    ["unconfigured", "unavailable"],
    ["wrong-day", "invalid"],
    ["wrong-unit", "invalid"],
    ["conflict", "invalid"],
    ["unit-conflict", "invalid"],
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

it("drops only the failing source and logs it: the report and the other sources stand", async () => {
  const orgId = await createOrg(owner, "Resilient counters");
  const legacy = "fake-dep-provider";
  await enableExtensions(pool, orgId, provider, legacy);
  const registry = k.app.get(ExtensionRegistry);
  const entries = registry.list("counter");
  const real = entries.find((entry) => entry.plugin === provider);
  const other = entries.find((entry) => entry.plugin === legacy);
  if (!real || !other) throw new Error("The counter fixtures are missing");
  const warn = vi.spyOn(
    (k.app.get(UsageCountersService) as unknown as { log: { warn: (...a: unknown[]) => void } })
      .log,
    "warn",
  );
  const failing = (readUsageCounters: () => Promise<unknown>) =>
    vi.spyOn(registry, "list").mockReturnValue([real, { ...other, impl: { readUsageCounters } }]);
  try {
    for (const [fail, status] of [
      // an isolated adapter refuses an oversized or malformed reply as invalid
      [() => Promise.reject(new IsolatedRpcError("invalid")), "invalid"],
      [() => Promise.reject(new Error("provider down")), "unavailable"],
      [async () => Array.from({ length: 129 }, () => ({ day: "x" })), "invalid"],
    ] as const) {
      warn.mockClear();
      const list = failing(fail);
      try {
        const res = await read(orgId);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toMatchObject({
          sources: [
            { extension: legacy, status, observations: [] },
            { extension: provider, status: "ready" },
          ],
        });
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/^usage counter source (failed|returned invalid observations)/),
          expect.objectContaining({ orgId, extension: legacy }),
        );
        // never the provider's own message (it may carry what the provider read)
        expect(JSON.stringify(warn.mock.calls)).not.toContain("provider down");
      } finally {
        list.mockRestore();
      }
    }
  } finally {
    warn.mockRestore();
  }
});

it("logs an isolated source's closed code, a lane cold start and the elapsed time", async () => {
  const orgId = await createOrg(owner, "Isolated counter diagnostics");
  const legacy = "fake-dep-provider";
  await enableExtensions(pool, orgId, legacy);
  const registry = k.app.get(ExtensionRegistry);
  const other = registry.list("counter").find((entry) => entry.plugin === legacy);
  if (!other) throw new Error("The counter fixture is missing");
  const warn = vi.spyOn(
    (k.app.get(UsageCountersService) as unknown as { log: { warn: (...a: unknown[]) => void } })
      .log,
    "warn",
  );
  const isolated = (readUsageCounters: () => Promise<unknown>) =>
    vi
      .spyOn(registry, "list")
      .mockReturnValue([{ ...other, impl: markIsolatedPoint({ readUsageCounters }) }]);
  try {
    for (const [fail, fields] of [
      [
        () => Promise.reject(new IsolatedLaneColdStart()),
        { code: "deadline", reason: "lane_cold_start" },
      ],
      [() => Promise.reject(new IsolatedRpcError("refused")), { code: "refused" }],
      [() => Promise.reject(new Error("isolated source down")), { code: "other" }],
    ] as const) {
      warn.mockClear();
      const list = isolated(fail);
      try {
        const res = await read(orgId);
        expect(res.statusCode, res.body).toBe(200);
        expect(warn).toHaveBeenCalledWith(
          "usage counter source failed; it is left out",
          expect.objectContaining({ extension: legacy, ...fields, elapsedMs: expect.any(Number) }),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain("isolated source down");
      } finally {
        list.mockRestore();
      }
    }
  } finally {
    warn.mockRestore();
  }
});

// real timers: the source budget is an AbortSignal.timeout
it("keeps an isolated source ready while its lane starts (a cold lane, #1519)", async () => {
  const orgId = await createOrg(owner, "Cold counters");
  await enableExtensions(pool, orgId, provider);
  const registry = k.app.get(ExtensionRegistry);
  const real = registry.list("counter").find((entry) => entry.plugin === provider);
  if (!real) throw new Error("The counter fixture is missing");
  const inner = real.impl as {
    configured?: (...args: unknown[]) => unknown;
    readUsageCounters: (args: unknown) => Promise<unknown>;
  };
  // a lane start longer than the source's own limit (COUNTER_READ_TIMEOUT_MS)
  const laneStartMs = COUNTER_READ_TIMEOUT_MS + 500;
  /** The source behind a lane that takes `laneStartMs` to start on its first call. */
  const behindColdLane = (isolated: boolean) => {
    let lane: Promise<void> | undefined;
    const started = () => {
      lane ??= new Promise((resolve) => setTimeout(resolve, laneStartMs));
      return lane;
    };
    const impl = {
      ...(inner.configured && {
        configured: async (...args: unknown[]) => {
          await started();
          return inner.configured?.apply(inner, args);
        },
      }),
      readUsageCounters: async (args: unknown) => {
        await started();
        return inner.readUsageCounters(args);
      },
    };
    return isolated ? markIsolatedPoint(impl) : impl;
  };
  for (const [isolated, status] of [
    [true, "ready"],
    // the same wait from an in-process source is past its limit: the budget is what counts
    [false, "timed_out"],
  ] as const) {
    const list = vi
      .spyOn(registry, "list")
      .mockReturnValue([{ ...real, impl: behindColdLane(isolated) }]);
    try {
      const res = await read(orgId);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ sources: [{ extension: provider, status }] });
    } finally {
      list.mockRestore();
    }
  }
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
  for (const zone of ["Mars/Olympus", "+01:00", "−05:00"]) {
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
  expect(result.json()).toMatchObject({ orgId: b, sources: [], omittedSources: [] });
});
