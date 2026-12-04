import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, opendir, realpath } from "node:fs/promises";
import { request } from "node:http";
import { basename, isAbsolute, join } from "node:path";
import { type Duplex, PassThrough, type Readable, type Writable } from "node:stream";
import { HOST_PROVIDED_PACKAGES } from "@capybara-hq/plugin-sdk";

export const SANDBOX_PACKAGE_ROOT = "/app/extension";
export const SANDBOX_POSTGRES_DIR = "/run/extension-postgres";
const API = "/v1.44";
const ENGINE_TIMEOUT_MS = 5_000;
const MAX_ENGINE_RESPONSE = 256 * 1024;
const MAX_ATTACH_FRAME = 1024 * 1024;
const MAX_PACKAGE_PATHS = 16_384;
const MEMORY_BYTES = 192 * 1024 * 1024;
const NANO_CPUS = 500_000_000;
const PROCESS_LIMIT = 32;
const FD_LIMIT = 128;
const SANDBOX_USER = "10001:10001";
const SANDBOX_LABEL = "com.capybara.extension-sandbox";
const OWNER_LABEL = "com.capybara.extension-sandbox.owner";
const SANDBOX_OWNER = randomUUID();
const OWNER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const PINNED_IMAGE = /^(?:[a-z0-9][a-z0-9._:/-]*@)?sha256:[a-f0-9]{64}$/;
const POSTGRES_SOCKET = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/;

