import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { orgCapsTopic, PLATFORM_CAPS_TOPIC } from "../invalidation/hints.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { enabledExtensionsQuery } from "./enabled.js";
import { platformAllowsCapability } from "./platform-capability-policy.js";
import { ExtensionPointServing, ExtensionPointServingModule } from "./point-serving.js";
import { ExtensionRegistry, ExtensionRegistryModule } from "./registry.js";

// Add points in the same change that enforces the switch at dispatch.
const platformPoints = new Set([
  "channel",
  "context",
  "conversation-target",
  "device-provider",
  "directory",
  "file-preview",
  "model-provider",
  "push-provider",
  "trigger-source",
  "web-fetch",
  "web-search",
]);
const orgPoints = new Set(["context"]);

export interface CapabilityProviderView {
  point: string;
  extension: string;
  /** The preference at the scope being managed. */
  enabled: boolean;
  /** The preference intersected with any upstream policy. */
  effective: boolean;
}

type PolicyScope = { kind: "platform" } | { kind: "org"; orgId: string };

function canReadOrg(orgId: string): boolean {
  const scope = currentScope();
  return scope?.kind === "platform" || (scope?.kind === "org" && scope.orgId === orgId);
}

/**
 * Stores deny intent separately from a package and an extension. An absent row allows the point
 * through this gate. Callers still apply the extension's existing registration and authority.
 * Policy reads are fresh on each call and do not depend on delivery of the view refresh hint.
 */
