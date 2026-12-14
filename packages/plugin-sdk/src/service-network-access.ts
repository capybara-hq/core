import { z } from "zod";
import { strictRecord } from "./device-control-fields.js";
import { DEVICE_SERVICE_ID_RE } from "./device-provider.js";
import { MACHINE_CONSENT_EPOCH_RE } from "./device-rules.js";
import { SERVICE_NETWORK_MAX_HOSTS, type ServiceNetworkAck } from "./service-network.js";

/**
 * An untrusted observation on the authenticated machine event channel. Reserve durable,
 * bounded space before dialing and fail closed at capacity. Only after a successful private
 * TCP connect, including interactive viewer traffic, persist one report before forwarding.
 * A reservation alone proves nothing. Retry the identical report for at most 24 hours.
 * Never silently discard a failed delivery or treat a report as authority.
 *
 * The kernel authenticates enrollment, matches the exact issued revision within the org
 * and device against bounded 25-hour history, checks the index and derives the conversation
 * and destination. Never infer a tool ID. Bound the rate and storage. Deduplicate operations
 * before counting by scope, exact host and port, and server minute for immutable
 * `device.private_host_accessed` audit records. Never include URLs, credentials or content.
 */
export interface ServiceNetworkAccess extends ServiceNetworkAck {
  type: "service.network.access";
  scopeId: string;
  /** Zero-based position in the issued scope's hosts, never a resolved address. */
  hostIndex: number;
  /** A fresh UUID per successful connection, stable across retries. */
  operationId: string;
}

/** Direct kernel receipt only after commit or an exact committed duplicate. Invalid or
 * expired evidence earns no receipt. Independent of the network snapshot acknowledgement. */
export interface ServiceNetworkAccessAck extends ServiceNetworkAck {
  type: "service.network.access.ack";
  scopeId: string;
  hostIndex: number;
  operationId: string;
}

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const fields = {
  service: z.string().regex(DEVICE_SERVICE_ID_RE),
  epoch: z.string().regex(MACHINE_CONSENT_EPOCH_RE),
  revision: z.number().int().positive(),
  scopeId: uuid,
  hostIndex: z
    .number()
    .int()
    .min(0)
    .max(SERVICE_NETWORK_MAX_HOSTS - 1),
  operationId: uuid,
};
const keys = ["type", ...Object.keys(fields)];
const eventSchema = z.strictObject({ type: z.literal("service.network.access"), ...fields });
export const serviceNetworkAccessAckSchema = z.strictObject({
  type: z.literal("service.network.access.ack"),
  ...fields,
});

/** Shape only. Match against issued state before recording any observation. */
export function parseServiceNetworkAccess(value: unknown): ServiceNetworkAccess {
  const parsed = eventSchema.safeParse(strictRecord(value, keys, "service network access"));
  if (!parsed.success) throw new TypeError("Invalid service network access event");
  return Object.freeze(parsed.data);
}

/** Correlate every field with the durable observation before removing it from the queue. */
export function parseServiceNetworkAccessAck(
  value: unknown,
  expected: ServiceNetworkAccess,
): ServiceNetworkAccessAck {
  const parsed = serviceNetworkAccessAckSchema.safeParse(
    strictRecord(value, keys, "service network access receipt"),
  );
  const report = parseServiceNetworkAccess(expected);
  if (
    !parsed.success ||
    parsed.data.epoch !== report.epoch ||
    parsed.data.service !== report.service ||
    parsed.data.revision !== report.revision ||
    parsed.data.scopeId !== report.scopeId ||
    parsed.data.hostIndex !== report.hostIndex ||
    parsed.data.operationId !== report.operationId
  )
    throw new TypeError("Service network access receipt does not match");
  return Object.freeze(parsed.data);
}
