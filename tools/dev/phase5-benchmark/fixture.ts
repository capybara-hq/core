import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import pg from "pg";
import {
  closeKernelApp,
  KERNEL_FIXTURE_TRUST,
  kernelAppPort,
  startKernelApp,
} from "../../../packages/kernel/src/app.ts";
import { KernelConfigSchema } from "../../../packages/kernel/src/config/schema.ts";
import { createKeyring } from "../../../packages/kernel/src/ctx/secrets.ts";
import { extensionDbIdentity } from "../../../packages/kernel/src/db/extension-db.ts";
import { migrate } from "../../../packages/kernel/src/db/migrator.ts";
import { openExtensionCli } from "../../../packages/kernel/src/extensions/cli.ts";
import {
  ExtensionDbLoginReconcileModule,
  ExtensionDbLoginReconciler,
} from "../../../packages/kernel/src/extensions/db-login-reconcile.ts";
import { AccountsService } from "../../../packages/kernel/src/identity/accounts.ts";
import { ApiTokenService } from "../../../packages/kernel/src/identity/api-tokens.ts";
import { ACCESS_COOKIE } from "../../../packages/kernel/src/identity/cookies.ts";
import { LockedIntervalScheduler } from "../../../packages/kernel/src/infra/schedule/locked-interval.ts";
import {
  declaredExtensionNames,
  KERNEL_MIGRATIONS_DIR,
  migrateAll,
} from "../../../packages/kernel/src/kernel.ts";
import { createLogger } from "../../../packages/kernel/src/log.ts";
import { toolsCountState } from "../../../packages/kernel/test/fixtures/plugins/tools-count/index.ts";
import { builtinsOff } from "../../../packages/kernel/test/helpers/disabled-tools.ts";

const mode = process.argv[2];
const seconds = process.argv[3] ?? "10";
const vus = process.argv[4] ?? "4";
const turns = process.argv[5] ?? "2";
if (mode !== "off" && mode !== "force-off" && mode !== "enforce")
  throw new Error("usage: off|force-off|enforce [seconds vus turns]");
const { BENCH_PG_PORT, BENCH_REDIS_PORT, BENCH_REDIS_DB } = process.env;
if (!BENCH_PG_PORT || !BENCH_REDIS_PORT || !BENCH_REDIS_DB) {
  throw new Error("Run the benchmark fixture through run.sh");
}
const name = `bench_${mode.replace("-", "_")}_${process.pid}`;
console.error("benchmark database", name);
const conn = (role: string, db = name) =>
  `postgres://${role}:bench@127.0.0.1:${BENCH_PG_PORT}/${db}`;
