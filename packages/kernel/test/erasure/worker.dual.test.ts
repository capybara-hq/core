import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { erasureJobId } from "../../src/erasure/jobs.js";
import { ErasureRequests } from "../../src/erasure/requests.js";
import { ErasureSweep } from "../../src/erasure/sweep.job.js";
import { ErasureWorker } from "../../src/erasure/worker.js";
import { BlobObjects, blobDeleteJobId } from "../../src/files/blob-objects.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_RELAY_JOB, OutboxRelay } from "../../src/infra/outbox/outbox.relay.js";
import { OrgsService } from "../../src/orgs/orgs.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { modelUsageJobId, USAGE_REPORT_QUEUE } from "../../src/runtime/usage-report-jobs.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { accountsFor } from "../helpers/identity.js";
import { drainOutbox } from "../helpers/outbox.js";
import { gate, PW, runConfig, startKernelUnscheduled, type TestKernel } from "../helpers/runs.js";

let pg: TestContainer;
let redis: TestContainer;
let s3: TestS3;
let db: KernelSchemaDb;
let first: TestKernel;
let second: TestKernel;
let queue: Queue;
const old = () => new Date(Date.now() - 45 * 86_400_000);

beforeAll(async () => {
  [pg, redis, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
  db = kernelDb(createDb(pg.url, 5));
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    {
      roles: ["worker"],
      retention: { destructiveEnabled: true, erasureEnabled: true },
      extensions: [fakeExtensionEntry("fake-object-store")],
      extensionConfig: {
        "fake-object-store": {
          endpoint: s3.endpoint,
          region: s3.region,
          bucket: s3.bucket,
          accessKeyId: s3.accessKey,
          secretAccessKey: s3.secretKey,
          forcePathStyle: true,
        },
      },
    },
  );
  // BullMQ pauses consumption only. Disable both periodic ticks so this suite can drive the relay.
  first = await startKernelUnscheduled(config, [OUTBOX_RELAY_JOB]);
  second = await startKernelUnscheduled(config, [OUTBOX_RELAY_JOB]);
  queue = first.app.get(getQueueToken(MAINTENANCE_QUEUE_NAME));
  await queue.pause();
});

afterAll(async () => {
  await Promise.all([first?.close(), second?.close()]);
  await db?.destroy();
  await Promise.all([pg?.stop(), redis?.stop(), s3?.stop()]);
});

async function verifyFixture(
  requestId: string,
  blockers = ["external-cleanup-unverified", "catalog-or-tool-ownership-unverified"],
) {
  await db
    .insertInto("audit_events")
    .values(
      blockers.map((blocker) => ({
        action: "data_erasure.external_verified",
        target: requestId,
        detail: JSON.stringify({
          blocker,
          reason: "Fixture confirms fake provider cleanup",
          evidence: "fixture",
        }),
      })),
    )
    .execute();
}

const work = (id: string) =>
  db.selectFrom("data_erasure_requests").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

const run = (kernel: TestKernel, id: string, generation: number) =>
  kernel.app.get(ErasureWorker).run(id, erasureJobId(id, generation));

async function orgFixture(hold = old(), plugins: string[] = [], verified = true) {
  const orgId = randomUUID();
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: "Fixture", deleted_at: hold })
    .execute();
  const req = await withOrgScope(orgId, () =>
    first.app
      .get(TransactionHost)
      .run(() => first.app.get(ErasureRequests).enqueue("org", orgId, { plugins })),
  );
  if (verified) await verifyFixture(req.id);
  return { orgId, id: req.id };
}

async function stepUntil(
  id: string,
  stage: string,
  when: (row: Awaited<ReturnType<typeof work>>) => boolean = () => true,
) {
  for (let step = 0; step < 40; step++) {
    const row = await work(id);
    if (row.stage === stage && when(row)) return row;
    expect(row.blocked_reason).toBeNull();
    await run(step % 2 === 0 ? first : second, id, row.generation);
  }
  throw new Error(`Erasure did not reach ${stage}`);
}

it("keeps a tombstone and work intact while the separate erasure gate is off", async () => {
  const f = await orgFixture();
  const cfg = first.app.get(KernelConfigService);
  const get = vi.spyOn(cfg, "get").mockReturnValue({
    ...cfg.get(),
    retention: { destructiveEnabled: true, erasureEnabled: false },
  });
  try {
    await run(first, f.id, 0);
    expect(await work(f.id)).toMatchObject({ stage: "pending", generation: 0 });
    expect(await db.selectFrom("orgs").select("id").where("id", "=", f.orgId).execute()).toEqual([
      { id: f.orgId },
    ]);
  } finally {
    get.mockRestore();
  }
});

