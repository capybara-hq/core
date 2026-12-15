import { DEVICE_LOOPBACK_PORTS_KEY } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { DeviceAccessCaller } from "../device-access/device-access.service.js";
import { readEnrollment, serverAllows } from "../devices/owner-consent.js";
import { assertDeviceSettled } from "../dial-in/settlement.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { revisionLeaseKey } from "../extensions/revocation-leases.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionFacts } from "./permission-facts.js";
import { browserPrivateHosts } from "./private-hosts.js";
import type { Owner, Target } from "./service-network-ledger.js";
import {
  type BrowserGrant,
  type Decisions,
  MAX_BROWSER_HOPS,
  reviewedBrowser,
  unavailable,
} from "./service-network-snapshot.js";
import { BROWSER_SERVICE } from "./service-networks.js";

export interface BrowserCall extends Target {
  conversationId: string;
  accountId: string;
  caller: DeviceAccessCaller;
  attended: boolean;
  activity: boolean;
  trusted: () => boolean;
}

@Injectable()
export class ServiceNetworkAuthority {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionFacts) private readonly facts: Pick<PermissionFacts, "deviceSandboxFacts">,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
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
   * neither a draining package nor a candidate grant is a platform approval.
   *
   * Delivery locks device → permission authority → machines by id → network ledger,
   * then here takes shared locks on install → package → leaf grant → named grant org →
   * catalog items → ancestors by primary key. Leaf first relies on revocation and retirement
   * writers locking one existing grant per transaction. Their stop writes lock host services
   * and work bindings, never the device, machines or ledger (see oweLostHostServices).
   * Let lock errors abort delivery so a failed read never becomes a negative decision. */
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
      !reviewedBrowser(
        {
          ...grant,
          service: BROWSER_SERVICE,
          platform: !owned,
        },
        grant.source === "continuity" ? await this.ancestors(grant) : [],
        () =>
          this.log.warn("Browser grant continuity exceeds the hop limit", {
            limit: MAX_BROWSER_HOPS,
          }),
      )
    )
      return;
    const loopback =
      permissions.loopbackPorts === true &&
      grant.keys.includes(DEVICE_LOOPBACK_PORTS_KEY) &&
      !grant.disabled_keys.includes(DEVICE_LOOPBACK_PORTS_KEY) &&
      !grant.retired_keys.includes(DEVICE_LOOPBACK_PORTS_KEY);
    return {
      loopback,
      key: JSON.stringify([
        live.revisionKey,
        grant.generation,
        grant.review_hash,
        install?.install_generation,
      ]),
    };
  }

  /** The leaf is already locked. Discover bounded predecessor identities in one round trip,
   * then lock the base rows in primary key order and validate their current values. */
  private async ancestors(grant: BrowserGrant) {
    const result =
      await sql<BrowserGrant>`WITH RECURSIVE chain(version, sha512, generation, depth) AS (
      SELECT ${grant.continued_version}::text, ${grant.continued_sha512}::text, ${grant.continued_generation}::integer, 1
      UNION ALL
      SELECT g.continued_version, g.continued_sha512, g.continued_generation, c.depth + 1
      FROM chain c JOIN capybara.extension_revision_grants g USING (version, sha512, generation)
      WHERE g.plugin = 'browser' AND g.source = 'continuity' AND c.depth < ${MAX_BROWSER_HOPS}
    )
    SELECT plugin, version, sha512, generation, state, authority, source, keys, disabled_keys, retired_keys,
           continued_version, continued_sha512, continued_generation
    FROM capybara.extension_revision_grants
    WHERE plugin = 'browser' AND (version, sha512, generation) IN (SELECT version, sha512, generation FROM chain)
    ORDER BY version, sha512, generation FOR SHARE`.execute(this.kdb.db);
    return result.rows;
  }

  /** Only supplement already-private scopes. Never inherit a root or service-wide union. */
  @Transactional({ propagation: "mandatory" })
  async ports(who: Owner, inputs: Decisions[]) {
    if (!inputs.length) return;
    const { orgId, deviceId } = who;
    const db = this.kdb.db;
    const grants = await db
      .selectFrom("device_loopback_grants")
      .select(["conversation_id", "port", "expires_at"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("service_id", "=", BROWSER_SERVICE)
      .where(
        "conversation_id",
        "in",
        inputs.map((i) => i.conversationId),
      )
      .where("revoked_at", "is", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .orderBy("port")
      .execute();
    if (!grants.length || !(await serverAllows(db, who, "outsideSandbox"))) return;
    const { box } = await this.facts.deviceSandboxFacts(orgId, deviceId);
    if (!box.outsideSandbox || !box.loopbackPorts) return;
    for (const input of inputs) {
      const ports = grants
        .filter(
          (r) => r.conversation_id === input.conversationId && r.expires_at.getTime() > Date.now(),
        )
        .map((r) => ({ port: r.port, expiresAt: r.expires_at.getTime() }));
      if (ports.length) input.loopbackPorts = ports;
    }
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
