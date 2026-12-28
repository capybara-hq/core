import { constants, realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import {
  DEVICE_SERVICE_ID_RE,
  DEVICE_SERVICE_INSTALL_SEAL,
  DEVICE_SERVICE_PLACEMENT_ENV,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  DEVICE_SERVICE_WORKSPACE_ENV,
  deviceServiceFilesDigest,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { isSafeText } from "../../consent/texts.js";
import {
  DIGEST_NAME,
  FILES_DIGEST_RE,
  LEGACY_PRUNED_MARKER,
  type LocalServiceSpec,
  refusePath,
  ServiceFilesNeededError,
  ServiceSpecError,
  serviceCodeRoot,
  serviceRoot,
} from "./types.js";

/**
 * Makes (or checks) the real directory `base/<parts...>` one component at a time, never following
 * a link: a symbolic link or any other non-directory on the way is refused. The service's state
 * directory is its own write root and persists, so a service may have planted a link there; this
 * program writes outside the sandbox and must never follow one. `base` is the device's own.
 */
export async function realDirectory(base: string, parts: readonly string[]): Promise<string> {
  let dir = base;
  for (const part of parts) {
    dir = join(dir, part);
    for (;;) {
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink()) throw refusePath(dir, "a symbolic link");
        if (!st.isDirectory()) throw refusePath(dir, "not a directory");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        try {
          await mkdir(dir, { mode: 0o700 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
      }
    }
  }
  return dir;
}

/**
 * Removes what is at `path` unless it is a directory (refused): a link is removed itself, never
 * its target; a hard link loses only this name.
 */
export async function removeEntry(path: string): Promise<void> {
  try {
    const st = await lstat(path);
    if (st.isDirectory()) throw refusePath(path, "a directory");
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Writes a spec file inside a {@link realDirectory}: the old entry (whatever it is: a link, a hard
 * link to a file elsewhere) is removed, then a new file is created exclusively without following
 * links, so the write never lands outside the state directory.
 */
export async function writeNewFile(path: string, content: Uint8Array): Promise<void> {
  await removeEntry(path);
  const fh = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(content);
  } finally {
    await fh.close();
  }
}

/**
 * The resolved `path`, refused unless it lies strictly inside the resolved `parent` (a link swapped
 * in after the checks would point elsewhere).
 */
export async function resolvedInside(path: string, parent: string): Promise<string> {
  const [real, base] = await Promise.all([realpath(path), realpath(parent)]);
  if (!real.startsWith(`${base}/`))
    throw new SandboxScopeDeniedError(
      `${path} resolves outside ${parent}; remove the link and retry`,
    );
  return real;
}

/**
 * A relative path of a spec file: no `..`, not absolute, no empty or `.` segment, and nothing that
 * could forge text where it is shown (control and format characters, line separators: the entry
 * appears in status reports).
 */
export function checkRelativePath(p: string, what: string): string {
  if (
    typeof p !== "string" ||
    p.length === 0 ||
    p.length > 512 ||
    isAbsolute(p) ||
    !isSafeText(p) ||
    p.includes("\\") ||
    p.split("/").some((s) => s === "" || s === "." || s === "..") ||
    normalize(p) !== p
  )
    throw new ServiceSpecError(`${what} must be a relative path inside the service's files: ${p}`);
  return p;
}

export function checkName(name: string): void {
  if (!DEVICE_SERVICE_ID_RE.test(name))
    throw new ServiceSpecError(
      `Invalid device service id ${JSON.stringify(name)}: <extension>.<name> (${DEVICE_SERVICE_ID_RE})`,
    );
}

export function checkSpec(spec: LocalServiceSpec): void {
  checkName(spec.name);
  const files = spec.files ?? {};
  for (const rel of Object.keys(files)) checkRelativePath(rel, "A service file path");
  checkRelativePath(spec.entry, "The service entry");
  if (spec.files !== undefined && !(spec.entry in spec.files))
    throw new ServiceSpecError(`The service entry ${spec.entry} is not one of its files`);
  for (const rel of Object.keys(files)) {
    const first = rel.split("/")[0];
    // the code directory holds the digest beside the files
    if (first === DIGEST_NAME)
      throw new ServiceSpecError(
        `The service file ${rel} uses a name the device reserves in the code directory (${DIGEST_NAME})`,
      );
  }
  for (const key of Object.keys(spec.env ?? {}))
    if (
      key === DEVICE_SERVICE_PLACEMENT_ENV ||
      key === DEVICE_SERVICE_SOCKET_ENV ||
      key === DEVICE_SERVICE_STATE_ENV ||
      key === DEVICE_SERVICE_WORKSPACE_ENV
    )
      throw new ServiceSpecError(`${key} is set by the device; leave it out of the service env`);
}

/**
 * The directory holding the Node runtime the service runs with (`process.execPath` resolved):
 * the narrowest read root that reaches it.
 */
export function nodeDirectory(): string {
  return dirname(realpathSync(process.execPath));
}

/**
 * The digest the code directory's files were written under ({@link readSmallFile}); anything
 * that is not a digest counts as none.
 */
export async function readStoredDigest(codeDir: string): Promise<string | undefined> {
  const text = await readSmallFile(join(codeDir, DIGEST_NAME));
  return text !== undefined && FILES_DIGEST_RE.test(text) ? text : undefined;
}

/**
 * A small record file, trimmed: opened without following a link and without blocking (a FIFO),
 * read only from a regular file and at most 257 bytes (a longer or growing file counts as none);
 * anything else counts as none.
 */
export async function readSmallFile(path: string): Promise<string | undefined> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!(await fh.stat()).isFile()) return undefined;
    const buf = Buffer.alloc(257);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > 256) return undefined;
    return buf.subarray(0, bytesRead).toString("utf8").trim();
  } finally {
    await fh.close();
  }
}

