import { randomUUID } from "node:crypto";
import { DEVICE_PROVIDER_EXTENSION_POINT, deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import type { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import type { DeviceBinding } from "../extensions/isolated/codecs/device-controls.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import type { SandboxLease, SandboxLeases } from "./leases.js";
import type { SandboxOperationIntents } from "./operation-intents.js";
import type { CloudStopIdentity, DeviceMethod } from "./provider-transports/contracts.js";
import { LOCAL_DEVICE_PROVIDER } from "./providers.js";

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
  /** The incarnation (created_at in milliseconds), independent of shared lease acquisition. */
  readonly generation: string;
  readonly holder: string;
  readonly connection?: Connection;
  readonly method: Method;
  /** Absolute, on the same monotonic clock as CodecInvocation. */
  readonly parentDeadline: number;
  readonly signal: AbortSignal;
  readonly check: () => Promise<void>;
}

interface Authority {
  db: Pick<KernelDb, "selectFrom">;
  leases: Pick<SandboxLeases, "holderLive">;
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
  { db, leases, selection, grantLive }: Authority,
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
  const principal = Object.freeze({ ...request.principal });
  const connection = gateway && Object.freeze({ ...gateway.connection });
  const current = gateway?.current;
  const signal = AbortSignal.any([request.signal, lease.signal]);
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
    (provider === LOCAL_DEVICE_PROVIDER && !connection) ||
    (connection &&
      (!connection.connectionId || !connection.machineId || !connection.leaseGeneration))
  )
    refused();

  function active() {
    if (
      scopedOrg() !== orgId ||
      signal.aborted ||
      performance.now() >= parentDeadline ||
      grantLive(provider, revision, point, orgId) !== true
    )
      refused();
  }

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
    if (
      !row ||
      row.handle?.id !== instanceId ||
      String(row.created_at.getTime()) !== generation ||
      row.machine_id !== (connection?.machineId ?? null) ||
      (await leases.holderLive(deviceId, holder)) !== true
    )
      refused();
    active();
  }
  await check();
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
    ...(connection && { connection }),
    method,
    parentDeadline,
    signal,
    check,
  });
}

/** Reconstruct only an owed command identity. This is deliberately insufficient for
 * StopTransport: no original cutoff or authenticated connection is present in the intent.
 * Never use the current instance, current extension config or a provider lookup here. */
export async function readCommandStop(
  db: Pick<KernelDb, "selectFrom">,
  intents: Pick<SandboxOperationIntents, "originalHandle">,
  operationId: string,
) {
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
    await intents.originalHandle(row);
    return {
      orgId,
      operationId,
      deviceId: row.device_id,
      provider: row.provider,
      machineId: row.instance_machine_id,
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

export function e2bAllocationMarker(id: string): string {
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
    refused();
  return `cap-alloc-${id}`;
}

/** Compare an independently resolved stop binding with the durable allocation and a
 * direct host inspection on that engine. A list hit cannot authorize a stop. Timing,
 * credential, transport state and obligation checks remain with the stop owner. */
export function assertE2bStopIdentity(
  recorded: Omit<CloudStopIdentity, "resourceId"> & { readonly resourceId: string | null },
  expected: CloudStopIdentity,
  inspected: { readonly sandboxID: string; readonly metadata: Readonly<Record<string, unknown>> },
): void {
  if (scopedOrg() !== recorded.orgId) refused();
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
  const metadata = inspected.metadata;
  if (
    inspected.sandboxID !== recorded.resourceId ||
    !metadata ||
    !Object.hasOwn(metadata, "capybara-sandbox-name") ||
    metadata["capybara-sandbox-name"] !== e2bAllocationMarker(recorded.allocationId)
  )
    refused();
}
