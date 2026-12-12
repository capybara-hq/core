import {
  parseMachineConsentSubject,
  parseSigningKeySubject,
  type SignedStatement,
  STATEMENT_DIGEST_ID_RE,
} from "@capybara-hq/plugin-sdk";
import { withStateLock, writePrivate } from "../state.js";
import { isCount, isRecord, readStoreFile, removeFile, storeFile } from "./private-file.js";

/** The revocations' file in a connection's directory (0600). */
export const REVOKED_FILE = "revoked.json";

/** The most revoked digests kept; past it a revocation is refused rather than another dropped. */
export const REVOKED_MAX = 10_000;
/**
 * The most revoked digests of statements this machine never saw (no record of them: a statement
 * revoked before it was delivered), kept apart and evicted oldest first past this many, so a
 * deployment cannot fill the list of the ones the machine knows.
 */
export const REVOKED_UNKNOWN_MAX = 1024;
/** The most revocation times kept per subject and per key. */
export const REVOCATION_TIMES_MAX = 10_000;

/**
 * The revocation subjects (§5.4 "Replay after revoke"), each named by a string key:
 *
 * - `switch:outside-sandbox`, `switch:host-services`: a machine switch turned off or never;
 * - `service:<id>`: a host service's approval revoked;
 * - `key:<keyId>`: a key removed (its `key-add` cannot be replayed);
 * - `directory:<path>`, `private-host:<host>`: a remembered approval removed.
 */
export type RevocationSubject =
  | "switch:outside-sandbox"
  | "switch:host-services"
  | `service:${string}`
  | `key:${string}`
  | `directory:${string}`
  | `private-host:${string}`;

/**
 * The revocation subjects a statement falls under: a statement for one of them issued before its
 * revocation time is refused `revoked`. A service's consent falls under the host-services switch
 * too (`services revoke --all` takes every approval back).
 */
export function revocationSubjects(s: Pick<SignedStatement, "kind" | "subject">): string[] {
  try {
    switch (s.kind) {
      case "machine-consent":
      case "machine-consent-remove": {
        const q = parseMachineConsentSubject(s.subject);
        if ("switch" in q && q.switch === "outside-sandbox") return ["switch:outside-sandbox"];
        return ["switch:host-services", `service:${(q as { service: string }).service}`];
      }
      case "key-add":
        return [`key:${parseSigningKeySubject(s.subject).keyId}`];
      case "key-remove":
        return [`key:${s.subject}`];
      case "directory":
        return [`directory:${s.subject}`];
      case "private-host":
        return [`private-host:${s.subject}`];
      default:
        return [];
    }
  } catch {
    return [];
  }
}

/** One revoked statement digest, kept until `until` (`null`: until `logout`). */
export interface RevokedDigest {
  digest: string;
  until: number | null;
  /** A statement this machine has no record of ({@link REVOKED_UNKNOWN_MAX}). */
  unknown?: true;
}

interface RevokedFile {
  version: 1;
  digests: RevokedDigest[];
  subjects: Record<string, number>;
  keys: Record<string, number>;
}

const EMPTY: RevokedFile = Object.freeze({
  version: 1,
  digests: Object.freeze([]) as unknown as RevokedDigest[],
  subjects: Object.freeze({}),
  keys: Object.freeze({}),
}) as RevokedFile;

function parseRevoked(raw: unknown): RevokedFile {
  const bad = (why: string) => new Error(why);
  if (!isRecord(raw) || raw.version !== 1) throw bad("it is not a revocations file of format 1");
  if (!Array.isArray(raw.digests) || raw.digests.length > REVOKED_MAX + REVOKED_UNKNOWN_MAX)
    throw bad("digests is malformed");
  const digests = raw.digests.map((d): RevokedDigest => {
    if (
      !isRecord(d) ||
      typeof d.digest !== "string" ||
      !STATEMENT_DIGEST_ID_RE.test(d.digest) ||
      !(d.until === null || isCount(d.until)) ||
      !(d.unknown === undefined || d.unknown === true)
    )
      throw bad("a revoked digest is malformed");
    return { digest: d.digest, until: d.until, ...(d.unknown === true && { unknown: true }) };
  });
  return {
    version: 1,
    digests,
    subjects: times(raw.subjects, bad, "subjects"),
    keys: times(raw.keys, bad, "keys"),
  };
}

function times(v: unknown, bad: (why: string) => Error, what: string): Record<string, number> {
  if (!isRecord(v)) throw bad(`${what} must be an object`);
  const out: Record<string, number> = {};
  for (const [k, t] of Object.entries(v)) {
    if (!isCount(t)) throw bad(`${what} holds a malformed time`);
    out[k] = t;
  }
  if (Object.keys(out).length > REVOCATION_TIMES_MAX) throw bad(`${what} is too long`);
  return out;
}

