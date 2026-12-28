import { ApiError } from "../../errors.js";
import { isTimeZone } from "../../time-zone.js";
import type { EffectiveAutomationSettings } from "../effective-settings.js";
import { targetInvalid } from "../errors.js";
import { isGitGrantKey, isNetworkGrantKey } from "../grant-rules.js";
import { minGapMinutes, nextTick, validateTrigger } from "../schedule-math.js";
import type {
  Automation,
  AutomationMode,
  AutomationTimeTrigger,
  AutomationTrigger,
} from "../types.js";
import { DAY_MS, type TaskPick, type TriggerInput, type UpdateTaskInput } from "./types.js";

/** Network and Git grants have no tool definition to re-resolve. */
export const isNonToolGrantKey = (key: string): boolean =>
  isNetworkGrantKey(key) || isGitGrantKey(key);

/** A required text field, trimmed; empty or longer than `max` -> `validation_failed`. */
export function requiredText(v: string, field: string, max: number): string {
  const s = v.trim();
  if (s === "") throw new ApiError("validation_failed", `The task's ${field} is empty`);
  if (s.length > max) {
    throw new ApiError("validation_failed", `The task's ${field} is longer than ${max} characters`);
  }
  return s;
}

/**
 * When a run happened, for lists: its fire time, else its tick, else when it was recorded (an
 * event run has no tick and no fire time before its claim).
 */
export function runMoment(
  firedAt: Date | string | null,
  scheduledFor: Date | string | null,
  createdAt: Date | string,
): Date {
  return new Date(firedAt ?? scheduledFor ?? createdAt);
}

/**
 * The mode must fit the trigger: `subject` (one conversation per event subject) needs an event
 * trigger, and an event automation does not post into an IM chat yet (`chat` is a time
 * automation's mode).
 */
export function checkModeFits(mode: AutomationMode, trigger: AutomationTrigger): void {
  if (mode === "subject" && trigger.kind !== "event") {
    throw targetInvalid(
      "Mode subject (one conversation per event subject) needs an event trigger; use new, conversation or chat with a schedule",
    );
  }
  if (mode === "chat" && trigger.kind === "event") {
    throw targetInvalid(
      "An event automation cannot post into an IM chat yet; use mode new, conversation or subject",
    );
  }
}

export function withZone(
  t: Exclude<TriggerInput, { kind: "event" }>,
  timeZone: string,
): AutomationTimeTrigger {
  return t.kind === "cron"
    ? { kind: "cron", expr: t.expr.trim(), timeZone }
    : { kind: "once", at: t.at, timeZone };
}

/** Strips the time zone from an existing time trigger to form a `TriggerInput` base. */
export function toTimeTriggerInput(
  current: AutomationTimeTrigger | null,
): Exclude<TriggerInput, { kind: "event" }> | undefined {
  if (current === null) return undefined;
  if (current.kind === "cron") return { kind: "cron", expr: current.expr };
  return { kind: "once", at: current.at };
}

/**
 * Computes the effective model/effort/device pick during an update: `new` mode retains all three,
 * `subject` mode retains model and effort (clearing device unless explicitly given), and other
 * modes clear omitted fields.
 */
export function resolveUpdatePick(
  mode: AutomationMode,
  patch: Pick<UpdateTaskInput, "model" | "effort" | "deviceId">,
  task: Pick<Automation, "model" | "effort" | "deviceId">,
): TaskPick {
  if (mode !== "new" && mode !== "subject") {
    return {
      model: patch.model ?? null,
      effort: patch.effort ?? null,
      deviceId: patch.deviceId ?? null,
    };
  }
  let deviceId: string | null;
  if (mode === "subject") {
    deviceId = patch.deviceId ?? null;
  } else if (patch.deviceId !== undefined) {
    deviceId = patch.deviceId;
  } else {
    deviceId = task.deviceId;
  }
  return {
    model: patch.model !== undefined ? patch.model : task.model,
    effort: patch.effort !== undefined ? patch.effort : task.effort,
    deviceId,
  };
}

/**
 * The trigger is valid (spec §5) and its fire times are at least the org's interval apart; returns
 * the sampled gap (null for once), from which the jitter is derived.
 */
export function checkTrigger(
  t: AutomationTimeTrigger,
  now: Date,
  settings: EffectiveAutomationSettings,
): number | null {
  if (!isTimeZone(t.timeZone)) {
    throw new ApiError("automation.invalid_time_zone", `${t.timeZone} is not an IANA time zone`);
  }
  const v = validateTrigger(t, now);
  if (!v.ok) {
    const message: Record<typeof v.code, string> = {
      "automation.invalid_cron": "The schedule is not a 5-field cron expression",
      "automation.invalid_time_zone": `${t.timeZone} is not an IANA time zone`,
      "automation.invalid_once_time": "The time is not a local date-time such as 2026-12-01T09:00",
      "automation.once_in_past": "The time is not in the future",
    };
    throw new ApiError(v.code, message[v.code]);
  }
  if (t.kind === "cron") {
    if (nextTick(t, now) === null) {
      throw new ApiError("automation.invalid_cron", "The schedule never fires");
    }
    const gap = minGapMinutes(t, now);
    if (gap !== null && gap < settings.minIntervalMinutes) {
      throw new ApiError(
        "automation.interval_too_short",
        `The schedule fires every ${gap} minutes; this organization allows at least ${settings.minIntervalMinutes}`,
      );
    }
    return gap;
  }
  return null;
}

/** The next fire time after `now`, jitter included; null when there is none (a past once). */
export function fireAt(t: AutomationTrigger, now: Date, jitter: number): Date | null {
  const tick = nextTick(t, now);
  return tick === null ? null : new Date(tick.getTime() + jitter * 1000);
}

/**
 * A task's expiry: an explicit one must lie in the future; null (not given) is now + the org's
 * `defaultExpiryDays` for a cron or event task when the org sets one (a `once` task ends at its
 * run), else never. The same on create and update, so a creator cannot clear the org's expiry
 * policy by sending null.
 */
export function expiryOf(
  v: Date | null,
  trigger: AutomationTrigger,
  now: Date,
  settings: EffectiveAutomationSettings,
): Date | null {
  if (v !== null) return checkExpiry(v, now);
  return trigger.kind !== "once" && settings.defaultExpiryDays !== null
    ? new Date(now.getTime() + settings.defaultExpiryDays * DAY_MS)
    : null;
}

/** An expiry must lie in the future; null = never. */
export function checkExpiry(v: Date | null, now: Date): Date | null {
  if (v === null) return null;
  if (Number.isNaN(v.getTime()) || v.getTime() <= now.getTime()) {
    throw new ApiError("validation_failed", "The expiry time is not in the future");
  }
  return v;
}
