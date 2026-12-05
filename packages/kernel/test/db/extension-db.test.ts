import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { startPostgresContainer, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import postgres from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import { EXTENSION_QUEUE_EFFECT_JOB } from "../../src/ctx/durable-job.js";
import { ExtensionEffectRelay } from "../../src/ctx/durable-relay.js";
import {
  createKeyring,
  generateExtensionDbPassword,
  sealExtensionDbPassword,
} from "../../src/ctx/secrets.js";
import {
  type ExtensionDbConnection,
  type ExtensionDbIdentity,
  extensionDbIdentity,
  extensionDbLoginReader,
  extensionDbPool,
  publishExtensionDbLoginChanged,
} from "../../src/db/extension-db.js";
import {
  type ExtensionDbPoolControl,
  RotatingExtensionPool,
  withExtensionCredential,
} from "../../src/db/extension-db-pool.js";
import { ensureLocalExtensionHandoff } from "../../src/db/extension-handoff-schema.js";
import { transferKnownExtensionSchemas } from "../../src/db/extension-schema-transfer.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { ExtensionBlobs } from "../../src/extensions/blobs.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ensureMigrated, unrunMigrations } from "../../src/extensions/migrate-lock.js";
import { readExtensionPackage } from "../../src/extensions/package.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import {
  EXTENSION_EFFECT_HANDOFF,
  handoffTable,
} from "../../src/infra/database/extension-handoff.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_BUS } from "../../src/infra/tokens.js";
import { KERNEL_MIGRATIONS_DIR, migrateAll } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import {
  buildKernelWithConfig,
  createAgent,
  createConv,
  createOrgWithProviders,
  enableExtensions,
  PW,
  postMessage,
  runConfig,
  session,
  waitForTerminal,
} from "../helpers/runs.js";