/**
 * What this machine revoked (`connections/<deviceId>/revoked.json`): statement digests the kernel
 * revoked (with their expiry; a `device`-lifetime one until `logout`), and the revocation times per
 * subject ({@link RevocationSubject}) and per key. Written by the running program (signed
 * revocations and removals) and by the CLI (`outside-sandbox off|never`, `services revoke`,
 * `keys remove`); read fresh on every check. An untrusted file revokes everything (fail closed).
 */
export class Revocations {
  readonly file: string;

  constructor(private readonly dir: string) {
    this.file = storeFile(dir, REVOKED_FILE);
  }

  /** The file's content (shared, frozen); throws `SignedStateFileError`. */
  read(): RevokedFile {
    return readStoreFile(this.file, parseRevoked) ?? EMPTY;
  }

  /** Whether the statement `digest` was revoked (true when the file cannot be trusted). */
  isRevoked(digest: string): boolean {
    try {
      return this.read().digests.some((d) => d.digest === digest);
    } catch {
      return true;
    }
  }

  /**
   * The latest revocation time that applies to `s` signed by `keyId`: its subjects' and its key's
   * (`Number.MAX_SAFE_INTEGER` when the file cannot be trusted: everything is revoked). Without
   * `keyId` only the subjects' times apply (a retired key's remembered approval).
   */
  revokedBefore(
    s: Pick<SignedStatement, "kind" | "subject">,
    keyId: string | undefined,
  ): number | undefined {
    let f: RevokedFile;
    try {
      f = this.read();
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
    const all = [
      ...revocationSubjects(s).map((k) => f.subjects[k]),
      keyId === undefined ? undefined : f.keys[keyId],
    ].filter((t): t is number => t !== undefined);
    return all.length === 0 ? undefined : Math.max(...all);
  }

  /**
   * Revokes statement digests, each kept until its `until`; expired entries are pruned. A digest
   * of a statement the machine knows counts against {@link REVOKED_MAX} (past it, nothing is
   * written and this throws: the kernel retries); one it has no record of (`unknown`) is kept
   * apart, the oldest evicted past {@link REVOKED_UNKNOWN_MAX}.
   */
  revokeDigests(entries: RevokedDigest[], now: number): void {
    this.update((f) => {
      const live = f.digests.filter((d) => d.until === null || d.until > now);
      for (const e of entries) {
        const at = live.findIndex((d) => d.digest === e.digest);
        if (at < 0) {
          live.push(e);
          continue;
        }
        const old = live[at] as RevokedDigest;
        // the longer of the two holds; known once is known
        live[at] = {
          digest: e.digest,
          until: old.until === null || e.until === null ? null : Math.max(old.until, e.until),
          ...(old.unknown && e.unknown && { unknown: true as const }),
        };
      }
      const known = live.filter((d) => !d.unknown);
      if (known.length > REVOKED_MAX)
        throw new Error(`At most ${REVOKED_MAX} revoked statements are kept on this machine`);
      const unknown = live.filter((d) => d.unknown).slice(-REVOKED_UNKNOWN_MAX);
      return { ...f, digests: [...known, ...unknown] };
    });
  }

  /** Records `subject`'s revocation time `at` (a later time wins). */
  revokeSubject(subject: RevocationSubject, at: number): void {
    this.update((f) => ({ ...f, subjects: later(f.subjects, subject, at) }));
  }

  /** Records `keyId`'s revocation time `at` (a later time wins). */
  revokeKey(keyId: string, at: number): void {
    this.update((f) => ({ ...f, keys: later(f.keys, keyId, at) }));
  }

  /** `logout`: everything forgotten (the keys go too, so nothing signed before verifies). */
  clear(): void {
    withStateLock(this.dir, () => removeFile(this.file));
  }

  private update(fn: (f: RevokedFile) => RevokedFile): void {
    // an untrusted file throws here and is never overwritten: it already refuses everything
    withStateLock(this.dir, () => writePrivate(this.file, `${JSON.stringify(fn(this.read()))}\n`));
  }
}

function later(m: Record<string, number>, key: string, at: number): Record<string, number> {
  const out = { ...m, [key]: Math.max(m[key] ?? 0, at) };
  if (Object.keys(out).length > REVOCATION_TIMES_MAX) {
    // the oldest time goes first: the enrollment cutoff still refuses what it covered only when
    // older than the enrollment, so a time is dropped only past a very long history
    const oldest = Object.entries(out).sort((a, b) => a[1] - b[1])[0];
    if (oldest) delete out[oldest[0]];
  }
  return out;
}
