import childProcess, { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { cp, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BootstrapReviewService,
  createDb,
  kernelDb,
  readExtensionPackage,
} from "@capybara-hq/kernel";
import { bootstrapFileName, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { getContainerRuntimeClient, StartedNetwork } from "testcontainers";
import { afterAll, describe, expect, it, vi } from "vitest";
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
import * as containers from "../src/containers.js";
import { startTestS3, type TestContainer, type TestS3 } from "../src/containers.js";
import * as replicas from "../src/dual-replica.js";
import { fakeExtensionDir } from "../src/fixtures.js";
import {
  executionTierOf,
  ISOLATION_STORAGE_PLUGIN,
  type IsolatedDualReplica,
  type IsolationStack,
  packPluginArchive,
  startIsolatedDualReplica,
  startIsolatedTestKernel,
  startIsolationStack,
  uploadLibraryFile,
} from "../src/isolation/index.js";
import * as preparation from "../src/isolation/kernel.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
  waitFor,
} from "../src/kernel-helpers.js";

// The isolation harness's `storage` option (#1519): an isolated test kernel gets a real object
// store (the brokered isolation-object-store fixture on SeaweedFS, isolated like every object
// store) next to the isolated plugin under test, so a test can upload a library file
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
        const s3 = await startTestS3();
        const proxy = await gateway(s3);
        const kernel = await startIsolatedTestKernel({
          stack,
          extensions: [archive.file],
          net: proxy.net,
          storage: {
            isolated: true,
            s3: { ...s3, endpoint: proxy.config.endpoint },
            // the upload below posts the presigned form from the test process
            publicEndpoint: s3.endpoint,
          },
          config: { roles: ["api", "worker"] },
        }).catch(async (error: unknown) => {
          proxy.close();
          await s3.stop();
          throw error;
        });
        try {
          // the plugin under test and the store both run isolated (object storage never runs in
          // the kernel process)
          expect(kernel.plugins).toEqual([PLUGIN, ISOLATION_STORAGE_PLUGIN]);
          expect(executionTierOf(kernel, PLUGIN)).toBe("isolated");
          expect(executionTierOf(kernel, ISOLATION_STORAGE_PLUGIN)).toBe("isolated");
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
          proxy.close();
          await s3.stop();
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
// backend independently of the runtime; catalog 15 admits it without a fixture flag.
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
    expect(() => assertIsolatedSection(section)).not.toThrow();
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
        if (check && response.statusCode === 200) counts.probes++;
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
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

async function requiredInstall(
  adminUrl: string,
  revision: { version: string; sha512: string },
  expected?: { name: string; packageName: string; sha256: string; generation: number },
) {
  const name = expected?.name ?? store;
  const raw = createDb(adminUrl, 1);
  try {
    const {
      bytes,
      packageExtension,
      packageName,
      packageVersion,
      packageSource,
      packageRef,
      generation,
      ...row
    } = await kernelDb(raw)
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
      .where("i.name", "=", name)
      .select([
        "i.source",
        "i.required",
        "i.desired_state",
        "i.sha256",
        "i.migrated_sha",
        "i.version",
        "p.name as packageExtension",
        "p.package_name as packageName",
        "p.version as packageVersion",
        "p.source as packageSource",
        "p.source_ref as packageRef",
        "g.generation",
        "p.sha512",
        "p.blob_store",
        "b.bytes",
        "g.source as approval",
        "g.state",
        "g.disabled_keys",
        "g.realms",
        "g.version as approvedVersion",
        "g.sha512 as approvedHash",
      ])
      .executeTakeFirstOrThrow();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(createHash("sha512").update(bytes).digest("hex")).toBe(revision.sha512);
    if (expected) {
      expect(sha256).toBe(expected.sha256);
      expect({
        packageExtension,
        packageName,
        packageVersion,
        packageSource,
        packageRef,
        generation,
      }).toEqual({
        packageExtension: name,
        packageName: expected.packageName,
        packageVersion: revision.version,
        packageSource: "bootstrap",
        packageRef: `bootstrap:${name}@${revision.version}`,
        generation: expected.generation,
      });
    }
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
      disabled_keys: [],
      realms: {},
      approvedVersion: revision.version,
      approvedHash: revision.sha512,
    });
    return sha256;
  } finally {
    await raw.destroy();
  }
}

