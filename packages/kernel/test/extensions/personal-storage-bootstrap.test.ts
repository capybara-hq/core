import { createHash } from "node:crypto";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { openCatalogCli } from "../../src/catalog/cli.js";
import { migrate } from "../../src/db/migrator.js";
import * as manifests from "../../src/extensions/bootstrap-manifest.js";
import { bootstrapPinInputs, freshBootstrapReview } from "../../src/extensions/bootstrap-review.js";
import { DeploymentProfileLease, ProfileStore } from "../../src/extensions/deployment-profile.js";
import { profileKey } from "../../src/extensions/personal-storage.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { bootstrapFixture, pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

it("preflights the first bootstrap enable but admits only its persisted required install and personal grant", async () => {
  const name = "object-store-s3";
  const npm = "@capybara-hq/plugin-object-store-s3";
  const bytes = await pluginTgz({
    manifest: { name },
    packageName: npm,
    extension: { manifest: { provides: ["object-store@1"] } },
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
        const personal = freshBootstrapReview(pins, "personal_storage", { scope: "public" });
        expect(personal.complete).toBe(true);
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
        await cli.bootstrap.run({ manifest, packages, imports: cli.imports, updater: cli.updater });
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
        expect((await service.approve(inputs, personal.hash, "config")).granted).toHaveLength(2);
        expect(
          await db
            .selectFrom("extension_profile")
            .select(["batch", "profile"])
            .executeTakeFirstOrThrow(),
        ).toEqual({ profile, batch: personal.hash });
        expect((await service.approve(inputs, personal.hash, "config")).granted).toHaveLength(0);
        expect((await service.gate(await service.review(inputs))).missingRequired).toEqual([]);
        expect((await cli.permissions.review(name)).placement.server).toBe("isolated");
        await lease.start(profile);
        lease.assertFresh();
        await lease.stop(true);
        // The installed required store still names the previous release during review.
        const next = await pluginTgz({
          manifest: { name, version: "2.0.0" },
          packageName: npm,
          extension: { manifest: { provides: ["object-store@1"] } },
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
});
