import { randomBytes, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { request } from "node:http";
import { isAbsolute } from "node:path";
import type { Duplex } from "node:stream";
import type { SandboxCheck, SandboxProbe } from "../backend.js";
import { type NodeBudgetView, SANDBOX_CLASSES } from "../engine-admission.js";
import {
  ATTACH_QUERY,
  CONTAINER_ID,
  EXTENSION_ENGINE_API,
  EXTENSION_ENGINE_CAPACITY_CODE,
  EXTENSION_ENGINE_CAPACITY_KINDS,
  EXTENSION_ENGINE_OWNER_HEADER,
  extensionEngineCapacityMessage,
  OWNER_ID,
  OWNER_LABEL,
  SANDBOX_LABEL,
  SHA256,
} from "../engine-policy.js";
import type { UpstreamTarget } from "../pg-upstream.js";
import { PgUpstreamConfigError, resolveUpstreamTarget } from "../pg-upstream-target.js";
import { ExtensionSandboxCapacityError, ExtensionSandboxError } from "./errors.js";

const ENGINE_TIMEOUT_MS = 5_000;
const MAX_ENGINE_RESPONSE = 256 * 1024;
export const SANDBOX_OWNER = randomUUID();
export const ENGINE_OWNER_SECRET = randomBytes(32).toString("hex");

export function deadline(signal?: AbortSignal, timeoutMs = ENGINE_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  // abort-any(rare): once per Engine API call while a sandbox starts
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function parseCapacityError(
  reply: Record<string, unknown> | undefined,
): ExtensionSandboxCapacityError | undefined {
  if (
    reply?.code === EXTENSION_ENGINE_CAPACITY_CODE &&
    typeof reply.kind === "string" &&
    (EXTENSION_ENGINE_CAPACITY_KINDS as readonly string[]).includes(reply.kind) &&
    typeof reply.limit === "number" &&
    Number.isSafeInteger(reply.limit) &&
    reply.limit > 0
  ) {
    const kind = reply.kind as (typeof EXTENSION_ENGINE_CAPACITY_KINDS)[number];
    return new ExtensionSandboxCapacityError(
      extensionEngineCapacityMessage(kind, reply.limit),
      kind,
    );
  }
  return undefined;
}

export class Engine {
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
              if (!capacity) {
                resolve(reply as T);
                return;
              }
              const capError = parseCapacityError(reply);
              if (capError) reject(capError);
              else fail();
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
    await verifyPostgresConfig(isolation);
  } catch (err) {
    return failed("postgres_socket", err);
  }
  return { ok: true };
}

async function verifyPostgresConfig(isolation: {
  socketDir: string;
  postgresSocket?: string | undefined;
  databaseUrl: string;
  allowInsecureLoopback: boolean;
}): Promise<void> {
  await verifiedPath(isolation.socketDir, "directory");
  if (isolation.postgresSocket !== undefined) {
    await verifiedPath(isolation.postgresSocket, "socket");
    return;
  }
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

export async function checkEngine(
  engine: Engine,
  image: string,
  signal?: AbortSignal,
): Promise<void> {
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

export async function verifiedPath(path: string, kind: "directory" | "socket"): Promise<string> {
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
