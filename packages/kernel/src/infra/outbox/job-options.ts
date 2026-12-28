import type { OutboxJobSpec } from "./job-spec.js";

/**
 * Shared BullMQ retry/cleanup option presets for `OUTBOX_JOBS` in `./registry.ts`.
 * Each preset is immutable and matches the exact options its jobs require.
 */

/**
 * The external conversation calls' retry policy: 10 attempts from 2 s, doubling (about 17 min in
 * all) before the call is dropped with a failed turn; removed once done, so the same id owed again
 * (a chained send) is not deduped away.
 */
export const EXTERNAL_CALL_OPTS = {
  attempts: 10,
  backoff: { type: "exponential", delay: 2_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/** Default queue attempts, removed on both completion and failure. */
export const REMOVE_BOTH_OPTS = {
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/** Single attempt, removed on both completion and failure. */
export const ONCE_CLEAN_OPTS = {
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/** 5 attempts, 2 s exponential backoff, removed on both completion and failure. */
export const EXP_2S_5_CLEAN_OPTS = {
  attempts: 5,
  backoff: { type: "exponential", delay: 2_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/** 5 attempts, 5 s exponential backoff, removed on both completion and failure. */
export const EXP_5S_5_CLEAN_OPTS = {
  attempts: 5,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/** 10 attempts, 5 s exponential backoff, removed on both completion and failure. */
export const EXP_5S_10_CLEAN_OPTS = {
  attempts: 10,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/** 5 attempts, 30 s exponential backoff, removed on both completion and failure. */
export const EXP_30S_5_CLEAN_OPTS = {
  attempts: 5,
  backoff: { type: "exponential", delay: 30_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/** 5 attempts, 5 s exponential backoff, removed on completion only. */
export const EXP_5S_5_OPTS = {
  attempts: 5,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: true,
} as const satisfies OutboxJobSpec["opts"];

/** 10 attempts, 5 s exponential backoff, removed on completion only. */
export const EXP_5S_10_OPTS = {
  attempts: 10,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: true,
} as const satisfies OutboxJobSpec["opts"];

/** 5 attempts, 5 s exponential backoff, removed on completion, failed kept a week (max 1,000). */
export const EXP_5S_5_WEEK_FAIL_OPTS = {
  attempts: 5,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: true,
  removeOnFail: { age: 7 * 86_400, count: 1_000 },
} as const satisfies OutboxJobSpec["opts"];
