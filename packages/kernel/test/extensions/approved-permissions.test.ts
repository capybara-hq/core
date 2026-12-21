import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  admittedApprovalCovers,
  deployedPluginsDeclaringHook,
  everApprovedDataCapability,
  everGrantedPluginNames,
  knownPluginsApprovedForHook,
  revisionKey,
  revisionsLiveReplicasServe,
  servingKeysOf,
} from "../../src/extensions/approved-permissions.js";
import { buildPermissionSet } from "../../src/extensions/permission-set.js";
import {
  readGrantSurfacesByLeaseKey,
  revisionLeaseKey,
} from "../../src/extensions/revocation-leases.js";
import { truncateTables } from "../helpers/db.js";
import { replicaStatusFor } from "../helpers/extensions.js";

/**
 * The approval seam's "deployed revision" binds a replica to the grant of exactly the revision it
 * serves (`extension_replica_status.serving_sha512`, migration 0244): during a rolling upgrade, or
 * after a package of the same version was imported again, a replica still running the older
 * package never borrows the newer package's grant.
 */

let pgc: TestContainer;
// biome-ignore lint/suspicious/noExplicitAny: the pool has no schema types
let pool: Kysely<any>;
let db: KernelSchemaDb;

const hex = (seed: string, algorithm: "sha256" | "sha512") =>
  createHash(algorithm).update(seed).digest("hex");
const HOOK = "usage.report";
const PLUGIN = "same-version";
const OLD = { sha256: hex("old", "sha256"), sha512: hex("old", "sha512") };
const NEW = { sha256: hex("new", "sha256"), sha512: hex("new", "sha512") };

/** A stored package of PLUGIN 1.0.0. */
async function storePackage(p: { sha256: string; sha512: string }): Promise<void> {
  await db
    .insertInto("extension_packages")
    .values({
      sha256: p.sha256,
      sha512: p.sha512,
      name: PLUGIN,
      package_name: `@test/${PLUGIN}`,
      version: "1.0.0",
      size: 1,
      section: JSON.stringify({}),
      blob_store: "pg",
      source: "file",
      source_ref: "test",
    })
    .execute();
}

/** A live grant of PLUGIN 1.0.0 with digest `sha512` that serves the hook. */
async function grant(sha512: string): Promise<void> {
  const key = `permissions.hooks:${HOOK}`;
  await sql`
    INSERT INTO capybara.extension_revision_grants
      (plugin, version, sha512, generation, keys, purposes, purposes_digest, review_hash,
       approval_scope, source, authority, publisher_evidence)
    VALUES (${PLUGIN}, '1.0.0', ${sha512}, 1, ${JSON.stringify([key])}::jsonb,
      ${JSON.stringify([{ key, zh: "观察", en: "Observes" }])}::jsonb, ${"0".repeat(64)}, 'h',
      'all', 'review', 'super_admin', 'none')
  `.execute(pool);
}

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  pool = createDb(pgc.url, 3);
  db = kernelDb(pool);
});

afterAll(async () => {
  await pool?.destroy();
  await pgc?.stop();
});

beforeEach(async () => {
  await truncateTables(
    pool,
    "capybara.extension_revision_grant_orgs, capybara.extension_revision_grants, capybara.extension_replica_status, capybara.extension_installs, capybara.extension_packages",
  );
});

describe("a replica's deployed revision", () => {
  it("an install: a replica serving the older package of the same version borrows nothing", async () => {
    await storePackage(OLD);
    await storePackage(NEW);
    // only the newly imported package (same version) has a grant
    await grant(NEW.sha512);
    const status = replicaStatusFor(pool, "replica-old");
    await status.write({
      plugin: PLUGIN,
      version: "1.0.0",
      sha256: OLD.sha256,
      source: "install",
      state: "loaded",
      reason: null,
      detail: null,
      servingSha256: OLD.sha256,
    });
    // the status write records the served revision's digest from its package
    expect(
      await db
        .selectFrom("extension_replica_status")
        .select("serving_sha512")
        .where("replica_id", "=", "replica-old")
        .executeTakeFirstOrThrow(),
    ).toEqual({ serving_sha512: OLD.sha512 });
    expect(await deployedPluginsDeclaringHook(db, HOOK)).toEqual([]);
    // a replica that serves the new package is the new revision deployed
    await replicaStatusFor(pool, "replica-new").write({
      plugin: PLUGIN,
      version: "1.0.0",
      sha256: NEW.sha256,
      source: "install",
      state: "loaded",
      reason: null,
      detail: null,
      servingSha256: NEW.sha256,
    });
    expect(await deployedPluginsDeclaringHook(db, HOOK)).toEqual([PLUGIN]);
  });

  it("a config-declared extension: matched by the revision digest it serves, not its version", async () => {
    await grant(NEW.sha512);
    const status = replicaStatusFor(pool, "replica-config");
    const write = (servingSha512: string | null, state: "loaded" | "unloaded" = "loaded") =>
      status.write({
        plugin: PLUGIN,
        version: "1.0.0",
        sha256: null,
        source: "config",
        state,
        reason: null,
        detail: null,
        servingSha512,
      });
    await write(OLD.sha512);
    expect(await deployedPluginsDeclaringHook(db, HOOK)).toEqual([]);
    await write(NEW.sha512);
    expect(await deployedPluginsDeclaringHook(db, HOOK)).toEqual([PLUGIN]);
    await write(NEW.sha512, "unloaded");
    expect(await deployedPluginsDeclaringHook(db, HOOK)).toEqual([]);
  });
});

