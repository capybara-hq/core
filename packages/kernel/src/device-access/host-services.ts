import {
  type DeviceAccessCtx,
  DeviceAccessError,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  type DeviceToolScope,
  type ExtensionContext,
  type PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { DeviceAccess } from "../devices/access.js";
import { DevicesService } from "../devices/devices.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  TransactionHost,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  accountAuthority,
  grantRotationAuthority,
  hostIntentAuthority,
} from "../sandbox/device-call-authority.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import type { ProviderEmergencyStop } from "../sandbox/provider-emergency-stop.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import type { SandboxUseContext } from "../sandbox/use-context.js";
import { hostCall } from "../tools/host-call.js";
import type { DeviceAccessCaller } from "./device-access.service.js";
import { HostServiceGate, lockHostDevice } from "./host-gate.js";
import { HostIntents, type HostPlan, unpack } from "./host-intents.js";
import type { PlacementKey } from "./host-placements.js";
import {
  DEVICE_PROVIDER_OFF_TOPIC,
  type DeviceProviderOffJobData,
  type DeviceProviderOffNotice,
  type HostServicesStopJobData,
} from "./host-service-stop.js";
import * as admissionOps from "./host-services/admission.js";
import * as ensureRequestOps from "./host-services/ensure-request.js";
import {
  PLACEMENT_LOCK_TTL_MS,
  PLACEMENT_LOCK_WAIT_MS,
  placementLockKey,
} from "./host-services/errors.js";
import * as placementOps from "./host-services/placements.js";
import { recoveryOf } from "./host-services/recovery.js";
import * as stopOps from "./host-services/stops.js";
import type {
  Admitted,
  HostAt,
  HostServiceHost,
  InstallAttempt,
  Resolved,
  StopOriginAck,
  StopOriginResult,
} from "./host-services/types.js";
import { LocalAdmissions } from "./local-admissions.js";
import { issuePersonHandle, personOf, revokePersonHandle } from "./person-handles.js";
import type { RestartPrepareNotice } from "./restart/intent.js";
import type { RestartDeliveryNotice } from "./restart/proof.js";
import { recheckNotice } from "./restart/recheck-fence.js";
import type { RestartConfirmNotice } from "./restart/review.js";
import { HOST_SCOPE_TEXT } from "./scope-text.js";

export {
  consentDetailsOf,
  HOST_CONSENT_DISABLED_TEXT,
  HOST_CONSENT_GENERIC_TEXT,
  HOST_NOT_OWNER_TEXT,
  HOST_SERVICE_STARTED_ACTION,
  hostConsentText,
  isProviderRefusal,
} from "./host-services/errors.js";
/** What a scope the kernel did not issue is refused with (also the isolated child's text). */
export { HOST_SCOPE_TEXT };

/**
 * Reads `at`: a tool scope (`{ call, deviceId }` with the kernel's tool call context) or a person
 * scope (`{ person, deviceId }` with a live kernel-issued handle); anything else, a plain
 * `{ orgId, accountId }` or a handle the kernel did not issue or already revoked, is refused.
 */
function resolveAt(at: HostAt, extension: string): Resolved {
  const deviceId = (at as { deviceId?: unknown })?.deviceId;
  if (typeof deviceId !== "string" || deviceId === "")
    throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
  const call = (at as Partial<DeviceToolScope>).call;
  if (call !== undefined) {
    // only the very context the kernel passed to a handler, while that handler runs: never a
    // copy, a context kept past its handler, or one built from strings
    const original = extension === "local-agents" ? undefined : hostCall(call, extension);
    if (!original) throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
    return {
      orgId: original.orgId,
      accountId: original.accountId,
      deviceId,
      call,
      live: () => hostCall(call, extension) === original,
      // the kernel's live tool call of the run's account: a request-borne actor
      authority: hostCallAuthority({
        accountId: original.accountId,
        conversationId: original.conversationId,
      }),
    };
  }
  const handle = (at as Partial<DevicePersonScope>).person;
  const person = personOf(handle);
  // a handle bound to one device (a conversation target's call) reaches that device only
  if (person === null || (person.deviceId !== undefined && person.deviceId !== deviceId))
    throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
  return {
    orgId: person.orgId,
    accountId: person.accountId,
    deviceId,
    call: null,
    live: () => personOf(handle) === person,
    ...(person.setup && { setup: person.setup }),
    ...(person.invocation && { invocation: person.invocation }),
    ...(person.authority && { authority: person.authority }),
  };
}

