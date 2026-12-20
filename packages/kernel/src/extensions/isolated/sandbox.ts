import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdtemp,
  opendir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { request } from "node:http";
import { createServer, type Socket } from "node:net";
import { basename, isAbsolute, join, sep } from "node:path";
import { type Duplex, PassThrough, type Readable, type Writable } from "node:stream";
import { HOST_PROVIDED_PACKAGES } from "@capybara-hq/plugin-sdk";
import { packPackageTgz } from "../../packages/tgz.js";
import { writeFileExact } from "../exact-mode.js";
import type { PackageFileDigests } from "../package-files.js";
import { MARKER } from "../sync.js";
import {
  type LaunchPriority,
  type NodeBudgetView,
  SANDBOX_CLASSES,
  type SandboxClass,
} from "./engine-admission.js";
import { MAX_STAGED_ARCHIVE, MAX_STAGED_UNPACKED } from "./engine-binds.js";
import {
  ATTACH_QUERY,
  CONTAINER_ID,
  EXTENSION_ENGINE_API,
  EXTENSION_ENGINE_CAPACITY_CODE,
  EXTENSION_ENGINE_CAPACITY_KINDS,
  EXTENSION_ENGINE_OWNER_HEADER,
  EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
  type ExtensionEngineCapacityKind,
  extensionEngineCapacityMessage,
  OWNER_ID,
  OWNER_LABEL,
  rpcStageName,
  SANDBOX_LABEL,
  SHA256,
} from "./engine-policy.js";
import type { UpstreamTarget } from "./pg-upstream.js";
import { PgUpstreamConfigError, resolveUpstreamTarget } from "./pg-upstream-target.js";
import { RPC_CREDENTIAL_BYTES, readRpcCredential } from "./rpc.js";

export { SANDBOX_POSTGRES_DIR } from "./engine-policy.js";

const ENGINE_TIMEOUT_MS = 5_000;
const MAX_ENGINE_RESPONSE = 256 * 1024;
const MAX_ATTACH_FRAME = 1024 * 1024;
const MAX_PACKAGE_PATHS = 16_384;
const SANDBOX_OWNER = randomUUID();
const ENGINE_OWNER_SECRET = randomBytes(32).toString("hex");

export interface ExtensionSandboxOptions {
  /** The extension host incarnation shared by all its lanes. */
  session?: string;
  /** The private restricted HTTP Engine API proxy origin. */
  engineUrl: string;
  /** The operator-reviewed, preloaded immutable image digest or image ID. */
  image: string;
  /** The verified package tree at the same absolute path on the daemon host. */
  packageRoot: string;
  /**
   * The reviewed package's file digests, from its verified archive and held outside the cache:
   * the tree at `packageRoot` must match them exactly ({@link stagePackage}).
   */
  packageFiles: PackageFileDigests;
  stagingDir: string;
  sandboxId: string;
  /** Omit on metadata and read-only setup-check lanes. */
  postgresSocket?: string;
  /** The lane's class: the guard sizes the sandbox for it. */
  laneClass: SandboxClass;
  /** `demand` for a start work waits on, `prewarm` for a warm-up: the guard serves demand first. */
  priority: LaunchPriority;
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
  /** The guard requests the start made, up to the authenticated socket (diagnostics only). */
  engineRequests?: number;
}

export class ExtensionSandboxError extends Error {
  override readonly name: string = "ExtensionSandboxError";
}

/**
 * The guard refused a launch for capacity. `kind` (see `ExtensionEngineCapacityKind`): `launches`
 * is transient (no launch slot freed within the guard's wait); `sandboxes` and `budget` are the
 * node's limits and last until sandboxes end.
 */
export class ExtensionSandboxCapacityError extends ExtensionSandboxError {
  override readonly name = "ExtensionSandboxCapacityError";

  constructor(
    message: string,
    readonly kind: ExtensionEngineCapacityKind,
  ) {
    super(message);
  }
}

/** The daemon may have accepted create or start before its response arrived. */
export class ExtensionSandboxUnconfirmedCleanupError extends ExtensionSandboxError {
  constructor(readonly retryRemove: () => Promise<void>) {
    super("The isolated sandbox could not be confirmed removed");
  }
}

