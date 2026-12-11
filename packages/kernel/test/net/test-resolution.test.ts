import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import { type LookupFn, NetDeniedError, type NetPolicy } from "../../src/net/public-address.js";
import { safeFetch, testResolutionOf } from "../../src/net/safe-fetch.js";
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
      server = createServer({ cert: made.cert, key: made.key }, (req, res) =>
        res.end(
          req.url === "/echo"
            ? JSON.stringify({
                host: req.headers.host,
                sni: (req.socket as TLSSocket).servername,
              })
            : "fake provider",
        ),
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

describe("safeFetch testResolution by origin (hostname:port)", () => {
  // the reviewed origin is https://accounts.reviewed.example (port 443); the fake listens on a
  // random port: only that origin is redirected there
  const byPort = (ca: string | null = cert) =>
    testResolutionOf({ [`${REVIEWED}:443`]: { address: "127.0.0.1", port } }, ca ?? undefined);

  it("reaches the fake's random port for the mapped origin; Host and SNI stay the reviewed host", async () => {
    const res = await safeFetch(`https://${REVIEWED}/echo`, init(), STRICT, {
      testResolution: byPort(),
    });
    expect(await res.json()).toEqual({ host: REVIEWED, sni: REVIEWED });
  });

  it("does not redirect another port of the same host", async () => {
    const e = await denied(
      safeFetch(`https://${REVIEWED}:8443/echo`, init(), STRICT, {
        lookup: loopbackLookup,
        testResolution: byPort(),
      }),
    );
    expect(e.code).toBe("net.private_address");
  });

  it("still requires https and the test CA for the mapped origin", async () => {
    // http://host maps nothing (port 80 is another origin): the ordinary https rule refuses it
    const insecure = await denied(
      safeFetch(`http://${REVIEWED}/echo`, init(), STRICT, { testResolution: byPort() }),
    );
    expect(insecure.code).toBe("net.insecure_url");
    await expect(
      safeFetch(`https://${REVIEWED}/echo`, init(), STRICT, { testResolution: byPort(null) }),
    ).rejects.toThrow();
  });

  it("applies to the pinned client pool (push egress) the same way", async () => {
    const pool = new PinnedClientPool();
    try {
      const echo = await pool.fetch(
        `https://${REVIEWED}/echo`,
        init(),
        STRICT,
        { testResolution: byPort(), redirects: "refuse" },
        (res) => res.json(),
      );
      expect(echo).toEqual({ host: REVIEWED, sni: REVIEWED });
      const e = await denied(
        pool.fetch(
          `https://${REVIEWED}:8443/echo`,
          init(),
          STRICT,
          { lookup: loopbackLookup, testResolution: byPort() },
          (res) => res.text(),
        ),
      );
      expect(e.code).toBe("net.private_address");
    } finally {
      pool.close();
    }
  });

  it("is unchanged without the seam: the reviewed origin goes through DNS and the checks", async () => {
    const e = await denied(
      safeFetch(`https://${REVIEWED}/echo`, init(), STRICT, { lookup: loopbackLookup }),
    );
    expect(e.code).toBe("net.private_address");
  });
});

describe("testResolutionOf", () => {
  it("builds hostname and origin entries, normalized", () => {
    const r = testResolutionOf(
      {
        "API.Example.test": ["127.0.0.1"],
        "push.example.test:443": { address: "::1", port: 41000 },
      },
      "PEM",
    );
    expect(r.hosts).toEqual(new Map([["api.example.test", ["127.0.0.1"]]]));
    expect(r.ports).toEqual(new Map([["push.example.test:443", { address: "::1", port: 41000 }]]));
    expect(r.ca).toBe("PEM");
  });

  it("refuses malformed entries", () => {
    expect(() => testResolutionOf({ "a.test:443": ["127.0.0.1"] })).toThrow("needs a hostname key");
    expect(() => testResolutionOf({ "a.test": [] })).toThrow("one or more IP literals");
    expect(() => testResolutionOf({ "a.test": { address: "127.0.0.1", port: 1 } })).toThrow(
      "needs a hostname:port key",
    );
    expect(() => testResolutionOf({ "a.test:70000": { address: "127.0.0.1", port: 1 } })).toThrow(
      "needs a hostname:port key",
    );
    expect(() => testResolutionOf({ "a.test:443": { address: "a.test", port: 1 } })).toThrow(
      "an IP literal and a port",
    );
    expect(() => testResolutionOf({ "a.test:443": { address: "127.0.0.1", port: 0 } })).toThrow(
      "an IP literal and a port",
    );
    // the host part is a DNS name, as the testing harness requires: no IP literal, no [IPv6]
    for (const key of ["[::1]:443", "127.0.0.1:443", "::1:443", "a_b.test:443"]) {
      expect(() => testResolutionOf({ [key]: { address: "127.0.0.1", port: 1 } })).toThrow(
        "needs a hostname:port key",
      );
    }
    for (const key of ["[::1]", "127.0.0.1", "::1", "a.test/x"]) {
      expect(() => testResolutionOf({ [key]: ["127.0.0.1"] })).toThrow("needs a hostname key");
    }
  });
});
