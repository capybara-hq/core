import { vi } from "vitest";
import { type SigningRequest, statementChallenge, subjectDigest } from "../../src/lib/signing";
import { json } from "./api";

export async function signingRequest(
  kind = "directory",
  subject = "/project",
): Promise<SigningRequest & { statement: { text: { en: string; zh: string } } }> {
  const issuedAt = Date.now();
  const delegation =
    kind === "delegation"
      ? {
          deviceId: "e1",
          notBefore: issuedAt,
          expiresAt: issuedAt + 60000,
          ...(subject === "/project"
            ? { kinds: ["directory"], conversationId: "c1" }
            : JSON.parse(subject)),
        }
      : undefined;
  const statement = {
    v: 1 as const,
    kind,
    subject: delegation ? JSON.stringify(delegation) : subject,
    ...(kind === "machine-consent" &&
      subject === "/project" && { subject: JSON.stringify({ switch: "outside-sandbox" }) }),
    ...(kind === "host-call" && {
      service: "browser.preview",
      subject: await subjectDigest({ option: subject }),
      scope: { option: subject },
    }),
    orgId: "o1",
    deviceId: "e1",
    origin: location.origin,
    keysEpoch: "current",
    lifetime: "device",
    issuedAt,
    expiresAt: delegation?.expiresAt ?? issuedAt + 60000,
    nonce: "nonce",
    text: { en: "Review <b>exact</b> text", zh: "确认授权" },
  };
  return {
    id: "req",
    ...(kind === "machine-consent" && { reason: "pending" }),
    ...(kind === "delegation" && { replacesDelegationId: null }),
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