function deadline(signal?: AbortSignal, timeoutMs = ENGINE_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  // abort-any(rare): once per Engine API call while a sandbox starts
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

class Engine {
  private readonly origin: URL;
  /** Requests sent to the guard, attaches included (diagnostics of a lane start, #1519). */
  requests = 0;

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
    timeoutMs?: number,
  ): Promise<T> {
    this.requests++;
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
          signal: deadline(signal, timeoutMs),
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
                  EXTENSION_ENGINE_CAPACITY_KINDS.includes(reply.kind) &&
                  Number.isSafeInteger(reply.limit) &&
                  reply.limit > 0
                ) {
                  reject(
                    new ExtensionSandboxCapacityError(
                      extensionEngineCapacityMessage(reply.kind, reply.limit),
                      reply.kind,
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
    this.requests++;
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

/** Retire only this host's launches, authenticated by the same Engine client as create. */
export async function endSandboxSession(engineUrl: string, session: string): Promise<void> {
  await new Engine(engineUrl).json("DELETE", `/capybara/sessions/${session}`, [204]);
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
 * volumes (`image`), and the PostgreSQL connection is usable (`postgres_socket`, its stored name):
 * the socket directory is a real local directory, and the upstream is a real local socket, or TCP
 * whose TLS settings on `db.url` are full verification with a readable `sslrootcert` (or the
 * loopback exemption). The same checks a sandbox start runs; never throws.
 */
export async function probeExtensionSandboxChecks(isolation: {
  engineUrl: string;
  image: string;
  socketDir: string;
  /** `extensionHost.isolation.postgresSocket`; absent: the upstream follows `databaseUrl`. */
  postgresSocket?: string | undefined;
  /** `db.url`: the dedicated logins' URLs keep its host, port and TLS parameters. */
  databaseUrl: string;
  /** `net.allowInsecureLoopback` as loaded. */
  allowInsecureLoopback: boolean;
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
    if (isolation.postgresSocket !== undefined) {
      await verifiedPath(isolation.postgresSocket, "socket");
    } else {
      let upstream: UpstreamTarget;
      try {
        upstream = await resolveUpstreamTarget({
          url: isolation.databaseUrl,
          allowInsecureLoopback: isolation.allowInsecureLoopback,
        });
      } catch (err) {
        // its message names the settings to change, never the URL or a file's content
        throw new ExtensionSandboxError(
          err instanceof PgUpstreamConfigError
            ? err.message
            : "The isolated PostgreSQL connection settings could not be read",
        );
      }
      if (upstream.kind === "socket") await verifiedPath(upstream.path, "socket");
    }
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
/**
 * Packs the package tree at `root` for the guard, checking every file against `reviewed`, the
 * digests derived from the verified archive ({@link PackageFileDigests}): a file that differs,
 * is missing or is not in the reviewed package refuses the start before anything reaches the
 * guard, so a tampered cache never runs under the reviewed identity. The cache's own marker
 * ({@link MARKER}) is the kernel's, not the package's: it is left out. The bytes packed are the
 * bytes checked (read once).
 */
export async function stagePackage(
  root: string,
  destination: string,
  reviewed: PackageFileDigests,
) {
  const trustedLinks = new Set(HOST_PROVIDED_PACKAGES.map((name) => join("node_modules", name)));
  const directories = [""];
  const files = new Map<string, Uint8Array>();
  let paths = 0;
  let size = 0;
  let tampered = false;
  try {
    while (directories.length !== 0) {
      const directory = directories.pop() as string;
      for await (const entry of await opendir(join(root, directory))) {
        if (++paths > MAX_PACKAGE_PATHS) throw new Error("too many package paths");
        const path = join(directory, entry.name);
        if (entry.isDirectory()) directories.push(path);
        else if (entry.isFile()) {
          if (path === MARKER) continue;
          const data = await readFile(join(root, path));
          size += data.length;
          if (size > MAX_STAGED_UNPACKED) throw new Error("package too large");
          if (reviewed.get(path.split(sep).join("/")) !== sha256Hex(data)) {
            tampered = true;
            throw new Error("package file differs from the reviewed package");
          }
          files.set(path, data);
        } else if (!(entry.isSymbolicLink() && trustedLinks.has(path))) {
          throw new Error("special package file");
        }
      }
    }
    if (files.size !== reviewed.size) {
      tampered = true;
      throw new Error("package files missing");
    }
    const archive = await packPackageTgz(files);
    if (archive.byteLength > MAX_STAGED_ARCHIVE) throw new Error("package too large");
    await writeFileExact(destination, archive, 0o640);
    return createHash("sha256").update(archive).digest("hex");
  } catch {
    throw new ExtensionSandboxError(
      tampered
        ? "The isolated package tree does not match the reviewed package; refusing to start it"
        : "The isolated package tree must contain only reviewed package files",
    );
  }
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Drain Docker attach and keep only the supervisor diagnostics on stderr. */
async function demultiplex(channel: Duplex, stderr: PassThrough, signal: AbortSignal) {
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

const MAX_AUTHENTICATING = 2;
const MAX_AUTH_ATTEMPTS = 8;
const RPC_AUTH_TIMEOUT_MS = 500;

const scratchRecovery = new Map<string, Promise<void>>();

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

async function listenForLane(staging: string, name: string) {
  let recovered = scratchRecovery.get(staging);
  if (!recovered) {
    recovered = recoverLaneScratch(staging).catch(() => {
      scratchRecovery.delete(staging);
      throw new ExtensionSandboxError("The isolated lane staging directory could not be checked");
    });
    scratchRecovery.set(staging, recovered);
  }
  await recovered;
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

/**
 * The node budget as this kernel process sees it, from its node's guard (`GET /capybara/budget`).
 * Reading the budget does not extend the supervisor's floor.
 */
export async function readNodeBudget(engineUrl: string): Promise<NodeBudgetView> {
  const view = await new Engine(engineUrl).json<NodeBudgetView>("GET", "/capybara/budget", [200]);
  const numbers = [view?.budgetBytes, view?.reservedBytes, view?.sandboxes, view?.maxSandboxes];
  if (
    numbers.some((n) => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) ||
    typeof view.admits !== "object" ||
    view.admits === null ||
    SANDBOX_CLASSES.some((cls) => typeof view.admits[cls] !== "boolean")
  )
    throw new ExtensionSandboxError("The extension Engine guard sent an invalid node budget");
  return view;
}

/** Starts the container and authenticates its RPC socket over the startup attachment. */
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
  const staging = await verifiedPath(options.stagingDir, "directory");
  const path = join(staging, `${name}.tgz`);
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
  const digest = await stagePackage(
    await verifiedPath(options.packageRoot, "directory"),
    path,
    options.packageFiles,
  );
  let launching = false;
  let channel: Duplex | undefined;
  let lane: Awaited<ReturnType<typeof listenForLane>> | undefined;
  try {
    await checkEngine(engine, options.image, options.signal);
    lane = await listenForLane(staging, name);
    const listener = lane;
    launching = true;
    const created = await engine.json<{ Id?: string }>(
      "POST",
      `/containers/create?name=${name}`,
      [201],
      {
        digest,
        incarnation: options.session ?? SANDBOX_OWNER,
        class: options.laneClass,
        priority: options.priority,
        ...(port && { postgresPort: port }),
      },
      options.signal,
      // the guard may queue a launch for a slot (up to 5 s) before it creates and starts it
      EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
    );
    if (!created?.Id || !CONTAINER_ID.test(created.Id))
      throw new ExtensionSandboxError("The Docker daemon did not create a valid sandbox");
    channel = await engine.attach(created.Id, options.signal);
    const transport = channel;
    const stderr = new PassThrough();
    const stop = new AbortController();
    const startup = deadline(options.signal);
    const abortStartup = () => transport.destroy();
    const disconnect = () => {
      stop.abort();
      startup.removeEventListener("abort", abortStartup);
      listener.close();
      transport.destroy();
    };
    transport.on("close", () => stop.abort());
    const exited = demultiplex(transport, stderr, stop.signal)
      .catch(() => transport.destroy())
      .then(() => {
        stderr.end();
        disconnect();
      });
    startup.addEventListener("abort", abortStartup, { once: true });
    if (startup.aborted) abortStartup();
    else listener.bootstrap(transport);
    const socket = await listener.socket;
    startup.removeEventListener("abort", abortStartup);
    if (socket instanceof ExtensionSandboxError) throw socket;
    // Keep attach diagnostics available to the lane even if PID 1 exited before authentication.
    const rpc = socket ?? new PassThrough().destroy();
    if (socket && !transport.destroyed && !socket.destroyed) {
      socket.once("close", disconnect);
    } else {
      disconnect();
    }
    let removal: Promise<void> | undefined;
    return {
      input: rpc,
      output: rpc,
      stderr,
      exited,
      engineRequests: engine.requests,
      close: () => {
        disconnect();
        removal ??= engine.remove(name).catch((error: unknown) => {
          // A transport disconnection does not confirm removal. Keep the same identity for retry.
          removal = undefined;
          throw error;
        });
        return removal;
      },
    };
  } catch (error) {
    lane?.close();
    channel?.destroy();
    if (!launching || error instanceof ExtensionSandboxCapacityError) throw error;
    try {
      await engine.remove(name);
    } catch {
      throw new ExtensionSandboxUnconfirmedCleanupError(() => engine.remove(name));
    }
    throw error;
  } finally {
    await lane?.forgetStage().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
  }
}
