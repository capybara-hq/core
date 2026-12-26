import { listConversationTargets } from "../conversation-targets";
import { defineQuery } from "./define";
import { keys } from "./keys";

/**
 * The local agents the person can start a conversation with (`{ targets }`): the new conversation
 * page's agent row lists them after the agents. A provider that cannot answer is left out by the
 * kernel, so a read never fails the page.
 */
export const conversationTargetsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).conversationTargets(),
    fn: ({ signal }) => listConversationTargets(orgId, signal),
    freshness: "live",
  });
