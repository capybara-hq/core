import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFreshDatabase, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { Client } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { ProfileStore } from "../../src/extensions/deployment-profile.js";
import { PluginInstallLock } from "../../src/extensions/locks.js";
import { ensureMigrated } from "../../src/extensions/migrate-lock.js";
import { lockRevocationGeneration } from "../../src/extensions/permissions.service.js";
import { ExtensionRevisionGrants } from "../../src/extensions/revision-grants.js";
import {
  CleanupFenceError,
  CleanupReservation,
  StorageCleanupPolicy,
} from "../../src/extensions/storage-cleanup-policy.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";
import { delivery, replica, windows } from "../helpers/multipart-delivery.js";
import {
  config,
  gate,
  host,
  key,
  fixture as loopback,
  valid,
} from "../helpers/multipart-loopback.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
beforeAll(async () => {
  pg = await startTestPostgres();
});
afterAll(async () => {
  await pg?.stop();
});
const revision = { plugin: "object-store-s3", version: "1.0.0", sha512: "a".repeat(128) };
const sha256 = "b".repeat(64);
const tree = "c".repeat(64);
const aliasKey = "permissions.net.privateendpoints:object-store";

async function fixture(upgrade = false, extraKey = false) {
  const resources = new AsyncDisposableStack();
  try {
    const fresh = await createFreshDatabase(pg.url);
    resources.defer(() => fresh.drop());
    if (upgrade) {
      const dir = await mkdtemp(join(tmpdir(), "storage-upgrade-"));
      resources.defer(() => rm(dir, { recursive: true, force: true }));
      for (const name of await readdir(KERNEL_MIGRATIONS_DIR)) {
        if (/^\d{4}_.*\.sql$/.test(name) && name < "0309")
          await copyFile(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name));
      }
      await migrate(fresh.url, { schema: "capybara", dir });
    }
    const options = { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR };
    const { applied } = await migrate(fresh.url, options);
    if (upgrade) {
      expect(applied[0]).toBe("0309_personal_storage_cleanup.sql");
      expect((await migrate(fresh.url, options)).applied).toEqual([]);
    }
    const db = createDb(fresh.url, 4);
    resources.defer(() => db.destroy());
    const { db: kdb, txHost, xactLock } = databaseHandles(db, createLogger("error"));
    const grants = new ExtensionRevisionGrants(kdb, txHost, NO_OUTBOX);
    const installLock = new PluginInstallLock(xactLock, txHost);
    const store = new StorageCleanupPolicy(kdb, txHost, installLock);
    const addGrant = (personal = true) =>
      grants.record({
        revision,
        personalStorage: personal ? tree : undefined,
        purposes: [
          { key: aliasKey, zh: "存储", en: "Store" },
          ...(extraKey ? [{ key: "permissions.kv", zh: "键值", en: "Key-value" }] : []),
        ],
        realms: {},
        reviewHash: "test",
        approvalScope: { mode: "all" },
        source: "operator_cli",
        publisher: { evidence: "none" },
        approvedBy: null,
      });
    const binding = {
      deployment: randomUUID(),
      profile_generation: "1",
      batch: "batch",
      version: revision.version,
      sha512: revision.sha512,
      sha256,
      tree_digest: tree,
      grant_generation: 1,
      alias: "object-store",
      policy_digest: tree,
      key_id: "test",
      credential_tag: tree,
    };
    const incarnation = randomUUID();
    await addGrant();
    await sql`insert into capybara.extension_profile(profile,batch) values ('personal_storage:test','batch')`.execute(
      db,
    );
    await sql`insert into capybara.extension_profile_leases values(${incarnation},1,clock_timestamp()+interval '1 hour')`.execute(
      db,
    );
    await sql`insert into capybara.extension_packages(sha256,sha512,name,package_name,version,size,section,blob_store,source,source_ref)
 values(${sha256},${revision.sha512},'object-store-s3','@capybara-hq/plugin-object-store-s3','1.0.0',1,'{}','pg','bootstrap','test')`.execute(
      db,
    );
    const policy = () =>
      kdb.db.selectFrom("extension_storage_cleanup_policy").selectAll().executeTakeFirstOrThrow();
    const approve = (epoch?: string) => txHost.run(() => store.approve(binding, epoch));
    const migrateStore = (digest = sha256) =>
      ensureMigrated(
        {
          db: kdb.db,
          dbUrl: fresh.url,
          extensionDb: () => {
            throw new Error("Unexpected migration login");
          },
          bus: { publish: async () => {} },
        },
        revision.plugin,
        digest,
        undefined,
      );
    const install = async (source = "bootstrap", migrateNow = true) => {
      await sql`insert into capybara.extension_installs(name,sha256,version,source,desired_state) values ('object-store-s3',${sha256},'1.0.0',${source},'disabled')`.execute(
        db,
      );
      await sql`update capybara.extension_installs set approved_version='1.0.0',approved_sha512=${revision.sha512},approved_generation=1 where name='object-store-s3'`.execute(
        db,
      );
      await sql`update capybara.extension_installs set desired_state='enabled',enabled_at=clock_timestamp() where name='object-store-s3'`.execute(
        db,
      );
      await sql`update capybara.extension_installs set required=true where name='object-store-s3'`.execute(
        db,
      );
      if (migrateNow) expect(await migrateStore()).toBe("migrated");
    };
    const live = async () => {
      await install();
      const p = await approve();
      return { ...p, incarnation };
    };
    return {
      db,
      store,
      installLock,
      kdb,
      txHost,
      grants,
      approve,
      addGrant,
      policy,
      install,
      migrateStore,
      live,
      binding,
      incarnation,
      url: fresh.url,
      [Symbol.asyncDispose]: () => resources.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

it("requires the observed personal generation even after a generic reopen", async () => {
  await using f = await fixture();
  const check = (generation?: number) =>
    f.txHost.run(() => lockRevocationGeneration(f.kdb, f.installLock, revision, generation, false));
  const stale = { code: "extension.permission_review_stale", status: 409 };
  await expect(check()).rejects.toMatchObject(stale);
  await expect(check(1)).resolves.toBeUndefined();
  await f.grants.revoke(revision, null);
  await expect(check(1)).rejects.toMatchObject(stale);
  await f.addGrant(false);
  expect((await f.grants.live(revision))?.personalStorage).toBeUndefined();
  await expect(check()).rejects.toMatchObject(stale);
  await expect(check(1)).rejects.toMatchObject(stale);
  await expect(check(2)).resolves.toBeUndefined();
  expect(await f.grants.live(revision)).toMatchObject({ state: "approved", generation: 2 });
});

it("upgrades 0308 twice, admits only after first promotion and spends a pre-existing reservation once", async () => {
  await using f = await fixture(true);
  expect(await orgCatalogDrift(f.kdb.db)).toBeUndefined();
  expect(await f.store.current()).toBeUndefined();
  const pending = await f.approve();
  expect(pending.state).toBe("pending");
  await expect(f.store.reserve({ ...pending, incarnation: f.incarnation }, 60000)).rejects.toThrow(
    CleanupFenceError,
  );
  await f.install();
  const p = await f.policy();
  expect(p.state).toBe("enabled");
  const proof = { ...p, incarnation: f.incarnation };
  const attempt = await f.store.reserve(proof, 60000);
  await attempt.create();
  await f.grants.revoke(revision, null);
  await expect(attempt.create()).rejects.toThrow(CleanupFenceError);
  expect(await f.policy()).toMatchObject({ state: "whole", epoch: p.epoch });
  await expect(f.store.reserve(proof, 60000)).rejects.toThrow(CleanupFenceError);
  await attempt.check();
  const claims = await Promise.allSettled([attempt.claim(), attempt.claim()]);
  expect(claims.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(
    (
      await f.kdb.db
        .selectFrom("extension_storage_cleanup_attempts")
        .selectAll()
        .executeTakeFirstOrThrow()
    ).spent,
  ).toBe(true);
  await f.addGrant();
  expect((await f.policy()).state).toBe("disabled");
  await expect(attempt.check()).rejects.toThrow(CleanupFenceError);
  await attempt.finish();
  expect(await f.store.drain(p.epoch)).toBe("drained");
});

it.each(["withdraw", "wrong source"] as const)(
  "cannot recover first-install consent after %s",
  async (cause) => {
    await using f = await fixture();
    const p = await f.approve();
    if (cause === "withdraw") await f.txHost.run(() => f.store.withdraw(p));
    await f.install(cause === "withdraw" ? "bootstrap" : "file");
    expect((await f.policy()).state).toBe("disabled");
    await expect(f.approve()).rejects.toThrow(CleanupFenceError);
  },
);

it("withdraws the exact historical binding after whole revocation without consulting a live grant", async () => {
  await using f = await fixture();
  const p = await f.live();
  const attempt = await f.store.reserve(p, 1);
  await f.grants.revoke(revision, null);
  const whole = await f.policy();
  expect(whole).toMatchObject({ state: "whole", epoch: p.epoch });
  // The generation is unchanged. A request formed before whole withdrawal
  // must still fail until the operator observes the historical binding.
  await expect(f.txHost.run(() => f.store.withdraw(p))).rejects.toThrow(CleanupFenceError);
  for (const stale of [
    { ...whole, grant_generation: 2 },
    { ...whole, epoch: "4" },
    { ...whole, alias: "other" },
  ])
    await expect(f.txHost.run(() => f.store.withdraw(stale))).rejects.toThrow(CleanupFenceError);
  await attempt.check();
  await expect(
    f.txHost.run(async () => {
      await f.store.withdraw(whole);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  await attempt.check();
  expect(await f.txHost.run(() => f.store.withdraw(whole))).toMatchObject({
    epoch: "2",
    drain: "pending",
  });
  await expect(f.txHost.run(() => f.store.withdraw(whole))).rejects.toThrow(CleanupFenceError);
  await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
  await attempt.finish();
});

it.each(["unmarked", "last key", "reopen", "restore", "pointer", "credential"] as const)(
  "fences %s even across same-transaction changes",
  async (kind) => {
    await using f = await fixture();
    const p = await f.live();
    const attempt = await f.store.reserve(p, 60000);
    await f.txHost.run(async () => {
      const db = f.kdb.db;
      switch (kind) {
        case "unmarked":
          await sql`update capybara.extension_revision_grants set state='revoked'`.execute(db);
          break;
        case "last key":
          await f.grants.revokeKeys(revision, [aliasKey], null);
          break;
        case "reopen":
          await f.grants.revoke(revision, null);
          await f.addGrant();
          break;
        case "restore": {
          const row = await f.grants.revokeKeys(revision, [aliasKey], null);
          await f.grants.restoreKeys(revision, [aliasKey], null, {
            generation: 1,
            disabledKeys: row.disabledKeys,
          });
          break;
        }
        case "pointer":
          await sql`update capybara.extension_installs set approved_version=null,approved_sha512=null,approved_generation=null`.execute(
            db,
          );
          await sql`update capybara.extension_installs set approved_version='1.0.0',approved_sha512=${revision.sha512},approved_generation=1`.execute(
            db,
          );
          break;
        case "credential":
          await sql`insert into capybara.extension_deployment_configs(plugin) values ('object-store-s3')`.execute(
            db,
          );
          await sql`delete from capybara.extension_deployment_configs where plugin='object-store-s3'`.execute(
            db,
          );
          break;
      }
    });
    expect(await f.policy()).toMatchObject({
      state: "disabled",
      epoch: "2",
      credential_generation: kind === "credential" ? "2" : "1",
    });
    await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
    expect(
      (await sql`select * from capybara.extension_storage_cleanup_changes`.execute(f.db)).rows,
    ).toEqual([]);
  },
);

it("expires attempts, preserves unknown drain evidence and denies stale approvals and overflow", async () => {
  await using f = await fixture();
  const p = await f.live();
  const attempt = await f.store.reserve(p, 10);
  await sql`update capybara.extension_storage_cleanup_attempts set expires_at=clock_timestamp()`.execute(
    f.db,
  );
  await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
  await (await f.store.reserve(p, 60000)).finish();
  expect(await f.store.drain(p.epoch)).toBe("unknown");
  await f.txHost.run(() => f.store.withdraw(p));
  await expect(f.approve(p.epoch)).rejects.toThrow(CleanupFenceError);
  expect((await f.approve("2")).epoch).toBe("3");
  await expect(f.store.reserve(p, 1)).rejects.toThrow(CleanupFenceError);
  await expect(
    sql`delete from capybara.extension_storage_cleanup_policy`.execute(f.db),
  ).rejects.toThrow(/reset/);
  await sql`update capybara.extension_storage_cleanup_policy set epoch=9223372036854775807`.execute(
    f.db,
  );
  await expect(f.approve("9223372036854775807")).rejects.toThrow(/out of range/);
});

it("burns an ambiguous claim even if its observed commit fails", async () => {
  const verify = vi.fn(async () => {
    throw new Error("lost commit acknowledgement");
  });
  const handle = new CleanupReservation(verify, async () => {});
  await expect(handle.claim()).rejects.toThrow("lost commit");
  await expect(handle.claim()).rejects.toThrow(CleanupFenceError);
  expect(verify).toHaveBeenCalledTimes(1);
});

it.each([
  "explicit first",
  "explicit second",
  "both deferred",
  "reverse deferred",
  "natural A",
  "natural B",
  "rollback A",
  "rollback B",
] as const)(
  "locks the global grant epoch before cleanup policy across tables (%s)",
  async (mode) => {
    await using f = await fixture();
    await f.grants.record({
      revision: { ...revision, version: "2.0.0" },
      personalStorage: tree,
      purposes: [{ key: aliasKey, zh: "存储", en: "Store" }],
      realms: {},
      reviewHash: "another",
      approvalScope: { mode: "all" },
      source: "operator_cli",
      publisher: { evidence: "none" },
      approvedBy: null,
    });
    const p = await f.live();
    const attempt = await f.store.reserve(p, 60000);
    const a = new Client({ connectionString: f.url });
    const b = new Client({ connectionString: f.url });
    const epoch = async () =>
      BigInt(
        (
          await sql<{ epoch: string }>`select epoch from capybara.extension_grant_epoch`.execute(
            f.db,
          )
        ).rows[0]?.epoch ?? "0",
      );
    const initial = await epoch();
    try {
      await a.connect();
      await b.connect();
      for (const c of [a, b]) {
        await c.query("begin");
        await c.query("set local search_path=capybara,pg_temp");
        await c.query("set local lock_timeout='4s'");
      }
      const pid = (await a.query("select pg_backend_pid() pid")).rows[0].pid;
      const write = async (c: Client, version: string, first: boolean) => {
        const grant = () =>
          c.query(
            "update extension_revision_grants set state='revoked' where plugin='object-store-s3' and version=$1",
            [version],
          );
        // 0290 also queues 0234's global bump on this unrelated config.
        const config = () =>
          c.query("insert into extension_deployment_configs(plugin) values ($1)", [
            `unrelated-${version}`,
          ]);
        if (first) {
          await grant();
          await config();
        } else {
          await config();
          await grant();
        }
      };
      const reverse = mode === "reverse deferred" || mode === "explicit second";
      await write(a, "1.0.0", !reverse);
      await write(b, "2.0.0", reverse);
      const rollback = mode.startsWith("rollback");
      if (rollback || mode.startsWith("natural")) {
        // The observer holds only the epoch. Leave the deferred constraint
        // queues untouched, and order the two real COMMITs behind it.
        const firstA = mode === "natural A" || mode === "rollback B";
        const first = firstA ? a : b,
          second = firstA ? b : a;
        const commits: Promise<unknown>[] = [];
        await f.db.transaction().execute(async (observer) => {
          await sql`select 1 from capybara.extension_grant_epoch for update`.execute(observer);
          // PostgreSQL reports the tuple queue leader as the direct blocker
          // for later writers, while the leader waits for the observer's xid.
          let blocker = (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(observer))
            .rows[0]?.pid;
          const queue = async (c: Client) => {
            const target = (await c.query("select pg_backend_pid() pid")).rows[0].pid;
            commits.push(
              c.query("commit").then(
                () => null,
                (error: unknown) => error,
              ),
            );
            await vi.waitFor(async () => {
              const { rows } = await sql<{
                waiting: boolean;
              }>`select ${blocker}::int=any(pg_blocking_pids(${target})) waiting`.execute(observer);
              expect(rows[0]?.waiting).toBe(true);
            });
            blocker = target;
          };
          await queue(first);
          if (rollback) await second.query("rollback");
          else await queue(second);
        });
        expect(await Promise.all(commits)).toEqual(rollback ? [null] : [null, null]);
        const versions = await f.kdb.db
          .selectFrom("extension_revision_grants")
          .select(["version", "state"])
          .orderBy("version")
          .execute();
        expect(versions.map((v) => v.state)).toEqual([
          mode === "rollback A" ? "approved" : "revoked",
          mode === "rollback B" ? "approved" : "revoked",
        ]);
      } else {
        // Fire only the existing deferred bumps. B owns the epoch but has yet to settle policy.
        await b.query("set constraints grant_epoch immediate");
        const blocked = a
          .query(mode === "explicit first" ? "select settle_storage_cleanup();commit" : "commit")
          .then(
            () => null,
            (err: unknown) => err,
          );
        await vi.waitFor(async () => {
          const row = (
            await b.query("select pg_backend_pid() = any(pg_blocking_pids($1)) waiting", [pid])
          ).rows[0];
          expect(row.waiting).toBe(true);
        });
        await b.query("select singleton from extension_storage_cleanup_policy for update nowait");
        if (mode === "explicit second") await b.query("select settle_storage_cleanup()");
        await b.query("commit");
        expect(await blocked).toBeNull();
      }
      const delta = rollback ? 1n : 2n;
      expect((await epoch()) - initial).toBe(delta);
      expect(BigInt((await f.policy()).epoch) - BigInt(p.epoch)).toBe(delta);
      expect((await f.policy()).state).toBe("disabled");
      await expect(attempt.check()).rejects.toThrow(CleanupFenceError);
      expect(
        (await sql`select * from capybara.extension_storage_cleanup_changes`.execute(f.db)).rows,
      ).toEqual([]);
    } finally {
      await Promise.all([a.end(), b.end()]);
    }
  },
);

it("rolls back staged mutations and rejects writes after explicit settlement", async () => {
  await using f = await fixture();
  const p = await f.live();
  const attempt = await f.store.reserve(p, 60000);
  await expect(
    f.txHost.run(async () => {
      await f.grants.revoke(revision, null);
      throw new Error("cancel");
    }),
  ).rejects.toThrow("cancel");
  await attempt.check();
  await expect(
    f.txHost.run(async () => {
      await f.store.withdraw(p);
      await sql`update capybara.extension_revision_grants set state='revoked'`.execute(f.kdb.db);
    }),
  ).rejects.toThrow(/after settlement/);
  await attempt.check();
  await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()`.execute(
    f.db,
  );
  await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
});

it("fences secret-only rotation and restoration without leaking values into staged facts", async () => {
  await using f = await fixture();
  const p = await f.live();
  const attempt = await f.store.reserve(p, 60000);
  await f.txHost.run(async () => {
    const db = f.kdb.db;
    // org-filter: deployment-wide credential records use the platform sentinel.
    await sql`insert into capybara.secrets(namespace,org_id,key,ciphertext) values ('kernel','_deployment','plugin-deployment-config:object-store-s3:secretAccessKey','old')`.execute(
      db,
    );
    for (const value of ["new", "old"]) {
      // org-filter: deployment-wide credential records use the platform sentinel.
      await sql`update capybara.secrets set ciphertext=${Buffer.from(value)} where namespace='kernel' and org_id='_deployment' and key='plugin-deployment-config:object-store-s3:secretAccessKey'`.execute(
        db,
      );
    }
    const facts = await db
      .selectFrom("extension_storage_cleanup_changes")
      .select(["kind", "version", "sha512", "generation"])
      .execute();
    expect(facts).toEqual(
      Array(3).fill({ kind: "credential", version: null, sha512: null, generation: null }),
    );
  });
  expect(await f.policy()).toMatchObject({ state: "disabled", credential_generation: "2" });
  await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
});

it("denies missing, stale or mismatched admission and a second claim from another transaction", async () => {
  await using f = await fixture();
  const p = await f.live();
  for (const wrong of [
    { alias: null },
    { credential_tag: "f".repeat(64) },
    { credential_generation: "2" },
    { epoch: "3" },
    { grant_generation: 9 },
    { profile_generation: "2" },
    { incarnation: randomUUID() },
    { deployment: randomUUID() },
  ])
    await expect(f.store.reserve({ ...p, ...wrong }, 60000)).rejects.toThrow(CleanupFenceError);
  const attempt = await f.store.reserve(p, 60000);
  await sql`update capybara.extension_storage_cleanup_attempts set spent=true`.execute(f.db);
  await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
  await attempt.finish();
});

it.each(["mixed", "truncate"])(
  "discards withdrawal proof on a %s authority reset",
  async (kind) => {
    await using f = await fixture();
    const p = await f.live();
    await f.txHost.run(() => f.store.withdraw(p));
    expect((await f.policy()).withdrawn_epoch).toBe(p.epoch);
    if (kind === "truncate") {
      await f.txHost.run(async () => {
        await sql`truncate capybara.extension_revision_grant_orgs`.execute(f.kdb.db);
        await sql`truncate capybara.extension_revision_grant_orgs`.execute(f.kdb.db);
      });
    } else {
      await f.txHost.run(async () => {
        await sql`insert into capybara.extension_deployment_configs(plugin) values ('object-store-s3')`.execute(
          f.kdb.db,
        );
        await f.grants.revokeKeys(revision, [aliasKey], null);
      });
    }
    expect(await f.policy()).toMatchObject({
      state: "disabled",
      epoch: "3",
      credential_generation: "2",
      withdrawn_epoch: null,
    });
  },
);

it("preserves global truncation semantics and withdraws cleanup on a bulk reset", async () => {
  await using f = await fixture();
  const p = await f.live();
  const attempt = await f.store.reserve(p, 60000);
  await sql`truncate capybara.extension_revision_grant_orgs`.execute(f.db);
  expect(await f.policy()).toMatchObject({ state: "disabled", epoch: "2" });
  await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
});
it("checks a locked attempt without waiting, but refuses it once the lease expires", async () => {
  await using f = await fixture();
  const attempt = await f.store.reserve(await f.live(), 60000);
  const holder = new Client({ connectionString: f.url });
  await holder.connect();
  try {
    await holder.query("begin");
    const locked = await holder.query(
      "select spent from capybara.extension_storage_cleanup_attempts for update",
    );
    expect(locked.rows).toEqual([{ spent: false }]);
    // The holder commits only after both checks settle, so neither can depend on its lock.
    await attempt.check();
    await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()`.execute(
      f.db,
    );
    await expect(attempt.check()).rejects.toThrow(CleanupFenceError);
    await holder.query("commit");
    expect(
      await f.kdb.db.selectFrom("extension_storage_cleanup_attempts").select("spent").execute(),
    ).toEqual([{ spent: false }]);
  } finally {
    await holder.end();
  }
});

it.each(["reserve", "claim"] as const)(
  "refuses %s when the locked lease expires behind another connection",
  async (method) => {
    await using f = await fixture();
    const p = await f.live();
    const attempt = method === "reserve" ? undefined : await f.store.reserve(p, 60000);
    const holder = new Client({ connectionString: f.url });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query(
        method === "reserve"
          ? "select * from capybara.extension_storage_cleanup_policy for update"
          : "select * from capybara.extension_storage_cleanup_attempts for update",
      );
      await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()+interval '600 milliseconds'`.execute(
        f.db,
      );
      const operation = (attempt ? attempt.claim() : f.store.reserve(p, 60000)).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.waitFor(async () => {
        const result = await holder.query(`select exists(select 1 from pg_stat_activity
          where datname=current_database() and pg_backend_pid()=any(pg_blocking_pids(pid))) blocked,
          clock_timestamp()<expires_at live from capybara.extension_profile_leases`);
        expect(result.rows[0]).toEqual({ blocked: true, live: true });
      });
      await vi.waitFor(async () => {
        const result = await holder.query(
          "select clock_timestamp()>=expires_at expired from capybara.extension_profile_leases",
        );
        expect(result.rows[0]?.expired).toBe(true);
      });
      await holder.query("commit");
      expect(await operation).toBeInstanceOf(CleanupFenceError);
      expect(
        await f.kdb.db.selectFrom("extension_storage_cleanup_attempts").select("spent").execute(),
      ).toEqual(method === "reserve" ? [] : [{ spent: false }]);
    } finally {
      await holder.end();
    }
  },
);

it.each([
  ["enabled_at", false],
  ["enabled_at", true],
  ["migrated_sha", false],
  ["migrated_sha", true],
] as const)(
  "fences %s changes after enable (same-transaction restore %s)",
  async (column, restore) => {
    await using f = await fixture();
    const p = await f.live();
    const attempt = await f.store.reserve(p, 60000);
    await f.txHost.run(async () => {
      const db = f.kdb.db;
      // Keep the original timestamp in PostgreSQL to preserve its microseconds.
      await sql`create temp table original_install on commit drop as select enabled_at,migrated_sha from capybara.extension_installs`.execute(
        db,
      );
      if (column === "enabled_at") {
        await sql`update capybara.extension_installs set enabled_at=null`.execute(db);
        if (restore)
          await sql`update capybara.extension_installs set enabled_at=(select enabled_at from original_install)`.execute(
            db,
          );
      } else {
        await sql`update capybara.extension_installs set migrated_sha=null`.execute(db);
        if (restore)
          await sql`update capybara.extension_installs set migrated_sha=(select migrated_sha from original_install)`.execute(
            db,
          );
      }
    });
    expect(await f.policy()).toMatchObject({ state: "disabled", epoch: "2" });
    await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
  },
);

it("replays the same preseed at each interrupted forward installation step without early admission", async () => {
  await using f = await fixture();
  await f.approve();
  const replay = async () => {
    const p = await f.policy();
    expect(p.state).toBe("installing");
    expect(await f.approve()).toEqual(p);
    await expect(f.approve(p.epoch)).rejects.toThrow(CleanupFenceError);
    await expect(
      f.txHost.run(() => f.store.approve({ ...f.binding, credential_tag: "d".repeat(64) })),
    ).rejects.toThrow(CleanupFenceError);
    await expect(
      f.txHost.run(() => f.store.approve({ ...f.binding, sha256: "f".repeat(64) })),
    ).rejects.toThrow(CleanupFenceError);
    await expect(f.store.reserve({ ...p, incarnation: f.incarnation }, 60000)).rejects.toThrow(
      CleanupFenceError,
    );
  };
  await sql`insert into capybara.extension_installs(name,sha256,version,source,desired_state) values ('object-store-s3',${sha256},'1.0.0','bootstrap','disabled')`.execute(
    f.db,
  );
  await replay();
  await sql`update capybara.extension_installs set approved_version=version,approved_sha512=${revision.sha512},approved_generation=1`.execute(
    f.db,
  );
  await replay();
  await sql`update capybara.extension_installs set desired_state='enabled',enabled_at=clock_timestamp()`.execute(
    f.db,
  );
  await replay();
  await sql`update capybara.extension_installs set required=true`.execute(f.db);
  await replay();
  expect(await f.migrateStore("f".repeat(64))).toBe("busy");
  await replay();
  expect(await f.migrateStore()).toBe("migrated");
  const ready = await f.approve();
  expect(ready.state).toBe("enabled");
  expect(await f.migrateStore()).toBe("migrated");
  expect(await f.approve()).toEqual(ready);
  const attempt = await f.store.reserve({ ...ready, incarnation: f.incarnation }, 60000);
  await attempt.check();
  await attempt.finish();
});

it("cannot resume an interrupted installation after explicit withdrawal", async () => {
  await using f = await fixture();
  await f.approve();
  await sql`insert into capybara.extension_installs(name,sha256,version,source,desired_state) values ('object-store-s3',${sha256},'1.0.0','bootstrap','disabled')`.execute(
    f.db,
  );
  const p = await f.policy();
  await f.txHost.run(() => f.store.withdraw(p));
  await expect(f.approve()).rejects.toThrow(CleanupFenceError);
  expect((await f.policy()).state).toBe("disabled");
});

it("burns a real committed claim when the reply to the owner is lost", async () => {
  await using f = await fixture();
  const p = await f.live();
  const attempt = await f.store.reserve(p, 60000);
  const run = f.txHost.run.bind(f.txHost);
  const intercepted = vi.spyOn(f.txHost, "run").mockImplementationOnce(async (fn, opts) => {
    await run(fn, opts);
    throw new Error("lost commit acknowledgement");
  });
  try {
    await expect(attempt.claim()).rejects.toThrow("lost commit acknowledgement");
    const read = await sql`select spent from capybara.extension_storage_cleanup_attempts`.execute(
      f.db,
    );
    expect(read.rows).toEqual([{ spent: true }]);
    await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
  } finally {
    intercepted.mockRestore();
  }
});

it("requires the exact empty migration receipt even when approval follows enable", async () => {
  await using f = await fixture();
  await f.install("bootstrap", false);
  const p = await f.approve();
  expect(p.state).toBe("installing");
  expect(await f.approve()).toEqual(p);
  await expect(f.store.reserve({ ...p, incarnation: f.incarnation }, 60000)).rejects.toThrow(
    CleanupFenceError,
  );
  expect(await f.migrateStore()).toBe("migrated");
  const approved = await f.approve();
  expect(approved.state).toBe("enabled");
  await (await f.store.reserve({ ...approved, incarnation: f.incarnation }, 60000)).finish();
});

it("invalidates a mismatched migration receipt even after the correct digest is restored", async () => {
  await using f = await fixture();
  await f.approve();
  await f.install("bootstrap", false);
  await sql`update capybara.extension_installs set migrated_sha=${"d".repeat(64)}`.execute(f.db);
  expect(await f.migrateStore()).toBe("migrated");
  expect((await f.policy()).state).toBe("disabled");
  await expect(f.approve()).rejects.toThrow(CleanupFenceError);
});
it.each(windows)("separates claim, observation and dispatch (%s)", async (window) => {
  await using f = await fixture();
  const p = await f.live();
  await delivery(window, f.url, f.store, p, revision);
});

it.each(["before", "after"] as const)(
  "cannot replay after a replica dies %s claim commit",
  async (point) => {
    await using f = await fixture();
    const p = await f.live();
    await using tls = await loopback(valid, 200, p.alias);
    const start = async (
      phase: typeof point | "restart",
      incarnation: string,
      prior?: { operation: string; incarnation: string },
    ) => {
      const worker = fork(
        fileURLToPath(new URL("../helpers/multipart-exit.ts", import.meta.url)),
        [],
        {
          cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
          timeout: 15000,
          execArgv: ["--import", "tsx", "--conditions=@capybara-hq/source"],
          env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.base.json" },
        },
      );
      const exit = once(worker, "exit");
      worker.send({
        url: f.url,
        incarnation,
        point: phase,
        prior,
        port: tls.ports.get(`${host}:443`)?.port,
        ca: tls.ca,
        config,
        key,
      });
      return (await exit)[0];
    };
    expect(await start(point, p.incarnation)).toBe(point === "before" ? 41 : 42);
    const read = () =>
      f.kdb.db.selectFrom("extension_storage_cleanup_attempts").selectAll().execute();
    const previous = await read();
    expect(previous).toEqual([
      expect.objectContaining({
        spent: point === "after",
        incarnation: p.incarnation,
        epoch: p.epoch,
      }),
    ]);
    expect(await f.store.drain(p.epoch)).toBe("pending");
    const next = randomUUID();
    await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()`.execute(
      f.db,
    );
    await sql`insert into capybara.extension_profile_leases values(${next},1,clock_timestamp()+interval '1 hour')`.execute(
      f.db,
    );
    const prior = previous[0];
    if (!prior) throw Error("Missing original operation");
    expect(
      await start("restart", next, { operation: prior.operation, incarnation: prior.incarnation }),
    ).toBe(0);
    expect(await read()).toEqual(previous);
    // Refusal must not be explained by expiry of the operation itself.
    expect(
      await f.kdb.db
        .selectFrom("extension_storage_cleanup_attempts")
        .select("operation")
        .where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .execute(),
    ).toEqual([{ operation: prior.operation }]);
    expect(tls.connections()).toBe(1);
    expect(tls.requests.map((r) => r.method)).toEqual(["POST"]);
    await sql`update capybara.extension_storage_cleanup_attempts set expires_at=clock_timestamp()`.execute(
      f.db,
    );
    expect(await f.store.drain(p.epoch)).toBe("pending");
    expect(await start("restart", next)).toBe(0);
    expect(await read()).toEqual([]);
    expect(await f.store.drain(p.epoch)).toBe("unknown");
    expect((await f.policy()).unknown_through).toBe(p.epoch);
    expect(tls.requests.map((r) => r.method)).toEqual(["POST"]);
    expect(tls.connections()).toBe(1);
  },
);

it.each(["alias first", "whole first", "same transaction", "alias ABA"] as const)(
  "fences a reserved attempt on %s",
  async (order) => {
    await using f = await fixture(false, true);
    await using b = replica(f.url);
    const p = await f.live();
    const attempt = await f.store.reserve(p, 60000);
    const alias = () => b.grants.revokeKeys(revision, [aliasKey], null);
    const whole = () => f.grants.revoke(revision, null);
    if (order === "same transaction") {
      await b.txHost.run(async () => {
        await alias();
        await b.grants.revoke(revision, null);
      });
    } else if (order === "alias ABA") {
      await b.txHost.run(async () => {
        const row = await alias();
        await b.grants.restoreKeys(revision, [aliasKey], null, {
          generation: row.generation,
          disabledKeys: row.disabledKeys,
        });
      });
      expect(await f.grants.live(revision)).toMatchObject({ state: "approved", disabledKeys: [] });
    } else {
      const aliasFirst = order === "alias first";
      const ready = gate(),
        commit = gate();
      const holder = aliasFirst ? b.txHost : f.txHost;
      const db = aliasFirst ? b.db : f.kdb;
      let pid = 0;
      const first = holder.run(async () => {
        pid =
          (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(db.db)).rows[0]?.pid ??
          0;
        await lockRevocationGeneration(
          db,
          aliasFirst ? b.install : f.installLock,
          revision,
          p.grant_generation,
          true,
        );
        if (aliasFirst) {
          await alias();
          await b.store.finishAliasWithdrawal(p);
        } else await whole();
        ready.open();
        await commit.promise;
      });
      await Promise.race([first, ready.promise]);
      const second = aliasFirst
        ? f.txHost.run(async () => {
            await lockRevocationGeneration(
              f.kdb,
              f.installLock,
              revision,
              p.grant_generation,
              true,
            );
            return whole();
          })
        : b.txHost.run(async () => {
            await lockRevocationGeneration(
              b.db,
              b.install,
              revision,
              p.grant_generation,
              true,
              true,
            );
            return b.store.withdraw(p);
          });
      const verified = aliasFirst
        ? expect(second).resolves.toMatchObject({ state: "revoked" })
        : expect(second).rejects.toThrow(CleanupFenceError);
      try {
        await vi.waitFor(async () => {
          const { rows } =
            await sql`select pid from pg_stat_activity where datname=current_database() and ${pid}=any(pg_blocking_pids(pid))`.execute(
              f.db,
            );
          expect(rows).toHaveLength(1);
        });
      } finally {
        commit.open();
        await first;
        await verified;
      }
      if (!aliasFirst) {
        const current = await f.policy();
        expect(current.state).toBe("whole");
        expect(await b.txHost.run(() => b.store.withdraw(current))).toMatchObject({
          drain: "pending",
        });
      }
    }
    expect(await f.policy()).toMatchObject({
      state: "disabled",
      epoch: String(BigInt(p.epoch) + (order === "alias first" ? 2n : 1n)),
    });
    await expect(attempt.claim()).rejects.toThrow(CleanupFenceError);
    expect(
      await b.db.selectFrom("extension_storage_cleanup_attempts").select("spent").execute(),
    ).toEqual([{ spent: false }]);
    await attempt.finish();
    expect(await b.store.drain(p.epoch)).toBe("drained");
  },
);

it.each(["profile switch", "config clear"] as const)(
  "rechecks %s after a concurrent claim wait",
  async (kind) => {
    await using f = await fixture();
    await using b = replica(f.url);
    if (kind === "config clear")
      await sql`insert into capybara.extension_deployment_configs(plugin) values('object-store-s3')`.execute(
        f.db,
      );
    const p = await f.live();
    const reserved = await f.store.reserve(p, 60000);
    const ready = gate(),
      commit = gate();
    let pid = 0;
    const change = b.txHost.run(async () => {
      pid =
        (await sql<{ pid: number }>`select pg_backend_pid() pid`.execute(b.db.db)).rows[0]?.pid ??
        0;
      if (kind === "profile switch") {
        await sql`update capybara.extension_profile_leases set expires_at=clock_timestamp()`.execute(
          b.db.db,
        );
        await new ProfileStore(b.db, b.txHost).approve("available", "new-batch");
      } else {
        await sql`delete from capybara.extension_deployment_configs where plugin='object-store-s3'`.execute(
          b.db.db,
        );
        await sql`select capybara.settle_storage_cleanup()`.execute(b.db.db);
      }
      ready.open();
      await commit.promise;
    });
    await Promise.race([ready.promise, change]);
    const denied = expect(reserved.claim()).rejects.toThrow(CleanupFenceError);
    try {
      await vi.waitFor(async () => {
        const { rows } =
          await sql`select pid from pg_stat_activity where datname=current_database() and ${pid}=any(pg_blocking_pids(pid))`.execute(
            f.db,
          );
        expect(rows).toHaveLength(1);
      });
    } finally {
      commit.open();
      await change;
      await denied;
    }
    expect(await f.policy()).toMatchObject({
      state: "disabled",
      epoch: String(BigInt(p.epoch) + 1n),
    });
    expect(
      await b.db.selectFrom("extension_storage_cleanup_attempts").select("spent").execute(),
    ).toEqual([{ spent: false }]);
    await reserved.finish();
  },
);
