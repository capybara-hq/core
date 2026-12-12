import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BootstrapManifest, SILENT_TOOL_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import officialBootstrap from "../../bootstrap.json" with { type: "json" };
import type { KernelConfig } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionBlobs } from "../../src/extensions/blobs.js";
import {
  type BootstrapReview,
  BootstrapReviewError,
  BootstrapReviewService,
  BootstrapStartGateError,
  bootstrapPinInputs,
  freshBootstrapReview,
} from "../../src/extensions/bootstrap-review.js";
import { ExtensionDbLogins } from "../../src/extensions/db-logins.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionPermissions } from "../../src/extensions/permissions.service.js";
import * as reviews from "../../src/extensions/review-hash.js";
import { ExtensionRevisionApprovals } from "../../src/extensions/revision-approvals.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { WorkerRole } from "../../src/roles/worker-role.js";
import isolatedPins from "../fixtures/isolated-official-plugins.json" with { type: "json" };
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { bootstrapFixture, pluginTgz } from "../helpers/plugin-packages.js";
import { buildKernel, gate, PW, runConfig, type TestKernel, waitFor } from "../helpers/runs.js";

/**
 * `capybara bootstrap review | approve` and the start gate (plan tasks 1.3c, 1.5a): offline approval
 * from the bootstrap directory, a stale hash refused, the `bootstrap.approvedReviews` preseed
 * audited as operator (config), `autoApprove` granting with source auto, and a start gate that
 * refuses to serve while a required revision has no grant. The kernels declare no config
 * extensions, so the batch is the manifest's pins.
 */

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let extensionsDir: string;
let fx: { dir: string; manifest: BootstrapManifest; cleanup(): Promise<void> };
const kernels: TestKernel[] = [];

/**
 * Starts a kernel. A start the gate refuses (a required pin without a grant) is returned as
 * `refused`, with an unstarted kernel on the same database to drive the review services: the
 * bootstrap step ran before the gate, so the installs and packages are there.
 */
async function boot(
  overrides: Record<string, unknown> = {},
  beforeStart?: (k: TestKernel) => void,
  fixture: Pick<typeof fx, "dir" | "manifest"> = fx,
): Promise<{
  k: TestKernel;
  logs: Record<string, unknown>[];
  refused?: BootstrapStartGateError;
}> {
  const logs: Record<string, unknown>[] = [];
  const config: KernelConfig = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      extensions: [],
      extensionHost: { dir: extensionsDir },
      extensionPermissions: { autoApprove: false },
      log: { level: "info" },
      ...overrides,
    },
  );
  const build = async () => {
    const k = await buildKernel(config, {
      env: {},
      logger: createLogger("info", { write: (line) => logs.push(JSON.parse(line)) }),
      bootstrap: { dir: fixture.dir },
      bootstrapManifest: fixture.manifest,
    });
    kernels.push(k);
    return k;
  };
  const k = await build();
  beforeStart?.(k);
  try {
    await k.start();
  } catch (err) {
    if (!(err instanceof BootstrapStartGateError)) throw err;
    return { k: await build(), logs, refused: err };
  }
  return { k, logs };
}

const review = (k: TestKernel, fixture: Pick<typeof fx, "dir" | "manifest"> = fx) => {
  const service = k.app.get(BootstrapReviewService);
  return asPlatform("test reviews the bootstrap batch", async () => {
    // No network: the package store and the offline directory only
    const inputs = await service.collect({
      manifest: fixture.manifest,
      dir: fixture.dir,
      network: false,
      declared: false,
    });
    return { service, inputs, review: await service.review(inputs) };
  });
};

const grants = () =>
  db
    .selectFrom("extension_revision_grants")
    .select(["plugin", "version", "source", "authority", "state", "approval_scope"])
    .orderBy("plugin")
    .execute();
const approvals = () =>
  db
    .selectFrom("audit_events")
    .select(["target", "detail"])
    .where("action", "=", "extension.permissions_approved")
    .where(({ eb, ref }) => eb(ref("detail", "->>").key("batchHash" as never), "is not", null))
    .orderBy("id")
    .execute();
const restoreAudits = (plugin: string) =>
  asPlatform("test reads the audit", () =>
    db
      .selectFrom("audit_events")
      .select(["org_id", "detail"])
      .where("action", "=", "extension.permission_keys_restored")
      .where("target", "=", plugin)
      .orderBy("id")
      .execute(),
  );
const installRevisions = () =>
  db
    .selectFrom("extension_installs")
    .select(["name", "version", "approved_version", "candidate_version"])
    .where("name", "in", ["rv-alpha", "rv-beta"])
    .orderBy("name")
    .execute();
