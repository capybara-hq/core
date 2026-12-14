import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { DeviceAccessCaller } from "../device-access/device-access.service.js";
import { readEnrollment } from "../devices/owner-consent.js";
import { assertDeviceSettled } from "../dial-in/settlement.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { revisionLeaseKey } from "../extensions/revocation-leases.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import { browserPrivateHosts } from "./private-hosts.js";
import type { Owner, Target } from "./service-network-ledger.js";
import { type Decisions, reviewedBrowser, unavailable } from "./service-network-snapshot.js";
import { BROWSER_SERVICE } from "./service-networks.js";

export interface BrowserCall extends Target {
  conversationId: string;
  accountId: string;
  caller: DeviceAccessCaller;
  attended: boolean;
  trusted: () => boolean;
}

@Injectable()
export class ServiceNetworkAuthority {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
  ) {}

  @Transactional({ propagation: "mandatory" })
  async enrollment({ orgId, deviceId }: Target) {
    const db = this.kdb.db;
    const device = await db
      .selectFrom("devices")
      .select(["owner_account_id", "provider"])
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("owner_kind", "=", "personal")
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (device?.provider !== "device-local") return;
    const who = { orgId, deviceId, accountId: device.owner_account_id };
    await this.locks.acquire({ orgId, deviceId }, { kind: "admit" });
    const machines = await db
      .selectFrom("device_machines")
      .select(["id", "revoked_at", "account_id"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .orderBy("id")
      .forUpdate()
      .execute();
    await assertDeviceSettled(db, orgId, deviceId);
    const active = machines.filter((m) => !m.revoked_at);
    const current = await readEnrollment(db, who);
    if (
      !current ||
      active.length !== 1 ||
      active[0]?.id !== current.machineId ||
      active[0]?.account_id !== who.accountId
    )
      throw unavailable();
    return { ...who, machineId: current.machineId, epoch: current.ceiling.epoch };
  }

  /** The loaded identity must still be the committed reviewed revision. In particular,
   * neither a draining package nor a candidate grant is a platform approval. */
  @Transactional({ propagation: "mandatory" })
  async provenance(orgId: string, caller?: DeviceAccessCaller) {
    const db = this.kdb.db;
    const live = this.registry.current("browser");
    const permissions = live?.permissions.permissions.deviceAccess;
    if (
      !live ||
      live.signal.aborted ||
      !permissions?.services.includes("browser") ||
      permissions.hostServices?.includes("browser")
    )
      return;
    if (
      caller &&
      (caller.extension !== "browser" ||
        caller.superseded?.() ||
        !caller.services.includes("browser") ||
        caller.hostServices?.includes("browser") ||
        (caller.sha256 ?? (caller.revision && revisionLeaseKey("browser", caller.revision))) !==
          live.revisionKey)
    )
      return;
    const install = await db
      .selectFrom("extension_installs")
      .selectAll()
      .where("name", "=", "browser")
      .forShare()
      .executeTakeFirst();
    let query = db
      .selectFrom("extension_revision_grants")
      .selectAll()
      .where("plugin", "=", "browser")
      .where("state", "in", ["approved", "partially_revoked"]);
    if (install) {
      if (
        !live.sha256 ||
        install.sha256 !== live.sha256 ||
        install.desired_state !== "enabled" ||
        !install.approved_sha512 ||
        !install.approved_version ||
        !install.approved_generation
      )
        return;
      const pkg = await db
        .selectFrom("extension_packages")
        .select("name")
        .where("name", "=", "browser")
        .where("sha256", "=", install.sha256)
        .where("version", "=", install.approved_version)
        .where("sha512", "=", install.approved_sha512)
        .forShare()
        .executeTakeFirst();
      if (!pkg) return;
      query = query
        .where("version", "=", install.approved_version)
        .where("sha512", "=", install.approved_sha512)
        .where("generation", "=", install.approved_generation);
    } else {
      if (live.sha256) return;
      query = query
        .where(sql<string>`'rev:browser@' || version || '#' || sha512`, "=", live.revisionKey)
        .where("source", "=", "operator_config");
    }
    const grant = await query.forShare().executeTakeFirst();
    if (!grant || !(await isExtensionEnabled(db, orgId, "browser"))) return;
    if (
      grant.approval_scope === "named" &&
      !(await db
        .selectFrom("extension_revision_grant_orgs")
        .select("org_id")
        .where("org_id", "=", orgId)
        .where("plugin", "=", "browser")
        .where("version", "=", grant.version)
        .where("sha512", "=", grant.sha512)
        .where("generation", "=", grant.generation)
        .forShare()
        .executeTakeFirst())
    )
      return;
    const owned = await db
      .selectFrom("catalog_items")
      .select("id")
      .where("owner_org_id", "is not", null)
      .where((eb) =>
        eb.or([
          eb(
            "id",
            "in",
            eb
              .selectFrom("extension_catalog_sources")
              .select("item_id")
              .where("plugin", "=", "browser"),
          ),
          eb(
            "id",
            "in",
            eb
              .selectFrom("extension_installs")
              .select("catalog_item_id")
              .where("name", "=", "browser"),
          ),
        ]),
      )
      .forShare()
      .executeTakeFirst();
    if (
      !reviewedBrowser({
        ...grant,
        extension: grant.plugin,
        service: BROWSER_SERVICE,
        platform: !owned,
      })
    )
      return;
    return JSON.stringify([
      live.revisionKey,
      grant.generation,
      grant.review_hash,
      install?.install_generation,
    ]);
  }

  @Transactional({ propagation: "mandatory" })
  async decisions(who: Owner, conversationId: string): Promise<Decisions> {
    const { orgId, deviceId, accountId } = who;
    const db = this.kdb.db;
    const eligible = await db
      .selectFrom("conversations")
      .innerJoin("memberships as m", (j) =>
        j
          .onRef("m.org_id", "=", "conversations.org_id")
          .onRef("m.account_id", "=", "conversations.account_id"),
      )
      .innerJoin("accounts as a", "a.id", "m.account_id")
      .select("conversations.id")
      .where("a.status", "=", "active")
      .where("a.erasure_requested", "=", false)
      .where("conversations.org_id", "=", orgId)
      .where("m.org_id", "=", orgId)
      .where("conversations.id", "=", conversationId)
      .where("conversations.device_id", "=", deviceId)
      .where("conversations.account_id", "=", accountId)
      .where("conversations.deleted_at", "is", null)
      .where("conversations.tree_stopped_at", "is", null)
      .where("conversations.automation_id", "is", null)
      .where("conversations.kind", "=", "chat")
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("runs")
              .select("id")
              .where("conversation_id", "=", conversationId)
              .where("status", "in", ["waiting", "queued", "running"])
              .where("automation_run_id", "is not", null),
          ),
        ),
      )
      .executeTakeFirst();
    return {
      conversationId,
      decisions: eligible
        ? await browserPrivateHosts(db, { orgId, deviceId, accountId, conversationId })
        : [],
    };
  }
}
