import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import { Job, type Queue } from "bullmq";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import type { LocalTitleKey } from "../../src/conversations/external/service/title-claim.js";
import { localTitleJobId, TITLE_QUEUE, type TitleJob } from "../../src/conversations/titles.js";
import { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TitleProcessor } from "../../src/runtime/run-processors.js";
import {
  barrierArrivals,
  openBarrier,
  scriptRules,
} from "../fixtures/plugins/model-script/index.js";
import {
  createOrgWithProviders,
  enableExtensions,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { localTitleFixture } from "./local-title-fixture.js";

let pg: TestContainer, redis: TestContainer, a: TestKernel, b: TestKernel;
let owner: Req, orgId: string, accountId: string;
const plugin = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const cfg = runConfig(
    { pg: pg.url, redis: redis.url },
    {
      roles: ["api", "worker"],
      db: { rls: "enforce" },
      extensions: [plugin("model-script"), plugin("usage-b")],
    },
  );
  a = await startKernel(cfg);
  b = await startKernel(cfg);
  accountId = (
    await a.app
      .get(AccountsService)
      .createLocal({ login: "owner", displayName: "Owner", password: PW })
  ).id;
  owner = await session(a, "owner");
  orgId = await createOrgWithProviders(a, owner);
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
afterAll(async () => {
  scriptRules([]);
  vi.restoreAllMocks();
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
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
