import type { ParamValue } from "@capybara-hq/plugin-sdk";
import {
  type ConversationEvent,
  PermissionContextMetaV1Schema,
} from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import { latestSummary } from "../../runtime/context/build.js";
import type { FitPlan } from "../../runtime/context/fit.js";
import { UNCERTAIN_COMMAND_TEXT } from "../../runtime/context/pairing.js";
import {
  assertRecordedPermissionEvents,
  permissionContextHistory,
  RecordedPermissionContextError,
} from "../../runtime/context/permission-profile.js";
import { type CaseSnapshot, toEvents } from "../snapshot.js";
import { type DriftReason, inputEvents, type ModelCallEvent } from "./types.js";

/** Two hard-fit plans trim the same messages and blocks (the recorded plan may be absent). */
export function samePlan(a: FitPlan | null | undefined, b: FitPlan | undefined): boolean {
  if (a === null || a === undefined || b === undefined) return (a ?? undefined) === b;
  if (a.droppedMessageIndexes.length !== b.droppedMessageIndexes.length) return false;
  if (a.droppedMessageIndexes.some((x, i) => x !== b.droppedMessageIndexes[i])) return false;
  if (a.truncated.length !== b.truncated.length) return false;
  return a.truncated.every((t, i) => {
    const o = b.truncated[i];
    return (
      o !== undefined &&
      t.messageIndex === o.messageIndex &&
      t.block === o.block &&
      t.note === o.note
    );
  });
}

export const sameParams = (a: Record<string, ParamValue>, b: Record<string, unknown>) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.is(a[k], b[k]));
};

export const sameList = (
  a: readonly { key: string; specHash: string }[] | undefined,
  b: readonly { key: string; specHash: string }[] | undefined,
) =>
  (a ?? []).length === (b ?? []).length &&
  (a ?? []).every((x, i) => x.key === b?.[i]?.key && x.specHash === b?.[i]?.specHash);

function alteredRecovery(e: ConversationEvent): boolean {
  return (
    e.type === "tool_result" &&
    e.payload.recovery === "uncertain" &&
    (e.payload.content !== UNCERTAIN_COMMAND_TEXT || e.payload.isError !== true)
  );
}

export function recoveryChanged(events: ConversationEvent[]): boolean {
  const last = events.findLast(alteredRecovery);
  return last !== undefined && last.seq > (latestSummary(events)?.payload.coversUpToSeq ?? 0);
}

/** Check the source requests of the replayed run, including history seeded from earlier runs. */
export function recordedRunRecoveryChanged(s: CaseSnapshot): boolean {
  const events = toEvents(s);
  return (
    events.some(alteredRecovery) &&
    events.some(
      (e) =>
        e.type === "model_call" && e.runId === s.runId && recoveryChanged(inputEvents(events, e)),
    )
  );
}

/**
 * A corrupt recorded permission context is the snapshot's failure: a 4xx `eval.snapshot_invalid`
 * (an `ApiError`, so the eval worker records it as a non-retryable replay error, never as
 * `run.provider_error`), checked over the whole snapshot before anything renders.
 */
export function assertSnapshotPermissionEvents(events: readonly ConversationEvent[]): void {
  try {
    assertRecordedPermissionEvents(events);
  } catch (err) {
    if (err instanceof RecordedPermissionContextError)
      throw new ApiError("eval.snapshot_invalid", err.message);
    throw err;
  }
}

/**
 * Compare only the original request range, never live state or candidate-generated history.
 * Throws `eval.snapshot_invalid` first when any recorded permission event in the snapshot
 * (inside or outside the range, covered by a summary or not) fails its strict schema.
 */
export function recordedPermissionContextDrift(
  events: readonly ConversationEvent[],
  call: ModelCallEvent,
): DriftReason[] {
  assertSnapshotPermissionEvents(events);
  const bounded = inputEvents(events, call);
  const rebuilt = permissionContextHistory(
    bounded,
    latestSummary(bounded)?.payload.coversUpToSeq,
  ).meta;
  const recorded = call.payload.request.permissionContext;
  if (recorded === undefined && rebuilt === undefined) return [];
  const parsed = PermissionContextMetaV1Schema.safeParse(recorded);
  if (!parsed.success || rebuilt === undefined) return ["permission_profile_changed"];
  const drift: DriftReason[] = [];
  if (parsed.data.contextSeq !== rebuilt.contextSeq || parsed.data.hash !== rebuilt.hash)
    drift.push("permission_profile_changed");
  // The sandbox block the request saw, against the one the snapshot rebuilds
  if (parsed.data.sandbox !== rebuilt.sandbox) drift.push("device_sandbox_changed");
  // The owner rules the request saw (its writable directories), against the rebuilt ones
  if (parsed.data.rules !== rebuilt.rules) drift.push("device_rules_changed");
  return drift;
}
