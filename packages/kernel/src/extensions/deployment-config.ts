import { isDeepStrictEqual } from "node:util";
import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { core, z } from "zod";
import type { KernelAppOptions } from "../app.js";
import { getPath, secretValues } from "../config/fields.js";
import {
  type ConfigSourceKind,
  configSourceKind,
  extensionConfigSources,
  fieldSource,
} from "../config/sources.js";
import { createSecrets, type Keyring } from "../ctx/secrets.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING } from "../infra/tokens.js";
import { PLATFORM_CAPS_TOPIC } from "../invalidation/hints.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { KERNEL_APP_OPTIONS } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import type { PublishBus } from "./admin-view.js";
import {
  type ConfigIssue,
  issuePaths,
  toIssues,
  withoutUntouchedMissing,
} from "./config-issues.js";
import {
  configMessages,
  hintedSecretPaths,
  type JsonSchema,
  safeConfigFormSchema,
} from "./config-json-schema.js";
import {
  applySecretEntries,
  assertValidSecretEntries,
  levelsOf,
  orgMustConfigureOf,
  renderDeploymentConfigView,
  staticDeploymentSchema,
} from "./deployment-config/helpers.js";
import type {
  DeploymentConfigField,
  DeploymentConfigView,
  Obj,
  SecretEntry,
} from "./deployment-config/types.js";
import {
  DEPLOYMENT_SECRETS_ORG,
  type DeploymentSchemaInfo,
  deleteDeep,
  mergeDeploymentConfig,
  readStoredDeploymentConfig,
  SECRETS_NAMESPACE,
  schemaFields,
  secretKey,
  secretPathsOf,
  setDeep,
} from "./deployment-config-store.js";
import { ExtensionDisplayNames } from "./display-name.js";
import { ExtensionHost } from "./host.js";
import { ExtensionInstalls } from "./installs.js";
import { ExtensionLifecycle } from "./lifecycle.js";
import { PLUGIN_DEPLOYMENT_CONFIG_TOPIC } from "./lifecycle-topics.js";
import { PluginDeploymentConfigLock } from "./locks.js";
import { parseLoadGate } from "./org-levels.js";

export type { ConfigIssue, DeploymentConfigField, DeploymentConfigView, SecretEntry };
export {
  applySecretEntries,
  DEPLOYMENT_SECRETS_ORG,
  type DeploymentSchemaInfo,
  mergeDeploymentConfig,
  PLUGIN_DEPLOYMENT_CONFIG_TOPIC,
  readStoredDeploymentConfig,
  schemaFields,
  secretPathsOf,
  staticDeploymentSchema,
};

/**
 * Deployment-level extension config (D8 / C10): non-secret fields are stored in
 * `extension_deployment_configs`, each secret field encrypted in `capybara.secrets` (namespace
 * `kernel`, org `_deployment`, key `plugin-deployment-config:<plugin>:<path>`). Fields present in the
 * startup config (file / Nacos / env) are read-only and show their source; the effective value
 * follows {@link mergeDeploymentConfig}. No in-process state, shared by every replica.
 * Secret values are never echoed: responses only say "set", audits only record which paths changed.
 */
