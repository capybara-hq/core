import { createHash } from "node:crypto";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import {
  BootstrapReviewService,
  type BootstrapRevisionInput,
} from "../../src/extensions/bootstrap-review.js";
import { ExtensionsModule } from "../../src/extensions/extensions.module.js";
import { revisionPlacementOf } from "../../src/extensions/isolated/tier.js";
import { testIsolatedPointsFor } from "../../src/extensions/isolation-test-seam.js";
import { readExtensionPackage } from "../../src/extensions/package.js";
import { effectiveKeys, isLive } from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import {
  readGrantSurfacesByLeaseKey,
  revisionLeaseKey,
} from "../../src/extensions/revocation-leases.js";
import { openKernelCli } from "../../src/infra/cli/kernel-cli.module.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import {
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelIsolationTestSeams,
} from "../../src/lifecycle/tokens.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

const name = "device-local";
const version = "1.0.0";
const dialIn = "permissions.dialin:capybara-device/10";
const fullAccess = "execution.full-access:server";
const provider = "provides:device-provider@2";
const seams = {
  [KERNEL_ISOLATION_TEST_SEAMS]: { admission: { [name]: { deviceProviderFixture: true } } },
} satisfies KernelIsolationTestSeams;
let pg: TestContainer;
let redis: TestContainer;
let app: Awaited<ReturnType<typeof openKernelCli>>;

beforeAll(async () => {
  pg = await startTestPostgres();
  redis = await startTestRedis();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    { extensions: [], roles: ["api"], extensionPermissions: { autoApprove: false } },
  );
  app = await openKernelCli(config, {
    ...seams,
    env: {},
    logger: createLogger("error", { write: () => {} }),
    modules: [ExtensionsModule],
  });
});
afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await Promise.all([pg?.stop(), redis?.stop()]);
  }
});

// Config origin supplies review data only. Exercise the installed-revision placement
// function independently of config declaredAdmission/activate. Never install or load code.
it("returns to pending placement at the live generation when only server full access is revoked", async () => {
  const bytes = await pluginTgz({
    manifest: { name, version },
    extension: {
      manifest: {
        provides: ["device-provider@2"],
        permissions: { dialIn: { protocol: "capybara-device/10" } },
      },
    },
  });
  const pkg = await readExtensionPackage(bytes, {
    maxBytes: 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  expect(pkg.section).toMatchObject({ name, version });
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  const revision = { plugin: name, version, sha512 };
  const key = revisionLeaseKey(name, revision);
  expect(sha512).toMatch(/^[a-f0-9]{128}$/);
  expect(key).toBe(`rev:device-local@1.0.0#${sha512}`);
  const otherKey = revisionLeaseKey(name, {
    version,
    sha512: sha512.slice(0, -1) + (sha512.endsWith("0") ? "1" : "0"),
  });
  const points = testIsolatedPointsFor(seams, revision);
  expect(points).toEqual(["device-provider@2"]);
  const inputs: BootstrapRevisionInput[] = [
    {
      name,
      version,
      sha512,
      origin: "config",
      required: true,
      builtin: true,
      scope: "all",
      artifact: { kind: "extension", pkg },
    },
  ];
  await asPlatform("test synthetic revision placement", async () => {
    const db = app.get(KernelDb).db;
    const service = app.get(BootstrapReviewService);
    async function observe() {
      expect(
        await db.selectFrom("extension_installs").select("name").where("name", "=", name).execute(),
      ).toEqual([]);
      const surfaces = await readGrantSurfacesByLeaseKey(db, [key, otherKey]);
      const grant = surfaces.get(key);
      expect([...surfaces.keys()]).toEqual(grant ? [key] : []);
      const result = revisionPlacementOf(
        { name, version, section: pkg.section },
        "available",
        grant,
        points,
      );
      expect(result.decision.server).toEqual({ mode: "full-access", forcingKeys: [dialIn] });
      const live = grant !== undefined && isLive(grant.state);
      const effective = grant ? effectiveKeys(grant) : [];
      return { grant, live, effective, result };
    }
    const absent = await observe();
    expect(absent.grant).toBeUndefined();
    expect(absent.live).toBe(false);
    expect(absent.result.generation).toBeUndefined();
    expect(absent.result).toMatchObject({ placement: "pending_review" });
    expect(absent.result.uncovered).toEqual({ server: [dialIn] });
    const batch = await service.review(inputs);
    expect(batch.complete).toBe(true);
    expect(batch.host).toBe("not_configured");
    expect(batch.entries).toMatchObject([
      {
        name,
        version,
        sha512,
        origin: "config",
        status: "approvable",
        display: { missingPurposes: [], revision },
      },
    ]);
    const stale = batch.hash.slice(0, -1) + (batch.hash.endsWith("0") ? "1" : "0");
    await expect(service.approve(inputs, stale, "cli")).rejects.toMatchObject({ code: "stale" });
    expect((await observe()).grant).toBeUndefined();
    const approval = await service.approve(inputs, batch.hash, "cli");
    expect(approval).toMatchObject({
      hash: batch.hash,
      skipped: [],
      granted: [{ name, version, generation: expect.any(Number) }],
    });
    const generation = approval.granted[0]?.generation;
    const covered = await observe();
    expect(covered.grant).toMatchObject({
      generation,
      state: "approved",
      disabledKeys: [],
      retiredKeys: [],
      keys: [fullAccess, dialIn, provider],
      realms: batch.entries[0]?.display?.execution.realms,
    });
    expect(covered.grant?.retiredForcing).toEqual({});
    expect(covered.grant?.realms.server).toContain(dialIn);
    expect(covered.live).toBe(true);
    expect(covered.effective).toEqual(covered.grant?.keys);

    expect(covered.result).toMatchObject({ generation, placement: "in_process" });
    expect(covered.result.uncovered).toEqual({});
    await app.get(ExtensionRevocations).revokeKeys(revision, [fullAccess], { accountId: null });
    const revoked = await observe();
    expect(revoked.grant).toEqual({
      ...covered.grant,
      state: "partially_revoked",
      disabledKeys: [fullAccess],
    });
    expect(revoked.live).toBe(true);
    expect(revoked.effective).toEqual(covered.effective.filter((key) => key !== fullAccess));
    expect(revoked.result).toMatchObject({ generation, placement: "pending_review" });
    expect(revoked.result.uncovered).toEqual({ server: [dialIn] });
  });
});
