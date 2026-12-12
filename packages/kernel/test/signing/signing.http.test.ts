import { createHash, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import {
  keyFingerprint,
  machineConsentSubject,
  type SignedStatement,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import {
  createFakePasskey,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { REDIS } from "../../src/infra/tokens.js";
import { SigningRequests } from "../../src/signing/signing-requests.service.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { seedSigningDelegation } from "./fixtures.js";

/** The arguments digest of a start without arguments (`hostServiceArgsDigest([])`). */
const NO_ARGS_DIGEST = "sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

const origin = "https://cap.example.test";
let pg: TestContainer;
let redis: TestContainer;
let kernel: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let owner: Req;
let orgId: string;
let accountId: string;
let signer: Awaited<ReturnType<typeof createFakePasskey>>;
const deviceId = randomUUID();
/** The keys epoch the device's machine reported (mirrored in `keys_revision`). */
const keysEpoch = randomUUID();
let subjectNumber = 0;

function statement(kind: "machine-consent" | "machine-consent-remove"): SignedStatement {
  const issuedAt = Date.now();
  return {
    v: 1,
    origin,
    orgId,
    deviceId,
    keysEpoch,
    kind,
    subject: machineConsentSubject({
      service: `example.s${++subjectNumber}`,
      digest: `sha256:${"0".repeat(64)}`,
      entry: "main.js",
      argsDigest: NO_ARGS_DIGEST,
    }),
    lifetime: "device",
    issuedAt,
    expiresAt: issuedAt + 60_000,
    nonce: randomBytes(16).toString("base64url"),
  };
}

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 3);
  db = legacyDbFor(raw);
  kernel = await startKernel(
    runConfig(
      { pg: pg.url, redis: redis.url },
      {
        roles: ["api"],
        http: { port: 0, publicUrl: origin },
      },
    ),
  );
  accountId = (
    await accountsFor(db).createLocal({ login: "signer", password: PW, displayName: "Signer" })
  ).id;
  owner = await session(kernel, "signer");
  orgId = await createOrg(owner);
  signer = await createFakePasskey({ origin, rpId: "cap.example.test" });
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      name: "Signing device",
      provider: "test",
    })
    .execute();
});

afterAll(async () => {
  await kernel?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

it("requires user verification when registering a key for the public URL", async () => {
  const response = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-keys/registration-options`,
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    rp: { id: "cap.example.test" },
    authenticatorSelection: { userVerification: "required" },
    challenge: expect.any(String),
  });
});

it("assertion for a logged-out device answers signature_unavailable", async () => {
  const key = await pinnedSigner();
  const request = await requestFor(statement("machine-consent"));
  await db
    .updateTable("devices")
    .set({ logged_out_at: new Date() })
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .execute();
  try {
    const approval = await key.sign(request.statement);
    const response = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`,
      payload: approval,
    });
    expect(response.json()).toMatchObject({ error: { code: "signature_unavailable" } });
  } finally {
    await db
      .updateTable("devices")
      .set({ logged_out_at: null })
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .execute();
  }
});

