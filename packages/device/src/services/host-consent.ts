import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { withPolicyLock, writePrivate } from "../state.js";

/** The consent file's name in a connection's directory (`<machineDir>/connections/<deviceId>`). */
export const HOST_CONSENT_FILE = "host-services.json";

/** The SDK's files digest (`deviceServiceFilesDigest`): `sha256:` and 64 lowercase hex. */
export const HOST_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** A host service the owner allowed on this machine, bound to the digest of its files. */
export interface HostConsentAllowed {
  /** `<extension>.<service>`, the device service id. */
  key: string;
  digest: string;
  /** ISO 8601. */
  allowedAt: string;
}

/** A host service a start asked for and the owner has not allowed (yet) with these files. */
export interface HostConsentPending {
  key: string;
  digest: string;
  /** ISO 8601: when a start last asked. */
  seenAt: string;
}

export interface HostConsentFile {
  version: 1;
  allowed: HostConsentAllowed[];
  pending: HostConsentPending[];
}

/** The consent file cannot be trusted or read; every check fails closed. */
export class HostConsentFileError extends Error {
  constructor(file: string, why: string) {
    super(`Cannot use ${file}: ${why}; remove it and allow the host services again`);
    this.name = "HostConsentFileError";
  }
}

/** `allow` found nothing to allow, or another digest than the one shown. */
export class HostConsentNotPendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostConsentNotPendingError";
  }
}

const empty = (): HostConsentFile => ({ version: 1, allowed: [], pending: [] });

const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

/**
 * The owner's on-machine consent to host device services (local agents spec, call 3): which
 * `<extension>.<service>` may run outside the device sandbox, each bound to the digest of the files
 * the owner allowed. A start whose files have another digest is not allowed: it is noted as
 * pending, and the owner allows that pending digest with `capybara-device services allow`.
 *
 * The file lives in the connection's directory (`<machineDir>/connections/<deviceId>/
 * host-services.json`, 0600): consent is per device registration, so another connection on the
 * same machine needs its own. Sandboxed work can neither read nor write that directory. The file is
 * read fresh on every check (the CLI and the running program are different processes) and every
 * read-modify-write runs under the connection's policy lock. A file that is not a private regular file of this user, or not in the format,
 * allows nothing.
 */
export class HostConsentStore {
  readonly file: string;

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.file = join(dir, HOST_CONSENT_FILE);
  }

  /** Whether `key` is allowed with exactly `digest`; false on any doubt (fail closed). */
  isAllowed(key: string, digest: string | undefined): boolean {
    if (digest === undefined) return false;
    try {
      return this.read().allowed.some((a) => a.key === key && a.digest === digest);
    } catch {
      return false;
    }
  }

  /** Records that a start of `key` asked for `digest` (one pending digest per key, the latest). */
  notePending(key: string, digest: string): void {
    checkKey(key);
    checkDigest(digest);
    this.update((f) => {
      if (f.allowed.some((a) => a.key === key && a.digest === digest)) return undefined;
      if (f.pending.some((p) => p.key === key && p.digest === digest)) return undefined;
      return {
        ...f,
        pending: [
          ...f.pending.filter((p) => p.key !== key),
          { key, digest, seenAt: this.now().toISOString() },
        ],
      };
    });
  }

  /**
   * Allows the pending digest of `key` (replacing an earlier consent of the key) and returns it.
   * `digest`, when given, must be the pending one (the digest the owner was shown).
   */
  allow(key: string, digest?: string): HostConsentAllowed {
    checkKey(key);
    let allowed: HostConsentAllowed | undefined;
    this.update((f) => {
      const pending = f.pending.find((p) => p.key === key);
      if (!pending)
        throw new HostConsentNotPendingError(
          `Nothing waits for consent for ${key}: start it from Capybara first, then allow it here`,
        );
      if (digest !== undefined && pending.digest !== digest)
        throw new HostConsentNotPendingError(
          `The files of ${key} changed meanwhile (now ${pending.digest}); run the command again`,
        );
      allowed = { key, digest: pending.digest, allowedAt: this.now().toISOString() };
      return {
        version: 1,
        allowed: [...f.allowed.filter((a) => a.key !== key), allowed],
        pending: f.pending.filter((p) => p.key !== key),
      };
    });
    return allowed as HostConsentAllowed;
  }

  /** Removes every consent and pending entry of `key`; true when it was allowed. */
  revoke(key: string): boolean {
    checkKey(key);
    let was = false;
    this.update((f) => {
      was = f.allowed.some((a) => a.key === key);
      if (!was && !f.pending.some((p) => p.key === key)) return undefined;
      return {
        version: 1,
        allowed: f.allowed.filter((a) => a.key !== key),
        pending: f.pending.filter((p) => p.key !== key),
      };
    });
    return was;
  }

  /** The allowed and pending entries; throws {@link HostConsentFileError} on a file it cannot trust. */
  list(): HostConsentFile {
    return this.read();
  }

  /** The pending entry of `key`, if any. */
  pending(key: string): HostConsentPending | undefined {
    return this.read().pending.find((p) => p.key === key);
  }

  private update(fn: (f: HostConsentFile) => HostConsentFile | undefined): void {
    withPolicyLock(this.dir, () => {
      const next = fn(this.read());
      if (next) writePrivate(this.file, `${JSON.stringify(next, null, 2)}\n`);
    });
  }

  private read(): HostConsentFile {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw error;
    }
    if (!st.isFile()) throw new HostConsentFileError(this.file, "it is not a regular file");
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
      throw new HostConsentFileError(this.file, `it belongs to another user (uid ${st.uid})`);
    if ((st.mode & 0o077) !== 0)
      throw new HostConsentFileError(this.file, "other users can read or write it");
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      throw new HostConsentFileError(this.file, `it is not JSON (${(error as Error).message})`);
    }
    return parseConsentFile(raw, this.file);
  }
}

function parseConsentFile(raw: unknown, file: string): HostConsentFile {
  const bad = (why: string) => new HostConsentFileError(file, why);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("not an object");
  const o = raw as Record<string, unknown>;
  if (o.version !== 1) throw bad(`format version ${JSON.stringify(o.version)} is not 1`);
  if (!Array.isArray(o.allowed) || !Array.isArray(o.pending))
    throw bad("allowed and pending must be arrays");
  const entry = (e: unknown, at: "allowedAt" | "seenAt") => {
    if (typeof e !== "object" || e === null) throw bad("an entry is not an object");
    const r = e as Record<string, unknown>;
    if (
      typeof r.key !== "string" ||
      !DEVICE_SERVICE_ID_RE.test(r.key) ||
      typeof r.digest !== "string" ||
      !HOST_DIGEST_RE.test(r.digest) ||
      !isIso(r[at])
    )
      throw bad("an entry is malformed");
    return { key: r.key, digest: r.digest, [at]: r[at] as string };
  };
  return {
    version: 1,
    allowed: o.allowed.map((e) => entry(e, "allowedAt") as unknown as HostConsentAllowed),
    pending: o.pending.map((e) => entry(e, "seenAt") as unknown as HostConsentPending),
  };
}

function checkKey(key: string): void {
  if (!DEVICE_SERVICE_ID_RE.test(key))
    throw new Error(`Invalid host service ${JSON.stringify(key)}: use <extension>.<service>`);
}

function checkDigest(digest: string): void {
  if (!HOST_DIGEST_RE.test(digest)) throw new Error(`Invalid files digest ${digest}`);
}