const gateLogs = (logs: Record<string, unknown>[]) =>
  logs.filter((l) => String(l.msg).startsWith("missing required approval"));

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  extensionsDir = await mkdtemp(join(tmpdir(), "kernel-bootstrap-review-ext-"));
  fx = await bootstrapFixture([
    {
      // a capability beside its server realm: revoking the realm leaves the grant partially revoked
      bytes: await pluginTgz({
        manifest: { name: "rv-alpha", version: "1.0.0" },
        extension: {
          manifest: { permissions: { kv: true } },
          entry: [
            'import { defineExtension } from "@capybara-hq/plugin-sdk";',
            'export default defineExtension({ name: "rv-alpha", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: [], permissions: { kv: true }, setup() {} });',
          ].join("\n"),
        },
      }),
      required: true,
    },
    {
      bytes: await pluginTgz({ manifest: { name: "rv-beta", version: "1.0.0" }, extension: {} }),
      required: false,
    },
  ]);
});
afterAll(async () => {
  while (kernels.length > 0) await kernels.pop()?.close();
  await fx?.cleanup();
  await destroyDb?.();
  await rm(extensionsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  while (kernels.length > 0) await kernels.pop()?.close();
  await truncateTables(
    db,
    "capybara.extension_revision_grant_orgs, capybara.extension_revision_grants, capybara.bootstrap_runs, capybara.bootstrap_run_started, capybara.catalog_files, capybara.extension_replica_status, capybara.extension_installs, capybara.extension_blobs, capybara.extension_packages, capybara.extension_name_owners, capybara.component_org_switches, capybara.extension_catalog_sources, capybara.catalog_item_versions, capybara.catalog_items, capybara.plugin_import_staging, capybara.audit_events",
  );
});

describe("bootstrap review and approve", () => {
  it("refuses to start with a missing required approval, logged with the hash and the command", async () => {
    // the worker role never starts on a replica that refuses to serve
    let workerStarted = false;
    const { k, logs, refused } = await boot({}, (built) => {
      vi.spyOn(built.app.get(WorkerRole), "start").mockImplementation(() => {
        workerStarted = true;
      });
    });
    expect(refused).toBeInstanceOf(BootstrapStartGateError);
    expect(workerStarted).toBe(false);
    const { review: r } = await review(k);
    expect(r.complete).toBe(true);
    expect(r.entries.map((e) => [e.name, e.status, e.required])).toEqual([
      ["rv-alpha", "approvable", true],
      ["rv-beta", "approvable", false],
    ]);
    // the release-time preseed (plan task 1.3f): the same hash, computed from the archives alone
    const archives = new Map<string, Uint8Array>();
    for (const f of await readdir(fx.dir)) {
      const pin = fx.manifest.plugins.find((p) => f.startsWith(`${p.name}-`));
      if (pin) archives.set(pin.name, new Uint8Array(await readFile(join(fx.dir, f))));
    }
    const pure = freshBootstrapReview(
      await bootstrapPinInputs(fx.manifest, archives, 64 * 1024 * 1024),
      r.host,
    );
    expect(pure.hash).toBe(r.hash);
    const [gate] = gateLogs(logs);
    expect(gate).toMatchObject({
      level: "error",
      missingRequired: ["rv-alpha@1.0.0"],
      hash: r.hash,
      command: `capybara bootstrap approve --review-hash ${r.hash}`,
    });
    expect(refused?.message).toContain(`capybara bootstrap approve --review-hash ${r.hash}`);
    expect(await grants()).toEqual([]);
  });

  it("refuses a stale hash and grants nothing", async () => {
    const { k } = await boot();
    const { service, inputs } = await review(k);
    const stale = `bootstrap:v1:${"0".repeat(64)}`;
    await expect(
      asPlatform("test approves", () => service.approve(inputs, stale, "cli")),
    ).rejects.toSatisfy((e) => e instanceof BootstrapReviewError && e.code === "stale");
    expect(await grants()).toEqual([]);
    expect(await approvals()).toEqual([]);
  });

  it("approves offline from the bootstrap directory in one batch, audited as operator", async () => {
    const { k } = await boot();
    const { service, inputs, review: r } = await review(k);
    // split mode: the start's legacy bootstrap approval already asked for the logins; forget them
    // so only the batch's grants can ask again
    await db
      .deleteFrom("extension_db_logins")
      .where("name", "in", ["rv-alpha", "rv-beta"])
      .execute();
    const done = await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    expect(done.granted.map((g) => g.name)).toEqual(["rv-alpha", "rv-beta"]);
    if (k.app.get(ExtensionDbLogins).split) {
      // each grant desires its login active (generation 1: the reconcile `…-1` is owed), the
      // optional preinstall only once the deployment enables it
      const enabled = await db
        .selectFrom("extension_installs")
        .select("name")
        .where("desired_state", "=", "enabled")
        .execute();
      const desired = await db
        .selectFrom("extension_db_logins")
        .select(["name", "desired", "generation"])
        .where("name", "in", ["rv-alpha", "rv-beta"])
        .orderBy("name")
        .execute();
      expect(enabled.map((e) => e.name)).toContain("rv-alpha");
      expect(desired).toEqual(
        enabled
          .map((e) => e.name)
          .filter((name) => name.startsWith("rv-"))
          .sort()
          .map((name) => ({ name, desired: "active", generation: 1 })),
      );
    }
    expect(await grants()).toEqual([
      {
        plugin: "rv-alpha",
        version: "1.0.0",
        source: "operator_cli",
        authority: "operator",
        state: "approved",
        approval_scope: "all",
      },
      {
        plugin: "rv-beta",
        version: "1.0.0",
        source: "operator_cli",
        authority: "operator",
        state: "approved",
        approval_scope: "optional",
      },
    ]);
    const audited = await approvals();
    expect(audited.map((a) => [a.target, (a.detail as Record<string, unknown>).actor])).toEqual([
      ["rv-alpha", "operator (cli)"],
      ["rv-beta", "operator (cli)"],
    ]);
    // Granting does not change the batch: the same hash approves again, granting nothing new
    const again = await review(k);
    expect(again.review.hash).toBe(r.hash);
    expect(again.review.entries.every((e) => e.status === "granted")).toBe(true);
    const twice = await asPlatform("test approves", () =>
      service.approve(again.inputs, r.hash, "cli"),
    );
    expect(twice.granted).toEqual([]);
    expect(await approvals()).toHaveLength(2);
    // ... and the start gate is clear
    expect((await service.gate(again.review)).missingRequired).toEqual([]);
  });

  it("makes an approved pin the install already runs its approved revision, with no candidate (#1728)", async () => {
    const { k } = await boot();
    // the start installed the pins while they waited for review: each runs its own candidate
    expect(await installRevisions()).toEqual([
      { name: "rv-alpha", version: "1.0.0", approved_version: null, candidate_version: "1.0.0" },
      { name: "rv-beta", version: "1.0.0", approved_version: null, candidate_version: "1.0.0" },
    ]);
    const { service, inputs, review: r } = await review(k);
    await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    // promoted as an approval in the admin console promotes: approved, and no longer pending
    expect(await installRevisions()).toEqual([
      { name: "rv-alpha", version: "1.0.0", approved_version: "1.0.0", candidate_version: null },
      { name: "rv-beta", version: "1.0.0", approved_version: "1.0.0", candidate_version: null },
    ]);
    const inventory = await asPlatform("test reads the inventory", () =>
      k.app.get(ExtensionPermissions).inventory(),
    );
    const pins = inventory.entries.filter((e) => e.plugin.startsWith("rv-"));
    expect(pins.map((e) => [e.plugin, e.candidate])).toEqual([
      ["rv-alpha", null],
      ["rv-beta", null],
    ]);
  });

  it("0256 promotes an install left running its granted candidate, never one whose grant is not live", async () => {
    const { k } = await boot();
    const { service, inputs, review: r } = await review(k);
    await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    // what an approval before #1728 left: the running revision granted, still the candidate
    await sql`UPDATE capybara.extension_installs AS i
      SET approved_version = NULL, approved_sha512 = NULL, approved_generation = NULL,
          candidate_version = i.version, candidate_sha512 = p.sha512
      FROM capybara.extension_packages AS p
      WHERE p.sha256 = i.sha256 AND i.name IN ('rv-alpha', 'rv-beta')`.execute(db);
    // rv-beta's grant is revoked since: its candidate really waits for a new review
    await db
      .updateTable("extension_revision_grants")
      .set({ state: "revoked" })
      .where("plugin", "=", "rv-beta")
      .execute();
    const migration = await readFile(
      join(KERNEL_MIGRATIONS_DIR, "0256_promote_granted_running_candidates.sql"),
      "utf8",
    );
    for (let run = 0; run < 2; run++) {
      // idempotent: a second run changes nothing
      await db.transaction().execute(async (tx) => {
        await sql`SET LOCAL search_path TO capybara, public`.execute(tx);
        await sql.raw(migration).execute(tx);
      });
      expect(await installRevisions()).toEqual([
        { name: "rv-alpha", version: "1.0.0", approved_version: "1.0.0", candidate_version: null },
        { name: "rv-beta", version: "1.0.0", approved_version: null, candidate_version: "1.0.0" },
      ]);
    }
  });

  it("grants the published Todo silent tool only after its bootstrap review is approved", async () => {
    const pin = isolatedPins.plugins.find(({ name }) => name === "todo");
    if (pin === undefined) throw new Error("Missing the isolated Todo pin");
    expect(officialBootstrap.plugins.find(({ name }) => name === "todo")).toMatchObject({
      version: pin.version,
      integrity: pin.integrity,
      npm: pin.npm,
    });
    const bytes = await readFile(
      new URL(`../fixtures/isolated-official/todo-${pin.version}.tgz`, import.meta.url),
    );
    expect(`sha512-${createHash("sha512").update(bytes).digest("base64")}`).toBe(pin.integrity);
    const fixture = await bootstrapFixture([{ bytes, required: false }]);
    try {
      const before = await boot({}, undefined, fixture);
      expect(before.refused).toBeUndefined();
      const { service, inputs, review: pending } = await review(before.k, fixture);
      expect(pending.entries).toMatchObject([
        {
          name: "todo",
          version: pin.version,
          status: "approvable",
          display: {
            rows: expect.arrayContaining([
              expect.objectContaining({
                key: `${SILENT_TOOL_KEY_PREFIX}write`,
                risk: "sensitive",
                en: expect.any(String),
                zh: expect.any(String),
              }),
            ]),
          },
        },
      ]);
      const stale = `bootstrap:v1:${"0".repeat(64)}`;
      await expect(
        asPlatform("test rejects a stale review", () => service.approve(inputs, stale, "cli")),
      ).rejects.toMatchObject({ code: "stale" });
      expect(await grants()).toEqual([]);
      expect(before.k.app.get(ExtensionHost).toolDefaultPolicies("todo")).toEqual({});

      const approved = await asPlatform("test approves Todo", () =>
        service.approve(inputs, pending.hash, "cli"),
      );
      expect(approved.granted).toMatchObject([{ name: "todo", version: pin.version }]);
      await before.k.close();

      const after = await boot({}, undefined, fixture);
      expect(after.refused).toBeUndefined();
      const host = after.k.app.get(ExtensionHost);
      const tool = host
        .tools()
        .find(({ plugin, spec }) => plugin === "todo" && spec.name === "write");
      expect(await tool?.confirmSilent()).toBe(true);
      expect(host.toolDefaultPolicies("todo")).toEqual({ write: "allow" });
    } finally {
      await fixture.cleanup();
    }
  });

  it("applies a matching preseed at start, audited as operator (config)", async () => {
    const first = await boot();
    const { review: r } = await review(first.k);
    await first.k.close();
    const { logs } = await boot({ bootstrap: { approvedReviews: [r.hash] } });
    expect((await grants()).map((g) => [g.plugin, g.source, g.authority])).toEqual([
      ["rv-alpha", "operator_config", "operator"],
      ["rv-beta", "operator_config", "operator"],
    ]);
    const audited = await approvals();
    expect(audited).toHaveLength(2);
    expect(audited[0]?.detail).toMatchObject({
      actor: "operator (config)",
      source: "operator_config",
      batchHash: r.hash,
    });
    expect(gateLogs(logs)).toEqual([]);
  });

  it("keeps approved bootstrap pins serving across catalog 13 to 14 with the old preseed", async () => {
    // These pins declare no policy hooks. Only the catalog number changed in their displays.
    const display = reviews.reviewDisplay;
    const prior = vi
      .spyOn(reviews, "reviewDisplay")
      .mockImplementation((input) => ({ ...display(input), catalog: 13 }));
    let previous: BootstrapReview;
    try {
      const first = await boot();
      const { review: batch, service, inputs } = await review(first.k);
      previous = batch;
      await asPlatform("approve the catalog 13 bootstrap batch", () =>
        service.approve(inputs, batch.hash, "config"),
      );
      await first.k.close();
    } finally {
      prior.mockRestore();
    }
    const { k, refused } = await boot({ bootstrap: { approvedReviews: [previous.hash] } });
    expect(refused).toBeUndefined();
    const { review: batch, service } = await review(k);
    expect(batch.hash).not.toBe(previous.hash);
    expect(batch.entries.map((entry) => entry.name)).toEqual(["rv-alpha", "rv-beta"]);
    for (const entry of batch.entries) {
      expect(entry).toMatchObject({ status: "granted", generation: 1, serving: true });
      const old = previous.entries.find((e) => e.name === entry.name);
      expect(old?.display?.catalog).toBe(13);
      expect(old?.reviewHash).toBeDefined();
      expect(entry.reviewHash).not.toBe(old?.reviewHash);
      expect(
        await k.app
          .get(ExtensionRevisionGrants)
          .live({ plugin: entry.name, version: entry.version, sha512: entry.sha512 }),
      ).toMatchObject({ reviewHash: old?.reviewHash, generation: 1 });
    }
    expect((await service.gate(batch)).missingRequired).toEqual([]);
    expect((await installRevisions()).map((row) => row.candidate_version)).toEqual([null, null]);
    const host = k.app.get(ExtensionHost);
    await waitFor(
      async () =>
        batch.entries.every((entry) => host.current(entry.name)?.version === entry.version),
      undefined,
      "the trusted bootstrap pins",
    );
    expect(await approvals()).toHaveLength(2);
  });

  it("ignores a stale preseed: nothing is granted and the gate names the command", async () => {
    const stale = `bootstrap:v1:${"f".repeat(64)}`;
    const { k, logs } = await boot({ bootstrap: { approvedReviews: [stale] } });
    expect(await grants()).toEqual([]);
    const { review: r } = await review(k);
    expect(gateLogs(logs)[0]).toMatchObject({
      command: `capybara bootstrap approve --review-hash ${r.hash}`,
    });
    // a dedicated warning names the current hash and the command
    expect(logs.find((l) => String(l.msg).includes("the preseed is stale"))).toMatchObject({
      level: "warn",
      preseeded: [stale],
      hash: r.hash,
      command: `capybara bootstrap approve --review-hash ${r.hash}`,
    });
  });

  it("never trusts the package store's sha512 column: the bytes must hash to the pin", async () => {
    const { k } = await boot();
    const { review: r } = await review(k);
    const alpha = r.entries.find((e) => e.name === "rv-alpha");
    const beta = r.entries.find((e) => e.name === "rv-beta");
    // rv-beta's stored package now claims rv-alpha's digest; rv-alpha's own row no longer does
    await db
      .updateTable("extension_packages")
      .set({ sha512: "0".repeat(128) })
      .where("name", "=", "rv-alpha")
      .execute();
    await db
      .updateTable("extension_packages")
      .set({ sha512: alpha?.sha512 as string })
      .where("name", "=", "rv-beta")
      .execute();
    const service = k.app.get(BootstrapReviewService);
    const inputs = await asPlatform("test reviews", () =>
      service.collect({ manifest: fx.manifest, network: false, declared: false }),
    );
    expect(inputs.find((i) => i.name === "rv-alpha")?.artifact.kind).toBe("unavailable");
    expect(beta).toBeDefined();
  });

  it("autoApprove grants the batch at start with source auto and a banner", async () => {
    const { logs } = await boot({ extensionPermissions: { autoApprove: true } });
    expect((await grants()).map((g) => [g.plugin, g.source, g.authority])).toEqual([
      ["rv-alpha", "auto", "auto"],
      ["rv-beta", "auto", "auto"],
    ]);
    const banner = logs.find((l) => String(l.msg).includes("autoApprove is ON: these revisions"));
    expect(banner).toMatchObject({ level: "warn" });
    expect(String((banner?.granted as string[] | undefined)?.[0])).toMatch(/^rv-alpha@1\.0\.0/);
    expect(gateLogs(logs)).toEqual([]);
  });

  it.each(["cli", "config"] as const)(
    "in production the operator's approval (%s) replaces the batch's automatic grants and clears the gate",
    async (via) => {
      const { k } = await boot({ extensionPermissions: { autoApprove: true } });
      const nodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        const { service, inputs, review: r } = await review(k);
        // an automatic grant does not count here: approvable again, and the gate names the batch
        expect(r.entries.map((e) => [e.name, e.status])).toEqual([
          ["rv-alpha", "approvable"],
          ["rv-beta", "approvable"],
        ]);
        expect((await service.gate(r)).missingRequired).toEqual(["rv-alpha@1.0.0"]);
        const done = await asPlatform("test approves", () => service.approve(inputs, r.hash, via));
        expect(done.granted.map((g) => [g.name, g.generation])).toEqual([
          ["rv-alpha", 2],
          ["rv-beta", 2],
        ]);
        expect(
          (await grants()).filter((g) => g.plugin === "rv-alpha").map((g) => [g.source, g.state]),
        ).toEqual(
          expect.arrayContaining([
            ["auto", "retired"],
            [via === "cli" ? "operator_cli" : "operator_config", "approved"],
          ]),
        );
        const again = await review(k);
        expect((await service.gate(again.review)).missingRequired).toEqual([]);
      } finally {
        process.env.NODE_ENV = nodeEnv;
      }
    },
  );
});

