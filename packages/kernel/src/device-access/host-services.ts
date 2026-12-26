import {
  type DeviceAccessCtx,
  DeviceAccessError,
  type DeviceConsentRefusalDetails,
  type DevicePersonScope,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  type DeviceToolScope,
  deviceServiceFilesDigest,
  deviceServiceId,
  type ExtensionContext,
  isDeviceOfflineError,
  isDeviceRequestNotSent,
  type Logger,
  type PersonalDeviceView,
  parseHostServiceStop,
  type SandboxHandle,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { DeviceAccess } from "../devices/access.js";
import { DevicesService } from "../devices/devices.service.js";
import { readEnrollment, serverAllows } from "../devices/owner-consent.js";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { grantCoversHostServiceLocked, instanceRevision } from "../extensions/revision-grants.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import {
  runOutsideTransaction,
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
  type DeviceCallAuthority,
  grantRotationAuthority,
  hostIntentAuthority,
  narrowEntryOf,
  WORKER_AUTHORITY,
} from "../sandbox/device-call-authority.js";
import { deviceHasOwner } from "../sandbox/device-owner.js";
import { nameOnlySpec } from "../sandbox/device-services.js";
import { baselineRules } from "../sandbox/operation-rules.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import type { ProviderEmergencyStop } from "../sandbox/provider-emergency-stop.js";
import { DeviceProviders, LOCAL_DEVICE_PROVIDER } from "../sandbox/providers.js";
import { type DeviceServiceMethods, SandboxService } from "../sandbox/sandbox.service.js";
import { assertServiceSpec } from "../sandbox/service-spec.js";
import { SandboxProviderUnreachableError } from "../sandbox/unreachable.js";
import type { SandboxUseContext } from "../sandbox/use-context.js";
import { mapSandboxError } from "../tools/builtins/sandbox/common.js";
import { callScopeOf, whileDeviceStarting } from "../tools/call-scope.js";
import { hostCall } from "../tools/host-call.js";
import type { DeviceAccessCaller } from "./device-access.service.js";
import { HostServiceGate, lockHostDevice } from "./host-gate.js";
import {
  HostIntents,
  type HostPlan,
  hostPlan,
  missing,
  restarting,
  unpack,
} from "./host-intents.js";
import type { PlacementKey } from "./host-placements.js";
import {
  DEVICE_PROVIDER_OFF_TOPIC,
  type DeviceProviderOffJobData,
  type DeviceProviderOffNotice,
  type HostServicesStopJobData,
  latestMark,
  markedHost,
  owedMarkMicros,
  oweHostServicesDelivery,
  stopHostTrees,
} from "./host-service-stop.js";
import { HOST_STOP_REOWE_AFTER_MS } from "./host-service-stop-sweep.js";
import { forgetHostStart, recordHostStart } from "./host-starts.js";
import { LocalAdmissions, localRequest } from "./local-admissions.js";
import { issuePersonHandle, personOf, revokePersonHandle } from "./person-handles.js";
import { HOST_SCOPE_TEXT } from "./scope-text.js";

/** The audit action of a host service start (local agents spec, call 4). */
export const HOST_SERVICE_STARTED_ACTION = "device.host_service.started";

/** What a tool call by anyone but the conversation's owner is refused with. */
export const HOST_NOT_OWNER_TEXT =
  "Host services only run for the conversation's owner, on their own personal device.";

/** The reported ceiling only restricts starts. A server decision is also required. */
export const HOST_CONSENT_DISABLED_TEXT =
  "Host services are disabled on this device. Ask its owner to review the local setting.";
export const HOST_CONSENT_GENERIC_TEXT = "Review this service in device settings.";
export function consentDetailsOf(e: unknown): DeviceConsentRefusalDetails | undefined {
  const reason = (e as { details?: { reason?: unknown } } | null)?.details?.reason;
  return reason === "disabled" || reason === "unreadable" ? { reason } : undefined;
}
export function hostConsentText(
  details: DeviceConsentRefusalDetails | undefined,
  _serviceId: string,
) {
  return details?.reason === "disabled" ? HOST_CONSENT_DISABLED_TEXT : HOST_CONSENT_GENERIC_TEXT;
}

/** What a scope the kernel did not issue is refused with (also the isolated child's text). */
export { HOST_SCOPE_TEXT };

/**
 * The holder of a person-scoped use of the device (a page action before any conversation): no
 * conversation holds it, and the use is silent (nothing it causes is marked seen).
 */
const PERSON_SCOPE_HOLDER = "device-owner";

/**
 * The budget of a person-scoped ensure or stop includes the relay round trip.
 *
 * Person handle contract: a person handle is checked once, at entry ({@link resolveAt}). A
 * person-scoped call then runs on its own `AbortSignal.timeout(PERSON_SCOPE_TIMEOUT_MS)`, and the
 * placement lock waits on that signal, independent of the page action or query handler's signal:
 * the handler may return (and its handle be revoked) while the start goes on, and the start still
 * records its placement and its audit row. A new call through a revoked handle is refused.
 *
 * A tool-scoped call runs on the tool call's signal (`ToolSpec.timeoutMs`, `tools.timeoutMs` by
 * default, 60 s): a tool that starts host services must declare `timeoutMs` of at least 120 s, or
 * a first start waiting on the owner's dialog is cut. Such a timeout falls inside
 * `whileDeviceStarting`, so the model gets the pipeline's "still starting" text (retry, and tell
 * the user when the tool's time limit is too short), never a bare timeout.
 */
const PERSON_SCOPE_TIMEOUT_MS = 120_000;
/** What a person-scoped request adds to its own `timeoutMs` (the device's round trip). */
const PERSON_REQUEST_SLACK_MS = 30_000;
/** The budget of one owed stop's delivery in {@link HostServiceAccess.deliverOwedStops}. */
const STOP_JOB_DEVICE_TIMEOUT_MS = 60_000;

/** The lifetime of a placement lock without renewal (renewed while held). */
const PLACEMENT_LOCK_TTL_MS = 30_000;
/**
 * How long a start, stop or delivery waits for another one of the same placement: past a start
 * that holds it for its whole budget ({@link PERSON_SCOPE_TIMEOUT_MS}, a 90 s dialog included).
 */
const PLACEMENT_LOCK_WAIT_MS = 150_000;

/** The lock of one placement (no `:`; `LockService` adds its prefix). */
const placementLockKey = (deviceId: string, extension: string, service: string): string =>
  `host-service-${deviceId}-${extension}-${service}`;

type HostAt = DeviceToolScope | DevicePersonScope;

/** The person, device and use a host service call was admitted for. */
interface Admitted {
  orgId: string;
  accountId: string;
  deviceId: string;
  use: SandboxUseContext;
  signal: AbortSignal;
  /** The tool call it came from, if any. */
  call: ToolCallContext | null;
  live: () => boolean;
  /** Whether the host gate is checked on the device before each provider call. */
  gate: boolean;
  digest?: string;
  validate?: () => Promise<void>;
  install?: PlacementKey;
}

