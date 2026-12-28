import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { type Logger, NetDeniedError } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  createExtensionNet,
  type ExtensionNetServices,
  type KernelExtensionNet,
  type PrivateEndpointRefusal,
} from "../../ctx/net.js";
import { cleanupFields } from "../../ctx/secrets.js";
import { type E2bEndpointConfig, e2bEndpointConfig } from "../../extensions/isolated/e2b-config.js";
import { linkSignals } from "../../linked-signal.js";
import { agentResult, decodeAgentBytes } from "./e2b-agent.js";

/** The route's endpoint digest (§3.1): sha256 over the length-prefixed API origin and domain. */
export function e2bEndpointDigest(apiOrigin: string, domain: string): Buffer {
  return createHash("sha256").update(cleanupFields(apiOrigin, domain)).digest();
}

/** The plugin whose grant the kernel's E2B requests are made under (spec §3.1, N7). */
export const E2B_PLUGIN = "device-e2b";
/** The only `net.privateEndpoints` alias that admits a self-hosted E2B on a private address. */
export const E2B_PRIVATE_ENDPOINT_ALIAS = "e2b";

/**
 * Why the endpoint refused, with no URL, key or token in it:
 * - `endpoint`: the configured `apiUrl` and `domain` are missing, invalid or not the route's pin;
 * - `wire`: the request is not one the transport may make;
 * - `redirect`: E2B answered with a redirect, which is never followed;
 * - `status`: E2B answered with an error status.
 */
export type E2bEndpointRefusal = "endpoint" | "wire" | "redirect" | "status";

export class E2bEndpointError extends Error {
  constructor(
    readonly reason: E2bEndpointRefusal,
    readonly status?: number,
    /** A `status` answer in E2B's own error format (`{ code, message }`, the same code). */
    readonly e2bFormat = false,
    /** Whether the request may have reached E2B: only a refusal before the send is false. */
    readonly sent = reason === "status" || reason === "redirect",
  ) {
    super(`The E2B endpoint refused the request (${reason})`);
    this.name = "E2bEndpointError";
  }
}

export type E2bReply = { status: number; body: unknown; nextToken?: string };

const snapshot = Symbol("E2bEndpoint.snapshot");
const forCleanup = Symbol("E2bEndpoint.forCleanup");
const forEnvd = Symbol("E2bEndpoint.forEnvd");
type EndpointNet = Pick<KernelExtensionNet, "fetch"> & {
  [snapshot]?: (apiOrigin: string, pin: Uint8Array) => Promise<string | null>;
  [forCleanup]?: (pin: Uint8Array, policy: string | null) => EndpointNet;
  [forEnvd]?: (apiOrigin: string, origin: string) => Pick<KernelExtensionNet, "fetch">;
};

export interface E2bEndpointSources {
  /** `device-e2b`'s platform deployment config (stored and startup, unvalidated), if any. */
  config(): Promise<unknown>;
  /** The kernel's net under `device-e2b`'s live decisions ({@link e2bEndpointNet}). */
  net: EndpointNet;
}

/** A private-endpoint decision for `device-e2b`, read live (5 s fail-closed epoch). */
export type E2bPrivateDecision = (
  alias: string,
) => Promise<
  { allowed: true; signal?: AbortSignal } | { allowed: false; reason: PrivateEndpointRefusal }
>;

/**
 * The net the kernel sends E2B requests through, keyed to `device-e2b` and outside any org:
 * public addresses only, unless the `e2b` alias lists `device-e2b` and its decision stands. No
 * redirects are followed and nothing goes through the isolation Engine API.
 */
