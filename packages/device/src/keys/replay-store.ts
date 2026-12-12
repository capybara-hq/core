import { withStateLock, writePrivate } from "../state.js";
import { isCount, isRecord, readStoreFile, removeFile, storeFile } from "./private-file.js";

/** The replay store's file in a connection's directory (0600). */
export const REPLAY_FILE = "replay.json";

/** The most nonces kept; a full store refuses new statements rather than forget a live nonce. */
export const REPLAY_MAX = 10_000;

/**
 * A spent nonce: until `expiresAt` (its statement's expiry; a `call` cannot be used after it
 * anyway), or until `logout` (`null`: a recorded statement's nonce, §5.4 "Replay after revoke").
 * `operationId` names the operation that spent it, so a retry of that same operation (an answer
 * lost on a socket blip) is not a replay.
 */
export interface SpentNonce {
  nonce: string;
  expiresAt: number | null;
  operationId?: string;
  /** Set only after the machine successfully applied this recorded consent. */
  applied?: true;
}

const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;

function parseReplay(raw: unknown): SpentNonce[] {
  const bad = (why: string) => new Error(why);
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.nonces))
    throw bad("it is not a replay file of format 1");
  return raw.nonces.map((n): SpentNonce => {
    if (
      !isRecord(n) ||
      typeof n.nonce !== "string" ||
      !NONCE_RE.test(n.nonce) ||
      !(n.expiresAt === null || isCount(n.expiresAt)) ||
      !(n.applied === undefined || n.applied === true) ||
      !(n.operationId === undefined || typeof n.operationId === "string")
    )
      throw bad("a nonce is malformed");
    return {
      nonce: n.nonce,
      expiresAt: n.expiresAt,
      ...(n.applied === true && { applied: true }),
      ...(n.operationId !== undefined && { operationId: n.operationId }),
    };
  });
}

/**
 * The nonces of the statements this machine used (`call` approvals and recorded statements),
 * kept in `connections/<deviceId>/replay.json`. Expired entries are pruned on every write. At most
 * {@link REPLAY_MAX} entries: past it a new nonce is refused (`replayed`), never one forgotten that
 * could still be replayed. An untrusted file refuses every nonce (fail closed).
 */
export class ReplayStore {
  readonly file: string;

  constructor(private readonly dir: string) {
    this.file = storeFile(dir, REPLAY_FILE);
  }

  /** The spent nonces (shared, frozen); throws `SignedStateFileError`. */
  list(): readonly SpentNonce[] {
    return readStoreFile(this.file, parseReplay) ?? [];
  }

  /**
   * Whether `nonce` was spent (true when the file cannot be trusted), except by `operationId`
   * itself: the same operation sent again is the same use.
   */
  seen(nonce: string, operationId?: string): boolean {
    try {
      const hit = this.list().find((n) => n.nonce === nonce);
      return hit !== undefined && (operationId === undefined || hit.operationId !== operationId);
    } catch {
      return true;
    }
  }

  /**
   * Spends every nonce of `spend` at once at `now`, under the state lock; false (nothing written)
   * when one was spent meanwhile by another operation, or the store would exceed
   * {@link REPLAY_MAX} after pruning expired entries.
   */
  spend(spend: SpentNonce[], now: number): boolean {
    if (spend.length === 0) return true;
    return withStateLock(this.dir, () => {
      let current: readonly SpentNonce[];
      try {
        current = this.list();
      } catch {
        return false;
      }
      const live = current.filter((n) => n.expiresAt === null || n.expiresAt > now);
      const fresh: SpentNonce[] = [];
      for (const s of spend) {
        const hit = live.find((n) => n.nonce === s.nonce);
        if (hit === undefined) fresh.push(s);
        else if (s.operationId === undefined || hit.operationId !== s.operationId) return false;
      }
      if (live.length + fresh.length > REPLAY_MAX) return false;
      if (fresh.length === 0 && live.length === current.length) return true;
      const next = [...live, ...fresh].sort(
        (a, b) =>
          (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER),
      );
      writePrivate(this.file, `${JSON.stringify({ version: 1, nonces: next })}\n`);
      return true;
    });
  }

  /** A reserved nonce alone cannot prove that the consent write succeeded. */
  markConsentApplied(nonce: string, digest: string): void {
    withStateLock(this.dir, () => {
      const nonces = [...this.list()];
      const index = nonces.findIndex(
        (n) => n.nonce === nonce && n.operationId === `record:${digest}`,
      );
      const entry = nonces[index];
      if (!entry) throw new Error("Missing recorded consent nonce");
      if (entry.applied) return;
      nonces[index] = { ...entry, applied: true };
      writePrivate(this.file, `${JSON.stringify({ version: 1, nonces })}\n`);
    });
  }

  /** `logout`: every nonce forgotten (the keys go too, so nothing signed before verifies). */
  clear(): void {
    withStateLock(this.dir, () => removeFile(this.file));
  }
}