describe("an invocation's admission (the isolated broker)", () => {
  // the hook the grant reviewed: a key that needs approval
  const required = buildPermissionSet({
    provides: [],
    config: { deployment: [] },
    tables: [],
    permissions: { hooks: [HOOK] },
  });

  it("a config-declared revision is admitted only under its own grant, never another revision's", async () => {
    await grant(NEW.sha512);
    const admitted = (sha512: string | undefined) =>
      admittedApprovalCovers(
        db,
        {
          plugin: PLUGIN,
          installedSha: undefined,
          ...(sha512 !== undefined && { revision: { version: "1.0.0", sha512 } }),
          orgId: undefined,
        },
        required,
      );
    expect(await admitted(NEW.sha512)).toBe(true);
    // the operator swapped the declared archive: the old grant admits nothing for it
    expect(await admitted(OLD.sha512)).toBe(false);
    // no revision at all: fail closed
    expect(await admitted(undefined)).toBe(false);
  });

  it("a partially revoked grant still admits the invocation: the lease refuses the revoked key", async () => {
    await grant(NEW.sha512);
    await sql`UPDATE capybara.extension_revision_grants SET state = 'partially_revoked',
      disabled_keys = keys WHERE sha512 = ${NEW.sha512}`.execute(pool);
    expect(
      await admittedApprovalCovers(
        db,
        {
          plugin: PLUGIN,
          installedSha: undefined,
          revision: { version: "1.0.0", sha512: NEW.sha512 },
          orgId: undefined,
        },
        required,
      ),
    ).toBe(true);
  });
});

describe("the grant read's key test (#2308)", () => {
  const GRANTED = [[], ["a"], ["a", "b"]];
  const REQUIRED = [[], ["a"], ["b"], ["a", "b"], ["a", "b", "c"], ["c"]];

  it("one `?&` over the required keys decides exactly as one `?` per key, ANDed", async () => {
    for (const granted of GRANTED) {
      for (const required of REQUIRED) {
        const keys = sql`${JSON.stringify(granted)}::jsonb`;
        const perKey = required.length
          ? sql.join(
              required.map((key) => sql`${keys} ? ${key}::text`),
              sql` and `,
            )
          : sql`true`;
        const { rows } = await sql<{ old: boolean; now: boolean }>`
          select (${perKey}) as old, (${keys} ?& ${required}::text[]) as now
        `.execute(pool);
        expect(rows[0], `${granted} vs ${required}`).toEqual({
          old: required.every((key) => granted.includes(key)),
          now: required.every((key) => granted.includes(key)),
        });
      }
    }
  });

  it("admits an invocation only when the grant holds every required key", async () => {
    type Hook = "usage.report" | "model.request" | "tool.preExecute";
    const keys = ["usage.report", "model.request"].map((hook) => `permissions.hooks:${hook}`);
    await sql`
      INSERT INTO capybara.extension_revision_grants
        (plugin, version, sha512, generation, keys, purposes, purposes_digest, review_hash,
         approval_scope, source, authority, publisher_evidence)
      VALUES (${PLUGIN}, '1.0.0', ${NEW.sha512}, 1, ${JSON.stringify(keys)}::jsonb, '[]'::jsonb,
        ${"0".repeat(64)}, 'h', 'all', 'review', 'super_admin', 'none')
    `.execute(pool);
    const admitted = (hooks: Hook[]) =>
      admittedApprovalCovers(
        db,
        {
          plugin: PLUGIN,
          installedSha: undefined,
          revision: { version: "1.0.0", sha512: NEW.sha512 },
          orgId: undefined,
        },
        buildPermissionSet({
          provides: [],
          config: { deployment: [] },
          tables: [],
          permissions: { hooks },
        }),
      );
    expect(await admitted([])).toBe(true);
    expect(await admitted(["usage.report"])).toBe(true);
    expect(await admitted(["usage.report", "model.request"])).toBe(true);
    expect(await admitted(["usage.report", "model.request", "tool.preExecute"])).toBe(false);
    expect(await admitted(["tool.preExecute"])).toBe(false);
  });
});

