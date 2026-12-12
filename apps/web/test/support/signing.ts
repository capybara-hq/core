import { vi } from "vitest";
import { type SigningRequest, statementChallenge, subjectDigest } from "../../src/lib/signing";
import { json } from "./api";

export async function signingRequest(
  kind = "directory",
  subject = "/project",
): Promise<SigningRequest & { statement: { text: { en: string; zh: string } } }> {
  const statement = {
    v: 1 as const,
    kind,
    subject,
    ...(kind === "host-call" && {
      subject: await subjectDigest({ option: subject }),
      scope: { option: subject },
    }),
    orgId: "o1",
    deviceId: "e1",
    origin: location.origin,
    keysEpoch: "current",
    lifetime: "device",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60000,
    nonce: "nonce",
    text: { en: "Review <b>exact</b> text", zh: "确认授权" },
  };
  return {
    id: "req",
    statement,
    challenge: await statementChallenge(statement),
    allowCredentials: [{ type: "public-key", keyId: "other", id: "AQ" }],
  };
}
export function fakePasskey() {
  const bytes = Uint8Array.of(1).buffer;
  const response = {
    clientDataJSON: bytes,
    authenticatorData: bytes,
    signature: bytes,
    attestationObject: bytes,
  };
  const credential = { rawId: bytes, id: "AQ", response, getClientExtensionResults: () => ({}) };
  const credentials = {
    create: vi.fn().mockResolvedValue(credential),
    get: vi.fn().mockResolvedValue(credential),
  };
  Object.defineProperty(navigator, "credentials", { value: credentials, configurable: true });
  return credentials;
}

export const signingRoutes = (device: string) => ({
  [`GET ${device.split("/devices/")[0]}/signing-keys`]: () => json(200, { keys: [] }),
  [`GET ${device}/signing-requests`]: () => json(200, { signingRequests: [] }),
  [`GET ${device}/machine-consents`]: () =>
    json(200, { keys: [], signedSubjects: [], keysEpoch: null }),
  [`GET ${device}/delegations`]: () => json(200, { delegations: [] }),
});
