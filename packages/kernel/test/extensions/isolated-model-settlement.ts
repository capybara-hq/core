import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import type { createDb } from "../../src/db/pool.js";
import { ConversationMedia } from "../../src/files/conversation-media.js";
import { LibraryFilesService } from "../../src/files/library-files.service.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { ModelEmbeddings } from "../../src/models/embeddings.js";
import { CompactionSettingsService } from "../../src/runtime/compaction-settings.service.js";
import { runModelStep } from "../../src/runtime/model-call.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { StepLog } from "../../src/runtime/step-log.js";
import {
  modelUsageJobId,
  USAGE_REPORT_QUEUE,
  UsageReportJobs,
  usageReportJobId,
} from "../../src/runtime/usage-report-jobs.js";
import { embedConsumer } from "../fixtures/plugins/embed-consumer/index.js";
import { imageConsumer } from "../fixtures/plugins/image-consumer/index.js";
import type { TestKernel } from "../helpers/runs.js";

export interface Settlement {
  k: TestKernel;
  raw: ReturnType<typeof createDb>;
  org: string;
  registry: ProviderRegistry;
}
function records({ raw, org }: Settlement) {
  const db = kernelDb(raw);
  return {
    rows: () =>
      db
        .selectFrom("model_usage")
        .selectAll()
        .where("org_id", "=", org)
        .orderBy("occurred_at")
        .execute(),
    jobs: () =>
      db
        .selectFrom("outbox")
        .select(["job_id", "data"])
        .where("queue", "=", USAGE_REPORT_QUEUE)
        .where("org_id", "=", org)
        .orderBy("id")
        .execute(),
  };
}

