import { createHash, randomBytes } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, join } from "node:path";
import {
  DEVICE_KEEP_AWAKE_MODES,
  DEVICE_PROTOCOL_VERSION,
  type DeviceKeepAwake,
} from "@capybara-hq/plugin-sdk/device-protocol";

/** What `login` stores: how to reach the deployment and who this machine is there. */
export interface Credential {
  url: string;
  connectUrl: string;
  credential: string;
  orgId: string;
  deviceId: string;
  /** The device's own directory (`~/.capybara/devices/<deviceId>`, {@link deviceDir}). */
  dir: string;
  /**
   * The device protocol major the credential was issued for (`DEVICE_PROTOCOL_VERSION`). A
   * credential of an older protocol is not served: `start` asks to log in again.
   */
  protocol?: number;
  /** The deployment's `devices.dialIn.reconnectGraceSeconds`, returned with the credential. */
  reconnectGraceSeconds: number;
  /** The deployment's `devices.dialIn.maxFrameBytes`: no frame this program sends is larger. */
  maxFrameBytes: number;
  /** The device's name at the deployment when it returned one with the credential. */
  deviceName?: string;
  /** The organization's name at the deployment when it returned one with the credential. */
  orgName?: string;
}

/** Whether `cred` was issued for the protocol this program speaks. */
export const isCurrentCredential = (cred: Credential): boolean =>
  cred.protocol === DEVICE_PROTOCOL_VERSION;

/** What `start` says to a credential of an older protocol. */
export const LOG_IN_AGAIN_MESSAGE = "Log in again: capybara-device login";

/**
 * When the program keeps this computer awake: never, only while operations run, or the whole
 * time it is connected to the deployment. A device setting on the device page, sent by the kernel
 * (`settings`); the default until it arrives is `while-busy`.
 */
export type KeepAwakeMode = DeviceKeepAwake;
export const KEEP_AWAKE_MODES = DEVICE_KEEP_AWAKE_MODES;
export const DEFAULT_KEEP_AWAKE: KeepAwakeMode = "while-busy";

const DEFAULT_RECONNECT_GRACE_SECONDS = 120;
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * The program's directory in the home, `~/.capybara`:
 *
 *   device/                   the state directory (machine directory, {@link stateDir})
 *   devices/<deviceId>/       each device's own directory (skills, tmp, home, services)
 *   devices/.install-cache/   what device services install once
 *   workspace/<deviceId>/     each device's workspace, also the free-mode write root
 */
export function capybaraHome(home: string = homedir()): string {
  return join(home, ".capybara");
}

/** The state directory (the machine directory holding every connection): `~/.capybara/device`. */
export function stateDir(home: string = homedir()): string {
  return join(capybaraHome(home), "device");
}

/** `~/.capybara/devices/<deviceId>` for the machine directory `machineDir`. */
export function deviceDir(machineDir: string, deviceId: string): string {
  return join(dirname(machineDir), "devices", deviceId);
}

/**
 * `~/.capybara/workspace/<deviceId>` for the machine directory `machineDir`: the device's
 * workspace, where a conversation without a project writes. The kernel computes the same path
 * from the reported home and the device id.
 */
export function deviceWorkspace(machineDir: string, deviceId: string): string {
  return join(dirname(machineDir), "workspace", deviceId);
}

/**
 * The generation pointer of a connection (`<connection>/generation.json`, `{ "generation": id }`):
 * which login generation, a credential and consent pair, is current. Absent: the pair at the
 * connection's top level (a first login). A re-login stages its pair in
 * `generations/<id>/` and publishes it by writing this one file; every reader and writer selects
 * through it, and a missing or damaged current generation never falls back to an older pair.
 */
export const GENERATION_POINTER = "generation.json";
const GENERATION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Where generation `id` of the connection `dir` keeps its pair. */
export function generationPath(dir: string, id: string): string {
  if (!GENERATION_ID_RE.test(id)) throw new Error(`Invalid login generation ${JSON.stringify(id)}`);
  return join(dir, "generations", id);
}

/**
 * The connection's current generation: null for the top-level pair, the generation's id, or why
 * the pointer cannot be used (read without following a link).
 */
