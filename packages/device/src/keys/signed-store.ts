import { STATEMENT_DIGEST_ID_RE } from "@capybara-hq/plugin-sdk";
import { withStateLock, writePrivate } from "../state.js";
import { isCount, isRecord, readStoreFile, removeFile, storeFile } from "./private-file.js";

/** The signed records' file in a connection's directory (0600). */
export const SIGNED_FILE = "signed.json";

/** The most recorded project directories. */
export const SIGNED_DIRECTORIES_MAX = 256;
/**
 * The most remembered verifications kept. Past it a new remembered approval is refused; a live
 * one is never evicted ({@link SignedStore.remember}).
 */
export const VERIFIED_MAX = 4096;

/** A project directory recorded from a signed `directory` statement (`lifetime: device`). */
export interface RecordedDirectory {
  root: string;
  digest: string;
  keyId: string;
  issuedAt: number;
  /** The keys epoch its statement named: a new enrollment no longer admits it. */
  keysEpoch: string;
}

/**
 * A statement this machine verified once and accepts again with the same sign count (the
 * coordinator's sign-count ruling): a `conversation` or `device` approval the kernel carries with
 * every operation keeps verifying after the same key signed newer ones.
 */
export interface VerifiedStatement {
  digest: string;
  keyId: string;
  signCount: number;
  /** Its statement's expiry; `null` for a `device` lifetime (until revoked or `logout`). */
  expiresAt: number | null;
  /**
   * When this machine first verified it (epoch milliseconds): a retired key verifies only what
   * was verified before its removal, never a statement first seen afterwards.
   */
  verifiedAt: number;
  /** Delegations and host calls require a live key, unlike remembered paths and hosts. */
  deferred?: true;
}

interface SignedFile {
  version: 1;
  directories: RecordedDirectory[];
  verified: VerifiedStatement[];
  /**
   * The project directories recorded under an earlier enrollment (roots only): no longer
   * admitted, but named, so a refusal says the directory must be signed again.
   */
  staleRoots: string[];
}

const EMPTY: SignedFile = Object.freeze({
  version: 1,
  directories: Object.freeze([]) as unknown as RecordedDirectory[],
  verified: Object.freeze([]) as unknown as VerifiedStatement[],
  staleRoots: Object.freeze([]) as unknown as string[],
}) as SignedFile;

function parseSigned(raw: unknown): SignedFile {
  const bad = (why: string) => new Error(why);
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.directories))
    throw bad("it is not a signed file of format 1");
  if (!Array.isArray(raw.verified)) throw bad("verified is malformed");
  const directories = raw.directories.map((d): RecordedDirectory => {
    if (
      !isRecord(d) ||
      typeof d.root !== "string" ||
      !d.root.startsWith("/") ||
      typeof d.digest !== "string" ||
      !STATEMENT_DIGEST_ID_RE.test(d.digest) ||
      typeof d.keyId !== "string" ||
      !isCount(d.issuedAt) ||
      typeof d.keysEpoch !== "string"
    )
      throw bad("a recorded directory is malformed");
    return {
      root: d.root,
      digest: d.digest,
      keyId: d.keyId,
      issuedAt: d.issuedAt,
      keysEpoch: d.keysEpoch,
    };
  });
  const verified = raw.verified.map((v): VerifiedStatement => {
    if (
      !isRecord(v) ||
      typeof v.digest !== "string" ||
      typeof v.keyId !== "string" ||
      !isCount(v.signCount) ||
      !(v.expiresAt === null || isCount(v.expiresAt)) ||
      (v.deferred !== undefined && v.deferred !== true) ||
      !isCount(v.verifiedAt)
    )
      throw bad("a verified statement is malformed");
    return {
      digest: v.digest,
      keyId: v.keyId,
      signCount: v.signCount,
      expiresAt: v.expiresAt,
      verifiedAt: v.verifiedAt,
      ...(v.deferred && { deferred: true as const }),
    };
  });
  const stale = raw.staleRoots ?? [];
  if (
    !Array.isArray(stale) ||
    stale.length > SIGNED_DIRECTORIES_MAX ||
    stale.some((r) => typeof r !== "string" || !r.startsWith("/"))
  )
    throw bad("staleRoots is malformed");
  return { version: 1, directories, verified, staleRoots: stale as string[] };
}

/**
 * `connections/<deviceId>/signed.json`: the project directories recorded from signed statements
 * (§5.4 amendment 2026-12-11) and the remembered verifications. Cleared by `logout`.
 */
export class SignedStore {
  readonly file: string;

  constructor(private readonly dir: string) {
    this.file = storeFile(dir, SIGNED_FILE);
  }