it("owes the org erasure from its normal owner deletion even while workers are gated off", async () => {
  const orgId = randomUUID();
  const actor = await accountsFor(db).createLocal({
    login: "erasure-owner",
    password: PW,
    displayName: "Owner",
  });
  await db.insertInto("orgs").values({ id: orgId, slug: orgId, name: "Fixture" }).execute();
  await db
    .insertInto("memberships")
    .values({ org_id: orgId, account_id: actor.id, role: "owner" })
    .execute();
  const cfg = first.app.get(KernelConfigService);
  const get = vi.spyOn(cfg, "get").mockReturnValue({
    ...cfg.get(),
    retention: { destructiveEnabled: true, erasureEnabled: false },
  });
  try {
    await withOrgScope(orgId, () => first.app.get(OrgsService).softDelete(orgId, actor));
    const request = await db
      .selectFrom("data_erasure_requests")
      .selectAll()
      .where("target_id", "=", orgId)
      .executeTakeFirstOrThrow();
    expect(request).toMatchObject({ stage: "pending", generation: 0 });
    await run(first, request.id, request.generation);
    expect(await work(request.id)).toMatchObject({ stage: "pending", generation: 0 });
  } finally {
    get.mockRestore();
  }
});

it("advances only once when two replicas handle the same generation", async () => {
  const f = await orgFixture();
  await Promise.all([run(first, f.id, 0), run(second, f.id, 0)]);
  expect(await work(f.id)).toMatchObject({ stage: "roots", generation: 1 });
  await run(second, f.id, 0);
  expect(await work(f.id)).toMatchObject({ stage: "roots", generation: 1 });
});

it("does not release the object prefix during the recovery hold", async () => {
  const f = await orgFixture(new Date());
  const store = first.app.get(StorageService).kernel(f.orgId);
  await store.put("pending.txt", new Uint8Array([1]), { contentType: "text/plain" });
  const row = await stepUntil(f.id, "objects");
  await run(second, f.id, row.generation);
  expect(await work(f.id)).toMatchObject({ stage: "objects", blocked_reason: "recovery-hold" });
  expect(await store.head("pending.txt")).not.toBeNull();
});

it("preserves source data while previously approved plugin data has no disposition", async () => {
  const f = await orgFixture(old(), [], false);
  await run(first, f.id, 0);
  expect(await work(f.id)).toMatchObject({
    stage: "pending",
    blocked_reason: "external-cleanup-unverified",
  });
  expect(await db.selectFrom("orgs").select("id").where("id", "=", f.orgId).execute()).toHaveLength(
    1,
  );
});

it("rechecks an earlier prefix purge and resumes on another replica after a storage failure", async () => {
  const f = await orgFixture();
  await db
    .updateTable("orgs")
    .set({ storage_purged_at: old() })
    .where("id", "=", f.orgId)
    .execute();
  const survivor = randomUUID();
  await db.insertInto("orgs").values({ id: survivor, slug: survivor, name: "Other" }).execute();
  await db
    .insertInto("audit_events")
    .values([
      { org_id: f.orgId, action: "org.deleted" },
      { org_id: survivor, action: "org.created" },
    ])
    .execute();
  await db
    .insertInto("extension_lane_demand")
    .values(
      [f.orgId, survivor, null].map((orgId) => ({
        plugin: "erasure-demand",
        revision: "fixture",
        mode: orgId === null ? ("deployment" as const) : ("org" as const),
        org_id: orgId,
        sampled_at: new Date(),
        unary_demand: 1,
        stream_demand: 0,
      })),
    )
    .execute();
  const storageA = first.app.get(StorageService);
  const storageB = second.app.get(StorageService);
  await storageA
    .kernel(f.orgId)
    .put("late.txt", new Uint8Array([1]), { contentType: "text/plain" });
  await storageB
    .kernel(survivor)
    .put("keep.txt", new Uint8Array([1]), { contentType: "text/plain" });
  const prefix = await stepUntil(f.id, "prefix");
  const failed = vi
    .spyOn(storageA, "deleteVerifiedOrg")
    .mockRejectedValueOnce(new Error("fixture storage failure"));
  try {
    await expect(run(first, f.id, prefix.generation)).rejects.toThrow("fixture storage failure");
    expect(await work(f.id)).toMatchObject({
      stage: "prefix",
      blocked_reason: "storage-unverified",
    });
  } finally {
    failed.mockRestore();
  }
  await db
    .updateTable("data_erasure_requests")
    .set({ due_at: sql<Date>`now() - interval '1 second'` })
    .where("id", "=", f.id)
    .execute();
  const retry = await work(f.id);
  await run(second, f.id, retry.generation);
  const done = await stepUntil(f.id, "done");
  expect(done).toMatchObject({ target_id: null, org_id: null, progress: null });
  expect(await db.selectFrom("orgs").select("id").where("id", "=", f.orgId).execute()).toEqual([]);
  expect(
    await db.selectFrom("audit_events").select("org_id").where("org_id", "=", survivor).execute(),
  ).toEqual([{ org_id: survivor }]);
  expect(
    await db
      .selectFrom("extension_lane_demand")
      .select("org_id")
      .where("plugin", "=", "erasure-demand")
      .orderBy("org_id")
      .execute(),
  ).toEqual([{ org_id: survivor }, { org_id: null }]);
  expect(await storageB.kernel(f.orgId).head("late.txt")).toBeNull();
  expect(await storageB.kernel(survivor).head("keep.txt")).not.toBeNull();
});

