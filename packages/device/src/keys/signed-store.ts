import { STATEMENT_DIGEST_ID_RE } from "@capybara-hq/plugin-sdk";
import { withStateLock, writePrivate } from "../state.js";
import {
  isCount,
  isRecord,
  readPrivateJson,
  removeFile,
  SignedStateFileError,
  storeFile,
} from "./private-file.js";

/** The signed records' file in a connection's directory (0600). */
export const SIGNED_FILE = "signed.json";

/** The most recorded project directories. */
export const SIGNED_DIRECTORIES_MAX = 256;
/** The most remembered verifications kept; the soonest-expiring goes first past it. */
export const VERIFIED_MAX = 4096;

/** A project directory recorded from a signed `directory` statement (`lifetime: device`). */
export interface RecordedDirectory {
  root: string;
  digest: string;
  keyId: string;
  issuedAt: number;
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
}

interface SignedFile {
  version: 1;
  directories: RecordedDirectory[];
  verified: VerifiedStatement[];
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

  /** The file's content; throws `SignedStateFileError`. */
  read(): SignedFile {
    const raw = readPrivateJson(this.file);
    if (raw === undefined) return { version: 1, directories: [], verified: [] };
    const bad = (why: string) => new SignedStateFileError(this.file, why);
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
        !isCount(d.issuedAt)
      )
        throw bad("a recorded directory is malformed");
      return { root: d.root, digest: d.digest, keyId: d.keyId, issuedAt: d.issuedAt };
    });
    const verified = raw.verified.map((v): VerifiedStatement => {
      if (
        !isRecord(v) ||
        typeof v.digest !== "string" ||
        typeof v.keyId !== "string" ||
        !isCount(v.signCount) ||
        !(v.expiresAt === null || isCount(v.expiresAt))
      )
        throw bad("a verified statement is malformed");
      return { digest: v.digest, keyId: v.keyId, signCount: v.signCount, expiresAt: v.expiresAt };
    });
    return { version: 1, directories, verified };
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
      return { ...f, directories: [...others, d] };
    });
  }

  /** Remembers verifications; expired ones are pruned, the soonest-expiring dropped past the cap. */
  remember(entries: VerifiedStatement[], now: number): void {
    if (entries.length === 0) return;
    this.update((f) => {
      const keep = f.verified.filter(
        (v) =>
          (v.expiresAt === null || v.expiresAt > now) &&
          !entries.some((e) => e.digest === v.digest && e.keyId === v.keyId),
      );
      const all = [...keep, ...entries].sort(
        (a, b) =>
          (b.expiresAt ?? Number.MAX_SAFE_INTEGER) - (a.expiresAt ?? Number.MAX_SAFE_INTEGER),
      );
      return { ...f, verified: all.slice(0, VERIFIED_MAX) };
    });
  }

  /** `logout`: every record forgotten. */
  clear(): void {
    withStateLock(this.dir, () => removeFile(this.file));
  }

  private update(fn: (f: SignedFile) => SignedFile): void {
    // an untrusted file throws here and is never overwritten
    withStateLock(this.dir, () => writePrivate(this.file, `${JSON.stringify(fn(this.read()))}\n`));
  }
}
