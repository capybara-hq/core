/**
 * A software signing key for tests of signed approvals (device model simplification §5.4): a
 * passkey that makes WebAuthn assertions (ES256, RS256 or EdDSA, as a browser's authenticator
 * would) and a mobile app key (ECDSA P-256 over the statement digest, DER-encoded, as the Secure
 * Enclave and Android Keystore produce). Each one pins as a `PinnedKey` and signs a
 * `SignedStatement` into a `SignedApproval`. Overrides break one check at a time, so a test can
 * flip a single byte or field.
 */
import { randomBytes, type webcrypto } from "node:crypto";
import {
  type PinnedKey,
  type SignedApproval,
  type SignedStatement,
  statementDigest,
} from "@capybara-hq/plugin-sdk";

/** The COSE algorithm of a fake passkey: ES256 (-7), RS256 (-257) or EdDSA (-8). */
export type FakePasskeyAlg = -7 | -257 | -8;

/** Overrides of one signature, each breaking one WebAuthn check (defaults: a valid assertion). */
export interface FakeSignOverrides {
  /** The relying party id whose SHA-256 the authenticator data carries. */
  rpId?: string;
  /** The `origin` of `clientDataJSON`. */
  origin?: string;
  /** The `type` of `clientDataJSON` (default `webauthn.get`). */
  type?: string;
  /** Whether the UV flag is set (default true). */
  uv?: boolean;
  /** Whether the UP flag is set (default true). */
  up?: boolean;
  /** The sign count (default: one more than the last signature's; 1 for the first). */
  signCount?: number;
  /** The statement whose digest is the challenge (default: the signed statement). */
  challengeOf?: SignedStatement;
}

/** A software signing key: its pinned form and a signer. */
export interface FakeAuthenticator {
  /** The key as a machine pins it (sign count 0). */
  readonly key: PinnedKey;
  /** Signs `statement` (WebAuthn overrides apply to a passkey only). */
  sign(statement: SignedStatement, overrides?: FakeSignOverrides): Promise<SignedApproval>;
}

const subtle = globalThis.crypto.subtle;
const b64url = (bytes: Uint8Array | ArrayBuffer) =>
  Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString("base64url");
const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await subtle.digest("SHA-256", bytes));

/** A raw `r‖s` P-256 signature as DER (`SEQUENCE { INTEGER r, INTEGER s }`). */
function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = b.slice(i);
    return (v[0] as number) & 0x80 ? [0x02, v.length + 1, 0, ...v] : [0x02, v.length, ...v];
  };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

const algorithms = {
  [-7]: {
    gen: { name: "ECDSA", namedCurve: "P-256" },
    sign: { name: "ECDSA", hash: "SHA-256" },
  },
  [-257]: {
    gen: {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    sign: { name: "RSASSA-PKCS1-v1_5" },
  },
  [-8]: { gen: { name: "Ed25519" }, sign: { name: "Ed25519" } },
} as const;

async function generate(alg: FakePasskeyAlg) {
  const pair = (await subtle.generateKey(algorithms[alg].gen, true, [
    "sign",
    "verify",
  ])) as webcrypto.CryptoKeyPair;
  return { pair, spki: b64url(await subtle.exportKey("spki", pair.publicKey)) };
}

async function signBytes(
  alg: FakePasskeyAlg,
  key: webcrypto.CryptoKey,
  data: Uint8Array<ArrayBuffer>,
) {
  const sig = new Uint8Array(await subtle.sign(algorithms[alg].sign, key, data));
  return alg === -7 ? rawToDer(sig) : sig;
}

/**
 * A software passkey for relying party `rpId` and `origin` (the deployment's `http.publicUrl` and
 * its host). Each signature is an assertion with UP and UV set and a growing sign count.
 */
export async function createFakePasskey(opts: {
  rpId: string;
  origin: string;
  alg?: FakePasskeyAlg;
  keyId?: string;
  clientName?: string;
}): Promise<FakeAuthenticator> {
  const alg = opts.alg ?? -7;
  const { pair, spki } = await generate(alg);
  const credentialId = b64url(randomBytes(16));
  let count = 0;
  const key: PinnedKey = {
    keyId: opts.keyId ?? `k-${b64url(randomBytes(9))}`,
    kind: "webauthn",
    alg,
    publicKeySpki: spki,
    clientName: opts.clientName ?? "Test browser",
    signCount: 0,
  };
  return {
    key,
    async sign(statement, o = {}) {
      const challenge = b64url(await statementDigest(o.challengeOf ?? statement));
      const clientData = new TextEncoder().encode(
        JSON.stringify({
          type: o.type ?? "webauthn.get",
          challenge,
          origin: o.origin ?? opts.origin,
          crossOrigin: false,
        }),
      );
      count = o.signCount ?? count + 1;
      const flags = ((o.up ?? true) ? 0x01 : 0) | ((o.uv ?? true) ? 0x04 : 0);
      const authData = new Uint8Array(37);
      authData.set(await sha256(new TextEncoder().encode(o.rpId ?? opts.rpId)), 0);
      authData[32] = flags;
      new DataView(authData.buffer).setUint32(33, count);
      const signed = new Uint8Array([...authData, ...(await sha256(clientData))]);
      return {
        statement,
        keyId: key.keyId,
        signature: {
          type: "webauthn",
          credentialId,
          authenticatorData: b64url(authData),
          clientDataJSON: b64url(clientData),
          signature: b64url(await signBytes(alg, pair.privateKey, signed)),
        },
      };
    },
  };
}

/** A software mobile app key: ECDSA P-256 over the statement digest, DER-encoded. */
export async function createFakeAppKey(
  opts: { keyId?: string; clientName?: string } = {},
): Promise<FakeAuthenticator> {
  const { pair, spki } = await generate(-7);
  const key: PinnedKey = {
    keyId: opts.keyId ?? `k-${b64url(randomBytes(9))}`,
    kind: "app",
    alg: -7,
    publicKeySpki: spki,
    clientName: opts.clientName ?? "Test phone",
    signCount: 0,
  };
  return {
    key,
    async sign(statement) {
      const digest = new Uint8Array(await statementDigest(statement));
      return {
        statement,
        keyId: key.keyId,
        signature: { type: "app", signature: b64url(await signBytes(-7, pair.privateKey, digest)) },
      };
    },
  };
}