it("keeps the old storage data when the configured provider changes", async () => {
  const f = await orgFixture();
  const before = first.app.get(StorageService);
  await before
    .kernel(f.orgId)
    .put("still-owned", new Uint8Array([1]), { contentType: "text/plain" });
  const prefix = await stepUntil(f.id, "prefix");
  const rotated = vi
    .spyOn(second.app.get(StorageService), "erasureIdentity")
    .mockReturnValue("alternate-store");
  try {
    await run(second, f.id, prefix.generation);
    expect(await work(f.id)).toMatchObject({
      stage: "prefix",
      blocked_reason: "storage-provider-changed",
    });
    expect(await before.kernel(f.orgId).head("still-owned")).not.toBeNull();
  } finally {
    rotated.mockRestore();
  }
});

it("re-owes an interrupted blob deletion and settles it on the other replica", async () => {
  const f = await orgFixture();
  const row = await stepUntil(f.id, "objects");
  const blobId = randomUUID();
  const key = `blobs/${blobId}`;
  const store = second.app.get(StorageService).kernel(f.orgId);
  await store.put(key, new Uint8Array([1]), { contentType: "text/plain" });
  await db
    .insertInto("blobs")
    .values({
      id: blobId,
      org_id: f.orgId,
      object_key: key,
      size: "1",
      status: "deleting",
      dedup_after: old(),
    })
    .execute();
  await run(first, f.id, row.generation);
  await drainOutbox(second.app, { jobId: blobDeleteJobId(blobId) });
  await expect.poll(() => queue.getJobState(blobDeleteJobId(blobId))).toBe("waiting");
  await withOrgScope(f.orgId, () =>
    second.app.get(BlobObjects).deleteBlob({ orgId: f.orgId, blobId }),
  );
  expect(await store.head(key)).toBeNull();
  expect(await db.selectFrom("blobs").select("id").where("id", "=", blobId).execute()).toEqual([]);
});

