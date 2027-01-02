import {
  EXTERNAL_EVENT_LIMITS,
  type ExternalReview,
  parseExternalReview,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import type { RequestPayload } from "../conversations/external/review.js";
export function permittedApprovalOptions(raw: unknown, options: RequestPayload["options"]) {
  let review: ExternalReview | undefined;
  // The SDK expects a previously bounded option list, including when reading old JSON.
  if (options.length >= 1 && options.length <= EXTERNAL_EVENT_LIMITS.options) {
    try {
      review = parseExternalReview(raw, options as TargetOption[]);
    } catch {
      /* Unverified requests remain deniable. */
    }
  }
  const permitted = options.filter(({ id, answer }) => {
    if (answer?.decision === "deny" || answer?.decision === "cancel") return true;
    if (answer?.decision !== "allow" && answer?.decision !== "allow-session") return false;
    return review?.complete && (!review.missing.length || review.scopes[id] === "once");
  });
  return { review, options: permitted };
}
