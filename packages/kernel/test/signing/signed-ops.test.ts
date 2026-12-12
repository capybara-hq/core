import { randomBytes, randomUUID } from "node:crypto";
import {
  type DeviceSignedOp,
  type DeviceSignedResult,
  machineConsentSubject,
} from "@capybara-hq/plugin-sdk";
import {
  createFakeAppKey,
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { SignedOps } from "../../src/signing/signed-ops.js";
import { accountsFor } from "../helpers/identity.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrg,
  enableExtensions,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

let pg: TestContainer;
let redis: TestContainer;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let kernel: TestKernel;
let raw: ReturnType<typeof createDb>;
let orgId: string;
let deviceId: string;
let machine: FakeDialInMachine;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 3);
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  kernel = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        roles: ["api", "gateway"],
        http: { port: 0, publicUrl: "https://cap.example" },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  await accountsFor(kernelDb(raw)).createLocal({
    login: "signer",
    password: PW,
    displayName: "Signer",
  });
  const owner = await session(kernel, "signer");
  orgId = await createOrg(owner);
  await enableExtensions(raw, orgId, "fake-dial-in");
  const authorize = await owner({
    method: "POST",
    url: "/api/v1/device/authorize",
    payload: {
      name: "Box",
      os: "linux",
      arch: "x64",
      programVersion: "0.1.0",
      protocol: FAKE_DIAL_IN_PROTOCOL,
    },
  });
  expect(authorize.statusCode, authorize.body).toBe(200);
  const { userCode, deviceCode } = authorize.json();
  const confirm = await owner({
    method: "POST",
    url: "/api/v1/device/confirm",
    payload: { userCode, orgId, name: "Box", provider: "fake-dial-in" },
  });
  expect(confirm.statusCode, confirm.body).toBe(200);
  const token = await owner({
    method: "POST",
    url: "/api/v1/device/token",
    payload: { deviceCode },
  });
  expect(token.statusCode, token.body).toBe(200);
  const grant = token.json();
  deviceId = grant.deviceId;
  machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${kernel.port}/device/connect`,
    credential: grant.credential,
    hello: { revision: "r1", outsideSandbox: false },
  });
});

afterAll(async () => {
  await machine?.close();
  await kernel?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

function revocation(char: string): DeviceSignedOp {
  return { type: "revocations", digests: [Buffer.from(char.repeat(32)).toString("base64url")] };
}

it("delivers in sequence and stops until the unacknowledged row can settle", async () => {
  const ops = kernel.app.get(SignedOps);
  const tx = kernel.app.get(TransactionHost);
  const [first, second, third] = [revocation("a"), revocation("b"), revocation("c")];
  let allow = false;
  const calls: DeviceSignedOp[] = [];
  machine.onRequest((body) => {
    const request = body as { op: string; args: DeviceSignedOp };
    if (request.op !== "signed") return null;
    calls.push(request.args);
    if (JSON.stringify(request.args) === JSON.stringify(second)) {
      if (!allow) throw new Error("Delivery interrupted");
      return { applied: false, reason: "revoked" } satisfies DeviceSignedResult;
    }
    return { applied: true } satisfies DeviceSignedResult;
  });
  const seq = await withOrgScope(orgId, () =>
    tx.run(async () => {
      await ops.owe(orgId, deviceId, first);
      await ops.owe(orgId, deviceId, second);
      return ops.owe(orgId, deviceId, third);
    }),
  );
  const deliver = () => withOrgScope(orgId, () => ops.deliver({ orgId, deviceId, seq }));
  await expect(deliver()).rejects.toThrow();
  expect(calls).toEqual([first, second]);
  allow = true;
  await deliver();
  await deliver();
  expect(calls).toEqual([first, second, second, third]);
  const rows = await kernelDb(raw)
    .selectFrom("device_signed_ops")
    .select(["acked_at", "failed_reason"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .orderBy("seq")
    .execute();
  expect(rows).toEqual([
    { acked_at: expect.any(Date), failed_reason: null },
    { acked_at: null, failed_reason: "revoked" },
    { acked_at: expect.any(Date), failed_reason: null },
  ]);
  const events = await kernelDb(raw)
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.signature_refused")
    .execute();
  expect(events).toEqual([{ detail: { deviceId, seq: "2", reason: "revoked" } }]);
});

it("rolls back the allocation, operation and outbox row together", async () => {
  const ops = kernel.app.get(SignedOps);
  const tx = kernel.app.get(TransactionHost);
  const marker = randomUUID();
  const last = await kernelDb(raw)
    .selectFrom("devices")
    .select("signed_ops_last_seq")
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  await expect(
    withOrgScope(orgId, () =>
      tx.run(async () => {
        await ops.owe(orgId, deviceId, revocation("d"));
        throw new Error(marker);
      }),
    ),
  ).rejects.toThrow(marker);
  expect(
    await kernelDb(raw)
      .selectFrom("devices")
      .select("signed_ops_last_seq")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow(),
  ).toEqual(last);
  const id = `device-signed-ops-${deviceId}-${BigInt(last.signed_ops_last_seq) + 1n}`;
  expect(
    await kernelDb(raw)
      .selectFrom("outbox")
      .select("id")
      .where("job_id", "=", id)
      .executeTakeFirst(),
  ).toBeUndefined();
});

it("leaves an expired recorded approval settled without dispatching it", async () => {
  const ops = kernel.app.get(SignedOps);
  const tx = kernel.app.get(TransactionHost);
  const signer = await createFakeAppKey();
  const issuedAt = Date.now() - 2000;
  const approval = await signer.sign({
    v: 1,
    orgId,
    deviceId,
    keysEpoch: "test-epoch",
    origin: "https://cap.example",
    kind: "machine-consent",
    lifetime: "device",
    subject: machineConsentSubject({ switch: "outside-sandbox" }),
    nonce: randomBytes(16).toString("base64url"),
    issuedAt,
    expiresAt: issuedAt + 1000,
  });
  const delivered: unknown[] = [];
  machine.onRequest((body) => {
    delivered.push(body);
    return { applied: true };
  });
  const seq = await withOrgScope(orgId, () =>
    tx.run(() => ops.owe(orgId, deviceId, { type: "record", approval })),
  );
  await withOrgScope(orgId, () => ops.deliver({ orgId, deviceId, seq }));
  expect(delivered).toEqual([]);
  const row = await kernelDb(raw)
    .selectFrom("device_signed_ops")
    .select(["acked_at", "failed_reason"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("seq", "=", seq)
    .executeTakeFirstOrThrow();
  expect(row).toEqual({ acked_at: null, failed_reason: "expired" });
  const audits = await kernelDb(raw)
    .selectFrom("audit_events")
    .select("id")
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.signature_refused")
    .where(sql<boolean>`detail->>'seq' = ${seq}`)
    .execute();
  expect(audits).toEqual([]);
});

it("rejects an invalid op without allocating a sequence", async () => {
  const ops = kernel.app.get(SignedOps);
  const tx = kernel.app.get(TransactionHost);
  const read = () =>
    kernelDb(raw)
      .selectFrom("devices")
      .select("signed_ops_last_seq")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow();
  const before = await read();
  await expect(
    withOrgScope(orgId, () =>
      tx.run(() => ops.owe(orgId, deviceId, { type: "revocations", digests: ["bad digest"] })),
    ),
  ).rejects.toThrow();
  expect(await read()).toEqual(before);
});

it("allocates a strictly newer sequence even after the previous operation is pruned", async () => {
  const ops = kernel.app.get(SignedOps);
  const tx = kernel.app.get(TransactionHost);
  const db = kernelDb(raw);
  machine.onRequest(() => ({ applied: true }));
  const owe = () =>
    withOrgScope(orgId, () => tx.run(() => ops.owe(orgId, deviceId, revocation("e"))));
  const first = await owe();
  await withOrgScope(orgId, () => ops.deliver({ orgId, deviceId, seq: first }));
  await db
    .deleteFrom("device_signed_ops")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("seq", "=", first)
    .where("acked_at", "is not", null)
    .execute();
  const second = await owe();
  expect(BigInt(second)).toBe(BigInt(first) + 1n);
  await withOrgScope(orgId, () => ops.deliver({ orgId, deviceId, seq: second }));
});

it("lets only one job deliver while another job is holding the device lock", async () => {
  const ops = kernel.app.get(SignedOps);
  const tx = kernel.app.get(TransactionHost);
  let acquired = () => {};
  let release = () => {};
  const holding = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  machine.onRequest(async () => {
    calls++;
    acquired();
    await released;
    return { applied: true };
  });
  const seq = await withOrgScope(orgId, () =>
    tx.run(() => ops.owe(orgId, deviceId, revocation("f"))),
  );
  const deliver = () => withOrgScope(orgId, () => ops.deliver({ orgId, deviceId, seq }));
  const first = deliver();
  try {
    const reached = await Promise.race([holding.then(() => true), first.then(() => false)]);
    expect(reached).toBe(true);
    await expect(deliver()).rejects.toMatchObject({ code: "lock.acquire_failed" });
  } finally {
    release();
    await first;
  }
  await deliver();
  expect(calls).toBe(1);
});

it("re-delivers an identical record after losing its applied acknowledgment", async () => {
  const signer = await createFakeAppKey();
  const issuedAt = Date.now();
  const approval = await signer.sign({
    v: 1,
    orgId,
    deviceId,
    keysEpoch: "test-epoch",
    origin: "https://cap.example",
    kind: "machine-consent",
    lifetime: "device",
    subject: machineConsentSubject({ switch: "outside-sandbox" }),
    nonce: randomBytes(16).toString("base64url"),
    issuedAt,
    expiresAt: issuedAt + 60_000,
  });
  const applied: unknown[] = [];
  const attempts: unknown[] = [];
  machine.onRequest((body) => {
    const op = (body as { args: DeviceSignedOp }).args;
    attempts.push(op);
    if (applied.length === 0) {
      applied.push(op);
      throw new Error("The device applied the consent but its acknowledgment was lost");
    }
    expect(op).toEqual(applied[0]);
    return { applied: true };
  });
  const ops = kernel.app.get(SignedOps);
  const tx = kernel.app.get(TransactionHost);
  const record = { type: "record", approval } as const;
  const seq = await withOrgScope(orgId, () => tx.run(() => ops.owe(orgId, deviceId, record)));
  const deliver = () => withOrgScope(orgId, () => ops.deliver({ orgId, deviceId, seq }));
  const row = () =>
    kernelDb(raw)
      .selectFrom("device_signed_ops")
      .select(["acked_at", "failed_reason"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("seq", "=", seq)
      .executeTakeFirstOrThrow();
  await expect(deliver()).rejects.toThrow();
  expect(await row()).toEqual({ acked_at: null, failed_reason: null });
  await deliver();
  expect(await row()).toEqual({ acked_at: expect.any(Date), failed_reason: null });
  expect(applied).toEqual([record]);
  expect(attempts).toEqual([record, record]);
});
