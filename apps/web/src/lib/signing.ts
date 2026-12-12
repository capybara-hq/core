import { apiFetch } from "./api";

export interface Statement {
  v: 1;
  origin: string;
  orgId: string;
  deviceId: string;
  keysEpoch: string;
  kind: string;
  subject: string;
  lifetime: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  scope?: unknown;
  text?: { en: string; zh: string };
}
export interface SigningRequest {
  id: string;
  statement: Statement;
  challenge: string;
  answerBy?: number;
  projectName?: string;
  allowCredentials: { type: "public-key"; id: string; keyId: string }[];
}
export interface OutsideExec {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  background?: { taskId?: string; outputPath: string; retainUntilMs: number };
}
export interface DelegationScope {
  conversationId?: string;
  taskId?: string;
  kinds: ("outside-sandbox" | "directory" | "private-host" | "host-service")[];
  directories?: string[];
  hosts?: string[];
  services?: string[];
  serviceScopes?: Record<string, unknown>;
  expiresAt?: number;
}
export interface SigningKey {
  keyId: string;
  clientName: string;
  fingerprint: string;
  credentialId: string | null;
  pinnedDeviceIds: string[];
}
export interface MachineKeys {
  consent?: {
    outsideSandbox: string;
    hostServices: string;
    services: { id: string; digest: string }[];
  } | null;
  keys: Pick<SigningKey, "keyId" | "clientName" | "fingerprint">[];
  keysEpoch: string | null;
  signedSubjects: string[];
}
export interface Delegation {
  id: string;
  statement: Statement;
  keyId: string;
}

export function encode64(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function decode64(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}
// Mirror the SDK's sortedJson, including lexical ordering of numeric property names.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(obj)
        .sort()
        .filter((k) => obj[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
        .join(",") +
      "}"
    );
  }
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw new TypeError("Invalid signing number");
  return JSON.stringify(value);
}
const digest = (value: unknown) =>
  crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
export const statementChallenge = async (statement: Statement) => encode64(await digest(statement));
export async function outsideSubject({ command, cwd, env, timeoutMs, background }: OutsideExec) {
  return subjectDigest({
    command,
    cwd,
    env,
    timeoutMs,
    background: background && {
      outputPath: background.outputPath,
      retainUntilMs: background.retainUntilMs,
    },
  });
}
export async function subjectDigest(value: unknown) {
  const hash = await digest(value);
  return `sha256:${Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("")}`;
}

type RegistrationOptions = Omit<
  PublicKeyCredentialCreationOptions,
  "challenge" | "user" | "excludeCredentials" | "extensions"
> & {
  challenge: string;
  user: Omit<PublicKeyCredentialUserEntity, "id"> & { id: string };
  excludeCredentials?: { type: "public-key"; id: string }[];
};
export async function createPasskey(options: RegistrationOptions) {
  const credential = (await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: decode64(options.challenge),
      user: { ...options.user, id: decode64(options.user.id) },
      excludeCredentials:
        options.excludeCredentials?.map((c) => ({ ...c, id: decode64(c.id) })) ?? [],
      authenticatorSelection: { ...options.authenticatorSelection, userVerification: "required" },
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("Cancelled", "NotAllowedError");
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    type: "public-key" as const,
    id: credential.id,
    rawId: encode64(credential.rawId),
    clientExtensionResults: {},
    response: {
      clientDataJSON: encode64(response.clientDataJSON),
      attestationObject: encode64(response.attestationObject),
    },
  };
}
export function canOfferConsent(request: SigningRequest & { reason?: string }) {
  return (
    request.allowCredentials.length > 0 &&
    (request.reason === undefined ||
      [
        "not-now",
        "timeout",
        "pending",
        "changed",
        "declined",
        "rate_limited",
        "revoked",
        "queued",
      ].includes(request.reason))
  );
}
export async function signStatement(request: SigningRequest, exec?: OutsideExec) {
  const { statement, challenge, allowCredentials } = structuredClone(request);
  if (
    !statement.text?.en ||
    !statement.text.zh ||
    statement.origin !== location.origin ||
    !allowCredentials.length ||
    statementChallengeExpired(request) ||
    (await statementChallenge(statement)) !== challenge ||
    (statement.kind === "host-call" &&
      (statement.scope === undefined ||
        (await subjectDigest(statement.scope)) !== statement.subject)) ||
    (exec && statement.kind !== "outside-sandbox") ||
    (statement.kind === "outside-sandbox" &&
      (!exec || (await outsideSubject(exec)) !== statement.subject)) ||
    (statement.kind === "machine-consent" && !canOfferConsent(request))
  )
    throw new Error("Invalid signing request");
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: decode64(challenge),
      userVerification: "required",
      allowCredentials: allowCredentials.map(({ id, type }) => ({ type, id: decode64(id) })),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("Cancelled", "NotAllowedError");
  const credentialId = encode64(credential.rawId);
  const key = allowCredentials.find((c) => c.id === credentialId);
  if (!key) throw new Error("Unknown signing key");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    statement,
    keyId: key.keyId,
    signature: {
      type: "webauthn" as const,
      credentialId,
      authenticatorData: encode64(response.authenticatorData),
      clientDataJSON: encode64(response.clientDataJSON),
      signature: encode64(response.signature),
    },
  };
}
export type SignedApproval = Awaited<ReturnType<typeof signStatement>>;
export const statementChallengeExpired = (request: SigningRequest) =>
  Math.min(request.answerBy ?? Infinity, request.statement.expiresAt) <= Date.now();

export const signingBase = (org: string) => `/api/v1/orgs/${encodeURIComponent(org)}`;
export const deviceBase = (org: string, id: string) =>
  `${signingBase(org)}/devices/${encodeURIComponent(id)}`;
const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
export async function registerKey(org: string, clientName: string) {
  const url = `${signingBase(org)}/signing-keys`;
  const options = await apiFetch<RegistrationOptions>(`${url}/registration-options`, {
    method: "POST",
  });
  const response = await createPasskey(options);
  const { key } = await apiFetch<{ key: Omit<SigningKey, "pinnedDeviceIds"> }>(
    url,
    post({ clientName, response }),
  );
  return { ...key, pinnedDeviceIds: [] as string[] };
}
export const assertSignature = (org: string, id: string, approval: SignedApproval) =>
  apiFetch<void>(
    `${signingBase(org)}/signing-requests/${encodeURIComponent(id)}/assertion`,
    post(approval),
  );
export const requestDelegation = async (org: string, id: string, scope: DelegationScope) =>
  (
    await apiFetch<{ signingRequest: SigningRequest }>(
      `${deviceBase(org, id)}/delegations`,
      post(scope),
    )
  ).signingRequest;
export const revokeDelegation = (org: string, id: string, grant: string) =>
  apiFetch<void>(`${deviceBase(org, id)}/delegations/${encodeURIComponent(grant)}`, {
    method: "DELETE",
  });
export const removeKey = (org: string, id: string, approvals: SignedApproval[]) =>
  apiFetch<void>(`${signingBase(org)}/signing-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: JSON.stringify({ approvals }),
  });
export const removeConsent = (org: string, id: string, approval: SignedApproval) =>
  apiFetch<void>(`${deviceBase(org, id)}/machine-consents`, {
    method: "DELETE",
    body: JSON.stringify(approval),
  });
