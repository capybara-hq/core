import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, opendir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { basename, isAbsolute, join } from "node:path";
import { type Duplex, PassThrough, type Readable, type Writable } from "node:stream";
import { HOST_PROVIDED_PACKAGES } from "@capybara-hq/plugin-sdk";
import { packPackageTgz } from "../../packages/tgz.js";
import { MAX_STAGED_ARCHIVE, MAX_STAGED_UNPACKED } from "./engine-binds.js";

import {
  ATTACH_QUERY,
  CONTAINER_ID,
  EXTENSION_ENGINE_API,
  EXTENSION_ENGINE_CAPACITY_CODE,
  EXTENSION_ENGINE_OWNER_HEADER,
  extensionEngineCapacityMessage,
  OWNER_ID,
  OWNER_LABEL,
  SANDBOX_LABEL,
  SHA256,
} from "./engine-policy.js";

export { SANDBOX_POSTGRES_DIR } from "./engine-policy.js";

const ENGINE_TIMEOUT_MS = 5_000;
const MAX_ENGINE_RESPONSE = 256 * 1024;
const MAX_ATTACH_FRAME = 1024 * 1024;
const MAX_PACKAGE_PATHS = 16_384;
const SANDBOX_OWNER = randomUUID();
const ENGINE_OWNER_SECRET = randomBytes(32).toString("hex");

export interface ExtensionSandboxOptions {
  /** The private restricted HTTP Engine API proxy origin. */
  engineUrl: string;
  /** The operator-reviewed, preloaded immutable image digest or image ID. */
  image: string;
  /** The verified package tree at the same absolute path on the daemon host. */
  packageRoot: string;
  stagingDir: string;
  sandboxId: string;
  /** Omit on metadata and read-only setup-check lanes. */
  postgresSocket?: string;
  /** Cancels admission only. The supervisor owns the resulting sandbox lifetime. */
  signal?: AbortSignal;
}

export interface ExtensionSandbox {
  input: Writable;
  output: Readable;
  stderr: Readable;
  /** Settles when the private transport ends. `close` acknowledges OCI cleanup. */
  exited: Promise<void>;
  close(): Promise<void>;
}

export class ExtensionSandboxError extends Error {
  override readonly name: string = "ExtensionSandboxError";
}

export class ExtensionSandboxCapacityError extends ExtensionSandboxError {
  override readonly name = "ExtensionSandboxCapacityError";
}

/** The daemon may have accepted create or start before its response arrived. */
export class ExtensionSandboxUnconfirmedCleanupError extends ExtensionSandboxError {
  constructor(readonly retryRemove: () => Promise<void>) {
    super("The isolated sandbox could not be confirmed removed");
  }
}

function deadline(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

class Engine {
  private readonly origin: URL;

  constructor(value: string) {
    const url = new URL(value);
    if (
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new ExtensionSandboxError("Expected a private HTTP Engine proxy origin");
    this.origin = url;
  }

  json<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    status: readonly number[],
    body?: object,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const fail = () =>
        reject(new ExtensionSandboxError("The isolated Docker daemon refused the request"));
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request(
        this.origin,
        {
          path: `${EXTENSION_ENGINE_API}${path}`,
          method,
          agent: false,
          signal: deadline(signal),
          headers: {
            [EXTENSION_ENGINE_OWNER_HEADER]: ENGINE_OWNER_SECRET,
            ...(payload && {
              "Content-Length": payload.length,
              "Content-Type": "application/json",
            }),
          },
        },
        (res) => {
          const capacity =
            res.statusCode === 503 &&
            method === "POST" &&
            path.startsWith("/containers/create?name=") &&
            res.headers["content-type"] === "application/json";
          if (!capacity && !status.includes(res.statusCode ?? 0)) {
            res.destroy();
            fail();
            return;
          }
          const chunks: Buffer[] = [];
          let length = 0;
          res.on("error", fail);
          res.on("data", (chunk: Buffer) => {
            length += chunk.byteLength;
            if (length > MAX_ENGINE_RESPONSE) {
              res.destroy();
              fail();
            } else chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              const reply = length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString());
              if (capacity) {
                if (
                  reply?.code === EXTENSION_ENGINE_CAPACITY_CODE &&
                  (reply.kind === "vaults" || reply.kind === "launches") &&
                  Number.isSafeInteger(reply.limit) &&
                  reply.limit > 0
                ) {
                  reject(
                    new ExtensionSandboxCapacityError(
                      extensionEngineCapacityMessage(reply.kind, reply.limit),
                    ),
                  );
                } else fail();
              } else resolve(reply as T);
            } catch {
              fail();
            }
          });
        },
      );
      req.on("error", fail);
      req.end(payload);
    });
  }

  remove(id: string): Promise<void> {
    return this.json("DELETE", `/containers/${id}?force=true&v=true`, [204, 404]);
  }

  attach(id: string, signal?: AbortSignal): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const fail = () =>
        reject(
          new ExtensionSandboxError("The isolated Docker daemon refused the private transport"),
        );
      const req = request(this.origin, {
        method: "POST",
        path: `${EXTENSION_ENGINE_API}/containers/${id}/attach?${ATTACH_QUERY}`,
        headers: {
          [EXTENSION_ENGINE_OWNER_HEADER]: ENGINE_OWNER_SECRET,
          Connection: "Upgrade",
          Upgrade: "tcp",
        },
        agent: false,
        signal: deadline(signal),
      });
      req.on("response", (res) => {
        res.destroy();
        fail();
      });
      req.on("error", fail);
      req.on("upgrade", (res, socket, head) => {
        if (res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== "tcp") {
          socket.destroy();
          fail();
          return;
        }
        if (head.length !== 0) socket.unshift(head);
        resolve(socket);
      });
      req.end();
    });
  }
}