it("keeps standalone usage for a dead outbox row and a legacy queued delivery", async () => {
  const f = await orgFixture();
  const usageId = randomUUID();
  const jobId = modelUsageJobId(usageId);
  const row = await stepUntil(f.id, "rows");
  await db
    .insertInto("model_usage")
    .values({
      id: usageId,
      org_id: f.orgId,
      extension: "fixture",
      purpose: "embedding",
      provider: "fixture",
      model: "fixture",
      input_tokens: 12,
      reported_at: old(),
    })
    .execute();
  await db
    .insertInto("outbox")
    .values({
      org_id: f.orgId,
      queue: USAGE_REPORT_QUEUE,
      job_name: "usage-report",
      job_id: jobId,
      data: JSON.stringify({ usageId }),
      dead_at: old(),
    })
    .execute();
  await run(first, f.id, row.generation);
  expect(await work(f.id)).toMatchObject({ stage: "rows", blocked_reason: "usage-delivery" });
  await db.deleteFrom("outbox").where("job_id", "=", jobId).execute();
  await db
    .updateTable("data_erasure_requests")
    .set({ due_at: old() })
    .where("id", "=", f.id)
    .execute();
  const pending = first.app.get<Queue>(getQueueToken(USAGE_REPORT_QUEUE));
  await pending.pause();
  try {
    await pending.add("usage-report", { usageId }, { jobId });
    await run(second, f.id, (await work(f.id)).generation);
    expect(await work(f.id)).toMatchObject({ stage: "rows", blocked_reason: "usage-delivery" });
    expect(
      await db.selectFrom("model_usage").select("id").where("id", "=", usageId).execute(),
    ).toEqual([{ id: usageId }]);
  } finally {
    const owned = await pending.getJob(jobId);
    await owned?.remove();
    await pending.resume();
  }
  await db
    .updateTable("model_usage")
    .set({ reported_at: null })
    .where("id", "=", usageId)
    .execute();
  await db
    .updateTable("data_erasure_requests")
    .set({ due_at: old() })
    .where("id", "=", f.id)
    .execute();
  await run(first, f.id, (await work(f.id)).generation);
  expect(await work(f.id)).toMatchObject({ stage: "rows", blocked_reason: "usage-delivery" });
  expect(
    await db.selectFrom("model_usage").select("id").where("id", "=", usageId).execute(),
  ).toEqual([{ id: usageId }]);
});

it("scrubs an account receipt and erases avatar bytes without touching a different account", async () => {
  const accountId = randomUUID();
  const other = randomUUID();
  await db
    .insertInto("accounts")
    .values([
      {
        id: accountId,
        display_name: "Erased",
        status: "disabled",
        erasure_requested: true,
        updated_at: old(),
      },
      { id: other, display_name: "Keep" },
    ])
    .execute();
  const store = first.app.get(StorageService).deployment();
  await store.put(`account-avatars/${accountId}/gone`, new Uint8Array([1]), {
    contentType: "image/png",
  });
  await store.put(`account-avatars/${other}/kept`, new Uint8Array([1]), {
    contentType: "image/png",
  });
  const req = await asPlatform("create a fenced account erasure fixture", () =>
    first.app
      .get(TransactionHost)
      .run(() => first.app.get(ErasureRequests).enqueue("account", accountId)),
  );
  await verifyFixture(req.id);
  const receipt = await stepUntil(req.id, "done");
  expect(receipt).toMatchObject({ target_id: null, progress: null });
  expect(
    await db.selectFrom("accounts").select("id").where("id", "=", accountId).execute(),
  ).toEqual([]);
  expect(await store.head(`account-avatars/${accountId}/gone`)).toBeNull();
  expect(await store.head(`account-avatars/${other}/kept`)).not.toBeNull();
});

it("erases an account while retaining another person's append-only operation history", async () => {
  const accountId = randomUUID();
  const author = randomUUID();
  const orgId = randomUUID();
  const agentId = randomUUID();
  const conversationId = randomUUID();
  await db
    .insertInto("accounts")
    .values([
      {
        id: accountId,
        display_name: "Erase",
        status: "disabled",
        erasure_requested: true,
        updated_at: old(),
      },
      { id: author, display_name: "Reviewer" },
    ])
    .execute();
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: "Reviewer organization" })
    .execute();
  await db
    .insertInto("agents")
    .values({
      id: agentId,
      org_id: orgId,
      owner_account_id: author,
      visibility: "private",
      current_version: 1,
    })
    .execute();
  await db
    .insertInto("conversations")
    .values({
      id: conversationId,
      org_id: orgId,
      agent_id: agentId,
      account_id: author,
      source: "web",
    })
    .execute();
  // The event containing the subject is beyond the first bounded page.
  await sql`INSERT INTO capybara.conversation_events (org_id, conversation_id, seq, type, payload)
    SELECT ${orgId}, ${conversationId}, seq, 'tool_call', '{}' FROM generate_series(1, 1024) seq`.execute(
    db,
  );
  const call = { name: "accounts.request-erasure", input: { accountId } };
  await db
    .insertInto("conversation_events")
    .values({
      org_id: orgId,
      conversation_id: conversationId,
      seq: "1025",
      type: "tool_call",
      payload: JSON.stringify(call),
    })
    .execute();
  const req = await asPlatform("create a fenced account erasure fixture", () =>
    first.app
      .get(TransactionHost)
      .run(() => first.app.get(ErasureRequests).enqueue("account", accountId)),
  );
  await verifyFixture(req.id);
  await stepUntil(req.id, "done");
  const status = await asPlatform("read account erasure receipt", () =>
    second.app.get(ErasureRequests).status(req.id),
  );
  expect(status).toMatchObject({
    stage: "done",
    scopeBoundaries: ["third-party-conversation-content"],
  });
  expect(
    await db.selectFrom("accounts").select("id").where("id", "=", accountId).execute(),
  ).toEqual([]);
  expect(
    await db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", conversationId)
      .where("seq", "=", "1025")
      .executeTakeFirst(),
  ).toEqual({ payload: call });
});