describe("grant replacement concurrent with replica promotion", () => {
  it.each(["extension review", "bootstrap batch"] as const)(
    "lets the %s finish while a replica is promoting the previous grant",
    async (via) => {
      const { k } = await boot();
      const plugin = "rv-alpha";
      const { service, inputs } = await review(k);
      const input = inputs.find(({ name }) => name === plugin);
      if (!input) throw new Error("The required pin is missing");
      const revision = { plugin, version: input.version, sha512: input.sha512 };
      const store = k.app.get(ExtensionRevisionGrants);
      const revisions = k.app.get(ExtensionRevisionApprovals);
      const permissions = k.app.get(ExtensionPermissions);

      // The pin's existing grant was reviewed on an isolating host. This deployment now requires
      // a full-access grant, so both review paths replace the old live generation.
      await asPlatform("record the prior approval", () =>
        store.record({
          revision,
          purposes: [],
          realms: {},
          reviewHash: "previous review",
          approvalScope: { mode: "all" },
          source: "operator_cli",
          publisher: { evidence: "pin_only" },
          approvedBy: null,
        }),
      );
      await asPlatform("promote the prior approval", () => revisions.promoteIfCurrent(revision));
      const onlyPin = [input];
      const batch = await asPlatform("review the bootstrap pin", () => service.review(onlyPin));
      expect(batch.entries[0]).toMatchObject({ status: "approvable", replaces: 1 });
      const view = await asPlatform("review the installed extension", () =>
        permissions.review(plugin),
      );
      expect(view.review.acknowledge).toContain("server");
      const actor = await accountsFor(db).createLocal({
        login: `lock-order-${via.replace(" ", "-")}`,
        password: PW,
        displayName: "Lock order",
        superAdmin: true,
      });
      const approve = () =>
        via === "bootstrap batch"
          ? asPlatform("approve the bootstrap batch", () =>
              service.approve(onlyPin, batch.hash, "cli"),
            )
          : asPlatform("approve the extension review", () =>
              permissions.approve(actor.id, plugin, {
                revision: view.revision,
                reviewHash: view.review.hash,
                fullAccessAcknowledgement: {
                  reviewHash: view.review.hash,
                  realms: view.review.acknowledge,
                },
              }),
            );

      // Pause the replica just after it locks the install row and before it touches the grant.
      const resume = gate();
      let replicaPid: number | undefined;
      const promote = store.promote.bind(store);
      const pause = vi.spyOn(store, "promote").mockImplementationOnce(async (target) => {
        const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(
          k.app.get(KernelDb).db,
        );
        replicaPid = rows[0]?.pid;
        await resume.promise;
        return promote(target);
      });
      const promotion = Promise.allSettled([
        asPlatform("promote as the replica reconciles", () => revisions.promoteIfCurrent(revision)),
      ]);
      let approval: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        const pid = await waitFor(async () => replicaPid, 10_000, "the replica's install lock");
        approval = Promise.allSettled([approve()]);
        await waitFor(
          async () => {
            const { rows } = await sql<{ waiting: boolean }>`
              select exists (
                select from pg_stat_activity
                where ${pid} = any(pg_blocking_pids(pid))
                  and query like '%extension_installs%'
              ) as waiting
            `.execute(db);
            return rows[0]?.waiting;
          },
          10_000,
          "approval waiting on the replica's install lock",
        );
      } finally {
        resume.open();
        await promotion;
        await approval;
        pause.mockRestore();
      }
      const [promoted] = await promotion;
      const [approved] = (await approval) ?? [];
      if (promoted.status === "rejected") throw promoted.reason;
      if (approved?.status === "rejected") throw approved.reason;
      expect(promoted.value).toBe(true);
      expect(approved?.status).toBe("fulfilled");
      expect(await store.installRevisions(plugin)).toMatchObject({ approved: { generation: 2 } });
    },
  );
});

