import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFingerprint, machineConsentSubject } from "@capybara-hq/plugin-sdk";
import {
  createDualReplicaHarness,
  createFakePasskey,
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  type Harness,
} from "@capybara-hq/testing";
import { afterAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { accountsFor } from "../helpers/identity.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import { enableExtensions, PW, waitFor } from "../helpers/runs.js";

const origin = "https://cap.example";
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let harness: Harness;
let raw: ReturnType<typeof createDb>;
let machine: FakeDialInMachine;
let extensionsDir: string;

afterAll(async () => {
  await machine?.close();
  await harness?.stop();
  await raw?.destroy();
  await bootstrap?.cleanup();
  if (extensionsDir) await rm(extensionsDir, { recursive: true, force: true });
});

it("an op owed on replica A is delivered by replica B's job", async () => {
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  extensionsDir = await mkdtemp(join(tmpdir(), "cap-signed-ops-"));
  harness = await createDualReplicaHarness({
    extensions: [],
    bootstrap: { dir: bootstrap.dir, manifest: bootstrap.manifest },
    roles: [["api", "gateway"], ["worker"]],
    config: {
      auth: { cookieSecure: false },
      http: { publicUrl: origin },
      extensionHost: { dir: extensionsDir },
    },
  });
  raw = createDb(harness.dbUrl, 2);
  const db = kernelDb(raw);
  const account = await accountsFor(db).createLocal({
    login: "owner",
    password: PW,
    displayName: "Owner",
  });
  let cookie = "";
  async function post(path: string, body: unknown) {
    const response = await harness.requestTo(0, path, {
      method: "POST",
      headers: { "x-capybara-csrf": "1", "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.status, text).toBeLessThan(300);
    if (path === "/api/v1/auth/login")
      cookie = response.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    return JSON.parse(text);
  }
  await post("/api/v1/auth/login", { login: "owner", password: PW });
  const { org } = await post("/api/v1/orgs", { name: "Signed delivery" });
  const orgId: string = org.id;
  await enableExtensions(raw, orgId, "fake-dial-in");
  const { userCode, deviceCode } = await post("/api/v1/device/authorize", {
    name: "box",
    os: "linux",
    arch: "x64",
    programVersion: "0.1.0",
    protocol: FAKE_DIAL_IN_PROTOCOL,
  });
  await post("/api/v1/device/confirm", { userCode, orgId, name: "Box", provider: "fake-dial-in" });
  const { deviceId, credential } = await post("/api/v1/device/token", { deviceCode });

  const signer = await createFakePasskey({ origin, rpId: "cap.example" });
  const issuedAt = Date.now();
  const approval = await signer.sign({
    v: 1,
    origin,
    orgId,
    deviceId,
    keysEpoch: "test-epoch",
    kind: "machine-consent-remove",
    subject: machineConsentSubject({ switch: "outside-sandbox" }),
    lifetime: "device",
    issuedAt,
    expiresAt: issuedAt + 900_000,
    nonce: randomBytes(16).toString("base64url"),
  });
  if (approval.signature.type !== "webauthn") throw new Error("Expected a passkey");
  const { key } = signer;
  const fingerprint = await keyFingerprint(key.publicKeySpki);
  await db
    .insertInto("account_signing_keys")
    .values({
      org_id: orgId,
      account_id: account.id,
      key_id: key.keyId,
      kind: key.kind,
      alg: key.alg,
      public_key_spki: key.publicKeySpki,
      client_name: key.clientName,
      credential_id: approval.signature.credentialId,
    })
    .execute();
  machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${harness.replicas[0].port}/device/connect`,
    credential,
    hello: { revision: "r1", outsideSandbox: false },
  });
  await db
    .updateTable("device_machines")
    .set({
      pinned_keys: JSON.stringify([{ keyId: key.keyId, fingerprint, clientName: key.clientName }]),
      keys_revision: JSON.stringify({ epoch: "test-epoch", revision: 0 }),
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();
  const delivered: unknown[] = [];
  machine.onRequest((body) => {
    const op = body as { op: string; args: unknown };
    if (op.op !== "signed") return null;
    delivered.push(op.args);
    return { applied: true };
  });

  const remove = async (signed: typeof approval) => {
    const response = await harness.requestTo(
      0,
      `/api/v1/orgs/${orgId}/devices/${deviceId}/machine-consents`,
      {
        method: "DELETE",
        headers: { "x-capybara-csrf": "1", "content-type": "application/json", cookie },
        body: JSON.stringify(signed),
      },
    );
    expect(response.status, await response.text()).toBe(204);
  };
  await remove(approval);
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("device_signed_ops")
          .select("acked_at")
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("seq", "=", "1")
          .executeTakeFirst()
      )?.acked_at != null,
    30_000,
    "the worker acknowledged the signed op",
  );
  expect(delivered).toEqual([{ type: "record", approval }]);

  // Both worker replicas can now claim jobs for the same device. Hold the lower sequence
  // at the machine while a second API request commits a higher sequence.
  await harness.startExtraReplica(["worker"]);
  let reached = () => {};
  let release = () => {};
  const inFlight = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const second = await signer.sign({
    ...approval.statement,
    nonce: randomBytes(16).toString("base64url"),
  });
  const third = await signer.sign({
    ...approval.statement,
    nonce: randomBytes(16).toString("base64url"),
  });
  machine.onRequest(async (body) => {
    const op = body as { op: string; args: { approval: typeof approval } };
    if (op.op !== "signed") return null;
    delivered.push(op.args);
    if (op.args.approval.statement.nonce === second.statement.nonce) {
      reached();
      await released;
    }
    return { applied: true };
  });
  try {
    await remove(second);
    await inFlight;
    await remove(third);
  } finally {
    release();
  }
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("device_signed_ops")
          .select("seq")
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("acked_at", "is not", null)
          .execute()
      ).length === 3,
    30_000,
    "both jobs settled",
  );
  expect(delivered).toEqual(
    [approval, second, third].map((signed) => ({ type: "record", approval: signed })),
  );
});
