import { randomUUID } from "node:crypto";
import { configJsonSchema, platformOnly, secret } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { resolveConfig } from "../../src/config/load.js";
import { migrate } from "../../src/db/migrator.js";
import { ExtensionDeploymentConfigService } from "../../src/extensions/deployment-config.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { E2bTemplateBuilds } from "../../src/sandbox/e2b-template/builds.js";
import { E2bTemplateConfig } from "../../src/sandbox/e2b-template/config.js";
import { E2B_RECIPE_DIGEST } from "../../src/sandbox/e2b-template/recipe.js";
import { E2bTemplateStatus } from "../../src/sandbox/e2b-template/status.js";
import { accountsFor } from "../helpers/identity.js";
import { PW, startKernel, type TestKernel } from "../helpers/runs.js";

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
it("builds before activation, fences key rotation and applies only with current authority", () =>
  asPlatform("test E2B deployment settings", async () => {
    const db = k.app.get(KernelDb).db;
    const config = k.app.get(E2bTemplateConfig);
    const deployment = k.app.get(ExtensionDeploymentConfigService);
    const tx = k.app.get(TransactionHost);
    const admin = await accountsFor(db).createLocal({
      login: "root",
      displayName: "Admin",
      password: PW,
      superAdmin: true,
    });
    const member = await accountsFor(db).createLocal({
      login: "other",
      displayName: "Other",
      password: PW,
    });
    expect(await config.availability()).toMatchObject({ reason: "not_installed" });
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
    expect(await config.availability()).toMatchObject({ reason: "not_approved" });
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
    expect(await config.availability()).toMatchObject({ reason: "missing_config" });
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
    const before = await config.read();
    if (!before) throw Error("Missing first build config");
    expect(await config.availability()).not.toHaveProperty("apiKey");
    const build = {
      id: randomUUID(),
      alias: "capybara-test",
      recipe_digest: E2B_RECIPE_DIGEST,
      endpoint_digest: before.endpointDigest,
      config_version: before.configVersion,
      phase: "ready" as const,
    };
    const apply = (actor: string) => tx.run(() => config.apply(build, actor));
    expect(await apply(member.id)).toBe(false);
    await deployment.put(name, { apiKey: "rotated" }, admin.id);
    expect(await apply(admin.id)).toBe(false);
    const current = await config.read();
    if (!current) throw Error("Missing rotated config");
    build.config_version = current.configVersion;
    expect(await apply(admin.id)).toBe(true);
    expect(await config.availability()).toMatchObject({ alias: build.alias });
    const builds = k.app.get(E2bTemplateBuilds);
    const status = k.app.get(E2bTemplateStatus);
    expect(await status.get()).toMatchObject({ state: "manual", release: null });
    const request = await builds.request(admin.id);
    await db
      .updateTable("device_e2b_template_builds")
      .set({ phase: "ready", step: "apply" })
      .where("id", "=", request.id)
      .execute();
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