/**
 * Host device services (local agents spec, Part 1): a service of a platform-trusted extension that
 * runs on its owner's personal machine outside the device sandbox, with the machine user's rights.
 * Admission, in this order, each refusal a `DeviceAccessError`:
 * 1. `host_not_declared`: the service is not in the approved manifest's
 *    `permissions.deviceAccess.hostServices`, a start's spec is not `host: true`, or the extension
 *    came from an org-owned catalog item (org uploads with code are refused at import; this is the
 *    backstop); `invalid_request`: a scope the kernel did not issue ({@link resolveAt});
 * 2. `capability_missing`: the extension is not enabled in the org;
 * 3. `not_owner`: a tool call whose trigger account is not the conversation's owner (calls act for
 *    the owner, unattended runs included);
 * 4. `not_personal_device`: the device is not a live personal device of the person (the
 *    conversation's owner for a tool call), or it has no owner (`deviceHasOwner`: a machine of
 *    theirs on a dial-in provider), or its provider cannot run device services;
 * 5. Check the current enrollment and owner consent to the exact files. Each start
 * is audited `HOST_SERVICE_STARTED_ACTION`. Where a host service runs is state
 * (`device_host_services`): the row is written before the machine is asked to start it and
 * deleted on a confirmed stop; a switch-off of the extension or of the device's provider (whose
 * machines are then closed with 4004, `DEVICE_CLOSE_PROVIDER_OFF`), its revision grant no longer
 * covering the service (`ExtensionRevisionGrants`), the machine's consent withdrawing it
 * (`MachineConsents`), the device's deletion, its person's removal from the org or their
 * account's disabling marks its rows owed in the same transaction, and {@link deliverOwedStops}
 * delivers them (again on the machine's next connect when it is away, and by
 * `HostServiceStopSweepJob` while it stays connected).
 * The provider gets each service by its id (`<extension>.<name>`). An exact local stop may run
 * under a shared lease during suspension. Other calls go through the
 * device's use ({@link SandboxService.withDeviceServices}: the instance is resumed, the lease and
 * fencing apply), silently: a host service's lifetime is not the sandbox's, the machine keeps it
 * across suspension.
 */
