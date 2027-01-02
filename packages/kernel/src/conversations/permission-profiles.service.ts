import { isDeepStrictEqual } from "node:util";
import type { PermissionProfile } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { directDisabled, isDirect } from "../agents/direct.js";
import { DeviceAccess } from "../devices/access.js";
import { computerRequired } from "../devices/conversation-policy.js";
import { Delegations } from "../devices/delegations.service.js";
import { DevicesService } from "../devices/devices.service.js";
import { staleDecision } from "../devices/owner-consent.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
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
import { EventLog } from "./event-log.js";
import type { ConversationEvent } from "./events.js";
import { PermissionProfileStore } from "./permission-profile-store.js";
import type { PermissionSelection } from "./permission-profiles.schemas.js";

type ProfilePatch = PermissionSelection & {
  expectedRevision: number;
  expectedGrantRevision?: number | undefined;
};
type OwnerTarget = {
  deviceId: string;
  revoke?: { id: string; expectedRevision: number };
};
@Injectable()
export class PermissionProfilesService {
  constructor(
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(PermissionTransitions) private readonly transitions: PermissionTransitions,
    @Inject(PermissionFacts) private readonly facts: PermissionFacts,
    @Inject(PermissionProfileStore) private readonly store: PermissionProfileStore,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DevicesService) private readonly deviceService: DevicesService,
    @Inject(DeviceAccess) private readonly devices: DeviceAccess,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
    @Inject(Delegations) private readonly delegations: Delegations,
    @Inject(EventLog) private readonly events: EventLog,
  ) {}
  async previewWithoutDevice(orgId: string) {
    return {
      devicePolicy: "none" as const,
      allowedProfiles: await this.facts.allowedProfiles(orgId),
    };
  }
  async preview(orgId: string, accountId: string, deviceId: string, project?: string) {
    return {
      devicePolicy: "selected" as const,
      ...(await this.facts.preview(orgId, accountId, deviceId, project)),
    };
  }
  async get(orgId: string, id: string, accountId: string) {
    return this.facts.peopleView(
      orgId,
      accountId,
      await this.store.readOwnedRoot(orgId, id, accountId),
    );
  }
  async defaultProfile(orgId: string, deviceId: string | null): Promise<PermissionProfile> {
    if (deviceId && (await this.deviceService.needsOwnerDecision(orgId, deviceId)))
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
  async lockInitial(
    orgId: string,
    id: string,
    deviceId: string | null,
    accountId?: string,
    deviceWrite = false,
  ): Promise<void> {
    if (deviceWrite && (!deviceId || !accountId))
      throw new ApiError("validation_failed", "Select a personal device.");
    if (
      accountId &&
      deviceId &&
      !(await this.delegations.lockProfileDevice({ orgId, deviceId, accountId }))
    )
      throw new ApiError("device.not_found", "Device not found");
    const subject = { orgId, rootConversationId: id, ...(deviceId ? { deviceId } : {}) };
    await this.locks.acquire(subject, {
      kind: "write",
      level: "root",
      reserveRoot: true,
      ...(deviceWrite && { deviceWrite: true as const }),
    });
  }
  /** Read-only preflight before device work. Initialization repeats it under the authority locks. */
  async preflightInitial(
    orgId: string,
    accountId: string,
    deviceId: string | null,
    projectPath: string,
    project: string,
    selection: PermissionSelection,
  ): Promise<void> {
    await this.checkInitial(orgId, accountId, deviceId, projectPath, project, selection);
    if (deviceId && selection.deviceGrant)
      await this.delegations.preflightInitial(
        { orgId, accountId, deviceId },
        selection.deviceGrant,
      );
  }

  private async checkInitial(
    orgId: string,
    accountId: string,
    deviceId: string | null,
    projectPath: string | null,
    project: string | null,
    selection: PermissionSelection,
  ) {
    await this.assertAllowed(orgId, selection.profile);
    const consent = await this.consent(orgId, accountId, deviceId, projectPath, project, selection);
    const personal = deviceId && (await this.deviceService.needsOwnerDecision(orgId, deviceId));
    if (selection.deviceGrant && selection.deviceGrant.expectedRevision !== 0)
      throw staleDecision();
    if (selection.deviceGrant && (!personal || selection.profile === "request-approval"))
      throw new ApiError("validation_failed", "Choose an automatic profile on a personal device.");
    if (deviceId && personal && selection.profile !== "request-approval" && !selection.deviceGrant)
      throw new ApiError("delegation_required", "Confirm the device scope with this profile.", [
        { deviceId },
      ]);
    return { consent, personal };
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
    const { consent, personal } = await this.checkInitial(
      orgId,
      accountId,
      deviceId,
      projectPath,
      project,
      selection,
    );
    const oldProfile = await this.defaultProfile(orgId, deviceId);
    if (deviceId && selection.profile !== "request-approval" && personal) {
      await this.delegations.setModeLocked(
        { orgId, accountId, deviceId },
        {
          conversationId: id,
          profile: selection.profile,
          expectedProfileRevision: 0,
          grant: selection.deviceGrant,
        },
      );
    }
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
  private async ownerDecision(
    orgId: string,
    deviceId: string,
    accountId: string,
    id: string,
    off: boolean,
  ) {
    try {
      return await this.deviceService.needsOwnerDecision(orgId, deviceId);
    } catch (error) {
      // A missing provider must not prevent withdrawal of an existing owner grant.
      if (!off || !(error instanceof ApiError) || error.code !== "device.unavailable") throw error;
      const grant = await this.db
        .selectFrom("device_delegations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("account_id", "=", accountId)
        .where("conversation_id", "=", id)
        .where("revoked_at", "is", null)
        .executeTakeFirst();
      if (!grant) throw error;
      return true;
    }
  }
  async set(
    orgId: string,
    id: string,
    accountId: string,
    body: ProfilePatch,
    target?: OwnerTarget,
  ) {
    const row = await this.store.own(orgId, id, accountId);
    // A device owner must still be able to revoke an existing grant.
    if (
      !target?.revoke &&
      !this.config.get().directChat &&
      (await isDirect(this.db.db, orgId, row.agent_id))
    )
      throw directDisabled();
    if (row.device_policy === "none" && (body.deviceGrant || body.consentScopeRevision))
      throw computerRequired();
    if (target && target.deviceId !== row.device_id)
      throw new ApiError("conflict", "The device changed.");
    const subject = {
      orgId,
      rootConversationId: id,
      ...(row.device_id ? { deviceId: row.device_id } : {}),
    };
    const binding = {
      ownerLocked: false,
      deviceId: row.device_id,
      projectName: row.project_name,
      projectPath: row.project_path,
    };
    return withTransactionFencePrelude(
      async () => {
        // Pick the lock order here. Recheck the provider under root-write before widening.
        if (
          row.device_id &&
          (await this.ownerDecision(
            orgId,
            row.device_id,
            accountId,
            id,
            body.profile === "request-approval",
          ))
        ) {
          binding.ownerLocked = await this.delegations.lockProfileDevice({
            orgId,
            deviceId: row.device_id,
            accountId,
          });
          if (!binding.ownerLocked) throw new ApiError("device.not_found", "Device not found");
        }
        const enable = body.deviceGrant?.outsideConsent?.enabled === false;
        if (enable && !binding.ownerLocked)
          throw new ApiError("validation_failed", "Select a personal device.");
        await this.locks.acquire(subject, {
          kind: "write",
          level: "root",
          ...(enable && { deviceWrite: true as const }),
        });
      },
      () => this.setLocked(orgId, id, accountId, body, binding, target),
    );
  }
  private assertSetPreconditions(
    row: {
      parent_conversation_id: string | null;
      kind: string;
      automation_id: string | null;
      device_id: string | null;
      project_name: string | null;
      project_path: string | null;
      permission_revision: number;
    },
    body: ProfilePatch,
    binding: {
      deviceId: string | null;
      projectName: string | null;
      projectPath: string | null;
    },
  ): void {
    if (row.parent_conversation_id || row.kind !== "chat" || row.automation_id)
      throw new ApiError(
        "forbidden",
        "Only interactive root conversations have editable permissions",
      );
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
  }

  @Transactional()
  private async setLocked(
    orgId: string,
    id: string,
    accountId: string,
    body: ProfilePatch,
    binding: {
      ownerLocked: boolean;
      deviceId: string | null;
      projectName: string | null;
      projectPath: string | null;
    },
    target?: OwnerTarget,
  ) {
    const row = await this.store.own(orgId, id, accountId);
    if (row.device_policy === "none" && (body.deviceGrant || body.consentScopeRevision))
      throw computerRequired();
    this.assertSetPreconditions(row, body, binding);
    const subject = {
      orgId,
      rootConversationId: id,
      ...(binding.deviceId ? { deviceId: binding.deviceId } : {}),
    };
    await this.assertAllowed(orgId, body.profile);
    const off = body.profile === "request-approval";
    if ((off && body.deviceGrant) || (!off && body.expectedGrantRevision !== undefined))
      throw new ApiError(
        "validation_failed",
        "Supply a grant scope only when entering automatic mode.",
      );
    const personal = Boolean(
      row.device_id && (await this.ownerDecision(orgId, row.device_id, accountId, id, off)),
    );
    if (personal !== binding.ownerLocked)
      throw new ApiError("conflict", "The device provider changed. Refresh and retry.");
    const withdrawing = off && personal;
    if (!personal && (body.deviceGrant || target || body.expectedGrantRevision !== undefined))
      throw new ApiError("validation_failed", "Select a personal device.");
    if (personal && body.profile !== "request-approval" && !body.deviceGrant)
      throw new ApiError("delegation_required", "Confirm the device scope with this profile.", [
        { deviceId: row.device_id },
      ]);
    const consent = withdrawing
      ? null
      : await this.consent(
          orgId,
          accountId,
          row.device_id,
          row.project_path,
          row.project_name,
          body,
        );
    const decision =
      personal && row.device_id
        ? await this.delegations.setModeLocked(
            { orgId, accountId, deviceId: row.device_id },
            {
              conversationId: id,
              profile: body.profile,
              expectedProfileRevision: body.expectedRevision,
              grant: body.deviceGrant,
              expectedGrantRevision: body.expectedGrantRevision,
              revoke: target?.revoke,
            },
          )
        : undefined;
    if (
      decision &&
      decision.delegation.revision === body.deviceGrant?.expectedRevision &&
      row.permission_profile === body.profile &&
      isDeepStrictEqual(row.permission_consent, consent)
    )
      return { revision: row.permission_revision, ...decision };
    const epochs = await this.epochs.readLocked(subject);
    await this.epochs.bumpLocked("root", id, epochs.root ?? 0);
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
    return { revision, ...decision };
  }
}