it.skipIf(skip !== null)(
  "elects the required PG install before its consumer on both replicas and refuses a failed probe",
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
          const dual = await startIsolatedDualReplica(input);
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
          await expect(startIsolatedDualReplica(input).then((pair) => pair.stop())).rejects.toThrow(
            /Required object storage isolation-object-store is unavailable/,
          );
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

const suppliedIdentity = {
  name: "supplied-store",
  packageName: "@capybara-hq/test-plugin-supplied-store",
  version: "0.2.0",
};
const digest = (bytes: Uint8Array, algorithm = "sha256") =>
  createHash(algorithm).update(bytes).digest("hex");

async function packSupplied(work: string) {
  const source = join(work, "source");
  await cp(fakeExtensionDir(store), source, {
    recursive: true,
    filter: (path) => !path.endsWith("/node_modules"),
  });
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(source, "node_modules"),
  );
  for (const relative of ["package.json", ".capybara-plugin/plugin.json", "src/index.ts"]) {
    const path = join(source, relative);
    const text = await readFile(path, "utf8");
    await writeFile(
      path,
      text
        .replace(store, suppliedIdentity.name)
        .replace('"0.1.0"', JSON.stringify(suppliedIdentity.version)),
    );
  }
  const { file } = await packPluginArchive(source, work);
  const bytes = await readFile(file);
  const sha512 = digest(bytes, "sha512");
  return {
    pin: {
      ...suppliedIdentity,
      file,
      integrity: `sha512-${Buffer.from(sha512, "hex").toString("base64")}`,
    },
    sha256: digest(bytes),
    sha512,
  };
}

type Scenario = "read" | "reject" | "missing" | "probe" | "reacquire";
type Cleanup = (release: () => Promise<void>) => void;
const bucket = "synthetic-store";
const path = `/${bucket}/deployment/shared`;
const payload = Buffer.from("shared storage");

