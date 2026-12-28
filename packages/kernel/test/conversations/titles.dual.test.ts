import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import { Job, type Queue } from "bullmq";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import type { LocalTitleKey } from "../../src/conversations/external/service/title-claim.js";
import { localTitleJobId, TITLE_QUEUE, type TitleJob } from "../../src/conversations/titles.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { ModelPurposesService } from "../../src/models/purposes.js";
import { TitleProcessor } from "../../src/runtime/run-processors.js";
import {
  barrierArrivals,
  openBarrier,
  scriptRules,
} from "../fixtures/plugins/model-script/index.js";
import { eventLogFor, legacyDbFor } from "../helpers/conversations.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  enableExtensions,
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
import { runTitleJob } from "../helpers/runtime.js";
import { localTitleFixture } from "./local-title-fixture.js";

const plugin = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));

let pgc: TestContainer;
let rd: TestContainer;
let rawA: ReturnType<typeof createDb>;
let rawB: ReturnType<typeof createDb>;
let dbA: KernelSchemaDb;
let dbB: KernelSchemaDb;
let a: TestKernel;
let b: TestKernel;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  rawA = createDb(pgc.url, 3);
  rawB = createDb(pgc.url, 3);
  dbA = legacyDbFor(rawA);
  dbB = legacyDbFor(rawB);
  const cfg = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      db: { rls: "enforce" },
      extensions: [MODEL_FAKE, plugin("model-script"), plugin("usage-b")],
    },
  );
  a = await startKernel(cfg);
  b = await startKernel(cfg);
});
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([rawA?.destroy(), rawB?.destroy()]);
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const titleUsage = async (id: string) =>
  (await eventsOf(dbA, id)).filter(
    (e) => e.type === "usage" && (e.payload as { purpose?: string }).purpose === "title",
  );

describe("titles on two replicas", () => {
  let owner: Req;
  let orgId: string;
  let agentId: string;
  let ownerId: string;

  beforeAll(async () => {
    ownerId = (
      await a.app
        .get(AccountsService)
        .createLocal({ login: "owner", password: PW, displayName: "O" })
    ).id;
    owner = await session(a, "owner");
    orgId = await createOrgWithProviders(a, owner);
    agentId = await createAgent(owner, orgId);
  });

  it("conversations finishing on either replica get one title and one usage event each", async () => {
    const convs = await Promise.all([1, 2, 3, 4].map(() => createConv(owner, orgId, agentId)));
    await Promise.all(convs.map((c, i) => postMessage(owner, orgId, c, `echo:topic ${i}`)));
    for (const c of convs) await waitForTerminal(dbA, c, 1, 30_000);
    for (const c of convs) {
      await waitFor(
        async () =>
          (
            await dbA
              .selectFrom("conversations")
              .select("title")
              .where("id", "=", c)
              .executeTakeFirstOrThrow()
          ).title !== null,
        20_000,
        "title",
      );
    }
    await sleep(500);
    for (const c of convs) expect(await titleUsage(c)).toHaveLength(1);
  });

  it("the same attempt executed concurrently by two replicas: one call, one title, one usage", async () => {
    const conv = await createConv(owner, orgId, agentId);
    const seed = eventLogFor(dbA, { publish: async () => {} });
    await seed.append(conv, [
      {
        type: "user_message",
        payload: { content: [{ type: "text", text: "budget" }], authorAccountId: ownerId },
      },
      {
        type: "assistant_message",
        payload: { step: 0, content: [{ type: "text", text: "Ok." }], stopReason: "end_turn" },
      },
    ]);
    let calls = 0;
    const purposes = (name: string): Pick<ModelPurposesService, "chat"> => ({
      chat: async () => {
        calls++;
        await sleep(200);
        return {
          content: [{ type: "text", text: `Title ${name}` }],
          stopReason: "end_turn",
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          provider: "model-fake",
          model: "fake-1",
        };
      },
    });
    const replica = (db: KernelSchemaDb, name: string) =>
      runTitleJob(
        {
          db,
          eventLog: eventLogFor(db, { publish: async () => {} }),
          purposes: purposes(name),
          log: console,
        },
        conv,
        0,
      );
    await Promise.all([replica(dbA, "A"), replica(dbB, "B")]);
    expect(calls).toBe(1);
    expect(await titleUsage(conv)).toHaveLength(1);
    const row = await dbA
      .selectFrom("conversations")
      .select(["title", "title_attempts"])
      .where("id", "=", conv)
      .executeTakeFirstOrThrow();
    expect(row.title_attempts).toBe(1);
    expect(row.title).toMatch(/^Title [AB]$/);
  });
});

