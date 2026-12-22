import { createHash } from "node:crypto";
import {
  configJsonSchema,
  defineExtension,
  platformOnly,
  secret,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { openCatalogCli } from "../../src/catalog/cli.js";
import { migrate } from "../../src/db/migrator.js";
import * as manifests from "../../src/extensions/bootstrap-manifest.js";
import { bootstrapPinInputs, freshBootstrapReview } from "../../src/extensions/bootstrap-review.js";
import { DeploymentProfileLease, ProfileStore } from "../../src/extensions/deployment-profile.js";
import { profileKey } from "../../src/extensions/personal-storage.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { StorageCleanupPolicy } from "../../src/extensions/storage-cleanup-policy.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { bootstrapFixture, pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

it.each(["public", "private"] as const)(
  "binds %s consent to the first required installation, exact credentials and reviewed generation",
  async (scope) => {
    const name = "object-store-s3";
    const npm = "@capybara-hq/plugin-object-store-s3";
    const purpose = { en: "Configure personal storage", zh: "配置个人存储" };
    const fields = platformOnly(
      z.object({
        bucket: z.string().meta({ purpose }),
        region: z.string().meta({ purpose }),
        endpoint: z.string().optional().meta({ purpose }),
        publicEndpoint: z.string().optional().meta({ purpose }),
        forcePathStyle: z.boolean().meta({ purpose }),
        accessKeyId: secret(z.string()).meta({ purpose }),
        secretAccessKey: secret(z.string()).meta({ purpose }),
      }),
    );
    const schema = configJsonSchema(fields);
    const { config: fieldsManifest } = staticManifestOf(
      defineExtension({
        name,
        version: "1.0.0",
        sdk: "^0.1.0-rc.0",
        provides: [],
        permissions: {},
        config: { deployment: fields },
        setup() {},
      }),
    );
    const storage = {
      endpoint: "https://s3.example.test",
      bucket: "test-bucket",
      region: "us-east-1",
      forcePathStyle: true,
      accessKeyId: "ACCESS-CANARY",
      secretAccessKey: "SECRET-CANARY",
    };
    const alias = "object-store";
    const endpoint = {
      origin: storage.endpoint,
      plugins: [name],
      allowLoopback: false,
      pathPrefix: "/",
    };
    const deployment = "35e27d23-34f1-4098-864e-4cde709f5fb0";
    const bytes = await pluginTgz({
      manifest: { name },
      packageName: npm,
      extension: {
        manifest: {
          provides: ["object-store@1"],
          config: fieldsManifest,
          ...(scope === "private" && {
            permissions: { net: { privateEndpoints: [{ alias, purpose }] } },
          }),
        },
        section: { configSchemas: { deployment: schema } },
      },
    });
    const other = "independent";
    const unrelated = await pluginTgz({
      manifest: { name: other },
      packageName: "@test/plugin-independent",
      extension: {},
    });
    const fx = await bootstrapFixture([{ bytes }, { bytes: unrelated }], { source: "npm" });
    const manifest = {
      ...fx.manifest,
      plugins: fx.manifest.plugins.map((p) =>
        p.name === name ? { ...p, source: "npm" as const, npm } : p,
      ),
    };
    const mock = vi.spyOn(manifests, "readBootstrapManifest").mockResolvedValue(manifest);
    const [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
    try {
      await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const config = runConfig(
        { pg: pg.url, redis: redis.url },
        {
          extensions: [],
          deployment: { id: deployment },
          extensionConfig: { [name]: storage },
          ...(scope === "private" && { net: { privateEndpoints: { [alias]: endpoint } } as never }),
          extensionPermissions: { autoApprove: false },
          extensionHost: { personalStorage: true },
        },
      );
      const cli = await openCatalogCli(config, createLogger("error"));
      const lease = cli.app.get(DeploymentProfileLease);
      try {
        await asPlatform("verify personal bootstrap admission", async () => {
          const packages = new Map([
            [name, bytes],
            [other, unrelated],
          ]);
          const pins = await bootstrapPinInputs(manifest, packages, config.packages.maxBytes);
          const personal = freshBootstrapReview(
            pins,
            "personal_storage",
            scope === "public" ? { scope } : { scope, alias, endpoint },
          );
          expect(personal.complete, personal.entries[0]?.problem).toBe(true);
          const enable = cli.ops.enableUnlessOccupied.bind(cli.ops);
          const first = vi
            .spyOn(cli.ops, "enableUnlessOccupied")
            .mockImplementation(async (...args) => {
              const result = await enable(...args);
              if (args[0] !== name) return result;
              const pending = await cli.revisionApprovals.decisions(name);
              expect(pending[0]?.wouldServe).toBe(false);
              await expect(lease.start(await profileKey("personal_storage"))).rejects.toThrow(
                /profile/,
              );
              return result;
            });
          await cli.bootstrap.run({
            manifest,
            packages,
            imports: cli.imports,
            updater: cli.updater,
          });
          expect(first).toHaveBeenCalledTimes(2);
          const db = cli.app.get(KernelDb);
          const row = await db
            .selectFrom("extension_installs")
            .select(["source", "required", "desired_state"])
            .where("name", "=", name)
            .executeTakeFirstOrThrow();
          expect(row).toEqual({ source: "bootstrap", required: true, desired_state: "enabled" });
          const service = cli.bootstrapReview;
          const inputs = await service.collect({ manifest, network: false, declared: false });
          const review = await service.review(inputs);
          expect(review.hash).toBe(personal.hash);
          const wrong = freshBootstrapReview(pins, "personal_storage", {
            scope: "private",
            alias: "object-store",
            endpoint: {
              origin: "http://seaweedfs-s3:8333",
              pathPrefix: "/",
              allowLoopback: false,
              plugins: [name],
            },
          });
          await expect(service.approve(inputs, wrong.hash, "config")).rejects.toMatchObject({
            code: "stale",
          });
          expect((await service.gate(review)).missingRequired.length).toBeGreaterThan(0);
          for (const host of ["available", "not_configured"] as const) {
            await expect(
              service.approve(inputs, freshBootstrapReview(pins, host).hash, "config"),
            ).rejects.toMatchObject({ code: "stale" });
          }
          const profile = await profileKey("personal_storage");
          await expect(lease.start(profile)).rejects.toThrow(/profile/);
          const store = cli.app.get(StorageCleanupPolicy);
          const approve = store.approve.bind(store);
          const fail = vi.spyOn(store, "approve").mockImplementationOnce(async (...args) => {
            await approve(...args);
            throw new Error("fail after policy insert");
          });
          try {
            await expect(service.approve(inputs, personal.hash, "config")).rejects.toThrow(
              "fail after policy insert",
            );
            expect(await store.current()).toBeUndefined();
            expect(
              await db.selectFrom("extension_revision_grants").select("plugin").execute(),
            ).toEqual([]);
            expect(await db.selectFrom("extension_profile").select("batch").execute()).toEqual([]);
          } finally {
            fail.mockRestore();
          }
          expect((await service.approve(inputs, personal.hash, "config")).granted).toHaveLength(2);
          expect(
            await db
              .selectFrom("extension_profile")
              .select(["batch", "profile"])
              .executeTakeFirstOrThrow(),
          ).toEqual({ profile, batch: personal.hash });
          const policy = () =>
            db.selectFrom("extension_storage_cleanup_policy").selectAll().executeTakeFirstOrThrow();
          const initial = await policy();
          expect(initial).toMatchObject({
            state: "installing",
            epoch: "1",
            deployment,
            profile_generation: "1",
            grant_generation: 1,
            alias: scope === "private" ? alias : null,
            batch: personal.hash,
            credential_tag: expect.stringMatching(/^[a-f0-9]{64}$/),
          });
          expect(JSON.stringify(initial)).not.toContain("CANARY");
          expect((await service.approve(inputs, personal.hash, "config")).granted).toHaveLength(0);
          expect(await policy()).toEqual(initial);
          expect((await service.gate(await service.review(inputs))).missingRequired).toEqual([]);
          expect((await cli.permissions.review(name)).placement.server).toBe("isolated");
          await lease.start(profile);
          lease.assertFresh();
          await lease.stop(true);
          await db
            .updateTable("extension_installs")
            .set({ migrated_sha: initial.sha256 })
            .where("name", "=", name)
            .execute();
          const enabled = await policy();
          expect(enabled.state).toBe("enabled");
          const disabled = await store.txHost.run(() => store.withdraw(enabled));
          expect((await service.review(inputs)).cleanupEpoch).toBe(disabled.epoch);
          await expect(service.approve(inputs, personal.hash, "config")).rejects.toThrow();
          await expect(
            service.approve(inputs, personal.hash, "config", { cleanupEpoch: disabled.epoch }),
          ).rejects.toThrow();
          await expect(
            service.approve(inputs, personal.hash, "cli", { cleanupEpoch: enabled.epoch }),
          ).rejects.toThrow();
          expect((await policy()).state).toBe("disabled");
          await service.approve(inputs, personal.hash, "cli", { cleanupEpoch: disabled.epoch });
          expect(await policy()).toMatchObject({
            state: "enabled",
            epoch: String(BigInt(disabled.epoch) + 1n),
          });
          await expect(
            service.approve(inputs, personal.hash, "cli", { cleanupEpoch: disabled.epoch }),
          ).rejects.toThrow();
          const audit = await db
            .selectFrom("audit_events")
            .select("detail")
            .where("target", "=", name)
            .where("action", "=", "extension.permissions_approved")
            .execute();
          expect(JSON.stringify(audit)).not.toContain(initial.credential_tag);
          expect(JSON.stringify(audit)).not.toContain("CANARY");
          expect(audit.filter((e) => Object.hasOwn(e.detail as object, "cleanup"))).toHaveLength(2);
          const grants = cli.app.get(ExtensionRevisionGrants);
          await grants.revoke(
            { plugin: name, version: initial.version, sha512: initial.sha512 },
            null,
          );
          const revoked = await service.review(inputs);
          expect((await policy()).state).toBe("whole");
          expect(revoked.cleanupEpoch).toBeDefined();
          await service.approve(inputs, revoked.hash, "cli", {
            cleanupEpoch: revoked.cleanupEpoch as string,
          });
          expect(await policy()).toMatchObject({
            state: "enabled",
            grant_generation: 2,
            batch: revoked.hash,
          });
          // The installed required store still names the previous release during review.
          const next = await pluginTgz({
            manifest: { name, version: "2.0.0" },
            packageName: npm,
            extension: {
              manifest: {
                provides: ["object-store@1"],
                config: fieldsManifest,
                ...(scope === "private" && {
                  permissions: { net: { privateEndpoints: [{ alias, purpose }] } },
                }),
              },
              section: { configSchemas: { deployment: schema } },
            },
          });
          const nextManifest = {
            ...manifest,
            plugins: manifest.plugins.map((p) =>
              p.name === name
                ? {
                    ...p,
                    version: "2.0.0",
                    integrity: `sha512-${createHash("sha512").update(next).digest("base64")}`,
                  }
                : p,
            ),
          };
          mock.mockResolvedValue(nextManifest);
          const nextInputs = await bootstrapPinInputs(
            nextManifest,
            new Map([
              [name, next],
              [other, unrelated],
            ]),
            config.packages.maxBytes,
          );
          const nextReview = await service.review(nextInputs);
          expect(nextReview.complete).toBe(true);
          expect(nextReview.entries).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                name,
                version: "2.0.0",
                display: expect.objectContaining({ personalStorage: expect.anything() }),
              }),
              expect.objectContaining({ name: other, status: "granted" }),
            ]),
          );
          const gate = await service.gate(nextReview);
          expect(gate.missingRequired).toContain(`${name}@1.0.0`);
          const decisions = await cli.revisionApprovals.decisions();
          expect(decisions).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                revision: expect.objectContaining({ plugin: name }),
                status: "unreadable",
                wouldServe: false,
              }),
              expect.objectContaining({
                revision: expect.objectContaining({ plugin: other }),
                wouldServe: true,
              }),
            ]),
          );
          mock.mockResolvedValue(manifest);
          await db
            .updateTable("extension_installs")
            .set({ required: false })
            .where("name", "=", name)
            .execute();
          await expect(
            new DeploymentProfileLease(cli.app.get(ProfileStore)).start(profile),
          ).rejects.toThrow(/profile/);
          expect(
            (await service.gate(await service.review(inputs))).missingRequired.length,
          ).toBeGreaterThan(0);
        });
      } finally {
        await lease.stop(true);
        await cli.close();
      }
    } finally {
      mock.mockRestore();
      await Promise.all([pg.stop(), redis.stop(), fx.cleanup()]);
    }
  },
);
