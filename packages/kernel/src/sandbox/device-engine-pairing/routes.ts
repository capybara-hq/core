import { Inject, Injectable } from "@nestjs/common";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { DEVICE_ENGINE_API } from "../device-engine-guard/engine-wire.js";
import { GuardRefusal } from "../device-engine-guard/reasons.js";
import { isStrictObject, parseStrictJson } from "../device-engine-guard/strict-json.js";
import type { DockerRoute } from "../provider-transports/docker.js";
import {
  type AttestAnswer,
  type EngineRequirement,
  type EngineRuntime,
  imagesReady,
  requiredFactsRefusal,
} from "./attest-answer.js";
import {
  ENGINE_CALL_DEADLINE_MS,
  GuardConnection,
  IMAGE_PULL_DEADLINE_MS,
  MAX_ENGINE_RESPONSE,
} from "./connection.js";
import { DeviceEnginePairings } from "./pairings.js";
import { DeviceEngineRouteRefusal, refuseRoute, routeNotSent } from "./refusal.js";

/**
 * Where the revision runs, which decides the Engine mode the route requires (spec §2.3, N2):
 * - `isolated` (a host with the supervisor): `paired`, and `runsc` forced (S7 (b));
 * - `device-only` (in process under the revision's reviewed `host.no-isolation` grant): admitted
 *   only while `noIsolationGranted()` reads the live grant as carrying it, checked before the
 *   first dial and again on every attest. `runtime` is the provider's `runtime` config: `runsc`
 *   unless the config explicitly opts into `runc`.
 */
export type EnginePlacement =
  | { kind: "isolated" }
  | { kind: "device-only"; runtime: EngineRuntime; noIsolationGranted: () => Promise<boolean> };

/** The digest-pinned images of the reviewed revision (`repository@sha256:<hex>`). */
export interface PinnedImages {
  sandbox: string;
  egress: string;
}

export interface DockerRouteOptions {
  placement: EnginePlacement;
  images: PinnedImages;
  /** Commits allocation → resource under the lease generation (the caller's ledger, C5). */
  bind: DockerRoute["bind"];
  /** The host-held registry credential for the image pull. */
  secret: DockerRoute["secret"];
  /** The dispatch's signal: its abort closes the route's connection. */
  signal: AbortSignal;
}

/** What C5 hands `dockerTransport`: the route and the runtime its profile must use. */
export interface OpenedDockerRoute {
  route: DockerRoute;
  runtime: EngineRuntime;
  /** Ends the route's connection; idempotent. */
  close: () => void;
  /** Whether the route's one connection can still carry requests (false before the first dial). */
  isOpen: () => boolean;
}

const DIGEST_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
const QUERY_KEY = /^[A-Za-z0-9_]+$/;
/** The guard's own query value rule: no escape, separator or `+`. */
const QUERY_VALUE = /^[A-Za-z0-9_.:/@-]*$/;
const PATH = /^\/v1\.44\/[A-Za-z0-9._:@/-]+$/;
const HEADERS = new Set(["Content-Type", "X-Registry-Auth"]);

