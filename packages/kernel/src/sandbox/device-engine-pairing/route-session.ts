import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { DEVICE_ENGINE_API } from "../device-engine-guard/engine-wire.js";
import { isStrictObject } from "../device-engine-guard/strict-json.js";
import type { DockerRoute } from "../provider-transports/docker.js";
import {
  type AttestAnswer,
  type EngineRequirement,
  type EngineRuntime,
  imagesReady,
  requiredFactsRefusal,
  testSourceRefusal,
} from "./attest-answer.js";
import { ENGINE_CALL_DEADLINE_MS, GuardConnection, IMAGE_PULL_DEADLINE_MS } from "./connection.js";
import type { DeviceEnginePairings } from "./pairings.js";
import {
  DeviceEngineOutcomeUnknown,
  DeviceEngineRouteRefusal,
  refuseRoute,
  routeNotSent,
} from "./refusal.js";
import {
  DIGEST_REF,
  EXEC_ID,
  killExec,
  ledgerRequest,
  MAX_AGENT_STDIN,
  MAX_AGENT_STDOUT,
  PullProgress,
  parseEngineJson,
  strictWire,
  type Wire,
} from "./route-wire.js";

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
  /** Commits allocation -> resource under the lease generation (the caller's ledger, C5). */
  bind: DockerRoute["bind"];
  /** The host-held registry credential for the image pull. */
  secret: DockerRoute["secret"];
  /** The dispatch's signal: its abort closes the route's connection. */
  signal: AbortSignal;
}

type AdmittedKind = "pull" | "create" | "inspect" | "start" | "exec" | "exec-inspect" | "plain";

/** The mode and runtime a placement requires; undefined when the placement may not use it. */
export async function requirementOf(
  placement: EnginePlacement,
): Promise<EngineRequirement | undefined> {
  if (placement.kind === "isolated") return { mode: "paired", runtime: "runsc" };
  if (placement.kind !== "device-only") return undefined;
  if (placement.runtime !== "runsc" && placement.runtime !== "runc") return undefined;
  if ((await placement.noIsolationGranted()) !== true) return undefined;
  return { mode: "device-only", runtime: placement.runtime };
}

export function configuredEngineSettings(config: KernelConfigService) {
  const c = config.get();
  const secret = c.sandbox.engineGuard.callerSecret;
  const deploymentId = c.deployment.id;
  const url = c.sandbox.dockerEngine.url;
  if (!secret || !deploymentId || !url) return undefined;
  return { secret, deploymentId, origin: new URL(url).origin };
}

/**
 * The production Docker route (spec §2.2–2.3): one connection per route to the device-engine guard
 * through sandbox-proxy, opened by the first attest and never redialled. Each attest asks the guard
 * for a nonce, proves the caller secret over it, parses the answer strictly, refuses any missing
 * required fact, and compares the answer with `deployment.id` and the pairing record read from PG
 * (no cache), which may enroll or raise the record. A send needs an attest on this connection
 * since the previous send, and only the attested connection carries it.
 */
export class Route {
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

  private async ensureConnection(signal: AbortSignal): Promise<GuardConnection> {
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
    return connection;
  }