describe("a required pin whose grant had a realm revoked", () => {
  it("refuses the start naming the revoked keys, and the printed --restore command fixes it", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    const before = (await review(k)).review.hash;
    const alpha = first.review.entries.find((e) => e.name === "rv-alpha");
    const full = "execution.full-access:server";
    await asPlatform("test revokes", () =>
      k.app
        .get(ExtensionRevisionGrants)
        .revokeKeys(
          { plugin: "rv-alpha", version: "1.0.0", sha512: alpha?.sha512 as string },
          [full],
          null,
        ),
    );
    const { service, inputs, review: r } = await review(k);
    // a revocation is part of the batch: a preseed taken before it no longer matches
    expect(r.hash).not.toBe(before);
    expect(r.entries.find((e) => e.name === "rv-alpha")).toMatchObject({
      status: "granted",
      serving: false,
      revocations: { disabledKeys: [full] },
    });
    const gate = await service.gate(r);
    expect(gate.missingRequired).toEqual(["rv-alpha@1.0.0"]);
    expect(gate.revoked).toEqual([{ name: "rv-alpha", version: "1.0.0", keys: [full] }]);
    expect(gate.command).toBe(
      `capybara bootstrap approve --review-hash ${r.hash} --restore rv-alpha`,
    );
    // approving without --restore changes nothing; with it the key serves again
    const plain = await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    expect(plain.granted).toEqual([]);
    expect((await service.gate((await review(k)).review)).missingRequired).toEqual([
      "rv-alpha@1.0.0",
    ]);
    // a preseed never restores
    await expect(
      asPlatform("test approves", () =>
        service.approve(inputs, r.hash, "config", { restore: ["rv-alpha"] }),
      ),
    ).rejects.toThrow(/Only the operator's CLI review restores/);
    // an org the required plugin runs in sees the restored full access in its own log
    await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('org-rv', 'org-rv', 'RV') ON CONFLICT DO NOTHING`.execute(
      k.app.get(KernelDb).db,
    );
    const done = await asPlatform("test approves", () =>
      service.approve(inputs, r.hash, "cli", { restore: ["rv-alpha"] }),
    );
    expect(done.restored).toEqual([{ name: "rv-alpha", version: "1.0.0", keys: [full] }]);
    expect((await service.gate((await review(k)).review)).missingRequired).toEqual([]);
    expect(await restoreAudits("rv-alpha")).toEqual([
      { org_id: null, detail: expect.objectContaining({ restored: [full], batchHash: r.hash }) },
      {
        org_id: "org-rv",
        detail: expect.objectContaining({
          via: "platform",
          plugin: "rv-alpha",
          restored: [full],
          realms: { server: expect.any(Array) },
        }),
      },
    ]);
    // the copy carries no batch hash or actor
    const copy = (await restoreAudits("rv-alpha"))[1]?.detail as Record<string, unknown>;
    expect(copy.batchHash).toBeUndefined();
    expect(copy.actor).toBeUndefined();
  });

  it("copies no restore of an ordinary key into the orgs", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('org-rv', 'org-rv', 'RV') ON CONFLICT DO NOTHING`.execute(
      k.app.get(KernelDb).db,
    );
    const sha512 = first.review.entries.find((e) => e.name === "rv-alpha")?.sha512 as string;
    await asPlatform("test revokes", () =>
      k.app
        .get(ExtensionRevisionGrants)
        .revokeKeys({ plugin: "rv-alpha", version: "1.0.0", sha512 }, ["permissions.kv"], null),
    );
    const { service, inputs, review: r } = await review(k);
    const done = await asPlatform("test approves", () =>
      service.approve(inputs, r.hash, "cli", { restore: ["rv-alpha"] }),
    );
    expect(done.restored).toEqual([
      { name: "rv-alpha", version: "1.0.0", keys: ["permissions.kv"] },
    ]);
    expect(await restoreAudits("rv-alpha")).toEqual([
      {
        org_id: null,
        detail: expect.objectContaining({ restored: ["permissions.kv"], realms: {} }),
      },
    ]);
  });

  it("restores only the plugins it names, never another entry's revocations", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    const store = k.app.get(ExtensionRevisionGrants);
    const sha = (name: string) =>
      first.review.entries.find((e) => e.name === name)?.sha512 as string;
    const full = "execution.full-access:server";
    // the super admin revoked the optional rv-beta's realm on purpose; rv-alpha's realm later
    for (const name of ["rv-beta", "rv-alpha"]) {
      await asPlatform("test revokes", () =>
        store.revokeKeys({ plugin: name, version: "1.0.0", sha512: sha(name) }, [full], null),
      );
    }
    const { service, inputs, review: r } = await review(k);
    // the gate lists and names only the required entry
    const gate = await service.gate(r);
    expect(gate.revoked?.map((x) => x.name)).toEqual(["rv-alpha"]);
    expect(gate.command).toMatch(/--restore rv-alpha$/);
    // a name the review shows with no revoked key is refused
    await expect(
      asPlatform("test approves", () =>
        service.approve(inputs, r.hash, "cli", { restore: ["rv-gamma"] }),
      ),
    ).rejects.toMatchObject({ code: "restore" });
    await asPlatform("test approves", () =>
      service.approve(inputs, r.hash, "cli", { restore: ["rv-alpha"] }),
    );
    const after = (await review(k)).review.entries;
    expect(after.find((e) => e.name === "rv-alpha")?.revocations).toBeUndefined();
    expect(after.find((e) => e.name === "rv-beta")?.revocations?.disabledKeys).toEqual([full]);
  });
});

