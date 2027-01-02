// Human-in-the-loop blocks (spec §6.16.11–§6.16.13): the pending approval (the only accent card),
// questions (AskUserQuestion and connector elicitation) and connect requests, and their one-line forms
// once handled.

export { ApprovalBlock } from "./hitl/approval";
export { ApprovalFileRow, approvalArgs } from "./hitl/approval-parts";
export { ApprovalCode, type ApprovalText, useApprovalText } from "./hitl/approval-text";
export type {
  ApprovalBlockProps,
  ApprovalFact,
  ApprovalFile,
  ApprovalScope,
  ApprovalState,
  CommandAsk,
  NetworkAsk,
  SecureInputField,
} from "./hitl/approval-types";
export { ConnectBlock, type ConnectBlockProps } from "./hitl/connect";
export {
  NetworkBlockedFacts,
  type NetworkBlockedFactsProps,
  type NetworkFact,
} from "./hitl/network-approval";
export { QuestionBlock } from "./hitl/question";
export {
  buttonChoiceField,
  type QuestionAnswer,
  type QuestionBlockProps,
  type QuestionField,
  type QuestionState,
  safeHttpUrl,
} from "./hitl/question-fields";
export {
  middleClip,
  richCopy,
  WORKING_ROOT_MAX,
} from "./hitl/shared";
