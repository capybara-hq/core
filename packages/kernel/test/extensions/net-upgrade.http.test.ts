import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { ExtensionWebSocket, ExtensionWebSocketCloseEvent } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { WebSocketServer } from "ws";
import { EXTENSION_NET_SEAMS, type ExtensionNetSeams } from "../../src/ctx/net.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KernelEvents } from "../../src/infra/events/kernel-events.js";
import { createLogger } from "../../src/log.js";
import { wsClient } from "../fixtures/plugins/ws-client/index.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { selfSigned } from "../net/self-signed.js";

// Brokered egress upgrades at kernel level (plan task 3.1c): an in-process fixture extension
// opens ctx.net.websocket against a fake WebSocket server (the upgrade connector's dial seam sends
// the checked address to it). Messages flow both ways; the kernel's revocation path and a reload
// close the socket with the kernel's codes; the org's bytes reach the usage counters.

const WS_CLIENT = fileURLToPath(new URL("../fixtures/plugins/ws-client/index.ts", import.meta.url));
const HOST = "socket.example";
const HOST_IP = "93.184.216.34";
/** A name the fake DNS answers with a private address. */
const PRIVATE_HOST = "internal.example";
const { cert, key } = selfSigned([HOST], ["127.0.0.1"]);

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let server: Server;
let port: number;
let orgId: string;
const peers: WebSocket[] = [];
const peerCloses: number[] = [];
const sockets = new Set<Socket>();
/** The checked addresses the kernel dialed. */
const dialed: string[][] = [];

const closeEvent = (ws: ExtensionWebSocket) =>
  new Promise<ExtensionWebSocketCloseEvent>((resolve) =>
    ws.addEventListener("close", resolve, { once: true }),
  );
const ctx = () => {
  const current = wsClient().ctx;
  if (!current?.net.websocket) throw new Error("the fixture's ctx.net.websocket is missing");
  return current;
};
/** Opens a socket; an org-bound one inside the org's scope, as the kernel runs org callbacks. */
const open = (opts: { orgId?: string } = {}) => {
  const connect = () =>
    ctx().net.websocket?.(`wss://${HOST}:${port}/feed`, opts) as Promise<ExtensionWebSocket>;
  return opts.orgId === undefined ? connect() : withOrgScope(opts.orgId, connect);
};

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  server = createHttpsServer({ cert, key });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    peers.push(ws);
    ws.on("message", (data, binary) => ws.send(data, { binary }));
    ws.on("close", (code) => peerCloses.push(code));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  const seams: ExtensionNetSeams = {
    lookup: async (host) => {
      if (host === PRIVATE_HOST) return [{ address: "10.20.0.1", family: 4 }];
      if (host !== HOST) throw new Error(`no such host ${host}`);
      return [{ address: HOST_IP, family: 4 }];
    },
    upgrade: {
      ca: cert,
      dial: (ips, target) => {
        dialed.push([...ips]);
        return { address: "127.0.0.1", port: target };
      },
    },
  };
  k = await startKernel(runConfig({ pg: pgc.url, redis: rd.url }, { extensions: [WS_CLIENT] }), {
    env: {},
    logger: createLogger("error", { write: () => {} }),
    overrides: [{ provide: EXTENSION_NET_SEAMS, useValue: seams }],
  });
  raw = createDb(pgc.url, 2);
  const accounts = accountsFor(kernelDb(raw));
  await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
  orgId = await createOrg(await session(k, "owner"));
});

afterAll(async () => {
  await k?.close();
  for (const socket of sockets) socket.destroy();
  await new Promise((r) => server?.close(r));
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("ctx.net.websocket in a running kernel", () => {
  it("exchanges messages with the fake server over the checked address", async () => {
    const ws = await open({ orgId });
    expect(dialed.at(-1)).toEqual([HOST_IP]);
    const reply = new Promise((resolve) =>
      ws.addEventListener("message", (e) => resolve(e.data), { once: true }),
    );
    ws.send("hello kernel");
    expect(await reply).toBe("hello kernel");
    await waitFor(async () => peers.length === 1, 5_000, "the server side");
    const pushed = new Promise((resolve) =>
      ws.addEventListener("message", (e) => resolve(e.data), { once: true }),
    );
    peers[0]?.send("from the server");
    expect(await pushed).toBe("from the server");
    ws.close();
  });

  it("closes the socket with 1008 when the kernel revokes the extension's network for the org", async () => {
    const ws = await open({ orgId });
    const closed = closeEvent(ws);
    k.app.get(ExtensionHost).revokeIsolatedInvocations({ plugin: "ws-client", orgId });
    expect(await closed).toMatchObject({ code: 1008, reason: "permission revoked" });
    await waitFor(async () => peerCloses.includes(1008), 5_000, "the peer to see 1008");
  });

  it("closes only that org's socket when the extension is disabled for an org", async () => {
    const forOrg = await open({ orgId });
    const deployment = await open();
    const closed = closeEvent(forOrg);
    // emitted in the org's scope, as the org config service does when an org disables it
    await withOrgScope(orgId, () =>
      k.app.get(KernelEvents).emit("extension.org-disabled", { orgId, plugin: "ws-client" }),
    );
    expect((await closed).code).toBe(1008);
    expect(deployment.readyState).toBe(1);
    deployment.close();
  });

  it("refuses a private destination before connecting", async () => {
    const before = dialed.length;
    await expect(ctx().net.websocket?.(`wss://${PRIVATE_HOST}:${port}/feed`)).rejects.toMatchObject(
      { name: "NetDeniedError", code: "net.private_address" },
    );
    expect(dialed).toHaveLength(before);
  });

  it("closes the socket with 1001 when the extension reloads, and the new instance connects", async () => {
    const before = wsClient().setups;
    const ws = await open();
    const closed = closeEvent(ws);
    await k.app.get(ExtensionHost).reload("ws-client");
    expect(await closed).toMatchObject({ code: 1001, reason: "going away" });
    expect(wsClient().setups).toBe(before + 1);
    const again = await open();
    expect(again.readyState).toBe(1);
    again.close();
  });

  it("records the org's bytes in the usage counters", async () => {
    const ws = await open({ orgId });
    const reply = new Promise((resolve) =>
      ws.addEventListener("message", (e) => resolve(e.data), { once: true }),
    );
    ws.send("metered");
    await reply;
    ws.close();
    // the host's close makes the last usage flush
    await k.close();
    const rows = await sql<{ counter: string; amount: string }>`
      SELECT counter, SUM(amount)::text AS amount FROM capybara.extension_usage
       WHERE plugin = 'ws-client' AND org_id = ${orgId}
       GROUP BY counter ORDER BY counter
    `.execute(raw);
    const byCounter = Object.fromEntries(rows.rows.map((r) => [r.counter, Number(r.amount)]));
    // "hello kernel" both ways, "from the server" in, "metered" both ways
    expect(byCounter).toEqual({
      net_bytes_in: "hello kernel".length + "from the server".length + "metered".length,
      net_bytes_out: "hello kernel".length + "metered".length,
    });
  });
});