describe("a required pin whose grant was revoked key by key down to every key", () => {
  it("is named in the gate's --restore; a plain approve opens no generation; a restore does", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    const store = k.app.get(ExtensionRevisionGrants);
    const sha512 = first.review.entries.find((e) => e.name === "rv-alpha")?.sha512 as string;
    const rev = { plugin: "rv-alpha", version: "1.0.0", sha512 };
    const keys = (await store.live(rev))?.keys ?? [];
    expect(keys.length).toBeGreaterThan(0);
    await asPlatform("test revokes", () => store.revokeKeys(rev, keys, null));
    const { service, inputs, review: r } = await review(k);
    expect(r.entries.find((e) => e.name === "rv-alpha")).toMatchObject({
      status: "revoked",
      revocations: { disabledKeys: [...keys].sort() },
    });
    const gate = await service.gate(r);
    expect(gate.missingRequired).toEqual(["rv-alpha@1.0.0"]);
    expect(gate.revoked?.map((x) => x.name)).toEqual(["rv-alpha"]);
    expect(gate.command).toBe(
      `capybara bootstrap approve --review-hash ${r.hash} --restore rv-alpha`,
    );
    // without --restore: skipped with the command, no generation opened, the hash unchanged
    const generations = async () => (await grants()).filter((g) => g.plugin === "rv-alpha").length;
    const before = await generations();
    const plain = await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    expect(plain.granted).toEqual([]);
    expect(plain.skipped).toEqual([
      expect.objectContaining({
        name: "rv-alpha",
        reason: expect.stringMatching(/--restore rv-alpha/),
      }),
    ]);
    expect(await generations()).toBe(before);
    expect((await review(k)).review.hash).toBe(r.hash);
    // a name given twice restores once; the entry it restores is not reported as skipped
    const desire = vi.spyOn(k.app.get(ExtensionDbLogins), "desireOnGrant");
    const done = await asPlatform("test approves", () =>
      service.approve(inputs, r.hash, "cli", { restore: ["rv-alpha", "rv-alpha"] }),
    );
    expect(done.restored).toEqual([{ name: "rv-alpha", version: "1.0.0", keys: [...keys].sort() }]);
    expect(done.skipped.map((x) => x.name)).not.toContain("rv-alpha");
    expect((await service.gate((await review(k)).review)).missingRequired).toEqual([]);
    // the generation reopened born revoked serves after the restore: granted and audited as an
    // approval, its login wanted active
    const reopened = (await store.live(rev))?.generation;
    expect(done.granted).toEqual([{ name: "rv-alpha", version: "1.0.0", generation: reopened }]);
    expect(
      (await approvals()).filter(
        (a) =>
          a.target === "rv-alpha" && (a.detail as { generation?: number }).generation === reopened,
      ),
    ).toHaveLength(1);
    expect(desire).toHaveBeenCalledWith("rv-alpha", { declared: false });
  });

  it("names a terminal entry whose only revoked key is the forced full access in --restore", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    const store = k.app.get(ExtensionRevisionGrants);
    const sha512 = first.review.entries.find((e) => e.name === "rv-alpha")?.sha512 as string;
    const rev = { plugin: "rv-alpha", version: "1.0.0", sha512 };
    const full = "execution.full-access:server";
    // the realm first, then the whole grant: a reopen would keep the realm revoked
    await asPlatform("test revokes", async () => {
      await store.revokeKeys(rev, [full], null);
      await store.revoke(rev, null);
    });
    const { service, inputs, review: r } = await review(k);
    expect(r.entries.find((e) => e.name === "rv-alpha")).toMatchObject({
      status: "revoked",
      revocations: { disabledKeys: [full] },
    });
    const gate = await service.gate(r);
    expect(gate.revoked).toEqual([{ name: "rv-alpha", version: "1.0.0", keys: [full] }]);
    expect(gate.command).toMatch(/--restore rv-alpha$/);
    // without --restore no generation that cannot serve is opened
    const count = async () => (await grants()).filter((g) => g.plugin === "rv-alpha").length;
    const before = await count();
    const plain = await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    expect(plain.skipped).toEqual([
      expect.objectContaining({ name: "rv-alpha", reason: expect.stringMatching(/full access/) }),
    ]);
    expect(await count()).toBe(before);
    await asPlatform("test approves", () =>
      service.approve(inputs, r.hash, "cli", { restore: ["rv-alpha"] }),
    );
    expect((await service.gate((await review(k)).review)).missingRequired).toEqual([]);
  });

  it("refuses a restore whose grant moved to another generation since the review", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    const store = k.app.get(ExtensionRevisionGrants);
    const sha512 = first.review.entries.find((e) => e.name === "rv-alpha")?.sha512 as string;
    const rev = { plugin: "rv-alpha", version: "1.0.0", sha512 };
    const full = "execution.full-access:server";
    await asPlatform("test revokes", () => store.revokeKeys(rev, [full], null));
    const { service, inputs, review: r } = await review(k);
    // after the review the operator's view no longer holds: the live generation is replaced
    // with the same revocations (a test stand-in for a concurrent writer the hash cannot see)
    const reviewSpy = vi.spyOn(service, "review");
    reviewSpy.mockImplementationOnce(async () => r);
    const live = await store.live(rev);
    await asPlatform("test replaces", () =>
      k.app.get(TransactionHost).run(() =>
        store.replaceApprovalScope(
          {
            revision: rev,
            purposes: (live?.purposes ?? []).map(({ key, zh, en }) => ({ key, zh, en })),
            realms: live?.realms ?? {},
            reviewHash: live?.reviewHash as string,
            approvalScope: { mode: "all" },
            source: "operator_cli",
            publisher: { evidence: "pin_only" },
            approvedBy: null,
          },
          live as NonNullable<typeof live>,
          undefined,
          { fresh: false },
        ),
      ),
    );
    try {
      await expect(
        asPlatform("test approves", () =>
          service.approve(inputs, r.hash, "cli", { restore: ["rv-alpha"] }),
        ),
      ).rejects.toMatchObject({ code: "stale" });
    } finally {
      reviewSpy.mockRestore();
    }
    expect((await store.live(rev))?.disabledKeys).toEqual([full]);
  });
});

