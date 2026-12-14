import { once } from "node:events";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createNetworkProxy,
  loadNetworkGuard,
  type NetworkProxy,
} from "../src/services/network-proxy.js";

const guardPath = join(
  dirname(createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime/package.json")),
  "dist/sandbox/resolved-address-guard.js",
);
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
async function fixture(hosts: string[], address = "10.1.2.3") {
  const seen: string[] = [];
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
      return connect((target.address() as { port: number }).port, "127.0.0.1");
    },
  );
  cleanup.push(() => proxy.close());
  return { proxy, seen };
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
  return { status: response.statusCode, body };
}
async function tunnel(p: NetworkProxy, credentials = p) {
  const req = request(p.proxy.server, {
    method: "CONNECT",
    path: "nas:443",
    headers: { "Proxy-Authorization": auth(credentials) },
  });
  req.end();
  const [res, socket] = await once(req, "connect");
  return { status: res.statusCode, socket: socket as Socket };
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
