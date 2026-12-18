import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { connect, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createNetworkProxy,
  loadNetworkGuard,
  type NetworkProxy,
} from "../src/services/network-proxy.js";
import { NetworkScopes } from "../src/services/network-scopes.js";
import { predicate } from "./helpers/private-host-predicate.js";

const guardPath = join(
  dirname(createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime/package.json")),
  "dist/sandbox/resolved-address-guard.js",
);
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
async function fixture(hosts: string[], address = "10.1.2.3", local?: () => string[]) {
  const origins: Socket[] = [];
  const seen: string[] = [];
  const recorded: string[] = [];
  const target = createServer((req, res) => res.end(JSON.stringify(req.headers)));
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  cleanup.push(() => {
    target.closeAllConnections();
    target.close();
  });
  const guard = await loadNetworkGuard(guardPath, (_host, _opts, cb) =>
    cb(null, [{ address, family: address.includes(":") ? 6 : 4 }]),
  );
  const proxy = await createNetworkProxy(
    hosts,
    { allowlist: ["*.example.org"] },
    guard,
    () => true,
    (ip, port) => {
      seen.push(`${ip}:${port}`);
      const socket = connect((target.address() as { port: number }).port, "127.0.0.1");
      origins.push(socket);
      return socket;
    },
    local,
    (authority) => ({ connected: () => recorded.push(authority), cancel: () => {} }),
  );
  cleanup.push(() => proxy.close());
  return { proxy, seen, recorded, origins };
}
function auth(p: NetworkProxy) {
  return `Basic ${Buffer.from(`${p.proxy.username}:${p.proxy.password}`).toString("base64")}`;
}
async function get(p: NetworkProxy, host: string, credentials = p) {
  const req = request(p.proxy.server, {
    path: `http://${host}/path`,
    headers: { "Proxy-Authorization": auth(credentials) },
  });
  req.end();
  const [response] = await once(req, "response");
  let body = "";
  for await (const chunk of response) body += chunk;
  return {
    status: response.statusCode,
    body,
    ...(response.statusCode === 407 && { challenge: response.headers["proxy-authenticate"] }),
  };
}
async function tunnel(p: NetworkProxy, credentials = p, path = "nas:443") {
  const req = request(p.proxy.server, {
    method: "CONNECT",
    path,
    headers: { "Proxy-Authorization": auth(credentials) },
  });
  req.end();
  const [res, socket] = await once(req, "connect");
  return {
    challenge: res.headers["proxy-authenticate"],
    status: res.statusCode,
    socket: socket as Socket,
  };
}
it("pins the approved DNS answer and port without forwarding proxy credentials", async () => {
  const { proxy, seen } = await fixture(["nas:9080"]);
  expect(await get(proxy, "nas:9080")).toEqual({
    status: 200,
    body: expect.stringContaining('"host":"nas:9080"'),
  });
  expect((await get(proxy, "nas:9080")).body).not.toContain(auth(proxy));
  for (const h of ["nas", "nas:9081", "10.1.2.3:9080", "other:9080"])
    expect((await get(proxy, h)).status).toBe(403);
  expect(seen).toEqual(["10.1.2.3:9080", "10.1.2.3:9080"]);
});
it("keeps public allowlists separate from exact private approvals", async () => {
  const { proxy } = await fixture(["nas:80"], "8.8.8.8");
  expect((await get(proxy, "a.example.org")).status).toBe(200);
  expect((await get(proxy, "nas")).status).toBe(403);
  expect((await get(proxy, "example.org")).status).toBe(403);
});
it.each([
  "169.254.169.254",
  "100.100.100.200",
  "168.63.129.16",
  "fd00:ec2::254",
  "fe80::1",
  "::ffff:169.254.0.1",
  "127.0.0.1",
  "::1",
])("denies %s even behind an approved name", async (ip) => {
  const { proxy, seen } = await fixture(["nas:80"], ip);
  expect((await get(proxy, "nas")).status).toBe(403);
  expect(seen).toEqual([]);
});
it("isolates credentials and destroys live CONNECT tunnels on withdrawal", async () => {
  const { proxy } = await fixture(["nas:443"]);
  const other = (await fixture(["other:443"])).proxy;
  expect((await get(proxy, "nas", other)).status).toBe(407);
  expect((await tunnel(proxy, other)).status).toBe(407);
  expect((await tunnel(other)).status).toBe(403);
  const { socket, status } = await tunnel(proxy);
  expect(status).toBe(200);
  socket.resume();
  const closed = once(socket, "close");
  proxy.close();
  await closed;
  await expect(tunnel(proxy)).rejects.toThrow();
});
it("verifies the namespace listener without sending credentials to a port squatter", async () => {
  const { proxy } = await fixture(["nas:80"]);
  let leaked = false;
  const fake = createServer((req, res) => {
    leaked = !!req.headers["proxy-authorization"];
    res.writeHead(407).end();
  });
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  cleanup.push(() => fake.close());
  await expect(
    proxy.ready(
      () => connect((fake.address() as { port: number }).port, "127.0.0.1"),
      AbortSignal.timeout(500),
    ),
  ).rejects.toThrow();
  expect(leaked).toBe(false);
  await proxy.ready((port) => connect(port, "127.0.0.1"), AbortSignal.timeout(500));
});
it.each([
  ["10.1.2.3", "10.1.2.3"],
  ["fd01::2", "fd01:0::2"],
  ["::ffff:a01:203", "10.1.2.3"],
  ["::a01:203", "10.1.2.3"],
  ["2002:a01:203::1", "10.1.2.3"],
])("rechecks interface addresses before dialing %s", async (ip, local) => {
  const interfaces: string[] = ["127.0.0.1"];
  const { proxy, seen } = await fixture(["nas:80"], ip, () => interfaces);
  expect((await get(proxy, "nas")).status).toBe(200);
  interfaces.push(local);
  expect((await get(proxy, "nas")).status).toBe(403);
  expect(seen).toHaveLength(1);
});
it("refuses approved device literals and names on a shared proxy", async () => {
  const local = (await fixture(["10.1.2.3:80"], "10.1.2.3", () => ["::1", "10.1.2.3"])).proxy;
  expect((await get(local, "10.1.2.3")).status).toBe(403);
  const shared = (await fixture([])).proxy;
  expect((await get(shared, "a.example.org")).status).toBe(403);
});
it("keeps a per-listener realm across HTTP and CONNECT challenges", async () => {
  const { proxy } = await fixture(["nas:443"]);
  const other = (await fixture([])).proxy;
  expect((await get(proxy, "nas", other)).challenge).toBe((await tunnel(proxy, other)).challenge);
});
it("accepts a public CDN name outside the private grammar", async () => {
  const { proxy } = await fixture([], "8.8.8.8");
  expect((await get(proxy, "a_b.example.org")).status).toBe(200);
});
it.each(["GET", "HEAD", "DELETE", "OPTIONS"])(
  "rejects ambiguous chunked %s bodies",
  async (method) => {
    const { proxy, seen } = await fixture(["nas:80"]);
    const req = request(proxy.proxy.server, {
      method,
      path: "http://nas/",
      headers: { "Proxy-Authorization": auth(proxy), "Transfer-Encoding": "chunked" },
    });
    req.end("body");
    const [res] = await once(req, "response");
    res.resume();
    expect(res.statusCode).toBe(400);
    expect(seen).toEqual([]);
  },
);

it("leaves the shared sandbox worker guard closed to the same private destination", async () => {
  const { proxy } = await fixture(["nas:443"]);
  const { allow } = predicate([]);
  const factory = await loadNetworkGuard(guardPath, (_name, _options, callback) =>
    callback(null, [{ address: "10.1.2.3", family: 4 }]),
  );
  const shared = factory(allow);
  const active = await tunnel(proxy);
  expect(active.status).toBe(200);
  try {
    expect(shared.literalDenial("10.1.2.3", 443)).toBeTypeOf("string");
    await expect(
      new Promise((resolve, reject) =>
        shared.lookupFor(443)("nas", {}, (error, address) =>
          error ? reject(error) : resolve(address),
        ),
      ),
    ).rejects.toThrow();
  } finally {
    active.socket.destroy();
  }
});

it("bounds pending DNS across listeners and never dials a timed out answer", async () => {
  const waiting: (() => void)[] = [];
  let notify!: () => void;
  const full = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const guard = await loadNetworkGuard(guardPath, (_host, _options, cb) => {
    waiting.push(() => cb(null, [{ address: "10.1.2.3", family: 4 }]));
    if (waiting.length === 32) notify();
  });
  const dial = vi.fn(() => {
    throw Error("Unexpected dial");
  });
  const make = () => createNetworkProxy(["nas:80"], "open", guard, () => true, dial);
  const a = await make(),
    b = await make();
  cleanup.push(() => {
    a.close();
    b.close();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const requests = Promise.all(Array.from({ length: 32 }, () => get(a, "nas")));
    await full;
    expect((await get(b, "nas")).status).toBe(403);
    vi.advanceTimersByTime(10000);
    expect((await requests).every((r) => r.status === 403)).toBe(true);
    for (const answer of waiting) answer();
    expect(dial).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([[], ["192.168.4.2"]].map((values) => ({ values })))(
  "denies private dials with an incomplete interface list $values",
  async ({ values }) => {
    const { proxy, seen } = await fixture(["nas:80"], "10.1.2.3", () => values);
    expect((await get(proxy, "nas")).status).toBe(403);
    expect(seen).toEqual([]);
    const shared = await loadNetworkGuard(guardPath);
    const { allow } = predicate(["10.1.2.3:80"], () => values);
    expect(shared(allow).literalDenial("10.1.2.3", 80)).toBeTypeOf("string");
    expect(allow("localhost", "127.0.0.1", 80)).toBe(true);
  },
);

it("counts both sides of each tunnel against the scope share without starving another", async () => {
  // Sixteen active scopes get 32 sockets apiece. A CONNECT tunnel holds two.
  const guard = await loadNetworkGuard(guardPath);
  const extra = await Promise.all(
    Array.from({ length: 14 }, () => createNetworkProxy([], "open", guard, () => true)),
  );
  cleanup.push(() => {
    for (const p of extra) p.close();
  });
  const { proxy } = await fixture(["nas:443"]);
  const other = (await fixture(["nas:443"])).proxy;
  const held = await Promise.all(Array.from({ length: 16 }, () => tunnel(proxy)));
  cleanup.push(() => {
    for (const t of held) t.socket.destroy();
  });
  expect(held.every((t) => t.status === 200)).toBe(true);
  const next = await tunnel(other);
  cleanup.push(() => next.socket.destroy());
  const identity = { ...other.proxy };
  const probe = () => proxy.ready((port) => connect(port, "127.0.0.1"), AbortSignal.timeout(1000));
  await probe();
  extra.push(await createNetworkProxy([], "open", guard, () => true));
  await probe();
  const dir = mkdtempSync(join(tmpdir(), "renew-"));
  const service = "browser.browser";
  const epoch = "enrolled";
  const stop = vi.fn();
  const manager = new NetworkScopes(dir, service, () => epoch, stop);
  cleanup.push(() => {
    manager.reset(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const scopes = ["one", "two"].map((conversationId) => ({
    conversationId,
    scopeId: randomUUID(),
    idleExpiresAt: Date.now() + 1800000,
    hosts: ["nas:443"],
  }));
  const open = vi.fn().mockResolvedValueOnce(proxy).mockResolvedValueOnce(other);
  const renew = (revision: number) =>
    manager.sync(
      { epoch, service, revision, expiresAt: Date.now() + 30000, scopes },
      { wallAt: Date.now(), receivedAt: performance.now(), transportBoundMs: 5000 },
      open,
      async (frame) => {
        expect(frame.scopes.map((s) => s.proxy)).toEqual([proxy.proxy, identity]);
        return { epoch, service, revision };
      },
      (port) => {
        if (revision === 2 && port === Number(new URL(proxy.proxy.server).port)) {
          // Fill every challenge candidate with a valid but incomplete prefix
          // ahead of each real mirror dial, including any retry.
          for (let i = 0; i < 4; i++) {
            const partial = connect(port, "127.0.0.1");
            partial.on("error", () => {});
            partial.write("HEAD /");
            cleanup.push(() => partial.destroy());
          }
        }
        return connect(port, "127.0.0.1");
      },
    );
  await renew(1);
  expect(await renew(2)).toEqual({ epoch, service, revision: 2 });
  expect(open).toHaveBeenCalledTimes(2);
  expect(stop).not.toHaveBeenCalled();
  expect(held.every((t) => !t.socket.destroyed)).toBe(true);
  expect(other.proxy).toEqual(identity);
  expect(next.socket.destroyed).toBe(false);
  expect(next.status).toBe(200);
  await expect(tunnel(proxy)).rejects.toThrow();
});

it.each(["up", "down", "delayed HTTP"])(
  "checks wall expiry before forwarding %s",
  async (direction) => {
    const target = (await import("node:net")).createServer();
    target.listen(0, "127.0.0.1");
    await once(target, "listening");
    cleanup.push(() => target.close());
    const expires = Date.now() + 30000;
    const guard = await loadNetworkGuard(guardPath, (_, __, cb) =>
      cb(null, [{ address: "10.1.2.3", family: 4 }]),
    );
    const remote = new Socket();
    const start = () => remote.connect((target.address() as { port: number }).port, "127.0.0.1");
    let dialed!: () => void;
    const dialing = new Promise<void>((r) => {
      dialed = r;
    });
    const proxy = await createNetworkProxy(
      ["nas:443"],
      "open",
      guard,
      () => Date.now() < expires,
      () => {
        dialed();
        return direction === "delayed HTTP" ? remote : start();
      },
      undefined,
      () => ({ connected() {}, cancel() {} }),
    );
    cleanup.push(() => proxy.close());
    const accepted = once(target, "connection");
    const http =
      direction === "delayed HTTP" ? get(proxy, "nas:443").catch(() => undefined) : undefined;
    const client = http ? undefined : (await tunnel(proxy)).socket;
    await dialing;
    const clock = vi.spyOn(Date, "now").mockReturnValue(expires + 1);
    cleanup.push(() => clock.mockRestore());
    if (http) start();
    const [origin] = (await accepted) as [Socket];
    const received: Buffer[] = [];
    const reader = direction === "down" && client ? client : origin;
    reader.on("data", (chunk) => {
      received.push(Buffer.from(chunk));
    });
    const done = once(reader, "close");
    if (client) (direction === "up" ? client : origin).write("secret");
    await done;
    await http;
    expect(received).toEqual([]);
  },
);

it("withdraws one Browser tunnel before acknowledging a ports-only revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ports-"));
  const service = "browser.browser";
  const epoch = "enrolled";
  const manager = new NetworkScopes(dir, service, () => epoch, vi.fn());
  cleanup.push(() => {
    manager.reset(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const a = await fixture(["nas:443"]);
  const b = await fixture(["nas:443"]);
  const open = vi.fn().mockResolvedValueOnce(a.proxy).mockResolvedValueOnce(b.proxy);
  const port = { port: 3999, expiresAt: Date.now() + 30000 };
  const routes = ["one", "two"].map((conversationId) => ({
    conversationId,
    scopeId: randomUUID(),
    idleExpiresAt: Date.now() + 1800000,
    hosts: ["nas:443"],
  }));
  const sync = (revision: number, beforeAck: () => Promise<void>) => {
    const scopes = routes.map((route, i) => ({
      ...route,
      loopbackPorts: revision === 2 && i === 0 ? [] : [port],
    }));
    return manager.sync(
      { epoch, service, revision, expiresAt: Date.now() + 30000, scopes },
      { receivedAt: performance.now(), wallAt: Date.now(), transportBoundMs: 5000 },
      open,
      async (frame) => {
        expect(frame.scopes.map((s) => s.proxy)).toEqual([a.proxy.proxy, b.proxy.proxy]);
        await beforeAck();
        return { epoch, service, revision };
      },
    );
  };
  await sync(1, async () => {});
  const withdrawn = await tunnel(a.proxy, a.proxy, "localhost:3999");
  const retained = await tunnel(b.proxy, b.proxy, "[::1]:3999");
  const intranet = await tunnel(a.proxy);
  for (const t of [withdrawn, retained, intranet]) {
    cleanup.push(() => t.socket.destroy());
    expect(t.status).toBe(200);
    t.socket.resume();
  }
  expect(a.origins.map((s) => s.destroyed)).toEqual([false, false]);
  expect(b.origins.map((s) => s.destroyed)).toEqual([false]);
  const closed = once(withdrawn.socket, "close");
  await sync(2, async () => {
    // Check the proxy end synchronously before waiting for the peer's close event.
    expect(a.origins.map((s) => s.destroyed)).toEqual([true, false]);
    expect(b.origins.map((s) => s.destroyed)).toEqual([false]);
    await closed;
    expect((await get(a.proxy, "127.0.0.1:3999")).status).toBe(403);
    expect((await get(b.proxy, "localhost:3999")).status).toBe(200);
  });
  expect(open).toHaveBeenCalledTimes(2);
  expect(intranet.socket.destroyed).toBe(false);
  expect(retained.socket.destroyed).toBe(false);
});

it("authorizes only canonical loopback ports and closes each at its own deadline", async () => {
  const { proxy, seen } = await fixture(["nas:443", "localhost:80"]);
  const other = (await fixture(["nas:443"])).proxy;
  const wallAt = Date.now();
  const timing = { wallAt, receivedAt: performance.now(), transportBoundMs: 5000 };
  const ports = [
    { port: 80, expiresAt: wallAt + 10000 },
    { port: 81, expiresAt: wallAt + 20000 },
  ];
  proxy.updatePorts(ports, timing, false);
  expect((await get(proxy, "localhost")).status).toBe(403);
  proxy.updatePorts(ports, timing, true);
  for (const h of [
    "127.1",
    "localhost.",
    "127.0.0.2",
    "2130706433",
    "[::ffff:7f00:1]",
    "localhost:82",
    "[0:0::1]",
  ])
    expect((await get(proxy, h)).status).toBe(403);
  expect((await get(other, "localhost")).status).toBe(403);
  for (const h of ["localhost", "127.0.0.1", "[::1]"])
    expect((await get(proxy, h)).status).toBe(200);
  expect(seen).toEqual(["127.0.0.1:80", "127.0.0.1:80", "::1:80"]);
  const intranet = await tunnel(proxy);
  const first = await tunnel(proxy, proxy, "localhost:80");
  const second = await tunnel(proxy, proxy, "[::1]:81");
  for (const t of [first, second, intranet]) {
    expect(t.status).toBe(200);
    t.socket.resume();
    cleanup.push(() => t.socket.destroy());
  }
  const closed = once(first.socket, "close");
  const now = vi.spyOn(performance, "now").mockReturnValue(timing.receivedAt + 5001);
  cleanup.push(() => now.mockRestore());
  expect((await get(proxy, "localhost")).status).toBe(403);
  await closed;
  expect((await get(proxy, "localhost:81")).status).toBe(200);
  const revoked = once(second.socket, "close");
  proxy.updatePorts([], timing, false);
  await revoked;
  expect(intranet.socket.destroyed).toBe(false);
  expect((await get(proxy, "localhost:81")).status).toBe(403);
});

it("closes idle local tunnels at their own deadlines and gates wall jumps", async () => {
  const { proxy } = await fixture(["nas:443"]);
  const wallAt = Date.now();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  try {
    proxy.updatePorts(
      [
        { port: 80, expiresAt: wallAt + 6000 },
        { port: 81, expiresAt: wallAt + 20000 },
      ],
      { receivedAt: performance.now(), wallAt, transportBoundMs: 5000 },
      true,
    );
    const { socket } = await tunnel(proxy, proxy, "localhost:80");
    socket.resume();
    const closed = once(socket, "close");
    vi.advanceTimersByTime(1001);
    await closed;
    expect((await get(proxy, "localhost:81")).status).toBe(200);
    vi.setSystemTime(wallAt + 20001);
    expect((await get(proxy, "localhost:81")).status).toBe(403);
  } finally {
    vi.useRealTimers();
  }
});

it("records only private HTTP and CONNECT successes", async () => {
  const { proxy, recorded } = await fixture(["nas:443", "nas:80"]);
  expect((await get(proxy, "nas")).status).toBe(200);
  const c = await tunnel(proxy);
  c.socket.destroy();
  expect(c.status).toBe(200);
  expect((await get(proxy, "other")).status).toBe(403);
  const timing = { receivedAt: performance.now(), wallAt: Date.now(), transportBoundMs: 5000 };
  proxy.updatePorts([{ port: 80, expiresAt: Date.now() + 30000 }], timing, true);
  expect((await get(proxy, "localhost")).status).toBe(200);
  expect(recorded).toEqual(["nas:80", "nas:443"]);
  const pub = await fixture([], "8.8.8.8");
  expect((await get(pub.proxy, "a.example.org")).status).toBe(200);
  expect(pub.recorded).toEqual([]);
});

it("refuses unrecordable private traffic and cancels failed dials", async () => {
  const guard = await loadNetworkGuard(guardPath, (_, __, cb) =>
    cb(null, [{ address: "10.1.2.3", family: 4 }]),
  );
  const dial = vi.fn(() => {
    throw Error();
  });
  const cancel = vi.fn(),
    connected = vi.fn();
  const reserve = vi
    .fn(() => ({ connected, cancel }))
    .mockImplementationOnce(() => {
      throw Error();
    });
  const proxy = await createNetworkProxy(
    ["nas:80"],
    "open",
    guard,
    () => true,
    dial,
    undefined,
    reserve,
  );
  cleanup.push(() => proxy.close());
  expect((await get(proxy, "nas")).status).toBe(403);
  expect(dial).not.toHaveBeenCalled();
  expect((await get(proxy, "nas")).status).toBe(403);
  expect(dial).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  expect(connected).not.toHaveBeenCalled();
});

it("sends no application bytes if recording the connection fails", async () => {
  const guard = await loadNetworkGuard(guardPath, (_, __, cb) =>
    cb(null, [{ address: "10.1.2.3", family: 4 }]),
  );
  const received = vi.fn();
  const target = createServer(received);
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  cleanup.push(() => target.close());
  const connected = vi.fn(() => {
    throw Error();
  });
  const proxy = await createNetworkProxy(
    ["nas:80"],
    "open",
    guard,
    () => true,
    () => connect((target.address() as { port: number }).port, "127.0.0.1"),
    undefined,
    () => ({ connected, cancel() {} }),
  );
  cleanup.push(() => proxy.close());
  expect((await get(proxy, "nas")).status).toBe(403);
  expect(connected).toHaveBeenCalledOnce();
  expect(received).not.toHaveBeenCalled();
});

async function rawOrigin() {
  const target = (await import("node:net")).createServer();
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  cleanup.push(() => target.close());
  const expires = Date.now() + 30000;
  const guard = await loadNetworkGuard(guardPath, (_, __, cb) =>
    cb(null, [{ address: "10.1.2.3", family: 4 }]),
  );
  const remote = new Socket();
  const proxy = await createNetworkProxy(
    ["nas:443"],
    "open",
    guard,
    () => Date.now() < expires,
    () => remote.connect((target.address() as { port: number }).port, "127.0.0.1"),
    undefined,
    () => ({ connected() {}, cancel() {} }),
  );
  cleanup.push(() => proxy.close());
  const accepted = once(target, "connection") as Promise<[Socket]>;
  return {
    proxy,
    remote,
    accepted,
    expire() {
      const clock = vi.spyOn(Date, "now").mockReturnValue(expires + 1);
      cleanup.push(() => clock.mockRestore());
    },
  };
}

it("blocks a late empty chunked POST before upstream headers and end", async () => {
  const { proxy, accepted, remote, expire } = await rawOrigin();
  const connected = once(remote, "connect");
  const client = connect(Number(new URL(proxy.proxy.server).port), "127.0.0.1");
  client.on("error", () => {});
  cleanup.push(() => client.destroy());
  client.write(
    [
      "POST http://nas:443/ HTTP/1.1",
      "Host: nas:443",
      `Proxy-Authorization: ${auth(proxy)}`,
      "Transfer-Encoding: chunked",
      "",
      "",
    ].join("\r\n"),
  );
  const [origin] = await accepted;
  await connected;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const bytes: Buffer[] = [];
  origin.on("data", (chunk) => {
    bytes.push(Buffer.from(chunk));
    origin.destroy();
  });
  const closed = once(origin, "close");
  expire();
  client.write("0\r\n\r\n");
  await closed;
  expect(bytes).toEqual([]);
});

it("revalidates a backpressured tunnel at drain before writing buffered bytes", async () => {
  const { proxy, remote, accepted, expire } = await rawOrigin();
  const { socket } = await tunnel(proxy);
  const [origin] = await accepted;
  cleanup.push(() => {
    socket.destroy();
    origin.destroy();
  });
  const writes: string[] = [];
  let writer: Socket | undefined;
  const original = Socket.prototype.write;
  const spy = vi.spyOn(Socket.prototype, "write").mockImplementation(function (
    this: Socket,
    ...args: Parameters<Socket["write"]>
  ) {
    const data = String(args[0]);
    if (data === "blocked" || data === "late") {
      writer = this;
      writes.push(data);
      return data === "late";
    }
    return original.apply(this, args);
  });
  cleanup.push(() => spy.mockRestore());
  remote.push(Buffer.from("blocked"));
  remote.push(Buffer.from("late"));
  expect(writes).toEqual(["blocked"]);
  expire();
  writer?.emit("drain");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(writes).toEqual(["blocked"]);
  expect(remote.destroyed).toBe(true);
});

it("retires a lapsed port before confirming an extension with the old timer pending", async () => {
  const { proxy } = await fixture(["nas:443"]);
  const identity = { ...proxy.proxy };
  const timing = { wallAt: Date.now(), receivedAt: performance.now(), transportBoundMs: 5000 };
  const clock = vi.spyOn(performance, "now").mockReturnValue(timing.receivedAt);
  cleanup.push(() => clock.mockRestore());
  const grants = [
    { port: 80, expiresAt: timing.wallAt + 20000 },
    { port: 81, expiresAt: timing.wallAt + 40000 },
  ];
  proxy.updatePorts(grants, timing, true);
  const sockets = await Promise.all(
    ["localhost:80", "localhost:81", "nas:443"].map(async (path) => {
      const { socket, status } = await tunnel(proxy, proxy, path);
      expect(status).toBe(200);
      cleanup.push(() => socket.destroy());
      socket.resume();
      return socket;
    }),
  );
  const extension = grants.map((g) => ({ ...g, expiresAt: timing.wallAt + 50000 }));
  proxy.updatePorts(extension, timing, false);
  clock.mockReturnValue(timing.receivedAt + 15001);
  proxy.updatePorts(extension, timing, true);
  expect((await get(proxy, "localhost")).status).toBe(200);
  expect(sockets.map((s) => s.destroyed)).toEqual([true, false, false]);
  expect(proxy.proxy).toEqual(identity);
});

it.each(["complete", "expired", "premature"])(
  "finishes a backpressured HTTP response only after authorized completion (%s)",
  async (mode) => {
    const { proxy, accepted, remote, expire } = await rawOrigin();
    const client = connect(Number(new URL(proxy.proxy.server).port), "127.0.0.1");
    cleanup.push(() => client.destroy());
    let raw = "";
    client.on("data", (b) => {
      raw += b;
    });
    const done = once(client, "close");
    const original = ServerResponse.prototype.write;
    let blocked!: (response: ServerResponse) => void;
    const pending = new Promise<ServerResponse>((resolve) => {
      blocked = resolve;
    });
    const spy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<ServerResponse["write"]>
    ) {
      const result = original.apply(this, args);
      if (String(args[0]) !== "hold") return result;
      blocked(this);
      return false;
    });
    cleanup.push(() => spy.mockRestore());
    const closed = once(remote, "close");
    client.write(
      [
        "GET http://nas:443/ HTTP/1.1",
        "Host: nas:443",
        `Proxy-Authorization: ${auth(proxy)}`,
        "",
        "",
      ].join("\r\n"),
    );
    const [origin] = await accepted;
    // Answer only after the forwarded request head arrives, like a real origin. Node's
    // HTTP client rejects response bytes that precede its request ("socket hang up").
    let head = "";
    await new Promise<void>((resolve) => {
      origin.on("data", (b) => {
        head += b;
        if (head.includes("\r\n\r\n")) resolve();
      });
    });
    expect(head).toMatch(/^GET \/ HTTP\/1\.1\r\n/);
    origin.write(
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\nhold\r\n",
    );
    const response = await pending;
    origin.end(mode === "premature" ? "" : "0\r\n\r\n");
    await closed;
    if (mode === "expired") expire();
    response.emit("drain");
    await done;
    expect(raw).toContain("4\r\nhold\r\n");
    expect(raw.endsWith("0\r\n\r\n")).toBe(mode === "complete");
  },
);
