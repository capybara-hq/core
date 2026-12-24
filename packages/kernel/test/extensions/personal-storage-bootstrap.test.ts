import { createHash } from "node:crypto";
import {
  configJsonSchema,
  defineExtension,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  platformOnly,
  secret,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { openCatalogCli } from "../../src/catalog/cli.js";
import { migrate } from "../../src/db/migrator.js";
import * as manifests from "../../src/extensions/bootstrap-manifest.js";
import { bootstrapPinInputs, freshBootstrapReview } from "../../src/extensions/bootstrap-review.js";
import { ExtensionDeploymentConfigService } from "../../src/extensions/deployment-config.js";
import { DeploymentProfileLease, ProfileStore } from "../../src/extensions/deployment-profile.js";
import { CleanupGuard, CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import { PersonalStorageAdmission } from "../../src/extensions/isolated/storage-admission.js";
import { PluginDeploymentConfigLock, PluginInstallLock } from "../../src/extensions/locks.js";
import { ensureMigrated } from "../../src/extensions/migrate-lock.js";
import { profileKey } from "../../src/extensions/personal-storage.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { StorageCleanupConsent } from "../../src/extensions/storage-cleanup-consent.js";
import { StorageCleanupPolicy } from "../../src/extensions/storage-cleanup-policy.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { accountsFor } from "../helpers/identity.js";
import { privateWindows } from "../helpers/multipart-private-window.js";
import { exerciseProofWindow, proofWindows } from "../helpers/multipart-proof.js";
import { prepareWholeRace, raceReopen, restoreWithLeases } from "../helpers/multipart-races.js";
import { exerciseReservation, reservationCases } from "../helpers/multipart-reservation.js";
import { exerciseRevocation } from "../helpers/multipart-revocation.js";
import { bootstrapFixture, pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

// Bus subscriptions are file-local. Each sequential scenario uses its own logical
// database on this file's dedicated Valkey server and its own PostgreSQL database.
let redis: Awaited<ReturnType<typeof startTestRedis>> | undefined;
let group = -1;
beforeAll(() => async () => {
  await redis?.stop();
});

// Keep a single dedicated server and never reuse a logical database.
async function scenarioRedis(index: number) {
  const next = Math.floor(index / 16);
  if (!redis || group !== next) {
    await redis?.stop();
    redis = await startTestRedis();
    group = next;
  }
  return `${redis.url}/${index % 16}`;
}

const scenarios = [
  "public",
  "private",
  "pending",
  "installing",
  "reopen-public",
  "reopen-private",
  "rotate-public",
  "rotate-private",
  "stored-public",
  "stored-private",
  "same-public",
  "same-private",
  "unknown-public",
  "implicit-private",
  "held-public",
  "unwithdrawn-private",
  ...proofWindows,
  ...reservationCases,
  ...privateWindows,
] as const;
it.each(scenarios)(
  "binds %s consent to the first required installation, exact credentials and reviewed generation",
  async (scenario) => {
    const control = privateWindows.find((name) => name === scenario);
    const scope = scenario.endsWith("private") ? "private" : "public";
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
    const pg = await startTestPostgres();
    try {
      await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const proof = proofWindows.find((mode) => mode === scenario);
      const redisUrl = await scenarioRedis(scenarios.indexOf(scenario));
      const config = runConfig(
        { pg: pg.url, redis: redisUrl },
        {
          extensions: [],
          roles: ["api"],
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
          const database = cli.app.get(KernelDb);
          const policyStore = cli.app.get(StorageCleanupPolicy);
          const approvals = cli.bootstrapReview;
          const snapshot = async () => ({
            policy: await policyStore.current(),
            installs: await database
              .selectFrom("extension_installs")
              .selectAll()
              .orderBy("name")
              .execute(),
            grants: await database
              .selectFrom("extension_revision_grants")
              .selectAll()
              .orderBy("plugin")
              .orderBy("version")
              .orderBy("generation")
              .execute(),
            profiles: await database.selectFrom("extension_profile").selectAll().execute(),
            audit: await database
              .selectFrom("audit_events")
              .select(["id", "detail"])
              .where("target", "=", name)
              .orderBy("id")
              .execute(),
          });
          const transition = async (batch: typeof pins, approvals = cli.bootstrapReview) => {
            const review = await approvals.review(batch);
            const before = await snapshot();
            await expect(
              approvals.approve(batch, review.hash, "cli", { cleanupEpoch: "9007199254740993" }),
            ).rejects.toMatchObject({ code: "stale" });
            expect(await snapshot()).toEqual(before);
            await expect(approvals.approve(batch, review.hash, "config")).rejects.toThrow();
            expect(await snapshot()).toEqual(before);
            const done = await approvals.approve(batch, review.hash, "cli", {
              cleanupEpoch: review.cleanupEpoch as string,
            });
            expect(done).toMatchObject({
              cleanup: "deferred",
              granted: expect.arrayContaining([expect.objectContaining({ name })]),
            });
            const after = await snapshot();
            expect(after.policy).toMatchObject({
              state: "disabled",
              version: before.policy?.version,
              grant_generation: before.policy?.grant_generation,
            });
            expect(after.audit.filter((e) => Object.hasOwn(e.detail as object, "cleanup"))).toEqual(
              before.audit.filter((e) => Object.hasOwn(e.detail as object, "cleanup")),
            );
            const fresh = await approvals.review(batch);
            await expect(
              approvals.approve(batch, fresh.hash, "cli", {
                cleanupEpoch: review.cleanupEpoch as string,
              }),
            ).rejects.toMatchObject({ code: "stale" });
            expect(await snapshot()).toEqual(after);
          };
          const migrateAndApprove = async (batch: typeof pins, version: string, target = cli) => {
            const approvals = target.bootstrapReview;
            const installed = await database
              .selectFrom("extension_installs")
              .selectAll()
              .where("name", "=", name)
              .executeTakeFirstOrThrow();
            expect(installed.version).toBe(version);
            const currentLease = new DeploymentProfileLease(target.app.get(ProfileStore));
            await currentLease.start(await profileKey("personal_storage"));
            try {
              if (scenario.startsWith("reopen-") || scenario.startsWith("rotate-")) {
                const disabled = await policyStore.current();
                if (!disabled) throw new Error("Missing prior policy");
                const leaseRow = await database
                  .selectFrom("extension_profile_leases")
                  .select("incarnation")
                  .executeTakeFirstOrThrow();
                await expect(
                  policyStore.reserve({ ...disabled, ...leaseRow }, 60000),
                ).rejects.toThrow(/cleanup authority/);
                expect(
                  await database
                    .selectFrom("extension_storage_cleanup_attempts")
                    .select("operation")
                    .execute(),
                ).toEqual([]);
              }
              const pre = await approvals.review(batch);
              expect((await approvals.gate(pre)).missingRequired).toEqual([]);
              await expect(approvals.approve(batch, pre.hash, "config")).rejects.toThrow();
              await expect(approvals.approve(batch, pre.hash, "cli")).rejects.toThrow();
              if (installed.migrated_sha !== installed.sha256) {
                await expect(
                  approvals.approve(batch, pre.hash, "cli", {
                    cleanupEpoch: pre.cleanupEpoch as string,
                  }),
                ).rejects.toThrow(/cleanup authority/);
              }
              expect((await policyStore.current())?.state).toBe("disabled");
              await ensureMigrated(
                {
                  db: database.db,
                  dbUrl: pg.url,
                  extensionDb: () => {
                    throw new Error("Unexpected migration login");
                  },
                  bus: { publish: async () => {} },
                },
                name,
                installed.sha256,
                undefined,
              );
            } finally {
              await currentLease.stop(true);
            }
            const updated = await approvals.review(batch);
            const stale = await snapshot();
            if (scenario.startsWith("rotate-")) {
              await expect(
                cli.bootstrapReview.approve(batch, updated.hash, "cli", {
                  cleanupEpoch: updated.cleanupEpoch as string,
                }),
              ).rejects.toThrow(/cleanup authority/);
              expect(await snapshot()).toEqual(stale);
            }
            await expect(approvals.approve(batch, updated.hash, "config")).rejects.toThrow();
            expect(await snapshot()).toEqual(stale);
            expect(
              await approvals.approve(batch, updated.hash, "cli", {
                cleanupEpoch: updated.cleanupEpoch as string,
              }),
            ).toMatchObject({ cleanup: "approved" });
            expect(await policyStore.current()).toMatchObject({
              version,
              sha256: installed.sha256,
              state: "enabled",
              grant_generation: installed.approved_generation,
            });
          };
          if (scenario === "pending" || scenario === "installing") {
            const install = () =>
              cli.bootstrap.run({ manifest, packages, imports: cli.imports, updater: cli.updater });
            if (scenario === "installing") await install();
            await approvals.approve(pins, personal.hash, "config");
            const first = await policyStore.current();
            if (!first) throw new Error("Missing initial policy");
            expect(first.state).toBe(scenario);
            await cli.app
              .get(ExtensionRevisionGrants)
              .revoke({ plugin: name, version: first.version, sha512: first.sha512 }, null);
            await transition(pins);
            if (scenario === "pending") await install();
            await migrateAndApprove(pins, first.version);
            return;
          }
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
          const reservationCase = reservationCases.find((mode) => mode === scenario);
          if (reservationCase) {
            const pin = personal.entries.find((e) => e.name === name)?.display?.personalStorage;
            if (!pin) throw Error("Missing personal storage pin");
            const fresh = new DeploymentProfileLease(cli.app.get(ProfileStore));
            await fresh.start(profile);
            try {
              await exerciseReservation(reservationCase, cli, config.db.url, fresh, storage, pin);
            } finally {
              await fresh.stop(true);
            }
            return;
          }
          if (proof) {
            const pin = personal.entries.find((e) => e.name === name)?.display?.personalStorage;
            if (!pin) throw Error("Missing personal storage proof");
            const fresh = new DeploymentProfileLease(cli.app.get(ProfileStore));
            await fresh.start(profile);
            try {
              await exerciseProofWindow(
                proof,
                config.db.url,
                fresh,
                cli.app.get(ProfileStore),
                storage,
                pin,
                cli.app.get(PluginInstallLock),
                cli.app.get(PluginDeploymentConfigLock),
              );
            } finally {
              await fresh.stop(true);
            }
            return;
          }
          const incumbent = new DeploymentProfileLease(cli.app.get(ProfileStore));
          await incumbent.start(profile);
          const ownerLease = await db
            .selectFrom("extension_profile_leases")
            .select("incarnation")
            .executeTakeFirstOrThrow();
          const oldUpload = await store.reserve({ ...enabled, ...ownerLease }, 60000);
          const configWriter = async () => {
            const actor = await accountsFor(db.db).createLocal({
              login: "root",
              displayName: "Root",
              password: "Personal-test-123!",
              superAdmin: true,
            });
            const configs = cli.app.get(ExtensionDeploymentConfigService);
            return {
              write: () =>
                configs.put(name, { publicEndpoint: "https://files.example.test" }, actor.id),
              clear: () => configs.clear(name, actor.id),
            };
          };
          if (scenario.startsWith("stored-")) {
            const writer = await configWriter();
            try {
              const approve = async (epoch: string) => {
                const fresh = await service.review(inputs);
                return service.approve(inputs, fresh.hash, "cli", { cleanupEpoch: epoch });
              };
              await db
                .updateTable("extension_storage_cleanup_attempts")
                .set({ expires_at: new Date(0) })
                .where("epoch", "=", enabled.epoch)
                .execute();
              const first = await store.txHost.run(() => store.withdraw(enabled));
              expect(first.drain).toBe("pending");
              await approve(first.epoch);
              const unswept = await policy();
              // Same-config approval did not admit another upload or sweep the old owner.
              const second = await store.txHost.run(() => store.withdraw(unswept));
              expect(second.drain).toBe("pending");
              expect(await store.drain(unswept.epoch)).toBe("pending");
              await approve(second.epoch);
              const restored = await policy();
              const sweep = await store.reserve({ ...restored, ...ownerLease }, 60000);
              try {
                expect(await store.drain(enabled.epoch)).toBe("unknown");
                expect(await store.drain(unswept.epoch)).toBe("drained");
                expect(await store.drain(restored.epoch)).toBe("pending");
                await expect(oldUpload.claim()).rejects.toThrow(/cleanup authority/);
              } finally {
                await sweep.finish();
              }
              const pin = personal.entries.find((e) => e.name === name)?.display?.personalStorage;
              if (!pin) throw Error("Missing reviewed pin");
              const consent = cli.app.get(StorageCleanupConsent);
              const reserveWith = (incarnation: string) =>
                consent.reserve(
                  pin,
                  restored.grant_generation,
                  "api",
                  { incarnation, profile_generation: restored.profile_generation },
                  storage,
                  60000,
                );
              const held = await reserveWith(ownerLease.incarnation);
              if (!held.revalidate) throw Error("Missing credential verification");
              let resume!: () => void, entered!: () => void;
              const ready = new Promise<void>((r) => {
                entered = r;
              });
              const poolWait = new Promise<void>((r) => {
                resume = r;
              });
              const capture = consent.checkReplica.bind(consent);
              const paused = vi
                .spyOn(consent, "checkReplica")
                .mockImplementationOnce(async (expected) => {
                  entered();
                  await poolWait;
                  return capture(expected);
                });
              const late = held.revalidate();
              try {
                await ready;
                await held.finish();
                const withdrawn = await store.txHost.run(() => store.withdraw(restored));
                expect(withdrawn.drain).toBe("drained");
                expect(
                  await db
                    .selectFrom("extension_storage_cleanup_attempts")
                    .select("epoch")
                    .execute(),
                ).toEqual([]);
                await incumbent.stop(true);
                let prior = withdrawn.epoch;
                for (const update of [writer.write, writer.clear, writer.write]) {
                  await update();
                  const current = await policy();
                  expect(current).toMatchObject({
                    state: "disabled",
                    cause: "credential",
                    withdrawn_epoch: restored.epoch,
                    epoch: String(BigInt(prior) + 1n),
                  });
                  const before = await snapshot();
                  await expect(approve(prior)).rejects.toMatchObject({ code: "stale" });
                  expect(await snapshot()).toEqual(before);
                  prior = current.epoch;
                }
                await expect(approve(prior)).resolves.toMatchObject({ cleanup: "approved" });
                const approved = await policy();
                expect(approved).toMatchObject({ state: "enabled", withdrawn_epoch: null });
                expect(approved.credential_tag).not.toBe(enabled.credential_tag);
                resume();
                await expect(late).rejects.toThrow(/cleanup authority/);
                expect(await policy()).toEqual(approved);
                await expect(reserveWith(ownerLease.incarnation)).rejects.toThrow(
                  /cleanup authority/,
                );
                expect(await policy()).toEqual(approved);
                const restarted = await openCatalogCli(config, createLogger("error"));
                const serving = restarted.app.get(DeploymentProfileLease);
                try {
                  await serving.start(profile);
                  serving.assertFresh();
                  const local = await db
                    .selectFrom("extension_profile_leases")
                    .select("incarnation")
                    .executeTakeFirstOrThrow();
                  await expect(reserveWith(local.incarnation)).rejects.toThrow(/cleanup authority/);
                  expect(await policy()).toEqual(approved);
                  await expect(store.reserve({ ...enabled, ...local }, 60000)).rejects.toThrow(
                    /cleanup authority/,
                  );
                  const fresh = await store.reserve({ ...approved, ...local }, 60000);
                  await fresh.finish();
                } finally {
                  await serving.stop(true);
                  await restarted.close();
                }
                await writer.clear();
                await expect(approve((await policy()).epoch)).rejects.toThrow(/cleanup authority/);
              } finally {
                resume();
                await late.catch(() => {});
                paused.mockRestore();
                await held.finish();
              }
              return;
            } finally {
              await oldUpload.finish();
              await incumbent.stop(true);
            }
          }
          const divergent = await openCatalogCli(
            { ...config, extensionConfig: { [name]: { ...storage, bucket: "other-storage" } } },
            createLogger("error"),
          );
          const otherLease = divergent.app.get(DeploymentProfileLease);
          if (
            scenario.startsWith("same-") ||
            scenario === "unknown-public" ||
            scenario === "implicit-private"
          ) {
            const changed = divergent.bootstrapReview;
            const rotate = async (epoch: string) => {
              const review = await changed.review(inputs);
              return changed.approve(inputs, review.hash, "cli", { cleanupEpoch: epoch });
            };
            try {
              if (scenario === "implicit-private") {
                await oldUpload.finish();
                await incumbent.stop(true);
                await expect(otherLease.start(profile)).rejects.toThrow(/cleanup authority/);
                expect(await policy()).toMatchObject({ state: "disabled", cause: "credential" });
                expect(await store.drain(enabled.epoch)).toBe("drained");
              } else {
                const expire = () =>
                  db
                    .updateTable("extension_storage_cleanup_attempts")
                    .set({ expires_at: new Date(0) })
                    .where("epoch", "=", enabled.epoch)
                    .execute();
                if (scenario === "unknown-public") {
                  await expire();
                  const sweep = await store.reserve({ ...enabled, ...ownerLease }, 60000);
                  await sweep.finish();
                }
                await store.txHost.run(() => store.withdraw(enabled));
                await incumbent.stop(true);
                if (scenario.startsWith("same-")) await expire();
                expect(await store.drain(enabled.epoch)).toBe(
                  scenario === "unknown-public" ? "unknown" : "pending",
                );
              }
              if (scenario !== "same-public") {
                const writer = await configWriter();
                await writer.write();
                await expect(rotate((await policy()).epoch)).rejects.toThrow(/cleanup authority/);
                await writer.clear();
              }
              const disabled = await policy();
              const before = await snapshot();
              await expect(rotate(disabled.epoch)).rejects.toThrow(/cleanup authority/);
              expect(await snapshot()).toEqual(before);
              let epoch = disabled.epoch;
              if (!scenario.startsWith("same-")) {
                const original = await service.review(inputs);
                await service.approve(inputs, original.hash, "cli", { cleanupEpoch: epoch });
                await expect(oldUpload.claim()).rejects.toThrow(/cleanup authority/);
                const restored = await policy();
                expect(restored.state).toBe("enabled");
                const withdrawn = await store.txHost.run(() => store.withdraw(restored));
                expect(withdrawn.drain).toBe("drained");
                if (scenario === "unknown-public")
                  expect(await store.drain(enabled.epoch)).toBe("unknown");
                epoch = withdrawn.epoch;
              } else {
                await oldUpload.finish();
                expect(await store.drain(enabled.epoch)).toBe("drained");
              }
              await rotate(epoch);
              const replacement = await policy();
              expect(replacement.state).toBe("enabled");
              expect(replacement.credential_tag).not.toBe(enabled.credential_tag);
              await otherLease.start(profile);
              otherLease.assertFresh();
              await otherLease.stop(true);
              const stale = new DeploymentProfileLease(cli.app.get(ProfileStore));
              try {
                await expect(stale.start(profile)).rejects.toThrow(/cleanup authority/);
              } finally {
                await stale.stop(true);
              }
              return;
            } finally {
              await otherLease.stop(true);
              await divergent.close();
              await oldUpload.finish();
              await incumbent.stop(true);
            }
          }
          // A refresh must not inherit an old caller snapshot after withdrawal.
          const disabled = await store.txHost.run(
            async () => {
              await oldUpload.check();
              expect(await store.current()).toEqual(enabled);
              const withdrawal = await store.txHost.run(() => store.withdraw(enabled), {
                propagation: "requires_new",
              });
              expect(await store.current()).toEqual(enabled);
              await expect(oldUpload.check()).rejects.toThrow(/cleanup authority/);
              await expect(oldUpload.claim()).rejects.toThrow(/cleanup authority/);
              return withdrawal;
            },
            { isolationLevel: "repeatable read", accessMode: "read only" },
          );
          try {
            expect(disabled.drain).toBe("pending");
            await expect(oldUpload.check()).rejects.toThrow(/cleanup authority/);
            await expect(otherLease.start(profile)).rejects.toThrow(/cleanup authority/);
            await expect(
              divergent.bootstrapReview.atStart({ manifest, declared: false, network: false }),
            ).rejects.toThrow(/cleanup authority/);
            expect(
              await db.selectFrom("extension_profile_leases").select("incarnation").execute(),
            ).toEqual([ownerLease]);
            incumbent.assertFresh();
            await expect(
              divergent.bootstrapReview.approve(inputs, personal.hash, "cli", {
                cleanupEpoch: disabled.epoch,
              }),
            ).rejects.toThrow(/cleanup authority/);
            await incumbent.stop(true);
            // A pending upload alone still blocks activation of different signing material.
            await expect(
              divergent.bootstrapReview.approve(inputs, personal.hash, "cli", {
                cleanupEpoch: disabled.epoch,
              }),
            ).rejects.toThrow(/cleanup authority/);
            await oldUpload.finish();
            expect(await store.drain(enabled.epoch)).toBe("drained");
            await expect(otherLease.start(profile)).rejects.toThrow(/cleanup authority/);
            expect(
              await db.selectFrom("extension_profile_leases").select("incarnation").execute(),
            ).toEqual([]);
            expect(await policy()).toMatchObject({
              state: "disabled",
              epoch: disabled.epoch,
              cause: "withdrawal",
            });
          } finally {
            await otherLease.stop(true);
            await divergent.close();
            await oldUpload.finish();
            await incumbent.stop(true);
          }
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
          const revision = { plugin: name, version: initial.version, sha512: initial.sha512 };
          const revoke = () => grants.revoke(revision, null);
          if (scenario === "public" || scenario === "private" || control) {
            const a = new DeploymentProfileLease(cli.app.get(ProfileStore));
            await a.start(profile);
            try {
              const local = await db
                .selectFrom("extension_profile_leases")
                .select("incarnation")
                .executeTakeFirstOrThrow();
              const pin = personal.entries.find((e) => e.name === name)?.display?.personalStorage;
              if (!pin) throw new Error("Missing storage identity");
              const grant = initial.grant_generation;
              const current = { serving: () => true, checkGrant: async () => true };
              const reserve = (owner: PersonalStorageAdmission) =>
                PersonalStorageAdmission.reserve(
                  owner,
                  storage,
                  new AbortController().signal,
                  60000,
                );
              const owner = a.bindStorage(pin, grant, "api", current);
              await expect(reserve(a.bindStorage(pin, grant, "worker", current))).rejects.toThrow();
              await expect(
                reserve(a.bindStorage(pin, grant + 1, "api", current)),
              ).rejects.toThrow();
              await expect(
                reserve(a.bindStorage({ ...pin, entry: "./other.js" }, grant, "api", current)),
              ).rejects.toThrow();
              await expect(
                reserve(a.bindStorage(pin, grant, "api", { ...current, serving: () => false })),
              ).rejects.toThrow();
              let visible = true;
              await expect(
                reserve(
                  a.bindStorage(pin, grant, "api", {
                    ...current,
                    checkGrant: async () => {
                      const seen = visible;
                      visible = false;
                      return seen;
                    },
                  }),
                ),
              ).rejects.toThrow();
              expect(
                await db
                  .selectFrom("extension_storage_cleanup_attempts")
                  .select("operation")
                  .execute(),
              ).toEqual([]);
              if (scenario === "private") {
                // Fail a renewal after the guard accepted a real primary snapshot.
                for (const fault of ["checkout", "query"]) {
                  const reservation = await reserve(owner);
                  const events = new EventTarget();
                  const owners = new CleanupOwners(
                    new AbortController().signal,
                    () => {},
                    () => 1,
                    () => ({ events, ready: Promise.resolve(), close: async () => {} }),
                  );
                  const guard = new CleanupGuard(
                    owners,
                    reservation,
                    60000,
                    () => true,
                    () => {},
                  );
                  const claim = vi.spyOn(reservation, "claim");
                  try {
                    await guard.start();
                    guard.cancel();
                    await guard.read();
                    const probe = vi.spyOn(reservation, "check");
                    const failure =
                      fault === "checkout"
                        ? vi.spyOn(store.txHost, "run").mockRejectedValueOnce(Error("No snapshot"))
                        : vi
                            .spyOn(
                              store as unknown as { requireArchive(): Promise<void> },
                              "requireArchive",
                            )
                            .mockImplementationOnce(async () => {
                              await sql`select 1/0`.execute(db.db);
                            });
                    try {
                      events.dispatchEvent(new Event("change"));
                      await expect(guard.read()).rejects.toThrow(/cleanup authority/);
                      expect(probe).toHaveBeenCalledOnce();
                      expect(failure).toHaveBeenCalled();
                      await expect(probe.mock.results[0]?.value).rejects.toThrow(
                        fault === "checkout" ? /No snapshot/ : /division by zero/,
                      );
                    } finally {
                      failure.mockRestore();
                      probe.mockRestore();
                    }
                    await expect(guard.before("DELETE")).rejects.toThrow(/cleanup authority/);
                    expect(claim).not.toHaveBeenCalled();
                    expect(
                      await db
                        .selectFrom("extension_storage_cleanup_attempts")
                        .select("spent")
                        .execute(),
                    ).toEqual([{ spent: false }]);
                  } finally {
                    claim.mockRestore();
                    try {
                      await guard.settle();
                    } finally {
                      guard.finish(true);
                    }
                  }
                }
              }
              const variants = [
                { extensionConfig: { [name]: { ...storage, secretAccessKey: "ROTATED-CANARY" } } },
                { extensionConfig: { [name]: { ...storage, bucket: "test-other" } } },
                { masterKey: Buffer.alloc(32, 8).toString("base64") },
                {
                  net:
                    scope === "public"
                      ? { ...config.net, noProxy: ["s3.example.test"] }
                      : { ...config.net, privateEndpoints: {} },
                },
                {
                  deployment: { ...config.deployment, id: "51dccd13-29ba-4fab-8f9b-536fa0f1705a" },
                },
              ];
              for (const [index, change] of variants.entries()) {
                const baseline = await policy();
                const pending = await reserve(owner);
                await pending.check();
                expect(
                  await db
                    .selectFrom("extension_storage_cleanup_attempts")
                    .select("incarnation")
                    .execute(),
                ).toEqual([local]);
                const replica = await openCatalogCli(
                  { ...config, ...change },
                  createLogger("error"),
                );
                const b = replica.app.get(DeploymentProfileLease);
                try {
                  if (!index)
                    await expect(
                      replica.bootstrapReview.atStart({
                        manifest,
                        network: false,
                        declared: false,
                      }),
                    ).rejects.toThrow(/cleanup authority/);
                  await expect(b.start(profile)).rejects.toThrow(/cleanup authority/);
                  expect(
                    await db.selectFrom("extension_profile_leases").select("incarnation").execute(),
                  ).toEqual([local]);
                  const invalid = await policy();
                  expect(invalid).toMatchObject({
                    state: "disabled",
                    cause: "credential",
                    epoch: String(BigInt(baseline.epoch) + 1n),
                    credential_generation: String(BigInt(baseline.credential_generation) + 1n),
                  });
                  await expect(pending.check()).rejects.toThrow(/cleanup authority/);
                  await expect(reserve(owner)).rejects.toThrow(/cleanup authority/);
                  const replacement = await replica.bootstrapReview.review(inputs);
                  await expect(
                    replica.bootstrapReview.approve(inputs, replacement.hash, "cli", {
                      cleanupEpoch: invalid.epoch,
                    }),
                  ).rejects.toThrow(/cleanup authority/);
                  expect(await policy()).toEqual(invalid);
                  await expect(service.approve(inputs, personal.hash, "config")).rejects.toThrow();
                  await expect(
                    service.approve(inputs, personal.hash, "cli", { cleanupEpoch: baseline.epoch }),
                  ).rejects.toMatchObject({ code: "stale" });
                  await service.approve(inputs, personal.hash, "cli", {
                    cleanupEpoch: invalid.epoch,
                  });
                  await expect(pending.check()).rejects.toThrow(/cleanup authority/);
                  await expect(pending.claim()).rejects.toThrow(/cleanup authority/);
                  expect((await policy()).state).toBe("enabled");
                } finally {
                  await pending.finish();
                  await b.stop(true);
                  await replica.close();
                }
              }
              // A replacement process must obtain its own proof even for the identical pin.
              const replacement = await openCatalogCli(config, createLogger("error"));
              const fresh = replacement.app.get(DeploymentProfileLease);
              try {
                await fresh.start(profile);
                await a.stop(true);
                await expect(reserve(owner)).rejects.toThrow(/profile lease/);
                const accepted = await reserve(fresh.bindStorage(pin, grant, "api", current));
                try {
                  await accepted.check();
                  const attempt = await db
                    .selectFrom("extension_storage_cleanup_attempts")
                    .select("incarnation")
                    .executeTakeFirstOrThrow();
                  expect(attempt.incarnation).not.toBe(local.incarnation);
                } finally {
                  await accepted.finish();
                }
                const replicaGrants = replacement.app.get(ExtensionRevisionGrants);
                const checkGrant = async () =>
                  (await replicaGrants.live(revision))?.generation === grant;
                const originalEpoch = (await policy()).epoch;
                await exerciseRevocation({
                  ...(control && {
                    observation: {
                      mode: control,
                      observer: db,
                      consent: replacement.app.get(StorageCleanupConsent),
                      policy: replacement.app.get(StorageCleanupPolicy),
                    },
                  }),
                  drain: () => store.drain(originalEpoch),
                  url: config.db.url,
                  storage,
                  alias: scope === "public" ? null : alias,
                  store: replacement.app.get(ProfileStore),
                  profile: fresh,
                  admission: fresh.bindStorage(pin, grant, "api", {
                    serving: () => true,
                    checkGrant,
                  }),
                  revoke: await prepareWholeRace(cli, replacement, inputs),
                  checkGrant,
                  attempts: () =>
                    db.selectFrom("extension_storage_cleanup_attempts").select("spent").execute(),
                });
              } finally {
                await fresh.stop(true);
                await replacement.close();
              }
            } finally {
              await a.stop(true);
            }
          } else await revoke();
          const revoked = await service.review(inputs);
          expect((await policy()).state).toBe("whole");
          expect(revoked.cleanupEpoch).toBeDefined();
          if (scenario === "public" || scenario === "private" || control) {
            const other = await openCatalogCli(config, createLogger("error"));
            try {
              await raceReopen(cli, other, inputs);
            } finally {
              await other.close();
            }
          } else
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
          const predecessor = await policy();
          const reservePrior = async () => {
            const serving = new DeploymentProfileLease(cli.app.get(ProfileStore));
            await serving.start(profile);
            try {
              const row = await db
                .selectFrom("extension_profile_leases")
                .select("incarnation")
                .executeTakeFirstOrThrow();
              return await store.reserve({ ...predecessor, ...row }, 60000);
            } finally {
              await serving.stop(true);
            }
          };
          const held = scenario === "held-public" ? await reservePrior() : undefined;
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
          first.mockRestore();
          const upgrade = (target = cli) =>
            target.bootstrap.run({
              manifest: nextManifest,
              packages: new Map([
                [name, next],
                [other, unrelated],
              ]),
              imports: target.imports,
              updater: target.updater,
            });
          await expect(upgrade()).rejects.toMatchObject({
            failures: expect.arrayContaining([expect.objectContaining({ name, held: true })]),
          });
          if (scenario.startsWith("rotate-") || held || scenario === "unwithdrawn-private") {
            const changedConfig = {
              ...config,
              extensionConfig: { [name]: { ...storage, secretAccessKey: "NEXT-CANARY" } },
            };
            const target = await openCatalogCli(changedConfig, createLogger("error"));
            try {
              if (scenario !== "unwithdrawn-private") {
                const withdrawn = await store.txHost.run(() => store.withdraw(predecessor));
                expect(withdrawn.drain).toBe(held ? "pending" : "drained");
              }
              expect(
                await db.selectFrom("extension_profile_leases").select("incarnation").execute(),
              ).toEqual([]);
              const changed = target.bootstrapReview;
              if (held || scenario === "unwithdrawn-private") {
                const before = await snapshot();
                const review = await changed.review(nextInputs);
                await expect(
                  changed.approve(nextInputs, review.hash, "cli", {
                    cleanupEpoch: review.cleanupEpoch as string,
                  }),
                ).rejects.toThrow(/cleanup authority/);
                expect(await snapshot()).toEqual(before);
                if (held) {
                  // Simulate a swept attempt for which no acknowledgement was recorded.
                  await held.finish();
                  await db
                    .updateTable("extension_storage_cleanup_policy")
                    .set({ unknown_through: predecessor.epoch })
                    .where("singleton", "=", true)
                    .execute();
                  expect(await store.drain(predecessor.epoch)).toBe("unknown");
                  const unknown = await snapshot();
                  await expect(
                    changed.approve(nextInputs, review.hash, "cli", {
                      cleanupEpoch: review.cleanupEpoch as string,
                    }),
                  ).rejects.toThrow(/cleanup authority/);
                  expect(await snapshot()).toEqual(unknown);
                }
                return;
              }
              await transition(nextInputs, changed);
              await upgrade(target);
              const verifyTarget = async () => {
                const migration = new DeploymentProfileLease(target.app.get(ProfileStore));
                try {
                  await migration.start(await profileKey("personal_storage"));
                  migration.assertFresh();
                } finally {
                  await migration.stop(true);
                }
              };
              await verifyTarget();
              await expect(
                changed.atStart({
                  manifest: nextManifest,
                  network: false,
                  declared: false,
                  enforce: true,
                }),
              ).resolves.toMatchObject({ missingRequired: [] });
              const old = await policy();
              expect(old).toMatchObject({
                version: predecessor.version,
                sha256: predecessor.sha256,
                state: "disabled",
                grant_generation: predecessor.grant_generation,
              });
              expect(old.credential_tag).not.toBe(predecessor.credential_tag);
              const wrong = await openCatalogCli(
                {
                  ...changedConfig,
                  extensionConfig: {
                    [name]: { ...storage, secretAccessKey: "NEXT-CANARY", bucket: "different" },
                  },
                },
                createLogger("error"),
              );
              try {
                for (const other of [cli, wrong]) {
                  await expect(
                    other.bootstrapReview.atStart({
                      manifest: nextManifest,
                      network: false,
                      declared: false,
                    }),
                  ).rejects.toThrow(/cleanup authority/);
                  await expect(
                    new DeploymentProfileLease(other.app.get(ProfileStore)).start(
                      await profileKey("personal_storage"),
                    ),
                  ).rejects.toThrow(/cleanup authority/);
                }
                expect(await policy()).toEqual(old);
              } finally {
                await wrong.close();
              }
              const installed = await db
                .selectFrom("extension_installs")
                .selectAll()
                .where("name", "=", name)
                .executeTakeFirstOrThrow();
              expect(installed.migrated_sha).toBe(predecessor.sha256);
              if (!installed.approved_sha512) throw new Error("Missing v2 grant");
              await db
                .updateTable("extension_installs")
                .set({ migrated_sha: "f".repeat(64) })
                .where("name", "=", name)
                .execute();
              await expect(verifyTarget()).rejects.toThrow(/cleanup authority/);
              await db
                .updateTable("extension_installs")
                .set({ migrated_sha: predecessor.sha256 })
                .where("name", "=", name)
                .execute();
              for (let i = 0; i < 2; i++) {
                await grants.revoke(
                  { plugin: name, version: installed.version, sha512: installed.approved_sha512 },
                  null,
                );
                await transition(nextInputs, changed);
                await verifyTarget();
              }
              await migrateAndApprove(nextInputs, installed.version, target);
              return;
            } finally {
              await held?.finish();
              await target.close();
            }
          }
          await transition(nextInputs);
          await upgrade();
          if (scenario.startsWith("reopen-")) {
            const installed = await db
              .selectFrom("extension_installs")
              .selectAll()
              .where("name", "=", name)
              .executeTakeFirstOrThrow();
            expect(installed).toMatchObject({
              version: "2.0.0",
              approved_version: "2.0.0",
              approved_generation: 1,
              migrated_sha: initial.sha256,
            });
            expect(installed.sha256).not.toBe(initial.sha256);
            if (!installed.approved_sha512) throw new Error("Missing upgrade grant");
            const prior = await policy();
            expect(prior).toMatchObject({
              state: "disabled",
              version: initial.version,
              sha256: initial.sha256,
            });
            await grants.revoke(
              { plugin: name, version: installed.version, sha512: installed.approved_sha512 },
              null,
            );
            // Reopen directly on the untouched upgrade receipt, then exercise a second revocation.
            await transition(nextInputs);
            await grants.revoke(
              { plugin: name, version: installed.version, sha512: installed.approved_sha512 },
              null,
            );
            const receipt = async (sha: string) =>
              db
                .updateTable("extension_installs")
                .set({ migrated_sha: sha })
                .where("name", "=", name)
                .execute();
            await receipt("f".repeat(64));
            const wrong = await service.review(nextInputs);
            const before = await snapshot();
            await expect(
              service.approve(nextInputs, wrong.hash, "cli", {
                cleanupEpoch: wrong.cleanupEpoch as string,
              }),
            ).rejects.toThrow(/cleanup authority/);
            expect(await snapshot()).toEqual(before);
            await receipt(initial.sha256);
            const fresh = await service.review(nextInputs);
            const unchanged = await snapshot();
            await expect(
              service.approve(nextInputs, fresh.hash, "cli", { cleanupEpoch: prior.epoch }),
            ).rejects.toMatchObject({ code: "stale" });
            expect(await snapshot()).toEqual(unchanged);
            await transition(nextInputs);
            expect((await snapshot()).installs.find((i) => i.name === name)).toMatchObject({
              approved_generation: 3,
              approved_sha512: installed.approved_sha512,
              migrated_sha: initial.sha256,
            });
          }
          await migrateAndApprove(nextInputs, "2.0.0");
          if (scope === "private") {
            const active = await policy();
            const key = PRIVATE_ENDPOINT_KEY_PREFIX + alias;
            const revokeAlias = () =>
              grants.revokeKeys(
                { plugin: name, version: active.version, sha512: active.sha512 },
                [key],
                null,
              );
            const restoreAlias = async () => {
              const restore = await service.review(nextInputs);
              const result = await service.approve(nextInputs, restore.hash, "cli", {
                restore: [name],
              });
              expect(result.restored).toContainEqual({
                name,
                version: active.version,
                keys: [key],
              });
              expect(result.cleanup).toBeUndefined();
            };
            if (scenario === "private" || control) {
              const b = await openCatalogCli(config, createLogger("error"));
              try {
                await restoreWithLeases(cli, b, revokeAlias, restoreAlias);
              } finally {
                await b.close();
              }
            } else {
              await revokeAlias();
              await restoreAlias();
            }
            expect((await policy()).state).toBe("disabled");
          }
          await db
            .updateTable("extension_installs")
            .set({ required: false })
            .where("name", "=", name)
            .execute();
          await expect(
            new DeploymentProfileLease(cli.app.get(ProfileStore)).start(
              await profileKey("personal_storage"),
            ),
          ).rejects.toThrow(/profile/);
          expect(
            (await service.gate(await service.review(nextInputs))).missingRequired.length,
          ).toBeGreaterThan(0);
        });
      } finally {
        await lease.stop(true);
        await cli.close();
      }
    } finally {
      mock.mockRestore();
      await Promise.all([pg.stop(), fx.cleanup()]);
    }
  },
);
