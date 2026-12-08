import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FakeGitServer,
  type FakeNpmRegistry,
  startFakeGitServer,
  startFakeNpmRegistry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatalogService } from "../../src/catalog/catalog.service.js";
import { readGitTreeAndOids, resolveGitCommit } from "../../src/catalog/git-source.js";
import { fetchMarketplaceIcon } from "../../src/catalog/marketplace-icons.js";
import { migrate } from "../../src/db/migrator.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { type KernelFetch, KernelFetchOwner } from "../../src/net/kernel-fetch-owner.js";
import type { NetPolicy } from "../../src/net/public-address.js";
import { fetchNpmPackage } from "../../src/packages/npm.js";
import { fetchProvenance } from "../../src/packages/provenance.js";
import { runConfig, startKernel, type TestKernel } from "../helpers/runs.js";

// Connection reuse of the kernel's own requests (#1519, 2.3h PR-B): each path's sockets with
// and without its owner, and the registry token kept to the registry origin on reused clients.

const TOKEN = "npm-token-for-tests";
const bytes = (s: string) => new TextEncoder().encode(s);
const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const NET: NetPolicy = { allowInsecureLoopback: true, allowPrivateHosts: [], trustedOrigins: [] };
const A = bytes("tgz of pa 1.0.0");
const B = bytes("tgz of pb 1.0.0");

let pgc: TestContainer;
let rd: TestContainer;
let reg: FakeNpmRegistry;
let mirror: FakeNpmRegistry;
let git: FakeGitServer;
let k: TestKernel;
let pluginsDir: string;

