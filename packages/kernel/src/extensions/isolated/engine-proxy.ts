import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { isAbsolute, relative, sep } from "node:path";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import {
  ATTACH_QUERY,
  CONTAINER_ID,
  EXTENSION_ENGINE_API,
  EXTENSION_ENGINE_OWNER_HEADER,
  extensionContainerOptions,
  OWNER_ID,
  OWNER_LABEL,
  POSTGRES_SOCKET,
  PROXY_OWNER_LABEL,
  SANDBOX_LABEL,
  SANDBOX_NAME,
  SANDBOX_PACKAGE_ROOT,
  SANDBOX_POSTGRES_DIR,
  SHA256,
  sandboxBind,
} from "./engine-policy.js";

const MAX_BODY = 16 * 1024;
const MAX_RESPONSE = 256 * 1024;
const ENGINE_TIMEOUT_MS = 10_000;
const LIST_QUERY = new URLSearchParams({
  all: "true",
  filters: JSON.stringify({ label: [`${SANDBOX_LABEL}=1`], status: ["exited", "dead"] }),
}).toString();

export interface EngineProxyOptions {
  socket: string;
  image: string;
  packageDirectory: string;
  laneDirectory: string;
}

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

async function bindPath(root: string, source: unknown, kind: "directory" | "socket") {
  if (typeof source !== "string" || !isAbsolute(source)) refuse();
  const offset = relative(root, source);
  if (!offset || offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) refuse();
  try {
    if ((await realpath(source)) !== source) refuse();
    const file = await lstat(source);
    if (kind === "directory" ? !file.isDirectory() : !file.isSocket()) refuse();
  } catch {
    refuse();
  }
  return { source, offset };
}

type ContainerOptions = ReturnType<typeof extensionContainerOptions>;

async function createBody(req: IncomingMessage, options: EngineProxyOptions, owner: string) {
  if (req.headers["content-type"] !== "application/json") refuse();
  let raw: ContainerOptions;
  try {
    raw = JSON.parse((await bodyBytes(req, MAX_BODY)).toString("utf8"));
  } catch {
    refuse();
  }
  const mounts = raw?.HostConfig?.Mounts;
  const incarnation = raw?.Labels?.[OWNER_LABEL];
  if (
    typeof incarnation !== "string" ||
    !OWNER_ID.test(incarnation) ||
    !Array.isArray(mounts) ||
    (mounts.length !== 1 && mounts.length !== 2)
  )
    refuse();

  const pkg = await bindPath(options.packageDirectory, mounts[0]?.Source, "directory");
  const allowed = [sandboxBind(pkg.source, SANDBOX_PACKAGE_ROOT)];
  if (mounts.length === 2) {
    const lane = await bindPath(options.laneDirectory, mounts[1]?.Source, "socket");
    const [directory, name, ...extra] = lane.offset.split(sep);
    if (
      !directory?.startsWith(".pg-") ||
      !name ||
      extra.length ||
      !POSTGRES_SOCKET.test(name) ||
      Number(name.slice(9)) > 65535
    )
      refuse();
    allowed.push(sandboxBind(lane.source, `${SANDBOX_POSTGRES_DIR}/${name}`));
  }
  const expected = extensionContainerOptions(options.image, allowed, incarnation);
  if (!isDeepStrictEqual(raw, expected)) refuse();
  // Forward a fresh object with a kernel-incarnation capability, never the supplied Docker JSON.
  return {
    ...expected,
    Labels: { ...expected.Labels, [PROXY_OWNER_LABEL]: owner },
  };
}

interface Inspect {
  Id?: string;
  Name?: string;
  Image?: string;
  Config?: { Labels?: Record<string, string> };
  State?: { Status?: string };
}

function docker(options: EngineProxyOptions, method: string, path: string, json?: object) {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  return new Promise<{ status: number; data: Buffer }>((resolve, reject) => {
    const req = request(
      {
        socketPath: options.socket,
        path: `${EXTENSION_ENGINE_API}${path}`,
        method,
        agent: false,
        signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
        ...(body && {
          headers: { "Content-Type": "application/json", "Content-Length": body.length },
        }),
      },
      async (res) => {
        try {
          const status = res.statusCode ?? 502;
          resolve({ status, data: await bodyBytes(res, MAX_RESPONSE) });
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
    !CONTAINER_ID.test(labels[PROXY_OWNER_LABEL] ?? "")
  )
    refuse();
  return { id: found.Id, owner: labels[PROXY_OWNER_LABEL], state: found.State?.Status };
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
  const response = await docker(options, "GET", path);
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
  return { status: response.status, data: Buffer.from(JSON.stringify(matching)) };
}

async function dispatch(options: EngineProxyOptions, req: IncomingMessage, res: ServerResponse) {
  const owner = ownerHash(req);
  const path = requestPath(req);
  const method = req.method;
  const createPrefix = "/containers/create?name=";
  if (
    method === "POST" &&
    path.startsWith(createPrefix) &&
    SANDBOX_NAME.test(path.slice(createPrefix.length))
  ) {
    finish(res, await docker(options, method, path, await createBody(req, options, owner)));
    return;
  }
  if (hasBody(req)) refuse();
  if (
    method === "GET" &&
    ["/info", `/images/${encodeURIComponent(options.image)}/json`].includes(path)
  ) {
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
  const ownedAction =
    method === "POST" &&
    CONTAINER_ID.test(target) &&
    (operation === "/start" || operation === "/wait?condition=not-running");
  const ownedDelete = method === "DELETE" && operation === "?force=true&v=true";
  const cleanTerminal = method === "DELETE" && CONTAINER_ID.test(target) && operation === "?v=true";
  if (!ownedAction && !ownedDelete && !cleanTerminal) refuse();
  const found = await inspect(options, target);
  if (!found) {
    res.writeHead(404).end();
    return;
  }
  if (cleanTerminal ? found.state !== "exited" && found.state !== "dead" : found.owner !== owner)
    refuse();
  finish(res, await docker(options, method, `/containers/${found.id}${operation}`));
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
  upstream.once("error", fail);
  upstream.setTimeout(ENGINE_TIMEOUT_MS, () =>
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
    stream.once("error", () => client.destroy());
    stream.once("close", () => client.end());
    client.once("close", () => stream.destroy());
    client.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    if (initial.length) client.write(initial);
    if (head.length) stream.write(head);
    client.pipe(stream).pipe(client);
  });
  upstream.end();
}

export function createEngineProxy(options: EngineProxyOptions) {
  if (
    !SHA256.test(options.image) ||
    ![options.socket, options.packageDirectory, options.laneDirectory].every(
      (path) => isAbsolute(path) && path !== "/",
    )
  )
    throw new Error("Invalid Engine proxy settings");
  const server = createServer(
    { requestTimeout: ENGINE_TIMEOUT_MS, maxHeaderSize: 4096 },
    (req, res) => {
      void dispatch(options, req, res).catch((error: unknown) => {
        res.writeHead(error instanceof Refused ? 403 : 502, { Connection: "close" }).end();
      });
    },
  );
  server.on("upgrade", (req, stream, head) => {
    stream.on("error", () => stream.destroy());
    void attach(options, req, stream, head).catch(() => {
      stream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });
  });
  return server;
}