export interface ExtensionSandboxOptions {
  /** A local Docker Engine Unix socket in the trusted control plane. */
  dockerSocket: string;
  /** The operator-reviewed, preloaded immutable image digest or image ID. */
  image: string;
  /** The verified package tree at the same absolute path on the daemon host. */
  packageRoot: string;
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
  override readonly name = "ExtensionSandboxError";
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
  constructor(private readonly socketPath: string) {}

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
        {
          socketPath: this.socketPath,
          path: `${API}${path}`,
          method,
          agent: false,
          signal: deadline(signal),
          ...(payload && {
            headers: { "Content-Length": payload.length, "Content-Type": "application/json" },
          }),
        },
        (res) => {
          if (!status.includes(res.statusCode ?? 0)) {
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
              resolve(
                (length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString())) as T,
              );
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
      const req = request({
        socketPath: this.socketPath,
        method: "POST",
        path: `${API}/containers/${id}/attach?stream=true&stdin=true&stdout=true&stderr=true`,
        headers: { Connection: "Upgrade", Upgrade: "tcp" },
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
export async function sweepExtensionSandboxOrphans(dockerSocket: string): Promise<void> {
  const engine = new Engine(await verifiedPath(dockerSocket, "socket"));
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

async function checkEngine(engine: Engine, image: string, signal?: AbortSignal): Promise<void> {
  const info = await engine.json<EngineInfo>("GET", "/info", [200], undefined, signal);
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

function bind(source: string, target: string) {
  return {
    Type: "bind",
    Source: source,
    Target: target,
    ReadOnly: true,
    BindOptions: { NonRecursive: true, Propagation: "rprivate" },
  };
}

/** A read-only bind still permits opening Unix sockets already present in the source tree. */
async function assertPackageTree(root: string): Promise<void> {
  const trustedLinks = new Set(HOST_PROVIDED_PACKAGES.map((name) => join("node_modules", name)));
  const directories = [""];
  let paths = 0;
  try {
    while (directories.length !== 0) {
      const directory = directories.pop() as string;
      for await (const entry of await opendir(join(root, directory))) {
        if (++paths > MAX_PACKAGE_PATHS) throw new Error("too many package paths");
        const path = join(directory, entry.name);
        if (entry.isDirectory()) directories.push(path);
        else if (!entry.isFile() && !(entry.isSymbolicLink() && trustedLinks.has(path))) {
          throw new Error("special package file");
        }
      }
    }
  } catch {
    throw new ExtensionSandboxError(
      "The isolated package tree must contain only reviewed package files",
    );
  }
}

async function mounts(options: ExtensionSandboxOptions) {
  const packageRoot = await verifiedPath(options.packageRoot, "directory");
  await assertPackageTree(packageRoot);
  const list = [bind(packageRoot, SANDBOX_PACKAGE_ROOT)];
  if (options.postgresSocket !== undefined) {
    const source = await verifiedPath(options.postgresSocket, "socket");
    const name = basename(source);
    const match = POSTGRES_SOCKET.exec(name);
    if (!match || Number(match[1]) > 65535)
      throw new ExtensionSandboxError(
        "The isolated runtime requires a dedicated PostgreSQL socket",
      );
    list.push(bind(source, `${SANDBOX_POSTGRES_DIR}/${name}`));
  }
  return list;
}

function containerOptions(image: string, fsMounts: Awaited<ReturnType<typeof mounts>>) {
  return {
    Image: image,
    User: SANDBOX_USER,
    Hostname: "extension",
    WorkingDir: SANDBOX_PACKAGE_ROOT,
    Entrypoint: ["/usr/local/bin/node", "/app/sandbox-entry.mjs"],
    Labels: { [SANDBOX_LABEL]: "1", [OWNER_LABEL]: SANDBOX_OWNER },
    Cmd: [],
    Env: [],
    Healthcheck: { Test: ["NONE"] },
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    HostConfig: {
      AutoRemove: true,
      NetworkMode: "none",
      IpcMode: "none",
      CgroupnsMode: "private",
      ReadonlyRootfs: true,
      Privileged: false,
      Init: false,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges=true", "seccomp=builtin"],
      Memory: MEMORY_BYTES,
      MemorySwap: MEMORY_BYTES,
      NanoCpus: NANO_CPUS,
      PidsLimit: PROCESS_LIMIT,
      Ulimits: [
        { Name: "nofile", Soft: FD_LIMIT, Hard: FD_LIMIT },
        { Name: "core", Soft: 0, Hard: 0 },
      ],
      LogConfig: { Type: "none" },
      Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=16777216,mode=1777" },
      Mounts: fsMounts,
    },
  };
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
  if (!PINNED_IMAGE.test(options.image))
    throw new ExtensionSandboxError("The isolated runtime image must be pinned by SHA-256");
  if (options.signal?.aborted)
    throw new ExtensionSandboxError("Extension sandbox admission was cancelled");
  const socketPath = await verifiedPath(options.dockerSocket, "socket");
  const engine = new Engine(socketPath);
  const fsMounts = await mounts(options);
  const name = `capybara-extension-${randomUUID()}`;
  await checkEngine(engine, options.image, options.signal);
  let id = name;
  let channel: Duplex | undefined;
  try {
    const created = await engine.json<{ Id?: string; Warnings?: string[] | null }>(
      "POST",
      `/containers/create?name=${name}`,
      [201],
      containerOptions(options.image, fsMounts),
      options.signal,
    );
    if (!created?.Id || !CONTAINER_ID.test(created.Id))
      throw new ExtensionSandboxError("The Docker daemon did not create a valid sandbox");
    id = created.Id;
    if (created.Warnings?.length)
      throw new ExtensionSandboxError(
        "The Docker daemon warned about the isolation or resource settings",
      );
    channel = await engine.attach(id, options.signal);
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
    await engine.json("POST", `/containers/${id}/start`, [204], undefined, options.signal);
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
        removal ??= engine.remove(id).catch((error: unknown) => {
          // A transport disconnection does not confirm removal. Keep the same identity for retry.
          removal = undefined;
          throw error;
        });
        return removal;
      },
    };
  } catch (error) {
    channel?.destroy();
    try {
      await engine.remove(id);
    } catch {
      throw new ExtensionSandboxUnconfirmedCleanupError(() => engine.remove(id));
    }
    throw error;
  }
}
