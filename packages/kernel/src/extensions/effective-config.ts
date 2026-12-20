import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { z } from "zod";
import { configFields } from "../config/fields.js";
import { createSecrets, type Keyring } from "../ctx/secrets.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { Cacheable } from "../infra/cache/cacheable.decorator.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope, withOrgScope } from "../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, KEYRING } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { type ConfigIssue, toIssues } from "./config-issues.js";
import { deleteDeep, isObj, setDeep } from "./deployment-config-store.js";
import { enabledExtensionsByOrg } from "./enabled.js";
import { ExtensionInstalls } from "./installs.js";
import { type FieldLevel, fieldLevels, missingOverridable } from "./org-levels.js";
import { ExtensionRegistry } from "./registry.js";

type Obj = Record<string, unknown>;

// A fingerprint is only a lookup on this replica. A secret value must not yield a public digest.
const isolatedConfigKey = randomBytes(32);

export function isolatedConfigFingerprint(orgId: string | undefined, wireConfig: string): string {
  return createHmac("sha256", isolatedConfigKey)
    .update("capybara/isolated-config/v1\0")
    .update(JSON.stringify(orgId ?? null))
    .update("\0")
    .update(wireConfig)
    .digest("hex");
}

/**
 * Why an org-bound call is not made (spec A §6): the extension's effective config for the org is
 * not valid. Model-visible as a tool's unavailable reason (English).
 */
export const NEEDS_CONFIG_REASON = "needs configuration in this organization";

/** The kernel's own secrets namespace (`kernel` is a reserved plugin name). */
export const OVERRIDE_SECRETS_NAMESPACE = "kernel";
const OVERRIDE_KEY_PREFIX = "plugin-override:";
/** Key for an org override's encrypted secret in the kernel namespace. */
export const overrideSecretKey = (plugin: string, path: string) =>
  `${OVERRIDE_KEY_PREFIX}${plugin}:${path}`;

/**
 * The effective deployment config of an extension for an org (spec A §6): `ok` with the config
 * and where its overridable fields come from, or the validation issues (paths only, no values).
 */
export type EffectiveConfig =
  | { ok: true; config: unknown; source: "platform" | "copy" }
  /** `notRunning`: the extension is not running on this replica (not a configuration problem). */
  | { ok: false; issues: ConfigIssue[]; notRunning?: true };

const notRunning = (): EffectiveConfig => ({
  ok: false,
  notRunning: true,
  issues: [{ path: "", segments: [], message: "the extension is not running" }],
});

/** An org's stored copy: its non-secret values and its secrets by field dot path. */
export interface StoredCopy {
  config: Obj;
  secrets: Record<string, unknown>;
}

/** The secret leaf paths of a deployment schema. */
export function secretLeafPaths(schema: z.ZodTypeAny): string[] {
  return configFields(schema)
    .filter((f) => f.meta?.secret === true)
    .map((f) => f.path);
}

const under = (path: string, key: string) => path === key || path.startsWith(`${key}.`);

/** The secret leaf paths under the `override` top-level keys (the secrets a copy may hold). */
export function overrideSecretPaths(
  schema: z.ZodTypeAny,
  levels: Map<string, FieldLevel> = fieldLevels(schema),
): string[] {
  const keys = [...levels].filter(([, l]) => l === "override").map(([k]) => k);
  return secretLeafPaths(schema).filter((p) => keys.some((k) => under(p, k)));
}

/**
 * The platform's non-secret values of the `override` keys: what a new copy starts from (spec A
 * §5.4, platform secrets never enter a copy).
 */
export function platformOverrideValues(schema: z.ZodTypeAny, platform: unknown): Obj {
  const levels = fieldLevels(schema);
  const secrets = secretLeafPaths(schema);
  const out: Obj = {};
  for (const [key, level] of levels) {
    if (level !== "override") continue;
    const v = isObj(platform) ? platform[key] : undefined;
    if (v === undefined) continue;
    const tmp: Obj = { [key]: structuredClone(v) };
    for (const p of secrets) if (under(p, key)) deleteDeep(tmp, p);
    if (tmp[key] !== undefined) out[key] = tmp[key];
  }
  return out;
}

/**
 * The deployment config an org with a copy runs with, before validation (spec A §5.4): the
 * platform's values of the platform-only keys (their secrets included: an org cannot set them),
 * and for each `override` key the copy's value (its non-secret part and its own secrets). An
 * `override` key the copy does not hold (one that became overridable after the copy was made)
 * takes the platform's value with every secret leaf removed: a copy never falls back to a platform
 * secret, required or not. Copy values of keys that are no longer `override` are ignored.
 */
