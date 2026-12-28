import {
  createHash,
  createHmac,
  pbkdf2 as pbkdf2Callback,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { message } from "./protocol.js";
import {
  MAX_SCRAM_ITERATIONS,
  PgUpstreamAuthError,
  type PgUpstreamSecret,
  SCRAM,
} from "./types.js";

const pbkdf2 = promisify(pbkdf2Callback);

function hmac(key: Buffer, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}

/**
 * SCRAM key derivation (tests spy on it). Each secret is derived once per salt and iteration count:
 * see {@link scramKeys}.
 */
export const scramDerivation = {
  derive: (password: string, salt: Buffer, iterations: number): Promise<Buffer> =>
    pbkdf2(password, salt, iterations, 32, "sha256"),
};

interface ScramKeys {
  clientKey: Buffer;
  serverKey: Buffer;
}

/** Derived keys per secret object: a stable verifier costs one derivation per password. */
const derivedKeys = new WeakMap<
  PgUpstreamSecret,
  { salt: Buffer; iterations: number; keys: Promise<ScramKeys> }
>();

/**
 * The keys of `secret` for this salt and iteration count. A different salt or count for a secret
 * already derived means the verifier was replaced without a rotation: refused without deriving.
 */
function scramKeys(secret: PgUpstreamSecret, salt: Buffer, iterations: number): Promise<ScramKeys> {
  if (iterations > MAX_SCRAM_ITERATIONS) throw new PgUpstreamAuthError("iterations");
  const known = derivedKeys.get(secret);
  if (known) {
    if (known.iterations !== iterations || !known.salt.equals(salt)) {
      throw new PgUpstreamAuthError("verifier_changed");
    }
    return known.keys;
  }
  // The password is kernel-generated base64url: SASLprep leaves it unchanged.
  const keys = scramDerivation.derive(secret.password, salt, iterations).then((salted) => ({
    clientKey: hmac(salted, "Client Key"),
    serverKey: hmac(salted, "Server Key"),
  }));
  derivedKeys.set(secret, { salt: Buffer.from(salt), iterations, keys });
  keys.catch(() => derivedKeys.delete(secret));
  return keys;
}

/** The client side of SCRAM-SHA-256 without channel binding (RFC 5802, RFC 7677). */
export class ScramClient {
  private readonly nonce = randomBytes(18).toString("base64");
  private readonly firstBare = `n=*,r=${this.nonce}`;
  private serverSignature: Buffer | undefined;

  constructor(private readonly secret: PgUpstreamSecret) {}

  initial(): Buffer {
    const first = Buffer.from(`n,,${this.firstBare}`);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(first.length);
    return message("p", Buffer.concat([Buffer.from(`${SCRAM}\0`), length, first]));
  }

  async continue(serverFirst: string): Promise<Buffer> {
    // RFC 5802: a mandatory extension the client does not know fails the exchange.
    if (serverFirst.startsWith("m=")) throw new PgUpstreamAuthError("scram_extension");
    const attributes = new Map<string, string>();
    for (const part of serverFirst.split(",")) {
      const at = part.indexOf("=");
      if (at === 1) attributes.set(part.slice(0, 1), part.slice(2));
    }
    const nonce = attributes.get("r") ?? "";
    const salt = Buffer.from(attributes.get("s") ?? "", "base64");
    const iterations = Number(attributes.get("i"));
    if (
      !nonce.startsWith(this.nonce) ||
      nonce.length === this.nonce.length ||
      /[^\x21-\x2b\x2d-\x7e]/.test(nonce) ||
      salt.length === 0 ||
      !Number.isInteger(iterations) ||
      iterations < 1
    ) {
      throw new PgUpstreamAuthError("invalid_challenge");
    }
    const { clientKey, serverKey } = await scramKeys(this.secret, salt, iterations);
    const storedKey = createHash("sha256").update(clientKey).digest();
    const withoutProof = `c=biws,r=${nonce}`;
    const authMessage = `${this.firstBare},${serverFirst},${withoutProof}`;
    const signature = hmac(storedKey, authMessage);
    const proof = Buffer.alloc(clientKey.length);
    for (let i = 0; i < proof.length; i++) {
      proof[i] = (clientKey[i] as number) ^ (signature[i] as number);
    }
    this.serverSignature = hmac(serverKey, authMessage);
    return message("p", Buffer.from(`${withoutProof},p=${proof.toString("base64")}`));
  }

  /** The server proves it knows the verifier: otherwise the gate stops before any query. */
  verify(serverFinal: string): void {
    const expected = this.serverSignature;
    const match = /^v=([A-Za-z0-9+/]+={0,2})$/.exec(serverFinal);
    const received = match ? Buffer.from(match[1] as string, "base64") : Buffer.alloc(0);
    if (!expected || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new PgUpstreamAuthError("server_signature");
    }
  }
}
