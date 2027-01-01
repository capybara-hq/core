import { Inject, Injectable } from "@nestjs/common";
import { DeviceSettingsPush } from "../dial-in/device-settings.js";
import { DialInHandlers } from "../dial-in/handlers.js";
import { DialInMachines } from "../dial-in/machines.js";
import { deviceOffline } from "../dial-in/relay/protocol.js";
import { DialInRelay } from "../dial-in/relay.js";
import { ExtensionDisplayNames } from "../extensions/display-name.js";
import { PluginGuides } from "../extensions/plugin-guides.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { OrgRole } from "../orgs/roles.js";
import { DeviceReports } from "../sandbox/device-reports.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { PermissionFacts } from "../sandbox/permission-facts.js";
import { DeviceProviders, servesDialIn } from "../sandbox/providers.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { DeviceAccess } from "./access.js";
import { DeviceProviderSelection } from "./device-provider-selection.js";
import {
  cancelProposalsOrRefuse,
  dialInProviderUnavailable,
  sandboxViewOf,
} from "./service/helpers.js";
import type { DevicesHost } from "./service/host.js";
import * as mutationOps from "./service/mutations.js";
import * as provisioningOps from "./service/provisioning.js";
import * as retirementOps from "./service/retirement.js";
import {
  type DeviceList,
  type DeviceMachineView,
  type DeviceModeLevel,
  type DeviceNetworkChangeVia,
  type DeviceNetworkSetting,
  type DevicePatch,
  type DeviceProviderOption,
  type DeviceSandboxView,
  type DeviceSettingChangeView,
  type DeviceView,
  RECENT_POLICY_CHANGES,
} from "./service/types.js";
import * as viewOps from "./service/views.js";

export type {
  DeviceList,
  DeviceMachineView,
  DeviceModeLevel,
  DeviceNetworkChangeVia,
  DeviceNetworkSetting,
  DevicePatch,
  DeviceProviderOption,
  DeviceSandboxView,
  DeviceSettingChangeView,
  DeviceView,
};
export { cancelProposalsOrRefuse, dialInProviderUnavailable, RECENT_POLICY_CHANGES, sandboxViewOf };

/**
 * Personal devices (spec 2026-11-07-environments-design §4.2 items 7, 12, 13; §6; §9), each
 * bound for life to the device provider it was created on (device-provider spec §6.1) and handled
 * the same way whatever that provider is (a dial-in provider's device is signed in from its
 * machine); a person's devices in an org, visible and usable only by their owner (anyone else gets
 * `device.not_found`). Deleting one soft-deletes it and owes the destruction of its instance and
 * files (a `sandbox-destroy-for` job) in the same transaction.
 */
@Injectable()
export class DevicesService {
  constructor(
    @Inject(InvalidationHints) private readonly hints: InvalidationHints,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(DeviceProviderSelection)
    private readonly selection: Pick<
      DeviceProviderSelection,
      "onInOrg" | "isOnInOrg" | "defaultFor" | "defaultNameFor" | "provisioningPaused"
    >,
    @Inject(SandboxService)
    private readonly sandbox: Pick<SandboxService, "devicePolicy" | "deviceLimits" | "limitsState">,
    /** Commits destruction and file reset obligations with the corresponding audit. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    /** Whether a dial-in device's machine is connected now. */
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "online">,
    /** Each device's provider (whether it serves its devices over the dial-in channel). */
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(DialInMachines)
    private readonly machines: Pick<DialInMachines, "revokeActive" | "revokeMachine" | "logOut">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(PermissionConfigPublication) private readonly publication: PermissionConfigPublication,
    @Inject(PermissionFacts)
    private readonly facts: Pick<PermissionFacts, "deviceSandbox" | "deviceSandboxFacts">,
    @Inject(ExtensionDisplayNames)
    private readonly displayNames: Pick<ExtensionDisplayNames, "many">,
    /** Each device's stored provider report (read only; never asks the provider). */
    @Inject(DeviceReports) private readonly reports: Pick<DeviceReports, "read">,
    /** The dial-in providers on in an org (a device signed in from a machine). */
    @Inject(DialInHandlers) private readonly dialIn: Pick<DialInHandlers, "onInOrg">,
    /** The providers' device-connection guides. */
    @Inject(PluginGuides) private readonly guides: Pick<PluginGuides, "deviceGuides">,
    /** Sends a device's settings to its connected machine (best effort). */
    @Inject(DeviceSettingsPush) private readonly settings: Pick<DeviceSettingsPush, "send">,
  ) {}

