import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { UsageReportPayload } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { TitleGenerator } from "../../src/conversations/titles.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { HookNeedsConfigError } from "../../src/extensions/hooks.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { currentScope, withOrgScope } from "../../src/infra/database/org-scope.js";
import { OUTBOX_JOBS } from "../../src/infra/outbox/registry.js";
import { createLogger } from "../../src/log.js";
import {
  hasOwedUsageReports,
  RetentionReportObligations,
} from "../../src/retention/report-obligations.js";
import {
  modelUsageJobId,
  narrowPending,
  queryUnservable,
  queryUsageSubscribers,
  USAGE_REPORT_JOB,
  USAGE_REPORT_QUEUE,
  usageReportJobId,
} from "../../src/runtime/usage-report.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor, handlesFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createConv,
  createOrg,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  sleep,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";
import { type TestUsageReporter, usageReporterFor } from "../helpers/runtime.js";

/**
 * T16: `usage.report` metering through queue `cap-kernel-usage-report` (F11, P-17): one job per `usage`
 * event, payload read from the log at execution time, per-plugin retries, delivery only to plugins
 * the organization enabled. The job is owed with the usage (transactional outbox spec §8.1:
 * `usage-report-outbox.test.ts`); jobs added here directly are added as the outbox dispatcher adds
 * them.
 */

const fx = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));
const TOOL = "plugin__hooks-probe__probe_echo";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let owner: Req;
let orgId: string;
let agentId: string;
let ownerId: string;
let queueConn: Redis;
let queue: Queue;
/** A second Valkey: standalone reporters there do not compete with the kernel's worker. */
let rd2: TestContainer;
let conn2: Redis;
let queue2: Queue;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { roles: ["api", "worker"], extensions: [MODEL_FAKE, fx("hooks-probe"), fx("usage-b")] },
    ),
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await enable("hooks-probe", true);
  await enable("usage-b", true);
  const res = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Metered",
        instructions: "Use tools.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins([
          { kind: "plugin", plugin: "hooks-probe", name: "probe_echo" },
        ]),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
  queueConn = new Redis(rd.url, { maxRetriesPerRequest: null });
  queue = new Queue(USAGE_REPORT_QUEUE, { connection: queueConn });
  rd2 = await startTestRedis();
  conn2 = new Redis(rd2.url, { maxRetriesPerRequest: null });
  queue2 = new Queue(USAGE_REPORT_QUEUE, { connection: conn2 });
});

