import { AsyncLocalStorage } from "node:async_hooks";
import type { KernelLogger } from "../../log.js";

/** Fixed internal refusal reason codes for isolated device relay and broker diagnostics. */
export const REFUSAL_REASONS = [
  "DRAIN_STOP_PENDING",
  "SERVICE_STOP_PENDING",
  "HOST_STOP_OWED",
  "IDENTITY_CHANGED",
  "LEASE_LOST",
  "GRANT_STALE",
  "TRANSPORT_UNAVAILABLE",
  "CHECK_FAILED",
] as const;

export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** Fixed internal refusal stages where the kernel records diagnostics before refusing. */
export const REFUSAL_STAGES = [
  "gateway.take",
  "gateway.write",
  "gateway.reply",
  "broker.auth",
  "broker.device_access",
] as const;

export type RefusalStage = (typeof REFUSAL_STAGES)[number];

const REASON_SET: ReadonlySet<string> = new Set(REFUSAL_REASONS);
const STAGE_SET: ReadonlySet<string> = new Set(REFUSAL_STAGES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Kernel-internal correlation carried only between trusted host/worker layers. */
export interface ExternalCallCorrelation {
  readonly correlationId: string;
  readonly attempt: number;
}

const correlationStore = new AsyncLocalStorage<ExternalCallCorrelation>();
const relayIdCollectorStore = new AsyncLocalStorage<(relayId: string) => void>();

export function withExternalCallCorrelation<T>(
  correlation: ExternalCallCorrelation,
  fn: () => T,
): T {
  return correlationStore.run(correlation, fn);
}

export function currentExternalCallCorrelation(): ExternalCallCorrelation | undefined {
  return correlationStore.getStore();
}

export function withRelayIdCollector<T>(onRelayId: (relayId: string) => void, fn: () => T): T {
  return relayIdCollectorStore.run(onRelayId, fn);
}

/** Records an existing relay request ID into the active host diagnostic scope, if any. */
export function recordRelayId(relayId: string): void {
  try {
    if (UUID_RE.test(relayId)) relayIdCollectorStore.getStore()?.(relayId);
  } catch {
    // Diagnostics must never affect relay execution or refusal semantics.
  }
}

export interface RefusalRateLimiterOptions {
  readonly windowMs?: number;
  readonly maxPerWindow?: number;
  readonly now?: () => number;
}

interface Bucket {
  windowStart: number;
  emitted: number;
  suppressed: number;
}

export interface RefusalRateLimiter {
  take(key: string): { allow: boolean; suppressed: number };
  reset(): void;
}

const DEFAULT_WINDOW_MS = 1_000;
const DEFAULT_MAX_PER_WINDOW = 5;

/** Fixed-window per-(stage, reason) rate limiter with bounded cardinality. */
export function createRefusalRateLimiter(
  options: RefusalRateLimiterOptions = {},
): RefusalRateLimiter {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const maxPerWindow = options.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW;
  const now = options.now ?? (() => performance.now());
  const buckets = new Map<string, Bucket>();

  return {
    take(key: string): { allow: boolean; suppressed: number } {
      const t = now();
      const bucket = buckets.get(key);
      if (!bucket) {
        buckets.set(key, { windowStart: t, emitted: 1, suppressed: 0 });
        return { allow: true, suppressed: 0 };
      }
      if (t - bucket.windowStart >= windowMs) {
        const suppressed = bucket.suppressed;
        bucket.windowStart = t;
        bucket.emitted = 1;
        bucket.suppressed = 0;
        return { allow: true, suppressed };
      }
      if (bucket.emitted < maxPerWindow) {
        bucket.emitted += 1;
        return { allow: true, suppressed: 0 };
      }
      bucket.suppressed += 1;
      return { allow: false, suppressed: 0 };
    },
    reset(): void {
      buckets.clear();
    },
  };
}

let activeLimiter: RefusalRateLimiter = createRefusalRateLimiter();

export function setRefusalRateLimiter(limiter: RefusalRateLimiter): void {
  activeLimiter = limiter;
}

export function resetRefusalRateLimiter(): void {
  activeLimiter = createRefusalRateLimiter();
}

export interface RefusalLogEntry {
  readonly stage: RefusalStage;
  readonly reason: RefusalReason;
  readonly relayId?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly attempt?: number | undefined;
}

/**
 * Emits a strictly structured, rate-limited internal refusal log entry.
 * Only fixed enums, validated UUID correlation/relay IDs, and integer counters
 * are permitted. Never throws: logging failure must never alter refusal semantics.
 */
export function logRefusal(
  log: Pick<KernelLogger, "warn"> | undefined,
  entry: RefusalLogEntry,
  limiter: RefusalRateLimiter = activeLimiter,
): void {
  if (!log) return;
  try {
    const stage: RefusalStage = STAGE_SET.has(entry.stage) ? entry.stage : "broker.device_access";
    const reason: RefusalReason = REASON_SET.has(entry.reason) ? entry.reason : "CHECK_FAILED";
    const gate = limiter.take(`${stage}:${reason}`);
    if (!gate.allow) return;
    const fields: Record<string, string | number> = { stage, reason };
    if (entry.relayId !== undefined && UUID_RE.test(entry.relayId)) {
      fields.relayId = entry.relayId;
    }
    if (entry.correlationId !== undefined && UUID_RE.test(entry.correlationId)) {
      fields.correlationId = entry.correlationId;
    }
    if (entry.attempt !== undefined && Number.isSafeInteger(entry.attempt) && entry.attempt > 0) {
      fields.attempt = entry.attempt;
    }
    if (gate.suppressed > 0) {
      fields.suppressed = gate.suppressed;
    }
    log.warn("Isolated device dispatch refused", fields);
  } catch {
    // Logging failure must never interfere with refusal semantics.
  }
}
