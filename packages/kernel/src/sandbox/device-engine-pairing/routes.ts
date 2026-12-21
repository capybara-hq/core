import { Inject, Injectable, Optional } from "@nestjs/common";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { AGENT_ENTRY } from "../device-engine-guard/create-body.js";
import { DEVICE_ENGINE_API } from "../device-engine-guard/engine-wire.js";
import { GuardRefusal } from "../device-engine-guard/reasons.js";
import { isStrictObject, parseStrictJson } from "../device-engine-guard/strict-json.js";
import {
  type DockerProfile,
  type DockerRoute,
  dockerNames,
  stopDockerLaunches,
} from "../provider-transports/docker.js";
import {
  type AttestAnswer,
  type EngineRequirement,
  type EngineRuntime,
  imagesReady,
  requiredFactsRefusal,
  testSourceRefusal,
} from "./attest-answer.js";
import {
  ENGINE_CALL_DEADLINE_MS,
  GuardConnection,
  IMAGE_PULL_DEADLINE_MS,
  MAX_ENGINE_RESPONSE,
} from "./connection.js";
import { DeviceEnginePairings } from "./pairings.js";
import {
  DeviceEngineOutcomeUnknown,
  DeviceEngineRouteRefusal,
  refuseRoute,
  routeNotSent,
} from "./refusal.js";

/**
 * Kernel test seam (`KernelAppOptions.overrides` only, never config): returns true to accept a
 * guard that runs with DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS. Absent, as in every
 * production kernel, such a guard is refused `test_source_flag`.
 */
