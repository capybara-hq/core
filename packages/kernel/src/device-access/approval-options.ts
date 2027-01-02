import {
  EXTERNAL_EVENT_LIMITS,
  type ExternalReview,
  parseExternalReview,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import type { RequestPayload } from "../conversations/external/review.js";

// Check the destination of every applied change, including nested and escaped keys.
// JSON.parse keeps only the last repeated key. Count keys in the source as well
// so a shadowed change or destination cannot establish a session-only grant.
function sessionChangesOnly(text: string) {
  if (!/^\s*[[{]/u.test(text)) return true;
  let keys = 0;
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu)) {
    if (match[1]) keys++;
  }
  try {
    const stack: unknown[] = [JSON.parse(text)];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (Array.isArray(node)) {
        stack.push(...node);
        continue;
      }
      for (const [name, value] of Object.entries(node)) {
        keys--;
        if (
          name === "appliedSessionPermissions" &&
          (!Array.isArray(value) || !value.every((change) => change?.destination === "session"))
        )
          return false;
        stack.push(value);
      }
    }
    return keys === 0;
  } catch {
    return false;
  }
}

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
  const session =
    review?.complete &&
    options.some((o) => o.answer?.decision === "allow-session") &&
    sessionChangesOnly(review.text);
  const permitted = options.filter(({ id, answer }) => {
    if (
      answer?.decision === "choice" ||
      answer?.decision === "deny" ||
      answer?.decision === "cancel"
    )
      return true;
    if (answer?.decision === "allow-session" && !session) return false;
    if (answer?.decision !== "allow" && answer?.decision !== "allow-session") return false;
    return review?.complete && (!review.missing.length || review.scopes[id] === "once");
  });
  return { review, options: permitted };
}
