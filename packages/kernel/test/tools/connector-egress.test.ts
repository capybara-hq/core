import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLogger } from "../../src/log.js";
import { safeFetch } from "../../src/net/safe-fetch.js";
import { ConnectorEgress } from "../../src/tools/connector-egress.js";
import { oauthFetch, registerClient } from "../../src/tools/oauth/discovery.js";
import { tokenRequest } from "../../src/tools/oauth/tokens.js";

const POLICY = { allowInsecureLoopback: true, allowPrivateHosts: [], trustedOrigins: [] };
const HTTP = { net: POLICY, timeoutMs: 5000 };
const SCOPE = { orgId: "org-a", connectorId: "connector-a", accountId: "member-a" };
const log = createLogger("error");

type Bus = Pick<ExtensionContext["bus"], "subscribe" | "publish">;

function fixtureBus(): Bus {
  const handlers = new Set<(value: unknown) => unknown>();
  return {
    async subscribe(_topic, handler) {
      handlers.add(handler);
      return async () => {
        handlers.delete(handler);
      };
    },
    async publish(_topic, data) {
      for (const handler of handlers) handler(data);
    },
  };
}

let server: Server;
let origin: string;
let requests: Array<{ url: string | undefined; method: string | undefined; socket: Socket }>;
let handler: (req: IncomingMessage, res: ServerResponse) => void;
const instances: ConnectorEgress[] = [];

function egress(bus = fixtureBus()) {
  const service = new ConnectorEgress(bus, log, { on: () => () => {} });
  instances.push(service);
  return service;
}

