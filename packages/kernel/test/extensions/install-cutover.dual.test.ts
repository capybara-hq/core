import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  grantPackageRevision,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import type { GrantEpoch } from "../../src/extensions/grant-epoch.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { gate, runConfig } from "../helpers/runs.js";

vi.mock("../../src/extensions/isolated/revision.js", { spy: true });
// the supervisor is ready on both replicas: an isolated revision is placed in a lane (a failing
// one would leave it unavailable there, plan task 1.5a)
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
}));

it("blocks isolated cutover for an unknown file field without echoing its value", () =>
  cutover("file"));
it("holds both install generations behind durable warm and freeze receipts", () =>
  cutover("approval"));
it("rechecks org admission on both replicas after an unrelated epoch change", () =>
  cutover("unrelated"));
it("rejects an equal-size swap of eligible orgs during the cutover recheck", () => cutover("swap"));
it.each(["revoke", "disable", "churn", "fault", "unavailable"] as const)(
  "withholds receipts during the org check (%s)",
  (mode) => cutover(mode),
);

async function cutover(
  mode:
    | "file"
    | "approval"
    | "unrelated"
    | "revoke"
    | "disable"
    | "swap"
    | "churn"
    | "fault"
    | "unavailable",
) {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-revocation-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const name = "revocation-fixture";
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const itemId = randomUUID();
  const log = createLogger("warn");
  const config = runConfig(
    { pg: postgres.url, redis: redis.url },
    {
      extensions: [],
      extensionPermissions: { autoApprove: false },
      roles: ["api"],
      extensionHost: {
        dir: join(root, "cache"),
        isolation: {
          engineUrl: "http://127.0.0.1:1",
          postgresSocket: join(root, "postgres"),
          socketDir: join(root, "sockets"),
          image: `sha256:${"0".repeat(64)}`,
        },
      },
    },
  );
  const apps: Awaited<ReturnType<typeof startKernelApp>>[] = [];
  let resume!: () => void;
  const pause = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const serving = new Map<number, string>();
  const observations: string[] = [];
  type Authorize = Parameters<typeof isolatedRevision>[0]["authorize"];
  const sources: Authorize[] = [];
  const replacements: Authorize[] = [];
  let finishOld!: () => void;
  const done = new Promise<void>((resolve) => {
    finishOld = resolve;
  });
  const both = gate();
  const prewarming = new Set<number>();
  let replicas = 0;
  let prepared = 0;
  // Substitute only sandbox registration and lane capacity. Both real hosts read the
  // same PG attempt, receive lifecycle hints and issue their own invocation grants.
  vi.mocked(isolatedRevision).mockImplementation(
    async ({ manifest, beforeBind, onLanes, authorize }) => {
      const replica = beforeBind ? prepared++ : replicas++;
      let ready = beforeBind ? 0 : 1;
      const lanes = {
        activate() {
          serving.set(replica, manifest.version);
        },
        warmStatus: () => ready,
        // Read the disabled org first so both admission decisions precede the swap.
        warmTargets: () =>
          (mode === "swap" ? [otherOrgId, orgId] : [orgId]).map((orgId) => ({
            mode: "org",
            orgId,
            count: 1,
          })),
        startupWarmTargets: () => [],
        prewarm: async () => {
          if (beforeBind) {
            prewarming.add(replica);
            if (replica === 1) await pause;
          }
          ready = 1;
          observations.push(`warm-${replica}`);
          return true;
        },
        freezeDispatch: () => {
          observations.push(`freeze-${replica}`);
          return () => {};
        },
        beginDrain: async () => {
          if (!beforeBind) await done;
        },
        revokeOrg: () => {},
      };
      return {
        ...manifest,
        async setup() {
          (beforeBind ? replacements : sources).push(authorize);
          onLanes?.(lanes as never);
          if (beforeBind) {
            expect(await authorize(orgId)).toBeUndefined();
            await beforeBind(lanes as never, false);
            observations.push(`bind-${replica}`);
          }
        },
      };
    },
  );
  // split database roles: the extension's own login, provisioned like the worker does
  await registerTestExtensionNames([name]);
  config.db = await prepareRlsTestDb(config.db);
  const cli = await openExtensionCli(config, log);
  try {
    await db
      .insertInto("orgs")
      .values([
        { id: orgId, name: "Revocation org", slug: "revocation" },
        { id: otherOrgId, name: "Other org", slug: "other" },
      ])
      .execute();
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name,
        package_name: "@acme/plugin-revocation",
        publisher: "Acme",
        description: "Revocation fixture",
        latest_version: "1.0.0",
        policy: "allow",
        scope: "all",
        scope_version: 1,
      })
      .execute();
    await asPlatform("stage the test extension", async () => {
      const bytes = await pluginTgz({
        manifest: { name, version: "1.0.0" },
        extension: { entry: "throw new Error('Unexpected host import')" },
      });
      const review = await cli.installs.ingest(null, bytes, { source: "file", ref: "revocation" });

      // admission reads the revision's own grant
      await cli.ops.install(name, review.sha256, null, undefined, { catalogItemId: itemId });
      const grant = await grantPackageRevision(cli.app as never, bytes, { host: "available" });
      await cli.app.get(ExtensionRevisionGrants).promote(grant.revision);
      await cli.ops.enable(name, null);
    });

    if (mode === "swap") {
      await asPlatform("seed opposite admission states for two test orgs", () =>
        db
          .insertInto("component_org_switches")
          .values([
            { org_id: orgId, kind: "extension", component_id: name, enabled: true },
            { org_id: otherOrgId, kind: "extension", component_id: name, enabled: false },
          ])
          .execute(),
      );
    }
    for (const replica of [0, 1]) {
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: { ...config.extensionHost, dir: join(root, `cache-${replica}`) },
          },
          { logger: log, env: {} },
          { signals: new EventEmitter() },
        ),
      );
    }
    expect([...serving.values()]).toEqual(["1.0.0", "1.0.0"]);
    const current = () =>
      db
        .selectFrom("extension_installs")
        .selectAll()
        .where("name", "=", name)
        .executeTakeFirstOrThrow();
    const old = await current();
    const bytes = await pluginTgz({
      manifest: { name, version: "2.0.0" },
      extension: { entry: "throw new Error('Unexpected host import')" },
    });
    const target = await asPlatform("store replacement", () =>
      cli.installs.ingest(null, bytes, { source: "file", ref: "replacement" }),
    );
    // An approval advances the database epoch while the last local read is still
    // fresh. Deliver the next poll during the org check, as on a busy replica.
    const checks = [0, 0];

    let mutation: Promise<unknown> | undefined;
    const change = async () => {
      if (mode === "approval") return;
      if (mode === "revoke")
        return db
          .updateTable("extension_revision_grants")
          .set({ state: "revoked" })
          .where("plugin", "=", name)
          .where("version", "=", "2.0.0")
          .executeTakeFirstOrThrow();
      if (mode === "swap")
        return asPlatform("swap test org admission in one commit", () =>
          db
            .updateTable("component_org_switches")
            .set({ enabled: sql<boolean>`not enabled` })
            .where("kind", "=", "extension")
            .where("component_id", "=", name)
            .where("org_id", "in", [orgId, otherOrgId])
            .executeTakeFirstOrThrow(),
        );
      const changedOrg = mode === "disable" ? orgId : otherOrgId;
      return withOrgScope(changedOrg, () =>
        db
          .insertInto("component_org_switches")
          .values({ org_id: changedOrg, kind: "extension", component_id: name, enabled: false })
          .execute(),
      );
    };
    const failures: string[][] = apps.map(() => []);
    for (const [index, app] of apps.entries()) {
      if (mode === "file") {
        // Introduce a bad startup input after the old revision has started serving.
        const settings = app.get(KernelConfigService);
        Object.assign(settings, { extensionFiles: [`${name}.unknown`] });
        settings.get().extensionConfig[name] = { unknown: "file-canary" };
        const host = app.get(ExtensionHost);
        const stage = host.stageInstall.bind(host);
        vi.spyOn(host, "stageInstall").mockImplementation(async (...args) => {
          try {
            return await stage(...args);
          } catch (err) {
            // The first rejection aborts the shared attempt. Keep it live until both
            // hosts have checked the file, or the slower one sees only lost authority.
            failures[index]?.push((err as Error).message);
            if (failures.every((errors) => errors.length > 0)) both.open();
            await both.promise;
            throw err;
          }
        });
        continue;
      }
      const { grantEpoch } = app.get(ExtensionHost) as unknown as { grantEpoch: GrantEpoch };
      grantEpoch.stop();
      const prior = await grantEpoch.refresh();
      expect(prior).toBeDefined();
      const effective = app.get(EffectiveConfigs);
      const get = effective.get.bind(effective);
      vi.spyOn(effective, "get").mockImplementation(async (...args) => {
        if (args[0] === orgId && args[1] === name) {
          const pass = (checks[index] ?? 0) + 1;
          checks[index] = pass;
          if (pass === 1) {
            // Both replicas have already read this org's admission before the
            // same concurrent commit. Neither may acknowledge a stale result.
            if (checks.every((n) => n > 0)) both.open();
            await both.promise;
            mutation ??= change();
            await mutation;
            const now = await grantEpoch.refresh();
            expect(now).toBeDefined();
            expect(now).not.toBe(prior);
            grantEpoch.start();
          } else if (pass === 2 && mode === "churn") {
            await sql`update capybara.extension_grant_epoch set epoch=epoch+1 where id=1`.execute(
              raw,
            );
            await grantEpoch.refresh();
          } else if (pass === 2 && mode === "fault") throw new Error("Recheck failed");
          else if (pass === 2 && mode === "unavailable")
            vi.spyOn(grantEpoch, "fresh").mockReturnValue(undefined);
        }
        return get(...args);
      });
    }
    await asPlatform("review pending target", async () => {
      await expect(
        cli.ops.install(name, target.sha256, null, undefined, { catalogItemId: itemId }),
      ).rejects.toMatchObject({ code: "extension.permission_review_stale" });
      expect((await current()).sha256).toBe(old.sha256);
      expect(prepared).toBe(0);
      const pending = await cli.permissions.review(name, { operator: true });
      expect(pending.revision.version).toBe("2.0.0");
      await cli.permissions.approveAsOperator(name, {
        revision: pending.revision,
        reviewHash: pending.review.hash,
      });
      expect(await current()).toMatchObject({ sha256: old.sha256, approved_version: "1.0.0" });
    });
    const update = asPlatform("publish replacement", () =>
      cli.ops.install(name, target.sha256, null, undefined, { catalogItemId: itemId }),
    );
    if (mode !== "approval" && mode !== "unrelated") {
      const reason = {
        file: "participant",
        churn: "epoch_changed",
        fault: "recheck_failed",
        unavailable: "epoch_unavailable",
        disable: "authority",
        swap: "authority",
        revoke: "authority",
      }[mode];
      resume();
      await expect(update).rejects.toMatchObject({
        code: "extension.cutover_blocked",
        details: [{ reason }],
      });
      expect((await current()).sha256).toBe(old.sha256);
      expect(
        await db
          .selectFrom("extension_install_participants")
          .select("replica_id")
          .where("warmed_at", "is not", null)
          .execute(),
      ).toEqual([]);
      if (mode === "file") {
        expect(prepared).toBe(0);
        const expected =
          "extensionConfig.revocation-fixture.unknown is supplied from a file but is not a secret field. Set it in configuration instead.";
        expect(failures).toEqual([[expected], [expected]]);
        expect([...serving.values()]).toEqual(["1.0.0", "1.0.0"]);
      }
      if (mode === "churn") expect(Math.max(...checks)).toBe(2);
      const events = await db
        .selectFrom("audit_events")
        .select("detail")
        .where("action", "=", "extension.cutover_blocked")
        .execute();
      expect(events).toEqual([
        {
          detail: expect.objectContaining({
            plugin: name,
            reason,
            phase: "warming",
            replicaId: expect.any(String),
          }),
        },
      ]);
      return;
    }
    await Promise.race([
      vi.waitFor(
        async () => {
          expect(prepared).toBe(2);
          expect(prewarming.size).toBe(2);
          expect(
            await db
              .selectFrom("extension_install_participants")
              .selectAll()
              .where("warmed_at", "is not", null)
              .execute(),
          ).toHaveLength(1);
        },
        { timeout: 15000 },
      ),
      update.then(() => {
        throw new Error("Published before the other replica");
      }),
    ]);
    expect((await current()).sha256).toBe(old.sha256);
    expect(checks).toEqual(mode === "unrelated" ? [2, 2] : [1, 1]);
    expect([...serving.values()]).toEqual(["1.0.0", "1.0.0"]);
    expect(observations.some((s) => s.startsWith("bind"))).toBe(false);
    const issue = (authorize: Authorize) => withOrgScope(orgId, () => authorize(orgId));
    const source = sources[0];
    if (!source) throw new Error("Missing predecessor");
    const held = await issue(source);
    expect(held).toBeDefined();
    resume();
    await update;
    expect(await current()).toMatchObject({
      sha256: target.sha256,
      migrated_sha: target.sha256,
      approved_version: "2.0.0",
    });
    await vi.waitFor(() => expect([...serving.values()]).toEqual(["2.0.0", "2.0.0"]), {
      timeout: 10000,
    });
    for (const index of [0, 1]) {
      expect(observations).toContain(`warm-${index}`);
      expect(observations).toContain(`freeze-${index}`);
      expect(observations).toContain(`bind-${index}`);
    }
    expect(replicas).toBe(2);
    await expect(issue(source)).rejects.toThrow();
    expect(held?.signal.aborted).toBe(false);
    expect(await withOrgScope(orgId, async () => held?.confirm?.())).toBe(true);
    held?.release();
    for (const authorize of replacements) {
      const first = await issue(authorize);
      expect(first).toBeDefined();
      first?.release();
    }
  } finally {
    both.open();
    finishOld();
    resume();
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  }
}
