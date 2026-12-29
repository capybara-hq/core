import { createHmac, randomUUID } from "node:crypto";
import {
  SETUP_CHECK_LIMITS,
  type SetupCheckResult,
  type SetupCheckText,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Redis } from "ioredis";
import { ChannelConnections } from "../channels/connections.service.js";
import type { Keyring } from "../ctx/secrets.js";
import { ApiError } from "../errors.js";
import { canonicalJson } from "../extensions/config-hash.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { PluginGuides } from "../extensions/plugin-guides.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { Credentials } from "../tools/credentials.js";
import { describeCheckError } from "./redact-check.js";
import {
  type ResolvedSetupCheck,
  SetupCheckRegistry,
  type SetupCheckState,
} from "./setup-check-registry.js";
import {
  accountScoped,
  type CachedResult,
  type CheckCaller,
  type CheckKeys,
  type CheckSelection,
  DEPLOYMENT_SCOPE,
  LOCK_TTL_MS,
  type Prepared,
  parseCached,
  REASONS,
  RUN_LIMIT,
  RUN_RATE_LUA,
  RUN_WINDOW_MS,
  SETUP_CHECK_TIMEOUT,
  SLOT_TTL_MS,
  stateOf,
  unknownState,
} from "./setup-checks-helpers.js";
import { type CheckRunnerDeps, executeSetupCheck } from "./setup-checks-runner.js";

export { type CheckCaller, type CheckSelection, SETUP_CHECK_TIMEOUT };

/**
 * Setup checks (spec 2026-11-09-setup-guides-v2-design.md §10): reads the cached state of a
 * guide's checks and runs one on request. Authorization is the guide route's (catalog visibility,
 * then the place and audience action, then the target, all through `PluginGuides.render`) before
 * any target is loaded; the check must be in the guide rendered for that mode and audience.
 *
 * Multi-replica (§10.7): results, cooldowns, the single-flight lock and the org's concurrency
 * semaphore live in Redis, every key with a TTL, none touched inside a transaction; nothing is in
 * process memory. A run takes `capk:setup-check-run:<key>` (`LockService.lease`, 15 s, longer than
 * the 10 s time limit) and a slot of `capk:setup-check-org:<orgId>` (8, self-expiring), and frees
 * both on every path. Runs are limited per account (`capk:setup-check-rate:<accountId>`, 30 a
 * minute, 429 `rate_limited`) here, so the HTTP route and the `Platform` tool share one budget.
 * A check runs on the replica that took the lock, in the extension loaded
 * there, raced against `AbortSignal.any([timeout, ctx.signal])` so one that ignores its signal
 * still answers `unknown` at the limit (its late settle is dropped).
 *
 * Results never leak secrets (§10.8): a result is validated, redacted by every secret value the
 * kernel knows for the target and the extension's config (the plugin's own, the connector's
 * stored credentials it never got, the platform and the org's effective deployment config) and
 * validated again; only that output is cached and returned. A throw, a timeout or an invalid
 * result is `unknown` with a kernel reason; only the redacted problem or error message is logged.
 */