describe("local titles on two replicas", () => {
  let owner: Req;
  let orgId: string;
  let accountId: string;

  beforeAll(async () => {
    accountId = (
      await a.app
        .get(AccountsService)
        .createLocal({ login: "local-owner", displayName: "Owner", password: PW })
    ).id;
    owner = await session(a, "local-owner");
    orgId = await createOrgWithProviders(a, owner, "Local titles");
    const db = a.app.get(KernelDb);
    await enableExtensions(db.pool, orgId, "usage-b");
    await withOrgScope(orgId, () =>
      db
        .insertInto("model_purpose_mappings")
        .values({
          org_id: orgId,
          purpose: "title",
          provider: "model-script",
          model: "script-1",
          params: "{}",
        })
        .execute(),
    );
  });

  beforeEach(() => {
    // Core has no local target plugin. Keep the owner and device authorization checks real.
    for (const replica of [a, b]) {
      const serving = replica.app.get(ExtensionPointServing);
      const serves = serving.serves.bind(serving);
      vi.spyOn(serving, "serves").mockImplementation(
        async (org, point, extension, ...rest) =>
          (org === orgId && point === TARGET_POINT && extension === "local-agents") ||
          serves(org, point, extension, ...rest),
      );
    }
  });
  afterEach(() => {
    scriptRules([]);
    vi.restoreAllMocks();
  });

  function receive(k: TestKernel, key: LocalTitleKey) {
    const queue = k.app.get<Queue>(getQueueToken(TITLE_QUEUE));
    return k.app
      .get(TitleProcessor)
      .process(new Job<TitleJob>(queue, "local-title", key, {}, localTitleJobId(key)));
  }

  async function checkUsage(id: string) {
    const usage = await b.app
      .get(KernelDb)
      .selectFrom("conversation_events")
      .select(["seq", "payload", "idem_key", "run_id"])
      .where("conversation_id", "=", id)
      .where("type", "=", "usage")
      .execute();
    expect(usage).toMatchObject([
      {
        idem_key: "usage_title:0",
        run_id: null,
        payload: {
          purpose: "title",
          provider: "model-script",
          model: "script-1",
          inputTokens: 10,
          outputTokens: 5,
        },
      },
    ]);
    await expect
      .poll(
        async () => {
          const res = await owner({
            method: "GET",
            url: `/plugins/usage-b/seen?eventId=${id}/${usage[0]?.seq}`,
          });
          return (res.json() as { calls: number }).calls;
        },
        { timeout: 15000 },
      )
      .toBe(1);
  }

  it.each(["duplicate delivery", "manual rename", "archive", "competing title", "deletion"])(
    "settles one local title attempt across replicas during %s",
    async (race) => {
      await withOrgScope(orgId, async () => {
        const { id, key } = await localTitleFixture(a, orgId, accountId).claimFixture();
        const edits = b.app.get(ConversationsService);
        const db = b.app.get(KernelDb);
        const row = () =>
          db
            .selectFrom("conversations")
            .select([
              "title",
              "title_source",
              "local_title_candidate",
              "title_attempts",
              "archived_at",
              "deleted_at",
            ])
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
        const changed = [a, b].map((k) => vi.spyOn(k.app.get(EventLog), "publishChanged"));
        scriptRules([
          { reply: { text: "First exchange", barrier: { name: id, count: 2, timeoutMs: 30000 } } },
        ]);
        const first = receive(a, key);
        const duplicate = race === "duplicate delivery" ? receive(b, key) : undefined;
        const pending = Promise.all([first, duplicate]);
        let prior: Awaited<ReturnType<typeof row>>;
        try {
          await Promise.race([
            expect.poll(() => barrierArrivals(id), { timeout: 15000 }).toBe(1),
            pending.then(() => {
              throw new Error("Title job finished before provider barrier");
            }),
          ]);
          // The losing processor must return while the winning request is still blocked.
          if (duplicate) await Promise.race([first, duplicate]);
          if (race === "manual rename") await edits.rename(orgId, id, accountId, "Chosen");
          if (race === "archive") await edits.setArchived(orgId, id, accountId, true);
          if (race === "deletion") await edits.remove(orgId, id, accountId);
          // Simulate a verified tool title superseding the placeholder. There is no native producer yet.
          if (race === "competing title")
            await db
              .updateTable("conversations")
              .where("id", "=", id)
              .set({ title: "Tool title", local_title_candidate: null })
              .execute();
          prior = await row();
          for (const spy of changed) spy.mockClear();
        } finally {
          openBarrier(id);
          await pending;
        }
        await receive(b, key);
        expect(barrierArrivals(id)).toBe(1);
        const titles = changed
          .flatMap((spy) => spy.mock.calls)
          .filter(([conversation, kind]) => conversation === id && kind === "title");
        expect(titles).toHaveLength(race === "duplicate delivery" ? 1 : 0);
        expect(prior.title_attempts).toBe(1);
        expect(await row()).toEqual(
          race === "duplicate delivery"
            ? {
                ...prior,
                title: "First exchange",
                title_source: "generated",
                local_title_candidate: null,
              }
            : prior,
        );
        await checkUsage(id);
      });
    },
  );
});
