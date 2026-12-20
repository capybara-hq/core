import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  asPlatform,
  BootstrapReviewService,
  createDb,
  createLogger,
  ExtensionRegistry,
  ExtensionRevisionGrants,
  KERNEL_ISOLATION_TEST_SEAMS,
  kernelDb,
  loadBootstrapManifest,
  openExtensionCli,
  ProviderRegistry,
  readExtensionPackage,
  startKernelApp,
  withOrgScope,
} from "@capybara-hq/kernel";
import {
  type BootstrapManifest,
  bootstrapFileName,
  type ModelProvider,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "./containers.js";
import { type FakeRequest, type FakeResponse, startFakeModelServer } from "./fake-model-server.js";
import type { PackedFixture } from "./fixtures.js";
import {
  executionTierOf,
  expectIsolated,
  type IsolationSeamsInput,
  isolationTestSeams,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "./isolation/index.js";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
  type TestKernel,
  testKernelConfig,
  testKernelOf,
} from "./kernel-helpers.js";
import { livePackedModelNet, packedModelSecrets } from "./packed-model-secrets.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "./rls-test-db.js";

export interface PackedModel {
  /** Receive JSON kernel log lines from both tiers. Silent by default. */
  log?: { level: "debug" | "info" | "warn" | "error"; write: (line: string) => void };
  /** Exact HTTPS origins to trust in each test org before enabling the extension. */
  trustedOrigins?: readonly string[];
  plugin: string;
  dir: string;
  /** Non-secret deployment settings. Credentials come from the archive's reviewed fields. */
  config: Record<string, unknown>;
}

export interface ModelUpstream {
  /** Reviewed HTTPS hostname(s), without scheme or port. */
  hosts: readonly string[];
  routes(req: FakeRequest): FakeResponse;
}

export function isolatedProfile() {
  const engineSocket =
    process.env.CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET ??
    process.env.CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET;
  const stateDir =
    process.env.CAPYBARA_TEST_ISOLATION_STATE_DIRECTORY ??
    process.env.CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY;
  const image = process.env.CAPYBARA_ISOLATION_LOAD_IMAGE;
  return process.platform === "linux" && engineSocket && stateDir
    ? { engineSocket, stateDir, ...(image && { image }) }
    : undefined;
}

function checkedOrigins(entries: readonly string[] = []): string[] {
  const origins = [...new Set(entries)];
  for (const entry of origins) {
    const url = URL.parse(entry);
    if (url?.protocol !== "https:" || url.origin !== entry || entry.includes("*"))
      throw new Error("Expected an exact HTTPS origin");
  }
  return origins;
}

// Resolve each operation separately so the host supplies the exact model's limits and kind.
async function providerFor(
  kernel: TestKernel,
  adminUrl: string,
  plugin: string,
  trustedOrigins: readonly string[],
): Promise<ModelProvider> {
  const raw = createDb(adminUrl, 1);
  try {
    await createLocalAccount(kernelDb(raw), "model-owner");
    if (trustedOrigins.length)
      await createLocalAccount(kernelDb(raw), "model-admin", "Model admin", { superAdmin: true });
  } finally {
    await raw.destroy();
  }
  const client = await login(kernel, "model-owner");
  const org = await createOrg(client, "Conformance");
  if (trustedOrigins.length) {
    const admin = await login(kernel, "model-admin");
    for (const entry of trustedOrigins) {
      const response = await admin({
        method: "POST",
        url: `/api/v1/admin/orgs/${org}/network-allowances`,
        payload: { entry },
      });
      if (response.statusCode !== 201) throw new Error("Failed to trust model origin");
    }
  }
  await enableOrgExtension(client, org, plugin);
  const registry = kernel.app.get(ProviderRegistry);
  const scoped = <T>(fn: () => T) => withOrgScope(org, fn);
  const resolve = async (model: string, kind: "chat" | "embedding" | "image_generation") =>
    (await registry.resolve(org, { provider: plugin, model }, { kind })).provider;
  return {
    listModels: () =>
      scoped(async () => {
        const entry = (await registry.list(org)).find((p) => p.provider === plugin);
        if (!entry) throw new Error("Model listing unavailable");
        return entry.models.map((m) => {
          if (m.kind === "other") throw new Error("Unknown model kind");
          return { ...m, kind: m.kind };
        });
      }),
    async *stream(req, opts) {
      const provider = await scoped(() => resolve(req.model, "chat"));
      const source = provider.stream(req, opts)[Symbol.asyncIterator]();
      try {
        for (;;) {
          const event = await scoped(() => source.next());
          if (event.done) return;
          yield event.value;
        }
      } finally {
        await scoped(() => source.return?.());
      }
    },
    embed: (req, opts) =>
      scoped(async () => {
        const provider = await resolve(req.model, "embedding");
        if (!provider.embed) throw new Error("Missing embed");
        return provider.embed(req, opts);
      }),
    generateImage: (req, opts) =>
      scoped(async () => {
        const provider = await resolve(req.model, "image_generation");
        if (!provider.generateImage) throw new Error("Missing generateImage");
        return provider.generateImage(req, opts);
      }),
  };
}

type Cleanup = () => Promise<unknown>;

export async function fakeNet(work: string, upstream: ModelUpstream, cleanups: Cleanup[]) {
  const { hosts, routes } = upstream;
  if (!hosts.length || hosts.some((h) => !/^[a-z0-9.-]+$/i.test(h)))
    throw new Error("Expected HTTPS hostnames");
  const certFile = join(work, "cert.pem"),
    keyFile = join(work, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${hosts[0]}`,
      "-addext",
      `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(",")}`,
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ],
    { stdio: "ignore" },
  );
  const cert = await readFile(certFile, "utf8");
  const fake = await startFakeModelServer(routes, {
    tls: { cert, key: await readFile(keyFile, "utf8") },
  });
  cleanups.push(() => fake.stop());
  const target = { address: "127.0.0.1", port: Number(new URL(fake.url).port) };
  return { hosts: Object.fromEntries(hosts.map((h) => [`${h}:443`, target])), ca: cert };
}

export async function modelArchive(packed: PackedFixture) {
  const { section, sha256 } = await readExtensionPackage(packed.bytes, {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  const sha512 = createHash("sha512").update(packed.bytes).digest("hex");
  return { ...packed, section, sha256, sha512 };
}
type ModelArchive = Awaited<ReturnType<typeof modelArchive>>;

/** Check both the running package and its live operator grant against the same packed bytes. */
async function checkRevision(
  kernel: TestKernel,
  archive: ModelArchive,
  source: "config" | "install",
) {
  const { name: plugin, version } = archive.section;
  const current = kernel.app.get(ExtensionRegistry).current(plugin);
  const grant = await asPlatform("Check the model comparison revision", () =>
    kernel.app.get(ExtensionRevisionGrants).live({ plugin, version, sha512: archive.sha512 }),
  );
  if (
    current?.source !== source ||
    current.version !== version ||
    current.sha256 !== archive.sha256 ||
    grant?.revision.sha512 !== archive.sha512 ||
    grant.source !== "operator_cli" ||
    Boolean(grant.realms.server) !== (source === "install")
  ) {
    throw new Error("Model tier does not serve the reviewed archive and grant");
  }
}

/** One pack for both arms. The caller owns teardown even if a case fails. */
export async function openPackedModel(
  target: PackedModel,
  upstream?: ModelUpstream,
  live?: Record<string, string | Record<string, string>>,
) {
  const origins = checkedOrigins(target.trustedOrigins);
  const profile = isolatedProfile();
  if (!profile) throw new Error("Missing Linux isolation profile");
  const cleanups: Cleanup[] = [];
  const teardown = async () => {
    for (const close of cleanups.reverse()) await close().catch(() => {});
  };
  try {
    const work = await mkdtemp(join(tmpdir(), "model-suite-"));
    cleanups.push(() => rm(work, { recursive: true, force: true }));
    const archive = await modelArchive(await packPluginArchive(target.dir, work));
    const { section } = archive;
    const { plugin } = target;
    if (section.name !== plugin) throw new Error("Unexpected model archive");
    const settings = packedModelSecrets(section.manifest, target.config, live);
    // A live run on a proxy-only host reaches the vendor through the same proxy on both tiers.
    const egress = live ? livePackedModelNet(process.env) : undefined;
    if (egress && upstream) throw new Error("A fake upstream takes no egress proxy");
    const config = {
      extensionConfig: { [plugin]: settings },
      roles: ["api", "worker"],
      ...(egress && { net: egress }),
    };
    const extensions = [archive.file];
    const net: IsolationSeamsInput["net"] = upstream && (await fakeNet(work, upstream, cleanups));
    const stack = await startIsolationStack(profile);
    cleanups.push(() => stack.stop());
    const kernel = await startIsolatedTestKernel({
      stack,
      ...(target.log && { log: target.log }),
      extensions,
      config,
      admission: { [plugin]: { modelProviderFixture: true } },
      ...(net && { net }),
    });
    cleanups.push(() => kernel.close());
    await expectIsolated(kernel, plugin);
    await checkRevision(kernel, archive, "config");
    const provider = await providerFor(kernel, kernel.db.adminUrl, plugin, origins);
    const inProcess = () =>
      openModelControl(archive, config, work, cleanups, net, origins, target.log);
    return { provider, inProcess, teardown };
  } catch (error) {
    await teardown();
    throw error;
  }
}

export async function openModelControl(
  archive: ModelArchive,
  config: Record<string, unknown> & { net?: ReturnType<typeof livePackedModelNet> },
  work: string,
  cleanups: Cleanup[],
  net?: IsolationSeamsInput["net"],
  trustedOrigins?: readonly string[],
  log?: PackedModel["log"],
) {
  const origins = checkedOrigins(trustedOrigins);
  // Config extensions are always isolated sources. A required offline bootstrap pin installs
  // the same bytes through the normal reviewed in-process path on a host without isolation.
  const { name: plugin, version } = archive.section;
  const pin = {
    name: plugin,
    version,
    source: "workspace" as const,
    path: `plugins/${plugin}`,
    required: true,
    integrity: `sha512-${Buffer.from(archive.sha512, "hex").toString("base64")}`,
  };
  const bootstrapManifest: BootstrapManifest = { schemaVersion: 1, plugins: [pin] };
  const dir = join(work, "bootstrap");
  await mkdir(dir);
  await writeFile(join(dir, bootstrapFileName(pin)), archive.bytes);
  const manifest = await loadBootstrapManifest({ builtin: bootstrapManifest });
  const pg = await startTestPostgres();
  cleanups.push(() => pg.stop());
  const redis = await startTestRedis();
  cleanups.push(() => redis.stop());
  const base = testKernelConfig(
    { pg: pg.url, redis: redis.url },
    {
      ...config,
      net: { allowInsecureLoopback: false, ...config.net },
      extensions: [],
      extensionHost: { dir: join(work, "control") },
      extensionPermissions: { autoApprove: false },
    },
  );
  await registerTestExtensionNames([plugin]);
  const reviewed = {
    ...base,
    db: await prepareRlsTestDb(base.db, undefined, { masterKey: base.masterKey }),
  };
  const logger = createLogger(log?.level ?? "error", { write: log?.write ?? (() => {}) });
  // The operator CLI inspects offline pins without executing their code. Bind approval
  // to the exact bytes packed for the isolated arm before starting a full-access server.
  const cli = await openExtensionCli(reviewed, logger);
  try {
    const service = cli.app.get(BootstrapReviewService);
    await asPlatform("Review the packed comparison control", async () => {
      const inputs = await service.collect({ manifest, dir, declared: false, network: false });
      const review = await service.review(inputs);
      const [entry] = review.entries;
      if (
        !review.complete ||
        review.entries.length !== 1 ||
        entry?.origin !== "manifest" ||
        !entry.required ||
        entry.version !== version ||
        entry.name !== plugin ||
        entry.sha512 !== archive.sha512 ||
        entry.status !== "approvable" ||
        !entry.display?.execution.realms.server
      ) {
        throw new Error("Expected the packed model's server full-access review");
      }
      const approval = await service.approve(inputs, review.hash, "cli");
      if (approval.granted.length !== 1 || approval.granted[0]?.name !== plugin)
        throw new Error("Model control approval failed");
    });
  } finally {
    await cli.close();
  }
  // Only the HTTPS fake needs test routing. The control has no fixture trust or admission.
  const seams = net && isolationTestSeams({ net }, [plugin]);
  const control = testKernelOf(
    await startKernelApp(
      reviewed,
      {
        env: {},
        bootstrap: { dir },
        bootstrapManifest,
        logger,
        ...(seams && { [KERNEL_ISOLATION_TEST_SEAMS]: seams }),
      },
      { signals: new EventEmitter() },
    ),
  );
  cleanups.push(() => control.close());
  if (executionTierOf(control, plugin) !== "in_process") throw new Error("Unexpected control tier");
  await checkRevision(control, archive, "install");
  return providerFor(control, pg.url, plugin, origins);
}
