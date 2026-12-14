import type {
  PermissionProfile,
  SandboxBrowseScope,
  SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { KernelSchemaDb, SandboxOperationIntentsTable } from "../db/kernel-schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { type DeviceProjectReach, narrowerProjectReach } from "./device-sandbox.js";
import {
  effectiveAllowedProfiles,
  effectiveProjectReach,
  orgDeviceSandboxOf,
  readDeviceSandboxSettingsView,
} from "./device-sandbox-settings.js";
import { oweLoopbackRefreshes } from "./loopback-grant-records.js";
import { coversHost } from "./modes.js";
import {
  isExecutionMethod,
  isFullExecutionScope,
  usesOpenNetwork,
} from "./operation-authority-types.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { type AuthoritySubject, PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionTransitions } from "./permission-transitions.js";

const required = <T>(value: T | null | undefined): T => {
  if (value === undefined || value === null) throw new Error("The authority subject is incomplete");
  return value;
};
/** A root whose stored Full access consent is not a device-with-an-owner one. */
const notOwnerConsent = sql<boolean>`coalesce(permission_consent->>'owner', '') <> 'true'`;
/** Lower-level publication shared by ceiling writers; imports no facts, profiles or lifecycle. */
@Injectable()
export class PermissionCeilingWrites {
  constructor(
    @Inject(PermissionTransitions) private readonly transitions: PermissionTransitions,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Optional()
    @Inject(KernelConfigService)
    private readonly config?: Pick<KernelConfigService, "get" | "fieldSource">,
  ) {}
  @Transactional({ propagation: "mandatory" })
  async lock(
    subject: AuthoritySubject,
    level: "platform" | "org" | "device" | "root",
  ): Promise<void> {
    await this.locks.acquire(subject, { kind: "write", level });
  }
  /** The platform writer excludes every descendant; only these environments changed Full reach. */
  @Transactional({ propagation: "mandatory" })
  async invalidateDeviceConsentUnderPlatform(
    widened: readonly string[],
    platformProfiles?: readonly PermissionProfile[],
  ): Promise<void> {
    this.locks.assertHeld("platform", "platform", true);
    // a device with an owner keeps its Full access consents (their owner marker): no platform
    // setting reaches its rules (device model simplification design, §6.2)
    const owned = widened.length ? await this.ownerConsentDevices(widened) : new Set();
    const deviceIds = widened.filter((id) => !owned.has(id));
    for (const id of deviceIds)
      await this.db
        .insertInto("permission_authority_epochs")
        .values({ kind: "device", id, full_revision: 1 })
        .onConflict((oc) =>
          oc.columns(["kind", "id"]).doUpdateSet((eb) => ({
            full_revision: eb("permission_authority_epochs.full_revision", "+", 1),
          })),
        )
        .execute();
    if (deviceIds.length) {
      // org-filter: platform-level writer under the exclusive platform lock: the devices whose
      // Full reach changed may lie in any org, each root is reset in its own org
      const roots = await this.db
        .selectFrom("conversations")
        .selectAll()
        .where("device_id", "in", [...deviceIds])
        .where("parent_conversation_id", "is", null)
        .where("permission_profile", "=", "full-access")
        .where(notOwnerConsent)
        .orderBy("org_id")
        .orderBy("id")
        .forUpdate()
        .execute();
      for (const root of roots)
        await this.resetRoot(root, {}, "platform", undefined, platformProfiles);
    }
  }
  @Transactional({ propagation: "mandatory" })
  async publishLocked(
    subject: AuthoritySubject,
    level: "platform" | "org" | "device" | "root",
    revoke:
      | boolean
      | ((
          scope: SandboxOperationScope | SandboxBrowseScope,
          row: Selectable<SandboxOperationIntentsTable>,
        ) => boolean) = true,
    invalidateFullConsent = false,
    refreshStartedServices = false,
    platformProfiles?: readonly PermissionProfile[],
  ): Promise<void> {
    const id =
      level === "platform"
        ? "platform"
        : level === "org"
          ? subject.orgId
          : level === "device"
            ? subject.deviceId
            : subject.rootConversationId;
    if (!id) throw new Error("Ceiling publication requires its actual subject");
    this.locks.assertHeld(level, id, true);
    const vector = await this.epochs.readLocked(subject);
    const epoch = await this.epochs.bumpLocked(level, id, required(vector[level]));
    await this.publishEffects(
      subject,
      level,
      id,
      epoch,
      revoke,
      invalidateFullConsent,
      refreshStartedServices,
      platformProfiles,
    );
  }

  /** The exclusive platform writer already excludes every device writer. Keep each device's
   * epoch and effects scoped to that device without acquiring descendant authority locks. */
  @Transactional({ propagation: "mandatory" })
  async publishDeviceUnderPlatform(subject: { orgId: string; deviceId: string }): Promise<void> {
    this.locks.assertHeld("platform", "platform", true);
    const id = subject.deviceId;
    const { revision } = await this.db
      .insertInto("permission_authority_epochs")
      .values({ kind: "device", id, revision: 1 })
      .onConflict((oc) =>
        oc
          .columns(["kind", "id"])
          .doUpdateSet((eb) => ({ revision: eb("permission_authority_epochs.revision", "+", 1) })),
      )
      .returning("revision")
      .executeTakeFirstOrThrow();
    await this.publishEffects(subject, "device", id, revision, true, true, false, undefined, true);
  }

  private async publishEffects(
    subject: AuthoritySubject,
    level: "platform" | "org" | "device" | "root",
    id: string,
    epoch: number,
    revoke: NonNullable<Parameters<PermissionCeilingWrites["publishLocked"]>[2]>,
    invalidateFullConsent: boolean,
    refreshStartedServices: boolean,
    platformProfiles?: readonly PermissionProfile[],
    underPlatform = false,
  ) {
    if (invalidateFullConsent) {
      await this.db
        .updateTable("permission_authority_epochs")
        .set((eb) => ({ full_revision: eb("full_revision", "+", 1) }))
        .where("kind", "=", level)
        .where("id", "=", id)
        .execute();
      let roots = this.db
        .selectFrom("conversations")
        .selectAll()
        .where("parent_conversation_id", "is", null)
        .where("permission_profile", "=", "full-access");
      if (level !== "platform") roots = roots.where("org_id", "=", required(subject.orgId));
      if (level === "device") roots = roots.where("device_id", "=", required(subject.deviceId));
      if (level === "root") roots = roots.where("id", "=", required(subject.rootConversationId));
      // a platform or org widening never resets a consent given on a device with an owner
      if (level === "platform" || level === "org") roots = roots.where(notOwnerConsent);
      for (const root of await roots.orderBy("org_id").orderBy("id").forUpdate().execute())
        await this.resetRoot(
          root,
          underPlatform ? {} : subject,
          underPlatform ? "platform" : level,
          undefined,
          platformProfiles,
        );
    }
    // every revoking writer may have narrowed the outside-sandbox ceiling: the refresh of each
    // live loopback grant set under the subject decides, and revokes the grants it now refuses
    if (revoke !== false)
      await oweLoopbackRefreshes(
        this.db.db,
        this.outbox,
        {
          level,
          ...(subject.orgId !== undefined && { orgId: subject.orgId }),
          ...(subject.deviceId !== undefined && { deviceId: subject.deviceId }),
          ...(subject.rootConversationId !== undefined && {
            rootConversationId: subject.rootConversationId,
          }),
        },
        `c${level}-${id}-${epoch}`,
        refreshStartedServices,
      );
    if (!revoke) return;
    // Acknowledged background starts stay revocable by every actual revoking writer (deletion is
    // the root-level one). Profile changes never reach here: they only bump the root epoch.
    let candidates = this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("state", "in", [
        "admitted",
        "dispatching",
        "started-or-unknown",
        "background-running",
      ]);
    if (level !== "platform") candidates = candidates.where("org_id", "=", required(subject.orgId));
    if (level === "device")
      candidates = candidates.where("device_id", "=", required(subject.deviceId));
    if (level === "root")
      candidates = candidates.where(
        "root_conversation_id",
        "=",
        required(subject.rootConversationId),
      );
    for (const row of await candidates.forUpdate().execute()) {
      if (typeof revoke === "function" && !revoke(row.scope, row)) continue;
      await this.revokeIntent(row);
    }
  }

  /** A key removal locks the org once. Do not invalidate unrelated devices' epochs. */
  @Transactional({ propagation: "mandatory" })
  async revokeDeviceCommandsLocked(orgId: string, deviceIds: string[]) {
    this.locks.assertHeld("org", orgId, true);
    if (!deviceIds.length) return;
    const commands = await this.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "in", deviceIds)
      .where("method", "in", ["exec", "backgroundStart"])
      .where("state", "in", ["admitted", "dispatching", "started-or-unknown", "background-running"])
      .forUpdate()
      .execute();
    for (const row of commands) await this.revokeIntent(row);
  }
  private async revokeIntent(row: Selectable<SandboxOperationIntentsTable>) {
    await this.db
      .updateTable("sandbox_operation_intents")
      .set({
        state: "revoked",
        outcome_unknown: row.state !== "admitted",
        updated_at: new Date(),
      })
      .where("operation_id", "=", row.operation_id)
      .where("org_id", "=", row.org_id)
      .execute();
    if (row.state === "background-running")
      await this.db
        .updateTable("background_tasks")
        .set({ launch_state: "cancel-pending", cancel_requested_at: new Date() })
        .where("operation_id", "=", row.operation_id)
        .where("org_id", "=", row.org_id)
        .where("launch_state", "=", "acknowledged")
        .execute();
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: "sandbox-operation-revoke",
      jobId: `sandbox-operation-revoke-${row.operation_id}`,
      data: { operationId: row.operation_id },
    });
  }
  /** The devices among `deviceIds` with a Full access consent given as a device with an owner. */
  private async ownerConsentDevices(deviceIds: readonly string[]): Promise<Set<string>> {
    // org-filter: platform-level writer under the exclusive platform lock: the devices may lie in
    // any org (the caller's platform scope), as in invalidateDeviceConsentUnderPlatform
    const rows = await this.db
      .selectFrom("conversations")
      .select("device_id")
      .where("device_id", "in", [...deviceIds])
      .where("parent_conversation_id", "is", null)
      .where("permission_profile", "=", "full-access")
      .where(sql<boolean>`permission_consent->>'owner' = 'true'`)
      .execute();
    return new Set(rows.flatMap((r) => (r.device_id === null ? [] : [r.device_id])));
  }

  /** Full access consent only grows where the org inherits the widened platform reach. */
  @Transactional({ propagation: "mandatory" })
  async invalidateProjectReachWideningLocked(
    before: DeviceProjectReach,
    after: DeviceProjectReach,
    platformProfiles?: readonly PermissionProfile[],
  ): Promise<void> {
    if (narrowerProjectReach(before, after) === after) return;
    this.locks.assertHeld("platform", "platform", true);
    // org-filter: deployment-wide: the platform reach ceiling applies to devices of every org.
    await asPlatform("invalidate consent for wider project reach", async () => {
      const rows = await this.db
        .selectFrom("devices as d")
        .innerJoin("orgs as o", "o.id", "d.org_id")
        .select(["d.id", "o.settings"])
        .where("o.deleted_at", "is", null)
        .where("d.deleted_at", "is", null)
        .execute();
      await this.invalidateDeviceConsentUnderPlatform(
        rows
          .filter(({ settings }) => {
            const reach = orgDeviceSandboxOf(settings).projectReach;
            return effectiveProjectReach(before, reach) !== effectiveProjectReach(after, reach);
          })
          .map(({ id }) => id),
        platformProfiles,
      );
    });
  }

  /** Selected profiles removed by an org or platform ceiling reset before the writer commits. */
  @Transactional({ propagation: "mandatory" })
  async reconcileAllowedProfilesLocked(
    subject: AuthoritySubject,
    level: "platform" | "org",
    before: readonly PermissionProfile[],
    after: readonly PermissionProfile[],
  ): Promise<void> {
    this.locks.assertHeld(level, level === "platform" ? "platform" : required(subject.orgId), true);
    const removed = before.filter((profile) => !after.includes(profile));
    if (removed.length === 0) return;

    const roots = this.db
      .selectFrom("conversations")
      .selectAll()
      .where("parent_conversation_id", "is", null);
    const resetRoots = async (query: typeof roots) => {
      for (const root of await query.orderBy("org_id").orderBy("id").forUpdate().execute())
        await this.resetRoot(root, subject, level, "request-approval");
    };

    if (level === "org") {
      await resetRoots(
        roots
          .where("org_id", "=", required(subject.orgId))
          .where("permission_profile", "in", removed),
      );
      return;
    }

    // org-filter: deployment-wide: only the platform writer can remove profiles across orgs.
    await asPlatform("reconcile permission profiles across orgs", async () => {
      const orgs = await this.db
        .selectFrom("orgs")
        .select(["id", "settings"])
        .where("deleted_at", "is", null)
        .execute();
      const orgProfiles = orgs.map(({ id, settings }) => ({
        id,
        profiles: orgDeviceSandboxOf(settings).allowedProfiles,
      }));
      const affected = removed
        .map((profile) => ({
          profile,
          orgIds: orgProfiles
            .filter(({ profiles }) => profiles === undefined || profiles.includes(profile))
            .map(({ id }) => id),
        }))
        .filter(({ orgIds }) => orgIds.length > 0);
      if (affected.length === 0) return;
      await resetRoots(
        roots.where((eb) =>
          eb.or(
            affected.map(({ profile, orgIds }) =>
              eb.and([
                eb("permission_profile", "=", profile),
                eb("org_id", "=", sql<string>`ANY(${orgIds}::text[])`),
              ]),
            ),
          ),
        ),
      );
    });
  }

  private async resetRoot(
    root: Selectable<import("../db/kernel-schema.js").ConversationsTable>,
    subject: AuthoritySubject,
    level: "platform" | "org" | "device" | "root",
    forcedProfile?: PermissionProfile,
    platformProfiles?: readonly PermissionProfile[],
  ): Promise<void> {
    const profile = forcedProfile ?? (await this.fallbackProfile(root.org_id, platformProfiles));
    const revision = root.permission_revision + 1;
    await this.db
      .updateTable("conversations")
      .set({
        permission_profile: profile,
        permission_consent: null,
        permission_revision: revision,
      })
      .where("id", "=", root.id)
      .where("org_id", "=", root.org_id)
      .execute();
    await this.transitions.recordLocked(
      {
        orgId: root.org_id,
        rootConversationId: root.id,
        deviceId: root.device_id,
        oldProfile: root.permission_profile,
        newProfile: profile,
        revision,
        scopeRevision: null,
        actorAccountId: null,
        reason:
          forcedProfile !== undefined
            ? level === "platform"
              ? "platform-profile-ceiling"
              : "org-profile-ceiling"
            : "authority-changed",
      },
      { subject, level },
    );
  }
  private async fallbackProfile(
    orgId: string,
    platformProfiles?: readonly PermissionProfile[],
  ): Promise<PermissionProfile> {
    if (platformProfiles === undefined) {
      if (this.config === undefined) throw new Error("Profile changes require the kernel config");
      platformProfiles = (await readDeviceSandboxSettingsView(this.db.db, this.config))
        .allowedProfiles.value;
    }
    const org = await this.db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirst();
    const profiles = effectiveAllowedProfiles(
      platformProfiles,
      orgDeviceSandboxOf(org?.settings).allowedProfiles,
    );
    return profiles.includes("approve-for-me") ? "approve-for-me" : "request-approval";
  }
}
/**
 * The narrowings a ceiling write publishes (approval-only profiles design, "Ceiling writes"), each
 * bumping its epoch and revoking, in the same transaction, the admitted or started work it takes:
 * - `outside-sandbox-off`: escalated work ({@link needsFullCeiling});
 * - `network-allowlist`: work on the open public network ({@link needsOpenNetwork});
 * - `hosts-removed`: allowlist work naming a host the new list no longer covers (the writer's own
 *   host check, which keeps hosts an independent grant still holds).
 * Widening any of them resets Full consent instead (`invalidateFullConsent`); a profile change
 * alone never revokes started work.
 */