export async function chatSettlement(
  ctx: Settlement,
  agent: AgentDefinition,
  conv: string,
  owner: string,
  image: string,
) {
  const {
    org,
    raw,
    k: { app },
    registry,
  } = ctx;
  const eventLog = app.get(EventLog);
  const media = app.get(ConversationMedia);
  const files = app.get(LibraryFilesService);
  const blocks = await app
    .get(TransactionHost)
    .run(() => files.attachForMessage(org, conv, owner, [image], 1));
  await eventLog.append(conv, [
    {
      type: "user_message",
      payload: {
        authorAccountId: owner,
        content: [{ type: "text", text: "echo:verified" }, ...blocks],
      },
    },
  ]);
  await sql`INSERT INTO capybara.model_prices (provider,model,input_per_mtok,output_per_mtok) VALUES ('model-fake','fake-1',2,3)`.execute(
    raw,
  );
  const read = async () =>
    (
      await sql<{
        seq: string;
        payload: { priceSnapshot: unknown; inputTokens: number };
      }>`SELECT seq,payload FROM capybara.conversation_events WHERE conversation_id=${conv} AND org_id=${org} AND type='usage' ORDER BY seq`.execute(
        raw,
      )
    ).rows;
  const step = () =>
    runModelStep(
      {
        db: kernelDb(raw),
        eventLog,
        stepLog: app.get(StepLog),
        registry,
        config: app.get(KernelConfigService),
        compactionSettings: app.get(CompactionSettingsService),
        tools: { forAgent: async () => ({ tools: [], unavailable: [] }) },
        log: createLogger("error", { write: () => {} }),
        media: { info: media.mediaInfo.bind(media), fetch: media.fetchMedia.bind(media) },
      },
      {
        orgId: org,
        conversationId: conv,
        agent,
        agentVersion: 1,
        source: "web",
        runId: randomUUID(),
        step: 1,
        absorbedUpToSeq: 1000000,
        signal: new AbortController().signal,
        sink: () => {},
      },
    );
  const { rows, jobs } = records(ctx);
  const priorRows = await rows();
  const priorJobs = await jobs();
  const unavailable = vi
    .spyOn(media, "fetchMedia")
    .mockRejectedValue(new Error("transient read failure"));
  try {
    await expect(step()).rejects.toMatchObject({ code: "run.storage_unavailable" });
    expect(unavailable.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(await read()).toEqual([]);
    expect(await jobs()).toEqual(priorJobs);
  } finally {
    unavailable.mockRestore();
  }
  await step();
  const usage = await read();
  expect(usage).toHaveLength(1);
  const entry = usage[0];
  if (!entry) throw new Error("Missing chat usage");
  expect(entry.payload.inputTokens).toBeGreaterThan(0);
  expect(entry.payload.priceSnapshot).toMatchObject({
    status: "priced",
    currency: "USD",
    inputPerMTok: "2",
    outputPerMTok: "3",
  });
  expect(await rows()).toEqual(priorRows);
  const seq = Number(entry.seq);
  expect((await jobs()).slice(priorJobs.length)).toEqual([
    { job_id: usageReportJobId(conv, seq), data: { conversationId: conv, seq } },
  ]);
  await sql`UPDATE capybara.model_prices SET input_per_mtok=9 WHERE provider='model-fake' AND model='fake-1'`.execute(
    raw,
  );
  expect(await read()).toEqual(usage);
}

export async function rowSettlement(ctx: Settlement, thumbnail: Buffer, withdraw: () => void) {
  const {
    raw,
    org,
    k: { app },
    registry,
  } = ctx;
  const { jobs, rows } = records(ctx);
  const em = embedConsumer().ctx,
    im = imageConsumer().ctx;
  if (!em || !im) throw new Error("Missing consumer");
  const embed = (input: string[]) =>
    em.models.embed({ orgId: org, purpose: "embed-consumer.memory", input });
  const generate = () =>
    im.models.generateImage({
      orgId: org,
      purpose: "image-consumer.art",
      prompt: "cat",
      referenceImages: [{ mediaType: "image/png", data: thumbnail.toString("base64") }],
    });
  // Only swap resolution inside this test. Purpose, enabled checks, hooks and accounting
  // use the application's services. The fixture registry carries the config-free test grant.
  const resolve = vi
    .spyOn(app.get(ProviderRegistry), "resolve")
    .mockImplementation(registry.resolve.bind(registry));
  const prior = await jobs();
  try {
    await sql`INSERT INTO capybara.model_prices (provider,model,input_per_mtok,output_per_mtok) VALUES ('model-fake','emb-1',1,0)`.execute(
      raw,
    );
    await expect(embed(["test"])).resolves.toMatchObject({ dimensions: 8 });
    const [first] = await rows();
    expect(first).toMatchObject({
      model: "emb-1",
      input_tokens: 1,
      price_snapshot: { status: "priced", currency: "USD", inputPerMTok: "1" },
    });
    await sql`UPDATE capybara.model_prices SET input_per_mtok=7 WHERE provider='model-fake' AND model='emb-1'`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.deployment_settings (key,value) VALUES ('priceCurrency','"CNY"')`.execute(
      raw,
    );
    await expect(embed(["abcd", "abcde", "abcdefghi", "a", "fail:server"])).rejects.toMatchObject({
      kind: "server",
    });
    expect((await generate()).images).toHaveLength(1);
    const charged = await rows();
    expect(charged).toHaveLength(3);
    expect(charged[0]).toEqual(first);
    expect(charged[1]).toMatchObject({
      model: "emb-1",
      input_tokens: 7,
      price_snapshot: { status: "priced", currency: "CNY", inputPerMTok: "7" },
    });
    expect(charged[2]).toMatchObject({
      model: "img-1",
      output_images: 1,
      price_snapshot: { status: "unpriced", currency: "CNY" },
    });
    const committed = await jobs();
    expect(committed.slice(prior.length)).toEqual(
      charged.map(({ id }) => ({ job_id: modelUsageJobId(id), data: { usageId: id } })),
    );
    await expect(embed(["x".repeat(2049)])).rejects.toMatchObject({ kind: "invalid_request" });
    const purpose = "embed-consumer.memory";
    await expect(
      app
        .get(ModelEmbeddings)
        .embed(
          "embed-consumer",
          [{ purpose, kind: "embedding", label: { en: "Memory", zh: "记忆" } }],
          { orgId: org, purpose, input: ["denied"] },
          new AbortController().signal,
          {
            has: () => true,
            run: async () => ({
              allowed: false as const,
              plugin: "dlp",
              reason: "blocked",
              cause: "deny" as const,
            }),
          },
        ),
    ).rejects.toMatchObject({ code: "model.hook_denied" });
    withdraw();
    await expect(embed(["test"])).rejects.toMatchObject({ kind: "aborted" });
    expect(await rows()).toEqual(charged);
    expect(await jobs()).toEqual(committed);
    const usage = app.get(UsageReportJobs);
    const owe = usage.oweModelUsage.bind(usage);
    const fault = vi.spyOn(usage, "oweModelUsage").mockImplementationOnce(async (...args) => {
      await owe(...args);
      throw new Error("rollback after enqueue");
    });
    try {
      await expect(embed(["rollback"])).rejects.toThrow("rollback after enqueue");
    } finally {
      fault.mockRestore();
    }
    expect(await rows()).toEqual(charged);
    expect(await jobs()).toEqual(committed);
  } finally {
    resolve.mockRestore();
    await sql`DELETE FROM capybara.deployment_settings WHERE key='priceCurrency'`.execute(raw);
  }
}
