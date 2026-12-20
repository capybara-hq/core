import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdir, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import {
  AccountsModule,
  AccountsService,
  type ApprovalScope,
  asPlatform,
  type BootstrapApproval,
  BootstrapReviewService,
  bootstrapRevisionDisplay,
  type ConversationEvent,
  closeKernelApp,
  createLogger,
  declaredExtensionNames,
  ExtensionRevisionGrants,
  KERNEL_FIXTURE_TRUST,
  type KernelConfig,
  KernelConfigSchema,
  type KernelHttp,
  type KernelSchemaDb,
  kernelAppHttp,
  kernelAppPort,
  type LogLevel,
  MARKETPLACE_OFFICIAL_URL_DEFAULT,
  type MergedBootstrapManifest,
  openKernelCliOverPool,
  type PurposeRow,
  type RevisionGrant,
  readExtensionPackage,
  revisionReviewHash,
  startKernelApp,
} from "@capybara-hq/kernel";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { type Kysely, sql } from "kysely";
import { type ChannelFixture, channelFixtureOptions } from "./channel-fixture.js";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  TEST_MASTER_KEY,
  testDbRolesConfig,
} from "./rls-test-db.js";
import { type SourceFixtureGrant, sourceFixtureOptions } from "./source-fixture-grant.js";

/**
 * Helpers for extension tests that run a real kernel: in process (`startTestKernel` +
 * `http.inject`) or as two replicas (`createDualReplicaHarness`). They only use the kernel's public
 * API and HTTP routes, so a plugin's tests can use them without reaching into kernel sources.
 */

/** The password `createLocalAccount` gives accounts (and `login` / `joinOrg` use by default). */
export const TEST_PASSWORD = "correct horse battery";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns a value other than null / undefined / false; throws on timeout. */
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
 * A kernel config for tests: the given PG / Redis, a fixed master key, an ephemeral HTTP port on
 * loopback (`http.host` 127.0.0.1; `http` is merged, so a test can widen the host),
 * auto-approved extension permissions, `net.allowInsecureLoopback` (fake servers on loopback),
 * the kernel job lease with frequent stalled-job checks and the official marketplace off
 * (it is on by default and its address is on the internet). `overrides` are top-level config keys
 * and win; `runtime` is merged into the defaults, and `marketplaces` too, so other marketplace
 * settings keep the official one off unless `marketplaces.official` turns it on.
 */
export function testKernelConfig(
  urls: { pg: string; redis: string },
  overrides: Record<string, unknown> & {
    extensions: string[];
    runtime?: Record<string, unknown>;
    marketplaces?: Record<string, unknown> & { official?: Record<string, unknown> };
    http?: Record<string, unknown>;
  },
): KernelConfig {
  return KernelConfigSchema.parse(testKernelConfigInput(urls, overrides));
}

/**
 * The raw (unparsed) input {@link testKernelConfig} parses: plain JSON-safe values, for a process
 * that parses it itself (an isolated replica child).
 */
export function testKernelConfigInput(
  urls: { pg: string; redis: string },
  overrides: Record<string, unknown> & {
    extensions: string[];
    runtime?: Record<string, unknown>;
    marketplaces?: Record<string, unknown> & { official?: Record<string, unknown> };
    http?: Record<string, unknown>;
  },
): Record<string, unknown> {
  const { runtime, marketplaces, http, ...rest } = overrides;
  return {
    // a prepared database's provisioner, for the worker's login reconcile
    db: { url: urls.pg, poolMax: 5, ...testDbRolesConfig(urls.pg) },
    redis: { url: urls.redis },
    masterKey: TEST_MASTER_KEY,
    // loopback only: a test kernel is reached from this machine; `http.host` widens it for a test
    // that reaches the kernel from elsewhere (a container), other `http` fields are merged in
    http: { port: 0, host: "127.0.0.1", ...http },
    extensionPermissions: { autoApprove: true },
    // Only crash recovery tests should shorten jobLockMs. A missed renewal during a tool
    // call can otherwise leave a healthy worker's result unknown under load.
    runtime: { stalledIntervalMs: 1000, ...runtime },
    marketplaces: {
      ...marketplaces,
      official: { enabled: false, ...marketplaces?.official },
    },
    // Fake servers run on loopback: ctx.net may reach them (a test overrides `net` to assert refusals)
    net: { allowInsecureLoopback: true },
    ...rest,
  };
}