export type CeilingNarrowing = "outside-sandbox-off" | "network-allowlist" | "hosts-removed";

/** Work on the open public network: what a network ceiling narrowed to `allowlist` takes away. */
export const needsOpenNetwork = (scope: SandboxOperationScope | SandboxBrowseScope): boolean =>
  usesOpenNetwork(scope);

/** Running outside the sandbox: an escalated call (`outside-sandbox-off` takes it). */
export const requiresFullExecution = (scope: SandboxOperationScope | SandboxBrowseScope): boolean =>
  isFullExecutionScope(scope);
/**
 * What a platform or org outside-sandbox ceiling turning off takes away: escalated work (what a
 * sandboxed operation reaches is its provider's rule, which no kernel ceiling widens).
 */
export const needsFullCeiling = (scope: SandboxOperationScope | SandboxBrowseScope): boolean =>
  requiresFullExecution(scope);

/**
 * The devices that follow their org's network default (no network choice of their own), with their org, whatever their provider: what narrowing a default
 * (`devices.network.default` or an org's `deviceNetwork.default`, open to allowlist) moves to the
 * allowlist, so their running open-network work is revoked.
 */
export async function devicesFollowingDefault(
  db: KernelSchemaDb,
  orgId?: string,
): Promise<Map<string, string>> {
  let q = db
    .selectFrom("devices")
    .select(["id", "org_id"])
    .where("network_mode", "is", null)
    .where("deleted_at", "is", null);
  if (orgId !== undefined) q = q.where("org_id", "=", orgId);
  const rows = await q.execute();
  return new Map(rows.map((r) => [r.id, r.org_id]));
}

