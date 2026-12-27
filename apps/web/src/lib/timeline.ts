/**
 * The conversation timeline (UI refresh B, spec §5.5–§5.8): the one pure builder that turns the
 * event log (plus the streaming drafts) into what the thread renders. Pages never group tool calls
 * themselves.
 *
 * Thin facade over `./timeline/*`: keeps all public types, constants, and functions stable for
 * callers and tests.
 */

export { buildEventTimeline, buildTimeline } from "./timeline/build";
export { streamedToolKeys, withDrafts } from "./timeline/drafts";
export {
  AGENT_TOOL,
  approverOf,
  commandAskRowOf,
  GENERATE_IMAGE_TOOL,
  isCallKey,
  QUESTION_TOOL,
} from "./timeline/helpers";
export { inlineSegments, messageFiles, personText } from "./timeline/messages";
export {
  AWAIT_RUN_MS,
  awaitedMessage,
  awaitingRun,
  composerWait,
  isIdleCompactRun,
  latestModel,
  latestUsage,
  type RunStats,
  runStats,
  usedTokens,
  workedMsAt,
  workingLineVisible,
} from "./timeline/run-stats";
export type {
  ApprovalDecision,
  ApprovalItem,
  BackgroundTaskLive,
  CommandAskRow,
  ConnectItem,
  DeliveryStatus,
  DividerData,
  EventTimeline,
  ExternalRequestItem,
  FailedRun,
  FileRef,
  ImageSlot,
  MessageFile,
  QuestionItem,
  QuestionOutcome,
  RetryMessage,
  RunData,
  RunEnd,
  RunLimit,
  RunTokens,
  StepRef,
  SubagentLive,
  TimelineDraft,
  TimelineEntry,
  TimelineSubagent,
  TimelineTool,
  Waiter,
} from "./timeline/types";
export { toolKeysOf } from "./tool-keys";