describe("a preseed replacing an automatic grant with a revoked realm", () => {
  it("carries the revocation, so the gate still refuses until the operator restores it", async () => {
    const { k } = await boot({ extensionPermissions: { autoApprove: true } });
    const full = "execution.full-access:server";
    const first = await review(k);
    const alpha = first.review.entries.find((e) => e.name === "rv-alpha");
    await asPlatform("test revokes", () =>
      k.app
        .get(ExtensionRevisionGrants)
        .revokeKeys(
          { plugin: "rv-alpha", version: "1.0.0", sha512: alpha?.sha512 as string },
          [full],
          null,
        ),
    );
    const nodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const { service, inputs, review: r } = await review(k);
      await asPlatform("test approves", () => service.approve(inputs, r.hash, "config"));
      const after = await review(k);
      // the operator's generation carries the revoked realm: granted, not serving
      expect(after.review.entries.find((e) => e.name === "rv-alpha")).toMatchObject({
        status: "granted",
        serving: false,
      });
      const gate = await service.gate(after.review);
      expect(gate.missingRequired).toEqual(["rv-alpha@1.0.0"]);
      expect(gate.command).toMatch(/--restore rv-alpha$/);
      await asPlatform("test approves", () =>
        service.approve(after.inputs, after.review.hash, "cli", { restore: ["rv-alpha"] }),
      );
      expect((await service.gate((await review(k)).review)).missingRequired).toEqual([]);
    } finally {
      process.env.NODE_ENV = nodeEnv;
    }
  });
});