it("keeps a new incoming reference when it races the account's final delete", async () => {
  const accountId = randomUUID();
  const orgId = randomUUID();
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: "Concurrent writer" })
    .execute();
  await db
    .insertInto("accounts")
    .values({
      id: accountId,
      display_name: "Fenced",
      status: "disabled",
      erasure_requested: true,
      updated_at: old(),
    })
    .execute();
  const req = await asPlatform("create a fenced account erasure fixture", () =>
    first.app
      .get(TransactionHost)
      .run(() => first.app.get(ErasureRequests).enqueue("account", accountId)),
  );
  await verifyFixture(req.id);
  const ready = await stepUntil(
    req.id,
    "account-final",
    (row) => row.progress?.historyComplete === true,
  );

  const inserted = gate();
  const release = gate();
  const inboxId = randomUUID();
  const write = db.transaction().execute(async (tx) => {
    await tx
      .insertInto("inbox_items")
      .values({
        id: inboxId,
        org_id: orgId,
        account_id: accountId,
        source: "kernel",
        kind: "fixture",
        title: "Keep the incoming record",
        body: "",
        expires_at: new Date(),
      })
      .execute();
    inserted.open();
    await release.promise;
  });
  await Promise.race([inserted.promise, write]);
  const attempt = run(second, req.id, ready.generation).catch((error: unknown) => error);
  try {
    await expect
      .poll(
        async () =>
          (
            await sql`SELECT 1 FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query LIKE 'delete from "capybara"."accounts"%'`.execute(
              db,
            )
          ).rows.length,
      )
      .toBeGreaterThan(0);
  } finally {
    release.open();
  }
  await write;
  expect(await attempt).toMatchObject({ code: "40001" });
  expect(
    await db.selectFrom("inbox_items").select("id").where("id", "=", inboxId).execute(),
  ).toEqual([{ id: inboxId }]);
  expect(
    await db.selectFrom("accounts").select("id").where("id", "=", accountId).execute(),
  ).toEqual([{ id: accountId }]);
});

it("requires separate operator evidence for the external and copied-tool blockers", async () => {
  const f = await orgFixture(old(), ["unverified-extension"], false);
  const owner = randomUUID();
  const agent = randomUUID();
  const conversation = randomUUID();
  await db.insertInto("accounts").values({ id: owner, display_name: "Fixture owner" }).execute();
  await db
    .insertInto("agents")
    .values({
      id: agent,
      org_id: f.orgId,
      owner_account_id: owner,
      visibility: "private",
      current_version: 1,
    })
    .execute();
  await db
    .insertInto("conversations")
    .values({
      id: conversation,
      org_id: f.orgId,
      agent_id: agent,
      account_id: owner,
      source: "web",
    })
    .execute();
  await db
    .insertInto("conversation_events")
    .values({
      org_id: f.orgId,
      conversation_id: conversation,
      seq: "1",
      type: "run_start",
      payload: "{}",
    })
    .execute();
  await run(first, f.id, (await work(f.id)).generation);
  expect(await work(f.id)).toMatchObject({ blocked_reason: "external-cleanup-unverified" });

  await verifyFixture(f.id, ["external-cleanup-unverified"]);
  await db
    .updateTable("data_erasure_requests")
    .set({ due_at: old() })
    .where("id", "=", f.id)
    .execute();
  await run(second, f.id, (await work(f.id)).generation);
  expect(await work(f.id)).toMatchObject({
    blocked_reason: "catalog-or-tool-ownership-unverified",
  });

  await verifyFixture(f.id, ["catalog-or-tool-ownership-unverified"]);
  await db
    .updateTable("data_erasure_requests")
    .set({ due_at: old() })
    .where("id", "=", f.id)
    .execute();
  await run(first, f.id, (await work(f.id)).generation);
  expect(await work(f.id)).toMatchObject({ stage: "roots", blocked_reason: null });
});