const PACKAGES = [
  { name: "pa", version: "1.0.0", tgz: A },
  { name: "pb", version: "1.0.0", tgz: B },
];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  [reg, mirror, git] = await Promise.all([
    startFakeNpmRegistry({ packages: PACKAGES }),
    startFakeNpmRegistry({ packages: PACKAGES }),
    startFakeGitServer(),
  ]);
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-owned-egress-"));
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api"],
        extensionHost: { dir: pluginsDir },
        packages: { npmRegistry: reg.url, npmToken: TOKEN },
        marketplaces: { allowInsecureLoopback: true },
      },
    ),
    { env: {} },
  );
});
afterAll(async () => {
  await k?.close();
  await Promise.all([reg?.stop(), mirror?.stop(), git?.stop()]);
  await rm(pluginsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** What one server saw during `work`: its new sockets and requests. */
async function measure(
  server: { sockets: number; requests: unknown[] },
  work: () => Promise<unknown>,
): Promise<{ sockets: number; requests: number }> {
  const sockets = server.sockets;
  const requests = server.requests.length;
  await work();
  return { sockets: server.sockets - sockets, requests: server.requests.length - requests };
}

const signal = () => AbortSignal.timeout(30_000);

describe("ExtensionInstalls (service owner, the deployment's npm token)", () => {
  const installs = () => k.app.get(ExtensionInstalls);

  it("reuses its registry connection for packuments, tarballs and attestations", async () => {
    const before = reg.authorizations.length;
    const seen = await measure(reg, async () => {
      // packument + tarball, then provenance (404 here), then another package
      await installs().fetchNpm({ package: "pa", version: "1.0.0" });
      await installs().fetchProvenance({ package: "pa", version: "1.0.0" });
      await installs().fetchNpm({ package: "pb", version: "1.0.0" });
    });
    expect(seen.requests).toBe(5);
    expect(seen.sockets).toBeLessThanOrEqual(2);
    expect(reg.authorizations.slice(before)).toEqual(Array(5).fill(`Bearer ${TOKEN}`));
  });

  it("never sends the token to a tarball on another origin, with a warm registry client", async () => {
    // the owner holds a client that just carried the token
    await installs().fetchNpm({ package: "pa", version: "1.0.0" });
    expect(reg.authorizations.at(-1)).toBe(`Bearer ${TOKEN}`);
    const before = mirror.authorizations.length;
    for (const _ of [1, 2]) {
      const got = await installs().fetchMarketplacePackage({
        package: "pa",
        version: "1.0.0",
        integrity: sri(A),
        tarball: `${mirror.url}/pa/-/pa-1.0.0.tgz`,
      });
      expect(Buffer.from(got.bytes).equals(Buffer.from(A))).toBe(true);
    }
    expect(mirror.authorizations.slice(before)).toEqual([undefined, undefined]);
  });

  it("still sends the token to a tarball on the registry origin over the reused client", async () => {
    await installs().fetchNpm({ package: "pb", version: "1.0.0" });
    const sockets = reg.sockets;
    await installs().fetchMarketplacePackage({
      package: "pb",
      version: "1.0.0",
      integrity: sri(B),
      tarball: `${reg.url}/pb/-/pb-1.0.0.tgz`,
    });
    expect(reg.authorizations.at(-1)).toBe(`Bearer ${TOKEN}`);
    expect(reg.sockets).toBe(sockets);
  });
});

describe("CatalogService archives (service owner)", () => {
  const catalog = () =>
    k.app.get(CatalogService) as unknown as {
      fetchArchive(a: { url: string; integrity: string }): Promise<{ bytes: Uint8Array }>;
    };

  it("reuses its connection on one origin and sends no credential, even to the registry", async () => {
    // the registry origin, where the same owner sends the deployment's token for publisher proofs
    const before = reg.authorizations.length;
    const seen = await measure(reg, async () => {
      await catalog().fetchArchive({ url: `${reg.url}/pa/-/pa-1.0.0.tgz`, integrity: sri(A) });
      await catalog().fetchArchive({ url: `${reg.url}/pb/-/pb-1.0.0.tgz`, integrity: sri(B) });
      await catalog().fetchArchive({ url: `${reg.url}/pa/-/pa-1.0.0.tgz`, integrity: sri(A) });
    });
    expect(seen).toMatchObject({ requests: 3 });
    expect(seen.sockets).toBeLessThanOrEqual(2);
    expect(reg.authorizations.slice(before)).toEqual([undefined, undefined, undefined]);
  });

  it("sends no credential to an archive on another origin", async () => {
    await catalog().fetchArchive({ url: `${mirror.url}/pb/-/pb-1.0.0.tgz`, integrity: sri(B) });
    expect(mirror.authorizations.at(-1)).toBeUndefined();
  });
});

describe("socket counts by path, standalone and owned", () => {
  /** Runs `work` once with no owner and once with a fresh operation owner. */
  async function compare(
    server: { sockets: number; requests: unknown[] },
    work: (fetch: KernelFetch | undefined) => Promise<unknown>,
  ) {
    const standalone = await measure(server, () => work(undefined));
    const owner = new KernelFetchOwner();
    try {
      const owned = await measure(server, () => work(owner.fetch));
      return { standalone, owned };
    } finally {
      owner.close();
    }
  }

  it("npm packument, tarball and attestations", async () => {
    const counts = await compare(reg, async (fetch) => {
      const cfg = { registry: reg.url, maxBytes: 1024 * 1024, net: NET, ...(fetch && { fetch }) };
      for (const p of PACKAGES) {
        await fetchNpmPackage(cfg, p.name, p.version, signal());
        await fetchProvenance(cfg, p.name, p.version, signal());
      }
    });
    expect(counts.standalone).toEqual({ requests: 6, sockets: 6 });
    expect(counts.owned.requests).toBe(6);
    expect(counts.owned.sockets).toBeLessThanOrEqual(2);
  });

  it("a git source's resolve and read", async () => {
    await git.commit("owned", { "plugin.json": "{}", "a.txt": "a" });
    const url = git.url("owned");
    const counts = await compare(git, async (fetch) => {
      const o = { net: NET, maxBytes: 1024 * 1024, signal: signal(), ...(fetch && { fetch }) };
      const commit = await resolveGitCommit({ url }, o);
      await readGitTreeAndOids({ url, commit }, o);
    });
    expect(counts.standalone.sockets).toBe(counts.standalone.requests);
    expect(counts.owned.requests).toBe(counts.standalone.requests);
    expect(counts.owned.sockets).toBeLessThan(counts.standalone.sockets);
    expect(counts.owned.sockets).toBeLessThanOrEqual(2);
  });

  it("a marketplace's icons on one host", async () => {
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
        "1f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082",
      "hex",
    );
    let sockets = 0;
    const requests: string[] = [];
    const icons: Server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.writeHead(200, { "content-type": "image/png" }).end(png);
    });
    icons.on("connection", () => sockets++);
    await new Promise<void>((r) => icons.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(icons.address() as AddressInfo).port}`;
    try {
      const server = {
        get sockets() {
          return sockets;
        },
        requests,
      };
      const counts = await compare(server, async (fetch) => {
        for (const n of [1, 2, 3, 4]) {
          const r = await fetchMarketplaceIcon(`${base}/icon-${n}.png`, {
            net: NET,
            signal: signal(),
            ...(fetch && { fetch }),
          });
          expect(typeof r).not.toBe("string");
        }
      });
      expect(counts.standalone).toEqual({ requests: 4, sockets: 4 });
      expect(counts.owned.requests).toBe(4);
      expect(counts.owned.sockets).toBeLessThanOrEqual(2);
    } finally {
      icons.closeAllConnections();
      await new Promise((r) => icons.close(r));
    }
  });
});