export const DEVICE_ENGINE_TEST_SOURCE = Symbol("DEVICE_ENGINE_TEST_SOURCE");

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
  /**
   * The device the dispatch serves (a UUID). While a pinned image is missing, only this device's
   * instances (`cap-device-<deviceId>-g…`) can be inspected, unpaused, stopped, killed or removed:
   * a stop owed now must never wait on a registry.
   */
  deviceId: string;
  /**
   * The deployment's egress network (`cap-…`, never `cap-device-…`): the one network a create
   * may name besides this device's own (C4b). The guard binds it to its own setting too.
   */
  egressNetwork: string;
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
/** One line of an image pull's progress stream; a longer line refuses the answer. */
export const MAX_PULL_LINE = 64 * 1024;
/** The agent's request frame bound (image contract v2): a 4-byte length and 8 MiB + 64 KiB. */
export const MAX_AGENT_STDIN = 4 + 8 * 1024 * 1024 + 64 * 1024;
/** The agent's stdout bound: its relay limit (twice the frame limit) plus framing. */
export const MAX_AGENT_STDOUT = 2 * (8 * 1024 * 1024 + 64 * 1024) + 64 * 1024;
/** An exec ID as dockerd mints it. */
const EXEC_ID = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
 * - while a pinned image is missing, only `images/create?fromImage=<that exact digest>` and the
 *   stop path of the dispatch's own device (inspect, unpause, stop, kill and remove of a
 *   `cap-device-<deviceId>-g…` container, and the agent's `kill <tags…>` exec in it) are sent:
 *   an owed stop or kill never waits on a registry;
 * - a container create names a pinned image by digest and the placement's forced runtime;
 * - a container start or restart (Docker starts a created container on restart) follows a create
 *   on this route and an inspect of that container after it;
 * - an unpause names a container this route has inspected;
 * - an exec start is only the transport's attached one ({@link DockerRoute.attach}), once per exec
 *   this route created and then inspected. The tunnel ends the connection by design (the guard
 *   makes it terminal), so the next attest dials a fresh connection: the only dial after the
 *   first, and never after a lost connection.
 *
 * Outcomes: a refusal before a business byte is written is `device.unavailable` (or not sent when
 * the route is unreachable). Once a business request is written, a lost connection, a non-2xx
 * answer other than 404 (such as the proxy's 502) or an answer that fails validation is
 * {@link DeviceEngineOutcomeUnknown}: the Engine may have acted, so it is never replayed (spec §4).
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
  /** Containers (by the path segment used) that a 2xx inspect on this route answered. */
  private readonly inspected = new Set<string>();
  /**
   * Execs created on this route, by ID: whether a 2xx inspect of each answered since, and whether
   * it is the agent's `kill` on this device's instance (the one exec an owed stop needs).
   */
  private readonly execs = new Map<string, { inspected: boolean; kill: boolean }>();
  /** The Ids this route's inspects or creates answered for this device's egress proxy. */
  private readonly egressIds = new Set<string>();
  engineId = "";

  constructor(
    private readonly pairings: DeviceEnginePairings,
    private readonly config: KernelConfigService,
    private readonly options: Omit<DockerRouteOptions, "placement"> & {
      placement: EnginePlacement | null;
    },
    readonly origin: string,
    readonly deploymentId: string,
    readonly runtime: EngineRuntime,
    private readonly acceptTestSource: (() => boolean) | undefined,
    private readonly ledger?: {
      required: EngineRequirement;
      name: string;
      tags: readonly string[];
    },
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
    const required =
      this.ledger?.required ??
      (this.options.placement && (await requirementOf(this.options.placement)));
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
    // After automatic promotion, a ledger stop may still owe a kill on an older runc instance.
    // Attest the shared Engine as runsc. The transport still checks this.runtime and the entire
    // historical profile before the tag-bound kill. No other route can take this path.
    const currentEngine: EngineRequirement =
      this.ledger && answer.peerSharedRunsc ? { mode: required.mode, runtime: "runsc" } : required;
    const missing =
      testSourceRefusal(answer, this.acceptTestSource) ??
      requiredFactsRefusal(answer, currentEngine);
    if (missing) this.fail(missing);
    if (answer.deploymentId !== this.deploymentId) this.fail("deployment_mismatch");
    let row: Awaited<ReturnType<DeviceEnginePairings["forAttest"]>>;
    try {
      if (this.ledger) {
        const enrolled = await this.pairings.read();
        if (!enrolled) this.fail("engine_changed");
        row = enrolled;
      } else row = await this.pairings.forAttest(answer, required.mode);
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
      imagesReady: this.ready,
    };
  }

  /**
   * One short attached exec (spec §2.7): `POST /v1.44/exec/<id>/start` with `Upgrade: tcp` for an
   * exec this route created and inspected, the one stdin frame, and Docker's stdout demultiplexed
   * to its end. Needs a fresh attest like a send. A tunnel that ended cleanly leaves the route
   * without a connection, which the next attest opens anew; a lost or invalid tunnel after the
   * write is {@link DeviceEngineOutcomeUnknown} and the route is dead (never replayed).
   */
  async attach(text: string, stdin: Buffer, signal: AbortSignal): Promise<Buffer> {
    signal.throwIfAborted();
    const connection = this.connection;
    if (!connection || this.dead || connection.closed) routeNotSent();
    if (!this.attested) this.fail("not_attested");
    this.attested = false;
    const wire = strictWire(text, this.origin);
    const id = /^\/v1\.44\/exec\/([^/]+)\/start$/.exec(wire.path)?.[1];
    const body = wire.body;
    if (
      wire.method !== "POST" ||
      !id ||
      !EXEC_ID.test(id) ||
      Object.keys(wire.query).length > 0 ||
      Object.keys(wire.headers).length !== 1 ||
      wire.headers["Content-Type"] !== "application/json" ||
      !body ||
      Object.keys(body).length !== 2 ||
      body.Detach !== false ||
      body.Tty !== false ||
      !this.execs.get(id)?.inspected ||
      stdin.length > MAX_AGENT_STDIN
    )
      this.fail("request_refused");
    if (!this.ready && !this.execs.get(id)?.kill) this.fail("images_missing");
    // One start per exec, whatever its outcome.
    this.execs.delete(id);
    let written = false;
    let stdout: Buffer;
    try {
      stdout = await connection.upgrade(wire.path, {
        headers: [["Content-Type", "application/json"]],
        body: Buffer.from(JSON.stringify(body)),
        stdin,
        deadlineMs: ENGINE_CALL_DEADLINE_MS,
        maxStdout: MAX_AGENT_STDOUT,
        signal,
        onWritten: () => {
          written = true;
          this.sent = true;
        },
      });
    } catch (error) {
      this.close();
      if (signal.aborted) throw error;
      if (!written) {
        if (error instanceof DeviceEngineRouteRefusal) routeNotSent();
        throw error;
      }
      throw new DeviceEngineOutcomeUnknown();
    }
    // The guard ended the connection with its tunnel: the next attest dials once more.
    this.connection = undefined;
    this.dialed = false;
    return stdout;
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
    const progress = kind === "pull" ? new PullProgress() : undefined;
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
          ...(progress && { onBody: (chunk: Buffer) => progress.push(chunk) }),
        },
      );
    } catch (error) {
      this.close();
      if (signal.aborted) throw error;
      if (!written) {
        if (error instanceof DeviceEngineRouteRefusal) routeNotSent();
        throw error;
      }
      // Written and no valid answer: the Engine may have acted. Never replayed (spec §4).
      throw new DeviceEngineOutcomeUnknown();
    }
    return this.answer(wire, kind, response, progress);
  }

  /** The dispatch's own device's egress proxy, by name. */
  private ownEgress(name: string) {
    return name === `cap-device-${this.options.deviceId}-egress`;
  }

  /** One of the dispatch's own device's instances, by name. */
  private ownInstance(name: string) {
    const prefix = `cap-device-${this.options.deviceId}`;
    return name.startsWith(prefix) && /^-g[A-Za-z0-9_.-]+$/.test(name.slice(prefix.length));
  }

  /**
   * A request of the stop path on one of the dispatch's own device's instances: inspect, unpause,
   * stop, kill and remove, and the agent's `kill <tags…>` exec (its create, its inspect, and its
   * attached start in {@link attach}), so an owed stop or kill never waits on a registry; and
   * the inspect and removal of the device's egress proxy, which a retirement removes.
   */
  private stopPath(wire: Wire, rest: string) {
    const { method } = wire;
    const exec = /^\/exec\/([^/]+)\/json$/.exec(rest);
    if (exec) return method === "GET" && this.execs.get(exec[1] as string)?.kill === true;
    const match = /^\/containers\/([^/]+)(\/json|\/unpause|\/stop|\/kill|\/exec)?$/.exec(rest);
    if (!match) return false;
    const [, name = "", verb] = match;
    // A retirement removes the device's egress proxy too (C4b): its inspect and removal only.
    if (this.ownEgress(name))
      return (verb === "/json" && method === "GET") || (verb === undefined && method === "DELETE");
    if (!this.ownInstance(name)) return false;
    if (verb === "/exec") return method === "POST" && killExec(wire.body);
    if (verb === "/json") return method === "GET";
    if (verb === undefined) return method === "DELETE";
    return method === "POST";
  }

  /** The route's request rules; refused requests send nothing. */
  private admit(
    wire: Wire,
  ): "pull" | "create" | "inspect" | "start" | "exec" | "exec-inspect" | "plain" {
    const rest = wire.path.slice(DEVICE_ENGINE_API.length);
    if (this.ledger) {
      const id = /^\/exec\/([a-f0-9]{64})\/json$/.exec(rest)?.[1];
      if (
        Object.keys(wire.query).length ||
        (!(id && this.execs.get(id)?.kill && wire.method === "GET") &&
          !ledgerRequest(this.ledger.name, this.ledger.tags, wire.method, rest, wire.body))
      )
        this.fail("request_refused");
    }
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
    if (!this.ready && !this.stopPath(wire, rest)) this.fail("images_missing");
    if (wire.method === "POST" && rest === "/containers/create") {
      const body = wire.body ?? {};
      const host = body.HostConfig;
      const image = body.Image;
      const name = wire.query.name;
      // Bound to the dispatch's device (C4b): its instances on the sandbox image, its egress
      // proxy on the egress image, and nothing of another device.
      if (
        typeof image !== "string" ||
        !DIGEST_REF.test(image) ||
        !isStrictObject(host) ||
        host.Runtime !== this.runtime ||
        typeof name !== "string" ||
        !(
          (this.ownInstance(name) && image === images.sandbox) ||
          (this.ownEgress(name) && image === images.egress)
        )
      )
        this.fail("request_refused");
      return "create";
    }
    if (wire.method === "POST" && rest === "/networks/create") {
      const name = wire.body?.Name;
      if (name !== `cap-device-${this.options.deviceId}-net` && name !== this.options.egressNetwork)
        this.fail("request_refused");
      return "plain";
    }
    const byId = /^\/containers\/([0-9a-f]{64})$/.exec(rest);
    if (byId) {
      // Only the Id of this device's egress proxy as answered on this route (review M1).
      if (
        wire.method !== "DELETE" ||
        !this.egressIds.has(byId[1] as string) ||
        Object.keys(wire.query).some((key) => key !== "force" && key !== "v")
      )
        this.fail("request_refused");
      return "plain";
    }
    const inspect = /^\/containers\/([^/]+)\/json$/.exec(rest);
    if (wire.method === "GET" && inspect) return "inspect";
    const start = /^\/containers\/([^/]+)\/(?:start|restart)$/.exec(rest);
    if (start) {
      const created = this.created.get(start[1] as string);
      if (wire.method !== "POST" || !created?.inspected) this.fail("request_refused");
      return "start";
    }
    const unpause = /^\/containers\/([^/]+)\/unpause$/.exec(rest);
    if (unpause && (wire.method !== "POST" || !this.inspected.has(unpause[1] as string)))
      this.fail("request_refused");
    // An exec starts only attached, through attach().
    if (/^\/exec\/[^/]+\/start$/.test(rest)) this.fail("request_refused");
    if (wire.method === "POST" && /^\/containers\/[^/]+\/exec$/.test(rest)) return "exec";
    if (wire.method === "GET" && /^\/exec\/[^/]+\/json$/.test(rest)) return "exec-inspect";
    return "plain";
  }

  private answer(
    wire: Wire,
    kind: ReturnType<Route["admit"]>,
    response: { status: number; body: Buffer },
    progress: PullProgress | undefined,
  ) {
    if (response.status === 404) return { status: 404 };
    if (response.status < 200 || response.status > 299) {
      // Written and answered with a failure the kernel cannot attribute (the proxy's 502 included).
      this.close();
      throw new DeviceEngineOutcomeUnknown();
    }
    if (progress) {
      const outcome = progress.end();
      if (outcome === "failed") this.fail("pull_failed");
      if (outcome === "invalid") {
        this.close();
        throw new DeviceEngineOutcomeUnknown();
      }
      return outcome.last;
    }
    if (response.body.length === 0) return null;
    let value: unknown;
    try {
      value = parse(response.body);
    } catch (error) {
      this.close();
      if (error instanceof DeviceEngineRouteRefusal) throw new DeviceEngineOutcomeUnknown();
      throw error;
    }
    const rest = wire.path.slice(DEVICE_ENGINE_API.length);
    if (
      (kind === "create" || kind === "inspect") &&
      isStrictObject(value) &&
      typeof value.Id === "string" &&
      EXEC_ID.test(value.Id) &&
      this.ownEgress(
        kind === "create"
          ? (wire.query.name as string)
          : (/^\/containers\/([^/]+)\/json$/.exec(rest)?.[1] as string),
      )
    )
      this.egressIds.add(value.Id);
    if (kind === "create" && isStrictObject(value) && typeof value.Id === "string") {
      const name = wire.query.name as string;
      const entry = { inspected: false, peer: value.Id };
      this.created.set(name, entry);
      this.created.set(value.Id, { inspected: false, peer: name });
    }
    if (kind === "inspect") {
      const target = /^\/containers\/([^/]+)\/json$/.exec(rest)?.[1] as string;
      this.inspected.add(target);
      const entry = this.created.get(target);
      if (entry) {
        entry.inspected = true;
        const peer = this.created.get(entry.peer);
        if (peer) peer.inspected = true;
      }
    }
    if (kind === "exec" && isStrictObject(value) && typeof value.Id === "string")
      if (EXEC_ID.test(value.Id)) {
        const target = /^\/containers\/([^/]+)\/exec$/.exec(rest)?.[1] as string;
        const kill = this.ownInstance(target) && killExec(wire.body);
        this.execs.set(value.Id, { inspected: false, kill });
      }
    if (kind === "exec-inspect") {
      const exec = this.execs.get(/^\/exec\/([^/]+)\/json$/.exec(rest)?.[1] as string);
      if (exec) exec.inspected = true;
    }
    if (kind === "start") {
      const target = /^\/containers\/([^/]+)\/(?:start|restart)$/.exec(rest)?.[1] as string;
      const entry = this.created.get(target);
      if (entry) this.created.delete(entry.peer);
      this.created.delete(target);
    }
    return value;
  }
}

