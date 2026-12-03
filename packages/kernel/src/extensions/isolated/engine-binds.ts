import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lchown, lstat, mkdir, mkdtemp, open, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { extractExtensionPackage } from "../package.js";

export const MAX_STAGED_ARCHIVE = 256 * 1024 * 1024;

export async function protectedBind(path: string, kind: "directory" | "socket") {
  const entry = await lstat(path);
  if (
    (kind === "directory" ? !entry.isDirectory() : !entry.isSocket()) ||
    entry.uid !== process.getuid?.() ||
    (kind === "directory" ? (entry.mode & 0o022) !== 0 : entry.nlink !== 1) ||
    (await realpath(path)) !== path
  )
    throw new Error("Unsafe extension bind");
}

export async function stageBinds(
  staging: string,
  binds: string,
  name: string,
  owner: string,
  digest: string,
  postgresPort?: string,
) {
  await protectedBind(join(binds, ".."), "directory");
  await protectedBind(binds, "directory");
  const stage = await lstat(staging);
  if (
    !stage.isDirectory() ||
    stage.uid !== process.getuid?.() ||
    (await realpath(staging)) !== staging
  )
    throw new Error("Unsafe extension staging directory");
  const ownerDir = join(binds, owner);
  await mkdir(ownerDir, { recursive: true, mode: 0o755 });
  await protectedBind(ownerDir, "directory");
  const directory = join(ownerDir, name);
  const archive = await open(
    join(staging, `${name}.tgz`),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let bytes: Buffer;
  try {
    const stat = await archive.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_STAGED_ARCHIVE)
      throw new Error("Invalid staged extension archive");
    bytes = Buffer.alloc(stat.size);
    const result = await archive.read({ buffer: bytes, length: bytes.length });
    if (
      result.bytesRead !== bytes.length ||
      createHash("sha256").update(bytes).digest("hex") !== digest
    )
      throw new Error("Invalid staged extension archive digest");
  } finally {
    await archive.close();
  }
  await mkdir(directory, { mode: 0o755 });
  try {
    const temporary = await mkdtemp(join(directory, ".package-"));
    const pkg = join(directory, digest);
    await extractExtensionPackage(bytes, temporary, { maxBytes: MAX_STAGED_ARCHIVE });
    await chmod(temporary, 0o755);
    await rename(temporary, pkg);
    let lane: string | undefined;
    let socket: string | undefined;
    if (postgresPort) {
      const stage = join(staging, `.pg-${name.slice(-36)}.${postgresPort}`);
      lane = join(directory, `.pg-${name.slice(-36)}`);
      await mkdir(lane, { mode: 0o755 });
      socket = join(lane, `.s.PGSQL.${postgresPort}`);
      // The staging root and vault are siblings on one mount. Claim only a single directory entry.
      await rename(stage, socket);
      const entry = await lstat(socket);
      if (!entry.isSocket() || entry.nlink !== 1) throw new Error("Invalid staged lane socket");
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      if (uid === undefined || gid === undefined) throw new Error("Missing guard identity");
      if (entry.uid !== uid) await lchown(socket, uid, gid);
    }
    const verify = async () => {
      for (const path of [
        join(binds, ".."),
        binds,
        ownerDir,
        directory,
        pkg,
        ...(lane ? [lane] : []),
      ])
        await protectedBind(path, "directory");
      if (socket) await protectedBind(socket, "socket");
    };
    return { pkg, socket, verify };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
