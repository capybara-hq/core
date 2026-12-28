import { once } from "node:events";
import { type IncomingMessage, type ServerResponse, STATUS_CODES } from "node:http";
import type { Socket } from "node:net";
import { CALLER_HEADER } from "./caller.js";
import {
  ByteReader,
  bodyChunks,
  type EngineConnection,
  MAX_JSON_RESPONSE,
  readResponseHead,
  requestHead,
} from "./engine-wire.js";
import { checkBody, type GuardPolicyConfig, MAX_REQUEST_BODY, strictBody } from "./guard-policy.js";
import { type GuardReason, GuardRefusal, refuse } from "./reasons.js";
import { matchRoute } from "./routes.js";
import { isStrictObject } from "./strict-json.js";

/** The header HAProxy sets to name the calling replica; stripped before forwarding. */
export const SOURCE_HEADER = "x-capybara-src";
/** An upgrade's body must arrive within this; node's parser no longer times it. */
export const UPGRADE_BODY_DEADLINE_MS = 10_000;
/** A tunnel's whole life, as HAProxy's tunnel timeout (spec §2.7: 120 s). */
export const TUNNEL_LIFETIME_MS = 120_000;

export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "host",
  "content-length",
  "expect",
  SOURCE_HEADER,
  CALLER_HEADER,
]);

export function refusalBody(reason: GuardReason) {
  return JSON.stringify({ code: "device_engine_guard", reason });
}

export function forwardedHeaders(req: IncomingMessage): [string, string][] {
  const named = new Set(
    (req.headers.connection ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i] as string;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || named.has(lower)) continue;
    out.push([name, req.rawHeaders[i + 1] as string]);
  }
  return out;
}

export async function requestBody(req: IncomingMessage): Promise<Buffer> {
  const length = req.headers["content-length"];
  if (
    req.headers["transfer-encoding"] !== undefined ||
    (length !== undefined && (!/^[0-9]{1,6}$/.test(length) || Number(length) > MAX_REQUEST_BODY))
  )
    refuse("body_invalid");
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_REQUEST_BODY) refuse("body_invalid");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

export async function forwardRequest(
  engine: EngineConnection,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
  policy: GuardPolicyConfig,
  onCloseDelimited: () => void,
) {
  const method = req.method ?? "";
  await checkBody(engine, matchRoute(method, req.url ?? ""), body, policy);
  if (engine.reader.buffered > 0) refuse("engine_response_invalid");
  const headers = forwardedHeaders(req);
  if (body.length > 0 || method === "POST") headers.push(["Content-Length", String(body.length)]);
  engine.socket.write(requestHead(method, req.url ?? "", headers));
  if (body.length) engine.socket.write(body);
  const head = await readResponseHead(engine.reader);
  if (head.framing.kind === "upgrade") refuse("engine_response_invalid");
  res.statusCode = head.status;
  const grouped = new Map<string, string[]>();
  for (const [name, value] of head.rawHeaders) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    grouped.set(name, [...(grouped.get(name) ?? []), value]);
  }
  for (const [name, values] of grouped)
    res.setHeader(name, values.length === 1 ? (values[0] as string) : values);
  if (head.framing.kind === "length") res.setHeader("Content-Length", head.framing.length);
  if (head.framing.kind === "none") res.setHeader("Content-Length", 0);
  // A close-delimited body ends the Engine connection, so the guard connection ends with it.
  // Nothing more is forwarded on it; the body runs to the Engine's EOF.
  if (head.framing.kind === "close") {
    res.setHeader("Connection", "close");
    onCloseDelimited();
  }
  for await (const chunk of bodyChunks(engine.reader, head.framing)) {
    if (res.destroyed) refuse("engine_closed");
    if (!res.write(chunk)) await Promise.race([once(res, "drain"), once(res, "close")]);
  }
  res.end();
}

async function readUpgradeBody(clientReader: ByteReader, length: number): Promise<Buffer> {
  let bodyTimer: NodeJS.Timeout | undefined;
  return Promise.race([
    clientReader.readExact(length),
    new Promise<never>((_, reject) => {
      bodyTimer = setTimeout(
        () => reject(new GuardRefusal("body_timeout")),
        UPGRADE_BODY_DEADLINE_MS,
      );
    }),
  ]).finally(() => clearTimeout(bodyTimer));
}

async function relayNonUpgradeAnswer(
  client: Socket,
  engine: EngineConnection,
  answer: Awaited<ReturnType<typeof readResponseHead>>,
) {
  const parts: Buffer[] = [];
  for await (const chunk of bodyChunks(engine.reader, answer.framing, MAX_JSON_RESPONSE))
    parts.push(chunk);
  const relayed = Buffer.concat(parts);
  const kept = answer.rawHeaders
    .filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase()))
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
  client.end(
    Buffer.concat([
      Buffer.from(
        `HTTP/1.1 ${answer.status} ${STATUS_CODES[answer.status] ?? "Status"}\r\n${kept}Content-Length: ${relayed.length}\r\nConnection: close\r\n\r\n`,
        "latin1",
      ),
      relayed,
    ]),
  );
}

export async function forwardUpgrade(
  client: Socket,
  engine: EngineConnection,
  req: IncomingMessage,
  head: Buffer,
  callbacks: {
    onTunnel: () => void;
    onTerminate: () => void;
    report: (reason: GuardReason) => void;
  },
) {
  const url = req.url ?? "";
  const { kind } = matchRoute(req.method ?? "", url);
  const length = req.headers["content-length"] ?? "0";
  if (
    kind !== "exec-start" ||
    req.headers.upgrade?.toLowerCase() !== "tcp" ||
    req.headers["transfer-encoding"] !== undefined ||
    !/^[0-9]{1,6}$/.test(length) ||
    Number(length) > MAX_REQUEST_BODY
  )
    refuse("request_refused");
  if (head.length) client.unshift(head);
  const clientReader = new ByteReader(client);
  const body = await readUpgradeBody(clientReader, Number(length));
  if (!isStrictObject(strictBody(body))) refuse("body_invalid");
  if (engine.reader.buffered > 0) refuse("engine_response_invalid");
  const headers = forwardedHeaders(req);
  headers.push(["Connection", "Upgrade"], ["Upgrade", "tcp"], ["Content-Length", length]);
  engine.socket.write(requestHead("POST", url, headers));
  if (body.length) engine.socket.write(body);
  const answer = await readResponseHead(engine.reader);
  if (answer.framing.kind !== "upgrade") {
    await relayNonUpgradeAnswer(client, engine, answer);
    callbacks.onTerminate();
    return;
  }
  const lines = answer.rawHeaders.map(([name, value]) => `${name}: ${value}\r\n`).join("");
  callbacks.onTunnel();
  const fromEngine = engine.reader.detach();
  const fromClient = clientReader.detach();
  client.write(`HTTP/1.1 101 ${STATUS_CODES[101]}\r\n${lines}\r\n`, "latin1");
  if (fromEngine.length) client.write(fromEngine);
  if (fromClient.length) engine.socket.write(fromClient);
  // The tunnel ends after its lifetime whatever flows; the kernel's calls take at most 60 s.
  const lifetime = setTimeout(() => {
    callbacks.report("tunnel_expired");
    client.destroy();
    engine.socket.destroy();
  }, TUNNEL_LIFETIME_MS);
  engine.socket.once("close", () => client.destroy());
  client.once("close", () => {
    clearTimeout(lifetime);
    engine.socket.destroy();
  });
  engine.socket.pipe(client);
  client.pipe(engine.socket);
  client.resume();
  engine.socket.resume();
}