const admin = new pg.Client({ connectionString: conn("postgres", "postgres") });
await admin.connect();
await admin.query(`CREATE DATABASE "${name}"`);
// Split roles refuse a cluster with a database open to PUBLIC (extension logins are cluster-wide).
await admin.query("REVOKE CONNECT ON DATABASE postgres FROM PUBLIC");
await admin.end();
const probe = new pg.Client({ connectionString: conn("postgres") });
await probe.connect();
await probe.query(
  "CREATE SCHEMA benchmark_stats; CREATE EXTENSION pg_stat_statements WITH SCHEMA benchmark_stats; SET search_path TO benchmark_stats, public",
);
await probe.query(
  "BEGIN; SET LOCAL capybara.bootstrap_owner_password='bench'; SET LOCAL capybara.bootstrap_runtime_password='bench'; SET LOCAL capybara.bootstrap_provisioner_password='bench'; " +
    readFileSync("docker/db-roles.sql", "utf8") +
    " COMMIT;",
);
const runtimeUrl = conn("capybara_runtime");
const masterKey = Buffer.alloc(32, 7).toString("base64");
const config = KernelConfigSchema.parse({
  db: {
    url: runtimeUrl,
    // the worker role reconciles extension logins
    provisionerUrl: conn("capybara_provisioner"),
    rls: mode === "enforce" ? "enforce" : "off",
    poolMax: 10,
  },
  redis: { url: `redis://127.0.0.1:${BENCH_REDIS_PORT}/${BENCH_REDIS_DB}` },
  roles: ["api", "worker"],
  log: { level: "error" },
  masterKey,
  http: { port: 0, principalRequestsPerMinute: 1000000 },
  extensions: [
    "plugins/model-fake/src/index.ts",
    "packages/kernel/test/fixtures/plugins/tools-count/index.ts",
  ].map((path) => new URL(`../../../${path}`, import.meta.url).pathname),
  extensionPermissions: { autoApprove: true },
  marketplaces: { official: { enabled: false } },
});
// Use the test harness trust path for the two repository source fixtures.
const fixtureTrust = { [KERNEL_FIXTURE_TRUST]: true } as const;
// The owner migrates; each declared extension's login is desired active (as an approval would),
// then reconciled through the provisioner like init.
await migrate(conn("capybara_owner"), { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
await probe.query(
  `INSERT INTO capybara.extension_db_logins (name, desired)
   SELECT unnest($1::text[]), 'active' ON CONFLICT (name) DO NOTHING`,
  [[...(await declaredExtensionNames(config.extensions, undefined, fixtureTrust))]],
);
const cli = await openExtensionCli({ ...config, extensions: [] }, createLogger("error"), {
  modules: [ExtensionDbLoginReconcileModule],
});
try {
  const results = await cli.app.get(ExtensionDbLoginReconciler).reconcileAllActive();
  const unready = results.filter((result) => result.outcome !== "ready");
  if (unready.length > 0) throw new Error(`extension logins not ready: ${JSON.stringify(unready)}`);
} finally {
  await cli.close();
}
await migrateAll(
  { ...config, db: { ...config.db, migrationUrl: conn("capybara_owner") } },
  fixtureTrust,
);
const loginRows = new pg.Pool({ connectionString: runtimeUrl, max: 1 });
const modelFake = await extensionDbIdentity(config.db, {
  rows: async (extension) =>
    (
      await loginRows.query(
        `SELECT state, password_revision, password_master_key_id, password_sealed, pending_revision,
           pending_master_key_id, pending_password_sealed
         FROM capybara.extension_db_logins WHERE name = $1`,
        [extension],
      )
    ).rows[0],
  keyring: createKeyring(Buffer.from(masterKey, "base64"), []),
}).resolve("model-fake");
await loginRows.end();
if (mode === "off") {
  // The #1279 control had dark policies. Reproduce that state in this disposable database.
  await probe.query(`
    DO $$
    DECLARE target record;
    BEGIN
      FOR target IN
        SELECT c.relname
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'capybara' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
      LOOP
        EXECUTE format(
          'ALTER TABLE ONLY capybara.%I DISABLE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY',
          target.relname
        );
      END LOOP;
    END
    $$;
  `);
}
const runtimeProbe = new pg.Client({ connectionString: runtimeUrl });
const extensionProbe = new pg.Client({ connectionString: modelFake.url });
for (const client of [runtimeProbe, extensionProbe]) {
  await client.connect();
  console.error(
    "role",
    (
      await client.query(`select current_user, rolsuper, rolbypassrls,
    has_schema_privilege(current_user,'capybara','USAGE') as kernel_schema_usage
    from pg_roles where rolname = current_user`)
    ).rows,
  );
  if (client === runtimeProbe) {
    const rtt: number[] = [];
    for (let i = 0; i < 100; i++) {
      const start = performance.now();
      await client.query("SELECT 1");
      rtt.push(performance.now() - start);
    }
    rtt.sort((a, b) => a - b);
    console.error("app-to-Postgres SELECT 1 RTT ms", { p50: rtt[50], p95: rtt[95], p99: rtt[99] });
  }
  await client.end();
}

const app = await startKernelApp(
  config,
  { ...fixtureTrust, env: {}, logger: createLogger("error") },
  { signals: new EventEmitter() },
);

try {
  app.get(LockedIntervalScheduler).stop("run-orphan-check");
  const base = `http://127.0.0.1:${kernelAppPort(app)}`;
  const credentials = { login: "rls-bench", password: "correct horse battery" };
  const { id: account } = await app.get(AccountsService).createLocal({
    ...credentials,
    displayName: "RLS benchmark",
  });
  // Org creation requires a web session. Keep the measured workload on its personal token.
  const headers = { "content-type": "application/json", "x-capybara-csrf": "1" };
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers,
    body: JSON.stringify(credentials),
  });
  if (!login.ok) throw new Error(`Benchmark login failed: ${login.status}`);
  await login.body?.cancel();
  const cookie = login.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${ACCESS_COOKIE}=`))
    ?.split(";", 1)[0];
  if (!cookie) throw new Error("Benchmark login did not issue a session cookie");
  const req = async <Result>(path: string, payload?: unknown): Promise<Result> => {
    const response = await fetch(`${base}/api/v1${path}`, {
      method: payload === undefined ? "GET" : "POST",
      headers: { ...headers, cookie },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    if (!response.ok) throw new Error(`${path} ${response.status}: ${await response.text()}`);
    return (await response.json()) as Result;
  };
  const createFixtureOrg = async (name: string) => {
    const { org } = await req<{ org: { id: string } }>("/orgs", { name });
    await probe.query(
      `INSERT INTO capybara.component_org_switches (kind, org_id, component_id, enabled)
       VALUES ('extension', $1, 'model-fake', true), ('extension', $1, 'tools-count', true)`,
      [org.id],
    );
    const { agent } = await req<{ agent: { id: string } }>(`/orgs/${org.id}/agents`, {
      definition: {
        name: "Bench agent",
        instructions: "Run the requested tools.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: builtinsOff(),
      },
      visibility: "org",
    });
    return { org: org.id, agent: agent.id };
  };
  const { org, agent } = await createFixtureOrg("Benchmark A");
  const other = await createFixtureOrg("Benchmark B");
  const conv = async (org: string, agent: string) => {
    const { conversation } = await req<{ conversation: { id: string } }>(
      `/orgs/${org}/conversations`,
      { agentId: agent },
    );
    return conversation.id;
  };
  const main = await conv(org, agent);
  const turnConv = await conv(org, agent);
  const sibling = await conv(other.org, other.agent);
  const fixture = [
    { conversation: main, org },
    { conversation: sibling, org: other.org },
  ];
  for (const seed of fixture) {
    await probe.query(
      `INSERT INTO capybara.conversation_events (conversation_id, org_id, seq, type, payload)
        SELECT $1, $2, seq, 'user_message', '{"content":[{"type":"text","text":"RLS benchmark fixture message"}]}'::jsonb
        FROM generate_series(1, 200) AS seq`,
      [seed.conversation, seed.org],
    );
    await probe.query(
      "UPDATE capybara.conversations SET last_seq=200, consumed_seq=200 WHERE id=$1",
      [seed.conversation],
    );
  }
  for (let i = 0; i < 48; i++) await conv(org, agent);
  await probe.query("ANALYZE");
  const { events } = await req<{ events: unknown[] }>(
    `/orgs/${org}/conversations/${main}/events?limit=200`,
  );
  if (events.length !== 200) throw new Error(`Expected 200 fixture events, got ${events.length}`);
  const turnMessage =
    "tools:" +
    JSON.stringify([1, 2, 3].map((n) => ({ name: "plugin__tools-count__count", input: { n } })));
  const { token } = await app
    .get(ApiTokenService)
    .createPersonal(account, { name: "RLS benchmark" });
  const before = toolsCountState().count;
  const child = spawn(
    "pnpm",
    [
      "exec",
      "tsx",
      "tools/dev/rls-measure.ts",
      "--seconds",
      seconds,
      "--vus",
      vus,
      "--turns",
      turns,
      "--label",
      mode,
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL:
          conn("postgres") +
          "?options=" +
          encodeURIComponent("-c search_path=benchmark_stats,public"),
        KERNEL_URL: base,
        TOKEN: token,
        ORG_ID: org,
        CONVERSATION_ID: main,
        TURN_CONVERSATION_ID: turnConv,
        TURN_MESSAGE: turnMessage,
      },
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  if (code !== 0) throw new Error(`benchmark exited ${code}`);
  const successfulTools = toolsCountState().count - before;
  if (successfulTools !== Number(turns) * 3)
    throw new Error(`expected 3 tool calls per turn, got ${successfulTools}`);
  console.error("successful tool executions", successfulTools);
} finally {
  await closeKernelApp(app);
  await probe.end();
  // capybara_provisioner owns handoff tables in one database at a time: the next mode's
  // database runs db-roles.sql again.
  const cleanup = new pg.Client({ connectionString: conn("postgres", "postgres") });
  await cleanup.connect();
  await cleanup.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await cleanup.end();
}