  private async readPairingForAttest(answer: AttestAnswer, mode: EngineRequirement["mode"]) {
    try {
      if (this.ledger) {
        const enrolled = await this.pairings.read();
        if (!enrolled) this.fail("engine_changed");
        return enrolled;
      }
      return await this.pairings.forAttest(answer, mode);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  async attest(signal: AbortSignal) {
    signal.throwIfAborted();
    this.attested = false;
    if (this.dead) this.fail("connection_lost");
    const required =
      this.ledger?.required ??
      (this.options.placement && (await requirementOf(this.options.placement)));
    if (!required) this.fail("placement_refused");
    const settings = configuredEngineSettings(this.config);
    if (!settings || settings.origin !== this.origin || settings.deploymentId !== this.deploymentId)
      this.fail("route_unconfigured");
    const connection = await this.ensureConnection(signal);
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
    const missing =
      testSourceRefusal(answer, this.acceptTestSource) ?? requiredFactsRefusal(answer, required);
    if (missing) this.fail(missing);
    if (answer.deploymentId !== this.deploymentId) this.fail("deployment_mismatch");
    const row = await this.readPairingForAttest(answer, required.mode);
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

  private admitLedger(wire: Wire, rest: string) {
    if (!this.ledger) return;
    const id = /^\/exec\/([a-f0-9]{64})\/json$/.exec(rest)?.[1];
    if (
      Object.keys(wire.query).length ||
      (!(id && this.execs.get(id)?.kill && wire.method === "GET") &&
        !ledgerRequest(this.ledger.name, this.ledger.tags, wire.method, rest, wire.body))
    )
      this.fail("request_refused");
  }

  private admitContainerCreate(wire: Wire): AdmittedKind {
    const images = this.options.images;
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

  private admitContainerOrExecRoute(wire: Wire, rest: string): AdmittedKind {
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
    if (wire.method === "GET" && /^\/containers\/([^/]+)\/json$/.test(rest)) return "inspect";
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

  /** The route's request rules; refused requests send nothing. */
  private admit(wire: Wire): AdmittedKind {
    const rest = wire.path.slice(DEVICE_ENGINE_API.length);
    this.admitLedger(wire, rest);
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
    if (wire.method === "POST" && rest === "/containers/create")
      return this.admitContainerCreate(wire);
    if (wire.method === "POST" && rest === "/networks/create") {
      const name = wire.body?.Name;
      if (name !== `cap-device-${this.options.deviceId}-net` && name !== this.options.egressNetwork)
        this.fail("request_refused");
      return "plain";
    }
    return this.admitContainerOrExecRoute(wire, rest);
  }

  private recordEgressId(wire: Wire, kind: AdmittedKind, rest: string, value: unknown) {
    if (kind !== "create" && kind !== "inspect") return;
    if (!isStrictObject(value) || typeof value.Id !== "string" || !EXEC_ID.test(value.Id)) return;
    const containerName =
      kind === "create"
        ? (wire.query.name as string)
        : (/^\/containers\/([^/]+)\/json$/.exec(rest)?.[1] as string);
    if (this.ownEgress(containerName)) this.egressIds.add(value.Id);
  }

  private recordAnswerState(wire: Wire, kind: AdmittedKind, rest: string, value: unknown) {
    this.recordEgressId(wire, kind, rest, value);
    if (kind === "create" && isStrictObject(value) && typeof value.Id === "string") {
      const name = wire.query.name as string;
      this.created.set(name, { inspected: false, peer: value.Id });
      this.created.set(value.Id, { inspected: false, peer: name });
      return;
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
      return;
    }
    if (kind === "exec" && isStrictObject(value) && typeof value.Id === "string") {
      if (EXEC_ID.test(value.Id)) {
        const target = /^\/containers\/([^/]+)\/exec$/.exec(rest)?.[1] as string;
        const kill = this.ownInstance(target) && killExec(wire.body);
        this.execs.set(value.Id, { inspected: false, kill });
      }
      return;
    }
    if (kind === "exec-inspect") {
      const exec = this.execs.get(/^\/exec\/([^/]+)\/json$/.exec(rest)?.[1] as string);
      if (exec) exec.inspected = true;
      return;
    }
    if (kind === "start") {
      const target = /^\/containers\/([^/]+)\/(?:start|restart)$/.exec(rest)?.[1] as string;
      const entry = this.created.get(target);
      if (entry) this.created.delete(entry.peer);
      this.created.delete(target);
    }
  }

  private answer(
    wire: Wire,
    kind: AdmittedKind,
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
      value = parseEngineJson(response.body);
    } catch (error) {
      this.close();
      if (error instanceof DeviceEngineRouteRefusal) throw new DeviceEngineOutcomeUnknown();
      throw error;
    }
    const rest = wire.path.slice(DEVICE_ENGINE_API.length);
    this.recordAnswerState(wire, kind, rest, value);
    return value;
  }
}