export function e2bEndpointNet(
  services: ExtensionNetServices & { log: Pick<Logger, "warn"> },
  decision: E2bPrivateDecision,
  signal: AbortSignal,
): EndpointNet {
  // Scope the saved decision to a cleanup fetch. Never substitute it for the
  // live decision on a work request, even when the two share a connection pool.
  const cleanup = new AsyncLocalStorage<{ pin: Uint8Array; policy: string | null }>();
  function policy(apiOrigin: string, pin: Uint8Array) {
    const alias = services.config.get().net.privateEndpoints?.e2b;
    if (!alias || new URL(alias.origin).origin !== apiOrigin || !alias.plugins.includes(E2B_PLUGIN))
      return null;
    return createHash("sha256").update(pin).update(JSON.stringify(alias)).digest("hex");
  }
  const make = (config: ExtensionNetServices["config"]) =>
    createExtensionNet({
      ...services,
      config,
      plugin: E2B_PLUGIN,
      isolated: true,
      reuseConnections: true,
      signal,
      privateEndpointDeclared: (alias) => alias === E2B_PRIVATE_ENDPOINT_ALIAS,
      privateEndpointGranted: async (alias) => {
        if (alias !== E2B_PRIVATE_ENDPOINT_ALIAS) return { allowed: false, reason: "ungranted" };
        const saved = cleanup.getStore();
        if (!saved) return decision(alias);
        const origin = services.config.get().net.privateEndpoints?.e2b?.origin;
        if (!origin || !saved.policy || saved.policy !== policy(new URL(origin).origin, saved.pin))
          return { allowed: false, reason: "ungranted" };
        return { allowed: true };
      },
    });
  // One bounded pool per net. The pool keys by origin and authorization and reaps
  // idle clients. Scope only the validated alias substitution to this fetch.
  const envd = new AsyncLocalStorage<{ apiOrigin: string; origin: string }>();
  const shared = make({
    get: () => {
      const cfg = services.config.get();
      const target = envd.getStore();
      if (!target) return cfg;
      const alias = cfg.net.privateEndpoints?.e2b;
      const privateEndpoints =
        alias && new URL(alias.origin).origin === target.apiOrigin
          ? { e2b: { ...alias, origin: target.origin } }
          : {};
      return { ...cfg, net: { ...cfg.net, privateEndpoints } };
    },
  });
  return {
    fetch: shared.fetch,
    [snapshot]: async (apiOrigin, pin) => {
      const captured = policy(apiOrigin, pin);
      if (!captured) return null;
      const grant = await decision(E2B_PRIVATE_ENDPOINT_ALIAS);
      if (!grant.allowed || grant.signal?.aborted || captured !== policy(apiOrigin, pin))
        throw new E2bEndpointError("endpoint");
      return captured;
    },
    [forCleanup]: (pin, policy) => ({
      fetch: (...args) => cleanup.run({ pin, policy }, () => shared.fetch(...args)),
      [forEnvd]: (apiOrigin, origin) => ({
        fetch: (...args) =>
          cleanup.run({ pin, policy }, () =>
            envd.run({ apiOrigin, origin }, () => shared.fetch(...args)),
          ),
      }),
    }),
    [forEnvd]: (apiOrigin, origin) => ({
      fetch: (...args) => envd.run({ apiOrigin, origin }, () => shared.fetch(...args)),
    }),
  };
}

/** The longest any single E2B request may run (the #2343 ruling on lease-less replicas). */
export const E2B_REQUEST_MAX_MS = 15_000;
const SANDBOX = /^[a-z0-9]{1,56}$/;
const ENVD_PORT = 49983;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const CONTENT_TYPES = ["application/json", "application/connect+json", "multipart/form-data"];
const segment = /^(?!\.{1,2}$)[A-Za-z0-9._~-]+$/;
const wire = z.strictObject({
  origin: z.string(),
  method: z.enum(["GET", "POST", "PUT", "DELETE"]),
  path: z
    .string()
    .max(1024)
    .refine(
      (p) =>
        p.startsWith("/") &&
        p
          .slice(1)
          .split("/")
          .every((s) => segment.test(s)),
    ),
  headers: z.partialRecord(
    z.enum(["X-API-Key", "X-Access-Token", "Authorization", "Content-Type"]),
    z.string().min(1),
  ),
  query: z.record(z.string().regex(/^[a-zA-Z]{1,32}$/), z.string().max(1024)),
  body: z.unknown().optional(),
});
const aliasPath = /^\/templates\/aliases\/[a-z0-9][a-z0-9_-]{0,127}$/;
const templatePage = z.strictObject({
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .optional(),
  nextToken: z.string().min(1).max(1024).optional(),
});
const templateRequest = z.strictObject({
  method: z.enum(["GET", "POST"]),
  path: z.string(),
  apiKey: z.string().min(1),
  query: wire.shape.query.optional(),
  body: z.unknown().optional(),
  idempotencyKey: z.uuid().optional(),
});
const registration = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  cpuCount: z.int().positive(),
  memoryMB: z.int().positive(),
});
const startBuild = z.strictObject({
  fromImage: z.string().min(1),
  steps: z.tuple([
    z.strictObject({
      type: z.literal("RUN"),
      args: z.tuple([z.string().min(1), z.literal("root")]),
      force: z.literal(true),
    }),
  ]),
});

