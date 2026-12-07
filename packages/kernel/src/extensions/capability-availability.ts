import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { enabledExtensionsQuery } from "./enabled.js";
import { ExtensionPointServing, ExtensionPointServingModule } from "./point-serving.js";
import { ExtensionRegistry, ExtensionRegistryModule } from "./registry.js";

export const CAPABILITY_INVALIDATION_JOB = "capability-availability-invalidation";
export type CapabilityInvalidationJobData = { orgId?: string };

// Existing controls for login sources, org previewer IDs and org trigger sources are
// independent already. Object storage, connector protocols and counters have no policy switch.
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
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  async platformAllows(point: string, extension: string): Promise<boolean> {
    const deny = await this.kdb.db
      .selectFrom("platform_capability_denials")
      .select("point")
      .where("point", "=", point)
      .where("extension", "=", extension)
      .executeTakeFirst();
    return deny === undefined;
  }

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
      throw new ApiError("validation_failed", "No eligible provider for this point and extension");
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
      const { rows } = await sql<{
        xact: string;
      }>`SELECT pg_current_xact_id()::text AS xact`.execute(db);
      const xact = rows[0]?.xact;
      if (xact === undefined) throw new Error("No transaction ID for capability invalidation");
      await this.outbox.add<CapabilityInvalidationJobData>({
        queue: MAINTENANCE_QUEUE_NAME,
        name: CAPABILITY_INVALIDATION_JOB,
        jobId: `capability-availability-${orgId ?? "platform"}-${xact}`,
        data: orgId === undefined ? {} : { orgId },
        ...(orgId === undefined ? {} : { orgId }),
      });
    }
    return {
      point,
      extension,
      enabled,
      effective: enabled && (orgId === undefined || (await this.platformAllows(point, extension))),
    };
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
  imports: [ExtensionRegistryModule, ExtensionPointServingModule],
  providers: [CapabilityAvailability],
  exports: [CapabilityAvailability],
})
export class CapabilityAvailabilityModule {}