it("registration stores the verified key and audits its fingerprint", async () => {
  const options = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-keys/registration-options`,
  });
  const { challenge } = options.json();
  const { publicKeySpki } = signer.key;
  const jwk = createPublicKey({
    key: Buffer.from(publicKeySpki, "base64url"),
    format: "der",
    type: "spki",
  }).export({ format: "jwk" });
  if (!jwk.x || !jwk.y) throw new Error("Expected a P-256 key");
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x, "base64url")],
      [-3, Buffer.from(jwk.y, "base64url")],
    ]),
  );
  const credential = randomBytes(16);
  const id = credential.toString("base64url");
  const authData = Buffer.concat([
    createHash("sha256").update("cap.example.test").digest(),
    Buffer.from([0x45]),
    Buffer.alloc(4 + 16),
    Buffer.from([0, credential.length]),
    credential,
    cose,
  ]);
  const attestationObject = Buffer.from(
    isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"],
        ["attStmt", new Map<string, never>()],
        ["authData", authData],
      ]),
    ),
  ).toString("base64url");
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: "webauthn.create", origin, challenge }),
  ).toString("base64url");
  const response = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-keys`,
    payload: {
      clientName: "Browser key",
      response: {
        id,
        rawId: id,
        type: "public-key",
        response: { attestationObject, clientDataJSON },
        clientExtensionResults: {},
      },
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  const { key } = response.json();
  const fingerprint = await keyFingerprint(publicKeySpki);
  expect(key).toMatchObject({
    keyId: expect.any(String),
    clientName: "Browser key",
    fingerprint,
    publicKeySpki,
  });
  const stored = await db
    .selectFrom("account_signing_keys")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("key_id", "=", key.keyId)
    .executeTakeFirstOrThrow();
  expect(stored).toMatchObject({ account_id: accountId, credential_id: id, alg: -7 });
  const event = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("action", "=", "device.key_enrolled")
    .where("target", "=", key.keyId)
    .executeTakeFirstOrThrow();
  expect(event.detail).toMatchObject({ keyId: key.keyId, clientName: "Browser key", fingerprint });
});

it("lists project renewals but leaves new projects to the add flow", async () => {
  await pinnedSigner();
  const service = kernel.app.get(SigningRequests);
  await withOrgScope(orgId, async () => {
    const project = { name: "atlas", path: "/atlas" };
    const add = await service.offerProjectDirectory(orgId, accountId, deviceId, project);
    const renewal = await service.offerProjectDirectory(orgId, accountId, deviceId, project, true);
    const ids = (await service.listDevice(orgId, accountId, deviceId)).map((r) => r.id);
    expect(ids).toContain(renewal.id);
    expect(ids).not.toContain(add.id);
  });
});
it.each(["never", "unpin"])("rejects stale consent after %s", async (change) => {
  const key = await pinnedSigner();
  const request = await requestFor(statement("machine-consent"));
  await db
    .updateTable("device_machines")
    .set(
      change === "never"
        ? {
            consent: JSON.stringify({ outsideSandbox: "off", hostServices: "never", services: [] }),
          }
        : { pinned_keys: "[]" },
    )
    .where("device_id", "=", deviceId)
    .execute();
  const response = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`,
    payload: await key.sign(request.statement),
  });
  expect(response.json().error.code).toBe("signature_unavailable");
  expect(request.reason).toBe("pending");
});
async function pinnedSigner() {
  const consent = JSON.stringify({ outsideSandbox: "off", hostServices: "on", services: [] });
  const s = await createFakePasskey({ origin, rpId: "cap.example.test", keyId: randomUUID() });
  const signature = (await s.sign(statement("machine-consent"), { signCount: 0 })).signature;
  if (signature.type !== "webauthn") throw new Error("Expected a passkey");
  const fingerprint = await keyFingerprint(s.key.publicKeySpki);
  await db
    .insertInto("account_signing_keys")
    .values({
      org_id: orgId,
      account_id: accountId,
      key_id: s.key.keyId,
      kind: s.key.kind,
      alg: s.key.alg,
      credential_id: signature.credentialId,
      public_key_spki: s.key.publicKeySpki,
      client_name: s.key.clientName,
    })
    .execute();
  const pins = JSON.stringify([{ keyId: s.key.keyId, fingerprint, clientName: s.key.clientName }]);
  const row = await db
    .selectFrom("device_machines")
    .select("id")
    .where("device_id", "=", deviceId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (row)
    await db
      .updateTable("device_machines")
      .set({ pinned_keys: pins, consent })
      .where("org_id", "=", orgId)
      .where("id", "=", row.id)
      .execute();
  else
    await db
      .insertInto("device_machines")
      .values({
        org_id: orgId,
        device_id: deviceId,
        account_id: accountId,
        credential_hash: randomUUID(),
        name: "Signing device",
        os: "linux",
        arch: "x64",
        pinned_keys: pins,
        consent,
        keys_revision: JSON.stringify({ epoch: keysEpoch, revision: 1 }),
      })
      .execute();
  return s;
}

async function requestFor(s: Omit<SignedStatement, "keysEpoch"> & { keysEpoch?: string }) {
  return withOrgScope(orgId, () =>
    kernel.app
      .get(SigningRequests)
      .create({ orgId, accountId, deviceId, reason: "pending", statement: s }),
  );
}

it("a signing request binds the machine's mirrored keys epoch into its statement", async () => {
  await pinnedSigner();
  // the caller names no epoch: the kernel fills in the one the machine reported
  const { keysEpoch: _none, ...unbound } = statement("machine-consent");
  const request = await requestFor(unbound);
  expect(request.statement.keysEpoch).toBe(keysEpoch);
  expect(request.challenge).toBe(await statementDigestId(request.statement));
  // a statement naming another enrollment is not one the machine would accept
  await expect(
    requestFor({ ...statement("machine-consent"), keysEpoch: "an-earlier-epoch" }),
  ).rejects.toMatchObject({ code: "validation_failed" });
  // and an assertion over a statement of another epoch is refused as revoked
  const other = await pinnedSigner();
  const stale = await requestFor(statement("machine-consent"));
  const response = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-requests/${stale.id}/assertion`,
    payload: await other.sign({ ...stale.statement, keysEpoch: "an-earlier-epoch" }),
  });
  expect(response.json()).toMatchObject({ error: { code: "approval_signature_invalid" } });
});

