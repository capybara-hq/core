import { randomUUID } from "node:crypto";
import type { ModelRequest } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { waitWithin } from "../../src/infra/close-within.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import {
  METRICS_SAMPLE_INTERVAL_MS,
  OperationalMetricsSampler,
} from "../../src/infra/metrics/operational-metrics.js";
import { intervalTick, LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { ScheduledRuns } from "../../src/infra/schedule/scheduled-runs.js";
import { REDIS } from "../../src/infra/tokens.js";
import { createLogger } from "../../src/log.js";
import { type BoundProvider, prepareModelStream } from "../../src/runtime/providers.js";
import { RunFinish } from "../../src/runtime/run-finish.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { gate, PW, runConfig, session, startKernel, type TestKernel } from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let a: TestKernel;
let b: TestKernel;
class InMemoryReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}
const reader = new InMemoryReader();
const meterProvider = new MeterProvider({ readers: [reader] });
const logLines: Record<string, unknown>[] = [];
const log = createLogger("warn", { write: (line) => logLines.push(JSON.parse(line)) });

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 2);
  expect(metrics.setGlobalMeterProvider(meterProvider)).toBe(true);
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    {
      roles: ["api", "worker"],
      http: {
        port: 0,
        principalRequestsPerMinute: 2,
        anonymousRequestsPerMinute: 1,
        trustProxy: ["127.0.0.1"],
      },
    },
  );
  a = await startKernel(config, { logger: log });
  b = await startKernel(config);
});

afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await meterProvider.shutdown();
  metrics.disable();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

const get = (k: TestKernel, url: string, token: string) =>
  k.http.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });

