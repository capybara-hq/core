import { type FSWatcher, lstatSync, readFileSync, rmSync, watch } from "node:fs";
import { join } from "node:path";

/**
 * How often a store's watch reads its file besides the change notifications: the consent file's
 * poll (`CONSENT_POLL_MS`), so a CLI edit reaches the running program within it.
 */
export const KEYS_POLL_MS = 2_000;

/** A store file of a connection that cannot be trusted or read: what it would admit is refused. */
export class SignedStateFileError extends Error {
  constructor(file: string, why: string) {
    super(`Cannot use ${file}: ${why}; log in again (capybara-device login) to start afresh`);
    this.name = "SignedStateFileError";
  }
}

/**
 * The JSON of a private file of this user (a regular file, mode without group or other bits), or
 * undefined when it does not exist; throws {@link SignedStateFileError} for anything else.
 */
export function readPrivateJson(file: string): unknown {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SignedStateFileError(file, (error as Error).message);
  }
  if (!st.isFile()) throw new SignedStateFileError(file, "it is not a regular file");
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid)
    throw new SignedStateFileError(file, `it belongs to another user (uid ${st.uid})`);
  if ((st.mode & 0o077) !== 0)
    throw new SignedStateFileError(file, "other users can read or write it");
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new SignedStateFileError(file, `it is not JSON (${(error as Error).message})`);
  }
}

/** Removes `file` (not following a symlink); absent is fine. */
export function removeFile(file: string): void {
  rmSync(file, { force: true });
}

/**
 * Calls `cb` on every change notification of `name` in `dir` (the file is replaced by a rename,
 * so the directory is watched) and on every poll: the same watch as the consent file's.
 */
export function watchFile(
  dir: string,
  name: string,
  cb: () => void,
  o: { pollMs?: number } = {},
): { close(): void } {
  const fire = () => {
    try {
      cb();
    } catch {
      // a watcher never fails the program
    }
  };
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dir, { persistent: false }, (_event, changed) => {
      if (changed === null || changed === name || changed.startsWith(`${name}.`)) fire();
    });
    watcher.on("error", () => watcher?.close());
  } catch {
    watcher = undefined;
  }
  const timer = setInterval(fire, o.pollMs ?? KEYS_POLL_MS);
  timer.unref();
  return {
    close() {
      watcher?.close();
      clearInterval(timer);
    },
  };
}

/** Whether `v` is a plain JSON object. */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `v` is a non-negative safe integer. */
export const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The file `name` in a connection's directory. */
export const storeFile = (dir: string, name: string) => join(dir, name);
