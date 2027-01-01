import { ApiClientError } from "../../lib/api";
import {
  type FirstMessageRequest,
  isTargetRequest,
  type LocationRef,
  serializeFirstMessage,
} from "../../lib/conversations";
import type { PermissionProfile } from "../../lib/permissions";
import { projectBindingKey } from "../../lib/sha256";
import type { ComposerMessage } from "./ComposerBar";
import type { DeviceChoice } from "./useSelection";

/** Keep a selected project pinned even when the user has overridden the sidebar location. */
export function firstMessagePlace(
  { deviceId, project, projectPath }: DeviceChoice,
  ref: LocationRef | null,
) {
  return {
    ...(ref && { locationRef: ref }),
    ...(deviceId !== undefined && { deviceId }),
    ...(project !== undefined && { project }),
    ...(deviceId &&
      project &&
      projectPath && {
        projectBinding: projectBindingKey(deviceId, project, projectPath),
      }),
  };
}

export function refusedProject(attempt: FirstMessageAttempt, error: unknown) {
  return attempt.state === "rejected" &&
    error instanceof ApiClientError &&
    error.code === "device.project_outside_mode"
    ? attempt.projectBinding
    : undefined;
}

export function shouldRefreshDevice(attempt: FirstMessageAttempt, error: unknown): boolean {
  return (
    attempt.conflict ||
    (attempt.state === "rejected" &&
      (attempt.hasDeviceGrant ||
        (error instanceof ApiClientError &&
          (error.code === "device.project_not_found" ||
            error.code === "device.project_outside_mode"))))
  );
}

export function reviewScope(device: DeviceChoice, launch?: { agent: string; mode: string }) {
  if (!device.deviceId || !launch) return undefined;
  return {
    deviceId: device.deviceId,
    agent: launch.agent,
    mode: launch.mode,
    root: device.projectPath ?? `~/.capybara/workspace/${device.deviceId}`,
  };
}

/**
 * A new conversation's first send, as one attempt (permission profiles, Task 10 slice C):
 *
 * - `sending`: the request is on its way (one at a time).
 * - `outcome-unknown`: no answer (network) or a server error: it may or may not have committed.
 * - `rejected`: a 4xx refusal. A generic 409 `conflict` (`conflict: true`) is a stale displayed
 *   scope or the same id with another body; the web cannot tell which, and it proves no rollback
 *   of an earlier unknown outcome.
 * - `resolved`: the kernel answered 200/201 with the conversation.
 *
 * The id and the serialized bytes are frozen when the attempt starts; a retry sends them again
 * and never rebuilds them from the composer's current controls.
 */
export type FirstMessageAttemptState = "sending" | "outcome-unknown" | "rejected" | "resolved";

export interface FirstMessageAttempt {
  hasDeviceGrant: boolean;
  state: FirstMessageAttemptState;
  orgId: string;
  /** The agent the request names (null: a local agent, see `target`). */
  agentId: string | null;
  clientMessageId: string;
  /** What makes two sends the same logical request (see {@link firstMessageIntent}). */
  intentKey: string;
  /** The exact request body every retry sends. */
  serializedBody: string;
  projectBinding?: string;
  /** Some send of this attempt had no definite answer. */
  hadUnknownOutcome: boolean;
  /** The latest refusal was a generic 409 conflict. */
  conflict: boolean;
  /** The message as the composer sent it (its pending bubble and the draft to give back). */
  message: ComposerMessage;
  /** The device the request names (null: none), for its recovery line and its preview refresh. */
  deviceId: string | null;
  /** The profile the request carries, for its recovery line (null: a local agent has none). */
  profile: PermissionProfile | null;
  /** The choices apart from the message itself (see {@link firstMessageControls}). */
  controlsKey: string;
  result?: { conversationId: string };
}

/**
 * The composer's choices apart from the message contents: agent (or local agent), device, project,
 * profile with its consent revision, model and effort (a local agent: model, effort and mode). The page knows these without the draft, so it can tell that
 * an unchanged-looking send would still be a new request.
 */
export function firstMessageControls(orgId: string, r: FirstMessageRequest): string {
  if (isTargetRequest(r))
    return JSON.stringify([
      orgId,
      r.target.extension,
      r.target.targetKey,
      r.confirmedLaunch ?? null,
      r.model ?? null,
      r.effort ?? null,
      r.mode ?? null,
      r.deviceId ?? null,
      r.project ?? null,
      r.locationRef ?? null,
      r.projectBinding ?? null,
    ]);
  return JSON.stringify([
    orgId,
    r.agentId,
    r.message.model ?? null,
    r.message.effort ?? null,
    r.deviceId ?? null,
    r.project ?? null,
    r.locationRef ?? null,
    r.projectBinding ?? null,
    r.permission.profile,
    r.permission.consentScopeRevision ?? null,
    r.permission.deviceGrant ?? null,
  ]);
}