it("shares one account quota across a session, a PAT, two routes and two replicas", async () => {
  const db = kernelDb(raw);
  const actor = await accountsFor(db).createLocal({
    login: "throttle-owner",
    password: PW,
    displayName: "Owner",
  });
  const req = await session(a, "throttle-owner");
  const { token } = await apiTokensFor(db).createPersonal(actor.id, { name: "test" });
  expect((await req({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
  expect((await get(b, "/api/v1/orgs", token)).statusCode).toBe(200);
  const blocked = await get(b, "/api/v1/me", token);
  expect(blocked.statusCode).toBe(429);
  expect(blocked.json()).toMatchObject({ error: { code: "rate_limited" } });
  expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  expect(Number(blocked.headers["retry-after"])).toBeLessThanOrEqual(60);
});

it("keeps service token quotas independent within the same org", async () => {
  const { orgId, accountId } = await seedConversation(raw);
  const tokens = apiTokensFor(kernelDb(raw));
  const one = await tokens.createService(orgId, {
    name: "one",
    role: "member",
    createdBy: accountId,
  });
  const two = await tokens.createService(orgId, {
    name: "two",
    role: "member",
    createdBy: accountId,
  });
  const url = `/api/v1/orgs/${orgId}`;
  expect((await get(a, url, one.token)).statusCode).toBe(200);
  expect((await get(b, url, one.token)).statusCode).toBe(200);
  expect((await get(a, url, one.token)).statusCode).toBe(429);
  expect((await get(a, url, two.token)).statusCode).toBe(200);
});

it("counts the client IP from trusted proxies and ignores untrusted forwarded addresses", async () => {
  const request = (
    k: TestKernel,
    remoteAddress: string,
    forwarded: string,
    url = "/api/v1/auth/sources",
  ) =>
    k.http.inject({ method: "GET", url, remoteAddress, headers: { "x-forwarded-for": forwarded } });
  expect((await request(a, "127.0.0.1", "198.51.100.7")).statusCode).toBe(200);
  expect((await request(b, "127.0.0.1", "198.51.100.7")).statusCode).toBe(429);
  expect((await request(b, "127.0.0.1", "198.51.100.8")).statusCode).toBe(200);
  expect((await request(a, "192.0.2.5", "198.51.100.9")).statusCode).toBe(200);
  expect((await request(b, "192.0.2.5", "198.51.100.10")).statusCode).toBe(429);
  expect((await request(a, "192.0.2.5", "198.51.100.9", "/healthz")).statusCode).toBe(200);
});

async function instruments() {
  const { resourceMetrics, errors } = await reader.collect();
  expect(errors).toEqual([]);
  return new Map(
    resourceMetrics.scopeMetrics
      .filter(({ scope }) => scope.name === "capybara.kernel")
      .flatMap(({ metrics }) => metrics.map((metric) => [metric.descriptor.name, metric] as const)),
  );
}

it("fails open promptly on Redis errors, meters each decision and logs one outage warning", async () => {
  const getThrottle = async () => (await instruments()).get("capybara.http.throttle");
  const before = await getThrottle();
  const count = (metric: Awaited<ReturnType<typeof getThrottle>>, outcome: string) =>
    Number(
      metric?.dataPoints.find(
        ({ attributes }) => attributes.policy === "default" && attributes.outcome === outcome,
      )?.value ?? 0,
    );
  const request = () =>
    a.http.inject({
      method: "GET",
      url: "/api/v1/auth/sources",
      remoteAddress: "192.0.2.40",
    });
  expect((await request()).statusCode).toBe(200);
  expect((await request()).statusCode).toBe(429);

  const redis = a.app.get<Redis>(REDIS);
  const evalScript = redis.eval.bind(redis);
  const logStart = logLines.length;
  let attempts = 0;
  const fault = vi.spyOn(redis, "eval").mockImplementation((script, keys, ...args) => {
    if (!String(args[0]).endsWith(":api-default")) return evalScript(script, keys, ...args);
    attempts++;
    return attempts === 1 ? new Promise(() => {}) : Promise.reject(new Error("Redis unavailable"));
  });
  try {
    const hung = request();
    expect(await waitWithin(hung, 2000)).toBe(true);
    expect((await hung).statusCode).toBe(200);
    expect((await request()).statusCode).toBe(200);
    expect(attempts).toBe(2);

    const metric = await getThrottle();
    expect(metric?.descriptor.unit).toBe("{decision}");
    expect(count(metric, "allowed") - count(before, "allowed")).toBe(1);
    expect(count(metric, "limited") - count(before, "limited")).toBe(1);
    expect(count(metric, "unavailable") - count(before, "unavailable")).toBe(2);
    expect(logLines.slice(logStart).filter((line) => line.policy === "default")).toEqual([
      expect.objectContaining({
        msg: "throttler storage unavailable, request allowed (fail-open)",
        throttler: "api-default",
        err: expect.objectContaining({ message: "Default API quota Redis request timed out" }),
      }),
    ]);
  } finally {
    fault.mockRestore();
  }
});

it("publishes one fresh shared sample per tick and distinguishes empty and failed reads", async () => {
  const replicas = [a, b];
  for (const replica of replicas) {
    replica.app.get(LockedIntervalScheduler).stop("operational-metrics");
    await expect.poll(() => replica.app.get(ScheduledRuns).inFlightCount).toBe(0);
  }
  const lock = a.app.get(LockService);
  const now = Date.now();
  const tick = intervalTick(METRICS_SAMPLE_INTERVAL_MS, now).tick;
  const marker = `cron:operational-metrics:${tick}`;
  const holder = await lock.holderOf(marker);
  if (holder) await lock.releaseIf(marker, holder);

  const samplers = replicas.map((replica) => replica.app.get(OperationalMetricsSampler));
  const reads = samplers.map((sampler) => vi.spyOn(sampler, "collectSamples"));
  try {
    await sql`INSERT INTO capybara.outbox (queue, job_name, job_id, data, next_attempt_at, run_at, dead_at)
      VALUES
        ('metrics-test', 'metrics-test', 'metrics-due', '{}', now() - interval '3 seconds', null, null),
        ('metrics-test', 'metrics-test', 'metrics-scheduled', '{}', now() - interval '1 hour', now() + interval '1 hour', null),
        ('metrics-test', 'metrics-test', 'metrics-deferred', '{}', now() + interval '1 hour', now() - interval '1 hour', null),
        ('metrics-test', 'metrics-test', 'metrics-dead', '{}', now() - interval '1 hour', null, now())
    `.execute(raw);
    const tickClock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await Promise.all(samplers.map((sampler) => sampler.run()));
    } finally {
      tickClock.mockRestore();
    }
    expect(reads.reduce((count, spy) => count + spy.mock.calls.length, 0)).toBe(1);
    // Remove each startup observation before checking the winner's sample.
    const winner = reads.findIndex((spy) => spy.mock.calls.length === 1);
    const other = samplers[winner === 0 ? 1 : 0];
    other?.onModuleDestroy();
    const metrics = await instruments();
    expect(metrics.get("capybara.operations.sample.fresh")?.dataPoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ attributes: { source: "outbox" }, value: 1 }),
        expect.objectContaining({ attributes: { source: "queue" }, value: 1 }),
      ]),
    );
    const lag = metrics.get("capybara.outbox.oldest_due.age");
    expect(lag?.descriptor.unit).toBe("s");
    expect(lag?.dataPoints[0]?.value).toEqual(expect.any(Number));
    expect(lag?.dataPoints[0]?.value).toBeGreaterThanOrEqual(3);
    expect(lag?.dataPoints[0]?.value).toBeLessThan(60);
    expect(metrics.get("capybara.outbox.dead")?.dataPoints[0]?.value).toBe(1);
    expect(metrics.get("capybara.queue.depth")?.dataPoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ attributes: { queue: "cap-kernel-runs", state: "active" } }),
      ]),
    );

    await sql`DELETE FROM capybara.outbox WHERE queue = 'metrics-test'`.execute(raw);
    const sampler = samplers[winner] as OperationalMetricsSampler;
    await sampler.collectSamples();
    expect((await instruments()).get("capybara.outbox.oldest_due.age")?.dataPoints[0]?.value).toBe(
      0,
    );
    expect((await instruments()).get("capybara.outbox.dead")?.dataPoints[0]?.value).toBe(0);

    const staleClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 100_000);
    try {
      const stale = await instruments();
      expect(
        stale.get("capybara.operations.sample.fresh")?.dataPoints.map(({ value }) => value),
      ).toEqual([0, 0]);
    } finally {
      staleClock.mockRestore();
    }

    const app = replicas[winner]?.app;
    if (!app) throw new Error("Missing sampling replica");
    const pg = vi
      .spyOn(sampler as unknown as { readOutbox(): Promise<never> }, "readOutbox")
      .mockRejectedValueOnce(new Error("database unavailable"));
    const redis = vi
      .spyOn(app.get<Queue>(getQueueToken("cap-kernel-runs")), "getJobCounts")
      .mockRejectedValueOnce(new Error("Redis unavailable"));
    try {
      await sampler.collectSamples();
      const unavailable = await instruments();
      expect(
        unavailable.get("capybara.operations.sample.fresh")?.dataPoints.map(({ value }) => value),
      ).toEqual([0, 0]);
    } finally {
      pg.mockRestore();
      redis.mockRestore();
    }
  } finally {
    for (const read of reads) read.mockRestore();
  }
});

