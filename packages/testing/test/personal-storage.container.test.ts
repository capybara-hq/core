import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import { operator, verifyOwners } from "./personal-storage/acceptance.js";
import { type Fault, images, type Replica } from "./personal-storage/containers.js";
import { store } from "./personal-storage/fixture.js";
import { healthyKey, knownKey, lostKey, pendingKey } from "./personal-storage/gates.js";
import { readReport } from "./personal-storage/observations.ts";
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
    it("cancels reads and writes before gated cleanup and refuses work and cold starts", async () => {
      const { a, b, gw, authorize, revision, s3 } = stack;
      await authorize();
      const { gates, traffic } = gw;
      const inspector = operator(s3, scope.orgId, gates);
      const { path } = inspector;
      gates.arm(path(knownKey), path(pendingKey));
      const report = async (r: Replica) => readReport(await r.ask("multipart"));
      const held = (r: Replica, hold: string) =>
        r.objects({ op: "hold", hold }) as Promise<{ state: string }>;
      async function begin(
        r: Replica,
        key: string,
        hold: "healthy" | "known" | "pending" | "lost",
      ) {
        await r.objects({ op: "holdPut", scope, key, contentType, hold });
        await waitFor(
          async () => {
            const snapshot = await report(r);
            expect(snapshot.invalid).toBe(false);
            const upload = snapshot.uploads[hold];
            if (hold === "pending") return gates.pendingHeld && upload?.reservedAt !== undefined;
            return upload?.begun === 1;
          },
          5000,
          `${hold} Create`,
        );
        const upload = (await report(r)).uploads[hold];
        expect(upload).toMatchObject({
          connects: 1,
          beginFailed: 0,
          begun: hold === "pending" ? 0 : 1,
        });
        if (hold === "pending") expect(upload?.responseAt).toBeUndefined();
        else {
          expect(upload?.http11).toBe(true);
          expect(upload?.keepAliveSeconds).toBeGreaterThanOrEqual(70);
        }
        expect(gates.live(path(key))).toBe(true);
        expect(await held(r, hold)).toEqual({ state: "pending" });
      }
      try {
        // Lose just the reserved socket. Ordinary part and completion requests
        // must still work. Finish the read-back before measuring reconnects.
        await begin(b, healthyKey, "healthy");
        await gates.disconnect(path(healthyKey));
        expect(gates.live(path(healthyKey))).toBe(false);
        expect(await b.objects({ op: "finishPut", hold: "healthy" })).toBe(true);
        await waitFor(
          async () => {
            const { state } = await held(b, "healthy");
            if (state === "pending") return false;
            expect(state).toBe("completed");
            return true;
          },
          5000,
          "healthy write after socket loss",
        );
        const bytes = Buffer.alloc(16 * 1024);
        for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 255;
        const item = (await read(a, healthyKey)) as { length: number; sha256: string };
        expect(item.length).toBe(bytes.length);
        expect(item.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
        expect((await report(b)).current).toEqual({ begun: 1, beginFailed: 0, cleanupFailed: 0 });

        await a.objects({ op: "put", key: HELD_KEY, scope, pattern: 256 * 1024, contentType });
        await b.objects({ op: "holdGet", scope, key: HELD_KEY, hold: "read" });
        await begin(a, knownKey, "known");
        const idleSince = performance.now();
        await begin(a, pendingKey, "pending");
        await begin(b, lostKey, "lost");
        expect((await report(b)).uploads.healthy).toMatchObject({ begun: 1, connects: 1 });
        expect(await held(b, "lost")).toEqual({ state: "pending" });
        gates.watchConnections();
        await gates.disconnect(path(lostKey));
        expect(gates.live(path(lostKey))).toBe(false);
        const open = { objects: 0, active: 1, matched: true };
        expect(await inspector.inspect()).toEqual({ known: open, pending: open, lost: open });
        await waitFor(
          async () => {
            expect(gates.live(path(knownKey))).toBe(true);
            return performance.now() - idleSince > 4000;
          },
          5000,
          "persistent Create socket beyond ordinary pool idle",
        );
        for (const [r, hold] of [
          [a, "known"],
          [a, "pending"],
          [b, "read"],
          [b, "lost"],
        ] as const)
          expect(await held(r, hold)).toEqual({ state: "pending" });
        expect(gw.counts).toEqual({ held: 1, released: 0 });
        expect(traffic.multipart()).toMatchObject({
          initiated: 2,
          deletes: 0,
          responses: 0,
          invalid: false,
        });
        expect(gates.pendingHeld).toBe(true);
        expect(gates.invalid).toBe(false);

        const cancelled = async (r: Replica, holds: string[]) => {
          for (const hold of holds) {
            await waitFor(
              async () => {
                const outcome = await held(r, hold);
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
          }
          await expect(r.objects({ op: "head", scope, key: HELD_KEY })).rejects.toThrow(
            /storage\.unavailable|Isolated RPC call refused|not served by this revision/,
          );
          await waitFor(
            async () => {
              const snapshot = await report(r);
              expect(snapshot.invalid).toBe(false);
              const uploads =
                r === a
                  ? [snapshot.uploads.known, snapshot.uploads.pending]
                  : [snapshot.uploads.lost];
              return uploads.every(
                (u) =>
                  u?.inputCancelledAt !== undefined &&
                  u.rejectedAt !== undefined &&
                  u.cancelAt !== undefined,
              );
            },
            REVOCATION_BOUND_MS,
            "public rejection and input cancellation",
          );
          expect(performance.now() - sent).toBeLessThanOrEqual(REVOCATION_BOUND_MS);
        };
        expect(await b.ask("mark")).toBe(true);
        const sent = performance.now();
        expect(await a.ask("revoke", revision)).toBe(200);
        let gateFailure: unknown;
        try {
          // IPC commands are sequential within a replica. Do not unblock
          // either transport until both callers and the download have stopped.
          const results = await Promise.allSettled([
            cancelled(a, ["known", "pending"]),
            cancelled(b, ["read", "lost"]),
            waitFor(async () => gw.counts.released === 1, REVOCATION_BOUND_MS, "held GET to close"),
          ]);
          for (const result of results) if (result.status === "rejected") throw result.reason;
          const before = await report(a);
          expect(before.uploads.pending?.responseAt).toBeUndefined();
          expect(before.uploads.known?.terminal).toBeUndefined();
          expect(before.uploads.pending?.terminal).toBeUndefined();
          expect(gates.pendingHeld).toBe(true);
          expect(gates.live(path(pendingKey))).toBe(true);
          gates.deliverId();
          await waitFor(async () => gates.heldReplies === 2, 5000, "two DELETE replies held");
          expect(traffic.complete(), JSON.stringify(traffic.multipart())).toBe(true);
          const blocked = await report(a);
          expect(blocked.uploads.known?.terminal).toBeUndefined();
          expect(blocked.uploads.pending?.terminal).toBeUndefined();
        } catch (err) {
          gateFailure = err ?? new Error("Multipart gate failed");
        } finally {
          gates.deliverId();
          gates.acknowledge();
        }
        await Promise.all(
          [a, b].map(async (r) => {
            await unavailable(r);
            await r.idle();
          }),
        );
        // Post-exit observation only. It grants no cleanup time or authority.
        // Deadlines come exclusively from the owning role's monotonic stamps.
        const [download, multipart, owners] = await Promise.allSettled([
          waitFor(async () => gw.counts.released === 1, 10000, "held GET to close"),
          waitFor(async () => traffic.complete(), 10000, "all multipart aborts to succeed"),
          waitFor(
            async () => {
              const [left, right] = await Promise.all([report(a), report(b)]);
              return (
                left.uploads.known?.terminal &&
                left.uploads.pending?.terminal &&
                right.uploads.lost?.terminal
              );
            },
            10000,
            "owner terminal events",
          ),
        ]);
        const storeState = await inspector.inspect();
        const [left, right] = await Promise.all([report(a), report(b)]);
        const evidence = {
          ...gw.counts,
          ...traffic.multipart(),
          complete: traffic.complete(),
          downloadClosedInTime: download.status === "fulfilled",
          abortsConfirmedInTime: multipart.status === "fulfilled",
          ownersObserved: owners.status === "fulfilled",
          newConnections: gates.newConnections,
          gateInvalid: gates.invalid,
          lostDeletes: gates.lostDeletes,
          storeState,
          left,
          right,
        };
        const empty = { objects: 0, active: 0, matched: false };
        expect(evidence, JSON.stringify(evidence)).toMatchObject({
          held: 1,
          released: 1,
          initiated: 2,
          deletes: 2,
          responses: 2,
          matched: 2,
          wrongSocket: 0,
          responseFailures: 0,
          complete: true,
          downloadClosedInTime: true,
          abortsConfirmedInTime: true,
          ownersObserved: true,
          newConnections: 0,
          gateInvalid: false,
          lostDeletes: 0,
          storeState: { known: empty, pending: empty, lost: open },
        });
        if (gateFailure !== undefined) throw gateFailure;
        verifyOwners(left, right);
      } finally {
        gates.deliverId();
        gates.acknowledge();
        await inspector.dispose();
      }

      await using resources = new AsyncDisposableStack();
      await stack.start(resources, "revoked");
    });
  },
);
