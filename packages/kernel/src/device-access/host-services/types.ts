import type {
  DeviceAccessError,
  DevicePersonScope,
  DeviceServiceStatus,
  DeviceToolScope,
  ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { DeviceAccess } from "../../devices/access.js";
import type { DevicesService } from "../../devices/devices.service.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { KernelLogger } from "../../log.js";
import { type DeviceCallAuthority, narrowEntryOf } from "../../sandbox/device-call-authority.js";
import type { PermissionAuthorityLock } from "../../sandbox/permission-authority-lock.js";
import type { ProviderEmergencyStop } from "../../sandbox/provider-emergency-stop.js";
import type { DeviceProviders } from "../../sandbox/providers.js";
import type { SandboxService } from "../../sandbox/sandbox.service.js";
import type { SandboxUseContext } from "../../sandbox/use-context.js";
import type { DeviceAccessCaller } from "../device-access.service.js";
import type { HostServiceGate } from "../host-gate.js";
import type { HostIntents } from "../host-intents.js";
import type { PlacementKey } from "../host-placements.js";
import type { LocalAdmissions } from "../local-admissions.js";
import type { HostInvocation, SetupObservation } from "../person-handles.js";
import { PERSON_SCOPE_HOLDER } from "./errors.js";

export type HostAt = DeviceToolScope | DevicePersonScope;

/** The person, device and use a host service call was admitted for. */
export interface Admitted {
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
  install?: PlacementKey & { requireUnsent: boolean };
  attempt?: InstallAttempt;
}

/** Who and where a host service call is for, read from a scope the kernel issued. */
export interface Resolved {
  setup?: SetupObservation;
  invocation?: HostInvocation;
  orgId: string;
  accountId: string;
  deviceId: string;
  call: ToolCallContext | null;
  live: () => boolean;
  /** Whom the device calls act for; none refuses the call before the device is touched. */
  authority?: DeviceCallAuthority;
}

export interface InstallAttempt {
  first: boolean;
  ordinaryLocal: boolean;
  previouslyDenied: boolean;
  /** Preserve all six fractional digits through the return trip to Postgres. */
  dispatchedAt: string;
  generation: number;
}

export interface StopOriginAck {
  machineId: string;
  mark: string | null;
  epoch: string;
  accountId: string;
}

export interface StopOriginResult extends StopOriginAck {
  unsent: boolean;
}

export interface OwedStopRow {
  org_id: string;
  device_id: string;
  extension: string;
  service: string;
  placement_id: string | null;
  mark: string;
  recent: boolean;
}

/**
 * Live adapter exposing `HostServiceAccess` dependencies, scope resolution, transactional
 * boundaries, and spied seams to submodules. Cross-method calls route through `this` on the
 * service instance so `@Transactional` decorators and `vi.spyOn` test seams keep working
 * identically.
 */
export interface HostServiceHost {
  readonly db: KernelSchemaDb;
  readonly sandbox: Pick<
    SandboxService,
    "withDeviceServices" | "devicePolicy" | "stopSuspendedLocalHost" | "withTargetStop"
  >;
  readonly access: Pick<DeviceAccess, "usable">;
  readonly devices: Pick<DevicesService, "list">;
  readonly providers: Pick<DeviceProviders, "forDevice">;
  readonly gate: Pick<HostServiceGate, "admit" | "consent">;
  readonly log: KernelLogger;
  readonly locks: Pick<LockService, "run">;
  readonly outbox: Pick<OutboxService, "add">;
  readonly authority: PermissionAuthorityLock;
  readonly intents: HostIntents;
  readonly admissions: LocalAdmissions;

  resolveAt(at: HostAt, extension: string): Resolved;
  orderedHostWrite<T>(a: Admitted, write: () => Promise<T>): Promise<T>;
  withPlacement<T>(
    a: Admitted,
    extension: string,
    service: string,
    fn: () => Promise<T>,
  ): Promise<T>;
  beginInstall(k: PlacementKey & { requireUnsent: boolean }): Promise<InstallAttempt>;
  skipFirstInstall(k: PlacementKey, first: InstallAttempt): Promise<void>;
  changeStatus(k: PlacementKey, status: "retired" | "retiring"): Promise<boolean>;
  stopOrigin(
    k: PlacementKey,
    ack?: StopOriginAck,
    owed?: string,
    active?: () => void,
  ): Promise<StopOriginResult>;
  stopExact(
    k: PlacementKey,
    use: SandboxUseContext,
    owed?: string,
    emergency?: ProviderEmergencyStop,
  ): Promise<void>;
  place(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
    started: { digest: string; startedAt: string | null } | null,
  ): Promise<void>;
  startRefusal(
    caller: DeviceAccessCaller,
    orgId: string,
    service: string,
  ): Promise<DeviceAccessError | null>;
  oweStop(
    orgId: string,
    deviceId: string,
    extension: string,
    service: string,
    exact?: string,
  ): Promise<void>;
  unplace(a: Admitted, extension: string, service: string, placementId: string): Promise<void>;
  unplaceUnstarted(
    a: Admitted,
    extension: string,
    service: string,
    placementId: string,
  ): Promise<void>;
  auditStart(
    caller: DeviceAccessCaller,
    a: Admitted,
    service: string,
    serviceId: string,
    digest: string,
    started: DeviceServiceStatus,
  ): Promise<void>;
}

/** The device use of a host service call: silent, held by the conversation or the person. */
export function useOf(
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

export function authorityFits(r: Resolved, extension: string): boolean {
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