export function readGeneration(dir: string): string | null | { refused: string } {
  const file = join(dir, GENERATION_POINTER);
  let read: NoFollowRead;
  try {
    read = readNoFollow(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    return { refused: `${file} cannot be read (${(e as Error).message}); log in again` };
  }
  try {
    const id = (JSON.parse(read.bytes.toString("utf8")) as { generation?: unknown }).generation;
    if (typeof id === "string" && GENERATION_ID_RE.test(id)) return id;
  } catch {
    // reported below
  }
  return { refused: `${file} does not name a login generation; log in again` };
}

/** The current generation's id (null: the top-level pair); throws when the pointer is unusable. */
export function selectedGeneration(dir: string): string | null {
  const g = readGeneration(dir);
  if (g !== null && typeof g === "object") throw new Error(g.refused);
  return g;
}

/**
 * The directory holding the connection's current pair: the connection itself, the published
 * generation's directory, or the pointer file itself when the pointer cannot be used (so every
 * reader refuses it instead of reading an older pair).
 */
export function currentPairDir(dir: string): string {
  const g = readGeneration(dir);
  if (g === null) return dir;
  if (typeof g === "object") return join(dir, GENERATION_POINTER);
  return generationPath(dir, g);
}

/** Publishes generation `id` as current: one atomic, synced write of the pointer. */
export function publishGeneration(dir: string, id: string): void {
  generationPath(dir, id);
  writePrivate(join(dir, GENERATION_POINTER), `${JSON.stringify({ generation: id })}\n`);
}

export function credentialPath(dir: string): string {
  return join(currentPairDir(dir), "credential.json");
}

/** The lock file that serializes read-modify-writes of a connection's state across processes. */
export function stateLockPath(dir: string): string {
  return join(dir, "state.lock");
}

/**
 * Files of the old format a connection or the state directory may still hold: never read, removed
 * by `login` ({@link removeOldFormatFiles}).
 */
export const OLD_FORMAT_FILES: readonly string[] = Object.freeze([
  "keys.json",
  "replay.json",
  "revoked.json",
  "signed.json",
  "prompts.json",
  "consent.json",
  "policy.json",
  "policy.json.lock",
  "host-services.json",
  "owner-report.json",
  "projects.json",
  "docker-credential.json",
]);

/** Removes {@link OLD_FORMAT_FILES} from `dir`; returns the names removed. */
export function removeOldFormatFiles(dir: string): string[] {
  const removed: string[] = [];
  for (const name of OLD_FORMAT_FILES) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    rmSync(file, { force: true });
    removed.push(name);
  }
  return removed;
}

/** The fs calls durable writes go through: a test seam ({@link setFsForTest}). */
export interface DurableFs {
  openSync: typeof openSync;
  writeFileSync: typeof writeFileSync;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
  renameSync: typeof renameSync;
  readFileSync: typeof readFileSync;
}

const realFs: DurableFs = {
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  readFileSync,
};
let fsx: DurableFs = realFs;

/** Replaces some of the fs calls durable writes make (tests only); undefined restores them. */
export function setFsForTest(over: Partial<DurableFs> | undefined): void {
  fsx = over === undefined ? realFs : { ...realFs, ...over };
}

/** The fs calls durable writes make now. */
export function durableFs(): DurableFs {
  return fsx;
}

/**
 * Fsyncs a directory, so a rename or create inside it is durable. On macOS and Linux a failure
 * throws: the write it guards did not happen as far as the caller is concerned.
 */
export function syncDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  try {
    const d = fsx.openSync(dir, "r");
    try {
      fsx.fsyncSync(d);
    } finally {
      fsx.closeSync(d);
    }
  } catch (e) {
    if (platform === "darwin" || platform === "linux") throw e;
  }
}

/** Creates `dir` (0700) with its missing parents, syncing each new entry into its parent. */
export function mkdirDurable(dir: string): void {
  const missing: string[] = [];
  for (let d = dir; !existsSync(d); d = dirname(d)) {
    missing.unshift(d);
    if (dirname(d) === d) break;
  }
  if (missing.length === 0) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const d of missing) syncDir(dirname(d));
}

/**
 * Writes `text` to `file` (0600) atomically and durably: a temporary file in the same directory,
 * fsynced, then renamed over `file`, and the directory fsynced (new parents too), checked. A write
 * that throws did not happen for the caller, which performs no effect that depends on it; it may
 * still be visible after its rename, so the caller re-reads before deciding anything else.
 */