interface Wire {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

function strictWire(text: string, origin: string): Wire {
  let value: unknown;
  try {
    value = parseStrictJson(Buffer.from(text), 64 * 1024);
  } catch {
    refuseRoute("request_refused");
  }
  if (!isStrictObject(value)) refuseRoute("request_refused");
  const keys = Object.keys(value);
  const known = ["origin", "method", "path", "query", "headers", "body"];
  if (keys.some((key) => !known.includes(key))) refuseRoute("request_refused");
  const { method, path, query, headers, body } = value;
  if (value.origin !== origin) refuseRoute("request_refused");
  if (method !== "GET" && method !== "POST" && method !== "DELETE") refuseRoute("request_refused");
  if (typeof path !== "string" || !PATH.test(path) || /\/\.\.?(\/|$)/.test(path))
    refuseRoute("request_refused");
  const q = query ?? {};
  if (!isStrictObject(q)) refuseRoute("request_refused");
  for (const [key, v] of Object.entries(q))
    if (!QUERY_KEY.test(key) || typeof v !== "string" || !QUERY_VALUE.test(v))
      refuseRoute("request_refused");
  const h = headers ?? {};
  if (!isStrictObject(h)) refuseRoute("request_refused");
  for (const [key, v] of Object.entries(h))
    if (!HEADERS.has(key) || typeof v !== "string" || /[\r\n]/.test(v))
      refuseRoute("request_refused");
  if (body !== undefined && !isStrictObject(body)) refuseRoute("request_refused");
  return {
    method,
    path,
    query: q as Record<string, string>,
    headers: h as Record<string, string>,
    body,
  };
}

/**
 * The production Docker route (spec §2.2–2.3): one connection per route to the device-engine guard
 * through sandbox-proxy, opened by the first attest and never redialled. Each attest asks the guard
 * for a nonce, proves the caller secret over it, parses the answer strictly, refuses any missing
 * required fact, and compares the answer with `deployment.id` and the pairing record read from PG
 * (no cache), which may enroll or raise the record. A send needs an attest on this connection
 * since the previous send, and only the attested connection carries it.
 *
 * Request rules the route enforces on top of the guard (the coordinator's C3 rules):
 * - while a pinned image is missing, only `images/create?fromImage=<that exact digest>` is sent;
 * - a container create names a pinned image by digest and the placement's forced runtime;
 * - a container start follows a create on this route and an inspect of that container after it.
 */
class Route {
  private connection: GuardConnection | undefined;
  private dialed = false;
  private dead = false;
  private attested = false;
  private ready = false;
  /** Whether any business request left on this route. */
  private sent = false;
  /** Containers created on this route (by name and by ID) and whether inspected since. */
  private readonly created = new Map<string, { inspected: boolean; peer: string }>();
  engineId = "";

  constructor(
    private readonly pairings: DeviceEnginePairings,
    private readonly config: KernelConfigService,
    private readonly options: DockerRouteOptions,
    readonly origin: string,
    readonly deploymentId: string,
    readonly runtime: EngineRuntime,
  ) {
    options.signal.addEventListener("abort", () => this.close(), { once: true });
  }

  get open() {
    return !this.dead && this.connection !== undefined && !this.connection.closed;
  }

  close() {
    this.dead = true;
    this.connection?.close();
  }

  private fail(reason: Parameters<typeof refuseRoute>[0]): never {
    this.close();
    refuseRoute(reason);
  }

  async attest(signal: AbortSignal) {
    signal.throwIfAborted();
    this.attested = false;
    if (this.dead) this.fail("connection_lost");
    const required = await requirementOf(this.options.placement);
    if (!required) this.fail("placement_refused");
    const settings = configured(this.config);
    if (!settings || settings.origin !== this.origin || settings.deploymentId !== this.deploymentId)
      this.fail("route_unconfigured");
    let connection = this.connection;
    if (!connection) {
      // The only dial of this route: a second one would be a redial.
      if (this.dialed) this.fail("connection_lost");
      this.dialed = true;
      connection = await GuardConnection.open(this.origin, signal);
      this.connection = connection;
      if (this.dead) this.fail("connection_lost");
    }
    if (connection.closed) this.fail("connection_lost");
    let answer: AttestAnswer;
    try {
      answer = await connection.attest(settings.secret, signal);
    } catch (error) {
      this.close();
      // Unreachable before this route's first business send: nothing of the dispatch was sent.
      if (
        !this.sent &&
        error instanceof DeviceEngineRouteRefusal &&
        error.reason === "route_unreachable"
      )
        routeNotSent();
      throw error;
    }
    const missing = requiredFactsRefusal(answer, required);
    if (missing) this.fail(missing);
    if (answer.deploymentId !== this.deploymentId) this.fail("deployment_mismatch");
    let row: Awaited<ReturnType<DeviceEnginePairings["forAttest"]>>;
    try {
      row = await this.pairings.forAttest(answer, required.mode);
    } catch (error) {
      this.close();
      throw error;
    }
    if (row.deployment_id !== this.deploymentId) this.fail("deployment_mismatch");
    if (row.engine_tag !== answer.engineTag) this.fail("tag_mismatch");
    if (row.mode !== required.mode) this.fail("mode_mismatch");
    if (this.engineId && row.engine_id !== this.engineId) this.fail("engine_changed");
    this.engineId = row.engine_id;
    this.ready = imagesReady(answer);
    this.attested = true;
    return {
      origin: this.origin,
      engineId: row.engine_id,
      deploymentId: row.deployment_id,
      image: this.options.images.sandbox,
      runtime: this.runtime,
    };
  }

