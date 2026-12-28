import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { type AppendEvent, EventLog } from "../../src/conversations/event-log.js";
import { OrderedDrafts } from "../../src/conversations/external/ordered-drafts.js";
import type { ConversationKind } from "../../src/db/kernel-schema.js";
import { EvalReplaySeeder } from "../../src/evals/run-replay.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { REDIS } from "../../src/infra/tokens.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { runConfig, startKernel, type TestKernel } from "../helpers/runs.js";

const org = randomUUID();
const owner = randomUUID();
const other = randomUUID();
const agent = randomUUID();
let pg: TestContainer;
let redis: TestContainer;
let kernel: TestKernel;
let db: KernelDb;
let log: EventLog;
let hints: InvalidationHints;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  kernel = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        db: { rls: "enforce" },
        extensions: [],
        roles: ["api"],
      },
    ),
  );
  db = kernel.app.get(KernelDb);
  log = kernel.app.get(EventLog);
  hints = kernel.app.get(InvalidationHints);
  await withOrgScope(org, async () => {
    await sql`INSERT INTO capybara.accounts (id, display_name)
      VALUES (${owner}, 'Owner'), (${other}, 'Other')`.execute(db.db);
    await sql`INSERT INTO capybara.orgs (id, slug, name, created_by)
      VALUES (${org}, 'replies', 'Replies', ${owner})`.execute(db.db);
    await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES (${agent}, ${org}, ${owner}, 'org', 1)`.execute(db.db);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function conversation(kind: ConversationKind = "chat") {
  const id = randomUUID();
  await db
    .insertInto("conversations")
    .values({
      id,
      org_id: org,
      account_id: owner,
      kind,
      source: "web",
      agent_id: kind === "external" ? null : agent,
      external:
        kind === "external"
          ? JSON.stringify({ extension: "example", targetKey: "agent", label: "Agent" })
          : null,
    })
    .execute();
  return id;
}
function rows(id: string) {
  return db
    .selectFrom("conversation_output_reads")
    .selectAll()
    .where("conversation_id", "=", id)
    .execute();
}
function position(id: string, latest: number, read = 0, account = owner) {
  return {
    org_id: org,
    conversation_id: id,
    account_id: account,
    latest_seq: String(latest),
    read_seq: String(read),
  };
}
const text = (value: string) => ({ type: "text", text: value });
const thinking = { type: "thinking", text: "thinking" };
const answer = (...content: unknown[]): AppendEvent => ({
  type: "assistant_message",
  payload: { step: 0, content, stopReason: "end_turn" },
});
const reply = answer(text("reply"));
const external = (value: string): AppendEvent => ({
  type: "external_message",
  payload: { messageId: "msg", role: "assistant", text: value },
});

it("starts clear with historical replies and projects only new answer sequences, preserving reads", () =>
  withOrgScope(org, async () => {
    const id = await conversation();
    const publish = vi.spyOn(hints, "publish");
    await sql`INSERT INTO capybara.conversation_events (org_id,conversation_id,seq,type,payload,idem_key)
      VALUES (${org},${id},1,'assistant_message',${JSON.stringify(reply.payload)}::jsonb,'old')`.execute(
      db.db,
    );
    await db.updateTable("conversations").set({ last_seq: 1 }).where("id", "=", id).execute();
    const old = { ...reply, idemKey: "old" };
    await log.append(id, [
      old,
      answer(),
      answer(thinking),
      answer(text(" \n"), text("\t")),
      answer(text("calling"), { type: "tool_call", id: "call", name: "Read", input: {} }),
      external("wrong kind"),
    ]);
    expect(await rows(id)).toEqual([]);
    expect(publish).not.toHaveBeenCalled();

    const live = { ...answer(thinking, text(" "), text("answer")), idemKey: "live" };
    await log.append(id, [old, reply, live, live, answer(thinking)]);
    expect(await rows(id)).toEqual([position(id, 8)]);
    expect(publish.mock.calls).toEqual([[[acctTopic(owner)], { kind: "conversation-state" }]]);
    await db
      .updateTable("conversation_output_reads")
      .set({ read_seq: 8 })
      .where("conversation_id", "=", id)
      .execute();
    await log.append(id, [live]);
    await log.append(id, [old, answer(thinking), live]);
    expect(await rows(id)).toEqual([position(id, 8, 8)]);
    expect(publish).toHaveBeenCalledTimes(1);
    await log.append(id, [reply]);
    expect(await rows(id)).toEqual([position(id, 11, 8)]);
    expect(publish).toHaveBeenCalledTimes(2);
  }));

it("ignores drafts and activity until the external assistant message commits", () =>
  withOrgScope(org, async () => {
    const id = await conversation("external");
    const drafts = new OrderedDrafts(kernel.app.get(REDIS));
    try {
      await drafts.publish(
        { orgId: org, conversationId: id, messageId: "msg", text: "draft" },
        new AbortController().signal,
        async () => {},
        () => {},
      );
    } finally {
      drafts.close();
    }
    await log.append(id, [
      external(" \n"),
      reply,
      { type: "external_notice", payload: { noticeId: "notice", code: "version_unknown" } },
      { type: "external_activity", payload: { activityId: "task", title: "work", status: "done" } },
    ]);
    expect(await rows(id)).toEqual([]);
    await log.append(id, [external("final")]);
    expect(await rows(id)).toEqual([position(id, 5)]);
  }));

it("ignores both the original snapshot and further replay output", () =>
  withOrgScope(org, async () => {
    const set = randomUUID();
    const evalRunId = randomUUID();
    const id = randomUUID();
    await sql`INSERT INTO capybara.eval_sets (id, org_id, agent_id, name, created_by)
      VALUES (${set}, ${org}, ${agent}, 'Replay', ${owner})`.execute(db.db);
    await sql`INSERT INTO capybara.eval_runs
      (id, org_id, set_id, mode, candidate, status, token_cap, cases_total, estimate, created_by)
      VALUES (${evalRunId}, ${org}, ${set}, 'run', '{}', 'running', 10000, 1, '{}', ${owner})`.execute(
      db.db,
    );
    const seeder = new EvalReplaySeeder(db, log, log.txHost);
    await seeder.seed({
      evalRunId,
      orgId: org,
      agentId: agent,
      source: "web",
      accountId: owner,
      conversationId: id,
      runId: randomUUID(),
      runStartedSeq: 2,
      consumed: 0,
      seeds: [
        {
          seq: 1,
          type: reply.type,
          payload: reply.payload,
          runId: null,
          createdAt: new Date().toISOString(),
        },
      ],
      trigger: 1,
      agentVersion: 1,
      model: { provider: "fake", model: "fake-1" },
      catalog: undefined,
      runContext: undefined,
      pluginContexts: [],
      projectRoot: undefined,
    });
    await log.append(id, [reply]);
    expect((await log.readAfter(id, 0, 10)).map((e) => e.type)).toEqual([
      "assistant_message",
      "run_started",
      "assistant_message",
    ]);
    expect(await rows(id)).toEqual([]);
  }));

it("does not surface child or deleted output", () =>
  withOrgScope(org, async () => {
    for (const kind of ["subagent", "chat"] as const) {
      const id = await conversation(kind);
      if (kind === "chat")
        await db
          .updateTable("conversations")
          .set({ deleted_at: new Date() })
          .where("id", "=", id)
          .execute();
      await log.append(id, [reply]);
      expect(await rows(id)).toEqual([]);
    }
  }));

it("rolls back with the log and coalesces owner hints only after commit", () =>
  withOrgScope(org, async () => {
    const id = await conversation();
    const publish = vi.spyOn(hints, "publish");
    await expect(
      log.txHost.run(async () => {
        await log.appendIn(id, [reply]);
        expect(await rows(id)).toEqual([position(id, 1)]);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await rows(id)).toEqual([]);
    expect(await log.readAfter(id, 0, 10)).toEqual([]);
    await log.txHost.run(async () => {
      await log.appendIn(id, [reply]);
      await log.appendIn(id, [reply]);
      expect(publish).not.toHaveBeenCalled();
    });
    expect(await rows(id)).toEqual([position(id, 2)]);
    expect(publish.mock.calls).toEqual([[[acctTopic(owner)], { kind: "conversation-state" }]]);
  }));

it("enforces org isolation and bounds, separates owners and cascades on purge", async () => {
  const id = await withOrgScope(org, async () => {
    const id = await conversation();
    await log.append(id, [reply]);
    for (const patch of [{ latest_seq: 0 }, { read_seq: -1 }, { read_seq: 2 }]) {
      await expect(
        db
          .updateTable("conversation_output_reads")
          .set(patch)
          .where("conversation_id", "=", id)
          .execute(),
      ).rejects.toMatchObject({ code: "23514" });
    }
    await db
      .updateTable("conversation_output_reads")
      .set({ read_seq: 1 })
      .where("conversation_id", "=", id)
      .execute();
    await db.updateTable("conversations").set({ account_id: other }).where("id", "=", id).execute();
    const publish = vi.spyOn(hints, "publish");
    await log.append(id, [reply]);
    expect(publish.mock.calls).toEqual([[[acctTopic(other)], { kind: "conversation-state" }]]);
    return id;
  });
  await withOrgScope(randomUUID(), async () => {
    expect(await rows(id)).toEqual([]);
    const update = await db
      .updateTable("conversation_output_reads")
      .set({ read_seq: 0 })
      .where("conversation_id", "=", id)
      .executeTakeFirst();
    expect(update.numUpdatedRows).toBe(0n);
    await expect(
      db
        .insertInto("conversation_output_reads")
        .values({
          org_id: org,
          conversation_id: id,
          account_id: randomUUID(),
          latest_seq: 1,
        })
        .execute(),
    ).rejects.toMatchObject({ code: "42501" });
  });
  await withOrgScope(org, async () => {
    expect(await rows(id)).toEqual(
      expect.arrayContaining([position(id, 1, 1), position(id, 2, 0, other)]),
    );
    await db.deleteFrom("conversations").where("id", "=", id).execute();
    expect(await rows(id)).toEqual([]);
  });
});