describe("an optional pin whose grant a super admin narrowed", () => {
  it("stays granted: its scope follows its catalog item, not the batch", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    const before = (await review(k)).review.hash;
    await sql`UPDATE capybara.extension_revision_grants SET approval_scope = 'named'
      WHERE plugin = 'rv-beta'`.execute(k.app.get(KernelDb).db);
    const { review: r } = await review(k);
    expect(r.entries.find((e) => e.name === "rv-beta")).toMatchObject({ status: "granted" });
    expect(r.entries.find((e) => e.name === "rv-beta")?.replaces).toBeUndefined();
    expect(r.hash).toBe(before);
  });
});

describe("a required pin whose grant covers a narrower scope", () => {
  it("counts an optional grant as every org: a required pin serves every org anyway", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    await sql`UPDATE capybara.extension_revision_grants SET approval_scope = 'optional'
      WHERE plugin = 'rv-alpha'`.execute(k.app.get(KernelDb).db);
    const { service, review: r } = await review(k);
    expect(r.entries.find((e) => e.name === "rv-alpha")).toMatchObject({ status: "granted" });
    expect(r.entries.find((e) => e.name === "rv-alpha")?.replaces).toBeUndefined();
    expect((await service.gate(r)).missingRequired).toEqual([]);
  });

  it("warns at start only while a live grant needs the operator's replacement", async () => {
    const { k, logs } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    const replacing = () =>
      logs.filter((l) => String(l.msg).startsWith("bootstrap review: live grants no longer cover"));
    const start = () =>
      asPlatform("test starts", () =>
        first.service.atStart({ manifest: fx.manifest, dir: fx.dir, declared: false }),
      );
    await start();
    expect(replacing()).toEqual([]);
    await sql`UPDATE capybara.extension_revision_grants SET approval_scope = 'named'
      WHERE plugin = 'rv-alpha'`.execute(k.app.get(KernelDb).db);
    await start();
    expect(replacing()).toHaveLength(1);
  });

  it("is reviewed again for every org when named; only the CLI review replaces it", async () => {
    const { k, logs } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    // a grant made for named orgs while the plugin was optional, before it became required
    await sql`UPDATE capybara.extension_revision_grants SET approval_scope = 'named'
      WHERE plugin = 'rv-alpha'`.execute(k.app.get(KernelDb).db);
    const { service, inputs, review: r } = await review(k);
    // the start says so with the command (a preseed never replaces it)
    await asPlatform("test starts", () =>
      service.atStart({ manifest: fx.manifest, dir: fx.dir, declared: false }),
    );
    expect(
      logs.find((l) => String(l.msg).startsWith("bootstrap review: live grants no longer cover")),
    ).toMatchObject({
      revisions: ["rv-alpha@1.0.0 (scope)"],
      command: `capybara bootstrap approve --review-hash ${r.hash}`,
    });
    expect(r.entries.find((e) => e.name === "rv-alpha")).toMatchObject({
      status: "approvable",
      replaces: 1,
    });
    expect((await service.gate(r)).missingRequired).toEqual(["rv-alpha@1.0.0"]);
    const done = await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    expect(done.granted).toEqual([{ name: "rv-alpha", version: "1.0.0", generation: 2 }]);
    expect(
      (await grants()).filter((g) => g.plugin === "rv-alpha" && g.state === "approved"),
    ).toMatchObject([{ approval_scope: "all" }]);
  });
});

describe("a grant that never reviewed what this host forces now", () => {
  it("is approvable again; only the operator's CLI review replaces it, never a preseed", async () => {
    const { k } = await boot();
    const first = await review(k);
    await asPlatform("test approves", () =>
      first.service.approve(first.inputs, first.review.hash, "cli"),
    );
    // the grant was reviewed on a host with isolation: no server full access in it
    const full = "execution.full-access:server";
    await sql`UPDATE capybara.extension_revision_grants
      SET keys = keys - ${full}::text, realms = '{}'::jsonb,
        purposes = (SELECT coalesce(jsonb_agg(p), '[]'::jsonb) FROM jsonb_array_elements(purposes) p
          WHERE p ->> 'key' <> ${full})
      WHERE plugin = 'rv-alpha'`.execute(k.app.get(KernelDb).db);
    const { service, inputs, review: r } = await review(k);
    const alpha = r.entries.find((e) => e.name === "rv-alpha");
    expect(alpha).toMatchObject({ status: "approvable", replaces: 1 });
    expect((await service.gate(r)).missingRequired).toEqual(["rv-alpha@1.0.0"]);
    // a preseed (operator config) never replaces a live grant
    const preseed = await asPlatform("test approves", () =>
      service.approve(inputs, r.hash, "config"),
    );
    expect(preseed.granted).toEqual([]);
    expect(preseed.skipped.map((x) => x.name)).toContain("rv-alpha");
    // the operator's CLI review does: the next generation
    const cli = await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    expect(cli.granted).toEqual([{ name: "rv-alpha", version: "1.0.0", generation: 2 }]);
    expect((await service.gate((await review(k)).review)).missingRequired).toEqual([]);
  });
});