function localStorage(scenario: Scenario, defer: Cleanup) {
  const events: {
    side: "A" | "B";
    method: string;
    path: string;
    range?: string;
    status: number;
    length: number;
    digest: string;
  }[] = [];
  const unexpected: string[] = [];
  let slot: Buffer | undefined;
  let acknowledged = false;
  const listen = async (side: "A" | "B") => {
    const { cert, key } = selfSigned([host], ["127.0.0.1"]);
    const server = createServer({ cert, key }, (req, res) => {
      const reply = (target: string, status: number, body: Buffer, range?: string) => {
        const bytes = req.method === "PUT" && slot ? slot : body;
        events.push({
          side,
          method: req.method ?? "unknown",
          path: target,
          status,
          ...(range && { range }),
          length: bytes.length,
          digest: digest(bytes),
        });
        res.writeHead(status, {
          "content-type": status === 206 ? "text/plain" : "application/xml",
          "content-length": body.length,
          ...(status === 206 && { "content-range": "bytes 7-13/14" }),
        });
        res.end(body);
      };
      const reject = () => {
        unexpected.push(side);
        req.resume();
        reply("unexpected", 400, Buffer.alloc(0));
      };
      const raw = req.url ?? "";
      const target = raw.split("?")[0];
      const query = new URLSearchParams(raw.split("?")[1]);
      if (req.headers.host !== host || raw.split("?").length > 2) return reject();
      const only = (allowed: string[]) =>
        [...query.keys()].every((key) => allowed.includes(key) && query.getAll(key).length === 1);
      if (
        req.method === "GET" &&
        (target === `/${bucket}` || target === `/${bucket}/`) &&
        query.get("list-type") === "2" &&
        query.get("prefix") === "deployment/.readiness/" &&
        query.get("max-keys") === "1" &&
        only(["list-type", "prefix", "max-keys", "x-id", "encoding-type"]) &&
        !req.headers.range
      ) {
        const failed = side === "B" && scenario === "probe";
        return reply(
          target,
          failed ? 503 : 200,
          Buffer.from(
            failed
              ? "<Error><Code>ServiceUnavailable</Code></Error>"
              : "<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>",
          ),
        );
      }
      if (
        target !== path ||
        (raw.includes("?") && !only(["x-id"])) ||
        (scenario !== "read" && scenario !== "reject")
      )
        return reject();
      if (
        side === "A" &&
        req.method === "PUT" &&
        !slot &&
        !req.headers.range &&
        req.headers["content-length"] === "14"
      ) {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.once("error", () => unexpected.push(side));
        req.once("end", () => {
          const bytes = Buffer.concat(chunks);
          if (slot || !bytes.equals(payload)) return reject();
          slot = bytes;
          reply(path, 200, Buffer.alloc(0));
        });
        return;
      }
      if (
        side === "B" &&
        req.method === "GET" &&
        slot &&
        acknowledged &&
        req.headers.range === "bytes=7-13"
      ) {
        const failed = scenario === "reject";
        return reply(
          path,
          failed ? 503 : 206,
          failed
            ? Buffer.from("<Error><Code>ServiceUnavailable</Code></Error>")
            : slot.subarray(7, 14),
          req.headers.range,
        );
      }
      reject();
    });
    defer(async () => {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
      }
      expect(server.address()).toBeNull();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    return { hosts: { [`${host}:443`]: { address: "127.0.0.1", port } }, ca: cert };
  };
  defer(async () => {
    console.info("Supplied store requests", JSON.stringify({ scenario, events, unexpected }));
    expect(unexpected).toEqual([]);
    const data = events.filter((event) => event.path === path);
    expect(data).toHaveLength(scenario === "read" || scenario === "reject" ? 2 : 0);
  });
  return {
    listen,
    events,
    lists: (side: string, status: number) =>
      events.filter((e) => e.side === side && e.path !== path && e.status === status).length,
    data: () => events.filter((e) => e.path === path),
    acknowledge() {
      if (!slot) throw new Error("No captured PUT");
      acknowledged = true;
      return slot.subarray(7, 14);
    },
  };
}

async function absent(dir: string) {
  await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
}

// Only the initial startup reply is authoritative. Never retain IPC error text or the
// child output appended to a parent-side launch error.
function startupFailure(reason: unknown) {
  const line = typeof reason === "string" ? (reason.split("\n", 1)[0] ?? "") : "";
  const { name, version } = suppliedIdentity;
  return {
    missing:
      line.includes(`Bootstrap plugin ${name} ${version}: no file`) &&
      line.includes("a workspace entry cannot be downloaded"),
    probe: line.includes(`Required object storage ${name} is unavailable`),
  };
}

interface ChildObservation {
  child: ChildProcess;
  exited: boolean;
  ready: boolean;
  first?: "ready" | ReturnType<typeof startupFailure>;
}

// startReplica only returns a runner on success. Subscribe at spawn, before its first IPC send.
function observeChildren(defer: Cleanup) {
  const children = new Map<number, ChildObservation>();
  let spawned = 0;
  let index: number | undefined;
  const launch = replicas.startReplica;
  const spawn = childProcess.spawn;
  defer(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });
  vi.spyOn(childProcess, "spawn").mockImplementation(
    new Proxy(spawn, {
      apply(target, receiver, args) {
        const child: ChildProcess = Reflect.apply(target, receiver, args);
        if (index === undefined) return child;
        spawned++;
        const record: ChildObservation = { child, exited: false, ready: false };
        children.set(index, record);
        child.once("exit", () => {
          record.exited = true;
        });
        child.on("message", (message: { type: string; error?: unknown }) => {
          if (message.type === "ready") {
            record.first ??= "ready";
            record.ready = true;
          } else if (message.type === "failed") {
            record.first ??= startupFailure(message.error);
          }
        });
        return child;
      },
    }),
  );
  syncBuiltinESMExports();
  vi.spyOn(replicas, "startReplica").mockImplementation((options, replica, typescript) => {
    index = replica;
    try {
      return launch(options, replica, typescript);
    } finally {
      index = undefined;
    }
  });
  defer(async () => {
    const live = [...children.values()].filter((record) => !record.exited);
    for (const { child } of live) child.kill("SIGKILL");
    if (live.length)
      await waitFor(
        async () => live.every((record) => record.exited),
        10000,
        "emergency child exit",
      );
    console.info(
      "Supplied store exits",
      [...children].map(([replica, { child, exited, ready, first }]) => ({
        replica,
        pid: child.pid,
        first,
        exited,
        ready,
      })),
    );
    expect(live.length).toBe(0);
    expect(spawned).toBe(2);
    expect(new Set([...children.values()].map(({ child }) => child.pid)).size).toBe(2);
    expect([...children.keys()].sort()).toEqual([0, 1]);
  });
  return children;
}

