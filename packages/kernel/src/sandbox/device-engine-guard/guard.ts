import { EventEmitter, once } from "node:events";
import { lstat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse, STATUS_CODES } from "node:http";
import { createConnection, type Socket } from "node:net";
import {
  CALLER_HEADER,
  CHALLENGE_PATH,
  type Challenge,
  issueChallenge,
  MIN_CALLER_SECRET_BYTES,
  verifyCaller,
} from "./caller.js";
import {
  checkCreateFields,
  checkExecCreate,
  checkVolumeCreate,
  DEFAULT_SANDBOX_MAXIMA,
  DEVICE_NETWORK,
  deviceOfContainer,
  type SandboxMaxima,
} from "./create-body.js";
import {
  deriveEngineKeys,
  engineTag,
  engineVersionSupported,
  ensureEngineKey,
  parseEngineInfo,
  readEngineKey,
} from "./engine-identity.js";
import {
  ByteReader,
  bodyChunks,
  DEVICE_ENGINE_API,
  type EngineConnection,
  engineCall,
  MAX_JSON_RESPONSE,
  readResponseHead,
  requestHead,
} from "./engine-wire.js";
import { DEFAULT_EGRESS_NETWORK, hasKernelProfile } from "./networks.js";
import { verifyEnginePeer } from "./peer.js";
import { TokenBuckets } from "./rate.js";
import { type GuardReason, GuardRefusal, reasonOf, refuse } from "./reasons.js";
import { CAP_NAME, CONTAINER_ID, matchRoute } from "./routes.js";
import { isStrictObject, jsonField, parseStrictJson } from "./strict-json.js";
import { closeServer, listenUnix } from "./unix-listen.js";

/** The guard's own route; HAProxy admits it as `GET`, exact path, no query (spec §2.5). */
export const ATTEST_PATH = "/_capybara/attest";
/** A business request is forwarded only while the last attest is at most this old (spec §2.2). */
export const ATTEST_MAX_AGE_MS = 30_000;
/** Spec §6: the attest (D re-read, image check, probe) and the probe inside it. */
export const ATTEST_DEADLINE_MS = 10_000;
export const PROBE_DEADLINE_MS = 2_000;
/** Spec §6: guard connections in total and per kernel replica incarnation. */
export const MAX_GUARD_CONNECTIONS = 256;
export const MAX_CONNECTIONS_PER_SOURCE = 64;
/** Attests in flight at once on the device side: the peer probe's own cap (spec §6). */
export const MAX_CONCURRENT_ATTESTS = 32;
/** Attests per source: a burst, then a steady rate (a token bucket per x-capybara-src). */
export const ATTEST_BURST = 64;
export const ATTESTS_PER_SECOND = 16;
/** Connections per source that have not attested yet, and how long one may stay unattested. */
export const MAX_UNATTESTED_PER_SOURCE = 8;
export const UNATTESTED_TIMEOUT_MS = 5_000;
/** The header HAProxy sets to name the calling replica; stripped before forwarding. */
export const SOURCE_HEADER = "x-capybara-src";
/** An upgrade's body must arrive within this; node's parser no longer times it. */
export const UPGRADE_BODY_DEADLINE_MS = 10_000;
/** A tunnel's whole life, as HAProxy's tunnel timeout (spec §2.7: 120 s). */
export const TUNNEL_LIFETIME_MS = 120_000;
/** Request bodies are JSON with Content-Length, at most 32 KiB (spec §6, as the ACL). */
export const MAX_REQUEST_BODY = 32 * 1024;

