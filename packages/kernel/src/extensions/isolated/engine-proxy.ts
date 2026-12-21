import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { basename, isAbsolute, join, normalize, relative } from "node:path";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { writeFileExact } from "../exact-mode.js";
import {
  type GuardCapacity,
  guardCapacity,
  LAUNCH_PRIORITIES,
  type LaunchPriority,
  LaunchScheduler,
  SANDBOX_CLASSES,
  SandboxAdmission,
  type SandboxClass,
  type SchedulerTimers,
} from "./engine-admission.js";
import { stageBinds } from "./engine-binds.js";
import {
  ATTACH_QUERY,
  CLASS_LABEL,
  CONTAINER_ID,
  type EngineInfo,
  type EngineRuntime,
  EXTENSION_ENGINE_API,
  EXTENSION_ENGINE_CAPACITY_CODE,
  EXTENSION_ENGINE_OWNER_HEADER,
  EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
  type ExtensionEngineCapacityKind,
  extensionContainerOptions,
  extensionEngineCapacityMessage,
  OWNER_ID,
  OWNER_LABEL,
  PROXY_OWNER_LABEL,
  SANDBOX_LABEL,
  SANDBOX_NAME,
  SANDBOX_PACKAGE_ROOT,
  SANDBOX_POSTGRES_DIR,
  SANDBOX_RPC_SOCKET,
  SHA256,
  sandboxBind,
  supportsEngineRuntime,
} from "./engine-policy.js";
import { EngineVaults, VAULT_CLASS_FILE } from "./engine-vaults.js";

const MAX_DEPARTED_INSPECTIONS = 8;
// Leave room in the supervisor's create request for a real launch after reconciliation.
const INSPECTION_TIMEOUT_MS = 1_000;
const MAX_BODY = 16 * 1024;
const MAX_RESPONSE = 256 * 1024;
const MAX_INVENTORY_RESPONSE = 4 * 1024 * 1024;
const LIST_QUERY = new URLSearchParams({
  all: "true",
  filters: JSON.stringify({ label: [`${SANDBOX_LABEL}=1`], status: ["exited", "dead"] }),
}).toString();

const INVENTORY_QUERY = new URLSearchParams({
  all: "true",
  filters: JSON.stringify({ label: [`${SANDBOX_LABEL}=1`] }),
}).toString();

export interface EngineProxyOptions {
  socket: string;
  image: string;
  stateDirectory: string;
  runtime?: EngineRuntime;
  stateVolume?: string | undefined;
  /** The guard's environment: the node capacity settings (`guardCapacity`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Test seam: the capacity instead of the one computed from the Engine's `/info` and `env`. */
  capacity?: GuardCapacity;
  /** Test seams: the clock of owner liveness and the launch scheduler's timers. */
  now?: () => number;
  timers?: SchedulerTimers;
}

/** The guard's node state: live sandboxes and launch slots. */
interface Node {
  vaults: EngineVaults;
  launches: LaunchScheduler;
  capacity: GuardCapacity;
  reconciling?: Promise<void>;
}

/** The guard's own route: the node budget as the calling owner sees it. */
const BUDGET_PATH = "/capybara/budget";

class Refused extends Error {}

function refuse(): never {
  throw new Refused("Engine request refused");
}

function ownerHash(req: IncomingMessage): string {
  const secret = req.headers[EXTENSION_ENGINE_OWNER_HEADER];
  if (typeof secret !== "string" || !CONTAINER_ID.test(secret)) refuse();
  return createHash("sha256").update(secret).digest("hex");
}

function requestPath(req: IncomingMessage): string {
  if (!req.url?.startsWith(`${EXTENSION_ENGINE_API}/`)) refuse();
  return req.url.slice(EXTENSION_ENGINE_API.length);
}

