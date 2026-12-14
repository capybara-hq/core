import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, request } from "node:http";
import * as net from "node:net";
import { connect, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { Transform } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  classifyAddress,
  OPEN_PUBLIC_DENIED_CIDRS,
  type OperationRules,
  SANDBOX_FAKE_IP_DNS,
  type ServiceNetworkLoopbackPort,
  type ServiceNetworkProxy,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";
import { isDeviceAddress } from "../exec/local-address.js";
import { privateHostSpec } from "../exec/runtime-config.js";

import type { AccessReservation } from "./network-access.js";
import type { NetworkTiming } from "./network-scopes.js";

interface Guard {
  literalDenial(address: string, port: number): string | undefined;
  lookupFor(
    port: number,
  ): (
    host: string,
    options: object,
    callback: (error: Error | null, address: string) => void,
  ) => void;
}
type GuardFactory = (allow: (host: string, ip: string, port: number) => boolean) => Guard;

/** Load only the sealed worker's guard, including its local address checks and fake-IP resolver. */
export async function loadNetworkGuard(
  file: string,
  resolve?: (
    host: string,
    opts: unknown,
    cb: (error: null, addresses: { address: string; family: number }[]) => void,
  ) => void,
): Promise<GuardFactory> {
  const { createResolvedAddressGuard } = await import(pathToFileURL(file).href);
  return (allowResolved) =>
    createResolvedAddressGuard({
      resolvedAddressStrict: true,
      deniedResolvedAddresses: OPEN_PUBLIC_DENIED_CIDRS,
      fakeIpDoh: SANDBOX_FAKE_IP_DNS,
      allowResolved,
      resolve,
    });
}

export interface NetworkProxy {
  proxy: ServiceNetworkProxy;
  ready(dialLoopback: (port: number) => Socket, signal: AbortSignal): Promise<void>;
  updatePorts(grants: ServiceNetworkLoopbackPort[], timing: NetworkTiming, commit: boolean): void;
  close(): void;
}
const token = () => randomBytes(32).toString("base64url");
const key = (host: string, port: number) =>
  isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
const privateIP = (ip: string) => ["private", "cgnat", "ula"].includes(classifyAddress(ip));

// Process-wide bounds across every enrollment, service and scope. A timed-out OS
// lookup still counts until its callback returns, so hung DNS cannot queue unlimited work.
const MAX_SOCKETS = 512;
const MAX_LOOKUPS = 32;
const CONNECT_MS = 10000;
const IDLE_MS = 90000;
let listeners = 0;
let socketCount = 0;
let lookups = 0;
const metadataNames = new Set(privateHostSpec([]).unreportable);

function resolveOnce(guard: Guard, host: string, port: number) {
  return new Promise<string>((resolve, reject) => {
    if (lookups >= MAX_LOOKUPS) return reject(Error("Browser DNS capacity reached"));
    const timer = setTimeout(() => reject(Error("Browser DNS timeout")), CONNECT_MS);
    lookups++;
    try {
      guard.lookupFor(port)(host, {}, (err, address) => {
        clearTimeout(timer);
        lookups--;
        if (err) reject(err);
        else resolve(address);
      });
    } catch (e) {
      clearTimeout(timer);
      lookups--;
      reject(e);
    }
  });
}

/** Each listener owns exactly one scope. Name approvals bind to the requested name and
 * port. Resolve afresh and dial only that checked IP. No proxy credentials reach origins. */
export async function createNetworkProxy(
  hosts: readonly string[],
  network: OperationRules["publicNetwork"],
  factory: GuardFactory,
  live: () => boolean,
  dial = (ip: string, port: number) => connect(port, ip),
  interfaces = () =>
    Object.values(networkInterfaces()).flatMap((entries) => entries?.map((e) => e.address) ?? []),
  reserve?: (authority: string) => AccessReservation,
): Promise<NetworkProxy> {
  const challenge = `Basic realm="${token()}"`;
  const username = token(),
    password = token();
  const expected = Buffer.from(
    `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
  );
  const allowed = new Set(hosts);
  const guard = factory((host, ip, port) => privateIP(ip) && allowed.has(key(host, port)));
  const sockets = new Set<Socket>();
  let closed = false;
  const localSockets = new Map<Socket, number>();
  const ports = new Map<number, { until: number; expiresAt: number }>();
  let expiry: NodeJS.Timeout | undefined;
  function prune() {
    clearTimeout(expiry);
    let remaining = Infinity;
    for (const [port, d] of ports) {
      const ms = Math.min(d.until - performance.now(), d.expiresAt - Date.now());
      if (ms <= 0) ports.delete(port);
      else remaining = Math.min(ms, remaining);
    }
    for (const [socket, port] of localSockets) if (!ports.has(port)) socket.destroy();
    if (ports.size) expiry = setTimeout(prune, Math.max(1, Math.min(60000, remaining))).unref();
  }
  function granted(port: number) {
    const d = ports.get(port);
    if (!d) return false;
    if (performance.now() < d.until && Date.now() < d.expiresAt) return true;
    prune();
    return false;
  }
  // Charge both ends of a tunnel. When another listener starts, let existing
  // connections drain and apply the smaller share to new admissions.
  function atCapacity() {
    return (
      closed ||
      socketCount >= MAX_SOCKETS ||
      sockets.size >= Math.min(128, Math.floor(MAX_SOCKETS / Math.max(1, listeners)))
    );
  }
  function track(s: Socket) {
    if (atCapacity()) return s.destroy();
    socketCount++;
    sockets.add(s);
    s.setTimeout(IDLE_MS, () => s.destroy());
    s.once("close", () => {
      socketCount--;
      sockets.delete(s);
    });
    s.on("error", () => s.destroy());
    return s;
  }
  async function establish(client: Socket, target: Awaited<ReturnType<typeof destination>>) {
    const { ip, port } = target;
    const authorized = () => live() && (!target.local || granted(port));
    if (closed || !authorized() || client.destroyed || atCapacity()) throw Error();
    let reservation: AccessReservation | undefined;
    if (!target.local && privateIP(ip)) {
      if (!reserve) throw Error("Browser audit unavailable");
      reservation = reserve(target.authority);
    }
    let remote: Socket;
    try {
      if (!authorized()) throw Error();
      remote = track(dial(ip, port));
    } catch (e) {
      reservation?.cancel();
      throw e;
    }
    if (target.local) {
      for (const socket of [client, remote]) {
        localSockets.set(socket, port);
        socket.once("close", () => localSockets.delete(socket));
      }
    }
    client.once("close", () => remote.destroy());
    const check = () => {
      if (!closed && !client.destroyed && !remote.destroyed && authorized()) return true;
      client.destroy();
      remote.destroy();
      return false;
    };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => remote.destroy(), CONNECT_MS);
      remote.once("close", () => {
        clearTimeout(timer);
        reservation?.cancel();
        reject(Error("Browser connection closed"));
      });
      remote.once("connect", () => {
        clearTimeout(timer);
        try {
          reservation?.connected();
          reservation = undefined;
          resolve();
        } catch (e) {
          remote.destroy();
          reject(e);
        }
      });
    });
    if (!check()) throw Error();
    // Both halves must revalidate after wake, even before the watchdog runs.
    function gate() {
      return new Transform({
        transform(chunk, _encoding, done) {
          done(null, check() ? chunk : undefined);
        },
      });
    }
    return { remote, check, gate };
  }
  let probing = false;
  let overflow: Socket | undefined;
  function authenticated(req: IncomingMessage) {
    if (req.socket === overflow) return false;
    const supplied = Buffer.from(req.headers["proxy-authorization"] ?? "");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
  async function destination(req: IncomingMessage, tunnel: boolean) {
    if (closed || !live()) throw Error();
    const raw = req.url ?? "";
    if (tunnel && !/^(?:\[[0-9a-f:]+\]|[a-z0-9_.-]+):[1-9][0-9]{0,4}$/i.test(raw)) throw Error();
    const url = new URL(tunnel ? `http://${raw}` : raw);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port || 80);
    const authority = key(host, port);
    if (
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      metadataNames.has(host.replace(/\.$/, "")) ||
      (!isIP(host) &&
        (host.length > 253 || !host.split(".").every((label) => /^[a-z0-9_-]{1,63}$/.test(label))))
    )
      throw Error();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
      // URL canonicalization accepts short, decimal and hexadecimal aliases.
      const original = tunnel ? raw : /^http:\/\/([^/?#]+)/i.exec(raw)?.[1];
      if (
        !original ||
        !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9][0-9]{0,4})?$/.test(original) ||
        !granted(port)
      )
        throw Error();
      return { ip: host === "::1" ? "::1" : "127.0.0.1", port, url, local: true as const };
    }
    const publicAllowed =
      network === "open" ||
      network.allowlist.some((h) => (h.startsWith("*.") ? host.endsWith(h.slice(1)) : h === host));
    if (!publicAllowed && !allowed.has(authority)) throw Error();
    const ip = isIP(host) ? host : await resolveOnce(guard, host, port);
    if (
      !isIP(ip) ||
      ip.includes("%") ||
      isDeviceAddress(net, ip, interfaces()) ||
      (isIP(host) && guard.literalDenial(ip, port) !== undefined)
    )
      throw Error();
    if (
      !(classifyAddress(ip) === "public"
        ? publicAllowed
        : privateIP(ip) && !validatePrivateHost(authority).length && allowed.has(authority))
    )
      throw Error();
    return { ip, port, url, authority, local: false as const };
  }
  const server = createServer({ headersTimeout: 10000 }, async (req, res) => {
    res.setHeader("Connection", "close");
    if (!authenticated(req)) {
      res.writeHead(407, { "Proxy-Authenticate": challenge }).end();
      return;
    }
    try {
      const transfer = req.headers["transfer-encoding"];
      const hop = (req.headers.connection ?? "").split(",").map((h) => h.trim().toLowerCase());
      if (
        hop.includes("content-length") ||
        hop.includes("transfer-encoding") ||
        (transfer !== undefined &&
          (transfer.toLowerCase() !== "chunked" ||
            ["GET", "HEAD", "OPTIONS", "DELETE"].includes(req.method ?? "")))
      ) {
        res.writeHead(400).end();
        return;
      }
      const target = await destination(req, false);
      const { ip, port, url } = target;
      const { remote, check, gate } = await establish(req.socket, target);
      if (!check()) return;
      const headers: IncomingHttpHeaders = { ...req.headers, host: url.host, connection: "close" };
      for (const h of [
        "proxy-authorization",
        "proxy-connection",
        "proxy-authenticate",
        "upgrade",
        "keep-alive",
        "te",
        "trailer",
        "transfer-encoding",
      ] as const)
        delete headers[h];
      for (const h of hop) delete headers[h];
      headers.host = url.host;
      headers.connection = "close";
      if (transfer) headers["transfer-encoding"] = "chunked";
      const upstream = request(
        {
          host: ip,
          port,
          method: req.method,
          path: url.pathname + url.search,
          headers,
          createConnection: () => remote,
        },
        (response) => {
          if (!check()) return response.destroy();
          const headers = { ...response.headers, connection: "close" };
          delete headers["proxy-authenticate"];
          res.writeHead(response.statusCode === 407 ? 502 : (response.statusCode ?? 502), headers);
          response
            .on("error", () => res.destroy())
            .pipe(gate())
            .pipe(res);
        },
      );
      res.once("close", () => upstream.destroy());
      upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      req.pipe(gate()).pipe(upstream);
    } catch {
      res.writeHead(403).end();
    }
  });
  // One challenge-only slot remains available when the data share shrinks or fills.
  server.maxConnections = 129;
  server.on("connection", (s) => {
    if (!closed && probing && !overflow && atCapacity()) {
      overflow = s;
      s.on("error", () => s.destroy());
      s.setTimeout(1000, () => s.destroy());
      s.once("close", () => {
        overflow = undefined;
      });
    } else track(s);
  });
  server.on("connect", async (req, client, head) => {
    if (!authenticated(req)) {
      client.end(
        `HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${challenge}\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    try {
      const target = await destination(req, true);
      const { remote, check, gate } = await establish(req.socket, target);
      remote.once("close", () => client.destroy());
      if (!check()) return;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) remote.write(head);
      remote.pipe(gate()).pipe(client);
      client.pipe(gate()).pipe(remote);
    } catch {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Browser proxy failed to listen");
  listeners++;
  return {
    proxy: { server: `http://127.0.0.1:${address.port}`, username, password },
    // Linux mirrors host listeners asynchronously. Probe without credentials and
    // require this listener's random realm before disclosing its password to Chromium.
    async ready(dialLoopback, signal) {
      probing = true;
      try {
        for (;;) {
          signal.throwIfAborted();
          if (closed) throw Error("Browser proxy closed");
          const result = await new Promise<string | undefined>((resolve) => {
            const probe = request(
              {
                method: "HEAD",
                host: "127.0.0.1",
                port: address.port,
                createConnection: () => dialLoopback(address.port),
                signal,
              },
              (response) => {
                response.resume();
                resolve(response.headers["proxy-authenticate"] ?? "");
              },
            );
            probe.on("error", () => resolve(undefined));
            probe.end();
          });
          if (result === challenge) return;
          if (result !== undefined) throw Error("Unexpected browser proxy listener");
          await delay(40, undefined, { signal });
        }
      } finally {
        probing = false;
      }
    },
    updatePorts(grants, { receivedAt, wallAt, transportBoundMs }, commit) {
      if (closed) return;
      // Restrict immediately. Only the confirmed publication can add or extend.
      for (const port of ports.keys()) if (!grants.some((g) => g.port === port)) ports.delete(port);
      for (const { port, expiresAt } of grants) {
        const old = ports.get(port);
        if (!commit && !old) continue;
        const until = receivedAt + (expiresAt - wallAt) - transportBoundMs;
        const cap = old && (!commit || expiresAt <= old.expiresAt);
        ports.set(port, {
          expiresAt: cap ? Math.min(old.expiresAt, expiresAt) : expiresAt,
          until: cap ? Math.min(old.until, until) : until,
        });
      }
      prune();
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(expiry);
      listeners--;
      server.close();
      overflow?.destroy();
      for (const socket of sockets) socket.destroy();
    },
  };
}