  async send(text: string, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const connection = this.connection;
    // Nothing of this request left the kernel in any of these cases.
    if (!connection || this.dead || connection.closed) routeNotSent();
    if (!this.attested) this.fail("not_attested");
    this.attested = false;
    const wire = strictWire(text, this.origin);
    const kind = this.admit(wire);
    const query = Object.entries(wire.query)
      .map(([key, value]) => `${key}=${value}`)
      .join("&");
    const body = wire.body === undefined ? undefined : Buffer.from(JSON.stringify(wire.body));
    let written = false;
    let response: Awaited<ReturnType<GuardConnection["request"]>>;
    try {
      response = await connection.request(
        wire.method,
        query ? `${wire.path}?${query}` : wire.path,
        {
          headers: Object.entries(wire.headers),
          ...(body && { body }),
          deadlineMs: kind === "pull" ? IMAGE_PULL_DEADLINE_MS : ENGINE_CALL_DEADLINE_MS,
          signal,
          onWritten: () => {
            written = true;
            this.sent = true;
          },
        },
      );
    } catch (error) {
      this.close();
      if (!written && error instanceof DeviceEngineRouteRefusal) routeNotSent();
      throw error;
    }
    return this.answer(wire, kind, response);
  }

  /** The route's request rules; refused requests send nothing. */
  private admit(wire: Wire): "pull" | "create" | "inspect" | "start" | "plain" {
    const rest = wire.path.slice(DEVICE_ENGINE_API.length);
    const images = this.options.images;
    if (wire.method === "POST" && rest === "/images/create") {
      const keys = Object.keys(wire.query);
      const from = wire.query.fromImage;
      if (
        keys.length !== 1 ||
        (from !== images.sandbox && from !== images.egress) ||
        wire.body !== undefined
      )
        this.fail("request_refused");
      return "pull";
    }
    if (!this.ready) this.fail("images_missing");
    if (wire.method === "POST" && rest === "/containers/create") {
      const body = wire.body ?? {};
      const host = body.HostConfig;
      const image = body.Image;
      if (
        typeof image !== "string" ||
        !DIGEST_REF.test(image) ||
        (image !== images.sandbox && image !== images.egress) ||
        !isStrictObject(host) ||
        host.Runtime !== this.runtime ||
        typeof wire.query.name !== "string"
      )
        this.fail("request_refused");
      return "create";
    }
    const inspect = /^\/containers\/([^/]+)\/json$/.exec(rest);
    if (wire.method === "GET" && inspect) return "inspect";
    const start = /^\/containers\/([^/]+)\/start$/.exec(rest);
    if (start) {
      const created = this.created.get(start[1] as string);
      if (wire.method !== "POST" || !created?.inspected) this.fail("request_refused");
      return "start";
    }
    return "plain";
  }

