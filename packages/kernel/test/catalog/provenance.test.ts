import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type FakeNpmRegistry,
  npmProvenanceAttestations,
  startFakeNpmRegistry,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { LookupFn, NetPolicy } from "../../src/net/public-address.js";
import * as safeFetchModule from "../../src/net/safe-fetch.js";
import {
  fetchOfficialPublisher,
  verifyOfficialPublisher,
} from "../../src/packages/official-publisher.js";
import {
  fetchNpmAttestations,
  fetchProvenance,
  parseAttestations,
  sameRepository,
} from "../../src/packages/provenance.js";

const tgz = new TextEncoder().encode("a plugin tarball");
const other = new TextEncoder().encode("another tarball");
const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPO = "https://github.com/acme/plugins";

let reg: FakeNpmRegistry;
/** The kernel's policy shape: the configured registry's origin is trusted. */
const trusting = (registry: string): NetPolicy => ({
  allowInsecureLoopback: false,
  allowPrivateHosts: [],
  trustedOrigins: [registry],
});
const cfg = () => ({
  registry: reg.url,
  maxBytes: 1024 * 1024,
  token: "npm-secret",
  net: trusting(reg.url),
});
const signal = () => AbortSignal.timeout(10_000);

beforeAll(async () => {
  reg = await startFakeNpmRegistry({
    packages: [
      {
        name: "@acme/plugin-crm",
        version: "1.2.0",
        tgz,
        attestations: npmProvenanceAttestations({
          name: "@acme/plugin-crm",
          version: "1.2.0",
          tgz,
          repository: REPO,
          commit: COMMIT,
        }),
      },
      // published without provenance
      { name: "@acme/plain", version: "1.0.0", tgz },
      {
        name: "@acme/no-repo",
        version: "1.0.0",
        tgz,
        attestations: npmProvenanceAttestations({
          name: "@acme/no-repo",
          version: "1.0.0",
          tgz,
          repository: REPO,
          commit: COMMIT,
          predicate: { buildDefinition: { buildType: "x", externalParameters: {} } },
        }),
      },
      { name: "@acme/garbage", version: "1.0.0", tgz, attestations: { attestations: "nope" } },
    ],
  });
});

afterAll(async () => {
  await reg?.stop();
});

