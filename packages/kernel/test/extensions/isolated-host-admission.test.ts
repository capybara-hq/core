import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ExtensionContext, PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import {
  closeKernelApp,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  startKernelApp,
} from "../../src/app.js";
import { ConfiguredExtensionDbIdentity } from "../../src/db/extension-db.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import {
  readConfiguredExtensionPackage,
  stageConfiguredExtensionPackage,
} from "../../src/extensions/isolated/configured-package.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });

it("stages a validated snapshot after its source archive is replaced", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-snapshot-"));
  const archive = join(root, "fixture.tgz");
  const code = 'throw new Error("The static archive must not be evaluated");';
  try {
    await writeFile(
      archive,
      await pluginTgz({
        manifest: { name: "archive-fixture" },
        extension: { entry: code },
      }),
    );
    const snapshot = await readConfiguredExtensionPackage(pathToFileURL(archive).href, root);
    expect(snapshot.archiveUrl).toBe(pathToFileURL(archive).href);
    expect(snapshot.review.section.name).toBe("archive-fixture");
    snapshot.bytes().fill(0);
    await writeFile(archive, "replacement");
    const staged = await stageConfiguredExtensionPackage(snapshot, join(root, "cache"));
    expect(staged.root).toMatch(/cache[/\\]archive-fixture/);
    expect(await readFile(fileURLToPath(staged.entryUrl), "utf8")).toBe(code);
    await expect(readConfiguredExtensionPackage("fixture.tgz", root)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("limits archive size and refuses symlinks, live entries, and network URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-source-"));
  try {
    const archive = join(root, "fixture.tgz");
    await writeFile(archive, "larger than limit");
    await symlink(archive, join(root, "symlink.tgz"));
    await expect(readConfiguredExtensionPackage("fixture.tgz", root, 1)).rejects.toThrow(
      "package size limit",
    );
    await expect(readConfiguredExtensionPackage("symlink.tgz", root)).rejects.toThrow();
    await expect(readConfiguredExtensionPackage("fixture.mjs", root)).rejects.toThrow(
      "packed .tgz",
    );
    await expect(
      readConfiguredExtensionPackage("https://example.test/fixture.tgz", root),
    ).rejects.toThrow("local");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("fails startup for an approved declaration without isolation before evaluating code", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-admission-"));
  const archive = join(root, "fixture.tgz");
  const evaluated = join(root, "evaluated");
  const name = "isolated-fixture";
  try {
    await writeFile(
      archive,
      await pluginTgz({
        manifest: { name },
        extension: {
          entry: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(evaluated)}, "loaded");
throw new Error("The fixture must be supervised before execution");`,
        },
      }),
    );
    const seen: string[] = [];
    const config = runConfig(
      { pg: postgres.url, redis: redis.url },
      {
        extensions: [archive],
        extensionHost: { dir: join(root, "cache") },
        roles: ["api"],
      },
    );
    for (const _ of [1, 2]) {
      await expect(
        startKernelApp(
          config,
          { env: {}, logger: createLogger("warn", { write: (line) => seen.push(line) }) },
          { signals: new EventEmitter() },
        ),
      ).rejects.toThrow(`Configured extension ${name} was refused`);
    }
    const messages = seen.filter((line) => line.includes("Extension revision refused"));
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0] as string)).toMatchObject({
      plugin: name,
      detail: "The isolated extension supervisor is not configured",
      action: expect.stringContaining("extensionHost.isolation"),
    });
    expect(messages[0]).not.toContain(root);
    await expect(readFile(evaluated)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { recursive: true, force: true })]);
  }
});

it("activates an isolated declaration in split database mode on its provisioned login", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-split-"));
  const archive = join(root, "fixture.tgz");
  const evaluated = join(root, "evaluated");
  const name = "isolated-split";
  const version = "1.0.0";
  const alias = "fixture";
  const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`;
  const server = createServer((_req, res) => res.end("configured endpoint"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let ctx: ExtensionContext | undefined;
  // The host loads the real archive and opens its lease. Only the sandbox adapter is substituted.
  const revision = vi.mocked(isolatedRevision).mockImplementation(async ({ manifest }) => ({
    ...manifest,
    setup(context) {
      ctx = context;
    },
  }));
  revision.mockClear();
  let app: Awaited<ReturnType<typeof startKernelApp>> | undefined;
  try {
    const bytes = await pluginTgz({
      manifest: { name, version },
      extension: {
        manifest: {
          permissions: {
            net: {
              privateEndpoints: [{ alias, purpose: { en: "Test endpoint", zh: "测试端点" } }],
            },
          },
        } as never,
        entry: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(evaluated)}, "loaded");`,
      },
    });
    await writeFile(archive, bytes);
    await registerTestExtensionNames([name]);
    const base = runConfig(
      { pg: postgres.url, redis: redis.url },
      {
        extensions: [archive],
        extensionHost: {
          dir: join(root, "cache"),
          isolation: {
            engineUrl: "http://127.0.0.1:1",
            postgresSocket: join(root, "postgres"),
            socketDir: join(root, "sockets"),
            image: `sha256:${"0".repeat(64)}`,
          },
        },
        roles: ["api"],
        net: { privateEndpoints: { [alias]: { origin, plugins: [name], allowLoopback: true } } },
      },
    );
    const config = { ...base, db: await prepareRlsTestDb({ ...base.db, rls: "enforce" }) };
    expect(config.db.mode).toBe("split");
    app = await startKernelApp(config, { env: {} }, { signals: new EventEmitter() });
    // the gate authenticates for the child now: no isolated_auth refusal
    expect(app.get(ExtensionRegistry).current(name)?.manifest).toMatchObject({ name });
    expect(revision).toHaveBeenCalledTimes(1);
    const options = revision.mock.calls[0]?.[0];
    expect(options?.identity).toMatchObject({ dedicated: true, separate: true, revision: 1 });
    // the revision's gate credential follows the login's rotations through the host
    await expect(options?.credentials?.candidates()).resolves.toEqual([options?.identity]);
    // and the host's rotation hint reaches what it tracks (the revision's gate credential)
    const host = app.get(ExtensionHost);
    const tracked = host.trackedDbPools(name);
    const control = { revision: 1, refresh: vi.fn(async () => {}) };
    const untrack = options?.credentials?.track?.(control);
    expect(host.trackedDbPools(name)).toBe(tracked + 1);
    host.refreshExtensionDbLogin(name, 2);
    expect(control.refresh).toHaveBeenCalledWith(2);
    untrack?.();
    expect(host.trackedDbPools(name)).toBe(tracked);
    await expect(readFile(evaluated)).rejects.toMatchObject({ code: "ENOENT" });

    if (!ctx) throw new Error("The host must create a context for the archive");
    const target = `${origin}/probe`;
    const net = ctx.net;
    expect(await (await net.fetch(target)).text()).toBe("configured endpoint");
    const sha512 = createHash("sha512").update(bytes).digest("hex");
    const revocations = app.get(ExtensionRevocations);
    const identity = { plugin: name, version, sha512 };
    await revocations.revokeKeys(identity, [key], { accountId: null });
    await expect
      .poll(
        async () => {
          try {
            await net.fetch(target);
            return undefined;
          } catch (error) {
            return error;
          }
        },
        { timeout: 5_000 },
      )
      .toMatchObject({ name: "NetDeniedError", code: "net.private_address" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (app) await closeKernelApp(app);
    revision.mockReset();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { recursive: true, force: true })]);
  }
});

it("starts the kernel when a declared extension's sandbox fails and retries on reconcile", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-retry-"));
  const archive = join(root, "fixture.tgz");
  const name = "isolated-retry";
  const resolve = ConfiguredExtensionDbIdentity.prototype.resolve;
  const identity = vi
    .spyOn(ConfiguredExtensionDbIdentity.prototype, "resolve")
    .mockImplementation(async function (this: ConfiguredExtensionDbIdentity, plugin) {
      const resolved = await resolve.call(this, plugin);
      return plugin === name ? { ...resolved, dedicated: true } : resolved;
    });
  let engineReady = false;
  const revision = vi.mocked(isolatedRevision).mockImplementation(async ({ manifest }) => {
    if (!engineReady) throw new Error("Engine temporarily unavailable");
    return { ...manifest, setup() {} };
  });
  let app: Awaited<ReturnType<typeof startKernelApp>> | undefined;
  try {
    await writeFile(archive, await pluginTgz({ manifest: { name }, extension: { entry: "" } }));
    app = await startKernelApp(
      runConfig(
        { pg: postgres.url, redis: redis.url },
        {
          extensions: [archive],
          extensionHost: {
            dir: join(root, "cache"),
            isolation: {
              engineUrl: "http://127.0.0.1:1",
              postgresSocket: join(root, "postgres"),
              socketDir: join(root, "sockets"),
              image: `sha256:${"0".repeat(64)}`,
            },
          },
          roles: ["api"],
        },
      ),
      { env: {} },
      { signals: new EventEmitter() },
    );
    const { db } = app.get(KernelDb);
    const status = () =>
      db
        .selectFrom("extension_replica_status")
        .select(["state", "reason", "detail"])
        .where("plugin", "=", name)
        .executeTakeFirstOrThrow();
    expect(await status()).toMatchObject({
      state: "failed",
      reason: "setup_failed",
      detail: "Engine temporarily unavailable",
    });
    engineReady = true;
    await app.get(ExtensionHost).converge();
    expect(await status()).toMatchObject({ state: "loaded" });
    const registry = app.get(ExtensionRegistry);
    expect(registry.current(name)?.manifest).toMatchObject({ name });
    expect(registry.manifests()).toContainEqual(registry.current(name)?.manifest);
  } finally {
    if (app) await closeKernelApp(app);
    identity.mockRestore();
    revision.mockRestore();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { recursive: true, force: true })]);
  }
});

it("admits a push provider archive to the isolated tier only through the isolation test seam", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-test-seam-"));
  const archive = join(root, "fixture.tgz");
  const otherArchive = join(root, "other.tgz");
  const plainArchive = join(root, "plain.tgz");
  const name = "isolated-push";
  const other = "isolated-push-other";
  const plain = "isolated-plain";
  // only the sandbox adapter is substituted: the push provider's setup provides its point
  const revision = vi.mocked(isolatedRevision).mockImplementation(async ({ manifest }) => ({
    ...manifest,
    setup(ctx) {
      if (manifest.provides.includes("push-provider@1")) {
        ctx.provide("push-provider@1", { apps: () => [], send: async () => [] });
      }
    },
  }));
  revision.mockClear();
  // A push provider entry: the generated fixture purposes cover its declarations, so the
  // deployment's autoApprove can grant it once its review is confirmable
  const pushProvider = (plugin: string) =>
    pluginTgz({
      manifest: { name: plugin },
      extension: {
        manifest: { provides: ["push-provider@1"] } as never,
        entry: [
          'import { defineExtension } from "@capybara-hq/plugin-sdk";',
          `export default defineExtension({ name: ${JSON.stringify(plugin)}, version: "1.0.0", sdk: "^0.1.0-rc.0", provides: ["push-provider@1"], permissions: {}, setup() {} });`,
        ].join("\n"),
      },
    });
  let app: Awaited<ReturnType<typeof startKernelApp>> | undefined;
  try {
    const pushBytes = await pushProvider(name);
    await writeFile(archive, pushBytes);
    await writeFile(otherArchive, await pushProvider(other));
    await writeFile(plainArchive, await pluginTgz({ manifest: { name: plain }, extension: {} }));
    await registerTestExtensionNames([name, other, plain]);
    const configOf = async (extensions: string[]) => {
      const base = runConfig(
        { pg: postgres.url, redis: redis.url },
        {
          extensions,
          extensionHost: {
            dir: join(root, "cache"),
            isolation: {
              engineUrl: "http://127.0.0.1:1",
              postgresSocket: join(root, "postgres"),
              socketDir: join(root, "sockets"),
              image: `sha256:${"0".repeat(64)}`,
            },
          },
          roles: ["api"],
        },
      );
      return { ...base, db: await prepareRlsTestDb({ ...base.db, rls: "enforce" }) };
    };
    const config = await configOf([archive, plainArchive]);
    const seam = { admission: { [name]: { pushProviderFixture: true as const } } };
    // the catalog does not mark push-provider@1 isolatable: production config refuses the archive
    await expect(
      startKernelApp(config, { env: {} }, { signals: new EventEmitter() }),
    ).rejects.toThrow(`Configured extension ${name} was refused`);
    expect(revision).not.toHaveBeenCalled();
    // fixture trust and the seam cannot be combined
    await expect(
      startKernelApp(
        config,
        { env: {}, [KERNEL_FIXTURE_TRUST]: true, [KERNEL_ISOLATION_TEST_SEAMS]: seam },
        { signals: new EventEmitter() },
      ),
    ).rejects.toThrow("cannot be combined");
    // a push provider the seam does not name keeps today's refusal beside a named one
    await expect(
      startKernelApp(
        await configOf([archive, otherArchive]),
        { env: {}, [KERNEL_ISOLATION_TEST_SEAMS]: seam },
        { signals: new EventEmitter() },
      ),
    ).rejects.toThrow(`Configured extension ${other} was refused`);
    expect(
      revision.mock.calls.filter(([options]) => options?.manifest?.name === other),
    ).toHaveLength(0);
    revision.mockClear();
    // the seam admits the same archive and hands its grant to the isolated revision
    app = await startKernelApp(
      config,
      { env: {}, [KERNEL_ISOLATION_TEST_SEAMS]: seam },
      { signals: new EventEmitter() },
    );
    const registry = app.get(ExtensionRegistry);
    expect(registry.current(name)?.manifest).toMatchObject({ name });
    expect(registry.current(plain)?.manifest).toMatchObject({ name: plain });
    const grantOf = (plugin: string) =>
      revision.mock.calls.find(([options]) => options?.manifest?.name === plugin)?.[0]?.grant;
    expect(revision).toHaveBeenCalledTimes(2);
    expect(grantOf(name)).toMatchObject({ pushProviderFixture: true });
    // the seam names one plugin: the other archive gets nothing from it
    expect(grantOf(plain)).not.toHaveProperty("pushProviderFixture");
    // The execution decision fits it to isolation: no provider forcing key, no full-access realm.
    // The fake engine fails its probe, so a revision placed isolated records "unavailable" here
    // (fail closed); without the seam's points the record would be server full access forced by
    // execution.provider.unsupported:push-provider@1, like the bootstrap grant's realms
    const placements = app.get(ExtensionHost).replicaPlacements();
    const placementOf = (plugin: string) => placements.find((p) => p.plugin === plugin);
    for (const plugin of [name, plain]) {
      expect(placementOf(plugin)).toMatchObject({
        decision: { server: { mode: "unavailable" }, fullAccess: {} },
        // the admin view reports where the config-declared archive actually runs (#1519)
        placement: "isolated",
      });
    }
    // the bootstrap review the start gate granted bound the same decision: no full-access realm
    const sha512 = createHash("sha512").update(pushBytes).digest("hex");
    const grant = await app
      .get(ExtensionRevisionGrants)
      .live({ plugin: name, version: "1.0.0", sha512 });
    expect(grant).toMatchObject({ authority: "auto", realms: {} });
  } finally {
    if (app) await closeKernelApp(app);
    revision.mockReset();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { recursive: true, force: true })]);
  }
});