function allowedTemplateRequest({
  method,
  path,
  query = {},
  body,
  idempotencyKey,
}: z.infer<typeof templateRequest>) {
  const empty = Object.keys(query).length === 0;
  if (method === "POST") {
    if (!empty) return false;
    if (path === "/v3/templates") return !!idempotencyKey && registration.safeParse(body).success;
    return (
      !idempotencyKey &&
      /^\/v2\/templates\/[a-z0-9]{1,56}\/builds\/[a-f0-9-]{36}$/.test(path) &&
      startBuild.safeParse(body).success
    );
  }
  if (body !== undefined || idempotencyKey) return false;
  if (aliasPath.test(path)) return empty;
  if (path === "/v2/templates" || /^\/templates\/[a-z0-9]{1,56}\/builds$/.test(path))
    return templatePage.safeParse(query).success;
  return (
    /^\/templates\/[a-z0-9]{1,56}\/builds\/[a-f0-9-]{36}\/status$/.test(path) &&
    z.strictObject({ logsOffset: z.string().regex(/^\d+$/) }).safeParse(query).success
  );
}

const upload = z
  .array(
    z.strictObject({
      name: z.literal("file"),
      filename: z.string().min(1).max(255),
      bytes: z.int().nonnegative(),
      data: z.string(),
      encoding: z.literal("base64").optional(),
    }),
  )
  .length(1);

/**
 * The kernel-owned E2B sender (spec N7): every host-side E2B request (the broker's work, the
 * inventory sweep, the retire probe, erasure) goes through it. Each request re-reads the
 * configured endpoint and refuses unless it is the route's pinned `endpoint_digest`, so a config
 * change makes old routes unreachable instead of retargeting them. Requests go only to the API
 * origin or to a sandbox's envd host under the configured domain.
 */
export class E2bEndpoint {
  constructor(private readonly sources: E2bEndpointSources) {}

  async cleanupPolicy(pin: Uint8Array) {
    const { apiOrigin } = await this.resolve(pin);
    return this.sources.net[snapshot]?.(apiOrigin, pin) ?? null;
  }

  /** A restricted view for the immutable route read from the cleanup ledger.
   * Listing and inspection cannot start work. Mutations require the exact id. */
  cleanup(pin: Uint8Array, policy: string | null, id?: string) {
    const source = this.sources.net;
    const net = source[forCleanup]?.(pin, policy);
    const client = net ? new E2bEndpoint({ config: () => this.sources.config(), net }) : this;
    const same = (candidate: Uint8Array) => Buffer.from(pin).equals(candidate);
    const target = id && SANDBOX.test(id) ? `/sandboxes/${id}` : undefined;
    const view: Pick<E2bEndpoint, "requestFor" | "runAgent" | "resolve"> = {
      resolve: (digest) => client.resolve(digest),
      requestFor: async (digest, build, signal) => {
        if (!same(digest)) throw new E2bEndpointError("endpoint");
        return client.requestFor(
          pin,
          (config) => {
            const text = build(config);
            const { origin, path, method, body } = wire.parse(JSON.parse(text));
            const read =
              method === "GET" &&
              (path === "/v2/sandboxes" ||
                (target ? path === target : /^\/sandboxes\/[a-z0-9]{1,56}$/.test(path)));
            const change =
              target &&
              ((method === "DELETE" && path === target && body === undefined) ||
                (method === "PUT" &&
                  path === `${target}/network` &&
                  z.strictObject({ allow_internet_access: z.literal(false) }).safeParse(body)
                    .success) ||
                (method === "POST" &&
                  path === `${target}/pause` &&
                  z.strictObject({ memory: z.literal(false) }).safeParse(body).success));
            if (origin !== config.apiOrigin || (!read && !change))
              throw new E2bEndpointError("wire");
            return text;
          },
          signal,
        );
      },
      runAgent: async (digest, resource, args, frame, inspect, signal) => {
        if (
          !same(digest) ||
          !target ||
          resource !== id ||
          !((args[0] === "version" && args.length === 1) || (args[0] === "kill" && args.length > 1))
        )
          throw new E2bEndpointError("wire");
        return client.runAgent(pin, resource, args, frame, inspect, signal);
      },
    };
    return view;
  }

