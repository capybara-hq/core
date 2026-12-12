import { randomBytes } from "node:crypto";
import {
  keyFingerprint,
  MACHINE_CONSENT_EPOCH_RE,
  MACHINE_CONSENT_MAX_REVISION,
  type PinnedKey,
  signingKeyIssue,
  signingKeySubject,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_PINNED_KEYS_MAX,
  type DeviceKeysRevision,
  type DevicePinnedKeyReport,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { withStateLock, writePrivate } from "../state.js";
import {
  isCount,
  isRecord,
  readPrivateJson,
  removeFile,
  SignedStateFileError,
  storeFile,
  watchFile,
} from "./private-file.js";

/** The pinned keys' file in a connection's directory (0600). */
export const KEYS_FILE = "keys.json";

/** The keys revision a machine without pinned keys reports (no file: before enrollment, after `logout`). */
export const NO_KEYS_REVISION: DeviceKeysRevision = Object.freeze({ epoch: "none", revision: 0 });

/**
 * `connections/<deviceId>/keys.json`: the signing keys the person enrolled at `login` or
 * `keys add` (trust on first use, §5.4). `epoch` names this enrollment (a new one is a clean
 * slate); `enrolledAt` (epoch milliseconds) is the cutoff before which every statement is refused;
 * `revision` grows with every key added or removed within the enrollment.
 */
export interface KeysFile {
  version: 1;
  epoch: string;
  enrolledAt: number;
  revision: number;
  keys: PinnedKey[];
}

/**
 * A pinned key from an untrusted source (the link result, the file): the SDK's key subject
 * checks plus a sign count; throws a `TypeError`. The key itself is imported by
 * {@link checkedPinnedKey}.
 */
export function parsePinnedKey(x: unknown): PinnedKey {
  if (!isRecord(x)) throw new TypeError("a pinned key must be an object");
  const { signCount, ...rest } = x;
  if (!isCount(signCount)) throw new TypeError("a pinned key needs a sign count");
  const subject = JSON.parse(signingKeySubject(rest as never)) as Omit<PinnedKey, "signCount">;
  return { ...subject, signCount };
}

/** {@link parsePinnedKey}, then the key imported under its algorithm (RSA at least 2048 bits). */
export async function checkedPinnedKey(x: unknown): Promise<PinnedKey> {
  const key = parsePinnedKey(x);
  const issue = await signingKeyIssue(key);
  if (issue !== null) throw new TypeError(issue);
  return key;
}

const newEpoch = () => randomBytes(16).toString("base64url");

function parseKeysFile(raw: unknown, file: string): KeysFile {
  const bad = (why: string) => new SignedStateFileError(file, why);
  if (!isRecord(raw)) throw bad("not an object");
  for (const k of Object.keys(raw))
    if (!["version", "epoch", "enrolledAt", "revision", "keys"].includes(k))
      throw bad(`unknown field ${k}`);
  if (raw.version !== 1) throw bad("format version is not 1");
  if (typeof raw.epoch !== "string" || !MACHINE_CONSENT_EPOCH_RE.test(raw.epoch))
    throw bad("epoch is malformed");
  if (!isCount(raw.enrolledAt)) throw bad("enrolledAt must be a time");
  if (!isCount(raw.revision) || raw.revision > MACHINE_CONSENT_MAX_REVISION)
    throw bad("revision is malformed");
  if (!Array.isArray(raw.keys) || raw.keys.length > DEVICE_PINNED_KEYS_MAX)
    throw bad(`keys must be a list of at most ${DEVICE_PINNED_KEYS_MAX}`);
  const keys = raw.keys.map((k) => {
    try {
      return parsePinnedKey(k);
    } catch (e) {
      throw bad(`a key is malformed (${(e as Error).message})`);
    }
  });
  if (new Set(keys.map((k) => k.keyId)).size !== keys.length) throw bad("a key id repeats");
  return {
    version: 1,
    epoch: raw.epoch,
    enrolledAt: raw.enrolledAt,
    revision: raw.revision,
    keys,
  };
}

/** A pinned key as `status` and `keys list` show it. */
export interface PinnedKeyView {
  keyId: string;
  kind: PinnedKey["kind"];
  clientName: string;
  fingerprint: string;
}

/**
 * The machine's pinned signing keys for one connection (§5.4, §6.1 phase 2). Read fresh on every
 * use (the CLI and the running program are different processes); every change runs under the
 * connection's state lock and is written durably (`writePrivate`). A file that cannot be trusted
 * counts as no keys: every widening crossing is then refused (fail closed).
 */
export class KeyStore {
  readonly file: string;

  constructor(private readonly dir: string) {
    this.file = storeFile(dir, KEYS_FILE);
  }

  /** The file, or undefined without one; throws `SignedStateFileError`. */
  read(): KeysFile | undefined {
    const raw = readPrivateJson(this.file);
    return raw === undefined ? undefined : parseKeysFile(raw, this.file);
  }

  /** The file, or undefined when absent or untrusted (fail closed). */
  readSafe(): KeysFile | undefined {
    try {
      return this.read();
    } catch {
      return undefined;
    }
  }

  /** The pinned keys ([] without a trusted file). */
  keys(): PinnedKey[] {
    return this.readSafe()?.keys ?? [];
  }

  /** The revision the hello and the `keys` event report. */
  revision(): DeviceKeysRevision {
    const f = this.readSafe();
    return f ? { epoch: f.epoch, revision: f.revision } : NO_KEYS_REVISION;
  }

  /** The keys as the hello and the `keys` event report them. */
  async report(): Promise<DevicePinnedKeyReport[]> {
    return Promise.all(
      this.keys().map(async (k) => ({
        keyId: k.keyId,
        fingerprint: await keyFingerprint(k.publicKeySpki),
      })),
    );
  }

  /** The keys with their client names and fingerprints. */
  async views(): Promise<PinnedKeyView[]> {
    const f = this.read();
    return Promise.all(
      (f?.keys ?? []).map(async (k) => ({
        keyId: k.keyId,
        kind: k.kind,
        clientName: k.clientName,
        fingerprint: await keyFingerprint(k.publicKeySpki),
      })),
    );
  }

  /**
   * A new enrollment (`login`, `keys add`): replaces every pinned key with `keys` (a clean slate,
   * ruling 1), a new epoch, and `enrolledAt` as the cutoff for every statement.
   */
  enroll(keys: PinnedKey[], enrolledAt: number): void {
    if (keys.length > DEVICE_PINNED_KEYS_MAX)
      throw new Error(`At most ${DEVICE_PINNED_KEYS_MAX} keys can be pinned`);
    withStateLock(this.dir, () =>
      this.write({ version: 1, epoch: newEpoch(), enrolledAt, revision: 1, keys }),
    );
  }

  /** Pins `key` (a verified `key-add`); false when it was pinned already. */
  add(key: PinnedKey): boolean {
    let added = false;
    this.update((f) => {
      if (f.keys.some((k) => k.keyId === key.keyId)) return undefined;
      if (f.keys.length >= DEVICE_PINNED_KEYS_MAX)
        throw new Error(`At most ${DEVICE_PINNED_KEYS_MAX} keys can be pinned`);
      added = true;
      return { ...f, keys: [...f.keys, key] };
    }, true);
    return added;
  }

  /** Unpins `keyId`; the key removed, if it was pinned. */
  remove(keyId: string): PinnedKey | undefined {
    let removed: PinnedKey | undefined;
    this.update((f) => {
      removed = f.keys.find((k) => k.keyId === keyId);
      return removed ? { ...f, keys: f.keys.filter((k) => k.keyId !== keyId) } : undefined;
    }, true);
    return removed;
  }

  /** Stores a key's latest sign count (a fresh assertion): no revision change, never lower. */
  setSignCount(keyId: string, count: number): void {
    this.update((f) => {
      const k = f.keys.find((x) => x.keyId === keyId);
      if (!k || count <= k.signCount) return undefined;
      return {
        ...f,
        keys: f.keys.map((x) => (x.keyId === keyId ? { ...x, signCount: count } : x)),
      };
    }, false);
  }

  /** `logout`: no pinned keys at all. */
  clear(): void {
    withStateLock(this.dir, () => removeFile(this.file));
  }

  /** Calls `cb` on every change notification and poll of the file. */
  watch(cb: () => void, o: { pollMs?: number } = {}): { close(): void } {
    return watchFile(this.dir, KEYS_FILE, cb, o);
  }

  private update(fn: (f: KeysFile) => KeysFile | undefined, bump: boolean): void {
    withStateLock(this.dir, () => {
      const current = this.read();
      if (!current) throw new Error("No signing keys are pinned on this machine");
      const next = fn(current);
      if (!next) return;
      if (!bump) return this.write(next);
      // past the bound a new epoch starts (as for the consent)
      const fresh = current.revision >= MACHINE_CONSENT_MAX_REVISION;
      this.write({
        ...next,
        epoch: fresh ? newEpoch() : current.epoch,
        revision: fresh ? 1 : current.revision + 1,
      });
    });
  }

  private write(f: KeysFile): void {
    writePrivate(this.file, `${JSON.stringify(f, null, 2)}\n`);
  }
}