export function writePrivate(
  file: string,
  text: string,
  beforePublish?: (st: BigIntStats) => void,
  requirePublication?: () => void,
): void {
  const dir = dirname(file);
  mkdirDurable(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    const fd = fsx.openSync(tmp, "wx", 0o600);
    try {
      fsx.writeFileSync(fd, text);
      fsx.fsyncSync(fd);
      if (beforePublish) {
        try {
          beforePublish(fstatSync(fd, { bigint: true }));
        } catch {
          // Advisory only. A failed observation must not obstruct ordinary cleanup.
        }
      }
    } finally {
      fsx.closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    requirePublication?.();
    fsx.renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  syncDir(dir);
}

export function writeCredential(dir: string, cred: Credential): void {
  writePrivate(credentialPath(dir), `${JSON.stringify(cred, null, 2)}\n`);
}

/** The bytes of a regular file read without following a symlink, with the identity they came from. */
interface NoFollowRead {
  bytes: Buffer;
  dev: number;
  ino: number;
  mode: number;
}

/** Reads `file` with `O_NOFOLLOW`; the stat comes from the same descriptor as the bytes. */
function readNoFollow(file: string): NoFollowRead {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error(`${file} is not a file`), { code: "ENOTFILE" });
    return { bytes: readFileSync(fd), dev: st.dev, ino: st.ino, mode: st.mode };
  } finally {
    closeSync(fd);
  }
}

/** The SHA-256 of a regular file read without following a link (throws otherwise). */
export function digestNoFollow(file: string): string {
  return createHash("sha256").update(readNoFollow(file).bytes).digest("hex");
}

/** Why the credential file cannot be selected: none there, a symlink, or anything else. */
export type CredentialRefusal = "unreadable" | "symlink" | "absent";

type LoadedCredential =
  | { cred: Credential; file: string; read: NoFollowRead }
  | { refused: CredentialRefusal; reason: string };

