import type { OrgRole } from "../../orgs/roles.js";
import type { WaitingFor } from "../loop.js";

/** Name and jobId of a wait timeout job (one per approval/question request; duplicates ignored by BullMQ). */
export const WAIT_TIMEOUT_JOB = "wait-timeout";
export const waitTimeoutJobId = (waitId: string): string => `wait-timeout-${waitId}`;

/** Who may decide a sub-agent's approval, mirrored into the root's `subagent_waiting`. */
export type Approver = { requestedFor: string | null; approverRole: OrgRole | null };

/** The `tool_result` a stopped run writes for a call that waited (default: an error). */
export type StoppedResult = { toolKey: string; text: string; isError?: boolean };

/** The data of a wait timeout job; `subagents` waits also carry their run and step. */
export interface WaitTimeoutData {
  kind: WaitingFor["kind"];
  id: string;
  runId?: string;
  step?: number;
}
