import { randomUUID } from "node:crypto";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  deviceExecTagTime,
  parseMachineConsent,
} from "@capybara-hq/plugin-sdk";
import type { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import type { DeviceBinding } from "../extensions/isolated/codecs/device-controls.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { linkSignals } from "../linked-signal.js";
import type { E2bMarkerSet } from "./e2b-markers.js";
import type { SandboxLease, SandboxLeases } from "./leases.js";
import { LOCAL_DEVICE_PROVIDER } from "./local-device-provider.js";
import type { SandboxOperationIntents } from "./operation-intents.js";
import type {
  CloudStopIdentity,
  DeviceMethod,
  DockerStopIdentity,
  InspectionOrigin,
  LocalStopIdentity,
  ProcessIdentity,
} from "./provider-transports/contracts.js";
import type { StreamBinding } from "./stream-binding.js";

type Connection = Readonly<NonNullable<DeviceBinding["connection"]>>;
type Principal =
  | { readonly kind: "account"; readonly accountId: string; readonly conversationId: string | null }
  | { readonly kind: "worker" };

export interface BoundDeviceCall<Method extends DeviceMethod = DeviceMethod> {
  readonly revision: string;
  readonly point: typeof DEVICE_PROVIDER_EXTENSION_POINT;
  readonly orgId: string;
  readonly principal: Principal;
  readonly provider: string;
  readonly deviceId: string;
  readonly instanceId: string;
  /** Cloud allocation UUID or the local incarnation from commitHandle. */
  readonly generation: string;
  readonly holder: string;
  /**
   * Bound under the device's exclusive lease (#2312 C4b): only then may a transport republish
   * the device's network, and `check` then also proves the lease is still held exclusively.
   */
  readonly exclusive?: true;
  readonly connection?: Connection;
  readonly method: Method;
  /** Absolute, on the same monotonic clock as CodecInvocation. */
  readonly parentDeadline: number;
  readonly signal: AbortSignal;
  /** The host releases the binding in finally, after the last stream or callback. */
  readonly dispose: () => void;
  readonly check: () => Promise<void>;
  /** Host-only receipt for the exact E2B filesystem removal, before the post-send grant check. */
  readonly observeE2bRemoval?: (confirmed: Promise<boolean>) => void;
  /** A bound isolated stream's binding (`openStream` only): its lifetime and byte cap. */
  readonly stream?: StreamBinding;
}

interface Authority {
  /** Resolve the current bound instance from the host ledger. Absent until the ledger is wired. */
  currentAllocation?: (
    orgId: string,
    deviceId: string,
  ) => Promise<Readonly<{
    orgId: string;
    deviceId: string;
    provider: string;
    instanceId: string;
    allocationId: string;
    instanceGeneration: string;
  }> | null>;
  db: Pick<KernelDb, "selectFrom">;
  leases: Pick<SandboxLeases, "holderLive" | "exclusiveLive">;
  selection: Pick<DeviceProviderSelection, "isOnInOrg">;
  /** The host checks its exact revision, effective grant and provides key synchronously. */
  grantLive: (
    provider: string,
    revision: string,
    point: typeof DEVICE_PROVIDER_EXTENSION_POINT,
    orgId: string,
  ) => boolean;
}

function refused(): never {
  throw new Error("The original device authority is unavailable");
}

function scopedOrg() {
  const scope = currentScope();
  if (scope?.kind !== "org") refused();
  return scope.orgId;
}

const heldMethods = [
  "readFile",
  "stat",
  "list",
  "scan",
  "backgroundStatus",
  "backgroundTail",
  "serviceStatus",
] as const satisfies readonly DeviceMethod[];
type HeldMethod = (typeof heldMethods)[number];
type AllocationMethod = "create" | "createFileSystem" | "destroyByName" | "destroyFileSystemByName";

/** Inputs come exclusively from the admitted kernel call and its lease. Never expose this
 * factory to the child. Only existing-instance observations can bind before recovery exists. */
export async function bindDeviceCall<M extends HeldMethod | AllocationMethod>(
  { db, leases, selection, grantLive, currentAllocation }: Authority,
  request: Pick<
    BoundDeviceCall<M>,
    | "provider"
    | "revision"
    | "method"
    | "principal"
    | "generation"
    | "instanceId"
    | "parentDeadline"
    | "signal"
  > & {
    readonly lease: SandboxLease;
    readonly gateway?: {
      readonly connection: Connection;
      readonly current: (deviceId: string) => Promise<Connection | null>;
    };
  },
): Promise<BoundDeviceCall<M>> {
  const orgId = scopedOrg();
  const { provider, revision, method, generation, instanceId, parentDeadline, lease, gateway } =
    request;
  const { deviceId, token: holder } = lease;
  const exclusive = lease.kind === "exclusive";
  const principal = Object.freeze({ ...request.principal });
  const connection = gateway && Object.freeze({ ...gateway.connection });
  const current = gateway?.current;
  const point = DEVICE_PROVIDER_EXTENSION_POINT;
  if (!heldMethods.some((allowed) => allowed === method)) {
    // A creating row and cap-device-<id> cannot identify an allocation after a crash.
    throw new Error("A durable allocation binding is required for device lifecycle work");
  }
  if (
    !holder ||
    !deviceId ||
    !provider ||
    !revision ||
    !instanceId ||
    !Number.isFinite(parentDeadline) ||
    (principal.kind === "account" && !principal.accountId) ||
    (provider === LOCAL_DEVICE_PROVIDER
      ? !connection
      : !!connection || !currentAllocation || !uuid.test(generation)) ||
    (connection &&
      (!connection.connectionId || !connection.machineId || !connection.leaseGeneration))
  )
    refused();

  const linked = linkSignals([request.signal, lease.signal]);
  const { signal } = linked;
  function active() {
    if (
      scopedOrg() !== orgId ||
      signal.aborted ||
      performance.now() >= parentDeadline ||
      grantLive(provider, revision, point, orgId) !== true
    )
      refused();
  }

  // A lifecycle UUID and the resource allocation UUID stay independent. Preserve the
  // older row fence as well, so replacing either record invalidates this call.
  let firstGeneration: string | undefined;
  let firstCreated: number | undefined;
  async function check() {
    active();
    if ((await selection.isOnInOrg(orgId, provider)) !== true) refused();
    if (connection) {
      const live = await current?.(deviceId);
      if (
        live?.machineId !== connection.machineId ||
        live.connectionId !== connection.connectionId ||
        live.leaseGeneration !== connection.leaseGeneration
      )
        refused();
    }
    if (provider !== LOCAL_DEVICE_PROVIDER) {
      const bound = await currentAllocation?.(orgId, deviceId);
      if (
        !bound ||
        bound.orgId !== orgId ||
        bound.deviceId !== deviceId ||
        bound.provider !== provider ||
        bound.instanceId !== instanceId ||
        bound.allocationId !== generation ||
        !uuid.test(bound.instanceGeneration)
      )
        refused();
      firstGeneration ??= bound.instanceGeneration;
      if (firstGeneration !== bound.instanceGeneration) refused();
    }
    const row = await db
      .selectFrom("devices as d")
      .innerJoin("device_instances as i", (j) =>
        j.onRef("i.device_id", "=", "d.id").onRef("i.org_id", "=", "d.org_id"),
      )
      .innerJoin("orgs as o", "o.id", "d.org_id")
      .leftJoin("device_machines as m", (j) =>
        j
          .onRef("m.device_id", "=", "d.id")
          .onRef("m.org_id", "=", "d.org_id")
          .on("m.revoked_at", "is", null),
      )
      .select(["i.handle", "i.created_at", "m.id as machine_id"])
      .where("d.org_id", "=", orgId)
      .where("d.id", "=", deviceId)
      .where("d.provider", "=", provider)
      .where("i.provider", "=", provider)
      .where("d.deleted_at", "is", null)
      .where("o.deleted_at", "is", null)
      .where("i.status", "=", "running")
      .where("i.abandoned_at", "is", null)
      .executeTakeFirst();
    firstCreated ??= row?.created_at.getTime();
    if (
      !row ||
      row.handle?.id !== instanceId ||
      row.created_at.getTime() !== firstCreated ||
      (provider === LOCAL_DEVICE_PROVIDER && String(firstCreated) !== generation) ||
      row.machine_id !== (connection?.machineId ?? null) ||
      (await leases.holderLive(deviceId, holder)) !== true ||
      (exclusive && (await leases.exclusiveLive(deviceId, holder)) !== true)
    )
      refused();
    active();
  }
  try {
    await check();
  } catch (error) {
    linked.dispose();
    throw error;
  }
  return Object.freeze({
    revision,
    point,
    orgId,
    principal,
    provider,
    deviceId,
    instanceId,
    generation,
    holder,
    ...(exclusive && { exclusive: true as const }),
    ...(connection && { connection }),
    method,
    parentDeadline,
    signal,
    dispose: () => linked.abort(),
    check,
  });
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Identity check only. A reboot or PID reuse never acknowledges a stop here. */
function checkProcess(original: ProcessIdentity, live: ProcessIdentity) {
  if (original.kind === "boot") {
    if (!uuid.test(original.bootId) || live.kind !== "boot" || live.bootId !== original.bootId)
      refused();
  } else if (
    original.kind !== "pid" ||
    live.kind !== "pid" ||
    !Number.isSafeInteger(original.pid) ||
    original.pid <= 0 ||
    typeof original.startTime !== "string" ||
    !/^\d+$/.test(original.startTime) ||
    original.pid !== live.pid ||
    original.startTime !== live.startTime
  )
    refused();
}

/** Reconstruct only an owed command identity. This is deliberately insufficient for
 * StopTransport: no original cutoff or authenticated connection is present in the intent.
 * Never use the current instance, current extension config or a provider lookup here. */
export async function readCommandStop(
  db: Pick<KernelDb, "selectFrom">,
  intents: Pick<SandboxOperationIntents, "originalHandle">,
  operationId: string,
  proof?: {
    /** From the device supervisor's original command record, independent of the live check. */
    readonly original: ProcessIdentity;
    readonly current: (deviceId: string, tag: string) => Promise<LocalStopIdentity | null>;
  },
) {
  const processIdentity = proof && Object.freeze({ ...proof.original });
  const current = proof?.current;
  const orgId = scopedOrg();
  async function read() {
    if (scopedOrg() !== orgId) refused();
    const row = await db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("operation_id", "=", operationId)
      .where("state", "=", "revoked")
      .where("method", "in", ["exec", "background"])
      .where("legacy", "=", false)
      .where("revoke_acknowledged", "=", false)
      .where("owner_acknowledged_uncertain", "=", false)
      .executeTakeFirst();
    if (!row?.instance_created_at || !row.instance_id || deviceExecTagTime(row.tag) === null)
      refused();
    if (row.provider !== LOCAL_DEVICE_PROVIDER || !row.instance_machine_id)
      throw new Error("A verified host cleanup binding is required");
    if (!current || !processIdentity) refused();
    // Only inspect authenticated host state here. Re-read the stopping binding after
    // the wait so a concurrent epoch change or settlement cannot supply stale authority.
    const authenticated = await current(row.device_id, row.tag);
    if (
      !authenticated?.connectionId ||
      authenticated.machineId !== row.instance_machine_id ||
      !authenticated.epoch
    )
      refused();
    checkProcess(processIdentity, authenticated.processIdentity);
    const { connectionId, epoch } = authenticated;
    await intents.originalHandle(row);
    const machine = await db
      .selectFrom("device_work_bindings as b")
      .innerJoin("device_machines as m", (j) =>
        j
          .onRef("m.id", "=", "b.machine_id")
          .onRef("m.org_id", "=", "b.org_id")
          .onRef("m.device_id", "=", "b.device_id")
          .onRef("m.account_id", "=", "b.account_id"),
      )
      .select(["b.epoch", "b.id", "m.consent", "m.consent_revision", "m.boot_id"])
      .where("b.account_id", "=", row.account_id)
      .where("b.org_id", "=", orgId)
      .where("b.device_id", "=", row.device_id)
      .where("b.machine_id", "=", row.instance_machine_id)
      .where("b.instance_id", "=", row.instance_id)
      .where("b.tag", "=", row.tag)
      .where("b.status", "=", "stopping")
      .where("m.revoked_at", "is", null)
      .executeTakeFirst();
    if (
      !machine?.epoch ||
      machine.epoch === "unknown-at-cutover" ||
      machine.epoch === "unattributed-at-cutover"
    )
      refused();
    const consent = parseMachineConsent(machine.consent);
    if (
      epoch !== machine.epoch ||
      consent.epoch !== machine.epoch ||
      consent.revision !== machine.consent_revision ||
      (processIdentity.kind === "boot" && machine.boot_id !== processIdentity.bootId)
    )
      refused();
    return {
      orgId,
      operationId,
      deviceId: row.device_id,
      provider: row.provider,
      machineId: row.instance_machine_id,
      epoch: machine.epoch,
      bindingId: machine.id,
      connectionId,
      processIdentity,
      instanceId: row.instance_id,
      generation: String(row.instance_created_at.getTime()),
      tag: row.tag,
      executionId: row.execution_id,
    };
  }
  const original = await read();
  return Object.freeze({
    ...original,
    async check() {
      const live = await read();
      for (const key of Object.keys(original) as (keyof typeof original)[])
        if (live[key] !== original[key]) refused();
    },
  });
}

/** Mint once for the reservation. Retries must read the persisted id. */
export function newAllocationId(): string {
  return randomUUID();
}

/** The keyed `capybara-sandbox-name` of an allocation's sandbox (E2B transport spec §5.1). */
export function e2bAllocationMarker(markers: E2bMarkerSet, id: string): string {
  if (typeof id !== "string" || !uuid.test(id)) refused();
  return markers.sandbox(id);
}

type Ledger<T extends CloudStopIdentity> = Omit<T, "resourceId"> & {
  readonly resourceId: string | null;
};
function assertCloudStopIdentity(
  recorded: Ledger<CloudStopIdentity>,
  expected: CloudStopIdentity,
  inspected: InspectionOrigin,
) {
  if (
    scopedOrg() !== recorded.orgId ||
    inspected.engineId !== recorded.engineId ||
    inspected.deploymentId !== recorded.deploymentId ||
    !uuid.test(recorded.allocationId) ||
    !uuid.test(recorded.generation)
  )
    refused();
  for (const key of [
    "orgId",
    "deviceId",
    "provider",
    "deploymentId",
    "engineId",
    "generation",
    "allocationId",
    "resourceId",
  ] as const) {
    const value = recorded[key];
    if (typeof value !== "string" || !value || value !== expected[key]) refused();
  }
}

/** Direct host inspection on the original engine. A list hit cannot authorize a stop. */
export function assertE2bStopIdentity(
  markers: E2bMarkerSet,
  recorded: Ledger<CloudStopIdentity>,
  expected: CloudStopIdentity,
  inspected: InspectionOrigin & {
    readonly sandboxID: string;
    readonly metadata: Readonly<Record<string, unknown>>;
  },
): void {
  assertCloudStopIdentity(recorded, expected, inspected);
  const metadata = inspected.metadata;
  if (
    inspected.sandboxID !== recorded.resourceId ||
    !metadata ||
    !Object.hasOwn(metadata, "capybara-sandbox-name") ||
    metadata["capybara-sandbox-name"] !== e2bAllocationMarker(markers, recorded.allocationId)
  )
    refused();
}

/** The immutable allocation UUID supplies the opaque binding label on this deployment. */
export function assertDockerStopIdentity(
  recorded: Ledger<DockerStopIdentity>,
  expected: DockerStopIdentity,
  inspected: InspectionOrigin & {
    readonly Id: string;
    readonly Config: { readonly Labels: Readonly<Record<string, unknown>> };
  },
): void {
  assertCloudStopIdentity(recorded, expected, inspected);
  if (
    inspected.Id !== recorded.resourceId ||
    !recorded.role ||
    recorded.role !== expected.role ||
    recorded.fence !== expected.fence ||
    !/^(0|[1-9]\d*)$/.test(recorded.fence) ||
    !Number.isSafeInteger(Number(recorded.fence))
  )
    refused();
  const labels = inspected.Config.Labels;
  for (const [key, value] of Object.entries({
    owner: "kernel",
    device: `cap-device-${recorded.deviceId}`,
    binding: recorded.allocationId,
    role: recorded.role,
    generation: recorded.generation,
    fence: recorded.fence,
  })) {
    if (!Object.hasOwn(labels, key) || labels[key] !== value) refused();
  }
}