async function serviceId(connection: string) {
  const client = await getContainerRuntimeClient();
  const port = Number(new URL(connection).port);
  const ids = (await client.container.dockerode.listContainers()).filter((container) =>
    container.Ports.some((mapping) => mapping.PublicPort === port),
  );
  if (ids.length !== 1 || !ids[0]) throw new Error("Expected one dedicated test container");
  return ids[0].Id;
}

async function containersGone(ids: string[], networks: string[] = []) {
  const { dockerode } = (await getContainerRuntimeClient()).container;
  await waitFor(
    async () => {
      const containers = await dockerode.listContainers({ all: true });
      const active = await dockerode.listNetworks();
      return (
        !containers.some((container) => ids.includes(container.Id)) &&
        !active.some((network) => networks.includes(network.Name))
      );
    },
    10000,
    "removal of owned isolation resources",
  );
}

async function databaseGone(admin: string, database: string) {
  const client = new pg.Client({ connectionString: admin });
  try {
    await client.connect();
    const result = await client.query("select 1 from pg_database where datname = $1", [
      new URL(database).pathname.slice(1),
    ]);
    expect(result.rowCount).toBe(0);
  } finally {
    await client.end();
  }
}

async function checkUnstored(admin: string, sha256: string) {
  const raw = createDb(admin, 1);
  try {
    const db = kernelDb(raw);
    expect(
      await db
        .selectFrom("extension_packages")
        .select("sha256")
        .where((eb) => eb.or([eb("name", "=", suppliedIdentity.name), eb("sha256", "=", sha256)]))
        .execute(),
    ).toHaveLength(0);
    expect(
      await db
        .selectFrom("extension_blobs")
        .select("sha256")
        .where("sha256", "=", sha256)
        .execute(),
    ).toHaveLength(0);
  } finally {
    await raw.destroy();
  }
}

type Archive = Awaited<ReturnType<typeof packSupplied>>;