@Injectable()
export class ExtensionDeploymentConfigService {
  /** Where each startup-config field comes from (see `extensionConfigSources`); those fields are read-only. */
  private readonly sources: Record<string, Record<string, ConfigSourceKind>>;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The super admin lock (identity/super-admin.ts): joins the transaction. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(PluginDeploymentConfigLock) private readonly configLock: PluginDeploymentConfigLock,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    /** This replica's extension schemas (loaded, config-declared or prepared install records). */
    @Inject(ExtensionHost) private readonly host: ExtensionHost,
    /** The effective (stored plus startup) deployment config. */
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    /** Applies a saved config on this replica at once (other replicas through the bus). */
    @Inject(ExtensionLifecycle) private readonly lifecycle: ExtensionLifecycle,
    /** Publishes {@link PLUGIN_DEPLOYMENT_CONFIG_TOPIC} after a save (a failure only warns). */
    @Inject(KERNEL_BUS) private readonly bus: PublishBus,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(KERNEL_APP_OPTIONS) options: Pick<KernelAppOptions, "env" | "extensionConfigSources">,
    @Inject(ExtensionDisplayNames) private readonly displayNames: ExtensionDisplayNames,
    /** A saved or cleared config publishes `platform-caps` after it applied here. */
    @Inject(InvalidationHints) private readonly hints: Pick<InvalidationHints, "publish">,
  ) {
    const env = options.env ?? process.env;
    this.sources =
      options.extensionConfigSources ??
      extensionConfigSources(
        { extensionConfig: config.get().extensionConfig },
        env,
        configSourceKind(env),
      );
  }

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** The startup config's `extensionConfig` (file / Nacos merged with env). */
  private fileConfig(): Record<string, unknown> {
    return this.config.get().extensionConfig;
  }

  /**
   * The extension's deployment config description; undefined when the deployment does not know
   * the extension (`extension.not_found`). Public for tests only.
   */
  async schemaOf(plugin: string): Promise<DeploymentSchemaInfo | undefined> {
    const local = this.host.deploymentSchema(plugin);
    if (local) return { ...local, fields: schemaFields(local.schema) };
    // An install record with the same name as a config-declared extension does not take effect
    if (this.host.declared().has(plugin)) return undefined;
    return staticDeploymentSchema(this.db, plugin);
  }

  /**
   * Effective deployment config of a plugin (unvalidated): startup config as the base, overlaid
   * with fields saved in PG. When `schema` is provided, merges according to its fields.
   */
  effective(plugin: string, fileValue: unknown, schema?: core.$ZodType): Promise<unknown> {
    return this.installs.effectiveDeploymentConfig(plugin, fileValue, schema);
  }

  /** Admin view; an extension unknown to the deployment -> `extension.not_found`. */
  async view(plugin: string): Promise<DeploymentConfigView> {
    const info = await this.info(plugin);
    const [stored, displayName] = await Promise.all([
      this.readStored(plugin, info),
      this.displayNames.get(plugin),
    ]);
    return this.render(plugin, info, stored, displayName);
  }

  /** `REPEATABLE READ` read-only: every stored field from one snapshot. */
  @Transactional({
    propagation: "requires_new",
    isolationLevel: "repeatable read",
    accessMode: "read only",
  })
  private readStored(plugin: string, info: DeploymentSchemaInfo): Promise<Obj> {
    return readStoredDeploymentConfig(this.db, this.keyring, plugin, {
      secretPaths: secretPathsOf(info.fields),
    });
  }

  /**
   * Saves some fields: `values` keyed by field dot path, `null` = clear (back to the default),
   * omitted = unchanged.
   * - Unknown to the deployment -> `extension.not_found`; no deployment config, unknown field, or
   *   invalid after merging -> `extension.config_invalid` (details carry only paths and
   *   messages), except a problem in a read-only startup-config field itself and a value missing
   *   on a path the save did not touch (one capability section saved while another is
   *   incomplete): those are saved and the extension stays pending configuration;
   * - a field present in the startup config (file / Nacos / env) -> 409 `extension.config_readonly`.
   * `secretEntries` change single keys of secret records some `x-ui.secrets[].path` names
   * ({@link SecretEntry}; spec §4.3): applied under the same locks to the decrypted record, which
   * is re-encrypted whole, then validated with `values`; the audit lists the record's path, no keys.
   * A path no hint names -> 400 `validation_failed`; one in the startup config -> 409
   * `extension.config_readonly`.
   * In a transaction, first `lockSuperAdminsAndAuthorize` (re-checks the super admin under
   * the lock), then an advisory lock per extension; audit `extension.deployment_config_updated`
   * (detail only `changedPaths`). After the commit publishes {@link PLUGIN_DEPLOYMENT_CONFIG_TOPIC} and
   * applies it on this replica right away.
   */
  async put(
    plugin: string,
    values: Record<string, unknown>,
    actor: string,
    actorTokenId?: string,
    secretEntries: readonly SecretEntry[] = [],
    /** Merged into the audit detail (a Platform operation's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<DeploymentConfigView> {
    const info = await this.info(plugin);
    if (info.fields.length === 0) {
      throw new ApiError(
        "extension.config_invalid",
        `Extension ${plugin} has no deployment config`,
      );
    }
    const byPath = new Map(info.fields.map((f) => [f.path, f]));
    const unknown = Object.keys(values).filter((p) => !byPath.has(p));
    if (unknown.length > 0) {
      throw new ApiError(
        "extension.config_invalid",
        `Unknown deployment config fields for extension ${plugin}`,
        unknown.map((path) => ({ path, message: "unknown field" })),
      );
    }
    assertValidSecretEntries(plugin, info, this.hintedPaths(plugin, info), values, secretEntries);
    const sources = this.sources[plugin];
    const entryPaths = [...new Set(secretEntries.map((e) => e.path))];
    const readonly = [...Object.keys(values), ...entryPaths].filter(
      (p) => fieldSource(sources, p) !== undefined,
    );
    if (readonly.length > 0) {
      throw new ApiError(
        "extension.config_readonly",
        `These deployment config fields of extension ${plugin} are set in the startup config (file, Nacos or environment) and are read-only here: ${readonly.join(", ")}`,
        readonly.map((path) => ({ path, source: fieldSource(sources, path) })),
      );
    }
    const fileValue = this.fileConfig()[plugin];
    const fieldPaths = info.fields.map((f) => f.path);
    const { saved, changed } = await this.write(
      plugin,
      values,
      secretEntries,
      actor,
      actorTokenId,
      info,
      sources,
      fileValue,
      auditDetail,
    );
    const stored = saved ?? {};
    if (info.schema) {
      const secrets = secretValues(
        info.schema,
        mergeDeploymentConfig(stored, fileValue, fieldPaths),
      );
      if (secrets.length > 0) this.log.addSecrets(secrets);
    }
    if (changed.length > 0) {
      const applyEverywhere = async () => {
        try {
          await this.bus.publish(PLUGIN_DEPLOYMENT_CONFIG_TOPIC, { plugin });
        } catch (err) {
          this.log.warn("cannot publish plugin-deployment-config after saving", { plugin, err });
        }
        try {
          await this.lifecycle.applyConfig(plugin);
        } catch (err) {
          this.log.error("applying the plugin deployment config on this replica failed", {
            plugin,
            err,
          });
        }
        // the config may move whether orgs can call the extension (needs config): every org's
        // members refetch (already after the commit)
        await this.hints.publish([PLATFORM_CAPS_TOPIC], { kind: "capabilities" });
      };
      // Inside a caller's transaction (a Platform write applying the person's sealed values) the
      // save is not committed yet: replicas re-read only after the commit
      if (this.txHost.current() !== undefined) afterCommit(applyEverywhere);
      else await applyEverywhere();
    }
    return this.render(plugin, info, stored, await this.displayNames.get(plugin));
  }

  /**
   * Clears the deployment config stored in PG: the `extension_deployment_configs` row and every
   * secret stored for the extension (any path, also ones an older version declared). Fields from
   * the startup config (file / Nacos / env) are untouched and stay in effect (they stay
   * `readonly` in the view; only the startup config changes them). Unknown to the deployment ->
   * `extension.not_found`.
   * In a transaction: `lockAndAuthorize` (re-checks the super admin under the lock), the advisory
   * lock per extension, audit `extension.config_cleared` (detail `clearedPaths`: the stored field
   * paths, never values; nothing stored -> no audit, no publish). After the commit publishes
   * {@link PLUGIN_DEPLOYMENT_CONFIG_TOPIC} and applies it on this replica: every replica re-reads,
   * and the extension loads from what remains, or is unloaded and becomes pending configuration
   * when that is missing or invalid (`ExtensionHost.applyDeploymentConfig`), without a restart.
   */
  async clear(
    plugin: string,
    actor: string,
    actorTokenId?: string,
    /** Merged into the audit detail (a Platform operation's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<DeploymentConfigView> {
    const info = await this.info(plugin);
    await this.clearStored(
      plugin,
      info.fields.map((f) => f.path),
      actor,
      actorTokenId,
      auditDetail,
    );
    return this.render(plugin, info, {}, await this.displayNames.get(plugin));
  }

  @Transactional()
  private async clearStored(
    plugin: string,
    fieldPaths: readonly string[],
    actor: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    const t = this.db;
    await this.adminLock.lockAndAuthorize(actor);
    await this.configLock.lock(plugin);
    // Even a shadowed write or empty clear invalidates pending private cleanup.
    if (plugin === "object-store-s3")
      await t
        .insertInto("extension_storage_cleanup_changes")
        .values({ kind: "credential" })
        .execute();
    const row = await t
      .selectFrom("extension_deployment_configs")
      .select("config")
      .where("plugin", "=", plugin)
      .forUpdate()
      .executeTakeFirst();
    const prefix = secretKey(plugin, "");
    const secretKeys = (
      await t
        .selectFrom("secrets")
        .select("key")
        .where("namespace", "=", SECRETS_NAMESPACE)
        .where("org_id", "=", DEPLOYMENT_SECRETS_ORG)
        .execute()
    )
      .map((r) => r.key)
      .filter((k) => k.startsWith(prefix));
    if (row === undefined && secretKeys.length === 0) return;
    if (secretKeys.length > 0) {
      await t
        .deleteFrom("secrets")
        .where("namespace", "=", SECRETS_NAMESPACE)
        .where("org_id", "=", DEPLOYMENT_SECRETS_ORG)
        .where("key", "in", secretKeys)
        .execute();
    }
    await t.deleteFrom("extension_deployment_configs").where("plugin", "=", plugin).execute();
    const clearedPaths = [
      ...new Set([
        ...fieldPaths.filter((p) => getPath(row?.config ?? {}, p) !== undefined),
        ...secretKeys.map((k) => k.slice(prefix.length)),
      ]),
    ].sort();
    await audit(t, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      action: "extension.config_cleared",
      target: plugin,
      detail: { clearedPaths, ...auditDetail },
    });
    afterCommit(async () => {
      try {
        await this.bus.publish(PLUGIN_DEPLOYMENT_CONFIG_TOPIC, { plugin });
      } catch (err) {
        this.log.warn("cannot publish plugin-deployment-config after clearing", { plugin, err });
      }
      try {
        await this.lifecycle.applyConfig(plugin);
      } catch (err) {
        this.log.error("applying the cleared plugin deployment config on this replica failed", {
          plugin,
          err,
        });
      }
      await this.hints.publish([PLATFORM_CAPS_TOPIC], { kind: "capabilities" });
    });
  }

  @Transactional()
  private async write(
    plugin: string,
    values: Record<string, unknown>,
    secretEntries: readonly SecretEntry[],
    actor: string,
    actorTokenId: string | undefined,
    info: DeploymentSchemaInfo,
    sources: Record<string, ConfigSourceKind> | undefined,
    fileValue: unknown,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<{ saved: Obj | undefined; changed: string[] }> {
    const fieldPaths = info.fields.map((f) => f.path);
    let changed: string[] = [];
    const t = this.db;
    await this.adminLock.lockAndAuthorize(actor);
    await this.configLock.lock(plugin);
    // Even a shadowed write or empty clear invalidates pending private cleanup.
    if (plugin === "object-store-s3")
      await t
        .insertInto("extension_storage_cleanup_changes")
        .values({ kind: "credential" })
        .execute();
    const before = await readStoredDeploymentConfig(t, this.keyring, plugin, {
      forUpdate: true,
      secretPaths: secretPathsOf(info.fields),
    });
    const next = structuredClone(before);
    for (const [path, v] of Object.entries(values)) {
      if (v === null) deleteDeep(next, path);
      else setDeep(next, path, structuredClone(v));
    }
    applySecretEntries(next, secretEntries);
    const touched = new Set([...Object.keys(values), ...secretEntries.map((e) => e.path)]);
    if (info.schema) {
      // overridable fields may stay empty on the platform (spec A §5.4a)
      const schema = info.schema as z.ZodTypeAny;
      const merged = mergeDeploymentConfig(next, fileValue, fieldPaths);
      const r = parseLoadGate(schema, merged);
      if (!r.success) {
        // What failed before this save: a value it leaves missing there is not its error
        const was = parseLoadGate(schema, mergeDeploymentConfig(before, fileValue, fieldPaths));
        const already = was.success ? new Set<string>() : issuePaths(was.error.issues);
        // Neither blocks the save; the extension stays pending configuration: a problem in a
        // read-only startup field (only the startup config can change it), and a value that
        // was already missing on a path this save did not touch (another section's field,
        // saved on its own). A config that loaded keeps loading: nothing new is let through.
        const issues = toIssues(
          {
            issues: withoutUntouchedMissing(schema, r.error.issues, merged, [...touched], already),
          },
          this.messagesOf(plugin, info),
        ).filter((i) => i.path === "" || fieldSource(sources, i.path) === undefined);
        if (issues.length > 0) {
          throw new ApiError(
            "extension.config_invalid",
            `Invalid deployment config for extension ${plugin}`,
            issues,
          );
        }
      }
    }
    changed = [...touched]
      .filter((p) => !isDeepStrictEqual(getPath(before, p), getPath(next, p)))
      .sort();
    const saved = next;
    if (changed.length === 0) return { saved, changed };
    const plain = structuredClone(next);
    const secrets = createSecrets(t, this.keyring, SECRETS_NAMESPACE);
    for (const f of info.fields) {
      if (!f.secret) continue;
      deleteDeep(plain, f.path);
      if (!touched.has(f.path)) continue;
      const v = getPath(next, f.path);
      if (v === undefined) await secrets.delete(DEPLOYMENT_SECRETS_ORG, secretKey(plugin, f.path));
      else await secrets.set(DEPLOYMENT_SECRETS_ORG, secretKey(plugin, f.path), JSON.stringify(v));
    }
    await t
      .insertInto("extension_deployment_configs")
      .values({ plugin, config: JSON.stringify(plain), updated_by: actor })
      .onConflict((oc) =>
        oc.column("plugin").doUpdateSet({
          config: JSON.stringify(plain),
          updated_by: actor,
          updated_at: new Date(),
        }),
      )
      .execute();
    await audit(t, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      action: "extension.deployment_config_updated",
      target: plugin,
      detail: { changedPaths: changed, ...auditDetail },
    });
    return { saved, changed };
  }

  private async info(plugin: string): Promise<DeploymentSchemaInfo> {
    const info = await this.schemaOf(plugin);
    if (!info) {
      throw new ApiError(
        "extension.not_found",
        `Extension ${plugin} is not known to this deployment`,
      );
    }
    return info;
  }

  private render(
    plugin: string,
    info: DeploymentSchemaInfo,
    stored: Obj,
    displayName: LocalizedName | null,
  ): DeploymentConfigView {
    const formSchema = this.formSchemaOf(plugin, info);
    return renderDeploymentConfigView({
      plugin,
      info,
      stored,
      displayName,
      fileValue: this.fileConfig()[plugin],
      sources: this.sources[plugin],
      extensionFiles: this.config.extensionFiles,
      formSchema,
      messages: formSchema && configMessages(formSchema),
    });
  }

  /**
   * The required `override` fields the platform left empty ({@link DeploymentConfigView}
   * `orgMustConfigure`); reads nothing when the extension has no `override` field. Unknown to the
   * deployment -> `extension.not_found`.
   */
  async orgMustConfigure(plugin: string): Promise<string[]> {
    const info = await this.info(plugin);
    const levels = levelsOf(info);
    if (![...levels.values()].includes("override")) return [];
    const stored = await this.readStored(plugin, info);
    const raw = mergeDeploymentConfig(
      stored,
      this.fileConfig()[plugin],
      info.fields.map((f) => f.path),
    );
    return orgMustConfigureOf(info, raw, levels);
  }

  /**
   * The form JSON Schema of the description: the zod schema's, else the package's static one. A
   * hint conversion that throws (a hand-made package) drops the hints: the plain schema, or none
   * when even the conversion fails; one warning per schema. Never throws.
   */
  private formSchemaOf(plugin: string, info: DeploymentSchemaInfo): JsonSchema | undefined {
    if (!info.schema) return info.jsonSchema;
    const r = safeConfigFormSchema(
      info.schema as z.ZodTypeAny,
      "deployment",
      (err, schema) =>
        this.log.warn(
          "the deployment config form schema could not be built with its UI hints; hints dropped",
          { plugin, version: info.version, schema, err },
        ),
      { provides: info.provides ?? [] },
    );
    return r?.schema;
  }

  private messagesOf(plugin: string, info: DeploymentSchemaInfo) {
    const js = this.formSchemaOf(plugin, info);
    return js && configMessages(js);
  }

  /** The secret record paths some hint of the form schema names. */
  private hintedPaths(plugin: string, info: DeploymentSchemaInfo): Set<string> {
    const js = this.formSchemaOf(plugin, info);
    return js ? hintedSecretPaths(js) : new Set();
  }
}
