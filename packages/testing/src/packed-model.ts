import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  kernelDb,
  ProviderRegistry,
  readExtensionPackage,
  withOrgScope,
} from "@capybara-hq/kernel";
import { type ModelProvider, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "./containers.js";
import { type FakeRequest, type FakeResponse, startFakeModelServer } from "./fake-model-server.js";
import {
  executionTierOf,
  expectIsolated,
  type IsolationSeamsInput,
  packPluginArchive,
  startIsolatedTestKernel,
  startIsolationStack,
} from "./isolation/index.js";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  login,
  startTestKernel,
  type TestKernel,
  testKernelConfig,
} from "./kernel-helpers.js";

export interface PackedModel {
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

// Resolve each operation separately so the host supplies the exact model's limits and kind.
async function providerFor(
  kernel: TestKernel,
  adminUrl: string,
  plugin: string,
): Promise<ModelProvider> {
  const raw = createDb(adminUrl, 1);
  try {
    await createLocalAccount(kernelDb(raw), "model-owner");
  } finally {
    await raw.destroy();
  }
  const client = await login(kernel, "model-owner");
  const org = await createOrg(client, "Conformance");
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

async function fakeNet(work: string, upstream: ModelUpstream, cleanups: Cleanup[]) {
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

/** One pack for both arms. The caller owns teardown even if a case fails. */
export async function openPackedModel(
  target: PackedModel,
  upstream?: ModelUpstream,
  live?: Record<string, string | Record<string, string>>,
) {
  const profile = isolatedProfile();
  if (!profile) throw new Error("Missing Linux isolation profile");
  const cleanups: Cleanup[] = [];
  const teardown = async () => {
    for (const close of cleanups.reverse()) await close().catch(() => {});
  };
  try {
    const work = await mkdtemp(join(tmpdir(), "model-suite-"));
    cleanups.push(() => rm(work, { recursive: true, force: true }));
    const archive = await packPluginArchive(target.dir, work);
    const { section } = await readExtensionPackage(archive.bytes, {
      maxBytes: 64 * 1024 * 1024,
      hostSdkVersion: SDK_VERSION,
    });
    const { plugin } = target;
    if (section.name !== plugin) throw new Error("Unexpected model archive");
    const settings = { ...target.config };
    const placements = section.manifest.permissions?.credentialPlacements ?? [];
    const secrets = section.manifest.config.deployment.filter((f) => f.secret).map((f) => f.path);
    if (live && Object.keys(live).some((field) => !secrets.includes(field)))
      throw new Error("Unreviewed credential");
    for (const field of secrets) {
      if (
        Object.hasOwn(settings, field) ||
        !placements.some(
          (p) =>
            p.scheme === "bearer" && p.field === field && p.operation.startsWith("model-provider."),
        )
      )
        throw new Error("Expected a brokered model secret");
      const endpoint = placements.find(
        (p) =>
          p.scheme === "bearer" && p.field === field && p.destination.kind === "model-endpoint",
      )?.destination;
      const fakeValue = () => {
        if (endpoint?.kind !== "model-endpoint") return randomUUID();
        const entries = settings[endpoint.field];
        if (!Array.isArray(entries)) throw new Error("Missing model endpoints");
        return Object.fromEntries(entries.map((entry) => [entry.name, randomUUID()]));
      };
      const value = live ? live[field] : fakeValue();
      if (!value) throw new Error("Missing model credential");
      settings[field] = value;
    }
    const config = { extensionConfig: { [plugin]: settings }, roles: ["api", "worker"] };
    const extensions = [archive.file];
    const net: IsolationSeamsInput["net"] = upstream && (await fakeNet(work, upstream, cleanups));
    const stack = await startIsolationStack(profile);
    cleanups.push(() => stack.stop());
    const kernel = await startIsolatedTestKernel({
      stack,
      extensions,
      config,
      admission: { [plugin]: { modelProviderFixture: true } },
      ...(net && { net }),
    });
    cleanups.push(() => kernel.close());
    await expectIsolated(kernel, plugin);
    const provider = await providerFor(kernel, kernel.db.adminUrl, plugin);
    async function inProcess() {
      const pg = await startTestPostgres();
      cleanups.push(() => pg.stop());
      const redis = await startTestRedis();
      cleanups.push(() => redis.stop());
      const control = await startTestKernel(
        testKernelConfig(
          { pg: pg.url, redis: redis.url },
          { ...config, extensions, extensionHost: { dir: join(work, "control") } },
        ),
      );
      cleanups.push(() => control.close());
      if (executionTierOf(control, plugin) !== "in_process")
        throw new Error("Unexpected control tier");
      return providerFor(control, pg.url, plugin);
    }
    return { provider, inProcess, teardown };
  } catch (error) {
    await teardown();
    throw error;
  }
}