interface EngineInfo {
  OSType?: string;
  CgroupDriver?: string;
  CgroupVersion?: string;
  SecurityOptions?: string[];
  CpuCfsQuota?: boolean;
  CpuCfsPeriod?: boolean;
  MemoryLimit?: boolean;
  SwapLimit?: boolean;
  PidsLimit?: boolean;
}

interface StoppedContainer {
  Id?: string;
  State?: string;
  Labels?: Record<string, string>;
}

/** On a shared Engine, only a terminal state can establish that another replica is done. */
export async function sweepExtensionSandboxOrphans(engineUrl: string): Promise<void> {
  const engine = new Engine(engineUrl);
  const signal = deadline();
  const filters = new URLSearchParams({
    all: "true",
    filters: JSON.stringify({ label: [`${SANDBOX_LABEL}=1`], status: ["exited", "dead"] }),
  });
  const stopped = await engine.json<StoppedContainer[]>(
    "GET",
    `/containers/json?${filters}`,
    [200],
    undefined,
    signal,
  );
  for (const candidate of stopped) {
    if (
      candidate?.Id &&
      CONTAINER_ID.test(candidate.Id) &&
      (candidate.State === "exited" || candidate.State === "dead") &&
      candidate.Labels?.[SANDBOX_LABEL] === "1" &&
      OWNER_ID.test(candidate.Labels[OWNER_LABEL] ?? "")
    ) {
      // The daemon refuses to remove a running container if its state changed after listing.
      await engine.json(
        "DELETE",
        `/containers/${candidate.Id}?v=true`,
        [204, 404, 409],
        undefined,
        signal,
      );
    }
  }
}

/** A supervisor readiness check, in the order {@link probeExtensionSandboxChecks} runs them. */
export type SandboxCheck = "guard_reachability" | "engine_runtime" | "image" | "postgres_socket";

/** The outcome of {@link probeExtensionSandboxChecks}: ready, or the first check that failed. */
export type SandboxProbe = { ok: true } | { ok: false; check: SandboxCheck; message: string };

/**
 * The supervisor's readiness as named checks (plan task 1.4j's isolation status), read-only and
 * under the Engine deadline: the Engine guard answers (`guard_reachability`), the daemon provides
 * the mandatory isolation (`engine_runtime`), the runtime image is a local Linux image without
 * volumes (`image`), and the staged PostgreSQL socket and the socket directory are real local
 * paths (`postgres_socket`). The same checks a sandbox start runs; never throws.
 */
