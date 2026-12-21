import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListMultipartUploadsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { createDb, KernelConfigSchema, kernelDb } from "@capybara-hq/kernel";
import type { PresignedUpload } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createFreshDatabase,
  startPostgresContainer,
  startTestRedis,
  startTestS3,
} from "../src/containers.js";
import { createLocalAccount, testKernelConfigInput, waitFor } from "../src/kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../src/rls-test-db.js";
import { type Fault, images, type Replica } from "./personal-storage/containers.js";
import type { MultipartEvidence } from "./personal-storage/diagnostics.ts";
import { store } from "./personal-storage/fixture.js";
import {
  browser,
  gateway,
  HELD_KEY,
  host,
  REVOCATION_BOUND_MS,
  upload,
} from "./storage-gateway.js";

const scope = { kind: "kernel" as const, orgId: randomUUID() };
const contentType = "text/plain";
const put = (r: Replica, key: string, text: string) =>
  r.objects({ op: "put", scope, key, text, contentType });
const read = (r: Replica, key: string) => r.objects({ op: "get", scope, key });
async function unavailable(r: Replica) {
  await waitFor(
    async () => {
      const ready = await r.readiness();
      return ready.status === 503 && ready.storage === "error";
    },
    15000,
    "storage readiness to close",
  );
  await expect(r.objects({ op: "head", scope, key: HELD_KEY })).rejects.toThrow(
    /storage\.unavailable|Isolated RPC call refused|not served by this revision/,
  );
  expect(await r.ask("admission")).not.toMatchObject({ tier: "in_process" });
}

async function setup(cleanup: AsyncDisposableStack) {
  expect(process.platform).toBe("linux");
  const dir = await mkdtemp(join(tmpdir(), "ps6-"));
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  const { launch, revision } = await images(dir, cleanup);
  // The private temp root encloses a bind writable by PostgreSQL's container UID.
  // socketDir enables SCRAM for local logins. The runtime still uses mapped TCP.
  const socketDir = join(dir, "pg");
  await mkdir(socketDir);
  await chmod(socketDir, 0o777);
  const pg = await startPostgresContainer({ socketDir });
  cleanup.defer(() => pg.stop());
  expect((await lstat(join(socketDir, ".s.PGSQL.5432"))).isSocket()).toBe(true);
  const fresh = await createFreshDatabase(pg.url);
  cleanup.defer(() => fresh.drop());
  const redis = await startTestRedis();
  cleanup.defer(() => redis.stop());
  await registerTestExtensionNames([store]);
  const db = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: fresh.url, rls: "enforce" }),
    undefined,
    { redisUrl: redis.url },
  );
  const s3 = await startTestS3();
  cleanup.defer(() => s3.stop());
  const gw = await gateway(s3);
  cleanup.defer(() => gw.close());
  const bad = await gateway(s3, true);
  cleanup.defer(() => bad.close());
  const config = testKernelConfigInput(
    { pg: db.url, redis: redis.url },
    {
      db,
      extensions: [],
      roles: ["api"],
      log: { level: "warn" },
      extensionHost: { personalStorage: true, dir: "/tmp/extensions" },
      extensionPermissions: { autoApprove: false },
      net: { allowInsecureLoopback: false },
      extensionConfig: {
        [store]: {
          endpoint: `https://${host}`,
          bucket: s3.bucket,
          region: s3.region,
          accessKeyId: s3.accessKey,
          secretAccessKey: s3.secretKey,
          forcePathStyle: true,
        },
      },
    },
  );
  const start = (resources: AsyncDisposableStack, fault?: Fault) =>
    launch(resources, config, fault === "endpoint" ? bad.net : gw.net, socketDir, fault);
  const a = await start(cleanup);
  const b = await start(cleanup);
  expect(a.port).not.toBe(b.port);
  for (const r of [a, b]) expect((await r.readiness()).status).toBe(200);
  async function authorize() {
    const password = randomUUID();
    const raw = createDb(db.url, 2);
    try {
      await createLocalAccount(kernelDb(raw), "ps6-admin", "PS6 admin", {
        superAdmin: true,
        password,
      });
    } finally {
      await raw.destroy();
    }
    await a.ask("login", password);
  }
  return { a, b, gw, bad, start, revision, authorize, s3 };
}

