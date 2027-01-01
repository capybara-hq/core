import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  testDbRolesConfig,
} from "@capybara-hq/testing";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { type Kysely, sql } from "kysely";
import { expect, vi } from "vitest";
import {
  buildKernelApp,
  closeKernelApp,
  KERNEL_FIXTURE_TRUST,
  type KernelAppOptions,
  kernelAppHttp,
  kernelAppPort,
  startBuiltKernelApp,
  startKernelApp,
} from "../../src/app.js";
import {
  type KernelConfig,
  KernelConfigSchema,
  MARKETPLACE_OFFICIAL_URL_DEFAULT,
} from "../../src/config/schema.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import type { KernelHttp } from "../../src/http/app.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockedIntervalScheduler } from "../../src/infra/schedule/locked-interval.js";
import { createLogger } from "../../src/log.js";
import { runJobId } from "../../src/runtime/run-queue.js";
import { ConnectorReferences } from "../../src/tools/connector-references.js";
import { builtinsOff } from "./disabled-tools.js";
import { asUser, cookieJar } from "./http.js";
import { MODEL_FAKE } from "./model-plugins.js";

/**
 * 运行编排测试的公共辅助（Task 11；Task 12 换用 LangGraphLoop 时复用，把 loop 作为参数传入）。
 */

/** 测试用模型供应商 `model-looper`（每步都返回工具调用，见 fixture 注释）。 */
export const MODEL_LOOPER = fileURLToPath(
  new URL("../fixtures/plugins/model-looper/index.ts", import.meta.url),
);

export const PW = "correct horse battery";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询直到 fn 返回真值（非 null / undefined / false）；超时抛错。 */
export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
  label = "condition",
  stepMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(stepMs);
  }
}

/**
 * 等 IM 卡片的消息 id 记进 `channel_card_messages`。它在卡片发出之后的事务里才写，记下之前的点击按
 * 「卡片不在这个会话」处理（只回「不能处理」）——测试点卡片之前要等到这一步，不能只看平台收到了卡片。
 */
export async function cardRecorded(
  db: KernelSchemaDb,
  card: { messageId: string } | { kind: "approval" | "question" },
  timeoutMs = 20_000,
): Promise<void> {
  await waitFor(
    async () => {
      const q = db.selectFrom("channel_card_messages").select("card_id");
      const row = await ("messageId" in card
        ? q.where("message_id", "=", card.messageId)
        : q.where("card_kind", "=", card.kind)
      ).executeTakeFirst();
      return row !== undefined;
    },
    timeoutMs,
    "card message row",
  );
}

/**
 * Default PostgreSQL connect timeout for integration test kernels: gives loaded CI runners more
 * than the 5 s production default to complete initial handshakes against the shared test container
 * (kept distinct from 30_000 ms, which `model-call.test.ts` intercepts as its retry-after timer).
 */
const TEST_PG_CONNECT_TIMEOUT_MS = 25_000;
const DEFAULT_DB_CONNECT_TIMEOUT_MS = KernelConfigSchema.shape.db.parse({
  url: "postgres://placeholder",
}).connectTimeoutMs;

/** Raise the schema's 5 s production default for test kernels while keeping explicit overrides. */
function withTestConnectTimeout(config: KernelConfig): KernelConfig {
  if (config.db.connectTimeoutMs !== DEFAULT_DB_CONNECT_TIMEOUT_MS) return config;
  return { ...config, db: { ...config.db, connectTimeoutMs: TEST_PG_CONNECT_TIMEOUT_MS } };
}

/** Test kernel config: loads model-fake and model-looper; `db`, `runtime` and other fields can be overridden. */
export function runConfig(
  urls: { pg: string; redis: string },
  overrides: Record<string, unknown> & {
    db?: Partial<KernelConfig["db"]>;
    runtime?: Partial<KernelConfig["runtime"]>;
    marketplaces?: Record<string, unknown> & { official?: Record<string, unknown> };
    http?: Partial<KernelConfig["http"]>;
  } = {},
): KernelConfig {
  const { db, runtime, marketplaces, http, ...rest } = overrides;
  return KernelConfigSchema.parse({
    db: {
      url: urls.pg,
      poolMax: 5,
      connectTimeoutMs: TEST_PG_CONNECT_TIMEOUT_MS,
      // a prepared database's provisioner, for the worker's login reconcile
      ...testDbRolesConfig(db?.url ?? urls.pg),
      ...db,
    },
    redis: { url: urls.redis },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    // loopback only, as the testing package's kernels; other `http` fields are merged in
    http: { port: 0, host: "127.0.0.1", ...http },
    extensions: [MODEL_FAKE, MODEL_LOOPER],
    extensionPermissions: { autoApprove: true },
    // Only crash recovery tests should shorten jobLockMs. A missed renewal during a tool
    // call can otherwise leave a healthy worker's result unknown under load.
    runtime: { stalledIntervalMs: 1000, ...runtime },
    // The official marketplace is on by default and on the internet: off unless a test turns it on
    // (other marketplace settings are merged in).
    marketplaces: { ...marketplaces, official: { enabled: false, ...marketplaces?.official } },
    // Fake servers run on loopback: ctx.net may reach them (a test overrides `net` to assert refusals)
    net: { allowInsecureLoopback: true },
    ...rest,
  });
}

