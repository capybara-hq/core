import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { z } from "zod";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { SuperAdminLock } from "../../identity/super-admin.js";
import { CacheService } from "../../infra/cache/cache.service.js";
import { Cacheable } from "../../infra/cache/cacheable.decorator.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import {
  DeploymentCapacityOverride,
  type DeploymentCapacityPatch,
  OrgCapacityOverride,
  type OrgCapacityPatch,
} from "./capacity-overrides.schemas.js";

type DeploymentOverride = z.infer<typeof DeploymentCapacityOverride>;
type OrgOverride = z.infer<typeof OrgCapacityOverride>;
type Override = DeploymentOverride | OrgOverride;
type Mode = NonNullable<DeploymentOverride["mode"]>;
type Patch =
  | z.infer<typeof DeploymentCapacityPatch>
  | z.infer<typeof OrgCapacityPatch>
  | {
      mode: Mode | "inherit" | null;
    };

interface Actor {
  accountId: string;
  tokenId?: string | undefined;
  auditDetail?: Record<string, unknown>;
  requireRecentBrowser?: () => Promise<unknown>;
}

const CACHE_TTL = 15;
const GENERATION_TTL = 86_400;
const generationKey = (plugin: string) => `capacity-override-generation:${plugin}`;
// A stored mode is a preference. Keep independent limits even if the mode is unsupported.
const storedDeployment = DeploymentCapacityOverride.extend({
  mode: DeploymentCapacityOverride.shape.mode.catch("dedicated"),
});

function effectiveMode(override: Override | null, inherited: Mode): Mode {
  return override?.mode === undefined || override.mode === "inherit" ? inherited : override.mode;
}

@Injectable()
export class CapacityOverrides {
  constructor(
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CacheService) readonly cacheService: CacheService,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
  ) {}

  /** Returns saved preferences. Serving groups always include the org in their key. */
  async readFor(
    plugin: string,
    orgId?: string,
  ): Promise<{
    extension: DeploymentOverride | null;
    org: OrgOverride | null;
  }> {
    if (currentStore()) return this.readRows(plugin, orgId ?? null);
    const generation = await this.cacheService.getOrInitGeneration(
      generationKey(plugin),
      GENERATION_TTL,
    );
    if (generation === undefined) return this.readRows(plugin, orgId ?? null);
    return this.cachedRows(
      JSON.stringify([plugin, orgId ?? null, generation]),
      plugin,
      orgId ?? null,
    );
  }

  /** The chosen scope's saved overrides, or null when it inherits. */
  async view(plugin: string, orgId: string | null): Promise<Override | null> {
    if (orgId !== null) await this.assertOrg(orgId);
    const rows = await this.readFor(plugin, orgId ?? undefined);
    return orgId === null ? rows.extension : rows.org;
  }

  @Transactional()
  async patch(
    plugin: string,
    orgId: string | null,
    changes: Patch,
    actor: Actor,
  ): Promise<Override | null> {
    // org-filter: deployment-wide super-admin write for the deployment or a selected org
    return asPlatform("capacity overrides", async () => {
      await this.adminLock.lockAndAuthorize(actor.accountId);
      if (orgId !== null) await this.assertOrg(orgId);
      const rows = await this.readRows(plugin, orgId);
      const before = orgId === null ? rows.extension : rows.org;
      const values: Record<string, unknown> = { ...before };
      for (const [field, value] of Object.entries(changes)) {
        if (value === null) delete values[field];
        else values[field] = value;
      }
      const schema = orgId === null ? DeploymentCapacityOverride : OrgCapacityOverride;
      const after = Object.keys(values).length === 0 ? null : schema.parse(values);
      const defaultMode = this.config.get().extensionHost.capacity?.lanes?.mode ?? "auto";
      const inherited = orgId === null ? defaultMode : effectiveMode(rows.extension, defaultMode);

      if (actor.requireRecentBrowser) {
        await actor.requireRecentBrowser();
      } else if (
        effectiveMode(before, inherited) === "dedicated" &&
        effectiveMode(after, inherited) === "auto"
      ) {
        throw new ApiError(
          "auth.reauth_browser_required",
          "Use the browser to change the lane preference from dedicated to auto",
        );
      }

      if (after === null) {
        await this.kdb.db
          .deleteFrom("extension_capacity_overrides")
          .where("plugin", "=", plugin)
          .$if(orgId === null, (query) => query.where("org_id", "is", null))
          .$if(orgId !== null, (query) => query.where("org_id", "=", orgId))
          .execute();
      } else {
        const overrides = JSON.stringify(after);
        await this.kdb.db
          .insertInto("extension_capacity_overrides")
          .values({ plugin, org_id: orgId, overrides })
          .onConflict((conflict) =>
            conflict.constraint("extension_capacity_overrides_scope").doUpdateSet({ overrides }),
          )
          .execute();
      }

      await audit(this.kdb.db, {
        actorAccountId: actor.accountId,
        ...(actor.tokenId !== undefined && { actorTokenId: actor.tokenId }),
        ...(orgId !== null && { orgId }),
        action: "extension.capacity_updated",
        target: plugin,
        detail: {
          via: actor.tokenId === undefined ? "session" : "pat",
          ...actor.auditDetail,
          before,
          after,
        },
      });
      // A late old read only fills the previous generation, and a lost hint expires with its value.
      afterCommit(() => this.cacheService.set(generationKey(plugin), randomUUID(), GENERATION_TTL));
      return after;
    });
  }

  @Cacheable({ key: "capacity-overrides:#{0}", ttl: CACHE_TTL })
  private cachedRows(_key: string, plugin: string, orgId: string | null) {
    return this.readRows(plugin, orgId);
  }

  private async readRows(plugin: string, orgId: string | null) {
    // org-filter: deployment-wide lookup combines the deployment row and the selected org row
    const rows = await asPlatform("capacity overrides", () =>
      this.kdb.db
        .selectFrom("extension_capacity_overrides")
        .select(["org_id", "overrides"])
        .where("plugin", "=", plugin)
        .where((eb) =>
          orgId === null
            ? eb("org_id", "is", null)
            : eb.or([eb("org_id", "is", null), eb("org_id", "=", orgId)]),
        )
        .execute(),
    );
    const extension = storedDeployment.safeParse(
      rows.find((row) => row.org_id === null)?.overrides,
    );
    const org = OrgCapacityOverride.safeParse(rows.find((row) => row.org_id !== null)?.overrides);
    return { extension: extension.data ?? null, org: org.data ?? null };
  }

  private async assertOrg(orgId: string): Promise<void> {
    const org = await this.kdb.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!org) throw new ApiError("org.not_found", "Organization not found");
  }
}
