import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statementDigestId } from "@capybara-hq/plugin-sdk";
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

it("revocation on replica A reaches the machine through replica B's job", async () => {
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  extensionsDir = await mkdtemp(join(tmpdir(), "cap-signed-revocations-"));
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
    kind: "private-host",
    subject: "db.corp:5432",
    lifetime: "device",
    issuedAt,
    expiresAt: issuedAt + 900_000,
    nonce: randomBytes(16).toString("base64url"),
  });

  const hostId = randomUUID();
  await db
    .insertInto("device_private_hosts")
    .values({
      id: hostId,
      org_id: orgId,
      device_id: deviceId,
      host: approval.statement.subject,
      granted_by: account.id,
      signature: JSON.stringify(approval),
    })
    .execute();

  machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${harness.replicas[0].port}/device/connect`,
    credential,
    hello: { revision: "r1", outsideSandbox: false },
  });
  const delivered: unknown[] = [];
  machine.onRequest((body) => {
    const req = body as { op: string; args: unknown };
    if (req.op === "signed") {
      delivered.push(req.args);
      return { applied: true };
    }
    return {};
  });

  const response = await harness.requestTo(
    0,
    `/api/v1/orgs/${orgId}/devices/${deviceId}/private-hosts/${hostId}`,
    {
      method: "DELETE",
      headers: { "x-capybara-csrf": "1", cookie },
    },
  );
  expect(response.status, await response.text()).toBe(204);
  await waitFor(
    async () =>
      (
        await db
          .selectFrom("device_signed_ops")
          .select("acked_at")
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .executeTakeFirst()
      )?.acked_at != null,
    30_000,
    "worker replica acknowledged the revocation",
  );
  expect(delivered).toEqual([
    {
      type: "revocations",
      digests: [await statementDigestId(approval.statement)],
    },
  ]);
  const event = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.private_host_revoked")
    .executeTakeFirstOrThrow();
  expect(event.detail).toMatchObject({ signed: true, hostId });
});
