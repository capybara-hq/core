import { Agent, type IncomingMessage, request } from "node:http";
import type { Socket } from "node:net";
import { SaxesParser } from "saxes";
import type { storageCreateRoute } from "../ctx/net.js";
import { urlPort } from "./safe-fetch.js";
import { MultipartCreateFailure } from "./storage-code.js";
import { dialChecked } from "./upgrade.js";

const LIMIT = 16 * 1024;
const IDLE = 70_000;
const root = "InitiateMultipartUploadResult";
const xmlns = "http://s3.amazonaws.com/doc/2006-03-01/";
function refuse(): never {
  throw new Error("Multipart exchange refused");
}
function encode(value: string) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function parseFields(bytes: Buffer, expectedRoot: string) {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  let field = "";
  let namespace = "";
  const fields = new Map<string, string>();
  parser.on("error", refuse);
  parser.on("doctype", refuse);
  parser.on("processinginstruction", refuse);
  parser.on("xmldecl", (d) => {
    if (d.encoding && !/^utf-?8$/i.test(d.encoding)) refuse();
  });
  parser.on("opentag", (tag) => {
    depth++;
    if (depth === 1) {
      if (tag.name !== expectedRoot || (tag.uri && tag.uri !== xmlns)) refuse();
      namespace = tag.uri;
    } else {
      if (depth !== 2 || tag.prefix || tag.uri !== namespace || fields.has(tag.name)) refuse();
      field = tag.name;
      fields.set(field, "");
    }
  });
  const append = (s: string) => {
    if (depth === 2) fields.set(field, fields.get(field) + s);
    else if (s.trim()) refuse();
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    depth--;
  });
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
  return fields;
}

/** Only the original signed path and ID can identify the upload. No response-selected URL. */
function parseCreate(bytes: Buffer, bucket: string, key: string) {
  const fields = parseFields(bytes, root);
  const id = fields.get("UploadId");
  if (
    !id?.trim() ||
    Buffer.byteLength(id) > 1024 ||
    /\p{Cc}/u.test(id) ||
    (fields.has("Bucket") && fields.get("Bucket") !== bucket) ||
    (fields.has("Key") && fields.get("Key") !== key)
  )
    return refuse();
  return id;
}

type Method = "POST" | "DELETE";
export interface ExchangeGuard {
  readonly alias: string | null;
  readonly signal: AbortSignal;
  before(method: Method, checkSocket: () => void): Promise<void>;
  ready(method: Method): void;
  read(): Promise<void>;
  event(
    phase: "connect" | "create" | "delete" | "response",
    detail?: { http11: boolean; keepAliveSeconds: number | null },
  ): void;
}

type Route = Awaited<ReturnType<typeof storageCreateRoute>>;

/** One non-replaceable H1 socket for a signed Create and its bound abort. No reference is passed to a provider. */
export class MultipartExchange {
  private readonly agent = new Agent({
    keepAlive: true,
    maxSockets: 1,
    maxFreeSockets: 1,
    timeout: IDLE,
  });
  private socket?: Socket;
  private route?: Route;