  /** Live adapter for submodules; resolves `db` lazily and routes calls through `this`. */
  private host(): DevicesHost {
    const self = this;
    return {
      hints: this.hints,
      get db() {
        return self.db.db;
      },
      get config() {
        return self.config;
      },
      get selection() {
        return self.selection;
      },
      get sandbox() {
        return self.sandbox;
      },
      get outbox() {
        return self.outbox;
      },
      get access() {
        return self.access;
      },
      get relay() {
        return self.relay;
      },
      get providers() {
        return self.providers;
      },
      get machines() {
        return self.machines;
      },
      get ceilings() {
        return self.ceilings;
      },
      get publication() {
        return self.publication;
      },
      get facts() {
        return self.facts;
      },
      get displayNames() {
        return self.displayNames;
      },
      get reports() {
        return self.reports;
      },
      get dialIn() {
        return self.dialIn;
      },
      get guides() {
        return self.guides;
      },
      get settings() {
        return self.settings;
      },
      get: (...a) => self.get(...a),
      ensureDefault: (...a) => self.ensureDefault(...a),
      insertDefault: (...a) => self.insertDefault(...a),
      keepAwakeLocked: (...a) => self.keepAwakeLocked(...a),
    };
  }

  /**
   * The person's live devices in the org, the default first, then by creation, with the device
   * providers on in the org and its default one. With a default provider serving the org the
   * default device is created first if missing (its first need, spec §4.2 item 7; an existing one
   * is only read, whatever its provider's state). `role` is the caller's role in the org: it
   * decides which setup guides the org's catalog shows them (none without it).
   */
  @Transactional()
  async list(orgId: string, accountId: string, role?: OrgRole): Promise<DeviceList> {
    return viewOps.listDevices(this.host(), orgId, accountId, role);
  }

  /** One of the person's live devices; anyone else's (or a missing one) -> `not_found`. */
  async get(orgId: string, accountId: string, id: string): Promise<DeviceView> {
    return viewOps.getDevice(this.host(), orgId, accountId, id);
  }

