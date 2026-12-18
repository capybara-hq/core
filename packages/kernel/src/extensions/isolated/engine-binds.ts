import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { mkdirExact } from "../exact-mode.js";
import { extractExtensionPackage } from "../package.js";
import { rpcStageName } from "./engine-policy.js";

export const MAX_STAGED_ARCHIVE = 64 * 1024 * 1024;
export const MAX_STAGED_UNPACKED = 96 * 1024 * 1024;

export async function protectedBind(path: string, kind: "directory" | "socket") {
  const entry = await lstat(path);
  if (
    (kind === "directory" ? !entry.isDirectory() : !entry.isSocket()) ||
    (kind === "directory"
      ? entry.uid !== process.getuid?.() || (entry.mode & 0o022) !== 0
      : entry.nlink !== 1) ||
    (await realpath(path)) !== path
  )
    throw new Error("Unsafe extension bind");
  return entry;
}

export async function protectedStage(path: string): Promise<void> {
  const stage = await lstat(path);
  if (!stage.isDirectory() || stage.uid !== process.getuid?.() || (await realpath(path)) !== path)
    throw new Error("Unsafe extension staging directory");
}

export async function stageBinds(
  staging: string,
  binds: string,
  name: string,
  owner: string,
  digest: string,
  postgresPort: string | undefined,
  onVaultCreated: () => void,
) {
  await protectedBind(join(binds, ".."), "directory");
  await protectedBind(binds, "directory");
  await protectedStage(staging);
  const archive = await open(
    join(staging, `${name}.tgz`),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let bytes: Buffer;
  let archiveUid: number;
  try {
    const stat = await archive.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_STAGED_ARCHIVE)
      throw new Error("Invalid staged extension archive");
    archiveUid = stat.uid;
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
  const ownerDir = join(binds, owner);
  await mkdirExact(ownerDir, 0o755, { recursive: true });
  await protectedBind(ownerDir, "directory");
  const directory = join(ownerDir, name);
  await mkdirExact(directory, 0o755);
  onVaultCreated();
  const stagedRpc = join(staging, rpcStageName(owner, name));
  const rpcSocket = join(directory, "rpc.sock");
  const rpcIdentity = await protectedBind(stagedRpc, "socket");
  if (rpcIdentity.uid !== archiveUid || (rpcIdentity.mode & 0o777) !== 0o666)
    throw new Error("Unsafe extension RPC bind");
  const verifyRpc = async () => {
    const stat = await protectedBind(rpcSocket, "socket");
    if (
      stat.dev !== rpcIdentity.dev ||
      stat.ino !== rpcIdentity.ino ||
      stat.uid !== archiveUid ||
      (stat.mode & 0o777) !== 0o666
    )
      throw new Error("Unsafe extension RPC bind");
  };
  const temporary = await mkdtemp(join(directory, ".package-"));
  const pkg = join(directory, digest);
  await extractExtensionPackage(bytes, temporary, {
    maxBytes: MAX_STAGED_ARCHIVE,
    maxUnpackedBytes: MAX_STAGED_UNPACKED,
  });
  await chmod(temporary, 0o755);
  await rename(temporary, pkg);
  let lane: string | undefined;
  let socket: string | undefined;
  if (postgresPort) {
    const stage = join(staging, `.pg-${name.slice(-36)}.${postgresPort}`);
    lane = join(directory, `.pg-${name.slice(-36)}`);
    await mkdirExact(lane, 0o755);
    socket = join(lane, `.s.PGSQL.${postgresPort}`);
    await protectedBind(stage, "socket");
    // Only the vault directory owns the socket name. The inode keeps the listener's identity.
    await rename(stage, socket);
    await protectedBind(socket, "socket");
  }
  await rename(stagedRpc, rpcSocket);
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
    await verifyRpc();
  };
  return { pkg, socket, rpcSocket, verify };
}