/** The one credential reader: never follows a symlink, never mistakes a broken file for absence. */
function loadCredential(dir: string): LoadedCredential {
  const generation = readGeneration(dir);
  if (generation !== null && typeof generation === "object")
    return { refused: "unreadable", reason: generation.refused };
  const file = credentialPath(dir);
  let kind: ReturnType<typeof lstatSync>;
  try {
    kind = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { refused: "absent", reason: `${file} is missing` };
    return {
      refused: "unreadable",
      reason: `${file} cannot be examined (${(e as Error).message}); fix its permissions or remove it`,
    };
  }
  if (kind.isSymbolicLink()) {
    return {
      refused: "symlink",
      reason: `${file} is a symbolic link; refusing to use it. Remove it by hand, then log in again`,
    };
  }
  if (!kind.isFile())
    return { refused: "unreadable", reason: `${file} is not a file; remove it by hand` };
  let read: NoFollowRead;
  try {
    read = readNoFollow(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP")
      return { refused: "symlink", reason: `${file} is a symbolic link; refusing to use it` };
    if (code === "ENOENT") return { refused: "absent", reason: `${file} is missing` };
    return { refused: "unreadable", reason: `${file} cannot be read (${(e as Error).message})` };
  }
  try {
    return { cred: parseCredential(file, read), file, read };
  } catch (e) {
    return { refused: "unreadable", reason: (e as Error).message };
  }
}

function parseCredential(file: string, read: NoFollowRead): Credential {
  if ((read.mode & 0o077) !== 0) {
    throw new Error(
      `${file} is readable by other users; refusing to use it. Run chmod 600 ${file}, or log in again`,
    );
  }
  let raw: Partial<Credential>;
  try {
    raw = JSON.parse(read.bytes.toString("utf8")) as Partial<Credential>;
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${(e as Error).message})`);
  }
  for (const key of ["url", "connectUrl", "credential", "orgId", "deviceId", "dir"]) {
    if (typeof raw[key as keyof Credential] !== "string") {
      throw new Error(`${file} is invalid: missing ${key}; log in again`);
    }
  }
  if (raw.protocol !== undefined && !Number.isInteger(raw.protocol))
    throw new Error(`${file} is invalid: protocol must be an integer; log in again`);
  for (const key of ["deviceName", "orgName"] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== "string") {
      throw new Error(`${file} is invalid: ${key} must be a string; log in again`);
    }
  }
  const grace = raw.reconnectGraceSeconds ?? DEFAULT_RECONNECT_GRACE_SECONDS;
  if (!Number.isInteger(grace) || grace <= 0) {
    throw new Error(`${file} is invalid: reconnectGraceSeconds must be a positive integer`);
  }
  const maxFrameBytes = raw.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new Error(`${file} is invalid: maxFrameBytes must be a positive integer`);
  }
  return { ...(raw as Credential), reconnectGraceSeconds: grace, maxFrameBytes };
}

/**
 * The connection's one credential, selected the same way by every reader: a regular file read
 * without following links. A symlink (dangling or not) or a file that cannot be read or parsed is
 * refused, never treated as absent.
 */
export function selectCredential(
  dir: string,
): { cred: Credential; file: string } | { refused: CredentialRefusal } {
  const loaded = loadCredential(dir);
  return "refused" in loaded
    ? { refused: loaded.refused }
    : { cred: loaded.cred, file: loaded.file };
}

/**
 * The selected credential's identity: which file, which bytes, which deployment. No secret. The
 * file is its inode in the connection's directory, without the volume's `st_dev`: macOS numbers
 * its volumes anew at each boot, so a pin taken before a reboot would never match again.
 */
export interface CredentialPin {
  deviceId: string;
  deployment: string;
  orgId: string;
  ino: number;
  sha256: string;
}

/** Pins the selected credential; refused with the reason when none can be selected. */
export function pinCredential(dir: string): CredentialPin | { refused: string } {
  const loaded = loadCredential(dir);
  if ("refused" in loaded) return { refused: loaded.reason };
  return pinOf(loaded);
}

/** The selected credential and its pin, from one read. */
export function selectPinned(
  dir: string,
): { cred: Credential; pin: CredentialPin } | { refused: CredentialRefusal; reason: string } {
  const loaded = loadCredential(dir);
  if ("refused" in loaded) return loaded;
  return { cred: loaded.cred, pin: pinOf(loaded) };
}

function pinOf(loaded: { cred: Credential; read: NoFollowRead }): CredentialPin {
  return {
    deviceId: loaded.cred.deviceId,
    deployment: loaded.cred.url,
    orgId: loaded.cred.orgId,
    ino: loaded.read.ino,
    sha256: createHash("sha256").update(loaded.read.bytes).digest("hex"),
  };
}

/**
 * Removes the credential file only while it is still the pinned one (same `ino`, same
 * bytes), then syncs its directory: `changed` when another file took its place, `absent` when gone.
 */
export function unlinkPinned(dir: string, pin: CredentialPin): "removed" | "changed" | "absent" {
  const file = credentialPath(dir);
  let read: NoFollowRead;
  try {
    read = readNoFollow(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      // gone already (a crash right after the unlink): make the removal durable before `done`
      syncDir(dirname(file));
      return "absent";
    }
    return "changed";
  }
  const sha256 = createHash("sha256").update(read.bytes).digest("hex");
  if (read.ino !== pin.ino || sha256 !== pin.sha256) return "changed";
  rmSync(file);
  syncDir(dirname(file));
  return "removed";
}

/** Whether two pins name the same file holding the same bytes for the same connection. */
export function samePin(a: CredentialPin, b: CredentialPin): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.deployment === b.deployment &&
    a.orgId === b.orgId &&
    a.ino === b.ino &&
    a.sha256 === b.sha256
  );
}

/**
 * The stored credential ({@link selectCredential}); undefined when absent. Throws why it cannot be
 * used otherwise (a symlink, a file other users can read, bad content).
 */
export function readCredential(dir: string): Credential | undefined {
  const loaded = loadCredential(dir);
  if ("cred" in loaded) return loaded.cred;
  if (loaded.refused === "absent") return undefined;
  throw new Error(loaded.reason);
}

/** A lock file older than this is left over by a crashed process and is taken over. */
const STATE_LOCK_STALE_MS = 10_000;
const STATE_LOCK_WAIT_MS = 2_000;
const STATE_LOCK_RETRY_MS = 25;
/**
 * Slack on the boot time: `Date.now() - os.uptime()` moves by the clock's adjustments and the
 * uptime's whole-second rounding, so only a lock written clearly before it counts as pre-boot.
 */
const STATE_LOCK_BOOT_MARGIN_MS = 5_000;

/** When this machine last booted, in epoch milliseconds. */
export function bootTimeMs(): number {
  return Date.now() - uptime() * 1000;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether the pid written in a lock file names a running process (EPERM: someone else's). */
function holderAlive(lock: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(lock, "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Takes a stale lock out of the way atomically: renames it aside (only one taker can), then
 * checks the renamed file is the one judged stale. If a fresh lock was renamed instead, it is
 * linked back (unless a new one exists already). The caller then retries the exclusive create.
 */
export function takeOver(lock: string, judged: { ino: number; mtimeMs: number }): void {
  const aside = `${lock}.${process.pid}.${randomBytes(6).toString("hex")}.stale`;
  try {
    renameSync(lock, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  try {
    const st = statSync(aside);
    if (st.ino !== judged.ino || st.mtimeMs !== judged.mtimeMs) {
      try {
        linkSync(aside, lock);
      } catch {
        // A new lock exists already; its holder goes on.
      }
    }
  } finally {
    rmSync(aside, { force: true });
  }
}

/**
 * Runs `fn` holding the connection's state lock (created with O_EXCL), so a read-modify-write of
 * its local ceiling by this program and a concurrent CLI command never loses an update. A lock older
 * than 10 s whose holder pid no longer runs is stale and taken over, and so is a lock written
 * before the current boot whatever its pid (after a reboot the pid may name an unrelated
 * process); a held one is retried for about 2 s, then this throws. The lock is removed at the end only while it is still this
 * holder's file.
 */
/** The state locks this process holds now (only during a synchronous {@link withStateLock}). */
const heldLocks = new Set<string>();

export function withStateLock<T>(
  dir: string,
  fn: () => T,
  opts: { waitMs?: number; now?: () => number; bootTime?: () => number } = {},
): T {
  return withLockFile(stateLockPath(dir), fn, opts);
}

function acquireLockFd(
  lock: string,
  deadline: number,
  now: () => number,
  bootTime: () => number,
): number {
  for (;;) {
    try {
      return openSync(lock, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let st: { ino: number; mtimeMs: number };
      try {
        st = statSync(lock);
      } catch {
        // Released between the open and the stat: try again at once.
        continue;
      }
      const beforeBoot = st.mtimeMs < bootTime() - STATE_LOCK_BOOT_MARGIN_MS;
      if (beforeBoot || (now() - st.mtimeMs >= STATE_LOCK_STALE_MS && !holderAlive(lock))) {
        takeOver(lock, st);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `${lock} is held by another capybara-device process; try again in a moment ` +
            `(delete the file if no other capybara-device is running)`,
        );
      }
      sleepSync(STATE_LOCK_RETRY_MS);
    }
  }
}

function releaseLockFd(lock: string, fd: number, ino: number): void {
  try {
    // Another process may have taken the lock over meanwhile: leave its file alone.
    if (statSync(lock).ino === ino) rmSync(lock, { force: true });
  } catch {
    // Already gone.
  }
  try {
    closeSync(fd);
  } catch {
    // `fn` ran (a write may have happened): a failed close must not turn it into an error
  }
}

/** {@link withStateLock} on an explicit lock file (its directory is created). */
export function withLockFile<T>(
  lock: string,
  fn: () => T,
  opts: { waitMs?: number; now?: () => number; bootTime?: () => number } = {},
): T {
  const dir = dirname(lock);
  // re-entrant within one synchronous call: `fn` runs to its end before anything else in this
  // process does, so a nested lock of the same directory is already held (several stores
  // written under one lock: a consent switch and its revocation time, a check and its apply)
  if (heldLocks.has(lock)) return fn();
  const now = opts.now ?? Date.now;
  const bootTime = opts.bootTime ?? bootTimeMs;
  const deadline = Date.now() + (opts.waitMs ?? STATE_LOCK_WAIT_MS);
  mkdirDurable(dir);
  const fd = acquireLockFd(lock, deadline, now, bootTime);
  let ino: number;
  try {
    writeSync(fd, String(process.pid));
    ino = fstatSync(fd).ino;
  } catch (e) {
    closeSync(fd);
    rmSync(lock, { force: true });
    throw e;
  }
  heldLocks.add(lock);
  try {
    return fn();
  } finally {
    heldLocks.delete(lock);
    releaseLockFd(lock, fd, ino);
  }
}
