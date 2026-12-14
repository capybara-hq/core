import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, kernelDb, readExtensionPackage } from "@capybara-hq/kernel";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertIsolatedSection,
  isolatedDeploymentSchema,
} from "../../kernel/src/extensions/isolated/admission.js";
import {
  reviewedStorageConfig,
  S3Transport,
} from "../../kernel/src/extensions/isolated/s3-transport.js";
import { safeFetch, testResolutionOf } from "../../kernel/src/net/safe-fetch.js";
import { selfSigned } from "../../kernel/test/net/self-signed.js";
import { startTestS3, type TestS3 } from "../src/containers.js";
import { fakeExtensionDir } from "../src/fixtures.js";
import {
  executionTierOf,
  ISOLATION_STORAGE_PLUGIN,
  packPluginArchive,
  startIsolatedDualReplica,
  startIsolatedTestKernel,
  startIsolationStack,
  uploadLibraryFile,
} from "../src/isolation/index.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
  waitFor,
} from "../src/kernel-helpers.js";

// The isolation harness's `storage` option (#1519): an isolated test kernel gets a real object
// store (the fake-object-store fixture on SeaweedFS, in the kernel process with the full access
// its review asks for) next to the isolated plugin under test, so a test can upload a library file
// and the kernel's file routes read its bytes back. Isolation profile only, like
// isolation.container.test.ts.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";
const PLUGIN = "isolation-file-preview";

describe.runIf(required && skip !== null)("the isolation profile is required", () => {
  it("is configured", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${skip}`);
  });
});

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(skip !== null)(
  `the isolation harness's storage option${skip ? ` (skipped: ${skip})` : ""}`,
  () => {
    it("uploads a library file whose bytes the kernel and the isolated previewer read back", async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const work = await mkdtemp(join(tmpdir(), "isolation-storage-"));
      dirs.push(work);
      const stack = await startIsolationStack({
        engineSocket: probe.profile.engineSocket,
        stateDir: probe.profile.stateDirectory,
        image: probe.profile.image,
      });
      try {
        const archive = await packPluginArchive(fakeExtensionDir(PLUGIN), work);
        const kernel = await startIsolatedTestKernel({
          stack,
          extensions: [archive.file],
          storage: true,
          config: { roles: ["api", "worker"] },
        });
        try {
          // the plugin under test stays isolated; the store runs in the kernel process
          expect(kernel.plugins).toEqual([PLUGIN]);
          expect(executionTierOf(kernel, PLUGIN)).toBe("isolated");
          expect(executionTierOf(kernel, ISOLATION_STORAGE_PLUGIN)).toBe("in_process");
          const raw = createDb(kernel.db.adminUrl, 1);
          try {
            await createLocalAccount(kernelDb(raw), "storage-owner");
          } finally {
            await raw.destroy();
          }
          const req = await login(kernel, "storage-owner");
          const orgId = await createOrg(req, "Storage");
          await enableOrgExtension(req, orgId, PLUGIN);
          const fileId = await uploadLibraryFile(req, orgId, {
            name: "hello.txt",
            contentType: "text/plain",
            bytes: new TextEncoder().encode("hello storage"),
          });
          const content = await req({
            method: "GET",
            url: `/api/v1/orgs/${orgId}/files/${fileId}/content`,
          });
          expect(content.statusCode, content.body).toBe(200);
          expect(content.body).toBe("hello storage");
          // the isolated previewer reads the stored bytes through its grant
          const preview = await req({
            method: "GET",
            url: `/api/v1/orgs/${orgId}/files/${fileId}/previews/${PLUGIN}/text`,
          });
          expect(preview.statusCode, preview.body).toBe(200);
          expect((preview.json() as { view: unknown }).view).toMatchObject({
            blocks: [
              { type: "text", markdown: expect.stringMatching(/^hello storage from process \d+$/) },
            ],
          });
        } finally {
          await kernel.close();
        }
      } finally {
        await stack.stop();
      }
    });
  },
);

const store = "isolation-object-store";
const host = "storage.isolation.test";
function deployment(s3: TestS3) {
  return {
    endpoint: s3.endpoint,
    region: s3.region,
    bucket: s3.bucket,
    forcePathStyle: true,
    accessKeyId: s3.accessKey,
    secretAccessKey: s3.secretKey,
  };
}

// This also runs without a user-namespaced Engine. Exercise the packed schema and actual
// backend independently of the runtime, including the default refusal before catalog marking.
it.skipIf(docker !== null)(
  "packs a brokered store and signs a SeaweedFS listing, write and range read",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "storage-archive-"));
    dirs.push(work);
    const archive = await packPluginArchive(fakeExtensionDir(store), work);
    const { section } = await readExtensionPackage(archive.bytes, {
      maxBytes: 64 * 1024 * 1024,
      hostSdkVersion: SDK_VERSION,
    });
    expect(() => assertIsolatedSection(section)).toThrow();
    assertIsolatedSection(section, { objectStoreFixture: true });
    const schema = isolatedDeploymentSchema(section.configSchemas?.deployment);
    const s3 = await startTestS3();
    let proxy: Awaited<ReturnType<typeof gateway>> | undefined;
    try {
      proxy = await gateway(s3);
      const config = reviewedStorageConfig(schema, schema.parse(proxy.config));
      const signal = new AbortController().signal;
      const testResolution = testResolutionOf(proxy.net.hosts, proxy.net.ca);
      const client = new S3Transport(config, {
        fetch: (url, init) =>
          safeFetch(
            url,
            { ...init, signal: init?.signal ?? signal },
            { allowInsecureLoopback: false, allowPrivateHosts: [], trustedOrigins: [] },
            { testResolution, redirects: "refuse" },
          ),
      });
      try {
        const key = "deployment/shared";
        expect((await client.list("deployment/.readiness/", 1, undefined, signal)).items).toEqual(
          [],
        );
        await client.put(key, "text/plain", 14, new Blob(["shared storage"]).stream(), signal);
        const item = await client.get({ method: "get", key, range: { start: 7, end: 13 } }, signal);
        expect(item?.head.size).toBe(14);
        expect(await new Response(item?.body).text()).toBe("storage");
      } finally {
        client.close();
      }
    } finally {
      proxy?.close();
      await s3.stop();
    }
  },
);