/** Whether `path` is a socket now (false when it is missing). */
export async function isSocket(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isSocket();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The SDK digest ({@link deviceServiceFilesDigest}) of the files in a code directory as they are on
 * disk. Only a host tree may contain a digest record here. Refuse links and special files.
 */
export async function codeDirectoryDigest(
  codeDir: string,
  source: "host" | "unmarked",
): Promise<string | undefined> {
  const files: Record<string, Uint8Array> = Object.create(null);
  const walk = async (dir: string, prefix: string): Promise<boolean> => {
    for (const entry of await readdir(dir)) {
      const rel = prefix === "" ? entry : `${prefix}/${entry}`;
      if (rel === DIGEST_NAME) {
        if (source === "unmarked") return false;
        continue;
      }
      const path = join(dir, entry);
      const st = await lstat(path);
      if (st.isDirectory()) {
        if (!(await walk(path, rel))) return false;
        continue;
      }
      if (!st.isFile()) return false;
      const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await fh.stat()).isFile()) return false;
        files[rel] = new Uint8Array(await fh.readFile());
      } finally {
        await fh.close();
      }
    }
    return true;
  };
  try {
    return (await walk(codeDir, "")) ? deviceServiceFilesDigest(files) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `path` is a regular file itself (a link to one is not). */
export async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * The service's install directory (`<device dir>/svc-install/<id>`, made link-free) and whether
 * this launch gets it read only: sealed (the service made the regular file
 * {@link DEVICE_SERVICE_INSTALL_SEAL} in it) and filled under `digest`. Anything else is emptied
 * and the launch gets it writable: an unsealed directory holds nothing trustworthy (an earlier
 * process, an older version of the service, may have written anything there), so every unsealed
 * start installs afresh. `digest` null (a restart on the stored code) keeps a sealed directory
 * and empties an unsealed one.
 */
export async function installDir(
  deviceDir: string,
  name: string,
  digest: string | null,
  rootName: "svc-install" | "svc-host-install",
): Promise<{ dir: string; sealed: boolean }> {
  const root = await realDirectory(deviceDir, [rootName]);
  const dir = await realDirectory(root, [name]);
  const sealed = await isRegularFile(join(dir, DEVICE_SERVICE_INSTALL_SEAL));
  const record = join(root, `.${name}`);
  const recorded = await readSmallFile(record);
  if (sealed && (digest === null || recorded === digest)) return { dir, sealed: true };
  // never through a link: rm removes a link itself
  for (const entry of await readdir(dir))
    await rm(join(dir, entry), { recursive: true, force: true });
  if (digest !== null && recorded !== digest) await writeNewFile(record, Buffer.from(digest));
  return { dir, sealed: false };
}

/**
 * Empties `<device dir>/svc-install/<id>` and drops its record unless the record names `digest`
 * (the files this start runs): the install of a service that moved to the machine-wide cache, no
 * longer of use to a fallback (never through a link: rm removes a link itself).
 */
export async function dropDeviceInstall(
  deviceDir: string,
  name: string,
  digest: string | null,
): Promise<void> {
  const root = await realDirectory(deviceDir, ["svc-install"]);
  if (digest !== null && (await readSmallFile(join(root, `.${name}`))) === digest) return;
  await rm(join(root, name), { recursive: true, force: true });
  await rm(join(root, `.${name}`), { force: true });
}

/**
 * Removes what services kept under bare names before ids (core#817): an entry of `svc/` or
 * `svc-files/` whose name is not a service id (an old browser profile with its cookies, old
 * code), once per device directory (the `.ids-v1` record). Never through a link (rm removes a
 * link itself); records (`.`-names) are left alone.
 */
export async function pruneLegacy(deviceDir: string): Promise<void> {
  // once per device directory: a later change of the id rule never wipes what ids keep
  const svc = await realDirectory(deviceDir, ["svc"]);
  const marker = join(svc, LEGACY_PRUNED_MARKER);
  if (await isRegularFile(marker)) return;
  for (const root of [serviceRoot(deviceDir), serviceCodeRoot(deviceDir)]) {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      continue;
    }
    for (const entry of entries)
      if (!entry.startsWith(".") && !DEVICE_SERVICE_ID_RE.test(entry))
        await rm(join(root, entry), { recursive: true, force: true });
  }
  await writeNewFile(marker, Buffer.from("1\n"));
}