  /** The only client stream is one supervisor request, selected by a fresh host tag to prevent PID reuse. */
  async runAgent(
    pin: Uint8Array,
    id: string,
    args: readonly string[],
    frame: Buffer,
    inspect: () => Promise<string>,
    signal: AbortSignal,
  ) {
    if (!SANDBOX.test(id)) throw new E2bEndpointError("wire");
    const call = linkSignals([signal]);
    call.deadline(E2B_REQUEST_MAX_MS);
    try {
      const token = await inspect();
      const send = async (method: "Start" | "StreamInput", body: Uint8Array) => {
        const { apiOrigin, domain } = await this.resolve(pin);
        const origin = `https://${ENVD_PORT}-${id}.${domain}`;
        if (
          origin === apiOrigin ||
          !token ||
          (method === "StreamInput" && token !== (await inspect()))
        )
          throw new E2bEndpointError("wire");
        const net = this.sources.net[forEnvd]?.(apiOrigin, origin) ?? this.sources.net;
        call.signal.throwIfAborted();
        const response = await net.fetch(`${origin}/process.Process/${method}`, {
          method: "POST",
          signal: call.signal,
          redirect: "manual",
          headers: {
            "X-Access-Token": token,
            Authorization: "Basic cm9vdDo=",
            "Connect-Protocol-Version": "1",
            "Content-Type": "application/connect+json",
          },
          body: Uint8Array.from(body),
        });
        if (
          response.status !== 200 ||
          !response.headers.get("content-type")?.startsWith("application/connect+json")
        ) {
          await response.body?.cancel();
          throw new E2bEndpointError("status", response.status);
        }
        return response;
      };
      const tag = randomUUID();
      const start = await send(
        "Start",
        connectFrame({ tag, process: { cmd: "/opt/cap/supervisor", args }, stdin: true }),
      );
      let started = false,
        ended = false;
      const stdout: Buffer[] = [];
      for await (const message of connectMessages(start, call.signal)) {
        const { event } = z
          .strictObject({ event: z.record(z.string(), z.unknown()) })
          .parse(message);
        if (ended || Object.keys(event).length !== 1) throw new Error();
        if (event.keepalive) continue;
        if (!started) {
          z.strictObject({ pid: z.int().positive() }).parse(event.start);
          started = true;
          await streamAgentInput(send, tag, frame, call.signal);
        } else if (event.end) {
          z.object({
            exited: z.literal(true),
            exitCode: z.literal(0).optional(),
            error: z.never().optional(),
          }).parse(event.end);
          ended = true;
        } else {
          const data = z
            .union([z.strictObject({ stdout: z.string() }), z.strictObject({ stderr: z.string() })])
            .parse(event.data);
          if ("stdout" in data) stdout.push(decodeAgentBytes(data.stdout));
        }
      }
      if (!ended || (await inspect()) !== token) throw new Error();
      call.signal.throwIfAborted();
      return agentResult(Buffer.concat(stdout));
    } catch {
      throw new E2bEndpointError("wire", undefined, false, true);
    } finally {
      frame.fill(0);
      call.abort();
    }
  }