  /** The file's content (shared, frozen); throws `SignedStateFileError`. */
  read(): SignedFile {
    return readStoreFile(this.file, parseSigned) ?? EMPTY;
  }

  /** The recorded project directories ([] when the file cannot be trusted: fail closed). */
  directories(): RecordedDirectory[] {
    try {
      return this.read().directories;
    } catch {
      return [];
    }
  }

  /** The remembered verification of `digest` by `keyId`, if any. */
  verified(digest: string, keyId: string): VerifiedStatement | undefined {
    try {
      return this.read().verified.find((v) => v.digest === digest && v.keyId === keyId);
    } catch {
      return undefined;
    }
  }

  /** Records a project directory, replacing an earlier record of the same root. */
  recordDirectory(d: RecordedDirectory): void {
    this.update((f) => {
      const others = f.directories.filter((x) => x.root !== d.root);
      if (others.length >= SIGNED_DIRECTORIES_MAX)
        throw new Error(`At most ${SIGNED_DIRECTORIES_MAX} project directories are recorded`);
      return {
        ...f,
        directories: [...others, d],
        staleRoots: f.staleRoots.filter((r) => r !== d.root),
      };
    });
  }

  /** Whether `root` was a project directory of an earlier enrollment, not signed again since. */
  isStale(root: string): boolean {
    try {
      return this.read().staleRoots.includes(root);
    } catch {
      return false;
    }
  }

  /**
   * A new enrollment (`login`, `keys add`): every remembered verification goes (each named the
   * earlier epoch), and the recorded project directories become stale roots, named in a refusal
   * until each is signed again.
   */
  startEnrollment(): void {
    this.update((f) => {
      if (f.verified.length === 0 && f.directories.length === 0) return undefined;
      const staleRoots = [...new Set([...f.staleRoots, ...f.directories.map((d) => d.root)])].slice(
        -SIGNED_DIRECTORIES_MAX,
      );
      return { ...f, verified: [], directories: [], staleRoots };
    });
  }

  forgetDeferred(keyId: string): void {
    this.update((f) => {
      const verified = f.verified.filter((v) => !v.deferred || v.keyId !== keyId);
      return verified.length === f.verified.length ? undefined : { ...f, verified };
    });
  }

  /**
   * Forgets the statements of `digests` (revoked): their remembered verifications and recorded
   * directories, so a revocation on the device page frees the room they took.
   */
  forget(digests: readonly string[]): void {
    const gone = new Set(digests);
    this.update((f) => {
      const verified = f.verified.filter((v) => !gone.has(v.digest));
      const directories = f.directories.filter((d) => !gone.has(d.digest));
      if (verified.length === f.verified.length && directories.length === f.directories.length)
        return undefined;
      return { ...f, verified, directories };
    });
  }

  /**
   * Remembers verifications, expired ones pruned. Past {@link VERIFIED_MAX} live entries it
   * writes nothing and answers false: a live remembered approval is never evicted (its next use
   * would fail against a newer sign count), so a new one is refused instead.
   */
  remember(entries: VerifiedStatement[], now: number): boolean {
    if (entries.length === 0) return true;
    let ok = true;
    this.update((f) => {
      const keep = f.verified.filter(
        (v) =>
          (v.expiresAt === null || v.expiresAt > now) &&
          !entries.some((e) => e.digest === v.digest && e.keyId === v.keyId),
      );
      if (keep.length + entries.length > VERIFIED_MAX) {
        ok = false;
        return undefined;
      }
      return { ...f, verified: [...keep, ...entries] };
    });
    return ok;
  }

  /** Whether `entries` would fit ({@link remember}) at `now`. */
  fits(entries: readonly VerifiedStatement[], now: number): boolean {
    if (entries.length === 0) return true;
    let f: SignedFile;
    try {
      f = this.read();
    } catch {
      return false;
    }
    const keep = f.verified.filter(
      (v) =>
        (v.expiresAt === null || v.expiresAt > now) &&
        !entries.some((e) => e.digest === v.digest && e.keyId === v.keyId),
    );
    return keep.length + entries.length <= VERIFIED_MAX;
  }

  /** `logout`: every record forgotten. */
  clear(): void {
    withStateLock(this.dir, () => removeFile(this.file));
  }

  private update(fn: (f: SignedFile) => SignedFile | undefined): void {
    // an untrusted file throws here and is never overwritten
    withStateLock(this.dir, () => {
      const next = fn(this.read());
      if (next) writePrivate(this.file, `${JSON.stringify(next)}\n`);
    });
  }
}
