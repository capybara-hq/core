import type { PermissionProfile } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { DeviceAccess } from "../devices/access.js";
import { DevicesService } from "../devices/devices.service.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  TransactionHost,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PermissionAuthorityEpochStore } from "../sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionFacts } from "../sandbox/permission-facts.js";
import { PermissionTransitions } from "../sandbox/permission-transitions.js";
import { Delegations } from "../signing/delegations.service.js";
import { liveDelegation } from "../signing/live-delegation.js";
import { SigningRequests } from "../signing/signing-requests.service.js";
import { EventLog } from "./event-log.js";
import type { ConversationEvent } from "./events.js";
import { PermissionProfileStore } from "./permission-profile-store.js";
import type { PermissionSelection } from "./permission-profiles.schemas.js";
@Injectable()
export class PermissionProfilesService {
  constructor(
    @Inject(PermissionTransitions) private readonly transitions: PermissionTransitions,
    @Inject(PermissionFacts) private readonly facts: PermissionFacts,
    @Inject(PermissionProfileStore) private readonly store: PermissionProfileStore,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DevicesService) private readonly deviceService: DevicesService,
    @Inject(DeviceAccess) private readonly devices: DeviceAccess,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
    @Inject(SigningRequests) private readonly signing: SigningRequests,
    @Inject(Delegations) private readonly delegations: Delegations,
    @Inject(EventLog) private readonly events: EventLog,
  ) {}
  preview(orgId: string, accountId: string, deviceId: string, project?: string) {
    return this.facts.preview(orgId, accountId, deviceId, project);
  }
  async get(orgId: string, id: string, accountId: string) {
    return this.facts.peopleView(
      orgId,
      accountId,
      await this.store.readOwnedRoot(orgId, id, accountId),
    );
  }
  async defaultProfile(orgId: string, deviceId: string | null): Promise<PermissionProfile> {
    if (deviceId && (await this.deviceService.needsSigning(orgId, deviceId)))
      return "request-approval";
    return (await this.facts.allowedProfiles(orgId)).includes("approve-for-me")
      ? "approve-for-me"
      : "request-approval";
  }
  private async assertAllowed(orgId: string, profile: PermissionProfile): Promise<void> {
    if (!(await this.facts.allowedProfiles(orgId)).includes(profile))
      throw new ApiError(
        "org.permission_profile_not_allowed",
        "This permission profile is not available in the organization. Choose an allowed profile.",
      );
  }
  /** Reserve the root ID and authority before resolving its project or inserting first-send state. */
  @Transactional({ propagation: "mandatory" })
  async lockInitial(orgId: string, id: string, deviceId: string | null): Promise<void> {
    const subject = { orgId, rootConversationId: id, ...(deviceId ? { deviceId } : {}) };
    await this.locks.acquire(subject, { kind: "write", level: "root" });
  }
  @Transactional({ propagation: "mandatory" })
  async initialize(
    orgId: string,
    id: string,
    accountId: string,
    deviceId: string | null,
    projectPath: string | null,
    project: string | null,
    selection: PermissionSelection,
  ): Promise<ConversationEvent[]> {
    const subject = { orgId, rootConversationId: id, ...(deviceId ? { deviceId } : {}) };
    await this.locks.acquire(subject, { kind: "write", level: "root" });
    await this.epochs.readLocked(subject);
    await this.assertAllowed(orgId, selection.profile);
    if (
      deviceId &&
      selection.profile !== "request-approval" &&
      (await this.deviceService.needsSigning(orgId, deviceId))
    )
      throw new ApiError(
        "delegation_required",
        "Start this conversation with Request approval, then sign a delegation before switching profiles.",
      );
    const oldProfile = await this.defaultProfile(orgId, deviceId);
    const consent = await this.consent(orgId, accountId, deviceId, projectPath, project, selection);
    await this.db
      .updateTable("conversations")
      .set({
        permission_profile: selection.profile,
        permission_consent: consent ? JSON.stringify(consent) : null,
      })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
    const detail = {
      oldProfile,
      newProfile: selection.profile,
      actorAccountId: accountId,
      deviceId,
      scopeRevision: consent?.scopeRevision ?? null,
      revision: 0,
    };
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "conversation.permission_profile_changed",
      target: id,
      detail,
    });
    return this.events.appendIn(id, [{ type: "permission_profile_changed", payload: detail }]);
  }
  private async consent(
    orgId: string,
    accountId: string,
    deviceId: string | null,
    projectPath: string | null,
    project: string | null,
    selection: PermissionSelection,
  ) {
    if (deviceId) await this.devices.usable(orgId, accountId, deviceId);
    if (selection.profile !== "full-access") return null;
    // Auto without a device has no scope to consent to: accepted with no consent row (R8); a
    // device bound later needs a confirmation of Auto for that device (`consentHolds`)
    if (!deviceId) return null;
    if (!selection.consentScopeRevision)
      throw new ApiError("conflict", "Auto on a device requires its displayed scope consent");
    const preview = await this.facts.scope(orgId, deviceId, projectPath, project);
    // Auto is available on every device, whatever it supports (device tools refuse at admission):
    // the sandbox stays, and the consent binds the device and the crossing ceilings it
    // auto-approves within (`scopeRevision`)
    if (preview.scopeRevision !== selection.consentScopeRevision)
      throw new ApiError(
        "conflict",
        "Device authority changed; refresh the permission preview and confirm Auto again",
      );
    // what the consent covers: a later narrowing keeps it, a widening needs a new one
    return {
      deviceId,
      scopeRevision: preview.scopeRevision,
      identity: preview.consentIdentity,
      reach: preview.consentReach,
      // a device with an owner: no platform or org widening resets this consent
      ...(preview.owner && { owner: true as const }),
    };
  }
  async set(
    orgId: string,
    id: string,
    accountId: string,
    body: PermissionSelection & { expectedRevision: number },
  ) {
    const row = await this.store.own(orgId, id, accountId);
    const subject = {
      orgId,
      rootConversationId: id,
      ...(row.device_id ? { deviceId: row.device_id } : {}),
    };
    const result = await withTransactionFencePrelude(
      async () => {
        // SignedOps allocates its sequence on the device row. Lock it before authority, as activation does.
        if (row.device_id && body.profile === "request-approval")
          await this.db
            .selectFrom("devices")
            .select("id")
            .where("org_id", "=", orgId)
            .where("id", "=", row.device_id)
            .forNoKeyUpdate()
            .executeTakeFirst();
        await this.locks.acquire(subject, { kind: "write", level: "root" });
      },
      () =>
        this.setLocked(orgId, id, accountId, body, {
          deviceId: row.device_id,
          projectName: row.project_name,
          projectPath: row.project_path,
        }),
    );
    if (result.revision !== undefined) return { revision: result.revision };
    // The narrow default grants no new paths. The person can select roots, hosts,
    // services or outside access explicitly on the device delegation endpoint.
    const signingRequest = await this.signing.create(
      await this.delegations.prepare(
        { orgId, accountId, deviceId: result.deviceId },
        { conversationId: id, kinds: ["directory"] },
      ),
    );
    throw new ApiError(
      "delegation_required",
      "Sign a delegation for this conversation before switching profiles.",
      [{ signingRequest }],
    );
  }
  @Transactional()
  private async setLocked(
    orgId: string,
    id: string,
    accountId: string,
    body: PermissionSelection & { expectedRevision: number },
    binding: { deviceId: string | null; projectName: string | null; projectPath: string | null },
  ) {
    let row = await this.store.own(orgId, id, accountId);
    if (row.parent_conversation_id || row.kind !== "chat" || row.automation_id)
      throw new ApiError(
        "forbidden",
        "Only interactive root conversations have editable permissions",
      );
    const subject = {
      orgId,
      rootConversationId: id,
      ...(binding.deviceId ? { deviceId: binding.deviceId } : {}),
    };
    row = await this.store.own(orgId, id, accountId);
    // A binding writer may have won before root-write. Retry from a fresh subject instead of
    // validating another device under the old locks or acquiring a device lock after the root.
    if (
      row.device_id !== binding.deviceId ||
      row.project_name !== binding.projectName ||
      row.project_path !== binding.projectPath
    )
      throw new ApiError("conflict", "The conversation binding changed; refresh and retry");
    if (row.permission_revision !== body.expectedRevision)
      throw new ApiError("conflict", "Permissions changed; refresh and retry");
    await this.assertAllowed(orgId, body.profile);
    if (
      row.device_id &&
      body.profile !== "request-approval" &&
      (await this.deviceService.needsSigning(orgId, row.device_id)) &&
      !(await liveDelegation(this.db.db, {
        orgId,
        accountId,
        deviceId: row.device_id,
        rootConversationId: id,
      }))
    )
      return { deviceId: row.device_id };
    const consent = await this.consent(
      orgId,
      accountId,
      row.device_id,
      row.project_path,
      row.project_name,
      body,
    );
    const revoked =
      row.device_id &&
      body.profile === "request-approval" &&
      (await this.delegations.revokeConversationLocked(
        { orgId, accountId, deviceId: row.device_id },
        id,
      ));
    if (!revoked) {
      const epochs = await this.epochs.readLocked(subject);
      await this.epochs.bumpLocked("root", id, epochs.root ?? 0);
    }
    const revision = row.permission_revision + 1;
    await this.db
      .updateTable("conversations")
      .set({
        permission_profile: body.profile,
        permission_revision: revision,
        permission_consent: consent ? JSON.stringify(consent) : null,
      })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
    await this.transitions.recordLocked(
      {
        orgId,
        rootConversationId: id,
        oldProfile: row.permission_profile,
        newProfile: body.profile,
        actorAccountId: accountId,
        deviceId: row.device_id,
        scopeRevision: consent?.scopeRevision ?? null,
        revision,
        reason: "user",
      },
      { subject, level: "root" },
    );
    return { revision };
  }
}
