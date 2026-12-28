import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  type ApprovalScope,
  asPlatform,
  type BootstrapApproval,
  BootstrapReviewService,
  bootstrapRevisionDisplay,
  closeKernelApp,
  createLogger,
  declaredExtensionNames,
  ExtensionRevisionGrants,
  KERNEL_FIXTURE_TRUST,
  type KernelConfig,
  KernelConfigSchema,
  type KernelHttp,
  kernelAppHttp,
  kernelAppPort,
  type LogLevel,
  MARKETPLACE_OFFICIAL_URL_DEFAULT,
  type MergedBootstrapManifest,
  type PurposeRow,
  type RevisionGrant,
  readExtensionPackage,
  revisionReviewHash,
  startKernelApp,
} from "@capybara-hq/kernel";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { type ChannelFixture, channelFixtureOptions } from "../channel-fixture.js";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  TEST_MASTER_KEY,
  testDbRolesConfig,
} from "../rls-test-db.js";
import { type SourceFixtureGrant, sourceFixtureOptions } from "../source-fixture-grant.js";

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