  /** The configured endpoint, only while it is the route's pin. */
  async resolve(endpointDigest: Uint8Array): Promise<E2bEndpointConfig> {
    const config = e2bEndpointConfig(await this.sources.config());
    if (!config || endpointDigest.length !== 32) throw new E2bEndpointError("endpoint");
    const digest = e2bEndpointDigest(config.apiOrigin, config.domain);
    if (!timingSafeEqual(digest, endpointDigest)) throw new E2bEndpointError("endpoint");
    return config;
  }

  /** `E2bHost.route.send` for one route: a non-2xx answer throws. */
  sender(endpointDigest: Uint8Array) {
    return async (request: string, signal: AbortSignal) => {
      const reply = await this.request(endpointDigest, request, signal);
      if (reply.status < 200 || reply.status > 299)
        throw new E2bEndpointError("status", reply.status, isE2bError(reply));
      return {
        body: reply.body,
        ...(reply.nextToken !== undefined && { nextToken: reply.nextToken }),
      };
    };
  }

  /** One request in the transport's wire form; any status comes back, a redirect refuses. */
  request(endpointDigest: Uint8Array, request: string, signal: AbortSignal): Promise<E2bReply> {
    return this.requestFor(endpointDigest, () => request, signal);
  }

  /**
   * One request built from the endpoint this same read resolved: a config change between building
   * and sending refuses as `endpoint`, never as a mismatched wire.
   */
  async requestFor(
    endpointDigest: Uint8Array,
    build: (endpoint: E2bEndpointConfig) => string,
    signal: AbortSignal,
  ): Promise<E2bReply> {
    const resolved = await this.resolve(endpointDigest);
    const { apiOrigin } = resolved;
    const request = build(resolved);
    let parsed: z.infer<typeof wire>;
    try {
      parsed = wire.parse(JSON.parse(request));
    } catch {
      throw new E2bEndpointError("wire");
    }
    // Existing allocations verify their alias. Other template calls belong only to the build job.
    if (
      /^\/(?:v\d+\/)?templates(?:\/|$)/i.test(parsed.path) &&
      !(
        parsed.origin === apiOrigin &&
        parsed.method === "GET" &&
        aliasPath.test(parsed.path) &&
        parsed.body === undefined &&
        Object.keys(parsed.query).length === 0
      )
    )
      throw new E2bEndpointError("wire");
    return this.send(resolved, parsed, signal);
  }

  /** Kernel build job only. The live pin supplies the origin, never the build payload. */
  async templateBuild(
    pin: Uint8Array,
    request: z.input<typeof templateRequest>,
    signal: AbortSignal,
  ): Promise<E2bReply> {
    const resolved = await this.resolve(pin);
    const parsed = templateRequest.safeParse(request);
    if (!parsed.success || !allowedTemplateRequest(parsed.data)) throw new E2bEndpointError("wire");
    const { method, path, apiKey, query, body, idempotencyKey } = parsed.data;
    return this.send(
      resolved,
      {
        origin: resolved.apiOrigin,
        method,
        path,
        query: query ?? {},
        body,
        headers: {
          "X-API-Key": apiKey,
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
      },
      signal,
      { idempotencyKey },
    );
  }

  private async send(
    { apiOrigin, domain }: E2bEndpointConfig,
    parsed: z.infer<typeof wire>,
    signal: AbortSignal,
    templateBuild?: { idempotencyKey: string | undefined },
  ): Promise<E2bReply> {
    const { origin, method, path, headers, query, body } = parsed;
    const { envd, type } = validateSendWire(apiOrigin, domain, parsed);
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const sent: Record<string, string> = {};
    if (templateBuild?.idempotencyKey) sent["Idempotency-Key"] = templateBuild.idempotencyKey;
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined && key !== "Content-Type") sent[key] = value;
    }
    const payload = buildSendPayload(type, body, sent);
    // At most 15 s per request, reading the body included: a replica without a device-e2b lease
    // has no revocation signal, so this bounds a request that outlives a revocation (#2343).
    const call = linkSignals([signal]);
    call.deadline(E2B_REQUEST_MAX_MS);
    try {
      const net = envd
        ? (this.sources.net[forEnvd]?.(apiOrigin, origin) ?? this.sources.net)
        : this.sources.net;
      const response = await net.fetch(url.toString(), {
        method,
        headers: sent,
        ...(payload !== undefined && { body: payload }),
        redirect: "manual",
        signal: call.signal,
      });
      return await decodeSendResponse(response, method, path, type, envd, Boolean(templateBuild));
    } catch (error) {
      if (error instanceof E2bEndpointError) throw error;
      if (error instanceof NetDeniedError) {
        throw new NetDeniedError(
          error.code,
          url.hostname,
          "The E2B request was refused.",
          error.status,
        );
      }
      // A network failure can include request headers. Drop its message and cause.
      // Once fetch starts, the create may have committed even without a reply.
      throw new E2bEndpointError("wire", undefined, false, true);
    } finally {
      call.dispose();
    }
  }
}