beforeEach(async () => {
  requests = [];
  handler = (_req, res) => res.end("ok");
  server = createServer((req, res) => {
    requests.push({ url: req.url, method: req.method, socket: req.socket });
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await Promise.all(instances.splice(0).map((service) => service.onModuleDestroy()));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const init = () => ({ signal: AbortSignal.timeout(5000) });
const sockets = () => new Set(requests.map(({ socket }) => socket));

it.each(["git-gateway", "git-identity", "oauth-setup", "oauth-code", "oauth-refresh"] as const)(
  "reuses a socket across sequential requests for %s",
  async (owner) => {
    for (let index = 0; index < 4; index++) {
      expect(await (await safeFetch(origin, init(), POLICY)).text()).toBe("ok");
    }
    expect(sockets().size).toBe(4);
    requests = [];
    const service = egress();
    for (let index = 0; index < 4; index++) {
      const body = await service.run(owner, SCOPE, async (fetch) =>
        (await fetch(origin, init(), POLICY)).text(),
      );
      expect(body).toBe("ok");
    }
    expect(sockets().size).toBeLessThanOrEqual(2);
  },
);

it("reaps POST owners before the common five-second upstream keep-alive", async () => {
  // Keep the fake upstream open so this test isolates the owner's timer from Undici's own timeout.
  server.keepAliveTimeout = 10_000;
  const service = egress();
  const postOwners = ["git-gateway", "oauth-setup", "oauth-code", "oauth-refresh"] as const;
  const warm = (owner: Parameters<ConnectorEgress["run"]>[0]) =>
    service.run(owner, SCOPE, async (fetch) => (await fetch(origin, init(), POLICY)).text());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const owner of postOwners) await warm(owner);
    await warm("git-identity");
    const postSockets = requests.slice(0, postOwners.length).map(({ socket }) => socket);
    const identitySocket = requests.at(-1)?.socket;
    const closed = Promise.all(postSockets.map((socket) => once(socket, "close")));
    await vi.advanceTimersByTimeAsync(3999);
    expect(postSockets.every((socket) => !socket.destroyed)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await closed;
    expect(identitySocket?.destroyed).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("separates connector owners, orgs, accounts and rotated credentials", async () => {
  const service = egress();
  const request = (
    scope = SCOPE,
    value = "fixture-first",
    owner: Parameters<ConnectorEgress["run"]>[0] = "git-gateway",
  ) =>
    service.run(owner, scope, async (fetch) =>
      (await fetch(origin, { ...init(), headers: { authorization: value } }, POLICY)).text(),
    );
  await request();
  await request({ ...SCOPE, orgId: "org-b" });
  await request({ ...SCOPE, accountId: "member-b" });
  await request({ ...SCOPE, connectorId: "connector-b" });
  await request(SCOPE, "fixture-rotated");
  await request(SCOPE, "fixture-first", "git-identity");
  expect(sockets().size).toBe(6);
});

it("switches the OAuth partition when a body-carried client secret rotates", async () => {
  const service = egress();
  handler = (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ access_token: "fixture-access", token_type: "Bearer" }));
  };
  for (const clientSecret of ["fixture-first", "fixture-rotated"]) {
    await service.run("oauth-refresh", SCOPE, (fetch) =>
      tokenRequest(
        {
          tokenEndpoint: origin,
          clientId: "client",
          clientSecret,
          authMethod: "client_secret_post",
        },
        { grant_type: "client_credentials" },
        { ...HTTP, fetch },
      ),
    );
  }
  expect(sockets().size).toBe(2);
});

it("destroys a revoked credential on both replicas without touching another account", async () => {
  const bus = fixtureBus();
  const a = egress(bus);
  const b = egress(bus);
  const warm = (service: ConnectorEgress, scope = SCOPE) =>
    service.run("git-gateway", scope, async (fetch) =>
      (await fetch(origin, init(), POLICY)).text(),
    );
  await warm(a);
  await warm(b);
  await warm(a, { ...SCOPE, accountId: "member-b" });
  const [local, sibling, other] = requests.map(({ socket }) => socket);
  if (!local || !sibling || !other) throw new Error("Missing warmed sockets");
  const destroyed = Promise.all([once(local, "close"), once(sibling, "close")]);
  a.fenceAfterCommit(SCOPE);
  await destroyed;
  expect(other.destroyed).toBe(false);
  await warm(a, { ...SCOPE, accountId: "member-b" });
  expect(requests.at(-1)?.socket).toBe(other);
});

it("aborts a connector request waiting to dispatch when another replica disables it", async () => {
  const bus = fixtureBus();
  const a = egress(bus);
  const b = egress(bus);
  let enter = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let resume = () => {};
  const proceed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const pending = b.run("oauth-refresh", SCOPE, async (fetch) => {
    enter();
    await proceed;
    return fetch(origin, init(), POLICY);
  });
  void pending.catch(() => {});
  await entered;
  a.fenceAfterCommit({ orgId: SCOPE.orgId, connectorId: SCOPE.connectorId });
  resume();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(requests).toHaveLength(0);
});

it("sends DCR and token POSTs only once when their warm upstream disconnects", async () => {
  const service = egress();
  let breakPath: string | undefined;
  handler = (req, res) => {
    req.resume();
    req.once("end", () => {
      if (req.url === breakPath) {
        req.socket.destroy();
      } else {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ access_token: "fixture-access", token_type: "Bearer" }));
      }
    });
  };

  await service.run("oauth-setup", SCOPE, async (fetch) => {
    const http = { ...HTTP, fetch };
    for (let index = 0; index < 4; index++) await oauthFetch(origin, {}, http);
    const warm = sockets();
    breakPath = "/register";
    await expect(
      registerClient(
        {
          issuer: origin,
          resource: origin,
          authorizationEndpoint: `${origin}/authorize`,
          tokenEndpoint: `${origin}/token`,
          registrationEndpoint: `${origin}/register`,
        },
        "https://callback.example/cb",
        http,
        "Fixture",
      ),
    ).rejects.toMatchObject({ reason: "dcr_failed" });
    const posted = requests.filter(({ url }) => url === "/register");
    expect(posted).toHaveLength(1);
    expect(warm.has(posted[0]?.socket as Socket)).toBe(true);
  });

  await service.run("oauth-code", SCOPE, async (fetch) => {
    const http = { ...HTTP, fetch };
    const client = {
      tokenEndpoint: `${origin}/token`,
      authMethod: "client_secret_post" as const,
      clientId: "fixture-client",
      clientSecret: "fixture-secret",
    };
    for (let index = 0; index < 4; index++) {
      await tokenRequest(client, { grant_type: "authorization_code", code: `warm-${index}` }, http);
    }
    const warm = sockets();
    breakPath = "/token";
    await expect(
      tokenRequest(client, { grant_type: "authorization_code", code: "once" }, http),
    ).rejects.toThrow();
    const posted = requests.filter(({ url }) => url === "/token");
    expect(posted).toHaveLength(5);
    expect(warm.has(posted.at(-1)?.socket as Socket)).toBe(true);
  });
});