/** Refuses a start without files unless the stored files were written under `digest`. */
export async function checkStoredDigest(
  deviceDir: string,
  name: string,
  digest: string | undefined,
): Promise<void> {
  if (digest === undefined) throw new ServiceFilesNeededError(name, "no files and no digest");
  const codeDir = await realDirectory(deviceDir, ["svc-files", name]);
  const stored = await readStoredDigest(codeDir);
  if (stored === undefined) throw new ServiceFilesNeededError(name, "no files are stored");
  if (stored !== digest)
    throw new ServiceFilesNeededError(name, "the stored files have another digest");
}

/**
 * Refuses (`invalid`) unless `entry` is a regular file in the service's code directory, reached
 * without following a link and without creating anything, and not the digest marker.
 */
export async function checkStoredEntry(
  deviceDir: string,
  name: string,
  entry: string,
): Promise<void> {
  let path = deviceDir;
  const parts = ["svc-files", name, ...entry.split("/")];
  // the digest marker is this program's file, never one of the service's
  if (entry === DIGEST_NAME)
    throw new ServiceSpecError(`The service entry ${entry} is not one of its stored files`);
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new ServiceSpecError(`The service entry ${entry} is not one of its stored files`);
    }
    const last = i === parts.length - 1;
    const bad = last ? !st.isFile() : !st.isDirectory() || st.isSymbolicLink();
    if (bad)
      throw new ServiceSpecError(`The service entry ${entry} is not one of its stored files`);
  }
}

/** The alias of {@link servicePaths}: a link in this program's own 0700 directory. */
export async function makeAlias(aliasRoot: string, alias: string, stateDir: string): Promise<void> {
  await mkdir(aliasRoot, { recursive: true, mode: 0o700 });
  const root = await lstat(aliasRoot);
  if (
    !root.isDirectory() ||
    (process.getuid && root.uid !== process.getuid()) ||
    (root.mode & 0o077) !== 0
  )
    throw new Error(
      `The service socket alias root ${aliasRoot} is not a private directory of this user; remove it and retry`,
    );
  try {
    const st = await lstat(alias);
    if (st.isSymbolicLink() && (await readlink(alias)) === stateDir) return;
    await unlink(alias);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await symlink(stateDir, alias);
}

/** Removes the alias once its service is gone (only when it is still this service's link). */
export async function removeAlias(alias: string, stateDir: string): Promise<void> {
  const st = await lstat(alias);
  if (st.isSymbolicLink() && (await readlink(alias)) === stateDir) await unlink(alias);
}

/** Waits until the service created its socket, it exited, the time ran out or `signal` aborted. */
export async function waitForSocket(
  path: string,
  o: { timeoutMs: number; signal: AbortSignal; exited: () => boolean },
): Promise<void> {
  const deadline = Date.now() + o.timeoutMs;
  for (;;) {
    o.signal.throwIfAborted();
    if (o.exited()) throw new Error("it exited before it listened on its socket");
    try {
      if ((await stat(path)).isSocket()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline)
      throw new Error(`it did not listen on its socket within ${o.timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
