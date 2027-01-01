import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { can } from "../orgs/roles.js";
import { LOCAL_DEVICE_PROVIDER } from "../sandbox/local-device-provider.js";
import { servesDialIn } from "../sandbox/providers.js";
import { hasNonBuiltinSkill } from "../skills/usable.js";
import { connectorReady } from "../tools/connector-setup.js";
import { connectorCredentialExists } from "../tools/credentials.js";
import { ToolRegistry } from "../tools/registry.js";

export interface OptionalReadiness {
  members: boolean;
  sandbox: boolean;
  connectors: boolean;
  channels: boolean;
  skills: boolean;
  connections: boolean;
  device: boolean;
}

export interface OnboardingStatus {
  optional: OptionalReadiness;
  checklistDismissed: boolean;
  sandboxPaused?: true;
}

const EMPTY_OPTIONAL: OptionalReadiness = {
  members: false,
  sandbox: false,
  connectors: false,
  channels: false,
  skills: false,
  connections: false,
  device: false,
};

/** Read-only signals for the workspace checklist and its per-membership dismissal. */
@Injectable()
export class OnboardingChecklist {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DeviceProviderSelection) private readonly devices: DeviceProviderSelection,
    @Inject(ToolRegistry) private readonly tools: ToolRegistry,
  ) {}

  async get(orgId: string, viewer: string | null): Promise<OnboardingStatus> {
    const empty = { optional: EMPTY_OPTIONAL, checklistDismissed: false };
    if (viewer === null) return empty;
    const membership = await this.db
      .selectFrom("memberships")
      .select(["role", "checklist_dismissed"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", viewer)
      .executeTakeFirst();
    if (!membership) return empty;

    const admin = can(membership.role, "org.invitations.manage");
    const [personal, org, sandbox, skills] = await Promise.all([
      this.personalSteps(orgId, viewer),
      admin ? this.adminSteps(orgId, viewer) : undefined,
      admin ? this.sandboxReadiness(orgId) : "missing",
      can(membership.role, "skills.read") && this.skillsReady(orgId),
    ]);
    return {
      optional: { ...EMPTY_OPTIONAL, ...org, ...personal, sandbox: sandbox === "ready", skills },
      ...(sandbox === "paused" && { sandboxPaused: true }),
      checklistDismissed: membership.checklist_dismissed,
    };
  }

  @Transactional()
  async dismiss(orgId: string, viewer: string): Promise<void> {
    await this.db
      .updateTable("memberships")
      .set({ checklist_dismissed: true })
      .where("org_id", "=", orgId)
      .where("account_id", "=", viewer)
      .where("checklist_dismissed", "=", false)
      .execute();
  }

  private async skillsReady(orgId: string): Promise<boolean> {
    const db = this.db.db;
    const agentSkill = await db
      .selectFrom("skills as s")
      .innerJoin("skill_versions as v", (join) =>
        join.onRef("v.skill_id", "=", "s.id").onRef("v.version", "=", "s.current_version"),
      )
      .select("s.id")
      .where("s.org_id", "=", orgId)
      .where("s.scope", "=", "agent")
      .where("s.deleted_at", "is", null)
      .limit(1)
      .executeTakeFirst();
    return agentSkill !== undefined || hasNonBuiltinSkill(db, orgId);
  }

  private async sandboxReadiness(orgId: string): Promise<"ready" | "paused" | "missing"> {
    const providers = await this.devices.provisioningFor(orgId);
    if (providers.some(({ entry, paused }) => !paused && !servesDialIn(entry))) return "ready";
    if (providers.length === 0) return "missing";

    const device = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where(
        "provider",
        "in",
        providers.map(({ entry }) => entry.plugin),
      )
      .where("deleted_at", "is", null)
      .limit(1)
      .executeTakeFirst();
    if (device) return "ready";
    return providers.every(({ paused }) => paused) ? "paused" : "missing";
  }

  private personalSteps(orgId: string, viewer: string) {
    const db = this.db.db;
    return db
      .selectNoFrom((eb) => [
        eb
          .exists(
            db
              .selectFrom("devices")
              .select("id")
              .where("org_id", "=", orgId)
              .where("owner_kind", "=", "personal")
              .where("owner_account_id", "=", viewer)
              .where("provider", "=", LOCAL_DEVICE_PROVIDER)
              .where("deleted_at", "is", null),
          )
          .$castTo<boolean>()
          .as("device"),
        eb
          .exists(
            db
              .selectFrom("connectors as c")
              .select("c.id")
              .where("c.org_id", "=", orgId)
              .where("c.deleted_at", "is", null)
              .where(sql<string>`c.auth->>'ownership'`, "=", "personal")
              .where(({ ref }) =>
                connectorCredentialExists(db, orgId, ref("c.id"), { accountId: viewer }),
              ),
          )
          .$castTo<boolean>()
          .as("connections"),
      ])
      .executeTakeFirstOrThrow();
  }

  private adminSteps(orgId: string, viewer: string) {
    const db = this.db.db;
    const kinds = this.tools.loadedConnectorKinds();
    return db
      .selectNoFrom((eb) => [
        eb
          .or([
            eb.exists(
              db
                .selectFrom("memberships")
                .select("account_id")
                .where("org_id", "=", orgId)
                .where("account_id", "!=", viewer),
            ),
            eb.exists(
              db
                .selectFrom("invitations")
                .select("id")
                .where("org_id", "=", orgId)
                .where("accepted_at", "is", null)
                .where("revoked_at", "is", null)
                .where("expires_at", ">", sql<Date>`now()`),
            ),
          ])
          .$castTo<boolean>()
          .as("members"),
        eb
          .exists(
            db
              .selectFrom("channel_connections")
              .select("id")
              .where("org_id", "=", orgId)
              .where("deleted_at", "is", null),
          )
          .$castTo<boolean>()
          .as("channels"),
        kinds.length === 0
          ? sql<boolean>`false`.as("connectors")
          : eb
              .exists(
                db
                  .selectFrom("connectors as c")
                  .select("c.id")
                  .where("c.org_id", "=", orgId)
                  .where("c.deleted_at", "is", null)
                  .where("c.status", "=", "active")
                  .where("c.connector", "in", kinds)
                  .where(({ ref }) => connectorReady(db, orgId, ref("c.id"), ref("c.auth"))),
              )
              .$castTo<boolean>()
              .as("connectors"),
      ])
      .executeTakeFirstOrThrow();
  }
}
