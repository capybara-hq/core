import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdtemp, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex, PassThrough } from "node:stream";
import { rpcStageName } from "../engine-policy.js";
import { RPC_CREDENTIAL_BYTES, readRpcCredential } from "../rpc.js";
import { ENGINE_OWNER_SECRET } from "./engine.js";
import { ExtensionSandboxError } from "./errors.js";

const MAX_ATTACH_FRAME = 1024 * 1024;
const MAX_AUTHENTICATING = 2;
const MAX_AUTH_ATTEMPTS = 8;
const RPC_AUTH_TIMEOUT_MS = 500;

const scratchRecovery = new Map<string, Promise<void>>();

/** Drain Docker attach and keep only the supervisor diagnostics on stderr. */
export async function demultiplex(channel: Duplex, stderr: PassThrough, signal: AbortSignal) {
  const header = Buffer.alloc(8);
  let headerBytes = 0;
  let remaining = 0;
  let diagnostic = false;
  for await (const chunk of channel) {
    const bytes = chunk as Buffer;
    let offset = 0;
    while (offset < bytes.length) {
      if (remaining === 0) {
        const length = Math.min(header.length - headerBytes, bytes.length - offset);
        bytes.copy(header, headerBytes, offset, offset + length);
        headerBytes += length;
        offset += length;
        if (headerBytes !== header.length) continue;
        remaining = header.readUInt32BE(4);
        if (
          (header[0] !== 1 && header[0] !== 2) ||
          header.readUIntBE(1, 3) !== 0 ||
          remaining > MAX_ATTACH_FRAME
        )
          throw new ExtensionSandboxError("The isolated transport returned an invalid frame");
        diagnostic = header[0] === 2;
        headerBytes = 0;
      }
      const length = Math.min(remaining, bytes.length - offset);
      if (diagnostic && length !== 0 && !stderr.write(bytes.subarray(offset, offset + length)))
        await once(stderr, "drain", { signal });
      remaining -= length;
      offset += length;
    }
  }
  if (headerBytes !== 0 || remaining !== 0)
    throw new ExtensionSandboxError("The isolated transport ended within a frame");
}

async function recoverLaneScratch(staging: string): Promise<void> {
  const uid = process.getuid?.();
  const cutoff = Date.now() - 60 * 60 * 1_000;
  for (const name of await readdir(staging)) {
    if (!/^\.rpc-tmp-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const path = join(staging, name);
    const stat = await lstat(path).catch(() => undefined);
    if (
      !stat?.isDirectory() ||
      stat.uid !== uid ||
      (stat.mode & 0o777) !== 0o700 ||
      stat.mtimeMs >= cutoff ||
      (await realpath(path).catch(() => undefined)) !== path
    )
      continue;
    const socket = join(path, "s");
    const entry = await lstat(socket).catch(() => undefined);
    if (entry?.isSocket() && entry.uid === uid && entry.nlink === 1 && entry.mtimeMs < cutoff) {
      await rm(socket, { force: true }).catch(() => {});
    }
    await rmdir(path).catch(() => {});
  }
}

async function ensureScratchRecovered(staging: string): Promise<void> {
  let recovered = scratchRecovery.get(staging);
  if (!recovered) {
    recovered = recoverLaneScratch(staging).catch(() => {
      scratchRecovery.delete(staging);
      throw new ExtensionSandboxError("The isolated lane staging directory could not be checked");
    });
    scratchRecovery.set(staging, recovered);
  }
  await recovered;
}

export async function listenForLane(staging: string, name: string) {
  await ensureScratchRecovered(staging);
  const owner = createHash("sha256").update(ENGINE_OWNER_SECRET).digest("hex");
  const published = join(staging, rpcStageName(owner, name));
  const scratch = await mkdtemp(join(staging, ".rpc-tmp-"));
  const path = join(scratch, "s");
  const credential = randomBytes(RPC_CREDENTIAL_BYTES);
  type Startup = Socket | ExtensionSandboxError | undefined;
  let resolveSocket!: (result: Startup) => void;
  const ready = new Promise<Startup>((resolve) => {
    resolveSocket = resolve;
  });
  const pending = new Set<Socket>();
  let established: Socket | undefined;
  let stopped = false;
  let attempts = 0;
  const server = createServer((candidate) => {
    if (
      stopped ||
      established ||
      pending.size >= MAX_AUTHENTICATING ||
      attempts >= MAX_AUTH_ATTEMPTS
    ) {
      candidate.destroy();
      return;
    }
    attempts++;
    candidate.on("error", () => candidate.destroy());
    pending.add(candidate);
    void readRpcCredential(candidate, AbortSignal.timeout(RPC_AUTH_TIMEOUT_MS))
      .then(
        (answer) => {
          const valid = timingSafeEqual(answer, credential);
          answer.fill(0);
          if (!valid || stopped || established) {
            candidate.destroy();
            return;
          }
          established = candidate;
          credential.fill(0);
          stopListening();
          resolveSocket(candidate);
        },
        () => candidate.destroy(),
      )
      .finally(() => {
        pending.delete(candidate);
        if (!established && attempts === MAX_AUTH_ATTEMPTS && pending.size === 0) {
          close(
            new ExtensionSandboxError(
              "The isolated lane socket rejected too many authentication attempts",
            ),
          );
        }
      });
  });
  const stopListening = () => {
    for (const candidate of pending) {
      if (candidate !== established) candidate.destroy();
    }
    if (server.listening) server.close();
  };
  const close = (error?: ExtensionSandboxError) => {
    if (stopped) return;
    stopped = true;
    credential.fill(0);
    established?.destroy();
    stopListening();
    resolveSocket(error);
  };
  try {
    await chmod(scratch, 0o700);
    server.listen(path);
    await once(server, "listening");
    server.on("error", () => close());
    await chmod(path, 0o666);
    await rename(path, published);
    return {
      socket: ready,
      bootstrap: (attach: Duplex) => {
        const handoff = Buffer.from(credential);
        attach.write(handoff, () => handoff.fill(0));
      },
      forgetStage: () => rm(published, { force: true }),
      close,
    };
  } catch {
    close();
    throw new ExtensionSandboxError("The isolated lane socket could not be prepared");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