// Preserve the signed Host, path and headers. Only the test origin can reach this loopback
// listener. Forward real S3 requests except for a dedicated throttled key and failed probes.
async function gateway(s3: TestS3) {
  const { cert, key } = selfSigned([host], ["127.0.0.1"]);
  const counts = { probes: 0, failedProbes: 0, throttled: 0 };
  let fail = false;
  const server = createServer({ cert, key }, (req, res) => {
    const path = req.url ?? "/";
    const url = new URL(path, s3.endpoint);
    const check = url.searchParams.get("prefix") === "deployment/.readiness/";
    const throttle = url.pathname.endsWith("/deployment/throttle");
    if (throttle || (check && fail)) {
      if (throttle) counts.throttled++;
      if (check) counts.failedProbes++;
      req.resume();
      res
        .writeHead(503, { "content-type": "application/xml" })
        .end("<Error><Code>SlowDown</Code></Error>");
      return;
    }
    const upstream = request(
      s3.endpoint,
      { method: req.method, path, headers: req.headers },
      (response) => {
        if (check) console.info("probe response", port, response.statusCode, upstream.reusedSocket);
        if (check && response.statusCode === 200) counts.probes++;
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    upstream.on("error", (e: NodeJS.ErrnoException) => {
      console.info("probe transport", port, e.code, upstream.reusedSocket);
      res.destroy();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    net: { hosts: { [`${host}:443`]: { address: "127.0.0.1", port } }, ca: cert },
    config: { ...deployment(s3), endpoint: `https://${host}` },
    counts,
    failProbes(value: boolean) {
      fail = value;
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

it.skipIf(skip !== null)(
  "rechecks each replacement and recovers a crashed storage lane without fencing its sibling",
  async () => {
    if (!probe.ok) throw new Error(probe.reason);
    const work = await mkdtemp(join(tmpdir(), "storage-dual-"));
    dirs.push(work);
    const archive = await packPluginArchive(fakeExtensionDir(store), work);
    const stack = await startIsolationStack({
      engineSocket: probe.profile.engineSocket,
      stateDir: probe.profile.stateDirectory,
      image: probe.profile.image,
    });
    try {
      const s3 = await startTestS3();
      try {
        const proxy = await gateway(s3);
        try {
          const dual = await startIsolatedDualReplica({
            stack,
            extensions: [archive.file],
            admission: { [store]: { objectStoreFixture: true } },
            net: proxy.net,
            config: { extensionConfig: { [store]: proxy.config } },
          });
          try {
            const [a, b] = dual.replicas;
            const status = async (r: typeof a) => {
              const response = await r.request("/readyz");
              await response.body?.cancel();
              return response.status;
            };
            expect(a.pid).not.toBe(b.pid);
            await Promise.all(dual.replicas.map((r) => r.expectIsolated(store)));
            expect(proxy.counts.probes).toBeGreaterThanOrEqual(4);
            expect(await a.storage("uri")).toBe(`s3://${s3.bucket}/deployment/shared`);
            expect(await a.storage("write")).toBe(14);
            expect(await b.storage("read")).toBe("storage");
            const before = proxy.counts.probes;
            await expect(a.storage("throttle")).rejects.toThrow("storage.unavailable");
            expect(proxy.counts.throttled).toBe(1);
            expect(await status(a)).toBe(200);
            await waitFor(
              async () => proxy.counts.probes > before,
              30000,
              "successful recheck after 503",
            );
            expect(await a.storage("read")).toBe("storage");

            proxy.failProbes(true);
            await expect(a.storage("crash")).rejects.toThrow();
            await waitFor(async () => (await status(a)) === 503, 30000, "A lost its lane");
            expect(await status(b)).toBe(200);
            expect(await b.storage("read")).toBe("storage");
            proxy.failProbes(false);
            await waitFor(
              async () => a.storage("recover"),
              60000,
              "A recovered after a fresh probe",
              500,
            );
            expect(await status(a)).toBe(200);
            for (const replica of dual.replicas) {
              const baseline = proxy.counts.probes;
              expect(await replica.storage("reload")).toBe(true);
              expect(proxy.counts.probes).toBeGreaterThan(baseline);
              expect(await status(replica)).toBe(200);
              expect(await replica.storage("read")).toBe("storage");
            }
          } finally {
            await dual.stop();
          }
        } finally {
          proxy.close();
        }
      } finally {
        await s3.stop();
      }
    } finally {
      await stack.stop();
    }
  },
);

async function requiredInstall(adminUrl: string, revision: { version: string; sha512: string }) {
  const raw = createDb(adminUrl, 1);
  try {
    const { bytes, ...row } = await kernelDb(raw)
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .innerJoin("extension_blobs as b", "b.sha256", "p.sha256")
      .innerJoin("extension_revision_grants as g", (join) =>
        join
          .onRef("g.plugin", "=", "i.name")
          .onRef("g.version", "=", "i.approved_version")
          .onRef("g.sha512", "=", "i.approved_sha512")
          .onRef("g.generation", "=", "i.approved_generation"),
      )
      .where("i.name", "=", store)
      .select([
        "i.source",
        "i.required",
        "i.desired_state",
        "i.sha256",
        "i.migrated_sha",
        "i.version",
        "p.sha512",
        "p.blob_store",
        "b.bytes",
        "g.source as approval",
        "g.state",
        "g.realms",
        "g.version as approvedVersion",
        "g.sha512 as approvedHash",
      ])
      .executeTakeFirstOrThrow();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(createHash("sha512").update(bytes).digest("hex")).toBe(revision.sha512);
    expect(row).toEqual({
      source: "bootstrap",
      required: true,
      desired_state: "enabled",
      sha256,
      migrated_sha: sha256,
      version: revision.version,
      sha512: revision.sha512,
      blob_store: "pg",
      approval: "operator_cli",
      state: "approved",
      realms: {},
      approvedVersion: revision.version,
      approvedHash: revision.sha512,
    });
    return sha256;
  } finally {
    await raw.destroy();
  }
}

for (let sample = 1; sample <= 8; sample++)
  it.skipIf(skip !== null)(
    "elects the required PG install before its consumer on both replicas and refuses a failed probe " +
      sample,
    async () => {
      if (!probe.ok) throw new Error(probe.reason);
      const work = await mkdtemp(join(tmpdir(), "storage-required-"));
      dirs.push(work);
      const consumer = await packPluginArchive(fakeExtensionDir("fake-storage-user"), work);
      const stack = await startIsolationStack({
        engineSocket: probe.profile.engineSocket,
        stateDir: probe.profile.stateDirectory,
        image: probe.profile.image,
      });
      try {
        const s3 = await startTestS3();
        try {
          const proxy = await gateway(s3);
          let second: Awaited<ReturnType<typeof gateway>> | undefined;
          try {
            second = await gateway(s3);
            // Only the consumer is config-declared. Both kernels run the offline bootstrap step.
            const input = {
              stack,
              extensions: [consumer.file],
              net: proxy.net,
              secondReplicaNet: second.net,
              storage: { isolated: true as const, s3: { ...s3, endpoint: proxy.config.endpoint } },
            };
            const dual = await startIsolatedDualReplica(input).catch((e) => {
              console.info("startup", sample, proxy.counts, second?.counts);
              throw e;
            });
            try {
              const revision = dual.revisions[store];
              if (!revision) throw new Error(`Missing required bootstrap revision for ${store}`);
              const sha256 = await requiredInstall(dual.db.adminUrl, revision);
              const [a, b] = dual.replicas;
              expect(a.pid).not.toBe(b.pid);
              for (const replica of dual.replicas) {
                expect(await replica.storage("installed")).toEqual({
                  source: "install",
                  sha256,
                  ready: true,
                  elected: true,
                  order: [store, "fake-storage-user"],
                });
                const response = await replica.request("/readyz");
                await response.body?.cancel();
                expect(response.status).toBe(200);
              }
              // Pre-publication probe and the final readiness check on each independent connection.
              for (const listener of [proxy, second])
                expect(listener.counts.probes).toBeGreaterThanOrEqual(2);
              expect(await a.storage("write")).toBe(14);
              expect(await b.storage("read")).toBe("storage");
            } finally {
              await dual.stop();
            }
            proxy.failProbes(true);
            second.failProbes(true);
            await expect(
              startIsolatedDualReplica(input).then((pair) => pair.stop()),
            ).rejects.toThrow(/Required object storage isolation-object-store is unavailable/);
            for (const listener of [proxy, second])
              expect(listener.counts.failedProbes).toBeGreaterThan(0);
          } finally {
            second?.close();
            proxy.close();
          }
        } finally {
          await s3.stop();
        }
      } finally {
        await stack.stop();
      }
    },
  );