/**
 * Whether an allowlist execution names a host the new ceilings no longer allow (`hosts-removed`):
 * a host neither in the org's effective hosts nor held by an independent run or task grant the new
 * per-call ceiling still allows (`grantable`). Native methods and other networks reach no host.
 */
export function hostsNarrowed(
  scope: SandboxOperationScope | SandboxBrowseScope,
  row: Pick<Selectable<SandboxOperationIntentsTable>, "method" | "granted_hosts">,
  orgHosts: readonly string[],
  grantable: (host: string) => boolean,
): boolean {
  if (!("network" in scope) || !isExecutionMethod(row.method) || scope.network.kind !== "allowlist")
    return false;
  return scope.network.hosts.some(
    (host) =>
      !orgHosts.some((pattern) => coversHost(pattern.toLowerCase(), host.toLowerCase())) &&
      !(row.granted_hosts.includes(host) && grantable(host)),
  );
}

/**
 * Whether a project reach setting narrowed to `next` takes this admitted work: every scope of a
 * device without an owner (no scope records the reach it ran under, so each one counts as admitted
 * at `machine`), never work on a device with an owner, which no platform or org setting reaches
 * (device model simplification design, §5.2): an operation carrying `rules`, or an owner browse,
 * whose intent binds no org epoch (`authorityVectorFor`; every other intent binds its org's).
 */
export function reachNarrowed(
  scope: SandboxOperationScope | SandboxBrowseScope,
  row: Pick<Selectable<SandboxOperationIntentsTable>, "epochs">,
  next: DeviceProjectReach,
): boolean {
  if ("rules" in scope && scope.rules !== undefined) return false;
  if (row.epochs.org === null) return false;
  return next !== "machine";
}
