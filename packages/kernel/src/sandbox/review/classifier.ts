/**
 * Stage 2 of the command review (auto mode spec §5.3): one call on the `review` model purpose for
 * the commands the rule table could not decide. The input is the command (or write path), the
 * working directory, the mode, the rule hits and the last person messages of the root conversation
 * — **never** the agent's reasoning or text, which a prompt injection controls. The answer is one
 * strict JSON object; anything else (a timeout, an error, an unparseable answer) is `ask`, so the
 * classifier can never turn `unsure` into `allow` without an explicit answer.
 *
 * The call fires `model.request` / `model.response` with purpose `review`; its tokens are a `usage`
 * event with purpose `review` (delivered through `usage.report` like the `WebFetch` extraction's,
 * a sent call that failed billed at its estimate).
 */

export {
  boundMessages,
  fitReviewInput,
  fitReviewText,
  PERSON_MESSAGES_READ,
  personMessagesText,
  readPersonMessages,
} from "./classifier/bounding.js";
export type {
  ReviewClassifierDeps,
  ReviewHookFacts,
  ReviewModelCall,
  ReviewModelCallArgs,
  ReviewOutcomeTexts,
  RunClassifierArgs,
} from "./classifier/model-call.js";
export { callReviewModel, reviewModelLimits, runClassifier } from "./classifier/model-call.js";
export type { ClassifierAnswer, ReviewClassifierInput } from "./classifier/prompts.js";
export {
  classifierMessage,
  LOOPBACK_REVIEW_SYSTEM_PROMPT,
  newReviewTag,
  parseReviewAnswer,
  REVIEW_ASK_REASON,
  REVIEW_MAX_OUTPUT_TOKENS,
  REVIEW_PURPOSE,
  REVIEW_SYSTEM_PROMPT,
  REVIEW_TRUNCATED_ASK_REASON,
  REVIEW_TRUNCATED_MARKER,
  REVIEW_UNAVAILABLE_PREFIX,
  reviewSystemPrompt,
  SITE_ACCESS_REVIEW_SYSTEM_PROMPT,
} from "./classifier/prompts.js";
