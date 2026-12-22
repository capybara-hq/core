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
import type { FailedControl } from "./personal-storage/acceptance.js";
import { collectEvidence, driveReplies, operator } from "./personal-storage/acceptance.js";
import { type Fault, images, type Replica } from "./personal-storage/containers.js";
import type { GateStage, MarkStage } from "./personal-storage/failure.js";
import { store } from "./personal-storage/fixture.js";
import { healthyKey, knownKey, lostKey, pendingKey } from "./personal-storage/gates.js";
import { readReport } from "./personal-storage/observations.ts";
import type { Injection } from "./personal-storage/proof-control.ts";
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

async function setup(
  cleanup: AsyncDisposableStack,
  trace = false,
  injection?: Injection,
  destroy = false,
) {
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
  const serving = (role: "A" | "B") =>
    trace
      ? launch(
          cleanup,
          config,
          gw.net,
          socketDir,
          undefined,
          role,
          injection,
          destroy && role === "A",
        )
      : start(cleanup);
  const a = await serving("A");
  const b = await serving("B");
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
    it("cancels reads and writes before gated cleanup and refuses work and cold starts", () =>
      cancelTransfers(stack));
  },
);

async function cancelTransfers(
  stack: Awaited<ReturnType<typeof setup>>,
  wrapDispose?: (dispose: () => Promise<void>) => () => Promise<void>,
  control?: { mode: Injection; record: (failure: FailedControl) => void },
) {
  const { a, b, gw, authorize, revision, s3 } = stack;
  await authorize();
  const { gates, traffic } = gw;
  const inspector = operator(s3, scope.orgId, gates);
  const { path } = inspector;
  gates.arm(path(knownKey), path(pendingKey));
  const report = async (r: Replica) => readReport(await r.ask("multipart"));
  const held = (r: Replica, hold: string) =>
    r.objects({ op: "hold", hold }) as Promise<{ state: string }>;
  async function begin(r: Replica, key: string, hold: "healthy" | "known" | "pending" | "lost") {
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
  const prepare = async () => {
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
  };
  const gate = async (stage: MarkStage) => {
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
            r === a ? [snapshot.uploads.known, snapshot.uploads.pending] : [snapshot.uploads.lost];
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
    stage("mark B");
    expect(await b.ask("mark")).toBe(true);
    stage("revoke A");
    if (control?.mode === "held") gates.beginHeldWindow();
    const sent = performance.now();
    expect(await a.ask("revoke", revision)).toBe(200);

    // IPC commands are sequential within a replica. Do not unblock
    // either transport until both callers and the download have stopped.
    stage("cancel callers");
    // Keep waiting for all three barriers, but capture the first failure
    // in settlement order, independent of replica order.
    let firstFailure: GateStage | undefined;
    const barrier = (name: GateStage, task: Promise<unknown>) =>
      task.catch(() => {
        firstFailure ??= name;
      });
    await Promise.all([
      barrier("reject A", cancelled(a, ["known", "pending"])),
      barrier("reject B", cancelled(b, ["read", "lost"])),
      barrier(
        "release GET",
        waitFor(async () => gw.counts.released === 1, REVOCATION_BOUND_MS, "held GET to close"),
      ),
    ]);
    if (firstFailure) {
      stage(firstFailure);
      throw new Error("Cancellation barrier failed");
    }
    if (control?.mode === "initial") {
      // The holder rolls back directly on guard expiry, independently of
      // this command queue. Capture the early failure before ID delivery.
      await waitFor(
        async () => {
          if ((await a.ask("holderReleased")) !== true) return false;
          const { uploads } = await report(a);
          return uploads.known?.terminal && uploads.pending?.terminal;
        },
        REVOCATION_BOUND_MS,
        "early control settlement",
      );
    }
    stage("check pending Create");
    const before = await report(a);
    stage("check pending Create", before);
    expect(before.uploads.pending?.responseAt).toBeUndefined();
    expect(before.uploads.known?.terminal).toBeUndefined();
    expect(before.uploads.pending?.terminal).toBeUndefined();
    expect(gates.pendingHeld).toBe(true);
    expect(gates.live(path(pendingKey))).toBe(true);
    await driveReplies(gw, () => report(a), stage);
  };
  const replicas = { A: a, B: b };
  const summary = await collectEvidence({
    gw,
    prepare,
    gate,
    unavailable: (role) => unavailable(replicas[role]),
    idle: (role) => replicas[role].idle(),
    read: (role) => report(replicas[role]),
    inspect: inspector.inspect,
    ...(control && { record: control.record }),
    dispose: wrapDispose
      ? wrapDispose(control ? inspector.disposeControl : inspector.dispose)
      : inspector.dispose,
  });
  if (!wrapDispose) {
    await using resources = new AsyncDisposableStack();
    await stack.start(resources, "revoked");
  }
  console.log("Personal storage cancellation", JSON.stringify(summary));
}

// A fresh, explicitly requested deployment. The uninstrumented test above
// remains independent and runs with the original role command and gates.
if (
  process.env.CAPYBARA_TEST_PERSONAL_STORAGE === "1" &&
  process.env.CAPYBARA_TEST_PERSONAL_STORAGE_PROOF === "1"
) {
  describe("personal storage proof diagnostics", () => {
    const resources = new AsyncDisposableStack();
    let traced: Awaited<ReturnType<typeof setup>>;
    beforeAll(async () => {
      traced = await setup(resources, true);
    });
    afterAll(() => resources.disposeAsync());
    it("observes proof phases in a separate Linux deployment", async () => {
      const { diagnose } = await import("./personal-storage/proof-read.ts");
      const evidence = await diagnose(
        traced.a,
        traced.b,
        (wrap) => cancelTransfers(traced, wrap),
        (report) => console.log("Multipart proof observations", JSON.stringify(report)),
      );
      expect(evidence.A.issues).toEqual([]);
      expect(evidence.B.issues).toEqual([]);
    });
  });
}

// Each explicit counterexample owns a fresh deployment. Never turn a
// failure of the baseline or passive run into an expected failure here.
const selected = process.env.CAPYBARA_TEST_PERSONAL_STORAGE_CONTROL;
if (
  process.env.CAPYBARA_TEST_PERSONAL_STORAGE === "1" &&
  process.env.CAPYBARA_TEST_PERSONAL_STORAGE_PROOF === "1" &&
  selected !== undefined
) {
  if (
    selected !== "initial" &&
    selected !== "pair" &&
    selected !== "held" &&
    selected !== "withdrawal"
  )
    throw Error("Unknown proof control");
  const mode: Injection = selected;
  describe("personal storage fault control", () => {
    const resources = new AsyncDisposableStack();
    let stack: Awaited<ReturnType<typeof setup>>;
    beforeAll(async () => {
      stack = await setup(resources, true, mode);
    });
    afterAll(() => resources.disposeAsync());
    it(`observes isolated multipart control ${mode}`, async () => {
      const { diagnose } = await import("./personal-storage/proof-read.ts");
      const { verdict } = await import("./personal-storage/proof-verdict.ts");
      let original: FailedControl | undefined;
      let evidence: Parameters<typeof verdict>[2] | undefined;
      try {
        await diagnose(
          stack.a,
          stack.b,
          (wrap) =>
            cancelTransfers(stack, wrap, {
              mode,
              record: (failure) => {
                original = failure;
              },
            }),
          (value) => {
            evidence = value;
            console.log("Multipart control observations", mode, JSON.stringify(value));
          },
          mode,
        );
      } catch (error) {
        if (!original || original.error !== error || !evidence) throw error;
        console.log("Original control acceptance", mode, original.error.message);
        const issues = verdict(mode, original, evidence);
        expect(issues).toEqual([]);
        return;
      }
      throw Error("Control did not produce its expected failure");
    });
  });
}

// This deployment retains the original withdrawal verdict alongside
// a separate local explanation. The original control still asserts zero issues.
if (
  process.env.CAPYBARA_TEST_PERSONAL_STORAGE === "1" &&
  process.env.CAPYBARA_TEST_PERSONAL_STORAGE_PROOF === "1" &&
  process.env.CAPYBARA_TEST_PERSONAL_STORAGE_CREDENTIAL_DESTROY === "1" &&
  selected === undefined
) {
  describe("personal storage credential destruction", () => {
    const resources = new AsyncDisposableStack();
    let stack: Awaited<ReturnType<typeof setup>>;
    beforeAll(async () => {
      stack = await setup(resources, true, "withdrawal", true);
    });
    afterAll(() => resources.disposeAsync());
    it("observes isolated credential_destroy", async () => {
      const { diagnose } = await import("./personal-storage/proof-read.ts");
      const { verdict } = await import("./personal-storage/proof-verdict.ts");
      const { localVerdict } = await import("./personal-storage/proof-destroy.ts");
      let original: FailedControl | undefined;
      let evidence: Parameters<typeof verdict>[2] | undefined;
      try {
        await diagnose(
          stack.a,
          stack.b,
          (wrap) =>
            cancelTransfers(stack, wrap, {
              mode: "withdrawal",
              record: (value) => {
                original = value;
              },
            }),
          (value) => {
            evidence = value;
            console.log("Credential destruction observations", JSON.stringify(value));
          },
          "withdrawal",
        );
      } catch (error) {
        if (!original || original.error !== error || !evidence) throw error;
        console.log("Original control acceptance", "withdrawal", original.error.message);
        const issues = verdict("withdrawal", original, evidence);
        const local = localVerdict(issues, evidence.A.local, evidence.A.trace);
        console.log("Independent verdicts", JSON.stringify({ withdrawal: issues, local }));
        expect(local).toBe("paired");
        return;
      }
      throw Error("Missing withdrawal failure");
    });
  });
}