async function streamAgentInput(
  send: (method: "Start" | "StreamInput", body: Uint8Array) => Promise<Response>,
  tag: string,
  frame: Buffer,
  signal: AbortSignal,
): Promise<void> {
  const parts = [connectFrame({ start: { process: { tag } } })];
  for (let i = 0; i < frame.length; i += 65536) {
    parts.push(
      connectFrame({
        data: { input: { stdin: frame.subarray(i, i + 65536).toString("base64") } },
      }),
    );
  }
  const input = await send("StreamInput", Buffer.concat(parts));
  let count = 0;
  for await (const ack of connectMessages(input, signal)) {
    z.strictObject({}).parse(ack);
    count++;
  }
  if (count !== 1) throw new Error();
}

function validateSendWire(
  apiOrigin: string,
  domain: string,
  parsed: z.infer<typeof wire>,
): { envd: boolean; type: string | undefined } {
  const { origin, headers, body } = parsed;
  const envd = origin !== apiOrigin;
  if (envd) {
    const prefix = `https://${ENVD_PORT}-`;
    const suffix = `.${domain}`;
    const id =
      origin.startsWith(prefix) && origin.endsWith(suffix)
        ? origin.slice(prefix.length, -suffix.length)
        : "";
    if (!SANDBOX.test(id) || new URL(origin).origin !== origin) {
      throw new E2bEndpointError("wire");
    }
  }
  // The API key goes only to the API origin; envd tokens only to a sandbox's envd host.
  const badAuth = envd
    ? headers["X-API-Key"] !== undefined || headers["X-Access-Token"] === undefined
    : headers["X-API-Key"] === undefined ||
      headers["X-Access-Token"] !== undefined ||
      headers.Authorization !== undefined;
  if (badAuth) throw new E2bEndpointError("wire");
  const type = headers["Content-Type"];
  if ((type === undefined) !== (body === undefined) || (type && !CONTENT_TYPES.includes(type))) {
    throw new E2bEndpointError("wire");
  }
  return { envd, type };
}

function buildSendPayload(
  type: string | undefined,
  body: unknown,
  sent: Record<string, string>,
): Uint8Array | FormData | undefined {
  if (type === "multipart/form-data") {
    const file = upload.safeParse(body).data?.[0];
    if (!file) throw new E2bEndpointError("wire");
    const bytes = Buffer.from(file.data, file.encoding ?? "utf8");
    if (bytes.length !== file.bytes || (file.encoding && bytes.toString("base64") !== file.data)) {
      throw new E2bEndpointError("wire");
    }
    const payload = new FormData();
    payload.append(file.name, new Blob([Uint8Array.from(bytes)]), file.filename);
    return payload;
  }
  if (!type) return undefined;
  sent["Content-Type"] = type;
  const raw = Buffer.from(JSON.stringify(body));
  return type === "application/connect+json" ? envelope(raw) : raw;
}