/** Only the two requests before the checked, route-local exec inspect and attach. */
function ledgerRequest(
  name: string,
  tags: readonly string[],
  method: string,
  path: string,
  body: Wire["body"],
) {
  if (method === "GET") return path === `/containers/${name}/json` && body === undefined;
  return (
    method === "POST" &&
    path === `/containers/${name}/exec` &&
    killExec(body) &&
    Array.isArray(body?.Cmd) &&
    body.Cmd.length === tags.length + 2 &&
    body.Cmd.slice(2).every((tag, index) => tag === tags[index])
  );
}

/** The agent's `kill <tag…>` exec body: its one entry point, the verb and at least one tag. */
function killExec(body: Wire["body"]) {
  const cmd = body?.Cmd;
  return (
    Array.isArray(cmd) &&
    cmd.length >= 3 &&
    cmd[0] === AGENT_ENTRY &&
    cmd[1] === "kill" &&
    cmd.slice(2).every((tag) => typeof tag === "string" && KILL_TAG.test(tag))
  );
}
const KILL_TAG = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function parse(body: Buffer): unknown {
  try {
    return parseStrictJson(body, MAX_ENGINE_RESPONSE);
  } catch (error) {
    if (error instanceof GuardRefusal) refuseRoute("response_invalid");
    throw error;
  }
}