afterAll(async () => {
  await queue?.close();
  queueConn?.disconnect();
  await queue2?.close();
  conn2?.disconnect();
  await rd2?.stop();
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

async function enable(plugin: string, enabled: boolean): Promise<void> {
  const res = await owner({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/${plugin}`,
    payload: { enabled },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function probe(cfg: Record<string, unknown>): Promise<void> {
  const res = await owner({
    method: "POST",
    url: "/plugins/hooks-probe/config",
    payload: { orgId, ...cfg },
  });
  expect(res.statusCode, res.body).toBe(200);
}

type Delivery = { calls: number; last: UsageReportPayload | null; holder: string | null };

async function probeUsage(ids: string[]): Promise<Record<string, Delivery>> {
  const res = await owner({ method: "GET", url: `/plugins/hooks-probe/usage?eventIds=${ids}` });
  return res.json() as Record<string, Delivery>;
}

async function seenB(id: string): Promise<number> {
  const res = await owner({ method: "GET", url: `/plugins/usage-b/seen?eventId=${id}` });
  return (res.json() as { calls: number }).calls;
}

async function turn(text: string): Promise<{ conv: string; usage: ConversationEvent[] }> {
  const conv = await createConv(owner, orgId, agentId);
  await postMessage(owner, orgId, conv, text);
  await waitForTerminal(db, conv, 1, 20_000);
  // the conversation title and prompt suggestion calls' usage lands asynchronously: the step
  // calls' usage only (absent purpose)
  const usage = (await eventsOf(db, conv)).filter(
    (e) => e.type === "usage" && (e.payload as { purpose?: string }).purpose === undefined,
  );
  return { conv, usage };
}

const idOf = (e: ConversationEvent) => `${e.conversationId}/${e.seq}`;

/** Adds a delivery job to the kernel's queue the way the outbox dispatcher adds an owed one. */
async function addJob(data: Record<string, unknown>, jobId: string): Promise<void> {
  await queue.add(USAGE_REPORT_JOB, data, { ...OUTBOX_JOBS[USAGE_REPORT_JOB].opts, jobId });
}

describe("usage.report delivery", () => {
  it("a two-step turn: each plugin gets each usage event exactly once, payload from the log", async () => {
    await probe({});
    const { conv, usage } = await turn(`tool:${TOOL}:{"text":"x"}`);
    expect(usage).toHaveLength(2);
    const ids = usage.map(idOf);
    const got = await waitFor(
      async () => {
        const d = await probeUsage(ids);
        return ids.every((id) => d[id]?.calls === 1 && d[id]?.last != null) ? d : null;
      },
      10_000,
      "probe deliveries",
    );
    for (const e of usage) {
      const p = got[idOf(e)]?.last as UsageReportPayload;
      const u = e.payload as unknown as Record<string, number>;
      expect(p).toMatchObject({
        eventId: `${conv}/${e.seq}`,
        purpose: "step",
        orgId,
        agentId,
        conversationId: conv,
        conversationKind: "chat",
        runId: e.runId,
        provider: "model-fake",
        model: "fake-1",
        usage: {
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cacheReadTokens: u.cacheReadTokens,
          cacheWriteTokens: u.cacheWriteTokens,
        },
      });
      expect(p.occurredAt).toBe(e.createdAt.toISOString());
      await waitFor(async () => (await seenB(idOf(e))) === 1, 10_000, "usage-b delivery");
    }
    // nothing is written to the event log by delivery (usage reports are never model-visible)
    await sleep(300);
    expect((await eventsOf(db, conv)).filter((e) => e.type === "hook_denied")).toEqual([]);
  });

  it("a failing plugin is retried alone: the other plugin receives the event once", async () => {
    await probe({ usageThrowOnce: true });
    const { usage } = await turn("echo:retry me");
    expect(usage).toHaveLength(1);
    const id = idOf(usage[0] as ConversationEvent);
    // first delivery fails, the retry (2 s backoff) succeeds
    await waitFor(async () => (await probeUsage([id]))[id]?.calls === 2, 15_000, "retry");
    await sleep(500);
    expect((await probeUsage([id]))[id]?.calls).toBe(2);
    expect(await seenB(id)).toBe(1);
    await probe({});
  });

  it("a conversation title call is reported with purpose title and no run", async () => {
    await probe({});
    const { conv } = await turn("echo:title me");
    const e = await waitFor(
      async () =>
        (await eventsOf(db, conv)).find(
          (x) => x.type === "usage" && (x.payload as { purpose?: string }).purpose === "title",
        ),
      15_000,
      "title usage",
    );
    const id = idOf(e);
    const got = await waitFor(
      async () => {
        const d = await probeUsage([id]);
        return d[id]?.calls === 1 && d[id]?.last != null ? d : null;
      },
      10_000,
      "title usage delivered",
    );
    expect(got[id]?.last).toMatchObject({
      eventId: id,
      purpose: "title",
      conversationKind: "chat",
      accountId: ownerId,
      agentId,
      conversationId: conv,
      runId: "",
      provider: "model-fake",
      model: "fake-1",
    });
  });

  it("a chunked compaction's usage events are reported as compaction calls, one per chunk (context compaction §4.5)", async () => {
    await probe({});
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "echo:chunked usage");
    await waitForTerminal(db, conv, 1, 20_000);
    const [step] = (await eventsOf(db, conv)).filter((e) => e.type === "usage");
    const runId = (step as ConversationEvent).runId;
    if (runId === null) throw new Error("the turn's usage event has no run");
    // the two calls of a chunked compaction, as the kernel writes them
    const appended = await withOrgScope(orgId, () =>
      k.app.get(EventLog).append(conv, [
        {
          type: "usage",
          runId,
          payload: {
            step: 0,
            provider: "model-fake",
            model: "fake-1",
            inputTokens: 1200,
            outputTokens: 80,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            purpose: "compaction",
            chunk: 1,
            chunks: 2,
          },
        },
        {
          type: "usage",
          runId,
          payload: {
            step: 0,
            provider: "model-fake",
            model: "fake-1",
            inputTokens: 800,
            outputTokens: 70,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            purpose: "compaction",
            chunk: 2,
            chunks: 2,
          },
        },
      ]),
    );
    const ids = appended.map(idOf);
    for (const e of appended) {
      await addJob({ conversationId: conv, seq: e.seq }, usageReportJobId(conv, e.seq));
    }
    const got = await waitFor(
      async () => {
        const d = await probeUsage(ids);
        return ids.every((id) => d[id]?.calls === 1 && d[id]?.last != null) ? d : null;
      },
      10_000,
      "chunk usages delivered",
    );
    // each chunk call is its own reported compaction call: no step pairing, no chunk fields needed
    expect(got[ids[0] as string]?.last).toMatchObject({
      eventId: ids[0],
      purpose: "compaction",
      conversationId: conv,
      runId,
      provider: "model-fake",
      model: "fake-1",
      usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    expect(got[ids[1] as string]?.last).toMatchObject({
      eventId: ids[1],
      purpose: "compaction",
      usage: { inputTokens: 800, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  });

  it("a GenerateImage call's usage event is reported with purpose image and outputImages", async () => {
    await probe({});
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, "echo:draw");
    await waitForTerminal(db, conv, 1, 20_000);
    const [step] = (await eventsOf(db, conv)).filter((e) => e.type === "usage");
    const runId = (step as ConversationEvent).runId;
    if (runId === null) throw new Error("the turn's usage event has no run");
    // written as the GenerateImage tool writes it (image generation spec §7); seeded as a row so
    // this case does not depend on the event schema of the tool's own change
    const seq = await db.transaction().execute(async (tx) => {
      // the seq is allocated as EventLog allocates it (the conversation row's last_seq, locked)
      const { last_seq } = await tx
        .updateTable("conversations")
        .set({ last_seq: sql`last_seq + 1` })
        .where("id", "=", conv)
        .returning("last_seq")
        .executeTakeFirstOrThrow();
      const next = Number(last_seq);
      await tx
        .insertInto("conversation_events")
        .values({
          conversation_id: conv,
          org_id: orgId,
          seq: String(next),
          type: "usage",
          run_id: runId,
          idem_key: null,
          payload: JSON.stringify({
            step: 0,
            provider: "model-fake",
            model: "fake-image",
            inputTokens: 7,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputImages: 2,
            purpose: "image",
            callId: "call-img",
          }),
        })
        .execute();
      return next;
    });
    const id = `${conv}/${seq}`;
    await addJob({ conversationId: conv, seq }, usageReportJobId(conv, seq));
    const got = await waitFor(
      async () => {
        const d = await probeUsage([id]);
        return d[id]?.calls === 1 && d[id]?.last != null ? d : null;
      },
      10_000,
      "image usage delivered",
    );
    expect(got[id]?.last).toMatchObject({
      eventId: id,
      purpose: "image",
      conversationId: conv,
      runId,
      provider: "model-fake",
      model: "fake-image",
      usage: {
        inputTokens: 7,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputImages: 2,
      },
    });
  });

  it("enqueueing the same usage event again runs once (job id dedupe)", async () => {
    await probe({});
    const { conv, usage } = await turn("echo:once");
    const e = usage[0] as ConversationEvent;
    const id = idOf(e);
    await waitFor(async () => (await probeUsage([id]))[id]?.calls === 1, 10_000, "delivered");
    const producer = usageReporterFor({
      pool: raw,
      redisUrl: rd.url,
      hooks: k.app.get(ExtensionHost).hooks,
      subscribers: async () => new Set(["hooks-probe", "usage-b"]),
      config: () => k.app.get(KernelConfigService).get(),
      log: createLogger("error", { write: () => {} }),
    });
    try {
      await producer.enqueue(conv, e.seq);
      await producer.enqueue(conv, e.seq);
    } finally {
      await producer.stop();
    }
    await sleep(1000);
    expect((await probeUsage([id]))[id]?.calls).toBe(1);
    expect(await seenB(id)).toBe(1);
  });

  it("a plugin the organization disabled receives nothing", async () => {
    await probe({});
    await enable("usage-b", false);
    try {
      const { usage } = await turn("echo:b off");
      const id = idOf(usage[0] as ConversationEvent);
      await waitFor(async () => (await probeUsage([id]))[id]?.calls === 1, 10_000, "probe");
      await sleep(500);
      expect(await seenB(id)).toBe(0);
    } finally {
      await enable("usage-b", true);
    }
  });
});

describe("usage.report for external conversations", () => {
  const cost = {
    provider: "model-fake",
    model: "fake-1",
    usage: {
      inputTokens: 17,
      outputTokens: 4,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
      cacheWriteByTtl: [{ ttl: 300, tokens: 3 }],
    },
  };

  async function external(extension: string) {
    const id = randomUUID();
    await db
      .insertInto("conversations")
      .values({
        id,
        org_id: orgId,
        account_id: ownerId,
        kind: "external",
        agent_id: null,
        source: "web",
        title: "Private manual title",
        title_source: "manual",
        archived_at: new Date(),
        external: JSON.stringify({
          extension,
          targetKey: "codex",
          label: "Private label",
          options: { mode: "private mode" },
        }),
      })
      .execute();
    return id;
  }

  it("bills a sent local title once even after manual rename and archive", async () => {
    await probe({});
    const conversationId = await external("local-agents");
    const writer = k.app.get(TitleGenerator);
    const saved = await withOrgScope(orgId, () =>
      writer.writeResult(conversationId, 0, cost, "Stale suggestion"),
    );
    expect(saved.written).toBe(false);
    if (!saved.usage) throw new Error("Expected title usage");
    const { seq, createdAt } = saved.usage;
    const eventId = idOf(saved.usage);
    const jobId = usageReportJobId(conversationId, seq);
    await waitFor(
      async () => (await queue.getJobState(jobId)) === "completed",
      10000,
      "local title",
    );
    const duplicate = await withOrgScope(orgId, () => writer.writeUsage(conversationId, 0, cost));
    expect(duplicate?.seq).toBe(seq);
    expect(await eventsOf(db, conversationId)).toHaveLength(1);
    await addJob({ conversationId, seq }, jobId);
    const delivered = (await probeUsage([eventId]))[eventId];
    expect(delivered?.calls).toBe(1);
    expect(delivered?.last).toStrictEqual({
      ...cost,
      eventId,
      purpose: "title",
      orgId,
      accountId: ownerId,
      conversationId,
      conversationKind: "local",
      runId: "",
      occurredAt: createdAt.toISOString(),
    });
    expect(await seenB(eventId)).toBe(1);
  });

  it.each([
    ["another target", "elsewhere", "title", 0, "usage_title:0", false],
    ["another purpose", "local-agents", "suggestion", 0, "usage_title:0", false],
    ["another step", "local-agents", "title", 1, "usage_title:0", false],
    ["another key", "local-agents", "title", 0, "usage_title:1", false],
    ["a run", "local-agents", "title", 0, "usage_title:0", true],
  ] as const)(
    "does not report external usage from %s as a local title or chat",
    async (_, extension, purpose, step, idemKey, hasRun) => {
      const conversationId = await external(extension);
      const [event] = await withOrgScope(orgId, () =>
        k.app.get(EventLog).append(conversationId, [
          {
            type: "usage",
            idemKey,
            ...(hasRun && { runId: randomUUID() }),
            payload: { purpose, step, provider: cost.provider, model: cost.model, ...cost.usage },
          },
        ]),
      );
      if (!event) throw new Error("Expected seeded event");
      const jobId = usageReportJobId(conversationId, event.seq);
      await addJob({ conversationId, seq: event.seq }, jobId);
      await waitFor(
        async () => (await queue.getJobState(jobId)) === "completed",
        10000,
        "ignored usage",
      );
      const id = idOf(event);
      expect((await probeUsage([id]))[id]?.calls).toBe(0);
      expect(await seenB(id)).toBe(0);
    },
  );
});

describe("UsageReporter (standalone, own Valkey)", () => {
  const silent = createLogger("error", { write: () => {} });
  const reporters: TestUsageReporter[] = [];
  let ev: { conv: string; seq: number };

  beforeAll(async () => {
    const t = await turn("echo:standalone");
    const e = t.usage[0] as ConversationEvent;
    ev = { conv: t.conv, seq: e.seq };
  });
  afterAll(async () => {
    for (const r of reporters) await r.stop();
  });

  type H = (p: UsageReportPayload, s: AbortSignal) => Promise<void>;
  function reporter(
    handlers: Record<string, H>,
    subscribers: string[],
    opts: {
      attempts?: number;
      backoffMs?: number;
      error?: (m: string, f?: unknown) => void;
      warn?: (m: string, f?: unknown) => void;
      active?: string[];
      unservable?: string[];
    } = {},
  ): TestUsageReporter {
    const r = usageReporterFor({
      pool: raw,
      redisUrl: rd2.url,
      hooks: {
        handlers: () =>
          Object.entries(handlers).map(([plugin, handler]) => ({
            plugin,
            handler: handler as never,
          })),
        // the producer side counts as having handlers (a worker elsewhere delivers)
        has: () => true,
      },
      ...(opts.active && { isActive: (p: string) => opts.active?.includes(p) === true }),
      ...(opts.unservable && {
        unservable: async (ps: readonly string[]) =>
          new Set(ps.filter((p) => opts.unservable?.includes(p))),
      }),
      subscribers: async () => new Set(subscribers),
      config: () => k.app.get(KernelConfigService).get(),
      log: {
        ...silent,
        ...(opts.error && { error: opts.error }),
        ...(opts.warn && { warn: opts.warn }),
      },
      retry: { attempts: opts.attempts ?? 3, backoffMs: opts.backoffMs ?? 50 },
    });
    reporters.push(r);
    return r;
  }
  const jobOf = () => queue2.getJob(usageReportJobId(ev.conv, ev.seq));

  beforeEach(async () => {
    await conn2.flushdb();
  });

  it("delivers identifier-only jobs in the persisted org of each usage record", async () => {
    const otherOrg = await createOrg(owner, "Other metered org");
    const usage = await db
      .insertInto("model_usage")
      .values({
        org_id: otherOrg,
        extension: "embed-consumer",
        purpose: "embed-consumer.memory",
        provider: "model-fake",
        model: "fake-embed",
        input_tokens: 1,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const scopes = new Map<string, ReturnType<typeof currentScope>>();
    const r = reporter(
      {
        x: async (payload) => {
          scopes.set(payload.eventId, currentScope());
        },
      },
      ["x"],
    );
    r.startWorker();
    try {
      await r.enqueue(ev.conv, ev.seq);
      await r.enqueueUsage(usage.id);
      await waitFor(async () => scopes.size === 2, 10_000, "both usage reports delivered");
      expect(scopes.get(`${ev.conv}/${ev.seq}`)).toEqual({ kind: "org", orgId });
      expect(scopes.get(usage.id)).toEqual({ kind: "org", orgId: otherOrg });
    } finally {
      await r.stop();
    }
  });

  it("retries exhausted: the plugin is called once per attempt, then an error is logged", async () => {
    const errors: [string, unknown][] = [];
    let calls = 0;
    const r = reporter(
      {
        x: async () => {
          calls++;
          throw new Error("always");
        },
      },
      ["x"],
      { attempts: 3, error: (m, f) => errors.push([m, f]) },
    );
    r.startWorker();
    await r.enqueue(ev.conv, ev.seq);
    await waitFor(async () => errors.length > 0, 10_000, "give-up log");
    expect(calls).toBe(3);
    expect(errors[0]?.[0]).toBe("usage report given up after retries");
    expect(errors[0]?.[1]).toMatchObject({ pending: ["x"], attempt: 3 });
    await r.stop();
  });

  it("failed jobs are capped by count as well as age (I-2)", async () => {
    const r = reporter({}, ["x"]);
    await r.enqueue(ev.conv, ev.seq);
    expect((await jobOf())?.opts.removeOnFail).toEqual({ age: 7 * 86_400, count: 100_000 });
    await r.stop();
  });

  /** Waits for the job to finish; returns its state, attempts and failedReason. */
  const finished = async () => {
    await waitFor(async () => (await jobOf())?.finishedOn !== undefined, 10_000, "job done");
    const j = await jobOf();
    return {
      state: await j?.getState(),
      attemptsMade: j?.attemptsMade,
      failedReason: j?.failedReason,
      pending: j?.data.pending,
    };
  };
  const yCounter = () => {
    const c = { y: 0 };
    const y: H = async () => {
      c.y++;
    };
    return { c, y };
  };

  it("loaded here without a usage.report handler: dropped at once with a durable trace (I-2, N-3)", async () => {
    const warns: [string, unknown][] = [];
    const errors: unknown[] = [];
    const { c, y } = yCounter();
    const r = reporter({ y }, ["x", "y"], {
      attempts: 3,
      active: ["x", "y"],
      warn: (m, f) => warns.push([m, f]),
      error: (m) => errors.push(m),
    });
    r.startWorker();
    await r.enqueue(ev.conv, ev.seq);
    const out = await finished();
    // failed without retries (UnrecoverableError) after delivering to y; the reason names x
    // pending = the dropped plugin only (m-1)
    expect(out).toMatchObject({ state: "failed", attemptsMade: 1, pending: ["x"] });
    expect(out.failedReason).toContain("dropped: x (registered no usage.report handler)");
    expect(c.y).toBe(1);
    expect(errors).toEqual([]);
    expect(warns).toEqual([
      ["usage.report target dropped", expect.objectContaining({ plugin: "x" })],
    ]);
    await r.stop();
  });

  it("a plugin that needs configuration in the org: dropped at once, never retried (layering A §6)", async () => {
    const warns: [string, unknown][] = [];
    const errors: unknown[] = [];
    const { c, y } = yCounter();
    let xCalls = 0;
    const r = reporter(
      {
        // what the hook registry's wrapper throws instead of calling the handler
        x: async () => {
          xCalls++;
          throw new HookNeedsConfigError("x");
        },
        y,
      },
      ["x", "y"],
      { attempts: 3, warn: (m, f) => warns.push([m, f]), error: (m) => errors.push(m) },
    );
    r.startWorker();
    await r.enqueue(ev.conv, ev.seq);
    const out = await finished();
    expect(out).toMatchObject({ state: "failed", attemptsMade: 1, pending: ["x"] });
    expect(out.failedReason).toContain("dropped: x (needs configuration in this organization)");
    expect(xCalls).toBe(1);
    expect(c.y).toBe(1);
    expect(errors).toEqual([]);
    expect(warns).toEqual([
      ["usage.report target dropped", expect.objectContaining({ plugin: "x" })],
    ]);
    await r.stop();
  });

  it("a dropped job keeps only the dropped plugins pending: a manual retry reaches them, not the served ones (m-1)", async () => {
    const jobId = usageReportJobId(ev.conv, ev.seq);
    await db
      .insertInto("usage_report_obligations")
      .values({ org_id: orgId, job_id: jobId })
      .execute();
    const { c, y } = yCounter();
    const first = reporter({ y }, ["x", "y"], { attempts: 3, active: ["x", "y"] });
    first.startWorker();
    await first.enqueue(ev.conv, ev.seq);
    const out = await finished();
    expect(out).toMatchObject({ state: "failed", pending: ["x"] });
    expect((await jobOf())?.data.dropped).toEqual({ x: "registered no usage.report handler" });
    await first.stop();
    expect(await hasOwedUsageReports(db, orgId, [jobId])).toBe(true);
    // x now has a handler: a manual retry delivers to x only
    let x = 0;
    const second = reporter(
      {
        x: async () => {
          x++;
        },
        y,
      },
      ["x", "y"],
      { attempts: 3, active: ["x", "y"] },
    );
    second.startWorker();
    await (await jobOf())?.retry("failed");
    await waitFor(
      async () => (await jobOf())?.getState().then((st) => st === "completed") ?? false,
      10_000,
      "retried job completed",
    );
    expect({ x, y: c.y }).toEqual({ x: 1, y: 1 });
    const j = await jobOf();
    expect(j?.data.pending).toEqual([]);
    expect(j?.data.dropped).toBeUndefined();
    expect(await hasOwedUsageReports(db, orgId, [jobId])).toBe(false);
    await second.stop();
  });

  it("a drop on an attempt with a transient failure still fails the job once the rest succeeds (m-2)", async () => {
    const { c, y } = yCounter();
    let z = 0;
    const r = reporter(
      {
        y,
        z: async () => {
          z++;
          if (z === 1) throw new Error("transient");
        },
      },
      ["x", "y", "z"],
      { attempts: 3, active: ["x", "y", "z"] },
    );
    r.startWorker();
    await r.enqueue(ev.conv, ev.seq);
    const out = await finished();
    // attempt 1: y delivered, x dropped, z failed; attempt 2: z delivered; the job then fails on x
    expect(out).toMatchObject({ state: "failed", attemptsMade: 2, pending: ["x"] });
    expect(out.failedReason).toContain("dropped: x (registered no usage.report handler)");
    expect({ y: c.y, z }).toEqual({ y: 1, z: 2 });
    await r.stop();
  });

  it("definitely gone: retried, then dropped on the last attempt with a durable trace (N-3)", async () => {
    const warns: [string, unknown][] = [];
    const errors: unknown[] = [];
    const { c, y } = yCounter();
    const r = reporter({ y }, ["x", "y"], {
      attempts: 2,
      unservable: ["x"],
      warn: (m, f) => warns.push([m, f]),
      error: (m) => errors.push(m),
    });
    r.startWorker();
    await r.enqueue(ev.conv, ev.seq);
    const out = await finished();
    expect(out).toMatchObject({ state: "failed", attemptsMade: 2, pending: ["x"] });
    expect(out.failedReason).toContain("dropped: x (no replica has it loaded)");
    expect(c.y).toBe(1);
    expect(errors).toEqual([]);
    expect(warns.filter(([m]) => m === "usage.report target dropped")).toEqual([
      ["usage.report target dropped", expect.objectContaining({ plugin: "x" })],
    ]);
    await r.stop();
  });

  it("unknown (slow to load, pending upgrade, just re-enabled) on the last attempt: the job fails as before (N-3)", async () => {
    const errors: [string, unknown][] = [];
    const r = reporter({}, ["x"], {
      attempts: 2,
      unservable: [],
      error: (m, f) => errors.push([m, f]),
    });
    r.startWorker();
    await r.enqueue(ev.conv, ev.seq);
    const out = await finished();
    expect(out).toMatchObject({ state: "failed", attemptsMade: 2, pending: ["x"] });
    expect(out.failedReason).toBe("usage.report failed for: x");
    await waitFor(async () => errors.length > 0, 5_000, "give-up log");
    expect(errors[0]?.[0]).toBe("usage report given up after retries");
    await r.stop();
  });

  it("queryUnservable: definitely unservable only (N-3)", async () => {
    const row = (
      replica: string,
      plugin: string,
      state: "loaded" | "failed" | "pending" | "unloaded",
      servingVersion: string | null = null,
    ) => ({
      replica_id: replica,
      plugin,
      version: "1.0.0",
      sha256: null,
      source: "install" as const,
      state,
      reason: null,
      detail: null,
      serving_version: servingVersion,
      http_replica_id: null,
    });
    await db
      .insertInto("extension_replica_status")
      .values([
        // definitely gone: reported, failed / pending everywhere, serving nothing
        row("rx-1", "gone", "failed"),
        row("rx-2", "gone", "pending"),
        // loaded on one replica
        row("rx-1", "somewhere", "failed"),
        row("rx-2", "somewhere", "loaded"),
        // an upgrade pending approval: the new version is pending, the old one still serves
        row("rx-1", "upgrading", "pending", "0.9.0"),
        // just re-enabled: every row still says unloaded until the replicas reconcile
        row("rx-1", "reenabled", "unloaded"),
        row("rx-2", "reenabled", "unloaded"),
        // reported only by a replica that is gone (stale heartbeat)
        { ...row("rx-1", "stale", "failed"), heartbeat_at: new Date(Date.now() - 3_600_000) },
      ])
      .execute();
    try {
      const got = await queryUnservable(
        db,
        ["gone", "somewhere", "upgrading", "reenabled", "stale", "slow-to-load"],
        60,
      );
      expect([...got]).toEqual(["gone"]);
      expect(await queryUnservable(db, [], 60)).toEqual(new Set());
    } finally {
      await db
        .deleteFrom("extension_replica_status")
        .where("replica_id", "in", ["rx-1", "rx-2"])
        .execute();
    }
  });

  it("two plugins: only the failed one is retried", async () => {
    const calls = { x: 0, y: 0 };
    const r = reporter(
      {
        x: async () => {
          calls.x++;
          if (calls.x === 1) throw new Error("first");
        },
        y: async () => {
          calls.y++;
        },
      },
      ["x", "y"],
    );
    r.startWorker();
    await r.enqueue(ev.conv, ev.seq);
    await waitFor(async () => calls.x === 2, 10_000, "retry of x");
    await sleep(300);
    expect(calls).toEqual({ x: 2, y: 1 });
    expect((await jobOf())?.data.pending).toEqual([]);
    await r.stop();
  });

  it("a subscriber loaded on replica A only: replica B fails it, replica A delivers it", async () => {
    const calls = { x: 0, y: 0 };
    const y: H = async () => {
      calls.y++;
    };
    // replica B: x subscribes (deployment state) but is not loaded here
    const b = reporter({ y }, ["x", "y"], { attempts: 5, backoffMs: 500 });
    b.startWorker();
    await b.enqueue(ev.conv, ev.seq);
    await waitFor(
      async () => JSON.stringify((await jobOf())?.data.pending) === '["x"]',
      10_000,
      "x left pending on B",
    );
    await b.stop();
    expect(calls).toEqual({ x: 0, y: 1 });
    // replica A has x loaded
    const a = reporter(
      {
        x: async () => {
          calls.x++;
        },
        y,
      },
      ["x", "y"],
      { attempts: 5, backoffMs: 500 },
    );
    a.startWorker();
    await waitFor(async () => calls.x === 1, 10_000, "x delivered on A");
    await sleep(300);
    expect(calls).toEqual({ x: 1, y: 1 });
    await a.stop();
  });

  it("a replica stopping mid-delivery does not use up an attempt", async () => {
    let started = 0;
    const hold = reporter(
      {
        x: (_p, s) =>
          new Promise<void>((resolve) => {
            started++;
            s.addEventListener("abort", () => resolve(), { once: true });
          }),
      },
      ["x"],
      { attempts: 2 },
    );
    hold.startWorker();
    await hold.enqueue(ev.conv, ev.seq);
    await waitFor(async () => started === 1, 10_000, "delivery started");
    await hold.stop();
    const j = await jobOf();
    expect(j?.attemptsMade ?? 0).toBe(0);
    expect(await j?.getState()).not.toBe("failed");
    let delivered = 0;
    const next = reporter(
      {
        x: async () => {
          delivered++;
        },
      },
      ["x"],
      { attempts: 2 },
    );
    next.startWorker();
    await waitFor(async () => delivered === 1, 10_000, "delivered after restart");
    await next.stop();
  });

  it("a worker that never enqueued still requeues on shutdown (its queue exists)", async () => {
    const producer = reporter({}, ["x"]);
    let started = 0;
    const worker = reporter(
      {
        x: (_p, s) =>
          new Promise<void>((resolve) => {
            started++;
            s.addEventListener("abort", () => resolve(), { once: true });
          }),
      },
      ["x"],
      { attempts: 2 },
    );
    worker.startWorker();
    await producer.enqueue(ev.conv, ev.seq);
    await producer.stop();
    await waitFor(async () => started === 1, 10_000, "delivery started");
    await worker.stop();
    const j = await jobOf();
    expect(j?.attemptsMade ?? 0).toBe(0);
    expect(await j?.getState()).not.toBe("failed");
  });

  it("a plugin disabled at deployment level is no target: the job completes, no error log", async () => {
    const sha = "a".repeat(64);
    const sha512 = "a".repeat(128);
    const subscribers = ["gone", "gone-cfg"];
    const grants = k.app.get(ExtensionRevisionGrants);
    await db
      .insertInto("extension_packages")
      .values({
        sha256: sha,
        sha512,
        name: "gone",
        package_name: "@test/gone",
        version: "1.0.0",
        size: 1,
        section: JSON.stringify({}),
        blob_store: "pg",
        source: "file",
        source_ref: "gone.tgz",
      })
      .execute();
    await db
      .insertInto("extension_installs")
      .values({
        name: "gone",
        sha256: sha,
        version: "1.0.0",
        source: "file",
        desired_state: "enabled",
      })
      .execute();
    for (const plugin of subscribers) {
      await grants.record({
        revision: { plugin, version: "1.0.0", sha512 },
        purposes: [
          {
            key: "permissions.hooks:usage.report",
            en: "Observe model usage reports",
            zh: "监听模型用量报告",
          },
        ],
        reviewHash: `${plugin}-usage-review`,
        approvalScope: { mode: "all" },
        source: "operator_config",
        publisher: { evidence: "none" },
        approvedBy: null,
      });
    }
    const status = (plugin: string, source: "install" | "config") => ({
      replica_id: "replica-x",
      plugin,
      version: "1.0.0",
      sha256: null,
      source,
      state: "loaded" as const,
      reason: null,
      detail: null,
      // the revision it serves: its grant is matched by this digest
      serving_sha512: sha512,
      http_replica_id: null,
    });
    await db
      .insertInto("extension_replica_status")
      .values([status("gone", "install"), status("gone-cfg", "config")])
      .execute();
    for (const plugin of subscribers) {
      await db
        .insertInto("component_org_switches")
        .values({
          kind: "extension",
          component_id: plugin,
          updated_by: null,
          org_id: orgId,
          enabled: true,
        })
        .execute();
    }
    try {
      const enabled = await queryUsageSubscribers(db, orgId);
      expect(enabled.has("gone")).toBe(true);
      expect(enabled.has("gone-cfg")).toBe(true);
      await db
        .updateTable("extension_installs")
        .set({ desired_state: "disabled" })
        .where("name", "=", "gone")
        .execute();
      await db
        .updateTable("extension_replica_status")
        .set({ state: "unloaded" })
        .where("replica_id", "=", "replica-x")
        .where("plugin", "=", "gone-cfg")
        .execute();
      const subs = await queryUsageSubscribers(db, orgId);
      expect(subs.has("gone")).toBe(false);
      expect(subs.has("gone-cfg")).toBe(false);
      // a config-declared plugin loaded on a replica is a subscriber
      expect(subs.has("hooks-probe")).toBe(true);
      const errors: unknown[] = [];
      const only = new Set(subscribers);
      const r = usageReporterFor({
        pool: raw,
        redisUrl: rd2.url,
        hooks: { handlers: () => [], has: () => true },
        subscribers: async (o) =>
          new Set([...(await queryUsageSubscribers(db, o))].filter((p) => only.has(p))),
        config: () => k.app.get(KernelConfigService).get(),
        log: { ...silent, error: (...a: unknown[]) => errors.push(a) },
        retry: { attempts: 2, backoffMs: 50 },
      });
      reporters.push(r);
      r.startWorker();
      await r.enqueue(ev.conv, ev.seq);
      await waitFor(
        async () => (await (await jobOf())?.getState()) === "completed",
        10_000,
        "done",
      );
      expect((await jobOf())?.data.pending).toEqual([]);
      expect(errors).toEqual([]);
      await r.stop();
    } finally {
      await db
        .deleteFrom("component_org_switches")
        .where("kind", "=", "extension")
        .where("component_id", "in", subscribers)
        .execute();
      await db
        .deleteFrom("extension_replica_status")
        .where("replica_id", "=", "replica-x")
        .execute();
      await db.deleteFrom("extension_revision_grants").where("plugin", "in", subscribers).execute();
      await db.deleteFrom("extension_installs").where("name", "=", "gone").execute();
      await db.deleteFrom("extension_packages").where("sha256", "=", sha).execute();
    }
  });

  it("narrowPending never brings back a plugin another execution delivered", () => {
    expect(narrowPending(undefined, ["x", "y"])).toEqual(["x", "y"]);
    expect(narrowPending(["x"], ["x", "y"])).toEqual(["x"]);
    expect(narrowPending([], ["x"])).toEqual([]);
  });
});

describe("usage.report for model usage outside conversations (spec B §5.4)", () => {
  async function usageRow(occurredAt?: Date): Promise<string> {
    const row = await db
      .insertInto("model_usage")
      .values({
        org_id: orgId,
        extension: "embed-consumer",
        purpose: "embed-consumer.memory",
        provider: "model-fake",
        model: "fake-embed",
        input_tokens: 12,
        ...(occurredAt !== undefined && { occurred_at: occurredAt }),
      })
      .returning(["id", "occurred_at"])
      .executeTakeFirstOrThrow();
    return row.id;
  }
  const reportedAt = async (id: string) =>
    (
      await db
        .selectFrom("model_usage")
        .select("reported_at")
        .where("id", "=", id)
        .executeTakeFirst()
    )?.reported_at ?? null;

  it("one payload per row: purpose embedding, the extension, no conversation fields", async () => {
    await probe({});
    const id = await usageRow();
    await addJob({ usageId: id }, modelUsageJobId(id));
    const got = await waitFor(
      async () => {
        const d = await probeUsage([id]);
        return d[id]?.calls === 1 && d[id]?.last != null ? d : null;
      },
      10_000,
      "model usage delivered",
    );
    const p = got[id]?.last as UsageReportPayload;
    const occurred = await db
      .selectFrom("model_usage")
      .select("occurred_at")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(p).toEqual({
      eventId: id,
      purpose: "embedding",
      orgId,
      extension: "embed-consumer",
      provider: "model-fake",
      model: "fake-embed",
      usage: { inputTokens: 12, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      occurredAt: new Date(occurred.occurred_at).toISOString(),
    });
    for (const f of ["accountId", "agentId", "conversationId", "conversationKind", "runId"]) {
      expect(p).not.toHaveProperty(f);
    }
    await waitFor(async () => (await seenB(id)) === 1, 10_000, "usage-b delivery");
    await waitFor(async () => (await reportedAt(id)) !== null, 10_000, "reported_at");
    const job = await queue.getJob(modelUsageJobId(id));
    expect(job?.id).toBe(`usage-model-${id}`);
  });

  it("an image generation row reports purpose image with its output images", async () => {
    await probe({});
    const row = await db
      .insertInto("model_usage")
      .values({
        org_id: orgId,
        extension: "image-consumer",
        purpose: "image-consumer.art",
        kind: "image_generation",
        provider: "model-fake",
        model: "fake-image",
        input_tokens: 5,
        output_tokens: 30,
        cache_read_tokens: 3,
        cache_write_tokens: 4,
        output_images: 2,
      })
      .returning(["id", "occurred_at"])
      .executeTakeFirstOrThrow();
    await addJob({ usageId: row.id }, modelUsageJobId(row.id));
    const got = await waitFor(
      async () => {
        const d = await probeUsage([row.id]);
        return d[row.id]?.calls === 1 && d[row.id]?.last != null ? d : null;
      },
      10_000,
      "image usage delivered",
    );
    expect(got[row.id]?.last).toEqual({
      eventId: row.id,
      purpose: "image",
      orgId,
      extension: "image-consumer",
      provider: "model-fake",
      model: "fake-image",
      usage: {
        inputTokens: 5,
        outputTokens: 30,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        outputImages: 2,
      },
      occurredAt: new Date(row.occurred_at).toISOString(),
    });
  });

  it("a failing handler is retried with the same eventId; the row is marked once delivered", async () => {
    await probe({ usageThrowOnce: true });
    try {
      const id = await usageRow();
      await addJob({ usageId: id }, modelUsageJobId(id));
      await waitFor(async () => (await probeUsage([id]))[id]?.calls === 2, 15_000, "retry");
      expect((await probeUsage([id]))[id]?.last).toMatchObject({ eventId: id });
      expect(await seenB(id)).toBe(1);
      await waitFor(async () => (await reportedAt(id)) !== null, 10_000, "reported_at");
    } finally {
      await probe({});
    }
  });

  it("a failed standalone report remains owed after BullMQ evicts its retry record", async () => {
    const id = await usageRow();
    const jobId = modelUsageJobId(id);
    await db
      .insertInto("usage_report_obligations")
      .values({ org_id: orgId, job_id: jobId })
      .execute();
    const r = usageReporterFor({
      pool: raw,
      redisUrl: rd2.url,
      hooks: { handlers: () => [], has: () => true },
      isActive: () => true,
      subscribers: async () => new Set(["missing-handler"]),
      config: () => k.app.get(KernelConfigService).get(),
      log: createLogger("error", { write: () => {} }),
    });
    try {
      r.startWorker();
      await r.enqueueUsage(id);
      await expect.poll(() => queue2.getJobState(jobId)).toBe("failed");
      expect(await reportedAt(id)).not.toBeNull();
      await queue2.remove(jobId);
      expect(await queue2.getJobState(jobId)).toBe("unknown");
      const obligations = new RetentionReportObligations(handlesFor(raw).db, queue2);
      expect(await obligations.clear(orgId, [jobId])).toBe(false);
    } finally {
      await r.stop();
    }
  });

  it("a job that gives up marks its row", async () => {
    const id = await usageRow(new Date(Date.now() - 2 * 60_000));
    const r = usageReporterFor({
      pool: raw,
      redisUrl: rd2.url,
      hooks: {
        handlers: () =>
          [
            {
              plugin: "x",
              handler: async () => {
                throw new Error("billing endpoint down");
              },
            },
          ] as never,
        has: () => true,
      },
      isActive: () => true,
      subscribers: async () => new Set(["x"]),
      config: () => k.app.get(KernelConfigService).get(),
      log: createLogger("error", { write: () => {} }),
      retry: { attempts: 2, backoffMs: 50 },
    });
    try {
      r.startWorker();
      await queue2.add(
        "usage-report",
        { usageId: id },
        { jobId: modelUsageJobId(id), attempts: 2, backoff: { type: "fixed", delay: 50 } },
      );
      const failedAt = async () =>
        (
          await db
            .selectFrom("model_usage")
            .select("report_failed_at")
            .where("id", "=", id)
            .executeTakeFirst()
        )?.report_failed_at ?? null;
      await waitFor(async () => (await failedAt()) !== null, 10_000, "report_failed_at");
      expect(await reportedAt(id)).toBeNull();
    } finally {
      await r.stop();
      await db.deleteFrom("model_usage").where("id", "=", id).execute();
    }
  });
});
