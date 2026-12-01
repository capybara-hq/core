import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { BlobObjects } from "../../src/files/blob-objects.js";
import { BlobsService } from "../../src/files/blobs.service.js";
import { FileLibraryHashJob, FileLibraryKickoffJob, HASH_BATCH } from "../../src/files/hash-job.js";
import { ReferencedFiles } from "../../src/files/referenced-files.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { StorageService } from "../../src/storage/storage.service.js";
import { accountsFor } from "../helpers/identity.js";
import { seedAttachedFile, seedLibraryFile } from "../helpers/library-files.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * File library spec §9 step 2: the hashing job fills the sha256 of migrated blobs and merges
 * duplicates (files and shares repointed to the holder, the duplicate `deleting` with its deletion
 * owed; a file keeps the reference it was first stored under); a missing object makes the blob
 * `gone` (its files render the placeholder), and so does an object whose size or etag no longer
 * matches its row. The hourly kickoff owes the
 * dispatcher, which the worker runs through every batch of the org.
 */

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let owner: Req;
let orgId: string;
let ownerId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { roles: ["api", "worker"], extensions: [MODEL_FAKE, fixture("mem-store")] },
    ),
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const store = () => k.app.get(StorageService).kernel(orgId);
const hashing = () => k.app.get(FileLibraryHashJob);

/** A ready file on a migrated blob of its own (key `attachments/<fileId>`, no sha256). */
const migrated = (text: string) =>
  seedLibraryFile(
    k.app,
    orgId,
    ownerId,
    { name: "a.txt", contentType: "text/plain", bytes: enc(text) },
    { status: "ready", key: (id) => `attachments/${id}` },
  );

