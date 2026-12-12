import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { linkSignals } from "../../kernel/src/linked-signal.js";
import { engineExchange, type FakeEngineBinding } from "../../kernel/src/net/device-engine.js";
import { NetDeniedError } from "../../kernel/src/net/public-address.js";
import { pairingSockets } from "./fixtures/engine-pairing.js";

let lab: Awaited<ReturnType<typeof pairingSockets>>;
beforeEach(async () => {
  lab = await pairingSockets();
});
afterEach(async () => {
  vi.useRealTimers();
  await lab?.close();
});

async function connect() {
  const client = createConnection(lab.paths.relay);
  await once(client, "connect");
  return client;
}

function get(path: string) {
  return `GET ${path} HTTP/1.1\r\nHost: fake\r\n\r\n`;
}

async function receive(socket: Socket, expected: string) {
  const size = Buffer.byteLength(expected);
  for (;;) {
    const chunk = socket.read(size);
    if (chunk) {
      expect(chunk.toString()).toBe(expected);
      return;
    }
    if (socket.destroyed || socket.readableEnded) throw new Error("Early EOF");
    await once(socket, "readable");
  }
}

async function request(client: Socket, path: string, body: string) {
  client.write(get(path));
  await receive(
    client,
    `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

const path = "/v1.44/version";

async function exchange(clients: Socket[], isolation: string, pin: string) {
  const binding: FakeEngineBinding = {
    direct: async (_endpoint, signal) => {
      const client = createConnection({ path: lab.paths.relay, signal });
      await once(client, "connect");
      clients.push(client);
      return client;
    },
    isolationId: async () => isolation,
  };
  const link = linkSignals();
  try {
    return await engineExchange(
      binding,
      {
        endpoint: `unix://${lab.paths.relay}`,
        apiPrefix: "/v1.44",
        identity: { engineId: pin },
        plugins: ["device-docker"],
      },
      true,
      "GET /version",
      path,
      undefined,
      link,
      1000,
    );
  } finally {
    link.dispose();
  }
}

it.each([
  { scenario: "identity collision", isolation: "canary-a", pin: "canary-a" },
  { scenario: "incorrect pin", isolation: "canary-b", pin: "canary-c" },
])("engineExchange rejects $scenario before any business write", async ({ isolation, pin }) => {
  const clients: Socket[] = [];
  const result = exchange(clients, isolation, pin);
  await expect(result).rejects.toBeInstanceOf(NetDeniedError);
  await expect(result).rejects.toMatchObject({
    code: "net.private_address",
    host: "device-engine",
  });

  // Drain both sides before checking negative evidence. Compare actual client
  // writes and all received bytes with only the two complete probe frames.
  await lab.waitFor((e) => e.at === "relay" && e.kind === "close");
  await lab.waitFor((e) => e.at === "a" && e.kind === "close");
  expect(clients).toHaveLength(1);
  expect(clients[0]?.bytesWritten).toBe(lab.probeBytes.relay);
  expect(lab.received).toEqual(lab.probeBytes);
  expect(lab.events.filter((e) => e.kind === "forward").map((e) => e.path)).toEqual([
    "/_ping",
    "/info",
  ]);
  const probes = lab.events.filter((e) => e.at !== "relay" && e.kind === "probe");
  expect(probes.map((e) => e.path)).toEqual(["/_ping", "/info"]);
  expect(lab.events.filter((e) => e.kind === "business" || e.kind === "upgrade")).toEqual([]);
});

it("counts a partial business write even without a complete request frame", async () => {
  const client = await connect();
  await request(client, "/info", '{"ID":"canary-a"}');
  client.end("G");
  await lab.waitFor((e) => e.at === "relay" && e.kind === "close");
  expect(lab.received.relay - lab.probeBytes.relay).toBe(1);
  expect(lab.events.some((e) => e.kind === "business")).toBe(false);
});

it.each([
  { swap: false, scenario: "stable relay preserves the measured backend socket" },
  { swap: true, scenario: "switching relay defeats frontend reuse and must stay unsupported" },
])("engineExchange: $scenario", async ({ swap }) => {
  lab.route = (request) => (swap && request.path === path ? "b" : "a");
  // Deliberately violate the fake binding's direct-backend promise. Even a
  // matching pin and a successful reply cannot certify this relay for use.
  const clients: Socket[] = [];
  const result = await exchange(clients, "canary-b", "canary-a");
  expect(result.status).toBe(200);
  expect(clients).toHaveLength(1);
  const front = lab.events.filter(
    (e) => e.at === "relay" && (e.kind === "probe" || e.kind === "business"),
  );
  expect(front.map((e) => e.path)).toEqual(["/_ping", "/info", path]);
  expect(new Set(front.map((e) => e.serial)).size).toBe(1);
  const probes = lab.events.filter((e) => e.kind === "probe" && e.at === "a");
  const business = lab.events.filter((e) => e.kind === "business");
  expect(probes.map((e) => e.path)).toEqual(["/_ping", "/info"]);
  expect(probes[0]?.serial).toEqual(probes[1]?.serial);
  expect(lab.events.filter((e) => e.kind === "accept" && e.at === "relay")).toHaveLength(1);
  expect(lab.events.filter((e) => e.kind === "forward" && e.path === path)).toHaveLength(1);
  expect(business.map((e) => e.at)).toEqual(["relay", swap ? "b" : "a"]);
  const sameBackend = business[1]?.serial === probes[1]?.serial;
  expect(sameBackend).toBe(!swap);
  await lab.waitFor((e) => e.kind === "close" && e.serial === business[1]?.serial);
  await lab.close();
  expect(lab.openSockets).toBe(0);
  await expect(stat(lab.paths.relay)).rejects.toMatchObject({ code: "ENOENT" });
});

