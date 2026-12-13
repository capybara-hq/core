import type { PinnedKey, SignedApproval, SignedStatement } from "@capybara-hq/plugin-sdk";
import { createFakeAppKey } from "./fake-authenticator.js";

/** Pin only the public key on the test device. The harness holds the signer. */
export interface FakeSigningKey {
  readonly pinned: PinnedKey;
  sign(statement: SignedStatement): Promise<SignedApproval>;
}

/** P-256 app key signing the canonical statement digest with phase 2's software signer. */
export async function fakeSigningKey(): Promise<FakeSigningKey> {
  const { key, sign } = await createFakeAppKey();
  return { pinned: key, sign };
}

/** Change a signature byte, preserving the statement, key id and base64url encoding. */
export function forgeApproval(approval: SignedApproval): SignedApproval {
  const bytes = Buffer.from(approval.signature.signature, "base64url");
  bytes[bytes.length - 1] = bytes.readUInt8(bytes.length - 1) ^ 1;
  return {
    ...approval,
    signature: { ...approval.signature, signature: bytes.toString("base64url") },
  };
}

/** Sign an already expired call, preserving its duration so only the time check refuses it. */
export function expireApproval(
  key: FakeSigningKey,
  statement: SignedStatement,
): Promise<SignedApproval> {
  const expiresAt = Date.now() - 60_000;
  return key.sign({
    ...statement,
    issuedAt: expiresAt - (statement.expiresAt - statement.issuedAt),
    expiresAt,
  });
}

/** Sign a different device or operation. The signature itself must still verify. */
export function retargetApproval(
  key: FakeSigningKey,
  statement: SignedStatement,
  target: { deviceId: string } | { subject: string },
): Promise<SignedApproval> {
  return key.sign({ ...statement, ...target });
}