  private spent = false;
  private closed = false;
  private id?: string;
  private location?: string;
  private idle?: NodeJS.Timeout;
  private idleUntil = Number.POSITIVE_INFINITY;
  private disconnected = false;
  private readonly stop = () => this.close();
  private readonly disconnect = () => {
    if (this.closed) return;
    this.disconnected = true;
    this.socket?.destroy();
  };
  get lost() {
    if (
      !this.disconnected &&
      (performance.now() >= this.idleUntil || this.socket?.destroyed || this.socket?.readableEnded)
    )
      this.disconnect();
    return this.disconnected;
  }
  private status = 0;
  get httpStatus() {
    return this.status;
  }
  get uploadId() {
    return this.id;
  }
  constructor(
    private readonly authorize: (url: string, headers: Headers) => Promise<Route>,
    private readonly bucket: string,
    private readonly key: string,
    private readonly base: URL,
    private readonly forcePathStyle: boolean,
    private readonly guard: ExchangeGuard,
  ) {
    this.guard.signal.addEventListener("abort", this.stop, { once: true });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.guard.signal.removeEventListener("abort", this.stop);
    clearTimeout(this.idle);
    this.socket?.destroy();
    this.agent.destroy();
  }
  private check(socket: Socket, create: boolean) {
    this.guard.signal.throwIfAborted();
    this.route?.current(create);
    if (
      this.closed ||
      this.lost ||
      this.socket !== socket ||
      socket.destroyed ||
      !socket.readable ||
      !socket.writable ||
      socket.writableNeedDrain
    ) {
      refuse();
    }
  }
  private validateSendRequest(
    raw: string,
    url: URL,
    init: RequestInit | undefined,
    create: boolean,
    method: string,
    headers: Headers,
  ): void {
    const path = `/${this.key.split("/").map(encode).join("/")}`;
    const virtual =
      !this.forcePathStyle &&
      url.protocol === this.base.protocol &&
      url.host === `${this.bucket}.${this.base.host}`;
    if (!virtual && url.origin !== this.base.origin) refuse();
    const prefix = virtual ? "" : `/${this.bucket}`;
    const query = create
      ? "?uploads="
      : `?uploadId=${encode(this.id ?? "")}&x-id=AbortMultipartUpload`;
    if (
      this.closed ||
      init?.method !== method ||
      init.body != null ||
      url.href !== raw ||
      url.pathname !== prefix + path ||
      url.search !== query ||
      headers.get("host") !== url.host ||
      !headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ") ||
      headers.has("transfer-encoding") ||
      headers.has("connection") ||
      headers.has("expect") ||
      (headers.has("content-length") && headers.get("content-length") !== "0")
    ) {
      refuse();
    }
  }

  private async prepareConnection(
    raw: string,
    location: string,
    headers: Headers,
    create: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (!create) {
      if (this.spent || this.location !== location || !this.route) return refuse();
      this.spent = true;
      await this.route.recheck(raw, headers, signal);
      return;
    }
    if (this.location) return refuse();
    this.location = location;
    const route = await this.authorize(raw, headers);
    this.route = route;
    const { checked, resolution } = route;
    this.guard.ready("POST");
    this.guard.event("connect");
    const socket = await dialChecked(
      checked,
      resolution ? { testResolution: resolution } : {},
      signal,
      10_000,
    );
    if (this.closed || signal.aborted) {
      socket.destroy();
      return refuse();
    }
    const { route: pin, target } = checked;
    if (
      !socket.remoteAddress ||
      !socket.remotePort ||
      (!pin.proxyUrl &&
        (!pin.ips.includes(socket.remoteAddress) ||
          socket.remotePort !== (pin.port ?? urlPort(target))))
    ) {
      socket.destroy();
      return refuse();
    }
    this.socket = socket;
    socket
      .once("close", this.disconnect)
      .once("end", this.disconnect)
      .once("error", this.disconnect);
    // A second connector call cannot replace the admitted socket.
    let attached = false;
    this.agent.createConnection = () => {
      if (attached) return refuse();
      attached = true;
      return socket;
    };
  }

  private dispatchOnSocket(
    url: URL,
    method: Method,
    headers: Headers,
    create: boolean,
    socket: Socket,
  ): Promise<{ response: IncomingMessage; receivedAt: number }> {
    return new Promise((resolve, reject) => {
      let submitted = false;
      const req = request(
        {
          agent: this.agent,
          host: url.hostname,
          port: urlPort(url),
          method,
          path: url.pathname + url.search,
          headers: { ...Object.fromEntries(headers), "content-length": "0" },
          maxHeaderSize: LIMIT,
        },
        (response) => {
          if (!submitted) {
            response.destroy();
            reject(new Error("Early storage response"));
            return;
          }
          resolve({ response, receivedAt: performance.now() });
        },
      );
      req.once("error", reject);
      req.once("upgrade", () => {
        socket.destroy();
        reject(new Error("Storage upgrade refused"));
      });
      req.once("socket", (assigned) => {
        const submit = async () => {
          if (assigned !== socket || (!create && !req.reusedSocket)) return refuse();
          this.check(socket, create);
          await this.guard.before(method, () => this.check(socket, create));
          this.check(socket, create);
          this.guard.ready(method);
          this.check(socket, create);
          if (req.socket !== socket || req.destroyed) return refuse();
          clearTimeout(this.idle);
          this.idleUntil = Number.POSITIVE_INFINITY;
          submitted = true;
          req.end();
          this.guard.event(create ? "create" : "delete");
        };
        void submit().catch((error) => {
          req.destroy();
          reject(error);
        });
      });
    });
  }

