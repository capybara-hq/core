import { EventEmitter, once } from "node:events";
import { lstat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection, type Socket } from "node:net";
import {
  CALLER_HEADER,
  CHALLENGE_PATH,
  type Challenge,
  issueChallenge,
  MIN_CALLER_SECRET_BYTES,
  verifyCaller,
} from "./caller.js";
import type { SandboxMaxima } from "./create-body.js";
import { ensureEngineKey } from "./engine-identity.js";
import { ByteReader, type EngineConnection } from "./engine-wire.js";
import {
  forwardRequest,
  forwardUpgrade,
  refusalBody,
  requestBody,
  SOURCE_HEADER,
  TUNNEL_LIFETIME_MS,
  UPGRADE_BODY_DEADLINE_MS,
} from "./guard-http.js";
import { type GuardPolicyConfig, MAX_REQUEST_BODY, measureEngine } from "./guard-policy.js";
import { DEFAULT_EGRESS_NETWORK } from "./networks.js";
import { TokenBuckets } from "./rate.js";
import { type GuardReason, GuardRefusal, reasonOf, refuse } from "./reasons.js";
import { closeServer, listenUnix } from "./unix-listen.js";

export { MAX_REQUEST_BODY, SOURCE_HEADER, TUNNEL_LIFETIME_MS, UPGRADE_BODY_DEADLINE_MS };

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

function writeJson(res: ServerResponse, status: number, body: string, close = false) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    ...(close && { Connection: "close" }),
  });
  res.end(body);
}

/** S6: the Engine socket is checked with lstat on every open. */
async function openEngineSocket(
  engineSocket: string,
  ownerUid: number,
  engineGid: number,
): Promise<EngineConnection> {
  const info = await lstat(engineSocket).catch(() => refuse("engine_socket_unsafe"));
  if (
    !info.isSocket() ||
    info.uid !== ownerUid ||
    info.gid !== engineGid ||
    (info.mode & 0o002) !== 0
  )
    refuse("engine_socket_unsafe");
  const socket = createConnection(engineSocket);
  socket.on("error", () => socket.destroy());
  await once(socket, "connect").catch(() => refuse("engine_unreachable"));
  return { socket, reader: new ByteReader(socket) };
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
  const sources = new Map<string, number>();
  const changes = new EventEmitter();

  const policy: GuardPolicyConfig = {
    paired: options.probeSocket !== undefined,
    pinned: [options.images.sandbox, options.images.egress],
    egressImage: options.images.egress,
    egressNetwork: options.egressNetwork ?? DEFAULT_EGRESS_NETWORK,
    volumeDriver: options.volumeDriver,
    maxima: options.maxima,
  };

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

  function bindSource(conn: Connection, req: IncomingMessage) {
    const values = req.headersDistinct[SOURCE_HEADER];
    if (values && values.length !== 1) refuse("source_invalid");
    const value = values?.[0] ?? null;
    if (value === null ? options.allowMissingSourceForTests !== true : !SOURCE.test(value))
      refuse("source_invalid");
    if (conn.source !== undefined) {
      if (conn.source !== value) refuse("source_invalid");
      return;
    }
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
  }

  function gate(conn: Connection) {
    if (conn.state === "refused") refuse("connection_refused");
    if (conn.state !== "attested") refuse("not_attested");
    if (now() - conn.attestedAt > maxAge) refuse("attest_stale");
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
      const answer = await Promise.race([
        measureEngine(engine, {
          keyPath: options.keyPath,
          deploymentId: options.deploymentId,
          images: options.images,
          probeSocket: options.probeSocket,
          probeMs,
          allowMissingSourceForTests: options.allowMissingSourceForTests,
        }),
        deadline,
      ]);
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

  /** The held Engine connection, opened on first use and never redialled. */
  function engineFor(conn: Connection): Promise<EngineConnection> {
    if (!conn.engine) {
      const opened = openEngineSocket(options.engineSocket, ownerUid, options.engineGid);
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
    writeJson(res, 403, refusalBody(reason), close);
  }

  async function handleInternalRoute(
    conn: Connection,
    req: IncomingMessage,
    res: ServerResponse,
    url: string,
    body: Buffer,
  ) {
    if (req.method === "GET" && url === CHALLENGE_PATH && body.length === 0) {
      conn.challenge = issueChallenge(now());
      writeJson(res, 200, JSON.stringify({ nonce: conn.challenge.nonce.toString("hex") }));
      return;
    }
    if (req.method !== "GET" || url !== ATTEST_PATH || body.length > 0) {
      conn.state = "refused";
      refuse("attest_request_invalid");
    }
    writeJson(res, 200, JSON.stringify(await attest(conn)));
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
        await handleInternalRoute(conn, req, res, url, body);
        return;
      }
      gate(conn);
      await forwardRequest(await engineFor(conn), req, res, body, policy, () => {
        conn.state = "refused";
      });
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
   * whatever the Engine answers: a 101 makes it a tunnel, anything else is relayed and closed.
   * Client bytes past the request body reach the Engine only after its 101, so they can never be
   * read as another Engine request.
   */
  async function upgrade(conn: Connection, req: IncomingMessage, head: Buffer) {
    const client = conn.client;
    if (client.destroyed) return;
    conn.busy = true;
    try {
      bindSource(conn, req);
      gate(conn);
      const engine = await engineFor(conn);
      await forwardUpgrade(client, engine, req, head, {
        onTunnel: () => {
          conn.state = "tunnel";
        },
        onTerminate: () => terminate(conn),
        report,
      });
    } catch (error) {
      const reason = reasonOf(error, "engine_closed");
      terminate(conn);
      if (!client.destroyed) rawRefusal(client, reason);
    } finally {
      conn.busy = false;
    }
  }

  function registerConnection(client: Socket) {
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
  }

  const server = createServer({ maxHeaderSize: 16 * 1024, keepAlive: true });
  server.maxConnections = options.limits?.connections ?? MAX_GUARD_CONNECTIONS;
  // Over the cap a connection is refused, never queued (node destroys it on accept).
  server.on("drop", () => report("connection_refused"));
  server.on("connection", registerConnection);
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