const fileRow = (id: string) =>
  db
    .selectFrom("files")
    .select(["blob_id", "ref_key"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

const blobRow = (id: string) =>
  db
    .selectFrom("blobs")
    .select(["status", "sha256", "object_key"])
    .where("id", "=", id)
    .executeTakeFirst();

/**
 * When the owed maintenance job `jobId` is due (ms): from its outbox row, else from BullMQ, where
 * the relay moves a deferred row within seconds (checked in that order, so a move in between is
 * still found).
 */
async function dueAt(jobId: string): Promise<number> {
  const row = await db
    .selectFrom("outbox")
    .select("run_at")
    .where("job_id", "=", jobId)
    .executeTakeFirst();
  if (row) return (row.run_at as Date | null)?.getTime() ?? 0;
  const job = await k.app.get<Queue>(getQueueToken(MAINTENANCE_QUEUE_NAME)).getJob(jobId);
  if (!job) throw new Error(`${jobId} is not owed`);
  return job.timestamp + (job.opts.delay ?? 0);
}

async function shareOf(blobId: string, fileId: string): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto("file_shares")
    .values({
      id,
      org_id: orgId,
      code: id.replace(/-/g, "").slice(0, 10),
      conversation_id: null,
      file_id: fileId,
      created_by: ownerId,
      audience: "internal",
      name: "a.txt",
      content_type: "text/plain",
      size: 1,
      blob_id: blobId,
    })
    .execute();
  return id;
}

/**
 * Hashes the blobs of these files directly (`hashOne`, in blob id order), so a test sees only its
 * own blobs and never meets an org batch the worker may be running (which holds the org's lock).
 */
async function hashFiles(...fileIds: string[]) {
  const rows = await db
    .selectFrom("files")
    .innerJoin("blobs", "blobs.id", "files.blob_id")
    .select(["blobs.id", "blobs.object_key", "blobs.size", "blobs.etag"])
    .where("files.id", "in", fileIds)
    .orderBy("blobs.id")
    .execute();
  const outcomes = [];
  for (const row of rows)
    outcomes.push(await withOrgScope(orgId, () => hashing().hashOne(orgId, row)));
  return outcomes;
}

describe("hashing job", () => {
  it("merges two identical migrated objects into one blob, repointing files and shares", async () => {
    const text = "the same quarterly report\n";
    const one = await migrated(text);
    const two = await migrated(text);
    const [b1, b2] = [
      (await fileRow(one)).blob_id as string,
      (await fileRow(two)).blob_id as string,
    ];
    const [holder, duplicate] = b1 < b2 ? [b1, b2] : [b2, b1];
    const dupFile = duplicate === b1 ? one : two;
    const dupKey = (await blobRow(duplicate))?.object_key as string;
    const shareId = await shareOf(duplicate, dupFile);

    expect(await hashFiles(one, two)).toEqual(["hashed", "merged"]);

    expect(await blobRow(holder)).toMatchObject({ status: "ready", sha256: sha(text) });
    expect(await blobRow(duplicate)).toMatchObject({ status: "deleting", sha256: null });
    expect((await fileRow(one)).blob_id).toBe(holder);
    expect((await fileRow(two)).blob_id).toBe(holder);
    // the reference the model saw stays the duplicate's old key
    expect((await fileRow(dupFile)).ref_key).toBe(dupKey);
    const share = await db
      .selectFrom("file_shares")
      .select("blob_id")
      .where("id", "=", shareId)
      .executeTakeFirstOrThrow();
    expect(share.blob_id).toBe(holder);
    // the deletion is owed, deferred past in-flight reads
    expect(await dueAt(`blob-delete-${duplicate}`)).toBeGreaterThan(Date.now() + 30 * 60_000);

    // the owed deletion, delivered: the duplicate's object and row go, the holder's stay
    await withOrgScope(orgId, () =>
      k.app.get(BlobObjects).deleteBlob({ orgId, blobId: duplicate }),
    );
    expect(await blobRow(duplicate)).toBeUndefined();
    expect(await store().head(dupKey)).toBeNull();
    const kept = await store().get((await blobRow(holder))?.object_key as string);
    expect(await new Response(kept?.body).text()).toBe(text);
  });

  it("merges a migrated blob into a kernel-written ready blob of the same bytes", async () => {
    const text = "delivered earlier, migrated later\n";
    const written = await withOrgScope(orgId, () =>
      k.app
        .get(BlobsService)
        .ensureFromBytes(orgId, sha(text), enc(text), { contentType: "text/plain" }),
    );
    const file = await migrated(text);
    const before = (await fileRow(file)).blob_id as string;
    expect(await hashFiles(file)).toEqual(["merged"]);
    expect((await fileRow(file)).blob_id).toBe(written.id);
    expect(await blobRow(before)).toMatchObject({ status: "deleting" });
  });

  it("marks a blob whose object is missing gone: its file renders the placeholder", async () => {
    const agentId = await createAgent(owner, orgId);
    const conv = await createConv(owner, orgId, agentId);
    const file = await seedAttachedFile(
      k.app,
      orgId,
      conv,
      ownerId,
      { name: "lost.txt", contentType: "text/plain", bytes: enc("lost bytes\n") },
      { key: (id) => `attachments/${id}` },
    );
    const blobId = (await fileRow(file)).blob_id as string;
    const live = () =>
      withOrgScope(orgId, () => k.app.get(ReferencedFiles).referenced(orgId, [conv]));
    expect((await live()).map((f) => f.id)).toEqual([file]);
    await store().delete(`attachments/${file}`);

    expect(await hashFiles(file)).toEqual(["gone"]);
    expect(await blobRow(blobId)).toMatchObject({ status: "gone", sha256: null });
    expect(await live()).toEqual([]);
  });

  it("never merges an object replaced after it was recorded: the blob is gone instead", async () => {
    const original = await migrated("abc-original\n");
    const replaced = await migrated("xyz-replaced\n");
    // the etag recorded for the bytes the row describes (the memory store reports none)
    await db
      .updateTable("blobs")
      .set({ etag: '"recorded"' })
      .where("id", "=", (await fileRow(replaced)).blob_id as string)
      .execute();
    // the same size, other bytes (as a staging object written again within its form's lifetime)
    await store().put(`attachments/${replaced}`, enc("abc-original\n"), {
      contentType: "text/plain",
      size: 13,
    });
    await hashFiles(original, replaced);
    expect(await blobRow((await fileRow(original)).blob_id as string)).toMatchObject({
      status: "ready",
      sha256: sha("abc-original\n"),
    });
    const other = (await fileRow(replaced)).blob_id as string;
    expect(await blobRow(other)).toMatchObject({ status: "gone", sha256: null });
  });

  it("marks a blob gone when its object's size differs and no etag was recorded", async () => {
    const file = await migrated("size only check\n");
    const blobId = (await fileRow(file)).blob_id as string;
    await db.updateTable("blobs").set({ etag: null }).where("id", "=", blobId).execute();
    await store().put(`attachments/${file}`, enc("longer bytes than before\n"), {
      contentType: "text/plain",
      size: 25,
    });
    expect(await hashFiles(file)).toEqual(["gone"]);
    expect(await blobRow(blobId)).toMatchObject({ status: "gone", sha256: null });
  });

  it("the kickoff owes the dispatcher and the worker hashes every batch of the org", async () => {
    const ids: string[] = [];
    for (let i = 0; i < HASH_BATCH + 3; i++) ids.push(await migrated(`chained ${i}\n`));
    const r = await k.app.get(FileLibraryKickoffJob).runOnce();
    expect(r).toBe(true);
    const unhashed = async () => {
      const rows = await db
        .selectFrom("files")
        .innerJoin("blobs", "blobs.id", "files.blob_id")
        .select("blobs.sha256")
        .where("files.id", "in", ids)
        .execute();
      return rows.filter((b) => b.sha256 === null).length;
    };
    await expect.poll(unhashed, { timeout: 60_000 }).toBe(0);
    // nothing left to hash: the next kickoff owes nothing
    await expect
      .poll(() => k.app.get(FileLibraryKickoffJob).runOnce(), { timeout: 30_000 })
      .toBe(false);
  });
});