  private async readResponseBytes(
    response: IncomingMessage,
    serviceFailure: boolean,
    code: number,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      await this.guard.read();
      length += chunk.length;
      if (length > LIMIT) {
        if (serviceFailure) throw new MultipartCreateFailure(code, "");
        return refuse();
      }
      chunks.push(chunk);
    }
    await this.guard.read();
    if (!response.complete || this.closed) return refuse();
    return Buffer.concat(chunks);
  }

  private finishCreate(
    bytes: Buffer,
    deadline: number,
    response: IncomingMessage,
    keepAlive: string | string[] | undefined,
    keepAliveSeconds: number | null,
  ): void {
    this.id = parseCreate(bytes, this.bucket, this.key);
    // Only reuse expires. Preserve a successful Create even if the response
    // consumed the entire peer window or the socket disappeared meanwhile.
    this.idleUntil = deadline;
    const remaining = deadline - performance.now();
    if (
      this.disconnected ||
      remaining <= 0 ||
      response.headers.connection?.toLowerCase() === "close" ||
      (keepAlive !== undefined && !keepAliveSeconds)
    )
      this.disconnect();
    else this.idle = setTimeout(this.disconnect, Math.ceil(remaining));
  }

  async send(raw: string, init?: RequestInit): Promise<Response> {
    const url = new URL(raw);
    const create = !this.id;
    const method = create ? "POST" : "DELETE";
    const headers = new Headers(init?.headers);
    this.validateSendRequest(raw, url, init, create, method, headers);
    const { signal } = this.guard;
    signal.throwIfAborted();
    await this.prepareConnection(raw, url.origin + url.pathname, headers, create, signal);
    const socket = this.socket;
    if (!socket) return refuse();
    this.check(socket, create);
    const { response, receivedAt } = await this.dispatchOnSocket(
      url,
      method,
      headers,
      create,
      socket,
    );
    const code = response.statusCode ?? 0;
    if (!create && code >= 100 && code <= 599) this.status = code;
    const keepAlive = response.headers["keep-alive"];
    const keepAliveSeconds = parseKeepAliveSeconds(keepAlive);
    const deadline = receivedAt + Math.min(IDLE, (keepAliveSeconds ?? 70) * 1000);
    await this.guard.read();
    const http11 = response.httpVersion === "1.1";
    if (create) this.guard.event("response", { http11, keepAliveSeconds });
    const serviceFailure = create && http11 && code >= 400 && code <= 599;
    if (
      !http11 ||
      (!serviceFailure && code !== (create ? 200 : 204)) ||
      Number(response.headers["content-length"]) > LIMIT ||
      (response.headers["content-encoding"] ?? "identity") !== "identity"
    ) {
      response.destroy();
      if (serviceFailure) throw new MultipartCreateFailure(code, "");
      return refuse();
    }
    const bytes = await this.readResponseBytes(response, serviceFailure, code);
    if (serviceFailure) throwMultipartCreateFailure(code, bytes);
    if (create) this.finishCreate(bytes, deadline, response, keepAlive, keepAliveSeconds);
    return new Response(create ? new Uint8Array(bytes) : null, {
      status: code,
      headers: { "content-type": "application/xml" },
    });
  }
}

function parseKeepAliveSeconds(keepAlive: string | string[] | undefined): number | null {
  const seconds =
    typeof keepAlive === "string"
      ? keepAlive.match(/(?:^|,)\s*timeout=(\d+)(?:\s*,|$)/i)?.[1]
      : undefined;
  return seconds === undefined || !Number.isSafeInteger(Number(seconds)) ? null : Number(seconds);
}

function throwMultipartCreateFailure(code: number, bytes: Buffer): never {
  let serviceCode = "";
  try {
    serviceCode = parseFields(bytes, "Error").get("Code") ?? "";
  } catch {
    // Malformed or non-XML errors retain only their HTTP status.
  }
  throw new MultipartCreateFailure(code, serviceCode);
}
