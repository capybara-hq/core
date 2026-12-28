export type ModelErrorKind =
  | "rate_limited"
  | "overloaded"
  | "server"
  | "timeout"
  | "network"
  | "auth"
  | "invalid_request"
  | "context_overflow"
  | "refusal"
  | "aborted";

const ALL_KINDS: ReadonlySet<string> = new Set<ModelErrorKind>([
  "rate_limited",
  "overloaded",
  "server",
  "timeout",
  "network",
  "auth",
  "invalid_request",
  "context_overflow",
  "refusal",
  "aborted",
]);

const RETRYABLE: ReadonlySet<ModelErrorKind> = new Set<ModelErrorKind>([
  "rate_limited",
  "overloaded",
  "server",
  "timeout",
  "network",
]);

/** True for rate_limited / overloaded / server / timeout / network. */
export function isRetryableKind(kind: ModelErrorKind): boolean {
  return RETRYABLE.has(kind);
}

/**
 * Duck-typed check (no instanceof), compatible with a plugin bundling another copy of plugin-sdk.
 */
export function isModelError(e: unknown): e is ModelError {
  if (!(e instanceof Error)) return false;
  const kind = (e as { kind?: unknown }).kind;
  return typeof kind === "string" && ALL_KINDS.has(kind);
}

export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  readonly retryAfterMs?: number;

  constructor(
    kind: ModelErrorKind,
    message: string,
    opts?: { retryAfterMs?: number; cause?: unknown },
  ) {
    super(message, opts && "cause" in opts ? { cause: opts.cause } : undefined);
    this.name = "ModelError";
    this.kind = kind;
    if (opts?.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
  }

  /** True for rate_limited / overloaded / server / timeout / network. */
  get retryable(): boolean {
    return isRetryableKind(this.kind);
  }
}