export interface DeviceEngineGuardOptions {
  /** The Unix socket the guard listens on (shared only with sandbox-proxy). */
  listen: string;
  /** The device Engine socket D; the guard is its only holder. */
  engineSocket: string;
  /** The docker group that must own the Engine socket. */
  engineGid: number;
  /** Test seam: the owner the Engine socket must have (production: root, 0). */
  engineOwnerUid?: number;
  /** K on the guard's own volume; created once if missing. */
  keyPath: string;
  /** The per-deployment caller secret (`sandbox.engineGuard.callerSecret`), at least 32 bytes. */
  callerSecret: string;
  /** `CAPYBARA_DEPLOYMENT_ID`, reported in every attest. */
  deploymentId: string;
  /** The pinned image references, `repository@sha256:<hex>`. */
  images: { sandbox: string; egress: string };
  /** The shared egress network's name (default `cap-sandbox`). */
  egressNetwork?: string;
  /**
   * The configured volume driver (the plugin's `volumeDriver`, spec §2.3). A volume create uses
   * the local driver, or exactly this one with only a `size` option; unset means local only.
   */
  volumeDriver?: string;
  /**
   * The platform's sandbox size maxima (the kernel's `sandbox.limits.maxMemoryMb` and `maxCpu`):
   * a sandbox create above either refuses. Unset: the kernel's defaults (256 GiB, 64 cores).
   */
  maxima?: SandboxMaxima;
  /** The probe socket: configured means paired mode, absent means device-only. */
  probeSocket?: string;
  limits?: {
    connections?: number;
    perSource?: number;
    attests?: number;
    attestBurst?: number;
    attestPerSecond?: number;
    unattestedPerSource?: number;
  };
  /**
   * Test only: accept requests without x-capybara-src. Production always requires it; HAProxy
   * deletes the client's copy and sets it from the client address (C2b).
   */
  allowMissingSourceForTests?: boolean;
  /** Test seams: shorter deadlines. */
  deadlines?: { attestMs?: number; probeMs?: number };
  /** Test seam: the clock of the attest age. */
  now?: () => number;
  /** Called with the fixed reason code of every refusal (for logs). */
  onRefusal?: (reason: GuardReason) => void;
}

type State = "new" | "attested" | "refused" | "tunnel";

interface Connection {
  client: Socket;
  /** Opened only once a caller is authenticated, then held for the connection's life. */
  engine: Promise<EngineConnection> | undefined;
  /** The pending caller nonce; consumed by the next attest, whatever its outcome. */
  challenge: Challenge | undefined;
  state: State;
  attestedAt: number;
  /** The x-capybara-src value bound by the first request; null when it carried none. */
  source: string | null | undefined;
  queue: Promise<void>;
  busy: boolean;
  engineGone: boolean;
  /** The unattested-count key while the connection has not attested. */
  unattested: string | undefined;
  unattestedTimer: NodeJS.Timeout | undefined;
  unattestedExpired: boolean;
}

/** Refusals that leave the connection usable: nothing was forwarded and the framing is intact. */
const SOFT: ReadonlySet<GuardReason> = new Set([
  "not_attested",
  "attest_stale",
  "request_refused",
  "body_invalid",
  "network_refused",
]);