describe.skipIf(process.env.CAPYBARA_TEST_PERSONAL_STORAGE !== "1")(
  "personal storage launch (requires CAPYBARA_TEST_PERSONAL_STORAGE=1)",
  () => {
    let stack: Awaited<ReturnType<typeof setup>>;
    const cleanup = new AsyncDisposableStack();
    let exercised = false;
    beforeEach(() => {
      exercised = true;
    });
    beforeAll(async () => {
      stack = await setup(cleanup);
    });
    afterAll(async () => {
      await cleanup.disposeAsync();
      if (stack) expect(exercised).toBe(true);
    });

    it.each(["absent", "wrong role", "wrong pin", "legacy", "endpoint"] as const)(
      "rejects %s before the HTTP listener opens",
      async (fault) => {
        await using resources = new AsyncDisposableStack();
        await stack.start(resources, fault);
        if (fault === "endpoint") expect(stack.bad.traffic.denied).toBeGreaterThan(0);
      },
    );

    it("shares streamed bytes and enforces prefixes, missing keys and deletes in both directions", async () => {
      const { a, b } = stack;
      for (const [writer, reader] of [
        [a, b],
        [b, a],
      ] as const) {
        const key = `shared/${randomUUID()}`;
        const pattern = 1024 * 1024;
        const written = (await writer.objects({
          op: "put",
          key,
          scope,
          pattern,
          contentType: "application/octet-stream",
        })) as { sha256: string };
        expect(await read(reader, key)).toMatchObject({ length: pattern, sha256: written.sha256 });
        for (const other of [
          { kind: "kernel" as const, orgId: randomUUID() },
          { kind: "plugin" as const, plugin: "fake-storage-user", orgId: scope.orgId },
          { kind: "deployment" as const },
        ]) {
          expect(await reader.objects({ op: "get", scope: other, key })).toBeNull();
        }
        await expect(read(reader, `../${key}`)).rejects.toThrow("invalid storage key");
        await reader.objects({ op: "delete", scope, key });
        expect(await read(writer, key)).toBeNull();
        expect(await reader.objects({ op: "head", scope, key })).toBeNull();
      }
    });

    it("enforces signed POST size and GET response metadata at SeaweedFS", async () => {
      const { a, b, gw } = stack;
      const key = "uploads/note";
      const form = async (key: string, size: number) => {
        const signed = (await a.objects({
          op: "presignPut",
          scope,
          key,
          options: { contentType, maxSize: 16, ttlSeconds: 300 },
        })) as PresignedUpload;
        return upload(gw, signed, Buffer.alloc(size, 97), contentType);
      };
      const over = await form(`${key}-over`, 17);
      expect(over.status).toBeGreaterThanOrEqual(400);
      expect(over.body.toString()).toContain("EntityTooLarge");
      expect(await read(b, `${key}-over`)).toBeNull();
      const fits = await form(key, 16);
      expect(fits.status).toBeGreaterThanOrEqual(200);
      expect(fits.status).toBeLessThan(300);
      const url = (await b.objects({
        op: "presignGet",
        scope,
        key,
        options: {
          ttlSeconds: 300,
          downloadName: "note.csv",
          disposition: "inline",
          responseContentType: "text/csv",
        },
      })) as string;
      const result = await browser(gw, url, { method: "GET" });
      expect(result.status).toBe(200);
      expect(new URL(url).pathname).toBe(`/${stack.s3.bucket}/kernel/${scope.orgId}/${key}`);
      expect(result.body.toString()).toBe("a".repeat(16));
      expect(result.headers["content-disposition"]).toMatch(/^inline;.*note\.csv/);
      expect(result.headers["content-type"]).toContain("text/csv");
    });

    it("refuses a provider step outside its operation before transport", async () => {
      await expect(
        stack.a.objects({ op: "head", key: "unsupported", scope: { kind: "deployment" } }),
      ).rejects.toThrow(/Isolated RPC (handler failed|call refused)/);
      expect(stack.gw.traffic.unsupported).toBe(0);
    });

    it("loses one supervisor without a fallback or any disruption to the peer", async () => {
      await using resources = new AsyncDisposableStack();
      const local = await stack.start(resources);
      await put(local, "loss", "before");
      await local.lose();
      await unavailable(local);
      const peer = stack.b;
      expect(await read(peer, "loss")).toMatchObject({ text: "before" });
      await put(peer, "loss", "after");
      expect(await read(peer, "loss")).toMatchObject({ text: "after" });
      expect((await peer.readiness()).status).toBe(200);
      await unavailable(local);
    });

    // Last because this invalidates the shared revision for every serving replica.
    it("cancels both transfers on revocation, aborts multipart and denies work and cold starts", async () => {
      const { a, b, gw, authorize, revision } = stack;
      await authorize();
      const key = "revoke/partial.bin";
      await a.objects({ op: "put", key: HELD_KEY, scope, pattern: 256 * 1024, contentType });
      await b.objects({ op: "holdGet", scope, key: HELD_KEY, hold: "read" });
      await a.objects({ op: "holdPut", scope, key, contentType, hold: "write" });
      expect(gw.counts).toEqual({ held: 1, released: 0 });
      await waitFor(
        async () => gw.traffic.initiated > 0,
        5000,
        "multipart initiation at the store",
      );
      const transfers = [
        [a, "write"],
        [b, "read"],
      ] as const;
      for (const [r, hold] of transfers)
        expect(await r.objects({ op: "hold", hold })).toEqual({ state: "pending" });
      expect(gw.traffic.multipart()).toMatchObject({ deletes: 0, responses: 0, invalid: false });
      const sent = performance.now();
      expect(await a.ask("revoke", revision)).toBe(200);
      await Promise.all(
        transfers.map(async ([r, hold]) => {
          await waitFor(
            async () => {
              const outcome = (await r.objects({ op: "hold", hold })) as { state: string };
              if (outcome.state === "pending") return false;
              expect(outcome).toMatchObject({
                state: "failed",
                error: expect.stringMatching(/^Isolated RPC (handler failed|call refused)$/),
              });
              return true;
            },
            REVOCATION_BOUND_MS,
            `${hold} to abort`,
          );
          await expect(r.objects({ op: "head", scope, key: HELD_KEY })).rejects.toThrow(
            /storage\.unavailable|Isolated RPC call refused|not served by this revision/,
          );
          expect(performance.now() - sent).toBeLessThanOrEqual(REVOCATION_BOUND_MS);
          await unavailable(r);
          await r.idle();
        }),
      );
      // These concurrent 10 s windows observe the backend after worker exit. They
      // grant no cleanup authority or extra time to use it. Check the store even on timeout.
      const [download, multipart] = await Promise.allSettled([
        waitFor(async () => gw.counts.released === 1, 10000, "held GET to close"),
        waitFor(async () => gw.traffic.complete(), 10000, "all multipart aborts to succeed"),
      ]);
      const { s3 } = stack;
      const client = new S3Client({
        endpoint: s3.endpoint,
        region: s3.region,
        forcePathStyle: true,
        credentials: { accessKeyId: s3.accessKey, secretAccessKey: s3.secretKey },
      });
      try {
        const target = { Bucket: s3.bucket, Prefix: `kernel/${scope.orgId}/${key}` };
        const objects = await client.send(new ListObjectsV2Command(target));
        const uploads = await client.send(new ListMultipartUploadsCommand(target));
        type Snapshot = ReturnType<MultipartEvidence["snapshot"]>;
        const role = await a.ask<{ atRevokeRequest: Snapshot; current: Snapshot }>("multipart");
        const counts = (s: Snapshot) => {
          const values = [s.begun, s.beginFailed, s.cleanupFailed];
          if (!values.every((n) => Number.isSafeInteger(n) && n >= 0))
            throw new Error("Malformed multipart counters");
          return { begun: s.begun, beginFailed: s.beginFailed, cleanupFailed: s.cleanupFailed };
        };
        const evidence = {
          atRevokeRequest: counts(role.atRevokeRequest),
          current: counts(role.current),
          ...gw.counts,
          ...gw.traffic.multipart(),
          downloadClosedInTime: download.status === "fulfilled",
          abortsConfirmedInTime: multipart.status === "fulfilled",
          complete: gw.traffic.complete(),
          objectsStatus: objects.$metadata.httpStatusCode,
          uploadsStatus: uploads.$metadata.httpStatusCode,
          objects: objects.Contents?.length ?? 0,
          activeUploads: uploads.Uploads?.length ?? 0,
          truncated: objects.IsTruncated === true || uploads.IsTruncated === true,
        };
        expect(evidence, JSON.stringify(evidence)).toMatchObject({
          held: 1,
          released: 1,
          downloadClosedInTime: true,
          abortsConfirmedInTime: true,
          complete: true,
          objectsStatus: 200,
          uploadsStatus: 200,
          objects: 0,
          activeUploads: 0,
          truncated: false,
        });
      } finally {
        client.destroy();
      }

      await using resources = new AsyncDisposableStack();
      await stack.start(resources, "revoked");
    });
  },
);
