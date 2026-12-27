import { isModelError, isRetryableKind } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { ExtensionUnloadedError } from "../../extensions/inflight.js";
import { ProviderListError } from "../providers.js";
import { type Failure, MediaUnavailableError } from "./types.js";

/** Default delay before retrying a retryable error on the same model when no retryAfterMs is provided. */
export const DEFAULT_RETRY_DELAY_MS = 1000;

/**
 * Longest provider-suggested wait (retryAfterMs) honoured on the same model. With a run deadline
 * the wait must also fit the time the run has left.
 */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** Non-retryable failure codes that may be caused by media in the request: trigger `media_excluded` when bytes were sent (Ruling M8). */
export const REJECTS_MEDIA = new Set(["model.invalid_request"]);

/**
 * Whether waiting `retryAfterMs` on the same model is allowed, and which limit decided it:
 * the ceiling, or the run's remaining deadline (absent: no deadline, only the ceiling applies).
 */
export function retryAfterDecision(
  retryAfterMs: number | undefined,
  deadline: number | undefined,
): { fits: boolean; limit: "ceiling" | "deadline"; remainingMs: number | undefined } {
  const wait = retryAfterMs ?? 0;
  const remainingMs = deadline === undefined ? undefined : deadline - Date.now();
  if (wait > MAX_RETRY_AFTER_MS) return { fits: false, limit: "ceiling", remainingMs };
  // the wait must leave time for the retry itself: a wait that ends at the deadline is no wait
  if (remainingMs !== undefined && wait >= remainingMs) {
    return { fits: false, limit: "deadline", remainingMs };
  }
  return { fits: true, limit: remainingMs === undefined ? "ceiling" : "deadline", remainingMs };
}

/** Classifies a model attempt error into retryability, run error code, message, and retry-after delay. */
export function classify(err: unknown): Failure {
  if (isModelError(err)) {
    return {
      retryable: isRetryableKind(err.kind),
      code: `model.${err.kind}`,
      message: err.message,
      retryAfterMs: err.retryAfterMs,
    };
  }
  if (err instanceof MediaUnavailableError) {
    return {
      retryable: true,
      code: "run.storage_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  // The provider extension was revoked, upgraded, or reloaded mid-call (drain timeout expired or
  // the call hit a revoking instance): same-model retry resolves the new instance live (I2); if
  // the plugin was actually disabled, the retry resolution fails as model_unavailable.
  if (
    err instanceof ExtensionUnloadedError ||
    (err instanceof Error && err.cause instanceof ExtensionUnloadedError)
  ) {
    return {
      retryable: true,
      code: "run.provider_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  if (err instanceof ProviderListError) {
    return {
      retryable: true,
      code: "run.provider_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  if (err instanceof ApiError && err.code === "agent.model_unavailable") {
    return {
      retryable: false,
      code: "run.model_unavailable",
      message: err.message,
      retryAfterMs: undefined,
    };
  }
  return {
    retryable: false,
    code: "run.provider_error",
    message: err instanceof Error ? err.message : String(err),
    retryAfterMs: undefined,
  };
}