const fixture = fileURLToPath(new URL("../fixtures/plugins/db-identity/index.ts", import.meta.url));
const bootstrap = await readFile(
  new URL("../../../../docker/db-roles.sql", import.meta.url),
  "utf8",
);
const watchdog = await readFile(
  new URL("../../../../docker/extension-db-watchdog.sql", import.meta.url),
  "utf8",
);
const password = "disposable-extension-roles-test";
const digest = "a".repeat(64);
// runConfig's master key: kernels started below unseal the staged logins with it
const keyring = createKeyring(Buffer.alloc(32, 7), []);
// The login of a single-login deployment's extension data before the conversion.
const legacyShared = "fixture_legacy_extensions";
// Split roles need PostgreSQL 16 or newer (role-bootstrap.test.ts covers the refusal on 15).
describe.each(["pgvector/pgvector:pg17"])("extension database on %s", (image) => {
  let pg: TestContainer;
  let redis: TestContainer;
  let admin: ReturnType<typeof createDb>;
  let runtime: ReturnType<typeof createDb>;
  let url: string;
  let ownerUrl: string;
  let sharedUrl: string;
  let pluginDir: string;
  let database: string;
  const dedicated = (): ExtensionDbIdentity =>
    extensionDbIdentity({ url, mode: "split" }, { rows: extensionDbLoginReader(admin), keyring });
  const sharedFixture = (connection = sharedUrl): ExtensionDbIdentity => {
    const login = decodeURIComponent(new URL(connection).username);
    const resolved = (): ExtensionDbConnection => ({ login, url: connection, separate: true });
    return {
      mode: "split",
      login: () => ({ login, separate: true }),
      resolve: async () => resolved(),
      candidates: async () => [resolved()],
    };
  };

  /** Stages a ready login row sealed with the test master key (the reconcile's job later). */
  async function stage(name: string, secret: string, revision = 1) {
    const { sealed, masterKeyId } = sealExtensionDbPassword(
      keyring,
      { database, name, revision },
      secret,
    );
    await sql`insert into capybara.extension_db_logins
        (name, desired, password_revision, password_master_key_id, password_sealed, state)
      values (${name}, 'active', ${revision}, ${masterKeyId}, ${sealed}, 'ready')
      on conflict (name) do update set password_revision = excluded.password_revision,
        password_master_key_id = excluded.password_master_key_id,
        password_sealed = excluded.password_sealed, pending_revision = null,
        pending_master_key_id = null, pending_password_sealed = null, state = 'ready',
        desired = 'active', error_code = null, updated_at = now()`.execute(admin);
  }

  async function stagePending(name: string, secret: string, revision: number) {
    const { sealed, masterKeyId } = sealExtensionDbPassword(
      keyring,
      { database, name, revision },
      secret,
    );
    await sql`update capybara.extension_db_logins set pending_revision = ${revision},
        pending_master_key_id = ${masterKeyId}, pending_password_sealed = ${sealed}
      where name = ${name}`.execute(admin);
  }

  function roleUrl(role: string) {
    const connection = new URL(pg.url);
    connection.username = role;
    connection.password = password;
    return connection.toString();
  }

  const forFixtures = (names: string[], identity: ExtensionDbIdentity): ExtensionDbIdentity => ({
    ...identity,
    resolve: async (name: string) =>
      names.includes(name)
        ? identity.resolve(name)
        : { ...(await identity.resolve(name)), separate: false },
  });

  beforeAll(async () => {
    [pg, redis] = await Promise.all([startPostgresContainer({ image }), startTestRedis()]);
    pluginDir = await mkdtemp(join(tmpdir(), "capybara-db-identity-packages-"));
    url = roleUrl("capybara_runtime");
    ownerUrl = roleUrl("capybara_owner");
    sharedUrl = roleUrl(legacyShared);
    admin = createDb(pg.url, 2);
    runtime = createDb(url, 2);
    await admin.transaction().execute(async (tx) => {
      await sql`select set_config('capybara.bootstrap_owner_password', ${password}, true),
      set_config('capybara.bootstrap_runtime_password', ${password}, true),
      set_config('capybara.bootstrap_provisioner_password', ${password}, true)`.execute(tx);
      await sql.raw(bootstrap).execute(tx);
    });
    const {
      rows: [current],
    } = await sql<{ name: string }>`select current_database() as name`.execute(admin);
    if (!current) throw new Error("No fixture database");
    database = current.name;
    // A restricted login holding extension data before the conversion to dedicated logins.
    await sql`create role ${sql.id(legacyShared)} login password ${sql.lit(password)};
      grant connect, create on database ${sql.id(database)} to ${sql.id(legacyShared)};
      grant usage on schema public to ${sql.id(legacyShared)}`.execute(admin);
    await migrate(
      sharedUrl,
      {
        schema: "plugin_db_identity",
        dir: fileURLToPath(new URL("../fixtures/plugins/db-identity/migrations", import.meta.url)),
      },
      { extensionLogin: legacyShared },
    );
    await migrate(ownerUrl, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    for (const name of [
      "db-identity",
      "model-fake",
      "db-peer",
      "db-catalog",
      "db-lifecycle",
      "db-legacy-owner",
    ]) {
      await stage(name, `${password}-${name}`);
    }
    await migrateAll(
      runConfig(
        { pg: url, redis: redis.url },
        {
          db: {
            url,
            migrationUrl: ownerUrl,
            mode: "split",
            extensionProvisioningUrl: legacyProvisioning(legacyShared),
            extensionConnectionLimit: 3,
          },
          extensions: [fixture],
        },
      ),
      { [KERNEL_FIXTURE_TRUST]: true },
    );
    // The interim operator transfer records no handoff relation; record each as the login
    // reconcile does, since split mode relays only from the recorded OID and owner.
    await sql`insert into capybara.extension_handoff_tables (schema_name, handoff_oid, handoff_owner)
      select n.nspname, c.oid, pg_catalog.pg_get_userbyid(c.relowner)
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where c.relname = '_capybara_effect_handoff' and c.relkind = 'r'
        and n.nspname ~ '^plugin_[a-z][a-z0-9_]{1,40}$'
      on conflict (schema_name) do update
        set handoff_oid = excluded.handoff_oid, handoff_owner = excluded.handoff_owner`.execute(
      admin,
    );
    await sql`create table public.operator_private (id int)`.execute(admin);
  });

  afterAll(async () => {
    await Promise.all([runtime?.destroy(), admin?.destroy()]);
    await Promise.all([redis?.stop(), pg?.stop()]);
    if (pluginDir) await rm(pluginDir, { recursive: true, force: true });
  });

  /** The superuser URL, naming `login` as the single login whose schemas the conversion takes. */
  function legacyProvisioning(login: string): string {
    const provisioning = new URL(pg.url);
    provisioning.searchParams.set("options", `-c capybara.bootstrap_legacy_role=${login}`);
    return provisioning.href;
  }

  it("leaves plugin routines and migration scope alone with the single URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capybara-single-url-"));
    try {
      await writeFile(
        join(dir, "0001_scope.sql"),
        `
      create table migration_scope as select current_setting('capybara.scope', true) as scope;
    `,
      );
      await sql`create schema plugin_db_existing;
      create function plugin_db_existing.rls_admits(row_org text) returns boolean
        language sql as 'select false'`.execute(admin);
      await migrate(pg.url, { schema: "plugin_db_existing", dir });
      await migrate(pg.url, { schema: "plugin_db_fresh", dir });
      expect(
        (await sql`select plugin_db_existing.rls_admits('org') as result`.execute(admin)).rows,
      ).toEqual([{ result: false }]);
      expect(
        (
          await sql`select to_regprocedure('plugin_db_fresh.rls_admits(text)') as routine,
      scope from plugin_db_fresh.migration_scope`.execute(admin)
        ).rows,
      ).toEqual([{ routine: null, scope: null }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports the transfer step when a legacy schema still owns extension data", async () => {
    const name = "db-legacy-owner";
    const identity = await dedicated().resolve(name);
    const pool = extensionDbPool(identity, name, { rls: "off", extensionPoolMax: 1 });
    const dir = await mkdtemp(join(tmpdir(), "capybara-legacy-schema-"));
    try {
      await sql`alter schema plugin_db_legacy_owner owner to capybara_owner`.execute(admin);
      const hint = "Run capybara migrate with the owner URL to transfer plugin schemas";
      await expect(sql`select 1`.execute(pool)).rejects.toThrow(hint);
      await expect(
        migrate(
          identity.url,
          { schema: "plugin_db_legacy_owner", dir },
          { extensionLogin: identity.login },
        ),
      ).rejects.toThrow(hint);
    } finally {
      await pool.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses the dedicated login, follows its rotations and closes pools after failed setup, reload, upgrade, disable and shutdown", async () => {
    const logged: string[] = [];
    // Sentinel: extension passwords and URLs are never registered for redaction here, so the
    // capture below proves they are never logged at all, not only that they are masked.
    const base = createLogger("debug", { write: (line) => logged.push(line) });
    let unregistered = 0;
    const logger = new Proxy(base, {
      get(target, property, receiver) {
        if (property !== "addSecrets") return Reflect.get(target, property, receiver);
        return (values: readonly unknown[]) => {
          if (values.some((value) => typeof value === "string" && value.includes("cap_ext_"))) {
            unregistered++;
            return;
          }
          target.addSecrets(values);
        };
      },
    });
    const app = await buildKernelWithConfig(
      runConfig(
        { pg: url, redis: redis.url },
        {
          db: {
            url,
            mode: "split",
            rls: "enforce",
            provisionerUrl: roleUrl("capybara_provisioner"),
          },
          extensions: [fixture, MODEL_FAKE],
          extensionHost: { dir: pluginDir },
          roles: ["api", "worker"],
        },
      ),
      { logger },
    );
    const identityLogin = dedicated().login("db-identity").login;
    const sessions = () =>
      sql<{ pid: number }>`select pid from pg_catalog.pg_stat_activity
    where usename in (${identityLogin}, ${dedicated().login("db-lifecycle").login}) order by pid`
        .execute(admin)
        .then((r) => r.rows);
    const secrets = [`${password}-db-identity`];
    try {
      await app.start();
      const host = app.app.get(ExtensionHost);
      // an instance that never touches ctx.db leaves no pool for the hint behind
      await host.reload("model-fake");
      await host.reload("model-fake");
      expect(host.trackedDbPools("model-fake")).toBe(0);
      const original = await sessions();
      expect(original).toHaveLength(1);
      await sql`insert into plugin_db_identity.session_info (kind) values ('fail-setup')`.execute(
        admin,
      );
      await expect(host.reload("db-identity")).rejects.toThrow("Requested setup failure");
      await expect.poll(sessions).toEqual(original);
      await sql`delete from plugin_db_identity.session_info where kind = 'fail-setup'`.execute(
        admin,
      );
      await host.reload("db-identity");
      await expect.poll(sessions).toEqual([{ pid: expect.any(Number) }]);
      expect(host.trackedDbPools("db-identity")).toBe(1);
      expect(await sessions()).not.toEqual(original);
      const rows = await sql`select * from plugin_db_identity.session_info order by kind`.execute(
        admin,
      );
      expect(rows.rows).toEqual(
        ["migration", "runtime", "runtime"].map((kind) => ({
          kind,
          login: kind === "migration" ? legacyShared : identityLogin,
          path: "plugin_db_identity",
          scope: "platform",
        })),
      );
      // Enable only the fixture's policies. The deployment policies stay dark.
      await sql`ALTER TABLE plugin_db_identity.tenant_values ENABLE ROW LEVEL SECURITY;
        ALTER TABLE plugin_db_identity.tenant_values FORCE ROW LEVEL SECURITY;
        ALTER TABLE plugin_db_identity.observations ENABLE ROW LEVEL SECURITY;
        ALTER TABLE plugin_db_identity.observations FORCE ROW LEVEL SECURITY`.execute(admin);
      const testDb = kernelDb(admin);
      const tenants: {
        org: string;
        token: string;
        label: string;
        req: Awaited<ReturnType<typeof session>>;
      }[] = [];
      for (const login of ["scope-alpha", "scope-beta"]) {
        const account = await accountsFor(testDb).createLocal({
          login,
          password: PW,
          displayName: login,
        });
        const req = await session(app, login);
        const org = await createOrgWithProviders(app, req, login);
        await enableExtensions(runtime, org, "db-identity");
        await sql`INSERT INTO plugin_db_identity.tenant_values (org_id, label)
          VALUES (${org}, ${login})`.execute(admin);
        const { token } = await apiTokensFor(testDb).createPersonal(account.id, {
          name: "scope-probe",
        });
        tenants.push({ org, token, label: login, req });
      }
      for (const { org, token, label, req } of tenants) {
        const route = await app.http.inject({
          method: "GET",
          url: `/plugins/db-identity/orgs/${org}/scope`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(route.statusCode, route.body).toBe(200);
        expect(route.json()).toBe(label);
        const agent = await createAgent(req, org);
        const conv = await createConv(req, org, agent);
        await sql`UPDATE capybara.conversations
          SET subject = jsonb_build_object('source', 'db-identity', 'kind', 'scope', 'id', ${conv}::text, 'title', 'Tenant scope probe')
          WHERE id = ${conv}`.execute(admin);
        await postMessage(req, org, conv, "tool:plugin__db-identity__scope_probe:{}");
        expect((await waitForTerminal(testDb, conv, 1))[0]?.type).toBe("run_finished");
        await app.app.get(ExtensionEffectRelay).relayOnce();
        await expect
          .poll(async () => {
            const handoff = sql.table(handoffTable("db-identity"));
            return (await sql`select id from ${handoff}`.execute(runtime)).rows;
          })
          .toEqual([]);
        await drainOutbox(app.app, { jobName: EXTENSION_QUEUE_EFFECT_JOB });
        await expect
          .poll(
            async () =>
              (
                await sql`select boundary, label from plugin_db_identity.observations
            where org_id = ${org} order by boundary`.execute(admin)
              ).rows,
          )
          .toEqual(
            ["context", "durable-queue", "event", "queue", "route", "tool"].map((boundary) => ({
              boundary,
              label,
            })),
          );
      }

      const registry = app.app.get(ExtensionRegistry);
      const ops = app.app.get(ExtensionAdminOps);
      const blobs = app.app.get(ExtensionBlobs);
      const name = "db-lifecycle";
      const install = async (version: string) => {
        const entry = `import { defineExtension } from "@capybara-hq/plugin-sdk";
        export default defineExtension({
          name: "${name}", version: "${version}", sdk: "^0.1.0-rc.0", provides: [],
          async setup(ctx) {
            await ctx.db.selectNoFrom((eb) => eb.val(1).as("connected")).execute();
          }
        });`;
        const bytes = await pluginTgz({ manifest: { name, version }, extension: { entry } });
        const pkg = await readExtensionPackage(bytes, {
          hostSdkVersion: SDK_VERSION,
          maxBytes: 1024 * 1024,
        });
        await blobs.put(pkg, bytes, { source: "file", ref: name, actor: null, store: "pg" });
        await asPlatform("install the deployment extension fixture", () =>
          ops.install(name, pkg.sha256, null),
        );
      };
      const declared = await sessions();
      await install("1.0.0");
      await asPlatform("enable the deployment extension fixture", () => ops.enable(name, null));
      await host.converge();
      expect(registry.current(name)?.version).toBe("1.0.0");
      const upgradedFrom = (await sessions()).filter(
        (row) => !declared.some((previous) => previous.pid === row.pid),
      );
      expect(upgradedFrom).toHaveLength(1);

      await install("2.0.0");
      await host.converge();
      expect(registry.current(name)?.version).toBe("2.0.0");
      await expect
        .poll(async () => (await sessions()).map((row) => row.pid))
        .not.toContain(upgradedFrom[0]?.pid);
      expect(await sessions()).toHaveLength(declared.length + 1);

      await asPlatform("disable the deployment extension fixture", () => ops.disable(name, null));
      await host.converge();
      expect(registry.current(name)).toBeUndefined();
      await expect.poll(sessions).toEqual(declared);
      expect(host.trackedDbPools(name)).toBe(0);

      // A rotated password reaches the replica's pool through the hint, then through 28P01.
      const [tenant] = tenants;
      if (!tenant) throw new Error("No tenant");
      const probe = async () =>
        (
          await app.http.inject({
            method: "GET",
            url: `/plugins/db-identity/orgs/${tenant.org}/scope`,
            headers: { authorization: `Bearer ${tenant.token}` },
          })
        ).statusCode;
      const terminate = () =>
        sql`select pg_terminate_backend(pid) from pg_catalog.pg_stat_activity
          where usename = ${identityLogin}`.execute(admin);
      const setVerifier = (secret: string) =>
        sql`alter role ${sql.id(identityLogin)} password ${sql.lit(secret)}`.execute(admin);
      try {
        expect(await probe()).toBe(200);
        const before = (await sessions()).map((row) => row.pid);
        expect(before.length).toBeGreaterThan(0);
        // intent first: pending, the verifier, then the promotion and its hint after commit
        const second = generateExtensionDbPassword();
        secrets.push(second);
        await stagePending("db-identity", second, 2);
        await setVerifier(second);
        await stage("db-identity", second, 2);
        await publishExtensionDbLoginChanged(app.app.get(KERNEL_BUS), {
          name: "db-identity",
          revision: 2,
        });
        // the old pool drains: its idle session closes without any new connection
        await expect.poll(async () => (await sessions()).map((row) => row.pid)).toEqual([]);
        expect(await probe()).toBe(200);
        expect((await sessions()).map((row) => row.pid)).not.toEqual(before);

        // a lost hint: the current password fails, the pending one authenticates
        const third = generateExtensionDbPassword();
        secrets.push(third);
        await stagePending("db-identity", third, 3);
        await setVerifier(third);
        await terminate();
        await expect.poll(probe).toBe(200);

        // neither password authenticates: the request fails, and no password reaches the log
        await setVerifier(generateExtensionDbPassword());
        await terminate();
        await expect.poll(probe).toBeGreaterThanOrEqual(500);
      } finally {
        await stage("db-identity", `${password}-db-identity`);
        await setVerifier(`${password}-db-identity`);
        await terminate();
      }
    } finally {
      await app.close();
      // The worker's reconcile refuses these operator-made logins (the provisioner holds no
      // ADMIN on them) after the disable and the refused passwords; later cases need them ready.
      await stage("db-identity", `${password}-db-identity`);
      await stage("db-lifecycle", `${password}-db-lifecycle`);
    }
    await expect.poll(sessions).toEqual([]);
    expect(unregistered).toBeGreaterThan(0);
    expect(logged.some((line) => line.includes("password authentication failed"))).toBe(true);
    for (const secret of secrets) {
      for (const line of logged) {
        expect(line).not.toContain(secret);
        expect(line).not.toContain(encodeURIComponent(secret));
      }
    }
  });

  it("retains the journal and reserves the operator-owned handoff", async () => {
    const { rows } = await sql`select c.relname, pg_get_userbyid(c.relowner) as owner
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'plugin_db_identity' and c.relname in ('_migrations', ${EXTENSION_EFFECT_HANDOFF})
      order by c.relname`.execute(admin);
    expect(rows).toEqual([
      { relname: EXTENSION_EFFECT_HANDOFF, owner: decodeURIComponent(new URL(pg.url).username) },
      { relname: "_migrations", owner: dedicated().login("db-identity").login },
    ]);
    const { rows: journal } =
      await sql`select name from plugin_db_identity._migrations order by name`.execute(admin);
    const handoff = sql.table(handoffTable("db-identity"));
    expect((await sql`select id from ${handoff}`.execute(runtime)).rows).toEqual([]);
    await expect(
      sql`insert into ${handoff} (id, envelope) values (pg_catalog.gen_random_uuid(), '{}')`.execute(
        runtime,
      ),
    ).rejects.toHaveProperty("code", "42501");
    expect(journal).toEqual([{ name: "0001_session_info.sql" }, { name: "0002_scope_probe.sql" }]);
    const pool = extensionDbPool(await dedicated().resolve("db-identity"), "db-identity", {
      rls: "enforce",
      extensionPoolMax: 1,
    });
    try {
      await expect(
        sql`select * from ${sql.table(EXTENSION_EFFECT_HANDOFF)}`.execute(pool),
      ).rejects.toHaveProperty("code", "42501");
    } finally {
      await pool.destroy();
    }
  });

  it.each(["capybara", "fixture_legacy_owner"])(
    "keeps pending handoff rows when splitting the %s login into dedicated roles",
    async (legacyLogin) => {
      const name = "db-handoff-cutover";
      const schema = "plugin_db_handoff_cutover";
      const table = sql.table(handoffTable(name));
      const qualified = sql.id(schema, EXTENSION_EFFECT_HANDOFF);
      const id = "11111111-1111-4111-8111-111111111111";
      const envelope = { keyId: "legacy-key", payload: "pending before the role split" };
      const connection = roleUrl(legacyLogin);
      const {
        rows: [identity],
      } = await sql<{ name: string; provisioner: string }>`
      select current_database() as name, current_user as provisioner
    `.execute(admin);
      if (!identity) throw new Error("Missing database identity");
      await sql`create role ${sql.id(legacyLogin)} login password 'disposable-extension-roles-test'`.execute(
        admin,
      );
      const legacy = createDb(connection, 1);
      let legacyClosed = false;
      try {
        await sql`grant connect, create on database ${sql.id(identity.name)} to ${sql.id(legacyLogin)}`.execute(
          admin,
        );
        // The fixture database already uses split roles. Give its synthetic old kernel login
        // just enough access to register the handoff it creates with the current helper.
        await sql`grant usage on schema capybara to ${sql.id(legacyLogin)}`.execute(admin);
        await sql`grant insert on capybara.extension_handoff_tables to ${sql.id(legacyLogin)}`.execute(
          admin,
        );
        await ensureLocalExtensionHandoff(legacy, connection, schema, undefined);
        await sql`insert into ${table} (id, envelope, attempts)
        values (${id}, ${JSON.stringify(envelope)}::jsonb, 2)`.execute(legacy);
        await sql`grant select (envelope) on ${table} to ${sql.id(legacyShared)}`.execute(legacy);
        await legacy.destroy();
        legacyClosed = true;
        await stage(name, "disposable-cutover-handoff-password");
        const config = runConfig(
          { pg: url, redis: redis.url },
          {
            extensions: [],
            db: {
              url,
              migrationUrl: ownerUrl,
              mode: "split",
              extensionProvisioningUrl:
                legacyLogin === "capybara" ? pg.url : legacyProvisioning(legacyLogin),
              extensionConnectionLimit: 3,
            },
          },
        );
        await migrateAll(config);
        await migrateAll(config);
        expect(
          (await sql`select id, envelope, attempts from ${table}`.execute(runtime)).rows,
        ).toEqual([{ id, envelope, attempts: 2 }]);
        expect(
          (
            await sql`select pg_get_userbyid(relowner) as owner from pg_class
        where oid = ${handoffTable(name)}::regclass`.execute(admin)
          ).rows,
        ).toEqual([{ owner: identity.provisioner }]);
        expect(
          (
            await sql`select has_column_privilege(${legacyShared}, ${handoffTable(name)}, 'envelope', 'select') as granted`.execute(
              admin,
            )
          ).rows,
        ).toEqual([{ granted: false }]);
        const writer = extensionDbPool(await dedicated().resolve(name), name, {
          rls: "enforce",
          extensionPoolMax: 1,
        });
        try {
          await expect(sql`select id from ${table}`.execute(writer)).rejects.toHaveProperty(
            "code",
            "42501",
          );
          await sql`insert into ${table} (id, envelope) values (gen_random_uuid(), '{}')`.execute(
            writer,
          );
        } finally {
          await writer.destroy();
        }
        await sql`alter table ${qualified} owner to capybara_runtime`.execute(admin);
        await expect(migrateAll(config)).rejects.toThrow(
          `Invalid handoff owner or type for ${schema}`,
        );
        await sql`drop table ${qualified}`.execute(admin);
        await sql`create view ${qualified} as select 1 as value`.execute(admin);
        await expect(migrateAll(config)).rejects.toThrow(
          `Invalid handoff owner or type for ${schema}`,
        );
      } finally {
        if (!legacyClosed) await legacy.destroy();
        await sql`delete from capybara.extension_db_logins where name = ${name}`.execute(admin);
        await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(admin);
        await sql`revoke connect, create on database ${sql.id(identity.name)} from ${sql.id(legacyLogin)}`.execute(
          admin,
        );
        await sql`delete from capybara.extension_handoff_tables where schema_name = ${schema}`.execute(
          admin,
        );
        await sql`revoke insert on capybara.extension_handoff_tables from ${sql.id(legacyLogin)}`.execute(
          admin,
        );
        await sql`revoke usage on schema capybara from ${sql.id(legacyLogin)}`.execute(admin);
        await sql`drop role ${sql.id(legacyLogin)}`.execute(admin);
      }
    },
  );

  it("refuses stale logins and rotates credentials after the sessions drain", async () => {
    const name = "db-peer";
    const config = runConfig(
      { pg: url, redis: redis.url },
      {
        db: {
          url,
          migrationUrl: ownerUrl,
          mode: "split",
          extensionProvisioningUrl: pg.url,
          extensionConnectionLimit: 3,
        },
      },
    ).db;
    const provision = () =>
      transferKnownExtensionSchemas(pg.url, dedicated(), [], undefined, config);
    const original = await dedicated().resolve(name);
    await stage("db-staged-concurrently", "fixture-provisioned-concurrently");
    try {
      await expect(
        transferKnownExtensionSchemas(ownerUrl, dedicated(), [], undefined, config),
      ).rejects.toThrow(/must authenticate as a PostgreSQL superuser/);
      await Promise.all([provision(), provision()]);
    } finally {
      await sql`delete from capybara.extension_db_logins
        where name = 'db-staged-concurrently'`.execute(admin);
    }
    const serving = Array.from(
      { length: 3 },
      () => new postgres.Client({ connectionString: original.url }),
    );
    try {
      await Promise.all(serving.map((client) => client.connect()));
      // Concurrent no-op provisioners can run while all of the role's connections are occupied.
      await Promise.all([provision(), provision()]);
      await stage(name, "rotated-disposable-extension-password", 2);
      await expect(provision()).rejects.toThrow(/Drain sessions for extension db-peer/);
    } finally {
      await Promise.all(serving.map((client) => client.end()));
    }
    await provision();
    const rotated = await dedicated().resolve(name);
    expect(rotated.revision).toBe(2);
    expect(rotated.login).toBe(original.login);
    const { rows } = await sql<{ verifier: string }>`select rolpassword as verifier
      from pg_catalog.pg_authid where rolname = ${rotated.login}`.execute(admin);
    expect(rows[0]?.verifier).toMatch(/^SCRAM-SHA-256\$4096:/);
    const oldClient = new postgres.Client({ connectionString: original.url });
    const newClient = new postgres.Client({ connectionString: rotated.url });
    try {
      await expect(oldClient.connect()).rejects.toMatchObject({ code: "28P01" });
      await newClient.connect();
      const result = await newClient.query("select current_user as login");
      expect(result.rows).toEqual([{ login: original.login }]);
    } finally {
      await Promise.all([oldClient.end(), newClient.end()]);
    }
  });

  it("allows a peer to connect after foreign grants and revokes the grants during provisioning", async () => {
    const source = await dedicated().resolve("db-identity");
    const peer = await dedicated().resolve("db-peer");
    const client = new postgres.Client({ connectionString: source.url });
    const pool = extensionDbPool(peer, "db-peer", { rls: "off", extensionPoolMax: 1 });
    try {
      await client.connect();
      await client.query("grant usage on schema plugin_db_identity to public");
      await client.query(
        `grant create on schema plugin_db_identity to ${postgres.escapeIdentifier(peer.login)}`,
      );
      expect((await sql`select current_user as login`.execute(pool)).rows).toEqual([
        { login: peer.login },
      ]);
      const config = runConfig(
        { pg: url, redis: redis.url },
        {
          db: {
            url,
            mode: "split",
            extensionConnectionLimit: 3,
          },
        },
      ).db;
      await transferKnownExtensionSchemas(pg.url, dedicated(), [], undefined, config);
      const access =
        await sql`select has_schema_privilege(${peer.login}, 'plugin_db_identity', 'USAGE,CREATE') as granted`.execute(
          admin,
        );
      expect(access.rows).toEqual([{ granted: false }]);
    } finally {
      await Promise.all([client.end(), pool.destroy()]);
    }
  });

  it("rejects a login that owns an object in another extension schema", async () => {
    const peer = await dedicated().resolve("db-peer");
    const pool = extensionDbPool(peer, "db-peer", { rls: "off", extensionPoolMax: 1 });
    try {
      await sql`create table plugin_db_identity.foreign_owned (id int);
        alter table plugin_db_identity.foreign_owned owner to ${sql.id(peer.login)}`.execute(admin);
      await expect(sql`select 1`.execute(pool)).rejects.toThrow(/owns objects outside its schema/);
    } finally {
      await pool.destroy();
      await sql`drop table if exists plugin_db_identity.foreign_owned`.execute(admin);
    }
  });

  it("enforces dedicated login limits and refuses foreign schemas", async () => {
    const peer = await dedicated().resolve("db-peer");
    const sessions = Array.from(
      { length: 4 },
      () => new postgres.Client({ connectionString: peer.url }),
    );
    const [first, second, third, overflow] = sessions;
    if (!first || !second || !third || !overflow) throw new Error("Missing database sessions");
    try {
      for (const session of [first, second, third]) await session.connect();
      await expect(overflow.connect()).rejects.toHaveProperty("code", "53300");
      const { rows } = await first.query(`
        select current_setting('statement_timeout') as statement_timeout,
          current_setting('idle_in_transaction_session_timeout') as idle_timeout,
          current_setting('temp_file_limit') as temp_limit
      `);
      expect(rows).toEqual([
        { statement_timeout: "1min", idle_timeout: "30s", temp_limit: "64MB" },
      ]);
      await expect(first.query("select * from capybara.orgs")).rejects.toHaveProperty(
        "code",
        "42501",
      );
      await expect(
        first.query("select * from plugin_db_identity._migrations"),
      ).rejects.toHaveProperty("code", "42501");
      await expect(first.query("create schema forbidden_extension_schema")).rejects.toHaveProperty(
        "code",
        "42501",
      );
      if (image.includes("pgvector")) {
        await expect(first.query("select '[1,2]'::vector as value")).resolves.toMatchObject({
          rows: [{ value: "[1,2]" }],
        });
      }
    } finally {
      await Promise.all(sessions.map((session) => session.end().catch(() => {})));
    }
  });

  it("terminates an over-budget idle extension session independently of SQL defaults", async () => {
    const peer = new postgres.Client({
      connectionString: (await dedicated().resolve("db-peer")).url,
    });
    peer.on("error", () => {});
    try {
      await peer.connect();
      const { rows } = await peer.query<{ pid: number }>("select pg_backend_pid() as pid");
      const pid = rows[0]?.pid;
      await peer.query("begin; set local idle_in_transaction_session_timeout = '0'");
      const { rows: terminated } = await admin.transaction().execute(async (tx) => {
        await sql`select set_config('capybara.extension_watchdog.idle_transaction_ms', '0', true)`.execute(
          tx,
        );
        return sql.raw(watchdog).execute(tx);
      });
      expect(terminated).toEqual([{ pid, terminated: true }]);
    } finally {
      await peer.end();
    }
  });

  it("gives two extensions independent logins and search paths", async () => {
    const identity = dedicated();
    const first = extensionDbPool(await identity.resolve("db-identity"), "db-identity", {
      rls: "scoped",
      extensionPoolMax: 2,
    });
    const second = extensionDbPool(await identity.resolve("db-peer"), "db-peer", {
      rls: "scoped",
      extensionPoolMax: 2,
    });
    try {
      const query = sql`select current_user as login, array_to_string(current_schemas(false), ',') as path,
      pg_backend_pid() as pid`;
      const [a, b] = await Promise.all([query.execute(first), query.execute(second)]);
      expect(a.rows).toEqual([
        {
          login: identity.login("db-identity").login,
          path: "plugin_db_identity,public",
          pid: expect.any(Number),
        },
      ]);
      expect(b.rows).toEqual([
        {
          login: identity.login("db-peer").login,
          path: "plugin_db_peer,public",
          pid: expect.any(Number),
        },
      ]);
      expect(a.rows).not.toEqual(b.rows);
    } finally {
      await Promise.all([first.destroy(), second.destroy()]);
    }
  });

  it("evaluates the local policy predicate on a scoped extension connection", async () => {
    const identity = await dedicated().resolve("db-identity");
    const pool = extensionDbPool(identity, "db-identity", { rls: "enforce", extensionPoolMax: 1 });
    try {
      const query = sql`select rls_admits('one') is true as one, rls_admits('two') is true as two,
      rls_admits(null) is true as unbound`;
      const [one, two] = await Promise.all([
        withOrgScope("one", () => query.execute(pool)),
        withOrgScope("two", () => query.execute(pool)),
      ]);
      expect(one.rows).toEqual([{ one: true, two: false, unbound: false }]);
      expect(two.rows).toEqual([{ one: false, two: true, unbound: false }]);
      const trx = await withOrgScope("one", () => pool.startTransaction().execute());
      try {
        expect((await withOrgScope("one", () => query.execute(trx))).rows).toEqual(one.rows);
        const savepoint = await trx.savepoint("tenant").execute();
        expect((await withOrgScope("two", () => query.execute(savepoint))).rows).toEqual(two.rows);
        const rolledBack = await savepoint.rollbackToSavepoint("tenant").execute();
        expect((await withOrgScope("two", () => query.execute(rolledBack))).rows).toEqual(two.rows);
      } finally {
        await trx.rollback().execute();
      }
      expect((await query.execute(pool)).rows).toEqual([
        { one: false, two: false, unbound: false },
      ]);
    } finally {
      await pool.destroy();
    }
  });

  it("closes an extension pool even when its drained caller still holds a transaction", async () => {
    const identity = await dedicated().resolve("db-identity");
    const pool = extensionDbPool(identity, "db-identity", { rls: "scoped", extensionPoolMax: 2 });
    let resolveReady = (_pid: number) => {};
    let rejectReady = (_error: unknown) => {};
    let releaseCaller = () => {};
    const ready = new Promise<number>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const caller = new Promise<void>((resolve) => {
      releaseCaller = resolve;
    });
    const result = pool
      .transaction()
      .execute(async (tx) => {
        const {
          rows: [session],
        } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx);
        if (!session) throw new Error("No transaction session");
        resolveReady(session.pid);
        await caller;
      })
      .catch((error: unknown) => {
        rejectReady(error);
        return error;
      });
    try {
      const pid = await ready;
      await pool.destroy();
      await expect
        .poll(async () => {
          const query = await sql`select pid from pg_stat_activity where pid = ${pid}`.execute(
            admin,
          );
          return query.rows;
        })
        .toEqual([]);
    } finally {
      releaseCaller();
      await result;
      await pool.destroy();
    }
  });

  it("authenticates the target URL before transferring any legacy data", async () => {
    await sql`create schema plugin_db_preflight`.execute(admin);
    const target = new URL(sharedUrl);
    target.password = "incorrect-fixture-password";
    const invalid = sharedFixture(target.toString());
    await expect(transferKnownExtensionSchemas(pg.url, invalid, ["db-preflight"])).rejects.toThrow(
      /Cannot verify extension database login/,
    );
    await sql`create database db_preflight_mismatch`.execute(admin);
    const differentDb = new URL(pg.url);
    differentDb.pathname = "/db_preflight_mismatch";
    const wrongAdmin = createDb(differentDb.toString(), 1);
    try {
      await sql`create schema capybara`.execute(wrongAdmin);
      const otherTarget = new URL(sharedUrl);
      otherTarget.pathname = differentDb.pathname;
      const wrong = sharedFixture(otherTarget.toString());
      await expect(
        transferKnownExtensionSchemas(pg.url, wrong, ["db-preflight"]),
      ).rejects.toHaveProperty("cause.message", "The extension URL points to another database");
    } finally {
      await wrongAdmin.destroy();
    }
    const { rows } = await sql`select pg_get_userbyid(nspowner) as owner from pg_namespace
    where nspname = 'plugin_db_preflight'`.execute(admin);
    expect(rows).toEqual([{ owner: decodeURIComponent(new URL(pg.url).username) }]);
  });

  it("denies kernel objects during a catalog migration and publishes only after retry succeeds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "capybara-extension-db-"));
    const name = "db-catalog";
    const file = "0001_items.sql";
    const db = kernelDb(runtime);
    const login = await dedicated().resolve(name);
    const events: unknown[] = [];
    const deps = {
      db,
      dbUrl: url,
      extensionDb: login,
      bus: {
        async publish(_topic: string, data: unknown) {
          events.push(data);
        },
      },
    };
    try {
      await db
        .insertInto("extension_packages")
        .values({
          sha256: digest,
          name,
          package_name: "@test/db-catalog",
          version: "1.0.0",
          size: 1,
          section: JSON.stringify({}),
          blob_store: "pg",
          source: "file",
          source_ref: "fixture",
        })
        .execute();
      await db
        .insertInto("extension_installs")
        .values({
          name,
          sha256: digest,
          version: "1.0.0",
          source: "file",
          desired_state: "enabled",
        })
        .execute();
      for (const probe of [
        "select * from capybara.orgs",
        "select capybara.rls_admits('org')",
        "select nextval('capybara.org_tool_policy_row_revision_seq')",
        "select * from capybara._migrations",
        "select * from public.operator_private",
      ]) {
        await writeFile(join(dir, file), probe);
        await expect(ensureMigrated(deps, name, digest, dir)).rejects.toThrow(/permission denied/);
      }
      expect(events).toEqual([]);
      expect(
        await db
          .selectFrom("extension_installs")
          .select("migrated_sha")
          .where("name", "=", name)
          .executeTakeFirst(),
      ).toEqual({ migrated_sha: null });
      const migration =
        "create table items as select current_user as owner, current_schema() as schema";
      await writeFile(join(dir, file), migration);
      const outcomes = await Promise.all([
        ensureMigrated(deps, name, digest, dir),
        ensureMigrated(deps, name, digest, dir),
      ]);
      expect(outcomes).toContain("migrated");
      expect(events).toEqual([{ plugin: name, sha256: digest }]);
      expect((await sql`select * from plugin_db_catalog.items`.execute(admin)).rows).toEqual([
        { owner: login.login, schema: "plugin_db_catalog" },
      ]);
      expect(await unrunMigrations(db, name, [{ file, sql: migration }], login)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses unexpected objects before changing an extension schema owner", async () => {
    await sql`create schema plugin_db_unexpected;
    create table plugin_db_unexpected.intruder (id int);
    alter table plugin_db_unexpected.intruder owner to capybara_runtime`.execute(admin);
    const shared = sharedFixture();
    await expect(
      transferKnownExtensionSchemas(pg.url, forFixtures(["db-unexpected"], shared), [
        "db-unexpected",
      ]),
    ).rejects.toThrow(/plugin_db_unexpected\.intruder.*capybara_runtime/);
  });

  it("resolves only the selected extension's ready sealed login", async () => {
    await stage("db-left", "fixture-left-password");
    await stage("db-right", "fixture-right-password");
    try {
      const identity = dedicated();
      const left = await identity.resolve("db-left");
      const right = await identity.resolve("db-right");
      expect(left.login).not.toBe(right.login);
      expect(left.login).toBe(identity.login("db-left").login);
      expect(new URL(left.url).password).toBe("fixture-left-password");
      expect(new URL(right.url).password).toBe("fixture-right-password");
      expect(new URL(left.url).host).toBe(new URL(url).host);
      expect(await identity.resolve("db-left")).toEqual(left);
      await expect(identity.resolve("../db-left")).rejects.toThrow(/Invalid extension name/);
      await expect(identity.resolve("db-missing")).rejects.toMatchObject({
        code: "extension.db_login_not_ready",
      });
      await sql`update capybara.extension_db_logins set state = 'disabled'
        where name = 'db-right'`.execute(admin);
      await expect(identity.resolve("db-right")).rejects.toMatchObject({
        code: "extension.db_login_not_ready",
      });
      // a sealed password copied to another extension's row does not unseal there
      await sql`update capybara.extension_db_logins as target set state = 'ready',
          password_sealed = source.password_sealed
        from capybara.extension_db_logins as source
        where target.name = 'db-right' and source.name = 'db-left'`.execute(admin);
      await expect(identity.resolve("db-right")).rejects.toThrow(
        "Cannot unseal the database password of extension db-right",
      );
      expect(await extensionDbIdentity({ url, mode: "single" }).resolve("db-left")).toEqual({
        login: "capybara_runtime",
        url,
        separate: false,
      });
    } finally {
      await sql`delete from capybara.extension_db_logins
        where name in ('db-left', 'db-right')`.execute(admin);
    }
  });

  it("rebuilds a pool on a newer revision and recovers from 28P01 with the pending password", async () => {
    const name = "db-peer";
    const identity = dedicated();
    const login = identity.login(name).login;
    const controls: ExtensionDbPoolControl[] = [];
    let untracked = 0;
    const pool = extensionDbPool(
      await identity.resolve(name),
      name,
      { rls: "off", extensionPoolMax: 1 },
      undefined,
      {
        candidates: () => identity.candidates(name),
        track: (control) => {
          controls.push(control);
          return () => {
            untracked++;
          };
        },
      },
    );
    const pids = () =>
      sql<{ pid: number }>`select pid from pg_catalog.pg_stat_activity where usename = ${login}`
        .execute(admin)
        .then((r) => r.rows.map((row) => row.pid));
    const whoami = async () =>
      (await sql<{ login: string }>`select current_user as login`.execute(pool)).rows[0]?.login;
    const original = (await identity.resolve(name)).url;
    const restore = new URL(original).password;
    try {
      expect(await whoami()).toBe(login);
      const [control] = controls;
      if (!control) throw new Error("The pool was not tracked");
      const first = control.revision ?? 0;
      const before = await pids();
      // a hint for a revision the pool already has changes nothing
      await control.refresh(first);
      expect(await pids()).toEqual(before);

      const next = generateExtensionDbPassword();
      await sql`alter role ${sql.id(login)} password ${sql.lit(next)}`.execute(admin);
      await stage(name, next, first + 1);
      // existing sessions finish: the idle session still serves until the hint
      expect(await whoami()).toBe(login);
      await control.refresh(first + 1);
      expect(control.revision).toBe(first + 1);
      await expect.poll(pids).toEqual([]);
      expect(await whoami()).toBe(login);

      const pending = generateExtensionDbPassword();
      await stagePending(name, pending, first + 2);
      await sql`alter role ${sql.id(login)} password ${sql.lit(pending)}`.execute(admin);
      await sql`select pg_terminate_backend(pid) from pg_catalog.pg_stat_activity
        where usename = ${login}`.execute(admin);
      await expect.poll(whoami).toBe(login);
      expect(control.revision).toBe(first + 2);

      await sql`alter role ${sql.id(login)} password ${sql.lit(generateExtensionDbPassword())}`.execute(
        admin,
      );
      await sql`select pg_terminate_backend(pid) from pg_catalog.pg_stat_activity
        where usename = ${login}`.execute(admin);
      await expect
        .poll(() => whoami().catch((error: { code?: string }) => error.code))
        .toBe("28P01");
    } finally {
      await pool.destroy();
      expect(untracked).toBe(1);
      await stage(name, decodeURIComponent(restore), 2);
      await sql`alter role ${sql.id(login)} password ${sql.lit(decodeURIComponent(restore))}`.execute(
        admin,
      );
    }
  });

  it("keeps no wait registered after checkouts that never see a rotation", async () => {
    const name = "model-fake";
    const identity = dedicated();
    const controls: ExtensionDbPoolControl[] = [];
    const pool = extensionDbPool(
      await identity.resolve(name),
      name,
      { rls: "off", extensionPoolMax: 2 },
      undefined,
      {
        candidates: () => identity.candidates(name),
        track: (control) => {
          controls.push(control);
          return () => {};
        },
      },
    );
    try {
      for (let i = 0; i < 50; i++) await sql`select 1`.execute(pool);
      await Promise.all(Array.from({ length: 50 }, () => sql`select 1`.execute(pool)));
      const [control] = controls;
      if (!(control instanceof RotatingExtensionPool)) throw new Error("No tracked pool");
      expect(control.pendingWaits).toBe(0);
    } finally {
      await pool.destroy();
    }
  });

  it("serves a request queued on a retired pool from the new one without the connect timeout", async () => {
    const name = "model-fake";
    const identity = dedicated();
    const login = identity.login(name).login;
    const first = await identity.resolve(name);
    const controls: ExtensionDbPoolControl[] = [];
    const pool = extensionDbPool(
      first,
      name,
      { rls: "off", extensionPoolMax: 1, connectTimeoutMs: 30_000 },
      undefined,
      {
        candidates: () => identity.candidates(name),
        track: (control) => {
          controls.push(control);
          return () => {};
        },
      },
    );
    const restore = decodeURIComponent(new URL(first.url).password);
    try {
      // the only connection is checked out, so the next request waits in the old pool's queue
      const held = await pool.startTransaction().execute();
      const queued = sql<{ login: string }>`select current_user as login`.execute(pool);
      const [control] = controls;
      if (!(control instanceof RotatingExtensionPool)) throw new Error("No tracked pool");
      await expect.poll(() => control.pendingWaits).toBe(1);
      const next = generateExtensionDbPassword();
      await sql`alter role ${sql.id(login)} password ${sql.lit(next)}`.execute(admin);
      await stage(name, next, (first.revision ?? 1) + 1);
      const started = Date.now();
      await controls[0]?.refresh((first.revision ?? 1) + 1);
      expect((await queued).rows).toEqual([{ login }]);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(control.pendingWaits).toBe(0);
      // the session checked out before the swap still finishes on the old password
      expect((await sql<{ one: number }>`select 1 as one`.execute(held)).rows).toEqual([
        { one: 1 },
      ]);
      await held.commit().execute();
    } finally {
      await pool.destroy();
      await stage(name, restore, first.revision ?? 1);
      await sql`alter role ${sql.id(login)} password ${sql.lit(restore)}`.execute(admin);
    }
  });

  it("retries a one-off session such as a migration once with the credential that authenticates", async () => {
    const name = "db-catalog";
    const identity = dedicated();
    const current = await identity.resolve(name);
    const stale = new URL(current.url);
    stale.password = "stale-fixture-password";
    const used: number[] = [];
    const whoami = async (connection: ExtensionDbConnection) => {
      used.push(new URL(connection.url).password === stale.password ? 0 : 1);
      const client = new postgres.Client({ connectionString: connection.url });
      try {
        await client.connect();
        return (await client.query<{ login: string }>("select current_user as login")).rows[0]
          ?.login;
      } finally {
        await client.end().catch(() => {});
      }
    };
    const refused = { ...current, url: stale.toString() };
    expect(await withExtensionCredential(refused, () => identity.candidates(name), whoami)).toBe(
      current.login,
    );
    expect(used).toEqual([0, 1]);
    // single mode passes no candidates: the refusal stands
    await expect(withExtensionCredential(refused, undefined, whoami)).rejects.toMatchObject({
      code: "28P01",
    });
    // any other failure is not retried
    let calls = 0;
    await expect(
      withExtensionCredential(
        current,
        () => identity.candidates(name),
        async () => {
          calls++;
          throw new Error("not an authentication failure");
        },
      ),
    ).rejects.toThrow("not an authentication failure");
    expect(calls).toBe(1);
  });

  it("transfers known schemas and journals again to two independent owners", async () => {
    await sql`create schema plugin_db_left;
    create schema plugin_db_right;
    create schema plugin_unregistered;
    create table plugin_db_left._migrations (name text, checksum text);
    create table plugin_db_left.items (id serial, note text);
    insert into plugin_db_left._migrations values ('0001_items.sql', 'retained-checksum');
    insert into plugin_db_left.items(note) values ('old item');
    create function plugin_db_right.answer() returns integer language sql as 'select 42';
    create role fixture_left login password 'disposable-extension-roles-test';
    create role fixture_right login password 'disposable-extension-roles-test';
    insert into capybara.extension_name_owners (name, package_name)
      values ('db-left', '@test/db-left'), ('db-right', '@test/db-right')`.execute(admin);
    // From the single login (the superuser here) to one owner per extension, then again.
    const shared = sharedFixture();
    const scoped: ExtensionDbIdentity = {
      ...shared,
      async resolve(name: string) {
        if (name !== "db-left" && name !== "db-right")
          return { ...(await shared.resolve(name)), separate: false };
        const login = name === "db-left" ? "fixture_left" : "fixture_right";
        return { login, url: roleUrl(login), separate: true };
      },
    };
    // PostgreSQL requires the target owner to hold database CREATE for schema ownership; PUBLIC
    // has no CONNECT on a database prepared for split roles.
    const {
      rows: [db],
    } = await sql<{ database: string }>`select current_database() as database`.execute(admin);
    if (!db) throw new Error("No fixture database");
    await sql`grant connect, create on database ${sql.id(db.database)} to fixture_left, fixture_right`.execute(
      admin,
    );
    await transferKnownExtensionSchemas(pg.url, scoped, []);
    await transferKnownExtensionSchemas(pg.url, scoped, []);
    const owners = await sql`select nspname, pg_get_userbyid(nspowner) as owner
    from pg_namespace where nspname in ('plugin_db_left', 'plugin_db_right', 'plugin_unregistered')
    order by nspname`.execute(admin);
    expect(owners.rows).toEqual([
      { nspname: "plugin_db_left", owner: "fixture_left" },
      { nspname: "plugin_db_right", owner: "fixture_right" },
      { nspname: "plugin_unregistered", owner: decodeURIComponent(new URL(pg.url).username) },
    ]);
    expect((await sql`select * from plugin_db_left._migrations`.execute(admin)).rows).toEqual([
      { name: "0001_items.sql", checksum: "retained-checksum" },
    ]);
    expect((await sql`select * from plugin_db_left.items`.execute(admin)).rows).toEqual([
      { id: 1, note: "old item" },
    ]);
    expect(
      (
        await sql`select pg_get_userbyid(relowner) as owner from pg_class
    where oid in ('plugin_db_left._migrations'::regclass, 'plugin_db_left.items_id_seq'::regclass)
    order by relname`.execute(admin)
      ).rows,
    ).toEqual([{ owner: "fixture_left" }, { owner: "fixture_left" }]);
    expect(
      (
        await sql`select pg_get_userbyid(proowner) as owner from pg_proc
    where oid = 'plugin_db_right.answer()'::regprocedure`.execute(admin)
      ).rows,
    ).toEqual([{ owner: "fixture_right" }]);
    const left = extensionDbPool(await scoped.resolve("db-left"), "db-left", {
      rls: "off",
      extensionPoolMax: 2,
    });
    try {
      expect((await sql`select note from items`.execute(left)).rows).toEqual([
        { note: "old item" },
      ]);
      await expect(sql`select plugin_db_right.answer()`.execute(left)).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await left.destroy();
    }
  });
});