/** Give serving test applications the prepared runtime login for their disposable database. */
export async function prepareRlsTestConfig(
  config: KernelConfig,
  resolveFrom?: string,
): Promise<KernelConfig> {
  const sized = withTestConnectTimeout(config);
  if (sized.extensions.length > 0) {
    await registerTestExtensionNames(
      await ExtensionHost.declaredNames(sized.extensions, {
        [KERNEL_FIXTURE_TRUST]: true,
        ...(resolveFrom !== undefined && { resolveFrom }),
      }),
    );
  }
  return {
    ...sized,
    db: await prepareRlsTestDb(sized.db, undefined, { masterKey: sized.masterKey }),
  };
}

const silent = () => createLogger("error", { write: () => {} });

/** The kernel's Nest application. */
export type KernelApp = NestFastifyApplication;

/** A kernel a test started ({@link startKernel}); reach its services with `app.get(Class)`. */
export interface TestKernel {
  /** The kernel's Nest application. */
  readonly app: KernelApp;
  /** In-process HTTP: `inject` requests, list the routes. */
  readonly http: KernelHttp;
  /** The port listened on; undefined before the start finished and after the stop. */
  readonly port: number | undefined;
  /** Stops the kernel (the stop phases within their budgets, then Redis and the pool); idempotent. */
  close(): Promise<void>;
}

/** A kernel built but not started ({@link buildKernel}). */
export interface BuiltKernel extends TestKernel {
  /** Runs the start sequence and listens on `config.http.port`; a failure closes the kernel. */
  start(): Promise<void>;
}

/** What the kernel test helpers take: the application options; `env` / `logger` have defaults. */
export type TestKernelOptions = KernelAppOptions & {
  /** Only for a test about the real default: allow the official marketplace at its real URL. */
  allowOfficialMarketplace?: boolean;
};

function assertOffline(config: KernelConfig, allowOfficialMarketplace: boolean | undefined): void {
  const o = config.marketplaces.official;
  if (
    allowOfficialMarketplace !== true &&
    o.enabled &&
    o.url === MARKETPLACE_OFFICIAL_URL_DEFAULT
  ) {
    throw new Error(
      "test kernel config would fetch the real official marketplace: set " +
        "marketplaces.official.enabled to false or point marketplaces.official.url at a fake " +
        "(runConfig does the first)",
    );
  }
}

/**
 * Test kernels throw on a reused outbox job id with different data (transactional outbox spec §4);
 * an override the test passes for the same seam wins (Nest keeps the last provider of a token).
 */
function strictOutbox(opts: KernelAppOptions): KernelAppOptions {
  return {
    ...opts,
    overrides: [...(opts.overrides ?? [])],
  };
}

/** The {@link TestKernel} view of a kernel application. */
/**
 * Test only: exposes a test kernel's connector reference registry to in-memory connector fixtures
 * that play their own server (`mem-connector`), which resolve their references through it as
 * `ctx.net` would; returns the removal.
 */
function exposeConnectorReferences(app: KernelApp): () => void {
  const g = globalThis as { __testConnectorReferences?: Set<Pick<ConnectorReferences, "claim">> };
  g.__testConnectorReferences ??= new Set();
  const registries = g.__testConnectorReferences;
  const references = app.get(ConnectorReferences);
  registries.add(references);
  return () => registries.delete(references);
}

function testKernelOf(app: KernelApp): TestKernel {
  const unexpose = exposeConnectorReferences(app);
  return {
    app,
    http: kernelAppHttp(app),
    get port() {
      return kernelAppPort(app);
    },
    close: () => {
      unexpose();
      return closeKernelApp(app);
    },
  };
}

/**
 * Builds a kernel without starting it (logs discarded unless `logger` is given): for tests that
 * reach the application before its start sequence, or that expect the start to fail. `start()`
 * runs the production start (`startBuiltKernelApp`, with a signal source of its own): the start
 * sequence, then listen; a failure closes the kernel and is rethrown. It may be called once.
 */