it("clears owner decisions in bounded personal-device cleanup before deleting the device", async () => {
  const orgId = randomUUID();
  const accountId = randomUUID();
  const deviceId = randomUUID();
  const conversationId = randomUUID();
  await db.insertInto("orgs").values({ id: orgId, slug: orgId, name: "Fixture" }).execute();
  await db
    .insertInto("accounts")
    .values({
      id: accountId,
      display_name: "Erased",
      status: "disabled",
      erasure_requested: true,
    })
    .execute();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      deleted_at: old(),
      files_destroyed_at: old(),
    })
    .execute();
  await sql`INSERT INTO capybara.conversations (id, org_id, account_id, kind, external)
    VALUES (${conversationId}, ${orgId}, ${accountId}, 'external', '{}')`.execute(db);
  await db
    .insertInto("device_delegations")
    .values({
      id: randomUUID(),
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      conversation_id: conversationId,
      scope: "{}",
      decision: "{}",
    })
    .execute();
  await db
    .insertInto("device_person_modes")
    .values({
      id: randomUUID(),
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      conversation_id: conversationId,
      agent: "claude",
      mode: "manual",
      root: "/root",
      decision: "{}",
    })
    .execute();

  const batch = () =>
    withOrgScope(orgId, () =>
      first.app
        .get(TransactionHost)
        .run(() => first.app.get(AccountDeviceCleanup).batch(orgId, accountId)),
    );
  const device = () => db.selectFrom("devices").select("id").where("id", "=", deviceId).execute();
  expect(await batch()).toEqual({ done: false });
  expect(
    await db
      .selectFrom("device_delegations")
      .select("id")
      .where("device_id", "=", deviceId)
      .execute(),
  ).toEqual([]);
  expect(await device()).toEqual([{ id: deviceId }]);
  expect(await batch()).toEqual({ done: false });
  expect(
    await db
      .selectFrom("device_person_modes")
      .select("id")
      .where("device_id", "=", deviceId)
      .execute(),
  ).toEqual([]);
  expect(await device()).toEqual([{ id: deviceId }]);
  expect(await batch()).toEqual({ done: false });
  expect(await device()).toEqual([]);
  expect(await batch()).toEqual({ done: true });
});

it("skips an uncommitted expiry page on another replica and removes each ticket once", async () => {
  const a = first.app.get(ErasureSweep);
  const b = second.app.get(ErasureSweep);
  const sweep = (job: ErasureSweep) => job["expireCandidates"]();
  await asPlatform("test concurrent candidate expiry", async () => {
    await a.txHost.run(async () => {
      await sql`INSERT INTO capybara.device_orphan_expiry(orphan_id,abandoned_at)
      SELECT gen_random_uuid(),now()-interval '722 hours' FROM generate_series(1,34)`.execute(
        first.app.get(KernelDb).db,
      );
    });
    await a.txHost.run(async () => {
      expect(await sweep(a)).toBe(32n);
      // Keep A's locks until B commits. A blocking page would hit the database lock timeout.
      await b.txHost.run(
        async () => {
          await sql`SET LOCAL lock_timeout = '1s'`.execute(second.app.get(KernelDb).db);
          expect(await sweep(b)).toBe(2n);
        },
        { propagation: "requires_new" },
      );
    });
    expect(await sweep(b)).toBe(0n);
  });
});

