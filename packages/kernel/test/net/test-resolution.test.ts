import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import { type LookupFn, NetDeniedError, type NetPolicy } from "../../src/net/public-address.js";
import { safeFetch } from "../../src/net/safe-fetch.js";
import { selfSigned } from "./self-signed.js";

/**
 * The isolation test harness's resolution seam (`testResolution`, from KERNEL_ISOLATION_TEST_SEAMS
 * only): a reviewed hostname resolves to a local fake that serves a certificate from a test CA. It
 * must leave every other destination, and the rest of the checks, exactly as they are.
 */
const REVIEWED = "accounts.reviewed.example";
let cert = "";
let server: Server;
let port: number;

beforeAll(async () => {
  // selfSigned's random serial is occasionally refused by OpenSSL: take the first one it accepts
  for (let attempt = 0; attempt < 8 && server === undefined; attempt++) {
    const made = selfSigned([REVIEWED], ["127.0.0.1"]);
    try {
      server = createServer({ cert: made.cert, key: made.key }, (_req, res) =>
        res.end("fake provider"),
      );
      cert = made.cert;
    } catch {
      // try another certificate
    }
  }
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const STRICT: NetPolicy = {
  allowInsecureLoopback: false,
  allowPrivateHosts: [],
  trustedOrigins: [],
};
const init = () => ({ signal: AbortSignal.timeout(5_000) });
const loopbackLookup: LookupFn = async () => [{ address: "127.0.0.1", family: 4 }];
const resolution = (ips: string[] = ["127.0.0.1"], ca: string | null = cert) => ({
  hosts: new Map([[REVIEWED, ips]]),
  ...(ca !== null && { ca }),
});
const url = (host = REVIEWED, scheme = "https") => `${scheme}://${host}:${port}/path`;

async function denied(p: Promise<unknown>): Promise<NetDeniedError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(NetDeniedError);
  return e as NetDeniedError;
}

describe("safeFetch testResolution", () => {
  it("is refused without the seam: the name resolves to a private address", async () => {
    const e = await denied(safeFetch(url(), init(), STRICT, { lookup: loopbackLookup }));
    expect(e.code).toBe("net.private_address");
  });

  it("reaches the fake for a mapped hostname over TLS trusted by the test CA", async () => {
    const res = await safeFetch(url(), init(), STRICT, { testResolution: resolution() });
    expect(await res.text()).toBe("fake provider");
  });

  it("leaves an unmapped hostname to the ordinary checks", async () => {
    const other = "other.reviewed.example";
    const e = await denied(
      safeFetch(url(other), init(), STRICT, {
        lookup: loopbackLookup,
        testResolution: resolution(),
      }),
    );
    expect(e.code).toBe("net.private_address");
  });

  it("still requires https for a mapped hostname", async () => {
    const e = await denied(
      safeFetch(url(REVIEWED, "http"), init(), STRICT, { testResolution: resolution() }),
    );
    expect(e.code).toBe("net.insecure_url");
  });

  it("still refuses link-local addresses for a mapped hostname", async () => {
    const e = await denied(
      safeFetch(url(), init(), STRICT, { testResolution: resolution(["169.254.169.254"]) }),
    );
    expect(e.code).toBe("net.private_address");
  });

  it("adds trust only through the test CA: without it the fake's certificate is refused", async () => {
    await expect(
      safeFetch(url(), init(), STRICT, { testResolution: resolution(["127.0.0.1"], null) }),
    ).rejects.toThrow();
  });

  it("applies to the pinned client pool (push egress) the same way", async () => {
    const pool = new PinnedClientPool();
    try {
      const text = await pool.fetch(
        url(),
        init(),
        STRICT,
        { testResolution: resolution(), redirects: "refuse" },
        (res) => res.text(),
      );
      expect(text).toBe("fake provider");
      const e = await denied(
        pool.fetch(
          url("other.reviewed.example"),
          init(),
          STRICT,
          { lookup: loopbackLookup, testResolution: resolution() },
          (res) => res.text(),
        ),
      );
      expect(e.code).toBe("net.private_address");
    } finally {
      pool.close();
    }
  });
});