export async function buildKernel(
  config: KernelConfig,
  opts: TestKernelOptions = {},
): Promise<BuiltKernel> {
  return buildKernelWithConfig(await prepareRlsTestConfig(config, opts.resolveFrom), opts);
}

/** Tests of migration login and connection startup supply the precise config being exercised. */
export async function buildKernelWithConfig(
  config: KernelConfig,
  opts: TestKernelOptions = {},
): Promise<BuiltKernel> {
  const { allowOfficialMarketplace, ...appOpts } = opts;
  assertOffline(config, allowOfficialMarketplace);
  const app = await buildKernelApp(config, {
    env: {},
    logger: silent(),
    [KERNEL_FIXTURE_TRUST]: true,
    ...strictOutbox(appOpts),
  });
  let started = false;
  return {
    ...testKernelOf(app),
    get port() {
      return kernelAppPort(app);
    },
    async start() {
      if (started) throw new Error("kernel already started; start() may be called once");
      started = true;
      await startBuiltKernelApp(app, config, { signals: new EventEmitter() });
    },
  };
}

/**
 * Creates and starts a kernel with `startKernelApp` (logs discarded unless `logger` is given). It
 * gets a signal source of its own, so it never handles the process's SIGTERM / SIGINT.
 */
export async function startKernel(
  config: KernelConfig,
  opts: TestKernelOptions = {},
): Promise<TestKernel> {
  const { allowOfficialMarketplace, ...appOpts } = opts;
  assertOffline(config, allowOfficialMarketplace);
  const app = await startKernelApp(
    await prepareRlsTestConfig(config, opts.resolveFrom),
    { env: {}, logger: silent(), [KERNEL_FIXTURE_TRUST]: true, ...strictOutbox(appOpts) },
    { signals: new EventEmitter() },
  );
  return testKernelOf(app);
}

/**
 * Like {@link startKernel}, with the named `@LockedInterval` jobs never run by their timers: they
 * are stopped at bootstrap, before the worker opens the schedule gate. Interval ticks are
 * epoch-aligned, so even an hourly job fires at every full hour of the wall clock; a test that
 * calls a job's body itself and counts what it did would race the tick that lands in it.
 */
export async function startKernelUnscheduled(
  config: KernelConfig,
  jobs: readonly string[],
  opts: TestKernelOptions = {},
): Promise<TestKernel> {
  const built = await buildKernel(config, opts);
  const scheduler = built.app.get(LockedIntervalScheduler);
  const bootstrap = scheduler.onApplicationBootstrap.bind(scheduler);
  const hook = vi.spyOn(scheduler, "onApplicationBootstrap").mockImplementation(() => {
    bootstrap();
    for (const job of jobs) {
      if (scheduler.periodOf(job) === undefined) throw new Error(`no @LockedInterval job ${job}`);
      scheduler.stop(job);
    }
  });
  try {
    await built.start();
  } finally {
    hook.mockRestore();
  }
  return built;
}

export type Req = ReturnType<typeof asUser>;

export async function session(k: Pick<TestKernel, "http">, login: string): Promise<Req> {
  const req = asUser(k.http, cookieJar());
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return req;
}

/** Backdates authentication without expiring the test account's access or refresh token. */
export async function ageSessionAuthentication(db: KernelSchemaDb, accountId: string) {
  await db
    .updateTable("sessions")
    .set("authenticated_at", sql<Date>`now() - interval '10 minutes'`)
    .where("account_id", "=", accountId)
    .execute();
}

export async function reauthenticate(req: Req) {
  const response = await req({
    method: "POST",
    url: "/api/v1/auth/reauth",
    payload: { password: PW },
  });
  expect(response.statusCode, response.body).toBe(200);
}

/** Creates an org as `req`'s user (its owner); returns its id. No extension is on there. */
export async function createOrg(req: Req, name = "Acme"): Promise<string> {
  const res = await req({ method: "POST", url: "/api/v1/orgs", payload: { name } });
  expect(res.statusCode).toBe(201);
  return (res.json() as { org: { id: string } }).org.id;
}

/**
 * {@link createOrg}, then every model provider and device provider `k` loaded switched on there
 * ({@link enableModelProviders}, {@link enableDeviceProviders}): a provider is on only in the orgs
 * that enabled it, and a test that saves or runs an agent needs its provider (and its device's).
 */
export async function createOrgWithProviders(
  k: Pick<TestKernel, "app">,
  req: Req,
  name = "Acme",
): Promise<string> {
  const orgId = await createOrg(req, name);
  await enableModelProviders(k, orgId);
  await enableDeviceProviders(k, orgId);
  return orgId;
}