  private answer(
    wire: Wire,
    kind: ReturnType<Route["admit"]>,
    response: { status: number; body: Buffer },
  ) {
    if (response.status === 404) return { status: 404 };
    if (response.status < 200 || response.status > 299) this.fail("request_refused");
    if (response.body.length === 0) return null;
    let value: unknown;
    try {
      value = kind === "pull" ? lastPullStatus(response.body) : parse(response.body);
    } catch (error) {
      if (error instanceof DeviceEngineRouteRefusal) this.close();
      throw error;
    }
    const rest = wire.path.slice(DEVICE_ENGINE_API.length);
    if (kind === "create" && isStrictObject(value) && typeof value.Id === "string") {
      const name = wire.query.name as string;
      const entry = { inspected: false, peer: value.Id };
      this.created.set(name, entry);
      this.created.set(value.Id, { inspected: false, peer: name });
    }
    if (kind === "inspect") {
      const target = /^\/containers\/([^/]+)\/json$/.exec(rest)?.[1] as string;
      const entry = this.created.get(target);
      if (entry) {
        entry.inspected = true;
        const peer = this.created.get(entry.peer);
        if (peer) peer.inspected = true;
      }
    }
    if (kind === "start") {
      const target = /^\/containers\/([^/]+)\/start$/.exec(rest)?.[1] as string;
      const entry = this.created.get(target);
      if (entry) this.created.delete(entry.peer);
      this.created.delete(target);
    }
    return value;
  }
}

function parse(body: Buffer): unknown {
  try {
    return parseStrictJson(body, MAX_ENGINE_RESPONSE);
  } catch (error) {
    if (error instanceof GuardRefusal) refuseRoute("response_invalid");
    throw error;
  }
}

/** A pull answers a stream of JSON lines; any error line refuses, and the last line is returned. */
function lastPullStatus(body: Buffer): unknown {
  let last: unknown;
  for (const line of body.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const value = parse(Buffer.from(line));
    if (!isStrictObject(value) || "error" in value || "errorDetail" in value)
      refuseRoute("request_refused");
    last = value;
  }
  if (last === undefined) refuseRoute("response_invalid");
  return last;
}

/** The mode and runtime a placement requires; undefined when the placement may not use it. */
async function requirementOf(placement: EnginePlacement): Promise<EngineRequirement | undefined> {
  if (placement.kind === "isolated") return { mode: "paired", runtime: "runsc" };
  if (placement.kind !== "device-only") return undefined;
  if (placement.runtime !== "runsc" && placement.runtime !== "runc") return undefined;
  if ((await placement.noIsolationGranted()) !== true) return undefined;
  return { mode: "device-only", runtime: placement.runtime };
}

function configured(config: KernelConfigService) {
  const c = config.get();
  const secret = c.sandbox.engineGuard.callerSecret;
  const deploymentId = c.deployment.id;
  const url = c.sandbox.dockerEngine.url;
  if (!secret || !deploymentId || !url) return undefined;
  return { secret, deploymentId, origin: new URL(url).origin };
}

/**
 * Builds the production {@link DockerRoute} per dispatch (spec §5: no state outlives it). The
 * placement policy and the configuration are checked before any dial. C5 wires it into the
 * isolated broker's `effective` resolver and the in-process dispatch.
 */
@Injectable()
export class DeviceEngineRoutes {
  constructor(
    @Inject(DeviceEnginePairings) private readonly pairings: DeviceEnginePairings,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}

  async open(options: DockerRouteOptions): Promise<OpenedDockerRoute> {
    options.signal.throwIfAborted();
    const required = await requirementOf(options.placement);
    if (!required) refuseRoute("placement_refused");
    const settings = configured(this.config);
    if (!settings) refuseRoute("route_unconfigured");
    if (!DIGEST_REF.test(options.images.sandbox) || !DIGEST_REF.test(options.images.egress))
      refuseRoute("request_refused");
    const route = new Route(
      this.pairings,
      this.config,
      { ...options, images: { ...options.images } },
      settings.origin,
      settings.deploymentId,
      required.runtime,
    );
    const row = await this.pairings.read();
    if (row) route.engineId = row.engine_id;
    // No record yet: this route's first attest is the automatic first enrollment (or refuses).
    else await route.attest(options.signal);
    const docker: DockerRoute = {
      origin: route.origin,
      engineId: route.engineId,
      deploymentId: route.deploymentId,
      attest: (signal) => route.attest(signal),
      send: (wire, signal) => route.send(wire, signal),
      bind: options.bind,
      secret: options.secret,
    };
    return {
      route: docker,
      runtime: required.runtime,
      close: () => route.close(),
      isOpen: () => route.open,
    };
  }

  /**
   * One measurement for `capybara device-engine enroll`: a fresh connection, the attest, closed
   * again. No placement policy and no record comparison: the operator decides from what it shows.
   */
  async measure(signal: AbortSignal): Promise<AttestAnswer> {
    const settings = configured(this.config);
    if (!settings) refuseRoute("route_unconfigured");
    const connection = await GuardConnection.open(settings.origin, signal);
    try {
      return await connection.attest(settings.secret, signal);
    } finally {
      connection.close();
    }
  }
}
