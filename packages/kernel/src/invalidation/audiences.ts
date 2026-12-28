import type { OrgRole } from "../orgs/roles.js";
import {
  acctTopic,
  type InvalidationTopic,
  orgCapsTopic,
  orgRoleTopic,
  PLATFORM_CAPS_TOPIC,
  type TopicRole,
} from "./hints.js";
import type { InvalidationHints } from "./invalidation-hints.js";

/**
 * What a writer needs to publish hints (account invalidation stream spec §4): the after-commit
 * publish only. Plain database functions (the request settlement, org notices) take it as a
 * parameter from the Nest service that calls them, as `oweEffectWork` takes the outbox.
 */
export type HintPublisher = Pick<InvalidationHints, "publishAfterCommit">;

/**
 * The role topic that reaches every member at or above `role`. A guest has no role topic: an
 * entry addressed to guests and up reaches members and up (guests converge on freshness).
 */
export function roleTopicFor(orgId: string, role: OrgRole): InvalidationTopic {
  const r: TopicRole = role === "guest" ? "member" : role;
  return orgRoleTopic(orgId, r);
}

/** The `inbox` audience of an approval: its `requested_for` person, else its approver role. */
export function approvalTopics(a: {
  orgId: string;
  requestedFor: string | null;
  approverRole: OrgRole | null;
}): InvalidationTopic[] {
  if (a.requestedFor !== null) return [acctTopic(a.requestedFor)];
  if (a.approverRole !== null) return [roleTopicFor(a.orgId, a.approverRole)];
  return [];
}

/** Publishes `capabilities` to the member streams of each org in `orgIds` (one call). */
export function publishCapabilities(hints: HintPublisher, orgIds: Iterable<string>): void {
  const topics = [...new Set(orgIds)].map((o) => orgCapsTopic(o));
  if (topics.length > 0) hints.publishAfterCommit(topics, { kind: "capabilities" });
}

/**
 * Publishes `capabilities` to every member stream of every org (`platform-caps`): a
 * deployment-wide change whose writer computes no affected-org set. Kind only, so nothing leaks;
 * such writes are rare, and the web coalesces refetches.
 */
export function publishPlatformCapabilities(hints: HintPublisher): void {
  hints.publishAfterCommit([PLATFORM_CAPS_TOPIC], { kind: "capabilities" });
}

/**
 * Notify the owner's streams when displayed conversation state changes. Each open org
 * refreshes its own groups. Repeated changes for the same owner coalesce at commit.
 */
export function publishConversationState(hints: HintPublisher, accountId: string): void {
  hints.publishAfterCommit([acctTopic(accountId)], { kind: "conversation-state" });
}

/** A receipt changes only unread marks. Keep it distinct from access and new-output hints. */
export function publishConversationRead(hints: HintPublisher, accountId: string): void {
  hints.publishAfterCommit([acctTopic(accountId)], { kind: "conversation-read" });
}

/** Publishes `inbox` to the streams of each account in `accountIds` (one call). */
export function publishAccountInbox(hints: HintPublisher, accountIds: Iterable<string>): void {
  const topics = [...new Set(accountIds)].map((a) => acctTopic(a));
  if (topics.length > 0) hints.publishAfterCommit(topics, { kind: "inbox" });
}

/** Publishes `inbox` to the admins and owners of each org in `orgIds` (one call). */
export function publishOrgAdminsInbox(hints: HintPublisher, orgIds: Iterable<string>): void {
  const topics = [...new Set(orgIds)].map((o) => orgRoleTopic(o, "admin"));
  if (topics.length > 0) hints.publishAfterCommit(topics, { kind: "inbox" });
}