function observePreparation(
  stack: IsolationStack,
  archive: Archive,
  scenario: Scenario,
  defer: Cleanup,
) {
  const service = BootstrapReviewService.prototype;
  const review = vi.spyOn(service, "review");
  const approve = vi.spyOn(service, "approve");
  const prepare = preparation.prepareIsolatedKernel;
  let generation: number | undefined;
  vi.spyOn(preparation, "prepareIsolatedKernel").mockImplementation(async (...args) => {
    // The launcher suppresses cleanup rejections. Retain each outcome before it does so.
    let prepared: preparation.PreparedIsolatedKernel;
    try {
      prepared = await prepare(...args);
    } finally {
      const cleanups = args[2];
      for (const [i, release] of cleanups.entries()) {
        const observed = vi.fn(release);
        cleanups[i] = observed;
        defer(async () => {
          expect(observed).toHaveBeenCalledOnce();
          const outcome = observed.mock.results[0];
          if (outcome?.type !== "return") throw new Error("Cleanup did not return");
          await outcome.value;
        });
      }
    }
    const dir = prepared.bootstrap?.bootstrap?.dir;
    const entries = prepared.bootstrap?.bootstrapManifest?.plugins;
    const [entry] = entries ?? [];
    const admin = stack.postgresAdminUrl;
    const [declared] = prepared.config.extensions;
    expect(prepared.config.extensions).toHaveLength(1);
    if (!dir || !entry || !admin || !declared) throw new Error("Missing prepared resources");
    defer(() => databaseGone(admin, prepared.adminUrl));
    for (const owned of [dirname(declared), prepared.config.extensionHost.dir, dirname(dir)]) {
      defer(() => absent(owned));
    }
    const redis = await serviceId(prepared.redisUrl);
    defer(() => containersGone([redis]));
    expect(entries).toEqual([
      {
        source: "workspace",
        path: "plugins/supplied-store",
        name: archive.pin.name,
        required: true,
        version: archive.pin.version,
        integrity: archive.pin.integrity,
      },
    ]);
    const batch = await review.mock.results[0]?.value;
    expect(batch.complete).toBe(true);
    expect(batch.entries[0]?.display?.execution.realms).toEqual({});
    expect(batch.entries).toEqual([
      expect.objectContaining({
        name: archive.pin.name,
        version: archive.pin.version,
        sha512: archive.sha512,
        origin: "manifest",
        required: true,
        status: "approvable",
      }),
    ]);
    expect(approve).toHaveBeenCalledOnce();
    const approved = await approve.mock.results[0]?.value;
    expect(approved.hash).toBe(batch.hash);
    expect(approved.granted).toEqual([
      {
        name: archive.pin.name,
        version: archive.pin.version,
        generation: expect.any(Number),
      },
    ]);
    generation = approved.granted[0].generation;
    const staged = join(dir, bootstrapFileName(entry));
    expect(digest(await readFile(staged))).toBe(archive.sha256);
    if (scenario === "missing") {
      expect(replicas.startReplica).not.toHaveBeenCalled();
      await checkUnstored(prepared.adminUrl, archive.sha256);
      await rm(staged);
    }
    return prepared;
  });
  return () => {
    if (generation === undefined) throw new Error("Expected a completed offline approval");
    return generation;
  };
}

async function checkPair(
  pair: IsolatedDualReplica,
  archive: Archive,
  generation: number,
  wire: ReturnType<typeof localStorage>,
) {
  const { name, version, packageName } = archive.pin;
  const { sha256, sha512 } = archive;
  await requiredInstall(
    pair.db.adminUrl,
    { version, sha512 },
    { name, packageName, sha256, generation },
  );
  const [a, b] = pair.replicas;
  expect(a.pid).not.toBe(b.pid);
  const owners = [];
  for (const replica of pair.replicas) {
    const observation = await replica.storage("installed");
    expect(observation).toEqual({
      source: "install",
      sha256,
      ready: true,
      elected: true,
      order: [name, "fake-storage-user"],
    });
    owners.push(observation);
    const response = await replica.request("/readyz");
    await response.body?.cancel();
    expect(response.status).toBe(200);
  }
  console.info(
    "Supplied store install",
    JSON.stringify({ name, packageName, version, sha256, sha512, generation, owners }),
  );
  for (const side of ["A", "B"]) expect(wire.lists(side, 200)).toBeGreaterThanOrEqual(2);
  expect(wire.data()).toHaveLength(0);
}