describe("fetchProvenance (spec §5.5: display only, never fails an import)", () => {
  it("reads repository, commit, workflow and build type from the SLSA v1 statement in the DSSE envelope", async () => {
    const p = await fetchProvenance(cfg(), "@acme/plugin-crm", "1.2.0", signal(), {
      integrity: sri(tgz),
    });
    expect(p).toEqual({
      checked: true,
      repository: REPO,
      commit: COMMIT,
      workflow: ".github/workflows/release.yml",
      buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
    });
    // the npm client's path (scoped name with %2f) and the registry token, sent to the registry
    const at = reg.requests.indexOf("/-/npm/v1/attestations/@acme%2fplugin-crm@1.2.0");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(reg.authorizations[at]).toBe("Bearer npm-secret");
  });

  it("a statement about another tarball is not shown", async () => {
    const p = await fetchProvenance(cfg(), "@acme/plugin-crm", "1.2.0", signal(), {
      integrity: sri(other),
    });
    expect(p).toEqual({
      checked: false,
      reason: "the provenance is about another tarball than the one downloaded",
    });
  });

  it("a registry without attestations for the version: not checked", async () => {
    expect(await fetchProvenance(cfg(), "@acme/plain", "1.0.0", signal())).toEqual({
      checked: false,
      reason: "the registry has no provenance for this version",
    });
  });

  it("missing fields or a malformed answer: not checked, with the reason", async () => {
    expect(await fetchProvenance(cfg(), "@acme/no-repo", "1.0.0", signal())).toEqual({
      checked: false,
      reason: "the provenance names no repository",
    });
    expect(await fetchProvenance(cfg(), "@acme/garbage", "1.0.0", signal())).toEqual({
      checked: false,
      reason: "the attestations answer is not in the npm format",
    });
    expect(parseAttestations({ attestations: [] })).toEqual({
      checked: false,
      reason: "the registry has no SLSA provenance for this version",
    });
    const bad = npmProvenanceAttestations({
      name: "x",
      version: "1.0.0",
      tgz,
      repository: REPO,
      commit: "not-a-sha",
    });
    expect(parseAttestations(bad)).toMatchObject({
      checked: false,
      reason: "the provenance names no git commit",
    });
  });

  it("an unreachable registry, a slow one, an oversized answer: not checked, never a throw", async () => {
    const offline = await fetchProvenance(
      { registry: "http://127.0.0.1:1", maxBytes: 1, net: trusting("http://127.0.0.1:1") },
      "@acme/plugin-crm",
      "1.2.0",
      signal(),
    );
    expect(offline.checked).toBe(false);
    expect((offline as { reason: string }).reason).toMatch(/^cannot read the attestations/);

    const slow = createServer((req, res) => {
      if (req.url?.includes("big")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(`{"attestations":[${'"x",'.repeat(400_000)}"x"]}`);
        return;
      }
      setTimeout(() => res.end("{}"), 5_000).unref();
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    try {
      const late = await fetchProvenance(
        { registry: url, maxBytes: 1, net: trusting(url) },
        "slow",
        "1.0.0",
        AbortSignal.timeout(200),
      );
      expect(late).toEqual({ checked: false, reason: "the registry did not answer in time" });
      const big = await fetchProvenance(
        { registry: url, maxBytes: 1, net: trusting(url) },
        "big",
        "1.0.0",
        signal(),
      );
      expect(big).toEqual({
        checked: false,
        reason: "cannot read the attestations: the attestations are too large",
      });
    } finally {
      slow.closeAllConnections();
      await new Promise<void>((r) => slow.close(() => r()));
    }
  });
});

describe("fetchProvenance goes through packages/kernel/src/net", () => {
  it("a registry host the policy does not allow is not checked, and nothing is sent", async () => {
    const lookup: LookupFn = async () => [{ address: "10.0.0.5", family: 4 }];
    const p = await fetchProvenance(
      {
        registry: "https://registry.corp.invalid/",
        maxBytes: 1024,
        token: "npm-secret",
        net: { allowInsecureLoopback: false, allowPrivateHosts: [], trustedOrigins: [] },
        lookup,
      },
      "@acme/plugin-crm",
      "1.2.0",
      signal(),
    );
    expect(p).toMatchObject({ checked: false });
    expect((p as { reason: string }).reason).toMatch(
      /^the network rules refused the attestations: .*private or reserved address/,
    );
  });
});

describe("sameRepository", () => {
  it("ignores git+, .git, a trailing slash and case", () => {
    expect(sameRepository("git+https://GitHub.com/Acme/Plugins.git", `${REPO}/`)).toBe(true);
    expect(sameRepository(REPO, "https://github.com/acme/other")).toBe(false);
  });
});

describe("official npm publisher proof", () => {
  // npm's public metadata for this version names a user publisher without a trustedPublisher
  // marker. The two attestations still authenticate the registry and build, independently.
  const readFixture = () =>
    JSON.parse(
      readFileSync(
        new URL("./fixtures/unenrolled-but-provenanced-object-store-s3.json", import.meta.url),
        "utf8",
      ),
    );
  const revision = {
    name: "@capybara-hq/plugin-object-store-s3",
    version: "0.1.0-rc.13",
    integrity:
      "sha512-J0bhmRafIoifcZsI6ESTTKClZMSN/cPLVFKfVBIjGTzhGcZobAuTY5+m+j3zMeZCQcEzirBhtF3t76KpslWTZg==",
  };

  async function withAttestationResponses(
    first: { status?: number; body: unknown; headers?: Record<string, string> },
    check: (fetchProof: () => ReturnType<typeof fetchOfficialPublisher>) => Promise<void>,
    respond: (request: IncomingMessage, attempt: number) => typeof first = () => first,
  ) {
    let requests = 0;
    const registry = createServer((req, res) => {
      const response = respond(req, ++requests);
      res.writeHead(response.status ?? 200, {
        "content-type": "application/json",
        ...response.headers,
      });
      res.end(JSON.stringify(response.body));
    });
    await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    const config = {
      registry: url,
      maxBytes: 1024 * 1024,
      net: trusting(url),
      retryIncompleteAttestations: true,
    };
    try {
      await check(() => fetchOfficialPublisher(config, revision));
      return requests;
    } finally {
      registry.closeAllConnections();
      await new Promise<void>((resolve) => registry.close(() => resolve()));
    }
  }

  it("revalidates a cached incomplete response and verifies the replacement evidence", async () => {
    const complete = readFixture();
    const cached = {
      body: { attestations: complete.attestations.slice(0, 1) },
      headers: { "cache-control": "public, max-age=31557600", age: "86400", "x-cache": "HIT" },
    };
    const directives: (string | undefined)[] = [];
    const requests = await withAttestationResponses(
      cached,
      async (fetchProof) => {
        await expect(fetchProof()).resolves.toEqual(verifyOfficialPublisher(complete, revision));
      },
      (req) => {
        const directive = req.headers["cache-control"];
        directives.push(directive);
        return directive === "no-cache" ? { body: complete } : cached;
      },
    );
    expect(requests).toBe(2);
    expect(directives).toEqual([undefined, "no-cache"]);
  });

  it("uses distinct scoped package paths on the public npm registry", async () => {
    const registry = "https://registry.npmjs.org";
    const complete = readFixture();
    const fetch = vi
      .spyOn(safeFetchModule, "safeFetch")
      .mockImplementation(async () => Response.json(complete));
    try {
      for (const attempt of [1, 2, 3]) {
        const { body } = await fetchNpmAttestations(
          { registry, maxBytes: 1024 * 1024, net: trusting(registry) },
          revision.name,
          revision.version,
          signal(),
          attempt,
        );
        expect(body).toEqual(complete);
      }
      expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        "/-/npm/v1/attestations/@capybara-hq%2fplugin-object-store-s3@0.1.0-rc.13",
        "/-/npm/v1/attestations/@capybara-hq/plugin-object-store-s3@0.1.0-rc.13",
        "/-/npm/v1/attestations/@capybara-hq%252fplugin-object-store-s3@0.1.0-rc.13",
      ]);
    } finally {
      fetch.mockRestore();
    }
  });

  it("reports the counts and observed types when all three attempts return incomplete evidence", async () => {
    const publishType = "https://github.com/npm/attestation/tree/main/specs/publish/v0.1";
    const publish = readFixture().attestations.find(
      (attestation: { predicateType: string }) => attestation.predicateType === publishType,
    );
    const requests = await withAttestationResponses(
      {
        body: { attestations: [publish] },
        headers: { age: "900", "x-cache": "HIT", "cf-cache-status": "DYNAMIC" },
      },
      async (fetchProof) => {
        await expect(fetchProof()).rejects.toThrow(
          `After 3 attempts: Expected one registry publish attestation and one workflow attestation (registry publish: 1, workflow: 0, predicateTypes: ["${publishType}"]). Registry response cache headers: age="900", x-cache="HIT", cf-cache-status="DYNAMIC"`,
        );
      },
    );
    expect(requests).toBe(3);
  });

  it.each([
    [404, {}, "the registry has no provenance for this version"],
    [429, {}, "the registry answered HTTP 429 for the attestations"],
    [200, { attestations: [] }, "registry publish: 0, workflow: 0, predicateTypes: []"],
  ])("fails on HTTP %i with %j without retrying", async (status, body, error) => {
    const requests = await withAttestationResponses({ status, body }, async (fetchProof) => {
      await expect(fetchProof()).rejects.toThrow(error);
    });
    expect(requests).toBe(1);
  });

  it("does not retry a duplicate or an invalid signed attestation", async () => {
    const duplicate = readFixture();
    duplicate.attestations.push(duplicate.attestations[0]);
    const duplicates = await withAttestationResponses({ body: duplicate }, async (fetchProof) => {
      await expect(fetchProof()).rejects.toThrow(/registry publish: 2, workflow: 1/);
    });
    expect(duplicates).toBe(1);

    const tampered = readFixture();
    tampered.attestations[1].bundle.dsseEnvelope.signatures[0].sig = "AAAA";
    const invalid = await withAttestationResponses({ body: tampered }, async (fetchProof) => {
      await expect(fetchProof()).rejects.toThrow();
    });
    expect(invalid).toBe(1);
  });

  it("verifies unenrolled-but-provenanced object-store-s3 offline", () => {
    const proof = verifyOfficialPublisher(readFixture(), revision);
    expect(proof).toMatchObject({
      checked: true,
      repository: "https://github.com/capybara-hq/plugins",
      workflow: ".github/workflows/release.yml",
      commit: "e5cc914a56d4c1dbb1383ba1729fcac8233dfd16",
      evidenceDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      policyVersion: 1,
    });
  });

  it.each([
    [
      "signed-other-repository.json",
      "@capybara-hq/plugin-model-fake",
      "0.1.0-rc.98",
      "sha512-+Z9kL6P/R1yiw6V6NKSQihzSeoFezbr+w5cQBEV+K8Wi10R4Xikk5CXdDSNlfL057ic1siAK3AwzYqRVq3uo2A==",
      "The signing certificate does not match the official repository identity",
    ],
    [
      "signed-other-workflow-and-ref.json",
      "@playwright/mcp",
      "0.0.86",
      "sha512-4SL9OSINmik3+EObCYJIxH8BkhcqqGU6CM8XIgztW015iBVR9WR6Q0xF180Ery+xuEVyyK5r6nC2bOg3zjgCoA==",
      "The signing certificate does not match the official release workflow or main ref",
    ],
  ])(
    "rejects valid signatures from %s by signing identity",
    (file, name, version, integrity, error) => {
      const bundle = JSON.parse(
        readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"),
      );
      expect(() => verifyOfficialPublisher(bundle, { name, version, integrity })).toThrow(error);
    },
  );

  it("rejects attestations for a different tarball, package or version", () => {
    for (const wrong of [
      { integrity: sri(other) },
      { name: "@capybara-hq/plugin-other" },
      { version: "0.1.0-rc.14" },
    ]) {
      expect(() => verifyOfficialPublisher(readFixture(), { ...revision, ...wrong })).toThrow();
    }
  });

  it("rejects a missing attestation, a changed signed envelope or a missing inclusion proof", () => {
    const missing = readFixture();
    missing.attestations.shift();
    expect(() => verifyOfficialPublisher(missing, revision)).toThrow();
    const tampered = readFixture();
    tampered.attestations[1].bundle.dsseEnvelope.signatures[0].sig = "AAAA";
    expect(() => verifyOfficialPublisher(tampered, revision)).toThrow();
    const noProof = readFixture();
    delete noProof.attestations[1].bundle.verificationMaterial.tlogEntries[0].inclusionProof;
    expect(() => verifyOfficialPublisher(noProof, revision)).toThrow();
  });
});
