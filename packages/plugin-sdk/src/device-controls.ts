import { controlId, strictRecord } from "./device-control-fields.js";
import { DEVICE_SERVICE_ID_RE, deviceExecTagTime } from "./device-provider.js";

/**
 * The kernel's placement for a host service start. Persist the monotonic generation per
 * org, device and service across restarts. A replay of the same generation and ID is
 * idempotent. Reject a lower generation, a different ID at the same generation and reuse
 * of a retired ID. Replacement needs a fresh ID and verified retirement of the old work.
 */
export interface ServicePlacement {
  placementId: string;
  generation: number;
}

/**
 * Check the flat `service.ensure` placement against its host and status-only flags.
 * Only a host start carries placement. Validate the authenticated enrollment, generation
 * and service binding against durable state before acting on a well-formed result.
 */
export function parseServicePlacement(
  value: unknown,
  flags: { host?: true | undefined; ifRunning?: boolean | undefined },
): ServicePlacement | undefined {
  const { host, ifRunning } = strictRecord(flags, ["host", "ifRunning"], "service.ensure flags");
  if (host !== undefined && host !== true)
    throw new TypeError("service.ensure host must be true when present");
  if (ifRunning !== undefined && typeof ifRunning !== "boolean")
    throw new TypeError("service.ensure ifRunning must be a boolean");
  if (!host || ifRunning) {
    if (value !== undefined)
      throw new TypeError("service.ensure placement is only valid on a host start");
    return;
  }
  const placement = strictRecord(value, ["placementId", "generation"], "service.ensure placement");
  const { generation } = placement;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1)
    throw new TypeError("placement generation must be a positive safe integer");
  return Object.freeze({
    placementId: controlId(placement.placementId, "placementId"),
    generation,
  });
}

/** One host installation on its original authenticated enrollment. */
export interface HostServiceStop {
  service: string;
  placementId: string;
  machineId: string;
}

/**
 * Validate the flat service.stopHost fields without op. Pass the issued stop when
 * validating the result. The gateway independently authenticates the enrollment.
 */
export function parseHostServiceStop(value: unknown, expected?: HostServiceStop): HostServiceStop {
  const { service, placementId, machineId } = strictRecord(
    value,
    ["service", "placementId", "machineId"],
    "host service stop",
  );
  if (typeof service !== "string" || !DEVICE_SERVICE_ID_RE.test(service))
    throw new TypeError("Expected a qualified service name");
  if (
    typeof machineId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(machineId)
  )
    throw new TypeError("Expected an enrollment UUID");
  const result = Object.freeze({
    service,
    placementId: controlId(placementId, "placementId"),
    machineId,
  });
  if (
    expected &&
    (service !== expected.service ||
      placementId !== expected.placementId ||
      machineId !== expected.machineId)
  )
    throw new TypeError("Host service stop does not match the request");
  return result;
}

/** Exactly one immutable tree on one service placement. Never stop the service itself. */
export interface TreeStop {
  service: string;
  placementId: string;
  treeId: string;
}

/** A command or tree on the authenticated instance. */
export type Work = { tag: string } | TreeStop;

function tree(o: Record<string, unknown>): TreeStop {
  if (typeof o.service !== "string" || !DEVICE_SERVICE_ID_RE.test(o.service))
    throw new TypeError("Expected a qualified service name");
  return Object.freeze({
    service: o.service,
    placementId: controlId(o.placementId, "placementId"),
    treeId: controlId(o.treeId, "treeId"),
  });
}

function sameWork(actual: Work, expected: Work): boolean {
  if ("tag" in actual) return "tag" in expected && actual.tag === expected.tag;
  return (
    !("tag" in expected) &&
    actual.service === expected.service &&
    actual.placementId === expected.placementId &&
    actual.treeId === expected.treeId
  );
}

/** Pass the issued tree when validating the acknowledgement. */
export function parseTreeStop(value: unknown, expected?: TreeStop): TreeStop {
  const result = tree(strictRecord(value, ["service", "placementId", "treeId"], "tree"));
  if (expected && !sameWork(result, expected))
    throw new TypeError("Tree stop does not match the request");
  return result;
}

export function parseWork(value: unknown): Work {
  const o = strictRecord(value, ["tag", "service", "placementId", "treeId"], "work");
  if (!("tag" in o)) return tree(o);
  if (Object.keys(o).length !== 1 || typeof o.tag !== "string" || deviceExecTagTime(o.tag) === null)
    throw new TypeError("Work requires one UUIDv7 tag or one service tree");
  return Object.freeze({ tag: o.tag });
}