@Injectable()
export class HostServiceAccess {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(SandboxService)
    private readonly sandbox: Pick<
      SandboxService,
      "withDeviceServices" | "devicePolicy" | "stopSuspendedLocalHost" | "withTargetStop"
    >,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    @Inject(DevicesService) private readonly devices: Pick<DevicesService, "list">,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(HostServiceGate) private readonly gate: Pick<HostServiceGate, "admit" | "consent">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** The placement lock ({@link withPlacement}). */
    @Inject(LockService) private readonly locks: Pick<LockService, "run">,
    /** The delivery of a stop owed again after a start. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The notice of a device provider switched off ({@link announceProviderOff}). */
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(HostIntents) private readonly intents: HostIntents,
    @Inject(LocalAdmissions) private readonly admissions: LocalAdmissions,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): HostServiceHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get sandbox() {
        return self.sandbox;
      },
      get access() {
        return self.access;
      },
      get devices() {
        return self.devices;
      },
      get providers() {
        return self.providers;
      },
      get gate() {
        return self.gate;
      },
      get log() {
        return self.log;
      },
      get locks() {
        return self.locks;
      },
      get outbox() {
        return self.outbox;
      },
      get authority() {
        return self.authority;
      },
      get intents() {
        return self.intents;
      },
      get admissions() {
        return self.admissions;
      },
      resolveAt: (at, extension) => resolveAt(at, extension),
      orderedHostWrite: (a, write) => self.orderedHostWrite(a, write),
      withPlacement: (a, extension, service, fn) => self.withPlacement(a, extension, service, fn),
      beginInstall: (k) => self.beginInstall(k),
      skipFirstInstall: (k, first) => self.skipFirstInstall(k, first),
      changeStatus: (k, status) => self.changeStatus(k, status),
      stopOrigin: (...a) => self.stopOrigin(...a),
      stopExact: (...a) => self.stopExact(...a),
      place: (...a) => self.place(...a),
      startRefusal: (...a) => self.startRefusal(...a),
      oweStop: (...a) => self.oweStop(...a),
      unplace: (...a) => self.unplace(...a),
      unplaceUnstarted: (...a) => self.unplaceUnstarted(...a),
      auditStart: (...a) => self.auditStart(...a),
    };
  }

  /**
   * Starts the host service on the person's machine, or finds it running on these files.
   */
  async ensure(
    caller: DeviceAccessCaller,
    at: HostAt,
    spec: DeviceServiceSpec,
    rotation?: string,
  ): Promise<DeviceServiceStatus> {
    return ensureRequestOps.ensureHostService(this.host(), caller, at, spec, rotation);
  }

  /**
   * Each tool write opens its own run-fenced transaction. Lock the chosen device and its authority
   * before the fence locks any conversation rows.
   */
  private orderedHostWrite<T>(a: Admitted, write: () => Promise<T>): Promise<T> {
    return a.call
      ? withTransactionFencePrelude(() => lockHostDevice(this.db, this.authority, a), write)
      : write();
  }

  /**
   * Runs `fn` under the placement lock of (device, extension, service): starts, explicit stops and
   * owed stop deliveries of one placement never interleave. Taken outside any transaction, one at
   * a time (never two placement locks at once).
   */
  private withPlacement<T>(
    a: Admitted,
    extension: string,
    service: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.locks.run(
      placementLockKey(a.deviceId, extension, service),
      { ttlMs: PLACEMENT_LOCK_TTL_MS, waitMs: PLACEMENT_LOCK_WAIT_MS, signal: a.signal },
      fn,
    );
  }

  /** Commit the possible-send fence before any non-probe provider call. */
  @Transactional({ propagation: "requires_new" })
  private async beginInstall(
    k: PlacementKey & { requireUnsent: boolean },
  ): Promise<InstallAttempt> {
    return placementOps.beginInstallTx(this.host(), k);
  }

  /** A final gate refusal proves only this attempt was never handed to the provider. */
  @Transactional({ propagation: "requires_new" })
  private async skipFirstInstall(k: PlacementKey, first: InstallAttempt): Promise<void> {
    return placementOps.skipFirstInstallTx(this.host(), k, first);
  }

  async retryHostIntent({ orgId, intentId }: { orgId: string; intentId: string }): Promise<void> {
    const plan = await this.intents.claim(orgId, intentId);
    if (!plan) return;
    // the owner's approval, carried out by this job: the owner acts only through its narrow
    // entry, from the decision row this dispatch claimed
    const authority = await hostIntentAuthority(this.kdb, {
      orgId,
      deviceId: plan.deviceId,
      intentId,
      dispatchedAt: plan.dispatchedAt,
      spec: { service: plan.service, digest: plan.digest },
    });
    if (!authority) {
      this.log.warn("approved host service start dropped: its owner, device or decision changed", {
        deviceId: plan.deviceId,
        intentId,
      });
      return;
    }
    const person = issuePersonHandle(orgId, plan.accountId, plan.deviceId, undefined, authority);
    try {
      await this.ensure(plan.caller, { person, deviceId: plan.deviceId }, plan.spec);
    } finally {
      revokePersonHandle(person);
    }
  }

  @Transactional()
  private async changeStatus(k: PlacementKey, status: "retired" | "retiring"): Promise<boolean> {
    return placementOps.changeStatusTx(this.host(), k, status);
  }

  async rotate(k: PlacementKey, replace: boolean): Promise<boolean> {
    const p = await placementOps.readPlacement(this.host(), k);
    if (!p) return false;
    const resuming = p.rotation_from === k.placementId && p.status === "installing";
    if (p.placement_id !== k.placementId && !resuming) return p.status === "ready";
    if (!replace && resuming) return true;
    const plan = (replace ? (recoveryOf(p) ?? p.next_spec ?? p.spec) : p.spec) as HostPlan;
    const { caller, spec } = unpack(plan);
    if (replace) {
      if (p.status !== "retired" && !resuming) return false;
      if (await this.startRefusal(caller, k.orgId, k.service)) return false;
      // the replacement acts for the owner only through its narrow entry, from these rows
      const authority = await grantRotationAuthority(this.kdb, {
        ...k,
        spec: { service: plan.service, digest: plan.digest },
      });
      if (!authority) {
        this.log.warn("host service replacement dropped: its owner, device or placement changed", {
          deviceId: k.deviceId,
          extension: k.extension,
          service: k.service,
        });
        return true;
      }
      const person = issuePersonHandle(k.orgId, p.account_id, k.deviceId, undefined, authority);
      try {
        const at = { person, deviceId: k.deviceId };
        return (await this.ensure(caller, at, spec, k.placementId)).state === "running";
      } finally {
        revokePersonHandle(person);
      }
    }
    if (p.status === "retired" || (p.status === "stopped" && recoveryOf(p))) {
      const next = recoveryOf(p);
      if (next && p.install_dispatched_at && next.recovery.stoppedPlacement !== p.placement_id)
        return stopOps.retirePlacement(this.host(), k, p.account_id, true);
      return true;
    }
    return stopOps.retirePlacement(this.host(), k, p.account_id);
  }

  /**
   * One request to the host service. `ifRunning` (forced in a watcher's call scope): a service
   * that is not running is refused `not_running` and nothing is started.
   */
  async request(
    caller: DeviceAccessCaller,
    at: HostAt,
    req: Parameters<DeviceAccessCtx["hostRequest"]>[1],
  ): Promise<Uint8Array> {
    return ensureRequestOps.requestHostService(this.host(), caller, at, req);
  }

  /**
   * Stops the host service on the person's machine; a service that is not running is no error.
   * No gate: a stop is always admitted for the person's own device. The placement row goes once
   * the machine confirmed the stop.
   */
  async stop(caller: DeviceAccessCaller, at: HostAt, service: string): Promise<void> {
    return stopOps.stopHostService(this.host(), caller, at, service);
  }

  /** Both the send and acknowledgment are fenced against settlement and replacement. */
  @Transactional()
  private async stopOrigin(
    k: PlacementKey,
    ack?: StopOriginAck,
    owed?: string,
    active?: () => void,
  ): Promise<StopOriginResult> {
    return stopOps.stopOriginTx(this.host(), k, ack, owed, active);
  }

  private async stopExact(
    k: PlacementKey,
    use: SandboxUseContext,
    owed?: string,
    emergency?: ProviderEmergencyStop,
  ): Promise<void> {
    return stopOps.stopExactService(this.host(), k, use, owed, emergency);
  }

  /**
   * The person's personal devices in the org, with what a host service needs on each.
   */
  async personalDevices(
    caller: DeviceAccessCaller,
    args: { orgId: string; accountId: string },
  ): Promise<PersonalDeviceView[]> {
    return admissionOps.listPersonalDevices(this.host(), caller, args);
  }

  /** A wakeup only. The gateway must load the committed work and check its
   * own lease before issuing a challenge. Propagate publication failures. */
  async announceRestartRecheck(data: unknown) {
    await this.bus.publish("device.restart-wakeup", recheckNotice.parse(data));
  }
  async announceRestartPreparation({ orgId, snapshotId }: RestartPrepareNotice): Promise<void> {
    await this.bus.publish("device.restart-wakeup", { orgId, snapshotId });
  }

  async announceRestartDelivery({
    orgId,
    snapshotId,
    decisionId,
  }: RestartDeliveryNotice): Promise<void> {
    await this.bus.publish("device.restart-wakeup", { orgId, snapshotId, decisionId });
  }

  async announceRestartConfirmation({
    orgId,
    snapshotId,
    attempt,
  }: RestartConfirmNotice): Promise<void> {
    await this.bus.publish("device.restart-wakeup", { orgId, snapshotId, attempt });
  }

  /**
   * The `device-provider-off` job body (owed by the switch-off's transaction,
   * `oweHostServicesStopOfProvider`): tells every gateway replica, over the bus, that `provider`
   * was switched off in the org (every org without one); each closes the machines it holds of
   * that provider's devices where the provider is off (`DialInGateway.providerOff`). A publish
   * failure fails the job, so the queue retries it.
   */
  async announceProviderOff(data: DeviceProviderOffJobData): Promise<void> {
    const notice: DeviceProviderOffNotice = { provider: data.provider, orgId: data.orgId ?? null };
    await this.bus.publish(DEVICE_PROVIDER_OFF_TOPIC, notice);
  }

  /**
   * The `HOST_SERVICES_STOP_JOB` body: delivers the owed stops `data` narrows to
   * (`device_host_services.stop_owed_at`), each through the machine's provider.
   */
  async deliverOwedStops(
    data: HostServicesStopJobData,
    emergency?: ProviderEmergencyStop,
  ): Promise<void> {
    return stopOps.deliverOwedStopsJob(this.host(), data, emergency);
  }

  @Transactional()
  private async place(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
    started: { digest: string; startedAt: string | null } | null,
  ): Promise<void> {
    return placementOps.placeTx(this.host(), a, extension, service, placementId, started);
  }

  @Transactional()
  private async startRefusal(
    caller: DeviceAccessCaller,
    orgId: string,
    service: string,
  ): Promise<DeviceAccessError | null> {
    return placementOps.startRefusalTx(this.host(), caller, orgId, service);
  }

  @Transactional()
  private async oweStop(
    orgId: string,
    deviceId: string,
    extension: string,
    service: string,
    exact?: string,
  ): Promise<void> {
    return placementOps.oweStopTx(this.host(), orgId, deviceId, extension, service, exact);
  }

  @Transactional()
  private async unplace(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
  ): Promise<void> {
    return placementOps.unplaceTx(this.host(), a, extension, service, placementId);
  }

  @Transactional()
  private async unplaceUnstarted(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
  ): Promise<void> {
    return placementOps.unplaceUnstartedTx(this.host(), a, extension, service, placementId);
  }

  @Transactional()
  private async auditStart(
    caller: DeviceAccessCaller,
    a: Admitted,
    service: string,
    serviceId: string,
    digest: string,
    started: DeviceServiceStatus,
  ): Promise<void> {
    return placementOps.auditStartTx(this.host(), caller, a, service, serviceId, digest, started);
  }
}

/**
 * This module's request-borne owner authority: a host service call's live tool call scope, while its
 * handler runs. Its calls are pinned by `device-call-authority-callers.test.ts`; a job never calls
 * it (jobs pass `WORKER_AUTHORITY`).
 */
function hostCallAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