// Both nested stack stop loops swallow rejected releases. Observe the owned handles
// before those loops run, independently of the subsequent disappearance checks.
async function stopObservedStack(stack: IsolationStack, postgres: TestContainer | undefined) {
  let networks: readonly string[] = [];
  const socket = stack.isolation.postgresSocket;
  const socketDir = socket && dirname(socket);
  const failures: unknown[] = [];
  const seen = new Set<string>();
  async function release<T>(resource: string, stop: () => Promise<T>): Promise<T> {
    seen.add(resource);
    try {
      return await stop();
    } catch (error) {
      failures.push(new Error(`Failed to release ${resource}`, { cause: error }));
      throw error;
    }
  }

  const restore: (() => void)[] = [];
  try {
    networks = stack.proxy.getNetworkNames();
    for (const [label, container] of [
      ["guard", stack.guard],
      ["proxy", stack.proxy],
      ["postgres", postgres],
    ] as const) {
      if (!container) continue;
      const handle: { stop(): Promise<unknown> } = container;
      const stop = handle.stop.bind(handle);
      const spy = vi.spyOn(handle, "stop").mockImplementation(() => release(label, stop));
      restore.push(() => spy.mockRestore());
    }
    const stopNetwork = StartedNetwork.prototype.stop;
    const network = vi.spyOn(StartedNetwork.prototype, "stop").mockImplementation(function (
      this: StartedNetwork,
    ) {
      const name = this.getName();
      return networks.includes(name)
        ? release(name, () => stopNetwork.call(this))
        : stopNetwork.call(this);
    });
    restore.push(() => network.mockRestore());
    const remove = fs.rm;
    const directory = vi
      .spyOn(fs, "rm")
      .mockImplementation((target, options) =>
        target === socketDir
          ? release("socket directory", () => remove(target, options))
          : remove(target, options),
      );
    restore.push(() => directory.mockRestore());
    syncBuiltinESMExports();
  } catch (error) {
    failures.push(error);
  }
  // An instrumentation failure must never prevent the stack from being stopped.
  try {
    await stack.stop();
  } catch (error) {
    failures.push(error);
  } finally {
    for (const undo of restore.reverse()) undo();
    syncBuiltinESMExports();
  }
  for (const resource of ["guard", "proxy", "postgres", "socket directory", ...networks]) {
    if (!seen.has(resource)) failures.push(new Error(`Unobserved release of ${resource}`));
  }
  if (failures.length) throw new AggregateError(failures, "Isolation stack teardown failed");
}

