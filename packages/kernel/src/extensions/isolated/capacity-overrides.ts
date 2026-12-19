import { Inject, Injectable } from "@nestjs/common";
import type { z } from "zod";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { SuperAdminLock } from "../../identity/super-admin.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";
import {
  DeploymentCapacityOverride,
  type DeploymentCapacityPatch,
  OrgCapacityOverride,
  type OrgCapacityPatch,
} from "./capacity-overrides.schemas.js";
import { recordInvalidOrgOverride } from "./metrics.js";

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

// A stored mode is a preference. Keep independent limits even if the mode is unsupported.
const storedDeployment = DeploymentCapacityOverride.extend({
  mode: DeploymentCapacityOverride.shape.mode.catch("dedicated"),
});

/**
 * A stored org override that does not decode: refuses admission. Its log line and metric are
 * {@link report}ed once by whoever consumes the refusal; `readFor` reports before throwing unless
 * its caller defers it (a cold isolated admission reports only after its grant passed, #2308).
 * Neither carries the stored JSON or validation details.
 */
export class InvalidOrgCapacityOverride extends ApiError {
  private reported = false;

  constructor(private readonly onReport: () => void) {
    super(
      "extension.admission_refused",
      "Invalid organization capacity override. Ask a super admin to PATCH the organization capacity with weight, maxShare, maxUpgrades and mode set to dedicated.",
    );
  }

  report(): void {
    if (this.reported) return;
    this.reported = true;
    this.onReport();
  }
}

function effectiveMode(override: Override | null, inherited: Mode): Mode {
  return override?.mode === undefined || override.mode === "inherit" ? inherited : override.mode;
}

@Injectable()
export class CapacityOverrides {
  constructor(
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  /**
   * Returns saved preferences. Serving groups always include the org in their key. An invalid
   * org override throws {@link InvalidOrgCapacityOverride}, reported first unless `deferReport`.
   */
  async readFor(
    plugin: string,
    orgId?: string,
    { deferReport = false }: { deferReport?: boolean } = {},
  ): Promise<{
    extension: DeploymentOverride | null;
    org: OrgOverride | null;
  }> {
    // A stale maxUpgrades can admit a connection after an admin lowered the ceiling.
    // Reading both small rows costs one indexed lookup, as would validating their versions.
    const { extension, org } = await this.readRows(plugin, orgId ?? null);
    if (org instanceof InvalidOrgCapacityOverride) {
      if (!deferReport) org.report();
      throw org;
    }
    return { extension, org };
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
      const { extension, org } = await this.readRows(plugin, orgId);
      // Never merge against a corrupt row or infer that it allowed shared lanes. A full
      // replacement keeps dedicated mode until the normal browser step-up can relax it.
      const invalid = org instanceof InvalidOrgCapacityOverride;
      // the admin path reports the corrupt row as every read did before #2308
      if (invalid) org.report();
      if (
        invalid &&
        (changes.mode !== "dedicated" || !OrgCapacityOverride.required().safeParse(changes).success)
      )
        throw org;
      const before = orgId === null ? extension : invalid ? null : org;
      const values: Record<string, unknown> = { ...before };
      for (const [field, value] of Object.entries(changes)) {
        if (value === null) delete values[field];
        else values[field] = value;
      }
      const schema = orgId === null ? DeploymentCapacityOverride : OrgCapacityOverride;
      const after = Object.keys(values).length === 0 ? null : schema.parse(values);
      const defaultMode = this.config.get().extensionHost.capacity?.lanes?.mode ?? "auto";
      const inherited = orgId === null ? defaultMode : effectiveMode(extension, defaultMode);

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
          ...(invalid ? { beforeInvalid: true } : { before }),
          after,
        },
      });
      return after;
    });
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
    const extension = rows.find((row) => row.org_id === null);
    const org = rows.find((row) => row.org_id !== null);
    return {
      extension: extension ? (storedDeployment.safeParse(extension.overrides).data ?? null) : null,
      org: org && orgId !== null ? this.decodeOrg(plugin, orgId, org.overrides) : null,
    };
  }

  private decodeOrg(
    plugin: string,
    orgId: string,
    overrides: unknown,
  ): OrgOverride | InvalidOrgCapacityOverride {
    const parsed = OrgCapacityOverride.safeParse(overrides);
    if (parsed.success) return parsed.data;
    const error: InvalidOrgCapacityOverride = new InvalidOrgCapacityOverride(() => {
      // Neither the stored JSON nor validation details belong in logs or API responses.
      this.log.error(error.message, { plugin, orgId });
      recordInvalidOrgOverride(plugin);
    });
    return error;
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