@Injectable()
export class CapabilityAvailability {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ExtensionPointServing) private readonly serving: ExtensionPointServing,
    @Inject(InvalidationHints) private readonly hints: InvalidationHints,
  ) {}

  /** Applies only the platform deny policy. Also require existing admission and eligibility. */
  platformAllows(point: string, extension: string): Promise<boolean> {
    return platformAllowsCapability(this.kdb.db, point, extension);
  }

  /** Applies both deny policies. Also require existing admission and eligibility for the org. */
  async orgAllows(orgId: string, point: string, extension: string): Promise<boolean> {
    if (!canReadOrg(orgId)) return false;
    const row = await this.kdb.db
      .selectNoFrom(({ exists, not, or, selectFrom }) =>
        not(
          or([
            exists(
              selectFrom("platform_capability_denials")
                .select("point")
                .where("point", "=", point)
                .where("extension", "=", extension),
            ),
            exists(
              selectFrom("org_capability_denials")
                .select("point")
                .where("org_id", "=", orgId)
                .where("point", "=", point)
                .where("extension", "=", extension),
            ),
          ]),
        ).as("enabled"),
      )
      .executeTakeFirstOrThrow();
    return row.enabled === true;
  }

  /** Durable deny intent for one org and point, including providers absent on this replica. */
  async orgDenials(orgId: string, point: string): Promise<Set<string>> {
    if (!canReadOrg(orgId)) throw new ApiError("org.not_found", "Organization not found");
    const db = this.kdb.db;
    const rows = await db
      .selectFrom("platform_capability_denials")
      .select("extension")
      .where("point", "=", point)
      .union(
        db
          .selectFrom("org_capability_denials")
          .select("extension")
          .where("org_id", "=", orgId)
          .where("point", "=", point),
      )
      .execute();
    return new Set(rows.map((row) => row.extension));
  }

  listPlatform(point: string): Promise<CapabilityProviderView[]> {
    return this.list({ kind: "platform" }, point);
  }

  listOrg(orgId: string, point: string): Promise<CapabilityProviderView[]> {
    return this.list({ kind: "org", orgId }, point);
  }

  @Transactional()
  setPlatform(point: string, extension: string, enabled: boolean, actorId: string) {
    return this.set({ kind: "platform" }, point, extension, enabled, actorId);
  }

  @Transactional()
  setOrg(orgId: string, point: string, extension: string, enabled: boolean, actorId: string) {
    return this.set({ kind: "org", orgId }, point, extension, enabled, actorId);
  }

  private async list(scope: PolicyScope, point: string): Promise<CapabilityProviderView[]> {
    const providers = await this.eligibleProviders(scope, point);
    if (providers.length === 0) return [];
    const db = this.kdb.db;
    const platform = db
      .selectFrom("platform_capability_denials")
      .select("extension")
      .select(sql<"platform" | "org">`'platform'`.as("scope"))
      .where("point", "=", point)
      .where("extension", "in", providers);
    const preferences =
      scope.kind === "platform"
        ? await platform.execute()
        : await platform
            .unionAll(
              db
                .selectFrom("org_capability_denials")
                .select("extension")
                .select(sql<"platform" | "org">`'org'`.as("scope"))
                .where("org_id", "=", scope.orgId)
                .where("point", "=", point)
                .where("extension", "in", providers),
            )
            .execute();
    const platformDenied = new Set(
      preferences.filter((row) => row.scope === "platform").map((row) => row.extension),
    );
    const denied =
      scope.kind === "platform"
        ? platformDenied
        : new Set(preferences.filter((row) => row.scope === "org").map((row) => row.extension));
    return providers.map((extension) => ({
      point,
      extension,
      enabled: !denied.has(extension),
      effective: !denied.has(extension) && !platformDenied.has(extension),
    }));
  }

  /**
   * Existing registration on the serving replica is required. A declared point alone does not
   * prove registration. Check durable parent state too, so a still-loaded install of a disabled
   * extension is not offered while the host reconciles.
   */
  private async eligibleProviders(scope: PolicyScope, point: string, extension?: string) {
    const points = scope.kind === "platform" ? platformPoints : orgPoints;
    if (!points.has(point)) {
      throw new ApiError("validation_failed", "This point has no provider switch at this scope");
    }
    if (scope.kind === "org" && !canReadOrg(scope.orgId)) {
      throw new ApiError("org.not_found", "Organization not found");
    }

    const entries = this.registry.list(point).filter((entry) => {
      return extension === undefined || entry.plugin === extension;
    });
    if (entries.length === 0) return [];
    const names = [...new Set(entries.map((entry) => entry.plugin))];
    const db = this.kdb.db;

    const enabledInstalls = await db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "in", names)
      .where("desired_state", "=", "enabled")
      .execute();
    const installed = new Set(enabledInstalls.map((row) => row.name));
    const active = entries.filter((entry) => {
      const instance = this.registry.current(entry.plugin);
      return (
        instance?.source === "config" || (instance !== undefined && installed.has(entry.plugin))
      );
    });

    if (scope.kind === "platform") return [...new Set(active.map((e) => e.plugin))].sort();

    const enabled = new Set(
      (await enabledExtensionsQuery(db, scope.orgId, extension).execute()).map((row) => row.plugin),
    );
    const failed = new Set<string>();
    const valid = await Promise.all(
      active
        .filter((entry) => enabled.has(entry.plugin))
        .map((entry) =>
          this.serving.evaluate(scope.orgId, point, entry.plugin, entry.impl, failed),
        ),
    );
    return [...new Set(valid.flatMap((entry) => (entry ? [entry.extension] : [])))].sort();
  }

  private async set(
    scope: PolicyScope,
    point: string,
    extension: string,
    enabled: boolean,
    actorId: string,
  ): Promise<CapabilityProviderView> {
    if (!(await this.eligibleProviders(scope, point, extension)).includes(extension)) {
      await this.refuseIneligible(scope, point, extension);
    }
    const orgId = scope.kind === "org" ? scope.orgId : undefined;
    if (await this.writePreference(point, extension, enabled, orgId)) {
      const db = this.kdb.db;
      await audit(db, {
        actorAccountId: actorId,
        ...(orgId === undefined ? {} : { orgId }),
        action: "extension_point.availability_set",
        target: extension,
        detail: { point, extension, enabled },
      });
      this.hints.publishAfterCommit(
        [orgId === undefined ? PLATFORM_CAPS_TOPIC : orgCapsTopic(orgId)],
        { kind: "capabilities" },
      );
    }
    return {
      point,
      extension,
      enabled,
      effective: enabled && (orgId === undefined || (await this.platformAllows(point, extension))),
    };
  }

  private async refuseIneligible(
    scope: PolicyScope,
    point: string,
    extension: string,
  ): Promise<never> {
    const current = this.registry.current(extension);
    const installed = await this.kdb.db
      .selectFrom("extension_installs")
      .select("desired_state")
      .where("name", "=", extension)
      .executeTakeFirst();
    if (!current && !installed && !this.registry.declared().has(extension)) {
      throw new ApiError("extension.not_found", `Extension ${extension} is unknown`);
    }
    if (!current || (current.source !== "config" && installed?.desired_state !== "enabled")) {
      throw new ApiError(
        "validation_failed",
        `Extension ${extension} is not registered on this deployment`,
      );
    }
    if (!this.registry.list(point).some((entry) => entry.plugin === extension)) {
      throw new ApiError("validation_failed", `Extension ${extension} does not provide ${point}`);
    }
    if (
      scope.kind === "org" &&
      !(await enabledExtensionsQuery(this.kdb.db, scope.orgId, extension).executeTakeFirst())
    ) {
      throw new ApiError(
        "validation_failed",
        `Extension ${extension} is not enabled in this organization`,
      );
    }
    if (scope.kind === "org") {
      throw new ApiError(
        "validation_failed",
        `Extension ${extension} has no valid configuration for this organization`,
      );
    }
    throw new ApiError(
      "validation_failed",
      `Extension ${extension} is no longer registered on this deployment`,
    );
  }

  private async writePreference(
    point: string,
    extension: string,
    enabled: boolean,
    orgId?: string,
  ) {
    const db = this.kdb.db;
    if (orgId === undefined) {
      const row = enabled
        ? await db
            .deleteFrom("platform_capability_denials")
            .where("point", "=", point)
            .where("extension", "=", extension)
            .returning("point")
            .executeTakeFirst()
        : await db
            .insertInto("platform_capability_denials")
            .values({ point, extension })
            .onConflict((oc) => oc.columns(["point", "extension"]).doNothing())
            .returning("point")
            .executeTakeFirst();
      return row !== undefined;
    }

    const row = enabled
      ? await db
          .deleteFrom("org_capability_denials")
          .where("org_id", "=", orgId)
          .where("point", "=", point)
          .where("extension", "=", extension)
          .returning("point")
          .executeTakeFirst()
      : await db
          .insertInto("org_capability_denials")
          .values({ org_id: orgId, point, extension })
          .onConflict((oc) => oc.columns(["org_id", "point", "extension"]).doNothing())
          .returning("point")
          .executeTakeFirst();
    return row !== undefined;
  }
}

@Module({
  imports: [ExtensionRegistryModule, ExtensionPointServingModule, InvalidationHintsModule],
  providers: [CapabilityAvailability],
  exports: [CapabilityAvailability],
})
export class CapabilityAvailabilityModule {}
