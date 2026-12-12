import { randomBytes, randomUUID } from "node:crypto";
import { keyFingerprint, type SignedStatement } from "@capybara-hq/plugin-sdk";
import { createFakeAppKey } from "@capybara-hq/testing";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import type { SigningRequest } from "../../src/signing/signing-requests.service.js";

/** Pins a test phone to the connected device's current signing enrollment. */
export async function pinTestDeviceKey(
  db: KernelSchemaDb,
  input: { orgId: string; accountId: string; deviceId: string; origin: string },
) {
  const { orgId, accountId, deviceId } = input;
  const signer = await createFakeAppKey({ keyId: randomUUID() });
  const keysEpoch = randomUUID();
  const { key } = signer;
  await db
    .insertInto("account_signing_keys")
    .values({
      org_id: orgId,
      account_id: accountId,
      key_id: key.keyId,
      kind: key.kind,
      alg: key.alg,
      client_name: key.clientName,
      public_key_spki: key.publicKeySpki,
    })
    .execute();
  await db
    .updateTable("device_machines")
    .set({
      pinned_keys: JSON.stringify([
        {
          keyId: key.keyId,
          fingerprint: await keyFingerprint(key.publicKeySpki),
          clientName: key.clientName,
        },
      ]),
      keys_revision: JSON.stringify({ epoch: keysEpoch, revision: 1 }),
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .execute();

  return {
    ...signer,
    async privateHost(host: string) {
      const issuedAt = Date.now();
      const statement: SignedStatement = {
        orgId,
        deviceId,
        origin: input.origin,
        v: 1,
        keysEpoch,
        kind: "private-host",
        subject: host,
        lifetime: "device",
        issuedAt,
        expiresAt: issuedAt + 600_000,
        nonce: randomBytes(16).toString("base64url"),
      };
      return signer.sign(statement);
    },
  };
}

export function approvalSigningRequests(detail: unknown): SigningRequest[] {
  const requests = (detail as { signingRequests?: SigningRequest[] } | null)?.signingRequests;
  if (!requests?.length) throw new Error("The device approval has no signing requests");
  return requests;
}

/** Switch profiles without delegating the crossings the matrix expects to ask about. */
export async function signNarrowDelegation(
  req: import("./runs.js").Req,
  orgId: string,
  deviceId: string,
  conversationId: string,
  signer: Awaited<ReturnType<typeof pinTestDeviceKey>>,
) {
  const base = `/api/v1/orgs/${orgId}`;
  const res = await req({
    method: "POST",
    url: `${base}/devices/${deviceId}/delegations`,
    payload: { conversationId, kinds: ["directory"], directories: ["/srv/unrelated"] },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  const request = res.json().signingRequest as SigningRequest;
  const result = await req({
    method: "POST",
    url: `${base}/signing-requests/${request.id}/assertion`,
    payload: await signer.sign(request.statement),
  });
  if (result.statusCode !== 204) throw new Error(result.body);
}
