import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { createExtensionNet } from "../../src/ctx/net.js";
import { CleanupGuard, CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import {
  type ExchangeGuard,
  ReservedMultipart,
} from "../../src/extensions/isolated/reserved-multipart.js";
import { CleanupReservation } from "../../src/extensions/storage-cleanup-policy.js";
import { selfSigned } from "../net/self-signed.js";

const host = "storage.example.test";
const config = {
  endpoint: `https://${host}`,
  region: "us-east-1",
  bucket: "test-bucket",
  forcePathStyle: true,
  accessKeyId: "test-id",
  secretAccessKey: "test-secret",
};
const key = "deployment/prefix/a +%.bin";
const id = "opaque+/=%&?";
const result = (body: string) =>
  `<InitiateMultipartUploadResult>${body}</InitiateMultipartUploadResult>`;
const valid = result(
  `<Bucket>test-bucket</Bucket><Key>${key}</Key><UploadId>opaque+/=%&amp;?</UploadId>`,
);
async function fixture(
  xml = valid,
  status = 200,
  alias: string | null = null,
  keep = 75,
  abortStatus = 204,
  virtual = false,
) {
  const authority = virtual ? `${config.bucket}.${host}` : host;
  const tls = selfSigned([authority], ["127.0.0.1"]);
  const requests: {
    method?: string | undefined;
    url?: string | undefined;
    socket: Socket;
    signed: boolean;
  }[] = [];
  let connections = 0;
  const server = createServer(tls, (req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      socket: req.socket,
      signed: req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ") === true,
    });
    if (req.method === "POST")
      res.writeHead(status, { "content-type": "application/xml" }).end(xml);
    else res.writeHead(abortStatus).end();
  });
  server.on("connection", () => connections++);
  server.keepAliveTimeout = keep * 1000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const ports = new Map([[`${authority}:${virtual ? 9443 : 443}`, { address: "127.0.0.1", port }]]);
  const ctx = new AbortController();
  const lease = new AbortController();
  const stop = new AbortController();
  const route = {
    origin: config.endpoint,
    plugins: ["object-store-s3"],
    pathPrefix: "/",
    allowLoopback: false,
    methods: ["POST", "DELETE"],
  };
  const netConfig = { noProxy: [] as string[], privateEndpoints: alias ? { [alias]: route } : {} };
  const net = createExtensionNet({
    plugin: "object-store-s3",
    isolated: true,
    reuseConnections: true,
    signal: ctx.signal,
    config: { get: () => ({ net: netConfig }) as never },
    privateEndpointDeclared: (a) => a === alias,
    privateEndpointGranted: () => ({ allowed: true, signal: lease.signal }),
    allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
    log: { warn: vi.fn() },
    seams: {
      testResolution: { hosts: new Map(), ports, ca: tls.cert },
      lookup: async () => {
        throw Error("No external resolution");
      },
    },
  });
  const guard: ExchangeGuard = {
    alias,
    signal: stop.signal,
    before: vi.fn(async () => {}),
    ready: vi.fn(() => {}),
    read: vi.fn(async () => {}),
    event: vi.fn(),
  };
  const exchange = new ReservedMultipart(
    net,
    virtual ? { ...config, endpoint: `https://${host}:9443`, forcePathStyle: false } : config,
    key,
    guard,
  );
  return {
    net,
    requests,
    connections: () => connections,
    ctx,
    lease,
    stop,
    guard,
    exchange,
    ports,
    route,
    netConfig,
    async [Symbol.asyncDispose]() {
      exchange.close();
      ctx.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

it.each(["invalid", "disconnect"])(
  "never claims or sends DELETE on %s during credential verification",
  async (mode) => {
    await using f = await fixture();
    const owners = new CleanupOwners(
      f.stop.signal,
      () => {},
      () => 2,
      () => ({ events: new EventTarget(), ready: Promise.resolve(), close: async () => {} }),
    );
    const verify = vi.fn(async (_claim: boolean) => {});
    const revalidate = vi.fn(async () => {});
    const reservation = new CleanupReservation(
      verify,
      async () => {},
      null,
      async () => {},
      revalidate,
    );
    const guard = new CleanupGuard(
      owners,
      reservation,
      60000,
      () => true,
      () => {},
    );
    const exchange = new ReservedMultipart(f.net, config, key, guard);
    try {
      await guard.start();
      expect(await exchange.create("text/plain")).toBe(id);
      guard.cancel();
      revalidate.mockImplementationOnce(async () => {
        if (mode === "invalid") throw Error("stale");
        f.requests[0]?.socket.destroy();
        await vi.waitFor(() => expect(exchange.lost).toBe(true));
      });
      await expect(exchange.abort()).rejects.toThrow();
      expect(revalidate).toHaveBeenCalledTimes(2);
      if (mode === "disconnect") expect(exchange.lost).toBe(true);
      expect(verify).not.toHaveBeenCalledWith(true);
      expect(guard.claimed).toBe(false);
      expect(f.connections()).toBe(1);
      expect(f.requests.map((r) => r.method)).toEqual(["POST"]);
    } finally {
      exchange.close();
      guard.finish(true);
      await owners.drain(100);
    }
  },
);

it.each([null, "object-store"])(
  "pins one signed multipart pair through retirement (%s)",
  async (alias) => {
    await using f = await fixture(valid, 200, alias);
    expect(await f.exchange.create("text/plain")).toBe(id);
    f.lease.abort();
    f.ctx.abort();
    await expect(f.net.fetch(config.endpoint)).rejects.toThrow();
    expect(await f.exchange.abort()).toBe(204);
    await expect(f.exchange.abort()).rejects.toThrow();
    expect(f.connections()).toBe(1);
    expect(f.requests.map(({ method, url, signed }) => [method, url, signed])).toEqual([
      ["POST", "/test-bucket/deployment/prefix/a%20%2B%25.bin?uploads=", true],
      [
        "DELETE",
        "/test-bucket/deployment/prefix/a%20%2B%25.bin?uploadId=opaque%2B%2F%3D%25%26%3F&x-id=AbortMultipartUpload",
        true,
      ],
    ]);
    expect(f.requests[1]?.socket).toBe(f.requests[0]?.socket);
    expect(f.guard.event).toHaveBeenCalledWith("response", { http11: true, keepAliveSeconds: 75 });
  },
);
it.each(
  [
    result("<UploadId>a</UploadId><UploadId>b</UploadId>"),
    result("<UploadId/>"),
    result("<UploadId>bad&#10;value</UploadId>"),
    result(`<UploadId>${"é".repeat(513)}</UploadId>`),
    result("<Key>other</Key><UploadId>x</UploadId>"),
    result("<Bucket>other</Bucket><UploadId>x</UploadId>"),
    `<!DOCTYPE foo>${valid}`,
    valid + valid,
    valid + " ".repeat(16384),
  ].map((xml, i) => ({ xml, i })),
)("rejects unbound or ambiguous Create $i", async ({ xml }) => {
  await using f = await fixture(xml);
  await expect(f.exchange.create("text/plain")).rejects.toThrow();
  await expect(f.exchange.abort()).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
});
it.each(["dns", "policy", "claim", "connection", "deadline", "redirect", "alias"] as const)(
  "never retries after %s loss",
  async (kind) => {
    await using f = await fixture(
      valid,
      kind === "redirect" ? 307 : 200,
      kind === "alias" ? "object-store" : null,
    );
    if (kind === "redirect") await expect(f.exchange.create("text/plain")).rejects.toThrow();
    else expect(await f.exchange.create("text/plain")).toBe(id);
    if (kind === "dns") f.ports.set(`${host}:443`, { address: "127.0.0.1", port: 1 });
    if (kind === "policy") f.netConfig.noProxy.push(host);
    if (kind === "alias") f.route.methods = ["POST"];
    if (kind === "claim")
      f.guard.before = async () => {
        throw Error("withdrawn");
      };
    if (kind === "deadline") f.stop.abort();
    if (kind === "connection") {
      f.requests[0]?.socket.destroy();
      await vi.waitFor(() => expect(f.exchange.lost).toBe(true));
    }
    await expect(f.exchange.abort()).rejects.toThrow();
    expect(f.connections()).toBe(1);
    expect(f.requests).toHaveLength(1);
  },
);

it.each([1, 75])("observes the smaller of the server timeout (%is) and 70s", async (seconds) => {
  await using f = await fixture(valid, 200, null, seconds);
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    expect(await f.exchange.create("text/plain")).toBe(id);
    vi.advanceTimersByTime(Math.min(seconds, 70) * 1000 - 1);
    expect(f.exchange.lost).toBe(false);
    vi.advanceTimersByTime(1);
    expect(f.exchange.lost).toBe(true);
    await expect(f.exchange.abort()).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});
it("retains the exclusive socket through a sixty second upload", async () => {
  await using f = await fixture();
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    await f.exchange.create("text/plain");
    vi.advanceTimersByTime(60000);
    expect(await f.exchange.abort()).toBe(204);
    expect(f.connections()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
it.each(["POST", "DELETE"] as const)(
  "refuses %s on a fence after primary confirmation",
  async (method) => {
    await using f = await fixture(valid, 200, "object-store");
    f.guard.before = async (action) => {
      if (action === method) f.route.pathPrefix = "/new/";
    };
    if (method === "POST") await expect(f.exchange.create("text/plain")).rejects.toThrow();
    else {
      await f.exchange.create("text/plain");
      await expect(f.exchange.abort()).rejects.toThrow();
    }
    expect(f.requests).toHaveLength(method === "POST" ? 0 : 1);
  },
);
it("refuses a pending Create reader after proof loss", async () => {
  await using f = await fixture();
  f.guard.read = async () => {
    throw Error("expired");
  };
  await expect(f.exchange.create("text/plain")).rejects.toThrow();
  await expect(f.exchange.abort()).rejects.toThrow();
  expect(f.requests).toHaveLength(1);
});
it("burns a failed abort even on concurrent attempts and retains only its status", async () => {
  await using f = await fixture(valid, 200, null, 75, 503);
  await f.exchange.create("text/plain");
  const calls = await Promise.allSettled([f.exchange.abort(), f.exchange.abort()]);
  expect(calls.map((c) => c.status)).toEqual(["rejected", "rejected"]);
  expect(f.exchange.httpStatus).toBe(503);
  expect(f.requests).toHaveLength(2);
});

it("refuses copied net APIs and mismatched alias scope before any dial", async () => {
  await using f = await fixture(valid, 200, "object-store");
  for (const net of [f.net, { ...f.net }]) {
    const exchange = new ReservedMultipart(net, config, key, {
      ...f.guard,
      alias: net === f.net ? null : "object-store",
    });
    try {
      await expect(exchange.create("text/plain")).rejects.toThrow();
    } finally {
      exchange.close();
    }
  }
  expect(f.connections()).toBe(0);
});
it("honors the original alias grant until Create handoff", async () => {
  await using f = await fixture(valid, 200, "object-store");
  f.guard.before = async () => f.lease.abort();
  await expect(f.exchange.create("text/plain")).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
});
it("never selects a route from the response or the browser endpoint", async () => {
  await using f = await fixture(
    result("<Location>https://other.invalid/key</Location><UploadId>one</UploadId>"),
  );
  await f.exchange.create("text/plain");
  await f.exchange.abort();
  expect(f.requests[0]?.socket).toBe(f.requests[1]?.socket);
  expect(f.connections()).toBe(1);
});

it.each(["read", "before claim", "claim", "handoff"] as const)(
  "does not renew idle eligibility while waiting for %s",
  async (phase) => {
    await using f = await fixture(valid, 200, null, 2);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      if (phase === "read")
        vi.mocked(f.guard.read).mockImplementationOnce(async () => {
          vi.advanceTimersByTime(2100);
        });
      expect(await f.exchange.create("text/plain")).toBe(id);
      // Simulate a suspended event loop without dispatching the pending timeout.
      let elapsed = 0;
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => elapsed + 2100 * (phase === "read" ? 1 : 0));
      try {
        if (phase === "before claim") elapsed = 2001;
        vi.mocked(f.guard.before).mockImplementation(async (method) => {
          if (phase === "claim" && method === "DELETE") elapsed = 2001;
        });
        vi.mocked(f.guard.ready).mockImplementation((method) => {
          if (phase === "handoff" && method === "DELETE") elapsed = 2001;
        });
        await expect(f.exchange.abort()).rejects.toThrow();
        expect(f.exchange.lost).toBe(true);
        expect(f.guard.before).toHaveBeenCalledTimes(
          phase === "read" || phase === "before claim" ? 1 : 2,
        );
        expect(f.connections()).toBe(1);
        expect(f.requests.map((r) => r.method)).toEqual(["POST"]);
      } finally {
        clock.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  },
);
it("binds a 1024-byte ID to a virtual bucket on a nondefault TLS port", async () => {
  const full = "é".repeat(512);
  await using f = await fixture(result(`<UploadId>${full}</UploadId>`), 200, null, 75, 204, true);
  expect(await f.exchange.create("text/plain")).toBe(full);
  expect(await f.exchange.abort()).toBe(204);
  expect(f.connections()).toBe(1);
  expect(f.requests[0]?.url).toBe("/deployment/prefix/a%20%2B%25.bin?uploads=");
  expect(f.requests[1]?.url).toContain(`?uploadId=${encodeURIComponent(full)}&`);
});