export function mergeCopy(schema: z.ZodTypeAny, platform: unknown, copy: StoredCopy): Obj {
  const levels = fieldLevels(schema);
  const secrets = secretLeafPaths(schema);
  const plat: Obj = isObj(platform) ? platform : {};
  const out: Obj = {};
  for (const [key, level] of levels) {
    if (level !== "override") {
      if (plat[key] !== undefined) out[key] = structuredClone(plat[key]);
      continue;
    }
    const own: Obj = {};
    if (copy.config[key] !== undefined) own[key] = structuredClone(copy.config[key]);
    const keySecrets = secrets.filter((p) => under(p, key));
    // a secret never comes from the non-secret part, even a hand-edited one
    for (const p of keySecrets) deleteDeep(own, p);
    for (const p of keySecrets) {
      const v = copy.secrets[p];
      if (v !== undefined) setDeep(own, p, structuredClone(v));
    }
    if (own[key] !== undefined) {
      out[key] = own[key];
      continue;
    }
    if (plat[key] === undefined) continue;
    const fallback: Obj = { [key]: structuredClone(plat[key]) };
    for (const p of keySecrets) deleteDeep(fallback, p);
    if (fallback[key] !== undefined) out[key] = fallback[key];
  }
  return out;
}

/** Cache only sealed copies. A missing row is determined by PostgreSQL on each read. */
type CachedCopy = { copy: true; sealed: string };

const CACHE_KEY_INFO = "org-override-cache";
/** Lifetime of a cached copy (seconds). */
const COPY_TTL = 300;
/** Lifetime of a generation token (seconds), longer than the cached copy it can identify. */
const GENERATION_TTL = 86_400;
/** The Redis key of the cache generation of (org, plugin); a copy write replaces it. */
const generationKey = (orgId: string, plugin: string) => `effective-config-gen:${orgId}:${plugin}`;
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * The effective extension config of an org (spec A §5.3, §5.4, §6): the platform's deployment
 * config while the org follows it, or the platform's values with the org's copy applied to the
 * overridable fields. Every org-bound call takes its config from here.
 *
 * What it returns goes to the extension, so it is the extension's view: without the push
 * credentials an in-process push provider leaves to the kernel's broker (`extensionConfig`,
 * `extensionView`). Kernel code that needs the raw values reads the instance's `config`.
 *
 * Following orgs get this replica's running config (`ctx.config`), so a platform change reaches
 * them as soon as the instance has it. For a copy, the platform's raw (unparsed) deployment config
 * and the copy's raw values are merged and parsed once, so a schema transform runs exactly once.
 * The org copy and secrets are sealed together in Redis. Each read checks the current
 * PostgreSQL row revision under the caller's scope. The revision is authenticated with
 * the ciphertext, so a missed eviction or late fill cannot restore a retired copy.
 * Redis generations speed up eviction and are independent of the grant epoch.
 *
 * It reads the running instances from the {@link ExtensionRegistry} and the raw platform config
 * from the install records (not through the host), so the host can inject it for its hook
 * dispatcher.
 */