export async function probeExtensionSandboxChecks(isolation: {
  engineUrl: string;
  image: string;
  socketDir: string;
  postgresSocket: string;
}): Promise<SandboxProbe> {
  const failed = (check: SandboxCheck, err: unknown): SandboxProbe => ({
    ok: false,
    check,
    message:
      err instanceof ExtensionSandboxError ? err.message : "The isolation supervisor check failed",
  });
  const signal = deadline();
  let engine: Engine;
  let info: EngineInfo | undefined;
  try {
    engine = new Engine(isolation.engineUrl);
    info = await engine.json<EngineInfo>("GET", "/info", [200], undefined, signal);
  } catch (err) {
    return failed("guard_reachability", err);
  }
  try {
    assertEngineRuntime(info);
  } catch (err) {
    return failed("engine_runtime", err);
  }
  try {
    await checkImage(engine, isolation.image, signal);
  } catch (err) {
    return failed("image", err);
  }
  try {
    await verifiedPath(isolation.socketDir, "directory");
    await verifiedPath(isolation.postgresSocket, "socket");
  } catch (err) {
    return failed("postgres_socket", err);
  }
  return { ok: true };
}

async function checkEngine(engine: Engine, image: string, signal?: AbortSignal): Promise<void> {
  const info = await engine.json<EngineInfo>("GET", "/info", [200], undefined, signal);
  assertEngineRuntime(info);
  await checkImage(engine, image, signal);
}

function assertEngineRuntime(info: EngineInfo | undefined): void {
  const security = new Set(info?.SecurityOptions ?? []);
  if (
    info?.OSType !== "linux" ||
    info.CgroupVersion !== "2" ||
    !info.CpuCfsQuota ||
    !info.CpuCfsPeriod ||
    !info.MemoryLimit ||
    !info.SwapLimit ||
    !info.PidsLimit ||
    !security.has("name=seccomp,profile=builtin") ||
    !(
      security.has("name=userns") ||
      (security.has("name=rootless") && info.CgroupDriver === "systemd")
    )
  ) {
    throw new ExtensionSandboxError(
      "The Docker daemon does not provide mandatory extension isolation",
    );
  }
}

async function checkImage(engine: Engine, image: string, signal?: AbortSignal): Promise<void> {
  const local = await engine.json<{
    Id?: string;
    Os?: string;
    Config?: { Volumes?: object | null };
  }>("GET", `/images/${encodeURIComponent(image)}/json`, [200], undefined, signal);
  if (
    !local?.Id ||
    !SHA256.test(local.Id) ||
    local.Os !== "linux" ||
    (SHA256.test(image) && local.Id !== image) ||
    !local.Config ||
    Object.keys(local.Config.Volumes ?? {}).length !== 0
  ) {
    throw new ExtensionSandboxError(
      "The isolated runtime image must be a local Linux image without declared volumes",
    );
  }
}

async function verifiedPath(path: string, kind: "directory" | "socket"): Promise<string> {
  try {
    if (!isAbsolute(path) || path === "/") throw new Error("absolute path required");
    const resolved = await realpath(path);
    const stat = await lstat(resolved);
    if (resolved !== "/" && (kind === "directory" ? stat.isDirectory() : stat.isSocket()))
      return resolved;
  } catch {
    // Never expose operator paths or an OS error in the extension status.
  }
  throw new ExtensionSandboxError(`The isolated runtime requires a real local ${kind}`);
}

/** Stage only ordinary package files. Host dependencies resolve from the runtime image. */
async function stagePackage(root: string, destination: string) {
  const trustedLinks = new Set(HOST_PROVIDED_PACKAGES.map((name) => join("node_modules", name)));
  const directories = [""];
  const files = new Map<string, Uint8Array>();
  let paths = 0;
  let size = 0;
  try {
    while (directories.length !== 0) {
      const directory = directories.pop() as string;
      for await (const entry of await opendir(join(root, directory))) {
        if (++paths > MAX_PACKAGE_PATHS) throw new Error("too many package paths");
        const path = join(directory, entry.name);
        if (entry.isDirectory()) directories.push(path);
        else if (entry.isFile()) {
          const data = await readFile(join(root, path));
          size += data.length;
          if (size > MAX_STAGED_UNPACKED) throw new Error("package too large");
          files.set(path, data);
        } else if (!(entry.isSymbolicLink() && trustedLinks.has(path))) {
          throw new Error("special package file");
        }
      }
    }
    const archive = await packPackageTgz(files);
    if (archive.byteLength > MAX_STAGED_ARCHIVE) throw new Error("package too large");
    await writeFile(destination, archive, { flag: "wx", mode: 0o640 });
    return createHash("sha256").update(archive).digest("hex");
  } catch {
    throw new ExtensionSandboxError(
      "The isolated package tree must contain only reviewed package files",
    );
  }
}

