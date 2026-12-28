/**
 * Reconstruct a recorded model request from a case snapshot (foundation of step replay, D2 / C5).
 * Shares `assembleModelRequest` with the runtime and takes all inputs from the event log.
 */

export {
  reconstructFromInputs,
  reconstructInputs,
  reconstructRequest,
} from "./reconstruct/assemble.js";
export {
  assertSnapshotPermissionEvents,
  recordedPermissionContextDrift,
  recordedRunRecoveryChanged,
} from "./reconstruct/checks.js";
export { loadSnapshotMedia, snapshotMediaRefs } from "./reconstruct/media.js";
export {
  subagentCaseChanged,
  subagentChanged,
  subagentStartedOf,
} from "./reconstruct/subagent.js";
export type {
  DriftReason,
  ReconstructInputs,
  ReconstructOptions,
  ReconstructResult,
  SubagentTemplateRef,
} from "./reconstruct/types.js";