@Injectable()
export class EffectiveConfigs {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CacheService) readonly cacheService: CacheService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "current">,
    @Inject(ExtensionInstalls)
    private readonly installs: Pick<ExtensionInstalls, "effectiveDeploymentConfig">,
    @Inject(KernelConfigService) private readonly kernelConfig: Pick<KernelConfigService, "get">,
    /** Secret values of a copy read here are masked in the logs. */
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * The config of `plugin` for work done for the platform (a `platform.page` view, UI slots spec
   * §7): the running instance's deployment config, no org copy applies; `notRunning` when the
   * extension is not running on this replica.
   */
  platform(plugin: string): EffectiveConfig {
    const inst = this.registry.current(plugin);
    if (!inst) return notRunning();
    return { ok: true, config: inst.extensionConfig, source: "platform" };
  }

  /**
   * The effective config of `plugin` for `orgId`. Following: the running platform config, `ok:
   * false` when it leaves a required overridable field empty (the host loaded it with those
   * fields optional, so that is the only way the full schema can refuse it). Copy: the platform's
   * raw config with the copy applied ({@link mergeCopy}), parsed once with the full schema. An
   * extension not running on this replica -> `ok: false`, `notRunning`, with a root issue.
   */
  async get(orgId: string, plugin: string): Promise<EffectiveConfig> {
    return this.resolveFor(orgId, plugin, false);
  }

  /** Kernel-only snapshot for the signed operation, never an extension call argument. */
  async forArkDiscovery(orgId: string, plugin: string): Promise<EffectiveConfig> {
    return this.resolveFor(orgId, plugin, true);
  }

  private async resolveFor(
    orgId: string,
    plugin: string,
    signed: boolean,
  ): Promise<EffectiveConfig> {
    const inst = this.registry.current(plugin);
    if (!inst || (signed && !inst.manifest.permissions?.arkDiscovery)) return notRunning();
    const schema = inst.manifest.config?.deployment as z.ZodTypeAny | undefined;
    if (!schema)
      return { ok: true, config: signed ? inst.config : inst.extensionConfig, source: "platform" };
    const levels = fieldLevels(schema);
    // without an overridable field there is no copy to apply, and the loaded config is complete
    if (![...levels.values()].includes("override")) {
      return { ok: true, config: signed ? inst.config : inst.extensionConfig, source: "platform" };
    }
    const copy = await this.copyOf(orgId, plugin);
    if (!copy) {
      const missing = missingOverridable(schema, inst.config);
      if (missing.length === 0) {
        return {
          ok: true,
          config: signed ? inst.config : inst.extensionConfig,
          source: "platform",
        };
      }
      return {
        ok: false,
        issues: missing.map((path) => ({
          path,
          segments: [path],
          message: "required: the platform leaves it empty",
        })),
      };
    }
    const values = Object.values(copy.secrets);
    if (values.length > 0) this.log.addOrgSecrets(values);
    // the host's raw read (ExtensionHost.rawDeploymentConfig): startup config plus the PG values
    const raw = await this.installs.effectiveDeploymentConfig(
      plugin,
      this.kernelConfig.get().extensionConfig[plugin],
      schema,
    );
    // the full schema, object-level refinements included: zod runs them only once every field
    // parsed, so a refinement never sees an absent required field
    const r = schema.safeParse(mergeCopy(schema, raw, copy));
    return r.success
      ? { ok: true, config: signed ? r.data : inst.extensionView(r.data), source: "copy" }
      : { ok: false, issues: toIssues(r.error) };
  }

  /** The org's copy (decrypted), or undefined while it follows the platform. */
  async copyOf(orgId: string, plugin: string): Promise<StoredCopy | undefined> {
    // RLS would otherwise hide a copy and silently select the platform credentials.
    const scope = currentScope();
    // Platform catalog previews span orgs. Both reads filter by org_id even when RLS allows all.
    if (scope?.kind !== "platform" && (scope?.kind !== "org" || scope.orgId !== orgId))
      throw new Error("Expected the matching org scope or platform scope for effective config");
    // inside a transaction: no Redis, read what the transaction sees
    if (currentStore()) return (await this.readCopy(orgId, plugin)) ?? undefined;
    // Check existence too. Creating a copy can withdraw access to platform credentials.
    const row = await this.db
      .selectFrom("extension_org_overrides")
      .select("cache_revision")
      .where("plugin", "=", plugin)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) return undefined;
    const gen = await this.cacheService.getOrInitGeneration(
      generationKey(orgId, plugin),
      GENERATION_TTL,
    );
    if (gen === undefined) return (await this.readCopy(orgId, plugin)) ?? undefined;
    const cached = await this.cachedCopy(orgId, plugin, gen, row.cache_revision);
    if (cached?.copy) {
      const opened = this.open(orgId, plugin, row.cache_revision, cached.sealed);
      if (opened) return opened;
    }
    // A concurrent write, lost invalidation or retired key requires a fresh snapshot.
    await this.cacheService.del(copyCacheKey(orgId, plugin, gen));
    return (await this.readCopy(orgId, plugin)) ?? undefined;
  }

  /**
   * Makes old copies unreachable with a new generation token and deletes the previous cache entry
   * if its token is known. Call it after the write committed (`afterCommit`).
   */
  async invalidate(orgId: string, plugin: string): Promise<void> {
    const key = generationKey(orgId, plugin);
    const old = await this.cacheService.get(key);
    await this.cacheService.set(key, randomUUID(), GENERATION_TTL);
    if (old !== undefined) await this.cacheService.del(copyCacheKey(orgId, plugin, old));
  }

  /** A cache fill must read the exact row revision that will authenticate the ciphertext. */
  @Cacheable({ key: "effective-config:#{0}:#{1}:#{2}", ttl: COPY_TTL })
  private async cachedCopy(
    orgId: string,
    plugin: string,
    _gen: string,
    revision: string,
  ): Promise<CachedCopy | null> {
    const copy = await this.readCopy(orgId, plugin, revision);
    return copy ? { copy: true, sealed: this.seal(orgId, plugin, revision, copy) } : null;
  }

  /**
   * The copy row and its secrets from one snapshot (joins the caller's transaction, so a write
   * sees what it just wrote).
   */
  @Transactional({ isolationLevel: "repeatable read" })
  private async readCopy(
    orgId: string,
    plugin: string,
    revision?: string,
  ): Promise<StoredCopy | null> {
    const t = this.db;
    const row = await t
      .selectFrom("extension_org_overrides")
      .select(["config", "cache_revision"])
      .where("plugin", "=", plugin)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row || (revision !== undefined && row.cache_revision !== revision)) return null;
    const prefix = overrideSecretKey(plugin, "");
    const keys = await t
      .selectFrom("secrets")
      .select("key")
      .where("namespace", "=", OVERRIDE_SECRETS_NAMESPACE)
      .where("org_id", "=", orgId)
      .where("key", "like", `${prefix}%`)
      .execute();
    const store = createSecrets(t, this.keyring, OVERRIDE_SECRETS_NAMESPACE);
    const secrets: Record<string, unknown> = {};
    for (const { key } of keys) {
      if (!key.startsWith(prefix)) continue;
      const v = await store.get(orgId, key);
      if (v !== null) secrets[key.slice(prefix.length)] = JSON.parse(v);
    }
    return { config: row.config ?? {}, secrets };
  }

  /**
   * The number of orgs (not deleted) where the extension is on and has no valid effective config
   * (spec A §5.4a). Following orgs share the platform's result; each copy is checked on its own.
   * 0 when the extension is not running on this replica.
   */
  async countNeedingConfig(plugin: string): Promise<number> {
    if (!this.registry.current(plugin)) return 0;
    const rows = await this.db
      .selectFrom(enabledExtensionsByOrg(this.db, [plugin]).as("en"))
      .leftJoin("extension_org_overrides as ov", (j) =>
        j.onRef("ov.org_id", "=", "en.org_id").onRef("ov.plugin", "=", "en.plugin"),
      )
      .select(["en.org_id as orgId", "ov.org_id as copyOrg"])
      .execute();
    let n = 0;
    let following: boolean | undefined;
    for (const r of rows) {
      // The deployment-wide count resolves each selected org under its own scope.
      const resolve = () => withOrgScope(r.orgId, () => this.get(r.orgId, plugin));
      if (r.copyOrg === null) {
        following ??= (await resolve()).ok;
        if (!following) n++;
      } else if (!(await resolve()).ok) n++;
    }
    return n;
  }

  private cacheKey() {
    return this.keyring.deriveKey(CACHE_KEY_INFO);
  }

  private seal(orgId: string, plugin: string, revision: string, copy: StoredCopy): string {
    const keys = this.cacheKey();
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv("aes-256-gcm", keys.current, iv);
    cipher.setAAD(Buffer.from(`${orgId}\0${plugin}\0${revision}`, "utf8"));
    const data = Buffer.concat([cipher.update(JSON.stringify(copy), "utf8"), cipher.final()]);
    return `${keys.currentId}:${Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64")}`;
  }

  private open(
    orgId: string,
    plugin: string,
    revision: string,
    sealed: string,
  ): StoredCopy | undefined {
    const at = sealed.indexOf(":");
    const key = at > 0 ? this.cacheKey().byId(sealed.slice(0, at)) : undefined;
    if (!key) return undefined;
    try {
      const blob = Buffer.from(sealed.slice(at + 1), "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, IV_LEN));
      decipher.setAAD(Buffer.from(`${orgId}\0${plugin}\0${revision}`, "utf8"));
      decipher.setAuthTag(blob.subarray(IV_LEN, IV_LEN + TAG_LEN));
      const plain = Buffer.concat([
        decipher.update(blob.subarray(IV_LEN + TAG_LEN)),
        decipher.final(),
      ]).toString("utf8");
      return JSON.parse(plain) as StoredCopy;
    } catch {
      return undefined;
    }
  }
}

/** The cache key of a copy under a generation (the `@Cacheable` key of `cachedCopy`). */
const copyCacheKey = (orgId: string, plugin: string, gen: string) =>
  `effective-config:${orgId}:${plugin}:${gen}`;