/** Who and where a host service call is for, read from a scope the kernel issued. */
interface Resolved {
  invocation?: import("./person-handles.js").HostInvocation;
  orgId: string;
  accountId: string;
  deviceId: string;
  call: ToolCallContext | null;
  live: () => boolean;
  /** Whom the device calls act for; none refuses the call before the device is touched. */
  authority?: DeviceCallAuthority;
}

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
 * is audited {@link HOST_SERVICE_STARTED_ACTION}. Where a host service runs is state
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
    /** The delivery of a stop owed again after a start ({@link oweIfOff}). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The notice of a device provider switched off ({@link announceProviderOff}). */
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(HostIntents) private readonly intents: HostIntents,
    @Inject(LocalAdmissions) private readonly admissions: LocalAdmissions,
  ) {}

  private get db() {
    return this.kdb.db;
  }

  /**
   * Starts the host service on the person's machine, or finds it running on these files. A
   * service running other files (the extension was upgraded) is started again on the spec's
   * files, which needs the owner's consent to them again. The placement row is written before the
   * machine is asked to start anything, and the extension's enablement is read again after it,
   * so a switch-off that commits meanwhile either marks the row owed or refuses this start. A
   * start that made a new process writes one {@link HOST_SERVICE_STARTED_ACTION} audit row.
   */
  async ensure(
    caller: DeviceAccessCaller,
    at: HostAt,
    spec: DeviceServiceSpec,
    rotation?: string,
  ): Promise<DeviceServiceStatus> {
    spec = structuredClone(spec);
    const name = spec.name;
    await this.assertDeclared(caller, name);
    if (spec.host !== true)
      throw new DeviceAccessError(
        "host_not_declared",
        `The device service spec ${JSON.stringify(name)} is not a host service spec: set host: true.`,
      );
    if (spec.env !== undefined)
      throw new DeviceAccessError(
        "invalid_request",
        `The host service ${name} must not set env: a host service runs with the machine user's login environment.`,
      );
    const id = deviceServiceId(caller.extension, name);
    const providerSpec: DeviceServiceSpec = { ...spec, name: id };
    assertServiceSpec(providerSpec);
    const r = resolveAt(at, caller.extension);
    if (r.call !== null && callScopeOf(r.call)?.watch === true)
      throw new Error(
        `plugin ${caller.extension}: ctx.deviceAccess.ensureHostService is not allowed in a tool watcher; a watcher's requests only reach a running service`,
      );
    const start = async (): Promise<DeviceServiceStatus> => {
      const a = await this.admit(caller, r, { gate: true });
      a.digest = deviceServiceFilesDigest(spec.files);
      const digest = deviceServiceFilesDigest(spec.files);
      return this.withPlacement(a, caller.extension, name, async () => {
        if (rotation) {
          const denied = await this.startRefusal(caller, a.orgId, name);
          if (denied) throw denied;
        }
        const placement = await this.orderedHostWrite(a, () =>
          this.intents.prepare(
            a,
            hostPlan(caller, spec),
            !r.call && !rotation,
            rotation,
            r.invocation,
          ),
        );
        if (!placement) throw missing();
        if (placement === "rotating") throw restarting();
        a.validate = async () => {
          const current = await this.placement(
            {
              orgId: a.orgId,
              deviceId: a.deviceId,
              extension: caller.extension,
              service: name,
            },
            true,
          );
          const enrollment = await readEnrollment(this.db, a);
          if (
            !current ||
            !enrollment ||
            current.account_id !== a.accountId ||
            current.machine_id !== enrollment.machineId ||
            current.epoch !== enrollment.ceiling.epoch ||
            current.placement_id !== placement.placementId ||
            current.digest !== digest ||
            !(placement.sealed
              ? current.status === "sealed"
              : ["installing", "ready"].includes(current.status))
          )
            throw restarting();
          if (a.install) await this.requireIntent(a, caller.extension, name, placement.placementId);
        };
        const { network } = await this.sandbox.devicePolicy({
          orgId: a.orgId,
          deviceId: a.deviceId,
        });
        const found = await this.onDevice(caller, name, a, (h, p, sig) =>
          ensureOf(p)(
            h,
            nameOnlySpec(id),
            { rules: baselineRules(p.declarations, network), ifRunning: true },
            sig,
          ),
        );
        // Owed stops run through exact retirement. An ensure cannot settle earlier debt.
        const owed = await this.owedMark(a, caller.extension, name);
        if (placement.sealed) {
          const tracked = await this.db
            .selectFrom("device_host_services")
            .select("placement_id")
            .where("org_id", "=", a.orgId)
            .where("device_id", "=", a.deviceId)
            .where("placement_id", "=", placement.placementId)
            .where("digest", "=", digest)
            .where("stop_owed_at", "is", null)
            .executeTakeFirst();
          if (
            !tracked ||
            owed !== null ||
            found.state !== "running" ||
            found.filesDigest !== digest
          )
            throw restarting();
          return { ...found, name };
        }
        if (owed !== null) throw restarting();
        // intent first: the row exists before the machine is asked to start anything, so a
        // switch-off, revocation or promotion committing from here on marks it owed; one
        // committed before is seen below
        await this.orderedHostWrite(a, () =>
          this.place(a, caller.extension, name, placement.placementId, null),
        );
        const refused = await this.startRefusal(caller, a.orgId, name);
        if (refused !== null) {
          // nothing ran: no row; a service running on other files: its stop is owed
          if (found.state !== "running")
            await this.orderedHostWrite(a, () =>
              this.unplace(a, caller.extension, name, placement.placementId),
            );
          else await this.oweStop(a.orgId, a.deviceId, caller.extension, name);
          throw refused;
        }
        a.install = {
          orgId: a.orgId,
          deviceId: a.deviceId,
          extension: caller.extension,
          service: name,
          placementId: placement.placementId,
        };
        const started = await this.onDevice(caller, name, a, (h, p, sig) =>
          ensureOf(p)(
            h,
            providerSpec,
            {
              rules: baselineRules(p.declarations, network),
              placement: { placementId: placement.placementId, generation: placement.generation },
            },
            sig,
          ),
        ).catch(async (e: unknown) => {
          // The owner denied this start on the machine: nothing runs for this placement, so the
          // row written as its intent goes (a row of a service already running stays)
          if (e instanceof DeviceAccessError && e.code === "host_consent_missing")
            await this.orderedHostWrite(a, () =>
              this.unplaceUnstarted(a, caller.extension, name, placement.placementId),
            );
          throw e;
        });
        if (started.state === "running" && started.filesDigest === digest) {
          await this.orderedHostWrite(a, () =>
            this.place(a, caller.extension, name, placement.placementId, {
              digest,
              startedAt: started.startedAt,
            }),
          );
          if (started.startedAt !== found.startedAt)
            await this.auditStart(caller, a, name, id, digest, started);
        }
        // switched off or revoked while the machine started it: the stop is owed again
        await this.oweIfOff(caller, a, name);
        return { ...started, name };
      });
    };
    return r.call !== null ? whileDeviceStarting(r.call, start) : start();
  }

  /** Each tool write opens its own run-fenced transaction. Lock the chosen
   * device and its authority before the fence locks any conversation rows. */
  private orderedHostWrite<T>(a: Admitted, write: () => Promise<T>): Promise<T> {
    return a.call
      ? withTransactionFencePrelude(() => lockHostDevice(this.db, this.authority, a), write)
      : write();
  }

  /** Commit the possible-send fence before any non-probe provider call. */
  @Transactional({ propagation: "requires_new" })
  private async beginInstall(k: PlacementKey) {
    await lockHostDevice(this.db, this.authority, k);
    const p = await this.placement(k, true);
    if (!p || p.placement_id !== k.placementId) throw restarting();
    // Advance even on retries so an overlapping send invalidates a first-attempt rollback.
    const row = await this.db
      .updateTable("device_service_placements")
      .set({
        install_dispatched_at: sql<Date>`greatest(clock_timestamp(),install_dispatched_at+interval '1 microsecond')`,
      })
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .where("extension", "=", k.extension)
      .where("service", "=", k.service)
      .where("status", "in", ["installing", "ready"])
      .returning(sql<string>`install_dispatched_at::text`.as("attempt"))
      .executeTakeFirst();
    if (!row) throw restarting();
    if (p.install_dispatched_at === null && p.status === "installing")
      return { attempt: row.attempt, generation: p.generation };
  }

  /** A final gate refusal proves only this attempt was never handed to the provider. */
  @Transactional({ propagation: "requires_new" })
  private async skipFirstInstall(k: PlacementKey, first: { attempt: string; generation: number }) {
    await lockHostDevice(this.db, this.authority, k);
    await this.db
      .updateTable("device_service_placements")
      .set({ install_dispatched_at: null })
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("extension", "=", k.extension)
      .where("service", "=", k.service)
      .where("placement_id", "=", k.placementId)
      .where("generation", "=", first.generation)
      .where("status", "in", ["installing", "sealed", "retiring"])
      .where("install_dispatched_at", "=", sql<Date>`${first.attempt}::timestamptz`)
      .execute();
  }
  async retryHostIntent({ orgId, intentId }: { orgId: string; intentId: string }) {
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
  private placement(k: Omit<PlacementKey, "placementId">, lock = false) {
    return this.db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("extension", "=", k.extension)
      .where("service", "=", k.service)
      .$if(lock, (q) => q.forUpdate())
      .executeTakeFirst();
  }
  @Transactional()
  private async changeStatus(k: PlacementKey, status: "retired" | "retiring") {
    await lockHostDevice(this.db, this.authority, k);
    const exact = await this.db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .where("extension", "=", k.extension)
      .where("service", "=", k.service)
      .forUpdate()
      .executeTakeFirst();
    if (!exact) return false;
    const pending = await this.db
      .selectFrom("device_work_bindings")
      .select("id")
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .where("status", "!=", "stopped")
      .executeTakeFirst();
    if (pending) return false;
    const row = await this.db
      .updateTable("device_service_placements")
      .set({ status, updated_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", k.orgId)
      .where("placement_id", "=", k.placementId)
      .where("status", "in", status === "retired" ? ["retiring"] : ["sealed", "retiring"])
      .returning("generation")
      .executeTakeFirst();
    return !!row;
  }
  async rotate(k: PlacementKey, replace: boolean) {
    const p = await this.placement(k);
    if (!p) return false;
    const resuming = p.rotation_from === k.placementId && p.status === "installing";
    if (p.placement_id !== k.placementId && !resuming) return p.status === "ready";
    if (!replace && resuming) return true;
    const plan = (replace ? (p.next_spec ?? p.spec) : p.spec) as HostPlan;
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
    if (p.status === "retired") return true;
    return await this.locks.run(
      placementLockKey(k.deviceId, k.extension, k.service),
      { ttlMs: PLACEMENT_LOCK_TTL_MS, waitMs: PLACEMENT_LOCK_WAIT_MS },
      async () => {
        if (!(await this.changeStatus(k, "retiring"))) return false;
        // the retirement is the kernel's own stop: the worker's, on the allowlist
        await this.stopExact(k, useOf(k.orgId, p.account_id, k.deviceId, null, WORKER_AUTHORITY));
        return this.changeStatus(k, "retired");
      },
    );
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
    req = { ...req };
    req.body = Uint8Array.from(req.body);
    await this.assertDeclared(caller, req.service);
    const id = deviceServiceId(caller.extension, req.service);
    const r = resolveAt(at, caller.extension);
    // a live call always carries the scope the kernel attached (resolveAt checked it)
    const scope = r.call !== null ? callScopeOf(r.call) : null;
    const ifRunning = req.ifRunning === true || scope?.watch === true;
    const a = await this.admit(caller, r, {
      gate: true,
      timeoutMs: req.timeoutMs + PERSON_REQUEST_SLACK_MS,
    });
    const placement = await this.placement({
      orgId: a.orgId,
      deviceId: a.deviceId,
      service: req.service,
      extension: caller.extension,
    });
    if (!placement) throw missing();
    if (placement.status !== "ready" && placement.status !== "sealed") throw restarting();
    a.digest = placement.digest;
    const refusal = await this.startRefusal(caller, a.orgId, req.service);
    if (refusal) throw refusal;
    const invocation = r.invocation;
    // A stop has no ensure authority, including name-only probes. Keep both calls
    // gated and recheck placement, consent and policy between status and dispatch.
    if (invocation?.call === "stop") {
      const body = localRequest(req.body);
      if (
        body.op !== "stop" ||
        body.conversationId !== invocation.conversationId ||
        id !== "local-agents.agents"
      )
        throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
      const guarded = <T>(send: () => Promise<T>) =>
        this.gate.admit(
          a,
          id,
          placement.digest,
          () => {
            if (!a.live()) throw restarting();
            return send();
          },
          () => this.admissions.validate(a, id, placement.placement_id),
          async () => {
            const denied = await this.startRefusal(caller, a.orgId, req.service);
            if (denied) throw denied;
          },
        );
      const response = await this.sandbox.withTargetStop(
        a.use,
        body.conversationId,
        req.timeoutMs,
        async (instanceId, running, stop) => {
          await this.admissions.prepare(
            a,
            id,
            placement.placement_id,
            instanceId,
            req.body,
            invocation,
          );
          if (!(await guarded(running)) || (await invocation.stopFinished?.())) return;
          return guarded(stop);
        },
        a.signal,
      );
      if (!response)
        throw new DeviceAccessError(
          "not_running",
          "The host service is not running; nothing was started.",
        );
      return response;
    }
    const { network } = await this.sandbox.devicePolicy({ orgId: a.orgId, deviceId: a.deviceId });
    if (ifRunning) {
      const st = await this.onDevice(caller, req.service, a, (h, p, sig) =>
        ensureOf(p)(
          h,
          nameOnlySpec(id),
          { rules: baselineRules(p.declarations, network), ifRunning: true },
          sig,
        ),
      );
      if (st.state !== "running")
        throw new DeviceAccessError(
          "not_running",
          `The host service ${req.service} is not running; nothing was started.`,
        );
    }
    // from here the service may act: a timeout of this call never says nothing was sent
    if (scope !== null) scope.reached = true;
    return this.sandbox.withDeviceServices(
      a.use,
      requireHostServices,
      async (h, p, sig) => {
        const prepared = await this.admissions.prepare(
          a,
          id,
          placement.placement_id,
          h.id,
          req.body,
          invocation,
        );
        let raw: Uint8Array;
        let invoked = false;
        try {
          const request = p.serviceRequest;
          if (!request)
            throw new DeviceAccessError("capability_missing", "Service requests are unavailable.");
          raw = await this.gate.admit(
            a,
            id,
            placement.digest,
            () => {
              if (invoked || !a.live()) throw restarting();
              invoked = true;
              return request(h, id, req.body, {
                timeoutMs: req.timeoutMs,
                signal: sig,
                ...(prepared && { admission: prepared.admission }),
              });
            },
            () => this.admissions.validate(a, id, placement.placement_id, prepared),
            async () => {
              const denied = await this.startRefusal(caller, a.orgId, req.service);
              if (denied) throw denied;
            },
          );
        } catch (e) {
          if (prepared)
            await this.admissions.finish(
              prepared,
              undefined,
              !invoked ||
                (prepared.admission.action.kind === "answer" && isDeviceRequestNotSent(e)),
            );
          throw e;
        }
        if (prepared) await this.admissions.finish(prepared, raw);
        return raw;
      },
      a.signal,
    );
  }

  /**
   * Stops the host service on the person's machine; a service that is not running is no error.
   * No gate: a stop is always admitted for the person's own device. The placement row goes once
   * the machine confirmed the stop.
   */
  async stop(caller: DeviceAccessCaller, at: HostAt, service: string): Promise<void> {
    await this.assertDeclared(caller, service);
    const a = await this.admit(caller, resolveAt(at, caller.extension), { gate: false });
    if (a.call || !a.live()) throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
    const key = { orgId: a.orgId, deviceId: a.deviceId, extension: caller.extension, service };
    const original = await this.placement(key);
    if (!original || original.status === "stopped") return;
    await this.withPlacement(a, caller.extension, service, async () => {
      if (!a.live()) throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
      await this.oweStop(a.orgId, a.deviceId, caller.extension, service, original.placement_id);
      await this.stopExact({ ...key, placementId: original.placement_id }, a.use);
    });
  }

  /** Both the send and acknowledgment are fenced against settlement and replacement. */
  @Transactional()
  private async stopOrigin(
    k: PlacementKey,
    ack?: { machineId: string; mark: string | null; epoch: string; accountId: string },
    owed?: string,
    active?: () => void,
  ) {
    await lockHostDevice(this.db, this.authority, k);
    // An echoed machine ID cannot settle detached work. Require the placement's
    // original enrollment to remain active under the same locks on send and reply.
    const p = await this.db
      .selectFrom("device_service_placements as p")
      .innerJoin("device_machines as m", (j) =>
        j
          .onRef("m.org_id", "=", "p.org_id")
          .onRef("m.device_id", "=", "p.device_id")
          .onRef("m.account_id", "=", "p.account_id")
          .onRef("m.id", "=", "p.machine_id"),
      )
      .select(["p.machine_id", "p.status", "p.install_dispatched_at", "p.epoch", "p.account_id"])
      .select(sql<string>`m.consent->>'epoch'`.as("live_epoch"))
      .where("p.org_id", "=", k.orgId)
      .where("p.device_id", "=", k.deviceId)
      .where("p.extension", "=", k.extension)
      .where("p.service", "=", k.service)
      .where("p.placement_id", "=", k.placementId)
      .where("m.revoked_at", "is", null)
      .forUpdate("p")
      .executeTakeFirst();
    if (
      !p ||
      // Dispatched work belongs to its original enrollment even when consent revisions advance.
      ((active || p.install_dispatched_at !== null) && p.live_epoch !== p.epoch) ||
      (ack &&
        (ack.machineId !== p.machine_id || ack.epoch !== p.epoch || ack.accountId !== p.account_id))
    )
      throw restarting();
    const pending = await this.db
      .selectFrom("device_work_bindings")
      .select("id")
      .where("org_id", "=", k.orgId)
      .where("placement_id", "=", k.placementId)
      .where("status", "!=", "stopped")
      .executeTakeFirst();
    if (pending) throw restarting();
    const row = await this.db
      .selectFrom("device_host_services")
      .select(["placement_id", owedMarkMicros.as("mark")])
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("extension", "=", k.extension)
      .where("service", "=", k.service)
      .forUpdate()
      .executeTakeFirst();
    if (row && row.placement_id !== k.placementId) throw restarting();
    const mark = row?.mark ?? null;
    if (owed !== undefined && owed !== mark)
      return {
        machineId: p.machine_id,
        epoch: p.epoch,
        accountId: p.account_id,
        mark,
        unsent: false,
      };
    const unsent = p.install_dispatched_at === null;
    if (ack && ack.mark !== mark) throw restarting();
    if ((ack || unsent) && row) {
      await this.db
        .deleteFrom("device_host_services")
        .where("org_id", "=", k.orgId)
        .where("device_id", "=", k.deviceId)
        .where("placement_id", "=", k.placementId)
        .execute();
      await forgetHostStart(this.db, k);
    }
    if ((ack || unsent) && (mark !== null || p.status === "ready" || p.status === "installing")) {
      // Ordinary stops do not authorize automatic replacement. Keep the generation fence.
      await this.db
        .updateTable("device_service_placements")
        .set({ status: "stopped", rotation_from: null, updated_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", k.orgId)
        .where("placement_id", "=", k.placementId)
        .execute();
    }
    active?.();
    return { machineId: p.machine_id, epoch: p.epoch, accountId: p.account_id, mark, unsent };
  }
  private async stopExact(
    k: PlacementKey,
    use: SandboxUseContext,
    owed?: string,
    emergency?: ProviderEmergencyStop,
  ) {
    if (emergency && owed && (await emergency.e2bHost(k, owed))) return;
    const origin = await this.stopOrigin(k, undefined, owed);
    if (origin.unsent || (owed !== undefined && origin.mark !== owed)) return;
    const expected = {
      service: deviceServiceId(k.extension, k.service),
      machineId: origin.machineId,
      placementId: k.placementId,
    };
    const normal = async (signal: AbortSignal) => {
      if (await this.sandbox.stopSuspendedLocalHost(use, expected, signal)) return;
      await this.sandbox.withDeviceServices(
        use,
        requireHostServices,
        async (h, p, sig) => {
          if (!p.stopHostService) throw restarting();
          parseHostServiceStop(await p.stopHostService(h, { ...expected }, sig), expected);
        },
        signal,
      );
    };

    if (emergency && owed) {
      const startedAt = performance.now();
      const device = await this.db
        .selectFrom("devices")
        .select(["provider", sql<Date>`clock_timestamp()`.as("sampled_at")])
        .where("org_id", "=", k.orgId)
        .where("id", "=", k.deviceId)
        .where("owner_account_id", "=", origin.accountId)
        .executeTakeFirstOrThrow();
      if (device.provider === LOCAL_DEVICE_PROVIDER) {
        const clock = {
          startedAt,
          sampled_at: device.sampled_at,
          stop_owed_at: new Date(Number(BigInt(owed) / 1000n)),
        };
        if (
          !this.providers.forDevice(device.provider) ||
          !(await emergency.control(clock, normal))
        ) {
          await emergency.local(
            clock,
            `host-${k.placementId}-${owed}`,
            async () => {
              const live = await this.stopOrigin(k, undefined, owed);
              if (
                live.unsent ||
                live.mark !== owed ||
                live.epoch !== origin.epoch ||
                live.accountId !== origin.accountId ||
                live.machineId !== origin.machineId
              )
                throw restarting();
              return {
                orgId: k.orgId,
                deviceId: k.deviceId,
                accountId: live.accountId,
                machineId: live.machineId,
                epoch: live.epoch,
                obligation: { kind: "stopHostService", ...expected },
              };
            },
            async (active) => {
              active();
              await this.stopOrigin(k, origin, undefined, active);
            },
          );
          return;
        }
      } else await normal(AbortSignal.timeout(STOP_JOB_DEVICE_TIMEOUT_MS));
    } else await normal(AbortSignal.timeout(STOP_JOB_DEVICE_TIMEOUT_MS));
    await this.stopOrigin(k, origin);
  }

  /**
   * The person's personal devices in the org, with what a host service needs on each: the machine
   * is connected (`online`), and its owner's host services switch as the machine last reported it
   * (a boolean, or null before the machine reported its ceiling or for a
   * device without an owner, which runs no host services). An admission reads the consent again
   * inside the device's use.
   */
  async personalDevices(
    caller: DeviceAccessCaller,
    args: { orgId: string; accountId: string },
  ): Promise<PersonalDeviceView[]> {
    await this.assertEnabled(caller, args.orgId);
    if (!(await this.isMember(args.orgId, args.accountId))) return [];
    const { items } = await this.devices.list(args.orgId, args.accountId);
    return Promise.all(
      items.map(async (d) => ({
        deviceId: d.id,
        name: d.name ?? "Personal",
        online: d.online === true,
        lastSeenAt: d.machine?.lastSeenAt ?? null,
        restartingHostServices: (
          await this.db
            .selectFrom("device_service_placements")
            .select(["service", "generation", "status"])
            .where("org_id", "=", args.orgId)
            .where("device_id", "=", d.id)
            .where("extension", "=", caller.extension)
            .where("status", "in", ["sealed", "retiring", "retired", "installing"])
            .execute()
        )
          .filter(
            (r) =>
              (r.status !== "installing" || r.generation > 1) &&
              caller.hostServices?.includes(r.service),
          )
          .map((r) => r.service),
        // Only this extension's declared host services, on this person's own device
        hostServiceStarts: (
          await this.db
            .selectFrom("device_host_service_starts as s")
            // Bind to the recorded start, never the current caller or a pending replacement.
            // Read only the revision metadata, not the service files in the placement spec.
            .leftJoin("device_service_placements as p", (j) =>
              j
                .onRef("p.placement_id", "=", "s.placement_id")
                .onRef("p.org_id", "=", "s.org_id")
                .onRef("p.device_id", "=", "s.device_id")
                .onRef("p.extension", "=", "s.extension")
                .onRef("p.service", "=", "s.service")
                .on("s.state", "=", "running"),
            )
            .leftJoin("extension_packages as pkg", (j) =>
              j
                .onRef("pkg.name", "=", "s.extension")
                .on("pkg.sha256", "=", sql<string>`p.spec #>> '{caller,sha256}'`),
            )
            .select([
              "s.service",
              "s.state",
              "s.at",
              sql<string | null>`coalesce(p.spec #>> '{caller,revision,version}',pkg.version)`.as(
                "version",
              ),
            ])
            .where("s.org_id", "=", args.orgId)
            .where("s.device_id", "=", d.id)
            .where("s.extension", "=", caller.extension)
            .orderBy("s.service")
            .execute()
        )
          .filter((r) => caller.hostServices?.includes(r.service))
          .map((r) => ({
            service: r.service,
            state: r.state,
            at: r.at.toISOString(),
            version: r.version,
          })),
        hostServices: deviceHasOwner(
          d.provider === null
            ? undefined
            : this.providers.forDevice(
                typeof d.provider === "string" ? d.provider : (d.provider as { id: string }).id,
              ),
        )
          ? await this.consentForDisplay(args.orgId, d.id)
          : null,
      })),
    );
  }

  /**
   * The machine's reported host services switch for display: null when none is stored, or when
   * the stored consent cannot be read (an admission refuses then: the gate fails closed).
   */
  private async consentForDisplay(orgId: string, deviceId: string): Promise<boolean | null> {
    try {
      return await this.gate.consent(orgId, deviceId);
    } catch (err) {
      this.log.warn("a device's stored consent cannot be read", { orgId, deviceId, err });
      return null;
    }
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
   * The {@link HOST_SERVICES_STOP_JOB} body: delivers the owed stops `data` narrows to
   * (`device_host_services.stop_owed_at`), each through the machine's provider; a confirmed stop
   * deletes the row. A machine that is away (offline, its provider off or unavailable) keeps its
   * rows owed: its next connect owes the delivery again. A provider that cannot run device
   * services (`capability_missing`) keeps them owed without a retry. Any other failure fails the
   * job after the others were tried, so the queue retries it; the rows stay owed either way, and
   * the sweep (`HostServiceStopSweepJob`) owes them again while the machine stays connected.
   *
   * Deleted and fenced machines retain debt until authenticated settlement.
   */
  async deliverOwedStops(
    data: HostServicesStopJobData,
    emergency?: ProviderEmergencyStop,
  ): Promise<void> {
    let q = this.db
      .selectFrom("device_host_services as h")
      .innerJoin("devices as d", (j) =>
        j.onRef("d.id", "=", "h.device_id").onRef("d.org_id", "=", "h.org_id"),
      )
      .select([
        "h.org_id",
        "h.placement_id",
        owedMarkMicros.as("mark"),
        sql<boolean>`h.stop_owed_at > clock_timestamp() - ${HOST_STOP_REOWE_AFTER_MS} * interval '1 millisecond'`.as(
          "recent",
        ),
        "h.device_id",
        "h.extension",
        "h.service",
        "d.owner_account_id",
        "d.deleted_at",
      ])
      .where("h.stop_owed_at", "is not", null);
    if (data.extension !== undefined) q = q.where("h.extension", "=", data.extension);
    if (data.orgId !== undefined) q = q.where("h.org_id", "=", data.orgId);
    if (data.deviceId !== undefined) q = q.where("h.device_id", "=", data.deviceId);
    // every org when the extension was disabled on the deployment (no orgId): the job then runs
    // as the platform (runJob) and delivers each stop in its own org below
    const rows = await q.execute();
    const failed: unknown[] = [];
    for (const r of rows) {
      if (r.deleted_at !== null) continue;
      if (r.owner_account_id === null) continue;
      // an owed stop is the kernel's own work: the worker's, never the owner's
      const use = useOf(r.org_id, r.owner_account_id, r.device_id, null, WORKER_AUTHORITY);
      let err: unknown;
      try {
        // each stop in its device's org (a deployment-wide job reads every org's owed stops)
        err = await withOrgScope(r.org_id, () =>
          this.locks.run(
            placementLockKey(r.device_id, r.extension, r.service),
            { ttlMs: PLACEMENT_LOCK_TTL_MS, waitMs: PLACEMENT_LOCK_WAIT_MS },
            () => this.deliverOne(r, use, emergency),
          ),
        );
      } catch (e) {
        // a placement busy past the wait (a long start) stays owed; the others go on
        err = e;
      }
      if (err !== null) failed.push(err);
    }
    if (failed.length > 0)
      throw new Error(`${failed.length} owed host service stop(s) failed; retried by the queue`, {
        cause: failed[0],
      });
  }

  /**
   * One owed stop, under its placement lock: read again (an ensure may have delivered it), sent,
   * and the row deleted once the machine confirmed it. Null when delivered or kept owed for an
   * away machine; the error otherwise.
   */
  private async deliverOne(
    r: {
      org_id: string;
      device_id: string;
      extension: string;
      service: string;
      placement_id: string | null;
      mark: string;
      recent: boolean;
    },
    use: SandboxUseContext,
    emergency?: ProviderEmergencyStop,
  ): Promise<unknown> {
    if (!r.placement_id) return null;
    try {
      await this.stopExact(
        {
          orgId: r.org_id,
          deviceId: r.device_id,
          extension: r.extension,
          service: r.service,
          placementId: r.placement_id,
        },
        use,
        r.mark,
        emergency,
      );
    } catch (err) {
      // away: the stop stays owed, delivered on the machine's next connect
      if (
        isDeviceOfflineError(err) ||
        err instanceof SandboxProviderUnreachableError ||
        (err instanceof ApiError &&
          (err.code === "device.unavailable" || err.code === "sandbox.unavailable"))
      ) {
        this.log.info("host service stop stays owed until the machine is back", {
          extension: r.extension,
          orgId: r.org_id,
          deviceId: r.device_id,
          service: r.service,
        });
        return null;
      }
      // a provider that cannot run device services never will: no retry, the stop stays owed.
      // Said once per mark: the sweep owes the delivery again every window while the machine
      // stays connected, and those deliveries log at debug only
      if (isProviderRefusal(err, "capability_missing")) {
        const fields = {
          extension: r.extension,
          orgId: r.org_id,
          deviceId: r.device_id,
          service: r.service,
        };
        const msg = "host service stop stays owed: the device's provider cannot stop it";
        if (r.recent) this.log.warn(msg, fields);
        else this.log.debug(msg, fields);
        return null;
      }
      this.log.warn("owed host service stop not delivered", {
        extension: r.extension,
        orgId: r.org_id,
        deviceId: r.device_id,
        service: r.service,
        err,
      });
      return err;
    }
    return null;
  }

  private async requireIntent(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
  ) {
    const intent = await this.db
      .selectFrom("device_host_services")
      .select("placement_id")
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .where("stop_owed_at", "is", null)
      .forShare()
      .executeTakeFirst();
    if (intent?.placement_id !== placementId) throw restarting();
  }

  /**
   * Records the placement of the service on the admitted device: `null` writes the intent (the row
   * as it is, or a new one with no start yet), a start its digest and time. It never touches an
   * owed stop: only a confirmed stop clears that ({@link stopExact}, {@link deliverOwedStops}).
   * Its own transaction, under the placement lock taken outside it.
   */
  @Transactional()
  private async place(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
    started: { digest: string; startedAt: string | null } | null,
  ): Promise<void> {
    await lockHostDevice(this.db, this.authority, a);
    const p = await this.placement(
      { orgId: a.orgId, deviceId: a.deviceId, extension, service },
      true,
    );
    const enrollment = await readEnrollment(this.db, a);
    if (
      !p ||
      p.placement_id !== placementId ||
      p.account_id !== a.accountId ||
      (p.status !== "installing" && p.status !== "ready") ||
      p.digest !== a.digest ||
      !enrollment ||
      enrollment.machineId !== p.machine_id ||
      enrollment.ceiling.epoch !== p.epoch ||
      !(await serverAllows(this.db, a, "service", deviceServiceId(extension, service), p.digest))
    )
      throw restarting();
    if (!started) {
      await this.db
        .insertInto("device_host_services")
        .values({
          org_id: a.orgId,
          device_id: a.deviceId,
          extension,
          service,
          placement_id: placementId,
          digest: null,
          started_at: null,
        })
        .onConflict((oc) => oc.columns(["device_id", "extension", "service"]).doNothing())
        .execute();
      await this.requireIntent(a, extension, service, placementId);
      // The machine is asked next and may ask its owner: this start is waiting
      await recordHostStart(
        this.db,
        { orgId: a.orgId, deviceId: a.deviceId, extension, service },
        placementId,
        "waiting",
      );
      return;
    }
    // Completion may only update an existing live intent. Detachment retains
    // the old placement ID as a generation fence, never as authority to insert.
    const startedAt =
      started.startedAt != null && !Number.isNaN(Date.parse(started.startedAt))
        ? new Date(started.startedAt)
        : null;
    const updated = await this.db
      .updateTable("device_host_services")
      .set({ digest: started.digest, started_at: startedAt })
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .where("placement_id", "=", placementId)
      .where("stop_owed_at", "is", null)
      .returning("placement_id")
      .executeTakeFirst();
    if (!updated) throw restarting();
    await recordHostStart(
      this.db,
      { orgId: a.orgId, deviceId: a.deviceId, extension, service },
      placementId,
      "running",
    );
    if (p.status === "installing")
      await this.db
        .updateTable("device_service_placements")
        .set({ status: "ready", rotation_from: null, updated_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", a.orgId)
        .where("placement_id", "=", placementId)
        .where("status", "=", "installing")
        .executeTakeFirstOrThrow();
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

  /** The owed stop mark of the placement, or null. */
  private async owedMark(a: Admitted, extension: string, service: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom("device_host_services")
      .select("stop_owed_at")
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .executeTakeFirst();
    return row?.stop_owed_at ?? null;
  }

  /**
   * Why a host service of `caller` may not start or keep running now, or null. In a short
   * transaction of its own:
   * - the extension is on in the org and on the deployment, read with `FOR SHARE` on the org row
   *   and the `extension_installs` row: an org switch-off locks the org and a deployment
   *   switch-off or a promotion updates the install before it marks placements owed, so one still
   *   open waits this read out and is then seen (never a stale answer while its placement UPDATE
   *   missed a row inserted meanwhile);
   * - the calling revision's live grant covers the host key and both required realms,
   *   read with its grant row `FOR SHARE` (a revocation still open is waited out and seen);
   * - when the install's approved revision is another one (a draining instance of an older
   *   revision, a promotion committed meanwhile), its grant covers the service too: a promotion to a
   *   revision that drops the service owes the stops of the rows it saw, and a start after it
   *   is refused here.
   * An instance with no revision record is governed by no grant (only the switches apply).
   * Called with the placement lock held, never the other way round.
   */
  @Transactional()
  private async startRefusal(
    caller: DeviceAccessCaller,
    orgId: string,
    service: string,
  ): Promise<DeviceAccessError | null> {
    await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .forShare()
      .executeTakeFirst();
    // deployment-wide: the extension's install record (none for a config-declared extension)
    const install = await this.db
      .selectFrom("extension_installs")
      .select(["desired_state", "approved_version", "approved_sha512"])
      .where("name", "=", caller.extension)
      .forShare()
      .executeTakeFirst();
    if (install !== undefined && install.desired_state !== "enabled")
      return notEnabled(caller.extension);
    if (!(await isExtensionEnabled(this.db, orgId, caller.extension)))
      return notEnabled(caller.extension);
    const own = await instanceRevision(this.db, caller.extension, {
      ...(caller.sha256 !== undefined && { sha256: caller.sha256 }),
      ...(caller.revision !== undefined && { revision: caller.revision }),
    });
    if (own === undefined) return null;
    if (own === null || !(await grantCoversHostServiceLocked(this.db, own, service)))
      return hostKeyRevoked(caller.extension, service);
    const approved =
      install?.approved_version != null && install.approved_sha512 != null
        ? {
            plugin: caller.extension,
            version: install.approved_version,
            sha512: install.approved_sha512,
          }
        : undefined;
    if (
      approved !== undefined &&
      (approved.version !== own.version || approved.sha512 !== own.sha512) &&
      // the same test as the stops owed on grant changes (#2278 M1)
      !(await grantCoversHostServiceLocked(this.db, approved, service))
    )
      return hostKeyDropped(caller.extension, service);
    return null;
  }

  /**
   * After a start or a found running service: when it may not run now ({@link startRefusal}: the
   * extension switched off, the host key revoked, or a promotion dropped it while the machine
   * worked), the placement is marked owed and its delivery owed, so the stop is never lost.
   */
  private async oweIfOff(caller: DeviceAccessCaller, a: Admitted, service: string): Promise<void> {
    if ((await this.startRefusal(caller, a.orgId, service)) === null) return;
    await this.oweStop(a.orgId, a.deviceId, caller.extension, service);
  }

  @Transactional()
  private async oweStop(
    orgId: string,
    deviceId: string,
    extension: string,
    service: string,
    exact?: string,
  ): Promise<void> {
    const rows = await this.db
      .updateTable("device_host_services")
      .set({ stop_owed_at: sql<Date>`now()` as unknown as Date })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .$if(!!exact, (q) => q.where("placement_id", "=", exact ?? ""))
      .returning(markedHost)
      .execute();
    await stopHostTrees(this.db, this.outbox, rows);
    const mark = latestMark(rows);
    if (mark !== null)
      await oweHostServicesDelivery(this.outbox, { orgId, deviceId, extension }, mark);
  }

  /** Deletes the placement (a confirmed stop, or a start refused before anything ran). */
  @Transactional()
  private async unplace(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
  ): Promise<void> {
    await lockHostDevice(this.db, this.authority, a);
    const deleted = await this.db
      .deleteFrom("device_host_services")
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .where("placement_id", "=", placementId)
      .where("stop_owed_at", "is", null)
      .executeTakeFirst();
    if (deleted.numDeletedRows > 0n)
      await forgetHostStart(this.db, { orgId: a.orgId, deviceId: a.deviceId, extension, service });
  }

  /**
   * Removes the intent row of a start the owner denied: only this placement's row with no start
   * recorded and no stop owed (a running service's row, or one whose stop is owed, stays).
   */
  @Transactional()
  private async unplaceUnstarted(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
  ): Promise<void> {
    await lockHostDevice(this.db, this.authority, a);
    await this.db
      .deleteFrom("device_host_services")
      .where("org_id", "=", a.orgId)
      .where("device_id", "=", a.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", service)
      .where("placement_id", "=", placementId)
      .where("digest", "is", null)
      .where("started_at", "is", null)
      .where("stop_owed_at", "is", null)
      .execute();
    await recordHostStart(
      this.db,
      { orgId: a.orgId, deviceId: a.deviceId, extension, service },
      placementId,
      "denied",
    );
  }

  /**
   * Admits a call (steps 2 to 5 of the class comment; step 1 is the caller's): the person, the
   * device and the use the call works on.
   */
  private async admit(
    caller: DeviceAccessCaller,
    r: Resolved,
    opts: { gate: boolean; timeoutMs?: number },
  ): Promise<Admitted> {
    await this.assertEnabled(caller, r.orgId);
    const call = r.call;
    if (call !== null) {
      // the trigger account acts only when it is the conversation's owner (group threads,
      // another member's message): never for the owner by anyone else's word
      const original = hostCall(call, caller.extension);
      if (!original || original.accountId !== original.ownerAccountId)
        throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
      const root = original.rootConversationId;
      const conv = await this.db
        .selectFrom("conversations")
        .select(["account_id"])
        .where("id", "=", root)
        .where("org_id", "=", r.orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (conv === undefined)
        throw new DeviceAccessError("no_device", "The conversation does not exist.");
      // the owner of the conversation itself, not only by the call's word
      if (conv.account_id !== r.accountId)
        throw new DeviceAccessError("not_owner", HOST_NOT_OWNER_TEXT);
    } else if (!(await this.isMember(r.orgId, r.accountId))) throw notPersonal();
    // the tool's chosen device must be a machine of the conversation's owner (the trigger account)
    await this.assertPersonalMachine(r.orgId, r.accountId, r.deviceId);
    const verified = call && hostCall(call, caller.extension);
    if (!r.live() || (call && !verified) || !authorityFits(r, caller.extension))
      throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
    return {
      orgId: r.orgId,
      accountId: r.accountId,
      deviceId: r.deviceId,
      use: useOf(
        r.orgId,
        r.accountId,
        r.deviceId,
        verified?.conversationId ?? null,
        r.authority as DeviceCallAuthority,
      ),
      signal: verified?.signal ?? AbortSignal.timeout(opts.timeoutMs ?? PERSON_SCOPE_TIMEOUT_MS),
      call,
      gate: opts.gate,
      live: r.live,
    };
  }

  /**
   * The device is a live personal device of `accountId` in the org, on a dial-in provider (a
   * machine of theirs) that serves the org now; `not_personal_device` otherwise (a device of
   * someone else's reads the same as a missing one).
   */
  private async assertPersonalMachine(
    orgId: string,
    accountId: string,
    deviceId: string,
  ): Promise<void> {
    const row = await this.db
      .selectFrom("devices")
      .select(["provider"])
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (row === undefined) throw notPersonal();
    const provider = this.providers.forDevice(row.provider);
    if (provider !== undefined && !deviceHasOwner(provider))
      throw new DeviceAccessError(
        "not_personal_device",
        "Host services run only on a device connected from the person's own machine (capybara-device); this device is not one.",
      );
    try {
      await this.access.usable(orgId, accountId, deviceId);
    } catch (e) {
      if (e instanceof ApiError && e.code === "device.not_found") throw notPersonal(e);
      throw deviceRefusal(e, this.log);
    }
  }

  /**
   * Runs `fn` on the admitted device's provider (a silent use of the device), after the host gate
   * (step 5) when the call is gated: read inside the use and before anything reaches the machine's
   * services ({@link HostServiceGate.admit}: `fn` is dispatched under the gate's shared authority
   * locks). The machine's consent refusal (step 6) becomes the kernel's own text.
   */
  private async onDevice<T>(
    caller: DeviceAccessCaller,
    service: string,
    a: Admitted,
    fn: (h: SandboxHandle, p: DeviceServiceMethods, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.sandbox.withDeviceServices(
        a.use,
        requireHostServices,
        async (h, p, sig) => {
          const install = a.install;
          const first =
            install && (await this.orderedHostWrite(a, () => this.beginInstall(install)));
          let invoked = false;
          if (!a.gate) return fn(h, p, sig);
          try {
            return await this.gate.admit(
              a,
              deviceServiceId(caller.extension, service),
              a.digest ?? "",
              () => {
                if (!a.live()) throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
                invoked = true;
                return fn(h, p, sig);
              },
              a.validate,
              async () => {
                const denied = await this.startRefusal(caller, a.orgId, service);
                if (denied) throw denied;
              },
            );
          } catch (error) {
            if (install && first && !invoked)
              await runOutsideTransaction(() => this.skipFirstInstall(install, first));
            throw error;
          }
        },
        a.signal,
      );
    } catch (e) {
      if (isProviderRefusal(e, "host_consent_missing")) {
        const id = deviceServiceId(caller.extension, service);
        const details = consentDetailsOf(e);
        this.log.info("Host service refused for consent", {
          orgId: a.orgId,
          deviceId: a.deviceId,
          service: id,
          reason: details?.reason ?? "unknown",
        });
        throw new DeviceAccessError("host_consent_missing", hostConsentText(details, id), {
          cause: e,
          ...(details !== undefined && { details }),
        });
      }
      if (e instanceof DeviceAccessError) throw e;
      // a provider that cannot run device services, refused with its own SDK copy's class
      if (isProviderRefusal(e, "capability_missing"))
        throw new DeviceAccessError("capability_missing", (e as Error).message, { cause: e });
      throw deviceRefusal(e, this.log);
    }
  }

  /**
   * One audit row per new process: whichever call saw the start first writes it (a check, then
   * the insert, as `device.service_started` does), in one transaction.
   */
  @Transactional()
  private async auditStart(
    caller: DeviceAccessCaller,
    a: Admitted,
    service: string,
    serviceId: string,
    digest: string,
    started: DeviceServiceStatus,
  ): Promise<void> {
    if (started.startedAt !== null) {
      const seen = await this.db
        .selectFrom("audit_events")
        .select("id")
        .where("org_id", "=", a.orgId)
        .where("action", "=", HOST_SERVICE_STARTED_ACTION)
        .where("target", "=", a.deviceId)
        .where(sql<string>`detail->>'serviceId'`, "=", serviceId)
        .where(sql<string>`detail->>'startedAt'`, "=", started.startedAt)
        // the start just happened: the (org_id, at) index keeps the range tiny
        .where("at", ">=", sql<Date>`now() - interval '10 minutes'`)
        .executeTakeFirst();
      if (seen !== undefined) return;
    }
    await audit(this.db, {
      actorAccountId: a.accountId,
      orgId: a.orgId,
      action: HOST_SERVICE_STARTED_ACTION,
      target: a.deviceId,
      detail: {
        deviceId: a.deviceId,
        extension: caller.extension,
        service,
        digest,
        serviceId,
        startedAt: started.startedAt,
      },
    });
  }

  /**
   * Step 1 of the admission: the service is one of the approved manifest's host services, and the
   * extension did not come from an org-owned catalog item.
   */
  private async assertDeclared(caller: DeviceAccessCaller, service: string): Promise<void> {
    if (!(caller.hostServices ?? []).includes(service))
      throw new DeviceAccessError(
        "host_not_declared",
        `The device service ${JSON.stringify(service)} is not declared in permissions.deviceAccess.hostServices of ${caller.extension}.`,
      );
    if (await this.orgOwned(caller.extension))
      throw new DeviceAccessError(
        "host_not_declared",
        `${caller.extension} is an organization's own plugin; only platform plugins may run host services.`,
      );
  }

  /** Whether the extension came from an org-owned catalog item (its install's or a source's). */
  private async orgOwned(extension: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("catalog_items as ci")
      .select("ci.id")
      .where("ci.owner_org_id", "is not", null)
      .where((eb) =>
        eb.or([
          eb(
            "ci.id",
            "in",
            eb
              .selectFrom("extension_installs as ei")
              .select("ei.catalog_item_id")
              .where("ei.name", "=", extension)
              .where("ei.catalog_item_id", "is not", null),
          ),
          eb(
            "ci.id",
            "in",
            eb
              .selectFrom("extension_catalog_sources as cs")
              .select("cs.item_id")
              .where("cs.plugin", "=", extension),
          ),
        ]),
      )
      .executeTakeFirst();
    return row !== undefined;
  }

  private async assertEnabled(caller: DeviceAccessCaller, orgId: string): Promise<void> {
    if (!(await isExtensionEnabled(this.db, orgId, caller.extension)))
      throw notEnabled(caller.extension);
  }

  private async isMember(orgId: string, accountId: string): Promise<boolean> {
    const m = await this.db
      .selectFrom("memberships")
      .select("account_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return m !== undefined;
  }
}

/** The device use of a host service call: silent, held by the conversation or the person. */
function useOf(
  orgId: string,
  accountId: string,
  deviceId: string,
  conversationId: string | null,
  authority: DeviceCallAuthority,
): SandboxUseContext {
  const holder = conversationId ?? PERSON_SCOPE_HOLDER;
  return {
    orgId,
    deviceId,
    holderConversationId: holder,
    actor: { accountId, conversationId: holder },
    authority,
    silent: true,
  };
}

/**
 * The host entries a narrow owner authority may come through: a rotation's replacement and an
 * approved start (the kernel issues their handles itself), and a conversation target's call for
 * its own conversation's plugin. Each on its own org and device; anything else is refused.
 */
const HOST_NARROW_ENTRIES: ReadonlySet<string> = new Set([
  "grantRotation",
  "hostIntent",
  "conversationTarget",
]);
function authorityFits(r: Resolved, extension: string): boolean {
  if (r.authority === undefined) return false;
  const narrow = narrowEntryOf(r.authority);
  if (!narrow) return true;
  return (
    HOST_NARROW_ENTRIES.has(narrow.entry) &&
    narrow.orgId === r.orgId &&
    narrow.deviceId === r.deviceId &&
    (narrow.entry !== "conversationTarget" || narrow.plugin === extension)
  );
}

function ensureOf(p: DeviceServiceMethods): NonNullable<DeviceServiceMethods["ensureService"]> {
  return p.ensureService as NonNullable<DeviceServiceMethods["ensureService"]>;
}

/** Refuses a provider without the device service methods before the device is touched. */
function requireHostServices(p: DeviceServiceMethods): void {
  if (!p.ensureService || !p.stopHostService || !p.serviceRequest)
    throw new DeviceAccessError(
      "capability_missing",
      "This device's provider cannot run device services, so it cannot run host services.",
    );
}

/**
 * A provider's `DeviceAccessError` with `code`, matched by name and code, never `instanceof`: a
 * provider may carry its own SDK copy (`host_consent_missing`: the owner has not allowed the
 * service; `capability_missing`: the provider cannot run device services).
 */
export function isProviderRefusal(
  e: unknown,
  code: "host_consent_missing" | "capability_missing",
): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { name?: unknown }).name === "DeviceAccessError" &&
    (e as { code?: unknown }).code === code
  );
}

function hostKeyRevoked(extension: string, service: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The platform revoked the host service ${service} for this revision of ${extension}; a super admin can restore it.`,
  );
}

function hostKeyDropped(extension: string, service: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The approved revision of ${extension} does not run the host service ${service}; this older revision is being replaced.`,
  );
}

function notEnabled(extension: string): DeviceAccessError {
  return new DeviceAccessError(
    "capability_missing",
    `The extension ${extension} is not enabled in the organization.`,
  );
}

function notPersonal(cause?: unknown): DeviceAccessError {
  return new DeviceAccessError(
    "not_personal_device",
    "Host services run only on the person's own personal device; this device is not theirs.",
    cause === undefined ? undefined : { cause },
  );
}

/** The device resolution's API errors as the extension's refusal codes (as `ctx.deviceAccess`). */
function deviceRefusal(e: unknown, log: Pick<Logger, "warn">): unknown {
  if (e instanceof ApiError) {
    if (e.code === "device.not_found" || e.code === "sandbox.unavailable")
      return new DeviceAccessError("no_device", e.message, { cause: e });
    if (e.code === "device.unavailable")
      return new DeviceAccessError("provider_unavailable", e.message, { cause: e });
  }
  return mapSandboxError(e, log);
}

/**
 * This module's request-borne owner authority: a host service call's live tool call scope, while its handler runs. Its calls are pinned by
 * `device-call-authority-callers.test.ts`; a job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function hostCallAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
