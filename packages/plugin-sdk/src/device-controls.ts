import { controlId, controlRevision, strictRecord } from "./device-control-fields.js";
import { DEVICE_SERVICE_ID_RE, deviceExecTagTime } from "./device-provider.js";

/**
 * Kernel-issued deadline for one work binding. Combine dependencies using their earliest
 * expiry and a monotonically increasing binding revision. `expiresAt` is Unix milliseconds.
 * Recompute `remainingMs` from server time at send. Never reset it on replay.
 */
export interface Deadline {
  lineageId: string;
  revision: number;
  expiresAt: number;
  remainingMs: number;
}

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
export interface Refresh {
  work: Work;
  deadline: Deadline;
}
/** Acknowledges the installed deadline for exactly this work and lineage. */
export interface RefreshAck {
  work: Work;
  lineageId: string;
  revision: number;
}

const MAX_REMAINING_MS = 30 * 24 * 60 * 60 * 1000;

function milliseconds(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new TypeError(`${name} must be positive integer milliseconds`);
  return value;
}

/** Strict shape validation. Check the actual clock and transit budget at receipt. */
export function parseDeadline(value: unknown): Deadline {
  const o = strictRecord(value, ["lineageId", "revision", "expiresAt", "remainingMs"], "deadline");
  const expiresAt = milliseconds(o.expiresAt, "expiresAt");
  const remainingMs = milliseconds(o.remainingMs, "remainingMs");
  if (remainingMs > MAX_REMAINING_MS || remainingMs > expiresAt)
    throw new TypeError("remainingMs exceeds expiry or the 30-day maximum");
  return Object.freeze({
    lineageId: controlId(o.lineageId, "lineageId"),
    revision: controlRevision(o.revision),
    expiresAt,
    remainingMs,
  });
}

/**
 * Maximum monotonic budget from receipt, in milliseconds. Pass the kernel's conservative
 * transport bound, or undefined when uncertain. Throws on missing or exhausted budget.
 * Enforce wall expiry as well. Never recompute on replay or a clock rollback.
 */
export function deadlineBudgetMs(
  deadline: Deadline,
  transportBoundMs: number | undefined,
  nowMs: number,
): number {
  const { expiresAt, remainingMs } = parseDeadline(deadline);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("Invalid receipt time");
  const budget = Math.min(
    expiresAt - nowMs,
    remainingMs - milliseconds(transportBoundMs, "transportBoundMs"),
  );
  if (budget <= 0) throw new TypeError("Execution deadline exhausted");
  return budget;
}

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

export function parseRefresh(value: unknown): Refresh {
  const o = strictRecord(value, ["work", "deadline"], "refresh");
  return Object.freeze({ work: parseWork(o.work), deadline: parseDeadline(o.deadline) });
}

/** Pass the issued refresh when checking a reply before updating any stored binding. */
export function parseRefreshAck(value: unknown, expected?: Refresh): RefreshAck {
  const o = strictRecord(value, ["work", "lineageId", "revision"], "refresh acknowledgement");
  const work = parseWork(o.work);
  const lineageId = controlId(o.lineageId, "lineageId");
  const revision = controlRevision(o.revision);
  if (
    expected &&
    (!sameWork(work, expected.work) ||
      lineageId !== expected.deadline.lineageId ||
      revision !== expected.deadline.revision)
  )
    throw new TypeError("Refresh acknowledgement does not match the request");
  return Object.freeze({ work, lineageId, revision });
}
