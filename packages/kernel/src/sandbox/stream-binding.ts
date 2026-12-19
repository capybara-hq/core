import { createHash } from "node:crypto";

/**
 * The binding of one isolated device stream to the viewer ticket it serves (wiring design,
 * "Stream binding for isolated revisions"). Only the kernel's viewer path mints one, on the
 * gateway replica that holds the machine's dial-in socket, after the ticket was taken (or its hop
 * claimed), the record checked and the stream hold taken. It is a frozen, process-local object:
 * never serialized, never sent to the child, and nothing built from data is one
 * ({@link isStreamBinding}). The isolated facade serves `openStream` only for a binding whose
 * fields equal the call, and only once ({@link takeStreamBinding}).
 */
export interface StreamBinding {
  /** sha256 of the viewer ticket id (the bound marker's key; the id itself is never kept). */
  readonly ticketHash: string;
  readonly orgId: string;
  /** The acting account: the ticket's viewer, who must own the device. */
  readonly accountId: string;
  readonly conversationId: string;
  readonly rootConversationId: string;
  readonly deviceId: string;
  /** The provider plugin the device is bound to. */
  readonly provider: string;
  /** The service id the stream opens (`<extension>.<service>`). */
  readonly service: string;
  /** The stream hold's token (`SandboxLeases.streamHold`). */
  readonly holdToken: string;
  /** The dial-in connection this replica's gateway served the machine on at mint. */
  readonly connectionId: string;
  /** Absolute, on `performance.now()`: the stream closes as `cap` here. */
  readonly expiresAt: number;
  /** Bytes both ways together; the stream closes as `cap` past them. */
  readonly maxBytes: number;
  /** Whether the stream hold is still live (Redis); a failed read throws (fail closed). */
  readonly holdLive: () => Promise<boolean>;
  /** Whether this replica's gateway still serves the device on {@link connectionId}. */
  readonly connectionLive: () => boolean;
}

/** The longest life of a bound isolated stream; the panel then reconnects with a new ticket. */
export const DEVICE_STREAM_BOUND_MAX_LIFETIME_MS = 15 * 60_000;
/** The most bytes a bound isolated stream carries, both directions together. */
export const DEVICE_STREAM_BOUND_MAX_BYTES = 4 * 1024 ** 3;
/**
 * The marker a mint writes with NX before the open is sent (intent first), never cleared: one
 * stream per ticket on any replica, and a failed open is retried only with a new ticket.
 */
export const BOUND_STREAM_PREFIX = "capk:device-stream-bound:";
/** How long the marker outlives the binding (clock skew, a late open step). */
export const BOUND_STREAM_MARKER_MARGIN_MS = 60_000;

const minted = new WeakSet<object>();
const taken = new WeakSet<object>();

/** sha256 hex of a viewer ticket id. */
export function ticketHash(ticketId: string): string {
  return createHash("sha256").update("device-stream-bound\0").update(ticketId).digest("hex");
}

/** Mints a binding (the viewer path only, after its NX marker was written). */
export function mintStreamBinding(fields: StreamBinding): StreamBinding {
  const binding = Object.freeze({ ...fields });
  minted.add(binding);
  return binding;
}

/** Whether `value` is a binding {@link mintStreamBinding} made (copies and look-alikes are not). */
export function isStreamBinding(value: unknown): value is StreamBinding {
  return typeof value === "object" && value !== null && minted.has(value);
}

/**
 * Takes a minted binding for its one open: the first call returns it, every later call (and
 * anything not minted) returns undefined.
 */
export function takeStreamBinding(value: unknown): StreamBinding | undefined {
  if (!isStreamBinding(value) || taken.has(value)) return undefined;
  taken.add(value);
  return value;
}