const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SOURCE = /^[A-Za-z0-9._:-]{1,128}$/;
const HOP_BY_HOP = new Set([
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

function refusalBody(reason: GuardReason) {
  return JSON.stringify({ code: "device_engine_guard", reason });
}

function forwardedHeaders(req: IncomingMessage): [string, string][] {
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

/**
 * The device-engine guard (spec §2.2): the only path to the device Engine socket. Each accepted
 * connection holds one Unix connection to D for its whole life and never redials; it forwards a
 * business request only after `GET /_capybara/attest` succeeded on that same connection within
 * the last 30 s. The guard answers the attest itself from `/info` re-read on the held connection,
 * never forwards `/info`, and refuses a container create naming a network the kernel did not label
 * or Compose made.
 */
export async function startDeviceEngineGuard(options: DeviceEngineGuardOptions) {
  if (!UUID.test(options.deploymentId)) throw new Error("The deployment ID must be a UUID");
  if (Buffer.byteLength(options.callerSecret ?? "") < MIN_CALLER_SECRET_BYTES)
    throw new Error("The caller secret must be at least 32 bytes");
  if (!IMAGE_REF.test(options.images.sandbox) || !IMAGE_REF.test(options.images.egress))
    throw new Error("The pinned images must be repository@sha256 references");
  await ensureEngineKey(options.keyPath);

  const ownerUid = options.engineOwnerUid ?? 0;
  const maxAge = ATTEST_MAX_AGE_MS;
  const attestMs = options.deadlines?.attestMs ?? ATTEST_DEADLINE_MS;
  const probeMs = options.deadlines?.probeMs ?? PROBE_DEADLINE_MS;
  const perSource = options.limits?.perSource ?? MAX_CONNECTIONS_PER_SOURCE;
  const now = options.now ?? Date.now;
  const callerSecret = options.callerSecret;
  const egressNetwork = options.egressNetwork ?? DEFAULT_EGRESS_NETWORK;
  const paired = options.probeSocket !== undefined;
  const pinned = [options.images.sandbox, options.images.egress];
  const report = (reason: GuardReason) => options.onRefusal?.(reason);
  const maxAttests = options.limits?.attests ?? MAX_CONCURRENT_ATTESTS;
  const attestBuckets = new TokenBuckets(
    options.limits?.attestBurst ?? ATTEST_BURST,
    options.limits?.attestPerSecond ?? ATTESTS_PER_SECOND,
    now,
  );
  let attestsInFlight = 0;
  const maxUnattested = options.limits?.unattestedPerSource ?? MAX_UNATTESTED_PER_SOURCE;
  const unattested = new Map<string, number>();
  const connections = new Map<Socket, Connection>();

  /** The connection attested or closed: it leaves the unattested count and its deadline. */
  function settleUnattested(conn: Connection) {
    clearTimeout(conn.unattestedTimer);
    const key = conn.unattested;
    if (key === undefined) return;
    conn.unattested = undefined;
    const left = (unattested.get(key) ?? 1) - 1;
    if (left > 0) unattested.set(key, left);
    else unattested.delete(key);
  }
  const sources = new Map<string, number>();
  const changes = new EventEmitter();

  /** S6: the Engine socket is checked with lstat on every open. */
  async function openEngine(): Promise<EngineConnection> {
    const info = await lstat(options.engineSocket).catch(() => refuse("engine_socket_unsafe"));
    if (
      !info.isSocket() ||
      info.uid !== ownerUid ||
      info.gid !== options.engineGid ||
      (info.mode & 0o002) !== 0
    )
      refuse("engine_socket_unsafe");
    const socket = createConnection(options.engineSocket);
    socket.on("error", () => socket.destroy());
    await once(socket, "connect").catch(() => refuse("engine_unreachable"));
    return { socket, reader: new ByteReader(socket) };
  }

  function bindSource(conn: Connection, req: IncomingMessage) {
    const values = req.headersDistinct[SOURCE_HEADER];
    if (values && values.length !== 1) refuse("source_invalid");
    const value = values?.[0] ?? null;
    if (value === null ? options.allowMissingSourceForTests !== true : !SOURCE.test(value))
      refuse("source_invalid");
    if (conn.source === undefined) {
      if (value !== null) {
        const count = sources.get(value) ?? 0;
        if (count >= perSource) {
          conn.source = null;
          refuse("source_cap");
        }
        sources.set(value, count + 1);
      }
      conn.source = value;
      // Before its attest a connection counts against its source's unattested cap, so a flood of
      // challenges cannot hold the connection cap.
      const key = value ?? "";
      const waiting = unattested.get(key) ?? 0;
      if (waiting >= maxUnattested) refuse("unattested_cap");
      unattested.set(key, waiting + 1);
      conn.unattested = key;
    } else if (conn.source !== value) refuse("source_invalid");
  }

  function gate(conn: Connection) {
    if (conn.state === "refused") refuse("connection_refused");
    if (conn.state !== "attested") refuse("not_attested");
    if (now() - conn.attestedAt > maxAge) refuse("attest_stale");
  }

  async function measure(engine: EngineConnection) {
    const keys = deriveEngineKeys(await readEngineKey(options.keyPath));
    const info = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/info`);
    if (info.status !== 200) refuse("info_invalid");
    const { id, facts, version, sharedRunsc } = parseEngineInfo(info.body);
    // An older Engine forwards an internal-only container's DNS past the egress proxy (C4b).
    if (!engineVersionSupported(version)) refuse("engine_too_old");
    // The daemon defaults every placement needs refuse here, so they can never read as ok. The
    // runtime (runsc or userns, by S7 and placement) and the pinned images (pulled through this
    // guard) are reported for the kernel route, which must refuse on a false one (C3).
    if (!facts.seccomp || !facts.cgroupV2) refuse("facts_missing");
    const present = async (ref: string) => {
      const image = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/images/${ref}/json`);
      if (image.status === 404) return false;
      if (image.status !== 200) refuse("image_invalid");
      const digests = jsonField(parseStrictJson(image.body, MAX_JSON_RESPONSE), "RepoDigests");
      if (!Array.isArray(digests)) refuse("image_invalid");
      return digests.includes(ref);
    };
    const images = {
      sandbox: await present(options.images.sandbox),
      egress: await present(options.images.egress),
    };
    const tag = engineTag(keys.cmp, id);
    const peer =
      options.probeSocket === undefined
        ? undefined
        : await verifyEnginePeer(options.probeSocket, keys, tag, sharedRunsc, probeMs);
    // Equal tags qualify only after both guards independently verify the forced runtime.
    if (!facts.apparmor && !(peer === "shared-runsc" && facts.runsc)) refuse("facts_missing");
    return {
      engineTag: tag.toString("hex"),
      deploymentId: options.deploymentId,
      mode: options.probeSocket === undefined ? "device-only" : "paired",
      ...(peer === "distinct" && { peerDistinct: true }),
      ...(peer === "shared-runsc" && { peerDistinct: false, peerSharedRunsc: true }),
      ...facts,
      images,
      // The kernel refuses a guard with the test-only opt-out outside its test config.
      allowMissingSourceForTests: options.allowMissingSourceForTests === true,
    };
  }

  async function attest(conn: Connection) {
    if (attestsInFlight >= maxAttests) {
      conn.state = "refused";
      refuse("attest_busy");
    }
    if (!attestBuckets.take(conn.source ?? "")) {
      conn.state = "refused";
      refuse("attest_rate");
    }
    attestsInFlight++;
    try {
      return await measured(conn, await engineFor(conn));
    } catch (error) {
      conn.state = "refused";
      throw error;
    } finally {
      attestsInFlight--;
    }
  }

  async function measured(conn: Connection, engine: EngineConnection) {
    const started = now();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        engine.socket.destroy();
        reject(new GuardRefusal("attest_timeout"));
      }, attestMs);
    });
    try {
      const answer = await Promise.race([measure(engine), deadline]);
      conn.state = "attested";
      conn.attestedAt = started;
      settleUnattested(conn);
      return answer;
    } catch (error) {
      conn.state = "refused";
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A network the create attaches to: inspected on the held connection, kernel profile only. */
  async function checkNetwork(engine: EngineConnection, name: string) {
    if (!CAP_NAME.test(name)) refuse("network_refused");
    const found = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/networks/${name}`);
    if (found.status !== 200) refuse("network_refused");
    let network: unknown;
    try {
      network = parseStrictJson(found.body, MAX_JSON_RESPONSE);
    } catch {
      refuse("network_refused");
    }
    // The exact name asked for: an ID prefix never stands in for a name.
    if (
      jsonField(network, "Name") !== name ||
      !hasKernelProfile(network, name, egressNetwork, "inspect")
    )
      refuse("network_refused");
  }

  function strictBody(body: Buffer): unknown {
    try {
      return parseStrictJson(body, MAX_REQUEST_BODY);
    } catch {
      refuse("body_invalid");
    }
  }

  /** S3: every network a create names must be the kernel's and not Compose's. */
  async function checkCreate(engine: EngineConnection, body: Buffer, name: string) {
    const create = strictBody(body);
    if (!isStrictObject(create)) refuse("body_invalid");
    const hostConfig = jsonField(create, "HostConfig");
    if (!isStrictObject(hostConfig)) refuse("create_refused");
    const image = jsonField(create, "Image");
    const mode = jsonField(hostConfig, "NetworkMode");
    // No NetworkMode means the default network; `container:` shares another namespace.
    if (typeof mode !== "string" || (mode !== "none" && !CAP_NAME.test(mode)))
      refuse("network_refused");
    // The field allowlist, then the runtime and the pinned image: in paired mode (isolated
    // placement) only runsc, so the guard holds even if a route reads a false fact as ok.
    checkCreateFields(create, {
      paired,
      images: pinned,
      egressImage: options.images.egress,
      name,
      maxima: options.maxima ?? DEFAULT_SANDBOX_MAXIMA,
    });
    const names = new Set<string>(mode === "none" ? [] : [mode]);
    const networking = jsonField(create, "NetworkingConfig");
    if (networking !== undefined && networking !== null) {
      if (!isStrictObject(networking)) refuse("body_invalid");
      const endpoints = jsonField(networking, "EndpointsConfig");
      if (endpoints !== undefined && endpoints !== null) {
        if (!isStrictObject(endpoints)) refuse("body_invalid");
        for (const name of Object.keys(endpoints)) names.add(name);
      }
    }
    // Networks are scoped by the create's name, as its mounts are (C4b): a device's instance
    // joins only its device's internal network, the device's egress proxy that network and the
    // egress network, and any other name no network at all.
    const owner = deviceOfContainer(name);
    const internal = owner && `cap-device-${owner.device}-net`;
    for (const network of names)
      if (
        owner === undefined ||
        (network !== internal && !(owner.kind === "egress" && network === egressNetwork))
      )
        refuse("network_refused");
    if (owner?.kind === "egress" && (mode !== egressNetwork || image !== options.images.egress))
      refuse("network_refused");
    // Only the egress proxy joins the egress network; anything else there skips the proxy.
    if (names.has(egressNetwork) && image !== options.images.egress) refuse("image_refused");
    for (const network of names) await checkNetwork(engine, network);
  }

  /**
   * A removal by container Id (C4b, review M1): forwarded only for a device's egress proxy on the
   * pinned egress image, inspected by that exact Id on the held connection. An Id that is already
   * gone is forwarded too: a full Id names one container for its lifetime, so the Engine's 404 is
   * the answer and nothing else can be removed.
   */
  async function checkEgressRemove(engine: EngineConnection, path: string) {
    const id = path.slice(`${DEVICE_ENGINE_API}/containers/`.length);
    if (!CONTAINER_ID.test(id)) refuse("request_refused");
    const found = await engineCall(engine, "GET", `${DEVICE_ENGINE_API}/containers/${id}/json`);
    if (found.status === 404) return;
    if (found.status !== 200) refuse("request_refused");
    let container: unknown;
    try {
      container = parseStrictJson(found.body, MAX_JSON_RESPONSE);
    } catch {
      refuse("request_refused");
    }
    const name = jsonField(container, "Name");
    const config = jsonField(container, "Config");
    if (
      jsonField(container, "Id") !== id ||
      typeof name !== "string" ||
      !name.startsWith("/") ||
      deviceOfContainer(name.slice(1))?.kind !== "egress" ||
      !isStrictObject(config) ||
      jsonField(config, "Image") !== options.images.egress
    )
      refuse("request_refused");
  }

  /** The bodies the guard decides on itself: strict JSON, then the per-route rule. */
  async function checkBody(
    engine: EngineConnection,
    { kind, path, query }: ReturnType<typeof matchRoute>,
    body: Buffer,
  ) {
    if (kind === "egress-remove") {
      if (body.length > 0) refuse("body_invalid");
      return checkEgressRemove(engine, path);
    }
    if (kind === "plain" || kind === "image-pull") {
      if (body.length > 0) refuse("body_invalid");
      // Device-only mode pins images too: a pull names exactly one of the pinned references.
      if (kind === "image-pull" && !pinned.includes(query.get("fromImage") ?? ""))
        refuse("image_refused");
      return;
    }
    if (kind === "container-create") return checkCreate(engine, body, query.get("name") ?? "");
    const parsed = strictBody(body);
    if (!isStrictObject(parsed)) refuse("body_invalid");
    if (kind === "network-create") {
      const name = jsonField(parsed, "Name");
      // Only a device's internal network or the one egress network (C4b).
      if (
        typeof name !== "string" ||
        (!DEVICE_NETWORK.test(name) && name !== egressNetwork) ||
        !hasKernelProfile(parsed, name, egressNetwork, "create")
      )
        refuse("network_refused");
    }
    if (kind === "volume-create") checkVolumeCreate(parsed, options.volumeDriver);
    if (kind === "exec-create") checkExecCreate(parsed);
    // A plain exec start hijacks the connection unless detached; only the upgrade path attaches.
    if (kind === "exec-start" && jsonField(parsed, "Detach") !== true) refuse("request_refused");
  }

  async function requestBody(req: IncomingMessage): Promise<Buffer> {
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

  /** The held Engine connection, opened on first use and never redialled. */
  function engineFor(conn: Connection): Promise<EngineConnection> {
    if (!conn.engine) {
      const opened = openEngine();
      conn.engine = opened;
      opened.then(
        (held) => {
          held.socket.once("close", () => {
            conn.engineGone = true;
            // Never redial: the guard connection ends with its Engine connection.
            if (conn.state === "tunnel") return;
            if (!conn.busy) conn.client.end();
          });
          if (conn.client.destroyed) held.socket.destroy();
        },
        () => undefined,
      );
    }
    return conn.engine;
  }

  function terminate(conn: Connection) {
    conn.state = conn.state === "tunnel" ? "tunnel" : "refused";
    void conn.engine?.then(
      (engine) => engine.socket.destroy(),
      () => undefined,
    );
  }

  function answerRefusal(
    conn: Connection,
    res: ServerResponse,
    reason: GuardReason,
    close: boolean,
  ) {
    report(reason);
    if (close) terminate(conn);
    if (res.headersSent) {
      conn.client.destroy();
      return;
    }
    const body = refusalBody(reason);
    res.writeHead(403, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      ...(close && { Connection: "close" }),
    });
    res.end(body);
  }

  async function forward(
    conn: Connection,
    engine: EngineConnection,
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
  ) {
    const method = req.method ?? "";
    await checkBody(engine, matchRoute(method, req.url ?? ""), body);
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
      conn.state = "refused";
    }
    for await (const chunk of bodyChunks(engine.reader, head.framing)) {
      if (res.destroyed) refuse("engine_closed");
      if (!res.write(chunk)) await Promise.race([once(res, "drain"), once(res, "close")]);
    }
    res.end();
  }

  async function handle(conn: Connection, req: IncomingMessage, res: ServerResponse) {
    if (conn.client.destroyed) return;
    conn.busy = true;
    let bodyRead = false;
    try {
      if (conn.state === "refused") refuse("connection_refused");
      const url = req.url ?? "";
      if (req.method === "GET" && url === ATTEST_PATH) {
        // The caller proof comes before anything else: no header parsing, body or Engine.
        const challenge = conn.challenge;
        conn.challenge = undefined;
        const line = `${req.method} ${url} HTTP/${req.httpVersion}`;
        if (
          !verifyCaller(callerSecret, challenge, req.headersDistinct[CALLER_HEADER], line, now())
        ) {
          conn.state = "refused";
          refuse("caller_unauthenticated");
        }
      }
      bindSource(conn, req);
      const body = await requestBody(req);
      bodyRead = true;
      if (url.startsWith("/_capybara/")) {
        if (req.method === "GET" && url === CHALLENGE_PATH && body.length === 0) {
          conn.challenge = issueChallenge(now());
          const answer = JSON.stringify({ nonce: conn.challenge.nonce.toString("hex") });
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(answer),
          });
          res.end(answer);
          return;
        }
        if (req.method !== "GET" || url !== ATTEST_PATH || body.length > 0) {
          conn.state = "refused";
          refuse("attest_request_invalid");
        }
        const answer = JSON.stringify(await attest(conn));
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(answer),
        });
        res.end(answer);
        return;
      }
      gate(conn);
      await forward(conn, await engineFor(conn), req, res, body);
    } catch (error) {
      const reason = reasonOf(error, "engine_closed");
      answerRefusal(conn, res, reason, !bodyRead || !SOFT.has(reason) || conn.state === "refused");
    } finally {
      conn.busy = false;
      if (conn.engineGone && !conn.client.destroyed) conn.client.end();
      if (conn.unattestedExpired && conn.state !== "attested" && !conn.client.destroyed) {
        report("unattested_timeout");
        conn.client.destroy();
      }
    }
  }

  function rawRefusal(client: Socket, reason: GuardReason) {
    report(reason);
    const body = refusalBody(reason);
    client.end(
      `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  }

  /**
   * An upgrade request: only `POST /v1.44/exec/<id>/start`, the transport's one upgrade (spec
   * §2.7), on an attested connection. Node has detached its parser, so the connection is terminal
   * whatever the Engine answers: a 101 makes it a tunnel, anything else is relayed and closed. Client bytes past the request body reach the
   * Engine only after its 101, so they can never be read as another Engine request.
   */
  async function upgrade(conn: Connection, req: IncomingMessage, head: Buffer) {
    const client = conn.client;
    if (client.destroyed) return;
    conn.busy = true;
    try {
      bindSource(conn, req);
      gate(conn);
      const engine = await engineFor(conn);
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
      let bodyTimer: NodeJS.Timeout | undefined;
      const body = await Promise.race([
        clientReader.readExact(Number(length)),
        new Promise<never>((_, reject) => {
          bodyTimer = setTimeout(
            () => reject(new GuardRefusal("body_timeout")),
            UPGRADE_BODY_DEADLINE_MS,
          );
        }),
      ]).finally(() => clearTimeout(bodyTimer));
      if (!isStrictObject(strictBody(body))) refuse("body_invalid");
      if (engine.reader.buffered > 0) refuse("engine_response_invalid");
      const headers = forwardedHeaders(req);
      headers.push(["Connection", "Upgrade"], ["Upgrade", "tcp"], ["Content-Length", length]);
      engine.socket.write(requestHead("POST", url, headers));
      if (body.length) engine.socket.write(body);
      const answer = await readResponseHead(engine.reader);
      const lines = answer.rawHeaders.map(([name, value]) => `${name}: ${value}\r\n`).join("");
      if (answer.framing.kind !== "upgrade") {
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
        terminate(conn);
        return;
      }
      conn.state = "tunnel";
      const fromEngine = engine.reader.detach();
      const fromClient = clientReader.detach();
      client.write(`HTTP/1.1 101 ${STATUS_CODES[101]}\r\n${lines}\r\n`, "latin1");
      if (fromEngine.length) client.write(fromEngine);
      if (fromClient.length) engine.socket.write(fromClient);
      // The tunnel ends after its lifetime whatever flows; the kernel's calls take at most 60 s.
      const lifetime = setTimeout(() => {
        report("tunnel_expired");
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
    } catch (error) {
      const reason = reasonOf(error, "engine_closed");
      terminate(conn);
      if (!client.destroyed) rawRefusal(client, reason);
    } finally {
      conn.busy = false;
    }
  }

  const server = createServer({ maxHeaderSize: 16 * 1024, keepAlive: true });
  server.maxConnections = options.limits?.connections ?? MAX_GUARD_CONNECTIONS;
  // Over the cap a connection is refused, never queued (node destroys it on accept).
  server.on("drop", () => report("connection_refused"));
  server.on("connection", (client: Socket) => {
    client.on("error", () => client.destroy());
    const conn: Connection = {
      client,
      engine: undefined,
      challenge: undefined,
      state: "new",
      attestedAt: Number.NEGATIVE_INFINITY,
      source: undefined,
      queue: Promise.resolve(),
      busy: false,
      engineGone: false,
      unattested: undefined,
      unattestedTimer: undefined,
      unattestedExpired: false,
    };
    // A connection must attest within 5 s of its accept, whatever it asks meanwhile.
    conn.unattestedTimer = setTimeout(() => {
      if (conn.state === "attested") return;
      conn.unattestedExpired = true;
      if (conn.busy) return;
      report("unattested_timeout");
      client.destroy();
    }, UNATTESTED_TIMEOUT_MS);
    connections.set(client, conn);
    changes.emit("change");
    client.once("close", () => {
      connections.delete(client);
      settleUnattested(conn);
      if (typeof conn.source === "string") {
        const left = (sources.get(conn.source) ?? 1) - 1;
        if (left > 0) sources.set(conn.source, left);
        else {
          sources.delete(conn.source);
          attestBuckets.forget(conn.source);
        }
      }
      void conn.engine?.then(
        (held) => held.socket.destroy(),
        () => undefined,
      );
      changes.emit("change");
    });
  });
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const conn = connections.get(req.socket);
    if (!conn) {
      req.socket.destroy();
      return;
    }
    conn.queue = conn.queue.then(() => handle(conn, req, res));
  });
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const conn = connections.get(socket);
    if (!conn) {
      socket.destroy();
      return;
    }
    conn.queue = conn.queue.then(() => upgrade(conn, req, head));
  });

  await listenUnix(server, options.listen);
  return {
    server,
    close: async () => {
      const clients = [...connections.keys()];
      await closeServer(server, clients);
    },
    /** Test seam: resolves once the guard holds at most `count` connections. */
    async waitForConnections(count: number) {
      while (connections.size > count) await once(changes, "change");
    },
  };
}