/**
 * An image pull's answer: a stream of JSON lines of any total length, read line by line with each
 * line at most {@link MAX_PULL_LINE}. A longer line refuses as it arrives; an error line marks the
 * pull failed (the rest is still read so the framing stays checked); the last line is the answer.
 */
class PullProgress {
  private partial: Buffer[] = [];
  private size = 0;
  private last: unknown;
  private failed = false;
  private invalid = false;

  push(chunk: Buffer) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      this.append(chunk.subarray(start, newline < 0 ? chunk.length : newline));
      if (newline < 0) return;
      this.line();
      start = newline + 1;
    }
  }

  end(): "failed" | "invalid" | { last: unknown } {
    if (this.size > 0) this.line();
    if (this.failed) return "failed";
    if (this.invalid || this.last === undefined) return "invalid";
    return { last: this.last };
  }

  private append(part: Buffer) {
    if (!part.length) return;
    this.size += part.length;
    if (this.size > MAX_PULL_LINE) refuseRoute("response_invalid");
    this.partial.push(part);
  }

  private line() {
    const text = Buffer.concat(this.partial);
    this.partial = [];
    this.size = 0;
    if (!text.toString("utf8").trim()) return;
    let value: unknown;
    try {
      value = parseStrictJson(text, MAX_PULL_LINE);
    } catch {
      this.invalid = true;
      return;
    }
    if (!isStrictObject(value)) this.invalid = true;
    else if ("error" in value || "errorDetail" in value) this.failed = true;
    else this.last = value;
  }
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
    @Optional()
    @Inject(DEVICE_ENGINE_TEST_SOURCE)
    private readonly acceptTestSource?: () => boolean,
  ) {}

  async open(options: DockerRouteOptions): Promise<OpenedDockerRoute> {
    options.signal.throwIfAborted();
    const required = await requirementOf(options.placement);
    if (!required) refuseRoute("placement_refused");
    const settings = configured(this.config);
    if (!settings) refuseRoute("route_unconfigured");
    if (
      !DIGEST_REF.test(options.images.sandbox) ||
      !DIGEST_REF.test(options.images.egress) ||
      !UUID.test(options.deviceId) ||
      !/^cap-[a-z0-9][a-z0-9_.-]{0,62}$/.test(options.egressNetwork) ||
      options.egressNetwork.startsWith("cap-device-")
    )
      refuseRoute("request_refused");
    const route = new Route(
      this.pairings,
      this.config,
      { ...options, images: { ...options.images } },
      settings.origin,
      settings.deploymentId,
      required.runtime,
      this.acceptTestSource,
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
      attach: (wire, stdin, signal) => route.attach(wire, stdin, signal),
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

  /** Never return this route to a caller. It cannot enroll, publish or unpause. */
  async stopLaunches(
    profile: DockerProfile,
    tags: readonly string[],
    signal: AbortSignal,
    check: () => Promise<void>,
  ) {
    await check();
    const settings = configured(this.config);
    const pair = await this.pairings.read();
    const i = profile.identity;
    if (
      !settings ||
      !pair ||
      pair.engine_id !== i.engineId ||
      pair.deployment_id !== i.deploymentId ||
      settings.deploymentId !== i.deploymentId
    )
      refuseRoute("engine_changed");
    const deny = (): never => refuseRoute("request_refused");
    const route = new Route(
      this.pairings,
      this.config,
      {
        placement: null,
        images: { sandbox: profile.image, egress: profile.egressImage },
        deviceId: i.deviceId,
        egressNetwork: profile.egress.network,
        bind: deny,
        secret: deny,
        signal,
      },
      settings.origin,
      settings.deploymentId,
      profile.runtime,
      this.acceptTestSource,
      {
        required: { mode: pair.mode, runtime: profile.runtime },
        name: dockerNames(i.deviceId, i.generation).container,
        tags,
      },
    );
    route.engineId = i.engineId;
    try {
      await stopDockerLaunches(
        {
          engineId: i.engineId,
          deploymentId: i.deploymentId,
          origin: settings.origin,
          attest: (s) => route.attest(s),
          send: (wire, s) => route.send(wire, s),
          attach: (wire, stdin, s) => route.attach(wire, stdin, s),
          bind: deny,
          secret: deny,
        },
        profile,
        tags,
        check,
        signal,
      );
    } finally {
      route.close();
    }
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