  /**
   * A new personal device, ready at once (its instance and files are made on first use),
   * bound for life to `input.provider` or, without one, the org's default provider: a provider not
   * on in the org (unknown, not loaded, off, kernel-internal) -> `validation_failed` at `provider`;
   * none named and no default serving the org -> `device.provider_required`. A live name of the
   * person's (case-insensitive) -> `device.name_taken`; `devices.maxPersonal` live ones (the
   * default counts) -> `device.limit_reached`. Serialized per person by their membership row.
   * Nothing is written before every refusal is past.
   */
  @Transactional()
  async create(
    orgId: string,
    accountId: string,
    input: { name: string; provider?: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<DeviceView> {
    return provisioningOps.createDevice(
      this.host(),
      orgId,
      accountId,
      input,
      actorTokenId,
      auditDetail,
    );
  }

  /**
   * A new personal device for a machine being signed in (the device sign-in; the machine row is
   * the caller's), bound for life to the dial-in provider `provider`: one that serves the org now
   * and declares `permissions.dialIn` ({@link DialInHandlers.onInOrg}), else
   * `device.provider_unavailable`. Joins the caller's transaction (the device authorization's).
   * Counted against `devices.maxPersonal` (`device.limit_reached`); a live name of the
   * person's -> `device.name_taken`.
   */
  @Transactional()
  async createDialIn(
    orgId: string,
    accountId: string,
    provider: string,
    name: string,
  ): Promise<{ id: string }> {
    return provisioningOps.createDialInDevice(this.host(), orgId, accountId, provider, name);
  }

  /**
   * The refusals {@link create} would raise, read without locks or writes (a precheck before a
   * confirmation card): the provider (named and not on in the org, or none and no default), the
   * person's limit, a name already taken. Throws the same `ApiError`s; a race still ends in
   * `create`'s own refusal.
   */
  async checkCreate(
    orgId: string,
    accountId: string,
    name: string,
    provider?: string,
  ): Promise<void> {
    return provisioningOps.checkCreateDevice(this.host(), orgId, accountId, name, provider);
  }

  /** How many of the person's conversations work in the device (read only). */
  async boundConversations(orgId: string, accountId: string, id: string): Promise<number> {
    return viewOps.boundConversations(this.host(), orgId, accountId, id);
  }

  /**
   * The refusals {@link resetFiles} would raise (not found, its provider not on, a provider that
   * offers no reset), read only.
   */
  async checkReset(orgId: string, accountId: string, id: string): Promise<void> {
    return mutationOps.checkResetDevice(this.host(), orgId, accountId, id);
  }

  /** The refusals {@link rename} would raise, read without locks (see {@link checkCreate}). */
  async checkRename(orgId: string, accountId: string, id: string, name: string): Promise<void> {
    return mutationOps.checkRenameDevice(this.host(), orgId, accountId, id, name);
  }

  /**
   * Renames one of the person's live devices (the default too); see {@link create}. A
   * renamed former default is the person's own from then on: it loses its demotion mark, so a
   * switch back to its provider no longer restores it.
   */
  @Transactional()
  async rename(
    orgId: string,
    accountId: string,
    id: string,
    name: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<DeviceView> {
    return mutationOps.renameDevice(
      this.host(),
      orgId,
      accountId,
      id,
      name,
      actorTokenId,
      auditDetail,
    );
  }

  /** Rename and change the owner machine setting atomically. */
  @Transactional()
  async update(
    orgId: string,
    accountId: string,
    id: string,
    patch: DevicePatch,
    actorTokenId?: string,
  ): Promise<DeviceView> {
    return mutationOps.updateDevice(this.host(), orgId, accountId, id, patch, actorTokenId);
  }

  /** Site approvals take the membership, device row and device authority before the run fence. */
  @Transactional({ propagation: "mandatory" })
  async lockSiteApprovalSubject(orgId: string, accountId: string, deviceId: string): Promise<void> {
    return mutationOps.lockSiteApprovalSubject(this.host(), orgId, accountId, deviceId);
  }

  /**
   * Stores when a device with an owner keeps its machine awake and, after the commit, sends it to
   * the connected machine (a hint without security meaning: no outbox and no audit; the next hello
   * sends it again). Refused on a device without an owner.
   */
  @Transactional({ propagation: "mandatory" })
  private async keepAwakeLocked(
    orgId: string,
    id: string,
    keepAwake: "off" | "while-busy" | "connected",
  ): Promise<void> {
    return mutationOps.keepAwakeLocked(this.host(), orgId, id, keepAwake);
  }

  async supportsOwnerOperation(
    orgId: string,
    deviceId: string,
    capability: "privateHosts" | "outsideSandbox",
  ): Promise<boolean> {
    return viewOps.supportsOwnerOperation(this.host(), orgId, deviceId, capability);
  }

  async needsOwnerDecision(orgId: string, deviceId: string): Promise<boolean> {
    return viewOps.needsOwnerDecision(this.host(), orgId, deviceId);
  }

  async modeLevel(orgId: string, deviceId: string): Promise<DeviceModeLevel | null> {
    return viewOps.modeLevel(this.host(), orgId, deviceId);
  }

  /**
   * Deletes one of the person's live devices: soft delete, its IM default row cleared, and a
   * `sandbox-destroy-for` job owed in the same transaction (`device-destroy-<deviceId>`; the
   * worker waits for running commands, then destroys the instance and the files). Conversations
   * bound to it keep pointing at it; their sandbox tools then fail with `device.not_found`. A
   * dial-in device's machine is revoked in the same transaction; after the commit it is told
   * `stop { reason: "deleted" }` (while connected) and its connection is closed.
   *
   * The membership, the device row and the device's permission authority lock are the
   * transaction's ordered prelude (`withOrderedLocks`): inside a run's fence (the Platform tool's
   * `devices.delete`) they follow the org row and precede the conversation rows.
   */
  async remove(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await withOrderedLocks(
      () => this.lockRemovalSubject(orgId, accountId, id),
      () => this.removeIn(orgId, accountId, id, actorTokenId, auditDetail),
    );
  }

  /** The prelude of {@link remove}: the membership, the device row, the device's write lock. */
  @Transactional({ propagation: "mandatory" })
  private async lockRemovalSubject(orgId: string, accountId: string, id: string): Promise<void> {
    return retirementOps.lockRemovalSubject(this.host(), orgId, accountId, id);
  }

  @Transactional()
  private async removeIn(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    return retirementOps.removeDeviceIn(
      this.host(),
      orgId,
      accountId,
      id,
      actorTokenId,
      auditDetail,
    );
  }

  /**
   * The erasure worker already holds the request and org fence. Former members have no
   * membership to lock, so verify the disabled account and ownership on the locked row.
   */
  @Transactional({ propagation: "mandatory" })
  async retireForErasure(orgId: string, accountId: string, id: string): Promise<void> {
    return retirementOps.retireForErasure(this.host(), orgId, accountId, id);
  }

  /** A stale action targets the old enrollment even if the same device has signed in again. */
  @Transactional()
  async signOutMachine(
    orgId: string,
    actorId: string,
    deviceId: string,
    machineId: string,
  ): Promise<void> {
    return retirementOps.signOutMachine(this.host(), orgId, actorId, deviceId, machineId);
  }

  /** Close one remaining enrollment under the deleted org's recovery fence. */
  @Transactional({ propagation: "mandatory" })
  async revokeOrgMachine(orgId: string): Promise<boolean> {
    return retirementOps.revokeOrgMachine(this.host(), orgId);
  }

  /**
   * A historical enrollment may name the erased account on a different owner's device.
   * Revoke that credential by machine id without stopping or removing the surviving device.
   */
  @Transactional({ propagation: "mandatory" })
  async eraseHistoricalMachine(
    orgId: string,
    accountId: string,
  ): Promise<boolean | { blocked: string }> {
    return retirementOps.eraseHistoricalMachine(this.host(), orgId, accountId);
  }

  /**
   * Recreate only the deterministic destruction intent when there are no handles to use.
   * A device with an unknown historical provider needs independent reconciliation.
   */
  @Transactional({ propagation: "mandatory" })
  async oweErasureVerification(orgId: string, id: string): Promise<string | undefined> {
    return retirementOps.oweErasureVerification(this.host(), orgId, id);
  }

  /**
   * Starts one of the person's devices over with empty files (after `device.files_lost`): records
   * the audit and owes the `sandbox-reset-files` job (deterministic id per device), whose worker
   * waits for running commands and destroys any instance and the file system; the next use creates
   * new ones. Its provider must be on (`device.unavailable`) and offer a reset (its report's
   * `reset`, else `device.files_on_device`).
   */
  async resetFiles(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.recordReset(orgId, accountId, id, actorTokenId, auditDetail);
  }

  /** The audit and reset obligation commit together, including under a run claim. */
  @Transactional()
  private async recordReset(
    orgId: string,
    accountId: string,
    id: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return mutationOps.recordReset(this.host(), orgId, accountId, id, actorTokenId, auditDetail);
  }

  async assertSelectedOnline(deviceId: string, provider: string) {
    const impl = this.providers.forDevice(provider);
    if (impl && servesDialIn(impl) && !(await this.relay.online(deviceId))) throw deviceOffline();
  }
  /**
   * The person's default device in the org: the live one if any, whatever its provider's state
   * (a default whose provider is off stays the default, unavailable, never demoted or replaced),
   * else a new default (named by the UI, `name` NULL) bound to the org's default provider
   * ({@link DeviceProviderSelection.defaultFor}), else null: no default provider on in the org, or
   * a dial-in one (a machine must sign in to make its device, so nothing is created for the person;
   * spec §6.4). An existing one is read without locking.
   *
   * Creating one first takes the person's membership row (`FOR SHARE`, after the org row), so an
   * offboarding that removes them cannot leave a live default behind; not a member (any more) ->
   * `org.not_found`. Idempotent under concurrency: the partial unique index on the live default
   * makes a racing insert do nothing, and the select that follows reads the winner. It is the
   * person's baseline, so it is created even at `devices.maxPersonal`.
   */
  async ensureDefault(orgId: string, accountId: string): Promise<string | null> {
    return provisioningOps.ensureDefaultDevice(this.host(), orgId, accountId);
  }

  @Transactional()
  private async insertDefault(
    orgId: string,
    accountId: string,
    provider: string,
  ): Promise<string | null> {
    return provisioningOps.insertDefaultDevice(this.host(), orgId, accountId, provider);
  }

  /**
   * The person's IM default (what `/device` set): the device their next new IM conversation
   * uses. Null when none was set, or the chosen one is deleted (the row is cleared with it).
   */
  async imDefault(orgId: string, accountId: string): Promise<string | null> {
    return provisioningOps.imDefaultDevice(this.host(), orgId, accountId);
  }

  /**
   * Sets the person's IM default. Only one of their own live devices in the org, usable now
   * (`device.not_found` / `device.unavailable` otherwise); the row is written by one
   * statement that re-checks the device is live. There is no row lock, so a delete racing
   * past that check can leave a stale row; reads ignore it ({@link imDefault} joins on
   * `deleted_at IS NULL`).
   */
  async setImDefault(orgId: string, accountId: string, deviceId: string): Promise<void> {
    return provisioningOps.setImDefaultDevice(this.host(), orgId, accountId, deviceId);
  }
}