async function exerciseSupplied(scenario: Scenario, defer: Cleanup) {
  if (!probe.ok) throw new Error(probe.reason);
  const work = await mkdtemp(join(tmpdir(), "supplied-store-"));
  defer(() => absent(work));
  defer(() => rm(work, { recursive: true, force: true }));
  const archive = await packSupplied(work);
  const consumer = await packPluginArchive(fakeExtensionDir("fake-storage-user"), work);
  const allocate = containers.startPostgresContainer;
  const databases = new Map<string, TestContainer>();
  const capture = vi
    .spyOn(containers, "startPostgresContainer")
    .mockImplementation(async (options) => {
      const database = await allocate(options);
      if (options?.socketDir) databases.set(options.socketDir, database);
      return database;
    });
  let stack: IsolationStack;
  try {
    stack = await startIsolationStack({
      engineSocket: probe.profile.engineSocket,
      stateDir: probe.profile.stateDirectory,
      image: probe.profile.image,
    });
  } finally {
    capture.mockRestore();
  }
  const owned = [stack.guard.getId(), stack.proxy.getId()];
  const socket = stack.isolation.postgresSocket;
  if (socket) defer(() => absent(dirname(socket)));
  defer(() => containersGone(owned, stack.proxy.getNetworkNames()));
  defer(() => stopObservedStack(stack, socket ? databases.get(dirname(socket)) : undefined));
  if (!stack.postgresAdminUrl || !stack.isolation.postgresSocket)
    throw new Error("Missing stack database");
  owned.push(await serviceId(stack.postgresAdminUrl));
  // The Docker entrypoint must not take ownership of the runner's temporary bind.
  expect((await lstat(dirname(stack.isolation.postgresSocket))).uid).toBe(process.getuid?.());
  const wire = localStorage(scenario, defer);
  const net = await wire.listen("A");
  const secondReplicaNet = await wire.listen("B");
  expect(net.ca === secondReplicaNet.ca).toBe(false);
  const children = observeChildren(defer);
  const generation = observePreparation(stack, archive, scenario, defer);
  const input = {
    stack,
    extensions: [consumer.file],
    net,
    secondReplicaNet,
    storage: {
      isolated: true as const,
      s3: {
        endpoint: `https://${host}`,
        region: "us-east-1",
        bucket,
        accessKey: "synthetic-access",
        secretKey: "synthetic-secret",
      },
    },
    requiredStoreArchive: archive.pin,
  };

  if (scenario === "read") {
    const wrong = { ...archive.pin, integrity: `sha512-${Buffer.alloc(64).toString("base64")}` };
    await expect(
      startIsolatedDualReplica({ ...input, requiredStoreArchive: wrong }).then((unexpected) =>
        unexpected.stop(),
      ),
    ).rejects.toThrow("Required store integrity mismatch");
    expect(children.size).toBe(0);
    expect(replicas.startReplica).not.toHaveBeenCalled();
    expect(BootstrapReviewService.prototype.approve).not.toHaveBeenCalled();
    expect(wire.events).toHaveLength(0);
    console.info("Supplied store refused wrong integrity before launch");
  }

  let pair: IsolatedDualReplica;
  try {
    pair = await startIsolatedDualReplica(input);
  } catch (error) {
    const header = error instanceof Error ? (error.message.split("\n", 1)[0] ?? "") : "";
    const parent = /^replica failed to start \(index ([01])\): (.*)$/.exec(header);
    if (!parent) {
      if (!children.size) throw error;
      throw new Error("Replica startup failed without an indexed failure response");
    }
    const index = Number(parent[1]);
    const failed = children.get(index);
    if (scenario !== "missing" && scenario !== "probe") {
      throw new Error(`Unexpected supplied store startup failure at replica ${index}`);
    }
    const expected = { missing: scenario === "missing", probe: scenario === "probe" };
    expect(startupFailure(parent[2])).toEqual(expected);
    expect(failed?.first).toEqual(expected);
    expect(failed?.ready).toBe(false);
    if (scenario === "missing") {
      expect(wire.events).toHaveLength(0);
    } else {
      expect(index).toBe(1);
      expect(children.get(0)?.first).toBe("ready");
      expect(wire.lists("A", 200)).toBeGreaterThan(0);
      expect(wire.lists("B", 503)).toBeGreaterThan(0);
      expect(wire.lists("A", 503) + wire.lists("B", 200)).toBe(0);
    }
    console.info("Supplied store startup refusal", { scenario, index, generation: generation() });
    return;
  }
  defer(() => pair.stop());
  if (scenario === "missing" || scenario === "probe")
    throw new Error("Unexpected successful startup");
  for (const replica of pair.replicas) {
    const observed = children.get(replica.index);
    expect(observed?.child.pid).toBe(replica.pid);
    expect(observed?.first).toBe("ready");
  }
  await checkPair(pair, archive, generation(), wire);
  if (scenario === "reacquire") return;
  const [a, b] = pair.replicas;
  expect(await a.storage("write")).toBe(14);
  const slice = wire.acknowledge();
  const put = {
    side: "A",
    method: "PUT",
    path,
    status: 200,
    length: payload.length,
    digest: digest(payload),
  };
  expect(wire.data()).toEqual([put]);
  const read = b.storage("read");
  if (scenario === "reject") await expect(read).rejects.toThrow("storage.unavailable");
  else expect((await read) === slice.toString()).toBe(true);
  expect(wire.data()).toEqual([
    put,
    expect.objectContaining({
      side: "B",
      method: "GET",
      path,
      range: "bytes=7-13",
      status: scenario === "reject" ? 503 : 206,
      ...(scenario === "read" && { length: 7, digest: digest(slice) }),
    }),
  ]);
}

// Always finish every cleanup, including after an unexpected startup success. Keep the
// primary failure and any independently detected leaks in the same test failure.
async function runSupplied(scenario: Scenario) {
  const releases: (() => Promise<void>)[] = [];
  const errors: unknown[] = [];
  try {
    await exerciseSupplied(scenario, (release) => releases.push(release));
  } catch (error) {
    errors.push(error);
  } finally {
    for (const release of releases.reverse()) {
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, `Supplied store ${scenario} failed`);
  console.info("Supplied store cleanup verified", { scenario });
}

describe.skipIf(skip !== null)("supplied required store", () => {
  it("first range read", async () => runSupplied("read"));
  it("B rejects the range GET", async () => runSupplied("reject"));
  it("missing workspace archive", async () => runSupplied("missing"));
  it("B fails its readiness probe", async () => {
    await runSupplied("probe");
    await runSupplied("reacquire");
  });
});
