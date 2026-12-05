import { createHash, createHmac, pbkdf2Sync } from "node:crypto";

export const SCRAM_ITERATIONS = 4096;

/**
 * A SCRAM salt derived from the password itself: the first 16 bytes of
 * HMAC-SHA256(key = password, "capybara-extension-login-scram-salt"). With the fixed
 * {@link SCRAM_ITERATIONS}, re-applying an unchanged password writes a byte-identical verifier, so
 * a routine reconcile never re-salts it (the isolated gate caches the SCRAM keys per secret, salt
 * and iterations and treats a new salt for the same secret as tampering). The provisioner cannot
 * read `pg_authid` to compare. Only for kernel-generated passwords (32 random bytes): a salt that
 * repeats only with the password costs nothing there.
 */
export function passwordDerivedScramSalt(password: string): Buffer {
  return createHmac("sha256", password)
    .update("capybara-extension-login-scram-salt")
    .digest()
    .subarray(0, 16);
}

/**
 * A PostgreSQL SCRAM-SHA-256 verifier computed client-side, so the plaintext password never
 * appears in a SQL statement or a server log.
 */
export function scramVerifier(password: string, salt: Buffer, iterations: number): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const client = createHmac("sha256", salted).update("Client Key").digest();
  const stored = createHash("sha256").update(client).digest("base64");
  const server = createHmac("sha256", salted).update("Server Key").digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored}:${server}`;
}