it("commits lookup-only recovery before the original org disappears across replicas", async () => {
  const f = await orgFixture();
  const id = randomUUID(),
    engine = randomUUID(),
    deployment = randomUUID(),
    route = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_routes VALUES
 (${route},'device-docker',${engine},${deployment},${Buffer.alloc(32, 5)},'keyless')`.execute(db);
  await sql`INSERT INTO capybara.device_provider_allocations(org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin)
 VALUES(${f.orgId},${id},${randomUUID()},'device-docker',${deployment},${engine},repeat('a',64),'instance',gen_random_uuid(),1,'keyless')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_create_intents(org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,route_version,credential_origin,request_digest,dispatch_lease,dispatch_until)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,fence,${route},'keyless',${Buffer.alloc(32)},gen_random_uuid(),now()+interval '1 hour'
 FROM capybara.device_provider_allocations WHERE allocation_id=${id}`.execute(db);
  await sql`UPDATE capybara.device_create_intents SET dispatched_at=now() WHERE allocation_id=${id}`.execute(
    db,
  );
  const step = await stepUntil(f.id, "objects");
  await run(first, f.id, step.generation);
  await run(second, f.id, step.generation);
  const done = await stepUntil(f.id, "done");
  expect(done.progress).toBeNull();
  expect(await db.selectFrom("orgs").select("id").where("id", "=", f.orgId).execute()).toEqual([]);
  const lookups = await db
    .selectFrom("device_cleanup_lookups")
    .select(["phase", "failures", "engine_id", "retry_at", "staged_at"])
    .where("allocation_id", "=", id)
    .execute();
  expect(lookups).toMatchObject([{ phase: "lookup", failures: 1, engine_id: engine }]);
  const [lookup] = lookups;
  if (!lookup) throw new Error("Missing recovery lookup");

  // Only the delayed wakes are guaranteed to wait for the relay. The initial
  // wake may already have taken the after-commit fast path.
  const wakes = () =>
    db
      .selectFrom("outbox")
      .select(["queue", "job_id", "data", "org_id", "run_at"])
      .where("job_name", "=", "device-erasure-due")
      .execute();
  const outbox = await wakes();
  for (const at of [lookup.retry_at.getTime(), lookup.staged_at.getTime() + 168 * 3_600_000]) {
    const jobId = `device-erasure-due-${at + 1}`;
    expect(outbox).toContainEqual({
      queue: MAINTENANCE_QUEUE_NAME,
      job_id: jobId,
      data: {},
      org_id: null,
      run_at: new Date(at + 1),
    });
    expect(await queue.getJob(jobId)).toBeUndefined();
  }
  for (const wake of outbox) {
    expect(wake.job_id).toMatch(/^device-erasure-due-[0-9]+$/);
    expect(wake).toMatchObject({ queue: MAINTENANCE_QUEUE_NAME, org_id: null });
    expect(wake.data).toStrictEqual({});
  }
  await second.app.get(OutboxRelay).relayOnce();
  await drainOutbox(second.app, { jobName: "device-erasure-due" });
  expect(await wakes()).toEqual([]);
  for (const wake of outbox) {
    const job = await queue.getJob(wake.job_id);
    expect(job?.id).toBe(wake.job_id);
    expect(job?.name).toBe("device-erasure-due");
    expect(job?.data).toStrictEqual({});
  }
});

it("erases a lost Kubernetes device without an intent, provider call or destruction receipt", async () => {
  const { strandCluster } = await import("../../src/sandbox/kubernetes/cluster-lost.js");
  const f = await orgFixture(),
    device = randomUUID(),
    account = randomUUID(),
    deployment = randomUUID(),
    engine = randomUUID(),
    id = randomUUID(),
    resource = `cap-device-${device}`;
  await sql`INSERT INTO capybara.accounts(id,display_name) VALUES(${account},'Fixture')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider,deleted_at) VALUES(${device},${f.orgId},'personal',${account},'device-kubernetes',now())`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_kubernetes_engines(engine_id,deployment_id,cluster_uid,namespace,enrolled_by,retired_at,retired_reason) VALUES(${engine},${deployment},'prior','capybara-devices','operator',now(),'cluster_lost')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_provider_allocations(org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,state,engine_resource_id)
 VALUES(${f.orgId},${id},${device},'device-kubernetes',${deployment},${engine},repeat('a',64),'workspace',gen_random_uuid(),1,'keyless','bound',${resource})`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_instances(org_id,device_id,provider,status,fs_status,fs_handle,generation) VALUES(${f.orgId},${device},'device-kubernetes','none','ready',${JSON.stringify({ id: resource })},1)`.execute(
    db,
  );
  await asPlatform("test cluster loss", () =>
    first.app
      .get(TransactionHost)
      .run(() => strandCluster(first.app.get(KernelDb), engine, deployment)),
  );
  await stepUntil(f.id, "rows");
  expect(
    (await sql`SELECT files_destroyed_at FROM capybara.devices WHERE id=${device}`.execute(db))
      .rows,
  ).toEqual([{ files_destroyed_at: null }]);
  await stepUntil(f.id, "done");
  expect((await sql`SELECT FROM capybara.orgs WHERE id=${f.orgId}`.execute(db)).rows).toHaveLength(
    0,
  );
  expect(
    (
      await sql`SELECT FROM capybara.device_orphan_records WHERE engine_id=${engine} AND reason='cluster_lost'`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(2);
});