async function decodeSendResponse(
  response: Response,
  method: string,
  path: string,
  type: string | undefined,
  envd: boolean,
  isTemplateBuild: boolean,
): Promise<E2bReply> {
  if (response.status >= 300 && response.status <= 399) {
    await response.body?.cancel().catch(() => {});
    throw new E2bEndpointError("redirect", response.status);
  }
  if (isTemplateBuild && !response.ok) {
    // A known rejection must never look like a lost create reply. Only a verified
    // E2B 404 proves an alias is free, even when a proxy returns the same status.
    const { status } = response;
    if (status === 404 && method === "GET" && aliasPath.test(path)) {
      const body = await json(response).catch(() => null);
      return { status, body: isE2bError({ status, body }) ? { code: status } : null };
    }
    await response.body?.cancel().catch(() => {});
    return { status, body: null };
  }
  if (envd && !response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new E2bEndpointError("wire", undefined, false, true);
  }
  const nextToken = response.headers.get("x-next-token") ?? undefined;
  const streamed =
    type === "application/connect+json" &&
    response.headers.get("content-type")?.startsWith("application/connect+json");
  const decoded = streamed ? await firstMessage(response) : await json(response);
  return {
    status: response.status,
    body: decoded,
    ...(nextToken !== undefined && { nextToken }),
  };
}

/** E2B's own error body (`{ code, message }` with the status as its code): a bare status from a
 * proxy or load balancer proves nothing about what E2B did. */
export function isE2bError(reply: { status: number; body: unknown }): boolean {
  const body = reply.body as { code?: unknown; message?: unknown } | null;
  return (
    typeof body === "object" &&
    body !== null &&
    body.code === reply.status &&
    typeof body.message === "string"
  );
}

/** A Connect streaming envelope: flags, a 32-bit big-endian length, the message. */
function envelope(message: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + message.length);
  new DataView(out.buffer).setUint32(1, message.length);
  out.set(message, 5);
  return out;
}

async function json(response: Response): Promise<unknown> {
  const text = new TextDecoder().decode(await bounded(response));
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new E2bEndpointError("wire", undefined, false, true);
  }
}

/** The first message of a Connect stream (the process start event); the rest is dropped. */
async function firstMessage(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new E2bEndpointError("wire", undefined, false, true);
  let buffered = new Uint8Array(0);
  try {
    for (;;) {
      if (buffered.length >= 5) {
        const view = new DataView(buffered.buffer, buffered.byteOffset);
        const flags = view.getUint8(0);
        const length = view.getUint32(1);
        if (length > MAX_BODY_BYTES) throw new E2bEndpointError("wire", undefined, false, true);
        if (buffered.length >= 5 + length) {
          const message = new TextDecoder().decode(buffered.subarray(5, 5 + length));
          // An end-of-stream frame first means the call failed (its error is not echoed).
          if (flags !== 0) throw new E2bEndpointError("status", response.status);
          return JSON.parse(message);
        }
      }
      const { done, value } = await reader.read();
      if (done) throw new E2bEndpointError("wire", undefined, false, true);
      if (buffered.length + value.length > MAX_BODY_BYTES + 5)
        throw new E2bEndpointError("wire", undefined, false, true);
      const next = new Uint8Array(buffered.length + value.length);
      next.set(buffered);
      next.set(value, buffered.length);
      buffered = next;
    }
  } catch (error) {
    throw error instanceof E2bEndpointError
      ? error
      : new E2bEndpointError("wire", undefined, false, true);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function bounded(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY_BYTES) throw new E2bEndpointError("wire", undefined, false, true);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

function connectFrame(value: unknown) {
  return envelope(Buffer.from(JSON.stringify(value)));
}

async function* connectMessages(response: Response, signal: AbortSignal): AsyncGenerator<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = Buffer.alloc(0),
    total = 0,
    done = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > 32 * 1024 * 1024) throw new Error();
      buffer = Buffer.concat([buffer, chunk.value]);
      while (buffer.length >= 5) {
        if (done) throw new Error();
        const n = buffer.readUInt32BE(1);
        if (n > MAX_BODY_BYTES) throw new Error();
        if (buffer.length < 5 + n) break;
        const flags = buffer[0];
        const item = JSON.parse(
          new TextDecoder("utf8", { fatal: true }).decode(buffer.subarray(5, n + 5)),
        );
        buffer = buffer.subarray(n + 5);
        if (flags === 0) yield item;
        else if (flags === 2) {
          z.strictObject({ metadata: z.unknown().optional() }).parse(item);
          done = true;
        } else throw new Error();
      }
    }
    if (!done || buffer.length) throw new Error();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}