/**
 * Switches on in `orgId` every `device-provider` extension this kernel has loaded (a device can
 * be used only while its provider is on in its org): for orgs a test creates without
 * {@link createOrgWithProviders}. With exactly one loaded, it also becomes the org's default
 * device provider (`deviceDefaultProvider`), so a person's default device can be made; with
 * several the test chooses.
 */
export async function enableDeviceProviders(
  k: Pick<TestKernel, "app">,
  orgId: string,
): Promise<void> {
  const pool = k.app.get(KernelDb).pool;
  const plugins = [
    ...new Set(
      k.app
        .get(ExtensionHost)
        .list("device-provider")
        .map((e) => e.plugin),
    ),
  ];
  await enableExtensions(pool, orgId, ...plugins);
  if (plugins.length === 1) {
    await sql`UPDATE capybara.orgs
      SET settings = COALESCE(settings, '{}'::jsonb)
        || jsonb_build_object('deviceDefaultProvider', ${plugins[0]}::text)
      WHERE id = ${orgId}`.execute(pool);
  }
}

/** A fixture can serve before this replica sees its committed grants. Refresh before
 * direct ctx calls so a delayed poll cannot invalidate their lease mid-write. */
export async function observeFixtureGrants(k: Pick<TestKernel, "app">): Promise<void> {
  expect(await k.app.get(ExtensionHost)["grantEpoch"].refreshAfterCommit()).toBeDefined();
}

/** Toggle an existing fixture switch and settle the epoch before using the restored grant. */
export async function setFixtureExtensionEnabled<DB>(
  k: Pick<TestKernel, "app">,
  db: Kysely<DB>,
  orgId: string,
  plugin: string,
  enabled: boolean,
): Promise<void> {
  await withOrgScope(orgId, () =>
    sql`UPDATE capybara.component_org_switches SET enabled = ${enabled}
      WHERE kind = 'extension' AND component_id = ${plugin} AND org_id = ${orgId}`.execute(db),
  );
  if (enabled) await observeFixtureGrants(k);
}

/** Switches the named extensions on in `orgId` (a row of the org's own switch). */
export async function enableExtensions(
  // biome-ignore lint/suspicious/noExplicitAny: any pool handle
  db: Kysely<any>,
  orgId: string,
  ...plugins: string[]
): Promise<void> {
  await withOrgScope(orgId, async () => {
    for (const plugin of plugins) {
      // A catalog extension follows its single source, so fixture enablement opts into that bundle.
      await sql`
        WITH source AS (
          SELECT catalog_item_id AS item_id FROM capybara.extension_installs
          WHERE name = ${plugin} AND catalog_item_id IS NOT NULL
          UNION
          SELECT item_id FROM capybara.extension_catalog_sources WHERE plugin = ${plugin}
        )
        INSERT INTO capybara.catalog_item_org_switches (item_id, org_id, enabled)
        SELECT item.id, ${orgId}, true
        FROM source JOIN capybara.catalog_items AS item ON item.id = source.item_id
        WHERE item.deleted_at IS NULL AND item.builtin = false
          AND (SELECT count(*) FROM source JOIN capybara.catalog_items AS i
               ON i.id = source.item_id WHERE i.deleted_at IS NULL) = 1
        ON CONFLICT (item_id, org_id) DO UPDATE SET enabled = true
      `.execute(db);
      await sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
        VALUES ('extension', ${plugin}, ${orgId}, true)
        ON CONFLICT (kind, component_id, org_id) DO UPDATE SET enabled = true`.execute(db);
    }
  });
}

/**
 * Switches on in `orgId` every `model-provider` extension this kernel has loaded (a model provider
 * is on only in the orgs that enabled it): for orgs a test creates without {@link createOrg}.
 */
export async function enableModelProviders(
  k: Pick<TestKernel, "app">,
  orgId: string,
): Promise<void> {
  await enableExtensions(
    k.app.get(KernelDb).pool,
    orgId,
    ...new Set(
      k.app
        .get(ExtensionHost)
        .list("model-provider")
        .map((e) => e.plugin),
    ),
  );
}

/**
 * Switches on, in `orgId`, every `connector@1` extension this kernel has loaded (connectors can be
 * created only of kinds whose extension the org has enabled).
 */
export async function enableConnectorExtensions(
  k: Pick<TestKernel, "app">,
  orgId: string,
): Promise<void> {
  await enableExtensions(
    k.app.get(KernelDb).pool,
    orgId,
    ...k.app
      .get(ExtensionHost)
      .list("connector")
      .map((e) => e.plugin),
  );
}

export async function createAgent(
  req: Req,
  orgId: string,
  model: { provider: string; model: string } = { provider: "model-fake", model: "fake-1" },
): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      // every builtin off: run orchestration tests look at M2 behaviour only (tools are on by
      // default; an agent with its default builtins is in test/tools/ask-user.test.ts)
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model,
        disabledTools: builtinsOff(),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

/** Existing run fixtures use the owner's default workspace when the org offers one. */
export async function createConv(req: Req, orgId: string, agentId: string): Promise<string> {
  const list = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/devices` });
  expect(list.statusCode, list.body).toBe(200);
  const { defaultId } = list.json() as { defaultId: string | null };
  return createWithPick(req, orgId, agentId, defaultId ?? undefined);
}

export async function createWithPick(
  req: Req,
  orgId: string,
  agentId: string,
  deviceId?: string,
): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations`,
    payload: { agentId, ...(deviceId && { deviceId }) },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { conversation: { id: string } }).conversation.id;
}

/** 发一条消息，返回它的 seq。 */
export async function postMessage(
  req: Req,
  orgId: string,
  convId: string,
  text: string,
): Promise<number> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/${convId}/messages`,
    payload: { text },
  });
  expect(res.statusCode).toBe(202);
  return (res.json() as { event: { seq: number } }).event.seq;
}