it("a wrong origin is refused and audited", async () => {
  const s = await pinnedSigner();
  const request = await requestFor(statement("machine-consent"));
  const response = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`,
    payload: await s.sign(request.statement, { origin: "https://other.example.test" }),
  });
  expect(response.json()).toMatchObject({
    error: { code: "approval_signature_invalid", details: [{ reason: "bad_signature" }] },
  });
  const row = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.signature_refused")
    .executeTakeFirstOrThrow();
  expect(row.detail).toMatchObject({ reason: "bad_signature" });
});

it("refuses an assertion from a key the machine did not pin", async () => {
  await pinnedSigner();
  const request = await requestFor(statement("machine-consent"));
  const response = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`,
    payload: await signer.sign(request.statement),
  });
  expect(response.json()).toMatchObject({
    error: { code: "approval_signature_invalid", details: [{ reason: "unknown_key" }] },
  });
});

it("stores the assertion counter and owes one record even when the assertion is retried", async () => {
  const s = await pinnedSigner();
  const request = await requestFor(statement("machine-consent"));
  const approval = await s.sign(request.statement, { signCount: 2 });
  const url = `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`;
  for (const _ of [0, 1]) {
    const response = await owner({ method: "POST", url, payload: approval });
    expect(response.statusCode, response.body).toBe(204);
  }
  const key = await db
    .selectFrom("account_signing_keys")
    .select("sign_count")
    .where("org_id", "=", orgId)
    .where("key_id", "=", s.key.keyId)
    .executeTakeFirstOrThrow();
  expect(key.sign_count).toBe("2");
  const ops = await db
    .selectFrom("device_signed_ops")
    .select("payload")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();
  expect(ops).toEqual([{ payload: { type: "record", approval } }]);
});

it("refuses even a retried assertion when the device has cleared its pinned keys", async () => {
  const s = await pinnedSigner();
  const request = await requestFor(statement("machine-consent"));
  const approval = await s.sign(request.statement);
  const url = `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`;
  const accepted = await owner({ method: "POST", url, payload: approval });
  expect(accepted.statusCode, accepted.body).toBe(204);
  await db
    .updateTable("device_machines")
    .set({ pinned_keys: "[]" })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();
  const retried = await owner({ method: "POST", url, payload: approval });
  expect(retried.json()).toMatchObject({ error: { code: "signature_unavailable" } });
});

it("key removal revokes and owes every delegation signed by that key", async () => {
  const removed = await pinnedSigner();
  const authorizer = await pinnedSigner();
  const pin = async ({ key }: typeof signer) => ({
    keyId: key.keyId,
    clientName: key.clientName,
    fingerprint: await keyFingerprint(key.publicKeySpki),
  });
  await db
    .updateTable("device_machines")
    .set({ pinned_keys: JSON.stringify([await pin(removed), await pin(authorizer)]) })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();
  const revoked = await seedSigningDelegation(db, {
    orgId,
    accountId,
    deviceId,
    keyId: removed.key.keyId,
  });
  const kept = await seedSigningDelegation(db, {
    orgId,
    accountId,
    deviceId,
    keyId: authorizer.key.keyId,
  });
  const approval = await authorizer.sign({
    ...statement("machine-consent"),
    kind: "key-remove",
    subject: removed.key.keyId,
  });
  const remove = () =>
    owner({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/signing-keys/${removed.key.keyId}`,
      payload: { approvals: [approval] },
    });
  const [response, retry] = await Promise.all([remove(), remove()]);
  expect(response.statusCode, response.body).toBe(204);
  expect(retry.statusCode, retry.body).toBe(204);
  const delegation = (id: string) =>
    db
      .selectFrom("device_delegations")
      .select(["revoked_at", "revoked_reason"])
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  expect(await delegation(revoked.id)).toEqual({
    revoked_at: expect.any(Date),
    revoked_reason: "key_removed",
  });
  expect(await delegation(kept.id)).toEqual({ revoked_at: null, revoked_reason: null });
  const rows = await db
    .selectFrom("device_signed_ops")
    .select("payload")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .orderBy("seq", "desc")
    .limit(2)
    .execute();
  expect(rows.reverse()).toEqual([
    { payload: { type: "revocations", digests: [await statementDigestId(revoked.statement)] } },
    { payload: { type: "record", approval } },
  ]);
  const key = await db
    .selectFrom("account_signing_keys")
    .select("revoked_at")
    .where("org_id", "=", orgId)
    .where("key_id", "=", removed.key.keyId)
    .executeTakeFirstOrThrow();
  expect(key.revoked_at).toBeInstanceOf(Date);
});

it("indexes the signer of every live delegation within its org", async () => {
  const index = await sql<{ indexdef: string }>`
    SELECT indexdef FROM pg_indexes WHERE schemaname = 'capybara'
    AND indexname = 'device_delegations_live_key_idx'
  `.execute(db);
  expect(index.rows).toEqual([
    {
      indexdef: expect.stringMatching(
        /org_id, \(\(signature ->> 'keyId'::text\)\).*WHERE \(revoked_at IS NULL\)/,
      ),
    },
  ]);
});

it("counts a device pin only when the fingerprint matches the key", async () => {
  const s = await pinnedSigner();
  await db
    .updateTable("device_machines")
    .set({
      pinned_keys: JSON.stringify([
        { keyId: s.key.keyId, clientName: null, fingerprint: "0000-0000-0000-0000" },
      ]),
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .execute();
  const listing = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/signing-keys` });
  expect(listing.json().keys).toContainEqual(
    expect.objectContaining({ keyId: s.key.keyId, pinnedDeviceIds: [] }),
  );
  const removed = await owner({
    method: "DELETE",
    url: `/api/v1/orgs/${orgId}/signing-keys/${s.key.keyId}`,
    payload: { approvals: [] },
  });
  expect(removed.statusCode, removed.body).toBe(204);
});

