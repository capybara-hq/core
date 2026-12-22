import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { Keyring } from "../../ctx/secrets.js";
import { ApiError } from "../../errors.js";
import { ExtensionDeploymentConfigService } from "../../extensions/deployment-config.js";
import {
  isObj,
  mergeDeploymentConfig,
  readStoredDeploymentConfig,
} from "../../extensions/deployment-config-store.js";
import { assertE2bFileFields } from "../../extensions/e2b-endpoint-host.js";
import {
  e2bKeyBrokered,
  isolatedDeploymentSchema,
  secretMarkMismatches,
} from "../../extensions/isolated/admission.js";
import { reviewedE2bBuildConfig } from "../../extensions/isolated/e2b-config.js";
import { PluginDeploymentConfigLock } from "../../extensions/locks.js";
import { leaseStateOf, readGrantSurfaceBySha256 } from "../../extensions/revocation-leases.js";
import { SuperAdminLock } from "../../identity/super-admin.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { KEYRING } from "../../infra/tokens.js";
import { E2B_PLUGIN, e2bEndpointDigest } from "../provider-transports/e2b-endpoint.js";
import { E2B_RECIPE_DIGEST } from "./recipe.js";
import type { E2bTemplateBuild } from "./types.js";

type Snapshot =
  | { reason: "not_installed" | "not_approved" | "startup_config" | "missing_config" }
  | {
      reason: null;
      alias: string | null;
      endpointDigest: string;
      configVersion: string;
      apiKey: string;
    };

@Injectable()
export class E2bTemplateConfig {
  constructor(
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(PluginDeploymentConfigLock) private readonly lock: PluginDeploymentConfigLock,
    @Inject(SuperAdminLock) private readonly admins: SuperAdminLock,
    @Inject(ExtensionDeploymentConfigService)
    private readonly deployment: ExtensionDeploymentConfigService,
  ) {}

  // A worker may have no active revision while the first template is missing.
  // Validate the installed package's static schema before reading the credential.
  @Transactional()
  private async snapshot(): Promise<Snapshot> {
    const startup = this.config.get().extensionConfig[E2B_PLUGIN];
    if (
      startup !== undefined &&
      (!isObj(startup) ||
        ["apiKey", "apiUrl", "domain", "template"].some((key) => Object.hasOwn(startup, key)))
    )
      return { reason: "startup_config" };
    try {
      assertE2bFileFields(this.config.extensionFiles);
    } catch {
      return { reason: "startup_config" };
    }
    await this.lock.lock(E2B_PLUGIN);
    const db = this.db.db;
    const install = await db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select(["p.section", "i.sha256", "i.install_generation"])
      .where("i.name", "=", E2B_PLUGIN)
      .where("i.desired_state", "=", "enabled")
      .executeTakeFirst();
    if (!install) return { reason: "not_installed" };
    const grant = leaseStateOf(await readGrantSurfaceBySha256(db, install.sha256));
    if (grant.status !== "approved" || !grant.serving.has("provides:device-provider@2"))
      return { reason: "not_approved" };
    const section = install.section as PluginExtensionSection;
    if (!e2bKeyBrokered(section) || secretMarkMismatches(section).length)
      return { reason: "not_approved" };
    // Every deployment save, including key rotation, rewrites this row under the same lock.
    const revision = await db
      .selectFrom("extension_deployment_configs")
      .select(sql<string>`xmin::text`.as("version"))
      .where("plugin", "=", E2B_PLUGIN)
      .executeTakeFirst();
    if (!revision) return { reason: "missing_config" };
    const stored = await readStoredDeploymentConfig(db, this.keyring, E2B_PLUGIN, {
      secretPaths: ["apiKey"],
    });
    try {
      const schema = isolatedDeploymentSchema(section.configSchemas?.deployment);
      const value = reviewedE2bBuildConfig(schema, mergeDeploymentConfig(stored, startup));
      return {
        reason: null,
        alias: value.template ?? null,
        apiKey: value.apiKey,
        endpointDigest: e2bEndpointDigest(value.apiOrigin, value.domain).toString("hex"),
        configVersion: [install.install_generation, grant.generation, revision.version].join("-"),
      };
    } catch {
      return { reason: "missing_config" };
    }
  }

  async read() {
    const value = await this.snapshot();
    if (value.reason !== null) return undefined;
    const { endpointDigest, configVersion, apiKey } = value;
    return { endpointDigest, configVersion, apiKey };
  }

  async availability() {
    const value = await this.snapshot();
    return value.reason === null
      ? {
          reason: null,
          alias: value.alias,
          configVersion: value.configVersion,
          endpointDigest: value.endpointDigest,
        }
      : { reason: value.reason, alias: null };
  }

  @Transactional({ propagation: "mandatory" })
  async apply(
    build: Pick<
      E2bTemplateBuild,
      "phase" | "recipe_digest" | "config_version" | "endpoint_digest" | "id" | "alias"
    >,
    actor: string,
    actorTokenId?: string,
    detail?: Record<string, unknown>,
  ): Promise<boolean> {
    if (build.phase !== "ready" || build.recipe_digest !== E2B_RECIPE_DIGEST) return false;
    try {
      await this.admins.lockAndAuthorize(actor);
      const value = await this.read();
      if (
        !value ||
        value.endpointDigest !== build.endpoint_digest ||
        value.configVersion !== build.config_version
      )
        return false;
      await this.deployment.put(E2B_PLUGIN, { template: build.alias }, actor, actorTokenId, [], {
        ...detail,
        e2bTemplateBuild: build.id,
      });
      return true;
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.code === "forbidden" || error.code === "extension.config_readonly")
      )
        return false;
      throw error;
    }
  }
}