@Injectable()
export class SetupChecksService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(REDIS)
    private readonly redis: Pick<Redis, "get" | "set" | "pttl" | "mget" | "exists" | "eval">,
    @Inject(LockService)
    private readonly locks: Pick<LockService, "lease" | "releaseIf" | "takeSlot" | "releaseSlot">,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(PluginGuides)
    private readonly guides: Pick<PluginGuides, "render" | "renderForDeployment">,
    @Inject(SetupCheckRegistry) private readonly registry: SetupCheckRegistry,
    @Inject(ExtensionRegistry) private readonly extensions: Pick<ExtensionRegistry, "current">,
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(ChannelConnections)
    private readonly channels: Pick<
      ChannelConnections,
      "checkRevision" | "checkSecrets" | "runtime"
    >,
    @Inject(Credentials)
    private readonly credentials: Pick<Credentials, "checkRevision" | "checkMaterial">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Optional()
    @Inject(SETUP_CHECK_TIMEOUT)
    private readonly timeoutMs: number = SETUP_CHECK_LIMITS.timeoutMs,
  ) {}

  private runnerDeps(): CheckRunnerDeps {
    return {
      db: this.db,
      extensions: this.extensions,
      channels: this.channels,
      credentials: this.credentials,
      log: this.log,
      timeoutMs: this.timeoutMs,
    };
  }

  /**
   * The cached state of every check of the rendered guide (`GET …/checks`), by check id; nothing
   * runs. `not_run` without a fresh result for the current input fingerprint; `running` while a
   * run holds the lock. Redis down: every row `unknown` ("temporarily unavailable").
   */
  async states(
    caller: CheckCaller,
    itemId: string,
    guideId: string,
    q: CheckSelection,
  ): Promise<Record<string, SetupCheckState>> {
    return this.statesOf(await this.prepare(caller, itemId, guideId, q));
  }

  /**
   * The cached state of every check of an extension's `extension-deployment` guide (`GET
   * /admin/extensions/:name/guides/:guideId/checks`, super admins: the route's guard); nothing
   * runs. Cached for the deployment, shared by every super admin.
   */
  async deploymentStates(
    accountId: string,
    plugin: string,
    guideId: string,
  ): Promise<Record<string, SetupCheckState>> {
    return this.statesOf(await this.prepareDeployment(accountId, plugin, guideId));
  }

  /**
   * Runs one check of an extension's `extension-deployment` guide (`POST
   * /admin/extensions/:name/guides/:guideId/checks/:checkId/run`, super admins: the route's
   * guard) with the extension's platform deployment config, `orgId: null`. The cache, single
   * flight, cooldown and concurrency cap are the org places', keyed by the deployment; the
   * per-account limit is shared with every other run. Deployment-scoped kernel checks also apply.
   */
  async deploymentRun(
    accountId: string,
    plugin: string,
    guideId: string,
    checkId: string,
    body: { force?: boolean | undefined },
  ): Promise<SetupCheckState> {
    const p = await this.prepareDeployment(accountId, plugin, guideId, checkId);
    return this.runPrepared(p, checkId, body);
  }

  private async statesOf(p: Prepared): Promise<Record<string, SetupCheckState>> {
    const ids = [...new Set(p.checks)];
    const out: Record<string, SetupCheckState> = {};
    if (ids.length === 0) return out;
    // at most two fingerprints: the shared one and the caller's own (account-scoped checks)
    const prints = new Map<boolean, string>();
    const fingerprints: string[] = [];
    for (const id of ids) {
      const scoped = accountScoped(p, id);
      let fp = prints.get(scoped);
      if (fp === undefined) {
        fp = this.fingerprint(p, await this.revision(p, scoped));
        prints.set(scoped, fp);
      }
      fingerprints.push(fp);
    }
    const keys = ids.map((id) => this.keys(p, id));
    let cached: (string | null)[];
    let locked: number[];
    let cooldowns: number[];
    try {
      cached = await this.redis.mget(...keys.map((k) => k.result));
      locked = await Promise.all(keys.map((k) => this.redis.exists(k.lock)));
      cooldowns = await Promise.all(keys.map((k) => this.redis.pttl(k.cooldown)));
    } catch (err) {
      this.log.warn("setup checks: Redis unavailable", { err: describeCheckError(err, (s) => s) });
      for (const id of ids) out[id] = unknownState(REASONS.unavailable);
      return out;
    }
    ids.forEach((id, i) => {
      const c = parseCached(cached[i] ?? null);
      const cooldown = cooldowns[i] ?? -2;
      const until = cooldown > 0 ? new Date(Date.now() + cooldown).toISOString() : undefined;
      if (locked[i] === 1) out[id] = { status: "running" };
      else if (c && c.fingerprint === fingerprints[i]) {
        out[id] = stateOf(c.result, c.checkedAt, until);
      } else out[id] = { status: "not_run" };
    });
    return out;
  }

  /**
   * Runs one check (`POST …/checks/:checkId/run`) unless a fresh result for the current input
   * fingerprint is cached (or `force`, refused within 10 s of the last run: the cached state with
   * `cooldownUntil`). Another run in progress (any replica) or the org's 8 concurrent runs taken:
   * `running`. Kernel reasons (`unknown`) when the check cannot run here.
   */
  async run(
    caller: CheckCaller,
    itemId: string,
    guideId: string,
    checkId: string,
    body: CheckSelection & { force?: boolean | undefined },
  ): Promise<SetupCheckState> {
    const p = await this.prepare(caller, itemId, guideId, body, checkId);
    return this.runPrepared(p, checkId, body);
  }

  private async resolveRunnableCheck(
    p: Prepared,
    checkId: string,
  ): Promise<{ check: ResolvedSetupCheck; config: unknown } | { state: SetupCheckState }> {
    // a plugin check: the extension must run here, be on in the org and have a valid effective
    // config (the deployment: run here, its loaded deployment config) before its registration is
    // even looked at (nothing is called otherwise)
    let config: unknown;
    if (!checkId.startsWith("capybara:")) {
      const gate =
        p.orgId === null ? this.deploymentGate(p.plugin) : await this.pluginGate(p.orgId, p.plugin);
      if ("state" in gate) return gate;
      config = gate.config;
    }
    const check = this.registry.resolve(p.plugin, checkId);
    if (!check) return { state: unknownState(REASONS.unregistered) };
    if (check.place !== "any" && check.place !== p.place) {
      return { state: unknownState(REASONS.otherPlace) };
    }
    if (check.source === "kernel" && check.scope === "org" && p.orgId === null) {
      return { state: unknownState(REASONS.otherPlace) };
    }
    return { check, config };
  }

  private async runWithLock(
    p: Prepared,
    check: ResolvedSetupCheck,
    config: unknown,
    keys: CheckKeys,
    fingerprint: string,
    fresh: CachedResult | null,
    force: boolean,
  ): Promise<SetupCheckState> {
    const token = randomUUID();
    const orgSlots = `capk:setup-check-org:${p.orgId ?? DEPLOYMENT_SCOPE}`;
    let locked = false;
    let slot = false;
    try {
      locked = await this.locks.lease(keys.lock, token, LOCK_TTL_MS);
      if (!locked) return { status: "running" };
      // a run that finished between the read above and the lock: its answer, not a second call
      const settled = await this.settledWhileLocking(keys, fingerprint, fresh, force);
      if (settled) return settled;
      slot = await this.locks.takeSlot(
        orgSlots,
        token,
        SETUP_CHECK_LIMITS.orgConcurrency,
        SLOT_TTL_MS,
      );
      if (!slot) return { status: "running" };
      const result = await this.execute(p, check, config);
      if ("interrupted" in result) return unknownState(result.interrupted);
      const checkedAt = new Date().toISOString();
      const cooldownUntil = new Date(Date.now() + SETUP_CHECK_LIMITS.cooldownMs).toISOString();
      await this.store(keys, { result, fingerprint, checkedAt });
      return stateOf(result, checkedAt, cooldownUntil);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // Redis, or reading the target's stored material; never the check itself (execute catches)
      this.log.warn("setup check could not run", { err: describeCheckError(err, (s) => s) });
      return unknownState(REASONS.unavailable);
    } finally {
      if (slot) await this.locks.releaseSlot(orgSlots, token).catch(() => {});
      if (locked) await this.locks.releaseIf(keys.lock, token).catch(() => {});
    }
  }

  private async runPrepared(
    p: Prepared,
    checkId: string,
    body: { force?: boolean | undefined },
  ): Promise<SetupCheckState> {
    // the per-account budget, for the HTTP route and the Platform tool alike (an answer from the
    // cache counts too); Redis down: nothing runs
    let allowed: boolean;
    try {
      allowed = await this.allowRun(p.accountId);
    } catch (err) {
      this.log.warn("setup checks: Redis unavailable", { err: describeCheckError(err, (s) => s) });
      return unknownState(REASONS.unavailable);
    }
    if (!allowed) {
      throw new ApiError("rate_limited", "Too many setup check runs; try again in a minute");
    }
    const resolved = await this.resolveRunnableCheck(p, checkId);
    if ("state" in resolved) return resolved.state;

    const keys = this.keys(p, checkId);
    const revision = await this.revision(p, accountScoped(p, checkId));
    const fingerprint = this.fingerprint(p, revision);
    let cached: CachedResult | null;
    let cooldownMs: number;
    try {
      cached = parseCached(await this.redis.get(keys.result));
      cooldownMs = body.force ? await this.redis.pttl(keys.cooldown) : -2;
    } catch (err) {
      this.log.warn("setup checks: Redis unavailable", { err: describeCheckError(err, (s) => s) });
      return unknownState(REASONS.unavailable);
    }
    const fresh = cached !== null && cached.fingerprint === fingerprint ? cached : null;
    if (fresh && !body.force) return stateOf(fresh.result, fresh.checkedAt);
    if (fresh && cooldownMs > 0) {
      return stateOf(
        fresh.result,
        fresh.checkedAt,
        new Date(Date.now() + cooldownMs).toISOString(),
      );
    }
    return this.runWithLock(
      p,
      resolved.check,
      resolved.config,
      keys,
      fingerprint,
      fresh,
      body.force === true,
    );
  }

  /**
   * Authorization and the guide (the guide route's rules, `PluginGuides.render`: catalog
   * visibility, then the place and audience action, then the target), then the check's presence
   * in the guide rendered for that mode and audience (404 `catalog.check_not_found`), then the
   * target (400: checks need a saved connection or connector).
   */
  private async prepare(
    caller: CheckCaller,
    itemId: string,
    guideId: string,
    q: CheckSelection,
    checkId?: string,
  ): Promise<Prepared> {
    const guide = await this.guides.render(
      { orgId: caller.orgId, role: caller.role },
      itemId,
      guideId,
      {
        mode: q.mode,
        audience: q.audience,
        connectionId: q.connectionId,
        connectorId: q.connectorId,
        locale: "en",
      },
    );
    const checks = guide.checks.map((c) => c.id);
    if (checkId !== undefined && !checks.includes(checkId)) {
      throw new ApiError(
        "catalog.check_not_found",
        "The check is not in this setup guide for that mode and audience",
      );
    }
    if (guide.target === null) {
      const path = guide.place === "channel-connection" ? "connectionId" : "connectorId";
      throw new ApiError("validation_failed", "Request validation failed", [
        {
          path,
          message:
            guide.place === "channel-connection"
              ? "checks need a saved connection"
              : "checks need a connector made from the template",
        },
      ]);
    }
    return {
      orgId: caller.orgId,
      accountId: caller.accountId,
      plugin: guide.plugin,
      itemId: guide.itemId,
      version: guide.version,
      place: guide.place,
      template: guide.template,
      mode: guide.mode,
      audience: guide.audience,
      target: { kind: guide.target.kind, id: guide.target.id },
      checks,
      perAccount: guide.audience === "member",
    };
  }

  /**
   * The deployment guide (`PluginGuides.renderForDeployment`: the extension's catalog item has an
   * `extension-deployment` guide with that id, else 404), then the check's presence in it (404
   * `catalog.check_not_found`). The caller is a super admin (the route's and the operation's
   * guard); the target is the plugin's own deployment.
   */
  private async prepareDeployment(
    accountId: string,
    plugin: string,
    guideId: string,
    checkId?: string,
  ): Promise<Prepared> {
    const guide = await this.guides.renderForDeployment(plugin, guideId, { locale: "en" });
    const checks = guide.checks.map((c) => c.id);
    if (checkId !== undefined && !checks.includes(checkId)) {
      throw new ApiError("catalog.check_not_found", "The check is not in this setup guide");
    }
    return {
      orgId: null,
      accountId,
      plugin: guide.plugin,
      itemId: guide.itemId,
      version: guide.version,
      place: guide.place,
      template: null,
      mode: null,
      audience: "admin",
      target: { kind: "extension-deployment", id: guide.plugin },
      checks,
      perAccount: false,
    };
  }

  /**
   * A deployment check runs only where its extension runs on this replica (so its deployment
   * config is valid and loaded): that config, as the extension's `ctx.config` holds it.
   */
  private deploymentGate(plugin: string): { config: unknown } | { state: SetupCheckState } {
    const inst = this.extensions.current(plugin);
    if (!inst) return { state: unknownState(REASONS.notRunningDeployment(plugin)) };
    return { config: inst.extensionConfig };
  }

  /**
   * A plugin check runs only where its extension runs on this replica, is enabled in the org and
   * has a valid effective config there (nothing is called otherwise): the effective config, or the
   * kernel's answer.
   */
  private async pluginGate(
    orgId: string,
    plugin: string,
  ): Promise<{ config: unknown } | { state: SetupCheckState }> {
    if (!this.extensions.current(plugin)) {
      return { state: unknownState(REASONS.notRunning(plugin)) };
    }
    if (!(await isExtensionEnabled(this.db.db, orgId, plugin))) {
      return { state: unknownState(REASONS.disabled(plugin)) };
    }
    let eff: Awaited<ReturnType<EffectiveConfigs["get"]>>;
    try {
      eff = await this.effective.get(orgId, plugin);
    } catch (err) {
      // fail closed: nothing runs and nothing is cached; the error is logged, never echoed
      this.log.warn("setup checks: cannot read the effective config", {
        plugin,
        err: describeCheckError(err, (s) => s),
      });
      return { state: unknownState(REASONS.unavailable) };
    }
    if (!eff.ok) {
      return {
        state: unknownState(
          eff.notRunning ? REASONS.notRunning(plugin) : REASONS.needsConfig(plugin),
        ),
      };
    }
    return { config: eff.config };
  }

  /** The Redis keys of a check of the prepared target (spec §10.7). */
  private keys(p: Prepared, checkId: string): CheckKeys {
    const base = [
      p.orgId ?? DEPLOYMENT_SCOPE,
      p.target.kind,
      p.target.id,
      p.plugin,
      checkId,
      p.mode ?? "-",
      ...(accountScoped(p, checkId) ? [p.accountId] : []),
    ].join(":");
    return {
      result: `capk:setup-check:${base}`,
      cooldown: `capk:setup-check:${base}:cooldown`,
      lock: `capk:setup-check-run:${base}`,
    };
  }

  /**
   * The input revision of a prepared target (spec §10.4): the target's and its credentials'
   * `updated_at`, the org's extension config and copy revisions; never a value. The deployment's:
   * a keyed digest of the extension's loaded deployment config.
   */
  private async revision(p: Prepared, scoped: boolean): Promise<string> {
    // the deployment's only input is its loaded config, secrets included: the loaded config
    // digest (`configHash`) leaves secrets out, and a replaced key must not answer from the cache.
    // A keyed HMAC of it, so the revision can neither be reversed nor confirm a guessed secret
    if (p.orgId === null) {
      const loaded = this.extensions.current(p.plugin)?.config;
      return createHmac("sha256", this.keyring.deriveKey("setup-check-fingerprint").current)
        .update(`${DEPLOYMENT_SCOPE}\0${canonicalJson(loaded ?? null)}`)
        .digest("hex");
    }
    const orgId = p.orgId;
    const op = { ...p, orgId };
    const target =
      p.target.kind === "channel-connection"
        ? await this.channelRevision(op)
        : await this.connectorRevision(op, scoped);
    const org = await this.db
      .selectFrom("component_org_switches")
      .select("updated_at")
      .where("kind", "=", "extension")
      .where("org_id", "=", orgId)
      .where("component_id", "=", p.plugin)
      .executeTakeFirst();
    const copy = await this.db
      .selectFrom("extension_org_overrides")
      .select("updated_at")
      .where("org_id", "=", orgId)
      .where("plugin", "=", p.plugin)
      .executeTakeFirst();
    const iso = (d: Date | string | undefined) =>
      d === undefined ? "-" : new Date(d).toISOString();
    return [target, iso(org?.updated_at), iso(copy?.updated_at)].join("|");
  }

  private channelRevision(p: Prepared & { orgId: string }): Promise<string> {
    return this.channels.checkRevision(p.orgId, p.plugin, p.target.id);
  }

  private async connectorRevision(
    p: Prepared & { orgId: string },
    scoped: boolean,
  ): Promise<string> {
    const row = await this.db
      .selectFrom("connectors")
      .select("updated_at")
      .where("id", "=", p.target.id)
      .where("org_id", "=", p.orgId)
      .executeTakeFirst();
    // the client and org credential rows, and the caller's own row for account-scoped checks
    const creds = await this.credentials.checkRevision(
      p.orgId,
      p.target.id,
      scoped ? p.accountId : null,
    );
    return `${row ? new Date(row.updated_at).toISOString() : "-"}|${creds}`;
  }

  /**
   * The input fingerprint (spec §10.4): an HMAC with a key derived from the kernel's master key
   * over revisions only (the target and credentials revision, the org config revisions, the
   * plugin version, the loaded extension version and the mode), never a value, so it cannot be
   * reversed to a secret.
   */
  private fingerprint(p: Prepared, revision: string): string {
    const inst = this.extensions.current(p.plugin);
    // the loaded deployment config's digest: a platform config change (PG, env, hot reload) is a
    // new input like the org's copy is
    const loaded = inst === undefined ? ["-", "-"] : [inst.version, inst.configHash];
    return createHmac("sha256", this.keyring.deriveKey("setup-check-fingerprint").current)
      .update(JSON.stringify([revision, p.version, ...loaded, p.mode ?? "-"]))
      .digest("hex");
  }

  /**
   * After the lock is taken: the cache read again. A fresh result written since the first read
   * (another run settled in between) is answered as is, with its cooldown when this was a forced
   * run; null when this run must call the check.
   */
  private async settledWhileLocking(
    keys: CheckKeys,
    fingerprint: string,
    seen: CachedResult | null,
    force: boolean,
  ): Promise<SetupCheckState | null> {
    const again = parseCached(await this.redis.get(keys.result));
    if (again === null || again.fingerprint !== fingerprint) return null;
    if (force && seen !== null && again.checkedAt === seen.checkedAt) return null;
    if (!force) return stateOf(again.result, again.checkedAt);
    const cooldownMs = await this.redis.pttl(keys.cooldown);
    return stateOf(
      again.result,
      again.checkedAt,
      cooldownMs > 0 ? new Date(Date.now() + cooldownMs).toISOString() : undefined,
    );
  }

  /** Counts one run of the account in its window; false at the limit (nothing counted). */
  private async allowRun(accountId: string): Promise<boolean> {
    const r = await this.redis.eval(
      RUN_RATE_LUA,
      1,
      `capk:setup-check-rate:${accountId}`,
      String(RUN_WINDOW_MS),
      String(RUN_LIMIT),
    );
    return Number(r) === 1;
  }

  /** Writes a result (TTL 5 min) and the force cooldown (10 s), outside any transaction. */
  private async store(keys: CheckKeys, value: CachedResult): Promise<void> {
    await this.redis.set(keys.result, JSON.stringify(value), "PX", SETUP_CHECK_LIMITS.freshMs);
    await this.redis.set(keys.cooldown, "1", "PX", SETUP_CHECK_LIMITS.cooldownMs);
  }

  private execute(
    p: Prepared,
    check: ResolvedSetupCheck,
    config: unknown,
  ): Promise<SetupCheckResult | { interrupted: SetupCheckText }> {
    return executeSetupCheck(this.runnerDeps(), p, check, config);
  }
}