describe("deployed revisions and history", () => {
  const serve = (replica: string, sha512: string) =>
    replicaStatusFor(pool, replica).write({
      plugin: PLUGIN,
      version: "1.0.0",
      sha256: null,
      source: "config",
      state: "loaded",
      reason: null,
      detail: null,
      servingSha512: sha512,
    });

  it("a crashed replica's rows stop counting once its heartbeat is stale", async () => {
    await grant(NEW.sha512);
    await serve("crashed", NEW.sha512);
    expect(await deployedPluginsDeclaringHook(db, HOOK)).toEqual([PLUGIN]);
    expect(await knownPluginsApprovedForHook(db, HOOK)).toEqual(new Set([PLUGIN]));
    await sql`UPDATE capybara.extension_replica_status SET heartbeat_at = now() - interval '1 hour'`.execute(
      pool,
    );
    expect(await deployedPluginsDeclaringHook(db, HOOK)).toEqual([]);
    expect(await knownPluginsApprovedForHook(db, HOOK)).toEqual(new Set());
  });

  it("an older revision's grant does not make the deployed revision serve a hook", async () => {
    // the old revision's grant has the hook; the deployed one has none
    await grant(OLD.sha512);
    await sql`INSERT INTO capybara.extension_revision_grants
      (plugin, version, sha512, generation, keys, purposes, purposes_digest, review_hash,
       approval_scope, source, authority, publisher_evidence)
      VALUES (${PLUGIN}, '1.0.0', ${NEW.sha512}, 1, '[]', '[]', ${"0".repeat(64)}, 'h2', 'all',
        'review', 'super_admin', 'none')`.execute(pool);
    await serve("current", NEW.sha512);
    expect(await knownPluginsApprovedForHook(db, HOOK)).toEqual(new Set());
  });

  it("keys each revision on its own and lists what live replicas serve", async () => {
    await grant(OLD.sha512);
    await grant(NEW.sha512);
    await serve("old-replica", OLD.sha512);
    const revisions = [
      { plugin: PLUGIN, version: "1.0.0", sha512: OLD.sha512 },
      { plugin: PLUGIN, version: "1.0.0", sha512: NEW.sha512 },
    ];
    const keys = await servingKeysOf(db, revisions);
    expect(revisions.map((r) => keys.has(revisionKey(r)))).toEqual([true, true]);
    expect(await revisionsLiveReplicasServe(db)).toEqual([revisions[0]]);
  });

  it.each([
    "permissions.net.privateendpoints:object-store",
    "permissions.net.deviceengine:docker",
    "permissions.net.removed:legacy",
  ])("counts withdrawn %s as data capability history", async (key) => {
    await grant(OLD.sha512);
    await sql`UPDATE capybara.extension_revision_grants SET state = 'revoked',
      disabled_keys = keys WHERE sha512 = ${OLD.sha512}`.execute(pool);
    expect(await everGrantedPluginNames(db)).toEqual([PLUGIN]);

    await sql`INSERT INTO capybara.extension_revision_grants
      (plugin, version, sha512, generation, keys, purposes, purposes_digest, review_hash,
       approval_scope, source, authority, publisher_evidence, state, disabled_keys)
      VALUES ('pe', '1.0.0', ${NEW.sha512}, 1, ${JSON.stringify([key])}::jsonb,
        ${JSON.stringify([{ key, zh: "存储", en: "Storage" }])}::jsonb, ${"0".repeat(64)}, 'h',
        'all', 'review', 'super_admin', 'none', 'revoked', ${JSON.stringify([key])}::jsonb)`.execute(
      pool,
    );
    expect(await everApprovedDataCapability(db)).toBe(true);
  });
});

describe("lease keys", () => {
  it("resolves a config-declared revision's key from its grant, with no stored package", async () => {
    await grant(NEW.sha512);
    await sql`UPDATE capybara.extension_revision_grants SET state = 'partially_revoked',
      disabled_keys = keys WHERE sha512 = ${NEW.sha512}`.execute(pool);
    const key = revisionLeaseKey(PLUGIN, { version: "1.0.0", sha512: NEW.sha512 });
    const other = revisionLeaseKey(PLUGIN, { version: "1.0.0", sha512: OLD.sha512 });
    const surfaces = await readGrantSurfacesByLeaseKey(db, [key, other]);
    expect(surfaces.get(key)).toMatchObject({
      state: "partially_revoked",
      disabledKeys: [`permissions.hooks:${HOOK}`],
    });
    // another revision of the plugin resolves nothing (its lease refuses revocable keys)
    expect(surfaces.has(other)).toBe(false);
  });
});