it("records only admitted provider attempts and bounds the token and duration dimensions", async () => {
  const request: ModelRequest = {
    model: "example-model",
    system: [],
    messages: [],
    tools: [],
    maxOutputTokens: 100,
    params: {},
  };
  const site = {
    model: request.model,
    orgId: "example-org",
    provider: "example-provider",
    hooks: undefined,
    purpose: "step" as const,
    step: 1,
    attempt: 1,
  };
  const signal = new AbortController().signal;
  const provider: BoundProvider = {
    async *stream() {
      yield {
        type: "message_complete",
        content: [],
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0 },
      };
    },
  };
  await expect(
    prepareModelStream(
      {
        ...provider,
        checkBudget: async () => {
          throw new Error("budget denied");
        },
      },
      request,
      site,
      signal,
    ),
  ).rejects.toThrow("budget denied");
  const open = await prepareModelStream(provider, request, site, signal);
  for await (const event of open(signal)) expect(event.type).toBe("message_complete");

  const started = gate();
  const release = gate();
  const cancellation = new AbortController();
  const slow = await prepareModelStream(
    {
      async *stream() {
        started.open();
        await release.promise;
        yield { type: "text_delta", text: "late" };
      },
    },
    request,
    site,
    signal,
  );
  const iterator = slow(cancellation.signal)[Symbol.asyncIterator]();
  const pending = iterator.next();
  await started.promise;
  cancellation.abort();
  try {
    expect((await instruments()).get("capybara.model.attempt.duration")?.dataPoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributes: { kind: "chat", purpose: "step", outcome: "aborted" },
          value: expect.objectContaining({ count: 1 }),
        }),
      ]),
    );
  } finally {
    release.open();
    await pending;
    await iterator.return?.();
  }

  const report = await instruments();
  const duration = report.get("capybara.model.attempt.duration");
  expect(duration?.descriptor.unit).toBe("s");
  expect(duration?.dataPoints).toHaveLength(2);
  expect(duration?.dataPoints).toMatchObject([
    { attributes: { kind: "chat", purpose: "step", outcome: "completed" }, value: { count: 1 } },
    { attributes: { kind: "chat", purpose: "step", outcome: "aborted" }, value: { count: 1 } },
  ]);
  expect(report.get("capybara.model.tokens")?.dataPoints).toMatchObject([
    { attributes: { kind: "chat", purpose: "step", token_class: "input" }, value: 10 },
    { attributes: { kind: "chat", purpose: "step", token_class: "output" }, value: 5 },
    { attributes: { kind: "chat", purpose: "step", token_class: "cache_read" }, value: 2 },
  ]);
});

it("counts committed run starts and terminals once across replicas", async () => {
  const { accountId, orgId, conversationId } = await seedConversation(raw);
  const runId = randomUUID();
  await kernelDb(raw)
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationId,
      status: "running",
      agent_version: 1,
      trigger_account_id: accountId,
      trigger_seq: 0,
    })
    .execute();
  const start = {
    type: "run_started" as const,
    runId,
    idemKey: `run_started:${runId}`,
    payload: {
      agentVersion: 1,
      model: { provider: "model-fake", model: "fake-1" },
      triggerAccountId: accountId,
    },
  };
  const finish = {
    runId,
    conversationId,
    status: "completed" as const,
    consumed: 0,
    event: {
      type: "run_finished" as const,
      payload: { reason: "completed" as const, consumedUpToSeq: 0 },
    },
  };
  await withOrgScope(orgId, async () => {
    await a.app.get(EventLog).append(conversationId, [start]);
    await b.app.get(EventLog).append(conversationId, [start]);
    await a.app.get(RunFinish).finish(finish);
    await b.app.get(RunFinish).finish(finish);
  });
  expect((await instruments()).get("capybara.run.transitions")?.dataPoints).toMatchObject([
    { attributes: { outcome: "started" }, value: 1 },
    { attributes: { outcome: "completed" }, value: 1 },
  ]);
});