/** Docker attach adds its own 8-byte stdout/stderr envelope around the private protocol. */
async function demultiplex(
  channel: Duplex,
  output: PassThrough,
  stderr: PassThrough,
  signal: AbortSignal,
) {
  const header = Buffer.alloc(8);
  let headerBytes = 0;
  let remaining = 0;
  let target = output;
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
        target = header[0] === 1 ? output : stderr;
        headerBytes = 0;
      }
      const length = Math.min(remaining, bytes.length - offset);
      if (length !== 0 && !target.write(bytes.subarray(offset, offset + length)))
        await once(target, "drain", { signal });
      remaining -= length;
      offset += length;
    }
  }
  if (headerBytes !== 0 || remaining !== 0)
    throw new ExtensionSandboxError("The isolated transport ended within a frame");
}

/** Starts only after the sandbox runtime and an exclusive private attach channel are ready. */
export async function startExtensionSandbox(
  options: ExtensionSandboxOptions,
): Promise<ExtensionSandbox> {
  if (!SHA256.test(options.image))
    throw new ExtensionSandboxError("The isolated runtime image must be pinned by SHA-256");
  if (options.signal?.aborted)
    throw new ExtensionSandboxError("Extension sandbox admission was cancelled");
  const engine = new Engine(options.engineUrl);
  if (!OWNER_ID.test(options.sandboxId))
    throw new ExtensionSandboxError("Invalid isolated sandbox identity");
  const name = `capybara-extension-${options.sandboxId}`;
  const path = join(await verifiedPath(options.stagingDir, "directory"), `${name}.tgz`);
  const port =
    options.postgresSocket &&
    /^\.pg-[a-f0-9-]{36}\.([1-9][0-9]{0,4})$/.exec(basename(options.postgresSocket))?.[1];
  if (
    options.postgresSocket &&
    (!port ||
      Number(port) > 65535 ||
      options.postgresSocket !== join(options.stagingDir, `.pg-${options.sandboxId}.${port}`))
  )
    throw new ExtensionSandboxError("Invalid isolated PostgreSQL staging socket");
  const digest = await stagePackage(await verifiedPath(options.packageRoot, "directory"), path);
  let launching = false;
  let channel: Duplex | undefined;
  try {
    await checkEngine(engine, options.image, options.signal);
    launching = true;
    const created = await engine.json<{ Id?: string }>(
      "POST",
      `/containers/create?name=${name}`,
      [201],
      { digest, incarnation: SANDBOX_OWNER, ...(port && { postgresPort: port }) },
      options.signal,
    );
    if (!created?.Id || !CONTAINER_ID.test(created.Id))
      throw new ExtensionSandboxError("The Docker daemon did not create a valid sandbox");
    channel = await engine.attach(created.Id, options.signal);
    const transport = channel;
    const output = new PassThrough();
    const stderr = new PassThrough();
    const stop = new AbortController();
    transport.on("close", () => stop.abort());
    const exited = demultiplex(transport, output, stderr, stop.signal)
      .catch(() => transport.destroy())
      .then(() => {
        output.end();
        stderr.end();
      });
    let disconnected = false;
    let removal: Promise<void> | undefined;
    return {
      input: transport,
      output,
      stderr,
      exited,
      close: () => {
        if (!disconnected) {
          disconnected = true;
          stop.abort();
          transport.destroy();
        }
        removal ??= engine.remove(name).catch((error: unknown) => {
          // A transport disconnection does not confirm removal. Keep the same identity for retry.
          removal = undefined;
          throw error;
        });
        return removal;
      },
    };
  } catch (error) {
    channel?.destroy();
    if (!launching || error instanceof ExtensionSandboxCapacityError) throw error;
    try {
      await engine.remove(name);
    } catch {
      throw new ExtensionSandboxUnconfirmedCleanupError(() => engine.remove(name));
    }
    throw error;
  } finally {
    await rm(path, { force: true }).catch(() => undefined);
  }
}
