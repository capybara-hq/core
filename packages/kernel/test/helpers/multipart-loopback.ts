import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { vi } from "vitest";
import { createExtensionNet } from "../../src/ctx/net.js";
import {
  type ExchangeGuard,
  ReservedMultipart,
} from "../../src/extensions/isolated/reserved-multipart.js";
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
  xml: string | ((path: string) => string) = valid,
  status = 200,
  alias: string | null = null,
  keep = 75,
  abortStatus = 204,
  virtual = false,
  hold?: (method: string) => Promise<void>,
  endpoint = config.endpoint,
) {
  const host = new URL(endpoint).hostname;
  const authority = virtual ? `${config.bucket}.${host}` : host;
  const tls = selfSigned([authority], ["127.0.0.1"]);
  const requests: {
    method?: string | undefined;
    url?: string | undefined;
    socket: Socket;
    signed: boolean;
  }[] = [];
  let connections = 0;
  const server = createServer(tls, async (req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      socket: req.socket,
      signed: req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ") === true,
    });
    await hold?.(req.method ?? "");
    if (req.method === "POST")
      res
        .writeHead(status, { "content-type": "application/xml" })
        .end(typeof xml === "function" ? xml(req.url ?? "") : xml);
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
    origin: endpoint,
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
    ca: tls.cert,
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

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

export { config, fixture, gate, host, id, key, result, valid };