/** 读会话全部事件（直接查库）。 */
export async function eventsOf(db: KernelSchemaDb, convId: string): Promise<ConversationEvent[]> {
  const rows = await db
    .selectFrom("conversation_events")
    .select(["conversation_id", "seq", "type", "run_id", "payload", "created_at"])
    .where("conversation_id", "=", convId)
    .orderBy("seq")
    .execute();
  return rows.map(
    (r) =>
      ({
        conversationId: r.conversation_id,
        seq: Number(r.seq),
        type: r.type,
        runId: r.run_id,
        payload: r.payload,
        createdAt: r.created_at,
      }) as ConversationEvent,
  );
}

/** 等到会话里出现满足条件的事件，返回该事件。 */
export function waitForEvent(
  db: KernelSchemaDb,
  convId: string,
  pred: (e: ConversationEvent) => boolean,
  timeoutMs = 10_000,
  label = "event",
): Promise<ConversationEvent> {
  return waitFor(async () => (await eventsOf(db, convId)).find(pred), timeoutMs, label);
}

/** 等到会话的第 n 个终态事件（run_finished / run_failed / run_aborted）出现。 */
export function waitForTerminal(
  db: KernelSchemaDb,
  convId: string,
  n = 1,
  timeoutMs = 15_000,
): Promise<ConversationEvent[]> {
  return waitFor(
    async () => {
      const t = (await eventsOf(db, convId)).filter((e) =>
        ["run_finished", "run_failed", "run_aborted"].includes(e.type),
      );
      return t.length >= n ? t : null;
    },
    timeoutMs,
    `${n} terminal event(s)`,
  );
}

export async function consumedSeq(db: KernelSchemaDb, convId: string): Promise<number> {
  const r = await db
    .selectFrom("conversations")
    .select("consumed_seq")
    .where("id", "=", convId)
    .executeTakeFirstOrThrow();
  return Number(r.consumed_seq);
}

export async function runsOf(
  db: KernelSchemaDb,
  convId: string,
): Promise<{ id: string; status: string }[]> {
  return db
    .selectFrom("runs")
    .select(["id", "status"])
    .where("conversation_id", "=", convId)
    .orderBy("created_at")
    .execute();
}

/**
 * Wait until the BullMQ job that ran `runId` has finished (run jobs use `removeOnComplete` /
 * `removeOnFail`, so finished = gone). The job id is `runs.job_id` for resumed runs, else derived from
 * the trigger message. Use it after a run reads `waiting`: `WaitsService.suspend()` sets `waiting`
 * first, then schedules the timeout and re-checks whether the wait is already settled (resuming if
 * so), all inside the job. Only once the job is gone is the run idle in `waiting`.
 */
export async function waitForRunJobDone(
  db: KernelSchemaDb,
  queue: { getJob(id: string): Promise<unknown> },
  runId: string,
  timeoutMs = 10_000,
): Promise<void> {
  const run = await db
    .selectFrom("runs")
    .select(["conversation_id", "trigger_seq", "job_id"])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  const jobId = run.job_id ?? runJobId(run.conversation_id, Number(run.trigger_seq));
  await waitFor(
    async () => (await queue.getJob(jobId)) == null,
    timeoutMs,
    `run job ${jobId} done`,
  );
}

/** A gate that can be opened from outside. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}