it("validates UUID params and limits removal to 32 approvals", async () => {
  const key = await pinnedSigner();
  const url = `/api/v1/orgs/${orgId}/signing-keys`;
  const invalid = await owner({
    method: "DELETE",
    url: `${url}/not-a-uuid`,
    payload: { approvals: [] },
  });
  expect(invalid.json()).toMatchObject({ error: { code: "validation_failed" } });
  const approval = await key.sign(statement("machine-consent"));
  const oversized = await owner({
    method: "DELETE",
    url: `${url}/${key.key.keyId}`,
    payload: { approvals: Array(33).fill(approval) },
  });
  expect(oversized.json()).toMatchObject({ error: { code: "validation_failed" } });
});

it("keeps the 15 minute delivery window but refuses a new answer after 10 minutes", async () => {
  const key = await pinnedSigner();
  const issuedAt = Date.now() - 590_000;
  const request = await requestFor({
    ...statement("machine-consent"),
    issuedAt,
    expiresAt: issuedAt + 900_000,
  });
  expect(request.answerBy).toBe(issuedAt + 600_000);
  expect(request.statement.expiresAt).toBe(issuedAt + 900_000);
  // Store an elapsed answer deadline without delaying or changing the signed statement.
  const redis = kernel.app.get<Redis>(REDIS);
  const requestKey = `signing:request:${orgId}:${accountId}:${request.id}`;
  const raw = await redis.get(requestKey);
  if (raw === null) throw new Error("Missing pending signing request");
  await redis.set(
    requestKey,
    JSON.stringify({ ...JSON.parse(raw), answerBy: Date.now() - 1 }),
    "KEEPTTL",
  );
  const reply = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`,
    payload: await key.sign(request.statement),
  });
  expect(reply.json()).toMatchObject({
    error: { code: "approval_signature_invalid", details: [{ reason: "expired" }] },
  });
});

it("audits signed machine consent removal once", async () => {
  const signer = await pinnedSigner();
  const approval = await signer.sign(statement("machine-consent-remove"));
  for (const _ of [0, 1]) {
    const reply = await owner({
      method: "DELETE",
      url: `/api/v1/orgs/${orgId}/devices/${deviceId}/machine-consents`,
      payload: approval,
    });
    expect(reply.statusCode, reply.body).toBe(204);
  }
  const entries = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.machine_consent_removed")
    .execute();
  expect(entries).toEqual([
    { detail: { deviceId, subject: approval.statement.subject, keyId: approval.keyId } },
  ]);
});

it("only reports applied subjects of this enrollment matching the current consent after a local change", async () => {
  const signer = await pinnedSigner();
  const request = await requestFor(statement("machine-consent"));
  const { service, digest } = JSON.parse(request.statement.subject);
  const reply = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`,
    payload: await signer.sign(request.statement),
  });
  expect(reply.statusCode).toBe(204);
  const read = async () =>
    (
      await owner({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/devices/${deviceId}/machine-consents`,
      })
    ).json();
  const local = async (current: string, epoch = keysEpoch) =>
    db
      .updateTable("device_machines")
      .set({
        consent: JSON.stringify({
          epoch: "local",
          revision: 2,
          outsideSandbox: "off",
          hostServices: "on",
          services: [{ id: service, digest: current }],
        }),
        keys_revision: JSON.stringify({ epoch, revision: 1 }),
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .execute();
  await local(digest);
  expect(await read()).toMatchObject({ keysEpoch, signedSubjects: [] });
  await db
    .updateTable("device_signed_ops")
    .set({ acked_at: new Date() })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("payload", "is not", null)
    .execute();
  expect((await read()).signedSubjects).toContain(request.statement.subject);
  await local(`sha256:${"1".repeat(64)}`);
  expect((await read()).signedSubjects).toEqual([]);
  await local(digest, randomUUID());
  expect((await read()).signedSubjects).toEqual([]);
});