/**
 * Throws when `config` would make a test kernel fetch the real official marketplace (enabled, at its
 * default address on the internet): tests turn it off or point it at a fake. A kernel helper calls
 * it before creating anything.
 */
export function assertOfflineOfficialMarketplace(config: KernelConfig, allow = false): void {
  const o = config.marketplaces.official;
  if (allow || !o.enabled || o.url !== MARKETPLACE_OFFICIAL_URL_DEFAULT) return;
  throw new Error(
    "test kernel config would fetch the real official marketplace " +
      `(${MARKETPLACE_OFFICIAL_URL_DEFAULT}): set marketplaces.official.enabled to false, point ` +
      "marketplaces.official.url at a fake, or build the config with testKernelConfig",
  );
}

/**
 * Records a revision grant for an exact package revision (extension permission model, plan task
 * 1.3c): the grant a review or `capybara bootstrap approve` would write, here with source
 * `operator_cli` by default. `tgz` is the package archive: its revision (name, version, sha512) and
 * reviewed rows (purposes, the kernel's migration warnings and full-access rows, realms with their
 * forcing keys for `host`, default `not_configured`) are read from it. Packages that lack purposes
 * cannot be granted (the store refuses them); pass `purposes` to grant an explicit set instead.
 */
export async function grantPackageRevision(
  app: KernelApp,
  tgz: Uint8Array,
  opts: {
    host?: "available" | "not_configured";
    approvalScope?: ApprovalScope;
    source?: "operator_cli" | "operator_config" | "auto" | "review";
    purposes?: PurposeRow[];
  } = {},
): Promise<RevisionGrant> {
  const pkg = await readExtensionPackage(tgz, {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  const scope = opts.approvalScope ?? { mode: "all" };
  const revision = {
    plugin: pkg.section.name,
    version: pkg.section.version,
    sha512: createHash("sha512").update(tgz).digest("hex"),
  };
  const display = bootstrapRevisionDisplay(
    {
      name: revision.plugin,
      version: revision.version,
      origin: "manifest",
      required: false,
      builtin: false,
      scope: scope.mode === "named" ? "optional" : scope.mode,
      sha512: revision.sha512,
      artifact: { kind: "extension", pkg },
    },
    {
      host: opts.host ?? "not_configured",
      authority: "operator",
      previous: undefined,
      // the hash binds the scope the grant records
      approvalScope: scope,
    },
  );
  if (opts.purposes === undefined && display.missingPurposes.length > 0) {
    throw new Error(
      `grantPackageRevision: ${revision.plugin} lacks purposes for ${display.missingPurposes.join(", ")}; pass purposes`,
    );
  }
  return asPlatform("test fixture records a revision grant", () =>
    app.get(ExtensionRevisionGrants).record({
      revision,
      purposes: opts.purposes ?? display.rows.map(({ key, zh, en }) => ({ key, zh, en })),
      ...(opts.purposes === undefined && { realms: display.execution.realms }),
      reviewHash: revisionReviewHash(display),
      approvalScope: scope,
      source: opts.source ?? "operator_cli",
      publisher: { evidence: "pin_only" },
      approvedBy: null,
    }),
  );
}

/**
 * Approves a kernel's bootstrap batch as `capybara bootstrap approve --review-hash` would (source
 * `operator_cli`): reviews `manifest`'s pins (the package store, then the offline `dir`; never the
 * network) and, with `declared`, the config-declared archives, then exchanges the review's hash for
 * the grants. Returns what it granted and skipped (revisions without purposes are skipped).
 */
export async function approveBootstrapReview(
  app: KernelApp,
  opts: { manifest?: MergedBootstrapManifest; dir?: string; declared?: boolean } = {},
): Promise<BootstrapApproval> {
  const service = app.get(BootstrapReviewService);
  return asPlatform("test fixture approves the bootstrap review", async () => {
    const inputs = await service.collect({
      manifest: opts.manifest,
      dir: opts.dir,
      network: false,
      declared: opts.declared ?? false,
    });
    const review = await service.review(inputs);
    return service.approve(inputs, review.hash, "cli");
  });
}

/** The kernel's Nest application (what `createKernelApp` / `startKernelApp` return). */
export type KernelApp = Awaited<ReturnType<typeof startKernelApp>>;

/** A running in-process kernel ({@link startTestKernel}). */
export interface TestKernel {
  /**
   * The kernel's Nest application. Core's own tests reach a kernel service with `app.get(Class)`;
   * a plugin test cannot import kernel classes (`plugin-test-imports`), so it drives the kernel
   * through `http` and the helpers of this package.
   */
  readonly app: KernelApp;
  /** In-process HTTP: `inject` requests, list the routes. */
  readonly http: KernelHttp;
  /**
   * The port the kernel listens on (an ephemeral one with `http.port: 0`); undefined after
   * `close()`.
   */
  readonly port: number | undefined;
  /** Stops the kernel (the stop phases within their budgets, then Redis and the pool); idempotent. */
  close(): Promise<void>;
}

/**
 * Creates and starts an in-process kernel (`startKernelApp`; it listens on `config.http.port`).
 * The kernel gets no process-wide signal handlers: a test stops it with `close()`. Logs are
 * discarded unless `log` is given (JSON lines at `log.level` and above go to `log.write`, e.g. to
 * assert a secret never reaches the log). Extensions named by package resolve from `resolveFrom`
 * (default `process.cwd()`). The test harness runs its repository fixtures in process. The
 * database gets the split roles first ({@link prepareRlsTestDb}): the kernel runs as the
 * restricted runtime login, with each configured extension's login provisioned.
 */
export async function startTestKernel(
  input: KernelConfig,
  opts: {
    resolveFrom?: string;
    log?: { level: LogLevel; write: (line: string) => void };
    /** Only for a test about the real default: allow the official marketplace at its real URL. */
    allowOfficialMarketplace?: boolean;
    channelFixture?: ChannelFixture;
    sourceFixtureGrant?: SourceFixtureGrant;
  } = {},
): Promise<TestKernel> {
  assertOfflineOfficialMarketplace(input, opts.allowOfficialMarketplace);
  if (input.extensions.length > 0) {
    await registerTestExtensionNames(
      await declaredExtensionNames(input.extensions, opts.resolveFrom, {
        [KERNEL_FIXTURE_TRUST]: true,
      }),
    );
  }
  const config: KernelConfig = {
    ...input,
    db: await prepareRlsTestDb(input.db, undefined, { masterKey: input.masterKey }),
  };
  const app = await startKernelApp(
    config,
    {
      env: {},
      [KERNEL_FIXTURE_TRUST]: true,
      ...(await sourceFixtureOptions(opts.sourceFixtureGrant, config.extensions)),
      ...(await channelFixtureOptions(opts.channelFixture, config.extensions)),
      logger: createLogger(opts.log?.level ?? "error", { write: opts.log?.write ?? (() => {}) }),
      ...(opts.resolveFrom !== undefined && { resolveFrom: opts.resolveFrom }),
    },
    // A signal source of its own: a test kernel never handles the process's SIGTERM / SIGINT
    { signals: new EventEmitter() },
  );
  return testKernelOf(app);
}

/** The {@link TestKernel} view of a started kernel application. */
export function testKernelOf(app: KernelApp): TestKernel {
  return {
    app,
    http: kernelAppHttp(app),
    get port() {
      return kernelAppPort(app);
    },
    close: () => closeKernelApp(app),
  };
}

/** Options of a {@link KernelRequest} call (`http.inject` options; `csrf: false` drops the header). */
export type KernelRequestOptions = Parameters<KernelHttp["inject"]>[0] & { csrf?: boolean };
export type KernelResponse = Awaited<ReturnType<KernelHttp["inject"]>>;

/**
 * A signed-in user's request function: `http.inject` with the session cookies (kept from each
 * response) and the `X-Capybara-Csrf` header.
 */
export type KernelRequest = (opts: KernelRequestOptions) => Promise<KernelResponse>;

/** A request function with its own cookie jar (signed out until a response sets cookies). */
export function cookieRequest(http: KernelHttp): KernelRequest {
  const jar = new Map<string, string>();
  return async ({ csrf = true, ...opts }) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    const res = await http.inject({
      ...opts,
      headers: {
        ...(cookie !== "" && { cookie }),
        ...(csrf && { "x-capybara-csrf": "1" }),
        ...(opts.headers as Record<string, string> | undefined),
      },
    });
    const set = res.headers["set-cookie"];
    for (const raw of set === undefined ? [] : Array.isArray(set) ? set : [String(set)]) {
      const [pair = "", ...attrs] = raw.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = decodeURIComponent(pair.slice(eq + 1).trim());
      const gone = value === "" || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a));
      if (gone) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
}

function expectStatus(res: KernelResponse, status: number, what: string): void {
  if (res.statusCode !== status) {
    throw new Error(`${what}: expected HTTP ${status}, got ${res.statusCode}: ${res.body}`);
  }
}

/**
 * Creates a local account with {@link TEST_PASSWORD}; returns its id. `opts.superAdmin` makes it a
 * super admin (the platform's admin routes, e.g. revoking an extension's grant).
 */
export async function createLocalAccount(
  db: KernelSchemaDb,
  login: string,
  displayName = login,
  opts: { superAdmin?: boolean; password?: string } = {},
): Promise<string> {
  // the accounts module over the caller's Kysely; closing the context leaves it open
  const app = await openKernelCliOverPool(db, {
    logger: createLogger("error"),
    modules: [AccountsModule],
  });
  try {
    return (
      await app.get(AccountsService).createLocal({
        login,
        password: opts.password ?? TEST_PASSWORD,
        displayName,
        ...(opts.superAdmin === true && { superAdmin: true }),
      })
    ).id;
  } finally {
    await app.close();
  }
}

/** Signs in over HTTP and returns the user's request function. */
export async function login(
  k: Pick<TestKernel, "http">,
  name: string,
  password = TEST_PASSWORD,
): Promise<KernelRequest> {
  const req = cookieRequest(k.http);
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login: name, password },
  });
  expectStatus(res, 200, `login ${name}`);
  return req;
}