async function bodyBytes(stream: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) refuse();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function hasBody(req: IncomingMessage): boolean {
  return (
    req.headers["transfer-encoding"] !== undefined ||
    (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0")
  );
}

/** A launch request's body: exact keys, validated values; anything else is refused. */
interface LaunchBody {
  digest: string;
  incarnation: string;
  class: SandboxClass;
  priority: LaunchPriority;
  postgresPort?: string;
}

async function launchBody(
  req: IncomingMessage,
  runtime: EngineRuntime = "userns",
): Promise<LaunchBody> {
  const length = req.headers["content-length"];
  if (
    req.headers["content-type"] !== "application/json" ||
    req.headers["transfer-encoding"] !== undefined ||
    typeof length !== "string" ||
    !/^[1-9][0-9]*$/.test(length) ||
    Number(length) > MAX_BODY
  )
    refuse();
  try {
    const text = (await bodyBytes(req, MAX_BODY)).toString("utf8");
    const raw = JSON.parse(text);
    const { digest, incarnation, postgresPort, class: cls, priority } = raw;
    if (
      text !== JSON.stringify(raw) ||
      typeof digest !== "string" ||
      !CONTAINER_ID.test(digest) ||
      typeof incarnation !== "string" ||
      !OWNER_ID.test(incarnation) ||
      !SANDBOX_CLASSES.includes(cls) ||
      !LAUNCH_PRIORITIES.includes(priority) ||
      (postgresPort !== undefined &&
        (typeof postgresPort !== "string" ||
          !/^[1-9][0-9]{0,4}$/.test(postgresPort) ||
          Number(postgresPort) > 65535)) ||
      !isDeepStrictEqual(raw, {
        ...(runtime === "runsc" && { runtime }),
        digest,
        incarnation,
        class: cls,
        priority,
        ...(postgresPort && { postgresPort }),
      })
    )
      refuse();
    return {
      digest,
      incarnation,
      class: cls,
      priority,
      ...(postgresPort !== undefined && { postgresPort }),
    };
  } catch {
    refuse();
  }
}

/** The caller closed its request before the launch finished: the launch is not needed. */
class Abandoned extends Error {}

async function launch(
  options: EngineProxyOptions,
  capacity: GuardCapacity,
  body: LaunchBody,
  owner: string,
  name: string,
  state: { createdVault: boolean; attempted: boolean },
  gone: AbortSignal,
) {
  const { digest, incarnation, postgresPort } = body;
  if (gone.aborted) throw new Abandoned();
  // The guard sees the volume inside its own mount namespace. Docker bind sources
  // use the daemon's path, never a path supplied by the caller.
  const root = await bindRoot(options);
  const source = (path: string) => join(root, relative(options.stateDirectory, path));
  const prepared = await stageBinds(
    join(options.stateDirectory, "stage"),
    join(options.stateDirectory, "binds"),
    name,
    owner,
    digest,
    postgresPort,
    () => {
      state.createdVault = true;
    },
  ).catch(() => refuse());
  const mounts = [sandboxBind(source(prepared.pkg), SANDBOX_PACKAGE_ROOT)];
  if (prepared.socket)
    mounts.push(
      sandboxBind(source(prepared.socket), `${SANDBOX_POSTGRES_DIR}/.s.PGSQL.${postgresPort}`),
    );
  mounts.push(sandboxBind(source(prepared.rpcSocket), SANDBOX_RPC_SOCKET));
  const container = extensionContainerOptions(
    options.image,
    mounts,
    incarnation,
    body.class,
    capacity,
    options.runtime,
  );
  // the class, for the reservation after a guard restart while no container exists yet
  await writeFileExact(
    join(options.stateDirectory, "binds", owner, name, VAULT_CLASS_FILE),
    body.class,
    0o444,
  ).catch(() => refuse());
  await prepared.verify();
  if (gone.aborted) throw new Abandoned();
  if (options.runtime === "runsc") await engineNode(options);
  if (gone.aborted) throw new Abandoned();
  state.attempted = true;
  const created = await docker(options, "POST", `/containers/create?name=${name}`, {
    ...container,
    Labels: { ...container.Labels, [PROXY_OWNER_LABEL]: owner },
  });
  if (created.status !== 201) throw new Error("Engine create failed");
  const { Id, Warnings } = JSON.parse(created.data.toString("utf8"));
  if (typeof Id !== "string" || !CONTAINER_ID.test(Id) || Warnings?.length)
    throw new Error("Engine did not confirm isolated resources");
  if (gone.aborted) return discard(options, Id, state);
  await prepared.verify();
  if (options.runtime === "runsc") {
    const found = await inspect(options, Id);
    const actual = found?.hostConfig;
    const expected = container.HostConfig;
    if (
      !found ||
      found.name !== name ||
      found.owner !== owner ||
      !actual ||
      actual.Runtime !== "runsc" ||
      (found.processLabel !== "" && found.processLabel !== undefined) ||
      actual.Memory !== expected.Memory ||
      actual.MemorySwap !== expected.MemorySwap ||
      actual.CpuPeriod !== expected.CpuPeriod ||
      actual.CpuQuota !== expected.CpuQuota ||
      actual.PidsLimit !== expected.PidsLimit
    ) {
      throw new Error("Engine did not confirm runsc isolation");
    }
    if (gone.aborted) return discard(options, Id, state);
  }
  const started = await docker(options, "POST", `/containers/${Id}/start`);
  if (started.status !== 204) throw new Error("Engine start failed");
  if (gone.aborted) return discard(options, Id, state);
  return { id: Id, status: 201, data: Buffer.from(JSON.stringify({ Id })) };
}

/**
 * Removes a container its caller no longer waits for, so it holds no reservation. Once the Engine
 * confirms, the vault goes too (`attempted` reset); otherwise the vault stays for the sweep.
 */
async function discard(
  options: EngineProxyOptions,
  id: string,
  state: { attempted: boolean },
): Promise<never> {
  const removed = await docker(options, "DELETE", `/containers/${id}?force=true&v=true`).catch(
    () => undefined,
  );
  if (removed?.status === 204 || removed?.status === 404) state.attempted = false;
  throw new Abandoned();
}

interface Inspect {
  HostConfig?: Record<string, unknown>;
  ProcessLabel?: string;
  Id?: string;
  Name?: string;
  Image?: string;
  Config?: { Labels?: Record<string, string> };
  State?: { Status?: string };
}

function docker(
  options: EngineProxyOptions,
  method: string,
  path: string,
  json?: object,
  responseLimit = MAX_RESPONSE,
  timeoutMs = EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
) {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  return new Promise<{ status: number; data: Buffer }>((resolve, reject) => {
    const req = request(
      {
        socketPath: options.socket,
        path: `${EXTENSION_ENGINE_API}${path}`,
        method,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body && {
          headers: { "Content-Type": "application/json", "Content-Length": body.length },
        }),
      },
      async (res) => {
        try {
          const status = res.statusCode ?? 502;
          resolve({ status, data: await bodyBytes(res, responseLimit) });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function inspect(options: EngineProxyOptions, target: string) {
  const response = await docker(options, "GET", `/containers/${target}/json`);
  if (response.status === 404) return undefined;
  if (response.status !== 200) throw new Error("Unable to verify sandbox");
  const found: Inspect = JSON.parse(response.data.toString("utf8"));
  const labels = found?.Config?.Labels;
  const owner = labels?.[PROXY_OWNER_LABEL];
  if (
    !found?.Id ||
    !CONTAINER_ID.test(found.Id) ||
    !found.Name ||
    !SANDBOX_NAME.test(found.Name.slice(1)) ||
    found.Name[0] !== "/" ||
    (CONTAINER_ID.test(target) ? found.Id !== target : found.Name !== `/${target}`) ||
    found.Image !== options.image ||
    labels?.[SANDBOX_LABEL] !== "1" ||
    !OWNER_ID.test(labels[OWNER_LABEL] ?? "") ||
    !owner ||
    !CONTAINER_ID.test(owner)
  )
    refuse();
  return {
    hostConfig: found.HostConfig,
    processLabel: found.ProcessLabel,
    id: found.Id,
    name: found.Name.slice(1),
    owner,
    state: found.State?.Status,
  };
}

function finish(res: ServerResponse, outcome: { status: number; data: Buffer }) {
  res.writeHead(outcome.status, { "Content-Type": "application/json" });
  res.end(outcome.status < 400 ? outcome.data : undefined);
}

interface ListedSandbox {
  Id?: string;
  ImageID?: string;
  Names?: string[];
  Labels?: Record<string, string>;
  State?: string;
}

async function listTerminal(options: EngineProxyOptions, path: string) {
  const response = await docker(options, "GET", path, undefined, MAX_INVENTORY_RESPONSE);
  if (response.status !== 200) return response;
  const all: ListedSandbox[] = JSON.parse(response.data.toString("utf8"));
  const matching = all.filter(
    (row) =>
      CONTAINER_ID.test(row.Id ?? "") &&
      row.ImageID === options.image &&
      row.Names?.some((name) => name.startsWith("/") && SANDBOX_NAME.test(name.slice(1))) &&
      row.Labels?.[SANDBOX_LABEL] === "1" &&
      OWNER_ID.test(row.Labels[OWNER_LABEL] ?? "") &&
      CONTAINER_ID.test(row.Labels[PROXY_OWNER_LABEL] ?? "") &&
      (row.State === "exited" || row.State === "dead"),
  );
  const terminal = matching.map(({ Id, State, Labels }) => ({
    Id,
    State,
    Labels: { [SANDBOX_LABEL]: "1", [OWNER_LABEL]: Labels?.[OWNER_LABEL] },
  }));
  return { status: response.status, data: Buffer.from(JSON.stringify(terminal)) };
}

/** Every sandbox the Engine has, by name, with the class it was sized for (`standard` if unlabelled). */
async function startupInventory(options: EngineProxyOptions): Promise<Map<string, SandboxClass>> {
  try {
    const result = await docker(
      options,
      "GET",
      `/containers/json?${INVENTORY_QUERY}`,
      undefined,
      MAX_INVENTORY_RESPONSE,
    );
    if (result.status !== 200) throw new Error();
    const rows = JSON.parse(result.data.toString("utf8")) as ListedSandbox[];
    if (!Array.isArray(rows)) throw new Error();
    const names = new Map<string, SandboxClass>();
    for (const row of rows) {
      if (!Array.isArray(row?.Names) || row.Names.some((name) => typeof name !== "string"))
        throw new Error();
      const label = row.Labels?.[CLASS_LABEL];
      const cls = SANDBOX_CLASSES.find((c) => c === label) ?? "standard";
      for (const name of row.Names) {
        if (name.startsWith("/") && SANDBOX_NAME.test(name.slice(1))) names.set(name.slice(1), cls);
      }
    }
    return names;
  } catch (cause) {
    throw new Error("The extension Engine guard could not verify its startup inventory", { cause });
  }
}

async function bindRoot(options: EngineProxyOptions): Promise<string> {
  const name = options.stateVolume;
  if (name === undefined) return options.stateDirectory;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)) refuse();
  const result = await docker(options, "GET", `/volumes/${name}`);
  if (result.status !== 200) refuse();
  const volume = JSON.parse(result.data.toString("utf8"));
  const root = volume?.Mountpoint;
  if (
    volume?.Name !== name ||
    volume.Driver !== "local" ||
    volume.Scope !== "local" ||
    (volume.Options != null && !isDeepStrictEqual(volume.Options, {})) ||
    typeof root !== "string" ||
    !isAbsolute(root) ||
    normalize(root) !== root ||
    !root.endsWith(`/volumes/${name}/_data`)
  )
    refuse();
  return root;
}

/** The node's memory and CPUs as the Engine reports them (`/info`). */
async function engineNode(
  options: EngineProxyOptions,
): Promise<{ memTotal: unknown; ncpu: unknown }> {
  const result = await docker(options, "GET", "/info");
  if (result.status !== 200) throw new Error("The extension Engine guard could not read /info");
  const info = JSON.parse(result.data.toString("utf8")) as EngineInfo & {
    MemTotal?: unknown;
    NCPU?: unknown;
  };
  if (options.runtime === "runsc" && !supportsEngineRuntime(info, "runsc"))
    throw new Error(
      "The extension Engine guard requires runsc with --oci-seccomp and no SELinux labelling",
    );
  return { memTotal: info?.MemTotal, ncpu: info?.NCPU };
}

const INFO_FIELDS = [
  "OSType",
  "CgroupDriver",
  "CgroupVersion",
  "SecurityOptions",
  "CpuCfsQuota",
  "CpuCfsPeriod",
  "MemoryLimit",
  "SwapLimit",
  "PidsLimit",
] as const;

function writeCapacity(res: ServerResponse, kind: ExtensionEngineCapacityKind, limit: number) {
  res.writeHead(503, { "Content-Type": "application/json", Connection: "close" }).end(
    JSON.stringify({
      code: EXTENSION_ENGINE_CAPACITY_CODE,
      kind,
      limit,
      message: extensionEngineCapacityMessage(kind, limit),
    }),
  );
}

async function removeContainer(
  options: EngineProxyOptions,
  launching: ReadonlySet<string>,
  removing: Set<string>,
  vaults: EngineVaults,
  target: string,
  operation: "?force=true&v=true" | "?v=true",
  owner: string,
  res: ServerResponse,
) {
  const name = SANDBOX_NAME.test(target) ? target : (await inspect(options, target))?.name;
  if (!name) {
    res.writeHead(404).end();
    return;
  }
  if (launching.has(name) || removing.has(name)) {
    res.writeHead(409).end();
    return;
  }
  removing.add(name);
  try {
    // Inspect inside the lock so an old ID cannot authorize removal of a new name's vault.
    const found = await inspect(options, target);
    if (!found) {
      if (target === name) await vaults.remove(vaults.path(owner, name));
      res.writeHead(404).end();
      return;
    }
    const terminal = found.state === "exited" || found.state === "dead";
    if (operation === "?v=true" ? !terminal : found.owner !== owner) refuse();
    const removed = await docker(options, "DELETE", `/containers/${found.id}${operation}`);
    if (removed.status === 204 || removed.status === 404)
      await vaults.remove(vaults.path(found.owner, name));
    finish(res, removed);
  } finally {
    removing.delete(name);
  }
}

/** Share a single bounded inspection pass across launches refused by the node.
 * Only a confirmed container ID can prove absence. Never inspect or remove by a reused name. */
async function reconcileDeparted(
  options: EngineProxyOptions,
  node: Node,
  launching: Set<string>,
  removing: Set<string>,
) {
  const { vaults } = node;
  const admission = vaults.admission;
  process.stdout.write(
    `${JSON.stringify({ event: "sandbox_capacity_pressure", unended: admission.unended() })}\n`,
  );
  await Promise.allSettled(
    admission.departed(MAX_DEPARTED_INSPECTIONS).map(async ({ path, owner, id }) => {
      const name = basename(path);
      if (launching.has(name) || removing.has(name)) return;
      removing.add(name);
      try {
        const reply = await docker(
          options,
          "GET",
          `/containers/${id}/json`,
          undefined,
          MAX_RESPONSE,
          INSPECTION_TIMEOUT_MS,
        );
        if (reply.status !== 404) return;
        await vaults.remove(path);
        process.stdout.write(
          `${JSON.stringify({
            event: "sandbox_reservation_released",
            sandboxId: id,
            owner,
            reason: "session_ended_container_absent",
          })}\n`,
        );
      } finally {
        removing.delete(name);
      }
    }),
  );
}

async function dispatch(
  options: EngineProxyOptions,
  launching: Set<string>,
  removing: Set<string>,
  node: Node,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const { vaults, launches, capacity } = node;
  const owner = ownerHash(req);
  const path = requestPath(req);
  const method = req.method;
  const createPrefix = "/containers/create?name=";
  if (
    method === "POST" &&
    path.startsWith(createPrefix) &&
    SANDBOX_NAME.test(path.slice(createPrefix.length))
  ) {
    const name = path.slice(createPrefix.length);
    if (launching.has(name) || removing.has(name)) {
      res.writeHead(409).end();
      return;
    }
    const body = await launchBody(req, options.runtime);
    if (launching.has(name) || removing.has(name)) {
      res.writeHead(409).end();
      return;
    }
    const vault = vaults.path(owner, name);
    let admission = vaults.reserve(vault, owner, body.class);
    if (admission === "budget" || admission === "sandboxes") {
      node.reconciling ??= reconcileDeparted(options, node, launching, removing).finally(() => {
        delete node.reconciling;
      });
      await node.reconciling;
      if (res.destroyed) return;
      if (launching.has(name) || removing.has(name)) {
        res.writeHead(409).end();
        return;
      }
      admission = vaults.reserve(vault, owner, body.class);
    }
    if (admission === "held") {
      res.writeHead(409).end();
      return;
    }
    if (admission === "sandboxes") {
      writeCapacity(res, "sandboxes", capacity.maxSandboxes);
      return;
    }
    if (admission === "budget") {
      writeCapacity(res, "budget", capacity.budgetBytes);
      return;
    }
    // In the launch pipeline from here: a removal of the name waits for it (409).
    launching.add(name);
    const state = { createdVault: false, attempted: false };
    // the caller gave up (its request closed before the response): stop waiting, skip a launch
    // not yet created, and remove a container created after it left
    const gone = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await launches.acquire(owner, body.priority, gone.signal);
      if (gone.signal.aborted) return;
      if (!releaseSlot) {
        writeCapacity(res, "launches", capacity.maxLaunches);
        return;
      }
      try {
        const created = await launch(options, capacity, body, owner, name, state, gone.signal);
        vaults.admission.confirm(vault, created.id, body.incarnation);
        finish(res, created);
      } catch (error) {
        if (!(error instanceof Abandoned)) throw error;
      }
    } finally {
      try {
        if (!state.attempted) {
          if (state.createdVault) await vaults.remove(vault);
          else vaults.release(vault);
        }
      } finally {
        releaseSlot?.();
        launching.delete(name);
      }
    }
    return;
  }
  if (hasBody(req)) refuse();
  const session = /^\/capybara\/sessions\/([^/]+)$/.exec(path)?.[1];
  if (method === "DELETE" && session && OWNER_ID.test(session)) {
    vaults.admission.endSession(owner, session);
    res.writeHead(204).end();
    return;
  }
  if (method === "GET" && path === BUDGET_PATH) {
    const view = vaults.admission.view(owner, launches.stats());
    finish(res, { status: 200, data: Buffer.from(JSON.stringify(view)) });
    return;
  }
  if (method === "GET" && path === "/info") {
    const result = await docker(options, method, path);
    // Only a projected 200 response may carry Engine metadata, even on redirects.
    if (result.status !== 200)
      res.writeHead(result.status, { "Content-Type": "application/json" }).end();
    else {
      const info = JSON.parse(result.data.toString("utf8"));
      const data = Buffer.from(
        JSON.stringify({
          ...Object.fromEntries(INFO_FIELDS.map((key) => [key, info[key]])),
          ...(options.runtime === "runsc" && {
            ExtensionRuntime: "runsc",
            Runtimes: supportsEngineRuntime(info, "runsc")
              ? {
                  runsc: {
                    path: info.Runtimes.runsc.path,
                    runtimeArgs: info.Runtimes.runsc.runtimeArgs,
                  },
                }
              : {},
          }),
        }),
      );
      finish(res, { status: 200, data });
    }
    return;
  }
  if (method === "GET" && path === `/images/${encodeURIComponent(options.image)}/json`) {
    finish(res, await docker(options, method, path));
    return;
  }
  if (method === "GET" && path === `/containers/json?${LIST_QUERY}`) {
    finish(res, await listTerminal(options, path));
    return;
  }

  const match = /^\/containers\/([^/?]+)(\S*)$/.exec(path);
  const target = match?.[1];
  const operation = match?.[2];
  if (!target || (!CONTAINER_ID.test(target) && !SANDBOX_NAME.test(target))) refuse();
  const ownedDelete = method === "DELETE" && operation === "?force=true&v=true";
  const cleanTerminal = method === "DELETE" && CONTAINER_ID.test(target) && operation === "?v=true";
  if (!ownedDelete && !cleanTerminal) refuse();
  await removeContainer(options, launching, removing, vaults, target, operation, owner, res);
}

async function attach(
  options: EngineProxyOptions,
  req: IncomingMessage,
  client: Duplex,
  head: Buffer,
) {
  const owner = ownerHash(req);
  const path = requestPath(req);
  const match = /^\/containers\/([a-f0-9]{64})\/attach\?(.*)$/.exec(path);
  const id = match?.[1];
  if (
    req.method !== "POST" ||
    hasBody(req) ||
    !id ||
    match?.[2] !== ATTACH_QUERY ||
    req.headers.upgrade?.toLowerCase() !== "tcp"
  )
    refuse();
  const found = await inspect(options, id);
  if (!found || found.owner !== owner) refuse();
  if (client.destroyed) return;
  const upstream = request({
    socketPath: options.socket,
    path: `${EXTENSION_ENGINE_API}/containers/${found.id}/attach?${ATTACH_QUERY}`,
    method: "POST",
    agent: false,
    headers: { Connection: "Upgrade", Upgrade: "tcp" },
  });
  const fail = () =>
    client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  client.once("close", () => upstream.destroy());
  upstream.on("error", fail);
  upstream.setTimeout(EXTENSION_ENGINE_REQUEST_TIMEOUT_MS, () =>
    upstream.destroy(new Error("Engine attach timed out")),
  );
  upstream.once("response", (res) => {
    res.destroy();
    fail();
  });
  upstream.once("upgrade", (res, stream, initial) => {
    if (
      client.destroyed ||
      res.statusCode !== 101 ||
      res.headers.upgrade?.toLowerCase() !== "tcp"
    ) {
      stream.destroy();
      fail();
      return;
    }
    stream.setTimeout(0);
    stream.on("error", () => client.destroy());
    stream.once("close", () => client.end());
    client.once("close", () => stream.destroy());
    client.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    if (initial.length) client.write(initial);
    if (head.length) stream.write(head);
    client.pipe(stream).pipe(client);
  });
  upstream.end();
}

/**
 * The guard: a restricted Engine API for kernels on this node. Its capacity comes from the node
 * (`/info` and `options.env`, see `guardCapacity`) unless `options.capacity` is given.
 */
export async function createEngineProxy(options: EngineProxyOptions) {
  if (
    (options.runtime !== undefined &&
      options.runtime !== "userns" &&
      options.runtime !== "runsc") ||
    !SHA256.test(options.image) ||
    ![options.socket, options.stateDirectory].every((path) => isAbsolute(path) && path !== "/")
  )
    throw new Error("Invalid Engine proxy settings");
  // A fixed capacity skips sizing, never runtime validation.
  if (options.capacity && options.runtime === "runsc") await engineNode(options);
  const capacity = options.capacity ?? guardCapacity(options.env ?? {}, await engineNode(options));
  await bindRoot(options);
  const admission = new SandboxAdmission(capacity, options.now);
  const node: Node = {
    vaults: new EngineVaults(options.stateDirectory, admission),
    launches: new LaunchScheduler(
      capacity.maxLaunches,
      options.timers,
      undefined,
      () => admission.liveOwners().length,
    ),
    capacity,
  };
  await node.vaults.recover(await startupInventory(options));
  const launching = new Set<string>();
  const removing = new Set<string>();
  const server = createServer(
    { requestTimeout: EXTENSION_ENGINE_REQUEST_TIMEOUT_MS, maxHeaderSize: 4096 },
    (req, res) => {
      void dispatch(options, launching, removing, node, req, res).catch((error: unknown) => {
        if (!res.headersSent)
          res.writeHead(error instanceof Refused ? 403 : 502, { Connection: "close" }).end();
      });
    },
  );
  server.maxRequestsPerSocket = 1;
  server.on("upgrade", (req, stream, head) => {
    stream.on("error", () => stream.destroy());
    void attach(options, req, stream, head).catch(() => {
      stream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });
  });
  return server;
}
