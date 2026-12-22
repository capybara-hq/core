import { randomUUID } from "node:crypto";
import { configJsonSchema, platformOnly, secret } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { resolveConfig } from "../../src/config/load.js";
import { migrate } from "../../src/db/migrator.js";
import { ExtensionDeploymentConfigService } from "../../src/extensions/deployment-config.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { E2bTemplateBuilds } from "../../src/sandbox/e2b-template/builds.js";
import { E2bTemplateConfig } from "../../src/sandbox/e2b-template/config.js";
import { E2bTemplateStatus } from "../../src/sandbox/e2b-template/status.js";
import { PW, session, startKernel, type TestKernel } from "../helpers/runs.js";

let pg: TestContainer, redis: TestContainer, k: TestKernel;
const name = "device-e2b",
  version = "1.0.0",
  sha256 = "e".repeat(64),
  sha512 = "a".repeat(128);
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  k = await startKernel(
    resolveConfig(
      {
        db: { url: pg.url },
        redis: { url: redis.url },
        masterKey: Buffer.alloc(32, 7).toString("base64"),
        marketplaces: { official: { enabled: false } },
        http: { port: 0 },
        roles: ["api"],
      },
      {},
    ),
  );
});
afterAll(async () => {
  await k?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
async function fixture() {
  const db = k.app.get(KernelDb).db;
  const config = k.app.get(E2bTemplateConfig);
  const deployment = k.app.get(ExtensionDeploymentConfigService);

  const login = `root${randomUUID().slice(0, 8)}`;
  const admin = await k.app.get(AccountsService).createLocal({
    login,
    displayName: "Admin",
    password: PW,
    superAdmin: true,
  });
  const member = await k.app.get(AccountsService).createLocal({
    login: "other" + randomUUID().slice(0, 8),
    displayName: "Other",
    password: PW,
  });
  const builds = k.app.get(E2bTemplateBuilds);
  const status = k.app.get(E2bTemplateStatus);
  async function install() {
    const fields = {
      apiKey: secret(z.string()),
      apiUrl: z.string(),
      domain: z.string(),
      template: z.string(),
      timeoutSeconds: z.number(),
      domainAllowlist: z.boolean(),
    };
    const section = {
      entry: "./index.mjs",
      manifest: {
        name,
        version,
        sdk: "^0.1.0-rc.0",
        provides: ["device-provider@2"],
        requires: [],
        optional: [],
        permissions: {},
        config: {
          deployment: Object.keys(fields).map((path) => ({
            path,
            secret: path === "apiKey",
            hot: false,
          })),
        },
      },
      configSchemas: { deployment: configJsonSchema(platformOnly(z.strictObject(fields))) },
    };
    await db
      .insertInto("extension_packages")
      .values({
        sha256,
        sha512,
        name,
        version,
        section: JSON.stringify(section),
        size: 1,
        package_name: "@test/plugin-device-e2b",
        blob_store: "pg",
        source: "file",
        source_ref: "upload",
      })
      .execute();
    await db
      .insertInto("extension_installs")
      .values({ name, version, sha256, source: "file", desired_state: "enabled" })
      .execute();
  }
  async function approve() {
    await db
      .insertInto("extension_revision_grants")
      .values({
        plugin: name,
        version,
        sha512,
        generation: 1,
        keys: JSON.stringify(["provides:device-provider@2"]),
        purposes: "[]",
        purposes_digest: sha256,
        review_hash: sha256,
        approval_scope: "all",
        source: "review",
        authority: "super_admin",
        publisher_evidence: "none",
        approved_by: admin.id,
      })
      .execute();
  }
  async function configure() {
    await install();
    await approve();
    await deployment.put(
      name,
      {
        apiKey: "sample-key",
        apiUrl: "https://api.e2b.app",
        domain: "e2b.app",
        timeoutSeconds: 3600,
        domainAllowlist: true,
      },
      admin.id,
    );
  }
  async function ready() {
    await configure();
    const request = await builds.request(admin.id);
    await db
      .updateTable("device_e2b_template_builds")
      .set({ phase: "ready", step: "apply" })
      .where("id", "=", request.id)
      .execute();
    return request;
  }
  return {
    db,
    config,
    login,
    deployment,
    admin,
    member,
    builds,
    status,
    install,
    approve,
    configure,
    ready,
  };
}

// Keep each simulated installation local to the test, including its audit and outbox rows.
async function scenario(check: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const rollback = new Error("rollback E2B test fixture");
  await asPlatform("test E2B deployment settings", async () => {
    try {
      await k.app.get(TransactionHost).run(async () => {
        await check(await fixture());
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });
}
it("requires an enabled install and its current grant", () =>
  scenario(async ({ config, install, approve }) => {
    expect(await config.availability()).toMatchObject({ reason: "not_installed" });
    await install();
    expect(await config.availability()).toMatchObject({ reason: "not_approved" });
    await approve();
    expect(await config.availability()).toMatchObject({ reason: "missing_config" });
  }));
it("supports a first build without exposing the key in status", () =>
  scenario(async ({ status, configure }) => {
    await configure();
    const value = await status.get();
    expect(value).toMatchObject({ state: "not_built", alias: null });
    expect(JSON.stringify(value)).not.toContain("sample-key");
  }));
it("checks administrator authority again at apply", () =>
  scenario(async ({ config, member, ready }) => {
    const build = await ready();
    expect(await config.apply({ ...build, phase: "ready" }, member.id)).toBe(false);
    expect((await config.availability()).alias).toBeNull();
  }));
it("refuses applying an alias to a different endpoint", () =>
  scenario(async ({ deployment, admin, ready, builds, status }) => {
    const request = await ready();
    await deployment.put(name, { apiUrl: "https://new.example.com" }, admin.id);
    await builds.process({ id: request.id, attempt: 0 });
    expect(await status.get()).toMatchObject({ state: "outdated", alias: null });
  }));
it("does not invent a release for a manual alias", () =>
  scenario(async ({ deployment, admin, configure, status }) => {
    await configure();
    await deployment.put(name, { template: "manual" }, admin.id);
    expect(await status.get()).toMatchObject({ state: "manual", release: null });
  }));
it("polls until automatic apply and retains the original release on upgrade", () =>
  scenario(async ({ ready, db, builds, status, admin }) => {
    const request = await ready();
    expect((await status.get()).state).toBe("building");
    expect((await builds.request(admin.id)).id).toBe(request.id);
    await builds.process({ id: request.id, attempt: 0 });
    expect(await status.get()).toMatchObject({ state: "ready", alias: request.alias });
    await db
      .updateTable("device_e2b_template_builds")
      .set({ recipe_release: "0.1.0-rc.1", recipe_digest: "0".repeat(64) })
      .where("id", "=", request.id)
      .execute();
    expect(await status.get()).toMatchObject({ state: "outdated", release: "0.1.0-rc.1" });
  }));

it("rejects a superseded credential, then accepts a fresh HTTP build and explicit apply", () =>
  asPlatform("rotate E2B test credential", async () => {
    const f = await fixture();
    const request = await f.ready();
    await f.deployment.put(name, { apiKey: "rotated" }, f.admin.id);
    await f.builds.process({ id: request.id, attempt: 0 });
    expect(await f.status.get()).toMatchObject({ state: "outdated", alias: null });
    const admin = await session(k, f.login);
    const url = "/api/v1/admin/extensions/device-e2b/template/builds";
    const start = () => admin({ method: "POST", url, payload: {} });
    const fresh = await start();
    expect(fresh.statusCode, fresh.body).toBe(202);
    const projection = await f.status.get();
    expect(fresh.json()).toEqual(projection);
    expect((await start()).json()).toEqual(projection);
    const latest = projection.latest;
    if (!latest || latest.id === request.id) throw Error("Missing fresh E2B build");
    await f.db
      .updateTable("device_e2b_template_builds")
      .set({ phase: "ready", step: "done" })
      .where("id", "=", latest.id)
      .execute();
    const applied = await admin({ method: "POST", url: `${url}/${latest.id}/apply`, payload: {} });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toEqual(await f.status.get());
    expect(applied.json()).toMatchObject({ state: "ready", alias: latest.alias });
  }));
