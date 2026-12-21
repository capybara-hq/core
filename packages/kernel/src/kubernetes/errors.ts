import { z } from "zod";

/**
 * What went wrong talking to the API server. HTTP statuses the kernel acts on have their own
 * kind; `status` is any other error status. `too_large` is a response (or frame, or watch line)
 * over the client's bound, `malformed` a response that is not the shape the kernel relies on,
 * `protocol` a WebSocket peer that breaks the exec protocol, `config` unusable in-cluster
 * credentials (token, CA, environment), `transport` a connection or TLS failure, `timeout` the
 * client's own deadline and `aborted` the caller's signal.
 */
export type KubernetesErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "gone"
  | "invalid"
  | "status"
  | "too_large"
  | "malformed"
  | "protocol"
  | "config"
  | "transport"
  | "timeout"
  | "aborted";

/** A Kubernetes `Status` object, as far as the kernel reads it. */
export const statusSchema = z.object({
  kind: z.literal("Status").optional(),
  status: z.enum(["Success", "Failure"]).optional(),
  message: z.string().optional(),
  reason: z.string().optional(),
  code: z.number().int().optional(),
  details: z
    .object({
      name: z.string().optional(),
      kind: z.string().optional(),
      causes: z
        .array(
          z.object({
            reason: z.string().optional(),
            message: z.string().optional(),
            field: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});
export type KubernetesStatus = z.infer<typeof statusSchema>;

/** The longest Status message kept in an error; the rest is cut. */
const MAX_STATUS_MESSAGE = 1024;

export interface KubernetesErrorFields {
  status?: number | undefined;
  reason?: string | undefined;
  /** The Status object, only when the body was a valid Status. */
  details?: KubernetesStatus | undefined;
  cause?: unknown;
}

export class KubernetesError extends Error {
  override readonly name = "KubernetesError";
  readonly kind: KubernetesErrorKind;
  /** The HTTP status, when the API server answered. */
  readonly status: number | undefined;
  /** `reason` of the Status body (`Forbidden`, `AlreadyExists`, `NotFound` …), when it was one. */
  readonly reason: string | undefined;
  readonly details: KubernetesStatus | undefined;

  constructor(kind: KubernetesErrorKind, message: string, fields: KubernetesErrorFields = {}) {
    super(message, fields.cause === undefined ? undefined : { cause: fields.cause });
    this.kind = kind;
    this.status = fields.status;
    this.reason = fields.reason;
    this.details = fields.details;
  }
}

const KIND_OF_STATUS: Record<number, KubernetesErrorKind> = {
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  410: "gone",
  413: "too_large",
  422: "invalid",
};

/**
 * Printable text of a Status message, length capped. Dropped: C0 and C1 controls (terminal
 * escapes), the line and paragraph separators (log line splitting) and the bidi embedding,
 * override and isolate controls (text that reads differently from what it is).
 */
function cleanMessage(raw: string): string {
  const text = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ")
    .trim();
  return text.length > MAX_STATUS_MESSAGE ? `${text.slice(0, MAX_STATUS_MESSAGE)}…` : text;
}

/** A parsed `Status`, or undefined when `value` is not one (never echoing what it was). */
export function parseStatus(value: unknown): KubernetesStatus | undefined {
  const parsed = statusSchema.safeParse(value);
  if (!parsed.success) return undefined;
  // A bare object with none of the fields is not a Status either.
  const s = parsed.data;
  if (s.kind !== "Status" && s.status === undefined && s.reason === undefined) return undefined;
  return s;
}

/**
 * The error for an HTTP error status. `body` is the raw response body, already bounded; only a
 * valid Status contributes text (its message and reason), anything else is never quoted.
 */
export function errorFromResponse(what: string, status: number, body: Buffer): KubernetesError {
  let parsed: KubernetesStatus | undefined;
  try {
    parsed = parseStatus(JSON.parse(body.toString("utf8")));
  } catch {
    parsed = undefined;
  }
  const kind = KIND_OF_STATUS[status] ?? "status";
  const suffix = parsed?.message ? `: ${cleanMessage(parsed.message)}` : "";
  const reason = parsed?.reason ? ` ${cleanMessage(parsed.reason)}` : "";
  return new KubernetesError(kind, `${what}: HTTP ${status}${reason}${suffix}`, {
    status,
    reason: parsed?.reason,
    details: parsed,
  });
}

/** The error for a failed Status on its own (watch ERROR events, the exec error channel). */
export function errorFromStatus(what: string, status: KubernetesStatus): KubernetesError {
  const kind = (status.code !== undefined && KIND_OF_STATUS[status.code]) || "status";
  const suffix = status.message ? `: ${cleanMessage(status.message)}` : "";
  const reason = status.reason ? ` ${cleanMessage(status.reason)}` : "";
  return new KubernetesError(kind, `${what}:${reason || " Failure"}${suffix}`, {
    status: status.code,
    reason: status.reason,
    details: status,
  });
}
