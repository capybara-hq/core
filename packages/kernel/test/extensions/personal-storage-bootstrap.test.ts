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
  const fx = await bootstrapFixture([{ bytes }], { source: "npm" });
  const manifest = {
    ...fx.manifest,
    plugins: fx.manifest.plugins.map((p) => ({ ...p, source: "npm" as const, npm })),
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
        const packages = new Map([[name, bytes]]);
        const pins = await bootstrapPinInputs(manifest, packages, config.packages.maxBytes);
        const personal = freshBootstrapReview(pins, "personal_storage");
        expect(personal.complete).toBe(true);
        const enable = cli.ops.enableUnlessOccupied.bind(cli.ops);
        const first = vi
          .spyOn(cli.ops, "enableUnlessOccupied")
          .mockImplementationOnce(async (...args) => {
            const result = await enable(...args);
            const pending = await cli.revisionApprovals.decisions(name);
            expect(pending[0]?.wouldServe).toBe(false);
            await expect(lease.start(await profileKey("personal_storage"))).rejects.toThrow(
              /profile/,
            );
            return result;
          });
        await cli.bootstrap.run({ manifest, packages, imports: cli.imports, updater: cli.updater });
        expect(first).toHaveBeenCalledOnce();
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
        expect((await service.gate(review)).missingRequired.length).toBeGreaterThan(0);
        for (const host of ["available", "not_configured"] as const) {
          await expect(
            service.approve(inputs, freshBootstrapReview(pins, host).hash, "config"),
          ).rejects.toMatchObject({ code: "stale" });
        }
        const profile = await profileKey("personal_storage");
        await expect(lease.start(profile)).rejects.toThrow(/profile/);
        expect((await service.approve(inputs, personal.hash, "config")).granted).toHaveLength(1);
        expect((await service.approve(inputs, personal.hash, "config")).granted).toHaveLength(0);
        expect((await service.gate(await service.review(inputs))).missingRequired).toEqual([]);
        expect((await cli.permissions.review(name)).placement.server).toBe("isolated");
        await lease.start(profile);
        lease.assertFresh();
        await lease.stop();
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
      await lease.stop();
      await cli.close();
    }
  } finally {
    mock.mockRestore();
    await Promise.all([pg.stop(), redis.stop(), fx.cleanup()]);
  }
});