it("can switch only on reconnect without replaying an operation", async () => {
  lab.route = ({ connection }) => (connection === 1 ? "a" : "b");
  const first = await connect();
  await request(first, "/info", '{"ID":"canary-a"}');
  first.destroy();
  const next = await connect();
  await request(next, "/info", '{"ID":"canary-b"}');
  expect(lab.events.filter((e) => e.kind === "probe" && e.at !== "relay").map((e) => e.at)).toEqual(
    ["a", "b"],
  );
  expect(lab.events.some((e) => e.kind === "business")).toBe(false);
});

it.each([
  "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{}",
  "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{",
  "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}extra",
])("relays scripted malformed frames verbatim %#", async (raw) => {
  lab.scripts.a.push({ raw, end: true });
  const client = await connect();
  client.write(get("/info"));
  let bytes = "";
  for await (const chunk of client) bytes += chunk;
  expect(bytes).toBe(raw);
});

it("pauses engine reads and advances the response deadline without sleeping", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 0 });
  lab.pause("a");
  lab.scripts.a.push({ delay: 50 });
  const client = await connect();
  client.write(get("/_ping"));
  await lab.waitFor((e) => e.kind === "forward");
  await lab.waitFor((e) => e.at === "a" && e.kind === "accept");
  vi.advanceTimersByTime(10);
  expect(lab.events.some((e) => e.at === "a" && e.kind === "probe")).toBe(false);
  lab.resume("a");
  const probe = await lab.waitFor((e) => e.at === "a" && e.kind === "probe");
  expect(probe.time).toBe(10);
  vi.advanceTimersByTime(49);
  expect(lab.events.some((e) => e.kind === "reply")).toBe(false);
  vi.advanceTimersByTime(1);
  await receive(client, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK");
  expect(lab.events.find((e) => e.kind === "reply")?.time).toBe(60);
});

it("propagates abrupt loss during a delayed probe without redial", async () => {
  lab.scripts.a.push({ delay: 60000 });
  const client = await connect();
  const closed = once(client, "close");
  client.resume();
  client.write(get("/info"));
  const probe = await lab.waitFor((e) => e.kind === "probe" && e.at === "a");
  lab.drop(probe.serial);
  await closed;
  expect(lab.events.filter((e) => e.kind === "accept")).toHaveLength(2);
  expect(lab.events.some((e) => e.kind === "reply")).toBe(false);
});

it("keeps a split POST body and duplex bytes distinct from subsequent requests", async () => {
  const client = await connect();
  const body = '{"Detach":false,"Tty":false}';
  client.write(
    `POST /exec/abc/start HTTP/1.1\r\nHost: fake\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${body.length}\r\n\r\n{`,
  );
  client.write(`${body.slice(1)}hello`);
  await receive(
    client,
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nhello",
  );
  client.write(get("/info"));
  await receive(client, get("/info"));
  expect(lab.events.filter((e) => e.kind === "business").map((e) => e.at)).toEqual(["relay", "a"]);
  expect(lab.events.filter((e) => e.kind === "upgrade").map((e) => e.at)).toEqual(["relay", "a"]);
  expect(lab.events.some((e) => e.kind === "probe")).toBe(false);
});

it("does not echo early tunnel data before the delayed 101", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  lab.scripts.b.push({ delay: 25 });
  lab.route = () => "b";
  const client = await connect();
  client.write(
    "POST /exec/abc/start HTTP/1.1\r\nHost: fake\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\ninput",
  );
  const upgrade = await lab.waitFor((e) => e.kind === "upgrade" && e.at === "b");
  vi.advanceTimersByTime(25);
  await receive(
    client,
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\ninput",
  );
  const closed = once(client, "close");
  client.resume();
  lab.drop(upgrade.serial);
  await closed;
  expect(lab.events.filter((e) => e.kind === "forward").map((e) => e.target)).toEqual(["b"]);
});

it("distinguishes a relay write from a daemon read at shutdown", async () => {
  lab.pause("b");
  lab.route = () => "b";
  const client = await connect();
  client.write(get("/version"));
  await lab.waitFor((e) => e.kind === "forward" && e.target === "b");
  await lab.waitFor((e) => e.at === "b" && e.kind === "accept");
  await lab.close();
  expect(lab.events.filter((e) => e.kind === "business").map((e) => e.at)).toEqual(["relay"]);
  const serials = (kind: string) =>
    lab.events
      .filter((e) => e.kind === kind)
      .map((e) => e.serial)
      .sort();
  expect(serials("close")).toEqual(serials("accept"));
  expect(lab.openSockets).toBe(0);
  client.destroy();
});