/** Creates an org as `req`'s user (who becomes its owner); returns its id. */
export async function createOrg(req: KernelRequest, name = "Acme"): Promise<string> {
  const res = await req({ method: "POST", url: "/api/v1/orgs", payload: { name } });
  expectStatus(res, 201, "create org");
  return (res.json() as { org: { id: string } }).org.id;
}

/** A file {@link uploadLibraryFile} uploads. */
export interface LibraryFileUpload {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

/**
 * Uploads a file to `req`'s user's file library in `orgId` as the web does (`POST
 * /api/v1/orgs/:orgId/files` with purpose `library` and the bytes' sha256, the bytes through the
 * presigned form the kernel answers, then `POST …/files/:id/finalize`) and returns its `fileId`,
 * ready. Needs a kernel with an object store (`fake-object-store`, or the isolation harness's
 * `storage` option) whose presigned address this process can reach.
 */
export async function uploadLibraryFile(
  req: KernelRequest,
  orgId: string,
  file: LibraryFileUpload,
): Promise<string> {
  const base = `/api/v1/orgs/${encodeURIComponent(orgId)}/files`;
  const created = await req({
    method: "POST",
    url: base,
    payload: {
      name: file.name,
      contentType: file.contentType,
      size: file.bytes.byteLength,
      sha256: createHash("sha256").update(file.bytes).digest("hex"),
      purpose: "library",
    },
  });
  expectStatus(created, 201, `create library file ${file.name}`);
  const { file: view, upload } = created.json() as {
    file: { id: string; status: string };
    upload: {
      method: "PUT" | "POST";
      url: string;
      headers: Record<string, string>;
      fields?: Record<string, string>;
    } | null;
  };
  // the caller already owns these bytes: the kernel made the file on its blob, ready at once
  if (upload === null) return view.id;
  const body = Buffer.from(file.bytes);
  let sent: Response;
  if (upload.method === "PUT") {
    sent = await fetch(upload.url, { method: "PUT", headers: upload.headers, body });
  } else {
    // a POST policy form: the fields first, the file last
    const form = new FormData();
    for (const [key, value] of Object.entries(upload.fields ?? {})) form.append(key, value);
    form.append("file", new Blob([body], { type: file.contentType }));
    sent = await fetch(upload.url, { method: "POST", headers: upload.headers, body: form });
  }
  if (!sent.ok) {
    throw new Error(
      `upload library file ${file.name}: the store answered HTTP ${sent.status}: ${await sent.text()}`,
    );
  }
  const finalized = await req({ method: "POST", url: `${base}/${view.id}/finalize` });
  expectStatus(finalized, 200, `finalize library file ${file.name}`);
  return view.id;
}

/**
 * Enables a loaded extension in one test org through the org admin HTTP switch.
 * Pass an org admin's request function. For a catalog-backed extension, enable its plugin first.
 */
export async function enableOrgExtension(
  req: KernelRequest,
  orgId: string,
  name: string,
): Promise<void> {
  const on = await req({
    method: "PUT",
    url: `/api/v1/orgs/${encodeURIComponent(orgId)}/extensions/${encodeURIComponent(name)}`,
    payload: { enabled: true },
  });
  expectStatus(on, 200, `enable ${name}`);
}

/**
 * Switches on in `orgId`, through the org's extension switch (`PUT
 * /api/v1/orgs/:orgId/extensions/:name`; `req` is an org admin), every model provider the kernel
 * loaded that is not on there yet, and returns their names. A model provider is on only in the
 * orgs that enabled it (like every other extension), so a test that saves or runs an agent in a
 * new org calls this first; `only` limits it to those providers.
 */
export async function enableModelProviders(
  req: KernelRequest,
  orgId: string,
  only?: readonly string[],
): Promise<string[]> {
  const list = await req({ method: "GET", url: `/api/v1/orgs/${orgId}/extensions` });
  expectStatus(list, 200, "list the org's extensions");
  const { extensions } = list.json() as {
    extensions: { plugin: string; enabled: boolean; available: boolean; provides: string[] }[];
  };
  const enabled: string[] = [];
  for (const e of extensions) {
    if (e.enabled || !e.available) continue;
    if (!e.provides.some((p) => p.startsWith("model-provider@"))) continue;
    if (only !== undefined && !only.includes(e.plugin)) continue;
    await enableOrgExtension(req, orgId, e.plugin);
    enabled.push(e.plugin);
  }
  return enabled;
}

/**
 * A new account joins the org through an invitation (created by `owner`, accepted with `login`
 * and {@link TEST_PASSWORD}); returns the account id and its signed-in request function.
 */
export async function joinOrg(
  k: Pick<TestKernel, "http">,
  owner: KernelRequest,
  orgId: string,
  name: string,
  role: "member" | "admin" = "member",
): Promise<{ accountId: string; req: KernelRequest }> {
  const inv = await owner({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/invitations`,
    payload: { role },
  });
  expectStatus(inv, 201, "create invitation");
  const req = cookieRequest(k.http);
  const accepted = await req({
    method: "POST",
    url: `/api/v1/invitations/${(inv.json() as { token: string }).token}/accept`,
    payload: { login: name, password: TEST_PASSWORD, displayName: name },
  });
  expectStatus(accepted, 200, "accept invitation");
  return { accountId: (accepted.json() as { account: { id: string } }).account.id, req };
}

/**
 * Creates an org-visible agent; returns its id. An agent has every tool the org offers unless
 * `disabledTools` turns it off (tools default-on spec), and every skill on in the org unless
 * `disabledSkills` turns it off (skills default-on spec); with several tools model-fake answers
 * ordinary messages instead of calling one.
 */
export async function createAgent(
  req: KernelRequest,
  orgId: string,
  opts: {
    model?: { provider: string; model: string };
    disabledTools?: unknown[];
    disabledSkills?: unknown[];
  } = {},
): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: opts.model ?? { provider: "model-fake", model: "fake-1" },
        disabledTools: opts.disabledTools ?? [],
        ...(opts.disabledSkills !== undefined && { disabledSkills: opts.disabledSkills }),
      },
      visibility: "org",
    },
  });
  expectStatus(res, 201, "create agent");
  return (res.json() as { agent: { id: string } }).agent.id;
}

/** Creates a conversation with the agent; returns its id. */
export async function createConversation(
  req: KernelRequest,
  orgId: string,
  agentId: string,
): Promise<string> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations`,
    payload: { agentId },
  });
  expectStatus(res, 201, "create conversation");
  return (res.json() as { conversation: { id: string } }).conversation.id;
}

/** Posts a user message; returns its event seq. */
export async function postMessage(
  req: KernelRequest,
  orgId: string,
  conversationId: string,
  text: string,
): Promise<number> {
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/conversations/${conversationId}/messages`,
    payload: { text },
  });
  expectStatus(res, 202, "post message");
  return (res.json() as { event: { seq: number } }).event.seq;
}

/** Every event of a conversation, in seq order (read from the database). */
export async function eventsOf(
  db: KernelSchemaDb,
  conversationId: string,
): Promise<ConversationEvent[]> {
  const rows = await db
    .selectFrom("conversation_events")
    .select(["conversation_id", "seq", "type", "run_id", "payload", "created_at"])
    .where("conversation_id", "=", conversationId)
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

/** Waits for the first event matching `pred` and returns it. */
export function waitForEvent(
  db: KernelSchemaDb,
  conversationId: string,
  pred: (e: ConversationEvent) => boolean,
  timeoutMs = 10_000,
  label = "event",
): Promise<ConversationEvent> {
  return waitFor(async () => (await eventsOf(db, conversationId)).find(pred), timeoutMs, label);
}

/** Waits for the conversation's `n`-th terminal event (run_finished / run_failed / run_aborted). */
export function waitForTerminal(
  db: KernelSchemaDb,
  conversationId: string,
  n = 1,
  timeoutMs = 15_000,
): Promise<ConversationEvent[]> {
  return waitFor(
    async () => {
      const t = (await eventsOf(db, conversationId)).filter((e) =>
        ["run_finished", "run_failed", "run_aborted"].includes(e.type),
      );
      return t.length >= n ? t : null;
    },
    timeoutMs,
    `${n} terminal event(s)`,
  );
}

/**
 * Waits until an IM card's message id is recorded (`channel_card_messages`). The kernel writes it in
 * the transaction after the card is sent; a click before that is treated as "not a card of this
 * conversation", so a test waits for this before it clicks, not only for the platform to get it.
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

/** PG deadlock (40P01) and lock timeout (55P03). */
const LOCK_CONFLICTS = new Set(["40P01", "55P03"]);
const TRUNCATE_ATTEMPTS = 8;

/**
 * `TRUNCATE <tables> CASCADE` between tests, retried on deadlock / lock timeout: a kernel with the
 * worker role keeps scanning in the background (channel supervisor, deliveries, maintenance), and a
 * background join holding one table while waiting for another deadlocks with TRUNCATE's ordered
 * ACCESS EXCLUSIVE locks. TRUNCATE is atomic, so a retry is safe. `tables` is inlined into the SQL:
 * pass only table names written in the test.
 */
export async function truncateTables<DB>(db: Kysely<DB>, tables: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction().execute(async (t) => {
        await sql`SET LOCAL lock_timeout = '5s'`.execute(t);
        const kept = await detachKeptReferences(t, tables);
        await sql.raw(`TRUNCATE ${tables} CASCADE`).execute(t);
        for (const restore of kept) await sql.raw(restore).execute(t);
      });
      return;
    } catch (e) {
      const code = typeof e === "object" && e !== null ? ((e as { code?: string }).code ?? "") : "";
      if (!LOCK_CONFLICTS.has(code) || attempt >= TRUNCATE_ATTEMPTS) throw e;
      console.warn(`truncateTables: ${code} on attempt ${attempt}/${TRUNCATE_ATTEMPTS}, retrying`);
      await sleep(50 * attempt + Math.floor(Math.random() * 50));
    }
  }
}

/**
 * Deployment-wide tables a test's TRUNCATE must not empty through an `ON DELETE SET NULL`
 * reference: the revision grants the kernel recorded at start (`extensionPermissions.autoApprove`)
 * keep its extensions loadable, and `extension_installs` references them, so a cascade from
 * `accounts` (their approver) would empty both and the next call into an extension fails.
 */
const KEPT_ON_TRUNCATE = ["capybara.extension_revision_grants"];

/**
 * Before a `TRUNCATE ... CASCADE` (in its transaction): drops the `ON DELETE SET NULL` foreign keys
 * of {@link KEPT_ON_TRUNCATE} that point at a table the TRUNCATE empties and nulls their columns,
 * as a DELETE would. The emptied tables are the cascade's transitive closure (every table with a
 * foreign key to an emptied one), not just the listed ones: `accounts.last_org_id` references
 * `orgs`, so truncating `orgs` empties `accounts` too. Returns the statements that add the
 * constraints back, unchanged (`pg_get_constraintdef`), to run after the TRUNCATE.
 */
async function detachKeptReferences<DB>(t: Kysely<DB>, tables: string): Promise<string[]> {
  const regclasses = (names: readonly string[]) =>
    sql.raw(`ARRAY[${names.map((n) => `'${n}'::regclass`).join(",")}]::oid[]`);
  const listed = tables.split(",").map((name) => name.trim());
  const { rows } = await sql<{ tbl: string; name: string; column: string; def: string }>`
    WITH RECURSIVE kept_fk AS (
      SELECT c.oid FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confdeltype = 'n' AND cardinality(c.conkey) = 1
        AND c.conrelid = ANY(${regclasses(KEPT_ON_TRUNCATE)})
    ), emptied(rel) AS (
      SELECT unnest(${regclasses(listed)})
      UNION
      SELECT c.conrelid FROM pg_constraint c JOIN emptied e ON c.confrelid = e.rel
      WHERE c.contype = 'f' AND c.oid NOT IN (SELECT oid FROM kept_fk)
    )
    SELECT format('%I.%I', n.nspname, r.relname) AS tbl, c.conname AS name, a.attname AS column,
      pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.oid IN (SELECT oid FROM kept_fk)
      AND c.confrelid IN (SELECT rel FROM emptied)
      -- a kept table the TRUNCATE reaches anyway (listed, or by another foreign key) is emptied
      AND c.conrelid NOT IN (SELECT rel FROM emptied)
  `.execute(t);
  if (rows.length === 0) return [];
  // the UPDATE fires deferred triggers (`grant_epoch`); ALTER TABLE refuses a table with pending
  // trigger events, so they run at once for the rest of this transaction
  await sql`SET CONSTRAINTS ALL IMMEDIATE`.execute(t);
  const restore: string[] = [];
  for (const row of rows) {
    await sql.raw(`ALTER TABLE ${row.tbl} DROP CONSTRAINT "${row.name}"`).execute(t);
    await sql.raw(`UPDATE ${row.tbl} SET "${row.column}" = NULL`).execute(t);
    restore.push(`ALTER TABLE ${row.tbl} ADD CONSTRAINT "${row.name}" ${row.def}`);
  }
  return restore;
}

const run = promisify(execFile);

/**
 * Finds which of `pids` owns the client side of a connection from the local TCP port `port` to a
 * fake platform running in this test process. Dual replica tests use it to map a fake platform's
 * long-connection peer port (`socketPeerPorts()`) to a replica process: a real extension
 * connecting to a fake platform carries no pid marker.
 *
 * The match is the whole connection, not the port number alone: Linux reuses an ephemeral local
 * port for connections to different remote endpoints, so a replica's PostgreSQL or Redis socket
 * can share `port` with another replica's platform connection. The server side of the connection
 * is found among this process's own sockets (its remote port is `port`), and only a socket whose
 * local port is `port` and whose remote port is that server's port is accepted.
 *
 * Linux reads `/proc/net/tcp{,6}` for the socket inode and looks for it under `/proc/<pid>/fd`,
 * falling back to `ss -tnp`, then `lsof`; other platforms (macOS) use `lsof`. Undefined when not
 * found.
 */
export async function pidOwningLocalPort(
  port: number,
  pids: readonly number[],
): Promise<number | undefined> {
  if (process.platform === "linux") {
    return (await viaProc(port, pids)) ?? (await viaSs(port, pids)) ?? (await viaLsof(port, pids));
  }
  return viaLsof(port, pids);
}

/** One row of `/proc/net/tcp{,6}`: the local and remote ports and the socket inode. */
export interface ProcTcpRow {
  local: number;
  remote: number;
  inode: string;
}

/** Parses the rows of `/proc/net/tcp` or `/proc/net/tcp6` (addresses as hex `ADDR:PORT`). */
export function parseProcTcp(text: string): ProcTcpRow[] {
  const portOf = (address: string | undefined) =>
    address === undefined ? Number.NaN : Number.parseInt(address.split(":").at(-1) ?? "", 16);
  return text
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const cols = line.trim().split(/\s+/);
      const inode = cols[9];
      const local = portOf(cols[1]);
      const remote = portOf(cols[2]);
      return inode === undefined || inode === "0" || Number.isNaN(local) || Number.isNaN(remote)
        ? []
        : [{ local, remote, inode }];
    });
}

/**
 * The inodes of the client side of the connection from local `port` to a server in this process:
 * the server's socket is one of `ownInodes` with remote port `port`, and a client socket has local
 * port `port` and the server's port as its remote port. Empty when this process holds no such
 * server socket.
 */
export function clientSocketInodes(
  rows: readonly ProcTcpRow[],
  port: number,
  ownInodes: ReadonlySet<string>,
): Set<string> {
  const serverPorts = new Set(
    rows.filter((r) => r.remote === port && ownInodes.has(r.inode)).map((r) => r.local),
  );
  return new Set(
    rows
      .filter((r) => r.local === port && serverPorts.has(r.remote) && !ownInodes.has(r.inode))
      .map((r) => r.inode),
  );
}

async function socketInodesOf(pid: number | "self"): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
  for (const fd of fds) {
    const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
    const m = /^socket:\[(\d+)\]$/.exec(target);
    if (m?.[1] !== undefined) out.set(m[1], fd);
  }
  return out;
}

async function viaProc(port: number, pids: readonly number[]): Promise<number | undefined> {
  const rows: ProcTcpRow[] = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    rows.push(...parseProcTcp(await readFile(file, "utf8").catch(() => "")));
  }
  if (rows.length === 0) return undefined;
  const own = new Set((await socketInodesOf("self")).keys());
  const inodes = clientSocketInodes(rows, port, own);
  if (inodes.size === 0) return undefined;
  for (const pid of pids) {
    for (const inode of (await socketInodesOf(pid)).keys()) {
      if (inodes.has(inode)) return pid;
    }
  }
  return undefined;
}

/** The port of an `ss` or `lsof` endpoint (`127.0.0.1:54321`, `[::1]:54321`, `*:80`). */
function endpointPort(endpoint: string | undefined): number {
  return Number(endpoint?.split(":").at(-1));
}

/**
 * The owner among `pids` of the connection from local `port` to a server in `self`, from
 * established `ss -tnpH` lines.
 */
export function ownerFromSs(
  out: string,
  port: number,
  pids: readonly number[],
  self: number,
): number | undefined {
  // Lines like `0 0 127.0.0.1:54321 127.0.0.1:8080 users:(("node",pid=1234,fd=20))`
  const lines = out
    .split("\n")
    .map((line) => {
      const ends = line
        .trim()
        .split(/\s+/)
        .filter((c, i) => i < 5 && /:\d+$/.test(c));
      const owners = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
      return { local: endpointPort(ends[0]), remote: endpointPort(ends[1]), owners };
    })
    .filter((l) => !Number.isNaN(l.local) && !Number.isNaN(l.remote));
  const serverPorts = new Set(
    lines.filter((l) => l.remote === port && l.owners.includes(self)).map((l) => l.local),
  );
  for (const l of lines) {
    if (l.local !== port || !serverPorts.has(l.remote)) continue;
    const owner = l.owners.find((pid) => pids.includes(pid));
    if (owner !== undefined) return owner;
  }
  return undefined;
}

async function viaSs(port: number, pids: readonly number[]): Promise<number | undefined> {
  const out = await run("ss", ["-tnpH", "state", "established"]).then(
    (r) => r.stdout,
    () => "",
  );
  return ownerFromSs(out, port, pids, process.pid);
}

/**
 * The owner among `pids` of the connection from local `port` to a server whose port is one of
 * `serverPorts`, from `lsof -Fpn` output (`p<pid>` then `n<local>-><remote>` lines).
 */
export function ownerFromLsof(
  out: string,
  port: number,
  pids: readonly number[],
  serverPorts: ReadonlySet<number>,
): number | undefined {
  let pid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined && pids.includes(pid)) {
      const [local, remote] = line.slice(1).split("->");
      if (endpointPort(local) === port && serverPorts.has(endpointPort(remote))) return pid;
    }
  }
  return undefined;
}

async function viaLsof(port: number, pids: readonly number[]): Promise<number | undefined> {
  // -a: AND the conditions; -iTCP:<port> matches the local or the peer port
  const lsof = (who: readonly number[]) =>
    run("lsof", [
      "-nP",
      "-a",
      "-p",
      who.join(","),
      `-iTCP:${port}`,
      "-sTCP:ESTABLISHED",
      "-Fpn",
    ]).then(
      (r) => r.stdout,
      // lsof exits with 1 when nothing matches
      (e: { stdout?: string }) => e.stdout ?? "",
    );
  // the server side, in this process: its remote endpoint is the client's local port
  const serverPorts = new Set<number>();
  for (const line of (await lsof([process.pid])).split("\n")) {
    if (!line.startsWith("n")) continue;
    const [local, remote] = line.slice(1).split("->");
    if (endpointPort(remote) === port) serverPorts.add(endpointPort(local));
  }
  if (serverPorts.size === 0) return undefined;
  return ownerFromLsof(await lsof(pids), port, pids, serverPorts);
}