/**
 * The logical request apart from its id and the browser context: org, agent, text, inline tokens,
 * uploads, skill, device, project, profile with its consent revision, model and effort. Any change makes a new logical request with a new id; the
 * composer's narrower draft key is not the authority here.
 */
export function firstMessageIntent(orgId: string, r: FirstMessageRequest): string {
  if (isTargetRequest(r))
    return JSON.stringify([
      orgId,
      r.target.extension,
      r.target.targetKey,
      r.confirmedLaunch ?? null,
      r.message.text,
      r.model ?? null,
      r.effort ?? null,
      r.mode ?? null,
      r.deviceId ?? null,
      r.project ?? null,
      r.locationRef ?? null,
      r.projectBinding ?? null,
    ]);
  const m = r.message;
  return JSON.stringify([
    orgId,
    r.agentId,
    m.text,
    m.tokens ?? [],
    m.files ?? [],
    m.skill?.name ?? null,
    m.model ?? null,
    m.effort ?? null,
    r.deviceId ?? null,
    r.project ?? null,
    r.locationRef ?? null,
    r.projectBinding ?? null,
    r.permission.profile,
    r.permission.consentScopeRevision ?? null,
    r.permission.deviceGrant ?? null,
  ]);
}

/** A new logical request: the id and the bytes are fixed here, once. */
export function startFirstMessage(
  orgId: string,
  r: FirstMessageRequest,
  message: ComposerMessage,
  clientMessageId: string,
): FirstMessageAttempt {
  return {
    state: "sending",
    hasDeviceGrant: !isTargetRequest(r) && !!r.permission.deviceGrant,
    orgId,
    agentId: isTargetRequest(r) ? null : r.agentId,
    clientMessageId,
    intentKey: firstMessageIntent(orgId, r),
    ...(r.projectBinding && { projectBinding: r.projectBinding }),
    serializedBody: serializeFirstMessage(r, clientMessageId),
    hadUnknownOutcome: false,
    conflict: false,
    message: { ...message, clientMessageId },
    deviceId: r.deviceId ?? null,
    profile: isTargetRequest(r) ? null : r.permission.profile,
    controlsKey: firstMessageControls(orgId, r),
  };
}

/** The original sent again: same org, agent, id and bytes. */
export const retryFirstMessage = (a: FirstMessageAttempt): FirstMessageAttempt => ({
  ...a,
  state: "sending",
});

/** No answer, or a server error, leaves the outcome unknown; any other refusal is definite. */
export function failureOutcome(e: unknown): "outcome-unknown" | "rejected" {
  if (!(e instanceof ApiClientError)) return "outcome-unknown";
  return e.status === 0 || e.status === 408 || e.status >= 500 ? "outcome-unknown" : "rejected";
}

export function settleFirstMessage(
  a: FirstMessageAttempt,
  outcome: { conversationId: string } | { error: unknown },
): FirstMessageAttempt {
  if ("conversationId" in outcome)
    return {
      ...a,
      state: "resolved",
      conflict: false,
      result: { conversationId: outcome.conversationId },
    };
  const state = failureOutcome(outcome.error);
  return {
    ...a,
    state,
    hadUnknownOutcome: a.hadUnknownOutcome || state === "outcome-unknown",
    conflict:
      state === "rejected" &&
      outcome.error instanceof ApiClientError &&
      outcome.error.status === 409,
  };
}

/**
 * Keep unknown outcomes for explicit recovery because the original may have committed.
 * A rejected device grant needs a fresh review. Other conflicts retain Retry original.
 */
export const isRecoverable = (a: FirstMessageAttempt): boolean =>
  a.state === "outcome-unknown" ||
  (a.state === "rejected" && ((a.conflict && !a.hasDeviceGrant) || a.hadUnknownOutcome));

/** The latest recoverable attempt of this very request (an unchanged send retries it). */
export function recoverableFor(
  attempts: readonly FirstMessageAttempt[],
  intentKey: string,
): FirstMessageAttempt | undefined {
  return attempts.findLast((a) => a.intentKey === intentKey && isRecoverable(a));
}