describe("revocation, offline archives and config-declared extensions", () => {
  it("makes a hash taken before a revocation stale; only a new CLI review reopens it", async () => {
    const { k } = await boot();
    const { service, inputs, review: r } = await review(k);
    await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    const alpha = (await review(k)).review.entries.find((e) => e.name === "rv-alpha");
    await asPlatform("test revokes", () =>
      k.app
        .get(ExtensionRevisionGrants)
        .revoke({ plugin: "rv-alpha", version: "1.0.0", sha512: alpha?.sha512 as string }, null),
    );
    await expect(
      asPlatform("test approves", () => service.approve(inputs, r.hash, "cli")),
    ).rejects.toSatisfy((e) => e instanceof BootstrapReviewError && e.code === "stale");
    const after = await review(k);
    expect(after.review.entries.find((e) => e.name === "rv-alpha")?.status).toBe("revoked");
    // a preseed of the new hash never revives it
    const preseed = await asPlatform("test approves", () =>
      service.approve(after.inputs, after.review.hash, "config"),
    );
    expect(preseed.granted).toEqual([]);
    expect(preseed.skipped.map((x) => [x.name, x.reason])).toEqual([
      ["rv-alpha", expect.stringMatching(/only `capybara bootstrap approve --review-hash`/)],
    ]);
    // the operator's review of the new hash does: a new generation
    const cli = await asPlatform("test approves", () =>
      service.approve(after.inputs, after.review.hash, "cli"),
    );
    expect(cli.granted).toEqual([{ name: "rv-alpha", version: "1.0.0", generation: 2 }]);
  });

  it("binds an upgraded pin to the earlier grant: the fresh-deployment preseed does not match", async () => {
    const { k } = await boot();
    const { service, inputs, review: r } = await review(k);
    await asPlatform("test approves", () => service.approve(inputs, r.hash, "cli"));
    const next = await bootstrapFixture([
      {
        bytes: await pluginTgz({ manifest: { name: "rv-alpha", version: "1.1.0" }, extension: {} }),
        required: true,
      },
    ]);
    try {
      const upgraded = await asPlatform("test reviews", async () => {
        const nextInputs = await service.collect({
          manifest: next.manifest,
          dir: next.dir,
          network: false,
          declared: false,
        });
        return { inputs: nextInputs, review: await service.review(nextInputs) };
      });
      const [alpha] = upgraded.review.entries;
      // the install was never promoted: the earlier grant is found by the plugin's grants
      expect(alpha?.display?.previous?.revision.version).toBe("1.0.0");
      expect(upgraded.review.hash).not.toBe(
        freshBootstrapReview(upgraded.inputs, upgraded.review.host).hash,
      );
    } finally {
      await next.cleanup();
    }
  });

  it("reads a pin from the offline directory, and refuses to approve an incomplete review", async () => {
    const { k } = await boot();
    const other = await bootstrapFixture([
      {
        bytes: await pluginTgz({ manifest: { name: "rv-gamma", version: "1.0.0" }, extension: {} }),
        required: true,
      },
    ]);
    try {
      const service = k.app.get(BootstrapReviewService);
      const offline = await asPlatform("test reviews", async () => {
        const inputs = await service.collect({
          manifest: other.manifest,
          dir: other.dir,
          network: false,
          declared: false,
        });
        return { inputs, review: await service.review(inputs) };
      });
      expect(offline.review.entries.map((e) => [e.name, e.status])).toEqual([
        ["rv-gamma", "approvable"],
      ]);
      const missing = await asPlatform("test reviews", async () => {
        const inputs = await service.collect({
          manifest: other.manifest,
          network: false,
          declared: false,
        });
        return { inputs, review: await service.review(inputs) };
      });
      expect(missing.review.complete).toBe(false);
      expect(missing.review.hash).not.toBe(offline.review.hash);
      expect((await service.gate(missing.review)).command).toBe("capybara bootstrap review");
      await expect(
        asPlatform("test approves", () =>
          service.approve(missing.inputs, missing.review.hash, "cli"),
        ),
      ).rejects.toSatisfy((e) => e instanceof BootstrapReviewError && e.code === "incomplete");
    } finally {
      await other.cleanup();
    }
  });

  it("reviews a config-declared archive by its sha512 and gates it like a required revision", async () => {
    const { k } = await boot();
    const tgz = await pluginTgz({
      manifest: { name: "rv-declared", version: "2.0.0" },
      extension: {},
    });
    const archive = join(extensionsDir, "rv-declared-2.0.0.tgz");
    await writeFile(archive, tgz);
    const real = k.app.get(KernelConfigService);
    let extraSpecs: string[] = [];
    const service = new BootstrapReviewService(
      k.app.get(KernelDb),
      k.app.get(TransactionHost),
      k.app.get(XactLock),
      k.app.get(ExtensionRevisionGrants),
      k.app.get(ExtensionRevisionApprovals),
      k.app.get(ExtensionBlobs),
      {
        get: () => ({ ...real.get(), extensions: [archive, ...extraSpecs] }),
      } as unknown as KernelConfigService,
      createLogger("error"),
    );
    const run = () =>
      asPlatform("test reviews", async () => {
        const inputs = await service.collect({ network: false, declared: true });
        return { inputs, review: await service.review(inputs) };
      });
    const before = await run();
    expect(before.review.entries).toMatchObject([
      {
        name: "rv-declared",
        version: "2.0.0",
        origin: "config",
        scope: "all",
        status: "approvable",
        sha512: createHash("sha512").update(tgz).digest("hex"),
      },
    ]);
    expect((await service.gate(before.review)).missingRequired).toContain("rv-declared@2.0.0");
    await asPlatform("test approves", () =>
      service.approve(before.inputs, before.review.hash, "cli"),
    );
    const after = await run();
    expect(after.review.entries[0]?.status).toBe("granted");
    expect((await service.gate(after.review)).missingRequired).not.toContain("rv-declared@2.0.0");
    // an archive that cannot be read stays in the batch: the review is incomplete and gated
    const missing = join(extensionsDir, "missing-1.0.0.tgz");
    extraSpecs = [missing];
    const broken = await run();
    expect(broken.review.complete).toBe(false);
    expect(broken.review.entries[1]).toMatchObject({
      name: missing,
      origin: "config",
      status: "unavailable",
    });
    const gate = await service.gate(broken.review);
    expect(gate.missingRequired).toContain(`${missing}@?`);
    expect(gate.command).toBe("capybara bootstrap review");
  });
});
